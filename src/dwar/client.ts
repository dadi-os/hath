/**
 * HTTP client for Dwar chat (the agent loop, streamed, and one-shot complete) and image describe.
 * Every chat call goes to `/chat/complete`: an agent step streams from `/chat/complete/stream` with
 * the agent doctrine (`prompts/agent.md`) as a cached system block (see agentBody), at Dwar's configured effort,
 * so its summarized thinking can be shown while it runs; the step's result is the stream's final
 * `message`, the same body the plain route returns.
 */

import axios, { type AxiosInstance } from "axios";
import { z } from "zod";
import type { Config } from "../config.js";
import { loadPrompt } from "../prompts.js";
import { HathError } from "../errors.js";
import type { DwarChatRequest, DwarChatResponse, DwarUsage } from "../types/domain.js";

const chatBlockSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    text: z.string(),
    thought_signature: z.string().nullish(),
  }),
  z.object({
    type: z.literal("thinking"),
    thinking: z.string(),
    signature: z.string().nullish(),
  }),
  z.object({ type: z.literal("redacted_thinking"), data: z.string() }),
  z.object({
    type: z.literal("tool_use"),
    id: z.string(),
    name: z.string(),
    input: z.record(z.string(), z.unknown()),
    thought_signature: z.string().nullish(),
  }),
]);

const usageSchema = z.object({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_read_input_tokens: z.number(),
  cache_creation_input_tokens: z.number(),
});

const chatResponseSchema = z.object({
  provider: z.enum(["anthropic", "gemini"]),
  content: z.array(chatBlockSchema),
  stop_reason: z.enum(["end_turn", "tool_use", "max_tokens", "error"]),
  usage: usageSchema,
});

const describeResponseSchema = z.object({
  description: z.string().min(1),
  usage: usageSchema,
});

export type DwarDescribeImageRequest = {
  image: { media_type: string; data: string };
  prompt?: string;
};

export type DwarDescribeImageResponse = {
  description: string;
  usage: DwarUsage;
};

/** What a streamed agent step reports while it runs. */
export type DwarStreamHooks = {
  /** A piece of the step's summarized thinking, in order. */
  onThinking: (delta: string) => void;
  /** The call is being made again after a failed attempt: what that attempt streamed is void. */
  onRetry: () => void;
};

/**
 * Dwar surface used by Hath: the agent loop's chat (streamed), promptless complete, and image
 * captioning. `caller` is sent as X-Dadi-Caller (`hath/<agent id>`, `hath/router`, …) so Dwar's
 * inference log attributes each call's tokens to whoever spent them.
 */
export type DwarClient = {
  agent: (request: DwarChatRequest, caller: string, signal?: AbortSignal, hooks?: DwarStreamHooks) => Promise<DwarChatResponse>;
  complete: (request: DwarChatRequest, caller: string) => Promise<DwarChatResponse>;
  describeImage: (
    request: DwarDescribeImageRequest,
    caller: string,
  ) => Promise<DwarDescribeImageResponse>;
  webSearch: (request: DwarWebSearchRequest, caller: string) => Promise<DwarWebSearchResponse>;
  webFetch: (request: DwarWebFetchRequest, caller: string) => Promise<DwarWebFetchResponse>;
};

export type DwarWebSearchRequest = {
  query: string;
  max_results?: number | undefined;
  allowed_domains?: string[] | undefined;
  blocked_domains?: string[] | undefined;
};

const webSearchResponseSchema = z.object({
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      page_age: z.string().nullable().optional(),
      about: z.string().nullable().optional(),
    }),
  ),
  searches: z.number(),
});
export type DwarWebSearchResponse = z.infer<typeof webSearchResponseSchema>;

export type DwarWebFetchRequest = { urls: string[]; question?: string | undefined };

const webFetchResponseSchema = z.object({
  pages: z.array(
    z.object({
      url: z.string(),
      final_url: z.string(),
      status: z.number().nullable(),
      title: z.string(),
      text: z.string(),
      error: z.string().nullable(),
      answer: z.string().nullable().optional(),
    }),
  ),
});
export type DwarWebFetchResponse = z.infer<typeof webFetchResponseSchema>;

/**
 * DwarStreamError is a streamed call that failed: `retryable` as the plain call's failure would be
 * (no answer, a dropped stream, or a status of 500 and up), with the error type Hath reports.
 */
class DwarStreamError extends Error {
  constructor(
    readonly retryable: boolean,
    readonly type: "dwar" | "upstream_unreachable",
    message: string,
  ) {
    super(message);
  }
}

/** One Server-Sent Event of a Dwar chat stream. */
type StreamEvent = { name: string; data: string };

/** sseEvents yields the events of an SSE body as they arrive; comment lines are skipped. */
async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
    let end = buffer.indexOf("\n\n");
    while (end >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let name = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) {
          name = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""));
        }
      }
      if (data.length > 0) {
        yield { name, data: data.join("\n") };
      }
      end = buffer.indexOf("\n\n");
    }
  }
}

const streamErrorSchema = z.object({ error: z.object({ type: z.string(), message: z.string() }), status: z.number() });
const thinkingDeltaSchema = z.object({ index: z.number(), text: z.string() });

/** One block of a system sent as a list: `cache` ends a prefix resent unchanged (Dwar keeps a one-hour entry there). */
export type DwarSystemBlock = { type: "text"; text: string; cache?: boolean };

/** The body of a Dwar chat call: the step's request, with its system as blocks. Effort is Dwar's (its config), never the caller's. */
export type DwarChatBody = Omit<DwarChatRequest, "system"> & { system: string | DwarSystemBlock[] };

/**
 * agentBody is the body of an agent step: the step's system (`prompts/system.md`, charter, lineage,
 * directory) then the agent doctrine as the last, cached block. At Dwar's configured effort (xhigh) it is what Dwar's
 * deprecated `/chat/agent` built from the same system with its `agent.txt` (now `prompts/agent.md`),
 * block for block and cache mark for cache mark, so the request Anthropic gets is unchanged.
 */
export function agentBody(request: DwarChatRequest, doctrine: string): DwarChatBody {
  return {
    ...request,
    system: [
      { type: "text", text: request.system },
      { type: "text", text: doctrine, cache: true },
    ],
  };
}

/** Build a retrying axios client pointed at Dwar (`config.env.dwarBaseUrl`). */
export function createDwarClient(config: Config): DwarClient {
  const http: AxiosInstance = axios.create({
    baseURL: config.env.dwarBaseUrl,
    timeout: config.dwar.timeout_ms,
    headers: { "content-type": "application/json" },
  });

  async function postChat(
    path: string,
    request: DwarChatRequest,
    caller: string,
    signal?: AbortSignal,
  ): Promise<DwarChatResponse> {
    const data = await withRetry(config, () =>
      http.post(path, request, { headers: { "x-dadi-caller": caller }, ...(signal === undefined ? {} : { signal }) }).then((res) => res.data),
    );
    const parsed = chatResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw new HathError(502, "dwar", "Dwar chat response is malformed");
    }
    return parsed.data;
  }

  /**
   * streamChat makes one streamed chat call: thinking deltas go to `hooks`, and the result is the
   * stream's `message`. A stream that ends without one is a failed call, retried under the plain
   * call's policy (`withRetry`): no answer, a drop, or a status of 500 and up is retried; anything
   * else, or a malformed event, is a `502 dwar` error. Nothing a failed attempt streamed is kept.
   * `signal` aborts the call (never retried); `[dwar].timeout_ms` caps each attempt.
   */
  async function streamChat(
    path: string,
    request: DwarChatBody,
    caller: string,
    signal: AbortSignal | undefined,
    hooks: DwarStreamHooks | undefined,
  ): Promise<DwarChatResponse> {
    let attempt = 0;
    return (await withRetry(config, async () => {
      if (attempt++ > 0) {
        hooks?.onRetry();
      }
      return attemptStream(path, request, caller, signal, hooks);
    })) as DwarChatResponse;
  }

  async function attemptStream(
    path: string,
    request: DwarChatBody,
    caller: string,
    signal: AbortSignal | undefined,
    hooks: DwarStreamHooks | undefined,
  ): Promise<DwarChatResponse> {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(config.dwar.timeout_ms);
    const aborts = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    const failed = (err: unknown, during: string): Error => {
      if (signal?.aborted === true) {
        return signal.reason instanceof Error ? signal.reason : new Error("the Dwar call was cancelled");
      }
      const detail = err instanceof Error ? err.message : String(err);
      return new DwarStreamError(true, "upstream_unreachable", `Dwar ${during} failed: ${detail}`);
    };
    let response: Response;
    try {
      response = await fetch(`${config.env.dwarBaseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream", "x-dadi-caller": caller },
        body: JSON.stringify(request),
        signal: aborts,
      });
    } catch (err) {
      throw failed(err, "request");
    }
    if (!response.ok || response.body === null) {
      const body: unknown = await response.json().catch(() => null);
      throw new DwarStreamError(response.status >= 500, "dwar", dwarMessage(body));
    }
    try {
      for await (const event of sseEvents(response.body)) {
        if (event.name === "thinking") {
          const delta = thinkingDeltaSchema.safeParse(JSON.parse(event.data));
          if (delta.success) {
            hooks?.onThinking(delta.data.text);
          }
        } else if (event.name === "message") {
          const parsed = chatResponseSchema.safeParse(JSON.parse(event.data));
          if (!parsed.success) {
            throw new HathError(502, "dwar", "Dwar chat response is malformed");
          }
          return parsed.data;
        } else if (event.name === "error") {
          const error = streamErrorSchema.safeParse(JSON.parse(event.data));
          if (!error.success) {
            throw new HathError(502, "dwar", "Dwar chat stream error is malformed");
          }
          throw new DwarStreamError(error.data.status >= 500, "dwar", error.data.error.message);
        }
      }
    } catch (err) {
      if (err instanceof HathError || err instanceof DwarStreamError) {
        throw err;
      }
      if (err instanceof SyntaxError) {
        throw new HathError(502, "dwar", "Dwar chat stream is malformed");
      }
      throw failed(err, "stream");
    }
    if (signal?.aborted === true) {
      throw failed(null, "stream");
    }
    throw new DwarStreamError(true, "dwar", "Dwar chat stream ended without a message");
  }

  async function describeImage(
    request: DwarDescribeImageRequest,
    caller: string,
  ): Promise<DwarDescribeImageResponse> {
    const body: Record<string, unknown> = { image: request.image };
    if (request.prompt !== undefined) {
      body.prompt = request.prompt;
    }
    const data = await withRetry(config, () =>
      http
        .post("/image/describe", body, { headers: { "x-dadi-caller": caller } })
        .then((res) => res.data),
    );
    const parsed = describeResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw new HathError(502, "dwar", "Dwar image describe response is malformed");
    }
    return parsed.data;
  }

  async function postWeb<T>(path: string, body: unknown, caller: string, schema: z.ZodType<T>): Promise<T> {
    const data = await withRetry(config, () =>
      http.post(path, body, { headers: { "x-dadi-caller": caller } }).then((res) => res.data),
    );
    const parsed = schema.safeParse(data);
    if (!parsed.success) {
      throw new HathError(502, "dwar", `Dwar ${path} response is malformed`);
    }
    return parsed.data;
  }

  return {
    webSearch: (request, caller) => postWeb("/web/search", request, caller, webSearchResponseSchema),
    webFetch: (request, caller) => postWeb("/web/fetch", request, caller, webFetchResponseSchema),
    agent: (request, caller, signal, hooks) =>
      streamChat("/chat/complete/stream", agentBody(request, loadPrompt(config.serviceRoot, "agent.md")), caller, signal, hooks),
    complete: (request, caller) => postChat("/chat/complete", request, caller),
    describeImage,
  };
}

async function withRetry(config: Config, fn: () => Promise<unknown>): Promise<unknown> {
  const { retry_attempts: attempts, backoff_ms: backoff } = config.dwar;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (!isRetryable(err) || attempt === attempts - 1) {
        throw mapDwarError(err);
      }
      const delay = backoff[Math.min(attempt, backoff.length - 1)];
      if (delay === undefined) {
        throw mapDwarError(err);
      }
      await sleep(delay);
    }
  }
  throw mapDwarError(lastError);
}

function isRetryable(err: unknown): boolean {
  if (err instanceof DwarStreamError) {
    return err.retryable;
  }
  if (axios.isCancel(err)) {
    return false;
  }
  if (!axios.isAxiosError(err)) {
    return false;
  }
  if (!err.response) {
    return true;
  }
  return err.response.status >= 500;
}

function mapDwarError(err: unknown): HathError {
  if (err instanceof HathError) {
    return err;
  }
  if (err instanceof DwarStreamError) {
    return new HathError(502, err.type, err.type === "upstream_unreachable" ? "Dwar is unreachable" : err.message);
  }
  if (axios.isAxiosError(err)) {
    if (!err.response) {
      return new HathError(502, "upstream_unreachable", "Dwar is unreachable");
    }
    const message = dwarMessage(err.response.data);
    return new HathError(502, "dwar", message);
  }
  return new HathError(502, "dwar", "Dwar request failed");
}

function dwarMessage(data: unknown): string {
  if (typeof data === "object" && data !== null && "error" in data) {
    const error = (data as { error: unknown }).error;
    if (typeof error === "object" && error !== null && "message" in error) {
      const message = (error as { message: unknown }).message;
      if (typeof message === "string" && message.length > 0) {
        return message;
      }
    }
  }
  return "Dwar request failed";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
