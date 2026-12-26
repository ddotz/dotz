import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Exec } from "./onboard-core.ts";
import {
	aspectFromDimensions,
	checkPngFile,
	flowBinPath,
	IMAGE_RUNNER_CONTRACT_VERSION,
	type FlowAspect,
} from "./paths.ts";

export type PromptLine = {
	contractVersion: string;
	id: string;
	sceneId: string;
	gen: string;
	prompt: string;
	width: number;
	height: number;
	resultPath: string;
	finalPath: string;
};

export type ResolvedPromptItem = PromptLine & {
	aspect: FlowAspect;
	absResultPath: string;
	absFinalPath: string;
};

export type ImageItemOutcome = {
	id: string;
	sceneId: string;
	gen: string;
	aspect: FlowAspect;
	resultPath: string;
	status: "generated" | "skipped" | "planned" | "failed";
	bytes?: number;
	sourcePath?: string;
	error?: string;
};

export type ImagesRunResult = {
	ok: boolean;
	code: 0 | 1;
	projectDir: string;
	promptsFile: string;
	dryRun: boolean;
	total: number;
	generated: number;
	skipped: number;
	planned: number;
	failed: number;
	items: ImageItemOutcome[];
	error?: string;
};

export type RunImagesOptions = {
	projectDir: string;
	repoRoot: string;
	exec: Exec;
	dryRun?: boolean;
	style?: string;
	resolution?: string;
};

function resolveInsideProject(projectDir: string, relPath: string, field: string): string {
	const root = resolve(projectDir);
	const cleaned = relPath.startsWith("./") ? relPath.slice(2) : relPath;
	if (!cleaned || isAbsolute(relPath)) {
		throw new Error(`${field}는 프로젝트 상대 경로여야 해요: ${relPath}`);
	}
	const target = resolve(root, cleaned);
	const rel = relative(root, target);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`${field}가 프로젝트 폴더 밖을 가리켜요: ${relPath}`);
	}
	return target;
}

export function parsePromptsJsonl(content: string, projectDir: string): ResolvedPromptItem[] {
	const lines = content.split(/\r?\n/);
	const items: ResolvedPromptItem[] = [];
	const seenIds = new Set<string>();

	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i]!.trim();
		if (!raw) continue;
		const lineNo = i + 1;
		let obj: unknown;
		try {
			obj = JSON.parse(raw);
		} catch (e) {
			throw new Error(`prompts.jsonl ${lineNo}번째 줄 JSON 파싱 실패: ${e instanceof Error ? e.message : String(e)}`);
		}
		if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
			throw new Error(`prompts.jsonl ${lineNo}번째 줄은 JSON 객체여야 해요`);
		}
		const rec = obj as Record<string, unknown>;
		if (rec.contractVersion !== IMAGE_RUNNER_CONTRACT_VERSION) {
			throw new Error(`prompts.jsonl ${lineNo}번째 줄 contractVersion 불일치: ${String(rec.contractVersion)} (기대값: ${IMAGE_RUNNER_CONTRACT_VERSION})`);
		}
		for (const field of ["id", "sceneId", "gen", "prompt", "resultPath", "finalPath"] as const) {
			if (typeof rec[field] !== "string" || rec[field].trim().length === 0) {
				throw new Error(`prompts.jsonl ${lineNo}번째 줄 필수 문자열 필드 누락/비어 있음: ${field}`);
			}
		}
		const width = rec.width;
		const height = rec.height;
		if (typeof width !== "number" || !Number.isInteger(width) || width <= 0) {
			throw new Error(`prompts.jsonl ${lineNo}번째 줄 width는 양의 정수여야 해요`);
		}
		if (typeof height !== "number" || !Number.isInteger(height) || height <= 0) {
			throw new Error(`prompts.jsonl ${lineNo}번째 줄 height는 양의 정수여야 해요`);
		}

		const id = (rec.id as string).trim();
		if (seenIds.has(id)) {
			throw new Error(`prompts.jsonl ${lineNo}번째 줄 중복 id: ${id}`);
		}
		seenIds.add(id);

		const absResultPath = resolveInsideProject(projectDir, rec.resultPath as string, "resultPath");
		const absFinalPath = resolveInsideProject(projectDir, rec.finalPath as string, "finalPath");
		if (absResultPath === absFinalPath) {
			throw new Error(`prompts.jsonl ${lineNo}번째 줄 resultPath와 finalPath가 같아요 (finalPath 직접 덮어쓰기 금지)`);
		}

		items.push({
			contractVersion: IMAGE_RUNNER_CONTRACT_VERSION,
			id,
			sceneId: (rec.sceneId as string).trim(),
			gen: (rec.gen as string).trim(),
			prompt: (rec.prompt as string).trim(),
			width,
			height,
			resultPath: rec.resultPath as string,
			finalPath: rec.finalPath as string,
			aspect: aspectFromDimensions(width, height),
			absResultPath,
			absFinalPath,
		});
	}
	return items;
}

export function extractFlowDeliveredPath(stdout: string): string | null {
	const trimmed = stdout.trim();
	if (!trimmed) return null;

	// flow.ts prints `[file] /abs/path` lines before the JSON object.
	const jsonStart = trimmed.indexOf("\n{");
	const candidates = [
		...(jsonStart >= 0 ? [trimmed.slice(jsonStart + 1)] : []),
		trimmed,
	];
	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate) as {
				ok?: boolean;
				deliveredPath?: unknown;
				asset?: { localPath?: unknown };
				assets?: { deliveredPath?: unknown; asset?: { localPath?: unknown } }[];
			};
			if (typeof parsed.deliveredPath === "string" && parsed.deliveredPath.trim()) {
				return parsed.deliveredPath.trim();
			}
			if (typeof parsed.asset?.localPath === "string" && parsed.asset.localPath.trim()) {
				return parsed.asset.localPath.trim();
			}
			const first = parsed.assets?.[0];
			if (typeof first?.deliveredPath === "string" && first.deliveredPath.trim()) {
				return first.deliveredPath.trim();
			}
		} catch {
			// continue trying
		}
	}

	const fileLine = trimmed.split(/\r?\n/).find(l => l.startsWith("[file] "));
	if (fileLine) return fileLine.slice("[file] ".length).trim() || null;
	return null;
}

function copyAtomic(src: string, dst: string): void {
	mkdirSync(dirname(dst), { recursive: true });
	const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`;
	copyFileSync(src, tmp);
	renameSync(tmp, dst);
}

export async function runImages(opts: RunImagesOptions): Promise<ImagesRunResult> {
	const projectDir = resolve(opts.projectDir);
	const promptsFile = join(projectDir, "assets", "images", "runner", "prompts.jsonl");
	const dryRun = Boolean(opts.dryRun);

	if (!existsSync(promptsFile)) {
		return {
			ok: false,
			code: 1,
			projectDir,
			promptsFile,
			dryRun,
			total: 0,
			generated: 0,
			skipped: 0,
			planned: 0,
			failed: 0,
			items: [],
			error: `prompts.jsonl 파일이 없어요: ${promptsFile}`,
		};
	}

	let parsed: ResolvedPromptItem[];
	try {
		parsed = parsePromptsJsonl(readFileSync(promptsFile, "utf8"), projectDir);
	} catch (e) {
		return {
			ok: false,
			code: 1,
			projectDir,
			promptsFile,
			dryRun,
			total: 0,
			generated: 0,
			skipped: 0,
			planned: 0,
			failed: 0,
			items: [],
			error: e instanceof Error ? e.message : String(e),
		};
	}

	const flowBin = flowBinPath(opts.repoRoot);
	const outcomes: ImageItemOutcome[] = [];

	for (const item of parsed) {
		const existing = checkPngFile(item.absResultPath);
		if (existing.ok) {
			outcomes.push({
				id: item.id,
				sceneId: item.sceneId,
				gen: item.gen,
				aspect: item.aspect,
				resultPath: item.resultPath,
				status: "skipped",
				bytes: existing.bytes,
			});
			continue;
		}

		if (dryRun) {
			outcomes.push({
				id: item.id,
				sceneId: item.sceneId,
				gen: item.gen,
				aspect: item.aspect,
				resultPath: item.resultPath,
				status: "planned",
			});
			continue;
		}

		const argv = [
			"bun",
			flowBin,
			"generate",
			"--kind",
			"image",
			"--aspect",
			item.aspect,
			"--title",
			item.sceneId,
			"--text",
			item.prompt,
			...(opts.style ? ["--style", opts.style] : []),
			...(opts.resolution ? ["--resolution", opts.resolution] : []),
			"--json",
		];

		const res = await opts.exec(argv, { timeoutMs: 240_000 });
		if (res.code !== 0) {
			outcomes.push({
				id: item.id,
				sceneId: item.sceneId,
				gen: item.gen,
				aspect: item.aspect,
				resultPath: item.resultPath,
				status: "failed",
				error: `flow.ts 실행 실패 (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(-240)}`,
			});
			continue;
		}

		const delivered = extractFlowDeliveredPath(res.stdout);
		if (!delivered) {
			outcomes.push({
				id: item.id,
				sceneId: item.sceneId,
				gen: item.gen,
				aspect: item.aspect,
				resultPath: item.resultPath,
				status: "failed",
				error: "flow.ts 출력에서 deliveredPath를 찾지 못했어요",
			});
			continue;
		}

		const srcCheck = checkPngFile(delivered);
		if (!srcCheck.ok) {
			outcomes.push({
				id: item.id,
				sceneId: item.sceneId,
				gen: item.gen,
				aspect: item.aspect,
				resultPath: item.resultPath,
				status: "failed",
				sourcePath: delivered,
				error: `생성된 파일이 유효한 PNG가 아니에요 (${srcCheck.reason}, ${srcCheck.bytes}B)`,
			});
			continue;
		}

		// ReelForge contract: write ONLY to resultPath, never overwrite finalPath directly.
		copyAtomic(delivered, item.absResultPath);
		const writtenCheck = checkPngFile(item.absResultPath);
		if (!writtenCheck.ok) {
			outcomes.push({
				id: item.id,
				sceneId: item.sceneId,
				gen: item.gen,
				aspect: item.aspect,
				resultPath: item.resultPath,
				status: "failed",
				sourcePath: delivered,
				error: `resultPath 저장 후 PNG 검증 실패 (${writtenCheck.reason})`,
			});
			continue;
		}

		outcomes.push({
			id: item.id,
			sceneId: item.sceneId,
			gen: item.gen,
			aspect: item.aspect,
			resultPath: item.resultPath,
			status: "generated",
			bytes: writtenCheck.bytes,
			sourcePath: delivered,
		});
	}

	const generated = outcomes.filter(o => o.status === "generated").length;
	const skipped = outcomes.filter(o => o.status === "skipped").length;
	const planned = outcomes.filter(o => o.status === "planned").length;
	const failed = outcomes.filter(o => o.status === "failed").length;

	return {
		ok: failed === 0,
		code: failed === 0 ? 0 : 1,
		projectDir,
		promptsFile,
		dryRun,
		total: outcomes.length,
		generated,
		skipped,
		planned,
		failed,
		items: outcomes,
	};
}
