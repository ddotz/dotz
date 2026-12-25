import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BashOutcome } from "../../../../harness/guard/loops.ts";
import type { RepeatRow } from "../../../../harness/guard/repeat.ts";
import type { HostGateState } from "../../../../harness/hosts/session.ts";
import { logHookError } from "./io.ts";
import { STATE_DIR } from "./paths.ts";

export interface ConversationState extends HostGateState {
	version: 2;
	conversationId: string;
	closed?: boolean;
	skillsRead: string[];
	repeat: RepeatRow;
	failures: {
		history: BashOutcome[];
		blocked: boolean;
		told: boolean;
	};
	pendingFeedback: string[];
}

const MAX_PENDING = 20;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_STAMP = ".prune-stamp";
const loadedTextsRaw = new WeakMap<ConversationState, string>();

function emptyGate(): HostGateState {
	return {
		baselines: {},
		sourceWrites: {},
		toolCalls: 0,
		lastEvidenceCall: 0,
		stopState: { turnKey: "", replyRefused: false, floorRefused: false, codeRefusalCount: 0, lastCodeSig: "", refusals: 0 },
		shellProbes: {},
		shellProbeAt: {},
		shellProbeCwd: {},
	};
}

function safeId(conversationId: string): string {
	return conversationId.replace(/[^A-Za-z0-9._-]/g, "_") || "default";
}

export function stateFilePath(conversationId: string): string {
	return join(STATE_DIR, `${safeId(conversationId)}.json`);
}

export function textsFilePath(conversationId: string): string {
	return join(STATE_DIR, `${safeId(conversationId)}.texts.json`);
}

export function hasSessionOwned(state: HostGateState): boolean {
	return Object.values(state.baselines).some(baseline => baseline.toolEdited.length > 0 || baseline.bashWrote.length > 0);
}

export function emptyState(conversationId: string): ConversationState {
	return {
		...emptyGate(),
		version: 2,
		conversationId,
		skillsRead: [],
		repeat: { calls: [], blocked: 0, seen: Date.now() },
		failures: { history: [], blocked: false, told: false },
		pendingFeedback: [],
	};
}

export function hydrateConversationTexts(state: ConversationState): void {
	const textsPath = textsFilePath(state.conversationId);
	if (!existsSync(textsPath)) return;
	const raw = readFileSync(textsPath, "utf8");
	const texts = JSON.parse(raw) as Record<string, Record<string, string | null>>;
	for (const [repo, baseline] of Object.entries(state.baselines)) {
		baseline.baseTexts = { ...baseline.baseTexts, ...texts[repo] };
	}
	loadedTextsRaw.set(state, raw);
}

export function loadConversationState(conversationId: string, withTexts = false): ConversationState {
	const path = stateFilePath(conversationId);
	if (!existsSync(path)) return emptyState(conversationId);
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ConversationState>;
		if (raw.version !== 2) return emptyState(conversationId);
		const base = emptyState(conversationId);
		const state: ConversationState = {
			...base,
			...raw,
			baselines: raw.baselines ?? base.baselines,
			sourceWrites: raw.sourceWrites ?? base.sourceWrites,
			skillsRead: Array.isArray(raw.skillsRead) ? raw.skillsRead : base.skillsRead,
			repeat: raw.repeat ?? base.repeat,
			failures: raw.failures ?? base.failures,
			pendingFeedback: Array.isArray(raw.pendingFeedback) ? raw.pendingFeedback : base.pendingFeedback,
			stopState: raw.stopState ?? base.stopState,
		};
		if (withTexts) hydrateConversationTexts(state);
		return state;
	} catch (error) {
		logHookError("state", `replaced unreadable ${path} with fresh state (${error instanceof Error ? error.message : String(error)})`);
		return emptyState(conversationId);
	}
}

function writeAtomic(path: string, content: string): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, path);
}

function tryMtimeMs(path: string): number | undefined {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return undefined;
	}
}

function tryRemove(path: string): boolean {
	if (!existsSync(path)) return false;
	try {
		rmSync(path, { force: true });
		return true;
	} catch {
		return false;
	}
}

function isClosedStateFile(path: string): boolean {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { closed?: unknown };
		return parsed.closed !== false;
	} catch {
		return true;
	}
}

export function pruneOldStateFiles(dir = STATE_DIR, now = Date.now()): number {
	if (!existsSync(dir)) return 0;
	const stamp = join(dir, PRUNE_STAMP);
	const lastPrune = tryMtimeMs(stamp);
	if (lastPrune !== undefined && now - lastPrune < PRUNE_INTERVAL_MS) return 0;
	try {
		writeFileSync(stamp, String(now));
	} catch {
		return 0;
	}
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of entries) {
		if (!name.endsWith(".json") || name.endsWith(".texts.json")) continue;
		const full = join(dir, name);
		const mtime = tryMtimeMs(full);
		if (mtime === undefined || now - mtime <= SESSION_TTL_MS) continue;
		if (!isClosedStateFile(full)) continue;
		const id = name.slice(0, -".json".length);
		if (tryRemove(full)) removed += 1;
		if (tryRemove(join(dir, `${id}.texts.json`))) removed += 1;
		if (tryRemove(join(dir, `${id}.json.lock`))) removed += 1;
	}
	for (const name of entries) {
		let id: string | undefined;
		if (name.endsWith(".texts.json")) id = name.slice(0, -".texts.json".length);
		else if (name.endsWith(".json.lock")) id = name.slice(0, -".json.lock".length);
		if (!id) continue;
		const full = join(dir, name);
		const mtime = tryMtimeMs(full);
		if (mtime === undefined || now - mtime <= SESSION_TTL_MS) continue;
		if (existsSync(join(dir, `${id}.json`))) continue;
		if (tryRemove(full)) removed += 1;
	}
	return removed;
}

export function saveConversationState(state: ConversationState, withTexts = false): void {
	mkdirSync(STATE_DIR, { recursive: true });
	const entries = Object.entries(state.baselines);
	if (withTexts || entries.some(([, baseline]) => Object.keys(baseline.baseTexts).length > 0)) {
		const nonEmpty = entries.filter(([, baseline]) => Object.keys(baseline.baseTexts).length > 0);
		const file = textsFilePath(state.conversationId);
		if (nonEmpty.length === 0) {
			tryRemove(file);
			loadedTextsRaw.delete(state);
		} else {
			const serialized = JSON.stringify(Object.fromEntries(nonEmpty.map(([repo, baseline]) => [repo, baseline.baseTexts])));
			if (serialized !== loadedTextsRaw.get(state)) {
				writeAtomic(file, serialized);
				loadedTextsRaw.set(state, serialized);
			}
		}
	}
	const slimBaselines = Object.fromEntries(entries.map(([repo, baseline]) => [repo, { ...baseline, baseTexts: {} }]));
	writeAtomic(stateFilePath(state.conversationId), JSON.stringify({ ...state, baselines: slimBaselines }));
}

export function queueFeedback(state: ConversationState, message: string): void {
	if (!message.trim()) return;
	if (!state.pendingFeedback.includes(message)) {
		state.pendingFeedback = [...state.pendingFeedback, message].slice(-MAX_PENDING);
	}
}

export function addSkillRead(state: ConversationState, id: string): void {
	if (id && !state.skillsRead.includes(id)) state.skillsRead.push(id);
}
