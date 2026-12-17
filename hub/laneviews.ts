import { parseSelector } from "./config.ts";
import { keyedSelector } from "./fallback.ts";
import { laneLive, laneMode, laneWorkerModel, lanes } from "./lanestate.ts";
import { ctxView } from "./context.ts";
import { workersOf, workerHeaderLabel, kstClock, formatHeader } from "./lanevis.ts";
import { adapters, runtimeForLane, runtimeForWorker } from "./runtime/index.ts";
import { homeChannel } from "./workchannels.ts";

export function liveLanes(): { live: string[]; ended: string[] } {
	const all = [...lanes.values()];
	return { live: all.filter(laneLive).map(l => l.name), ended: all.filter(l => !laneLive(l)).map(l => l.name) };
}

function laneRunModel(l: { runtime?: string; targetRuntime?: string; model: string; activeModel?: string; proc?: unknown }): string {
	const raw = l.activeModel || l.model;
	const rt = l.proc ? (l.runtime ?? runtimeForLane(l).id) : runtimeForLane(l).id;
	return (rt && adapters[rt]?.runsOn?.(raw)) || raw;
}

function laneRunWorkerModel(l: { runtime?: string; targetRuntime?: string; workerRuntime?: string; model: string; activeModel?: string; workerModel?: string; proc?: unknown; activeWorkerModel?: string }): string {
	const raw = (l.proc ? l.activeWorkerModel : undefined) || laneWorkerModel(l);
	const rt = runtimeForWorker(l).id;
	if (rt === "agy" && !/^(agy|google)\//.test(raw)) return laneRunModel(l);
	return (rt && adapters[rt]?.runsOn?.(raw)) || raw;
}

export const laneModels = () => [...lanes.values()].map(l => ({ name: l.name, ...parseSelector(l.model), runtime: runtimeForLane(l).id, worker_runtime: runtimeForWorker(l).id, status: l.status, live: laneLive(l), running: Boolean(l.proc), worker_model: laneRunWorkerModel(l), worker_model_override: l.workerModel, ...(l.proc ? { active_model: l.activeModel, active_worker_model: l.activeWorkerModel } : {}) }));

export type LaneSummary = { name: string; title?: string; waiting?: string; live: boolean; startedAt: string; status: string; [key: string]: unknown };

export function laneSummary(): LaneSummary[] {
	return [...lanes.values()].map(l => {
		const live = laneLive(l);
		const runModel = laneRunModel(l);
		const claim = !live && l.claim && typeof l.claim.evidence === "string" && l.claim.evidence.length > 180 ? { ...l.claim, evidence: `${l.claim.evidence.slice(0, 179)}…` } : l.claim;
		return {
			name: l.name,
			...(l.title ? { title: l.title } : {}),
			cwd: l.cwd,
			...(l.worktree ? { repo: l.worktree.repo } : {}),
			model: runModel,
			runtime: runtimeForLane(l).id,
			mode: laneMode(l),
			key_fallback: keyedSelector(l.activeModel),
			worker_model: laneRunWorkerModel(l),
			worker_runtime: runtimeForWorker(l).id,
			status: l.status,
			...(l.waiting ? { waiting: l.waiting } : {}),
			live,
			startedAt: l.startedAt,
			reports: l.reports,
			claim,
			pendingAsk: l.pendingAsk,
			sessionFile: l.sessionFile,
			resumable: !l.proc && Boolean(l.sessionFile),
			lastText: l.lastText.slice(0, live ? 600 : 180),
			context: ctxView(l.ctx),
		};
	});
}

// The parent project of each session, from the gateway's channel map (docs/layers.md §1): a session started in a work channel
// has `home: "ch:<id>"` and `project`, the channel's name; one started from chat has neither (hub/custom.ts projectsView then goes by its folder).
// The gateway drops its mapping when the session stops or ends, so the lane record (home, homeName) is the fallback.
// The channel's current name wins; the stored name is used when the channel is gone.
export function withHomes(rows: Array<Record<string, unknown>>, ch: { homes?: Record<string, string>; work?: Record<string, string> }): Array<Record<string, unknown>> {
	return rows.map(r => {
		const rec = lanes.get(String(r.name));
		const id = homeChannel(String(r.name), rec?.home, ch.homes);
		return id ? { ...r, home: `ch:${id}`, project: ch.work?.[id] ?? rec?.homeName ?? "" } : r;
	});
}

const LANE_LIST_ENDED_CAP = 12;

export function laneList(): Array<Record<string, unknown>> {
	const rows = laneSummary().map(s => {
		const lane = lanes.get(String(s.name))!;
		return { workers: workersOf(`lane:${lane.name}`), last_report_at: lane.lastReportAt ?? null, last_report_kst: lane.lastReportAt ? kstClock(lane.lastReportAt) : null, ...s };
	});
	const liveRows = rows.filter(r => r.live);
	const endedRows = rows
		.filter(r => !r.live)
		.sort((a, b) => String(b.last_report_at ?? b.startedAt ?? "").localeCompare(String(a.last_report_at ?? a.startedAt ?? "")))
		.slice(0, LANE_LIST_ENDED_CAP);
	return [...liveRows, ...endedRows];
}

// The leading line of an owner prompt (see formatHeader); empty when nothing runs.
export const turnHeader = (): string => formatHeader([...lanes.values()].map(l => ({ name: l.name, status: l.status, workers: workersOf(`lane:${l.name}`).map(workerHeaderLabel) })), workersOf("orchestrator").map(workerHeaderLabel));
