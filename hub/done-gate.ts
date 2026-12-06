import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { BOOTSTRAP_LIMIT_MS, CODING_HARNESS_ENV, excludeGenerated, type HarnessGate, harnessFiles } from "../extension/harness-gate.ts";
import { withoutApiKeys } from "./apikey-policy.ts";
import { codingHarnessDir } from "./dotz-core-install.ts";
import { cfg, DATA_DIR, lanesGateRules, lanesHarnessGate, lanesSkillPacks, log, writeAtomic, type SkillPackSpec } from "./config.ts";
import { runLimited, type Ran } from "./run-limited.ts";
import { NICE } from "./runtime/agent-proc.ts";
import type { RuntimeCaps, SendMode } from "./runtime/types.ts";
import { hasSkills, materializeSkillPacks, resolveHarnessHome } from "./skill-packs.ts";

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
	coreDir: string;
	fingerprint?: string;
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
export function codingHarnessFiles(dir: string, coreDir = resolveHarnessHome(dir)): CodingHarness | undefined {
	if (!isAbsolute(dir) || !harnessFiles(dir)) return undefined;
	const gate = harnessFiles(coreDir);
	if (!gate) return undefined;
	const skillsDir = join(dir, "skills");
	return {
		...gate,
		dir,
		coreDir,
		extensions: CODING_EXTENSIONS.map(n => join(coreDir, "extensions", `${n}.ts`)).filter(existsSync),
		skills: hasSkills(skillsDir) ? skillsDir : undefined,
		rules: existing(join(dir, "rules")),
		agents: existing(join(dir, "agents")),
		context: existing(join(dir, "AGENTS.md")),
		plugin: existsSync(join(dir, ".claude-plugin", "plugin.json")) && existsSync(join(dir, "adapters", "claude", "hooks.json")) ? dir : undefined,
		agyPlugin: existsSync(join(dir, "adapters", "agy", "plugin.json")) && existsSync(join(dir, "adapters", "agy", "hooks.json")) ? join(dir, "adapters", "agy") : undefined,
	};
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

function hasAlwaysApply(content: string): boolean {
	const m = FRONTMATTER.exec(content);
	if (!m) return false;
	try {
		const parsed = Bun.YAML.parse(m[1]!) as { alwaysApply?: unknown } | null;
		if (parsed && typeof parsed === "object" && "alwaysApply" in parsed) return parsed.alwaysApply === true;
	} catch {
		// fall back to regex check when frontmatter YAML has non-standard syntax
	}
	return /^alwaysApply:\s*true\s*$/m.test(m[1]!);
}

// The payload's skills are hidden from the model's skill tool (disable-model-invocation) and its rules name them as omp's skill:// URLs.
const skillPaths = (skills: string): string => `\nSkill references written as \`skill://<name>\` are the file \`${skills}/<name>/SKILL.md\`, and \`skill://<name>/<path>\` is \`${skills}/<name>/<path>\`: read them there with your file-reading tool, not a skill tool.\n`;

/** The payload's standing instructions for a runtime that reads neither its AGENTS.md nor an omp rule file (Claude Code, agy): AGENTS.md, rules/harness-rules.md, and any additional rules/*.md with `alwaysApply: true` in sorted order, without frontmatter, as one text, then where its skill:// references are on disk when skills exist. */
export function harnessInstructions(payload: string): string {
	const text: string[] = [];
	const pushFile = (file: string) => {
		if (!existsSync(file)) return;
		const body = readFileSync(file, "utf8").replace(FRONTMATTER, "").trim();
		if (body) text.push(body);
	};
	pushFile(join(payload, "AGENTS.md"));
	pushFile(join(payload, "rules", "harness-rules.md"));
	const rulesDir = join(payload, "rules");
	if (existsSync(rulesDir)) {
		const extra = readdirSync(rulesDir)
			.filter(f => f.endsWith(".md") && f !== "harness-rules.md")
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		for (const f of extra) {
			const raw = readFileSync(join(rulesDir, f), "utf8");
			if (!hasAlwaysApply(raw)) continue;
			const body = raw.replace(FRONTMATTER, "").trim();
			if (body) text.push(body);
		}
	}
	const skills = join(payload, "skills");
	return `${text.join("\n\n")}\n${hasSkills(skills) ? skillPaths(skills) : ""}`;
}

/** `path` with the folder of dotz's own bun first: the payload's hooks and the checks its gate runs need a bun. */
export const withBunOnPath = (path: string | undefined): string => [dirname(process.execPath), path].filter(Boolean).join(delimiter);

const HARNESS_HOME_ENV = "HARNESS_AGENT_HOME";

const harnessHomeEnv = (dir: string): Record<string, string> => ({ [HARNESS_HOME_ENV]: dir });

/** Optional done-gate rule toggles from `lanes.gate_rules` in config.json; off (omitted) by default. */
export function gateRulesEnv(rules = lanesGateRules()): Record<string, string> {
	return {
		...(rules?.no_comments === true ? { DONE_GATE_NO_COMMENTS: "1" } : {}),
		...(rules?.strict_forms === true ? { DONE_GATE_STRICT_FORMS: "1" } : {}),
		...(rules?.mistakes === true ? { DONE_GATE_MISTAKES: "1" } : {}),
	};
}

/** The environment of a process that loads the payload at `dir`: its persistent state lives under `homeDir` (resolved to `<coreDir>` when `dir` is a compiled pack), dotz's own guard copies stand down for the payload's (CODING_HARNESS_ENV), and any enabled `lanes.gate_rules` toggles are forwarded. */
export function codingHarnessEnv(dir: string, homeDir = resolveHarnessHome(dir)): Record<string, string> {
	return { ...harnessHomeEnv(homeDir), [CODING_HARNESS_ENV]: dir, ...gateRulesEnv() };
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

/** The installed coding harness payload a coding lane loads (hub/lanerun.ts passes it as `SpawnOpts.codingHarness`), materialized with any active `lanes.skill_packs` and repo-local skill overlays when it holds what a runtime that loads it as `kind` needs; undefined when `lanes.harness_gate` is false or dotz has no finished install of it. The owner's own agent folders are never consulted. */
export function harnessGate(kind: NonNullable<RuntimeCaps["doneGate"]> = "extensions", worktree?: string, packs?: readonly SkillPackSpec[]): (CodingHarness & { fingerprint: string }) | undefined {
	if (!lanesHarnessGate()) return undefined;
	const coreDir = codingHarnessDir(DATA_DIR);
	const corePayload = coreDir ? codingHarnessFiles(coreDir) : undefined;
	if (!coreDir || !corePayload || !(kind === "extensions" || (kind === "plugin" ? corePayload.plugin : corePayload.agyPlugin))) {
		noteMissing();
		return undefined;
	}
	const materialized = materializeSkillPacks({
		coreDir,
		dataDir: DATA_DIR,
		skillPacks: packs ?? lanesSkillPacks(),
		gateRules: lanesGateRules(),
		worktree,
		warn: log,
	});
	const payload = materialized.dir === coreDir ? corePayload : codingHarnessFiles(materialized.dir, coreDir);
	if (payload && (kind === "extensions" || (kind === "plugin" ? payload.plugin : payload.agyPlugin))) {
		return { ...payload, coreDir, fingerprint: materialized.fingerprint };
	}
	noteMissing();
	return undefined;
}

// The script's own words, on one log line.
const said = (r: Ran): string => ` (${[r.stdout, r.stderr].join("\n").trim().replace(/\s*\n\s*/g, " | ").slice(0, 300) || "no output"})`;

const GENERATED_EXCLUDES = ["/.omp/gate.json", "/.omp/lint/"];

// Resolves the git common dir and base repo for a worktree from `.git` metadata alone (no `git` subprocess).
function worktreeGitInfo(worktree: string): { commonDir?: string; baseRepo?: string } {
	const dotGit = join(worktree, ".git");
	const st = statSync(dotGit, { throwIfNoEntry: false });
	if (!st) return {};
	if (st.isDirectory()) return { commonDir: dotGit };
	if (!st.isFile()) return {};
	try {
		const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
		if (!m) return {};
		const gitDir = resolve(worktree, m[1]!.trim());
		const commonFile = join(gitDir, "commondir");
		const commonDir = existsSync(commonFile) ? resolve(gitDir, readFileSync(commonFile, "utf8").trim()) : gitDir;
		const baseRepo = basename(commonDir) === ".git" ? dirname(commonDir) : undefined;
		return { commonDir, baseRepo };
	} catch {
		// unreadable worktree .git metadata falls back to standard git exclusion/bootstrap
		return {};
	}
}

// Fast-path skip for excludeGenerated when info/exclude already lists both generated .omp entries (zero git spawns).
function ensureGeneratedExcluded(worktree: string, commonDir?: string): void {
	const dir = commonDir ?? worktreeGitInfo(worktree).commonDir;
	if (dir) {
		const excludeFile = join(dir, "info", "exclude");
		try {
			const lines = new Set(readFileSync(excludeFile, "utf8").split("\n").map(l => l.trim()));
			if (GENERATED_EXCLUDES.every(line => lines.has(line))) return;
		} catch {
			// missing or unreadable exclude file falls through to excludeGenerated
		}
	}
	excludeGenerated(worktree);
}

// Reuses a valid `.omp/gate.json` (and optional `.omp/lint`) from the worktree's base repo so a fresh worktree skips running bootstrap.ts.
function reuseBaseGate(lane: string, worktree: string, repoHint?: string): boolean {
	const { commonDir, baseRepo } = worktreeGitInfo(worktree);
	const candidate = repoHint || baseRepo;
	if (!candidate || resolve(candidate) === resolve(worktree)) return false;
	const baseGate = join(candidate, ".omp", "gate.json");
	if (!existsSync(baseGate)) return false;
	let raw: string;
	try {
		raw = readFileSync(baseGate, "utf8");
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
	} catch {
		// invalid or unreadable base gate.json falls back to running bootstrap.ts
		return false;
	}
	try {
		ensureGeneratedExcluded(worktree, commonDir);
		const destDir = join(worktree, ".omp");
		mkdirSync(destDir, { recursive: true });
		writeAtomic(join(destDir, "gate.json"), raw);
		const baseLint = join(candidate, ".omp", "lint");
		const destLint = join(destDir, "lint");
		if (statSync(baseLint, { throwIfNoEntry: false })?.isDirectory() && !existsSync(destLint)) {
			cpSync(baseLint, destLint, { recursive: true });
		}
		log(`lane ${lane}: reused .omp/gate.json from ${candidate}`);
		return true;
	} catch (e) {
		log(`lane ${lane}: could not reuse .omp/gate.json from ${candidate}: ${(e as Error).message}`);
		return false;
	}
}

// Never throws: the lane starts whatever the bootstrap did.
async function bootstrap(gate: CodingHarness, lane: string, worktree: string): Promise<void> {
	const started = Date.now();
	try {
		ensureGeneratedExcluded(worktree);
		const r = await runLimited([...NICE, process.execPath, gate.bootstrap, worktree], BOOTSTRAP_LIMIT_MS, { cwd: worktree, env: withoutApiKeys({ ...withoutPayloadEnv(process.env), ...harnessHomeEnv(gate.coreDir) }) });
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
 * For a lane's fresh session (not a resume) in a worktree that has no `.omp/gate.json`: reuses a valid `.omp/gate.json` from its base
 * repo when one exists, otherwise starts the harness's bootstrap there at once while the process starts up and holds back every message to
 * `proc` until it is done (or killed at BOOTSTRAP_LIMIT_MS), in the order they were sent, so the first prompt starts a turn that finds the
 * gate file in place. Any other lane (no worktree, a gate file already there) gets `proc` untouched.
 */
export function gateBootstrap<P extends { send(text: string, mode: SendMode): void }>(proc: P, gate: CodingHarness, lane: { name: string; worktree?: { path: string; repo?: string } }): P {
	const worktree = lane.worktree?.path;
	if (!worktree || !existsSync(worktree) || existsSync(join(worktree, ".omp", "gate.json"))) return proc;
	if (reuseBaseGate(lane.name, worktree, lane.worktree?.repo)) return proc;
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
