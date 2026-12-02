import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { BOOTSTRAP_LIMIT_MS, CODING_HARNESS_ENV, excludeGenerated, type HarnessGate, harnessFiles } from "../extension/harness-gate.ts";
import { withoutApiKeys } from "./apikey-policy.ts";
import { codingHarnessDir } from "./coding-harness-install.ts";
import { cfg, DATA_DIR, lanesHarnessGate, log } from "./config.ts";
import { runLimited, type Ran } from "./run-limited.ts";
import { NICE } from "./runtime/agent-proc.ts";
import type { RuntimeCaps, SendMode } from "./runtime/types.ts";

/**
 * The extension files an omp process loads from a coding harness payload (a pinned copy of the owner's harness in a folder dotz
 * owns: extensions, skills, rules, agents, AGENTS.md), in load order. A payload is usable when its done-gate extension and gate
 * bootstrap exist. Not loaded from it, on purpose: session-restart (dotz restarts a session through the gateway, docs/omp-harness.md
 * section 4), model-tiers (it rewrites the owner's modelRoles; the hub picks a dotz session's model), peer-bus and loop-mode
 * (interactive sessions only; a dotz process runs `omp --mode rpc`). RULES.md is not read either: omp reads it only from its own
 * agent folder or a project's `.omp/`, so the payload ships it as a rule file with `alwaysApply: true`.
 */
export const CODING_EXTENSIONS = ["done-gate", "orchestrator-guard", "harness-tools"];

/** A usable payload: `extensions` are the files of CODING_EXTENSIONS that exist; `skills`, `rules`, `agents`, `context` (AGENTS.md), `plugin` (the payload folder, when it is a Claude Code plugin: its manifest and hook list) and `agyPlugin` (its agy adapter folder, when that holds an agy plugin manifest and hook list) are paths, present only when they exist. */
export type CodingHarness = HarnessGate & {
	dir: string;
	extensions: string[];
	skills?: string;
	rules?: string;
	agents?: string;
	context?: string;
	plugin?: string;
	agyPlugin?: string;
};

const existing = (path: string): string | undefined => (existsSync(path) ? path : undefined);

/** The payload at `dir`, or undefined when `dir` is not an absolute folder holding the gate's two files. */
export function codingHarnessFiles(dir: string): CodingHarness | undefined {
	if (!isAbsolute(dir)) return undefined;
	const gate = harnessFiles(dir);
	if (!gate) return undefined;
	return {
		...gate,
		dir,
		extensions: CODING_EXTENSIONS.map(n => join(dir, "extensions", `${n}.ts`)).filter(existsSync),
		skills: existing(join(dir, "skills")),
		rules: existing(join(dir, "rules")),
		agents: existing(join(dir, "agents")),
		context: existing(join(dir, "AGENTS.md")),
		plugin: existsSync(join(dir, ".claude-plugin", "plugin.json")) && existsSync(join(dir, "adapters", "claude", "hooks.json")) ? dir : undefined,
		agyPlugin: existsSync(join(dir, "adapters", "agy", "plugin.json")) && existsSync(join(dir, "adapters", "agy", "hooks.json")) ? join(dir, "adapters", "agy") : undefined,
	};
}

const HARNESS_TEXTS = ["AGENTS.md", "rules/harness-rules.md", "rules/routines.md"];
const FRONTMATTER = /^---\n[\s\S]*?\n---\n/;

// The payload's skills are hidden from the model's skill tool (disable-model-invocation) and its rules name them as omp's skill:// URLs.
const skillPaths = (skills: string): string => `\nSkill references written as \`skill://<name>\` are the file \`${skills}/<name>/SKILL.md\`, and \`skill://<name>/<path>\` is \`${skills}/<name>/<path>\`: read them there with your file-reading tool, not a skill tool.\n`;

/** The payload's standing instructions for a runtime that reads neither its AGENTS.md nor an omp rule file (Claude Code, agy): AGENTS.md and its two always-applied rules, without frontmatter, as one text, then where its skill:// references are on disk. */
export function harnessInstructions(payload: string): string {
	const text = HARNESS_TEXTS.map(f => join(payload, f)).filter(existsSync).map(f => readFileSync(f, "utf8").replace(FRONTMATTER, "").trim());
	const skills = join(payload, "skills");
	return `${text.join("\n\n")}\n${existsSync(skills) ? skillPaths(skills) : ""}`;
}

/** `path` with the folder of dotz's own bun first: the payload's hooks and the checks its gate runs need a bun. */
export const withBunOnPath = (path: string | undefined): string => [dirname(process.execPath), path].filter(Boolean).join(delimiter);

const HARNESS_HOME_ENV = "HARNESS_AGENT_HOME";

const harnessHomeEnv = (dir: string): Record<string, string> => ({ [HARNESS_HOME_ENV]: dir });

/** The environment of a process that loads the payload at `dir`: its state lives under `dir`, and dotz's own guard copies stand down for the payload's (CODING_HARNESS_ENV). */
export function codingHarnessEnv(dir: string): Record<string, string> {
	return { ...harnessHomeEnv(dir), [CODING_HARNESS_ENV]: dir };
}

/** `env` without the two variables that name a payload: what the gateway itself inherited never reaches a process, which gets them only from the hub's own decision for it (`codingHarnessEnv`). */
export function withoutPayloadEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const out = { ...env };
	delete out[HARNESS_HOME_ENV];
	delete out[CODING_HARNESS_ENV];
	return out;
}

let noted = false;

function noteMissing(): void {
	if (cfg.lanes?.harness_gate !== true || noted) return;
	noted = true;
	log(`lanes.harness_gate is true, but the coding harness dotz installs under ${DATA_DIR} at gateway start is not there, or its install did not finish (the "coding harness:" lines above say why; extensions/done-gate.ts and harness/gate/bootstrap.ts must be in it, for Claude Code lanes .claude-plugin/plugin.json and adapters/claude/hooks.json, and for agy lanes adapters/agy/plugin.json and adapters/agy/hooks.json): coding lanes start without it`);
}

/** The installed coding harness payload a coding lane loads (hub/lanerun.ts passes it as `SpawnOpts.codingHarness`), when it holds what a runtime that loads it as `kind` needs; undefined when `lanes.harness_gate` is false or dotz has no finished install of it. The owner's own agent folders are never consulted. */
export function harnessGate(kind: NonNullable<RuntimeCaps["doneGate"]> = "extensions"): CodingHarness | undefined {
	if (!lanesHarnessGate()) return undefined;
	const dir = codingHarnessDir(DATA_DIR);
	const payload = dir ? codingHarnessFiles(dir) : undefined;
	if (payload && (kind === "extensions" || (kind === "plugin" ? payload.plugin : payload.agyPlugin))) return payload;
	noteMissing();
	return undefined;
}

// The script's own words, on one log line.
const said = (r: Ran): string => ` (${[r.stdout, r.stderr].join("\n").trim().replace(/\s*\n\s*/g, " | ").slice(0, 300) || "no output"})`;

// Never throws: the lane starts whatever the bootstrap did.
async function bootstrap(gate: CodingHarness, lane: string, worktree: string): Promise<void> {
	const started = Date.now();
	try {
		excludeGenerated(worktree);
		const r = await runLimited([...NICE, process.execPath, gate.bootstrap, worktree], BOOTSTRAP_LIMIT_MS, { cwd: worktree, env: withoutApiKeys({ ...withoutPayloadEnv(process.env), ...harnessHomeEnv(gate.dir) }) });
		log(`lane ${lane}: harness bootstrap ${r.timedOut ? "timed out" : `exited ${r.code}`} after ${Math.round((Date.now() - started) / 1000)} s${said(r)}`);
	} catch (e) {
		log(`lane ${lane}: harness bootstrap not run: ${(e as Error).message}`);
	}
}

// One bootstrap at a time per worktree: a lane started again while the first still runs waits for that one.
const running = new Map<string, Promise<void>>();
function bootstrapOnce(gate: CodingHarness, lane: string, worktree: string): Promise<void> {
	let run = running.get(worktree);
	if (!run) {
		run = bootstrap(gate, lane, worktree).finally(() => running.delete(worktree));
		running.set(worktree, run);
	}
	return run;
}

/**
 * For a lane's fresh session (not a resume) in a worktree that has no `.omp/gate.json`: starts the harness's bootstrap there at once, while the
 * process starts up, and holds back every message to `proc` until it is done (or killed at BOOTSTRAP_LIMIT_MS), in the order they were sent, so
 * the first prompt starts a turn that finds the gate file in place. Any other lane (no worktree, a gate file already there) gets `proc` untouched.
 */
export function gateBootstrap<P extends { send(text: string, mode: SendMode): void }>(proc: P, gate: CodingHarness, lane: { name: string; worktree?: { path: string } }): P {
	const worktree = lane.worktree?.path;
	if (!worktree || !existsSync(worktree) || existsSync(join(worktree, ".omp", "gate.json"))) return proc;
	const send = proc.send.bind(proc);
	let held: [string, SendMode][] | undefined = [];
	proc.send = (text, mode) => (held ? void held.push([text, mode]) : send(text, mode));
	void bootstrapOnce(gate, lane.name, worktree).then(() => {
		const queued = held ?? [];
		held = undefined;
		for (const [text, mode] of queued) send(text, mode);
	});
	return proc;
}
