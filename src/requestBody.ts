import type http from "http";
import { badRequestError, ProxyRequestError } from "./proxyRuntime.js";

export function tooLarge(message: string): ProxyRequestError {
  return new ProxyRequestError(
    413,
    "validation_error",
    "OPENAI_PROXY_PAYLOAD_TOO_LARGE",
    message,
  );
}

// Stop accumulating both declared and chunked uploads at the same byte limit.
// Leave the socket open long enough for the handler to return a 413.
export function readBoundedBody(
  req: http.IncomingMessage,
  signal: AbortSignal,
  limit: number,
): Promise<Buffer<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let size = 0;
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", fail);
      req.off("aborted", onAbort);
      signal.removeEventListener("abort", onAbort);
    };
    const fail = (error: unknown) => {
      cleanup();
      chunks = [];
      req.pause();
      reject(error);
    };
    const onAbort = () =>
      fail(new DOMException("Request aborted", "AbortError"));
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        fail(tooLarge("Request body exceeds the configured byte limit"));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks, size));
      chunks = [];
    };
    if (signal.aborted || req.aborted) {
      onAbort();
      return;
    }
    const length = req.headers["content-length"];
    if (length !== undefined && Number(length) > limit) {
      fail(tooLarge("Request body exceeds the configured byte limit"));
      return;
    }
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", fail);
    req.once("aborted", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function readBoundedJsonBody(
  req: http.IncomingMessage,
  signal: AbortSignal,
  limit: number,
): Promise<Record<string, unknown>> {
  const bytes = await readBoundedBody(req, signal, limit);
  let body: unknown;
  try {
    body = JSON.parse(bytes.toString("utf8"));
  } catch {
    // JSON.parse errors can quote the document. Never log that exception.
    throw badRequestError("Malformed JSON request body");
  }
  if (typeof body !== "object" || !body || Array.isArray(body)) {
    throw badRequestError("Request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}
