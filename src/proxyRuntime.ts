import http from "http";
import { randomUUID } from "crypto";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";

import { logErrorEvent, logInfoEvent, sanitizeForLog } from "./proxyLogging.js";

const DEFAULT_SERVER_TIMEOUT_GRACE_MS = 30_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 65_000;
const SOCKET_TIMEOUT_TEARDOWN_GRACE_MS = 5_000;
const DEFAULT_OPENAI_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_OPENAI_TIMEOUT_MS = 900_000;
const DEFAULT_MAX_PARALLEL_REQUESTS = 32;
const DEFAULT_OVERLOAD_RETRY_AFTER_SECONDS = 1;
const DEFAULT_OPENAI_SAFE_RETRIES = 2;
const DEFAULT_TRANSPORT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_TRANSPORT_TIMEOUT_GRACE_MS = 5_000;
const DEFAULT_SSE_KEEP_ALIVE_INTERVAL_MS = 15_000;
const REQUEST_ID_HEADER_NAME = "x-request-id";
const PROXY_REQUEST_ID_RESPONSE_HEADER = "X-Proxy-Request-Id";
const INCOMING_REQUEST_ID_RESPONSE_HEADER = "X-Incoming-Request-Id";

// Resolved timeout facts, reported on success as well as failure so a caller can
// size its own budget from the window the proxy actually applied. Callers parse
// the *-ms values with Number(), so they carry bare integers and no units.
export const TIMEOUT_RESPONSE_HEADERS = {
  upstreamTimeoutMs: "x-openai-proxy-upstream-timeout-ms",
  timeoutSource: "x-openai-proxy-timeout-source",
  requestedTimeoutMs: "x-openai-proxy-requested-timeout-ms",
  fetchTimeoutMs: "x-openai-proxy-fetch-timeout-ms",
  timeoutOrigin: "x-openai-proxy-timeout-origin",
} as const;

export type UpstreamTimeoutConfig = {
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
};

export type TransportTimeoutConfig = {
  connectTimeoutMs: number;
  headersTimeoutMs: number;
  bodyTimeoutMs: number;
};

export type RequestSafety = "create" | "safe";

export type TimeoutOrigin =
  | "openai_sdk_timeout"
  | "anthropic_sdk_timeout"
  | "undici_connect_timeout"
  | "undici_headers_timeout"
  | "undici_body_timeout"
  | "proxy_socket_timeout"
  | "unknown_timeout";

// Why a client socket went away while the proxy was still working. Only
// "client" is a real client cancellation; the others are the proxy's own
// inbound socket cap firing, or a close that coincided with an already-elapsed
// upstream deadline (typically an intermediary mirroring the proxy's timeout).
export type DisconnectCause =
  "client" | "proxy_socket_timeout" | "upstream_deadline_elapsed";

export type SanitizedCauseEntry = {
  name?: string;
  code?: string;
  message: string;
};

export type ErrorDetailsSummary = {
  name?: string;
  code?: string;
  message: string;
  causeChain: SanitizedCauseEntry[];
};

export type CapturedFailureDiagnostics = {
  category: "timeout" | "transport";
  timeoutOrigin?: TimeoutOrigin;
  errorName?: string;
  errorCode?: string;
  message: string;
  causeChain: SanitizedCauseEntry[];
};

export type RequestRetryPolicy = {
  name: string;
  maxRetries: number;
  idempotent: boolean;
  requestSafety: RequestSafety;
};

export type RuntimeDiagnosticsSnapshot = {
  runtime: {
    nodeVersion: string;
    undiciVersion: string | null;
    transportImplementation: string;
  };
  timeouts: {
    defaultUpstreamTimeoutMs: number;
    maxUpstreamTimeoutMs: number;
    transportConnectTimeoutMs: number;
    transportHeadersTimeoutMs: number;
    transportBodyTimeoutMs: number;
    serverRequestTimeoutMs: number;
    serverSocketTimeoutMs: number;
    serverKeepAliveTimeoutMs: number;
    serverHeadersTimeoutMs: number;
    sseKeepAliveIntervalMs: number;
  };
  limits: {
    maxParallelRequests: number;
  };
  requestIds: {
    incomingHeader: string;
    preserveIncoming: boolean;
    generateInternal: boolean;
    responseHeaders: string[];
    errorBodyFields: string[];
  };
  retryPolicies: Array<{
    endpoint: string;
    policy: string;
    requestSafety: RequestSafety;
    idempotent: boolean;
    maxRetries: number;
  }>;
};

function parsePositiveInteger(value: string | undefined): number | undefined {
  if (typeof value !== "string" || value.trim() === "") {
    return undefined;
  }

  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed <= 0) {
    return undefined;
  }

  return parsed;
}

export function resolveUpstreamTimeoutConfig(
  env: NodeJS.ProcessEnv = process.env,
): UpstreamTimeoutConfig {
  const configuredDefaultTimeout =
    parsePositiveInteger(env.OPENAI_PROXY_UPSTREAM_TIMEOUT_MS) ??
    DEFAULT_OPENAI_TIMEOUT_MS;
  const configuredMaxTimeout =
    parsePositiveInteger(env.OPENAI_PROXY_UPSTREAM_MAX_TIMEOUT_MS) ??
    DEFAULT_MAX_OPENAI_TIMEOUT_MS;

  return {
    defaultTimeoutMs: configuredDefaultTimeout,
    maxTimeoutMs: Math.max(configuredMaxTimeout, configuredDefaultTimeout),
  };
}

const upstreamTimeoutConfig = resolveUpstreamTimeoutConfig();

export function resolveTransportTimeoutConfig(
  env: NodeJS.ProcessEnv = process.env,
  upstreamConfig: UpstreamTimeoutConfig = upstreamTimeoutConfig,
): TransportTimeoutConfig {
  const defaultTransportBudgetMs =
    upstreamConfig.maxTimeoutMs + DEFAULT_TRANSPORT_TIMEOUT_GRACE_MS;

  return {
    connectTimeoutMs:
      parsePositiveInteger(env.OPENAI_PROXY_TRANSPORT_CONNECT_TIMEOUT_MS) ??
      DEFAULT_TRANSPORT_CONNECT_TIMEOUT_MS,
    headersTimeoutMs:
      parsePositiveInteger(env.OPENAI_PROXY_TRANSPORT_HEADERS_TIMEOUT_MS) ??
      defaultTransportBudgetMs,
    bodyTimeoutMs:
      parsePositiveInteger(env.OPENAI_PROXY_TRANSPORT_BODY_TIMEOUT_MS) ??
      defaultTransportBudgetMs,
  };
}

const transportTimeoutConfig = resolveTransportTimeoutConfig();

// During a long non-streaming upstream call the client socket is idle for the
// whole wait, so `server.timeout` is what decides whether the proxy still owns
// the socket when an upstream deadline fires. It must outlast every upstream
// deadline by enough margin to classify the failure and write the 504; if it
// does not, Node destroys the socket first and the request is misreported as a
// client cancellation. Operator overrides are clamped up to that floor.
export function resolveServerTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  upstreamConfig: UpstreamTimeoutConfig = upstreamTimeoutConfig,
  transportConfig: TransportTimeoutConfig = transportTimeoutConfig,
): number {
  const latestUpstreamDeadlineMs = Math.max(
    upstreamConfig.maxTimeoutMs,
    transportConfig.headersTimeoutMs,
    transportConfig.bodyTimeoutMs,
  );
  const minimumServerTimeoutMs =
    latestUpstreamDeadlineMs + DEFAULT_SERVER_TIMEOUT_GRACE_MS;

  return Math.max(
    parsePositiveInteger(env.OPENAI_PROXY_SERVER_TIMEOUT_MS) ??
      minimumServerTimeoutMs,
    minimumServerTimeoutMs,
  );
}

// How long an IDLE connection is kept for reuse between requests — unrelated to
// how long one in-flight request may take. These were previously one number, so
// the reuse window silently tracked the upstream maximum and reached ~15 minutes;
// raising the upstream budget must not also make the proxy hoard idle sockets.
export function resolveKeepAliveTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return (
    parsePositiveInteger(env.OPENAI_PROXY_KEEPALIVE_TIMEOUT_MS) ??
    DEFAULT_KEEP_ALIVE_TIMEOUT_MS
  );
}

export const proxyConfig = {
  serverTimeoutMs: resolveServerTimeoutMs(),
  keepAliveTimeoutMs: resolveKeepAliveTimeoutMs(),
  openaiMaxTimeoutMs: upstreamTimeoutConfig.maxTimeoutMs,
  openaiDefaultTimeoutMs: upstreamTimeoutConfig.defaultTimeoutMs,
  transportConnectTimeoutMs: transportTimeoutConfig.connectTimeoutMs,
  transportHeadersTimeoutMs: transportTimeoutConfig.headersTimeoutMs,
  transportBodyTimeoutMs: transportTimeoutConfig.bodyTimeoutMs,
  maxParallelRequests:
    parsePositiveInteger(process.env.OPENAI_PROXY_MAX_PARALLEL_REQUESTS) ??
    DEFAULT_MAX_PARALLEL_REQUESTS,
  overloadRetryAfterSeconds: DEFAULT_OVERLOAD_RETRY_AFTER_SECONDS,
  incomingRequestIdHeader: REQUEST_ID_HEADER_NAME,
  sseKeepAliveIntervalMs:
    parsePositiveInteger(process.env.OPENAI_PROXY_SSE_KEEPALIVE_INTERVAL_MS) ??
    DEFAULT_SSE_KEEP_ALIVE_INTERVAL_MS,
} as const;

export const retryPolicies = {
  unsafeCreate: {
    name: "unsafe_create",
    maxRetries: 0,
    idempotent: false,
    requestSafety: "create",
  },
  safeIdempotent: {
    name: "safe_idempotent",
    maxRetries: DEFAULT_OPENAI_SAFE_RETRIES,
    idempotent: true,
    requestSafety: "safe",
  },
} as const satisfies Record<string, RequestRetryPolicy>;

export const proxyEndpointRetryPolicies = {
  "/openai": retryPolicies.unsafeCreate,
  "/v1/chat/completions": retryPolicies.unsafeCreate,
  "/v1/responses": retryPolicies.unsafeCreate,
  "/openai/audio/transcriptions": retryPolicies.unsafeCreate,
  "/openai/images/generations": retryPolicies.unsafeCreate,
  "/openai/images/edits": retryPolicies.unsafeCreate,
  "/openai2": retryPolicies.unsafeCreate,
  "/openai2/compact": retryPolicies.unsafeCreate,
  "/openai2/input_tokens": retryPolicies.safeIdempotent,
  "/openai2/:response_id": retryPolicies.safeIdempotent,
  "/openai2/:response_id/input_items": retryPolicies.safeIdempotent,
  "/openai2/:response_id/cancel": retryPolicies.unsafeCreate,
  "/embeddings": retryPolicies.unsafeCreate,
  "/anthropic": retryPolicies.unsafeCreate,
  "/anthropic/stream": retryPolicies.unsafeCreate,
} as const satisfies Record<string, RequestRetryPolicy>;

export type ProxyConfigStaleness = Readonly<{
  key: string;
  applied: number;
  configured: number;
}>;

/**
 * Re-resolves the configuration from the CURRENT environment and reports every
 * value that disagrees with what this module froze at evaluation time.
 *
 * This exists because the failure mode it detects is silent. Everything in
 * `proxyConfig` is resolved at module scope, so any future import that pulls this
 * module in before the environment is loaded would revert the service to built-in
 * defaults while still starting cleanly and serving traffic. A non-empty result
 * means the process is running on defaults that its own configuration
 * contradicts.
 */
export function collectStaleProxyConfig(
  env: NodeJS.ProcessEnv = process.env,
): ProxyConfigStaleness[] {
  const upstream = resolveUpstreamTimeoutConfig(env);
  const transport = resolveTransportTimeoutConfig(env, upstream);
  const candidates: Array<[string, number, number]> = [
    [
      "openaiDefaultTimeoutMs",
      proxyConfig.openaiDefaultTimeoutMs,
      upstream.defaultTimeoutMs,
    ],
    [
      "openaiMaxTimeoutMs",
      proxyConfig.openaiMaxTimeoutMs,
      upstream.maxTimeoutMs,
    ],
    [
      "transportConnectTimeoutMs",
      proxyConfig.transportConnectTimeoutMs,
      transport.connectTimeoutMs,
    ],
    [
      "transportHeadersTimeoutMs",
      proxyConfig.transportHeadersTimeoutMs,
      transport.headersTimeoutMs,
    ],
    [
      "transportBodyTimeoutMs",
      proxyConfig.transportBodyTimeoutMs,
      transport.bodyTimeoutMs,
    ],
    [
      "serverTimeoutMs",
      proxyConfig.serverTimeoutMs,
      resolveServerTimeoutMs(env, upstream, transport),
    ],
    [
      "keepAliveTimeoutMs",
      proxyConfig.keepAliveTimeoutMs,
      resolveKeepAliveTimeoutMs(env),
    ],
  ];

  return candidates
    .filter(([, applied, configured]) => applied !== configured)
    .map(([key, applied, configured]) => ({ key, applied, configured }));
}

export function buildRuntimeDiagnosticsSnapshot(
  server: Pick<
    http.Server,
    "requestTimeout" | "timeout" | "keepAliveTimeout" | "headersTimeout"
  >,
): RuntimeDiagnosticsSnapshot {
  return {
    runtime: {
      nodeVersion: process.version,
      undiciVersion: process.versions.undici ?? null,
      transportImplementation: "globalThis.fetch",
    },
    timeouts: {
      defaultUpstreamTimeoutMs: proxyConfig.openaiDefaultTimeoutMs,
      maxUpstreamTimeoutMs: proxyConfig.openaiMaxTimeoutMs,
      transportConnectTimeoutMs: proxyConfig.transportConnectTimeoutMs,
      transportHeadersTimeoutMs: proxyConfig.transportHeadersTimeoutMs,
      transportBodyTimeoutMs: proxyConfig.transportBodyTimeoutMs,
      serverRequestTimeoutMs: server.requestTimeout,
      serverSocketTimeoutMs: server.timeout,
      serverKeepAliveTimeoutMs: server.keepAliveTimeout,
      serverHeadersTimeoutMs: server.headersTimeout,
      sseKeepAliveIntervalMs: proxyConfig.sseKeepAliveIntervalMs,
    },
    limits: {
      maxParallelRequests: proxyConfig.maxParallelRequests,
    },
    requestIds: {
      incomingHeader: proxyConfig.incomingRequestIdHeader,
      preserveIncoming: true,
      generateInternal: true,
      responseHeaders: [
        PROXY_REQUEST_ID_RESPONSE_HEADER,
        INCOMING_REQUEST_ID_RESPONSE_HEADER,
      ],
      errorBodyFields: ["requestId", "incomingRequestId"],
    },
    retryPolicies: Object.entries(proxyEndpointRetryPolicies).map(
      ([endpoint, policy]) => ({
        endpoint,
        policy: policy.name,
        requestSafety: policy.requestSafety,
        idempotent: policy.idempotent,
        maxRetries: policy.maxRetries,
      }),
    ),
  };
}

export type UsageMetrics = {
  promptTokens?: number;
  cachedTokens?: number;
  completionTokens?: number;
};

export class ProxyMetrics {
  requestCount = 0;
  totalRequestTimeMs = 0;
  maxRequestTimeMs = 0;
  maxParallelRequests = 0;
  currentParallelRequests = 0;
  maxPromptTokens = 0;
  maxCachedTokens = 0;
  maxCompletionTokens = 0;
  errorCount = 0;
  overloadCount = 0;
  cancelledRequestCount = 0;

  beginRequest(): void {
    this.currentParallelRequests += 1;
    this.maxParallelRequests = Math.max(
      this.maxParallelRequests,
      this.currentParallelRequests,
    );
  }

  endRequest(): void {
    this.currentParallelRequests = Math.max(
      0,
      this.currentParallelRequests - 1,
    );
  }

  recordSuccess(durationMs: number, usage?: UsageMetrics): void {
    this.requestCount += 1;
    this.totalRequestTimeMs += durationMs;
    this.maxRequestTimeMs = Math.max(this.maxRequestTimeMs, durationMs);

    if (!usage) {
      return;
    }

    this.maxPromptTokens = Math.max(
      this.maxPromptTokens,
      usage.promptTokens ?? 0,
    );
    this.maxCachedTokens = Math.max(
      this.maxCachedTokens,
      usage.cachedTokens ?? 0,
    );
    this.maxCompletionTokens = Math.max(
      this.maxCompletionTokens,
      usage.completionTokens ?? 0,
    );
  }

  recordError(): void {
    this.errorCount += 1;
  }

  recordOverload(): void {
    this.overloadCount += 1;
  }

  recordCancellation(): void {
    this.cancelledRequestCount += 1;
  }
}

export const metrics = new ProxyMetrics();

export type ConcurrencyLease = {
  release: () => void;
};

export class ConcurrencyLimiter {
  private current = 0;

  constructor(private readonly maxParallelRequests: number) {}

  tryAcquire(): ConcurrencyLease | null {
    if (this.current >= this.maxParallelRequests) {
      return null;
    }

    this.current += 1;
    metrics.beginRequest();
    let released = false;

    return {
      release: () => {
        if (released) {
          return;
        }

        released = true;
        this.current -= 1;
        metrics.endRequest();
      },
    };
  }
}

export const concurrencyLimiter = new ConcurrencyLimiter(
  proxyConfig.maxParallelRequests,
);

export type TimeoutSource = "default" | "provided" | "invalid" | "clamped";

// Timeout detail returned to callers on error: which timer fired, the window
// actually applied to the upstream call, where that window came from, and — when
// the caller asked for more than the proxy allows — what it originally requested.
// Field names match the context fields and the response headers they mirror.
export type TimeoutDiagnostics = {
  timeoutOrigin?: TimeoutOrigin;
  effectiveTimeoutMs?: number;
  timeoutSource?: TimeoutSource;
  requestedTimeoutMs?: number;
};

export type OpenAIRequestOptions = {
  timeout: number;
  maxRetries: number;
  signal: AbortSignal;
};

export type ResultCategory =
  | "success"
  | "validation_error"
  | "forbidden"
  | "proxy_overloaded"
  | "upstream_api_error"
  | "upstream_timeout"
  | "upstream_transport"
  | "client_cancelled"
  | "internal_error";

export type RequestContext = {
  requestId: string;
  incomingRequestId?: string;
  openaiRequestId?: string;
  endpoint: string;
  method: string;
  startedAt: number;
  startedAtIso: string;
  abortController: AbortController;
  effectiveTimeoutMs: number;
  requestedTimeoutMs?: number;
  timeoutSource: TimeoutSource;
  model?: string;
  stream: boolean;
  retryPolicyName: string;
  maxRetries: number;
  requestSafety: RequestSafety;
  retryCount: number;
  capturedFailure?: CapturedFailureDiagnostics;
  upstreamDeadlineAt?: number;
  /**
   * Set once the concurrency gate has admitted the request, i.e. upstream work is
   * about to be dispatched under the resolved window. A capacity rejection is
   * raised AFTER the timeout is resolved but BEFORE anything reaches upstream, so
   * a resolved window alone is not evidence that a window was ever applied.
   */
  upstreamDispatchAuthorized: boolean;
  socketClosed: boolean;
  disconnectReason?: string;
  disconnectCause?: DisconnectCause;
  overload: boolean;
  cancellation: boolean;
  upstreamAbortAttempted: boolean;
  upstreamAbortSucceeded: boolean;
  addAbortHandler: (handler: () => void) => void;
  setResponseHeader: (name: string, value: string) => void;
  cleanup: () => void;
};

type RequestContextOptions = {
  endpoint: string;
  method: string;
  stream?: boolean;
  model?: string;
};

function readSingleHeaderValue(
  headerValue: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(headerValue)) {
    const value = headerValue.find(
      (candidate) => typeof candidate === "string" && candidate.trim() !== "",
    );

    return value?.trim();
  }

  if (typeof headerValue === "string" && headerValue.trim() !== "") {
    return headerValue.trim();
  }

  return undefined;
}

function readIncomingRequestId(
  headers: http.IncomingHttpHeaders,
): string | undefined {
  return readSingleHeaderValue(headers[proxyConfig.incomingRequestIdHeader]);
}

function setCorrelationResponseHeaders(
  res: http.ServerResponse,
  context: RequestContext,
): void {
  res.setHeader(PROXY_REQUEST_ID_RESPONSE_HEADER, context.requestId);

  if (context.incomingRequestId) {
    res.setHeader(
      INCOMING_REQUEST_ID_RESPONSE_HEADER,
      context.incomingRequestId,
    );
  }
}

// True once no upstream attempt for this request could still be in flight:
// the per-attempt budget times every attempt the retry policy allows.
function hasUpstreamDeadlineElapsed(context: RequestContext): boolean {
  return (
    context.upstreamDeadlineAt !== undefined &&
    Date.now() >= context.upstreamDeadlineAt
  );
}

export function createRequestContext(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: RequestContextOptions,
): RequestContext {
  const abortHandlers = new Set<() => void>();
  const abortController = new AbortController();
  const incomingRequestId = readIncomingRequestId(req.headers);
  let cleanedUp = false;
  let socketTeardownTimer: NodeJS.Timeout | undefined;

  const context: RequestContext = {
    requestId: randomUUID(),
    incomingRequestId,
    endpoint: options.endpoint,
    method: options.method,
    startedAt: Date.now(),
    startedAtIso: new Date().toISOString(),
    abortController,
    effectiveTimeoutMs: proxyConfig.openaiDefaultTimeoutMs,
    timeoutSource: "default",
    model: options.model,
    stream: options.stream ?? false,
    retryPolicyName: retryPolicies.unsafeCreate.name,
    maxRetries: retryPolicies.unsafeCreate.maxRetries,
    requestSafety: retryPolicies.unsafeCreate.requestSafety,
    retryCount: 0,
    capturedFailure: undefined,
    upstreamDispatchAuthorized: false,
    socketClosed: false,
    overload: false,
    cancellation: false,
    upstreamAbortAttempted: false,
    upstreamAbortSucceeded: false,
    addAbortHandler: (handler: () => void) => {
      abortHandlers.add(handler);
    },
    // Lets code that only holds the context — buildOpenAIRequestOptions, the
    // error path — stamp response headers without taking a reference to `res`.
    // `headersSent` is part of the guard because setHeader throws once the head
    // is on the wire, which is reachable on the streaming error path.
    setResponseHeader: (name: string, value: string) => {
      if (res.writableEnded || res.destroyed || res.headersSent) {
        return;
      }

      res.setHeader(name, value);
    },
    cleanup: () => {
      if (cleanedUp) {
        return;
      }

      cleanedUp = true;
      req.off("aborted", onRequestAborted);
      res.off("close", onResponseClose);
      res.off("timeout", onResponseTimeout);

      if (socketTeardownTimer) {
        clearTimeout(socketTeardownTimer);
        socketTeardownTimer = undefined;
      }

      abortHandlers.clear();
    },
  };

  setCorrelationResponseHeaders(res, context);

  const handleDisconnect = (reason: string, cause: DisconnectCause) => {
    if (context.socketClosed) {
      return;
    }

    context.socketClosed = true;
    context.cancellation = cause === "client";
    context.disconnectReason = reason;
    context.disconnectCause = cause;
    context.upstreamAbortAttempted =
      !abortController.signal.aborted || abortHandlers.size > 0;

    let upstreamAbortSucceeded = true;

    for (const abortHandler of abortHandlers) {
      try {
        abortHandler();
      } catch {
        upstreamAbortSucceeded = false;
      }
    }

    if (!abortController.signal.aborted) {
      abortController.abort();
    }

    context.upstreamAbortSucceeded = upstreamAbortSucceeded;

    const disconnectPayload = {
      requestId: context.requestId,
      incomingRequestId: context.incomingRequestId,
      endpoint: context.endpoint,
      method: context.method,
      model: context.model,
      stream: context.stream,
      effectiveTimeoutMs: context.effectiveTimeoutMs,
      timeoutSource: context.timeoutSource,
      durationMs: Date.now() - context.startedAt,
      reason,
      disconnectCause: cause,
      upstreamAbortAttempted: context.upstreamAbortAttempted,
      upstreamAbortSucceeded: context.upstreamAbortSucceeded,
    };

    if (cause === "client") {
      metrics.recordCancellation();
      logInfoEvent("proxy.request.cancelled", disconnectPayload);
      return;
    }

    logErrorEvent("proxy.request.socket_timeout", {
      ...disconnectPayload,
      serverTimeoutMs: proxyConfig.serverTimeoutMs,
      upstreamDeadlineAt: context.upstreamDeadlineAt,
    });
  };

  const onRequestAborted = () => {
    // The request message is incomplete, so this is the client cutting its own
    // upload — never the proxy's socket cap, which can only fire once the
    // request has been fully received.
    handleDisconnect("request_aborted", "client");
  };

  const onResponseClose = () => {
    if (res.writableFinished) {
      return;
    }

    // A bare close is indistinguishable from a client hangup at the socket
    // level, but one that lands after every upstream attempt could have timed
    // out is an intermediary cap, not a user walking away.
    handleDisconnect(
      "response_closed",
      hasUpstreamDeadlineElapsed(context)
        ? "upstream_deadline_elapsed"
        : "client",
    );
  };

  // Registering this listener suppresses Node's default socket destroy on
  // inactivity, so the proxy keeps the socket long enough to classify and write
  // a 504 instead of the client seeing a bare reset. The grace timer below
  // restores the teardown guarantee if the error path never settles.
  const onResponseTimeout = () => {
    handleDisconnect("server_socket_timeout", "proxy_socket_timeout");

    socketTeardownTimer = setTimeout(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    }, SOCKET_TIMEOUT_TEARDOWN_GRACE_MS);
    socketTeardownTimer.unref();
  };

  req.on("aborted", onRequestAborted);
  res.on("close", onResponseClose);
  res.on("timeout", onResponseTimeout);

  return context;
}

export type NormalizedTimeout = {
  timeoutMs: number;
  source: TimeoutSource;
  requestedTimeoutMs?: number;
};

export function normalizeTimeout(rawTimeout: unknown): NormalizedTimeout {
  if (rawTimeout === undefined || rawTimeout === null) {
    return {
      timeoutMs: proxyConfig.openaiDefaultTimeoutMs,
      source: "default",
    };
  }

  if (typeof rawTimeout === "string" && rawTimeout.trim() === "") {
    return {
      timeoutMs: proxyConfig.openaiDefaultTimeoutMs,
      source: "invalid",
    };
  }

  const rawParsed =
    typeof rawTimeout === "number"
      ? rawTimeout
      : typeof rawTimeout === "string"
        ? Number(rawTimeout)
        : Number.NaN;

  if (!Number.isFinite(rawParsed) || rawParsed <= 0) {
    return {
      timeoutMs: proxyConfig.openaiDefaultTimeoutMs,
      source: "invalid",
    };
  }

  const parsedTimeout = Math.trunc(rawParsed);

  if (parsedTimeout > proxyConfig.openaiMaxTimeoutMs) {
    return {
      timeoutMs: proxyConfig.openaiMaxTimeoutMs,
      source: "clamped",
      requestedTimeoutMs: parsedTimeout,
    };
  }

  return {
    timeoutMs: parsedTimeout,
    source: "provided",
    requestedTimeoutMs: parsedTimeout,
  };
}

export function buildOpenAIRequestOptions(
  context: RequestContext,
  rawTimeout: unknown,
  retryPolicy: RequestRetryPolicy,
): OpenAIRequestOptions {
  const normalizedTimeout = normalizeTimeout(rawTimeout);

  context.effectiveTimeoutMs = normalizedTimeout.timeoutMs;
  context.timeoutSource = normalizedTimeout.source;
  context.requestedTimeoutMs = normalizedTimeout.requestedTimeoutMs;
  context.retryPolicyName = retryPolicy.name;
  context.maxRetries = retryPolicy.maxRetries;
  context.requestSafety = retryPolicy.requestSafety;
  context.capturedFailure = undefined;
  context.openaiRequestId = undefined;
  // The SDK applies `timeout` per attempt, so the worst-case wall-clock deadline
  // spans every attempt the policy permits. Taking the latest possible deadline
  // keeps disconnect attribution conservative: a close mid-retry still reads as
  // a client hangup rather than an elapsed upstream deadline.
  context.upstreamDeadlineAt =
    Date.now() + normalizedTimeout.timeoutMs * (retryPolicy.maxRetries + 1);

  context.setResponseHeader(
    TIMEOUT_RESPONSE_HEADERS.upstreamTimeoutMs,
    String(normalizedTimeout.timeoutMs),
  );
  context.setResponseHeader(
    TIMEOUT_RESPONSE_HEADERS.timeoutSource,
    normalizedTimeout.source,
  );
  context.setResponseHeader(
    TIMEOUT_RESPONSE_HEADERS.fetchTimeoutMs,
    String(proxyConfig.transportHeadersTimeoutMs),
  );

  if (normalizedTimeout.requestedTimeoutMs !== undefined) {
    context.setResponseHeader(
      TIMEOUT_RESPONSE_HEADERS.requestedTimeoutMs,
      String(normalizedTimeout.requestedTimeoutMs),
    );
  }

  return {
    timeout: normalizedTimeout.timeoutMs,
    maxRetries: retryPolicy.maxRetries,
    signal: context.abortController.signal,
  };
}

type OpenAIAuthOverrides = {
  openai_api_key?: string;
  project?: string;
  organization?: string;
};

function sanitizeLogMessage(message: string): string {
  const sanitized = sanitizeForLog(message);

  return typeof sanitized === "string" ? sanitized : JSON.stringify(sanitized);
}

function getErrorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

function getErrorCause(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("cause" in error)) {
    return undefined;
  }

  return (error as { cause?: unknown }).cause;
}

function getErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();

  while (
    typeof current === "object" &&
    current !== null &&
    !seen.has(current)
  ) {
    seen.add(current);

    const code = (current as { code?: unknown }).code;

    if (typeof code === "string" && code !== "") {
      return code;
    }

    current = getErrorCause(current);
  }

  return undefined;
}

function getTopLevelErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return sanitizeLogMessage(error.message);
  }

  return sanitizeLogMessage(String(error));
}

function getErrorCauseChain(error: unknown): SanitizedCauseEntry[] {
  const causeChain: SanitizedCauseEntry[] = [];
  let current = getErrorCause(error);
  const seen = new Set<unknown>();

  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);

    if (current instanceof Error) {
      causeChain.push({
        ...(current.name ? { name: current.name } : {}),
        ...(getErrorCode(current) ? { code: getErrorCode(current) } : {}),
        message: sanitizeLogMessage(current.message),
      });
      current = getErrorCause(current);
      continue;
    }

    if (typeof current === "object") {
      const candidate = current as {
        name?: unknown;
        code?: unknown;
        message?: unknown;
      };

      causeChain.push({
        ...(typeof candidate.name === "string" && candidate.name !== ""
          ? { name: candidate.name }
          : {}),
        ...(typeof candidate.code === "string" && candidate.code !== ""
          ? { code: candidate.code }
          : {}),
        message:
          typeof candidate.message === "string"
            ? sanitizeLogMessage(candidate.message)
            : sanitizeLogMessage(String(current)),
      });

      current = getErrorCause(current);
      continue;
    }

    causeChain.push({ message: sanitizeLogMessage(String(current)) });
    break;
  }

  return causeChain;
}

export function summarizeErrorDetails(error: unknown): ErrorDetailsSummary {
  return {
    name: getErrorName(error),
    code: getErrorCode(error),
    message: getTopLevelErrorMessage(error),
    causeChain: getErrorCauseChain(error),
  };
}

function getErrorText(error: unknown): string {
  const details = summarizeErrorDetails(error);
  const messageParts = [
    details.message,
    ...details.causeChain.map((entry) => entry.message),
  ];

  return messageParts.join(" ").trim();
}

function captureOpenAIResponseMetadata(
  context: RequestContext,
  response: Response,
): void {
  const openaiRequestId = response.headers.get("x-request-id");

  if (openaiRequestId) {
    context.openaiRequestId = openaiRequestId;
  }
}

function inferTimeoutOrigin(
  error: unknown,
  context: RequestContext,
  requestSignalAborted: boolean,
): TimeoutOrigin | undefined {
  const errorCode = getErrorCode(error);

  if (errorCode === "UND_ERR_CONNECT_TIMEOUT") {
    return "undici_connect_timeout";
  }

  if (errorCode === "UND_ERR_HEADERS_TIMEOUT") {
    return "undici_headers_timeout";
  }

  if (errorCode === "UND_ERR_BODY_TIMEOUT") {
    return "undici_body_timeout";
  }

  // Deliberately `socketClosed`, not `disconnectCause !== "client"`: whenever a
  // socket close made the proxy abort upstream work, the resulting abort error is
  // the proxy's own, so it is never evidence that the SDK's timer fired. A
  // genuine SDK timeout that coincided with a close is still attributed, because
  // `resolveTimeoutOrigin` matches the typed `APIConnectionTimeoutError` before
  // reaching this heuristic.
  if (
    requestSignalAborted &&
    isAbortLikeError(error) &&
    !context.socketClosed
  ) {
    return "openai_sdk_timeout";
  }

  if (isTimeoutLikeTransportError(error)) {
    return "unknown_timeout";
  }

  return undefined;
}

function captureFailureDiagnostics(
  context: RequestContext,
  error: unknown,
  signal: AbortSignal | null | undefined,
): CapturedFailureDiagnostics | undefined {
  if (context.socketClosed && isAbortLikeError(error)) {
    context.capturedFailure = undefined;
    return undefined;
  }

  const errorDetails = summarizeErrorDetails(error);
  const timeoutOrigin = inferTimeoutOrigin(
    error,
    context,
    signal?.aborted === true,
  );
  const capturedFailure: CapturedFailureDiagnostics = {
    category: timeoutOrigin ? "timeout" : "transport",
    timeoutOrigin,
    errorName: errorDetails.name,
    errorCode: errorDetails.code,
    message: errorDetails.message,
    causeChain: errorDetails.causeChain,
  };

  context.capturedFailure = capturedFailure;
  return capturedFailure;
}

function readHeaderValue(
  headers: HeadersInit | undefined,
  name: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }

  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }

  if (Array.isArray(headers)) {
    const entry = headers.find(
      ([headerName]) => headerName.toLowerCase() === name.toLowerCase(),
    );

    return entry?.[1];
  }

  const record = headers as Record<string, string>;

  for (const [headerName, value] of Object.entries(record)) {
    if (headerName.toLowerCase() === name.toLowerCase()) {
      return value;
    }
  }

  return undefined;
}

function extractRetryAttempt(headers: HeadersInit | undefined): number {
  const retryHeader = readHeaderValue(headers, "x-stainless-retry-count");

  if (!retryHeader) {
    return 0;
  }

  const retryAttempt = Number(retryHeader);

  return Number.isFinite(retryAttempt) && retryAttempt >= 0 ? retryAttempt : 0;
}

export function createOpenAIClient(
  auth: OpenAIAuthOverrides,
  context: RequestContext,
): OpenAI {
  return new OpenAI({
    apiKey: auth.openai_api_key || (process.env.OPENAI_API_KEY as string),
    project: auth.project || (process.env.OPENAI_PROJECT_KEY ?? null),
    organization: auth.organization ?? null,
    timeout: proxyConfig.openaiDefaultTimeoutMs,
    maxRetries: 0,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const attempt = extractRetryAttempt(init?.headers) + 1;

      if (attempt > 1) {
        context.retryCount = Math.max(context.retryCount, attempt - 1);

        logInfoEvent("proxy.request.retry", {
          requestId: context.requestId,
          incomingRequestId: context.incomingRequestId,
          endpoint: context.endpoint,
          method: context.method,
          model: context.model,
          stream: context.stream,
          requestedTimeoutMs: context.requestedTimeoutMs,
          effectiveTimeoutMs: context.effectiveTimeoutMs,
          retryPolicy: context.retryPolicyName,
          maxRetries: context.maxRetries,
          attempt,
        });
      }

      try {
        const response = await globalThis.fetch(input, init);

        context.capturedFailure = undefined;
        captureOpenAIResponseMetadata(context, response);

        if (attempt > 1) {
          logInfoEvent("proxy.request.retry_result", {
            requestId: context.requestId,
            incomingRequestId: context.incomingRequestId,
            endpoint: context.endpoint,
            method: context.method,
            attempt,
            upstreamStatus: response.status,
            openaiRequestId: context.openaiRequestId,
          });
        }

        return response;
      } catch (error: unknown) {
        const capturedFailure = captureFailureDiagnostics(
          context,
          error,
          init?.signal,
        );

        if (attempt > 1) {
          logErrorEvent("proxy.request.retry_result", {
            requestId: context.requestId,
            incomingRequestId: context.incomingRequestId,
            endpoint: context.endpoint,
            method: context.method,
            attempt,
            timeoutOrigin: capturedFailure?.timeoutOrigin,
            errorName: capturedFailure?.errorName,
            errorCode: capturedFailure?.errorCode,
            errorMessage: capturedFailure?.message,
            errorCauseChain: capturedFailure?.causeChain,
          });
        }

        throw error;
      }
    },
  });
}

export class ProxyRequestError extends Error {
  constructor(
    readonly status: number,
    readonly type: ResultCategory,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ProxyRequestError";
  }
}

export function badRequestError(message: string): ProxyRequestError {
  return new ProxyRequestError(
    400,
    "validation_error",
    "OPENAI_PROXY_BAD_REQUEST",
    message,
  );
}

export function ensureSecurityKey(securityKey: unknown): void {
  const expected = process.env.SECURITY_KEY;
  if (!expected?.trim() || securityKey !== expected) {
    throw forbiddenError();
  }
}

export function forbiddenError(message = "Forbidden"): ProxyRequestError {
  return new ProxyRequestError(
    403,
    "forbidden",
    "OPENAI_PROXY_FORBIDDEN",
    message,
  );
}

export function unauthorizedError(message = "Unauthorized"): ProxyRequestError {
  return new ProxyRequestError(
    401,
    "forbidden",
    "OPENAI_PROXY_UNAUTHORIZED",
    message,
  );
}

export function overloadError(message: string): ProxyRequestError {
  return new ProxyRequestError(
    503,
    "proxy_overloaded",
    "OPENAI_PROXY_OVERLOADED",
    message,
    proxyConfig.overloadRetryAfterSeconds,
  );
}

type UpstreamErrorDetails = {
  status?: number;
  requestId?: string | null;
  type?: string | null;
  code?: string | null;
  param?: string | null;
};

export type ClassifiedProxyError = {
  status: number;
  type: ResultCategory;
  code: string;
  message: string;
  timeoutOrigin?: TimeoutOrigin;
  retryAfterSeconds?: number;
  upstream?: UpstreamErrorDetails;
  suppressResponse: boolean;
};

function isAbortLikeError(error: unknown): boolean {
  return (
    error instanceof OpenAI.APIUserAbortError ||
    error instanceof Anthropic.APIUserAbortError ||
    (error instanceof Error && error.name === "AbortError") ||
    getErrorCode(error) === "ABORT_ERR"
  );
}

function isTimeoutLikeTransportError(error: unknown): boolean {
  const errorCode = getErrorCode(error);

  if (
    errorCode === "ETIMEDOUT" ||
    errorCode === "ESOCKETTIMEDOUT" ||
    errorCode === "UND_ERR_CONNECT_TIMEOUT" ||
    errorCode === "UND_ERR_HEADERS_TIMEOUT" ||
    errorCode === "UND_ERR_BODY_TIMEOUT"
  ) {
    return true;
  }

  return /timed? ?out|headers timeout|connect timeout/i.test(
    getErrorText(error),
  );
}

function isTransportLikeError(error: unknown): boolean {
  const errorCode = getErrorCode(error);

  if (
    errorCode === "ECONNRESET" ||
    errorCode === "ECONNREFUSED" ||
    errorCode === "EPIPE" ||
    errorCode === "ENOTFOUND" ||
    errorCode === "EAI_AGAIN" ||
    errorCode === "ERR_TLS_CERT_ALTNAME_INVALID" ||
    errorCode?.startsWith("CERT_") === true ||
    errorCode?.startsWith("ERR_TLS") === true ||
    errorCode === "UND_ERR_SOCKET"
  ) {
    return true;
  }

  return /fetch failed|socket|connection reset|dns|tls|certificate/i.test(
    getErrorText(error),
  );
}

function resolveTimeoutOrigin(
  error: unknown,
  context: RequestContext,
): TimeoutOrigin | undefined {
  if (context.capturedFailure?.timeoutOrigin) {
    return context.capturedFailure.timeoutOrigin;
  }

  if (error instanceof OpenAI.APIConnectionTimeoutError) {
    return "openai_sdk_timeout";
  }

  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return "anthropic_sdk_timeout";
  }

  return inferTimeoutOrigin(
    error,
    context,
    context.abortController.signal.aborted,
  );
}

export function classifyProxyError(
  error: unknown,
  context: RequestContext,
): ClassifiedProxyError {
  if (
    context.socketClosed ||
    (isAbortLikeError(error) && context.abortController.signal.aborted)
  ) {
    // A socket that the proxy's own inbound cap tore down is a gateway timeout,
    // not a client cancellation. The socket survives here because the response
    // "timeout" listener suppressed Node's destroy, so the 504 is still
    // writable — hence suppressResponse stays false.
    if (context.disconnectCause === "proxy_socket_timeout") {
      return {
        status: 504,
        type: "upstream_timeout",
        code: "OPENAI_PROXY_SOCKET_TIMEOUT",
        message:
          "Inbound socket timed out before the upstream response completed",
        timeoutOrigin: "proxy_socket_timeout",
        suppressResponse: false,
      };
    }

    if (context.disconnectCause === "upstream_deadline_elapsed") {
      return {
        status: 504,
        type: "upstream_timeout",
        code: "OPENAI_PROXY_TIMEOUT",
        message: "Timeout while waiting for upstream response",
        timeoutOrigin:
          resolveTimeoutOrigin(error, context) ?? "unknown_timeout",
        suppressResponse: false,
      };
    }

    return {
      status: 499,
      type: "client_cancelled",
      code: "OPENAI_PROXY_CLIENT_CLOSED",
      message: "Client disconnected while the proxy was processing the request",
      suppressResponse: true,
    };
  }

  if (error instanceof ProxyRequestError) {
    return {
      status: error.status,
      type: error.type,
      code: error.code,
      message: error.message,
      retryAfterSeconds: error.retryAfterSeconds,
      suppressResponse: false,
    };
  }

  if (error instanceof SyntaxError) {
    return {
      status: 400,
      type: "validation_error",
      code: "OPENAI_PROXY_BAD_REQUEST",
      message: "Malformed JSON request body",
      suppressResponse: false,
    };
  }

  if (
    context.capturedFailure?.category === "timeout" ||
    error instanceof OpenAI.APIConnectionTimeoutError ||
    error instanceof Anthropic.APIConnectionTimeoutError ||
    isTimeoutLikeTransportError(error)
  ) {
    return {
      status: 504,
      type: "upstream_timeout",
      code: "OPENAI_PROXY_TIMEOUT",
      message: "Timeout while waiting for upstream response",
      timeoutOrigin: resolveTimeoutOrigin(error, context),
      suppressResponse: false,
    };
  }

  if (
    context.capturedFailure?.category === "transport" ||
    error instanceof OpenAI.APIConnectionError ||
    error instanceof Anthropic.APIConnectionError ||
    isTransportLikeError(error)
  ) {
    return {
      status: 502,
      type: "upstream_transport",
      code: "OPENAI_PROXY_TRANSPORT",
      message: "Transport failure while contacting upstream API",
      suppressResponse: false,
    };
  }

  if (error instanceof OpenAI.APIError) {
    return {
      status: error.status ?? 500,
      type: "upstream_api_error",
      code: "OPENAI_PROXY_UPSTREAM_API_ERROR",
      message: error.message,
      upstream: {
        status: error.status,
        requestId: error.requestID ?? context.openaiRequestId ?? null,
        type: error.type ?? null,
        code: error.code ?? null,
        ...(context.endpoint === "/v1/responses"
          ? { param: error.param ?? null }
          : {}),
      },
      suppressResponse: false,
    };
  }

  if (error instanceof Anthropic.APIError) {
    return {
      status: error.status ?? 500,
      type: "upstream_api_error",
      code: "OPENAI_PROXY_UPSTREAM_API_ERROR",
      message: error.message,
      upstream: {
        status: error.status,
        requestId: error.requestID ?? null,
        type: error.type ?? null,
        code: null,
      },
      suppressResponse: false,
    };
  }

  return {
    status: 500,
    type: "internal_error",
    code: "OPENAI_PROXY_INTERNAL",
    message: "Internal proxy error",
    suppressResponse: false,
  };
}

// The proxy knows which timer fired and what window it applied, so it reports
// both rather than leaving callers to re-derive the budget from configuration.
// Gated on an applied upstream budget: a request that failed before its timeout
// was resolved must not report a window it never used.
function buildTimeoutDiagnostics(
  context: RequestContext,
  classifiedError: ClassifiedProxyError,
): TimeoutDiagnostics {
  const windowApplied =
    context.upstreamDeadlineAt !== undefined &&
    context.upstreamDispatchAuthorized;

  return {
    ...(classifiedError.timeoutOrigin
      ? { timeoutOrigin: classifiedError.timeoutOrigin }
      : {}),
    ...(windowApplied
      ? {
          effectiveTimeoutMs: context.effectiveTimeoutMs,
          timeoutSource: context.timeoutSource,
          ...(context.requestedTimeoutMs !== undefined
            ? { requestedTimeoutMs: context.requestedTimeoutMs }
            : {}),
        }
      : {}),
  };
}

function buildErrorBody(
  context: RequestContext,
  classifiedError: ClassifiedProxyError,
): Record<string, unknown> {
  return {
    error: {
      message: classifiedError.message,
      type: classifiedError.type,
      code: classifiedError.code,
      requestId: context.requestId,
      ...(context.incomingRequestId
        ? { incomingRequestId: context.incomingRequestId }
        : {}),
      ...buildTimeoutDiagnostics(context, classifiedError),
      ...(classifiedError.upstream
        ? { upstream: classifiedError.upstream }
        : {}),
    },
  };
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): boolean {
  if (res.writableEnded || res.destroyed) {
    return false;
  }

  res.writeHead(status, {
    "Content-Type": "application/json",
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload, null, 2));

  return true;
}

export function sendSseHeaders(res: http.ServerResponse): boolean {
  if (res.writableEnded || res.destroyed) {
    return false;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();

  return true;
}

export function writeSseEvent(
  res: http.ServerResponse,
  payload: unknown,
): boolean {
  if (res.writableEnded || res.destroyed) {
    return false;
  }

  res.write(`data: ${JSON.stringify(payload)}\n\n`);
  return !res.destroyed;
}

export type SseKeepAlive = {
  touch: () => void;
  stop: () => void;
};

// Writes an SSE comment line every interval while no upstream event has been
// forwarded, so middle hops with read timeouts do not kill the stream during
// long silent reasoning phases. Comment lines are ignored by SSE parsers.
export function startSseKeepAlive(res: http.ServerResponse): SseKeepAlive {
  let eventForwardedSinceLastTick = false;

  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(timer);
      return;
    }

    if (eventForwardedSinceLastTick) {
      eventForwardedSinceLastTick = false;
      return;
    }

    res.write(": keep-alive\n\n");
  }, proxyConfig.sseKeepAliveIntervalMs);

  timer.unref();

  return {
    touch: () => {
      eventForwardedSinceLastTick = true;
    },
    stop: () => {
      clearInterval(timer);
    },
  };
}

export function endSse(res: http.ServerResponse): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }

  res.write("data: [DONE]\n\n");
  res.end();
}

function sendSseError(
  res: http.ServerResponse,
  context: RequestContext,
  classifiedError: ClassifiedProxyError,
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }

  res.write(
    `event: error\ndata: ${JSON.stringify(buildErrorBody(context, classifiedError))}\n\n`,
  );
  res.end();
}

export function summarizeError(error: unknown): unknown {
  const errorDetails = summarizeErrorDetails(error);

  return {
    ...(errorDetails.name ? { name: errorDetails.name } : {}),
    ...(errorDetails.code ? { code: errorDetails.code } : {}),
    message: errorDetails.message,
    ...(errorDetails.causeChain.length > 0
      ? { causeChain: errorDetails.causeChain }
      : {}),
  };
}

function logCompletion(
  context: RequestContext,
  status: number,
  resultCategory: ResultCategory,
  extras: Record<string, unknown> = {},
): void {
  const payload = {
    requestId: context.requestId,
    incomingRequestId: context.incomingRequestId,
    openaiRequestId: context.openaiRequestId,
    endpoint: context.endpoint,
    method: context.method,
    model: context.model,
    stream: context.stream,
    effectiveTimeoutMs: context.effectiveTimeoutMs,
    timeoutSource: context.timeoutSource,
    requestedTimeoutMs: context.requestedTimeoutMs,
    retryPolicy: context.retryPolicyName,
    maxRetries: context.maxRetries,
    requestSafety: context.requestSafety,
    startTime: context.startedAtIso,
    durationMs: Date.now() - context.startedAt,
    httpStatus: status,
    resultCategory,
    retryCount: context.retryCount,
    overload: context.overload,
    cancellation: context.cancellation,
    socketClosed: context.socketClosed,
    disconnectReason: context.disconnectReason,
    disconnectCause: context.disconnectCause,
    ...extras,
  };

  if (
    resultCategory === "success" ||
    resultCategory === "validation_error" ||
    resultCategory === "forbidden" ||
    resultCategory === "client_cancelled"
  ) {
    logInfoEvent("proxy.request.complete", payload);
    return;
  }

  logErrorEvent("proxy.request.complete", payload);
}

export function finalizeSuccessfulRequest(
  context: RequestContext,
  status: number,
  usage?: UsageMetrics,
  extras: Record<string, unknown> = {},
): void {
  metrics.recordSuccess(Date.now() - context.startedAt, usage);
  logCompletion(context, status, "success", extras);
}

export function handleRequestError(
  context: RequestContext,
  res: http.ServerResponse,
  error: unknown,
): ClassifiedProxyError {
  const classifiedError = classifyProxyError(error, context);
  const errorDetails = summarizeErrorDetails(error);
  const openaiRequestId =
    classifiedError.upstream?.requestId ?? context.openaiRequestId;

  if (classifiedError.type === "proxy_overloaded") {
    metrics.recordOverload();
    context.overload = true;
  }

  if (classifiedError.type !== "client_cancelled") {
    metrics.recordError();
  }

  // Also a header, not only a body field: a caller's HTTP-error path reads
  // headers reliably but does not always parse the error body.
  if (classifiedError.timeoutOrigin) {
    context.setResponseHeader(
      TIMEOUT_RESPONSE_HEADERS.timeoutOrigin,
      classifiedError.timeoutOrigin,
    );
  }

  if (!classifiedError.suppressResponse) {
    if (context.stream && res.headersSent) {
      sendSseError(res, context, classifiedError);
    } else {
      sendJson(
        res,
        classifiedError.status,
        buildErrorBody(context, classifiedError),
        classifiedError.retryAfterSeconds
          ? { "Retry-After": String(classifiedError.retryAfterSeconds) }
          : {},
      );
    }
  }

  logCompletion(context, classifiedError.status, classifiedError.type, {
    openaiRequestId,
    timeoutOrigin: classifiedError.timeoutOrigin,
    errorName: errorDetails.name,
    errorCode: errorDetails.code,
    errorMessage: errorDetails.message,
    errorCauseChain:
      errorDetails.causeChain.length > 0 ? errorDetails.causeChain : undefined,
    ...(classifiedError.upstream ? { upstream: classifiedError.upstream } : {}),
  });

  return classifiedError;
}
