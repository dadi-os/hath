/** Shared setup for the reminder tests: a runtime whose agents yield at once, and tool calls. */

import { eq } from "drizzle-orm";
import type { Config } from "../src/config.js";
import type { Db } from "../src/db/client.js";
import { jobs } from "../src/db/schema.js";
import { deliverUserMessage } from "../src/runtime/deliver.js";
import { createRuntime } from "../src/runtime/engine.js";
import type { DwarChatRequest } from "../src/types/domain.js";
import { mockDwar, mockGhar, mockNas, mockYaad, silentLog } from "./helpers.js";

/** yieldingRuntime is a runtime whose agents yield at once; `work` sees each request first. */
export function yieldingRuntime(db: Db, config: Config, work?: (request: DwarChatRequest) => void) {
  const dwar = mockDwar({
    agent: (request) => {
      work?.(request);
      return { provider: "anthropic", content: [{ type: "tool_use", id: "y", name: "yield", input: {} }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
    },
  });
  return createRuntime({ db, dwar, yaad: mockYaad(), ghar: mockGhar(), nas: mockNas(), config, log: silentLog });
}

/** toolCall is a model's call of tool `name` with `input`. */
export const toolCall = (name: string, input: unknown) => ({ type: "tool_use" as const, id: `${name}-1`, name, input });

/** turnTexts is the text of every turn of a request, one per entry. */
export function turnTexts(request: DwarChatRequest): string[] {
  return request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)));
}

/** openedJob gives `agentId` a job from Ankur and returns it with a tool context on that job. */
export async function openedJob(runtime: ReturnType<typeof yieldingRuntime>, db: Db, agentId: string) {
  await deliverUserMessage(runtime.deliver, agentId, "remind me later");
  await runtime.waitUntilIdle();
  const [job] = await db.select().from(jobs).where(eq(jobs.agentId, agentId));
  return { job: job!, ctx: { ...runtime.toolContext(agentId), jobId: job!.id } };
}
