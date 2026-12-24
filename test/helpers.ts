import { randomUUID } from "node:crypto";
import { AGENT_ID_PATTERN } from "../src/agent-id.js";
import type { Config } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import { createDb, type Db, type Sql } from "../src/db/client.js";
import { agents } from "../src/db/schema.js";
import type { AgentIcon } from "../src/agent-icon.js";
import type { DwarChatRequest, DwarChatResponse, HelperLogEntry } from "../src/types/domain.js";
import type { DwarClient, DwarStreamHooks } from "../src/dwar/client.js";
import { Interrupts } from "../src/runtime/interrupts.js";
import { SETTLED_RESULT_MAX_CHARS, type WindowLimits } from "../src/runtime/window.js";
import type {
  ControlRequest,
  GharClient,
  GharControlRun,
  GharDevice,
  ListDevicesRequest,
} from "../src/ghar/client.js";
import type {
  AgentWorkspace,
  EditFileRequest,
  ExecRequest,
  ExecResponse,
  GlobRequest,
  GrepRequest,
  BrowserTab,
  HelperTask,
  NasClient,
  NasEvent,
  ReadFileBytesRequest,
  ReadFileRequest,
  TaskKind,
  TaskRequest,
  UploadFileRequest,
  WriteFileRequest,
} from "../src/nas/client.js";
import type {
  IngestRequest,
  IngestResponse,
  RecallRequest,
  RecallResponse,
  YaadClient,
  PlanItem,
} from "../src/yaad/client.js";
import { HathError } from "../src/errors.js";

export function testConfig(): Config {
  return loadConfig();
}

/** Window limits no test window reaches, for tests that are not about fitting the prompt. */
export const roomyLimits: WindowLimits = { limitTokens: 10_000_000, marginTokens: 0, trimTokens: 0, filesDir: "/files", settledResultChars: () => SETTLED_RESULT_MAX_CHARS };

export const silentLog = {
  error() {},
  info() {},
  warn() {},
};

const usage = {
  input_tokens: 1,
  output_tokens: 1,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0,
};

/** A turn with no tool call. In the loop it continues unless it is taken as the answer. */
export function endTurn(text = "ok"): DwarChatResponse {
  return {
    provider: "anthropic",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage,
  };
}

export function toolUse(name: string, input: unknown, id = "call-1"): DwarChatResponse {
  return {
    provider: "anthropic",
    content: [{ type: "tool_use", id, name, input }],
    stop_reason: "tool_use",
    usage,
  };
}

/** Default mock exit — call the embedded yield tool. */
export function yieldTurn(id = "yield-1"): DwarChatResponse {
  return toolUse("yield", {}, id);
}

export function mockDwar(opts: {
  agent?: (
    request: DwarChatRequest,
    signal?: AbortSignal,
    hooks?: DwarStreamHooks,
  ) => DwarChatResponse | Promise<DwarChatResponse>;
  complete?: (
    request: DwarChatRequest,
  ) => DwarChatResponse | Promise<DwarChatResponse>;
}): DwarClient & {
  agentCalls: DwarChatRequest[];
  completeCalls: DwarChatRequest[];
} {
  const agentCalls: DwarChatRequest[] = [];
  const completeCalls: DwarChatRequest[] = [];
  return {
    agentCalls,
    completeCalls,
    async agent(request, _caller, signal, hooks) {
      agentCalls.push(request);
      if (opts.agent) {
        return opts.agent(request, signal, hooks);
      }
      return yieldTurn("agent-yield");
    },
    async complete(request) {
      completeCalls.push(request);
      if (opts.complete) {
        return opts.complete(request);
      }
      return yieldTurn("complete-yield");
    },
    async webSearch() {
      throw new Error("mockDwar.webSearch is not stubbed");
    },
    async webFetch() {
      throw new Error("mockDwar.webFetch is not stubbed");
    },
  };
}

export function mockYaad(opts: {
  recall?: (body: RecallRequest) => Promise<RecallResponse> | RecallResponse;
  ingest?: (body: IngestRequest) => Promise<IngestResponse> | IngestResponse;
  plans?: (body: { from: string; to: string }) => Promise<PlanItem[]> | PlanItem[];
} = {}): YaadClient & {
  recallCalls: RecallRequest[];
  ingestCalls: IngestRequest[];
} {
  const recallCalls: RecallRequest[] = [];
  const ingestCalls: IngestRequest[] = [];
  return {
    recallCalls,
    ingestCalls,
    async plans(body) {
      return opts.plans ? opts.plans(body) : [];
    },
    async recall(body) {
      recallCalls.push(body);
      if (opts.recall) {
        return opts.recall(body);
      }
      return {
        nodes: [],
        edges: [],
        sufficient: false,
        coverage: 0,
        courses: {},
      };
    },
    async ingest(body) {
      ingestCalls.push(body);
      if (opts.ingest) {
        return opts.ingest(body);
      }
      return {
        counts: {
          create_node: 0,
          update_node: 0,
          close_node: 0,
          create_edge: 0,
          close_edge: 0,
          noop: 1,
        },
        operations: [{ op: "noop", reason: "nothing" }],
      };
    },
  };
}

export function mockGhar(opts: {
  listDevices?: (
    query?: ListDevicesRequest,
  ) => Promise<{ devices: GharDevice[] }> | { devices: GharDevice[] };
  getDevice?: (id: string) => Promise<GharDevice> | GharDevice;
  control?: (body: ControlRequest) => Promise<GharControlRun> | GharControlRun;
  getControl?: (id: string) => Promise<GharControlRun> | GharControlRun;
} = {}): GharClient & {
  listDevicesCalls: Array<ListDevicesRequest | undefined>;
  getDeviceCalls: string[];
  controlCalls: ControlRequest[];
  getControlCalls: string[];
} {
  const listDevicesCalls: Array<ListDevicesRequest | undefined> = [];
  const getDeviceCalls: string[] = [];
  const controlCalls: ControlRequest[] = [];
  const getControlCalls: string[] = [];
  return {
    listDevicesCalls,
    getDeviceCalls,
    controlCalls,
    getControlCalls,
    async listDevices(query) {
      listDevicesCalls.push(query);
      if (opts.listDevices) {
        return opts.listDevices(query);
      }
      return { devices: [] };
    },
    async getDevice(id) {
      getDeviceCalls.push(id);
      if (opts.getDevice) {
        return opts.getDevice(id);
      }
      throw new HathError(404, "not_found", "device not found");
    },
    async control(body) {
      controlCalls.push(body);
      if (opts.control) {
        return opts.control(body);
      }
      return { id: randomUUID(), status: "done", result: "Done." };
    },
    async getControl(id) {
      getControlCalls.push(id);
      if (opts.getControl) {
        return opts.getControl(id);
      }
      throw new HathError(404, "not_found", "control run not found");
    },
  };
}

/**
 * A Nas double. Files live in memory (`files`): writeFile and editFile change them and
 * readFile, readFileBytes read them. Helper tasks live in memory too (`tasks`): startTask
 * and steerTask create and change them, and `emit` pushes an event down the stream
 * openReports returns. Anything else is stubbed through `opts`.
 */
export function mockNas(opts: {
  exec?: (id: string, body: ExecRequest) => Promise<ExecResponse> | ExecResponse;
  readFile?: (
    body: ReadFileRequest,
  ) =>
    | Promise<{ content: string; total_lines: number; truncated: boolean }>
    | { content: string; total_lines: number; truncated: boolean };
  glob?: (
    body: GlobRequest,
  ) => Promise<{ paths: string[]; truncated: boolean }> | { paths: string[]; truncated: boolean };
  grep?: (
    body: GrepRequest,
  ) =>
    | Promise<{ matches: Array<{ path: string; line: number; text: string }>; truncated: boolean }>
    | { matches: Array<{ path: string; line: number; text: string }>; truncated: boolean };
  /** Make every file read fail with this error. */
  readError?: HathError;
} = {}): NasClient & {
  files: Map<string, Buffer>;
  tasks: Map<string, HelperTask>;
  startTaskCalls: Array<{ kind: TaskKind; body: TaskRequest }>;
  steerTaskCalls: Array<{ kind: TaskKind; id: string; body: TaskRequest }>;
  haltTaskCalls: Array<{ kind: TaskKind; id: string }>;
  /** Every `steerBrowser` call. */
  steerBrowserCalls: Array<{ agent_id: string; message: string; tab?: string }>;
  /** The open browser tabs `listBrowserTabs` answers, by agent id; a steer to a tab not listed fails `tab_gone`. */
  browserTabs: Map<string, BrowserTab[]>;
  interruptCalls: string[];
  /** Logs `getTaskLog` serves, by task address; a task without one answers 404. */
  taskLogs: Map<string, HelperLogEntry[]>;
  getTaskLogCalls: Array<{ kind: TaskKind; id: string; afterSeq: number; limit: number }>;
  execCalls: Array<{ id: string; body: ExecRequest }>;
  terminalsCreated: string[];
  terminalsClosed: string[];
  readFileBytesCalls: ReadFileBytesRequest[];
  writeFileCalls: WriteFileRequest[];
  uploadFileCalls: UploadFileRequest[];
  editFileCalls: EditFileRequest[];
  globCalls: GlobRequest[];
  grepCalls: GrepRequest[];
  /** Agent workspaces `listAgentWorkspaces` serves; `removeAgentWorkspace` deletes from it. */
  agentWorkspaces: AgentWorkspace[];
  removeAgentWorkspaceCalls: string[];
  /** Whether a stream from openReports is open. */
  streamOpen: () => boolean;
  /** Push an event to the open stream. */
  emit: (event: NasEvent) => void;
  /** End the open stream with an error, as a dropped connection does. */
  dropStream: (error: Error) => void;
  /** How many times openReports was called. */
  opens: () => number;
} {
  const files = new Map<string, Buffer>();
  const tasks = new Map<string, HelperTask>();
  const startTaskCalls: Array<{ kind: TaskKind; body: TaskRequest }> = [];
  const steerTaskCalls: Array<{ kind: TaskKind; id: string; body: TaskRequest }> = [];
  const haltTaskCalls: Array<{ kind: TaskKind; id: string }> = [];
  const steerBrowserCalls: Array<{ agent_id: string; message: string; tab?: string }> = [];
  const browserTabs = new Map<string, BrowserTab[]>();
  const interruptCalls: string[] = [];
  const taskLogs = new Map<string, HelperLogEntry[]>();
  const getTaskLogCalls: Array<{ kind: TaskKind; id: string; afterSeq: number; limit: number }> = [];
  const execCalls: Array<{ id: string; body: ExecRequest }> = [];
  const terminalsCreated: string[] = [];
  const terminalsClosed: string[] = [];
  const readFileBytesCalls: ReadFileBytesRequest[] = [];
  const writeFileCalls: WriteFileRequest[] = [];
  const uploadFileCalls: UploadFileRequest[] = [];
  const editFileCalls: EditFileRequest[] = [];
  const globCalls: GlobRequest[] = [];
  const grepCalls: GrepRequest[] = [];
  const agentWorkspaces: AgentWorkspace[] = [];
  const removeAgentWorkspaceCalls: string[] = [];
  let counter = 0;
  let opens = 0;
  let push: ((event: NasEvent) => void) | undefined;
  let fail: ((error: Error) => void) | undefined;

  const view = (kind: TaskKind, id: string, body: TaskRequest): HelperTask => {
    const now = new Date().toISOString();
    return {
      task: `task/${kind}/${id}`,
      kind,
      id,
      owner: body.agent_id,
      steered_by: body.agent_id,
      purpose: body.message,
      status: "working",
      state: "",
      created_at: now,
      last_activity: now,
    };
  };
  const notFound = (path: string) => new HathError(404, "not_found", `${path} not found`);

  return {
    files,
    tasks,
    startTaskCalls,
    steerTaskCalls,
    haltTaskCalls,
    steerBrowserCalls,
    browserTabs,
    interruptCalls,
    taskLogs,
    getTaskLogCalls,
    execCalls,
    terminalsCreated,
    terminalsClosed,
    readFileBytesCalls,
    writeFileCalls,
    uploadFileCalls,
    editFileCalls,
    globCalls,
    grepCalls,
    agentWorkspaces,
    removeAgentWorkspaceCalls,
    streamOpen: () => push !== undefined,
    emit: (event) => push?.(event),
    dropStream: (error) => fail?.(error),
    opens: () => opens,
    async startTask(kind, body) {
      startTaskCalls.push({ kind, body });
      counter += 1;
      const task = view(kind, String(counter), body);
      tasks.set(task.task, task);
      return task;
    },
    async steerTask(kind, id, body) {
      steerTaskCalls.push({ kind, id, body });
      const existing = tasks.get(`task/${kind}/${id}`);
      if (!existing) {
        throw new HathError(404, "not_found", `no task ${kind}/${id}`);
      }
      const task: HelperTask = { ...existing, steered_by: body.agent_id, status: "working" };
      tasks.set(task.task, task);
      return task;
    },
    async steerBrowser(body) {
      steerBrowserCalls.push(body);
      const open = browserTabs.get(body.agent_id) ?? [];
      if (body.tab !== undefined && !open.some((tab) => tab.tab === body.tab)) {
        throw new HathError(404, "tab_gone", `tab ${body.tab} is gone; steer again without tab`);
      }
      counter += 1;
      const task = view("browser", String(counter), body);
      tasks.set(task.task, task);
      const tab = body.tab ?? `tab-${counter}`;
      if (body.tab === undefined) {
        browserTabs.set(body.agent_id, [...open, { tab, domain: "example.com", title: "Example", url: "https://example.com/", minutes_since_use: 0, working: true }]);
      }
      return { tab, task: task.task };
    },
    async listBrowserTabs(agentId) {
      return browserTabs.get(agentId) ?? [];
    },
    async interruptBrowserRun(id) {
      interruptCalls.push(id);
      const existing = tasks.get(`task/browser/${id}`);
      if (!existing) {
        throw new HathError(404, "not_found", `no task browser/${id}`);
      }
      const task: HelperTask = { ...existing, status: "finished" };
      tasks.set(task.task, task);
      return task;
    },
    async haltTask(kind, id) {
      haltTaskCalls.push({ kind, id });
      const existing = tasks.get(`task/${kind}/${id}`);
      if (!existing) {
        throw new HathError(404, "not_found", `no task ${kind}/${id}`);
      }
      const task: HelperTask = { ...existing, status: "stopped" };
      tasks.set(task.task, task);
      return task;
    },
    async getTaskLog(kind, id, page) {
      const log = taskLogs.get(`task/${kind}/${id}`);
      if (log === undefined) {
        throw new HathError(404, "not_found", `no log for ${kind}/${id}`);
      }
      getTaskLogCalls.push({ kind, id, ...page });
      const after = log.filter((entry) => entry.seq > page.afterSeq);
      const entries = after.slice(0, page.limit);
      return { task: `task/${kind}/${id}`, entries, next_seq: after.length > entries.length ? (entries.at(-1)?.seq ?? null) : null };
    },
    async listTasks() {
      return [...tasks.values()];
    },
    async getTask(kind, id) {
      const task = tasks.get(`task/${kind}/${id}`);
      if (!task) {
        throw new HathError(404, "not_found", `no task ${kind}/${id}`);
      }
      return task;
    },
    async listAgentWorkspaces() {
      return [...agentWorkspaces];
    },
    async removeAgentWorkspace(agentId) {
      removeAgentWorkspaceCalls.push(agentId);
      const at = agentWorkspaces.findIndex((workspace) => workspace.agent_id === agentId);
      if (at < 0) {
        return { removed: false };
      }
      const [gone] = agentWorkspaces.splice(at, 1);
      return { removed: true, workspace_id: gone?.workspace_id };
    },
    async openReports(signal) {
      opens += 1;
      const queue: NasEvent[] = [];
      let wake: (() => void) | undefined;
      let failure: Error | undefined;
      push = (event) => {
        queue.push(event);
        wake?.();
      };
      fail = (error) => {
        failure = error;
        wake?.();
      };
      signal.addEventListener("abort", () => {
        failure = new Error("aborted");
        wake?.();
      });
      return {
        async *[Symbol.asyncIterator]() {
          try {
            for (;;) {
              const next = queue.shift();
              if (next !== undefined) {
                yield next;
                continue;
              }
              if (failure !== undefined) {
                throw failure;
              }
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
              wake = undefined;
            }
          } finally {
            push = undefined;
            fail = undefined;
          }
        },
      };
    },
    async createTerminal(cwd) {
      const id = `t${terminalsCreated.length + 1}`;
      terminalsCreated.push(id);
      return { id, cwd: cwd ?? "/" };
    },
    async closeTerminal(id) {
      terminalsClosed.push(id);
    },
    async exec(id, body) {
      execCalls.push({ id, body });
      if (opts.exec) {
        return opts.exec(id, body);
      }
      return { exit_code: 0, output: "", truncated: false, timed_out: false };
    },
    async readFile(body) {
      if (opts.readFile) {
        return opts.readFile(body);
      }
      return { content: "", total_lines: 0, truncated: false };
    },
    async readFileBytes(body) {
      readFileBytesCalls.push(body);
      if (opts.readError) {
        throw opts.readError;
      }
      const bytes = files.get(body.path);
      if (bytes === undefined) {
        throw notFound(body.path);
      }
      if (bytes.length > body.max_bytes) {
        throw new HathError(400, "invalid_request", `${body.path} is ${bytes.length} bytes, over max_bytes ${body.max_bytes}`);
      }
      return { data: bytes.toString("base64"), size_bytes: bytes.length };
    },
    async writeFile(body) {
      writeFileCalls.push(body);
      const bytes = "data" in body ? Buffer.from(body.data, "base64") : Buffer.from(body.content, "utf8");
      files.set(body.path, bytes);
      return { bytes: bytes.length };
    },
    async uploadFile({ folder, name, data }) {
      uploadFileCalls.push({ folder, name, data });
      let path = `${folder}/${name}`;
      for (let n = 2; files.has(path); n++) {
        const dot = name.lastIndexOf(".");
        path = `${folder}/${dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`}`;
      }
      files.set(path, data);
      return { path, name: path.slice(path.lastIndexOf("/") + 1), size: data.length };
    },
    async editFile(body) {
      editFileCalls.push(body);
      const bytes = files.get(body.path);
      if (bytes === undefined) {
        throw notFound(body.path);
      }
      const text = bytes.toString("utf8");
      const count = text.split(body.old_string).length - 1;
      if (count !== 1) {
        throw new HathError(409, "conflict", `old_string occurs ${count} times in ${body.path}; it must occur exactly once`);
      }
      files.set(body.path, Buffer.from(text.replace(body.old_string, () => body.new_string), "utf8"));
      return { replaced: true };
    },
    async glob(body) {
      globCalls.push(body);
      if (opts.glob) {
        return opts.glob(body);
      }
      return { paths: [], truncated: false };
    },
    async grep(body) {
      grepCalls.push(body);
      if (opts.grep) {
        return opts.grep(body);
      }
      return { matches: [], truncated: false };
    },
  };
}

export async function openTestDb(): Promise<{ db: Db; sql: Sql; close: () => Promise<void> }> {
  const config = loadConfig();
  const { client, db } = createDb(config.env.databaseUrl);
  return {
    db,
    sql: client,
    close: () => client.end(),
  };
}

export async function resetRuntime(sql: Sql, db: Db, _config: Config): Promise<void> {
  await sql`TRUNCATE delivered_reports, reminders, helper_steers, agent_activity, messages, agent_logs, agents CASCADE`;
}

/** insertAgent creates an agent row; `id` is kebab-case (`name` accepted as alias). */
export async function insertAgent(
  db: Db,
  args: {
    id?: string;
    name?: string;
    systemPrompt: string;
    parentAgentId?: string | null;
    /** A catalogue key; tests that do not care about it get the fixture icon "star". */
    icon?: AgentIcon;
  },
): Promise<string> {
  const id = args.id ?? args.name;
  if (id === undefined) {
    throw new Error("insertAgent requires id (or name alias)");
  }
  if (!AGENT_ID_PATTERN.test(id)) {
    throw new Error(
      `insertAgent id must be kebab-case matching ${AGENT_ID_PATTERN}: got ${JSON.stringify(id)}`,
    );
  }
  await db.insert(agents).values({
    id,
    systemPrompt: args.systemPrompt,
    parentAgentId: args.parentAgentId ?? null,
    icon: args.icon ?? "star",
    active: true,
  });
  return id;
}

/**
 * The agent loop's hooks, doing nothing: an agent with no watch and nothing pending. Each call has its own interrupts, so a test can preempt or stop its loop.
 */
export function loopHooks() {
  return {
    interrupts: new Interrupts(),
    woke: async () => {},
    watchPending: async () => {},
    logAborted: async () => {},
  };
}

/**
 * withRuntime is `config` with the given `[runtime]` keys replaced, so a test states each
 * value it depends on instead of inheriting config.toml's.
 */
export function withRuntime(config: Config, runtime: Partial<Config["runtime"]>): Config {
  return { ...config, runtime: { ...config.runtime, ...runtime } };
}

/** systemText is a request's system as one text: a string as is, blocks joined by a blank line. */
export function systemText(system: DwarChatRequest["system"]): string {
  return typeof system === "string" ? system : system.map((block) => block.text).join("\n\n");
}
