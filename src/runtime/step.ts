/** One step of an agent's work: fold in what arrived, call the model on the fitted window, run its tools, record the turn whole. */

import { HathError } from "../errors.js";
import type {
  DwarChatRequest,
  DwarChatResponse,
  DwarMessage,
  DwarToolResultBlock,
  DwarToolUseBlock,
} from "../types/domain.js";
import { INGEST_MEMORY, YIELD } from "../types/domain.js";
import { mergeIngests } from "./memory.js";
import type { AssembledContext } from "./context.js";
import type { ToolExecResult } from "./tools.js";
import { CAPPED_TURN, CONTINUE_TURN, type ContextWindow, type FitReport } from "./window.js";

const TERMINATED = "stopped";

/** What a pass needs to take steps against the agent's window. */
export type StepDeps = {
  agentId: string;
  window: ContextWindow;
  /** `any` forces a tool call (the router); `auto` lets the model think before acting (an agent: a forced call skips thinking on Anthropic models). */
  toolChoice: "auto" | "any";
  /** True tags each model turn with its provider so Dwar can translate another provider's turns; the router's, on a context-free endpoint, go untagged. */
  tagTurns: boolean;
  /** The system prompt and the tools. */
  assemble: () => Promise<AssembledContext>;
  /** Messages to the agent newer than `afterSeq`, as it reads them (see context.ts arrivalsSince). */
  arrivalsSince: (afterSeq: number) => { texts: string[]; throughSeq: number };
  /** The Dwar chat call; the signal aborts the request in flight. */
  call: (request: DwarChatRequest, signal?: AbortSignal) => Promise<DwarChatResponse>;
  executeTool: (call: DwarToolUseBlock) => Promise<ToolExecResult>;
  /** Writes the `response` log row, with the fit report of the request it answers; runs before the turn's tools. */
  logResponse: (response: DwarChatResponse, window: FitReport) => Promise<void>;
  /** Writes the `tool_result` log row with the tool's name. */
  logToolResult: (call: DwarToolUseBlock, result: ToolExecResult) => Promise<void>;
};

/** prepareStep reads the system and tools and appends what arrived since the last step to the window. */
export async function prepareStep(deps: StepDeps): Promise<AssembledContext> {
  const assembled = await deps.assemble();
  const arrived = deps.arrivalsSince(deps.window.throughSeq);
  deps.window.pushMessages(arrived.texts, arrived.throughSeq);
  return assembled;
}

/** A step's request and the window's report of why its prompt costs what it does. */
export type StepRequest = { request: DwarChatRequest; window: FitReport };

/** The request a step sends: the window fitted under the prompt limit with the system and tools it chose (see window.ts fit). */
export function stepRequest(deps: StepDeps, assembled: AssembledContext): StepRequest {
  const fitted = deps.window.fit(assembled, new Date());
  return {
    request: { system: fitted.system, messages: fitted.messages, tools: fitted.tools, tool_choice: deps.toolChoice },
    window: fitted.report,
  };
}

/** How many times the agent asks again after its model returned an empty turn. */
const EMPTY_TURN_RETRIES = 1;

/**
 * callModel makes the model call and logs the response, asking once more when the
 * model returned an empty turn (no thinking, text or call), which Gemini did now and
 * then: three passes failed that way between 2026-10-14 and 2026-10-16. Null when `signal`
 * aborted while the call was out: the response is dropped unlogged.
 */
export async function callModel(
  deps: StepDeps,
  step: StepRequest,
  signal?: AbortSignal,
): Promise<DwarChatResponse | null> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await deps.call(step.request, signal);
    if (signal?.aborted === true) {
      return null;
    }
    await deps.logResponse(response, step.window);
    if (response.content.length > 0 || response.stop_reason === "error" || attempt >= EMPTY_TURN_RETRIES) {
      return response;
    }
  }
}

/**
 * runStep records one model turn and its tool results in the window, with what the call
 * measured (see ContextWindow.measure). A turn with no tool call is followed by a continue note
 * (CAPPED_TURN when it ran out of output room), so the agent keeps going however often that
 * happens; only yield (or a stop) ends it. An empty turn fails the pass. Returns
 * true when the pass should exit.
 */
export async function runStep(
  deps: StepDeps,
  response: DwarChatResponse,
  isStopped: () => boolean,
): Promise<boolean> {
  deps.window.measure(response.usage);
  const outputTokens = response.usage.output_tokens;
  const assistant: DwarMessage = deps.tagTurns ? { role: "assistant", content: response.content, provider: response.provider } : { role: "assistant", content: response.content };
  const uses = response.content.filter(
    (block): block is DwarToolUseBlock => block.type === "tool_use",
  );

  if (uses.length === 0) {
    if (response.stop_reason === "error") {
      throw new HathError(502, "dwar", "model stopped with an error and no tool call");
    }
    if (response.content.length === 0) {
      throw new HathError(502, "dwar", "model returned an empty turn");
    }
    deps.window.pushStep(assistant, { note: response.stop_reason === "max_tokens" ? CAPPED_TURN : CONTINUE_TURN }, outputTokens);
    return false;
  }

  const results: DwarToolResultBlock[] = [];
  let yielded = false;
  let stopped = false;
  const merged = mergeIngests(uses.filter((call) => call.name === INGEST_MEMORY));
  for (const call of uses) {
    if (isStopped() && call.name !== YIELD) {
      const result: ToolExecResult = { content: TERMINATED, isError: true, audit: { terminated: true } };
      await deps.logToolResult(call, result);
      results.push({ type: "tool_result", tool_use_id: call.id, content: result.content, is_error: true });
      stopped = true;
      continue;
    }
    const result = merged === null || call.name !== INGEST_MEMORY ? await deps.executeTool(call) : await executeMerged(deps, merged, call);
    if (call.name === YIELD) {
      yielded = true;
    }
    await deps.logToolResult(call, result);
    results.push({
      type: "tool_result",
      tool_use_id: call.id,
      content: result.modelContent ?? result.content,
      is_error: result.isError,
    });
    if (isStopped() && call.name !== YIELD) {
      stopped = true;
    }
  }
  deps.window.pushStep(assistant, { results }, outputTokens);
  if (yielded) {
    deps.window.markYield();
  }
  return yielded || stopped || isStopped();
}

/**
 * executeMerged is the result of one ingest_memory call among several in a turn that went to
 * Yaad as one request: the first of them runs the request and returns what it stored; each
 * later one points at it, since the stored nodes carry no record of which text made them.
 */
async function executeMerged(deps: StepDeps, merged: { first: DwarToolUseBlock; call: DwarToolUseBlock }, call: DwarToolUseBlock): Promise<ToolExecResult> {
  if (call.id === merged.first.id) {
    return deps.executeTool(merged.call);
  }
  return { content: JSON.stringify({ stored_with: merged.first.id }), isError: false, audit: { stored_with: merged.first.id } };
}
