import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { errors, infos } from "../src/proxyLogging.js";

const env = { ...process.env };
const security = "proxy-only-key";
const customerKey = "sk-image-customer-key";
const prompt = "Private reference — preserve order";
const params = { model: "gpt-image-2", prompt, n: 1 };
const references = [
  "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWN4t2r3fxhmQOYAAAJZE+3PGfl2AAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEElEQVQImWNgMC7/D8fIHAB31Qn3cfPZIAAAAABJRU5ErkJggg==",
];
const output =
  "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWMIvXvmPwwzIHMA42kR7zxdY0EAAAAASUVORK5CYII=";
const result = {
  created: 1790000000,
  data: [{ b64_json: output }],
  usage: {
    input_tokens: 9,
    output_tokens: 6,
    total_tokens: 15,
    input_tokens_details: { image_tokens: 5, text_tokens: 4 },
    output_tokens_details: { image_tokens: 6, text_tokens: 0 },
  },
};

let proxy: http.Server;
let runtime: typeof import("../src/proxyRuntime.js");
let base: string;
const calls: {
  path: string;
  headers: http.IncomingHttpHeaders;
  bytes: Buffer<ArrayBuffer>;
}[] = [];
let reply: (res: http.ServerResponse) => void;

const upstream = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  calls.push({
    path: req.url!,
    headers: req.headers,
    bytes: Buffer.concat(chunks),
  });
  res.setHeader("content-type", "application/json");
  res.setHeader("x-request-id", "req_image_upstream");
  reply(res);
});

before(async () => {
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  process.env.OPENAI_API_KEY = "sk-proxy-default";
  process.env.OPENAI_PROJECT_KEY = "proxy-project";
  process.env.SECURITY_KEY = security;
  process.env.OPENAI_PROXY_MAX_PARALLEL_REQUESTS = "1";
  proxy = (await import("../src/server.js")).server;
  if (!proxy.listening) await once(proxy, "listening");
  base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/openai/images`;
  runtime = await import("../src/proxyRuntime.js");
});

after(async () => {
  for (const server of [proxy, upstream]) {
    server?.closeAllConnections();
    server?.close();
  }
  process.env = env;
});

beforeEach(() => {
  process.env.SECURITY_KEY = security;
  calls.length = errors.length = infos.length = 0;
  reply = (res) => res.end(JSON.stringify(result));
});

function assertPrivate(value: string) {
  for (const item of [
    security,
    customerKey,
    prompt,
    "private-file",
    output,
    ...references,
  ])
    assert.ok(!value.includes(item), "Private image data escaped");
}

afterEach(() => {
  assertPrivate(JSON.stringify({ infos, errors }));
  assert.equal(runtime.metrics.currentParallelRequests, 0);
});

function generate(options: Record<string, unknown> = {}) {
  return fetch(base + "/generations", {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-request-id": "caller-id",
      authorization: "Bearer " + security,
    },
    body: JSON.stringify({ security_key: security, ...params, ...options }),
  });
}

function form(count = 2) {
  const data = new FormData();
  for (const [field, value] of Object.entries({
    ...params,
    security_key: security,
  }))
    data.append(field, String(value));
  for (let i = 0; i < count; i++) {
    const png = Buffer.from(references[i % 2], "base64");
    data.append(
      "image[]",
      new Blob([png], { type: "image/png" }),
      "private-file-" + i,
    );
  }
  return data;
}

function edit(body = form()) {
  return fetch(base + "/edits", { method: "POST", body });
}

test("forwards only generation options and preserves the entire provider result", async () => {
  const res = await generate({ timeout: 5000 });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), result);
  assert.deepEqual(
    JSON.parse(res.headers.get("x-openai-image-usage")!),
    result.usage,
  );
  assert.equal(res.headers.get("x-incoming-request-id"), "caller-id");
  assert.ok(res.headers.get("x-proxy-request-id"));
  assert.equal(res.headers.get("x-openai-proxy-upstream-timeout-ms"), "5000");
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.path, "/v1/images/generations");
  assert.equal(call.headers.authorization, "Bearer sk-proxy-default");
  assert.equal(call.headers["openai-project"], "proxy-project");
  assert.deepEqual(JSON.parse(call.bytes.toString()), params);
  assert.equal(runtime.metrics.maxPromptTokens, 9);
  assert.equal(runtime.metrics.maxCompletionTokens, 6);
  assert.match(infos.at(-1)!.message, /req_image_upstream/);
});

test("a connection lost while flushing the image is logged as cancelled", async (t) => {
  const closed = Promise.withResolvers<void>();
  proxy.prependOnceListener("request", (_req, res) => {
    const socket = res.socket!;
    res.once("close", () => setImmediate(closed.resolve));
    t.mock.method(socket, "uncork", () => socket.destroy());
  });
  await assert.rejects(generate());
  await closed.promise;
  assert.match(infos.at(-1)!.message, /client_cancelled/);
});

test("forwards the requested model unchanged for each generation and edit", async () => {
  for (const model of ["gpt-image-2.6-flare", "test-image-vNext"]) {
    const generated = await generate({ model });
    assert.equal(generated.status, 200);
    assert.equal(JSON.parse(calls.at(-1)!.bytes.toString()).model, model);

    const body = form();
    body.set("model", model);
    const edited = await edit(body);
    assert.equal(edited.status, 200);
    const call = calls.at(-1)!;
    const sent = await new Response(call.bytes, {
      headers: { "content-type": call.headers["content-type"]! },
    }).formData();
    assert.deepEqual(sent.getAll("model"), [model]);
  }
  assert.equal(calls.length, 4);
});

test("requires a nonblank image model before dispatch", async () => {
  for (const model of [undefined, null, "", "   ", 42, [params.model]])
    assert.equal((await generate({ model })).status, 400);
  for (const model of [undefined, "", "   "]) {
    const body = form(1);
    if (model === undefined) body.delete("model");
    else body.set("model", model);
    assert.equal((await edit(body)).status, 400);
  }
  assert.equal(calls.length, 0);
});

test("passes optional image settings and never invents usage", async () => {
  reply = (res) => res.end(JSON.stringify({ data: result.data }));
  const settings = { size: "1536x1024", quality: "high", output_format: "png" };
  const res = await generate({
    ...settings,
    openai_api_key: customerKey,
    project: "user-project",
  });
  assert.deepEqual(await res.json(), { data: result.data });
  assert.equal(res.headers.get("x-openai-image-usage"), null);
  assert.deepEqual(JSON.parse(calls[0].bytes.toString()), {
    ...params,
    ...settings,
  });
  assert.equal(calls[0].headers.authorization, "Bearer " + customerKey);
  assert.equal(calls[0].headers["openai-project"], "user-project");
});

test("a caller's key without a project never inherits the proxy project", async () => {
  const res = await generate({ openai_api_key: customerKey, project: "" });
  assert.equal(res.status, 200);
  assert.equal(calls[0].headers.authorization, "Bearer " + customerKey);
  assert.equal(calls[0].headers["openai-project"], undefined);
});

test("forwards both extensionless references in order as PNGs with caller credentials", async () => {
  const body = form();
  body.append("openai_api_key", customerKey);
  body.append("project", "user-project");
  body.append("organization", "user-org");
  body.append("timeout", "5000");
  const res = await edit(body);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), result);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.path, "/v1/images/edits");
  assert.equal(call.headers.authorization, "Bearer " + customerKey);
  assert.equal(call.headers["openai-project"], "user-project");
  assert.equal(call.headers["openai-organization"], "user-org");
  const sent = await new Response(call.bytes, {
    headers: { "content-type": call.headers["content-type"]! },
  }).formData();
  assert.deepEqual([...sent.keys()].sort(), [
    "image[]",
    "image[]",
    "model",
    "n",
    "prompt",
  ]);
  assert.equal(sent.get("model"), params.model);
  assert.equal(sent.get("n"), "1");
  assert.equal(sent.get("prompt"), prompt);
  for (const [index, file] of sent.getAll("image[]").entries()) {
    assert.ok(file instanceof File);
    assert.equal(file.name, `image-${index}.png`);
    assert.equal(file.type, "image/png");
    assert.equal(
      Buffer.from(await file.arrayBuffer()).toString("base64"),
      references[index],
    );
  }
});

test("fails closed on absent, incorrect or unconfigured proxy keys", async () => {
  for (const key of [undefined, "", "wrong"]) {
    assert.equal((await generate({ security_key: key })).status, 403);
    const data = form(1);
    data.set("security_key", key ?? "");
    assert.equal((await edit(data)).status, 403);
  }
  delete process.env.SECURITY_KEY;
  assert.equal((await generate({ security_key: undefined })).status, 403);
  assert.equal(calls.length, 0);
});

test("the shared body authentication guard rejects unconfigured keys on existing routes", async () => {
  for (const key of [undefined, "", "  "]) {
    if (key === undefined) delete process.env.SECURITY_KEY;
    else process.env.SECURITY_KEY = key;
    const res = await fetch(new URL("/openai", base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ security_key: key, model: "test", messages: [] }),
    });
    assert.equal(res.status, 403);
  }
  assert.equal(calls.length, 0);
});

test("rejects invalid options, media types and malformed input before dispatch", async () => {
  for (const bad of [
    { prompt: " " },
    { n: 2 },
    { n: "1" },
    { stream: true },
    { size: 12 },
    { quality: "bad" },
    { output_format: "jpeg" },
    { image: "https://invalid" },
    { openai_api_key: [] },
    { openai_api_key: "" },
    { project: "bad\nproject" },
  ])
    assert.equal((await generate(bad)).status, 400);
  for (const [path, type, status] of [
    ["generations", "text/plain", 415],
    ["generations", "application/json", 400],
    ["edits", "application/json", 415],
    ["edits", "multipart/form-data; boundary=broken", 400],
  ] as const) {
    const res = await fetch(base + "/" + path, {
      method: "POST",
      headers: { "content-type": type },
      body: prompt,
    });
    assert.equal(res.status, status);
    assertPrivate(await res.text());
  }
  assert.equal(calls.length, 0);
});

test("enforces ordered file fields, PNG signatures, and reference count", async () => {
  const duplicate = form(1);
  duplicate.append("n", "1");
  const remote = form(0);
  remote.append("image[]", "https://example.invalid/ref.png");
  const fake = form(0);
  fake.append("image[]", new Blob(["plaintext"], { type: "image/png" }));
  const unsupported = form(1);
  unsupported.append("mask", new Blob(["mask"]));
  for (const data of [form(0), form(17), duplicate, remote, fake, unsupported])
    assert.equal((await edit(data)).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await edit(form(16))).status, 200);
  assert.equal(calls.length, 1);
});

test("caps uploads with and without a content length", async () => {
  assert.equal(
    (await generate({ prompt: "x".repeat(256 * 1024) })).status,
    413,
  );
  const chunks = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 11; i++)
        controller.enqueue(new Uint8Array(1024 * 1024));
      controller.close();
    },
  });
  const init = {
    method: "POST",
    body: chunks,
    duplex: "half",
    headers: { "content-type": "multipart/form-data; boundary=test" },
  };
  const res = await fetch(base + "/edits", init);
  assert.equal(res.status, 413);
  assert.equal(calls.length, 0);
});

test("image rejections retain provider identifiers without private text", async () => {
  for (const request of [generate, edit]) {
    const type = "invalid_request_error";
    const code = "invalid_value";
    reply = (res) => {
      res.writeHead(400);
      res.end(JSON.stringify({ error: { type, code, message: prompt } }));
    };
    const res = await request();
    assert.equal(res.status, 400);
    const text = await res.text();
    assertPrivate(text);
    const upstream = JSON.parse(text).error.upstream;
    assert.deepEqual(upstream, {
      status: 400,
      requestId: "req_image_upstream",
      type,
      code,
    });
    assert.deepEqual(JSON.parse(errors.at(-1)!.message).upstream, upstream);
  }
});

test("never retries either operation and withholds upstream error text", async () => {
  for (const [request, status] of [
    [generate, 429],
    [edit, 503],
  ] as const) {
    calls.length = 0;
    reply = (res) => {
      res.writeHead(status, { "x-should-retry": "true" });
      res.end(
        JSON.stringify({
          error: {
            message: [prompt, customerKey, security, output].join(" "),
            type: prompt,
            code: customerKey,
          },
        }),
      );
    };
    const res = await request();
    assert.equal(res.status, status);
    const text = await res.text();
    assertPrivate(text);
    assert.equal(
      JSON.parse(text).error.upstream.requestId,
      "req_image_upstream",
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers["x-stainless-retry-count"], "0");
  }
});

test("malformed JSON or a missing provider image is a sanitized 502", async () => {
  for (const body of [
    prompt + security,
    JSON.stringify({ error: { message: prompt } }),
    '{"data":[]}',
  ]) {
    reply = (res) => res.end(body);
    const res = await generate();
    assert.equal(res.status, 502);
    assertPrivate(await res.text());
  }
  assert.equal(calls.length, 3);
});

test("a redirect cannot replay the POST at a second destination", async () => {
  reply = (res) => res.writeHead(307, { location: "/v1/changed" }).end();
  const res = await edit();
  assert.equal(res.status, 502);
  assert.equal(calls.length, 1);
});

test(
  "client cancellation aborts the upstream request and releases the lease",
  { timeout: 5000 },
  async () => {
    const controller = new AbortController();
    const closed = Promise.withResolvers<void>();
    const received = Promise.withResolvers<void>();
    reply = (res) => {
      res.once("close", () => closed.resolve());
      received.resolve();
    };
    const pending = fetch(base + "/edits", {
      method: "POST",
      body: form(),
      signal: controller.signal,
    });
    await received.promise;
    assert.equal(runtime.metrics.currentParallelRequests, 1);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    await closed.promise;
    assert.equal(calls.length, 1);
    assert.equal(runtime.metrics.currentParallelRequests, 0);
    assert.match(infos.at(-1)!.message, /client_cancelled/);
  },
);

test("rejects overload before dispatch and releases capacity after timeout", async () => {
  const lease = runtime.concurrencyLimiter.tryAcquire()!;
  try {
    assert.equal((await edit()).status, 503);
    assert.equal(calls.length, 0);
  } finally {
    lease.release();
  }
  reply = () => {};
  const res = await generate({ timeout: 200 });
  assert.equal(res.status, 504);
  assert.equal(calls.length, 1);
});
