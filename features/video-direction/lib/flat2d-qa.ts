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
		| "beat_and_step_feel"
		| "shot_and_transition_variety"
		| "asset_integration";
	labelKo: string;
	prompt: string;
	status: "pending-vision" | "fail-lint";
};

export type Flat2dQaMetrics = {
	hasFlowCharacterSprite: boolean;
	bgAssetCount: number;
	propAssetCount: number;
	fgAssetCount: number;
	distinctShotScales: number;
	distinctTransitions: number;
	distinctLayouts: number;
	distinctCloneStacks: number;
	pptSlideWarnCount: number;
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

export type HarnessGate = {
	status: "pass" | "needs-polish" | "fail-lint";
	blockers: string[];
	polishHints: string[];
};

export type Flat2dQaResult = {
	ok: boolean;
	projectDir: string;
	qaDir: string;
	lint: Flat2dLintReport;
	metrics: Flat2dQaMetrics;
	harnessGate: HarnessGate;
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
	mode?: string;
	characterRenderer?: string;
	spriteManifestFile?: string;
	assets?: Array<{ kind?: string; file?: string }>;
	scenes: Array<{
		id: string;
		mode?: string;
		layout?: string;
		characterShot?: string;
		transitionIn?: string;
		cloneStack?: number;
		startSec: number;
		endSec: number;
		bgLayers?: Array<{ file?: string }>;
		propAssets?: Array<{ file?: string }>;
		foregroundLayers?: Array<{ file?: string }>;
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

		const hasTransition = Boolean(scene.transitionIn && scene.transitionIn !== "cut" && scene.startSec > 0.05);
		const startOffset =
			hasTransition && eFrame - sFrame > 8
				? Math.min(Math.floor(fps * 0.14), Math.max(2, Math.floor((eFrame - sFrame) * 0.18)))
				: scene.startSec > 0.05 && eFrame - sFrame > 4
					? 2
					: 0;
		pushUnique({
			sceneId: scene.id,
			role: "start",
			frame: sFrame + startOffset,
			reason: hasTransition ? "transition-in" : "scene-start",
		});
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

function computeQaMetrics(absDir: string, storyboard: StoryboardForQa, lint: Flat2dLintReport): Flat2dQaMetrics {
	const hasFlowCharacterSprite =
		storyboard.characterRenderer === "sprite-sheet" &&
		Boolean(storyboard.spriteManifestFile && existsSync(join(absDir, "public", storyboard.spriteManifestFile)));
	const bgFiles = new Set<string>();
	const propFiles = new Set<string>();
	const fgFiles = new Set<string>();
	const shots = new Set<string>();
	const transitions = new Set<string>();
	const layouts = new Set<string>();
	const cloneStacks = new Set<number>();

	for (const a of storyboard.assets ?? []) {
		if (!a?.file) continue;
		if (a.kind === "bg") bgFiles.add(a.file);
		else if (a.kind === "prop") propFiles.add(a.file);
		else if (a.kind === "fg") fgFiles.add(a.file);
	}
	for (const s of storyboard.scenes) {
		for (const b of s.bgLayers ?? []) if (b.file) bgFiles.add(b.file);
		for (const p of s.propAssets ?? []) if (p.file) propFiles.add(p.file);
		for (const f of s.foregroundLayers ?? []) if (f.file) fgFiles.add(f.file);
		if (s.characterShot) shots.add(s.characterShot);
		transitions.add(s.transitionIn ?? "cut");
		layouts.add(s.layout ?? (s.mode === "music" || storyboard.mode === "music" ? "music-stage" : "hero-stat"));
		cloneStacks.add(s.cloneStack ?? 1);
	}

	return {
		hasFlowCharacterSprite,
		bgAssetCount: bgFiles.size,
		propAssetCount: propFiles.size,
		fgAssetCount: fgFiles.size,
		distinctShotScales: shots.size,
		distinctTransitions: transitions.size,
		distinctLayouts: layouts.size,
		distinctCloneStacks: cloneStacks.size,
		pptSlideWarnCount: lint.findings.filter(f => f.code === "F2D-WARN-PPT-SLIDE").length,
	};
}

function buildScorecard(lintOk: boolean): QaScorecardItem[] {
	const baseStatus: QaScorecardItem["status"] = lintOk ? "pending-vision" : "fail-lint";
	return [
		{
			id: "no_3d_no_ppt",
			labelKo: "3D/PPT 배제",
			prompt: "3D 원근·글라스모피즘·SaaS 카드나 PPT 불릿 벽 인상이 없는 순수 플랫 2D 에디토리얼 구도인가요?",
			status: baseStatus,
		},
		{
			id: "silhouette_readability",
			labelKo: "실루엣 가독성",
			prompt: "전경 타이포·캐릭터·이퀄라이저·소품이 겹치지 않고 단색 실루엣만 보아도 포즈/메시지가 읽히나요?",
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
			prompt: "3~4색 절제 팔레트와 Ink 대비가 유지되며 리듬 플립/리소그래프 악센트가 과하지 않나요?",
			status: baseStatus,
		},
		{
			id: "beat_and_step_feel",
			labelKo: "박자·스텝 질감",
			prompt: "피크 프레임의 스쿼시/스트레치·타격 집중선·종이 그레인이 12fps 스텝감으로 살아 있나요?",
			status: baseStatus,
		},
		{
			id: "shot_and_transition_variety",
			labelKo: "샷·전환 리듬 다양성",
			prompt: "씬별 샷 스케일(wide/full/medium/closeup/silhouette)과 전환(wipe/iris/color-blocks)에 변화가 있나요?",
			status: baseStatus,
		},
		{
			id: "asset_integration",
			labelKo: "Flow 에셋 화풍 통합",
			prompt: "배경·소품·근경·캐릭터 스프라이트 PNG의 외곽선/색감/해상도가 한 편의 작품처럼 자연스럽게 어우러지나요?",
			status: baseStatus,
		},
	];
}

function computeHarnessGate(
	lint: Flat2dLintReport,
	metrics: Flat2dQaMetrics,
	captureErrors: readonly string[],
	isMusicMode: boolean,
): HarnessGate {
	const blockers: string[] = [];
	const polishHints: string[] = [];

	if (!lint.ok) {
		for (const f of lint.findings) {
			if (f.severity === "error") blockers.push(`${f.code} ${f.file}:${f.line} — ${f.message}`);
		}
	}
	for (const err of captureErrors) {
		blockers.push(`capture: ${err}`);
	}

	const musicEscalationOk =
		isMusicMode && metrics.distinctShotScales >= 3 && metrics.distinctCloneStacks >= 2;
	if (metrics.distinctLayouts < 2 && !musicEscalationOk) {
		polishHints.push(
			`레이아웃 다양성이 낮아요 (distinctLayouts=${metrics.distinctLayouts}). kinetic-quote·split-compare·step-sequence·visual-metaphor를 교차 배정해 리듬을 살리세요.`,
		);
	}
	if (metrics.distinctShotScales < 2) {
		polishHints.push(
			`샷 스케일 변화가 부족해요 (distinctShotScales=${metrics.distinctShotScales}). wide/full/medium/closeup/silhouette-cut 중 2종 이상을 섞으세요.`,
		);
	}
	if (!metrics.hasFlowCharacterSprite && metrics.bgAssetCount === 0 && metrics.propAssetCount === 0) {
		polishHints.push(
			"시각 에셋이 0건이에요(스프라이트·배경·소품 모두 없음). sprite plan/normalize 또는 flat2d asset plan/add로 최소 1종 이상의 전용 에셋을 결합하세요.",
		);
	}
	if (metrics.pptSlideWarnCount > 0) {
		polishHints.push(
			`PPT 불릿 경고 ${metrics.pptSlideWarnCount}건 감지. callout.bullets 대신 split-compare·step-sequence·visual-metaphor 레이아웃으로 전환하세요.`,
		);
	}
	const jargonCount = lint.findings.filter(f => f.code === "F2D-WARN-TOOL-JARGON").length;
	if (jargonCount > 0) {
		polishHints.push(
			`시청자 노출 카피에 내부 엔진 용어 경고 ${jargonCount}건이 있어요. storyboard.json 카피를 자연스러운 시청자 표현으로 교체하세요.`,
		);
	}

	const status: HarnessGate["status"] = !lint.ok || blockers.length > 0
		? "fail-lint"
		: polishHints.length > 0
			? "needs-polish"
			: "pass";
	return { status, blockers, polishHints };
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
				{ inputs: stillPaths.slice(0, 9), outPath: sheetOut, cellWidth, cellHeight },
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

	const metrics = computeQaMetrics(absDir, storyboard, lint);
	const isMusicMode = storyboard.mode === "music" || (storyboard.scenes.length > 0 && storyboard.scenes.every(s => s.mode === "music"));
	const harnessGate = computeHarnessGate(lint, metrics, captureErrors, isMusicMode);
	const scorecard = buildScorecard(lint.ok);
	const ok = lint.ok && captureErrors.length === 0;
	const reportPath = join(qaDir, "qa-report.json");
	const summaryLines = [
		`Flat 2D QA ${ok ? "준비 완료" : "확인 필요"}: harnessGate=${harnessGate.status} · lint error=${lint.errorCount} · stills=${stillPaths.length}/${selectedFrames.length}${contactSheetPath ? ` · sheet=${contactSheetPath}` : ""}`,
		`  [metrics] sprite=${metrics.hasFlowCharacterSprite ? "yes" : "no"} · assets(bg=${metrics.bgAssetCount}, prop=${metrics.propAssetCount}, fg=${metrics.fgAssetCount}) · variety(layout=${metrics.distinctLayouts}, shot=${metrics.distinctShotScales}, tr=${metrics.distinctTransitions}, clone=${metrics.distinctCloneStacks}) · pptWarn=${metrics.pptSlideWarnCount}`,
		...harnessGate.blockers.map(b => `  [blocker] ${b}`),
		...harnessGate.polishHints.map(h => `  [polish-hint] ${h}`),
		...scorecard.map(item => `  [${item.status}] ${item.id} (${item.labelKo}): ${item.prompt}`),
		`[file] ${reportPath}`,
	];

	const payload = {
		ok,
		projectDir: absDir,
		qaDir,
		lint,
		metrics,
		harnessGate,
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
		metrics,
		harnessGate,
		selectedFrames,
		stillPaths,
		contactSheetPath,
		scorecard,
		reportPath,
		summaryLines,
	};
}
