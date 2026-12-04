// Live progress while an owner message from Discord is unanswered. Typing shows from the start and is renewed every
// TYPING_MS (Discord drops it after ~10 s). From FIRST_AFTER_MS on the gateway keeps ONE progress message in that channel,
// edited in place (the same "progress" slot the orchestrator's own update_key note uses): how long it has run, the
// current step, running lanes and task workers, and up to three recent steps. It is edited at each milestone
// (a lane or task worker started or finished) and otherwise at most every EVERY_MS, and only when it would say something
// new (owner 2026-10-20: "답변은 준비되고 해야해. 먼저하면 안됨": while working, only 👀, typing and one edited progress
// message; it replaces the 2026-10-19 "every 5 minutes a new message"). It costs no model tokens. A step is the model's own
// words or, for now, a plain label for the tool; a raw tool name, query, command or upload file name never reaches the owner
// (owner 2026-11-05: "이거 출력 ui 개선해"). The one text goes to Discord as it is; the web draws the same lines as a status (e.live).
// The answer deletes it (clearProgress hook), the Discord channel's and the web chat's alike; it also stops at the turn's end
// and after MAX_MS. `source` is the session that runs the turn (a conversation session's own source, not main's), so its
// turn_end is the one that ends the wait. A web line that was posted is finalized with an empty progress note (the page drops it).
import { subagentLists } from "./activity.ts";
import { cfg, log } from "./config.ts";
import * as discord from "./discord.ts";
import { activityItems, emitLive, onEmit } from "./events.ts";
import { msg } from "./i18n.ts";
import { lanes } from "./lanes.ts";

export const FIRST_AFTER_MS = 5 * 60_000;
export const liveStatusEnabled = (): boolean => Reflect.get(cfg, "live_status") === true;
const EVERY_MS = 5 * 60_000;
// After the first report a milestone (a lane or task worker started or finished) is reported at the next check instead
// of waiting out EVERY_MS (owner 2026-10-19: "진행보고도 이전 비서처럼": a reply at each milestone, at most every 5 min otherwise).
const CHECK_MS = 30_000;
// A turn that never reports its end (the process died) must not keep reporting forever.
const MAX_MS = 6 * 3600_000;
const TEXT_MAX = 400;
const STEP_MAX = 40;
const TYPING_MS = 8000;

// One reporter per target. While it is the entry of `active` it owns the target; a tick checks that before and after
// every await, so a reporter that was stopped (the entry is gone or replaced) cannot post. `turnFrom` moves when another
// owner message joins: the end of the turn that was running before it is not the end of the wait.
type Live = { web?: boolean; key: string; source: string; since: number; turnFrom: number; timer?: Timer; typing?: Timer; lastAt: number; lastState?: string; lastRunning?: string; posted?: boolean; inflight: Promise<void> };
const active = new Map<string, Live>();

// The web chat has no Discord message to edit: its progress line is an "out" event with update_key "progress" that the page
// keeps as one note per conversation (main.ts wires this; the answer drops it).
let webPost: (target: string, text: string) => void = () => {};
export function setWebProgress(fn: (target: string, text: string) => void): void {
	webPost = fn;
}
// The orchestrator's own progress note (a dotz_send held for the turn's answer, hub/routes-send.ts) is a web line this reporter never
// posted, so stop() could not finalize it: the held text stayed on the page next to the note that released it (2026-11-26 11:18).
// It is read off the outbox: an orchestrator "out" event with update_key "progress" (hub/outbound.ts progress).
const noted = new Set<string>();
const previewed = new Map<string, Record<string, unknown>>();
export function notePreview(target: string, routing: Record<string, unknown> = {}): void {
	previewed.set(target, routing);
}
onEmit(e => {
	if (e.kind !== "out" || e.source !== "orchestrator" || e.update_key !== "progress" || typeof e.target !== "string") return;
	if (e.text.trim()) {
		previewed.delete(e.target);
		noted.add(e.target);
	} else noted.delete(e.target);
});

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// An upload is stored as "<12-character id>-<name>" (files.ts); the id is no word the owner knows.
const UPLOAD_NAME = /\b[a-z0-9]{12}-\S/i;
const FILE_TITLE = /^(?:file|read|edit|write|view)\s+\.{2}/i;
const escapeInline = (s: string): string => s.replace(/([_*~`])/g, "\\$1");
const TOOL_KINDS: [RegExp, keyof ReturnType<typeof msg>["liveTool"]][] = [
	[/^web_?search/i, "web"],
	[/^(web|fetch|browser|http)/i, "fetch"],
	[/^(bash|eval|shell|exec|run|python|js)/i, "run"],
	[/^(read|view|cat|ls|open)/i, "read"],
	[/^(edit|write|multiedit|patch|apply|notebook)/i, "edit"],
	[/^(grep|glob|find|search|ast|lsp|symbols)/i, "search"],
	[/^(task|agent|spawn|subagent)/i, "task"],
	[/^(todo|memory|goal)/i, "note"],
];
function toolLabel(tool = ""): string {
	const name = tool.replace(/^.*__/, "");
	return msg().liveTool[TOOL_KINDS.find(([re]) => re.test(name))?.[1] ?? "other"];
}

// The model's own words for a call, or "" when there are none or they are a bare name (a tool, a file) or an upload.
function ownWords(r: { said?: boolean; intent?: string }): string {
	if (!r.said) return "";
	// An absolute path reads as its file name: the owner knows the file, not the folders above it.
	const t = (r.intent ?? "").replace(/\s+/g, " ").trim().replace(/(?:~?\/[^\s/]+)+\/([^\s/]+)/g, "$1");
	return /^[\x21-\x7e]*$/.test(t) || UPLOAD_NAME.test(t) || FILE_TITLE.test(t) ? "" : t;
}

// The tool calls of a source's current turn since `since` (oldest first, repeats folded), with when each was made;
// `own` tells the model's words from a plain label for the tool.
function turnSteps(source: string, since: number): { t: string; at: number; own: boolean }[] {
	const out: { t: string; at: number; own: boolean }[] = [];
	for (const r of activityItems(source)) {
		const at = Date.parse(r.ts);
		if (at < since) continue;
		if (r.type === "turn_end") out.length = 0;
		else if (r.type === "tool_call") {
			const own = ownWords(r);
			const t = short(own || toolLabel(r.tool), 60);
			if (out.at(-1)?.t !== t) out.push({ t, at, own: !!own });
		}
	}
	return out;
}

function list(items: string[], max: number): string {
	if (items.length <= max) return items.join(", ");
	return `${items.slice(-max).join(", ")} ${msg().liveMore(items.length - max)}`;
}

// What a report says, and whether it says anything new: a tool call since the last report, or a changed current step,
// lane or worker list (`state`, compared with the last report's). "Now" is the turn's latest step; "recent" is the newest
// of the steps in the model's words made after the previous report, with the other calls counted; none means no section.
function liveReport(live: { source: string; since: number; lastAt: number; web?: boolean }): { state: string; running: string; moved: boolean; text: string } {
	const steps = turnSteps(live.source, live.since);
	const rawNow = steps.pop()?.t ?? "";
	const now = !live.web && rawNow ? escapeInline(short(rawNow, STEP_MAX)) : short(rawNow, STEP_MAX);
	const between = steps.filter(s => s.at >= live.lastAt);
	const laneNames = [...lanes.values()].filter(l => l.status === "working" && `lane:${l.name}` !== live.source).map(l => l.name);
	const workers = Object.values(subagentLists())
		.flat()
		.filter(s => s.status === "running")
		.map(s => `${s.agent && s.agent !== "task" ? s.agent : s.id}${s.description ? `: ${short(s.description, 28)}` : ""}`);
	const parts = [now, list(laneNames, 4), list(workers, 3)] as const;
	const minutes = Math.round((Date.now() - live.since) / 60_000);
	return { state: parts.join("\n"), running: parts.slice(1).join("\n"), moved: between.length > 0, text: short(msg().liveStatus(minutes, ...parts, [], 0), TEXT_MAX) };
}

// The wait is over: the turn ended, a real message (not the progress edit) reached the channel, or MAX_MS passed.
function over(target: string, live: Live): boolean {
	const ended = activityItems(live.source).some(r => r.type === "turn_end" && Date.parse(r.ts) >= live.turnFrom);
	return ended || discord.lastSendAt(target) >= live.since || Date.now() - live.since >= MAX_MS;
}

function end(_target: string, live: Live): void {
	if (active.get(live.key) === live) active.delete(live.key);
	clearTimeout(live.timer);
	clearInterval(live.typing);
}

// The wait is over on its own (not by the answer, which clears through stop): a turn that ended with no answer here ("-", or
// its answer went elsewhere) leaves no stale progress message behind, on Discord or on the web.
function finish(target: string, live: Live): void {
	end(target, live);
	if (live.posted && live.web) webPost(target, "");
	else if (live.posted) void discord.clearProgress(target).catch(e => log(`progress clear in ${target} failed: ${e}`));
}

async function tick(target: string, live: Live): Promise<void> {
	if (active.get(live.key) !== live) return;
	if (over(target, live)) return finish(target, live);
	const { state, running, moved, text } = liveReport(live);
	const first = !live.posted;
	const milestone = !first && running !== live.lastRunning;
	const due = Date.now() - live.lastAt >= EVERY_MS - 1000 || first;
	if (milestone || (due && (moved || state !== live.lastState))) {
		live.inflight = (live.web ? Promise.resolve({ delivered: (webPost(target, text), true) }) : discord.progress(target, "progress", text))
			.then(r => {
				if (!r.delivered) return;
				live.lastState = state;
				live.lastRunning = running;
				live.lastAt = Date.now();
				live.posted = true;
			})
			.catch(e => log(`live report in ${target} failed: ${e}`));
		await live.inflight;
	}
	if (active.get(live.key) === live) live.timer = setTimeout(() => void tick(target, live), CHECK_MS);
}

/** An owner message from Discord (or, with `web`, from the web chat) started (or joined) a turn of `source` ("orchestrator" or "lane:<name>"); `target` is where the answer goes. */
export function begin(target: string, source: string, web = false): void {
	if (!web && !discord.status.enabled) return;
	const since = Date.now();
	// The web chat's progress line and the Discord channel's are separate waits on the same target.
	const key = web ? `web|${target}` : target;
	const joined = active.get(key);
	if (joined) {
		joined.turnFrom = since;
		return;
	}
	const live: Live = { web, key, source, since, turnFrom: since, lastAt: since, inflight: Promise.resolve() };
	if (liveStatusEnabled()) live.timer = setTimeout(() => void tick(target, live), FIRST_AFTER_MS);
	if (!web || liveStatusEnabled()) live.typing = setInterval(() => (active.get(key) !== live ? end(target, live) : over(target, live) ? finish(target, live) : live.web || discord.typing(target)), TYPING_MS);
	active.set(key, live);
}

// The answer to a target ends its wait: stops the Discord channel's reporter and the web chat's (both wait on the same turn)
// and waits for a report still in flight, so the answer lands after it; a web line already shown is finalized. A second stop
// (the answer's clearProgress after outbound's settle) waits for the first one's report in flight too, so the clearing sees it.
const draining = new Map<string, Promise<void>>();
export function stop(target: string): Promise<void> {
	const prev = previewed.get(target);
	previewed.delete(target);
	if (noted.delete(target)) webPost(target, "");
	else if (prev) emitLive({ ts: new Date().toISOString(), kind: "out", source: "gateway", target, text: "", update_key: "progress", ...prev });
	const lives = [active.get(target), active.get(`web|${target}`)].filter((l): l is Live => !!l);
	if (!lives.length) return draining.get(target) ?? Promise.resolve();
	const done = Promise.all([
		draining.get(target),
		...lives.map(async live => {
			end(target, live);
			await live.inflight;
			if (live.web && live.posted) webPost(target, "");
		}),
	]).then(() => undefined);
	draining.set(target, done);
	void done.then(() => draining.get(target) === done && draining.delete(target));
	return done;
}

discord.setBeforeClearHook(stop);
