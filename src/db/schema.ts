/** Drizzle table definitions for agents, logs, messages, and schedules. */

import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { AgentIcon } from "../agent-icon.js";
import type { ActivityKind, MessageKind, Recurrence } from "../types/domain.js";

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const agents = pgTable(
  "agents",
  {
    /** Immutable kebab-case id; also the human-readable address (`finance-specialist`). */
    id: text("id").primaryKey(),
    systemPrompt: text("system_prompt").notNull(),
    /** The agent's entry in the agent directory, in its template (see runtime/directory.ts); null until set. */
    description: text("description"),
    /** The catalogue key of the agent's icon (see agent-icon.ts), chosen by an agent. */
    icon: text("icon").$type<AgentIcon>().notNull(),
    /** Deleting a parent deletes its whole subtree. */
    parentAgentId: text("parent_agent_id").references((): AnyPgColumn => agents.id, {
      onDelete: "cascade",
    }),
    active: boolean("active").notNull().default(true),
    /** Wait timeouts in a row that found nothing new; anything that reaches the agent resets it (see runtime/wait-backoff.ts). */
    emptyWaitChecks: integer("empty_wait_checks").notNull().default(0),
    /**
     * The newest message to the agent that a finished stretch of its work covered (read or, after a
     * stop, dropped); messages past it reached it during the work in progress or were cut by a
     * restart (see runtime/recovery.ts).
     */
    handledSeq: bigint("handled_seq", { mode: "number" }).notNull().default(0),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("agents_parent_agent_id_idx").on(table.parentAgentId),
    check(
      "agents_id_kebab_check",
      sql`${table.id} ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'`,
    ),
  ],
);

export const agentLogs = pgTable(
  "agent_logs",
  {
    id: uuid("id").primaryKey(),
    /** Null for the router, which shares the user's null identity. */
    agentId: text("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    event: text("event").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("agent_logs_agent_id_created_at_idx").on(table.agentId, table.createdAt),
    index("agent_logs_tool_use_id_idx")
      .on(sql`(${table.payload}->>'tool_use_id')`)
      .where(sql`${table.event} = 'tool_result'`),
    check(
      "agent_logs_event_check",
      sql`${table.event} IN ('response', 'tool_result', 'failure')`,
    ),
  ],
);

/**
 * Durable chat transcript. Survives restart. Null party = human.
 * `seq` is stable across process restarts (identity column).
 */
export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    fromAgentId: text("from_agent_id").references(() => agents.id, { onDelete: "cascade" }),
    toAgentId: text("to_agent_id").references(() => agents.id, { onDelete: "cascade" }),
    content: text("content").notNull(),
    /**
     * message: someone wrote it. helper_result, tool_result, watch and failure: hath's own word to
     * an agent (a helper's report, an async result, a wait that timed out, work that stopped or a
     * restart cut short), never chat. reminder: one of the
     * agent's reminders fired (from and to the agent). utterance: what Ankur said to the router
     * (from and to null), which is no one's message.
     */
    kind: text("kind").$type<MessageKind>().notNull().default("message"),
    /** The title of the reminder that fired, on a `reminder` message that had one; null on every other. */
    reminderTitle: text("reminder_title"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("messages_seq_idx").on(table.seq),
    check("messages_kind_check", sql`${table.kind} IN ('message', 'helper_result', 'tool_result', 'watch', 'failure', 'reminder', 'utterance')`),
    check("messages_reminder_title_check", sql`${table.reminderTitle} IS NULL OR ${table.kind} = 'reminder'`),
    index("messages_to_agent_id_seq_idx").on(table.toAgentId, table.seq),
    index("messages_from_agent_id_seq_idx").on(table.fromAgentId, table.seq),
    index("messages_created_at_idx").on(table.createdAt),
  ],
);

/**
 * How far Ankur has read each agent's thread: messages to him at or below
 * `read_seq` are read. One row per agent, moved only forward, so every device
 * agrees on what is unread.
 */
export const threadReads = pgTable("thread_reads", {
  agentId: text("agent_id")
    .primaryKey()
    .references(() => agents.id, { onDelete: "cascade" }),
  readSeq: bigint("read_seq", { mode: "number" }).notNull(),
  readAt: timestamptz("read_at").notNull().defaultNow(),
});

/**
 * A reminder: an agent's own later message to itself (see runtime/reminders.ts). One-shot when
 * `recurrence` is null (the row is deleted when it fires), recurring otherwise (`next_run_at` moves
 * on; the row goes inactive when `max_runs` ends it, or when it is cancelled). Each firing starts
 * the agent with a `reminder` message carrying the note. `title` is what it is called, a short
 * proper title that need not be unique; the id is its handle.
 */
export const reminders = pgTable(
  "reminders",
  {
    id: uuid("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    title: text("title"),
    /** What to do when it fires, written by the agent for itself. */
    note: text("note").notNull(),
    recurrence: jsonb("recurrence").$type<Recurrence>(),
    /** How many times it has fired. */
    runs: integer("runs").notNull().default(0),
    nextRunAt: timestamptz("next_run_at").notNull(),
    lastRunAt: timestamptz("last_run_at"),
    active: boolean("active").notNull().default(true),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("reminders_next_run_at_idx").on(table.nextRunAt).where(sql`${table.active}`),
    check("reminders_title_check", sql`${table.title} IS NULL OR length(${table.title}) > 0`),
    check("reminders_runs_check", sql`${table.runs} >= 0`),
  ],
);

/**
 * What an agent did, written by hath from tool results and never by the agent (see
 * runtime/activity.ts). `subject` is what it was done to (hosts, node titles, a recipient, a
 * reminder's title) and `digest` the short account of the outcome.
 */
export const agentActivity = pgTable(
  "agent_activity",
  {
    id: uuid("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    at: timestamptz("at").notNull().defaultNow(),
    kind: text("kind").$type<ActivityKind>().notNull(),
    subject: text("subject").notNull(),
    digest: text("digest").notNull(),
  },
  (table) => [
    index("agent_activity_agent_id_at_idx").on(table.agentId, table.at),
    check(
      "agent_activity_kind_check",
      sql`${table.kind} IN ('site_read', 'store', 'recall_digest', 'send', 'reminder', 'stop')`,
    ),
  ],
);

/**
 * Who last steered each helper task, so its report reaches that agent's stop and waits (see
 * runtime/stop.ts, runtime/pending.ts). One row per task; a steer replaces it. `message` is the
 * steer's text.
 */
export const helperSteers = pgTable("helper_steers", {
  /** The task's address, such as `task/browser/3`. */
  task: text("task").primaryKey(),
  agentId: text("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  message: text("message").notNull(),
  steeredAt: timestamptz("steered_at").notNull().defaultNow(),
});

/**
 * The newest report of each helper task already delivered to its agent, by the report's
 * own time (`at`). Nas numbers reports from 1 on every start, so the number cannot say
 * whether a report was delivered; its time can, and every task's reports are in time order.
 */
export const deliveredReports = pgTable("delivered_reports", {
  /** The task's address, such as `task/browser/3`. */
  task: text("task").primaryKey(),
  deliveredAt: timestamptz("delivered_at").notNull(),
});

/**
 * An async tool call still running. Its result arrives as a message when it ends; a row
 * left behind by a restart is reported lost at boot.
 */
export const pendingAsync = pgTable(
  "pending_async",
  {
    /** The call's id, which the agent was given as `pending`. */
    id: text("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    toolName: text("tool_name").notNull(),
    startedAt: timestamptz("started_at").notNull().defaultNow(),
  },
  (table) => [index("pending_async_agent_id_idx").on(table.agentId)],
);

/**
 * What an agent is waiting on: task addresses and agent ids. One row per agent.
 * It is dropped when the agent next runs, and a due one wakes the agent with facts.
 */
export const watches = pgTable("watches", {
  agentId: text("agent_id")
    .primaryKey()
    .references(() => agents.id, { onDelete: "cascade" }),
  targets: text("targets").array().notNull(),
  since: timestamptz("since").notNull().defaultNow(),
  dueAt: timestamptz("due_at").notNull(),
});

export type AgentRow = typeof agents.$inferSelect;
export type AgentLogRow = typeof agentLogs.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type ReminderRow = typeof reminders.$inferSelect;
export type ActivityRow = typeof agentActivity.$inferSelect;
export type WatchRow = typeof watches.$inferSelect;

/**
 * A phone that takes push notifications (see push/). `token` is the APNs device token the app
 * registered; `environment` is the APNs host that issued it (`sandbox` for builds run from Xcode,
 * `production` for TestFlight and the App Store), so it is sent to the right one. A token APNs
 * reports dead is deleted.
 */
export const pushDevices = pgTable("push_devices", {
  token: text("token").primaryKey(),
  environment: text("environment").$type<"sandbox" | "production">().notNull(),
  /** What the device calls itself, for logs. */
  name: text("name").notNull(),
  registeredAt: timestamptz("registered_at").notNull().defaultNow(),
  /** The last time the app registered this token. */
  seenAt: timestamptz("seen_at").notNull().defaultNow(),
}, (t) => [check("push_devices_environment_check", sql`${t.environment} IN ('sandbox', 'production')`)]);
