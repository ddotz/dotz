// Optional per-project verification hook (universal done-gate for non-coding and general projects).
// Projects opt in via `verify` in projects.json / channels.json / project-info.json, or via a standard `verify.ts` / `verify.sh`
// (or `.dotz/verify.ts` / `.dotz/verify.sh`) contract in the project folder. Unregistered projects incur zero overhead (no spawn).
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DATA_DIR } from "./config.ts";
import { maskSecrets } from "./public-scrub.ts";
import { runLimited } from "./run-limited.ts";

export type VerifyTrigger = "done" | "outbound";

export type VerifySpec = {
	argv: string[];
	source: string;
	cwd: string;
};

export type VerifyResult = {
	ok: boolean;
	exitCode: number;
	timedOut: boolean;
	source: string;
	summary: string;
	durationMs: number;
};

export const VERIFY_TIMEOUT_MS = 30_000;
const VERIFY_TIMEOUT_MAX_MS = 120_000;
const SUMMARY_MAX_CHARS = 1000;
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const CONTRACT_FILES = ["verify.ts", "verify.sh", ".dotz/verify.ts", ".dotz/verify.sh"] as const;

function readJsonObj(file: string): Record<string, unknown> | undefined {
	if (!existsSync(file)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
	} catch {
		// malformed optional config is ignored
		return undefined;
	}
}

function normalizeKey(raw?: string): string | undefined {
	const t = raw?.trim();
	if (!t) return undefined;
	if (/^(?:ch:|dir:)/.test(t)) return t;
	if (/^\d+$/.test(t)) return `ch:${t}`;
	return t;
}

function configuredCommand(dataDir: string, keys: string[]): { command: string; source: string } | undefined {
	const projectsAll = readJsonObj(join(dataDir, "projects.json"));
	const projects = projectsAll?.projects && typeof projectsAll.projects === "object" && !Array.isArray(projectsAll.projects)
		? (projectsAll.projects as Record<string, unknown>)
		: undefined;
	if (projects) {
		for (const k of keys) {
			const rec = projects[k] as Record<string, unknown> | undefined;
			if (typeof rec?.verify === "string" && rec.verify.trim()) return { command: rec.verify.trim(), source: `projects.json (${k})` };
		}
	}

	const channelsAll = readJsonObj(join(dataDir, "channels.json"));
	const guards = channelsAll?.guards && typeof channelsAll.guards === "object" && !Array.isArray(channelsAll.guards)
		? (channelsAll.guards as Record<string, unknown>)
		: undefined;
	if (guards) {
		for (const k of keys) {
			const bare = k.startsWith("ch:") ? k.slice(3) : k;
			for (const candidate of bare !== k ? [k, bare] : [k]) {
				const rec = guards[candidate] as Record<string, unknown> | undefined;
				if (typeof rec?.verify === "string" && rec.verify.trim()) return { command: rec.verify.trim(), source: `channels.json (${candidate})` };
			}
		}
	}

	const infoAll = readJsonObj(join(dataDir, "project-info.json"));
	if (infoAll) {
		for (const k of keys) {
			const rec = infoAll[k] as Record<string, unknown> | undefined;
			if (typeof rec?.verify === "string" && rec.verify.trim()) return { command: rec.verify.trim(), source: `project-info.json (${k})` };
		}
	}
	return undefined;
}

/** Resolves an optional verify command or folder contract (`verify.ts` / `verify.sh`). Returns undefined when unregistered. */
export function resolveProjectVerify(opts: { dataDir?: string; projectKey?: string; cwd?: string }): VerifySpec | undefined {
	const dataDir = opts.dataDir ?? DATA_DIR;
	const keys: string[] = [];
	const norm = normalizeKey(opts.projectKey);
	if (norm) keys.push(norm);
	const absCwd = opts.cwd ? resolve(opts.cwd) : undefined;
	if (absCwd) keys.push(`dir:${absCwd}`);

	if (keys.length) {
		const configured = configuredCommand(dataDir, keys);
		if (configured) {
			const workCwd = absCwd && existsSync(absCwd) ? absCwd : dataDir;
			return { argv: ["sh", "-c", configured.command], source: configured.source, cwd: workCwd };
		}
	}

	if (absCwd && existsSync(absCwd)) {
		for (const rel of CONTRACT_FILES) {
			const full = join(absCwd, rel);
			const st = statSync(full, { throwIfNoEntry: false });
			if (!st?.isFile()) continue;
			const argv = rel.endsWith(".ts") ? [process.execPath, full] : ["sh", full];
			return { argv, source: rel, cwd: absCwd };
		}
	}
	return undefined;
}

function summarizeOutput(stdout: string, stderr: string, exitCode: number, timedOut: boolean, timeoutMs: number): string {
	const raw = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n").replace(ANSI_RE, "").trim();
	const masked = raw ? maskSecrets(raw).text : "";
	const clipped = masked.length > SUMMARY_MAX_CHARS ? `${masked.slice(0, SUMMARY_MAX_CHARS)}…` : masked;
	if (timedOut) {
		const sec = Math.max(1, Math.round(timeoutMs / 1000));
		return clipped ? `timed out after ${sec}s: ${clipped}` : `timed out after ${sec}s`;
	}
	if (exitCode === 0) return clipped || "exit 0";
	return clipped ? `exit ${exitCode}: ${clipped}` : `exit ${exitCode} (no output)`;
}

/**
 * Runs the project's registered verify hook with a bounded timeout.
 * Returns undefined immediately (zero overhead) when no verify hook is registered for the project.
 */
export async function runProjectVerify(opts: {
	dataDir?: string;
	projectKey?: string;
	cwd?: string;
	trigger: VerifyTrigger;
	reportText?: string;
	timeoutMs?: number;
}): Promise<VerifyResult | undefined> {
	const spec = resolveProjectVerify(opts);
	if (!spec) return undefined;

	const envTimeout = Number(process.env.DOTZ_VERIFY_TIMEOUT_MS);
	const rawTimeout = opts.timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : VERIFY_TIMEOUT_MS);
	const timeoutMs = Math.max(50, Math.min(rawTimeout, VERIFY_TIMEOUT_MAX_MS));

	const started = Date.now();
	const ran = await runLimited(spec.argv, timeoutMs, {
		cwd: spec.cwd,
		env: {
			...process.env,
			DOTZ_VERIFY_PROJECT: normalizeKey(opts.projectKey) ?? "",
			DOTZ_VERIFY_TRIGGER: opts.trigger,
			DOTZ_VERIFY_CWD: spec.cwd,
			DOTZ_VERIFY_REPORT: (opts.reportText ?? "").slice(0, 2000),
		},
	});
	const durationMs = Date.now() - started;
	const ok = !ran.timedOut && ran.code === 0;
	return {
		ok,
		exitCode: ran.code,
		timedOut: ran.timedOut,
		source: spec.source,
		summary: summarizeOutput(ran.stdout, ran.stderr, ran.code, ran.timedOut, timeoutMs),
		durationMs,
	};
}

/** Formats a bounce note sent back to the agent when a project verify hook exits non-zero. */
export function verifyFailureNote(res: VerifyResult): string {
	return `[project verify 실패 (${res.source})] 완료·반영 전 검증이 통과하지 않았어요.\n${res.summary}\n원인을 고친 뒤 다시 보고해 주세요.`;
}

/** Runs project verify on a project conversation's `[done]` or outbound send post, returning a bounce note only on failure (zero overhead when unregistered). */
export async function checkProjectPostVerify(opts: {
	projectKey: string;
	trigger?: VerifyTrigger;
	reportText: string;
}): Promise<{ source: string; summary: string; bounce: string } | undefined> {
	if (!opts.trigger || !opts.projectKey.startsWith("ch:") || !resolveProjectVerify({ projectKey: opts.projectKey })) return undefined;
	const vres = await runProjectVerify({ projectKey: opts.projectKey, trigger: opts.trigger, reportText: opts.reportText });
	if (!vres || vres.ok) return undefined;
	return { source: vres.source, summary: vres.summary, bounce: verifyFailureNote(vres) };
}
