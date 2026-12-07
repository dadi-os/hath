/**
 * An agent's rolling transcript: one continuous list of everything that reached it and every step
 * it took, of which each model call sends the newest slice that fits under the prompt limit.
 *
 * The transcript is a list of units, the smallest pieces it ever drops: an inbound message (from
 * Ankur, an agent, a reminder or hath), or a step (one model turn with the results of its tool
 * calls, or with the note that followed a turn that called none). A tool call never loses its
 * result and a result never loses its call, because both live in one unit.
 *
 * Steps of the work in progress replay whole, thinking included, so the provider can continue its
 * tool loop. When the work ends its steps settle: their thinking is dropped (later work never
 * replays it), a turn that called no tool goes with its note, and a result over
 * SETTLED_RESULT_MAX_CHARS, or one holding an image, reads as a receipt naming the file it was
 * saved to. Settling is the one time older entries change, so the provider's cached prefix holds
 * from one stretch of work to the next up to where the last began.
 *
 * Before each call the prompt is fitted: while it would pass `limit - margin` tokens, the work's
 * thinking leaves first (the newest turn's stays), then the oldest units leave in one jump down to
 * `limit - margin - trim`, so the cached prefix survives the steps between jumps; when the cache
 * has gone cold anyway the jump is only as large as it must be. A newest step that alone passes
 * the limit shows its largest results as receipts.
 *
 * The prompt's size is known from the provider's own count: each call's usage measures the whole
 * prompt it sent, and the units, system and tools that were new in it share what that count adds
 * to the parts already measured, in proportion to their estimates. A later prompt is then the sum
 * of measured parts, plus estimates only for what is new since.
 */

import { createHash } from "node:crypto";
import { format, formatISO } from "date-fns";
import { HathError } from "../errors.js";
import type { DwarChatRequest, DwarMessage, DwarToolResultBlock, DwarToolUseBlock, DwarUsage } from "../types/domain.js";
import { resultPath, savesResult } from "./files.js";
import { formatActions, resultText } from "./record.js";
import type { TranscriptEntry } from "./transcript.js";

/**
 * User turn recorded after a model turn with no tool call, so the agent keeps going. It says the
 * text went nowhere: a model that writes its report as text believes it was sent, and then waits
 * on a reply that never comes.
 */
export const CONTINUE_TURN = "[continue] The text you just wrote reached no one: only a send_message call delivers anything.";

/**
 * User turn recorded after a turn that ran out of output room while thinking and did nothing. Its
 * thinking is not kept, so without this the agent plans the same thing from the start and runs
 * out again: schedule-specialist did that 32 times on 2026-10-18.
 */
export const CAPPED_TURN =
  "[continue] Your last turn ran out of output room while thinking and did nothing, and that thinking is gone. Do not plan it all again in your head: take the next step now, and for a large piece of work write the plan down first (a file, or a message) and then act on it a part at a time.";

/** How many turns in a row may run out of output room while thinking before the work stops. */
export const CAPPED_TURNS_MAX = 3;

/** How a result shown as its receipt opens (see receipt). */
export const RECEIPT_PREFIX = "[too large]";

/**
 * A settled step replays a result up to this many characters (about 12k tokens, an eighth of the
 * prompt); a longer one reads as its receipt, so no single entry crowds out the transcript. On the
 * 15 days to 2026-12-01, 1.6% of tool results were longer and held 5.6% of all result text.
 */
export const SETTLED_RESULT_MAX_CHARS = 24_000;

/** How much of a call's input a receipt names. */
const RECEIPT_INPUT_CHARS = 160;

/** How much of a result's opening a receipt keeps. */
const RECEIPT_HEAD_CHARS = 200;

/** The turn that opens a view whose oldest entries left it. */
export const TRIMMED_TURN =
  "[trimmed] A note from hath, not a message: older entries of your transcript are out of view. get_messages, get_logs, my_activity and recall_memory reach them.";

/** Introduces the actions of the current work's steps that left the view, listed after TRIMMED_TURN. */
const TRIMMED_ACTIONS = "Actions your recent steps took, which left your view. They ran; never redo one:";

/**
 * Characters per token of prose (messages, thinking, system) when estimating what no call has
 * measured yet. Haiku 5.5 counted 2.37 on a real agent thread (2026-10-10), rounded down.
 */
export const PROSE_CHARS_PER_TOKEN = 2.3;

/**
 * Characters per token of data (tool results, tool inputs, tool schemas): JSON with ids and URLs
 * packs denser than prose. Tool results measured a median of 2.13 (p5 1.73) on 1,449 steps to
 * 2026-12-01, so 1.7 rarely undercounts.
 */
export const DATA_CHARS_PER_TOKEN = 1.7;

/**
 * Tokens an image in a tool result is counted at, whatever its size: Dwar shrinks every image to
 * the provider's limits, so its cost is about fixed, and its base64 length says nothing.
 */
export const IMAGE_TOKEN_ESTIMATE = 1600;

/** How many images the work in progress shows at once: the newest. Older ones read as receipts. */
export const WORK_IMAGES_KEPT = 3;

/**
 * How long a prompt prefix stays cached after it was last read: Dwar marks the end of the settled
 * transcript with Anthropic's one-hour entry. Past this, the next call rewrites the whole prompt,
 * so a trim then costs nothing extra and fits as tightly as it can. A little under the hour, so a
 * call near the edge counts as cold.
 */
export const CACHE_WARM_MS = 55 * 60_000;

/** How a window fits its prompt (config `runtime.prompt_*`). */
export type WindowLimits = {
  /** The provider's price step: no prompt may pass this many tokens. */
  limitTokens: number;
  /** Room kept under the limit for what the estimate of new content may miss. */
  marginTokens: number;
  /** How far under `limit - margin` a trim brings the prompt while the cache is warm. */
  trimTokens: number;
  /** The folder hath keeps files in (config `files.dir`), where large tool results are saved. */
  filesDir: string;
};

/** A part's weight in the prompt: measured by a call, or estimated until one sends it. */
type Weight = { tokens: number; measured: boolean };

type MessageUnit = { kind: "message"; text: string; weight: Weight };

type StepUnit = {
  kind: "step";
  /** The model turn as the provider returned it. */
  turn: DwarMessage;
  /** Its tool results, in call order; empty for a turn that called no tool. */
  results: DwarToolResultBlock[];
  /** The note that followed a turn that called no tool; null otherwise. */
  note: string | null;
  /** The provider's output count for the turn: its weight while its thinking replays. */
  outputTokens: number | null;
  /** True while the turn replays its thinking. */
  thinking: boolean;
  /** True once its work ended (see settle). */
  settled: boolean;
  /** The tool_use ids whose results read as receipts. */
  receipts: Set<string>;
  weight: Weight;
};

type Unit = MessageUnit | StepUnit;

/** What a fit sent: the parts of the prompt, so the call's usage can measure them. */
type Sent = { units: Unit[]; note: Weight | null };

/** What a window's prompt is fitted around: the system and tools sent with it. */
export type Fixed = Pick<DwarChatRequest, "system" | "tools">;

/** ContextWindow is one agent's rolling transcript (see the module doc). */
export class ContextWindow {
  private units: Unit[] = [];
  /** True once loaded from the log (see context.ts loadWindow), or for a window that has no history to load. */
  loaded = false;
  /** True when older entries exist than the oldest unit. */
  private trimmed = false;
  /** The newest message seq folded in. */
  private seenThrough = 0;
  /** The current work's steps that a trim took out of view, for the trimmed note. */
  private trimmedActions: DwarMessage[] = [];
  private note: { text: string; weight: Weight } | null = null;
  private fixed: { key: string; weight: Weight } | null = null;
  private sent: Sent | null = null;
  /** When the agent's last call went out; undefined before its first in this process. */
  private lastCallAt: number | undefined;
  /** Units pushed so far, and how many there were when the agent last yielded. */
  private pushes = 0;
  private yieldedAt: number | undefined;
  /** Turns in a row that ran out of output room while thinking. */
  private cappedStreak = 0;

  constructor(private readonly limits: WindowLimits) {}

  /** load fills a fresh window with what the log holds (see context.ts loadWindow). */
  load(units: { messages: { at: Date; text: string }[]; steps: { at: Date; turn: DwarMessage; results: DwarToolResultBlock[] }[] }, olderExist: boolean, throughSeq: number): void {
    const merged: { at: Date; unit: Unit }[] = [
      ...units.messages.map((message) => ({ at: message.at, unit: messageUnit(message.text) })),
      ...units.steps.map((step) => ({ at: step.at, unit: this.settledStep(step.turn, step.results) })),
    ];
    merged.sort((a, b) => a.at.getTime() - b.at.getTime());
    this.units = merged.map((entry) => entry.unit);
    this.trimmed = olderExist;
    this.seenThrough = throughSeq;
    this.loaded = true;
  }

  /** The newest message seq folded in. */
  get throughSeq(): number {
    return this.seenThrough;
  }

  /** pushMessages appends inbound messages through `throughSeq`, each as the agent reads it. */
  pushMessages(texts: string[], throughSeq: number): void {
    for (const text of texts) {
      this.units.push(messageUnit(text));
      this.pushes += 1;
    }
    this.seenThrough = Math.max(this.seenThrough, throughSeq);
  }

  /**
   * pushStep appends one step of the work in progress: the model turn and its results, or the note
   * that followed a turn that called no tool. Images past WORK_IMAGES_KEPT in the work read as receipts.
   */
  pushStep(turn: DwarMessage, after: { results: DwarToolResultBlock[] } | { note: string }, outputTokens: number): void {
    const unit: StepUnit = {
      kind: "step",
      turn,
      results: "results" in after ? after.results : [],
      note: "note" in after ? after.note : null,
      outputTokens,
      thinking: true,
      settled: false,
      receipts: new Set(),
      weight: { tokens: 0, measured: false },
    };
    unit.weight.tokens = this.estimate(unit);
    this.units.push(unit);
    this.pushes += 1;
    this.clearOldImages();
  }

  /** Record that the agent yielded with the transcript as it stands now. */
  markYield(): void {
    this.yieldedAt = this.pushes;
  }

  /** True when nothing has joined the transcript since the agent last yielded. */
  unchangedSinceYield(): boolean {
    return this.yieldedAt === this.pushes;
  }

  /** noteTurn counts a turn toward the streak of capped turns, or resets it; returns the streak's length. */
  noteTurn(capped: boolean): number {
    this.cappedStreak = capped ? this.cappedStreak + 1 : 0;
    return this.cappedStreak;
  }

  /**
   * settle ends the work in progress: its steps drop their thinking, a turn that called no tool goes
   * with its note, and large or image results read as receipts (see the module doc).
   */
  settle(): void {
    this.units = this.units.filter((unit) => unit.kind !== "step" || unit.settled || unit.results.length > 0);
    for (const unit of this.units) {
      if (unit.kind === "step" && !unit.settled) {
        unit.settled = true;
        unit.thinking = false;
        for (const block of unit.results) {
          if (imageCount(block.content) > 0 || resultText(block.content).length > SETTLED_RESULT_MAX_CHARS) {
            unit.receipts.add(block.tool_use_id);
          }
        }
        this.reweigh(unit);
      }
    }
    this.cappedStreak = 0;
    this.trimmedActions = [];
    this.yieldedAt = this.pushes;
  }

  /**
   * fit makes the prompt of `fixed` and this transcript fit under `limit - margin` before a call at
   * `now` (see the module doc), and returns the messages to send. Throws when the newest step alone
   * still passes it.
   */
  fit(fixed: Fixed, now: Date): DwarMessage[] {
    const key = createHash("sha1").update(JSON.stringify(fixed)).digest("hex");
    if (this.fixed?.key !== key) {
      this.fixed = { key, weight: { tokens: fixedEstimate(fixed), measured: false } };
    }
    const ceiling = this.limits.limitTokens - this.limits.marginTokens;
    if (this.total() > ceiling) {
      this.dropWorkThinking();
    }
    if (this.total() > ceiling) {
      const cold = this.lastCallAt === undefined || now.getTime() - this.lastCallAt >= CACHE_WARM_MS;
      const target = cold ? ceiling : ceiling - this.limits.trimTokens;
      while (this.total() > target && this.units.length > 1) {
        this.dropOldest();
      }
    }
    if (this.total() > ceiling) {
      this.dropLargestResults(ceiling);
    }
    const total = this.total();
    if (total > ceiling) {
      throw new HathError(500, "internal_error", `prompt is about ${total} tokens with nothing left to trim, over the ${ceiling}-token fit`);
    }
    this.lastCallAt = now.getTime();
    const note = this.noteShown();
    this.sent = { units: [...this.units], note: note === null ? null : note.weight };
    return this.withNow(this.view(), now);
  }

  /**
   * withNow appends the Now line to the tail of the view when the tail is a step's tool results,
   * so a long run reads a clock newer than its newest message. It sits after the cache mark and
   * only on the last message, so the cached prefix is untouched.
   */
  private withNow(view: DwarMessage[], now: Date): DwarMessage[] {
    const last = view[view.length - 1];
    const tail = this.units[this.units.length - 1];
    if (last === undefined || tail?.kind !== "step" || tail.settled || typeof last.content === "string" || last.role !== "user") {
      return view;
    }
    return [...view.slice(0, -1), { ...last, content: [...last.content, { type: "text", text: nowLine(now) }] }];
  }

  /**
   * measure records what the last call's prompt counted: the parts it sent that no call had
   * measured share what the count adds to the parts already measured, in proportion to their
   * estimates; when every part was measured, the system and tools take the difference.
   */
  measure(usage: DwarUsage): void {
    if (this.sent === null || this.fixed === null) {
      throw new Error("measured a call that was never fit");
    }
    const prompt = usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
    const parts = [this.fixed.weight, ...(this.sent.note === null ? [] : [this.sent.note]), ...this.sent.units.map((unit) => unit.weight)];
    const known = parts.filter((part) => part.measured).reduce((sum, part) => sum + part.tokens, 0);
    const fresh = parts.filter((part) => !part.measured);
    const residual = prompt - known;
    const estimated = fresh.reduce((sum, part) => sum + part.tokens, 0);
    for (const part of fresh) {
      part.tokens = residual < 0 ? 0 : estimated === 0 ? residual / fresh.length : (residual * part.tokens) / estimated;
      part.measured = true;
    }
    if (fresh.length === 0 || residual < 0) {
      this.fixed.weight.tokens = Math.max(0, this.fixed.weight.tokens + residual);
    }
    this.sent = null;
  }

  /** total is the prompt's weight now: system and tools, the trimmed note, every unit. */
  private total(): number {
    const note = this.noteShown();
    return (this.fixed?.weight.tokens ?? 0) + (note?.weight.tokens ?? 0) + this.units.reduce((sum, unit) => sum + unit.weight.tokens, 0);
  }

  /**
   * view is what the call sends: the trimmed note when older entries left (or the oldest unit is a
   * step, which cannot open a conversation), then every unit, with the one-hour cache mark on the
   * end of what the next work will resend unchanged: the last unit before the work's first step.
   */
  private view(): DwarMessage[] {
    const out: DwarMessage[] = [];
    const note = this.noteShown();
    if (note !== null) {
      out.push({ role: "user", content: note.text });
    }
    const firstUnsettled = this.units.findIndex((unit) => unit.kind === "step" && !unit.settled);
    const stableEnd = firstUnsettled === -1 ? this.units.length - 1 : firstUnsettled - 1;
    let marked = out.length - 1;
    this.units.forEach((unit, index) => {
      out.push(...this.render(unit));
      if (index === stableEnd) {
        marked = out.length - 1;
      }
    });
    if (marked >= 0) {
      out[marked] = { ...out[marked]!, cache_breakpoint: true };
    }
    return out;
  }

  /** noteShown is the trimmed note while the view needs one, rebuilt when its text changes. */
  private noteShown(): { text: string; weight: Weight } | null {
    if (!this.trimmed && this.units[0]?.kind !== "step") {
      return null;
    }
    const actions = formatActions(this.trimmedActions, this.limits.filesDir);
    const text = actions === null ? TRIMMED_TURN : `${TRIMMED_TURN}\n\n${TRIMMED_ACTIONS}\n${actions}`;
    if (this.note?.text !== text) {
      this.note = { text, weight: { tokens: Math.ceil(text.length / PROSE_CHARS_PER_TOKEN), measured: false } };
    }
    return this.note;
  }

  /** dropOldest takes the oldest unit out of view, keeping the actions of a step of the work in progress for the note. */
  private dropOldest(): void {
    const unit = this.units.shift()!;
    if (unit.kind === "step" && !unit.settled) {
      this.trimmedActions.push(...this.render(unit));
    }
    this.trimmed = true;
  }

  /** dropWorkThinking drops the thinking of every step of the work in progress but the newest, which the provider needs to continue its tool loop. */
  private dropWorkThinking(): void {
    const steps = this.units.filter((unit): unit is StepUnit => unit.kind === "step" && unit.thinking);
    for (const unit of steps.slice(0, -1)) {
      unit.thinking = false;
      this.reweigh(unit);
    }
  }

  /** dropLargestResults shows the largest results still shown whole as receipts, biggest first, until the prompt fits `ceiling`. */
  private dropLargestResults(ceiling: number): void {
    const shown = this.units.flatMap((unit) =>
      unit.kind === "step" ? unit.results.filter((block) => !unit.receipts.has(block.tool_use_id)).map((block) => ({ unit, block, chars: resultText(block.content).length })) : [],
    );
    shown.sort((a, b) => b.chars - a.chars);
    for (const { unit, block } of shown) {
      if (this.total() <= ceiling) {
        return;
      }
      unit.receipts.add(block.tool_use_id);
      this.reweigh(unit);
    }
  }

  /** clearOldImages shows the work's oldest images as receipts once it holds more than WORK_IMAGES_KEPT; the newest step keeps its own. */
  private clearOldImages(): void {
    const live = this.units.flatMap((unit) =>
      unit.kind === "step" && !unit.settled
        ? unit.results.filter((block) => imageCount(block.content) > 0 && !unit.receipts.has(block.tool_use_id)).map((block) => ({ unit, block }))
        : [],
    );
    let shown = live.reduce((sum, { block }) => sum + imageCount(block.content), 0);
    for (const { unit, block } of live.slice(0, -1)) {
      if (shown <= WORK_IMAGES_KEPT) {
        return;
      }
      unit.receipts.add(block.tool_use_id);
      shown -= imageCount(block.content);
      this.reweigh(unit);
    }
  }

  /** settledStep is a step loaded from the log: already settled. */
  private settledStep(turn: DwarMessage, results: DwarToolResultBlock[]): StepUnit {
    const unit: StepUnit = {
      kind: "step",
      turn,
      results,
      note: null,
      outputTokens: null,
      thinking: false,
      settled: true,
      receipts: new Set(results.filter((block) => resultText(block.content).length > SETTLED_RESULT_MAX_CHARS).map((block) => block.tool_use_id)),
      weight: { tokens: 0, measured: false },
    };
    unit.weight.tokens = this.estimate(unit);
    return unit;
  }

  /** reweigh marks a step whose rendering changed as unmeasured, at its new estimate. */
  private reweigh(unit: StepUnit): void {
    unit.weight = { tokens: this.estimate(unit), measured: false };
  }

  /** estimate is a unit's weight before a call measures it: a turn that replays its thinking at its provider count. */
  private estimate(unit: Unit): number {
    if (unit.kind === "message") {
      return Math.ceil(unit.text.length / PROSE_CHARS_PER_TOKEN);
    }
    const [turn, after] = this.render(unit);
    const turnTokens = unit.thinking && unit.outputTokens !== null ? unit.outputTokens : messageTokens(turn!);
    return turnTokens + (after === undefined ? 0 : messageTokens(after));
  }

  /** render is a unit as the agent reads it. */
  private render(unit: Unit): DwarMessage[] {
    if (unit.kind === "message") {
      return [{ role: "user", content: unit.text }];
    }
    const turn = unit.thinking ? unit.turn : withoutThinking(unit.turn);
    if (unit.note !== null) {
      return [turn, { role: "user", content: unit.note }];
    }
    if (unit.results.length === 0) {
      return [turn];
    }
    const calls = new Map<string, DwarToolUseBlock>();
    if (typeof unit.turn.content !== "string") {
      for (const block of unit.turn.content) {
        if (block.type === "tool_use") {
          calls.set(block.id, block);
        }
      }
    }
    const results = unit.results.map((block) =>
      unit.receipts.has(block.tool_use_id) ? { ...block, content: this.receiptOf(block, calls.get(block.tool_use_id)) } : block,
    );
    return [turn, { role: "user", content: results }];
  }

  /** receiptOf is what a result reads as once it is not shown whole. */
  private receiptOf(block: DwarToolResultBlock, call: DwarToolUseBlock | undefined): string {
    if (imageCount(block.content) > 0) {
      const path = (call?.input as { path?: unknown } | undefined)?.path;
      return `[image: ${typeof path === "string" ? path : "an image"} cleared from view; read_file reopens it]`;
    }
    return receipt(block.tool_use_id, call, resultText(block.content), this.limits.filesDir);
  }
}

/** ContextWindows holds each agent's window for the life of the process. */
export class ContextWindows {
  private readonly windows = new Map<string, ContextWindow>();

  constructor(private readonly limits: WindowLimits) {}

  /** get is the agent's window, created empty (not yet loaded) on first use. */
  get(agentId: string): ContextWindow {
    let window = this.windows.get(agentId);
    if (window === undefined) {
      window = new ContextWindow(this.limits);
      this.windows.set(agentId, window);
    }
    return window;
  }
}

function messageUnit(text: string): MessageUnit {
  return { kind: "message", text, weight: { tokens: Math.ceil(text.length / PROSE_CHARS_PER_TOKEN), measured: false } };
}

/**
 * messageText is an inbound message as the agent reads it: a label naming who it is from (or that
 * it is hath's notice, or which reminder fired) and when it was written, in ISO 8601 with the box's
 * offset, then its body. The Now line (see nowLine) is the agent's clock between messages.
 */
export function messageText(row: Pick<TranscriptEntry, "fromAgentId" | "kind" | "reminderTitle" | "createdAt" | "content">): string {
  const at = formatISO(row.createdAt);
  const label =
    row.kind === "notice"
      ? `[Notice from hath · ${at}]`
      : row.kind === "reminder"
        ? `[Reminder${row.reminderTitle == null ? "" : ` "${row.reminderTitle}"`} · ${at}]`
        : `[From: ${row.fromAgentId === null ? "Ankur" : row.fromAgentId} · ${at}]`;
  return `${label}\n${row.content}`;
}

/** nowLine is the agent's clock in the box's zone, with the weekday and seconds: "[Now: Tue Dec 1 2026, 11:53:47 PM EST]". */
export function nowLine(at: Date): string {
  const zone = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(at).find((part) => part.type === "timeZoneName")?.value;
  return `[Now: ${format(at, "EEE MMM d yyyy, h:mm:ss a")} ${zone}]`;
}

/**
 * receipt is what a tool result reads as once it is not shown whole: the call that made it, its
 * size, how it began, and where the whole result is saved on the box (a file read_file opens, in
 * pages or by a pattern), unless the call is one cheap to run again. It is built only from the call
 * and the result, so it is the same bytes on every call.
 */
export function receipt(toolUseId: string, call: Pick<DwarToolUseBlock, "name" | "input"> | undefined, content: string, resultsDir: string): string {
  const what = call === undefined ? "This result" : `${call.name} ${clipText(JSON.stringify(call.input) ?? "{}", RECEIPT_INPUT_CHARS)}`;
  const head = clipText(content.replace(/\s+/g, " ").trim(), RECEIPT_HEAD_CHARS);
  const where =
    call !== undefined && !savesResult(call.name)
      ? "Run it again to see it."
      : `Saved at ${resultPath(resultsDir, toolUseId)}: read_file it (offset/limit, or pattern) instead of rerunning.`;
  return `${RECEIPT_PREFIX} ${what} · ${content.length} chars, too large to replay. ${where} Began: ${head}`;
}

function clipText(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

/** imageCount is how many images a tool result holds. */
function imageCount(content: DwarToolResultBlock["content"]): number {
  return typeof content === "string" ? 0 : content.filter((block) => block.type === "image").length;
}

/** fixedEstimate is the system and tools' weight before a call measures it. */
function fixedEstimate(fixed: Fixed): number {
  const system = typeof fixed.system === "string" ? fixed.system.length : fixed.system.reduce((sum, block) => sum + block.text.length, 0);
  return Math.ceil(system / PROSE_CHARS_PER_TOKEN) + Math.ceil(JSON.stringify(fixed.tools).length / DATA_CHARS_PER_TOKEN);
}

/** withoutThinking returns `message` with its thinking blocks removed. */
function withoutThinking(message: DwarMessage): DwarMessage {
  if (typeof message.content === "string") {
    return message;
  }
  return { ...message, content: message.content.filter((block) => block.type !== "thinking" && block.type !== "redacted_thinking") };
}

/** messageTokens estimates what every block of `message` a provider reads costs, prose and data at their own rates. */
export function messageTokens(message: DwarMessage): number {
  if (typeof message.content === "string") {
    return Math.ceil(message.content.length / PROSE_CHARS_PER_TOKEN);
  }
  let prose = 0;
  let data = 0;
  let images = 0;
  for (const block of message.content) {
    if (block.type === "text") {
      prose += block.text.length;
    } else if (block.type === "thinking") {
      prose += block.thinking.length;
    } else if (block.type === "tool_use") {
      data += JSON.stringify(block.input).length;
    } else if (block.type === "tool_result") {
      data += resultText(block.content).length;
      images += imageCount(block.content);
    }
  }
  return Math.ceil(prose / PROSE_CHARS_PER_TOKEN) + Math.ceil(data / DATA_CHARS_PER_TOKEN) + images * IMAGE_TOKEN_ESTIMATE;
}
