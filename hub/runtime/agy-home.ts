// The gemini folders an agy process runs on (agy.ts): the owner's own ~/.gemini, or a folder in a lane's dotz folder for a process
// that loads the coding harness, which holds dotz's deny plugin and the payload as an agy plugin built here.
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DATA_DIR, writeAtomic } from "../config.ts";
import { codingHarnessFiles, harnessInstructions } from "../done-gate.ts";
import type { SpawnOpts } from "./types.ts";

type Json = Record<string, any>;

export const ownerGeminiDir = (): string => join(homedir(), ".gemini");

export const HARNESS_PLUGIN = "harness-foundation";
const sq = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;
const HOOK_COMMAND = /^bun \.\/(hooks\/[\w-]+\.ts)$/;
// omp tool names in an agent's `tools:` -> agy's; an agent without `tools:` gets every tool (agy would give it a read-only default set).
const AGENT_TOOLS: Record<string, string[]> = { read: ["read_file"], grep: ["read_file"], glob: ["read_file"], find: ["read_file"], edit: ["edit_file"], write: ["write_file"], bash: ["run_command", "manage_task"], fetch: ["search_web"], web_search: ["search_web"] };
const ALL_TOOLS = ["read_file", "edit_file", "write_file", "run_command", "manage_task", "search_web"];

/** An omp agent file as an agy subagent: name, description and the mapped tools; omp's `model` has no counterpart. */
export function agyAgent(text: string): string {
	const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
	const field = (k: string) => front?.[1].match(new RegExp(`^${k}:\\s*(.*)$`, "m"))?.[1].trim();
	const tools = field("tools");
	const mapped = tools ? [...new Set(tools.split(",").flatMap(t => AGENT_TOOLS[t.trim()] ?? []))] : ALL_TOOLS;
	const head = [`name: ${field("name")}`, `description: ${field("description")}`, "subagent: true", "mainAgent: false", `tools: [${mapped.join(", ")}]`];
	return `---\n${head.join("\n")}\n---\n${front ? text.slice(front[0].length) : text}`;
}

// The payload's skills are hidden from the model's skill list (disable-model-invocation) and its rules name them as omp's skill:// URLs.
const skillPaths = (skills: string): string => `\nSkill references written as \`skill://<name>\` are the file \`${skills}/<name>/SKILL.md\`, and \`skill://<name>/<path>\` is \`${skills}/<name>/<path>\`: read them there.\n`;

/**
 * The payload as an agy plugin at `dir` (rewritten whole: one process per lane folder, and it is not running): the adapter's manifest, its hooks
 * run by dotz's bun from the payload itself with PLUGIN_ROOT, PLUGIN_DATA and HARNESS_AGENT_HOME inside `geminiDir` (the adapter would fall back
 * to ~/.gemini), the standing instructions as rules/AGENTS.md (always on), the skills folder linked, and each agent as an agy subagent.
 */
export function installHarnessPlugin(payload: string, geminiDir: string, dir = join(geminiDir, "config", "plugins", HARNESS_PLUGIN)): void {
	const h = codingHarnessFiles(payload);
	if (!h?.agyPlugin) throw new Error(`the coding harness ${payload} is not an absolute folder holding an agy plugin (adapters/agy/plugin.json, adapters/agy/hooks.json) and the gate bootstrap`);
	const data = join(geminiDir, "antigravity-cli", "plugin_data", HARNESS_PLUGIN);
	const env = `PLUGIN_ROOT=${sq(dir)} PLUGIN_DATA=${sq(data)} HARNESS_AGENT_HOME=${sq(data)}`;
	const command = (c: string): string => {
		const script = HOOK_COMMAND.exec(c)?.[1];
		if (!script) throw new Error(`the coding harness's agy hook command "${c}" is not \`bun ./hooks/<name>.ts\``);
		return `${env} exec ${sq(process.execPath)} ${sq(join(h.agyPlugin!, script))}`;
	};
	const hooks: Record<string, Json[]> = Object.values(JSON.parse(readFileSync(join(h.agyPlugin, "hooks.json"), "utf8")) as Record<string, Record<string, Json[]>>)[0] ?? {};
	const rewritten = Object.fromEntries(Object.entries(hooks).map(([event, list]) => [event, list.map(e => (Array.isArray(e.hooks) ? { ...e, hooks: e.hooks.map((k: Json) => ({ ...k, command: command(k.command) })) } : { ...e, command: command(e.command) }))]));
	const manifest = { ...JSON.parse(readFileSync(join(h.agyPlugin, "plugin.json"), "utf8")), name: HARNESS_PLUGIN };
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(join(dir, "rules"), { recursive: true });
	writeAtomic(join(dir, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	writeAtomic(join(dir, "hooks.json"), `${JSON.stringify({ [HARNESS_PLUGIN]: rewritten }, null, 2)}\n`);
	writeAtomic(join(dir, "rules", "AGENTS.md"), harnessInstructions(payload) + (h.skills ? skillPaths(h.skills) : ""));
	if (h.skills) symlinkSync(h.skills, join(dir, "skills"));
	if (h.agents) {
		mkdirSync(join(dir, "agents"));
		for (const f of readdirSync(h.agents).filter(f => f.endsWith(".md"))) writeAtomic(join(dir, "agents", f), agyAgent(readFileSync(join(h.agents, f), "utf8")));
	}
}

export const BORN_IN = /^(\/.+)\/antigravity-cli\/brain\/[0-9a-f-]{36}\/\.system_generated\/logs\/transcript\.jsonl$/;

/** The gemini folder a process runs on: the one its resumed conversation was born in, else a folder of the lane's own for a coding harness, else undefined (agy's default, ~/.gemini). */
export function geminiDirOf(o: Pick<SpawnOpts, "resume" | "codingHarness" | "lane" | "env">): string | undefined {
	const born = o.resume ? BORN_IN.exec(o.resume)?.[1] : undefined;
	if (born) return born === ownerGeminiDir() ? undefined : born;
	if (o.resume || !o.codingHarness) return undefined;
	return join(o.lane?.dir ?? join(o.env.DOTZ_DIR ?? DATA_DIR, "runtime"), "agy");
}
