// The owner's custom layer ("웹 맞춤"): home cards, sidebar pins and routines kept as plain files in <DATA_DIR>/custom.
// Everything is read fresh on each request (hot reload); a missing folder is an empty layer. A bad file never throws: it
// comes back as an error entry. Data commands run through watch.ts exec with an in-memory cache; routines are kept as
// `[routine:<id>:<hash6>] ` entries of hub/schedule.ts. customRoute() takes its gateway state as deps so tests can call it.
import { type ComputerGroup, computerGroups, type PeerProjects, type RemoteProject } from "./custom-computers.ts";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { BgWork } from "./bgwork.ts";
import { cfg, DATA_DIR, expand, HOME, paths, TEMPLATES } from "./config.ts";
import {
	type CardEntry, type CardFile, cardFile, cardView, customDir, customDirLabel, type CustomError, deleteCardFile,
	ID, isObj, msg, readCardFile, readCards, runAction, saveCardFile, settleRefreshes, type View,
} from "./custom-cards.ts";
import { type Link, nextAt, type Pins, readPins, type Routine, syncRoutineSchedules } from "./custom-pins.ts";
import { loadFeatureDirs } from "./featuredirs.ts";
import { loadProjectInfo, type ProjectInfo } from "./projectinfo.ts";
import { loadProjects, type ProjectRecord } from "./projects.ts";
import type { ProjectFrom, ProjectState } from "./relay-snapshot.ts";
import { listSchedules, type Schedule } from "./schedule.ts";
import { type GitState, gitState, type ReceiptIn, readReceipts, readReport } from "./custom-detail-data.ts";
import { newestRules, reportHead, ruleTexts, ruleTitle } from "./custom-text.ts";
import { repoOfCached } from "./fleet-launch.ts";
import { listWatches } from "./watch.ts";
import { getSetup, homeChannel } from "./workchannels.ts";

export {
	type CardFile, cardFile, customDirLabel, deleteCardFile, type Link, nextAt, readCardFile, readCards, readPins,
	saveCardFile, settleRefreshes, syncRoutineSchedules, type View,
};

type ProjectLane = { name: string; title?: string; status: string; live: boolean; startedAt?: string; lastReportAt?: string; waiting?: boolean; lastText: string; reports: number; channel?: string };
export type Project = { key: string; name: string; path?: string; note?: string; computer?: string; pinned: boolean; builtin?: boolean; channel?: { id: string; name: string }; record?: ProjectRecord; recordKey?: string; lanes: ProjectLane[] };
type ChannelsIn = { work?: Record<string, string>; homes?: Record<string, string>; lanes?: Record<string, string>; threads?: Record<string, { parent?: string; name?: string }> };
export type CustomDeps = {
	lanes: () => Array<Record<string, unknown>>;
	channels: () => ChannelsIn;
	work?: () => BgWork[];
	send: (target: "main" | `lane:${string}`, text: string, login: string) => Promise<void>;
	caller: string;
	agent?: boolean;
	machine?: () => string;
	peerProjects?: () => Promise<PeerProjects[]>;
};

const MAX_AUTO_PROJECTS = 12;

// ---- projects (pure) -------------------------------------------------------------------------------------------------
type Auto = Project & { newest: number };

// The title of a project, first hit wins (docs/layers.md §2): the stored record, the pinned name, the work channel name,
// the title of its first session, the folder basename. `computer` (this machine's name) is set on every project its pin does not move.
export function projectsView(input: { lanes: Array<Record<string, unknown>>; channels: ChannelsIn; pins: Pins; records?: Record<string, ProjectRecord>; home?: string; tmpDirs?: string[]; computer?: string }): Project[] {
	const home = input.home ?? HOME;
	const tmp = input.tmpDirs ?? ["/tmp", "/private/tmp", "/var/folders", tmpdir()];
	const work = input.channels.work ?? {};
	const homes = input.channels.homes ?? {};
	const laneCh = input.channels.lanes ?? {};
	const norm = (p: string) => {
		const full = p.replace(/^~(?=\/|$)/, home).replace(/(.)\/+$/, "$1");
		return full === home ? "~" : full.startsWith(`${home}/`) ? `~${full.slice(home.length)}` : full;
	};
	const chan = (id: string) => ({ id, name: work[id] ?? id });
	const projects = new Map<string, Auto>();
	const make = (key: string, name: string, path?: string): Auto => {
		const p: Auto = { key, name, ...(path ? { path } : {}), pinned: false, lanes: [], newest: 0 };
		projects.set(key, p);
		return p;
	};
	const lanes = input.lanes.filter(l => typeof l.cwd === "string" && l.cwd && typeof l.name === "string").map(l => ({ l, at: Date.parse(String(l.startedAt ?? "")) || 0 })).sort((a, b) => b.at - a.at);
	const byChannel = (id: string) => [...projects.values()].find(p => p.channel?.id === id);
	const folder = (path: string) => projects.get(`dir:${path}`) ?? make(`dir:${path}`, basename(path), path);
	const isTmp = (p: string) => tmp.some(t => p === t || p.startsWith(`${t.replace(/\/+$/, "")}/`));
	// A worktree lane belongs to the checkout it works for, not to its own ~/.dotz/lanes/<name>/worktree folder; a temp folder is no project.
	const folderOf = (l: Record<string, unknown>, cwd = String(typeof l.repo === "string" && l.repo ? l.repo : l.cwd)) => (isTmp(cwd.replace(/^~(?=\/|$)/, home)) ? undefined : norm(cwd));
	// A folder that sessions without a home use stays a folder project: a home channel must not rename it and pull those sessions under it.
	const looseFolders = new Set(lanes.filter(({ l }) => !homeChannel(String(l.name), l.home, homes)).map(({ l }) => folderOf(l)));
	// The one rule for a session's project, every surface reads it from here (docs/layers.md §1): its home channel, the folder only without one.
	for (const { l, at } of lanes) {
		const name = String(l.name), id = homeChannel(name, l.home, homes), path = folderOf(l);
		let p = id ? byChannel(id) : path ? folder(path) : undefined;
		if (id && !p) {
			// A new home channel takes its session's folder as its own unless sessions without a home use that folder; a second channel in the same folder stands alone.
			p = path && !looseFolders.has(path) && !folder(path).channel ? folder(path) : make(`ch:${id}`, work[id] ?? id);
			p.channel = chan(id);
		}
		if (!p) continue;
		p.lanes.push({ name, ...(typeof l.title === "string" && l.title ? { title: l.title } : {}), status: String(l.status ?? ""), live: Boolean(l.live), ...(l.startedAt ? { startedAt: String(l.startedAt) } : {}), ...(l.lastReportAt ? { lastReportAt: String(l.lastReportAt) } : {}), ...(l.pendingAsk ? { waiting: true } : {}), lastText: String(l.lastText ?? "").slice(0, 300), reports: Number(l.reports ?? 0) || 0, ...(laneCh[name] ? { channel: laneCh[name] } : {}) });
		p.newest = Math.max(p.newest, at);
	}
	// A work channel no session is homed in belongs to the folder project named like it ("dotz-개선" -> ~/Code/dotz), else it stands alone.
	for (const [id, name] of Object.entries(work)) {
		if ([...projects.values()].some(p => p.channel?.id === id)) continue;
		const word = name.toLowerCase().split(/[\s\-_.·]+/)[0] ?? "";
		const folders = [...projects.values()].filter(p => p.key.startsWith("dir:") && !p.channel && word.length >= 3 && basename(p.path ?? "").toLowerCase() === word);
		if (folders.length === 1) folders[0]!.channel = chan(id);
		else make(`ch:${id}`, name).channel = chan(id);
	}

	const pinned: Auto[] = [];
	const unpinned = new Set<Auto>();
	for (const pin of input.pins.projects) {
		const np = pin.path ? norm(pin.path) : undefined;
		const byPath = np ? projects.get(`dir:${np}`) : undefined;
		const byCh = pin.channel ? [...projects.values()].find(p => p.channel?.id === pin.channel) : undefined;
		let p = byPath ?? byCh;
		if (byPath && byCh && byPath !== byCh && !byCh.lanes.length) {
			projects.delete(byCh.key);
			if (pinned.includes(byCh)) pinned.splice(pinned.indexOf(byCh), 1);
		}
		if (!p) p = np ? make(`dir:${np}`, pin.name, np) : make(`ch:${pin.channel}`, pin.name);
		p.name = pin.name;
		p.pinned = true;
		if (pin.note) p.note = pin.note;
		if (pin.computer) p.computer = pin.computer;
		if (np && !p.path) p.path = np;
		if (pin.channel && !p.channel) p.channel = chan(pin.channel);
		if (!pinned.includes(p)) pinned.push(p);
	}
	const hidden = new Set(input.pins.hide_projects.map(h => (h.startsWith("dir:") ? `dir:${norm(h.slice(4))}` : h)));
	for (const p of projects.values()) {
		if (!p.pinned) p.name = (p.channel && work[p.channel.id]) || [...p.lanes].reverse().find(l => l.title)?.title || p.name;
		p.recordKey = p.channel ? `ch:${p.channel.id}` : p.key;
		const record = input.records?.[p.recordKey] ?? input.records?.[p.key];
		if (!record) continue;
		p.record = record;
		// The record's last save counts as activity, as the web list's prjLastAt reads it: a project made with no session yet (dotz_channel create)
		// sorts by when it was made instead of last, where the status snapshot's 30 rows (hub/relay-snapshot.ts) and peers' 30 cut it off.
		p.newest = Math.max(p.newest, Date.parse(record.updated) || 0);
		if (record.hidden === true && !p.channel) {
			if (p.pinned) { p.pinned = false; const idx = pinned.indexOf(p); if (idx >= 0) pinned.splice(idx, 1); }
			hidden.add(p.key);
			continue;
		}
		if (record.pinned === true && !p.pinned) {
			p.pinned = true;
			pinned.push(p);
		} else if (record.pinned === false && p.pinned) {
			p.pinned = false;
			pinned.splice(pinned.indexOf(p), 1);
			unpinned.add(p);
		}
		if (record.title) p.name = record.title;
	}
	let dirCount = 0;
	const auto = [...projects.values()].filter(p => !p.pinned && !hidden.has(p.key)).sort((a, b) => b.newest - a.newest).filter(p => Boolean(p.channel) || unpinned.has(p) || dirCount++ < MAX_AUTO_PROJECTS);
	return [...pinned, ...auto].map(({ newest, ...p }) => (input.computer && !p.computer ? { ...p, computer: input.computer } : p));
}

// ---- built-in project: 커스텀 ------------------------------------------------------------------------------------------
// Present on every install, first in the list, no Discord channel and no stored record. It is not a pin and not derived from
// sessions, so hide_projects, PUT /api/projects (key must be ch:/dir:) and the session grouping never touch it. Its page shows
// what the owner has customized; requests made from it are personal (custom layer, features, RULES.md, identity), never the repo.
export const BUILTIN_KEY = "builtin:custom";
export const builtinProject = (): Project => ({ key: BUILTIN_KEY, name: "커스텀", note: "내 취향대로 바꾼 것을 한곳에서 보고, 바꾸고 싶은 건 말로 부탁해요", pinned: true, builtin: true, lanes: [] });

type OverviewItem = { title: string; line?: string; full?: string; bad?: boolean };
type OverviewGroup = { id: string; label: string; empty: string; items: OverviewItem[] };
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const routineWhen = (r: Routine) => (!r.schedule ? "눌러서 실행해요" : "at" in r.schedule ? `매일 ${r.schedule.at}에 해요` : `${r.schedule.every_minutes}분마다 해요`);
const VIEW_KO: Record<View, string> = { text: "글", stat: "숫자", list: "목록", kv: "항목별 값" };
export function builtinDetail() {
	const errors: CustomError[] = [];
	const cards = readCards(errors);
	const { pins } = readPins({ sync: false });
	// Only the owner's own list lines: the file's explanatory text and the rule lines it ships with are not theirs.
	const shipped = new Set((TEMPLATES[paths.rules] ?? "").split("\n").map(l => l.trim()));
	let rules: string[] = [];
	try {
		rules = ruleTexts(readFileSync(paths.rules, "utf8").split("\n").filter(l => !shipped.has(l.trim())).join("\n"));
	} catch {}
	let ruleTitles: Record<string, unknown> = {};
	try {
		const raw = JSON.parse(readFileSync(paths.ruleTitles, "utf8"));
		if (raw && typeof raw === "object" && !Array.isArray(raw)) ruleTitles = raw;
	} catch {}
	const feats = loadFeatureDirs(DATA_DIR).features.filter(f => f.origin === "personal" && !f.switchFile);
	const id = cfg.identity;
	const said: OverviewItem[] = [];
	if (id?.name?.trim()) said.push({ title: "이름", line: id.name.trim() });
	if (id?.tone?.trim()) said.push({ title: "말투", line: clip(id.tone.trim().replace(/\s+/g, " "), 80) });
	if (id?.character?.trim()) said.push({ title: "성격", line: clip(id.character.trim().replace(/\s+/g, " "), 80) });
	const groups: OverviewGroup[] = [
		{ id: "cards", label: "홈 카드", empty: "아직 만든 카드가 없어요", items: cards.map(c => ("error" in c ? { title: c.id, line: "파일에 문제가 있어서 카드가 안 보여요", bad: true } : { title: c.spec.title, line: c.spec.note || `홈에 ${VIEW_KO[c.spec.view]}로 보여 줘요` })) },
		{ id: "pins", label: "고정 항목", empty: "사이드바에 고정한 게 없어요", items: [...pins.projects.map(p => ({ title: p.name, line: p.note || "사이드바에 고정한 프로젝트예요" })), ...pins.links.map(l => ({ title: l.name, line: "사이드바에 고정한 링크예요" }))] },
		{ id: "routines", label: "루틴", empty: "아직 만든 루틴이 없어요", items: pins.routines.map(r => ({ title: r.name, line: routineWhen(r) })) },
		{ id: "rules", label: "내 규칙", empty: "아직 정한 규칙이 없어요", items: newestRules(rules).map(r => ({ title: ruleTitle(r, ruleTitles), full: r })) },
		{ id: "features", label: "내 기능", empty: "아직 만든 기능이 없어요", items: feats.map(f => ({ title: f.name, line: f.enabled ? clip(f.what || "내가 만든 기능이에요", 80) : "꺼져 있어요", ...(f.enabled ? {} : { bad: true }) })) },
		{ id: "identity", label: "말투와 성격", empty: "기본 말투와 성격 그대로예요", items: said },
	];
	return { key: BUILTIN_KEY, builtin: true, dir: customDirLabel(), groups };
}

// ---- project page (GET /api/custom/project?key=) --------------------------------------------------------------------
// What one project's page shows beyond the sidebar list: each lane's last report (report.md, which survives a gateway
// restart; a restored lane's lastText is empty, so the old page showed "결과 없음" for lanes that all reported), the
// verification receipts and commits of its folder, the repo state, the open tasks naming it, and what is tied to it.
export type DetailInput = {
	project: Project;
	others: Project[];
	lanes: Array<Record<string, unknown>>;
	reports: Record<string, { text: string; at?: string }>;
	receipts: ReceiptIn[];
	tasks: Array<Record<string, unknown>>;
	routines: Routine[];
	schedules: Schedule[];
	watches: Array<Record<string, unknown>>;
	work?: BgWork[];
	record?: ProjectRecord;
	info?: ProjectInfo;
	channels: ChannelsIn;
	git?: GitState;
	// the gateway's own source checkout: an open task that names no other project is about it
	self?: boolean;
	home?: string;
};
export function projectDetailView(d: DetailInput) {
	const home = d.home ?? HOME;
	const p = d.project;
	const full = (x: string) => x.replace(/^~(?=\/|$)/, home).replace(/(.)\/+$/, "$1");
	const within = (x: string, root: string) => x === root || x.startsWith(`${root}/`);
	const laneNames = new Set(p.lanes.map(l => l.name));
	const rows = d.lanes.filter(l => laneNames.has(String(l.name)));
	const roots = [...(p.path ? [full(p.path)] : []), ...rows.map(l => String(l.cwd ?? "")).filter(Boolean)];
	const lanes = p.lanes.map(pl => {
		const raw = rows.find(r => r.name === pl.name) ?? {};
		const rep = d.reports[pl.name];
		const head = reportHead(rep?.text || pl.lastText);
		const claim = (raw.claim as { state?: string } | undefined)?.state;
		const branch = d.git?.unmerged.find(u => u.branch === `lane/${pl.name}`);
		return {
			name: pl.name, status: pl.status, live: pl.live, waiting: Boolean(pl.waiting), resumable: Boolean(raw.resumable) && !pl.live,
			...(pl.channel ? { channel: pl.channel } : {}),
			...(pl.lastReportAt || rep?.at ? { finishedAt: pl.lastReportAt ?? rep!.at } : {}),
			line: head.line, ...(head.tone ? { tone: head.tone } : {}), body: head.body,
			...(claim === "verified" || claim === "reported" ? { claim } : {}),
			// its lane/<name> branch has commits the base branch does not
			...(branch ? { unmerged: branch.ahead } : {}),
		};
	});
	const at = (x?: string) => Date.parse(x ?? "") || 0;
	const results: Array<Record<string, unknown> & { at: string }> = [];
	for (const l of lanes) if ((l.tone === "done" || l.tone === "fail") && l.finishedAt) results.push({ kind: "report", at: l.finishedAt, lane: l.name, tone: l.tone, title: l.line, text: l.body, verified: l.claim === "verified" });
	const seen = new Set<string>();
	for (const r of [...d.receipts].sort((a, b) => b.ranAt - a.ranAt)) {
		if (!roots.some(root => within(r.cwd, root)) || seen.has(r.command) || seen.size >= 3) continue;
		seen.add(r.command);
		const lane = rows.find(l => within(r.cwd, String(l.cwd ?? "")))?.name;
		results.push({ kind: "verify", at: new Date(r.ranAt).toISOString(), title: r.command.slice(0, 160), ok: r.exitCode === 0, ...(lane ? { lane } : {}) });
	}
	for (const c of d.git?.commits ?? []) results.push({ kind: "commit", at: c.at, title: c.subject, hash: c.hash });
	for (const r of d.info?.results ?? []) results.push({ kind: "note", at: r.at, title: r.text });
	results.sort((a, b) => at(b.at) - at(a.at));

	const lower = (s: string) => s.toLowerCase();
	const termsOf = (x: Project) => [x.name, ...(x.path ? [x.path, basename(x.path)] : []), ...x.lanes.map(l => l.name), ...(x.channel ? [x.channel.name] : [])].filter(t => t.length >= 3).map(lower);
	const mine = termsOf(p);
	const theirs = d.others.filter(o => o.key !== p.key).flatMap(termsOf).filter(t => !mine.includes(t));
	const names = (s: string, terms: string[]) => terms.some(t => lower(s).includes(t));
	const tasks = d.tasks.filter(t => {
		const s = [t.id, t.what, t.next, t.project].filter(x => typeof x === "string").join(" ");
		return names(s, mine) || (d.self && !names(s, theirs));
	}).map(t => ({ id: String(t.id ?? ""), what: String(t.what ?? ""), ...(t.next ? { next: String(t.next) } : {}), ...(t.since ? { since: String(t.since) } : {}) }));

	const laneRef = (s: string) => [...laneNames].some(n => s.includes(`lane:${n}`));
	const threads = p.channel ? Object.entries(d.channels.threads ?? {}).filter(([, t]) => t.parent === p.channel!.id).map(([id, t]) => ({ id, name: String(t.name ?? id) })).slice(0, 10) : [];
	const chTarget = p.channel ? `ch:${p.channel.id}` : undefined;
	const routineRows = d.routines.filter(r => r.target === chTarget || (r.target.startsWith("lane:") && laneNames.has(r.target.slice(5))) || names(r.prompt, mine));
	const routines = routineRows.map(r => ({ id: r.id, name: r.name, target: r.target, ...(r.schedule ? { schedule: r.schedule } : {}) }));
	const scheduleRow = (s: Schedule, routine?: string) => ({ id: s.id, text: s.text.split("\n")[0]!.slice(0, 120), at: s.at, ...(s.every_minutes ? { every_minutes: s.every_minutes } : {}), ...(s.paused ? { paused: true } : {}), ...(routine ? { routine } : {}) });
	const plainSchedules = d.schedules.filter(s => !s.text.startsWith("[routine:") && (laneRef(s.text) || names(s.text, mine) || Boolean(chTarget && s.text.includes(chTarget)))).map(s => scheduleRow(s));
	const routineSchedules = routineRows.flatMap(r => d.schedules.filter(s => s.text.startsWith(`[routine:${r.id}:`)).map(s => scheduleRow(s, r.id)));
	const schedules = plainSchedules;
	const monitors = d.watches.filter(w => p.channel && Array.isArray(w.channels) && w.channels.includes(p.channel.id)).map(w => ({
		id: String(w.id), name: String(w.name ?? w.id), command: String(w.command ?? "").split("\n")[0]!.slice(0, 120), ...(w.script ? { script: String(w.script) } : {}), every_minutes: Number(w.every_minutes) || 0, on: String(w.on ?? "change"),
		...(w.pattern ? { pattern: String(w.pattern) } : {}), ...(w.lastRun ? { lastRun: String(w.lastRun) } : {}), ...(w.lastOk ? { lastOk: String(w.lastOk) } : {}), ...(w.nextAt ? { nextAt: String(w.nextAt) } : {}),
		fails: Number(w.fails) || 0, paused: Boolean(w.paused),
	}));
	const watches = d.watches.filter(w => (typeof w.cwd === "string" && roots.some(r => within(full(w.cwd as string), r))) || names(`${w.name ?? ""} ${w.command ?? ""}`, mine)).map(w => ({ id: String(w.id), name: String(w.name ?? w.id), every_minutes: Number(w.every_minutes) || 0, ...(w.paused ? { paused: true } : {}) }));

	// Background work tied to the project: asked in its channel, or briefed for its folder.
	const work = (d.work ?? []).filter(w => (chTarget && w.target === chTarget) || (w.folder && roots.some(r => within(full(w.folder!), r)))).slice(0, 20);
	const lastActivity = Math.max(0, ...lanes.map(l => at(l.finishedAt)), ...rows.map(l => (l.live ? at(String(l.startedAt ?? "")) : 0)), ...results.map(r => at(r.at)));
	return {
		key: p.key,
		...(d.record ? { record: d.record } : {}),
		...(d.info ? { info: d.info } : {}),
		monitors,
		routines,
		schedules: [...plainSchedules, ...routineSchedules],
		summary: { lanes: lanes.length, running: lanes.filter(l => l.live && l.status !== "idle").length, waiting: lanes.filter(l => l.waiting).length, ...(lastActivity ? { lastActivity: new Date(lastActivity).toISOString() } : {}) },
		lanes,
		work,
		results: results.slice(0, 15),
		...(d.git ? { repo: d.git } : {}),
		tasks,
		linked: { ...(p.channel ? { channel: p.channel } : {}), threads, laneChannels: lanes.filter(l => l.channel).map(l => ({ lane: l.name, id: l.channel! })), routines, schedules, watches },
	};
}

function openTasks(): Array<Record<string, unknown>> {
	try {
		const j = JSON.parse(readFileSync(join(DATA_DIR, "state.json"), "utf8"));
		return Array.isArray(j?.open_tasks) ? j.open_tasks.filter(isObj) : [];
	} catch {
		return [];
	}
}

const real = (p: string) => {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
};

// What the project does, in one sentence: the owner's edit (record), else its work channel setup's purpose (docs/layers.md §4).
const withPurpose = (p: Project): Project & { purpose?: string } => {
	const purpose = p.record?.purpose || (p.channel ? getSetup(p.channel.id)?.purpose : undefined);
	return purpose ? { ...p, purpose } : p;
};

/** One project's page; `git: false` leaves out its folder's repo state and commits (the relay detail, hub/relay-snapshot-source.ts, shows neither). */
export async function projectDetail(key: string, deps: Pick<CustomDeps, "lanes" | "channels" | "work">, opts: { git?: boolean } = {}) {
	if (key === BUILTIN_KEY) return builtinDetail();
	const { pins } = readPins({ sync: false });
	const lanes = deps.lanes();
	const channels = deps.channels();
	const all = projectsView({ lanes, channels, pins, records: loadProjects() }).map(withPurpose);
	const project = all.find(p => p.key === key) ?? all.find(p => p.recordKey === key);
	if (!project) return undefined;
	const dir = project.path ? project.path.replace(/^~(?=\/|$)/, HOME) : undefined;
	const reports: Record<string, { text: string; at?: string }> = {};
	for (const l of project.lanes) {
		const r = readReport(l.name);
		if (r) reports[l.name] = r;
	}
	return projectDetailView({
		project, record: project.record, ...(project.channel ? { info: loadProjectInfo()[`ch:${project.channel.id}`] } : {}), others: all, lanes, reports, receipts: readReceipts(), tasks: openTasks(), routines: pins.routines, schedules: listSchedules(), watches: listWatches(), channels, work: deps.work?.() ?? [],
		...(dir && opts.git !== false ? { git: await gitState(dir), self: real(dir) === real(join(import.meta.dir, "..")) } : {}),
	});
}

// ---- HTTP ------------------------------------------------------------------------------------------------------------
const NO_CACHE = { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" };
const jsonOf = (v: unknown, status = 200) => Response.json(v, { status });

async function listAll(deps: CustomDeps) {
	const errors: CustomError[] = [];
	const orderOf = (c: CardEntry) => ("spec" in c ? c.spec.order : Number.POSITIVE_INFINITY);
	const entries = readCards(errors).sort((a, b) => orderOf(a) - orderOf(b) || a.id.localeCompare(b.id));
	const { pins, errors: pinErrors } = readPins();
	errors.push(...pinErrors);
	const cards = await Promise.all(entries.map(c => ("error" in c ? { id: c.id, file: c.file, error: c.error } : cardView(c, false))));
	const sched = listSchedules();
	const routines = pins.routines.map(r => {
		const s = sched.find(x => x.text.startsWith(`[routine:${r.id}:`));
		return { ...r, ...(s ? { next: s.at } : {}) };
	});
	return { dir: customDirLabel(), cards, projects: [builtinProject(), ...projectsView({ lanes: deps.lanes(), channels: deps.channels(), pins, records: loadProjects(), ...(deps.machine ? { computer: deps.machine() } : {}) }).map(p => ({ ...withPurpose(p), from: projectFrom(p) }))], routines, links: pins.links, errors };
}

// What a peer reads (GET /api/peer/projects) and this computer's status snapshot (hub/relay-snapshot-source.ts): its own projects, by key, name, purpose, live sessions.
// Cut to `max` for one answer or one line; a project is looked up by its tag among all of them.
export function ownRows(deps: Pick<CustomDeps, "lanes" | "channels" | "machine">, max = 30) {
	const name = deps.machine?.() ?? "";
	const list = projectsView({ lanes: deps.lanes(), channels: deps.channels(), pins: readPins({ sync: false }).pins, records: loadProjects(), computer: name }).map(withPurpose);
	const mine = list.filter(p => p.computer === name);
	return { name, rows: mine.slice(0, max), more: Math.max(0, mine.length - max) };
}
/** Why a project is in the list, as its row says it (web/js/18-lanes.js prjSub): pinned by hand (pins.json or the project screen), else made from a work
 *  channel, else found from a session's working folder; a folder with no session is only there because it was pinned before. */
export const projectFrom = (p: Project): ProjectFrom => (p.pinned ? "pin" : p.key.startsWith("ch:") ? "ch" : p.lanes.length ? "dir" : "unpin");
/** The word a project row shows (web/js/18-lanes.js prjState, in short): paused, a session asks, one is working, they rest, or it has none. */
export const projectState = (p: Project): ProjectState =>
	p.record?.paused ? "paused" : p.lanes.some(l => l.waiting) ? "ask" : p.lanes.some(l => l.live && l.status === "working") ? "run" : p.lanes.length ? "idle" : "none";
/** The conversation this computer has with a project: its work channel (`ch:<id>`), else, as the project screen reaches a project without one, its session
 *  (`lane:<name>`): the live one, else the newest (lanes come newest first). A pinned folder with no session has none. */
export function projectChat(p: Project): string | undefined {
	if (p.channel) return `ch:${p.channel.id}`;
	const lane = p.lanes.find(l => l.live) ?? p.lanes[0];
	return lane ? `lane:${lane.name}` : undefined;
}
const peerRow = (p: ReturnType<typeof ownRows>["rows"][number]): RemoteProject & { live?: number } => ({ key: p.key, name: p.name, ...(p.purpose || p.note ? { note: String(p.purpose || p.note).slice(0, 200) } : {}), ...(p.lanes.some(l => l.live) ? { live: p.lanes.filter(l => l.live).length } : {}), state: projectState(p), from: projectFrom(p) });
export function ownProjects(deps: Pick<CustomDeps, "lanes" | "channels" | "machine">, max?: number): { name: string; projects: Array<RemoteProject & { live?: number }> } {
	const { name, rows } = ownRows(deps, max);
	return { name, projects: rows.map(peerRow) };
}
/** This computer's projects that have a conversation, by key: its target (projectChat). The status snapshot tags them (hub/relay-snapshot.ts chatTag). */
export const ownChats = (deps: Pick<CustomDeps, "lanes" | "channels" | "machine">): Map<string, string> =>
	new Map(ownRows(deps, Infinity).rows.flatMap(p => { const t = projectChat(p); return t ? [[p.key, t] as const] : []; }));
// GET /api/peer/projects: the same list, each git folder with an origin carrying its normalized repo (hub/fleet-launch.ts normRepo), which is how another computer finds the same project.
export async function ownProjectsWithRepo(deps: Pick<CustomDeps, "lanes" | "channels" | "machine">): Promise<ReturnType<typeof ownProjects>> {
	const { name, rows } = ownRows(deps);
	return { name, projects: await Promise.all(rows.map(async p => { const repo = p.path ? await repoOfCached(expand(p.path)) : undefined; return { ...peerRow(p), ...(repo ? { repo } : {}) }; })) };
}
// The absolute folders of this computer's projects (a pinned ~/... folder expanded): where a session started from another computer looks for its repo.
export const ownFolders = (deps: Pick<CustomDeps, "lanes" | "channels" | "machine">): string[] => ownRows(deps).rows.map(p => (typeof p.path === "string" ? expand(p.path) : p.path)).filter((x): x is string => typeof x === "string" && x.startsWith("/"));

async function computersView(deps: CustomDeps): Promise<ComputerGroup[]> {
	const self = deps.machine?.() ?? "";
	const projects = projectsView({ lanes: deps.lanes(), channels: deps.channels(), pins: readPins({ sync: false }).pins, records: loadProjects(), computer: self });
	return computerGroups(self, projects, (await deps.peerProjects?.().catch(() => [])) ?? []);
}

export async function customRoute(req: Request, url: URL, deps: CustomDeps): Promise<Response | undefined> {
	const p = url.pathname;
	if (req.method === "GET" && p === "/api/peer/projects") return jsonOf(await ownProjectsWithRepo(deps));
	if (!p.startsWith("/api/custom")) return undefined;
	if (req.method === "GET" && p === "/api/custom") return jsonOf(await listAll(deps));
	if (req.method === "GET" && p === "/api/custom/computers") return jsonOf(await computersView(deps));
	if (req.method === "GET" && p === "/api/custom/project") {
		const d = await projectDetail(url.searchParams.get("key") ?? "", deps);
		return d ? jsonOf(d) : jsonOf({ error: "project not found" }, 404);
	}
	if (req.method === "GET" && p === "/api/custom/render") {
		const id = url.searchParams.get("id") ?? "";
		const file = ID.test(id) ? join(customDir(), "cards", id, "render.js") : "";
		if (!file || !existsSync(file)) return new Response("not found", { status: 404 });
		return new Response(Bun.file(file), { headers: NO_CACHE });
	}
	const cardsPath = /^\/api\/custom\/cards(?:\/([^/]+))?$/.exec(p);
	if (cardsPath) {
		const cid = cardsPath[1] === undefined ? undefined : decodeURIComponent(cardsPath[1]);
		if (req.method === "GET" && cid !== undefined) {
			const r = readCardFile(cid);
			return r ? jsonOf(r) : jsonOf({ error: `card ${cid} not found` }, 404);
		}
		if (req.method === "DELETE" && cid !== undefined) return deleteCardFile(cid) ? jsonOf({ ok: true, id: cid }) : jsonOf({ error: `card ${cid} not found` }, 404);
		if ((req.method === "POST" && cid === undefined) || (req.method === "PUT" && cid !== undefined)) {
			const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
			if (!isObj(b)) return jsonOf({ error: "카드는 JSON 객체여야 해요" }, 400);
			const hasCmd = (typeof b.command === "string" && b.command.trim().length > 0) || (Array.isArray(b.actions) && b.actions.some(a => isObj(a) && typeof a.command === "string" && a.command.trim().length > 0));
			if (deps.agent && hasCmd) return jsonOf({ ok: false, code: "owner_only", error: "명령을 실행하는 카드는 주인만 만들 수 있어요" }, 403);
			const wantId = cid ?? (typeof b.id === "string" && b.id.trim() ? b.id.trim() : undefined);
			const r = saveCardFile(wantId, b, req.method === "POST");
			if (!r.ok) return jsonOf({ error: r.error }, r.status);
			const c = readCards().find(x => x.id === r.id);
			return jsonOf(!c ? { error: `card ${r.id} not found` } : "error" in c ? { id: c.id, file: c.file, error: c.error } : await cardView(c, true), c ? 200 : 500);
		}
		return undefined;
	}
	if (req.method !== "POST" || (p !== "/api/custom/refresh" && p !== "/api/custom/routine" && p !== "/api/custom/action")) return undefined;
	const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
	const id = String(body.id ?? "");
	if (p === "/api/custom/refresh") {
		const c = readCards().find(x => x.id === id);
		if (!c) return jsonOf({ error: `card ${id} not found` }, 404);
		return jsonOf("error" in c ? { id: c.id, file: c.file, error: c.error } : await cardView(c, true));
	}
	const sent = async (target: "main" | `lane:${string}`, text: string) => {
		try {
			await deps.send(target, text, deps.caller);
		} catch (e) {
			return jsonOf({ error: msg(e) }, 409);
		}
		return jsonOf({ ok: true });
	};
	if (p === "/api/custom/action") {
		const c = readCards().find(x => x.id === id);
		const action = c && !("error" in c) && Number.isInteger(body.index) ? c.spec.actions[body.index as number] : undefined;
		if (!c || "error" in c || !action) return jsonOf({ error: `card ${id} action ${String(body.index)} not found` }, 404);
		if (action.prompt !== undefined) return sent("main", `[카드 ${c.spec.title}] ${action.prompt}`);
		if (deps.agent) return jsonOf({ ok: false, code: "owner_only", error: "명령 액션은 주인만 실행할 수 있어요" }, 403);
		const r = await runAction(action.command!, c.spec);
		return jsonOf({ ok: r.code === 0 && !r.timedOut, code: r.code, output: r.output, card: await cardView(c, true) });
	}
	const r = readPins().pins.routines.find(x => x.id === id);
	if (!r) return jsonOf({ error: `routine ${id} not found` }, 404);
	return sent(r.target as "main" | `lane:${string}`, `[루틴 ${r.name}] ${r.prompt}`);
}
