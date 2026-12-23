import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix } from "node:path";
import { listLines, PRIVACY_ALLOW } from "./public-scrub.ts";

// Repo-wide code health detectors for hub/check.ts (the real-tree checks) and hub/engineering-rules.test.ts (seeded violations proving each detector can fail). Pure text and regex scans (no TypeScript compiler); imports come from
// Bun.Transpiler.scanImports. `bun hub/engineering-rules.ts --json` prints every metric, without the flag a short table.
// Prod scope: hub, extension, features, onboard, setup.ts, web/js, minus tests, test helpers and the generated web/js/01-notice-ko.js and 01-message-spec.js.

export type Src = { readonly path: string; readonly text: string };
type Counts = Record<string, number>;

const SKIP_DIRS = new Set(["node_modules", ".git", "vendor"]);
const TREE_DIRS = ["hub", "extension", "features", "onboard", "firstrun", "web", "site"];
const ARCH = "docs/ARCHITECTURE.md";
const GENERATED = new Set(["web/js/01-notice-ko.js", "web/js/01-message-spec.js"]);
const SELF_TEST = "hub/engineering-rules.test.ts";
const PROD_ROOT = /^(?:hub|extension|features|onboard|firstrun|web\/js)\/|^setup\.ts$/;

// Walks the file system (no git, so a tarball install works) and reads every .ts/.js/.html under the scanned dirs, plus setup.ts and the module map.
export function loadTree(root: string): Src[] {
	const out: Src[] = [];
	const add = (path: string) => out.push({ path, text: readFileSync(join(root, path), "utf8") });
	const walk = (dir: string) => {
		for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
			const path = `${dir}/${e.name}`;
			if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path); }
			else if (/\.(?:ts|js|html)$/.test(e.name)) add(path);
		}
	};
	for (const d of TREE_DIRS) if (existsSync(join(root, d))) walk(d);
	for (const f of ["setup.ts", ARCH]) if (existsSync(join(root, f))) add(f);
	return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

export const isTest = (p: string) => p.endsWith(".test.ts");
const isSupport = (p: string) => /(?:^|\/)(?:test|fixtures)\/|(?:^|\/)test-[^/]*$/.test(p);
export const prodOf = (files: readonly Src[]) =>
	files.filter(f => /\.(?:ts|js)$/.test(f.path) && PROD_ROOT.test(f.path) && !isTest(f.path) && !isSupport(f.path) && !GENERATED.has(f.path));
export const topDir = (p: string) => (p.startsWith("web/") ? "web" : p.split("/")[0]);
const bump = (c: Counts, k: string, n = 1) => { if (n) c[k] = (c[k] ?? 0) + n; };
const sorted = (c: Counts): Counts => Object.fromEntries(Object.entries(c).sort(([a], [b]) => (a < b ? -1 : 1)));

// Matches that do not sit on a comment-only line.
function* hits(text: string, re: RegExp): Generator<RegExpMatchArray & { index: number }> {
	for (const m of text.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))) {
		const before = text.slice(text.lastIndexOf("\n", m.index - 1) + 1, m.index);
		if (!/^\s*(?:\/\/|\/?\*)/.test(before)) yield m as RegExpMatchArray & { index: number };
	}
}

// Balanced-paren scanner. From just after an opening "(" (or "${") to its closer, it returns the end index and the text with string, template
// and comment bodies blanked, so a keyword inside a string is not mistaken for code. Template expressions are scanned as code.
function scan(t: string, from: number, close: string): { end: number; code: string } {
	let i = from, depth = 0, code = "";
	while (i < t.length) {
		const c = t[i] ?? "", two = t.slice(i, i + 2);
		if (c === '"' || c === "'") {
			for (i++; i < t.length && t[i] !== c && t[i] !== "\n"; i += t[i] === "\\" ? 2 : 1);
			i++; code += " ";
		} else if (c === "`") {
			for (i++; i < t.length && t[i] !== "`";) {
				if (t[i] === "\\") i += 2;
				else if (t.slice(i, i + 2) === "${") { const r = scan(t, i + 2, "}"); code += ` ${r.code} `; i = r.end + 1; }
				else i++;
			}
			i++; code += " ";
		} else if (two === "//") { while (i < t.length && t[i] !== "\n") i++; }
		else if (two === "/*") { const e = t.indexOf("*/", i + 2); i = e < 0 ? t.length : e + 2; }
		else if ("([{".includes(c)) { depth++; code += c; i++; }
		else if (")]}".includes(c)) {
			if (depth === 0 && c === close) return { end: i, code };
			depth--; code += c; i++;
		} else { code += c; i++; }
	}
	return { end: t.length, code };
}

// Rule 1 and 2: size.
export const lineCount = (t: string) => t.split("\n").length - (t.endsWith("\n") ? 1 : 0);
export const oversizeFiles = (prod: readonly Src[], limit: number): Counts =>
	Object.fromEntries(prod.map(f => [f.path, lineCount(f.text)] as const).filter(([, n]) => n > limit));

const FN_START = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([\w$]+)|^(?:export\s+)?const\s+([\w$]+)\b[^=\n]*=\s*(?:async\s+)?(?:\(|function\b|[\w$]+\s*=>)/;
const CLOSER = /^(?:\}|\};|\}\);)$/;
// A function or const-arrow at column 0, up to the next column-0 closer. A column-0 line that is not a closer, comment or `)` ends a one-liner early.
export function longFunctions(prod: readonly Src[], limit: number): Counts {
	const out: Counts = {};
	for (const { path, text } of prod) {
		const ls = text.split("\n");
		ls.forEach((l, i) => {
			const m = FN_START.exec(l);
			if (!m) return;
			let j = i + 1;
			while (j < ls.length && !CLOSER.test(ls[j] ?? "") && /^(?:$|[\s)\]]|\/\/)/.test(ls[j] ?? "")) j++;
			const n = CLOSER.test(ls[j] ?? "") ? j - i + 1 : j - i;
			if (n > limit) out[`${path} ${m[1] ?? m[2]}`] = Math.max(n, out[`${path} ${m[1] ?? m[2]}`] ?? 0);
		});
	}
	return out;
}

// Rule 3 and 4: import graph. Static value imports only; `import type` is already dropped by scanImports, a statement of only `type` members is dropped here.
const transpiler = new Bun.Transpiler({ loader: "ts" });
const scanImports = (text: string) => transpiler.scanImports(text.replace(/^#!.*/, ""));
const ALL_TYPE = /import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
export function staticImports(f: Src): string[] {
	const valued = new Map<string, boolean>();
	for (const m of f.text.matchAll(ALL_TYPE)) valued.set(m[2] ?? "", (valued.get(m[2] ?? "") ?? false) || !(m[1] ?? "").split(",").every(s => /^\s*(?:type\s|$)/.test(s)));
	return scanImports(f.text).filter(i => i.kind === "import-statement" && (valued.get(i.path) ?? true)).map(i => i.path);
}
export function importGraph(prod: readonly Src[]): Map<string, string[]> {
	const ts = prod.filter(f => f.path.endsWith(".ts"));
	const known = new Set(ts.map(f => f.path));
	const graph = new Map<string, string[]>();
	for (const f of ts) {
		const to = new Set<string>();
		for (const spec of staticImports(f)) {
			if (!spec.startsWith(".")) continue;
			const base = posix.join(posix.dirname(f.path), spec);
			const hit = [base, `${base}.ts`, `${base}/index.ts`, base.replace(/\.js$/, ".ts")].find(c => known.has(c));
			if (hit && hit !== f.path) to.add(hit);
		}
		graph.set(f.path, [...to].sort());
	}
	return graph;
}
// Tarjan: strongly connected components with more than one node, as sorted member lists joined by a space.
export function cycles(graph: Map<string, string[]>): string[] {
	const index = new Map<string, number>(), low = new Map<string, number>(), stack: string[] = [], on = new Set<string>(), out: string[] = [];
	const visit = (v: string) => {
		index.set(v, index.size); low.set(v, index.get(v) ?? 0); stack.push(v); on.add(v);
		for (const w of graph.get(v) ?? []) {
			if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v) ?? 0, low.get(w) ?? 0)); }
			else if (on.has(w)) low.set(v, Math.min(low.get(v) ?? 0, index.get(w) ?? 0));
		}
		if (low.get(v) !== index.get(v)) return;
		const comp: string[] = [];
		for (let w = stack.pop(); w !== undefined; w = stack.pop()) { on.delete(w); comp.push(w); if (w === v) break; }
		if (comp.length > 1) out.push(comp.sort().join(" "));
	};
	for (const v of [...graph.keys()].sort()) if (!index.has(v)) visit(v);
	return out.sort();
}

const BOUNDARY_PAIRS = ["hub->features", "hub->onboard", "hub->extension", "extension->hub", "onboard->hub", "features->onboard"];
// File-to-file import edges by top dir, plus feature -> another feature.
export function boundaryEdges(graph: Map<string, string[]>): Counts {
	const out: Counts = Object.fromEntries([...BOUNDARY_PAIRS, "feature->feature"].map(k => [k, 0]));
	for (const [from, tos] of graph) for (const to of tos) {
		const pair = `${topDir(from)}->${topDir(to)}`;
		if (BOUNDARY_PAIRS.includes(pair)) bump(out, pair);
		if (topDir(from) === "features" && topDir(to) === "features" && from.split("/")[1] !== to.split("/")[1]) bump(out, "feature->feature");
	}
	return out;
}
const WEB_IMPORT = /^[ \t]*(?:import|export)\s+(?:[\w*${},\s]+?\s+from\s+)?["']\.{0,2}\//m;
export const webStaticImports = (files: readonly Src[]) =>
	files.filter(f => /^web\/(?:js\/[^/]+\.js|custom\.js|sw\.js)$/.test(f.path) && WEB_IMPORT.test(f.text)).map(f => f.path);
export const hubWebImports = (prod: readonly Src[]) =>
	prod.filter(f => f.path.startsWith("hub/") && f.path.endsWith(".ts"))
		.flatMap(f => scanImports(f.text).filter(i => i.path.startsWith(".") && posix.join(posix.dirname(f.path), i.path).startsWith("web/")).map(i => `${f.path} ${i.path}`));

// Rule 5 and 11: top-level names of the concatenated web/js script.
const GLOBAL_DECL = /^(?:async\s+function\*?|function\*?|class|const|let|var)\s+([\w$]+)/gm;
export const webJs = (files: readonly Src[]) => files.filter(f => /^web\/js\/[^/]+\.js$/.test(f.path) && !GENERATED.has(f.path));
export function webGlobals(web: readonly Src[]): Map<string, string[]> {
	const out = new Map<string, string[]>();
	for (const f of web) for (const m of f.text.matchAll(GLOBAL_DECL)) {
		const files = out.get(m[1] ?? "") ?? [];
		if (!files.includes(f.path)) out.set(m[1] ?? "", [...files, f.path]);
	}
	return out;
}
export const duplicateGlobals = (web: readonly Src[]) =>
	[...webGlobals(web)].filter(([, files]) => files.length > 1).map(([name, files]) => `${name} ${files.join(" ")}`).sort();

// Rule 6: swallowed errors, per top dir. A comment inside the catch body means the swallow is explained.
const SWALLOW = /\bcatch\s*(?:\(\s*[\w$]*\s*\))?\s*\{\s*\}|\.catch\(\s*(?:\(\s*[\w$]*\s*\)|[\w$]+)\s*=>\s*(?:\{\s*\}|null|undefined)\s*\)/;
export function swallowedErrors(prod: readonly Src[]): Counts {
	const out: Counts = {};
	for (const f of prod) bump(out, topDir(f.path), [...hits(f.text, SWALLOW)].length);
	return sorted(out);
}

// Rule 7: non-atomic writes. Exempt: tmp/temp in the call, a renameSync within 3 lines after it, or the file that defines writeAtomic.
const WRITE = /(?<![\w$])(?:writeFileSync|writeFile|Bun\.write)\(/;
export function nonAtomicWrites(prod: readonly Src[]): Counts {
	const out: Counts = {};
	for (const { path, text } of prod) {
		if (/\b(?:function|const)\s+writeAtomic\b/.test(text)) continue;
		for (const m of hits(text, WRITE)) {
			const open = m.index + m[0].length;
			const { end } = scan(text, open, ")");
			if (/tmp|temp/i.test(text.slice(open, end)) || /renameSync/.test(text.slice(end).split("\n", 4).join("\n"))) continue;
			bump(out, topDir(path));
		}
	}
	return sorted(out);
}

// Rule 8: external calls with no timeout or abort, per top dir except web. A bare spawn( counts only with process options (stdout, cwd, env ...), since
// several modules have their own spawn(lane) helper.
const FETCH = /(?<![\w$.])fetch\(/;
const PROCESS = /(?<![\w$.])(?:Bun\.)?(?:spawn|spawnSync|execSync|execFileSync)\(/;
export function unboundedCalls(prod: readonly Src[]): Counts {
	const out: Counts = {};
	for (const { path, text } of prod) {
		if (topDir(path) === "web") continue;
		const check = (re: RegExp, bounded: RegExp) => {
			for (const m of hits(text, re)) {
				if (/\bfunction\s+$/.test(text.slice(0, m.index))) continue;
				const { end, code } = scan(text, m.index + m[0].length, ")");
				if (/^\s*(?:\{|:\s*)/.test(text.slice(end + 1)) || bounded.test(code)) continue;
				if (m[0] === "spawn(" && !/\b(?:stdout|stdin|stdio|cwd|env)\b/.test(code)) continue;
				bump(out, topDir(path));
			}
		};
		check(FETCH, /\b(?:signal|timeout)\b/);
		check(PROCESS, /\b(?:timeout|signal|killSignal)\b/);
	}
	return sorted(out);
}

// Rule 9: fixed sleeps and wall-clock budget assertions in tests. This file's own test carries seeded violations as strings and is skipped.
const SLEEP = /\bBun\.sleep(?:Sync)?\(\s*(\d[\d_]*)|(?<![\w$.])sleep\(\s*(\d[\d_]*)|new Promise\(\s*\(?\s*([\w$]+)\s*\)?\s*=>\s*setTimeout\(\s*\3\s*,\s*(\d[\d_]*)/;
export function testTiming(files: readonly Src[]): { fixedSleeps: number; budgetFiles: number } {
	let fixedSleeps = 0, budgetFiles = 0;
	for (const { path, text } of files) {
		if (!isTest(path) || !PROD_ROOT.test(path) || path === SELF_TEST) continue;
		for (const m of hits(text, SLEEP)) if (Number((m[1] ?? m[2] ?? m[4] ?? "0").replace(/_/g, "")) > 0) fixedSleeps++;
		if (/performance\.now\(|Bun\.nanoseconds\(/.test(text) && /toBeLessThan/.test(text)) budgetFiles++;
	}
	return { fixedSleeps, budgetFiles };
}

// Rule 10 and 11: names with a single word occurrence over the corpus. This file's test lists the frozen names, so it is not part of the corpus.
const WORD = /[A-Za-z_$][\w$]*/g;
const wordCounts = (files: readonly Src[]) => {
	const c = new Map<string, number>();
	for (const f of files) if (f.path !== SELF_TEST) for (const m of f.text.matchAll(WORD)) c.set(m[0], (c.get(m[0]) ?? 0) + 1);
	return c;
};
const EXPORT_DECL = /^export\s+(?:declare\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|abstract\s+class|type|interface|enum)\s+([\w$]+)/gm;
export function deadExports(prod: readonly Src[], corpus: readonly Src[]): string[] {
	const words = wordCounts(corpus.filter(f => /\.(?:ts|js|html)$/.test(f.path)));
	return prod.flatMap(f => [...f.text.matchAll(EXPORT_DECL)].filter(m => words.get(m[1] ?? "") === 1).map(m => `${f.path} ${m[1]}`)).sort();
}
// site/demo is a built copy of the bundle, where every page name shows up a second time.
export function deadWebGlobals(files: readonly Src[]): string[] {
	const used = files.filter(f => /^(?:web\/js\/[^/]+\.js|web\/index\.html|web\/custom\.js|hub\/[^/]+\.test\.ts|site\/(?!demo\/).+\.(?:ts|js|html))$/.test(f.path));
	const words = wordCounts(used);
	return [...webGlobals(webJs(files)).keys()].filter(n => words.get(n) === 1).sort();
}

// Rule 12: hub/*.ts prod files whose file name the module map does not mention.
export function unmappedModules(prod: readonly Src[], arch: string): string[] {
	return prod.filter(f => /^hub\/[^/]+\.ts$/.test(f.path)).map(f => f.path.slice(4))
		.filter(n => !new RegExp(`(?<![\\w-])${n.replace(/\./g, "\\.")}(?![\\w-])`).test(arch)).sort();
}

// Rule 13: files defining a top-level helper of the given name.
export const HELPERS = ["readJson", "json", "sameOrigin", "git", "shq", "sleep"];
export function helperCopies(prod: readonly Src[]): Counts {
	const out: Counts = Object.fromEntries(HELPERS.map(n => [n, 0]));
	for (const f of prod) for (const n of HELPERS)
		if (new RegExp(`^(?:export\\s+)?(?:(?:async\\s+)?function\\*?\\s+${n}\\b|(?:const|let)\\s+${n}\\b)`, "m").test(f.text)) bump(out, n);
	return out;
}

// Rule 14: pasted blocks. A window is 12 consecutive normalised lines; windows seen in 2+ files are merged into runs, and a run is named by its first window.
const WINDOW = 12;
export function pastedBlocks(prod: readonly Src[]): string[] {
	const ids = new Map<string, number>();
	const seen = new Map<string, Set<string>>();
	const perFile = prod.map(f => {
		const ls = f.text.split("\n").map(l => l.trim().replace(/\s+/g, " ")).filter(l => l.length >= 4 && !/^import\b/.test(l));
		const keys: string[] = [];
		for (let i = 0; i + WINDOW <= ls.length; i++) {
			const key = ls.slice(i, i + WINDOW).map(l => ids.get(l) ?? ids.set(l, ids.size).get(l)).join(",");
			keys.push(key);
			(seen.get(key) ?? seen.set(key, new Set()).get(key))?.add(f.path);
		}
		return { path: f.path, keys, lines: ls };
	});
	const blocks = new Set<string>();
	for (const { path, keys, lines } of perFile)
		keys.forEach((k, i) => {
			if ((seen.get(k)?.size ?? 0) < 2 || (i > 0 && (seen.get(keys[i - 1] ?? "")?.size ?? 0) >= 2)) return;
			blocks.add(`${(lines[i] ?? "").slice(0, 60)} | ${[...seen.get(k) ?? []].join(" ")} | ${path}`);
		});
	return [...new Set([...blocks].map(b => b.slice(0, b.lastIndexOf(" | "))))].sort();
}

// hub/config.ts throws when it is imported under NODE_ENV=test with a real data dir (hub/live-guard.ts testDataRefusal). The suite's bunfig preload sets a temp
// DOTZ_DIR in process.env, but a child a test starts without an env option gets the environment bun started with: NODE_ENV=test from bun test, no temp data dir.
// So a module a test file starts that way (by path, or imported by a "-e" script) must not reach hub/config.ts. A spawn with an env option is the test's own choice
// of environment (process.env carries the temp dir) and is not counted. Entries are found in the test files' spawn calls, not listed by hand.
const CONFIG_MODULE = "hub/config.ts";
const SPAWN_CALL = /\b(?:Bun\.)?(?:spawnSync|spawn|execFileSync|execFile|execSync)\(/g;
const isTestSide = (p: string) => isTest(p) || /\.fixtures?\.ts$/.test(p) || /(?:^|\/)(?:test|fixtures)\//.test(p);
// End of the bracketed group opening at "from", or of the statement starting there (";" or a line end outside any bracket); quoted text is skipped.
const endOf = (text: string, from: number, group: boolean): number => {
	let depth = 0;
	for (let i = from; i < text.length; i++) {
		const c = text[i] ?? "";
		if (c === '"' || c === "'" || c === "`") { for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++; continue; }
		if ("([{".includes(c)) depth++;
		else if (")]}".includes(c)) { depth--; if (group && depth === 0) return i + 1; }
		else if (!group && (c === ";" || c === "\n") && depth <= 0) return i;
	}
	return text.length;
};
export const entryModules = (files: readonly Src[]): string[] => {
	const prod = new Set(prodOf(files).filter(f => f.path.endsWith(".ts")).map(f => f.path));
	const found = new Set<string>();
	for (const f of files) {
		if (!isTestSide(f.path) || !f.path.endsWith(".ts")) continue;
		const dir = posix.dirname(f.path);
		// First "const|let id =" of the file per id, indexed once per file instead of one RegExp per identifier per spawn.
		let defs: Map<string, number> | undefined;
		const defEnd = (id: string): number | undefined => {
			if (!defs) {
				defs = new Map();
				for (const d of f.text.matchAll(/(?:const|let)\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=/g)) if (!defs.has(d[1] ?? "")) defs.set(d[1] ?? "", d.index + d[0].length);
			}
			return defs.get(id);
		};
		for (const m of f.text.matchAll(SPAWN_CALL)) {
			const call = f.text.slice(m.index, endOf(f.text, m.index + m[0].length - 1, true));
			if (/\benv\b/.test(call)) continue;
			// A path or a "-e" script held in a variable counts through the variable's own assignment.
			let text = call;
			for (const id of new Set(call.match(/\b[A-Za-z_]\w*\b/g))) {
				const at = defEnd(id);
				if (at !== undefined) text += "\n" + f.text.slice(at, endOf(f.text, at, false));
			}
			for (const j of text.matchAll(/join\(\s*([\w.]+)\s*((?:,\s*"[^"]*")+)\s*\)/g)) {
				found.add(posix.join(j[1] === "import.meta.dir" ? dir : "", ...[...(j[2] ?? "").matchAll(/"([^"]*)"/g)].map(s => s[1] ?? "")));
			}
			for (const s of text.matchAll(/["'`]((?:\.\/)?(?:[\w.-]+\/)*[\w.-]+\.ts)["'`]/g)) { found.add(posix.normalize(s[1] ?? "")); found.add(posix.join(dir, s[1] ?? "")); }
		}
	}
	return [...found].filter(p => prod.has(p) && p !== CONFIG_MODULE).sort();
};
const reaches = (graph: Map<string, string[]>, from: string, to: string): boolean => {
	const seen = new Set([from]), queue = [from];
	for (let v = queue.shift(); v !== undefined; v = queue.shift()) {
		if (v === to) return true;
		for (const w of graph.get(v) ?? []) if (!seen.has(w)) { seen.add(w); queue.push(w); }
	}
	return false;
};
export const configImporters = (files: readonly Src[], graph = importGraph(prodOf(files))): string[] =>
	entryModules(files).filter(e => reaches(graph, e, CONFIG_MODULE));

export const MAIN_ONLY_SETTERS: Readonly<Record<string, string>> = {};
const ORCH_IMPORT = /import\s*\{([^}]*)\}\s*from\s*["']\.\/orchestrator\.ts["']/g;
const ORCH_SETTER = /^set[A-Z]\w*$/;

function orchImports(text: string): { setters: Map<string, string>; mains: Set<string> } {
	const setters = new Map<string, string>(), mains = new Set<string>();
	for (const m of text.matchAll(ORCH_IMPORT)) {
		for (const raw of (m[1] ?? "").split(",")) {
			const part = raw.trim();
			if (!part || /^type\s+/.test(part)) continue;
			const as = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(part);
			if (!as) continue;
			const orig = as[1]!, local = as[2] ?? orig;
			if (orig === "main") mains.add(local);
			else if (ORCH_SETTER.test(orig)) setters.set(local, orig);
		}
	}
	return { setters, mains };
}

function collectDotSetters(code: string, targetRe: RegExp, out: Set<string>): void {
	for (const m of code.matchAll(new RegExp(`${targetRe.source}\\.(set[A-Z]\\w*)\\s*\\(`, "g"))) out.add(m[1]!);
}

export function handlerParityFindings(files: readonly Src[], allow: Readonly<Record<string, string>> = MAIN_ONLY_SETTERS): string[] {
	const hub = prodOf(files).filter(f => /^hub\/[^/]+\.ts$/.test(f.path) && f.path !== "hub/orchestrator.ts");
	const mainOnly = new Map<string, Set<string>>();
	const convWired = new Set<string>();
	const noteMain = (name: string, where: string) => (mainOnly.get(name) ?? mainOnly.set(name, new Set()).get(name))!.add(where);

	for (const { path, text } of hub) {
		const { setters, mains } = orchImports(text);
		for (const [local, orig] of setters) {
			if ([...hits(text, new RegExp(`(?<![\\w$.])${local}\\s*\\(`))].length) noteMain(orig, path);
		}
		for (const alias of mains) {
			for (const m of hits(text, new RegExp(`(?<![\\w$.])${alias}\\.(set[A-Z]\\w*)\\s*\\(`))) noteMain(m[1]!, path);
		}
		for (const m of hits(text, /\bconvs\.everyInstance\s*\(/)) {
			const { code } = scan(text, m.index + m[0].length, ")");
			collectDotSetters(code, /\b[\w$]+\.o/, convWired);
		}
	}

	const outbound = hub.find(f => f.path === "hub/outbound.ts");
	if (outbound) {
		const { text } = outbound;
		for (const m of hits(text, /\bmainConv\.o\.(set[A-Z]\w*)\s*\(/)) noteMain(m[1]!, "hub/outbound.ts");

		const wireDef = /\bfunction\s+wireAnswers\s*\(\s*([\w$]+)/.exec(text);
		const wireShared = new Set<string>(), wireMain = new Set<string>(), wireConv = new Set<string>();
		if (wireDef) {
			const open = text.indexOf("{", wireDef.index + wireDef[0].length);
			if (open >= 0) {
				const param = wireDef[1]!;
				const body = scan(text, open + 1, "}").code;
				const ifRe = new RegExp(`\\bif\\s*\\(\\s*${param}\\.key\\s*===\\s*MAIN\\s*\\)\\s*\\{`, "g");
				let shared = "", cursor = 0;
				for (const im of body.matchAll(ifRe)) {
					shared += body.slice(cursor, im.index);
					const mainBlk = scan(body, im.index + im[0].length, "}");
					collectDotSetters(mainBlk.code, new RegExp(`\\b${param}\\.o`), wireMain);
					const afterMain = body.slice(mainBlk.end + 1);
					const elseM = /^\s*else\s*\{/.exec(afterMain);
					if (elseM) {
						const elseStart = mainBlk.end + 1 + elseM[0].length;
						const elseBlk = scan(body, elseStart, "}");
						collectDotSetters(elseBlk.code, new RegExp(`\\b${param}\\.o`), wireConv);
						cursor = elseBlk.end + 1;
					} else {
						cursor = mainBlk.end + 1;
					}
				}
				shared += body.slice(cursor);
				collectDotSetters(shared, new RegExp(`\\b${param}\\.o`), wireShared);
			}
		}

		const bgDef = /\b(?:const|function)\s+sessionBg\b[^(]*\(\s*[\w$]+(?:\s*:[^,)]+)?\s*,\s*([\w$]+)/.exec(text);
		const bgSetters = new Set<string>();
		if (bgDef) {
			const open = text.indexOf("{", bgDef.index + bgDef[0].length);
			if (open >= 0) collectDotSetters(scan(text, open + 1, "}").code, new RegExp(`\\b${bgDef[1]!}`), bgSetters);
		}

		for (const m of hits(text, /\bsetWiring\s*\(/)) {
			const { code } = scan(text, m.index + m[0].length, ")");
			collectDotSetters(code, /\b[\w$]+\.o/, convWired);
			if (/\bwireAnswers\s*\(/.test(code)) {
				for (const s of wireShared) convWired.add(s);
				for (const s of wireConv) convWired.add(s);
			}
			if (/\bsessionBg\s*\(/.test(code)) for (const s of bgSetters) convWired.add(s);
		}

		if ([...hits(text, /\bwireAnswers\s*\(\s*mainConv\b/)].length) {
			for (const s of wireMain) noteMain(s, "hub/outbound.ts wireAnswers");
			for (const s of wireShared) noteMain(s, "hub/outbound.ts wireAnswers");
		}
	}

	const findings: string[] = [];
	for (const [setter, places] of [...mainOnly.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
		if (convWired.has(setter)) continue;
		const reason = allow[setter];
		if (typeof reason === "string" && reason.trim()) continue;
		findings.push(`${setter} is wired on main (${[...places].sort().join(", ")}) but missing from conv:* wiring (wireAnswers/setWiring) and MAIN_ONLY_SETTERS`);
	}
	return findings;
}

// The markdown files of the tree: the tracked ones in a checkout, every one in an export with no git (the pre-push hook's `git archive` tree).
export function treeDocs(root: string): Src[] {
	const paths = existsSync(join(root, ".git"))
		? execFileSync("git", ["ls-files", "*.md"], { cwd: root, encoding: "utf8", timeout: 10_000 }).split("\n").filter(Boolean)
		: readdirSync(root, { recursive: true, encoding: "utf8" }).filter(p => p.endsWith(".md") && !p.split("/").includes("node_modules"));
	return paths.filter(path => existsSync(join(root, path))).map(path => ({ path, text: readFileSync(join(root, path), "utf8") }));
}

// The repo is public. The owner's personal terms live one per line in an untracked file, so this list stays private; without the file (CI) nothing is checked.
// A failure names the file and the term's line number, never the term.
export function privacyFindings(tree: readonly Src[], root: string): string[] {
	const list = process.env.PRIVACY_TERMS_FILE ?? join(homedir(), ".dotz", "secrets", "privacy-terms.txt");
	if (!existsSync(list)) return [];
	const terms = readFileSync(list, "utf8").toLowerCase().split("\n").map((t, i) => ({ line: i + 1, term: t.trim() })).filter(t => t.term);
	const allow = listLines(join(dirname(list), PRIVACY_ALLOW)).map(w => w.toLowerCase());
	// One pass over a file answers for every term at once; only a file that holds one is then searched term by term, to name the lines.
	const any = new RegExp(terms.map(t => t.term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));
	return [...tree, ...treeDocs(root)].flatMap(src => {
		const text = allow.reduce((t, word) => t.replaceAll(word, " "), src.text.toLowerCase());
		return any.test(text) ? terms.filter(t => text.includes(t.term)).map(t => `${src.path}: term ${t.line}`) : [];
	});
}

const MODULE_MOCK = /(?<![\w$.])(?:mock\.module|vi\.mock)\(/;
export function moduleMocks(files: readonly Src[]): string[] {
	const out: string[] = [];
	for (const { path, text } of files) {
		if (!isTest(path) || !PROD_ROOT.test(path) || path === SELF_TEST) continue;
		if ([...hits(text, MODULE_MOCK)].length) out.push(path);
	}
	return out.sort();
}

export function metrics(files: readonly Src[], graph?: Map<string, string[]>) {
	const prod = prodOf(files);
	graph ??= importGraph(prod);
	return {
		fileLines: sorted(oversizeFiles(prod, 800)),
		longFunctions: sorted(longFunctions(prod, 300)),
		importCycles: cycles(graph),
		boundaries: boundaryEdges(graph),
		webStaticImports: webStaticImports(files),
		hubWebImports: hubWebImports(prod),
		webGlobalDuplicates: duplicateGlobals(webJs(files)),
		swallowedErrors: swallowedErrors(prod),
		nonAtomicWrites: nonAtomicWrites(prod),
		unboundedCalls: unboundedCalls(prod),
		testTiming: testTiming(files),
		deadExports: deadExports(prod, files),
		deadWebGlobals: deadWebGlobals(files),
		unmappedModules: unmappedModules(prod, files.find(f => f.path === ARCH)?.text ?? ""),
		helperCopies: helperCopies(prod),
		pastedBlocks: pastedBlocks(prod),
		moduleMocks: moduleMocks(files),
	};
}

// Ceilings only go down. Every key whose ceiling is higher in head than in base, and every key head has that base does not, in head's key order.
export type Raised = { key: string; from: number | undefined; to: number };
export const ceilingsRaised = (base: Counts, head: Counts): Raised[] =>
	Object.entries(head).flatMap(([key, to]) => (base[key] === undefined || to > base[key] ? [{ key, from: base[key], to }] : []));
const isGroup = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// One flat "group key" -> number map. A group is a map of numbers, a bare number (key "group"), or a list whose entries count 1 each. A document
// with a "counts" object (hub/web-structure-allow.json) is read from there only, so its "reasons" and "_rule" never count.
export const flatCounts = (doc: unknown): Counts | undefined => {
	if (!isGroup(doc)) return undefined;
	const flat: Counts = {};
	for (const [group, v] of Object.entries(isGroup(doc.counts) ? doc.counts : doc)) {
		if (typeof v === "number") flat[group] = v;
		else if (Array.isArray(v)) for (const k of v) flat[`${group} ${k}`] = 1;
		else if (isGroup(v)) for (const [k, n] of Object.entries(v)) flat[`${group} ${k}`] = n as number;
	}
	return flat;
};
const flatCeilings = (text: string | undefined): Counts | undefined => {
	try { return flatCounts(JSON.parse(text ?? "")); } catch { return undefined; } // unreadable text is the "no baseline" case, reported by the caller
};
// The names hub/web-structure-owners.json registers (its objects and lets); undefined when the text cannot be read.
const ownedNames = (text: string | undefined): Set<string> | undefined => {
	try {
		const doc = JSON.parse(text ?? "") as unknown;
		if (!isGroup(doc)) return undefined;
		return new Set([doc.objects, doc.lets].flatMap(g => (isGroup(g) ? Object.keys(g) : [])));
	} catch { return undefined; } // no readable baseline owners: no new ownerWrites key is let through
};
// hub/engineering-ceilings.json (or the "counts" of hub/web-structure-allow.json) at the baseline and at the pushed commit. A side that cannot be
// read never blocks: one warning line, ok. A new "ownerWrites NAME|file" key is the first count of an object registered after the baseline
// (NAME is not in the baseline's hub/web-structure-owners.json, baseOwnersText), a baseline rather than a raise. An "ownerWrites NAME|file" number
// may also rise up to baseRecountText's (the baseline's web files counted by the pushed commit's rule C, a { "NAME|file": n } map): a write
// the baseline code already had and the rule now sees; each such key is still named, as a "recount allowed" line. Every other new or raised
// key refuses.
export const freezeReport = (baseText: string | undefined, headText: string | undefined, what = "ceilings", baseOwnersText?: string, baseRecountText?: string): { ok: boolean; lines: string[] } => {
	const base = flatCeilings(baseText), head = flatCeilings(headText);
	if (!base || !head) return { ok: true, lines: [`pre-push: ceiling freeze skipped, the baseline ${what} cannot be read`] };
	const owned = ownedNames(baseOwnersText), recount = flatCeilings(baseRecountText) ?? {};
	const recounted = (r: Raised) => r.key.startsWith("ownerWrites ") && r.to <= (recount[r.key.slice("ownerWrites ".length)] ?? -1);
	const newlyOwned = (r: Raised) => {
		if (r.from !== undefined || !owned) return false;
		const name = /^ownerWrites ([^|]+)\|/.exec(r.key)?.[1];
		return name !== undefined && !owned.has(name);
	};
	const raised = ceilingsRaised(base, head).filter(r => !newlyOwned(r)), shown = (r: Raised) => `${r.key}: ${r.from ?? "none"} -> ${r.to}`;
	const refused = raised.filter(r => !recounted(r)).map(r => `ceiling raised ${shown(r)}`);
	const allowed = raised.filter(recounted).map(r => `recount allowed ${shown(r)} (recount ${recount[r.key.slice("ownerWrites ".length)]})`);
	return { ok: refused.length === 0, lines: [...refused, ...allowed] };
};

if (import.meta.main && process.argv[2] === "--ceiling-freeze") {
	// bun hub/engineering-rules.ts --ceiling-freeze <baseline json> <pushed json> [<baseline json> <pushed json> ...]: each pair is checked on its own,
	// named by the pushed file's name; exit 1 and one line per raised key; a missing file counts as unreadable. A leading
	// --base-owners <baseline hub/web-structure-owners.json> lets through the first ownerWrites counts of objects registered since then; a leading
	// --base-recount <json> lets an ownerWrites number rise up to the baseline code's count under the pushed rule (freezeReport).
	const read = (p: string | undefined) => (p && existsSync(p) ? readFileSync(p, "utf8") : undefined);
	let args = process.argv.slice(3), owners: string | undefined, recount: string | undefined;
	for (;;) {
		if (args[0] === "--base-owners") owners = read(args[1]);
		else if (args[0] === "--base-recount") recount = read(args[1]);
		else break;
		args = args.slice(2);
	}
	let ok = true;
	for (let i = 0; i < args.length; i += 2) {
		const r = freezeReport(read(args[i]), read(args[i + 1]), posix.basename(args[i + 1] ?? "ceilings"), owners, recount);
		for (const l of r.lines) console.error(l);
		ok &&= r.ok;
	}
	process.exit(ok ? 0 : 1);
} else if (import.meta.main) {
	const m = metrics(loadTree(join(import.meta.dir, "..")));
	if (process.argv.includes("--json")) console.log(JSON.stringify(m, null, 2));
	else for (const [k, v] of Object.entries(m)) {
		console.log(`${k.padEnd(22)} ${Array.isArray(v) ? `${v.length} listed` : JSON.stringify(v).slice(0, 110)}`);
	}
}
