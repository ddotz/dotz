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

// RSS in KB of each pid that is still alive, from the shared process listing (hub/agent-tree.ts).
export async function rssOf(pids: number[], table?: string): Promise<Map<number, number>> {
	const out = new Map<number, number>();
	if (!pids.length) return out;
	const totals = treeRss(table ?? (await processTable()), pids);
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
		if (!lane.proc || lane.status === "rate-limited") continue;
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
let running = false;

/** What the guard logs and tells the owner for a restart it asked for: a lane whose omp subagents are running holds the restart until they are done. */
export function restartWording(held: string[] | undefined, gbUsed: string, limit: string, busy: boolean, orchestrator: boolean): { log: string; status: string; notify: string } {
	if (held && held.length > 0) {
		const who = held.join(", ");
		return {
			log: `restart held until its omp subagents are done or the worker hold ends (${who})`,
			status: `memory guard: ${gbUsed} GB > ${limit} GB, restart held for running subagents`,
			notify: `메모리를 ${gbUsed}GB 써서(한도 ${limit}GB) 재시작이 필요하지만 하위 작업(${who})이 돌고 있어 미뤘어요. 끝나면 다시 시작하고, 오래 걸리면 기다리는 한도가 지난 뒤 다시 시작해요.`,
		};
	}
	return {
		log: `restarting it on the same session${busy ? " (a turn was running)" : ""}`,
		status: `memory guard: ${gbUsed} GB > ${limit} GB, restarted`,
		notify: `메모리를 ${gbUsed}GB 써서(한도 ${limit}GB) 프로세스를 같은 세션으로 다시 시작했어요.${busy ? (orchestrator ? " 처리 중이던 요청은 끊겼을 수 있어요." : " 하던 작업은 이어서 해요.") : ""}`,
	};
}

const gb = (kb: number) => (kb / 1024 / 1024).toFixed(1);

async function check(notify: (key: string, text: string) => void): Promise<void> {
	if (running) return;
	running = true;
	try {
		const list = guardedAgents();
		const rss = await rssOf(list.map(a => a.pid));
		const limitKb = lanesMaxRssGb() * 1024 * 1024;
		for (const a of list) {
			const kb = rss.get(a.pid);
			if (kb === undefined) continue;
			const times = (restarts.get(a.key) ?? []).filter(t => Date.now() - t < WINDOW_MS);
			const verdict = guardVerdict(kb, limitKb, times, gaveUp.has(a.key), Date.now());
			if (verdict === "ok") {
				gaveUp.delete(a.key);
				continue;
			}
			if (verdict === "gave-up") continue;
			const what = `${a.key} uses ${gb(kb)} GB (limit ${lanesMaxRssGb()} GB)`;
			if (verdict === "give-up") {
				gaveUp.add(a.key);
				log(`memory guard: ${what}; restarted ${MAX_RESTARTS} times within an hour, leaving it running`);
				notify(a.key, `메모리를 ${gb(kb)}GB 쓰고 있어요(한도 ${lanesMaxRssGb()}GB). 한 시간 안에 이미 ${MAX_RESTARTS}번 재시작해서 더는 자동으로 재시작하지 않아요. 확인이 필요해요.`);
				continue;
			}
			times.push(Date.now());
			restarts.set(a.key, times);
			const say = restartWording(a.held?.(), gb(kb), String(lanesMaxRssGb()), a.busy, a.key === "orchestrator");
			log(`memory guard: ${what}; ${say.log}`);
			statusActivity(a.key, say.status);
			notify(a.key, say.notify);
			await Promise.resolve(a.restart(msg().laneMemory(gb(kb), String(lanesMaxRssGb())))).catch(e => log(`memory guard: restarting ${a.key} failed: ${e}`));
		}
	} catch (e) {
		log(`memory guard check failed: ${e}`);
	} finally {
		running = false;
	}
}

export function startMemoryGuard(notify: (key: string, text: string) => void): void {
	if (lanesMaxRssGb() <= 0) return;
	const timer = setInterval(() => void check(notify), CHECK_MS);
	timer.unref();
	trackTimer("memory guard", timer);
}
