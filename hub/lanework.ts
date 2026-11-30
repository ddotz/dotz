// A session (lane) the orchestrator starts or sends work to from a chat turn gets the same in-progress row in that chat as a background
// task worker (an outbox system line naming `worker`, hub/workrows.ts). The row's id is `lane:<name>@<sent ms>`, so each handing has its
// own row, and its state is read from the lane record: a [done] or [fail] report after that moment settles it, an exit stops it.
import type { Lane } from "./lanestate.ts";
import type { FoundWork } from "./workrows.ts";

export const LANE_WORK_TEXT = (title: string) => `세션에 맡겼어요: ${title}`;
export const laneWorkId = (name: string, at: number): string => `lane:${name}@${at}`;

function parse(id: string): { name: string; at: number } | undefined {
	const m = /^lane:(.+)@(\d+)$/.exec(id);
	return m ? { name: m[1]!, at: Number(m[2]) } : undefined;
}

/** The record workrows.ts reads for a lane row; undefined when the id is no lane row or the lane is gone. */
export function laneWork(id: string, lane: (name: string) => Lane | undefined): FoundWork | undefined {
	const p = parse(id);
	const l = p && lane(p.name);
	if (!p || !l) return undefined;
	const since = (at?: string) => (at && Date.parse(at) > p.at ? Date.parse(at) : undefined);
	const done = since(l.claim?.at), failed = since(l.failedAt), exited = l.status === "exited" ? (since(l.endedAt) ?? Date.now()) : undefined;
	const [status, raw, ended] = done ? (["done", "done", done] as const) : failed ? (["failed", "failed", failed] as const) : exited ? (["failed", l.ownerStopped ? "cancelled" : "failed", exited] as const) : (["running", "running", undefined] as const);
	return { work: { id, description: l.title ?? l.name, status, started_at: p.at, ...(ended ? { ended_at: ended } : {}) }, raw, created: p.at };
}

/** The lane's row still running in this chat, so a second send in one stretch of work does not add another. */
export const openLaneRow = (rows: Map<string, string>, target: string, name: string, lane: (name: string) => Lane | undefined): boolean => {
	const id = rows.get(`${target}|${name}`);
	return id !== undefined && laneWork(id, lane)?.work.status === "running";
};
