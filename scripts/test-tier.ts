import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const TEST = /\.test\.(?:ts|tsx|js|mjs)$/;
const SLOW_LIST = "scripts/slow-tests.txt";
const SLOW_NAME = /golden|e2e|load-qa/;
const E2E_NAME = /(?:^|\/)(?:install-e2e|load-qa|web-golden-web|test-slot|.*-e2e.*|seed)\.test\./;
const WEB_HELPER = /(?:^|\/)(?:layout-measure|hangul-measure|site-shots|split-shots)\.ts$/;
const TEST_WEB = /(?:^|\/)test-web\.ts$/;
const TEST_WEB_VIEW = /\b(?:fakeHub|closeViewPool|waitForViewPool)\b/;
const REPORT = ".dotz-last-test.xml";
const TRANSPILERS = {
	ts: new Bun.Transpiler({ loader: "ts" }),
	tsx: new Bun.Transpiler({ loader: "tsx" }),
	js: new Bun.Transpiler({ loader: "js" }),
};

export type Tier = "unit" | "web" | "e2e" | "all";
export type Tiers = { unit: string[]; web: string[]; e2e: string[]; slowOther: string[] };

const listTests = (root: string): string[] => {
	const r = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20, timeout: 30_000 });
	if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr.trim()}`);
	return r.stdout.split("\n").filter(f => f && TEST.test(f) && existsSync(join(root, f))).sort();
};

const readSlow = (root: string): Set<string> => {
	const p = join(root, SLOW_LIST);
	return new Set(existsSync(p) ? readFileSync(p, "utf8").split("\n").map(l => l.trim()).filter(Boolean) : []);
};

const transpilerFor = (file: string): Bun.Transpiler => (file.endsWith(".tsx") ? TRANSPILERS.tsx : file.endsWith(".ts") ? TRANSPILERS.ts : TRANSPILERS.js);

const skipQuoted = (code: string, start: number, quote: string): number => {
	let i = start + 1;
	while (i < code.length) {
		const c = code[i];
		if (c === "\\") { i += 2; continue; }
		if (c === quote || c === "\n") return i + 1;
		i++;
	}
	return i;
};

const stripLiterals = (code: string): string => {
	const out: string[] = [];
	const skipTemplate = (start: number): number => {
		let i = start + 1;
		while (i < code.length) {
			const c = code[i];
			if (c === "\\") { i += 2; continue; }
			if (c === "`") return i + 1;
			if (c === "$" && code[i + 1] === "{") {
				i += 2;
				let depth = 1;
				while (i < code.length && depth > 0) {
					const ch = code[i]!;
					if (ch === "\"" || ch === "'") i = skipQuoted(code, i, ch);
					else if (ch === "`") i = skipTemplate(i);
					else {
						if (ch === "{") depth++;
						else if (ch === "}") depth--;
						out.push(ch);
						i++;
					}
				}
				continue;
			}
			i++;
		}
		return i;
	};
	let i = 0;
	while (i < code.length) {
		const c = code[i]!;
		if (c === "\"" || c === "'") { i = skipQuoted(code, i, c); out.push(" "); continue; }
		if (c === "`") { i = skipTemplate(i); out.push(" "); continue; }
		out.push(c);
		i++;
	}
	return out.join("");
};

const isWebTest = (root: string, file: string): boolean => {
	const src = readFileSync(join(root, file), "utf8");
	const tr = transpilerFor(file);
	const imports = tr.scanImports(src);
	if (imports.some(imp => WEB_HELPER.test(imp.path))) return true;
	if (imports.some(imp => TEST_WEB.test(imp.path)) && TEST_WEB_VIEW.test(src)) return true;
	if (!src.includes("WebView")) return false;
	return /\bBun\.WebView\b/.test(stripLiterals(tr.transformSync(src)));
};

export function classifyTests(root: string): Tiers {
	const slow = readSlow(root);
	const unit: string[] = [];
	const web: string[] = [];
	const e2e: string[] = [];
	const slowOther: string[] = [];
	for (const file of listTests(root)) {
		if (E2E_NAME.test(file)) e2e.push(file);
		else if (isWebTest(root, file)) web.push(file);
		else if (slow.has(file) || SLOW_NAME.test(file)) slowOther.push(file);
		else unit.push(file);
	}
	return { unit, web, e2e, slowOther };
}

export function mergeJunit(parts: string[]): string {
	const suites = parts.flatMap(xml => [...xml.matchAll(/<testsuite\b[\s\S]*?<\/testsuite>/g)].map(m => m[0]));
	return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${suites.join("\n")}\n</testsuites>\n`;
}

export function planTier(root: string, tier: Tier): { label: string; parallel: number; files: string[] }[] {
	const t = classifyTests(root);
	if (tier === "unit") return [{ label: "unit", parallel: 4, files: t.unit }];
	if (tier === "web") return [{ label: "web", parallel: 2, files: t.web }];
	if (tier === "e2e") return [{ label: "e2e", parallel: 2, files: t.e2e }];
	return [
		{ label: "fast", parallel: 4, files: [...t.unit, ...t.slowOther].sort() },
		{ label: "browser-e2e", parallel: 2, files: [...t.web, ...t.e2e].sort() },
	];
}

const runBatch = (root: string, parallel: number, files: string[], extra: string[], cont: boolean): { status: number; xml: string } => {
	const report = join(root, REPORT);
	rmSync(report, { force: true });
	const env = cont ? { ...process.env, DOTZ_TEST_TIER_CONTINUE: "1" } : process.env;
	const r = spawnSync("bun", ["test", `--parallel=${parallel}`, ...extra, ...files.map(f => `./${f}`)], { cwd: root, stdio: "inherit", env });
	const xml = existsSync(report) ? readFileSync(report, "utf8") : "";
	return { status: r.status ?? 1, xml };
};

const main = (): number => {
	const args = process.argv.slice(2);
	const tier = (args[0] ?? "all") as Tier;
	if (!["unit", "web", "e2e", "all"].includes(tier)) {
		console.error(`unknown tier: ${tier} (use unit | web | e2e | all)`);
		return 2;
	}
	const rest = args.slice(1);
	const print = rest.includes("--print");
	const extra = rest.filter(a => a !== "--print");
	const batches = planTier(ROOT, tier).filter(b => b.files.length > 0);
	if (print) {
		for (const b of batches) console.log(`${b.label} (--parallel=${b.parallel}): ${b.files.length} files`);
		return 0;
	}
	let exitCode = 0;
	const xmls: string[] = [];
	for (let i = 0; i < batches.length; i++) {
		const b = batches[i]!;
		const res = runBatch(ROOT, b.parallel, b.files, extra, i > 0);
		if (res.xml) xmls.push(res.xml);
		if (res.status !== 0) exitCode = res.status;
	}
	if (batches.length > 1 && xmls.length > 0) writeFileSync(join(ROOT, REPORT), mergeJunit(xmls));
	if (batches.length > 1 && exitCode === 0) console.log(" 0 fail");
	return exitCode;
};

if (import.meta.main) process.exit(main());
