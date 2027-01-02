import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { lintFlat2dProject, type Flat2dLintReport } from "./flat2d-lint.ts";
import { decodePngRgba, encodePngRgba, stitchPngGrid } from "./flat2d-png.ts";
import { unwrapSyncPayload, type RhythmSyncInput } from "./flat2d-scaffold.ts";
import { runMediaCommand, writeAtomic, writeAtomicBuffer } from "./store.ts";
import { buildContactSheet, type ContactSheetRunner } from "./vision-critique.ts";

export type QaFramePick = {
	sceneId: string;
	role: "start" | "mid" | "peak";
	frame: number;
	reason: string;
};

export type QaScorecardItem = {
	id:
		| "no_3d_no_ppt"
		| "silhouette_readability"
		| "ground_anchor"
		| "palette_discipline"
		| "beat_and_step_feel";
	labelKo: string;
	prompt: string;
	status: "pending-vision" | "fail-lint";
};

export type Flat2dStillRunner = (
	cmd: string[],
	opts: { cwd: string; timeoutMs: number },
) => Promise<{ exitCode: number; stderr: string; timedOut: boolean }>;

export type Flat2dQaOptions = {
	compositionId?: string;
	outDir?: string;
	maxFrames?: number;
	timeoutMs?: number;
	stillRunner?: Flat2dStillRunner;
	contactSheetRunner?: ContactSheetRunner;
	useFfmpegSheet?: boolean;
};

export type Flat2dQaResult = {
	ok: boolean;
	projectDir: string;
	qaDir: string;
	lint: Flat2dLintReport;
	selectedFrames: QaFramePick[];
	stillPaths: string[];
	contactSheetPath: string | null;
	scorecard: QaScorecardItem[];
	reportPath: string;
	summaryLines: string[];
};

type StoryboardForQa = {
	fps: number;
	durationSec: number;
	width?: number;
	height?: number;
	scenes: Array<{
		id: string;
		startSec: number;
		endSec: number;
		cues?: Array<{ atSec: number; kind: string }>;
	}>;
};

function findNearestInRange(
	candidates: readonly number[],
	startFrame: number,
	endFrame: number,
	fallback: number,
): { frame: number; found: boolean } {
	let best: number | null = null;
	let bestDist = Number.POSITIVE_INFINITY;
	for (const f of candidates) {
		if (f < startFrame || f >= endFrame) continue;
		const dist = Math.abs(f - fallback);
		if (dist < bestDist) {
			bestDist = dist;
			best = f;
		}
	}
	return best !== null ? { frame: best, found: true } : { frame: fallback, found: false };
}

function findVocalPeakInRange(
	env: readonly number[],
	startFrame: number,
	endFrame: number,
): { frame: number; peak: number } {
	let bestFrame = startFrame;
	let bestVal = -1;
	const lo = Math.max(0, startFrame);
	const hi = Math.min(env.length, endFrame);
	for (let f = lo; f < hi; f++) {
		const v = env[f] ?? 0;
		if (v > bestVal) {
			bestVal = v;
			bestFrame = f;
		}
	}
	return { frame: bestFrame, peak: bestVal };
}

export function selectQaFrames(
	storyboard: StoryboardForQa,
	sync: RhythmSyncInput | null,
	maxFrames = 9,
): QaFramePick[] {
	const fps = Math.max(1, storyboard.fps || 30);
	const totalFrames = Math.max(1, Math.round(storyboard.durationSec * fps));
	const picks: QaFramePick[] = [];
	const seen = new Set<number>();

	const pushUnique = (pick: QaFramePick) => {
		const clamped = Math.max(0, Math.min(totalFrames - 1, Math.round(pick.frame)));
		if (seen.has(clamped)) return;
		seen.add(clamped);
		picks.push({ ...pick, frame: clamped });
	};

	for (const scene of storyboard.scenes) {
		const sFrame = Math.max(0, Math.round(scene.startSec * fps));
		const eFrame = Math.min(totalFrames, Math.max(sFrame + 1, Math.round(scene.endSec * fps)));
		const mFrame = Math.floor((sFrame + eFrame) / 2);

		const startOffset = scene.startSec > 0.05 && eFrame - sFrame > 4 ? 2 : 0;
		pushUnique({ sceneId: scene.id, role: "start", frame: sFrame + startOffset, reason: "scene-start" });
		pushUnique({ sceneId: scene.id, role: "mid", frame: mFrame, reason: "scene-mid" });

		const cueFrames = (scene.cues ?? []).map(c => Math.round((scene.startSec + c.atSec) * fps));
		let peakPick: { frame: number; reason: string } | null = null;

		if (sync && sync.kickOnsetFrames.length > 0) {
			const hit = findNearestInRange(sync.kickOnsetFrames, sFrame, eFrame, mFrame);
			if (hit.found) peakPick = { frame: hit.frame, reason: "kick-peak" };
		}
		const emphasisFrames =
			sync?.emphasisCuesFrames ??
			(sync as unknown as { emphasisCueFrames?: number[] } | null)?.emphasisCueFrames;
		if (!peakPick && emphasisFrames && emphasisFrames.length > 0) {
			const hit = findNearestInRange(emphasisFrames, sFrame, eFrame, mFrame);
			if (hit.found) peakPick = { frame: hit.frame, reason: "emphasis-cue" };
		}
		if (!peakPick && cueFrames.length > 0) {
			const hit = findNearestInRange(cueFrames, sFrame, eFrame, mFrame);
			if (hit.found) peakPick = { frame: hit.frame, reason: "storyboard-cue" };
		}
		if (!peakPick && sync && sync.vocalEnvelope.length > 0) {
			const vp = findVocalPeakInRange(sync.vocalEnvelope, sFrame, eFrame);
			if (vp.peak > 0.1) peakPick = { frame: vp.frame, reason: "vocal-peak" };
		}
		if (!peakPick) {
			peakPick = { frame: Math.min(eFrame - 1, sFrame + Math.floor((eFrame - sFrame) * 0.72)), reason: "scene-peak-fallback" };
		}
		pushUnique({ sceneId: scene.id, role: "peak", frame: peakPick.frame, reason: peakPick.reason });
	}

	const sorted = picks.sort((a, b) => a.frame - b.frame);
	if (sorted.length <= maxFrames) return sorted;
	const out: QaFramePick[] = [];
	const step = (sorted.length - 1) / Math.max(1, maxFrames - 1);
	for (let i = 0; i < maxFrames; i++) {
		out.push(sorted[Math.round(i * step)]!);
	}
	return out;
}

function buildScorecard(lintOk: boolean): QaScorecardItem[] {
	const baseStatus: QaScorecardItem["status"] = lintOk ? "pending-vision" : "fail-lint";
	return [
		{
			id: "no_3d_no_ppt",
			labelKo: "3D/PPT 배제",
			prompt: "3D 원근·글라스모피즘·SaaS 카드나 PPT 슬라이드 인상이 없는 순수 플랫 2D 구도인가요?",
			status: baseStatus,
		},
		{
			id: "silhouette_readability",
			labelKo: "실루엣 가독성",
			prompt: "전경 타이포·캐릭터·배경이 겹치지 않고 단색 실루엣만 보아도 포즈/메시지가 읽히나요?",
			status: baseStatus,
		},
		{
			id: "ground_anchor",
			labelKo: "접지 앵커 고정",
			prompt: "캐릭터 발밑(50% 100%)과 그림자가 프레임 간 흔들리거나 떠 있지 않고 고정되어 있나요?",
			status: baseStatus,
		},
		{
			id: "palette_discipline",
			labelKo: "팔레트 규율",
			prompt: "3~4색 절제 팔레트와 Ink 대비가 유지되며 리듬 플립/하이라이트가 과하지 않나요?",
			status: baseStatus,
		},
		{
			id: "beat_and_step_feel",
			labelKo: "박자·스텝 질감",
			prompt: "피크 프레임의 스쿼시/스트레치·타이포 임팩트·종이 그레인이 살아 있나요?",
			status: baseStatus,
		},
	];
}

function resolveRemotionBin(projectDir: string): string[] {
	const localBin = join(projectDir, "node_modules", ".bin", "remotion");
	if (existsSync(localBin)) return [localBin];
	return ["npx", "--yes", "remotion"];
}

async function defaultStillRunner(
	cmd: string[],
	opts: { cwd: string; timeoutMs: number },
): Promise<{ exitCode: number; stderr: string; timedOut: boolean }> {
	const prevCwd = process.cwd();
	try {
		process.chdir(opts.cwd);
		const res = await runMediaCommand(cmd, { timeoutMs: opts.timeoutMs });
		return { exitCode: res.exitCode, stderr: res.stderr, timedOut: res.timedOut };
	} finally {
		process.chdir(prevCwd);
	}
}

export async function runFlat2dQa(
	projectDir: string,
	opts: Flat2dQaOptions = {},
): Promise<Flat2dQaResult> {
	const absDir = resolve(projectDir);
	const qaDir = opts.outDir ? resolve(opts.outDir) : join(absDir, ".flat2d-qa");
	const framesDir = join(qaDir, "frames");
	mkdirSync(framesDir, { recursive: true });

	const lint = lintFlat2dProject(absDir);
	const sbPath = join(absDir, "storyboard.json");
	if (!existsSync(sbPath)) {
		throw new Error(`storyboard.json을 찾을 수 없어요: ${sbPath}`);
	}
	const storyboard = JSON.parse(readFileSync(sbPath, "utf8")) as StoryboardForQa;

	const syncPath = join(absDir, "audio-sync.json");
	const sync = existsSync(syncPath)
		? unwrapSyncPayload(JSON.parse(readFileSync(syncPath, "utf8")) as unknown)
		: null;

	const selectedFrames = selectQaFrames(storyboard, sync, opts.maxFrames ?? 9);
	const stillRunner = opts.stillRunner ?? defaultStillRunner;
	const remotionCmd = resolveRemotionBin(absDir);
	const compId = opts.compositionId ?? "Flat2dMain";
	const timeoutMs = opts.timeoutMs ?? 90_000;

	const stillPaths: string[] = [];
	const captureErrors: string[] = [];

	for (const pick of selectedFrames) {
		const outPng = join(framesDir, `still-f${String(pick.frame).padStart(4, "0")}.png`);
		const cmd = [
			...remotionCmd,
			"still",
			"src/index.ts",
			compId,
			outPng,
			`--frame=${pick.frame}`,
		];
		const res = await stillRunner(cmd, { cwd: absDir, timeoutMs });
		if (res.exitCode !== 0) {
			captureErrors.push(`frame ${pick.frame}: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
			continue;
		}
		stillPaths.push(outPng);
	}

	let contactSheetPath: string | null = null;
	if (stillPaths.length >= 2) {
		const sheetOut = join(qaDir, "qa-contact-sheet.png");
		const sbW = storyboard.width ?? 1920;
		const sbH = storyboard.height ?? 1080;
		const cellWidth = sbH > sbW ? 270 : sbW === sbH ? 360 : 480;
		const cellHeight = sbH > sbW ? 480 : sbW === sbH ? 360 : 270;
		if (opts.useFfmpegSheet !== false) {
			const sheetRes = await buildContactSheet(
				{ inputs: stillPaths.slice(0, 9), outPath: sheetOut, width: cellWidth, height: cellHeight },
				{ runner: opts.contactSheetRunner, skipInputCheck: Boolean(opts.contactSheetRunner) },
			);
			if (sheetRes.ok) {
				contactSheetPath = sheetRes.outPath;
			}
		}
		if (!contactSheetPath && stillPaths.every(p => existsSync(p))) {
			const imgs = stillPaths.slice(0, 9).map(p => decodePngRgba(readFileSync(p)));
			const cols = imgs.length <= 3 ? imgs.length : 3;
			const grid = stitchPngGrid(imgs, cols, { cellWidth, cellHeight });
			writeAtomicBuffer(sheetOut, encodePngRgba(grid.width, grid.height, grid.data));
			contactSheetPath = sheetOut;
		}
	}

	const scorecard = buildScorecard(lint.ok);
	const ok = lint.ok && captureErrors.length === 0;
	const reportPath = join(qaDir, "qa-report.json");
	const summaryLines = [
		`Flat 2D QA ${ok ? "준비 완료" : "확인 필요"}: lint error=${lint.errorCount} · stills=${stillPaths.length}/${selectedFrames.length}${contactSheetPath ? ` · sheet=${contactSheetPath}` : ""}`,
		...(captureErrors.length > 0 ? captureErrors.map(e => `  [capture-error] ${e}`) : []),
		...scorecard.map(item => `  [${item.status}] ${item.id} (${item.labelKo}): ${item.prompt}`),
		`[file] ${reportPath}`,
	];

	const payload = {
		ok,
		projectDir: absDir,
		qaDir,
		lint,
		selectedFrames,
		stillPaths,
		contactSheetPath,
		scorecard,
		captureErrors,
		reportPath,
	};
	writeAtomic(reportPath, `${JSON.stringify(payload, null, 2)}\n`);

	return {
		ok,
		projectDir: absDir,
		qaDir,
		lint,
		selectedFrames,
		stillPaths,
		contactSheetPath,
		scorecard,
		reportPath,
		summaryLines,
	};
}
