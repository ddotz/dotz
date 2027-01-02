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
import {
	addFlat2dAsset,
	FLAT2D_ASSET_ENTRANCES,
	FLAT2D_ASSET_KINDS,
	FLAT2D_ASSET_MOTIONS,
	FLAT2D_ASSET_PLACEMENTS,
	isFlat2dAssetEntrance,
	isFlat2dAssetKind,
	isFlat2dAssetMotion,
	isFlat2dAssetPlacement,
	planFlat2dAssets,
	type Flat2dAssetEntrance,
	type Flat2dAssetKind,
	type Flat2dAssetMotion,
	type Flat2dAssetPlacement,
} from "./flat2d-assets.ts";
import { buildFlat2dBrief } from "./flat2d-brief.ts";
import { lintFlat2dProject } from "./flat2d-lint.ts";
import { runFlat2dQa, type Flat2dStillRunner } from "./flat2d-qa.ts";
import {
	bindSpritePackToProject,
	FLAT2D_MODES,
	FLAT2D_PLATFORMS,
	FLAT2D_PRESETS,
	initFlat2dProject,
	isFlat2dMode,
	isFlat2dPreset,
	type InitFlat2dOptions,
} from "./flat2d-scaffold.ts";
import type { Flat2dMode, Flat2dPreset } from "./flat2d-templates.ts";
import type { Flat2dTheme } from "./flat2d-themes.ts";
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
			briefPath: getStr(flags, "brief"),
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

const ASSET_ADD_ALLOWED_FLAGS = new Set([
	"json",
	"kind",
	"id",
	"scene",
	"in",
	"input",
	"chroma-bg",
	"chroma-tolerance",
	"alpha-threshold",
	"placement",
	"entrance",
	"motion",
	"scale",
	"max-dim",
	"parallax-speed",
	"side",
	"depth",
	"opacity",
	"behind-character",
]);

function rejectUnknownFlags(flags: FlagMap, allowed: ReadonlySet<string>, subCmd: string, asJson: boolean): VideoCliOutcome | null {
	const unknown = Object.keys(flags).filter(k => !allowed.has(k));
	if (unknown.length > 0) {
		return fail(`${subCmd}에서 지원하지 않는 플래그예요: ${unknown.map(k => `--${k}`).join(", ")}`, asJson);
	}
	return null;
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
		const rawTheme = getStr(flags, "theme");
		const rawMode = getStr(flags, "mode");
		if (rawMode && !isFlat2dMode(rawMode)) {
			return fail(`지원하지 않는 --mode 값이에요: "${rawMode}" (${FLAT2D_MODES.join(" | ")})`, asJson);
		}
		const rawPlatform = getStr(flags, "platform");
		if (rawPlatform && !isPlatform(rawPlatform)) {
			return fail(`지원하지 않는 --platform 값이에요: "${rawPlatform}" (${FLAT2D_PLATFORMS.join(" | ")})`, asJson);
		}
		const opts: InitFlat2dOptions = {
			preset: rawPreset && isFlat2dPreset(rawPreset) ? rawPreset : undefined,
			theme: rawTheme?.trim() || undefined,
			designSystemPath: getStr(flags, "design-system"),
			mode: rawMode && isFlat2dMode(rawMode) ? rawMode : undefined,
			platform: rawPlatform && isPlatform(rawPlatform) ? rawPlatform : undefined,
			fps: parseOptionalNumber(flags, "fps"),
			durationSec: parseDurationFlag(flags),
			bpm: parseOptionalNumber(flags, "bpm"),
			title: getStr(flags, "title"),
			briefPath: getStr(flags, "brief"),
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

	if (sub === "sprite-bind") {
		const projectDir = pos[2] ?? getStr(flags, "dir");
		const manifestPath = pos[3] ?? getStr(flags, "sprite") ?? getStr(flags, "manifest");
		if (!projectDir || !manifestPath) {
			return fail("flat2d sprite-bind requires <projectDir> <manifest.json>", asJson);
		}
		const res = bindSpritePackToProject(projectDir, manifestPath, {
			force: getBool(flags, "force") || getBool(flags, "overwrite"),
		});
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

	if (sub === "brief") {
		const rawMode = getStr(flags, "mode");
		if (rawMode && rawMode !== "auto" && !isFlat2dMode(rawMode)) {
			return fail(`지원하지 않는 --mode 값이에요: "${rawMode}" (auto | ${FLAT2D_MODES.join(" | ")})`, asJson);
		}
		const rawPreset = getStr(flags, "preset");
		if (rawPreset && rawPreset !== "auto" && !isFlat2dPreset(rawPreset)) {
			return fail(`지원하지 않는 --preset 값이에요: "${rawPreset}" (auto | ${FLAT2D_PRESETS.join(" | ")})`, asJson);
		}
		const rawTheme = getStr(flags, "theme");
		const rawPlatform = getStr(flags, "platform");
		if (rawPlatform && rawPlatform !== "auto" && !isPlatform(rawPlatform)) {
			return fail(`지원하지 않는 --platform 값이에요: "${rawPlatform}" (auto | ${FLAT2D_PLATFORMS.join(" | ")})`, asJson);
		}
		const res = buildFlat2dBrief({
			topic: getStr(flags, "topic") ?? pos[2],
			text: getStr(flags, "text"),
			scriptFile: getStr(flags, "script-file"),
			audioPath: getStr(flags, "audio"),
			mode: (rawMode as "auto" | Flat2dMode | undefined) ?? "auto",
			preset: (rawPreset as "auto" | Flat2dPreset | undefined) ?? "auto",
			theme: (rawTheme?.trim() as "auto" | Flat2dTheme | undefined) ?? "auto",
			designSystemPath: getStr(flags, "design-system"),
			platform: (rawPlatform as "auto" | PlatformId | undefined) ?? "auto",
			character: getStr(flags, "character"),
			durationSec: parseDurationFlag(flags),
			outPath: getStr(flags, "out"),
		});
		const { summaryLines, ...jsonRes } = res;
		return {
			code: 0,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}

	if (sub === "asset") {
		const action = pos[2];
		if (action === "plan") {
			const projectDir = pos[3] ?? getStr(flags, "dir") ?? ".";
			const rawKind = getStr(flags, "kind");
			let kind: Flat2dAssetKind | undefined;
			if (rawKind) {
				if (!isFlat2dAssetKind(rawKind)) {
					return fail(`지원하지 않는 --kind 값이에요: "${rawKind}" (${FLAT2D_ASSET_KINDS.join(" | ")})`, asJson);
				}
				kind = rawKind;
			}
			const rawStyle = getStr(flags, "style");
			let style: Flat2dPreset | undefined;
			if (rawStyle) {
				if (!isFlat2dPreset(rawStyle)) {
					return fail(`지원하지 않는 --style 값이에요: "${rawStyle}" (${FLAT2D_PRESETS.join(" | ")})`, asJson);
				}
				style = rawStyle;
			}
			const res = planFlat2dAssets(projectDir, {
				sceneId: getStr(flags, "scene"),
				kind,
				subject: getStr(flags, "subject"),
				style,
				paletteIndex: parseOptionalNumber(flags, "palette-index"),
				briefPath: getStr(flags, "brief"),
			});
			const { summaryLines, ...jsonRes } = res;
			return {
				code: 0,
				asJson,
				json: jsonRes as unknown as Record<string, unknown>,
				lines: summaryLines,
			};
		}
		if (action === "add") {
			const unknownFlagErr = rejectUnknownFlags(flags, ASSET_ADD_ALLOWED_FLAGS, "flat2d asset add", asJson);
			if (unknownFlagErr) return unknownFlagErr;
			const projectDir = pos[3];
			const inputPath = pos[4] ?? getStr(flags, "in") ?? getStr(flags, "input");
			if (!projectDir || !inputPath) {
				return fail("flat2d asset add requires <projectDir> <input.png> --kind bg|prop|fg --id <assetId>", asJson);
			}
			const rawKind = getStr(flags, "kind");
			if (!rawKind || !isFlat2dAssetKind(rawKind)) {
				return fail(`유효한 --kind 값이 필요해요 (${FLAT2D_ASSET_KINDS.join(" | ")})`, asJson);
			}
			const kind: Flat2dAssetKind = rawKind;
			const id = getStr(flags, "id");
			if (!id) {
				return fail("flat2d asset add requires --id <assetId>", asJson);
			}
			const rawPlacement = getStr(flags, "placement");
			let placement: Flat2dAssetPlacement | undefined;
			if (rawPlacement) {
				if (!isFlat2dAssetPlacement(rawPlacement)) {
					return fail(`지원하지 않는 --placement 값이에요: "${rawPlacement}" (${FLAT2D_ASSET_PLACEMENTS.join(" | ")})`, asJson);
				}
				placement = rawPlacement;
			}
			const rawEntrance = getStr(flags, "entrance");
			let entrance: Flat2dAssetEntrance | undefined;
			if (rawEntrance) {
				if (!isFlat2dAssetEntrance(rawEntrance)) {
					return fail(`지원하지 않는 --entrance 값이에요: "${rawEntrance}" (${FLAT2D_ASSET_ENTRANCES.join(" | ")})`, asJson);
				}
				entrance = rawEntrance;
			}
			const rawMotion = getStr(flags, "motion");
			let motion: Flat2dAssetMotion | undefined;
			if (rawMotion) {
				if (!isFlat2dAssetMotion(rawMotion)) {
					return fail(`지원하지 않는 --motion 값이에요: "${rawMotion}" (${FLAT2D_ASSET_MOTIONS.join(" | ")})`, asJson);
				}
				motion = rawMotion;
			}
			const rawSide = getStr(flags, "side");
			let side: "left" | "right" | "full" | undefined;
			if (rawSide) {
				if (rawSide !== "left" && rawSide !== "right" && rawSide !== "full") {
					return fail(`지원하지 않는 --side 값이에요: "${rawSide}" (left | right | full)`, asJson);
				}
				side = rawSide;
			}
			const rawDepth = getStr(flags, "depth");
			let depth: "far" | "mid" | undefined;
			if (rawDepth) {
				if (rawDepth !== "far" && rawDepth !== "mid") {
					return fail(`지원하지 않는 --depth 값이에요: "${rawDepth}" (far | mid)`, asJson);
				}
				depth = rawDepth;
			}
			const parallaxSpeed = parseOptionalNumber(flags, "parallax-speed");
			if (kind === "prop" && parallaxSpeed !== undefined) {
				return fail("--parallax-speed는 bg 또는 fg 에셋에서만 사용할 수 있어요", asJson);
			}
			const rawBehind = getStr(flags, "behind-character");
			let behindCharacter: boolean | undefined;
			if (rawBehind !== undefined) {
				if (rawBehind === "true") behindCharacter = true;
				else if (rawBehind === "false") behindCharacter = false;
				else return fail(`지원하지 않는 --behind-character 값이에요: "${rawBehind}" (true | false)`, asJson);
			}
			const res = addFlat2dAsset(projectDir, inputPath, {
				kind,
				id,
				sceneId: getStr(flags, "scene"),
				chromaBg: getStr(flags, "chroma-bg"),
				chromaTolerance: parseOptionalNumber(flags, "chroma-tolerance"),
				alphaThreshold: parseOptionalNumber(flags, "alpha-threshold"),
				placement,
				entrance,
				motion,
				scale: parseOptionalNumber(flags, "scale"),
				maxDim: parseOptionalNumber(flags, "max-dim"),
				parallaxSpeed,
				side,
				depth,
				opacity: parseOptionalNumber(flags, "opacity"),
				behindCharacter,
			});
			const { summaryLines, ...jsonRes } = res;
			return {
				code: 0,
				asJson,
				json: jsonRes as unknown as Record<string, unknown>,
				lines: summaryLines,
			};
		}
		return fail("flat2d asset 하위 명령은 plan | add 중 하나여야 해요", asJson);
	}

	return fail(
		"flat2d 하위 명령은 brief | init | sprite-bind | lint | qa | asset 중 하나여야 해요",
		asJson,
	);
}
