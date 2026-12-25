// Custom plugins: <DATA_DIR>/custom/plugins/*.ts|*.js (docs/custom-plugins.md), per-install code that is not part of the
// product. Loaded when a process starts (the hub, the agent extension, the Claude deny hook, the reply-drafts CLI) and reloaded before a hook
// runs when a plugin file was edited, added or removed (`refresh`); a plugin that fails to
// load, to start or inside a hook is logged and skipped, never fatal; one that does not load is also kept in
// <DATA_DIR>/plugin-failures.json for the doctor (hub/doctor-checks.ts plugins). Six hook points, nothing else: `start` (hub only),
// `claim` (Discord channels outside the bot's categories), `thread` (an owner message in a thread), `deny` (shell
// command guard), `reply` and `repliesWithFiles` (sending an approved mail reply with its files). With no plugin installed every call below returns at once. No config.ts import: the command guard
// loads this too.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Claim } from "./discord.ts";
import type { SentMail } from "../features/reply-drafts/lib/tone.ts";
import { withoutRuntimeWarnings } from "./tool-output.ts";

export type { Claim };

/** What the hub hands a plugin at start. */
export type PluginContext = {
	dataDir: string;
	log: (line: string) => void;
	postTo: (channelId: string, text: string) => Promise<void>;
	ack: (channelId: string, messageId: string) => void;
	/** Gives a dotz watch (hub/watch.ts); a watch of that name with the same command is kept, one with another command is replaced. */
	ensureWatch: (spec: Record<string, any>) => void;
	/** Owner approval of a watch that has `approval_minutes`. */
	approveWatch: (name: string) => void;
};
/**
 * An approved reply to a mail the plugin posted. `attachments` are the files staged for the draft, absolute paths on this computer.
 * `to` is one address or a comma list of them (the owner may keep several on the card); `cc` is the 참조 list the same way, absent or ""
 * when there is none; `all` is true when the owner picked 전체 답장, so a source that can differ between 답장 and 전체 답장 (a mail UI's own
 * 회신 / 모두 회신) should follow it. A plugin must send every address it is given, or return ok: false saying what it cannot send.
 */
export type MailReply = { source: string; id: string; /** the zele account the mail belongs to, when dotz could settle it */ account?: string; to: string; cc?: string; all?: boolean; subject?: string; body: string; attachments: { name: string; path: string; size: number }[] };
/** `sent: "no"` with `ok: false` says the plugin is sure nothing left its mailbox (the card ends failed, with `message` beside the reason); a failure without it may have gone out. */
export type MailReplyResult = { ok: boolean; message: string; sent?: "no" };
export type ThreadMessage = { thread: string; text: string };
/** `note` is appended to the orchestrator's inbox turn for this message; `parentName` replaces the parent's name there. */
export type ThreadReply = { parentName?: string; note?: string };

export type Plugin = {
	/** Defaults to the file name. */
	name?: string;
	/** Once, when the hub has started its watches; claim and thread hooks may run before it, so keep their state at module level. */
	start?(ctx: PluginContext): void;
	/** Owner messages in a channel the bot does not own: `raw` takes them as they are, `thread` makes the channel a thread of `parent`. */
	claim?(channelId: string): Claim | undefined;
	/** Owner message in a thread: side effects, a note for the orchestrator, a parent name. */
	thread?(message: ThreadMessage): ThreadReply | undefined;
	/** A shell command about to run (hub agents and Claude): a string blocks it and is the reason. */
	deny?(command: string, dataDir: string): string | undefined;
	/** Sends an approved mail reply (reply-drafts) for a mail source this plugin posts; `undefined` = not this plugin's source. */
	reply?(draft: MailReply): MailReplyResult | undefined | Promise<MailReplyResult | undefined>;
	/** True when `reply` sends `attachments` for this source. Without it the approval sheet says the files cannot go and asks once more. */
	repliesWithFiles?(source: string): boolean;
	/** True when `reply` sends this source through a zele account and cannot go without `account`: with several accounts and none settled the card holds the draft and `reply` is not called. */
	needsAccount?(source: string): boolean;
	/** The owner did `action` on a mail this plugin posted (hub/mail-sync.ts): do it in the real mailbox. true = done, false = refused; `undefined` = this plugin cannot (not its source, or no such action); a throw = failed. */
	mailAction?(a: MailActionRequest): boolean | undefined | Promise<boolean | undefined>;
	/** The actions `mailAction` can do for this source, e.g. ["read", "unread", "trash"]; without it dotz treats the source as read-only toward its mailbox. */
	mailActions?(source: string): string[] | undefined;
	/** The owner's own sent mail of this plugin's mailbox, newest first, at most `opts.limit`; `undefined` = none. Read-only; it feeds the examples of reply drafts for this plugin's source. */
	sentMail?(opts: { limit: number }): Promise<PluginSentMail | undefined> | PluginSentMail | undefined;
	/** The messages of this mail's thread in the real mailbox, oldest first, so dotz can see a reply sent outside it (hub/mail-reconcile.ts). Read-only; `undefined` = not this plugin's source; a throw = could not read it now. */
	mailThread?(mail: MailThreadRequest): Promise<MailThreadMessage[] | undefined> | MailThreadMessage[] | undefined;
};
/** The owner's sent folder of one source, newest first (`items` at most `limit`), for the reply examples (reply-drafts tone.ts sentPairs); `source` tags the pairs so only drafts of that source see them. */
export type PluginSentMail = { source: string; items: SentMail[] };
export type MailThreadRequest = { source: string; id: string; /** the account recorded on the mail, when there is one */ account?: string };
/** `from` is the sender (an address, or `Name <address>`), `date` ISO 8601 with a zone. */
export type MailThreadMessage = { from: string; date: string };
export type MailActionRequest = { source: string; id: string; action: "read" | "unread" | "archive" | "unarchive" | "trash" | "star" | "unstar" };

type Loaded = { name: string; plugin: Plugin; file: string };
let loaded: Loaded[] = [];
let pluginDir = "";
/** File name -> mtime of its last load attempt, loaded or failed, so an unchanged broken file is not retried on every hook. */
let seen = new Map<string, number>();
/** Files whose `start` threw: they stay out until the next loadPlugins, edited or not. */
let dropped = new Set<string>();
/** File name -> error of the files that are not running their current code: the import or the default export failed in the last load or reload. */
let failed = new Map<string, string>();
let failuresFile = "";
let note: (line: string) => void = () => undefined;
let didLoad = false;
const PLUGIN_FILES_TTL_MS = 2_000;
let pluginFilesCache: { dir: string; dirMtimeMs: number; at: number; files: Map<string, number> } | undefined;
export const pluginsLoaded = (): boolean => didLoad;
/** Where every loading process writes `failed`, so the doctor's night pass (its own process) can tell the owner which plugin is not loaded. */
export const pluginFailuresFile = (dataDir: string): string => join(dataDir, "plugin-failures.json");

function saveFailures(): void {
	const text = `${JSON.stringify(Object.fromEntries(failed), null, 2)}\n`;
	try {
		if (existsSync(failuresFile) ? readFileSync(failuresFile, "utf8") === text : !failed.size) return;
		writeFileSync(`${failuresFile}.tmp`, text);
		renameSync(`${failuresFile}.tmp`, failuresFile);
	} catch (error) {
		note(`plugin failures not saved: ${error}`);
	}
}

// *.test.ts and *.d.ts may sit next to a plugin (its own tests) and are not plugins.
const isPluginFile = (f: string) => /\.(ts|js)$/.test(f) && !/\.(test|d)\.(ts|js)$/.test(f) && !f.startsWith(".");

const DENY_CACHE_FILE = "plugin-deny-cache.json";
type DenyCacheEntry = { mtime: number; hasDeny: boolean };

function readDenyCache(file: string): Record<string, DenyCacheEntry> {
	if (!existsSync(file)) return {};
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const out: Record<string, DenyCacheEntry> = {};
		for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
			if (v && typeof v === "object" && typeof (v as DenyCacheEntry).mtime === "number" && typeof (v as DenyCacheEntry).hasDeny === "boolean") {
				out[k] = { mtime: (v as DenyCacheEntry).mtime, hasDeny: (v as DenyCacheEntry).hasDeny };
			}
		}
		return out;
	} catch (error) {
		note(`plugin deny cache unreadable: ${error}`);
		return {};
	}
}

function writeDenyCache(file: string, cache: Record<string, DenyCacheEntry>): void {
	const text = `${JSON.stringify(cache)}\n`;
	try {
		if (existsSync(file) && readFileSync(file, "utf8") === text) return;
		mkdirSync(dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, text);
		renameSync(tmp, file);
	} catch (error) {
		note(`plugin deny cache not saved: ${error}`);
	}
}

export async function loadDenyPlugins(dataDir: string, log: (line: string) => void = () => undefined): Promise<void> {
	note = log;
	loaded = [];
	didLoad = true;
	pluginDir = join(dataDir, "custom", "plugins");
	seen = new Map();
	dropped = new Set();
	failed = new Map();
	failuresFile = pluginFailuresFile(dataDir);
	const files = pluginFiles();
	if (!files.size) {
		saveFailures();
		return;
	}
	const cacheFile = join(dataDir, "state", DENY_CACHE_FILE);
	const prevCache = readDenyCache(cacheFile);
	const nextCache: Record<string, DenyCacheEntry> = {};
	for (const [file, mtime] of files) {
		seen.set(file, mtime);
		const cached = prevCache[file];
		if (cached && cached.mtime === mtime && !cached.hasDeny) {
			nextCache[file] = cached;
			continue;
		}
		try {
			const entry = asLoaded((await import(pathToFileURL(join(pluginDir, file)).href)).default, file);
			const hasDeny = typeof entry.plugin.deny === "function";
			nextCache[file] = { mtime, hasDeny };
			if (hasDeny) loaded.push(entry);
		} catch (error) {
			log(`plugin ${file} not loaded: ${error}`);
			failed.set(file, String(error));
		}
	}
	saveFailures();
	writeDenyCache(cacheFile, nextCache);
	if (loaded.length) log(`plugins: ${loaded.map(l => l.name).join(", ")}`);
}

/** Replaces the loaded set with the plugins in <dataDir>/custom/plugins. */
export async function loadPlugins(dataDir: string, log: (line: string) => void = () => undefined): Promise<void> {
	note = log;
	loaded = [];
	didLoad = true;
	pluginDir = join(dataDir, "custom", "plugins");
	seen = new Map();
	dropped = new Set();
	failed = new Map();
	failuresFile = pluginFailuresFile(dataDir);
	pluginFilesCache = undefined;
	const files = pluginFiles();
	for (const [file, mtime] of files) {
		seen.set(file, mtime);
		try {
			loaded.push(asLoaded((await import(pathToFileURL(join(pluginDir, file)).href)).default, file));
		} catch (error) {
			log(`plugin ${file} not loaded: ${error}`);
			failed.set(file, String(error));
		}
	}
	saveFailures();
	if (loaded.length) log(`plugins: ${loaded.map(l => l.name).join(", ")}`);
}

function pluginFiles(): Map<string, number> {
	let dirMtimeMs: number;
	try {
		dirMtimeMs = statSync(pluginDir).mtimeMs;
	} catch {
		pluginFilesCache = undefined;
		return new Map();
	}
	const now = Date.now();
	if (pluginFilesCache && pluginFilesCache.dir === pluginDir && pluginFilesCache.dirMtimeMs === dirMtimeMs && now - pluginFilesCache.at < PLUGIN_FILES_TTL_MS) {
		if (pluginFilesCache.files.size === 0) return pluginFilesCache.files;
		let allSame = true;
		const updated = new Map<string, number>();
		for (const [name, prevMtime] of pluginFilesCache.files) {
			try {
				const m = statSync(join(pluginDir, name)).mtimeMs;
				updated.set(name, m);
				if (m !== prevMtime) allSame = false;
			} catch {
				allSame = false;
			}
		}
		if (allSame) return pluginFilesCache.files;
		pluginFilesCache = { dir: pluginDir, dirMtimeMs, at: now, files: updated };
		return updated;
	}
	const files = new Map<string, number>();
	let names: string[];
	try {
		names = readdirSync(pluginDir).filter(isPluginFile).sort();
	} catch {
		pluginFilesCache = undefined;
		return files;
	}
	for (const name of names) {
		try {
			files.set(name, statSync(join(pluginDir, name)).mtimeMs);
		} catch {
			continue;
		}
	}
	pluginFilesCache = { dir: pluginDir, dirMtimeMs, at: now, files };
	return files;
}

function asLoaded(plugin: unknown, file: string): Loaded {
	if (!plugin || typeof plugin !== "object") throw new Error("default export is not a plugin object");
	return { name: (plugin as Plugin).name ?? file.replace(/\.(ts|js)$/, ""), plugin: plugin as Plugin, file };
}

/**
 * Picks up plugin files edited, added or removed since they were loaded: one readdir and a stat per file, no file reads unless
 * something changed. The hooks are synchronous, so the new code comes in through require() with a `?v=<mtime>` query (Bun keeps
 * ESM modules cached by URL; the query makes a new module, the plugin's own imports stay cached). It is node:module's require, Bun's
 * own loader: inside senpi's extension host the bare `require` is the host's module graph, which resolves the query as part of the
 * file name (ENOENT) and caches modules by file name, so an edit would never come in there. A plugin with top-level await
 * cannot be required and, like any reload that throws, keeps its previous version, logged. `start` is not re-run for a reloaded
 * or added plugin: it is the hub's one-time setup (watches), so a reloaded plugin keeps module-level state from its new code only.
 */
const nativeRequire = createRequire(import.meta.url);

function refresh(): void {
	if (!pluginDir) return;
	const files = pluginFiles();
	if (files.size === seen.size && [...files].every(([file, mtime]) => seen.get(file) === mtime)) return;
	let next = loaded.filter(l => files.has(l.file));
	for (const l of loaded) if (!files.has(l.file)) note(`plugin ${l.name} removed`);
	for (const file of seen.keys()) if (!files.has(file)) seen.delete(file);
	for (const file of failed.keys()) if (!files.has(file)) failed.delete(file);
	for (const [file, mtime] of files) {
		if (seen.get(file) === mtime || dropped.has(file)) continue;
		seen.set(file, mtime);
		try {
			const fresh = asLoaded(nativeRequire(`${join(pluginDir, file)}?v=${mtime}`).default, file);
			next = next.filter(l => l.file !== file).concat(fresh);
			failed.delete(file);
			note(`plugin ${fresh.name} reloaded`);
		} catch (error) {
			note(`plugin ${file} not reloaded${next.some(l => l.file === file) ? ", keeping the previous version" : ""}: ${error}`);
			failed.set(file, String(error));
		}
	}
	saveFailures();
	loaded = next.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

function each<T>(hook: string, call: (l: Loaded) => T | undefined): { name: string; value: T } | undefined {
	refresh();
	for (const l of loaded) {
		try {
			const value = call(l);
			if (value !== undefined) return { name: l.name, value };
		} catch (error) {
			note(`plugin ${l.name}: ${hook} failed: ${error}`);
		}
	}
	return undefined;
}

/** Runs every plugin's `start`; one that throws is dropped for the rest of the run. */
export function startPlugins(ctx: PluginContext): void {
	loaded = loaded.filter(l => {
		try {
			l.plugin.start?.(ctx);
			return true;
		} catch (error) {
			note(`plugin ${l.name}: start failed, skipped: ${error}`);
			dropped.add(l.file);
			return false;
		}
	});
}

export const pluginClaim = (channelId: string): Claim | undefined => each("claim", l => l.plugin.claim?.(channelId))?.value;

export const pluginThread = (message: ThreadMessage): ThreadReply | undefined => each("thread", l => l.plugin.thread?.(message))?.value;

/** The block reason of the first plugin that denies the command, or undefined. */
export function pluginDeny(command: string, dataDir: string): string | undefined {
	const hit = each("deny", l => l.plugin.deny?.(command, dataDir) || undefined);
	return hit && `Blocked by dotz (custom plugin ${hit.name}): ${hit.value.replace(/\.?$/, ".")}`;
}

/** The first plugin that takes the reply sends it; a throw is a failed send. `undefined` = no plugin owns the source. */
export async function pluginReply(draft: MailReply): Promise<MailReplyResult | undefined> {
	refresh();
	for (const l of loaded) {
		try {
			const result = await l.plugin.reply?.(draft);
			if (result) return result;
		} catch (error) {
			note(`plugin ${l.name}: reply failed: ${error}`);
			return { ok: false, message: `플러그인 ${l.name}이(가) 보내지 못했어요: ${withoutRuntimeWarnings(String(error)).trim().slice(0, 160)}` };
		}
	}
	return undefined;
}

/** The first plugin that takes the action does it; a throw is a failure (rethrown to hub/mail-sync.ts). `undefined` = no plugin does it. */
export async function pluginMailAction(a: MailActionRequest): Promise<boolean | undefined> {
	refresh();
	for (const l of loaded) {
		try {
			const done = await l.plugin.mailAction?.(a);
			if (done !== undefined) return done;
		} catch (error) {
			note(`plugin ${l.name}: mailAction failed: ${error}`);
			throw error;
		}
	}
	return undefined;
}

/** The sent folders plugins hand over, each with the plugin's name. `limit` per plugin by name (0 skips it); a plugin that throws is logged and skipped. */
export async function pluginSentMail(limit: number | ((plugin: string) => number)): Promise<(PluginSentMail & { plugin: string })[]> {
	refresh();
	const out: (PluginSentMail & { plugin: string })[] = [];
	for (const l of loaded) {
		const n = typeof limit === "number" ? limit : limit(l.name);
		if (!l.plugin.sentMail || n <= 0) continue;
		try {
			const got = await l.plugin.sentMail({ limit: n });
			if (got) out.push({ plugin: l.name, ...got });
		} catch (error) {
			note(`plugin ${l.name}: sentMail failed: ${error}`);
		}
	}
	return out;
}

// One mail's thread: a mailbox that stops answering must not hold the reconcile round (one at a time) forever.
const MAIL_THREAD_MS = 15_000;

/** The first plugin that takes the source reads the thread; a throw or no answer in time is a failure (rethrown to hub/mail-reconcile.ts). `undefined` = no plugin reads it. */
export async function pluginMailThread(mail: MailThreadRequest): Promise<MailThreadMessage[] | undefined> {
	refresh();
	for (const l of loaded) {
		if (!l.plugin.mailThread) continue;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const late = new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`no answer in ${MAIL_THREAD_MS / 1000}s`)), MAIL_THREAD_MS);
			});
			const messages = await Promise.race([l.plugin.mailThread(mail), late]);
			if (messages) return messages;
		} catch (error) {
			note(`plugin ${l.name}: mailThread failed: ${error}`);
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}
	return undefined;
}

/** What the plugin of a source can do in its mailbox (the `can` of the mail card). */
export const pluginMailActions = (source: string): string[] => each("mailActions", l => l.plugin.mailActions?.(source))?.value ?? [];

export const pluginRepliesWithFiles = (source: string): boolean => each("repliesWithFiles", l => l.plugin.repliesWithFiles?.(source) || undefined) !== undefined;
/** Whether any loaded plugin can send a mail reply at all (pluginReply has someone to ask). */
export const pluginsReply = (): boolean => each("reply", l => (l.plugin.reply ? true : undefined)) !== undefined;
export const pluginNeedsAccount = (source: string): boolean => each("needsAccount", l => l.plugin.needsAccount?.(source) || undefined) !== undefined;
