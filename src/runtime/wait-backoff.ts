/**
 * The delay schedule of an implicit wait (see watches.ts). A run that ends with asks or helper
 * tasks pending arms a wait; when it times out with nothing new, the agent's check-in finds
 * nothing and its next wait would otherwise arm again forever. The schedule backs each re-arm off
 * and, once every entry has been used, stops arming: the next thing to wake the agent is then
 * news, a reminder or the answer-by time, not another empty check-in.
 */

/**
 * nextWaitMinutes is the delay of the wait to arm after `emptyCheckIns` timeouts that found
 * nothing new, or null when the schedule is spent and no wait should be armed.
 */
export function nextWaitMinutes(schedule: readonly number[], emptyCheckIns: number): number | null {
  return schedule[emptyCheckIns] ?? null;
}

/** timeoutNotice is the wake message of a wait that timed out: `check` is this check-in's number, `next` the delay of the wait that follows, or null when none will. */
export function timeoutNotice(args: { waited: number; facts: string[]; check: number; limit: number; next: number | null }): string {
  const follow =
    args.next === null
      ? "This was the last check-in: no further wait is armed, and only a reply, a report, a message or a reminder wakes you for this."
      : `If this check-in finds nothing new, the next wait is ${args.next} minutes.`;
  return [
    `Your wait timed out after ${args.waited} minutes with nothing from what you waited on (check-in ${args.check} of ${args.limit}).`,
    ...args.facts.map((fact) => `- ${fact}`),
    follow,
  ].join("\n");
}
