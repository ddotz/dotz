// Feature folders: <repo>/features/<id>/ (shipped with dotz) and <DATA_DIR>/features/<id>/ (the owner's own), each with
// feature.md (+ optional watch.json, schedule.json).
//   feature.md  frontmatter: name, what (one line), trigger (one of TRIGGERS), stage (harness node id), enabled (default true),
//               applies_to (orchestrator|lanes|workers|all, default all), deny: list of "- <regex> | <reason>",
//               setup (optional, one line: how to turn an off feature on when the owner asks; listed in the prompt while off).
//               {repo} in setup is replaced by this checkout's absolute path.
//               The body is advisory text that goes into the prompt after RULES.md.
//   watch.json / schedule.json  same shape as one watch / one schedule the gateway already accepts.
// Pure fs + data (no gateway config import) so the omp extension can load it too. Cached per folder by file mtimes.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { BoundedMap } from "./bounded.ts";

export const TRIGGERS = ["메시지 도착", "정해진 시각", "변화 감지", "도구 실행 직전", "워커 생성 시", "턴 끝", "답장 전송 전", "항상(프롬프트)"] as const;
const APPLIES = ["orchestrator", "lanes", "workers", "all"] as const;
export type Applies = (typeof APPLIES)[number];
type FeatureDir = {
	id: string;
	name: string;
	what: string;
	trigger: string;
	stage: string;
	enabled: boolean;
	appliesTo: Applies;
	deny: { pattern: string; reason: string; line: number; re: RegExp }[];
	body: string;
	setup?: string;
	/** Length of `setup:` before `{repo}` expansion so long checkout paths never collapse an inline setup. */
	rawSetupLen?: number;
	file: string; // absolute feature.md
	origin: "shipped" | "personal";
	/** A personal folder that owns its whole text (`custom: true`), instead of only switching the shipped feature of the same id. */
	custom?: boolean;
	/** The personal feature.md of a folder that only switches the shipped feature of this id. Such a feature is still the shipped one (`file` and the text are), not the owner's own. */
	switchFile?: string;
	watch?: Record<string, any>;
	schedule?: Record<string, any>;
};
type Loaded = { features: FeatureDir[]; skipped: { id: string; reason: string }[] };

// Two roots: `features/` in this repo ships with dotz for every user ("shipped"); <DATA_DIR>/features is this owner's own
// ("personal": machine/person-specific rules such as which machine handles mail). Owner-specific content never goes in the repo root.
const SHIPPED_ROOT = join(import.meta.dir, "..", "features");
const featuresRoot = (dataDir: string) => join(dataDir, "features");
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const DENY_ITEM = /^(.+)\s+\|\s+(.+?)$/;

function parse(text: string): { meta: Record<string, string>; deny: { pattern: string; reason: string; line: number }[]; body: string; badDeny: number } | string {
	const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
	if (!m) return "frontmatter(--- … ---)가 없어요";
	const meta: Record<string, string> = {};
	const deny: { pattern: string; reason: string; line: number }[] = [];
	let badDeny = 0;
	const lines = m[1].split("\n");
	let inDeny = false;
	lines.forEach((raw, i) => {
		const line = raw.replace(/\r$/, "");
		if (inDeny) {
			const item = /^\s+-\s+(.*\S)\s*$/.exec(line);
			if (item) {
				const d = DENY_ITEM.exec(item[1]);
				if (d) deny.push({ pattern: d[1].trim(), reason: d[2].trim(), line: i + 2 });
				else badDeny++;
				return;
			}
			if (!line.trim()) return;
			inDeny = false;
		}
		const kv = /^([\w-]+):\s*(.*)$/.exec(line);
		if (!kv) return;
		if (kv[1] === "deny") {
			inDeny = true;
			return;
		}
		meta[kv[1]] = kv[2].trim().replace(/^(["'])([\s\S]*)\1$/, "$2");
	});
	return { meta, deny, body: text.slice(m[0].length).trim(), badDeny };
}

function readManifestJson(file: string, what: string): Record<string, any> | undefined {
	if (!existsSync(file)) return undefined;
	let v: unknown;
	try {
		v = JSON.parse(readFileSync(file, "utf8"));
	} catch (e) {
		throw new Error(`${what}이(가) 올바른 JSON이 아니에요`);
	}
	if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${what}은(는) JSON 객체 하나여야 해요`);
	return v as Record<string, any>;
}

function loadOne(dir: string, id: string, origin: FeatureDir["origin"]): FeatureDir | string {
	if (!ID.test(id)) return "폴더 이름은 [a-z0-9-] (최대 40자)여야 해요";
	const file = join(dir, id, "feature.md");
	if (!existsSync(file)) return "feature.md가 없어요";
	const p = parse(readFileSync(file, "utf8"));
	if (typeof p === "string") return p;
	const { meta } = p;
	for (const k of ["name", "what", "trigger", "stage"]) if (!meta[k]) return `${k}가 비어 있어요`;
	if (!(TRIGGERS as readonly string[]).includes(meta.trigger)) return `trigger "${meta.trigger}"은(는) 목록에 없어요 (${TRIGGERS.join(" | ")})`;
	const applies = (meta.applies_to || "all") as Applies;
	if (!APPLIES.includes(applies)) return `applies_to "${meta.applies_to}"은(는) ${APPLIES.join(" | ")} 중 하나여야 해요`;
	if (meta.enabled !== undefined && !/^(true|false)$/.test(meta.enabled)) return `enabled는 true 또는 false여야 해요 (지금 "${meta.enabled}")`;
	const deny: { pattern: string; reason: string; line: number; re: RegExp }[] = [];
	for (const d of p.deny) {
		try {
			deny.push({ ...d, re: new RegExp(d.pattern, "i") });
		} catch {
			continue;
		}
	}
	let watch: Record<string, any> | undefined;
	let schedule: Record<string, any> | undefined;
	try {
		watch = readManifestJson(join(dir, id, "watch.json"), "watch.json");
		schedule = readManifestJson(join(dir, id, "schedule.json"), "schedule.json");
	} catch (e) {
		return (e as Error).message;
	}
	const repo = (s: string) => s.replaceAll("{repo}", join(SHIPPED_ROOT, ".."));
	const setup = meta.setup ? repo(meta.setup) : undefined;
	const rawSetupLen = meta.setup ? meta.setup.length : undefined;
	return { id, name: meta.name, what: meta.what, trigger: meta.trigger, stage: meta.stage, enabled: meta.enabled !== "false", appliesTo: applies, deny, body: repo(p.body), ...(setup ? { setup, rawSetupLen } : {}), file, origin, ...(meta.custom === "true" ? { custom: true } : {}), ...(watch ? { watch } : {}), ...(schedule ? { schedule } : {}) };
}

type Entry = { sig: string; feature?: FeatureDir; reason?: string };
const cache = new BoundedMap<string, Entry>(512, { lru: true });
const mt = (p: string) => {
	try {
		return statSync(p).mtimeMs;
	} catch {
		return 0;
	}
};
const fsig = (p: string) => {
	try {
		const s = statSync(p);
		return `${s.mtimeMs}:${s.size}`;
	} catch {
		return "0";
	}
};

const LOAD_TTL_MS = 5_000;
type LoadedCache = { dataDir: string; at: number; rootSig: string; personalKeys: string[]; personalSig: string; loaded: Loaded };
let loadedCache: LoadedCache | undefined;

export function invalidateFeatureDirs(): void {
	loadedCache = undefined;
}

const personalSigOf = (keys: readonly string[]) =>
	keys.map(key => `${fsig(join(key, "feature.md"))}:${fsig(join(key, "watch.json"))}:${fsig(join(key, "schedule.json"))}`).join("|");

const switched = (shipped: FeatureDir, mine: FeatureDir): FeatureDir =>
	mine.custom ? mine : { ...shipped, enabled: mine.enabled, appliesTo: mine.appliesTo, origin: "personal", switchFile: mine.file, ...(mine.watch ? { watch: mine.watch } : {}), ...(mine.schedule ? { schedule: mine.schedule } : {}) };
export function loadFeatureDirs(dataDir: string, warn?: (msg: string) => void): Loaded {
	const personalRoot = featuresRoot(dataDir);
	const rootSig = `${mt(SHIPPED_ROOT)}:${mt(personalRoot)}`;
	const now = Date.now();
	if (!warn && loadedCache && loadedCache.dataDir === dataDir && now - loadedCache.at < LOAD_TTL_MS && loadedCache.rootSig === rootSig && personalSigOf(loadedCache.personalKeys) === loadedCache.personalSig) {
		return loadedCache.loaded;
	}
	const byId = new Map<string, FeatureDir>(), skipped = new Map<string, { id: string; reason: string }>();
	const personalKeys: string[] = [];
	for (const [root, origin] of [[SHIPPED_ROOT, "shipped"], [personalRoot, "personal"]] as const) {
		let names: string[] = [];
		try {
			names = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith(".")).map(e => e.name).sort();
		} catch {
			continue;
		}
		for (const id of names) {
			const key = join(root, id);
			if (origin === "personal") personalKeys.push(key);
			const sig = ["feature.md", "watch.json", "schedule.json"].map(f => fsig(join(key, f))).join(":");
			let e = cache.get(key);
			if (!e || e.sig !== sig) {
				let r: FeatureDir | string;
				try {
					r = loadOne(root, id, origin);
				} catch (err) {
					r = `읽지 못했어요: ${err}`;
				}
				e = typeof r === "string" ? { sig, reason: r } : { sig, feature: r };
				cache.set(key, e);
				if (e.reason) warn?.(`${origin} feature folder ${id} skipped: ${e.reason}`);
			}
			if (e.feature) { const base = byId.get(id); byId.set(id, base && base.origin === "shipped" && origin === "personal" ? switched(base, e.feature) : e.feature); skipped.delete(id); }
			else skipped.set(id, { id, reason: `${origin === "shipped" ? "배포용" : "개인용"}: ${e.reason!}` });
		}
	}
	const loaded: Loaded = { features: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)), skipped: [...skipped.values()] };
	loadedCache = { dataDir, at: now, rootSig, personalKeys, personalSig: personalSigOf(personalKeys), loaded };
	return loaded;
}

// Saved recipes (hub/recipes.ts) cost one line each in the prompt, newest first and bounded; the steps stay in the file, read when the work matches.
const RECIPE_LINES_MAX = 700;
export const recipesDir = (dataDir: string) => join(dataDir, "custom", "recipes");
function recipeIndex(dataDir: string): string {
	const dir = recipesDir(dataDir);
	if (!existsSync(dir)) return "";
	const files = readdirSync(dir).map(id => ({ id, file: join(dir, id, "recipe.md") })).filter(r => existsSync(r.file)).map(r => ({ ...r, at: statSync(r.file).mtimeMs })).toSorted((a, b) => b.at - a.at || a.id.localeCompare(b.id));
	const lines: string[] = [];
	let room = RECIPE_LINES_MAX;
	for (const { id, file } of files) {
		const p = parse(readFileSync(file, "utf8"));
		const line = `- ${[id, ...(typeof p === "string" ? [] : [p.meta.name, p.meta.when])].filter(Boolean).join(": ")}`;
		if (line.length + 1 > room) break;
		room -= line.length + 1;
		lines.push(line);
	}
	if (!files.length) return "";
	const more = files.length - lines.length;
	return `## Saved recipes (${dir}/<id>/recipe.md, read it when the work matches, before working it out again; nothing here starts by itself)\n${lines.join("\n")}${more ? `\n+${more} more: grep -ril <word> that folder` : ""}`;
}

const CAP = 12_000;
// A longer body loads on demand, like an OmO skill: its one-line `what` and the path go into every prompt, the body is read when the
// work matches. reply-drafts' 7.4K body rode along in every re-read after a compaction (2026-11-11: 12K of a 46K contract).
export const INLINE_MAX = 400;
const onDemand = (f: FeatureDir) => `${f.what.replace(/\.?\s*$/, ".")} Read that file before use.`;
// Enabled bodies for one audience, one heading per feature, cut like the RULES.md block (marker names where to read the rest).
export function featurePrompt(dataDir: string, role: "orchestrator" | "lanes", warn?: (msg: string) => void, max = CAP, opts: { off?: boolean; recipes?: boolean; compact?: boolean } = {}): string {
	const all = loadFeatureDirs(dataDir, warn).features;
	const mine = all.filter(f => f.enabled && f.body && (f.appliesTo === "all" || f.appliesTo === role || (role === "lanes" && f.appliesTo === "workers")));
	const off = (opts.off ?? true) && role === "orchestrator" ? all.filter(f => !f.enabled && f.setup) : [];
	const offText = off.length ? `\n\nOff until the owner asks (then run the setup; it is the whole onboarding):\n${off.map(f => `- ${f.name}: ${f.what.replace(/\.?\s*$/, ".")} Setup: ${(f.rawSetupLen ?? f.setup!.length) <= INLINE_MAX ? f.setup : `the setup line of ${f.file}`}`).join("\n")}` : "";
	const recipes = (opts.recipes ?? true) ? recipeIndex(dataDir) : "";
	if (!mine.length && !offText) return recipes;
	const text = opts.compact
		? mine.map(f => `- ${f.name} (${f.file}): ${f.body.length <= 120 ? f.body.replace(/\s+/g, " ").trim() : f.what.replace(/\.?\s*$/, ".")}`).join("\n")
		: mine.map(f => `### ${f.name} (${f.file}${f.appliesTo === "workers" ? "; pass this to your task workers in their briefs" : ""})\n${f.body.length <= INLINE_MAX ? f.body : onDemand(f)}`).join("\n\n");
	const body = (text.length > max ? `${text.slice(0, max)}\n[... cut at ${max} characters; read the feature.md named in each heading for the rest]` : text) + offText;
	return `## Features (shipped ones from ${SHIPPED_ROOT}, the owner's own from ${featuresRoot(dataDir)}; same weight as the owner rules above)\n\n${body.trim()}${recipes ? `\n\n${recipes}` : ""}`;
}

export function blockedByFeatures(dataDir: string, command: string, warn?: (msg: string) => void): { reason: string; id: string } | undefined {
	for (const f of loadFeatureDirs(dataDir, warn).features) {
		if (!f.enabled) continue;
		for (const d of f.deny) if (d.re.test(command)) return { reason: d.reason, id: f.id };
	}
	return undefined;
}

