import { cfg } from "./config.ts";
import { ownChats, ownProjects, ownRows, projectChat, projectDetail, projectState } from "./custom.ts";
import * as discord from "./discord.ts";
import { machineHost } from "./hostname.ts";
import { lanes, laneSummary } from "./lanes.ts";
import { withHomes } from "./laneviews.ts";
import { resolveName } from "./machine-name.ts";
import { listMonitors } from "./monitors.ts";
import { listNotices } from "./notices.ts";
import { orch } from "./orchestrator.ts";
import { deleteProject } from "./projectdelete.ts";
import type { ProjectCreate, ProjectWrite } from "./relay-project.ts";
import { chatTag, isProjectTag, replyTag, type Snapshot } from "./relay-snapshot.ts";
import { buildSnapshot, type DetailSources, projectRows } from "./relay-snapshot-send.ts";
import { createDeps, createProject, saveProject } from "./projects.ts";
import { readTodo } from "./todo.ts";

// What the running gateway posts about itself when its JANDI status sharing is on (hub/relay-snapshot-send.ts): its own projects (as a peer reads them),
// its sessions with their last report, its monitors, the open to-dos of the main session and the live ones, and its last five notices. Loaded by
// hub/messenger-jandi.ts only when a snapshot is due, so the adapter does not import the gateway's state.
const deps = () => ({ lanes: () => withHomes(laneSummary(), discord.channels), channels: () => discord.channels, machine: () => resolveName(cfg.web?.machine_name, machineHost()) });

/** The conversation of this computer's project whose tag is `tag` (a line addressed to it, hub/messenger-jandi.ts), or undefined. */
const sessionChats = (liveOnly: boolean) => laneSummary().filter(s => s.name && (!liveOnly || s.live)).map(s => `lane:${s.name}`);
export const chatTargetOf = (tag: string): string | undefined => [...ownChats(deps()).values(), ...sessionChats(true)].find(t => chatTag(t) === tag);
/** The tag a reply to `target` goes out behind (hub/relay-snapshot.ts replyTag): a thread's parent is the work channel it hangs from. */
export const replyTagOf = (target: string): string | undefined => replyTag(target, [...ownChats(deps()).values(), ...sessionChats(false)], id => discord.threadInfo(id)?.parentTarget);

const projectOf = (tag: string) => ownRows(deps(), Infinity).rows.find(p => isProjectTag(tag, p.key, projectChat(p)));

/** The screen of this computer's project with tag `tag` (its own or its conversation's) (hub/relay-project.ts), as its own project page reads it, or undefined. */
export async function projectDetailOf(tag: string): Promise<DetailSources | undefined> {
	const p = projectOf(tag);
	const view = p && (await projectDetail(p.key, deps(), { git: false }));
	if (!p || !view || !("lanes" in view)) return undefined;
	const rows = laneSummary();
	const lanes = view.lanes.map(l => {
		const r = rows.find(x => x.name === l.name);
		return { ...l, title: r?.title, ask: (r?.pendingAsk as { text?: unknown } | undefined)?.text };
	});
	return { name: p.name, purpose: p.purpose ?? p.note, pinned: p.pinned, channel: !!p.channel, state: projectState(p), info: view.info, lanes, results: view.results, threads: view.linked.threads };
}

/** One write of the project screen (its name, purpose, pin or next steps) to the project with tag `tag`, through PUT /api/projects' own check (saveProject). */
export function writeProject(tag: string, field: ProjectWrite["field"], value: ProjectWrite["value"]): void {
	const p = projectOf(tag);
	if (!p) throw new Error("project not found");
	saveProject({ key: p.recordKey ?? p.key, [field]: value });
}

// A request over the room carries no model (hub/relay-project.ts toProjectAsk), so createProject never resolves or applies one.
const noModel = () => {
	throw new Error("a model is not chosen over the room");
};
/** A new project, made the way the web app's 새 프로젝트 makes it (POST /api/projects: the owner's own name, no agent title rule). */
export async function createProjectHere(ask: ProjectCreate): Promise<void> {
	await createProject({ title: ask.title, ...(ask.purpose ? { purpose: ask.purpose } : {}) }, createDeps(noModel, noModel), false);
}

/** Deletes the project with tag `tag` the way the web app's 삭제 does (DELETE /api/projects/<ch:id>); only a project with a work channel is deleted. */
export async function deleteProjectOf(tag: string, archive: boolean): Promise<void> {
	const p = projectOf(tag);
	if (!p) throw new Error("project not found");
	if (!p.channel) throw new Error("작업 채널이 없는 프로젝트는 지울 수 없어요");
	await deleteProject(`ch:${p.channel.id}`, { archive });
}

const listed = (d: ReturnType<typeof deps>, max?: number) => {
	const chats = ownChats(d);
	return ownProjects(d, max).projects.map(p => (chats.has(p.key) ? { ...p, target: chats.get(p.key) } : p));
};
/** Every project of this computer as a status row (hub/relay-list.ts). */
export const allProjects = (): Snapshot["projects"] => projectRows(listed(deps(), Infinity));

export function currentSnapshot(now: number): Snapshot {
	const sessions = laneSummary().map(s => ({ ...s, lastReportAt: lanes.get(String(s.name))?.lastReportAt }));
	const files = [orch.sessionFile, ...sessions.filter(s => s.live).map(s => lanes.get(String(s.name))?.sessionFile)];
	const open = files.flatMap(f => readTodo(f).phases.flatMap(p => p.tasks)).filter(t => t.status === "pending" || t.status === "in_progress");
	const d = deps(), { more } = ownRows(d), projects = listed(d);
	return buildSnapshot({ projects, ...(more ? { more } : {}), sessions, monitors: listMonitors(), todos: { open: open.length, items: open.slice(0, 5).map(t => t.content) }, notices: listNotices(5).items }, now);
}
