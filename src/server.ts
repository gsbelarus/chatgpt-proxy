// MUST stay first: loads .env before any module that reads process.env while
// being evaluated. See src/loadEnv.ts.
import "./loadEnv.js";
import http from "http";
import { finished } from "node:stream/promises";
import OpenAI, { toFile } from "openai";
import Anthropic from "@anthropic-ai/sdk";
import Busboy from "busboy";
import { handleClientMetadata } from "./clientMetadata.js";
import { readImageInput, type ImageEndpoint } from "./imageInput.js";
import { AudioResponseFormat } from "openai/resources";
import type { ChatCompletionCreateParamsNonStreaming } from "openai/resources/chat/completions";
import type {
  ResponseCreateParamsNonStreaming,
  ResponseIncludable,
} from "openai/resources/responses/responses";
import type {
  MessageCreateParamsNonStreaming,
  MessageCreateParamsStreaming,
} from "@anthropic-ai/sdk/resources/messages";

import {
  badRequestError,
  buildRuntimeDiagnosticsSnapshot,
  buildOpenAIRequestOptions,
  concurrencyLimiter,
  createOpenAIClient,
  createRequestContext,
  endSse,
  ensureSecurityKey,
  finalizeSuccessfulRequest,
  handleRequestError,
  metrics,
  overloadError,
  proxyEndpointRetryPolicies,
  ProxyRequestError,
  proxyConfig,
  sendJson,
  sendSseHeaders,
  startSseKeepAlive,
  TIMEOUT_RESPONSE_HEADERS,
  unauthorizedError,
  writeSseEvent,
  type ConcurrencyLease,
  type RequestContext,
  type SseKeepAlive,
  type UsageMetrics,
} from "./proxyRuntime.js";
import { errors, infos, logErrorEvent, logInfoEvent } from "./proxyLogging.js";
import {
  handleCompatibleResponses,
  responsesExposedHeaders,
} from "./responsesCompatible.js";
import {
  parseSseCapProbeOptions,
  sendSseCapProbeHeaders,
  startSseCapProbe,
} from "./sseCapProbe.js";

const defaultModel = process.env.DEFAULT_MODEL ?? "gpt-5.4-mini";

// Browser callers can only read these off a cross-origin response when they are
// exposed, so the timeout headers are listed from the same constant that emits
// them rather than duplicated here.
const exposedResponseHeaders = [
  "X-Proxy-Request-Id",
  "X-Incoming-Request-Id",
  "X-SSE-Cap-Probe-Version",
  "X-SSE-Cap-Probe-Mode",
  "Retry-After",
  ...Object.values(TIMEOUT_RESPONSE_HEADERS),
].join(", ");
type ChatGPTAPIConstructor = (typeof import("chatgpt"))["ChatGPTAPI"];
type ChatGPTCompletionParams = NonNullable<
  ConstructorParameters<ChatGPTAPIConstructor>[0]["completionParams"]
>;
type ChatCompletionPayload = Record<string, unknown> & {
  messages?: Array<{
    role?: string;
    content?: string | unknown[];
  }>;
};
type ResponseStreamPayload = Parameters<OpenAI["responses"]["stream"]>[0];
type ResponseCompactPayload = Parameters<OpenAI["responses"]["compact"]>[0];
type ResponseInputTokensPayload = Parameters<
  OpenAI["responses"]["inputTokens"]["count"]
>[0];
type EmbeddingsPayload = Parameters<OpenAI["embeddings"]["create"]>[0];
type ChatCompletionUsageLike = {
  usage?: {
    prompt_tokens?: number | null;
    prompt_tokens_details?: {
      cached_tokens?: number | null;
    } | null;
    completion_tokens?: number | null;
  } | null;
};
type ResponseUsageLike = {
  usage?: {
    input_tokens?: number | null;
    input_tokens_details?: {
      cached_tokens?: number | null;
    } | null;
    output_tokens?: number | null;
  } | null;
};

const { ChatGPTAPI } = (await import("chatgpt")) as {
  ChatGPTAPI: ChatGPTAPIConstructor;
};

type ChatGPTRequest = {
  prompt: string;
  model?: string;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  security_key: string;
};

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function getOptionalRecord(value: unknown): JsonObject | undefined {
  return isRecord(value) ? value : undefined;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getBody(request: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const bodyParts: Buffer[] = [];

    request
      .on("data", (chunk: Buffer) => {
        bodyParts.push(chunk);
      })
      .on("end", () => {
        resolve(Buffer.concat(bodyParts).toString());
      })
      .on("error", (error) => {
        reject(error);
      });
  });
}

async function readJsonBody(
  request: http.IncomingMessage,
  allowEmpty = false,
): Promise<JsonObject> {
  const body = await getBody(request);

  if (body.trim() === "") {
    if (allowEmpty) {
      return {};
    }

    throw badRequestError("Request body is required");
  }

  const parsed = JSON.parse(body);

  if (!isRecord(parsed)) {
    throw badRequestError("Request body must be a JSON object");
  }

  return parsed;
}

function isChatGPTRequest(value: unknown): value is ChatGPTRequest {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.prompt === "string" &&
    typeof value.security_key === "string" &&
    (value.model === undefined || typeof value.model === "string") &&
    (value.temperature === undefined ||
      (typeof value.temperature === "number" &&
        value.temperature >= 0 &&
        value.temperature <= 2)) &&
    (value.top_p === undefined ||
      (typeof value.top_p === "number" && value.top_p >= 0 && value.top_p <= 1))
  );
}

function parseRequestUrl(req: http.IncomingMessage): URL | null {
  if (typeof req.url !== "string") {
    return null;
  }

  try {
    return new URL(req.url, "http://localhost");
  } catch {
    return null;
  }
}

function checkAccess(urlObj: URL): boolean {
  const accessToken = process.env.ACCESS_TOKEN;

  return (
    Boolean(accessToken) &&
    urlObj.searchParams.get("access_token") === accessToken
  );
}

function readHeaderValue(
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

function parseBearerToken(headerValue: string | undefined): string | undefined {
  if (headerValue === undefined) {
    return undefined;
  }

  const match = /^Bearer\s+(.+)$/i.exec(headerValue);
  const token = match?.[1]?.trim();

  return token && token.length > 0 ? token : undefined;
}

function parseBoolean(value: string | null): boolean | undefined {
  if (value === null) {
    return undefined;
  }

  if (value === "true") {
    return true;
  }

  if (value === "false") {
    return false;
  }

  return undefined;
}

function parseNumber(value: string | null): number | undefined {
  if (value === null || value.trim() === "") {
    return undefined;
  }

  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : undefined;
}

const responseIncludables = [
  "file_search_call.results",
  "web_search_call.results",
  "web_search_call.action.sources",
  "message.input_image.image_url",
  "computer_call_output.output.image_url",
  "code_interpreter_call.outputs",
  "reasoning.encrypted_content",
  "message.output_text.logprobs",
] satisfies ResponseIncludable[];

function parseResponseIncludes(
  searchParams: URLSearchParams,
): { include: ResponseIncludable[] | undefined } | { invalid: string[] } {
  const include = searchParams.getAll("include");

  if (include.length === 0) {
    return { include: undefined };
  }

  const allowedIncludables = new Set<string>(responseIncludables);
  const invalid = include.filter((value) => !allowedIncludables.has(value));

  if (invalid.length > 0) {
    return { invalid };
  }

  return { include: include as ResponseIncludable[] };
}

function usageFromChatCompletion(
  chatCompletion: ChatCompletionUsageLike,
): UsageMetrics {
  return {
    promptTokens: chatCompletion.usage?.prompt_tokens ?? 0,
    cachedTokens:
      chatCompletion.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    completionTokens: chatCompletion.usage?.completion_tokens ?? 0,
  };
}

function usageFromResponsesApi(response: ResponseUsageLike): UsageMetrics {
  return {
    promptTokens: response.usage?.input_tokens ?? 0,
    cachedTokens: response.usage?.input_tokens_details?.cached_tokens ?? 0,
    completionTokens: response.usage?.output_tokens ?? 0,
  };
}

type AnthropicAuthOverrides = {
  anthropic_api_key?: string;
};

function createAnthropicClient(auth: AnthropicAuthOverrides): Anthropic {
  return new Anthropic({
    apiKey: auth.anthropic_api_key || (process.env.ANTHROPIC_API_KEY as string),
    maxRetries: 0,
  });
}

function usageFromAnthropic(message: {
  usage?: {
    input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    output_tokens?: number | null;
  } | null;
}): UsageMetrics {
  return {
    promptTokens: message.usage?.input_tokens ?? 0,
    cachedTokens: message.usage?.cache_read_input_tokens ?? 0,
    completionTokens: message.usage?.output_tokens ?? 0,
  };
}

// Admission to the concurrency gate is the point past which upstream work is
// actually dispatched under the resolved timeout window. Recording it on the
// context keeps a capacity rejection — raised after the window is resolved but
// before anything reaches upstream — from reporting a window it never applied.
function acquireLease(context: RequestContext): ConcurrencyLease {
  const lease = concurrencyLimiter.tryAcquire();

  if (!lease) {
    throw overloadError(
      "Proxy is handling too many concurrent requests. Please retry shortly.",
    );
  }

  context.upstreamDispatchAuthorized = true;

  return lease;
}

function getAverageRequestTimeSeconds(): string {
  if (metrics.requestCount === 0) {
    return "0.0";
  }

  return (metrics.totalRequestTimeMs / metrics.requestCount / 1000).toFixed(1);
}

function renderLogPage(pathname: string): string {
  const selectedEntries = pathname.startsWith("/log_errors") ? errors : infos;
  const renderedEntries = [...selectedEntries]
    .reverse()
    .map(
      (entry) =>
        `<p><strong>${entry.timestamp.toISOString()} [${entry.type}]</strong> <code>${escapeHtml(entry.message)}</code></p>`,
    )
    .join("");

  return `<html>
  <meta charset="UTF-8">
  <body>
    <div>Request count: ${metrics.requestCount}</div>
    <div>Total request time: ${(metrics.totalRequestTimeMs / 1000).toFixed(1)}s</div>
    <div>Average request time: ${getAverageRequestTimeSeconds()}s</div>
    <div>Max request time: ${(metrics.maxRequestTimeMs / 1000).toFixed(1)}s</div>
    <div>Current parallel requests: ${metrics.currentParallelRequests}</div>
    <div>Max parallel requests: ${metrics.maxParallelRequests}</div>
    <div>Max prompt tokens: ${metrics.maxPromptTokens}</div>
    <div>Max cached tokens: ${metrics.maxCachedTokens}</div>
    <div>Max completion tokens: ${metrics.maxCompletionTokens}</div>
    <div>Error count: ${metrics.errorCount}</div>
    <div>Overload count: ${metrics.overloadCount}</div>
    <div>Cancelled request count: ${metrics.cancelledRequestCount}</div>
    <pre>${renderedEntries}</pre>
  </body>
</html>`;
}

async function handleOpenAIChatCompletion(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const context = createRequestContext(req, res, {
    endpoint: "/openai",
    method: req.method ?? "POST",
  });
  let lease: ConcurrencyLease | undefined;

  try {
    const data = await readJsonBody(req);
    const {
      security_key,
      openai_api_key,
      project,
      organization,
      timeout,
      image,
      ...createChatCompletion
    } = data;

    ensureSecurityKey(security_key);

    if (createChatCompletion.stream) {
      throw badRequestError("Streaming is not supported on this endpoint");
    }

    context.model = getString(createChatCompletion.model);

    const requestOptions = buildOpenAIRequestOptions(
      context,
      timeout,
      proxyEndpointRetryPolicies["/openai"],
    );
    const openai = createOpenAIClient(
      {
        openai_api_key: getString(openai_api_key),
        project: getString(project),
        organization: getString(organization),
      },
      context,
    );

    lease = acquireLease(context);

    const completionPayload = {
      ...createChatCompletion,
    } as unknown as ChatCompletionPayload;

    if (image !== undefined) {
      const imagePayload = getOptionalRecord(image);
      const imageUrl = getString(imagePayload?.url);
      const imageBase64 = getString(imagePayload?.base64);
      const imagePart = imageUrl
        ? { type: "image_url", image_url: { url: imageUrl } }
        : imageBase64
          ? {
              type: "image_url",
              image_url: { url: `data:image/png;base64,${imageBase64}` },
            }
          : null;

      if (!imagePart) {
        throw badRequestError("Invalid image payload");
      }

      if (!Array.isArray(completionPayload.messages)) {
        completionPayload.messages = [];
      }

      const lastMessage = completionPayload.messages.at(-1);

      if (lastMessage?.role === "user") {
        if (typeof lastMessage.content === "string") {
          lastMessage.content = [
            { type: "text", text: lastMessage.content },
            imagePart,
          ];
        } else if (Array.isArray(lastMessage.content)) {
          lastMessage.content = [...lastMessage.content, imagePart];
        } else {
          lastMessage.content = [imagePart];
        }
      } else {
        completionPayload.messages.push({
          role: "user",
          content: [imagePart],
        });
      }
    }

    const chatCompletion = await openai.chat.completions.create(
      completionPayload as unknown as ChatCompletionCreateParamsNonStreaming,
      requestOptions,
    );

    sendJson(res, 200, chatCompletion);
    finalizeSuccessfulRequest(
      context,
      200,
      usageFromChatCompletion(chatCompletion),
    );
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    lease?.release();
    context.cleanup();
  }
}

async function handleOpenAICompatibleChatCompletion(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const context = createRequestContext(req, res, {
    endpoint: "/v1/chat/completions",
    method: req.method ?? "POST",
  });
  let lease: ConcurrencyLease | undefined;

  try {
    const securityKey = readHeaderValue(req.headers["x-security-key"]);

    if (securityKey === undefined) {
      throw unauthorizedError("Missing X-Security-Key header");
    }

    if (securityKey !== process.env.SECURITY_KEY) {
      throw unauthorizedError("Invalid X-Security-Key header");
    }

    const openaiApiKey = parseBearerToken(
      readHeaderValue(req.headers["authorization"]),
    );

    if (openaiApiKey === undefined) {
      throw unauthorizedError(
        "Missing or malformed Authorization header. Expected 'Authorization: Bearer <api_key>'",
      );
    }

    const project = readHeaderValue(req.headers["x-project"]);
    const data = await readJsonBody(req);

    if (data.stream) {
      throw badRequestError("Streaming is not supported on this endpoint");
    }

    context.model = getString(data.model);

    const requestOptions = buildOpenAIRequestOptions(
      context,
      undefined,
      proxyEndpointRetryPolicies["/v1/chat/completions"],
    );
    const openai = createOpenAIClient(
      {
        openai_api_key: openaiApiKey,
        project,
      },
      context,
    );

    lease = acquireLease(context);

    const chatCompletion = await openai.chat.completions.create(
      data as unknown as ChatCompletionCreateParamsNonStreaming,
      requestOptions,
    );

    const usage = usageFromChatCompletion(chatCompletion);

    sendJson(res, 200, chatCompletion);
    finalizeSuccessfulRequest(context, 200, usage, {
      ...(project ? { project } : {}),
      usage,
    });
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    lease?.release();
    context.cleanup();
  }
}

async function handleImages(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  endpoint: ImageEndpoint,
): Promise<void> {
  const context = createRequestContext(req, res, { endpoint, method: "POST" });
  let lease: ConcurrencyLease | undefined;
  try {
    const { signal } = context.abortController;
    const { auth, timeout, params, images } = await readImageInput(
      req,
      signal,
      endpoint,
    );
    context.model = params.model;
    const options = buildOpenAIRequestOptions(
      context,
      timeout,
      proxyEndpointRetryPolicies[endpoint],
    );
    const openai = createOpenAIClient(auth, context).withOptions({
      // A caller-supplied key may belong to another OpenAI project.
      ...(auth.openai_api_key && !auth.project ? { project: null } : {}),
      logLevel: "off",
      fetchOptions: { redirect: "error" },
    });

    signal.throwIfAborted();
    lease = acquireLease(context);
    const result = images
      ? await openai.images.edit({ ...params, image: images }, options)
      : await openai.images.generate(params, options);
    signal.throwIfAborted();
    if (
      !Array.isArray(result?.data) ||
      result.data.length !== 1 ||
      typeof result.data[0]?.b64_json !== "string" ||
      !result.data[0].b64_json
    ) {
      throw invalidImageResponse();
    }
    // Keep billing data available if the large image body is interrupted.
    if (
      result.usage &&
      (!("model" in result) || result.model === params.model)
    ) {
      res.setHeader(
        "x-openai-image-usage",
        JSON.stringify(result.usage, [
          "input_tokens",
          "output_tokens",
          "total_tokens",
          "input_tokens_details",
          "output_tokens_details",
          "image_tokens",
          "text_tokens",
          "cached_tokens",
        ]),
      );
    }
    sendJson(res, 200, result);
    await finished(res, { cleanup: true });
    finalizeSuccessfulRequest(context, 200, {
      promptTokens: result.usage?.input_tokens,
      completionTokens: result.usage?.output_tokens,
    });
  } catch (error) {
    if (!req.complete && !res.destroyed) {
      // Discard bytes in flight while sending the rejection, then close.
      req.resume();
      res.setHeader("Connection", "close");
    }
    // Both provider errors and JSON parse failures can quote private input.
    let safeError = error;
    if (error instanceof OpenAI.APIError && error.status !== undefined) {
      const identifier = (value: unknown) =>
        typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/i.test(value)
          ? value
          : null;
      safeError = new OpenAI.APIError(
        error.status,
        {
          message: "Upstream image request failed",
          type: identifier(error.type),
          code: identifier(error.code),
        },
        undefined,
        error.headers,
      );
    } else if (error instanceof SyntaxError) {
      safeError = invalidImageResponse();
    }
    handleRequestError(context, res, safeError);
  } finally {
    lease?.release();
    context.cleanup();
  }
}

function invalidImageResponse(): ProxyRequestError {
  return new ProxyRequestError(
    502,
    "upstream_transport",
    "OPENAI_PROXY_INVALID_RESPONSE",
    "Invalid upstream image response",
  );
}

async function handleAudioTranscription(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const context = createRequestContext(req, res, {
    endpoint: "/openai/audio/transcriptions",
    method: req.method ?? "POST",
  });
  let lease: ConcurrencyLease | undefined;

  try {
    const contentType = req.headers["content-type"] || "";

    if (!contentType.startsWith("multipart/form-data")) {
      throw badRequestError("Content-Type must be multipart/form-data");
    }

    let audioBuffer: Buffer | null = null;
    let audioFilename = "audio.wav";
    let securityKey = "";
    let project = "";
    let organization = "";
    let openaiApiKey = "";
    let language = "";
    let model = "whisper-1";
    let prompt: string | undefined;
    let temperature = 0;
    let responseFormat: AudioResponseFormat = "json";
    let timestampGranularities: Array<"word" | "segment"> | undefined;
    let timeoutValue: string | undefined;

    await new Promise<void>((resolve, reject) => {
      const busboy = Busboy({ headers: req.headers });

      busboy.on(
        "file",
        (
          _fieldName: string,
          file: NodeJS.ReadableStream,
          info: Busboy.FileInfo,
        ) => {
          const chunks: Buffer[] = [];
          audioFilename = info.filename || "audio.wav";
          file.on("data", (chunk: Buffer) => chunks.push(chunk));
          file.on("end", () => {
            audioBuffer = Buffer.concat(chunks);
          });
        },
      );

      busboy.on("field", (fieldName, value) => {
        if (fieldName === "security_key") securityKey = value;
        if (fieldName === "project") project = value;
        if (fieldName === "organization") organization = value;
        if (fieldName === "openai_api_key") openaiApiKey = value;
        if (fieldName === "language") language = value;
        if (fieldName === "model") model = value;
        if (fieldName === "prompt") prompt = value;
        if (fieldName === "temperature") temperature = Number(value);
        if (fieldName === "response_format") {
          responseFormat = value as AudioResponseFormat;
        }
        if (fieldName === "timestamp_granularities[]") {
          timestampGranularities ??= [];
          timestampGranularities.push(value as "word" | "segment");
        }
        if (fieldName === "timeout") {
          timeoutValue = value;
        }
      });

      busboy.on("finish", () => resolve());
      busboy.on("error", reject);
      req.pipe(busboy);
    });

    ensureSecurityKey(securityKey);

    if (!audioBuffer) {
      throw badRequestError("No audio file uploaded");
    }

    context.model = model;

    const requestOptions = buildOpenAIRequestOptions(
      context,
      timeoutValue,
      proxyEndpointRetryPolicies["/openai/audio/transcriptions"],
    );
    const openai = createOpenAIClient(
      {
        openai_api_key: openaiApiKey || undefined,
        project: project || undefined,
        organization: organization || undefined,
      },
      context,
    );

    lease = acquireLease(context);

    const audioFile = await toFile(audioBuffer, audioFilename);
    const transcription = await openai.audio.transcriptions.create(
      {
        file: audioFile,
        model,
        response_format: responseFormat,
        language: language || undefined,
        prompt,
        temperature,
        timestamp_granularities: timestampGranularities,
      },
      requestOptions,
    );

    sendJson(res, 200, transcription);
    finalizeSuccessfulRequest(context, 200);
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    lease?.release();
    context.cleanup();
  }
}

async function handleResponsesCreate(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const context = createRequestContext(req, res, {
    endpoint: "/openai2",
    method: req.method ?? "POST",
  });
  let lease: ConcurrencyLease | undefined;
  let keepAlive: SseKeepAlive | undefined;

  try {
    const data = await readJsonBody(req);
    const {
      security_key,
      openai_api_key,
      project,
      organization,
      timeout,
      stream,
      ...responsesPayload
    } = data;

    ensureSecurityKey(security_key);

    context.model = getString(responsesPayload.model);
    context.stream = Boolean(stream);

    const requestOptions = buildOpenAIRequestOptions(
      context,
      timeout,
      proxyEndpointRetryPolicies["/openai2"],
    );
    const openai = createOpenAIClient(
      {
        openai_api_key: getString(openai_api_key),
        project: getString(project),
        organization: getString(organization),
      },
      context,
    );

    lease = acquireLease(context);

    if (stream) {
      if (!sendSseHeaders(res)) {
        return;
      }

      keepAlive = startSseKeepAlive(res);

      const responseStream = openai.responses.stream(
        responsesPayload as unknown as ResponseStreamPayload,
        requestOptions,
      );
      const onEvent = (event: unknown) => {
        if (!context.socketClosed) {
          keepAlive?.touch();
          writeSseEvent(res, event);
        }
      };

      context.addAbortHandler(() => {
        responseStream.abort();
      });

      responseStream.on("event", onEvent);

      try {
        const finalResponse = await responseStream.finalResponse();

        if (!context.socketClosed) {
          endSse(res);
          finalizeSuccessfulRequest(
            context,
            200,
            usageFromResponsesApi(finalResponse),
          );
        }
      } finally {
        responseStream.off("event", onEvent);
      }

      return;
    }

    const response = await openai.responses.create(
      responsesPayload as unknown as ResponseCreateParamsNonStreaming,
      requestOptions,
    );

    sendJson(res, 200, response);
    finalizeSuccessfulRequest(context, 200, usageFromResponsesApi(response));
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    keepAlive?.stop();
    lease?.release();
    context.cleanup();
  }
}

async function handleSseCapProbe(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const context = createRequestContext(req, res, {
    endpoint: "/openai2/diagnostics/sse-cap",
    method: req.method ?? "POST",
    stream: true,
  });
  let probe: ReturnType<typeof startSseCapProbe> | undefined;

  try {
    const data = await readJsonBody(req);
    ensureSecurityKey(data.security_key);

    let options;
    try {
      options = parseSseCapProbeOptions(data);
    } catch (error: unknown) {
      throw badRequestError(
        error instanceof Error
          ? error.message
          : "Invalid SSE cap probe options",
      );
    }

    if (!sendSseCapProbeHeaders(res, options)) {
      return;
    }

    probe = startSseCapProbe(res, options);
    context.addAbortHandler(probe.stop);

    const result = await probe.completed;
    if (result === "completed") {
      logInfoEvent("proxy.sse_cap_probe.complete", {
        requestId: context.requestId,
        incomingRequestId: context.incomingRequestId,
        mode: options.mode,
        durationMs: options.durationMs,
        intervalMs: options.intervalMs,
      });
    }
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    probe?.stop();
    context.cleanup();
  }
}

async function handleResponsesCompact(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const context = createRequestContext(req, res, {
    endpoint: "/openai2/compact",
    method: req.method ?? "POST",
  });
  let lease: ConcurrencyLease | undefined;

  try {
    const data = await readJsonBody(req);
    const {
      security_key,
      openai_api_key,
      project,
      organization,
      timeout,
      ...compactPayload
    } = data;

    ensureSecurityKey(security_key);

    context.model = getString(compactPayload.model);

    const requestOptions = buildOpenAIRequestOptions(
      context,
      timeout,
      proxyEndpointRetryPolicies["/openai2/compact"],
    );
    const openai = createOpenAIClient(
      {
        openai_api_key: getString(openai_api_key),
        project: getString(project),
        organization: getString(organization),
      },
      context,
    );

    lease = acquireLease(context);

    const response = await openai.responses.compact(
      compactPayload as unknown as ResponseCompactPayload,
      requestOptions,
    );

    sendJson(res, 200, response);
    finalizeSuccessfulRequest(context, 200, usageFromResponsesApi(response));
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    lease?.release();
    context.cleanup();
  }
}

async function handleResponsesInputTokens(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const context = createRequestContext(req, res, {
    endpoint: "/openai2/input_tokens",
    method: req.method ?? "POST",
  });
  let lease: ConcurrencyLease | undefined;

  try {
    const data = await readJsonBody(req, true);
    const {
      security_key,
      openai_api_key,
      project,
      organization,
      timeout,
      ...inputTokensPayload
    } = data;

    ensureSecurityKey(security_key);

    context.model = getString(inputTokensPayload.model);

    const requestOptions = buildOpenAIRequestOptions(
      context,
      timeout,
      proxyEndpointRetryPolicies["/openai2/input_tokens"],
    );
    const openai = createOpenAIClient(
      {
        openai_api_key: getString(openai_api_key),
        project: getString(project),
        organization: getString(organization),
      },
      context,
    );

    lease = acquireLease(context);

    const response = await openai.responses.inputTokens.count(
      inputTokensPayload as unknown as ResponseInputTokensPayload,
      requestOptions,
    );

    sendJson(res, 200, response);
    finalizeSuccessfulRequest(context, 200);
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    lease?.release();
    context.cleanup();
  }
}

async function handleResponsesInputItems(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlObj: URL,
  pathname: string,
): Promise<void> {
  const context = createRequestContext(req, res, {
    endpoint: "/openai2/:response_id/input_items",
    method: req.method ?? "GET",
  });
  let lease: ConcurrencyLease | undefined;

  try {
    ensureSecurityKey(urlObj.searchParams.get("security_key") || "");

    const responseId = pathname
      .split("/openai2/")[1]
      ?.replace("/input_items", "");

    if (!responseId) {
      throw badRequestError("Missing response_id");
    }

    const includeResult = parseResponseIncludes(urlObj.searchParams);

    if ("invalid" in includeResult) {
      throw badRequestError(
        `Invalid include value(s): ${includeResult.invalid.join(", ")}`,
      );
    }

    const requestOptions = buildOpenAIRequestOptions(
      context,
      urlObj.searchParams.get("timeout"),
      proxyEndpointRetryPolicies["/openai2/:response_id/input_items"],
    );
    const openai = createOpenAIClient(
      {
        openai_api_key: urlObj.searchParams.get("openai_api_key") || undefined,
        project: urlObj.searchParams.get("project") || undefined,
        organization: urlObj.searchParams.get("organization") || undefined,
      },
      context,
    );

    lease = acquireLease(context);

    const response = await openai.responses.inputItems.list(
      responseId,
      {
        after: urlObj.searchParams.get("after") || undefined,
        include: includeResult.include,
        limit: parseNumber(urlObj.searchParams.get("limit")),
        order:
          urlObj.searchParams.get("order") === "asc" ||
          urlObj.searchParams.get("order") === "desc"
            ? (urlObj.searchParams.get("order") as "asc" | "desc")
            : undefined,
      },
      requestOptions,
    );

    sendJson(res, 200, response);
    finalizeSuccessfulRequest(context, 200);
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    lease?.release();
    context.cleanup();
  }
}

async function handleResponsesRetrieve(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlObj: URL,
  pathname: string,
): Promise<void> {
  const stream = parseBoolean(urlObj.searchParams.get("stream")) === true;
  const context = createRequestContext(req, res, {
    endpoint: "/openai2/:response_id",
    method: req.method ?? "GET",
    stream,
  });
  let lease: ConcurrencyLease | undefined;
  let keepAlive: SseKeepAlive | undefined;

  try {
    ensureSecurityKey(urlObj.searchParams.get("security_key") || "");

    const responseId = pathname.split("/openai2/")[1];

    if (!responseId) {
      throw badRequestError("Missing response_id");
    }

    const includeResult = parseResponseIncludes(urlObj.searchParams);

    if ("invalid" in includeResult) {
      throw badRequestError(
        `Invalid include value(s): ${includeResult.invalid.join(", ")}`,
      );
    }

    const requestOptions = buildOpenAIRequestOptions(
      context,
      urlObj.searchParams.get("timeout"),
      proxyEndpointRetryPolicies["/openai2/:response_id"],
    );
    const openai = createOpenAIClient(
      {
        openai_api_key: urlObj.searchParams.get("openai_api_key") || undefined,
        project: urlObj.searchParams.get("project") || undefined,
        organization: urlObj.searchParams.get("organization") || undefined,
      },
      context,
    );

    lease = acquireLease(context);

    const retrieveParams = {
      include: includeResult.include,
      include_obfuscation: parseBoolean(
        urlObj.searchParams.get("include_obfuscation"),
      ),
      starting_after: parseNumber(urlObj.searchParams.get("starting_after")),
    };

    if (stream) {
      if (!sendSseHeaders(res)) {
        return;
      }

      keepAlive = startSseKeepAlive(res);

      const responseStream = await openai.responses.retrieve(
        responseId,
        { ...retrieveParams, stream: true },
        requestOptions,
      );

      context.addAbortHandler(() => {
        responseStream.controller.abort();
      });

      for await (const event of responseStream) {
        keepAlive.touch();

        if (!writeSseEvent(res, event)) {
          break;
        }
      }

      if (!context.socketClosed) {
        endSse(res);
        finalizeSuccessfulRequest(context, 200);
      }

      return;
    }

    const response = await openai.responses.retrieve(
      responseId,
      retrieveParams,
      requestOptions,
    );

    sendJson(res, 200, response);
    finalizeSuccessfulRequest(context, 200, usageFromResponsesApi(response));
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    keepAlive?.stop();
    lease?.release();
    context.cleanup();
  }
}

async function handleResponsesCancel(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
): Promise<void> {
  const context = createRequestContext(req, res, {
    endpoint: "/openai2/:response_id/cancel",
    method: req.method ?? "POST",
  });
  let lease: ConcurrencyLease | undefined;

  try {
    const data = await readJsonBody(req, true);
    const { security_key, openai_api_key, project, organization, timeout } =
      data;

    ensureSecurityKey(security_key);

    const responseId = pathname.split("/openai2/")[1]?.replace("/cancel", "");

    if (!responseId) {
      throw badRequestError("Missing response_id");
    }

    const requestOptions = buildOpenAIRequestOptions(
      context,
      timeout,
      proxyEndpointRetryPolicies["/openai2/:response_id/cancel"],
    );
    const openai = createOpenAIClient(
      {
        openai_api_key: getString(openai_api_key),
        project: getString(project),
        organization: getString(organization),
      },
      context,
    );

    lease = acquireLease(context);

    const response = await openai.responses.cancel(responseId, requestOptions);

    sendJson(res, 200, response);
    finalizeSuccessfulRequest(context, 200, usageFromResponsesApi(response));
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    lease?.release();
    context.cleanup();
  }
}

async function handleResponsesDelete(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlObj: URL,
  pathname: string,
): Promise<void> {
  const context = createRequestContext(req, res, {
    endpoint: "/openai2/:response_id",
    method: req.method ?? "DELETE",
  });
  let lease: ConcurrencyLease | undefined;

  try {
    ensureSecurityKey(urlObj.searchParams.get("security_key") || "");

    const responseId = pathname.split("/openai2/")[1];

    if (!responseId) {
      throw badRequestError("Missing response_id");
    }

    const requestOptions = buildOpenAIRequestOptions(
      context,
      urlObj.searchParams.get("timeout"),
      proxyEndpointRetryPolicies["/openai2/:response_id"],
    );
    const openai = createOpenAIClient(
      {
        openai_api_key: urlObj.searchParams.get("openai_api_key") || undefined,
        project: urlObj.searchParams.get("project") || undefined,
        organization: urlObj.searchParams.get("organization") || undefined,
      },
      context,
    );

    lease = acquireLease(context);

    const response = await openai.responses.delete(responseId, requestOptions);

    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        response === undefined ? undefined : JSON.stringify(response, null, 2),
      );
    }
    finalizeSuccessfulRequest(context, 200);
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    lease?.release();
    context.cleanup();
  }
}

async function handleAnthropicMessages(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const context = createRequestContext(req, res, {
    endpoint: "/anthropic",
    method: req.method ?? "POST",
  });
  let lease: ConcurrencyLease | undefined;

  try {
    const data = await readJsonBody(req);
    const {
      security_key,
      anthropic_api_key,
      timeout,
      stream,
      ...messagesPayload
    } = data;

    ensureSecurityKey(security_key);

    if (stream) {
      throw badRequestError(
        "Streaming is not supported on this endpoint. Use /anthropic/stream instead.",
      );
    }

    context.model = getString(messagesPayload.model);

    const requestOptions = buildOpenAIRequestOptions(
      context,
      timeout,
      proxyEndpointRetryPolicies["/anthropic"],
    );
    const anthropic = createAnthropicClient({
      anthropic_api_key: getString(anthropic_api_key),
    });

    lease = acquireLease(context);

    const message = await anthropic.messages.create(
      messagesPayload as unknown as MessageCreateParamsNonStreaming,
      {
        timeout: requestOptions.timeout,
        signal: requestOptions.signal,
      },
    );

    sendJson(res, 200, message);
    finalizeSuccessfulRequest(context, 200, usageFromAnthropic(message));
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    lease?.release();
    context.cleanup();
  }
}

async function handleAnthropicMessagesStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const context = createRequestContext(req, res, {
    endpoint: "/anthropic/stream",
    method: req.method ?? "POST",
    stream: true,
  });
  let lease: ConcurrencyLease | undefined;

  try {
    const data = await readJsonBody(req);
    const { security_key, anthropic_api_key, timeout, ...messagesPayload } =
      data;
    delete messagesPayload.stream;

    ensureSecurityKey(security_key);

    context.model = getString(messagesPayload.model);

    const requestOptions = buildOpenAIRequestOptions(
      context,
      timeout,
      proxyEndpointRetryPolicies["/anthropic/stream"],
    );
    const anthropic = createAnthropicClient({
      anthropic_api_key: getString(anthropic_api_key),
    });

    lease = acquireLease(context);

    if (!sendSseHeaders(res)) {
      return;
    }

    const messageStream = anthropic.messages.stream(
      messagesPayload as unknown as MessageCreateParamsStreaming,
      {
        timeout: requestOptions.timeout,
        signal: requestOptions.signal,
      },
    );

    context.addAbortHandler(() => {
      messageStream.abort();
    });

    const onStreamEvent = (event: unknown) => {
      if (!context.socketClosed) {
        writeSseEvent(res, event);
      }
    };

    messageStream.on("streamEvent", onStreamEvent);

    try {
      const finalMessage = await messageStream.finalMessage();

      if (!context.socketClosed) {
        endSse(res);
        finalizeSuccessfulRequest(
          context,
          200,
          usageFromAnthropic(finalMessage),
        );
      }
    } finally {
      messageStream.off("streamEvent", onStreamEvent);
    }
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    lease?.release();
    context.cleanup();
  }
}

async function handleEmbeddings(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const context = createRequestContext(req, res, {
    endpoint: "/embeddings",
    method: req.method ?? "POST",
  });
  let lease: ConcurrencyLease | undefined;

  try {
    const data = await readJsonBody(req);
    const {
      input,
      model,
      security_key,
      dimensions,
      encoding_format,
      openai_api_key,
      project,
      organization,
      timeout,
    } = data;

    ensureSecurityKey(security_key);

    context.model = getString(model);

    const requestOptions = buildOpenAIRequestOptions(
      context,
      timeout,
      proxyEndpointRetryPolicies["/embeddings"],
    );
    const openai = createOpenAIClient(
      {
        openai_api_key: getString(openai_api_key),
        project: getString(project),
        organization: getString(organization),
      },
      context,
    );

    lease = acquireLease(context);

    const embeddingsPayload = {
      model: getString(model) ?? "text-embedding-3-large",
      input,
      dimensions: typeof dimensions === "number" ? dimensions : undefined,
      encoding_format: getString(encoding_format),
    } as unknown as EmbeddingsPayload;

    const response = await openai.embeddings.create(
      embeddingsPayload,
      requestOptions,
    );

    sendJson(res, 200, response);
    finalizeSuccessfulRequest(context, 200);
  } catch (error: unknown) {
    handleRequestError(context, res, error);
  } finally {
    lease?.release();
    context.cleanup();
  }
}

export const server = http.createServer(async (req, res) => {
  const urlObj = parseRequestUrl(req);

  if (!urlObj) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("Bad Request");
    return;
  }

  const pathname = urlObj.pathname;

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Origin, X-Requested-With, Content-Type, Accept, X-Request-Id",
  );
  res.setHeader("Access-Control-Expose-Headers", exposedResponseHeaders);

  if (pathname === "/v1/responses") {
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Origin, X-Requested-With, Content-Type, Accept, X-Request-Id, Authorization, X-Security-Key, OpenAI-Project, OpenAI-Organization, X-Project, User-Agent, X-Stainless-Lang, X-Stainless-Package-Version, X-Stainless-OS, X-Stainless-Arch, X-Stainless-Runtime, X-Stainless-Runtime-Version, X-Stainless-Retry-Count, X-Stainless-Timeout",
    );
    res.setHeader(
      "Access-Control-Expose-Headers",
      [exposedResponseHeaders, ...responsesExposedHeaders].join(", "),
    );
  }

  if (req.method === "OPTIONS") {
    res.writeHead(200);
    res.end();
    return;
  }

  req.setTimeout(proxyConfig.serverTimeoutMs);

  if (pathname === "/mcp/oauth/client-metadata") {
    await handleClientMetadata(req, res, urlObj.searchParams);
    return;
  }

  if (pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<h1>Hello, World!</h1><div>07.04.2026</div>");
    return;
  }

  if (pathname === "/health") {
    if (!checkAccess(urlObj)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }

    try {
      const chatAPI = new ChatGPTAPI({
        apiKey: process.env.OPENAI_API_KEY as string,
        apiBaseUrl: "https://api.openai.com/v1",
        completionParams: {
          model: defaultModel,
          temperature: 1,
        },
      });

      const response = await chatAPI.sendMessage("Who are you?", {
        systemMessage: "You are an AI assistant.",
      });

      sendJson(res, 200, response);
    } catch (error: unknown) {
      logErrorEvent("proxy.health.failure", { error });
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Internal Server Error");
    }

    return;
  }

  if (pathname === "/health2") {
    if (!checkAccess(urlObj)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }

    try {
      const openai = new OpenAI({
        apiKey: process.env.OPENAI_API_KEY as string,
      });

      const response = await openai.chat.completions.create({
        model: defaultModel,
        messages: [
          { role: "system", content: "You are an AI assistant." },
          { role: "user", content: "What is the meaning of life?" },
        ],
      });

      sendJson(res, 200, response);
    } catch (error: unknown) {
      logErrorEvent("proxy.health2.failure", { error });
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Internal Server Error");
    }

    return;
  }

  if (pathname.startsWith("/log")) {
    if (!checkAccess(urlObj)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(renderLogPage(pathname));
    return;
  }

  if (pathname === "/debug/runtime") {
    if (!checkAccess(urlObj)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }

    sendJson(res, 200, buildRuntimeDiagnosticsSnapshot(server));
    return;
  }

  if (pathname === "/openai" && req.method === "POST") {
    await handleOpenAIChatCompletion(req, res);
    return;
  }

  if (pathname === "/v1/chat/completions" && req.method === "POST") {
    await handleOpenAICompatibleChatCompletion(req, res);
    return;
  }

  if (pathname === "/v1/responses" && req.method === "POST") {
    await handleCompatibleResponses(req, res);
    return;
  }

  if (pathname === "/chatgpt" && req.method === "POST") {
    try {
      const data = await readJsonBody(req);

      if (!isChatGPTRequest(data)) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Bad Request");
        return;
      }

      if (
        !process.env.SECURITY_KEY?.trim() ||
        data.security_key !== process.env.SECURITY_KEY
      ) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden");
        return;
      }

      const useModel = data.model ?? defaultModel;
      const started = Date.now();

      const chatAPI = new ChatGPTAPI({
        apiKey: process.env.OPENAI_API_KEY as string,
        apiBaseUrl: "https://api.openai.com/v1",
        completionParams: {
          model: useModel,
          temperature: data.temperature ?? 1,
          top_p: data.top_p ?? 1,
          max_tokens: data.max_tokens,
          max_completion_tokens: data.max_completion_tokens,
        } as unknown as ChatGPTCompletionParams,
      });

      const response = await chatAPI.sendMessage(data.prompt, {
        systemMessage: "You are an AI assistant.",
      });

      logInfoEvent("proxy.chatgpt.success", {
        model: useModel,
        durationMs: Date.now() - started,
      });
      sendJson(res, 200, response);
    } catch (error: unknown) {
      logErrorEvent("proxy.chatgpt.failure", { error });
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Internal Server Error");
    }

    return;
  }

  if (
    req.method === "POST" &&
    (pathname === "/openai/images/generations" ||
      pathname === "/openai/images/edits")
  ) {
    await handleImages(req, res, pathname);
    return;
  }

  if (pathname === "/openai/audio/transcriptions" && req.method === "POST") {
    await handleAudioTranscription(req, res);
    return;
  }

  if (pathname === "/openai2" && req.method === "POST") {
    await handleResponsesCreate(req, res);
    return;
  }

  if (pathname === "/openai2/diagnostics/sse-cap" && req.method === "POST") {
    await handleSseCapProbe(req, res);
    return;
  }

  if (pathname === "/openai2/compact" && req.method === "POST") {
    await handleResponsesCompact(req, res);
    return;
  }

  if (pathname === "/openai2/input_tokens" && req.method === "POST") {
    await handleResponsesInputTokens(req, res);
    return;
  }

  if (
    pathname.startsWith("/openai2/") &&
    pathname.endsWith("/input_items") &&
    req.method === "GET"
  ) {
    await handleResponsesInputItems(req, res, urlObj, pathname);
    return;
  }

  if (
    pathname.startsWith("/openai2/") &&
    pathname.endsWith("/cancel") &&
    req.method === "POST"
  ) {
    await handleResponsesCancel(req, res, pathname);
    return;
  }

  if (pathname.startsWith("/openai2/") && req.method === "DELETE") {
    await handleResponsesDelete(req, res, urlObj, pathname);
    return;
  }

  if (pathname.startsWith("/openai2/") && req.method === "GET") {
    await handleResponsesRetrieve(req, res, urlObj, pathname);
    return;
  }

  if (pathname === "/anthropic" && req.method === "POST") {
    await handleAnthropicMessages(req, res);
    return;
  }

  if (pathname === "/anthropic/stream" && req.method === "POST") {
    await handleAnthropicMessagesStream(req, res);
    return;
  }

  if (pathname === "/embeddings" && req.method === "POST") {
    await handleEmbeddings(req, res);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not Found");
});

server.requestTimeout = proxyConfig.serverTimeoutMs;
server.timeout = proxyConfig.serverTimeoutMs;
server.keepAliveTimeout = proxyConfig.keepAliveTimeoutMs;
server.headersTimeout = proxyConfig.serverTimeoutMs + 50_000;

const port = 3002;

server.listen(port, () => {
  logInfoEvent("proxy.server.started", {
    port,
    ...buildRuntimeDiagnosticsSnapshot(server),
  });
});
