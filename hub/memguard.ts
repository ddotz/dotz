// Memory guard: omp runs its bash tool's coreutils (grep, cat, find, ...) inside its own process, and task workers share
// that process too, so one careless command (a `grep -r` over ~/Library, a grep through a multi-GB file without newlines)
// can grow an orchestrator or lane process to tens of GB. Every CHECK_MS the RSS of each agent process is read; one
// past lanes.max_rss_gb is restarted on the same session (the kill frees the memory at once; a turn that was running is
// told why and continues). More than MAX_RESTARTS restarts of the same agent within WINDOW_MS stop the guard for it
// and alert the owner instead, so a lane that keeps re-running the same scan does not loop.
import { statusActivity } from "./activity.ts";
import { processTable, treeRss } from "./agent-tree.ts";
import { lanesMaxRssGb, log } from "./config.ts";
import { abortCrossWorker, runningCrossWorkers } from "./cross-worker.ts";
import { msg } from "./i18n.ts";
import { lanes, restartLane } from "./lanes.ts";
import { laneLive, runningNames } from "./lanehold.ts";
import { main, orch, orchestratorPid, type Orchestrator } from "./orchestrator.ts";
import { convs } from "./convsessions.ts";
import { trackTimer } from "./shutdown.ts";

export const CHECK_MS = 30_000;
export const WINDOW_MS = 60 * 60_000;
export const MAX_RESTARTS = 3;

type GuardVerdict = "ok" | "restart" | "give-up" | "gave-up";

// Pure decision for one agent: `restarts` are the times this agent was restarted by the guard, `gaveUp` whether the
// owner was already told the guard stopped for it.
function guardVerdict(rssKb: number, limitKb: number, restarts: number[], gaveUp: boolean, now: number): GuardVerdict {
	if (rssKb <= limitKb) return "ok";
	if (gaveUp) return "gave-up";
	return restarts.filter(t => now - t < WINDOW_MS).length >= MAX_RESTARTS ? "give-up" : "restart";
}

const TRANSIENT_TOOL_RE = /^(?:python(?:\d+(?:\.\d+)*)?|ff(?:mpeg|probe|play)|blender|magick|convert|gs|playwright|chromium|chrome|google\s+chrome(?:\s+helper.*)?|soffice\.bin|libreoffice|cargo|rustc|swiftc|clang(?:\+\+)?|cc1(?:plus)?|ld|xcodebuild)$/i;
const isTransientTool = (comm: string): boolean => {
	const base = comm.trim().split("/").pop() ?? "";
	return Boolean(base) && TRANSIENT_TOOL_RE.test(base);
};

export async function rssOf(pids: number[], table?: string): Promise<Map<number, number>> {
	const out = new Map<number, number>();
	if (!pids.length) return out;
	const totals = treeRss(table ?? (await processTable()), pids, { exclude: isTransientTool });
	for (let i = 0; i < pids.length; i++) {
		const bytes = totals[i]!;
		if (bytes > 0) out.set(pids[i]!, Math.round(bytes / 1024));
	}
	return out;
}

type Agent = { key: string; pid: number; busy: boolean; restart: (note: string) => Promise<void> | void; held?: () => string[] };

const heldWorkers = (o: Pick<Orchestrator, "liveWorkers" | "ompWorkers">): string[] => {
	if (o.liveWorkers() <= 0) return [];
	const names = o.ompWorkers().filter(s => s.status === "running").map(s => s.description ?? s.agent ?? s.name ?? s.id);
	return names.length ? names : ["async worker"];
};

export function guardedAgents(): Agent[] {
	const list: Agent[] = [];
	const op = orchestratorPid();
	if (op && orch.status !== "rate-limited") list.push({ key: "orchestrator", pid: op, busy: orch.status === "working", restart: note => main.restartSafe(`memory guard: ${note}`), held: () => heldWorkers(main) });
	for (const c of convs.conversations()) {
		const pid = c.o.orchestratorPid();
		if (pid && c.o.orch.status !== "rate-limited") list.push({ key: `conv:${c.key}`, pid, busy: c.o.orch.status === "working", restart: note => c.o.restartSafe(`memory guard: ${note}`), held: () => heldWorkers(c.o) });
	}
	for (const lane of lanes.values()) {
		if (!lane.proc?.pid || lane.status === "rate-limited") continue;
		list.push({ key: `lane:${lane.name}`, pid: lane.proc.pid, busy: lane.status === "working" || lane.status === "starting", restart: note => restartLane(lane.name, note), held: () => ((lane.runtime === "omp" || lane.runtime === "agy") && lane.proc && laneLive(lane) > 0 ? runningNames(lane) : []) });
	}
	for (const cw of runningCrossWorkers()) {
		if (!cw.pid) continue;
		list.push({ key: `cw:${cw.id}`, pid: cw.pid, busy: true, restart: note => void abortCrossWorker(cw.id, `memory guard: ${note}`) });
	}
	return list;
}

const restarts = new Map<string, number[]>();
const gaveUp = new Set<string>();
const heldPid = new Map<string, number>();
let running = false;

/** What the guard logs and tells the owner for a restart it asked for: a lane whose omp subagents are running holds the restart until they are done. */
export function restartWording(held: string[] | undefined, gbUsed: string, limit: string, busy: boolean): { log: string; status: string } {
	if (held && held.length > 0) {
		const who = held.join(", ");
		return {
			log: `restart held until its omp subagents are done or the worker hold ends (${who})`,
			status: `memory guard: ${gbUsed} GB > ${limit} GB, restart held for running subagents`,
		};
	}
	return {
		log: `restarting it on the same session${busy ? " (a turn was running)" : ""}`,
		status: `memory guard: ${gbUsed} GB > ${limit} GB, restarted`,
	};
}

const gb = (kb: number) => (kb / 1024 / 1024).toFixed(1);

export type CheckDeps = {
	agents?: () => Agent[];
	rss?: (pids: number[]) => Promise<Map<number, number>>;
	limitGb?: () => number;
	now?: () => number;
};

export function resetMemoryGuardState(): void {
	restarts.clear();
	gaveUp.clear();
	heldPid.clear();
	running = false;
}

export async function checkMemoryGuard(deps: CheckDeps = {}): Promise<void> {
	if (running) return;
	running = true;
	try {
		const list = (deps.agents ?? guardedAgents)();
		const rss = await (deps.rss ?? (pids => rssOf(pids)))(list.map(a => a.pid));
		const limitGb = (deps.limitGb ?? lanesMaxRssGb)();
		const limitKb = limitGb * 1024 * 1024;
		const now = deps.now ?? Date.now;
		for (const a of list) {
			const kb = rss.get(a.pid);
			if (kb === undefined) continue;
			const ts = now();
			const times = (restarts.get(a.key) ?? []).filter(t => ts - t < WINDOW_MS);
			const verdict = guardVerdict(kb, limitKb, times, gaveUp.has(a.key), ts);
			if (verdict === "ok") {
				gaveUp.delete(a.key);
				heldPid.delete(a.key);
				continue;
			}
			const held = a.held?.();
			const isHeld = Boolean(held && held.length > 0);
			if (isHeld && heldPid.get(a.key) === a.pid) continue;
			if (!isHeld || heldPid.get(a.key) !== a.pid) heldPid.delete(a.key);
			if (verdict === "gave-up") continue;
			const what = `${a.key} uses ${gb(kb)} GB (limit ${limitGb} GB)`;
			if (verdict === "give-up") {
				gaveUp.add(a.key);
				log(`memory guard: ${what}; restarted ${MAX_RESTARTS} times within an hour, leaving it running`);
				continue;
			}
			if (isHeld) heldPid.set(a.key, a.pid);
			else {
				times.push(ts);
				restarts.set(a.key, times);
			}
			const say = restartWording(held, gb(kb), String(limitGb), a.busy);
			log(`memory guard: ${what}; ${say.log}`);
			statusActivity(a.key, say.status);
			await Promise.resolve(a.restart(msg().laneMemory(gb(kb), String(limitGb)))).catch(e => {
				if (isHeld) heldPid.delete(a.key);
				log(`memory guard: restarting ${a.key} failed: ${e}`);
			});
		}
	} catch (e) {
		log(`memory guard check failed: ${e}`);
	} finally {
		running = false;
	}
}

export function startMemoryGuard(): void {
	if (lanesMaxRssGb() <= 0) return;
	const timer = setInterval(() => void checkMemoryGuard(), CHECK_MS);
	timer.unref();
	trackTimer("memory guard", timer);
}
