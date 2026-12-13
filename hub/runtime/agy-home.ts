// The gemini folders an agy process runs on (agy.ts): the owner's own ~/.gemini, or a folder in a lane's dotz folder for a process
// that loads the coding harness, which holds dotz's deny plugin and the payload as an agy plugin built here.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { DATA_DIR, writeAtomic } from "../config.ts";
import { codingHarnessFiles, harnessInstructions } from "../done-gate.ts";
import { liveAgyPluginRefusal } from "../live-guard.ts";
import type { SpawnOpts } from "./types.ts";

type Json = Record<string, any>;

export const ownerGeminiDir = (): string => join(homedir(), ".gemini");

export const OAUTH_TOKEN_FILE = join("antigravity-cli", "antigravity-oauth-token");

export function fileLoginBlocked(geminiDir = process.env.AGY_GEMINI_DIR ?? ownerGeminiDir()): string | undefined {
	const file = join(geminiDir, OAUTH_TOKEN_FILE);
	return existsSync(file)
		? `agy keeps its login in ${file}, not in the system keyring, so a coding harness folder of dotz's has none; sign in with the system keyring and remove that file to enable the coding harness`
		: undefined;
}

export const HARNESS_PLUGIN = "dotz-core";
export const LEGACY_HARNESS_PLUGIN = "harness-foundation";
const sq = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;
const HOOK_COMMAND = /^bun \.\/(hooks\/[\w-]+\.ts)$/;
// omp tool names in an agent's `tools:` -> agy's; an agent without `tools:` gets every tool (agy would give it a read-only default set).
// why(vendor): agy 1.5.22 has no search or listing tool of its own (no grep_search, find_by_name or list_dir; read_file refuses a folder), only run_command, so omp's search tools map to read_file.
const AGENT_TOOLS: Record<string, string[]> = { read: ["read_file"], grep: ["read_file"], glob: ["read_file"], find: ["read_file"], edit: ["edit_file"], write: ["write_file"], bash: ["run_command", "manage_task"], fetch: ["search_web"], web_search: ["search_web"] };
const ALL_TOOLS = ["read_file", "edit_file", "write_file", "run_command", "manage_task", "search_web"];

/** An omp agent file as an agy subagent: name, description and the mapped tools; omp's `model` has no counterpart. */
export function agyAgent(text: string): string {
	const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
	const field = (k: string) => front?.[1].match(new RegExp(`^${k}:\\s*(.*)$`, "m"))?.[1].trim();
	const tools = field("tools");
	const mapped = tools ? [...new Set(tools.split(",").flatMap(t => AGENT_TOOLS[t.trim()] ?? []))] : ALL_TOOLS;
	const isQuoted = (v: string): boolean => {
		if (!/^"(?:[^"\\]|\\.)*"$/.test(v) && !/^'(?:[^']|'')*'$/.test(v)) return false;
		try {
			return typeof (Bun.YAML.parse(`v: ${v}`) as { v?: unknown })?.v === "string";
		} catch {
			return false;
		}
	};
	const scalar = (v = "") => (isQuoted(v) || !/:(?:\s|$)|\s#|^[-?:,[\]{}#&*!|>'"%@`]/.test(v) ? v : JSON.stringify(v));
	const head = [`name: ${scalar(field("name"))}`, `description: ${scalar(field("description"))}`, "subagent: true", "mainAgent: false", `tools: [${mapped.join(", ")}]`];
	return `---\n${head.join("\n")}\n---\n${front ? text.slice(front[0].length) : text}`;
}

const HARNESS_FINGERPRINT_FILE = ".dotz-fingerprint";

/**
 * The payload as an agy plugin at `dir` (rewritten whole when inputs change; skipped when `.dotz-fingerprint` matches): the adapter's manifest, its hooks
 * run by dotz's bun from the payload itself with PLUGIN_ROOT, PLUGIN_DATA and HARNESS_AGENT_HOME inside `geminiDir` (the adapter would fall back
 * to ~/.gemini), the standing instructions as rules/AGENTS.md (always on), the skills folder linked, and each agent as an agy subagent.
 */
export function installHarnessPlugin(payload: string, geminiDir: string, dir = join(geminiDir, "config", "plugins", HARNESS_PLUGIN)): void {
	const refused = liveAgyPluginRefusal(dir);
	if (refused) throw new Error(refused);
	const h = codingHarnessFiles(payload);
	if (!h?.agyPlugin) throw new Error(`the coding harness ${payload} is not an absolute folder holding an agy plugin (adapters/agy/plugin.json, adapters/agy/hooks.json) and the gate bootstrap`);
	const data = join(geminiDir, "antigravity-cli", "plugin_data", HARNESS_PLUGIN);
	const env = `PLUGIN_ROOT=${sq(dir)} PLUGIN_DATA=${sq(data)} HARNESS_AGENT_HOME=${sq(data)}`;
	const adaptersLink = join(payload, "adapters");
	let agyHooksRoot = h.agyPlugin;
	try {
		if (lstatSync(adaptersLink).isSymbolicLink()) agyHooksRoot = join(resolve(payload, readlinkSync(adaptersLink)), "agy");
	} catch {
		// non-symlink adapters dir uses h.agyPlugin directly
	}
	const hooksRaw = readFileSync(join(h.agyPlugin, "hooks.json"), "utf8");
	const pluginRaw = readFileSync(join(h.agyPlugin, "plugin.json"), "utf8");
	const instructions = harnessInstructions(payload);
	const agentFiles = h.agents ? readdirSync(h.agents).filter(f => f.endsWith(".md")).sort() : [];
	const agentContents = h.agents ? agentFiles.map(f => [f, readFileSync(join(h.agents!, f), "utf8")] as const) : [];

	const fp = createHash("sha256");
	for (const part of [payload, geminiDir, dir, process.execPath, agyHooksRoot, h.skills ?? "", pluginRaw, hooksRaw, instructions]) {
		fp.update(part).update("\0");
	}
	for (const [f, content] of agentContents) fp.update(f).update("\0").update(content).update("\0");
	const fingerprint = `${fp.digest("hex")}\n`;

	const legacyDir = join(geminiDir, "config", "plugins", LEGACY_HARNESS_PLUGIN);
	if (legacyDir !== dir && existsSync(legacyDir) && !liveAgyPluginRefusal(legacyDir)) rmSync(legacyDir, { recursive: true, force: true });

	const fpFile = join(dir, HARNESS_FINGERPRINT_FILE);
	if (
		existsSync(fpFile) &&
		existsSync(join(dir, "plugin.json")) &&
		existsSync(join(dir, "hooks.json")) &&
		existsSync(join(dir, "rules", "AGENTS.md")) &&
		(!h.skills || existsSync(join(dir, "skills"))) &&
		readFileSync(fpFile, "utf8") === fingerprint
	) {
		return;
	}

	const command = (c: string): string => {
		const script = HOOK_COMMAND.exec(c)?.[1];
		if (!script) throw new Error(`the coding harness's agy hook command "${c}" is not \`bun ./hooks/<name>.ts\``);
		return `${env} exec ${sq(process.execPath)} ${sq(join(agyHooksRoot, script))}`;
	};
	const hooks: Record<string, unknown> = Object.values(JSON.parse(hooksRaw) as Record<string, Record<string, unknown>>)[0] ?? {};
	const rewritten = Object.fromEntries(Object.entries(hooks).map(([event, list]) => [event, !Array.isArray(list) ? list : list.map(e => (Array.isArray(e.hooks) ? { ...e, hooks: e.hooks.map((k: Json) => ({ ...k, command: command(k.command) })) } : { ...e, command: command(e.command) }))]));
	const manifest = { ...JSON.parse(pluginRaw), name: HARNESS_PLUGIN };
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(join(dir, "rules"), { recursive: true });
	writeAtomic(join(dir, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	writeAtomic(join(dir, "hooks.json"), `${JSON.stringify({ [HARNESS_PLUGIN]: rewritten }, null, 2)}\n`);
	writeAtomic(join(dir, "rules", "AGENTS.md"), instructions);
	if (h.skills) symlinkSync(h.skills, join(dir, "skills"));
	if (agentContents.length) {
		mkdirSync(join(dir, "agents"));
		for (const [f, content] of agentContents) writeAtomic(join(dir, "agents", f), agyAgent(content));
	}
	writeAtomic(fpFile, fingerprint);
}

/** Removes any plugin directory under `<geminiDir>/config/plugins/` outside `keep`, only inside a dotz-owned gemini folder. */
export function reconcilePlugins(geminiDir: string, keep: ReadonlySet<string>, dataDir = DATA_DIR): void {
	if (!dotzOwned(geminiDir, dataDir)) return;
	const pluginsRoot = join(geminiDir, "config", "plugins");
	if (!existsSync(pluginsRoot)) return;
	for (const name of readdirSync(pluginsRoot)) {
		if (keep.has(name)) continue;
		const entry = join(pluginsRoot, name);
		if (!liveAgyPluginRefusal(entry)) rmSync(entry, { recursive: true, force: true });
	}
}

export const BORN_IN = /^(\/.+)\/antigravity-cli\/brain\/[0-9a-f-]{36}\/\.system_generated\/logs\/transcript\.jsonl$/;

function realOr(path: string): string {
	const abs = resolve(path);
	try {
		return realpathSync(abs);
	} catch {
		const up = dirname(abs);
		return up === abs ? abs : join(realOr(up), basename(abs));
	}
}

/** `dir` is a gemini folder dotz makes (`<data>/lanes/<name>/agy` or `<data>/runtime/agy`, real paths): only such a folder is dotz's own to write plugins into or delete them from. */
export function dotzOwned(dir: string, dataDir: string): boolean {
	const rel = relative(realOr(dataDir), realOr(dir)).split(sep);
	return (rel.length === 3 && rel[0] === "lanes" && rel[1] !== ".." && rel[2] === "agy") || (rel.length === 2 && rel[0] === "runtime" && (rel[1] === "agy" || rel[1] === "agy-cw"));
}

/** The gemini folder a process runs on: the one its resumed conversation was born in when that is dotz's own (dotzOwned), else a folder of the lane's own for a fresh coding harness conversation, else undefined (agy's default, ~/.gemini, or whatever folder the owner's agy uses: left exactly as before). */
export function geminiDirOf(o: Pick<SpawnOpts, "resume" | "codingHarness" | "lane" | "env" | "crossWorker">): string | undefined {
	const dataDir = o.env.DOTZ_DIR ?? DATA_DIR;
	const born = o.resume ? BORN_IN.exec(o.resume)?.[1] : undefined;
	if (born) return dotzOwned(born, dataDir) ? born : undefined;
	if (o.resume) return undefined;
	if (o.crossWorker) return fileLoginBlocked() ? undefined : join(dataDir, "runtime", "agy-cw");
	if (!o.codingHarness) return undefined;
	return join(o.lane?.dir ?? join(dataDir, "runtime"), "agy");
}
