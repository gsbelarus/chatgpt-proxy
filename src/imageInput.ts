import type http from "http";
import {
  badRequestError,
  ensureSecurityKey,
  ProxyRequestError,
} from "./proxyRuntime.js";
import { readBoundedBody, readBoundedJsonBody } from "./requestBody.js";

export type ImageEndpoint =
  "/openai/images/generations" | "/openai/images/edits";
const generationLimit = 256 * 1024;
const editLimit = 10 * 1024 * 1024;
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const allowedFields = new Set([
  "security_key",
  "openai_api_key",
  "project",
  "organization",
  "timeout",
  "model",
  "prompt",
  "n",
  "size",
  "quality",
  "output_format",
  "stream",
]);

async function readEdit(
  req: http.IncomingMessage,
  signal: AbortSignal,
  contentType: string,
) {
  const bytes = await readBoundedBody(req, signal, editLimit);
  let form: FormData;
  try {
    form = await new Response(bytes, {
      headers: { "content-type": contentType },
    }).formData();
  } catch {
    throw badRequestError("Malformed multipart image request");
  }

  const fields: Record<string, unknown> = Object.create(null);
  const images: File[] = [];
  for (const [name, value] of form) {
    if (name === "image[]") {
      if (images.length >= 16)
        throw badRequestError("Too many reference images");
      if (
        typeof value === "string" ||
        value.type !== "image/png" ||
        !pngSignature.equals(await value.slice(0, pngSignature.length).bytes())
      ) {
        throw badRequestError("Expected PNG files in image[]");
      }
      // Clients can send extensionless files. Avoid passing private filenames on.
      images.push(
        new File([value], `image-${images.length}.png`, { type: "image/png" }),
      );
    } else {
      if (typeof value !== "string" || Object.hasOwn(fields, name)) {
        throw badRequestError("Expected a single text value per image option");
      }
      fields[name] = value;
    }
  }
  if (!images.length)
    throw badRequestError("At least one image[] file is required");
  return { fields, images };
}

function credential(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !/^[!-~]+$/.test(value)) {
    throw badRequestError("Invalid image request credentials");
  }
  return value;
}

export async function readImageInput(
  req: http.IncomingMessage,
  signal: AbortSignal,
  endpoint: ImageEndpoint,
) {
  const editing = endpoint === "/openai/images/edits";
  const contentType = req.headers["content-type"] ?? "";
  const expected = editing ? "multipart/form-data" : "application/json";
  if (contentType.split(";")[0].trim().toLowerCase() !== expected) {
    throw new ProxyRequestError(
      415,
      "validation_error",
      "OPENAI_PROXY_UNSUPPORTED_MEDIA_TYPE",
      `Content-Type must be ${expected}`,
    );
  }
  const { fields, images } = editing
    ? await readEdit(req, signal, contentType)
    : {
        fields: await readBoundedJsonBody(req, signal, generationLimit),
        images: undefined,
      };

  ensureSecurityKey(fields.security_key);
  if (fields.openai_api_key === "") {
    throw badRequestError("An explicit OpenAI API key must be nonempty");
  }
  if (Object.keys(fields).some((key) => !allowedFields.has(key))) {
    throw badRequestError("Unsupported image request field");
  }
  const { model, prompt, n, size, quality, output_format, stream } = fields;
  if (typeof model !== "string" || !model.trim()) {
    throw badRequestError("Expected a nonempty image model");
  }
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw badRequestError("Expected a nonempty prompt");
  }
  if (
    (n !== undefined && n !== (editing ? "1" : 1)) ||
    (stream !== undefined && stream !== (editing ? "false" : false)) ||
    (output_format !== undefined && output_format !== "png")
  ) {
    throw badRequestError("Only one non-streaming PNG output is supported");
  }
  if (
    size !== undefined &&
    (typeof size !== "string" || !/^(?:auto|[1-9]\d*x[1-9]\d*)$/.test(size))
  ) {
    throw badRequestError("Expected size auto or WIDTHxHEIGHT");
  }
  if (
    quality !== undefined &&
    quality !== "auto" &&
    quality !== "low" &&
    quality !== "medium" &&
    quality !== "high"
  ) {
    throw badRequestError("Invalid image quality");
  }
  return {
    auth: {
      openai_api_key: credential(fields.openai_api_key),
      project: credential(fields.project),
      organization: credential(fields.organization),
    },
    timeout: fields.timeout,
    params: { model, prompt, n: 1, size, quality, output_format } as const,
    images,
  };
}
