import {
	fail,
	getBool,
	getStr,
	parseDurationFlag,
	parseOptionalNumber,
	type FlagMap,
	type VideoCliOutcome,
} from "./cli-media.ts";
import { isPlatform, type PlatformId } from "./catalog.ts";
import { lintFlat2dProject } from "./flat2d-lint.ts";
import { runFlat2dQa, type Flat2dStillRunner } from "./flat2d-qa.ts";
import {
	FLAT2D_MODES,
	FLAT2D_PLATFORMS,
	FLAT2D_PRESETS,
	initFlat2dProject,
	isFlat2dMode,
	isFlat2dPreset,
	type InitFlat2dOptions,
} from "./flat2d-scaffold.ts";
import type { Flat2dMode, Flat2dPreset } from "./flat2d-templates.ts";
import {
	addSpritesToPack,
	normalizeSprites,
	type SpriteAnchorMode,
	type SpriteScaleMatch,
} from "./sprite-normalize.ts";
import {
	isSpriteActionTrigger,
	isSpritePlayMode,
	planSpriteAction,
	SPRITE_ACTION_TRIGGERS,
	SPRITE_PLAY_MODES,
	type SpriteActionTrigger,
	type SpritePlayMode,
} from "./sprite-plan.ts";
import type { ContactSheetRunner } from "./vision-critique.ts";

export type Flat2dCliDeps = {
	flat2dStillRunner?: Flat2dStillRunner;
	contactSheetRunner?: ContactSheetRunner;
};

const ANCHOR_MODES = ["foot-band", "bbox-center"] as const;
const SCALE_MATCHES = ["median-height", "same-scale", "fit"] as const;

function parseAnchorMode(raw: string | undefined): SpriteAnchorMode | undefined {
	if (!raw) return undefined;
	if ((ANCHOR_MODES as readonly string[]).includes(raw)) return raw as SpriteAnchorMode;
	throw new Error(`유효하지 않은 --anchor-mode 값이에요: "${raw}" (${ANCHOR_MODES.join(" | ")})`);
}

function parseScaleMatch(raw: string | undefined): SpriteScaleMatch | undefined {
	if (!raw) return undefined;
	if ((SCALE_MATCHES as readonly string[]).includes(raw)) return raw as SpriteScaleMatch;
	throw new Error(`유효하지 않은 --scale-match 값이에요: "${raw}" (${SCALE_MATCHES.join(" | ")})`);
}

function parsePlayMode(raw: string | undefined): SpritePlayMode | undefined {
	if (!raw) return undefined;
	if (isSpritePlayMode(raw)) return raw;
	throw new Error(`유효하지 않은 --play-mode 값이에요: "${raw}" (${SPRITE_PLAY_MODES.join(" | ")})`);
}

function parseTrigger(raw: string | undefined): SpriteActionTrigger | undefined {
	if (!raw) return undefined;
	if (isSpriteActionTrigger(raw)) return raw;
	throw new Error(`유효하지 않은 --trigger 값이에요: "${raw}" (${SPRITE_ACTION_TRIGGERS.join(" | ")})`);
}

export function handleSprite(pos: string[], flags: FlagMap, asJson: boolean): VideoCliOutcome {
	const sub = pos[1];
	if (sub === "plan") {
		const action = pos[2] ?? getStr(flags, "action") ?? "custom";
		const rawStyle = getStr(flags, "style");
		if (rawStyle && !isFlat2dPreset(rawStyle)) {
			return fail(`지원하지 않는 --style 값이에요: "${rawStyle}" (${FLAT2D_PRESETS.join(" | ")})`, asJson);
		}
		const rawPoses = getStr(flags, "poses");
		const res = planSpriteAction(action, {
			frames: parseOptionalNumber(flags, "frames"),
			style: rawStyle as Flat2dPreset | undefined,
			character: getStr(flags, "character"),
			refImage: getStr(flags, "ref"),
			poses: rawPoses ? rawPoses.split("|").map(s => s.trim()).filter(Boolean) : undefined,
			baseManifestPath: getStr(flags, "base"),
			chromaColor: getStr(flags, "chroma-color"),
		});
		const { summaryLines, ...jsonRes } = res;
		return {
			code: 0,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}

	if (sub === "add") {
		const baseManifestPath = pos[2] ?? getStr(flags, "base");
		const inputPath = pos[3] ?? getStr(flags, "in") ?? getStr(flags, "input");
		const action = getStr(flags, "action");
		if (!baseManifestPath || !inputPath) {
			return fail("sprite add requires <base-manifest.json> <input.png|dir|a.png,b.png> --action <name>", asJson);
		}
		if (!action) {
			return fail("sprite add requires --action <name>", asJson);
		}
		const res = addSpritesToPack(baseManifestPath, inputPath, {
			outDir: getStr(flags, "out"),
			action,
			presetAction: getStr(flags, "preset-action"),
			cols: parseOptionalNumber(flags, "cols"),
			rows: parseOptionalNumber(flags, "rows"),
			alphaThreshold: parseOptionalNumber(flags, "alpha-threshold"),
			chromaBg: getStr(flags, "chroma-bg"),
			chromaTolerance: parseOptionalNumber(flags, "chroma-tolerance"),
			scaleMatch: parseScaleMatch(getStr(flags, "scale-match")),
			anchorMode: parseAnchorMode(getStr(flags, "anchor-mode")),
			maxCols: parseOptionalNumber(flags, "max-cols"),
			playMode: parsePlayMode(getStr(flags, "play-mode")),
			trigger: parseTrigger(getStr(flags, "trigger")),
			stepFps: parseOptionalNumber(flags, "step-fps"),
			beatsPerCycle: parseOptionalNumber(flags, "beats-per-cycle"),
			holdSec: parseOptionalNumber(flags, "hold-sec"),
			anticipationSec: parseOptionalNumber(flags, "anticipation-sec"),
			reboundSec: parseOptionalNumber(flags, "rebound-sec"),
			description: getStr(flags, "description"),
			replaceAction: getBool(flags, "replace-action"),
		});
		const { summaryLines, ...jsonRes } = res;
		return {
			code: 0,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}

	if (sub !== "normalize") {
		return fail(
			"sprite 하위 명령은 plan | normalize | add 중 하나여야 해요",
			asJson,
		);
	}
	const inputPath = pos[2] ?? getStr(flags, "in") ?? getStr(flags, "input");
	if (!inputPath) {
		return fail("sprite normalize requires <input.png|dir|a.png,b.png>", asJson);
	}
	const outDir = getStr(flags, "out");
	if (!outDir) {
		return fail("sprite normalize requires --out <dir>", asJson);
	}
	const res = normalizeSprites(inputPath, {
		outDir,
		cols: parseOptionalNumber(flags, "cols"),
		rows: parseOptionalNumber(flags, "rows"),
		size: getStr(flags, "size"),
		alphaThreshold: parseOptionalNumber(flags, "alpha-threshold"),
		chromaBg: getStr(flags, "chroma-bg"),
		chromaTolerance: parseOptionalNumber(flags, "chroma-tolerance"),
		padBottom: parseOptionalNumber(flags, "pad-bottom"),
		padTop: parseOptionalNumber(flags, "pad-top"),
		padX: parseOptionalNumber(flags, "pad-x"),
		anchorMode: parseAnchorMode(getStr(flags, "anchor-mode")),
		maxCols: parseOptionalNumber(flags, "max-cols"),
		action: getStr(flags, "action"),
		presetAction: getStr(flags, "preset-action"),
		playMode: parsePlayMode(getStr(flags, "play-mode")),
		trigger: parseTrigger(getStr(flags, "trigger")),
		stepFps: parseOptionalNumber(flags, "step-fps"),
		beatsPerCycle: parseOptionalNumber(flags, "beats-per-cycle"),
		holdSec: parseOptionalNumber(flags, "hold-sec"),
		anticipationSec: parseOptionalNumber(flags, "anticipation-sec"),
		reboundSec: parseOptionalNumber(flags, "rebound-sec"),
		description: getStr(flags, "description"),
	});
	const { summaryLines, ...jsonRes } = res;
	return {
		code: 0,
		asJson,
		json: jsonRes as unknown as Record<string, unknown>,
		lines: summaryLines,
	};
}

export async function handleFlat2d(
	pos: string[],
	flags: FlagMap,
	deps: Flat2dCliDeps,
	asJson: boolean,
): Promise<VideoCliOutcome> {
	const sub = pos[1];
	if (sub === "init") {
		const outDir = pos[2] ?? getStr(flags, "out");
		if (!outDir) {
			return fail("flat2d init requires <dir>", asJson);
		}
		const rawPreset = getStr(flags, "preset");
		if (rawPreset && !isFlat2dPreset(rawPreset)) {
			return fail(`지원하지 않는 --preset 값이에요: "${rawPreset}" (${FLAT2D_PRESETS.join(" | ")})`, asJson);
		}
		const rawMode = getStr(flags, "mode");
		if (rawMode && !isFlat2dMode(rawMode)) {
			return fail(`지원하지 않는 --mode 값이에요: "${rawMode}" (${FLAT2D_MODES.join(" | ")})`, asJson);
		}
		const rawPlatform = getStr(flags, "platform");
		if (rawPlatform && !isPlatform(rawPlatform)) {
			return fail(`지원하지 않는 --platform 값이에요: "${rawPlatform}" (${FLAT2D_PLATFORMS.join(" | ")})`, asJson);
		}
		const opts: InitFlat2dOptions = {
			preset: rawPreset as Flat2dPreset | undefined,
			mode: rawMode as Flat2dMode | undefined,
			platform: rawPlatform as PlatformId | undefined,
			fps: parseOptionalNumber(flags, "fps"),
			durationSec: parseDurationFlag(flags),
			bpm: parseOptionalNumber(flags, "bpm"),
			title: getStr(flags, "title"),
			syncPath: getStr(flags, "sync"),
			spriteManifestPath: getStr(flags, "sprite"),
			placeholderSvg: getBool(flags, "placeholder-svg"),
			audioPath: getStr(flags, "audio"),
			seed: parseOptionalNumber(flags, "seed"),
			force: getBool(flags, "force") || getBool(flags, "overwrite"),
		};
		const res = initFlat2dProject(outDir, opts);
		const { summaryLines, ...jsonRes } = res;
		return {
			code: 0,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}

	if (sub === "lint") {
		const projectDir = pos[2] ?? getStr(flags, "dir") ?? ".";
		const report = lintFlat2dProject(projectDir);
		const { summaryLines, ...jsonRes } = report;
		return {
			code: report.ok ? 0 : 1,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}

	if (sub === "qa") {
		const projectDir = pos[2] ?? getStr(flags, "dir") ?? ".";
		const res = await runFlat2dQa(projectDir, {
			compositionId: getStr(flags, "composition"),
			outDir: getStr(flags, "out"),
			maxFrames: parseOptionalNumber(flags, "max-frames"),
			timeoutMs: parseOptionalNumber(flags, "timeout"),
			stillRunner: deps.flat2dStillRunner,
			contactSheetRunner: deps.contactSheetRunner,
		});
		const { summaryLines, ...jsonRes } = res;
		return {
			code: res.ok ? 0 : 1,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}

	return fail(
		"flat2d 하위 명령은 init | lint | qa 중 하나여야 해요",
		asJson,
	);
}
