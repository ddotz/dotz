import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SHIP_TIMEOUT_MS = 120_000;
const USAGE = "usage: bun scripts/sync-coding-harness.ts <harness-foundation checkout> [--commit <rev>]";

const HOME_INSTALL_ONLY = new Set(["adapters/install.ts", "adapters/launcher.ts"]);
const CLAUDE_HOOKS = "adapters/claude/hooks.json";
export const PLUGIN_MANIFEST = ".claude-plugin/plugin.json";
export const CLAUDE_AGENTS = "adapters/claude/agents";

const CLAUDE_TOOLS: Record<string, string[]> = { read: ["Read"], grep: ["Grep"], glob: ["Glob"], find: ["Glob"], edit: ["Edit", "MultiEdit"], write: ["Write"], bash: ["Bash"], fetch: ["WebFetch"], web_search: ["WebSearch"] };

/** An omp agent file as a Claude Code agent: its tools mapped to Claude Code's, and no `model` (an omp model role such as `@plan` is no Claude model; the agent inherits the session's). Throws on a tool with no mapping. */
export function claudeAgent(text: string, file: string): string {
	const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
	if (!front) throw new Error(`agent ${file} has no frontmatter`);
	const lines = front[1]!.split("\n").filter(l => !/^model:/.test(l));
	const at = lines.findIndex(l => /^tools:/.test(l));
	if (at >= 0) {
		const tools = lines[at]!.replace(/^tools:\s*/, "").split(",").map(t => t.trim()).filter(Boolean);
		const unknown = tools.filter(t => !CLAUDE_TOOLS[t]);
		if (unknown.length) throw new Error(`agent ${file} names tools Claude Code has no counterpart for: ${unknown.join(", ")}`);
		lines[at] = `tools: ${[...new Set(tools.flatMap(t => CLAUDE_TOOLS[t]!))].join(", ")}`;
	}
	return `---\n${lines.join("\n")}\n---\n${text.slice(front[0].length)}`;
}

const AGENT_PREFIX_REWRITE = /((?:\.\.\/)*\.\.)\/agent(?=[/"'`])/g;

type ShipModule = {
	personalHits(dir: string): { hits: { file: string; line: number; pattern: string; text: string }[] };
	relativeImports(text: string): string[];
};

export type Sync = { checkout: string; rev?: string; dest?: string };

function git(repo: string, args: string[]): Buffer {
	const r = spawnSync("git", ["-C", repo, ...args], { maxBuffer: 1 << 30 });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(r.stderr?.toString() || String(r.error)).trim()}`);
	return r.stdout;
}

function walk(root: string, dir = ""): string[] {
	return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(e => {
		const rel = dir ? `${dir}/${e.name}` : e.name;
		if (e.isSymbolicLink()) throw new Error(`symbolic link in the adapters: ${rel}`);
		return e.isDirectory() ? walk(root, rel) : [rel];
	});
}

const runtimeFile = (path: string): boolean => !HOME_INSTALL_ONLY.has(path) && !path.endsWith(".test.ts") && !path.endsWith("tsconfig.json") && !path.split("/").some(p => p === "tests" || p === "test");

function resolvesInside(root: string, from: string, spec: string): boolean {
	const base = join(root, dirname(from), spec);
	const rel = relative(root, base);
	if (rel === ".." || rel.startsWith(`..${sep}`)) return false;
	return [base, `${base}.ts`, join(base, "index.ts")].some(p => existsSync(p) && lstatSync(p).isFile());
}

async function addAdapters(checkout: string, commit: string, payload: string): Promise<void> {
	const stage = mkdtempSync(join(tmpdir(), "coding-sync-"));
	try {
		const tar = spawnSync("tar", ["-x", "-p", "-C", stage], { input: git(checkout, ["archive", "--format=tar", commit, "adapters", "agent/harness"]) });
		if (tar.status !== 0) throw new Error(`tar failed: ${tar.stderr.toString().trim()}`);
		const ship = (await import(join(stage, "agent", "harness", "ship.ts"))) as ShipModule;
		if (existsSync(join(payload, "adapters")) || existsSync(join(payload, PLUGIN_MANIFEST))) throw new Error("the shipped payload already holds adapters/ or .claude-plugin/");
		const copied = walk(stage, "adapters").filter(runtimeFile);
		if (!copied.includes(CLAUDE_HOOKS)) throw new Error(`${commit} has no ${CLAUDE_HOOKS}`);
		for (const file of copied) {
			const to = join(payload, file);
			mkdirSync(dirname(to), { recursive: true });
			const from = join(stage, file);
			writeFileSync(to, file.endsWith(".ts") ? readFileSync(from, "utf8").replace(AGENT_PREFIX_REWRITE, "$1") : readFileSync(from));
			chmodSync(to, (lstatSync(from).mode & 0o111) === 0 ? 0o644 : 0o755);
		}
		const broken = copied.filter(f => f.endsWith(".ts")).flatMap(f => ship.relativeImports(readFileSync(join(payload, f), "utf8")).filter(s => !resolvesInside(payload, f, s)).map(s => `${f} -> ${s}`));
		if (broken.length) throw new Error(`adapter imports that resolve to no file in the payload: ${broken.join(", ")}`);
		// The manifest's agent list replaces the plugin's default agents/ folder, which keeps the omp originals for omp.
		const agents = existsSync(join(payload, "agents")) ? readdirSync(join(payload, "agents")).filter(f => f.endsWith(".md")).sort() : [];
		mkdirSync(join(payload, CLAUDE_AGENTS), { recursive: true });
		for (const f of agents) writeFileSync(join(payload, CLAUDE_AGENTS, f), claudeAgent(readFileSync(join(payload, "agents", f), "utf8"), f));
		mkdirSync(join(payload, dirname(PLUGIN_MANIFEST)), { recursive: true });
		const manifest = { name: "harness-foundation", version: `0.0.0+${commit.slice(0, 12)}`, description: "The coding harness dotz loads into a coding lane: its skills, guard and done gate.", hooks: `./${CLAUDE_HOOKS}`, agents: agents.map(f => `./${CLAUDE_AGENTS}/${f}`) };
		writeFileSync(join(payload, PLUGIN_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
		const { hits } = ship.personalHits(payload);
		if (hits.length) throw new Error(`personal values in the payload:\n${hits.map(h => `${h.file}:${h.line}: ${h.pattern}: ${h.text}`).join("\n")}`);
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

/**
 * Ships `rev` (default HEAD) of the harness-foundation `checkout` with its agent/harness/ship.ts into a folder next to `dest`
 * (default <repo>/vendor/coding-harness), adds the same commit's `adapters/` and a Claude Code plugin manifest (so the folder is a plugin whose
 * skills are its `skills/` and whose agents are Claude Code copies of its `agents/`, written to adapters/claude/agents/), and swaps it in with two renames. Returns ship's one-line report. Throws, `dest` untouched, when any step fails.
 */
export async function syncCodingHarness(o: Sync): Promise<string> {
	const dest = resolve(o.dest ?? join(ROOT, "vendor", "coding-harness"));
	const checkout = resolve(o.checkout);
	const ship = join(checkout, "agent", "harness", "ship.ts");
	if (!existsSync(ship)) throw new Error(`${checkout} has no agent/harness/ship.ts`);
	const fresh = `${dest}.new`;
	const old = `${dest}.old`;
	rmSync(fresh, { recursive: true, force: true });
	rmSync(old, { recursive: true, force: true });
	const r = spawnSync(process.execPath, [ship, fresh, ...(o.rev ? ["--commit", o.rev] : [])], { cwd: checkout, encoding: "utf8", timeout: SHIP_TIMEOUT_MS });
	try {
		if (r.status !== 0) throw new Error(`ship failed (${r.status ?? r.signal}): ${(r.stderr || r.stdout).trim()}`);
		await addAdapters(checkout, readFileSync(join(fresh, "SHIPPED_FROM"), "utf8").trim(), fresh);
	} catch (e) {
		rmSync(fresh, { recursive: true, force: true });
		throw e;
	}
	if (existsSync(dest)) renameSync(dest, old);
	renameSync(fresh, dest);
	rmSync(old, { recursive: true, force: true });
	return r.stdout.trim();
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const at = args.indexOf("--commit");
	const rev = at >= 0 ? args[at + 1] : undefined;
	const rest = at < 0 ? args : args.filter((_, i) => i !== at && i !== at + 1);
	if (rest.length !== 1 || (at >= 0 && !rev)) {
		console.error(USAGE);
		process.exit(2);
	}
	try {
		console.log(await syncCodingHarness({ checkout: rest[0]!, rev }));
	} catch (e) {
		console.error(`sync-coding-harness: ${(e as Error).message}`);
		process.exit(1);
	}
}
