import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Exec } from "./onboard-core.ts";
import { voiceBinPath } from "./paths.ts";

export type VoicePolishOptions = {
	projectDir: string;
	repoRoot: string;
	exec: Exec;
	voice?: string;
	cell?: string;
};

export type VoicePolishResult = {
	ok: boolean;
	code: 0 | 1 | 3;
	projectDir: string;
	copyPath: string;
	skipped: boolean;
	reason?: string;
	statusOutput?: string;
	briefOutput?: string;
	checkOutput?: unknown;
	error?: string;
};

export function hasPublishVoiceProfile(statusStdout: string): boolean {
	if (!statusStdout.trim()) return false;
	return /목소리\(/.test(statusStdout) || statusStdout.includes("준비됐어요");
}

export async function runVoicePolish(opts: VoicePolishOptions): Promise<VoicePolishResult> {
	const projectDir = resolve(opts.projectDir);
	const copyPath = join(projectDir, "direction", "copy.md");
	if (!existsSync(copyPath)) {
		return {
			ok: false,
			code: 1,
			projectDir,
			copyPath,
			skipped: false,
			error: `direction/copy.md 파일이 없어요: ${copyPath}`,
		};
	}

	const voiceBin = voiceBinPath(opts.repoRoot);
	const statusRes = await opts.exec(["bun", voiceBin, "status"], { timeoutMs: 30_000 });
	if (statusRes.code !== 0) {
		return {
			ok: true,
			code: 0,
			projectDir,
			copyPath,
			skipped: true,
			reason: `publish-voice 상태 확인을 건너뛰었어요 (exit ${statusRes.code})`,
			statusOutput: (statusRes.stderr || statusRes.stdout).trim(),
		};
	}

	if (!hasPublishVoiceProfile(statusRes.stdout)) {
		return {
			ok: true,
			code: 0,
			projectDir,
			copyPath,
			skipped: true,
			reason: "publish-voice 프로필이 아직 없어서 문체 다듬기를 건너뛰었어요",
			statusOutput: statusRes.stdout.trim(),
		};
	}

	const briefArgv = [
		"bun",
		voiceBin,
		"brief",
		"--request",
		"ReelForge 영상 나레이션 카피 다듬기",
		"--draft",
		copyPath,
		...(opts.voice ? ["--voice", opts.voice] : []),
		...(opts.cell ? ["--cell", opts.cell] : []),
	];
	const briefRes = await opts.exec(briefArgv, { timeoutMs: 30_000 });
	if (briefRes.code !== 0 && briefRes.code !== 3) {
		return {
			ok: false,
			code: 1,
			projectDir,
			copyPath,
			skipped: false,
			statusOutput: statusRes.stdout.trim(),
			error: `publish-voice brief 실패 (exit ${briefRes.code}): ${(briefRes.stderr || briefRes.stdout).trim()}`,
		};
	}

	const checkArgv = [
		"bun",
		voiceBin,
		"check",
		"--result",
		copyPath,
		...(opts.voice ? ["--voice", opts.voice] : []),
		"--json",
	];
	const checkRes = await opts.exec(checkArgv, { timeoutMs: 30_000 });
	if (checkRes.code !== 0 && checkRes.code !== 3) {
		return {
			ok: false,
			code: 1,
			projectDir,
			copyPath,
			skipped: false,
			statusOutput: statusRes.stdout.trim(),
			briefOutput: briefRes.stdout.trim(),
			error: `publish-voice check 실패 (exit ${checkRes.code}): ${(checkRes.stderr || checkRes.stdout).trim()}`,
		};
	}

	let checkParsed: unknown = checkRes.stdout.trim();
	try {
		checkParsed = JSON.parse(checkRes.stdout.trim());
	} catch {
		// keep raw string
	}

	const finalCode: 0 | 3 = briefRes.code === 3 || checkRes.code === 3 ? 3 : 0;
	return {
		ok: finalCode === 0,
		code: finalCode,
		projectDir,
		copyPath,
		skipped: false,
		statusOutput: statusRes.stdout.trim(),
		briefOutput: briefRes.stdout.trim(),
		checkOutput: checkParsed,
	};
}
