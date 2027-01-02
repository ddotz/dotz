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
import { normalizeSprites } from "./sprite-normalize.ts";
import type { ContactSheetRunner } from "./vision-critique.ts";

export type Flat2dCliDeps = {
	flat2dStillRunner?: Flat2dStillRunner;
	contactSheetRunner?: ContactSheetRunner;
};

export function handleSprite(pos: string[], flags: FlagMap, asJson: boolean): VideoCliOutcome {
	const sub = pos[1];
	if (sub !== "normalize") {
		return fail(
			"sprite 하위 명령은 normalize만 지원해요 (sprite normalize <input> --out <dir> [--cols N] [--rows M] [--size WxH] [--alpha-threshold 12] [--chroma-bg auto|#hex] [--pad-bottom 8])",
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
