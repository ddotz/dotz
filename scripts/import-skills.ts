import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const GIT_TIMEOUT_MS = 120_000;
const SKIP_DIR_NAMES = new Set([".git", "node_modules", "__pycache__"]);
const SKIP_FILE_NAMES = new Set([".DS_Store"]);

const PLACEHOLDER_USERS = new Set([
	"user", "username", "yourname", "your-name", "your_name", "you", "me",
	"example", "alice", "bob", "charlie", "foo", "bar", "name", "placeholder",
	"runner", "admin", "dev", "developer", "owner", "ubuntu", "root",
]);

const EXAMPLE_EMAIL_DOMAINS = new Set([
	"example.com", "example.org", "example.net", "test.com", "localhost",
	"domain.com", "yourdomain.com", "company.com", "yourcompany.com",
	"acme.com", "email.com", "users.noreply.github.com", "noreply.github.com",
]);

export type SkillFrontmatter = {
	name?: string;
	description?: string;
	alwaysApply?: boolean;
	raw: string;
};

export type DiscoveredSkill = {
	name: string;
	description: string;
	dir: string;
	skillFile: string;
	singleFileOnly: boolean;
	frontmatter: SkillFrontmatter;
	missingName: boolean;
	hadAlwaysApply: boolean;
};

export type DiscoveryResult = {
	skills: DiscoveredSkill[];
	invalid: { file: string; reason: string }[];
	availableRules: string[];
	availableAgents: string[];
	licenseFile: string | null;
};

export type HygieneHit = {
	file: string;
	line: number;
	pattern: string;
	text: string;
};

export type FrictionCategory =
	| "git-pr-merge"
	| "confirmation-autonomy"
	| "done-gate-duplication"
	| "runtime-neutral"
	| "context-budget";

export type FrictionFinding = {
	category: FrictionCategory;
	rule: string;
	file: string;
	line: number;
	match: string;
	suggestion: string;
};

export type SkillOverlap = {
	skill: string;
	existingPack: string;
	existingPath: string;
};

export type SourceProvenance = {
	name: string;
	source: string;
	commit: string | null;
	license: string | null;
	importedAt: string;
	only: string[] | null;
	skills: string[];
	rules: string[];
	agents: string[];
};

export type ImportOptions = {
	source: string;
	name?: string;
	only?: string[];
	ref?: string;
	dest?: string;
	includeRules?: boolean;
	includeAgents?: boolean;
	allowPersonal?: boolean;
	dryRun?: boolean;
	force?: boolean;
};

export type ImportResult = {
	packName: string;
	destDir: string;
	dryRun: boolean;
	provenance: SourceProvenance;
	warnings: string[];
	overlaps: SkillOverlap[];
	friction: FrictionFinding[];
	hygieneHits: HygieneHit[];
	skippedRules: string[];
	skippedAgents: string[];
};

export type TextEntry = { file: string; text: string };

const USAGE = `Usage:
  bun scripts/import-skills.ts <source> [options]

Import external Agent Skills or methodology packs into dotz skill-packs.

Sources:
  owner/repo               GitHub shorthand (clones https://github.com/owner/repo.git)
  https://... | git@...    Git URL (https://, http://, ssh://, git@, file://)
  /path/to/dir             Local repo (skills/<name>/SKILL.md), skills dir, or single skill dir
  /path/to/SKILL.md        Single SKILL.md file

Options:
  --name <pack>            Pack folder name (default: derived from source)
  --only <a,b,c>           Cherry-pick only the named skills (comma-separated)
  --ref <rev>              Git branch, tag, or commit SHA to fetch
  --dest <packs-dir>       Destination packs root (default: $DOTZ_DIR/skill-packs or ~/.dotz/skill-packs)
  --include-rules          Also import upstream rules/*.md (default: false)
  --include-agents         Also import upstream agents/*.md (default: false)
  --allow-personal         Allow import despite personal-value/secret hygiene hits (warns instead of failing)
  --dry-run                Inspect, validate, and report without writing files
  --force                  Overwrite an existing pack folder atomically
  -h, --help               Show this help text

Examples:
  bun scripts/import-skills.ts mattpocock/skills --dry-run
  bun scripts/import-skills.ts mattpocock/skills --only grill-me,prd-to-plan --name mattpocock
  bun scripts/import-skills.ts ./my-skill/SKILL.md --name custom-pack`;

export function defaultPacksDir(): string {
	return join(process.env.DOTZ_DIR ?? join(homedir(), ".dotz"), "skill-packs");
}

function runGit(args: string[], cwd?: string): { ok: boolean; stdout: string; stderr: string } {
	const r = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: 64 * 1024 * 1024,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
	});
	const stderr = (r.stderr || (r.error ? String(r.error) : "")).trim();
	return { ok: r.status === 0, stdout: (r.stdout || "").trim(), stderr };
}

function unquoteYaml(value: string): string {
	const trimmed = value.trim();
	if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

export function parseFrontmatter(text: string): { frontmatter: SkillFrontmatter; body: string } | null {
	const normalized = text.replace(/\r\n/g, "\n");
	const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
	if (!match) return null;
	const raw = match[1] ?? "";
	const body = normalized.slice(match[0].length);
	const lines = raw.split("\n");
	let name: string | undefined;
	let description: string | undefined;
	let alwaysApply: boolean | undefined;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
		if (!kv) continue;
		const key = kv[1]!;
		let val = kv[2]!.trim();

		// Support YAML folded/literal multiline scalars (`>`, `>-`, `|`, `|-`)
		if (/^[>|][+-]?$/.test(val)) {
			const blockLines: string[] = [];
			while (i + 1 < lines.length && (/^[ \t]+/.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) {
				i++;
				blockLines.push(lines[i]!.replace(/^[ \t]+/, ""));
			}
			val = blockLines.join(val.startsWith(">") ? " " : "\n").trim();
		} else {
			val = unquoteYaml(val);
		}

		if (key === "name" && val) name = val;
		else if (key === "description" && val) description = val;
		else if ((key === "alwaysApply" || key === "always_apply") && /^(true|false)$/i.test(val)) {
			alwaysApply = val.toLowerCase() === "true";
		}
	}

	return { frontmatter: { name, description, alwaysApply, raw }, body };
}

export function normalizeSkillMarkdown(text: string, fallbackName: string): { content: string; warnings: string[] } {
	const normalized = text.replace(/\r\n/g, "\n");
	const match = /^---\n([\s\S]*?)\n---(\n|$)/.exec(normalized);
	if (!match) return { content: normalized, warnings: [] };

	const raw = match[1] ?? "";
	const trailing = match[2] ?? "\n";
	const body = normalized.slice(match[0].length);
	const warnings: string[] = [];
	const lines = raw.split("\n");

	let hasName = false;
	const outLines: string[] = [];
	for (const line of lines) {
		if (/^name\s*:\s*\S/.test(line)) hasName = true;
		if (/^(?:alwaysApply|always_apply)\s*:\s*true\b/i.test(line)) {
			warnings.push(`Skill "${fallbackName}" set alwaysApply: true — stripped because dotz skill-packs are strictly on-demand.`);
			continue;
		}
		outLines.push(line);
	}

	if (!hasName) {
		outLines.unshift(`name: ${fallbackName}`);
	}

	return { content: `---\n${outLines.join("\n")}\n---${trailing}${body}`, warnings };
}

function sanitizePackName(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/\.git$/i, "")
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-._]+|[-._]+$/g, "");
	return cleaned || "imported-pack";
}

function validateSafeSegment(name: string, label: string): string {
	const trimmed = name.trim();
	if (!trimmed || trimmed === "." || trimmed === ".." || /[/\\]/.test(trimmed) || trimmed.startsWith(".") || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)) {
		throw new Error(`Invalid ${label} "${name}". Use alphanumeric characters, hyphens, underscores, or dots (cannot start with ".").`);
	}
	return trimmed;
}

function isGitUrl(source: string): boolean {
	return /^(?:https?:\/\/|ssh:\/\/|file:\/\/|git@)/i.test(source);
}

function isGitHubShorthand(source: string): boolean {
	return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source) && !source.startsWith(".") && !existsSync(resolve(source));
}

function derivePackName(source: string, discovered: DiscoveredSkill[]): string {
	if (isGitHubShorthand(source)) {
		const [owner, repo] = source.split("/") as [string, string];
		return sanitizePackName(repo.toLowerCase() === "skills" ? `${owner}-${repo}` : repo);
	}
	if (isGitUrl(source)) {
		const clean = source.replace(/\/+$/, "").replace(/\.git$/i, "");
		const parts = clean.split(/[/:]/).filter(Boolean);
		const repo = parts[parts.length - 1] ?? "imported-pack";
		const owner = parts[parts.length - 2];
		if (repo.toLowerCase() === "skills" && owner && !owner.includes(".")) {
			return sanitizePackName(`${owner}-${repo}`);
		}
		return sanitizePackName(repo);
	}
	const abs = resolve(source);
	if (existsSync(abs) && statSync(abs).isFile()) {
		return sanitizePackName(discovered[0]?.name ?? basename(dirname(abs)));
	}
	return sanitizePackName(basename(abs));
}

function findLicenseFile(rootDir: string): string | null {
	if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) return null;
	const entries = readdirSync(rootDir, { withFileTypes: true })
		.filter(e => e.isFile() && /^(?:LICENSE|COPYING)(?:[._-].*)?$/i.test(e.name))
		.map(e => e.name)
		.sort();
	return entries[0] ? join(rootDir, entries[0]) : null;
}

export function detectLicenseId(licensePath: string | null): string | null {
	if (!licensePath || !existsSync(licensePath)) return null;
	const text = readFileSync(licensePath, "utf8");
	if (/MIT License|Permission is hereby granted, free of charge/i.test(text)) return "MIT";
	if (/Apache License\s*,?\s*Version 2\.0/i.test(text)) return "Apache-2.0";
	if (/ISC License/i.test(text)) return "ISC";
	if (/GNU GENERAL PUBLIC LICENSE\s+Version 3/i.test(text)) return "GPL-3.0";
	if (/Mozilla Public License\s+Version 2\.0/i.test(text)) return "MPL-2.0";
	if (/BSD 3-Clause|neither the name of/i.test(text) && /Redistribution and use in source/i.test(text)) return "BSD-3-Clause";
	if (/Redistribution and use in source and binary forms/i.test(text)) return "BSD-2-Clause";
	if (/The Unlicense|public domain/i.test(text)) return "Unlicense";
	return basename(licensePath);
}

function inspectSkillFile(skillFile: string, singleFileOnly: boolean): { skill?: DiscoveredSkill; invalid?: { file: string; reason: string } } {
	const text = readFileSync(skillFile, "utf8");
	const parsed = parseFrontmatter(text);
	if (!parsed) {
		return { invalid: { file: skillFile, reason: "Missing YAML frontmatter (--- ... ---)" } };
	}
	const { frontmatter } = parsed;
	if (!frontmatter.description || !frontmatter.description.trim()) {
		return { invalid: { file: skillFile, reason: "Frontmatter missing required non-empty 'description'" } };
	}
	const parentName = basename(dirname(skillFile));
	const name = (frontmatter.name?.trim() || parentName).trim();
	if (!name || name === "." || name === sep) {
		return { invalid: { file: skillFile, reason: "Could not determine skill 'name' from frontmatter or directory" } };
	}
	return {
		skill: {
			name,
			description: frontmatter.description.trim(),
			dir: dirname(skillFile),
			skillFile,
			singleFileOnly,
			frontmatter,
			missingName: !frontmatter.name?.trim(),
			hadAlwaysApply: frontmatter.alwaysApply === true,
		},
	};
}

function listMarkdownFiles(dir: string): string[] {
	if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter(e => e.isFile() && e.name.endsWith(".md"))
		.map(e => join(dir, e.name))
		.sort();
}

function scanSkillsRoot(searchDir: string, skills: DiscoveredSkill[], invalid: { file: string; reason: string }[]): void {
	const entries = readdirSync(searchDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (!entry.isDirectory() || SKIP_DIR_NAMES.has(entry.name) || entry.name.startsWith(".")) continue;
		const subDir = join(searchDir, entry.name);
		const directSkill = join(subDir, "SKILL.md");
		if (existsSync(directSkill) && statSync(directSkill).isFile()) {
			const res = inspectSkillFile(directSkill, false);
			if (res.skill) skills.push(res.skill);
			else if (res.invalid) invalid.push(res.invalid);
		}
	}
}

export function discoverSkills(sourcePath: string): DiscoveryResult {
	const abs = resolve(sourcePath);
	if (!existsSync(abs)) throw new Error(`Source path does not exist: ${abs}`);
	const st = statSync(abs);

	const skills: DiscoveredSkill[] = [];
	const invalid: { file: string; reason: string }[] = [];

	if (st.isFile()) {
		if (basename(abs) !== "SKILL.md") {
			throw new Error(`Single-file source must be a SKILL.md file (got "${basename(abs)}")`);
		}
		const res = inspectSkillFile(abs, true);
		if (res.skill) skills.push(res.skill);
		else if (res.invalid) invalid.push(res.invalid);
		return { skills, invalid, availableRules: [], availableAgents: [], licenseFile: findLicenseFile(dirname(abs)) };
	}

	const rootSkill = join(abs, "SKILL.md");
	const skillsSubdir = join(abs, "skills");
	if (existsSync(rootSkill) && statSync(rootSkill).isFile()) {
		const res = inspectSkillFile(rootSkill, false);
		if (res.skill) skills.push(res.skill);
		else if (res.invalid) invalid.push(res.invalid);
	} else if (existsSync(skillsSubdir) && statSync(skillsSubdir).isDirectory()) {
		scanSkillsRoot(skillsSubdir, skills, invalid);
	} else {
		scanSkillsRoot(abs, skills, invalid);
	}

	const availableRules = listMarkdownFiles(join(abs, "rules"));
	const availableAgents = listMarkdownFiles(join(abs, "agents"));
	const licenseFile = findLicenseFile(abs);

	return { skills, invalid, availableRules, availableAgents, licenseFile };
}

function collectTextEntries(rootDir: string): TextEntry[] {
	const entries: TextEntry[] = [];
	const walk = (dir: string) => {
		for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(dir, e.name);
			if (e.isSymbolicLink()) continue;
			if (e.isDirectory()) {
				if (!SKIP_DIR_NAMES.has(e.name)) walk(full);
				continue;
			}
			if (SKIP_FILE_NAMES.has(e.name)) continue;
			const buf = readFileSync(full);
			if (buf.includes(0)) continue; // skip binary files
			entries.push({ file: relative(rootDir, full).split(sep).join("/"), text: buf.toString("utf8") });
		}
	};
	walk(rootDir);
	return entries;
}

export function scanHygiene(target: string | readonly TextEntry[]): HygieneHit[] {
	const files = typeof target === "string" ? collectTextEntries(target) : target;
	const hits: HygieneHit[] = [];

	const SHARED_SSH_DOMAINS = new Set(["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"]);
	const macHomeRe = /\/Users\/([A-Za-z0-9._-]+)/g;
	const linuxHomeRe = /\/home\/([A-Za-z0-9._-]+)/g;
	const winHomeRe = /\b[Cc]:\\+Users\\+([A-Za-z0-9._-]+)/g;
	const emailRe = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
	const cfHexRe = /(?<![0-9a-fA-F])[0-9a-f]{32}(?![0-9a-fA-F])/g;
	const privKeyRe = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;

	for (const { file, text } of files) {
		const lines = text.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const lineText = lines[i] ?? "";
			const lineNum = i + 1;

			for (const m of lineText.matchAll(macHomeRe)) {
				const user = (m[1] ?? "").toLowerCase();
				if (!PLACEHOLDER_USERS.has(user)) {
					hits.push({ file, line: lineNum, pattern: "personal-path-macos", text: m[0] });
				}
			}
			for (const m of lineText.matchAll(linuxHomeRe)) {
				const user = (m[1] ?? "").toLowerCase();
				if (!PLACEHOLDER_USERS.has(user)) {
					hits.push({ file, line: lineNum, pattern: "personal-path-linux", text: m[0] });
				}
			}
			for (const m of lineText.matchAll(winHomeRe)) {
				const user = (m[1] ?? "").toLowerCase();
				if (!PLACEHOLDER_USERS.has(user)) {
					hits.push({ file, line: lineNum, pattern: "personal-path-windows", text: m[0] });
				}
			}
			for (const m of lineText.matchAll(emailRe)) {
				const domain = (m[1] ?? "").toLowerCase();
				const local = m[0].slice(0, m[0].indexOf("@")).toLowerCase();
				if (local === "git" && SHARED_SSH_DOMAINS.has(domain)) continue;
				if (!EXAMPLE_EMAIL_DOMAINS.has(domain) && !domain.endsWith(".example.com") && !domain.endsWith(".example")) {
					hits.push({ file, line: lineNum, pattern: "personal-email", text: m[0] });
				}
			}
			for (const m of lineText.matchAll(cfHexRe)) {
				const hex = m[0];
				if (/^(.)\1{31}$/.test(hex)) continue; // skip 000...0 or fff...f
				hits.push({ file, line: lineNum, pattern: "cloudflare-or-32hex-id", text: hex });
			}
			for (const m of lineText.matchAll(privKeyRe)) {
				hits.push({ file, line: lineNum, pattern: "private-key-header", text: m[0] });
			}
		}
	}
	return hits;
}

type FrictionPattern = {
	category: FrictionCategory;
	rule: string;
	regex: RegExp;
	suggestion: string;
};

const FRICTION_PATTERNS: FrictionPattern[] = [
	{
		category: "git-pr-merge",
		rule: "git-push",
		regex: /\bgit\s+push\b/gi,
		suggestion: "Remove automatic git push instructions; dotz lanes never push unless explicitly requested by the owner.",
	},
	{
		category: "git-pr-merge",
		rule: "gh-pr-create",
		regex: /\bgh\s+pr\s+(?:create|merge)\b/gi,
		suggestion: "Replace PR creation/merge instructions with dotz_merge or require explicit owner request.",
	},
	{
		category: "git-pr-merge",
		rule: "direct-git-merge",
		regex: /\bgit\s+merge\b/gi,
		suggestion: "Verify whether this should defer to dotz_merge for lane integration.",
	},
	{
		category: "confirmation-autonomy",
		rule: "ask-before-every-step",
		regex: /\b(?:ask\s+(?:the\s+)?user\s+before\s+(?:every|each)\s+step|ask\s+before\s+(?:proceeding|every\s+step|each\s+step)|always\s+ask\s+(?:the\s+)?user\s+(?:for\s+)?(?:confirmation|permission|approval)|wait\s+for\s+(?:the\s+)?user(?:'s)?\s+(?:approval|confirmation)\s+before\s+(?:proceeding|continuing|every|each)|confirm\s+with\s+(?:the\s+)?user\s+before\s+(?:every|each|proceeding))\b/gi,
		suggestion: "Strip repetitive mid-task confirmation pauses that conflict with dotz-core autonomy (keep intentional upfront alignment like /grill-me).",
	},
	{
		category: "done-gate-duplication",
		rule: "generic-done-gate-boilerplate",
		regex: /\b(?:always\s+run\s+(?:all\s+)?tests\s+(?:and\s+lint(?:er)?\s+)?before\s+(?:finishing|completing|committing)|make\s+sure\s+all\s+tests,?\s+lint(?:ing)?,?\s+and\s+build\s+pass)\b/gi,
		suggestion: "Strip generic test/lint/build reminder boilerplate already enforced by done-gate; keep only domain-specific verification.",
	},
	{
		category: "runtime-neutral",
		rule: "claude-home-path",
		regex: /~\/\.claude\b|\$HOME\/\.claude\b|(?:^|[\s`'"/])\.claude\/(?:skills|commands|agents|settings)\b/g,
		suggestion: "Replace ~/.claude path assumptions with runtime-neutral phrasing; dotz mounts packs across omp/claude/agy.",
	},
	{
		category: "runtime-neutral",
		rule: "claude-or-cursor-tool",
		regex: /\b(?:TodoWrite|AskUserQuestion|NotebookEdit|MultiEdit|ExitPlanMode|EnterPlanMode)\b|(?:^|[\s`'"])(?:\.cursorrules|\.cursor\/(?:rules|mdc)?)\b/g,
		suggestion: "Replace Claude/Cursor-specific tool or config names with runtime-neutral phrasing.",
	},
	{
		category: "runtime-neutral",
		rule: "hardcoded-model-name",
		regex: /\b(?:claude-(?:3(?:\.[57])?|sonnet-4|opus-4|haiku-4)[a-z0-9.-]*|gpt-(?:4o|4\.1|4\.5|5)[a-z0-9.-]*|o[134]-(?:mini|pro|preview)|gemini-[23]\.[05]-[a-z0-9.-]+)\b/gi,
		suggestion: "Remove hardcoded model names; dotz routes models via configured roles and runtimes.",
	},
	{
		category: "context-budget",
		rule: "always-apply",
		regex: /^(?:alwaysApply|always_apply)\s*:\s*true\b/gim,
		suggestion: "Keep skills strictly on-demand; do not enable alwaysApply.",
	},
];

export function detectDotzFriction(target: string | readonly TextEntry[]): FrictionFinding[] {
	const allFiles = typeof target === "string" ? collectTextEntries(target) : target;
	const mdFiles = allFiles.filter(f => f.file.endsWith(".md") && basename(f.file) !== "adapt-notes.md");
	const findings: FrictionFinding[] = [];

	for (const { file, text } of mdFiles) {
		const lines = text.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const lineText = lines[i] ?? "";
			const lineNum = i + 1;
			for (const pat of FRICTION_PATTERNS) {
				const re = new RegExp(pat.regex.source, pat.regex.flags);
				for (const m of lineText.matchAll(re)) {
					findings.push({
						category: pat.category,
						rule: pat.rule,
						file,
						line: lineNum,
						match: m[0],
						suggestion: pat.suggestion,
					});
				}
			}
		}
	}
	return findings;
}

export function detectOverlaps(destRoot: string, currentPackName: string, skillNames: readonly string[]): SkillOverlap[] {
	if (!existsSync(destRoot) || !statSync(destRoot).isDirectory()) return [];
	const wanted = new Set(skillNames);
	const overlaps: SkillOverlap[] = [];

	for (const packEntry of readdirSync(destRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		if (!packEntry.isDirectory() || packEntry.name.startsWith(".") || packEntry.name === currentPackName) continue;
		const skillsDir = join(destRoot, packEntry.name, "skills");
		if (!existsSync(skillsDir) || !statSync(skillsDir).isDirectory()) continue;
		for (const skillEntry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			if (!skillEntry.isDirectory() || !wanted.has(skillEntry.name)) continue;
			const existingSkillFile = join(skillsDir, skillEntry.name, "SKILL.md");
			if (existsSync(existingSkillFile)) {
				overlaps.push({
					skill: skillEntry.name,
					existingPack: packEntry.name,
					existingPath: existingSkillFile,
				});
			}
		}
	}
	return overlaps;
}

function copyTree(srcDir: string, destDir: string, rootBoundary: string): void {
	mkdirSync(destDir, { recursive: true });
	for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
		if (SKIP_DIR_NAMES.has(entry.name) || SKIP_FILE_NAMES.has(entry.name)) continue;
		const srcPath = join(srcDir, entry.name);
		const destPath = join(destDir, entry.name);
		const lstat = lstatSync(srcPath);
		if (lstat.isSymbolicLink()) {
			throw new Error(`Refusing to import symbolic link: ${relative(rootBoundary, srcPath)}`);
		}
		if (lstat.isDirectory()) {
			copyTree(srcPath, destPath, rootBoundary);
		} else if (lstat.isFile()) {
			writeFileSync(destPath, readFileSync(srcPath));
			chmodSync(destPath, (lstat.mode & 0o111) === 0 ? 0o644 : 0o755);
		}
	}
}

function renderAdaptNotes(params: {
	provenance: SourceProvenance;
	overlaps: SkillOverlap[];
	friction: FrictionFinding[];
	warnings: string[];
	skippedRules: string[];
	skippedAgents: string[];
}): string {
	const { provenance, overlaps, friction, warnings, skippedRules, skippedAgents } = params;
	const lines: string[] = [
		`# Adapt Notes: ${provenance.name}`,
		"",
		"> Internal dotz adaptation log (not loaded into agent prompts).",
		"",
		"## Import Summary",
		`- **Source**: \`${provenance.source}\``,
		`- **Commit**: ${provenance.commit ? `\`${provenance.commit}\`` : "n/a (non-git local source)"}`,
		`- **License**: ${provenance.license ?? "none detected"}`,
		`- **Imported At**: ${provenance.importedAt}`,
		`- **Cherry-pick (\`--only\`)**: ${provenance.only ? provenance.only.join(", ") : "all discovered"}`,
		`- **Skills (${provenance.skills.length})**: ${provenance.skills.join(", ")}`,
		`- **Rules (${provenance.rules.length})**: ${provenance.rules.length ? provenance.rules.join(", ") : "none"}`,
		`- **Agents (${provenance.agents.length})**: ${provenance.agents.length ? provenance.agents.join(", ") : "none"}`,
	];

	if (skippedRules.length) {
		lines.push(`- **Skipped upstream rules** (pass \`--include-rules\` to import): ${skippedRules.join(", ")}`);
	}
	if (skippedAgents.length) {
		lines.push(`- **Skipped upstream agents** (pass \`--include-agents\` to import): ${skippedAgents.join(", ")}`);
	}

	if (warnings.length) {
		lines.push("", "## Import Warnings");
		for (const w of warnings) lines.push(`- ${w}`);
	}

	if (overlaps.length) {
		lines.push("", "## Skill Overlaps with Sibling Packs");
		for (const o of overlaps) {
			lines.push(`- \`${o.skill}\` already exists in pack \`${o.existingPack}\` (\`${o.existingPath}\`) — resolve duplicate role explicitly instead of stacking competing skills.`);
		}
	}

	lines.push("", "## Automated dotz Friction Findings");
	if (friction.length === 0) {
		lines.push("- None detected by automated heuristics. Still review each `SKILL.md` manually against the checklist below.");
	} else {
		for (const f of friction) {
			lines.push(`- [ ] \`${f.file}:${f.line}\` (**${f.category}** / \`${f.rule}\`): matched \`${f.match}\` — ${f.suggestion}`);
		}
	}

	lines.push(
		"",
		"## dotz 5-Point Optimization Checklist",
		"- [ ] **1. Git / PR / Merge**: Lanes merge via `dotz_merge`; remove any unrequested `git push`, `gh pr create`, or direct merge instructions.",
		"- [ ] **2. Confirmation vs Autonomy**: Strip repetitive mid-task confirmation pauses that fight `dotz-core` autonomy; preserve intentional upfront alignment skills (e.g. `/grill-me`).",
		"- [ ] **3. No `done-gate` duplication**: Strip generic test/lint/build reminder boilerplate already enforced by `done-gate`; keep only domain judgment.",
		"- [ ] **4. Runtime-neutral phrasing**: Replace Cursor/Claude-only tool names, `~/.claude` path assumptions, and hardcoded model names with neutral phrasing.",
		"- [ ] **5. Context budget & role overlap**: Verify every skill stays strictly on-demand (no `alwaysApply: true`) and resolve any overlaps with existing packs.",
		"",
		"## Edit Trail",
		"| File | Change | Reason |",
		"| --- | --- | --- |",
		"| _(record edits here after reviewing)_ | | |",
		"",
	);

	return lines.join("\n");
}

function resolveGitSource(url: string, ref: string | undefined): { dir: string; commit: string; cleanup: () => void } {
	const cloneDir = mkdtempSync(join(tmpdir(), "dotz-import-clone-"));
	const cleanup = () => rmSync(cloneDir, { recursive: true, force: true });

	try {
		if (!ref) {
			const res = runGit(["clone", "--depth", "1", "--quiet", url, cloneDir]);
			if (!res.ok) throw new Error(`git clone failed for "${url}": ${res.stderr}`);
		} else {
			const branchClone = runGit(["clone", "--depth", "1", "--branch", ref, "--quiet", url, cloneDir]);
			if (!branchClone.ok) {
				rmSync(cloneDir, { recursive: true, force: true });
				mkdirSync(cloneDir, { recursive: true });
				const init = runGit(["init", "-q"], cloneDir);
				if (!init.ok) throw new Error(`git init failed: ${init.stderr}`);
				const addRemote = runGit(["remote", "add", "origin", url], cloneDir);
				if (!addRemote.ok) throw new Error(`git remote add failed: ${addRemote.stderr}`);
				let fetched = runGit(["fetch", "--depth", "1", "origin", ref], cloneDir);
				if (!fetched.ok) fetched = runGit(["fetch", "origin"], cloneDir);
				if (!fetched.ok) throw new Error(`git fetch failed for "${url}" ref "${ref}": ${fetched.stderr}`);
				const targetRef = runGit(["rev-parse", "--verify", "FETCH_HEAD"], cloneDir).ok && runGit(["cat-file", "-t", ref], cloneDir).ok ? ref : "FETCH_HEAD";
				const checkout = runGit(["checkout", "--quiet", targetRef], cloneDir);
				if (!checkout.ok) {
					const fallback = runGit(["checkout", "--quiet", ref], cloneDir);
					if (!fallback.ok) throw new Error(`git checkout "${ref}" failed: ${fallback.stderr}`);
				}
			}
		}
		const rev = runGit(["rev-parse", "HEAD"], cloneDir);
		if (!rev.ok || !rev.stdout) throw new Error(`Could not resolve HEAD commit for "${url}": ${rev.stderr}`);
		return { dir: cloneDir, commit: rev.stdout, cleanup };
	} catch (e) {
		cleanup();
		throw e;
	}
}

function resolveSource(source: string, ref?: string): { rootPath: string; commit: string | null; cleanup: () => void } {
	if (isGitHubShorthand(source)) {
		const url = `https://github.com/${source}.git`;
		const cloned = resolveGitSource(url, ref);
		return { rootPath: cloned.dir, commit: cloned.commit, cleanup: cloned.cleanup };
	}
	if (isGitUrl(source)) {
		const cloned = resolveGitSource(source, ref);
		return { rootPath: cloned.dir, commit: cloned.commit, cleanup: cloned.cleanup };
	}

	const abs = resolve(source);
	if (!existsSync(abs)) {
		throw new Error(`Source not found: "${source}". Pass a local path, GitHub shorthand (owner/repo), or git URL.`);
	}

	const st = statSync(abs);
	if (st.isDirectory() && existsSync(join(abs, ".git"))) {
		if (ref) {
			const cloned = resolveGitSource(`file://${abs}`, ref);
			return { rootPath: cloned.dir, commit: cloned.commit, cleanup: cloned.cleanup };
		}
		const rev = runGit(["rev-parse", "HEAD"], abs);
		return { rootPath: abs, commit: rev.ok && rev.stdout ? rev.stdout : null, cleanup: () => {} };
	}

	if (ref) {
		throw new Error(`--ref "${ref}" was specified, but "${source}" is not a git repository.`);
	}
	return { rootPath: abs, commit: null, cleanup: () => {} };
}

export function importSkills(options: ImportOptions): ImportResult {
	const destRoot = resolve(options.dest ?? defaultPacksDir());
	const resolved = resolveSource(options.source, options.ref);

	try {
		const discovered = discoverSkills(resolved.rootPath);
		if (discovered.skills.length === 0) {
			const reasons = discovered.invalid.map(i => `  - ${i.file}: ${i.reason}`).join("\n");
			throw new Error(
				`No valid skills found in "${options.source}".${reasons ? `\nInvalid SKILL.md files:\n${reasons}` : ""}`,
			);
		}

		const byName = new Map<string, DiscoveredSkill>();
		for (const s of discovered.skills) {
			validateSafeSegment(s.name, "skill name");
			if (byName.has(s.name)) {
				throw new Error(`Duplicate skill name "${s.name}" discovered inside source "${options.source}".`);
			}
			byName.set(s.name, s);
		}

		let selectedSkills: DiscoveredSkill[];
		let normalizedOnly: string[] | null = null;
		if (options.only && options.only.length > 0) {
			normalizedOnly = [...new Set(options.only.map(s => s.trim()).filter(Boolean))];
			const missing = normalizedOnly.filter(name => !byName.has(name));
			if (missing.length > 0) {
				const available = [...byName.keys()].sort().join(", ");
				throw new Error(
					`Requested skill(s) not found in "${options.source}": ${missing.join(", ")}. Available skills: ${available}`,
				);
			}
			selectedSkills = normalizedOnly.map(name => byName.get(name)!);
		} else {
			selectedSkills = [...discovered.skills].sort((a, b) => a.name.localeCompare(b.name));
		}

		const packName = validateSafeSegment(options.name ?? derivePackName(options.source, selectedSkills), "pack name");
		const targetDir = join(destRoot, packName);

		if (!options.dryRun && existsSync(targetDir) && !options.force) {
			throw new Error(
				`Destination pack already exists: ${targetDir}. Re-import under a different --name or pass --force after inspecting changes.`,
			);
		}

		const warnings: string[] = [];
		for (const inv of discovered.invalid) {
			warnings.push(`Skipped invalid SKILL.md (${inv.file}): ${inv.reason}`);
		}

		const selectedRules = options.includeRules ? discovered.availableRules : [];
		const selectedAgents = options.includeAgents ? discovered.availableAgents : [];
		const skippedRules = options.includeRules ? [] : discovered.availableRules.map(f => basename(f));
		const skippedAgents = options.includeAgents ? [] : discovered.availableAgents.map(f => basename(f));

		const stageRoot = options.dryRun
			? mkdtempSync(join(tmpdir(), `dotz-dryrun-${packName}-`))
			: (mkdirSync(destRoot, { recursive: true }), mkdtempSync(join(destRoot, `.${packName}.tmp-`)));

		try {
			const stageSkillsDir = join(stageRoot, "skills");
			mkdirSync(stageSkillsDir, { recursive: true });

			for (const skill of selectedSkills) {
				const destSkillDir = join(stageSkillsDir, skill.name);
				if (skill.singleFileOnly) {
					mkdirSync(destSkillDir, { recursive: true });
					writeFileSync(join(destSkillDir, "SKILL.md"), readFileSync(skill.skillFile, "utf8"));
				} else {
					copyTree(skill.dir, destSkillDir, resolved.rootPath);
				}

				const skillMdPath = join(destSkillDir, "SKILL.md");
				const rawMd = readFileSync(skillMdPath, "utf8");
				const norm = normalizeSkillMarkdown(rawMd, skill.name);
				warnings.push(...norm.warnings);
				writeFileSync(skillMdPath, norm.content);
			}

			if (selectedRules.length > 0) {
				const rulesDir = join(stageRoot, "rules");
				mkdirSync(rulesDir, { recursive: true });
				for (const r of selectedRules) {
					writeFileSync(join(rulesDir, basename(r)), readFileSync(r));
				}
			}

			if (selectedAgents.length > 0) {
				const agentsDir = join(stageRoot, "agents");
				mkdirSync(agentsDir, { recursive: true });
				for (const a of selectedAgents) {
					writeFileSync(join(agentsDir, basename(a)), readFileSync(a));
				}
			}

			if (discovered.licenseFile) {
				writeFileSync(join(stageRoot, basename(discovered.licenseFile)), readFileSync(discovered.licenseFile));
			}

			const hygieneHits = scanHygiene(stageRoot);
			if (hygieneHits.length > 0) {
				const detail = hygieneHits.map(h => `  - ${h.file}:${h.line} [${h.pattern}]: ${h.text}`).join("\n");
				if (!options.allowPersonal) {
					throw new Error(
						`Hygiene scan failed — personal values or secrets detected (destination untouched):\n${detail}\nPass --allow-personal to override.`,
					);
				}
				warnings.push(`Hygiene scan found ${hygieneHits.length} personal/secret hit(s), allowed via --allow-personal.`);
			}

			const skillNames = selectedSkills.map(s => s.name);
			const overlaps = detectOverlaps(destRoot, packName, skillNames);
			for (const o of overlaps) {
				warnings.push(`Overlap: skill "${o.skill}" already exists in sibling pack "${o.existingPack}" (${o.existingPath}).`);
			}

			const friction = detectDotzFriction(stageRoot);
			const provenance: SourceProvenance = {
				name: packName,
				source: options.source,
				commit: resolved.commit,
				license: detectLicenseId(discovered.licenseFile),
				importedAt: new Date().toISOString(),
				only: normalizedOnly,
				skills: skillNames,
				rules: selectedRules.map(f => basename(f)),
				agents: selectedAgents.map(f => basename(f)),
			};

			if (options.dryRun) {
				rmSync(stageRoot, { recursive: true, force: true });
				return {
					packName,
					destDir: targetDir,
					dryRun: true,
					provenance,
					warnings,
					overlaps,
					friction,
					hygieneHits,
					skippedRules,
					skippedAgents,
				};
			}

			writeFileSync(join(stageRoot, "source.json"), `${JSON.stringify(provenance, null, 2)}\n`);
			writeFileSync(
				join(stageRoot, "adapt-notes.md"),
				renderAdaptNotes({ provenance, overlaps, friction, warnings, skippedRules, skippedAgents }),
			);

			if (existsSync(targetDir)) {
				const backupDir = join(destRoot, `.${packName}.old-${process.pid}-${Date.now()}`);
				renameSync(targetDir, backupDir);
				try {
					renameSync(stageRoot, targetDir);
				} catch (swapErr) {
					renameSync(backupDir, targetDir);
					throw swapErr;
				}
				rmSync(backupDir, { recursive: true, force: true });
			} else {
				renameSync(stageRoot, targetDir);
			}

			return {
				packName,
				destDir: targetDir,
				dryRun: false,
				provenance,
				warnings,
				overlaps,
				friction,
				hygieneHits,
				skippedRules,
				skippedAgents,
			};
		} catch (e) {
			rmSync(stageRoot, { recursive: true, force: true });
			throw e;
		}
	} finally {
		resolved.cleanup();
	}
}

export function parseCliArgs(argv: readonly string[]): { help: true } | { help: false; options: ImportOptions } {
	let source: string | undefined;
	let name: string | undefined;
	let only: string[] | undefined;
	let ref: string | undefined;
	let dest: string | undefined;
	let includeRules = false;
	let includeAgents = false;
	let allowPersonal = false;
	let dryRun = false;
	let force = false;

	const takeValue = (flag: string, inline: string | undefined, idx: number): [string, number] => {
		if (inline !== undefined) {
			if (!inline) throw new Error(`${flag} requires a value`);
			return [inline, idx];
		}
		const next = argv[idx + 1];
		if (!next || next.startsWith("-")) throw new Error(`${flag} requires a value`);
		return [next, idx + 1];
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "-h" || arg === "--help") return { help: true };

		const eq = arg.indexOf("=");
		const flag = eq > 0 && arg.startsWith("--") ? arg.slice(0, eq) : arg;
		const inline = eq > 0 && arg.startsWith("--") ? arg.slice(eq + 1) : undefined;

		if (flag === "--name") {
			[name, i] = takeValue(flag, inline, i);
		} else if (flag === "--only") {
			let raw: string;
			[raw, i] = takeValue(flag, inline, i);
			only = raw.split(",").map(s => s.trim()).filter(Boolean);
			if (only.length === 0) throw new Error("--only requires at least one skill name");
		} else if (flag === "--ref") {
			[ref, i] = takeValue(flag, inline, i);
		} else if (flag === "--dest") {
			[dest, i] = takeValue(flag, inline, i);
		} else if (flag === "--include-rules") {
			includeRules = true;
		} else if (flag === "--include-agents") {
			includeAgents = true;
		} else if (flag === "--allow-personal") {
			allowPersonal = true;
		} else if (flag === "--dry-run") {
			dryRun = true;
		} else if (flag === "--force") {
			force = true;
		} else if (arg.startsWith("-")) {
			throw new Error(`Unknown option: ${arg}`);
		} else if (!source) {
			source = arg;
		} else {
			throw new Error(`Unexpected positional argument: ${arg}`);
		}
	}

	if (!source) throw new Error("Missing required <source> argument");
	return {
		help: false,
		options: { source, name, only, ref, dest, includeRules, includeAgents, allowPersonal, dryRun, force },
	};
}

function formatSummary(res: ImportResult): string {
	const lines: string[] = [];
	const prefix = res.dryRun ? "[dry-run] Would import" : "Imported";
	lines.push(`${prefix} pack "${res.packName}" -> ${res.destDir}`);
	lines.push(`  skills (${res.provenance.skills.length}): ${res.provenance.skills.join(", ")}`);
	if (res.provenance.rules.length) lines.push(`  rules (${res.provenance.rules.length}): ${res.provenance.rules.join(", ")}`);
	if (res.provenance.agents.length) lines.push(`  agents (${res.provenance.agents.length}): ${res.provenance.agents.join(", ")}`);
	if (res.provenance.commit) lines.push(`  commit: ${res.provenance.commit}`);
	if (res.provenance.license) lines.push(`  license: ${res.provenance.license}`);
	if (res.skippedRules.length) lines.push(`  note: skipped ${res.skippedRules.length} upstream rule(s) (pass --include-rules to import)`);
	if (res.skippedAgents.length) lines.push(`  note: skipped ${res.skippedAgents.length} upstream agent(s) (pass --include-agents to import)`);
	if (res.warnings.length) {
		lines.push("  warnings:");
		for (const w of res.warnings) lines.push(`    - ${w}`);
	}
	if (res.friction.length) {
		lines.push(`  dotz friction findings: ${res.friction.length} (review adapt-notes.md)`);
	}
	return lines.join("\n");
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
	try {
		const parsed = parseCliArgs(process.argv.slice(2));
		if (parsed.help) {
			console.log(USAGE);
			process.exit(0);
		} else {
			const result = importSkills(parsed.options);
			console.log(formatSummary(result));
		}
	} catch (e) {
		console.error(`import-skills: ${(e as Error).message}`);
		process.exit(1);
	}
}
