/**
 * An agent's rolling transcript: one continuous list of everything that reached it and every step
 * it took, of which each model call sends the newest slice that fits under the prompt limit.
 *
 * The transcript is a list of units, the smallest pieces it ever drops: an inbound message (from
 * Ankur, an agent, a reminder or hath), or a step (one model turn with the results of its tool
 * calls, or with the note that followed a turn that called none). A tool call never loses its
 * result and a result never loses its call, because both live in one unit.
 *
 * The provider caches each prompt's prefix for five minutes (Dwar marks the newest message), so a
 * call reads from cache everything the agent's previous call sent, as long as nothing already sent
 * changed. Between rewrites the prompt therefore only grows: a step replays whole, thinking and its
 * Now line included, and a work that ends (settles) changes no byte. What a settled step sheds is
 * shed at the next rewrite, the moment the whole transcript is written to the cache anyway: when
 * the cache has gone cold, when the oldest entries must leave, or when the agent's own system part
 * changed. That compaction drops its thinking and Now line, drops a turn that called no tool with
 * its note, and shows a result longer than its tool keeps once settled (WindowLimits
 * settledResultChars), or one holding an image, as a receipt naming the file it was saved to.
 *
 * At a rewrite the prompt is fitted: compaction first; then, while it would pass `limit - margin`,
 * the work's thinking (the newest turn keeps its own); then the oldest units leave down to
 * `limit - margin - trim`, so the next rewrite is `trim` tokens of new content away. A rewrite
 * also takes the newest agent directory; between rewrites the system keeps the directory it was
 * last written with. When the cache is cold the engine first reloads the window from the log
 * (see needsLoad), so the rewrite refills what earlier trims and compactions shed. Whatever still
 * passes `limit - margin` is shrunk outside a rewrite: the largest results read as receipts, then
 * the largest messages are cut; a prompt that still passes is sent and reported, never refused.
 *
 * The prompt's size is known from the provider's own count: each call's usage measures the whole
 * prompt it sent, and the units, system and tools that were new in it share what that count adds
 * to the parts already measured, in proportion to their estimates. A later prompt is then the sum
 * of measured parts, plus estimates only for what is new since.
 */

import { createHash } from "node:crypto";
import { format, formatISO } from "date-fns";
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

/** How a result shown as its receipt opens (see receipt). */
export const RECEIPT_PREFIX = "[too large]";

/**
 * How many characters of a tool's result a settled step keeps showing, for a tool that declares
 * none (see ToolDefinition settledResultChars): about 12k tokens, an eighth of the prompt; a
 * longer one reads as its receipt, so no single entry crowds out the transcript. On the 15 days to
 * 2026-12-01, 1.6% of tool results were longer and held 5.6% of all result text.
 */
export const SETTLED_RESULT_MAX_CHARS = 24_000;

/** How much of a call's input a receipt names. */
const RECEIPT_INPUT_CHARS = 160;

/** How much of a result's opening a receipt keeps. */
const RECEIPT_HEAD_CHARS = 200;

/** The turn that opens a view whose oldest entries left it. */
export const TRIMMED_TURN =
  "[trimmed] A note from hath, not a message: older entries of your transcript are out of view. get_messages, get_logs, my_activity and recall_memory reach them.";

/** Introduces the actions of steps that left the view before the next rewrite, listed after TRIMMED_TURN. */
const TRIMMED_ACTIONS = "Actions your recent steps took, which left your view. They ran; never redo one:";

/** Closes a message cut to fit the prompt (see clipMessages). */
const CUT_NOTE = "[cut] hath cut this message to fit your prompt; get_messages reaches the whole of it.";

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

/** How many images the steps not yet compacted show after a rewrite: the newest. Older ones read as receipts. */
export const WORK_IMAGES_KEPT = 3;

/**
 * The base64 characters of images the steps not yet compacted may hold between rewrites. Anthropic
 * rejects a request over 32 MB (claude-api skill, "Document & File Input"); Dwar shrinks each image
 * to at most 3.5 MB decoded, but at the 100k ceiling 60 of them would still pass 32 MB. Past this,
 * the images clear as at a rewrite (a cache miss, rare: ordinary screenshots are a few hundred KB).
 */
export const IMAGE_BYTES_MAX = 24_000_000;

/**
 * How long the provider keeps a prompt prefix after a call last read or wrote it: Dwar marks the
 * newest message with Anthropic's five-minute entry. A call this long after the agent's previous
 * one rewrites its whole transcript, so it is a rewrite (see fit). The system's own entries live
 * an hour and are shared by every agent, so they are read even then.
 */
export const CACHE_WARM_MS = 5 * 60_000;

/**
 * How many content blocks a call may add behind the previous call's cache entry before the
 * provider can no longer find it: Anthropic looks back 20 blocks from a mark. Past this many (a
 * step of many parallel calls, a burst of arrivals) the previous call's last message is marked
 * too (see fit), so the entry is read instead of the whole transcript written again. Under
 * 20 for the blocks Dwar splits or merges.
 */
export const CACHE_LOOKBACK_GUARD = 15;

/** How a window fits its prompt (config `runtime.prompt_*`). */
export type WindowLimits = {
  /** The provider's price step: no prompt may pass this many tokens. */
  limitTokens: number;
  /** Room kept under the limit for what the estimate of new content may miss. */
  marginTokens: number;
  /** How far under `limit - margin` a rewrite brings the prompt. */
  trimTokens: number;
  /** The folder hath keeps files in (config `files.dir`), where large tool results are saved. */
  filesDir: string;
  /** How many characters of a result of the named tool stay in view once compacted (see tool-set.ts settledResultChars). */
  settledResultChars: (toolName: string) => number;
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
  /** The Now line that closed its results when it was the newest entry of a call; null until then and once compacted. */
  now: string | null;
  /** The provider's output count for the turn: its weight while its thinking replays. */
  outputTokens: number | null;
  /** True while the turn replays its thinking. */
  thinking: boolean;
  /** True once its work ended (see settle). */
  settled: boolean;
  /** True once a rewrite shed what a settled step sheds (see compact). */
  compacted: boolean;
  /** The tool_use ids whose results read as receipts. */
  receipts: Set<string>;
  weight: Weight;
};

type Unit = MessageUnit | StepUnit;

/** What a fit sent: the parts of the prompt, so the call's usage can measure them. */
type Sent = { units: Unit[]; note: Weight | null; messages: number; at: number };

/** What a window's prompt is fitted around: the system and tools, and the agent directory inside the system. */
export type Fixed = Pick<DwarChatRequest, "system" | "tools"> & {
  /** The agent directory as `system` holds it: a change to it alone waits for the next rewrite (see fit). */
  directory: string;
};

/** What changed in place in a prompt since the agent's previous call, from the first changed byte on rewriting the cached prefix. */
export type WindowChange =
  /** The system or tools. */
  | "fixed"
  /** The oldest entries left the view. */
  | "trimmed"
  /** Settled steps shed their thinking, Now lines, text-only turns and long results. */
  | "compacted"
  /** The work in progress shed its older thinking. */
  | "thinking"
  /** Results already sent read as receipts: images past WORK_IMAGES_KEPT at a rewrite, or the largest results of a prompt still over. */
  | "receipts"
  /** Messages already sent were cut to fit. */
  | "clipped"
  /** The window was reloaded from the log. */
  | "reloaded";

/** Why a call's prompt costs what it does, logged with its response (`window`) so cache misses can be counted by cause. */
export type FitReport = {
  /** No call of this agent went out in the CACHE_WARM_MS before this one, in this process: nothing of its transcript is cached. */
  cold: boolean;
  /** What changed in place since the previous call; empty when the prompt only grew. */
  changed: WindowChange[];
  /** The previous call's last message was marked for the cache because more than CACHE_LOOKBACK_GUARD blocks followed it; a miss with this set means the mark was not enough. */
  lookbackMarked: boolean;
  /** The prompt's tokens as the window counts them. */
  estimate: number;
  /** Tokens past `limit - margin` that nothing left could shrink; 0 when it fits. */
  over: number;
};

/** What a call sends: the system and tools the window chose (see fit), the fitted messages, and the report. */
export type Fitted = Pick<DwarChatRequest, "system" | "tools" | "messages"> & { report: FitReport };

/** The system and tools last sent, with what tells a directory change from any other. */
type SentFixed = {
  fixed: Pick<DwarChatRequest, "system" | "tools">;
  /** Hash of system and tools. */
  key: string;
  /** Hash of system and tools with the directory left out. */
  ownKey: string;
  weight: Weight;
};

/** ContextWindow is one agent's rolling transcript (see the module doc). */
export class ContextWindow {
  private units: Unit[] = [];
  /** True once loaded from the log (see context.ts loadWindow), or for a window that has no history to load. */
  loaded = false;
  /** True when older entries exist than the oldest unit. */
  private trimmed = false;
  /** The newest message seq folded in. */
  private seenThrough = 0;
  /** The steps that a trim took out of view since the last compaction, for the trimmed note. */
  private trimmedActions: DwarMessage[] = [];
  /** How many of trimmedActions belong to works that have ended: the next compaction clears them. */
  private settledActions = 0;
  private note: { text: string; weight: Weight } | null = null;
  private fixed: SentFixed | null = null;
  private sent: Sent | null = null;
  /** How many messages the last completed (measured) call sent: the prompt the provider holds a cache entry for. A failed or aborted call leaves it, and cachedAt, as the call before it set them. */
  private cachedMessages: number | null = null;
  /** When that call went out: the provider's entry lives CACHE_WARM_MS from its last read or write, so a mark lands only on a prefix a completed call cached within that time. */
  private cachedAt: number | undefined;
  /** What changed in place since the last call (see FitReport). */
  private changed = new Set<WindowChange>();
  /** When the agent's last call went out; undefined before its first in this process. */
  private lastCallAt: number | undefined;
  /** Units pushed so far, and how many there were when the agent last yielded. */
  private pushes = 0;
  private yieldedAt: number | undefined;

  constructor(private readonly limits: WindowLimits) {}

  /** load fills the window with what the log holds (see context.ts loadWindow), replacing what it held. */
  load(units: { messages: { at: Date; text: string }[]; steps: { at: Date; turn: DwarMessage; results: DwarToolResultBlock[] }[] }, olderExist: boolean, throughSeq: number): void {
    const merged: { at: Date; unit: Unit }[] = [
      ...units.messages.map((message) => ({ at: message.at, unit: messageUnit(message.text) })),
      ...units.steps.map((step) => ({ at: step.at, unit: this.settledStep(step.turn, step.results) })),
    ];
    merged.sort((a, b) => a.at.getTime() - b.at.getTime());
    if (this.loaded) {
      this.changed.add("reloaded");
    }
    this.units = merged.map((entry) => entry.unit);
    this.trimmed = olderExist;
    this.trimmedActions = [];
    this.settledActions = 0;
    this.seenThrough = throughSeq;
    this.loaded = true;
  }

  /**
   * needsLoad is true when the engine should (re)load the window from the log before a pass: it
   * never was, or the cache has gone cold with no work in progress while older entries than the
   * window holds exist, so the rewrite the next call makes anyway can refill what trims and
   * compactions shed.
   */
  needsLoad(now: Date): boolean {
    return !this.loaded || (this.trimmed && this.cold(now) && this.units.every((unit) => unit.kind !== "step" || unit.settled));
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
   * that followed a turn that called no tool.
   */
  pushStep(turn: DwarMessage, after: { results: DwarToolResultBlock[] } | { note: string }, outputTokens: number): void {
    const unit: StepUnit = {
      kind: "step",
      turn,
      results: "results" in after ? after.results : [],
      note: "note" in after ? after.note : null,
      now: null,
      outputTokens,
      thinking: true,
      settled: false,
      compacted: false,
      receipts: new Set(),
      weight: { tokens: 0, measured: false },
    };
    unit.weight.tokens = this.estimate(unit);
    this.units.push(unit);
    this.pushes += 1;
  }

  /** Record that the agent yielded with the transcript as it stands now. */
  markYield(): void {
    this.yieldedAt = this.pushes;
  }

  /** True when nothing has joined the transcript since the agent last yielded. */
  unchangedSinceYield(): boolean {
    return this.yieldedAt === this.pushes;
  }

  /**
   * settle ends the work in progress: its steps are settled and leave the agent yielded. No byte
   * already sent changes; the next rewrite compacts them (see the module doc).
   */
  settle(): void {
    for (const unit of this.units) {
      if (unit.kind === "step") {
        unit.settled = true;
      }
    }
    this.settledActions = this.trimmedActions.length;
    this.yieldedAt = this.pushes;
  }

  /**
   * fit makes the prompt of `fixed` and this transcript fit under `limit - margin` before a call at
   * `now` (see the module doc), and returns what the call sends with the report of why it costs
   * what it does. It never refuses: a prompt nothing can shrink further is sent over and reported.
   */
  fit(fixed: Fixed, now: Date): Fitted {
    const ceiling = this.limits.limitTokens - this.limits.marginTokens;
    const cold = this.cold(now);
    this.stampNow(now);
    const offered = fixedKeys(fixed);
    const ownChanged = this.fixed === null || this.fixed.ownKey !== offered.ownKey;
    if (ownChanged) {
      this.adopt(fixed, offered);
    }
    if (cold || ownChanged || this.total() > ceiling) {
      if (this.fixed!.key !== offered.key) {
        this.adopt(fixed, offered);
      }
      this.compact();
      this.clearOldImages();
      if (this.total() > ceiling) {
        this.dropWorkThinking();
      }
      while (this.total() > ceiling - this.limits.trimTokens && this.units.length > 1) {
        this.dropOldest();
      }
    } else if (this.imageBytes() > IMAGE_BYTES_MAX) {
      this.clearOldImages();
    }
    if (this.total() > ceiling) {
      this.dropLargestResults(ceiling);
    }
    if (this.total() > ceiling) {
      this.clipMessages(ceiling);
    }
    const estimate = Math.round(this.total());
    const messages = this.view();
    const lookbackMarked = !cold && this.changed.size === 0 && this.cachedMessages !== null && this.cachedAt !== undefined && now.getTime() - this.cachedAt < CACHE_WARM_MS && this.markLookback(messages, this.cachedMessages);
    const report: FitReport = { cold, changed: [...this.changed], lookbackMarked, estimate, over: Math.max(0, estimate - ceiling) };
    this.changed.clear();
    this.lastCallAt = now.getTime();
    const note = this.noteShown();
    this.sent = { units: [...this.units], note: note === null ? null : note.weight, messages: messages.length, at: now.getTime() };
    return { system: this.fixed!.fixed.system, tools: this.fixed!.fixed.tools, messages, report };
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
    this.cachedMessages = this.sent.messages;
    this.cachedAt = this.sent.at;
    this.sent = null;
  }

  /**
   * markLookback marks message `cached` - 1 of `messages`, the last the previous call sent, when
   * more than CACHE_LOOKBACK_GUARD blocks follow it; true when it did. Dwar keeps a one-hour entry
   * at a mark, but the prefix is already cached there, so it is read, not written.
   */
  private markLookback(messages: DwarMessage[], cached: number): boolean {
    const added = messages.slice(cached).reduce((sum, message) => sum + (typeof message.content === "string" ? 1 : message.content.length), 0);
    if (cached === 0 || added <= CACHE_LOOKBACK_GUARD) {
      return false;
    }
    messages[cached - 1] = { ...messages[cached - 1]!, cache_breakpoint: true };
    return true;
  }

  /** cold is true when no call of the agent went out in the CACHE_WARM_MS before `now` in this process. */
  private cold(now: Date): boolean {
    return this.lastCallAt === undefined || now.getTime() - this.lastCallAt >= CACHE_WARM_MS;
  }

  /** adopt makes `fixed` the system and tools the window sends. */
  private adopt(fixed: Fixed, keys: { key: string; ownKey: string }): void {
    if (this.fixed !== null) {
      this.changed.add("fixed");
    }
    this.fixed = { fixed: { system: fixed.system, tools: fixed.tools }, ...keys, weight: { tokens: fixedEstimate(fixed), measured: false } };
  }

  /**
   * stampNow closes the newest step of the work in progress with the Now line, once: the line
   * stays on that step until it is compacted, so later calls resend the same bytes and a long run
   * reads a clock newer than its newest message.
   */
  private stampNow(now: Date): void {
    const tail = this.units[this.units.length - 1];
    if (tail?.kind === "step" && !tail.settled && tail.results.length > 0 && tail.now === null) {
      tail.now = nowLine(now);
      tail.weight = { tokens: this.estimate(tail), measured: false };
    }
  }

  /** total is the prompt's weight now: system and tools, the trimmed note, every unit. */
  private total(): number {
    const note = this.noteShown();
    return (this.fixed?.weight.tokens ?? 0) + (note?.weight.tokens ?? 0) + this.units.reduce((sum, unit) => sum + unit.weight.tokens, 0);
  }

  /** view is what the call sends: the trimmed note when older entries left (or the oldest unit is a step, which cannot open a conversation), then every unit. */
  private view(): DwarMessage[] {
    const note = this.noteShown();
    return [...(note === null ? [] : [{ role: "user" as const, content: note.text }]), ...this.units.flatMap((unit) => this.render(unit))];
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

  /**
   * compact sheds what settled steps shed, at a rewrite: a turn that called no tool goes with its
   * note, and the rest drop their thinking and Now line and show results longer than their tool
   * keeps (or holding an image) as receipts. The trimmed note forgets the actions of ended works.
   */
  private compact(): void {
    const kept = this.units.filter((unit) => unit.kind !== "step" || !unit.settled || unit.compacted || unit.results.length > 0);
    if (this.units.some((unit) => !kept.includes(unit) && unit.weight.measured)) {
      this.changed.add("compacted");
    }
    this.units = kept;
    for (const unit of this.units) {
      if (unit.kind !== "step" || !unit.settled || unit.compacted) {
        continue;
      }
      unit.compacted = true;
      const receipts = this.settledReceipts(unit.turn, unit.results);
      if (unit.thinking || unit.now !== null || [...receipts].some((id) => !unit.receipts.has(id))) {
        unit.thinking = false;
        unit.now = null;
        unit.receipts = new Set([...unit.receipts, ...receipts]);
        this.reweigh(unit, "compacted");
      }
    }
    if (this.settledActions > 0) {
      this.trimmedActions.splice(0, this.settledActions);
      this.settledActions = 0;
      if (this.trimmed) {
        this.changed.add("compacted");
      }
    }
  }

  /** dropOldest takes the oldest unit out of view, keeping the actions of a step not yet compacted for the note. */
  private dropOldest(): void {
    const unit = this.units.shift()!;
    if (unit.kind === "step" && !unit.compacted) {
      this.trimmedActions.push(...this.render(unit));
    }
    if (unit.weight.measured) {
      this.changed.add("trimmed");
    }
    this.trimmed = true;
  }

  /** dropWorkThinking drops the thinking of every step but the newest, which the provider needs to continue its tool loop. */
  private dropWorkThinking(): void {
    const steps = this.units.filter((unit): unit is StepUnit => unit.kind === "step" && unit.thinking);
    for (const unit of steps.slice(0, -1)) {
      unit.thinking = false;
      this.reweigh(unit, "thinking");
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
      this.reweigh(unit, "receipts");
    }
  }

  /**
   * clipMessages cuts the largest messages, biggest first, until the prompt fits `ceiling`: each
   * keeps its label line and as much of its opening as fits, then CUT_NOTE. The message itself is
   * unchanged in the log, where get_messages reads it.
   */
  private clipMessages(ceiling: number): void {
    const messages = this.units.filter((unit): unit is MessageUnit => unit.kind === "message");
    messages.sort((a, b) => b.weight.tokens - a.weight.tokens);
    for (const unit of messages) {
      const over = this.total() - ceiling;
      if (over <= 0) {
        return;
      }
      const label = unit.text.split("\n", 1)[0]!;
      const room = Math.floor((unit.weight.tokens - over) * PROSE_CHARS_PER_TOKEN) - CUT_NOTE.length - 2;
      const head = unit.text.slice(0, Math.max(label.length, room));
      if (head.length + CUT_NOTE.length + 1 >= unit.text.length) {
        continue;
      }
      if (unit.weight.measured) {
        this.changed.add("clipped");
      }
      unit.text = `${head}\n${CUT_NOTE}`;
      unit.weight = { tokens: Math.ceil(unit.text.length / PROSE_CHARS_PER_TOKEN), measured: false };
    }
  }

  /** imageBytes is the base64 length of the images the steps not yet compacted show. */
  private imageBytes(): number {
    return this.units.reduce(
      (sum, unit) =>
        unit.kind !== "step" || unit.compacted
          ? sum
          : unit.results.reduce(
              (inner, block) =>
                typeof block.content === "string" || unit.receipts.has(block.tool_use_id)
                  ? inner
                  : inner + block.content.reduce((chars, part) => (part.type === "image" ? chars + part.data.length : chars), 0),
              sum,
            ),
      0,
    );
  }

  /** clearOldImages, at a rewrite, shows the oldest images of steps not yet compacted as receipts once they hold more than WORK_IMAGES_KEPT; the newest step keeps its own. Between rewrites images pile up, as everything else does. */
  private clearOldImages(): void {
    const live = this.units.flatMap((unit) =>
      unit.kind === "step" && !unit.compacted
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
      this.reweigh(unit, "receipts");
    }
  }

  /** settledReceipts is the tool_use ids of `results` a compacted step shows as receipts: longer than their tool keeps, or holding an image. */
  private settledReceipts(turn: DwarMessage, results: DwarToolResultBlock[]): Set<string> {
    const names = new Map(typeof turn.content === "string" ? [] : turn.content.flatMap((block) => (block.type === "tool_use" ? [[block.id, block.name] as const] : [])));
    return new Set(
      results
        .filter((block) => imageCount(block.content) > 0 || resultText(block.content).length > this.limits.settledResultChars(names.get(block.tool_use_id) ?? ""))
        .map((block) => block.tool_use_id),
    );
  }

  /** settledStep is a step loaded from the log: already settled and compacted. */
  private settledStep(turn: DwarMessage, results: DwarToolResultBlock[]): StepUnit {
    const unit: StepUnit = {
      kind: "step",
      turn,
      results,
      note: null,
      now: null,
      outputTokens: null,
      thinking: false,
      settled: true,
      compacted: true,
      receipts: this.settledReceipts(turn, results),
      weight: { tokens: 0, measured: false },
    };
    unit.weight.tokens = this.estimate(unit);
    return unit;
  }

  /** reweigh marks a step whose rendering changed as unmeasured, at its new estimate; a step already sent records `change`. */
  private reweigh(unit: StepUnit, change: WindowChange): void {
    if (unit.weight.measured) {
      this.changed.add(change);
    }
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
    return [turn, { role: "user", content: unit.now === null ? results : [...results, { type: "text", text: unit.now }] }];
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
 * it is hath's word, or which reminder fired) and when it was written, in ISO 8601 with the box's
 * offset, then its body. The Now line (see nowLine) is the agent's clock between messages.
 */
export function messageText(row: Pick<TranscriptEntry, "fromAgentId" | "kind" | "reminderTitle" | "createdAt" | "content">): string {
  const at = formatISO(row.createdAt);
  return `${labelOf(row)} · ${at}]\n${row.content}`;
}

/** labelOf is the opening of a message's label, up to the time: who wrote it, which reminder fired, or what hath is reporting. */
function labelOf(row: Pick<TranscriptEntry, "fromAgentId" | "kind" | "reminderTitle">): string {
  switch (row.kind) {
    case "helper_result":
      return "[Helper";
    case "tool_result":
      return "[Tool result";
    case "watch":
      return "[Watch";
    case "failure":
      return "[Failure";
    case "reminder":
      return `[Reminder${row.reminderTitle == null ? "" : ` "${row.reminderTitle}"`}`;
    default:
      return `[From: ${row.fromAgentId === null ? "Ankur" : row.fromAgentId}`;
  }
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

/** fixedKeys hashes the system and tools whole, and with the directory left out, so fit can tell a directory change from any other. */
function fixedKeys(fixed: Fixed): { key: string; ownKey: string } {
  const hash = (value: unknown) => createHash("sha1").update(JSON.stringify(value)).digest("hex");
  const own = typeof fixed.system === "string" ? fixed.system.replace(fixed.directory, "") : fixed.system.map((block) => ({ ...block, text: block.text.replace(fixed.directory, "") }));
  return { key: hash([fixed.system, fixed.tools]), ownKey: hash([own, fixed.tools]) };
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
