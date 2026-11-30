import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { Config } from "../src/config.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { agentBody, createDwarClient } from "../src/dwar/client.js";
import { HathError } from "../src/errors.js";
import type { DwarChatRequest } from "../src/types/domain.js";

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

let handlers: Handler[] = [];
const seen: { path: string; caller: string | undefined; body: string }[] = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    seen.push({ path: req.url ?? "", caller: req.headers["x-dadi-caller"] as string | undefined, body });
    const handler = handlers.shift();
    if (handler === undefined) {
      res.writeHead(500).end();
      return;
    }
    handler(req, res, body);
  });
});
let baseUrl = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const serviceRoot = fileURLToPath(new URL("..", import.meta.url));

function client() {
  const config = { serviceRoot, env: { dwarBaseUrl: baseUrl }, dwar: { timeout_ms: 2000, retry_attempts: 3, backoff_ms: [1, 1, 1] } } as unknown as Config;
  return createDwarClient(config);
}

const request: DwarChatRequest = { system: "s", messages: [{ role: "user", content: "hi" }], tools: [], tool_choice: "auto" };
const message = {
  provider: "anthropic",
  content: [
    { type: "thinking", thinking: "Reading the page first.", signature: "sig" },
    { type: "tool_use", id: "tu_1", name: "web_fetch", input: { urls: ["https://piazza.com"] } },
  ],
  stop_reason: "tool_use",
  usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 },
};

const sse = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

function streams(...chunks: string[]): Handler {
  return (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const chunk of chunks) {
      res.write(chunk);
    }
    res.end();
  };
}

function fails(status: number, type: string, text: string): Handler {
  return (_req, res) => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { type, message: text } }));
  };
}

function hooks() {
  const thinking: string[] = [];
  let retries = 0;
  return {
    thinking,
    retries: () => retries,
    hooks: { onThinking: (delta: string) => thinking.push(delta), onRetry: () => (retries += 1) },
  };
}

test("an agent step streams from /chat/complete/stream with the agent doctrine as its last cached system block and no effort field", async () => {
  seen.length = 0;
  const whole = sse("thinking", { index: 0, text: "Reading the " }) + sse("thinking", { index: 0, text: "page first." }) + sse("text", { index: 1, text: "x" });
  handlers = [streams(": ping\n\n", whole.slice(0, 17), whole.slice(17), sse("tool_use", { index: 1, id: "tu_1", name: "web_fetch" }), sse("message", message))];
  const watch = hooks();

  const response = await client().agent(request, "hath/finance-specialist", undefined, watch.hooks);

  assert.deepEqual(response, message);
  assert.deepEqual(watch.thinking, ["Reading the ", "page first."]);
  assert.equal(watch.retries(), 0);
  assert.equal(seen[0]?.path, "/chat/complete/stream");
  assert.equal(seen[0]?.caller, "hath/finance-specialist");
  const doctrine = readFileSync(new URL("../prompts/agent.md", import.meta.url), "utf8").trim();
  assert.deepEqual(JSON.parse(seen[0]?.body ?? ""), {
    ...request,
    system: [
      { type: "text", text: "s" },
      { type: "text", text: doctrine, cache: true },
    ],
  });
  assert.deepEqual(agentBody(request, doctrine), JSON.parse(seen[0]?.body ?? ""));
});

test("a dropped stream, a 5xx and a 5xx error event are retried; what the failed attempt streamed is voided", async () => {
  handlers = [
    streams(sse("thinking", { index: 0, text: "half a thought" })),
    fails(503, "provider_unconfigured", "no key"),
    streams(sse("thinking", { index: 0, text: "again" }), sse("error", { error: { type: "provider", message: "overloaded" }, status: 502 })),
  ];
  const watch = hooks();
  await assert.rejects(client().agent(request, "hath/a", undefined, watch.hooks), (err: unknown) => {
    assert.ok(err instanceof HathError);
    assert.equal(err.type, "dwar");
    assert.equal(err.message, "overloaded");
    return true;
  });
  assert.equal(watch.retries(), 2);

  handlers = [streams(sse("thinking", { index: 0, text: "x" })), streams(sse("message", message))];
  const retried = hooks();
  assert.deepEqual(await client().agent(request, "hath/a", undefined, retried.hooks), message);
  assert.equal(retried.retries(), 1);
});

test("a 4xx (an old Dwar without the stream route included), a 4xx error event and a malformed message are not retried", async () => {
  for (const [handler, expected] of [
    [fails(404, "not_found", "Not Found"), "Not Found"],
    [streams(sse("error", { error: { type: "invalid_request", message: "bad turn" }, status: 422 })), "bad turn"],
    [streams(sse("message", { provider: "anthropic" })), "Dwar chat response is malformed"],
    [streams("event: message\ndata: {not json\n\n"), "Dwar chat stream is malformed"],
  ] as const) {
    seen.length = 0;
    handlers = [handler, streams(sse("message", message))];
    await assert.rejects(client().agent(request, "hath/a"), (err: unknown) => err instanceof HathError && err.statusCode === 502 && err.message === expected);
    assert.equal(seen.length, 1, expected);
  }
  handlers = [];
});

test("an abort cancels the stream and is not retried", async () => {
  seen.length = 0;
  handlers = [
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sse("thinking", { index: 0, text: "slow" }));
    },
  ];
  const controller = new AbortController();
  const watch = hooks();
  const call = client().agent(request, "hath/a", controller.signal, {
    onThinking: (delta) => {
      watch.hooks.onThinking(delta);
      controller.abort();
    },
    onRetry: watch.hooks.onRetry,
  });
  await assert.rejects(call);
  assert.deepEqual(watch.thinking, ["slow"]);
  assert.equal(watch.retries(), 0);
  assert.equal(seen.length, 1);
});

test("the router's plain call still sends its system as one string to /chat/complete", async () => {
  seen.length = 0;
  handlers = [
    (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(message));
    },
  ];
  assert.deepEqual(await client().complete(request, "hath/router"), message);
  assert.equal(seen[0]?.path, "/chat/complete");
  assert.deepEqual(JSON.parse(seen[0]?.body ?? ""), request);
});

test("an unreachable Dwar is retried and then upstream_unreachable", async () => {
  const config = { serviceRoot, env: { dwarBaseUrl: "http://127.0.0.1:1" }, dwar: { timeout_ms: 2000, retry_attempts: 2, backoff_ms: [1] } } as unknown as Config;
  const watch = hooks();
  await assert.rejects(createDwarClient(config).agent(request, "hath/a", undefined, watch.hooks), (err: unknown) => err instanceof HathError && err.type === "upstream_unreachable");
  assert.equal(watch.retries(), 1);
});
