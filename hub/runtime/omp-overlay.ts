import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { apiKeyBan } from "../apikey-policy.ts";
import { chainAfter, DATA_DIR, fallbackChain, lanesMaxWorkers, log, parseSelector, selectorOf, workerIdleMin, writeAtomic } from "../config.ts";
import type { CodingHarness } from "../done-gate.ts";
import { keyedWorker } from "../fallback.ts";
import { ompAgentDir } from "../omp-dirs.ts";
import { lookupModel, workersOf } from "../lanegates.ts";
import { safeDir } from "../session-key.ts";
import { orchestratorKeepRecent } from "./omo-settings.ts";
import { heldModels, onModelsLoaded } from "../providers.ts";
import { workerRoutesOf } from "../worker-routes.ts";
import type { SpawnOpts } from "./types.ts";

type Chains = Array<[key: string, models: string[]]>;
type Workers = { task: string; lookup?: string; chains: Chains; limit?: number };

const WORKER_MAX_DEPTH = 2;
const LOOKUP_AGENTS = ["scout", "sonic"];
const CROSS_WORKER_DISABLED_AGENTS = ["task", "scout", "sonic", "explore", "reviewer", "security-reviewer", "quick_task", "plan"];
const TASK_SOFT_REQUEST_BUDGET = 200;
const TASK_MAX_RUNTIME_MS = 0;
const PINS = ["startup:\n  checkUpdate: false\n", "magicKeywords:\n  enabled: false\n", "github:\n  enabled: false\n", "async:\n  enabled: true\n  widgets: false\n", "secrets:\n  enabled: true\n"].join("");
const TASK_PINS = `  isolation:\n    enabled: true\n    apply: false\n    merge: patch\n  enableEffort: true\n  maxRuntimeMs: ${TASK_MAX_RUNTIME_MS}\n  softRequestBudget: ${TASK_SOFT_REQUEST_BUDGET}\n`;
const EFFORT_RANK = ["minimal", "low", "medium", "high", "xhigh", "max"];
const WORKER_EFFORT_CEILING = "high";

function maxEffortOf(w: Workers): string {
	const levels = [w.task, w.lookup].filter((s): s is string => s !== undefined).map(s => parseSelector(s).thinking);
	return levels.reduce((top, level) => (EFFORT_RANK.indexOf(level) > EFFORT_RANK.indexOf(top) ? level : top), WORKER_EFFORT_CEILING);
}

/** The home omp resolves user-level folders from: env HOME first. */
export const homeDir = (): string => process.env.HOME ?? homedir();

const agentDir = (): string => ompAgentDir(process.env, homeDir());

/** Every folder omp loads user-level `kind` files (rules, commands) from: its agent dir and the `agent`/`agents` providers' home dirs. */
export const userDirs = (kind: "rules" | "commands"): string[] => [join(agentDir(), kind), join(homeDir(), ".agent", kind), join(homeDir(), ".agents", kind)];

function ruleNames(dir: string): string[] {
	try {
		return readdirSync(dir).filter(f => /\.mdc?$/.test(f)).map(f => f.replace(/\.mdc?$/, ""));
	} catch {
		return [];
	}
}

const quoted = (items: string[], indent: string): string => items.map(i => `${indent}- ${JSON.stringify(i)}\n`).join("");

function userNames(cwd: string, kind: "rules" | "commands"): string[] {
	const ownOmp = new Set(ruleNames(join(cwd, ".omp", kind)));
	const ownAgents = new Set([".agent", ".agents"].flatMap(d => ruleNames(join(cwd, d, kind))));
	const [inAgentDir, ...inHome] = userDirs(kind);
	const fromAgentDir = ruleNames(inAgentDir!).filter(n => !ownOmp.has(n));
	const fromHome = inHome.flatMap(ruleNames).filter(n => !ownOmp.has(n) && !ownAgents.has(n));
	return [...new Set([...fromAgentDir, ...fromHome])];
}

const mcpServersIn = (dir: string): string[] =>
	["mcp.json", ".mcp.json"].flatMap(f => {
		try {
			return Object.keys(JSON.parse(readFileSync(join(dir, f), "utf8"))?.mcpServers ?? {});
		} catch {
			return [];
		}
	});

// why(vendor): omp@19.4.1 replaces a list across config layers (agent dir config.yml, then <cwd>/.omp/config.yml, then --config), so a list the
// overlay sets drops the repo's own entries unless it carries them.
function listIn(dir: string, path: string): string[] {
	for (const f of ["config.yml", "config.yaml"]) {
		try {
			const v = path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | null)?.[k], Bun.YAML.parse(readFileSync(join(dir, f), "utf8")));
			return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
		} catch {}
	}
	return [];
}
const repoList = (cwd: string, path: string): string[] => listIn(join(cwd, ".omp"), path);
const yamlList = (items: string[], indent: string): string => (items.length ? `\n${quoted([...new Set(items)], indent)}` : " []\n");

export const userMcpServers = (): string[] => mcpServersIn(agentDir());

function isolationYaml(cwd: string, coding?: CodingHarness): string {
	const payloadRules = new Set(coding?.rules ? ruleNames(coding.rules) : []);
	const rules = userNames(cwd, "rules").filter(n => !payloadRules.has(n)).sort();
	const commands = userNames(cwd, "commands").sort();
	// why(vendor): omp@19.4.1 runs a same-named server of the repo's .omp/mcp.json over the owner's, but the owner's over one of the repo's .mcp.json.
	const ownMcp = new Set(mcpServersIn(join(cwd, ".omp")));
	const servers = [...new Set(userMcpServers())].filter(n => !ownMcp.has(n)).sort();
	const off = ["context-file:user:AGENTS.md", "rule:RULES", ...rules.map(n => `rule:${n}`), ...commands.map(n => `slash-command:${n}`), ...servers.map(n => `mcp:${n}`)];
	const providers = ["omp-managed", "claude-plugins", ...listIn(agentDir(), "disabledProviders"), ...repoList(cwd, "disabledProviders")];
	const skills = [...(coding?.skills ? [coding.skills] : []), ...repoList(cwd, "skills.customDirectories")];
	const dirs = [...(coding?.context ? [coding.dir] : []), ...repoList(cwd, "workspace.additionalDirectories")];
	return `advisor:\n  enabled: false\nmemory:\n  backend: "off"\nskills:\n  enablePiUser: false\n  enableAgentsUser: false\n  customDirectories:${yamlList(skills, "    ")}disabledProviders:${yamlList(providers, "  ")}contextFiles:\n  extra:${yamlList(repoList(cwd, "contextFiles.extra"), "    ")}disabledExtensions:${yamlList(off, "  ")}workspace:\n  additionalDirectories:${yamlList(dirs, "    ")}`;
}

function retryYaml(chains: Chains): string {
	const entries = chains.map(([key, models]) => (models.length ? `    ${JSON.stringify(key)}:\n${quoted(models, "      ")}` : `    ${JSON.stringify(key)}: []\n`)).join("");
	return `retry:\n  waitForUsageReset: false\n  modelFallback: true\n  fallbackChains:\n${entries}`;
}

const nativeChain = (o: SpawnOpts): string[] => (o.hubSwitches ? [] : (o.fallback ?? []));

export const keyProviderOf = (o: SpawnOpts) => (o.env.DOTZ_KEY_PROVIDER && o.env.DOTZ_KEY_VALUE && !apiKeyBan() ? (JSON.parse(o.env.DOTZ_KEY_PROVIDER) as { id: string; baseModel: string; models: Array<{ id: string }> }) : undefined);

/** The model a process starts on: an API-key entry starts on the entry's own model, to be switched to its key provider before the first prompt. */
export function startModelOf(o: SpawnOpts): string {
	const key = keyProviderOf(o);
	return key ? `${key.baseModel}:${parseSelector(o.model).thinking}` : o.model;
}

function orchestratorWorkers(o: SpawnOpts): Workers {
	const onKey = keyProviderOf(o) ? keyedWorker(o.env) : undefined;
	if (onKey) return { task: workersOf(onKey), chains: [["task", []]] };
	const task = workersOf(o.workers ?? startModelOf(o));
	const after = chainAfter(task, fallbackChain("orchestrator")).filter(e => !e.key_file).map(e => e.model);
	const lookup = lookupModel();
	const lookupChain = [task, ...after].filter(m => selectorOf(parseSelector(m)) !== selectorOf(parseSelector(lookup)));
	return { task, lookup, chains: [["task", after], ["lookup", lookupChain]] };
}

const userAgents = (cwd: string, coding?: CodingHarness): string[] => {
	const own = new Set([...ruleNames(join(cwd, ".omp", "agents")), ...(coding?.agents ? ruleNames(coding.agents) : [])]);
	return [...new Set(ruleNames(join(agentDir(), "agents")))].filter(n => !own.has(n)).sort();
};

function processChainKey(o: SpawnOpts, w: Workers): string {
	const own = parseSelector(o.model);
	const worker = parseSelector(w.task);
	return worker.model === own.model && worker.thinking !== own.thinking ? selectorOf(own) : own.model;
}

function workersYaml(w: Workers, cwd: string, coding?: CodingHarness, crossWorker = false): string {
	const agents = [["task", "@task"], ...LOOKUP_AGENTS.map(agent => [agent, w.lookup ? "@lookup" : "@task"])];
	const overrides = agents.map(([agent, role]) => `    ${agent}: ${JSON.stringify(role)}\n`).join("");
	const roles = `  task: ${JSON.stringify(w.task)}\n${w.lookup ? `  lookup: ${JSON.stringify(w.lookup)}\n` : ""}`;
	const disabled = [...(crossWorker ? CROSS_WORKER_DISABLED_AGENTS : []), ...userAgents(cwd, coding), ...repoList(cwd, "task.disabledAgents")];
	const depth = crossWorker ? 0 : WORKER_MAX_DEPTH;
	return `modelRoles:\n${roles}task:\n  agentModelOverrides:\n${overrides}  maxRecursionDepth: ${depth}\n  agentIdleTtlMs: ${workerIdleMin() * 60_000}\n  maxEffort: ${maxEffortOf(w)}\n${w.limit ? `  maxConcurrency: ${w.limit}\n` : ""}${TASK_PINS}  disabledAgents:${yamlList(disabled, "    ")}`;
}

function compactionYaml(o: SpawnOpts): string {
	const { lane } = o;
	if (!lane) return `compaction:\n  idleEnabled: false\n  keepRecentTokens: ${orchestratorKeepRecent()}\n`;
	const thresholds = [...new Set([parseSelector(o.model).model, parseSelector(lane.workerModel).model])].map(m => `    ${JSON.stringify(m)}: ${JSON.stringify(`f${lane.compactAt}`)}\n`).join("");
	return `compaction:\n  idleEnabled: false\n  modelThresholds:\n${thresholds}  keepRecentTokens: ${lane.keepRecent}\n`;
}

function sessionOf(o: SpawnOpts): { file: string; who: string } {
	if (o.lane) return { file: join(o.lane.dir, "omp-overlay.yml"), who: `lane ${o.lane.name}` };
	const conv = o.env.DOTZ_CONV;
	if (conv) return { file: join(DATA_DIR, "conv-sessions", safeDir(conv), "omp-overlay.yml"), who: `conversation session ${safeDir(conv)}` };
	return { file: join(DATA_DIR, "omp-orchestrator-overlay.yml"), who: "the orchestrator" };
}

/** The file of one omp process's worker routes (light, standard, hard), beside that session's overlay file; the process gets its path as DOTZ_WORKER_ROUTES_FILE. */
export const routesFileOf = (o: SpawnOpts): string => join(dirname(sessionOf(o).file), "omp-routes.json");

/**
 * Writes the `--config` overlay of one omp process and returns its path. Every session (the orchestrator, each conversation
 * session, each lane) has a file of its own, replaced atomically at each spawn, so no start reads a file another one rewrites
 * and a changed setting applies the next time that session starts.
 * Over the owner's own omp settings and context it switches off the advisor and omp's memory, the owner's user-level
 * AGENTS.md, RULES.md, rules and slash commands (in the omp agent dir and in ~/.agent and ~/.agents), skills, managed skills, task agents,
 * the MCP servers of the agent dir's mcp.json and .mcp.json (but a name the repo's .omp/mcp.json defines too), the owner's
 * workspace.additionalDirectories, marketplace plugins and the extra context files of the owner's config.yml
 * (the repo's own AGENTS.md, rules, commands, skills and agents stay: only the user toggles of the skill sources, the `omp-managed` and
 * `claude-plugins` discovery providers and the owner's names are turned off), and the wait for a usage reset (the hub handles limits).
 * Fallback chains of the process's model and of its task and lookup roles are what the hub supplied, else
 * an explicit empty chain, so no chain of the owner's settings moves a dotz process.
 * omp picks a chain by the exact model id (with its thinking level), then `provider/*`, then the role, and a key without a
 * thinking level matches the model at any level, so a bare key would carry the process's chain for workers on the same model
 * too. When the workers run on the process's own model at another thinking level (a lane whose worker model is its model, an
 * orchestrator whose `workers` is that model) the process's chain is therefore keyed by its full selector: workers fall
 * through to the `task` chain, and the process keeps its own (a level change at run time still reaches it, as the weakest
 * match). Workers at the process's own level cannot be told apart from it and walk its chain.
 * Over the owner's settings it also pins what dotz depends on: update check, magic keywords, the github tool and idle
 * compaction off, async jobs and secret redaction on, per-task isolation allowed with patch review (`apply: false`; omp
 * isolates only a task that says `isolated: true`, which the guard sets for parallel writers alone), the per-spawn `effort`
 * of the task tool on (`task.enableEffort`: the orchestrator states a worker's difficulty with it, whatever the owner's own setting), and omp's own
 * soft request budget and run time limit instead of the owner's (the token cap of extension/task-cap.ts is the budget).
 * Task workers get what OmO's worker profiles give them (runtime/omo.ts): the task role is a lane's worker model, or the
 * orchestrator's `workers` (the model it runs on unless that is an expensive one), the scout and sonic agents run the
 * `models.lookups` model in the orchestrator and the worker model in a lane, workers delegate at most two levels deep, an
 * idle worker is parked after lanes.worker_idle_min, a lane runs at most its worker slots at once, and a compacted
 * orchestrator keeps orchestrator.keep_recent. omp has no setting for OmO's child-process runner and execution mode, nor for
 * a rule appended to every worker's prompt.
 * Beside the overlay it writes `omp-routes.json` (replaced atomically at each spawn too): the light, standard and hard routes of the task
 * role's selector (hub/worker-routes.ts), which extension/worker-route.ts reads through DOTZ_WORKER_ROUTES_FILE (`routesFileOf`) to give each
 * task worker the model and level of its difficulty. `task.maxEffort` stays as the backstop for spawns that hook does not see. While the
 * gateway holds no model list yet the routes come from the role models alone; once the list has loaded the file is written again when the routes differ.
 * With a coding harness payload (hub/done-gate.ts) the overlay also adds the payload's skills folder to `skills.customDirectories`
 * and the payload folder to `workspace.additionalDirectories` (otherwise an empty list) when it holds an AGENTS.md, and leaves the payload's rule and agent names out of
 * the disabled lists, so they stay available; the owner's same-named rule or agent then wins over the payload's (a known limit). `rule:RULES`
 * and the owner's user-level AGENTS.md stay disabled.
 */
export function writeOverlay(o: SpawnOpts, coding?: CodingHarness): string {
	const { file, who } = sessionOf(o);
	const workers: Workers = o.lane ? { task: o.lane.workerModel, chains: [["task", o.lane.workerFallback ?? []]], limit: o.lane.workerSlots ?? lanesMaxWorkers() } : orchestratorWorkers(o);
	const chains: Chains = [[processChainKey(o, workers), nativeChain(o)], ...workers.chains];
	const crossWorker = Boolean(o.crossWorker || o.env.DOTZ_CROSS_WORKER);
	mkdirSync(dirname(file), { recursive: true });
	writeAtomic(file, `# Written by the dotz gateway each time ${who} starts; passed to omp as --config.\n${isolationYaml(o.cwd, coding)}${PINS}${workersYaml(workers, o.cwd, coding, crossWorker)}${compactionYaml(o)}${retryYaml(chains)}`);
	const routes = routesFileOf(o);
	const routesText = (): string => `${JSON.stringify(workerRoutesOf(workers.task), null, 2)}\n`;
	const written = routesText();
	writeAtomic(routes, written);
	if (!heldModels()) {
		onModelsLoaded(routes, () => {
			try {
				const listed = routesText();
				if (listed !== written && readFileSync(routes, "utf8") === written) writeAtomic(routes, listed);
			} catch (error) {
				log(`dotz: ${routes} was not refreshed after the model list loaded: ${String(error)}`);
			}
		});
	}
	return file;
}
