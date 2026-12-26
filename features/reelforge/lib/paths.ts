import { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Exec } from "./onboard-core.ts";

export const PIN = "740bf70dc1f068734e054e922c0a602e50f69ebd";
export const UPSTREAM_GIT = "https://github.com/gongnyang/reelforge.git";
export const IMAGE_RUNNER_CONTRACT_VERSION = "reelforge.image-runner.v1";

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.DOTZ_DIR && env.DOTZ_DIR.trim() ? resolve(env.DOTZ_DIR) : join(homedir(), ".dotz");
}

export function resolveRepoRoot(fromMetaDir: string): string {
	return resolve(fromMetaDir, "..", "..", "..");
}

export function reelforgeRoot(dataDir: string): string {
	return join(dataDir, "reelforge");
}

export function engineDir(dataDir: string): string {
	return join(reelforgeRoot(dataDir), "engine");
}

export function venvDir(dataDir: string): string {
	return join(reelforgeRoot(dataDir), ".venv");
}

export function venvBinDir(dataDir: string): string {
	return join(venvDir(dataDir), "bin");
}

export function onboardStateFile(dataDir: string): string {
	return join(reelforgeRoot(dataDir), "onboard.json");
}

export function featureSwitchFile(dataDir: string): string {
	return join(dataDir, "features", "reelforge", "feature.md");
}

export function flowBinPath(repoRoot: string): string {
	return join(repoRoot, "features", "flow-studio", "bin", "flow.ts");
}

export function voiceBinPath(repoRoot: string): string {
	return join(repoRoot, "features", "publish-voice", "bin", "voice.ts");
}

export type PngCheck = { ok: boolean; reason: "ok" | "missing" | "not-file" | "empty" | "invalid-signature"; bytes: number };

export function checkPngFile(filePath: string): PngCheck {
	if (!existsSync(filePath)) return { ok: false, reason: "missing", bytes: 0 };
	const st = statSync(filePath);
	if (!st.isFile()) return { ok: false, reason: "not-file", bytes: 0 };
	if (st.size <= 0) return { ok: false, reason: "empty", bytes: 0 };
	if (st.size < PNG_SIGNATURE.length) return { ok: false, reason: "invalid-signature", bytes: st.size };
	const buf = Buffer.alloc(PNG_SIGNATURE.length);
	const fd = openSync(filePath, "r");
	try {
		readSync(fd, buf, 0, PNG_SIGNATURE.length, 0);
	} finally {
		closeSync(fd);
	}
	if (!buf.equals(PNG_SIGNATURE)) return { ok: false, reason: "invalid-signature", bytes: st.size };
	return { ok: true, reason: "ok", bytes: st.size };
}

export type FlowAspect = "9:16" | "16:9" | "1:1" | "4:5";

/**
 * Maps pixel dimensions to the nearest supported Flow Studio image aspect ratio.
 */
export function aspectFromDimensions(width: number, height: number): FlowAspect {
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return "1:1";
	const ratio = width / height;
	const candidates: { aspect: FlowAspect; value: number }[] = [
		{ aspect: "9:16", value: 9 / 16 },
		{ aspect: "4:5", value: 4 / 5 },
		{ aspect: "1:1", value: 1 },
		{ aspect: "16:9", value: 16 / 9 },
	];
	let best = candidates[0]!;
	let bestDiff = Math.abs(ratio - best.value);
	for (let i = 1; i < candidates.length; i++) {
		const diff = Math.abs(ratio - candidates[i]!.value);
		if (diff < bestDiff) {
			best = candidates[i]!;
			bestDiff = diff;
		}
	}
	return best.aspect;
}

export function formatDimensions(format: string): { format: "9:16" | "16:9" | "1:1"; width: number; height: number } {
	switch (format) {
		case "9:16":
			return { format: "9:16", width: 1080, height: 1920 };
		case "16:9":
			return { format: "16:9", width: 1920, height: 1080 };
		case "1:1":
			return { format: "1:1", width: 1080, height: 1080 };
		default:
			throw new Error(`지원하지 않는 화면 비율이에요: ${format} (9:16 | 16:9 | 1:1 중 선택해 주세요)`);
	}
}

export function buildExtraPath(currentPath: string | undefined = process.env.PATH): string {
	return [join(homedir(), ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin", currentPath].filter(Boolean).join(":");
}

export function writeFileAtomic(file: string, text: string): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, text, "utf8");
	renameSync(tmp, file);
}

export function createLiveExec(extraPath: string): Exec {
	return async (argv, opts) => {
		const env = { ...process.env, PATH: extraPath, ...(opts?.env ?? {}) };
		const proc = Bun.spawn(argv, {
			cwd: opts?.cwd,
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: opts?.timeoutMs ?? 300_000,
		});
		const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		return { code: await proc.exited, stdout, stderr };
	};
}
