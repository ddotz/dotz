import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { getPlatformSpec } from "./catalog.ts";
import { buildHybridStageTs } from "./motion-canvas-stage-template.ts";
import {
	buildRenderAsideTs,
	buildSafeZonesTs,
	buildSceneHtml,
	buildThemeTs,
} from "./motion-canvas-templates.ts";
import { writeAtomic } from "./store.ts";

export const MOTION_CANVAS_PRESETS = ["comic-music", "editorial-promo"] as const;
export type MotionCanvasPresetId = (typeof MOTION_CANVAS_PRESETS)[number];

export const MOTION_CANVAS_PLATFORMS = ["youtube", "reels", "shorts"] as const;
export type MotionCanvasPlatformId = (typeof MOTION_CANVAS_PLATFORMS)[number];

export type MotionCanvasFormatId = "youtube-16x9" | "reels-9x16" | "shorts-9x16";

export type MotionCanvasProjectConfig = {
	version: 1;
	preset: MotionCanvasPresetId;
	platform: MotionCanvasPlatformId;
	format: MotionCanvasFormatId;
	width: number;
	height: number;
	fps: number;
	title: string;
	subtitle: string;
	artist: string;
	audio: {
		path: string;
		clipStartSec: number;
		clipDurationSec: number;
		syncPath: string;
		preserveMaster: true;
	};
	safeZone: {
		top: number;
		bottom: number;
		left: number;
		right: number;
		showDebugOverlay: boolean;
	};
	assets: {
		backgroundImage: string;
		characterPoses: {
			idle: string;
			happy: string;
			singing: string;
			climax: string;
		};
		characterOutlinePx: number;
		lightTintHex: string;
	};
	sections: Array<{
		id: string;
		startSec: number;
		endSec: number;
		pose: string;
		label: string;
	}>;
	notation: {
		enabled: boolean;
		barsVisible: number;
		notesPerBar: number;
		playheadColor: string;
	};
	cta: {
		badge: string;
		headline: string;
		subline: string;
		urlHint: string;
	};
};

export type InitMotionCanvasOptions = {
	preset?: MotionCanvasPresetId;
	platform?: MotionCanvasPlatformId;
	title?: string;
	subtitle?: string;
	artist?: string;
	audioPath?: string;
	syncPath?: string;
	fps?: number;
	durationSec?: number;
	force?: boolean;
};

export type InitMotionCanvasResult = {
	ok: true;
	outDir: string;
	preset: MotionCanvasPresetId;
	platform: MotionCanvasPlatformId;
	format: MotionCanvasFormatId;
	files: string[];
	config: MotionCanvasProjectConfig;
	summaryLines: string[];
};

const FORMAT_BY_PLATFORM: Record<MotionCanvasPlatformId, MotionCanvasFormatId> = {
	youtube: "youtube-16x9",
	reels: "reels-9x16",
	shorts: "shorts-9x16",
};

export function isMotionCanvasPreset(value: string): value is MotionCanvasPresetId {
	return (MOTION_CANVAS_PRESETS as readonly string[]).includes(value);
}

export function isMotionCanvasPlatform(value: string): value is MotionCanvasPlatformId {
	return (MOTION_CANVAS_PLATFORMS as readonly string[]).includes(value);
}

function buildMotionCanvasConfig(opts: InitMotionCanvasOptions): MotionCanvasProjectConfig {
	const preset: MotionCanvasPresetId = opts.preset ?? "comic-music";
	const platform: MotionCanvasPlatformId = opts.platform ?? "youtube";
	const format = FORMAT_BY_PLATFORM[platform];
	const spec = getPlatformSpec(platform);
	const fps = opts.fps ?? 30;
	if (!Number.isFinite(fps) || fps <= 0 || fps > 120) {
		throw new Error(`유효하지 않은 --fps 값이에요: ${fps}`);
	}
	const clipDurationSec = opts.durationSec ?? (platform === "youtube" ? 30 : 15);
	if (!Number.isFinite(clipDurationSec) || clipDurationSec <= 0) {
		throw new Error(`유효하지 않은 --duration 값이에요: ${clipDurationSec}`);
	}
	const third = Number((clipDurationSec / 3).toFixed(2));
	const twoThird = Number(((clipDurationSec * 2) / 3).toFixed(2));
	const isComic = preset === "comic-music";

	return {
		version: 1,
		preset,
		platform,
		format,
		width: spec.width,
		height: spec.height,
		fps,
		title: opts.title?.trim() || (isComic ? "새 오리지널 스코어" : "신곡 프로모션"),
		subtitle: opts.subtitle?.trim() || (isComic ? "건반 연주 · 스코어 패키지" : "OFFICIAL RELEASE"),
		artist: opts.artist?.trim() || "Artist",
		audio: {
			path: opts.audioPath?.trim() || "assets/master.mp3",
			clipStartSec: 0,
			clipDurationSec,
			syncPath: opts.syncPath?.trim() || "assets/sync-spectral.json",
			preserveMaster: true,
		},
		safeZone: {
			...spec.safeMargins,
			showDebugOverlay: false,
		},
		assets: {
			backgroundImage: "assets/bg-stage.png",
			characterPoses: {
				idle: "assets/char-idle.png",
				happy: "assets/char-happy.png",
				singing: "assets/char-singing.png",
				climax: "assets/char-climax.png",
			},
			characterOutlinePx: isComic ? 5 : 3,
			lightTintHex: isComic ? "#FFCE7A" : "#60A5FA",
		},
		sections: [
			{ id: "intro", startSec: 0, endSec: third, pose: "idle", label: "INTRO" },
			{ id: "verse", startSec: third, endSec: twoThird, pose: "singing", label: "MELODY" },
			{ id: "chorus", startSec: twoThird, endSec: clipDurationSec, pose: "climax", label: "CLIMAX" },
		],
		notation: {
			enabled: isComic,
			barsVisible: 2,
			notesPerBar: 4,
			playheadColor: "#E63946",
		},
		cta: {
			badge: isComic ? "FULL SCORE PDF" : "NEW SINGLE",
			headline: isComic ? "오선지 스코어 · 음원 바로가기" : "전체 음원 감상하기",
			subline: isComic ? "원곡 마스터링 무훼손 · 2마디 실시간 오선지" : "프로필 링크에서 확인하세요",
			urlHint: "프로필 링크 · 설명란 참고",
		},
	};
}

export function initMotionCanvasProject(
	outDir: string,
	opts: InitMotionCanvasOptions = {},
): InitMotionCanvasResult {
	const absDir = resolve(outDir);
	const configPath = join(absDir, "project.config.json");
	if (existsSync(configPath) && !opts.force) {
		throw new Error(`이미 Motion Canvas 프로젝트가 존재해요: ${configPath} (덮어쓰려면 --force)`);
	}

	const config = buildMotionCanvasConfig(opts);
	const entries: Array<[string, string]> = [
		["project.config.json", `${JSON.stringify(config, null, 2)}\n`],
		["theme.ts", buildThemeTs(config.preset)],
		["safe-zones.ts", buildSafeZonesTs()],
		["hybrid-stage.ts", buildHybridStageTs()],
		["render-aside.ts", buildRenderAsideTs()],
		["scene.html", buildSceneHtml()],
	];

	const files: string[] = [];
	for (const [name, content] of entries) {
		const target = join(absDir, name);
		writeAtomic(target, content);
		files.push(target);
	}

	const summaryLines = [
		`Motion Canvas 하이브리드 스캐폴드 생성 완료: ${absDir}`,
		`  프리셋=${config.preset} · 포맷=${config.format} (${config.width}x${config.height} @ ${config.fps}fps) · 제목="${config.title}"`,
		...files.map(f => `[file] ${f}`),
		`  다음 단계: 1) video.ts sync <audio> --spectral --out ${join(absDir, "assets/sync-spectral.json")}  2) bun ${join(absDir, "render-aside.ts")} --pilot  3) bun ${join(absDir, "render-aside.ts")}`,
	];

	return {
		ok: true,
		outDir: absDir,
		preset: config.preset,
		platform: config.platform,
		format: config.format,
		files,
		config,
		summaryLines,
	};
}
