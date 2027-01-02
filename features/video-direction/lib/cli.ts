import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import {
	compileEpisodeBrief,
	createBible,
	deleteBible,
	getBible,
	listBibles,
	lockBible,
	updateBible,
} from "./bible.ts";
import {
	isCharacterMode,
	isDesignFormat,
	isPlatform,
	type CharacterModeId,
	type DesignFormatId,
	type PlatformId,
} from "./catalog.ts";
import {
	handleCritique,
	handleDepth,
	handleEngines,
	handleFlf2v,
	handleMotionCanvas,
	handlePortrait,
	type ThreeAxisCliDeps,
} from "./cli-3axis.ts";
import { handleFlat2d, handleSprite, type Flat2dCliDeps } from "./cli-flat2d.ts";
import {
	fail,
	getBool,
	getOptionalBool,
	getOptionalStr,
	getStr,
	handleCatalog,
	handleFx,
	handleMix,
	handleMotion,
	handleSfx,
	handleSync,
	parseDurationFlag,
	parseFrameFlag,
	parseOptionalNumber,
	parseVideoArgs,
	type FlagMap,
	type VideoCliOutcome,
} from "./cli-media.ts";
import {
	createCompose25dTemplate,
	exportCompose25dRemotion,
	lintCompose25dSpec,
	loadCompose25dSpec,
	renderCompose25d,
} from "./compose25d.ts";
import { buildStackComparison, probeVideoEnv, type ProbeEnvOptions } from "./env.ts";
import {
	createLookbook,
	getLookbook,
	renderLookbook,
	type LookbookFrameInput,
	type LookbookRunner,
} from "./lookbook.ts";
import { compareQcReports, runVideoQc, type QcReportComparable, type QcRunner } from "./qc.ts";
import { buildPilotGate, deriveShotPlanTiming, lintShotPlan, loadShotPlan, loadSyncMap } from "./shot-plan.ts";
import { writeAtomic } from "./store.ts";

export { parseVideoArgs };
export type { VideoCliOutcome };

export type VideoCliDeps = ThreeAxisCliDeps &
	Flat2dCliDeps & {
		lookbookRunner?: LookbookRunner;
		qcRunner?: QcRunner;
		envProbeOpts?: ProbeEnvOptions;
	};

function handleStacks(flags: FlagMap, deps: VideoCliDeps, asJson: boolean): VideoCliOutcome {
	const rawFormat = getStr(flags, "format");
	if (rawFormat && !isDesignFormat(rawFormat)) {
		return fail(`지원하지 않는 --format 값이에요: "${rawFormat}"`, asJson);
	}
	const rawChar = getStr(flags, "character-mode");
	if (rawChar && !isCharacterMode(rawChar)) {
		return fail(`지원하지 않는 --character-mode 값이에요: "${rawChar}"`, asJson);
	}
	const rawPlatform = getStr(flags, "platform");
	if (rawPlatform && !isPlatform(rawPlatform)) {
		return fail(`지원하지 않는 --platform 값이에요: "${rawPlatform}" (youtube | shorts | reels | square)`, asJson);
	}
	const maxOptions = parseOptionalNumber(flags, "max");
	if (maxOptions !== undefined && (!Number.isInteger(maxOptions) || maxOptions < 1)) {
		return fail(`유효하지 않은 --max 값이에요: "${maxOptions}" (1 이상의 정수 필요)`, asJson);
	}
	const includeSetupNeeded = getOptionalBool(flags, "include-setup");
	const env = probeVideoEnv(deps.dataDir, deps.repoRoot, deps.envProbeOpts);
	const comparison = buildStackComparison(env, {
		format: rawFormat as DesignFormatId | undefined,
		characterMode: rawChar as CharacterModeId | undefined,
		platform: rawPlatform as PlatformId | undefined,
		maxOptions,
		includeSetupNeeded,
	});
	return {
		code: 0,
		asJson,
		json: { ok: true, ...comparison },
		lines: comparison.decisionCardLines,
	};
}

function handleEnv(deps: VideoCliDeps, asJson: boolean): VideoCliOutcome {
	const report = probeVideoEnv(deps.dataDir, deps.repoRoot, deps.envProbeOpts);
	const { summaryLines, ...jsonReport } = report;
	return {
		code: 0,
		asJson,
		json: { ok: true, ...jsonReport },
		lines: summaryLines,
	};
}

async function loadOrRunQcForCompare(
	targetPath: string,
	opts: {
		platform?: PlatformId;
		bibleSlug?: string;
		silentOk: boolean;
		deps: VideoCliDeps;
	},
): Promise<QcReportComparable> {
	const abs = resolve(targetPath);
	if (extname(abs).toLowerCase() === ".json") {
		if (!existsSync(abs)) {
			throw new Error(`QC 리포트 JSON을 찾을 수 없어요: ${abs}`);
		}
		const parsed = JSON.parse(readFileSync(abs, "utf8")) as Partial<QcReportComparable> | null;
		if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.checks)) {
			throw new Error(`유효한 QC 리포트 JSON이 아니에요 (checks 배열 필요): ${abs}`);
		}
		return parsed as QcReportComparable;
	}
	const report = await runVideoQc(abs, {
		platform: opts.platform,
		bibleSlug: opts.bibleSlug,
		dataDir: opts.deps.dataDir,
		silentOk: opts.silentOk,
		skipStrip: true,
		runner: opts.deps.qcRunner,
		whichFn: opts.deps.envProbeOpts?.whichFn,
	});
	if (report.error) {
		throw new Error(`QC 실행 실패(${abs}): ${report.error}`);
	}
	return report;
}

async function handleQc(pos: string[], flags: FlagMap, deps: VideoCliDeps, asJson: boolean): Promise<VideoCliOutcome> {
	const rawPlatform = getStr(flags, "platform");
	if (rawPlatform && !isPlatform(rawPlatform)) {
		return fail(`지원하지 않는 platform이에요: "${rawPlatform}" (youtube | shorts | reels | square)`, asJson);
	}
	const rawCharMode = getStr(flags, "character-mode");
	if (rawCharMode && !isCharacterMode(rawCharMode)) {
		return fail(`지원하지 않는 --character-mode 값이에요: "${rawCharMode}"`, asJson);
	}
	const rawFormat = getStr(flags, "format");
	if (rawFormat && !isDesignFormat(rawFormat)) {
		return fail(`지원하지 않는 --format 값이에요: "${rawFormat}"`, asJson);
	}
	if (pos[1] === "compare") {
		const beforeArg = pos[2];
		const afterArg = pos[3];
		if (!beforeArg || !afterArg) {
			return fail("qc compare requires <before.json|mp4> <after.json|mp4>", asJson);
		}
		const compareOpts = {
			platform: rawPlatform as PlatformId | undefined,
			bibleSlug: getStr(flags, "bible"),
			silentOk: getBool(flags, "silent-ok"),
			deps,
		};
		const beforeReport = await loadOrRunQcForCompare(beforeArg, compareOpts);
		const afterReport = await loadOrRunQcForCompare(afterArg, compareOpts);
		const comparison = compareQcReports(beforeReport, afterReport);
		const { summaryLines, ...jsonCmp } = comparison;
		return {
			code: 0,
			asJson,
			json: {
				ok: true,
				beforePath: resolve(beforeArg),
				afterPath: resolve(afterArg),
				...jsonCmp,
			},
			lines: summaryLines,
		};
	}
	const videoPath = pos[1] ?? getStr(flags, "video");
	if (!videoPath) return fail("qc requires <video.mp4>", asJson);
	const report = await runVideoQc(videoPath, {
		platform: rawPlatform as PlatformId | undefined,
		bibleSlug: getStr(flags, "bible"),
		characterMode: rawCharMode as CharacterModeId | undefined,
		format: rawFormat as DesignFormatId | undefined,
		dataDir: deps.dataDir,
		outDir: getStr(flags, "out-dir"),
		silentOk: getBool(flags, "silent-ok"),
		skipStrip: getBool(flags, "no-strip"),
		stripFps: parseOptionalNumber(flags, "strip-fps"),
		runner: deps.qcRunner,
		whichFn: deps.envProbeOpts?.whichFn,
	});
	const { summaryLines, ...jsonReport } = report;
	return {
		code: report.ok ? 0 : 1,
		asJson,
		json: jsonReport as unknown as Record<string, unknown>,
		lines: summaryLines,
	};
}

function parseFramesArg(flags: FlagMap): LookbookFrameInput[] {
	const framesFile = getStr(flags, "frames-file");
	const framesJson = getStr(flags, "frames-json");
	if (!framesFile && !framesJson) {
		throw new Error("lookbook create requires --frames-file <json|-> or --frames-json '[...]'");
	}
	const rawText = framesFile
		? framesFile === "-"
			? readFileSync(0, "utf8")
			: readFileSync(framesFile, "utf8")
		: framesJson!;
	const parsed = JSON.parse(rawText) as unknown;
	const list = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).frames)
			? (parsed as Record<string, unknown>).frames
			: null;
	if (!Array.isArray(list)) {
		throw new Error("frames JSON은 배열이거나 { frames: [...] } 객체여야 해요");
	}
	return list as LookbookFrameInput[];
}

async function handleLookbook(pos: string[], flags: FlagMap, deps: VideoCliDeps, asJson: boolean): Promise<VideoCliOutcome> {
	const sub = pos[1];
	const slug = pos[2] ?? getStr(flags, "slug");
	if (sub === "create") {
		if (!slug) return fail("lookbook create requires <slug> or --slug <id>", asJson);
		const durationSec = parseDurationFlag(flags);
		const frames = parseFramesArg(flags);
		const env = probeVideoEnv(deps.dataDir, deps.repoRoot, deps.envProbeOpts);
		const created = createLookbook(deps.dataDir, {
			slug,
			topic: getStr(flags, "topic") ?? "",
			platform: getStr(flags, "platform") ?? "",
			durationSec,
			decisionCardMarkdown: getStr(flags, "decision-card"),
			env,
			overwrite: getBool(flags, "overwrite"),
			frames,
		});
		const lines = [
			`시안 룩북을 생성했어요: ${created.lookbook.slug} (${created.lookbook.frames.length}장)`,
			...created.lookbook.frames.map(f => `  #${f.index} ${f.label}: ${f.stack} [${f.previewMode}]`),
			...(flags["decision-card"] !== undefined && created.lookbook.decisionCardMarkdown
				? ["", created.lookbook.decisionCardMarkdown]
				: []),
			...(created.warnings.length > 0 ? ["프롬프트 위생 경고:", ...created.warnings.map(w => `  - ${w}`)] : []),
		];
		return {
			code: 0,
			asJson,
			json: { ok: true, lookbook: created.lookbook, warnings: created.warnings },
			lines,
		};
	}
	if (sub === "get") {
		if (!slug) return fail("lookbook get requires <slug>", asJson);
		const found = getLookbook(deps.dataDir, slug);
		if (!found) return fail(`시안 룩북을 찾을 수 없어요: ${slug}`, asJson);
		const lines = [
			`${found.slug} | ${found.topic} (${found.platform} ${found.aspect})`,
			...found.frames.map(
				f => `  #${f.index} ${f.label}: ${f.format} × ${f.characterMode} → ${f.stack} [${f.previewMode}/${f.status}]${f.imagePath ? ` ${f.imagePath}` : ""}`,
			),
		];
		return { code: 0, asJson, json: { ok: true, lookbook: found }, lines };
	}
	if (sub === "render") {
		if (!slug) return fail("lookbook render requires <slug> or --slug <id>", asJson);
		const frame = parseFrameFlag(flags);
		const out = await renderLookbook(deps.dataDir, slug, {
			dryRun: getBool(flags, "dry-run"),
			force: getBool(flags, "force"),
			frame,
			repoRoot: deps.repoRoot,
			runner: deps.lookbookRunner,
		});
		const lines = out.dryRun
			? [
				`[dry-run] Flow 시안 ${out.commands.length}장 생성 예정 (${slug})`,
				...out.commands.map((c, i) => `  #${i + 1}: ${c.join(" ")}`),
				...out.skippedCodeFrames.map(s => `  [skip #${s.index}] ${s.guidance}`),
			]
			: [
				...out.files.map(file => `[file] ${file}`),
				...out.skippedCodeFrames.map(s => `[code-preview #${s.index}] ${s.guidance}`),
				`시안 룩북 렌더 결과 (${slug}): 렌더 ${out.renderedCount}건 · 코드스킵 ${out.skippedCodeFrames.length}건 · 실패 ${out.failedCount}건`,
			];
		const { commands, ...restOut } = out;
		const jsonPayload = out.dryRun ? out : restOut;
		return { code: out.ok ? 0 : 1, asJson, json: jsonPayload as unknown as Record<string, unknown>, lines };
	}
	return fail("lookbook 하위 명령은 create | get | render 중 하나여야 해요", asJson);
}

function handleBibleMutation(
	sub: string,
	slug: string | undefined,
	flags: FlagMap,
	deps: VideoCliDeps,
	asJson: boolean,
): VideoCliOutcome {
	if (!slug) return fail(`bible ${sub} requires <slug>`, asJson);
	if (sub === "create") {
		const bible = createBible(deps.dataDir, {
			slug,
			name: getStr(flags, "name") ?? "",
			platform: getStr(flags, "platform") ?? "",
			format: getStr(flags, "format") ?? "",
			characterMode: getStr(flags, "character-mode") ?? "",
			stack: getStr(flags, "stack") ?? "",
			codeStyle: getStr(flags, "code-style"),
			flowCharacter: getStr(flags, "flow-character"),
			flowWorld: getStr(flags, "flow-world"),
			flowStyle: getStr(flags, "flow-style"),
			expressionRange: getStr(flags, "expression-range"),
			characterDetail: getStr(flags, "character-detail"),
			palette: getStr(flags, "palette"),
			subtitleStyle: getStr(flags, "subtitle-style"),
			motionPreset: getStr(flags, "motion-preset"),
			audioPreset: getStr(flags, "audio-preset"),
			fxPreset: getStr(flags, "fx-preset"),
			lookbookRef: getStr(flags, "lookbook-ref"),
			notes: getStr(flags, "notes"),
			overwrite: getBool(flags, "overwrite"),
		});
		return { code: 0, asJson, json: { ok: true, bible }, lines: [`시리즈 바이블을 생성했어요: ${bible.slug} (${bible.name})`] };
	}
	if (sub === "update") {
		const bible = updateBible(deps.dataDir, slug, {
			name: getStr(flags, "name"),
			platform: getStr(flags, "platform"),
			format: getStr(flags, "format"),
			characterMode: getStr(flags, "character-mode"),
			stack: getStr(flags, "stack"),
			codeStyle: getOptionalStr(flags, "code-style"),
			flowCharacter: getOptionalStr(flags, "flow-character"),
			flowWorld: getOptionalStr(flags, "flow-world"),
			flowStyle: getOptionalStr(flags, "flow-style"),
			expressionRange: getOptionalStr(flags, "expression-range"),
			characterDetail: getOptionalStr(flags, "character-detail"),
			palette: getOptionalStr(flags, "palette"),
			subtitleStyle: getStr(flags, "subtitle-style"),
			motionPreset: getOptionalStr(flags, "motion-preset"),
			audioPreset: getOptionalStr(flags, "audio-preset"),
			fxPreset: getOptionalStr(flags, "fx-preset"),
			lookbookRef: getOptionalStr(flags, "lookbook-ref"),
			notes: getOptionalStr(flags, "notes"),
			force: getBool(flags, "force"),
		});
		return { code: 0, asJson, json: { ok: true, bible }, lines: [`시리즈 바이블을 수정했어요: ${bible.slug}`] };
	}
	if (sub === "lock") {
		const locked = !getBool(flags, "unlock");
		const bible = lockBible(deps.dataDir, slug, locked);
		return { code: 0, asJson, json: { ok: true, bible }, lines: [`시리즈 바이블을 ${locked ? "잠갔어요" : "잠금 해제했어요"}: ${bible.slug}`] };
	}
	const deleted = deleteBible(deps.dataDir, slug, { force: getBool(flags, "force") });
	if (!deleted) return fail(`바이블을 찾을 수 없어요: ${slug}`, asJson);
	return { code: 0, asJson, json: { ok: true, deleted: true, slug }, lines: [`시리즈 바이블을 삭제했어요: ${slug}`] };
}

function handleBible(pos: string[], flags: FlagMap, deps: VideoCliDeps, asJson: boolean): VideoCliOutcome {
	const sub = pos[1];
	const slug = pos[2] ?? getStr(flags, "slug");
	if (sub === "list") {
		const bibles = listBibles(deps.dataDir);
		const lines = bibles.length
			? bibles.map(b => `${b.slug} | ${b.name} | ${b.platform}(${b.aspect}) | ${b.format} × ${b.characterMode} → ${b.stack}${b.codeStyle ? `[${b.codeStyle}]` : ""} ${b.locked ? "[잠금]" : "[초안]"}`)
			: ["저장된 시리즈 바이블이 없어요."];
		return { code: 0, asJson, json: { ok: true, bibles }, lines };
	}
	if (sub === "get") {
		if (!slug) return fail("bible get requires <slug>", asJson);
		const bible = getBible(deps.dataDir, slug);
		if (!bible) return fail(`바이블을 찾을 수 없어요: ${slug}`, asJson);
		return {
			code: 0,
			asJson,
			json: { ok: true, bible },
			lines: [`${bible.slug} (${bible.name}) | ${bible.platform} ${bible.resolution} | ${bible.format} × ${bible.characterMode} → ${bible.stack}${bible.codeStyle ? `[${bible.codeStyle}]` : ""} ${bible.locked ? "[잠금]" : "[초안]"}`],
		};
	}
	if (sub === "brief") {
		if (!slug) return fail("bible brief requires <slug>", asJson);
		const bible = getBible(deps.dataDir, slug);
		if (!bible) return fail(`바이블을 찾을 수 없어요: ${slug}`, asJson);
		const durationSec = parseDurationFlag(flags);
		const brief = compileEpisodeBrief(bible, {
			episode: getStr(flags, "episode") ?? "",
			durationSec,
			repoRoot: deps.repoRoot,
		});
		const { summaryLines: _summaryLines, ...jsonBrief } = brief;
		return { code: 0, asJson, json: { ok: true, ...jsonBrief }, lines: [brief.briefMarkdown] };
	}
	if (sub === "create" || sub === "update" || sub === "lock" || sub === "delete") {
		return handleBibleMutation(sub, slug, flags, deps, asJson);
	}
	return fail("bible 하위 명령은 create | get | list | update | lock | delete | brief 중 하나여야 해요", asJson);
}

function handlePlan(pos: string[], flags: FlagMap, deps: VideoCliDeps, asJson: boolean): VideoCliOutcome {
	const sub = pos[1];
	const planPath = pos[2] ?? getStr(flags, "plan");
	if (sub === "lint") {
		if (!planPath) return fail("plan lint requires <plan.json>", asJson);
		const plan = loadShotPlan(planPath);
		const bibleSlug = getStr(flags, "bible");
		let bible = null;
		if (bibleSlug) {
			bible = getBible(deps.dataDir, bibleSlug);
			if (!bible) return fail(`바이블을 찾을 수 없어요: ${bibleSlug}`, asJson);
		}
		const syncPath = getStr(flags, "sync");
		const syncMap = syncPath ? loadSyncMap(syncPath) : null;
		const report = lintShotPlan(plan, { planPath, bible, syncMap });
		const { summaryLines, ...jsonReport } = report;
		return {
			code: report.ok ? 0 : 1,
			asJson,
			json: jsonReport as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}
	if (sub === "derive-timing") {
		if (!planPath) return fail("plan derive-timing requires <plan.json>", asJson);
		const syncPath = getStr(flags, "sync");
		if (!syncPath) return fail("plan derive-timing requires --sync <sync-map.json>", asJson);
		const plan = loadShotPlan(planPath);
		const syncMap = loadSyncMap(syncPath);
		const result = deriveShotPlanTiming(plan, syncMap, {
			fps: parseOptionalNumber(flags, "fps"),
			beatSnap: getBool(flags, "beat-snap"),
			jcutSec: parseOptionalNumber(flags, "jcut"),
			lcutSec: parseOptionalNumber(flags, "lcut"),
			syncPath,
			outPath: getStr(flags, "out"),
		});
		const emitSfxCuesPath = getStr(flags, "emit-sfx-cues");
		let absSfxCuesPath: string | undefined;
		if (emitSfxCuesPath) {
			absSfxCuesPath = resolve(emitSfxCuesPath);
			writeAtomic(absSfxCuesPath, `${JSON.stringify({ suggestedSfxCues: result.transitionSfxCues }, null, 2)}\n`);
		}
		const { summaryLines, ...jsonResult } = result;
		return {
			code: 0,
			asJson,
			json: {
				...(jsonResult as unknown as Record<string, unknown>),
				...(absSfxCuesPath ? { sfxCuesPath: absSfxCuesPath } : {}),
			},
			lines: [...summaryLines, ...(absSfxCuesPath ? [`[file] ${absSfxCuesPath}`] : [])],
		};
	}
	if (sub === "pilot") {
		if (!planPath) return fail("plan pilot requires <plan.json>", asJson);
		const plan = loadShotPlan(planPath);
		const result = buildPilotGate(plan, { shotId: getStr(flags, "shot") });
		const { summaryLines, ...jsonResult } = result;
		return {
			code: 0,
			asJson,
			json: jsonResult as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}
	return fail("plan 하위 명령은 lint | derive-timing | pilot 중 하나여야 해요", asJson);
}

async function handleCompose(
	pos: string[],
	flags: FlagMap,
	deps: VideoCliDeps,
	asJson: boolean,
): Promise<VideoCliOutcome> {
	const sub = pos[1];
	const target = pos[2] ?? getStr(flags, "spec") ?? getStr(flags, "out");
	if (sub === "init") {
		if (!target) return fail("compose init requires <out.json>", asJson);
		const rawPlatform = getStr(flags, "platform");
		if (rawPlatform && !isPlatform(rawPlatform)) {
			return fail(`지원하지 않는 --platform 값이에요: "${rawPlatform}"`, asJson);
		}
		let layersManifest:
			| { backgroundPath?: string; layers?: Array<{ id?: string; name?: string; role?: string; path: string; bbox?: number[] }> }
			| undefined;
		const fromLayers = getStr(flags, "from-layers");
		if (fromLayers) {
			const absLayers = resolve(fromLayers);
			if (!existsSync(absLayers)) {
				return fail(`layers.json 파일을 찾을 수 없어요: ${absLayers}`, asJson);
			}
			layersManifest = JSON.parse(readFileSync(absLayers, "utf8")) as typeof layersManifest;
		}
		const spec = createCompose25dTemplate({
			platform: (rawPlatform as PlatformId | undefined) ?? "youtube",
			title: getStr(flags, "title"),
			durationSec: parseDurationFlag(flags),
			fps: parseOptionalNumber(flags, "fps"),
			layersManifest,
		});
		const absOut = resolve(target);
		writeAtomic(absOut, `${JSON.stringify(spec, null, 2)}\n`);
		return {
			code: 0,
			asJson,
			json: { ok: true, outPath: absOut, spec },
			lines: [`2.5D 씬 스펙 템플릿을 생성했어요: ${absOut}`, `[file] ${absOut}`],
		};
	}
	if (sub === "lint") {
		if (!target) return fail("compose lint requires <scene25d.json>", asJson);
		const loaded = loadCompose25dSpec(target);
		const report = lintCompose25dSpec(loaded.spec, { baseDir: loaded.baseDir, checkFiles: true });
		const { summaryLines, ...jsonReport } = report;
		return {
			code: report.ok ? 0 : 1,
			asJson,
			json: { ...jsonReport, specPath: loaded.absPath } as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}
	if (sub === "render") {
		if (!target) return fail("compose render requires <scene25d.json>", asJson);
		const outPath = getStr(flags, "out");
		if (!outPath) return fail("compose render requires --out <out.mp4|pilotDir>", asJson);
		const rawRenderer = getStr(flags, "renderer");
		if (rawRenderer && rawRenderer !== "auto" && rawRenderer !== "depth-parallax" && rawRenderer !== "svg") {
			return fail(`지원하지 않는 --renderer 값이에요: "${rawRenderer}" (auto | depth-parallax | svg)`, asJson);
		}
		const loaded = loadCompose25dSpec(target);
		const res = await renderCompose25d(loaded.spec, {
			outPath,
			baseDir: loaded.baseDir,
			audioPath: getStr(flags, "audio"),
			syncMapPath: getStr(flags, "sync"),
			pilot: getBool(flags, "pilot"),
			crf: parseOptionalNumber(flags, "crf"),
			renderer: rawRenderer as "auto" | "depth-parallax" | "svg" | undefined,
			pythonPath: getStr(flags, "python"),
			dataDir: deps.dataDir,
		});
		const { summaryLines, ...jsonRes } = res;
		return {
			code: 0,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}
	if (sub === "export-remotion") {
		if (!target) return fail("compose export-remotion requires <scene25d.json>", asJson);
		const outDir = getStr(flags, "out");
		if (!outDir) return fail("compose export-remotion requires --out <dir>", asJson);
		const loaded = loadCompose25dSpec(target);
		const res = exportCompose25dRemotion(loaded.spec, outDir);
		const { summaryLines, ...jsonRes } = res;
		return {
			code: 0,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}
	return fail("compose 하위 명령은 init | lint | render | export-remotion 중 하나여야 해요", asJson);
}

const USAGE = [
	"usage: bun features/video-direction/bin/video.ts <command> [options]",
	"  env [--json]",
	"  stacks [--format <id>] [--character-mode <id>] [--platform <id>] [--max N] [--include-setup] [--json]",
	"  plan lint <plan.json> [--bible <slug>] [--sync <sync-map.json>] [--json]",
	"  plan derive-timing <plan.json> --sync <sync-map.json> [--out <p>] [--fps 30] [--beat-snap] [--jcut 0.25] [--lcut 0.2] [--emit-sfx-cues <p>] [--json]",
	"  plan pilot <plan.json> [--shot <id>] [--json]",
	"  compose init <out.json> [--platform youtube|shorts|reels|square] [--title <t>] [--duration N] [--fps 30] [--from-layers <layers.json>] [--json]",
	"  compose lint <scene25d.json> [--json]",
	"  compose render <scene25d.json> --out <out.mp4|pilotDir> [--renderer auto|depth-parallax|svg] [--audio <p>] [--sync <sync.json>] [--pilot] [--crf 18] [--json]",
	"  compose export-remotion <scene25d.json> --out <dir> [--json]",
	"  depth probe [--json] | estimate --in <img.png> --out <depth.png> [--mode auto|depth-anything|layered] [--force] [--strict] [--json]",
	"  motion curve <spring|anticipation|overshoot|breathe|stagger> [--fps 30] [--duration 1.0] [--stiffness 180] [--damping 18] [--mass 1] [--from 0] [--to 1] [--pullback 0.15] [--amount 0.15] [--period 3.2] [--amplitude 0.03] [--count 5] [--step 0.08] [--stagger-curve ease-out] [--out <json>] [--json]",
	"  qc <video.mp4> [--platform youtube|shorts|reels|square] [--bible <slug>] [--format <id>] [--character-mode <id>] [--out-dir <dir>] [--strip-fps N] [--silent-ok] [--no-strip] [--json]",
	"  qc compare <before.json|mp4> <after.json|mp4> [--platform <p>] [--bible <slug>] [--json]",
	"  catalog [--json]",
	"  sync <inputAudioOrVideo> [--fps 30] [--spectral] [--rhythm] [--backend auto|builtin|demucs] [--rhythm-out <audio-sync.json>] [--stems-dir <dir>] [--out <sync.json>] [--subtitles <srt|vtt|json>] [--min-gap 0.18] [--json]",
	"  flat2d brief [--topic <t>] [--text <script>] [--script-file <p>] [--audio <p>] [--mode auto|explainer|story|music] [--preset auto|flat-cel|doodle] [--platform auto|youtube|shorts|reels|square] [--character <desc|none>] [--duration N] [--out <brief.json>] [--json]",
	"  flat2d init <dir> [--mode explainer|story|music] [--preset flat-cel|doodle] [--platform youtube|shorts|reels|square] [--fps 30] [--duration N] [--bpm N] [--title <t>] [--sync <json>] [--sprite <manifest.json>] [--audio <p>] [--force] [--json]",
	"  flat2d lint <dir> [--json]",
	"  flat2d qa <dir> [--composition <id>] [--out <dir>] [--max-frames 9] [--timeout <ms>] [--json]",
	"  flat2d asset plan <dir> [--scene <id>] [--kind bg|prop|fg] [--subject <desc>] [--style flat-cel|doodle] [--palette-index N] [--brief <brief.json>] [--json]",
	"  flat2d asset add <dir> <input.png> --kind bg|prop|fg --id <assetId> [--scene <id>] [--chroma-bg auto|#hex|none] [--chroma-tolerance 38] [--placement <p>] [--entrance <e>] [--motion <m>] [--scale 1] [--max-dim <px>] [--parallax-speed <n>] [--json]",
	"  sprite plan <action> [--frames N] [--style flat-cel|doodle] [--character <desc>] [--ref <img.png>] [--poses \"a|b|...\"] [--base <manifest.json>] [--brief <brief.json>] [--json]",
	"  sprite normalize <input.png|dir|a.png,b.png> --out <dir> [--cols N] [--rows M] [--size WxH] [--chroma-bg auto|#hex] [--action <name>] [--play-mode <m>] [--trigger <t>] [--anchor-mode foot-band|bbox-center] [--max-cols 8] [--json]",
	"  sprite add <base-manifest.json> <input> --action <name> [--out <dir>] [--cols N] [--rows M] [--chroma-bg auto|#hex] [--scale-match median-height|same-scale|fit] [--replace-action] [--json]",
	"  mc|motion-canvas init <outDir> [--preset comic-music|editorial-promo] [--platform youtube|reels|shorts] [--title <t>] [--audio <p>] [--fps 30] [--duration N] [--force] [--json]",
	"  sfx list [--json]",
	"  sfx synth <preset> --out <file.wav> [--duration N] [--pitch N] [--intensity 0..1] [--pan -1..1] [--seed N] [--json]",
	"  mix --out <mix.wav|m4a> [--voice <p>] [--bgm <p>] [--cues <json|->] [--ambience <p|room_tone>] [--duration N] [--fps 30] [--bgm-db -12] [--duck-db -20] [--voice-offset N] [--bgm-offset N] [--lufs -14] [--tp -1.5] [--json]",
	"  fx presets [--json]",
	"  fx finish <in.mp4> --out <out.mp4> [--preset <p>] [--grain 0..1] [--vignette 0..1] [--bloom 0..1] [--chromatic 0..1] [--ken-burns <mode>] [--punch-at t1,t2] [--punch-strength 0.035] [--punch-dur 0.22] [--scrim-bottom 0..1] [--letterbox none|cinema_239|wide_200] [--shake-at t1,t2] [--fade-in N] [--fade-out N] [--lut <cube>] [--crf 18] [--json]",
	"  fx concat <c1> <c2> [...] --out <out.mp4> [--transition <id>] [--transitions t1,t2] [--transition-dur 0.35] [--transition-durs d1,d2] [--plan <plan.json>] [--audio-fade 0.25] [--jcut N] [--lcut N] [--emit-sfx-cues <p>] [--crf 18] [--json]",
	"  lookbook create|get|render <slug> ... [--decision-card [md]] [--json]",
	"  bible create|get|list|update|lock|delete|brief ... [--expression-range subtle|natural|expressive] [--character-detail <summary>] [--motion-preset ...] [--audio-preset ...] [--fx-preset ...] [--json]",
	"  engines status | setup <depth|portrait-mlx|rhythm-audio> [--with-joyvasa] [--dry-run] [--rebuild] [--json]",
	"  portrait backends | animate --source <img.png> (--audio <wav> | --driving <mp4>) --out <out.mp4> [--profile quality|speed|turbo|ultra] [--backend <id>] [--animal] [--retarget-eyes] [--retarget-lip] [--dry-run] [--json]",
	"  flf2v plan (--keyframes a.png,b.png,... | --plan plan.json) [--out <p>] [--aspect 16:9|9:16] [--json] | render <plan.json> [--dry-run] [--force] [--json] | verify <plan.json> [--max-mad 0.15] [--json] | assemble <segments.json> --out <out.mp4> [--json]",
	"  critique contact-sheet --inputs <a.png,b.png,...> --out <sheet.png> [--cols N] [--width 480] [--height 270] [--json] | beat-check --sync <sync.json> --video <clip.mp4> [--tolerance-ms 120] [--threshold 8] [--json]",
];

export async function dispatchVideoCli(argv: readonly string[], deps: VideoCliDeps): Promise<VideoCliOutcome> {
	const rawAsJson = argv.includes("--json") || argv.includes("--json=true");
	let pos: string[];
	let flags: FlagMap;
	try {
		const parsed = parseVideoArgs(argv);
		pos = parsed.pos;
		flags = parsed.flags;
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err), rawAsJson);
	}
	const asJson = getBool(flags, "json");
	const cmd = pos[0];
	if (!cmd || cmd === "help" || getBool(flags, "help")) {
		return { code: 0, asJson, json: { ok: true, usage: USAGE }, lines: USAGE };
	}
	try {
		if (cmd === "env") return handleEnv(deps, asJson);
		if (cmd === "stacks") return handleStacks(flags, deps, asJson);
		if (cmd === "plan") return handlePlan(pos, flags, deps, asJson);
		if (cmd === "compose") return await handleCompose(pos, flags, deps, asJson);
		if (cmd === "depth") return await handleDepth(pos, flags, deps, asJson);
		if (cmd === "motion") return handleMotion(pos, flags, asJson);
		if (cmd === "qc") return await handleQc(pos, flags, deps, asJson);
		if (cmd === "catalog") return handleCatalog(asJson);
		if (cmd === "sync") return await handleSync(pos, flags, asJson, deps);
		if (cmd === "flat2d") return await handleFlat2d(pos, flags, deps, asJson);
		if (cmd === "sprite") return handleSprite(pos, flags, asJson);
		if (cmd === "mc" || cmd === "motion-canvas") return handleMotionCanvas(pos, flags, asJson);
		if (cmd === "sfx") return handleSfx(pos, flags, asJson);
		if (cmd === "mix") return await handleMix(flags, asJson);
		if (cmd === "fx") return await handleFx(pos, flags, asJson);
		if (cmd === "lookbook") return await handleLookbook(pos, flags, deps, asJson);
		if (cmd === "bible") return handleBible(pos, flags, deps, asJson);
		if (cmd === "engines") return await handleEngines(pos, flags, deps, asJson);
		if (cmd === "portrait") return await handlePortrait(pos, flags, deps, asJson);
		if (cmd === "flf2v") return await handleFlf2v(pos, flags, deps, asJson);
		if (cmd === "critique") return await handleCritique(pos, flags, deps, asJson);
		return fail(`알 수 없는 명령이에요: ${cmd}`, asJson);
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err), asJson);
	}
}
