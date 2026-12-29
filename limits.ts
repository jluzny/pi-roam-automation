// The limits on runs an agent starts in a session: 4 in a rolling hour and 48 in a rolling day, charged when the agent
// writes — its run tool, a timing change (`next`/`every`), or an automation that is a one-off or whose first run is
// earlier than one interval — in the same transaction as that write. Regular repeating slots and people's writes are
// never charged. The times live in their own table, so deleting and recreating automations or restarting keeps them.

import { arr, int, json, SessionId, type TableOf, type Tx } from "@earendil-works/pi-roam/v1";
import { automationPlugin } from "./plugin.ts";

/** How many agent-started runs one session may have in a rolling hour. */
export const RUNS_PER_HOUR = 4;

/** How many agent-started runs one session may have in a rolling day. */
export const RUNS_PER_DAY = 48;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** The agent-started run times per session (oldest first), kept apart from the automations. */
export const AgentRuns = automationPlugin.table("agent-runs", {
	version: 1,
	columns: { session: SessionId, times: json(arr(int()), { version: 1 }) },
	key: ["session"],
});

/** The store's table of agent-started run times. */
export type AgentRunsTable = TableOf<typeof AgentRuns>;

/**
 * When `times` lets another agent-started run at `now`: 0 while it does, else the first time both the rolling hour and
 * day are below their limits. Future times (the clock was set back) are ignored.
 */
export function allowedAt(times: readonly number[], now: number): number {
	const kept = times.filter((at) => at <= now && at + DAY_MS > now).sort((a, b) => a - b);
	const hour = kept.filter((at) => at + HOUR_MS > now);
	let until = 0;
	if (hour.length >= RUNS_PER_HOUR) until = Math.max(until, hour[hour.length - RUNS_PER_HOUR]! + HOUR_MS);
	if (kept.length >= RUNS_PER_DAY) until = Math.max(until, kept[kept.length - RUNS_PER_DAY]! + DAY_MS);
	return until;
}

/**
 * Charges one agent-started run at `now` to `session` in table `runs`: 0 when recorded, else the time another is
 * allowed, with nothing changed. Call inside the transaction of the write it pays for.
 */
export async function chargeAgent(tx: Tx, runs: AgentRunsTable, session: SessionId, now: number): Promise<number> {
	const row = await tx.get(runs, { session });
	const times = row?.times ?? [];
	const until = allowedAt(times, now);
	if (until > 0) return until;
	const kept = times.filter((at) => at <= now && at + DAY_MS > now);
	kept.push(now);
	kept.sort((a, b) => a - b);
	tx.put(runs, { session, times: kept });
	return 0;
}
