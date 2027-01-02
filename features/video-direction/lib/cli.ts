import { readFileSync } from "node:fs";
import { isSfxPreset, runAudioMix, SFX_PRESETS, synthesizeSfxWav } from "./audio.ts";
import {
	compileEpisodeBrief,
	createBible,
	deleteBible,
	getBible,
	listBibles,
	lockBible,
	updateBible,
} from "./bible.ts";
import { catalogSnapshot, isPlatform, type PlatformId } from "./catalog.ts";
import { probeVideoEnv, type ProbeEnvOptions } from "./env.ts";
import {
	FX_PRESETS,
	FX_TRANSITIONS,
	isFxPreset,
	isFxTransition,
	parseShakeAtList,
	runFxConcat,
	runFxFinish,
	type FxPresetId,
	type FxTransitionId,
} from "./fx.ts";
import {
	createLookbook,
	getLookbook,
	renderLookbook,
	type LookbookFrameInput,
	type LookbookRunner,
} from "./lookbook.ts";
import { runVideoQc, type QcRunner } from "./qc.ts";
import { buildPilotGate, deriveShotPlanTiming, lintShotPlan, loadShotPlan, loadSyncMap } from "./shot-plan.ts";
import { runAudioSync } from "./sync.ts";

export type VideoCliDeps = {
	dataDir: string;
	repoRoot: string;
	lookbookRunner?: LookbookRunner;
	qcRunner?: QcRunner;
	envProbeOpts?: ProbeEnvOptions;
};

export type VideoCliOutcome = {
	code: number;
	asJson: boolean;
	json: Record<string, unknown>;
	lines: string[];
};

type FlagMap = Record<string, string | boolean>;

const BOOL_OPTIONS = new Set([
	"json",
	"help",
	"h",
	"dry-run",
	"force",
	"overwrite",
	"unlock",
	"silent-ok",
	"no-strip",
	"beat-snap",
]);

export function parseVideoArgs(argv: readonly string[]): { pos: string[]; flags: FlagMap } {
	const pos: string[] = [];
	const flags: FlagMap = {};
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i]!;
		if (token === "--") {
			pos.push(...argv.slice(i + 1));
			break;
		}
		if (token.startsWith("--")) {
			const eq = token.indexOf("=");
			if (eq >= 0) {
				flags[token.slice(2, eq)] = token.slice(eq + 1);
			} else {
				const key = token.slice(2);
				if (BOOL_OPTIONS.has(key)) {
					flags[key] = true;
				} else {
					const next = argv[i + 1];
					if (next === undefined || next.startsWith("--") || next === "-h") {
						throw new Error(`옵션 --${key}에 값이 필요해요`);
					}
					flags[key] = next;
					i++;
				}
			}
		} else if (token === "-h") {
			flags.help = true;
		} else {
			pos.push(token);
		}
	}
	return { pos, flags };
}

function getStr(flags: FlagMap, key: string): string | undefined {
	const val = flags[key];
	return typeof val === "string" && val.length > 0 ? val : undefined;
}

function getOptionalStr(flags: FlagMap, key: string): string | undefined {
	const val = flags[key];
	return typeof val === "string" ? val : undefined;
}

function getBool(flags: FlagMap, key: string): boolean {
	return flags[key] === true || flags[key] === "true";
}

function parseDurationFlag(flags: FlagMap): number | undefined {
	if (flags.duration === undefined) return undefined;
	if (typeof flags.duration !== "string" || !flags.duration.trim()) {
		throw new Error("유효하지 않은 --duration 값이에요 (양의 숫자 초 단위 필요)");
	}
	const num = Number(flags.duration);
	if (!Number.isFinite(num) || num <= 0) {
		throw new Error(`유효하지 않은 --duration 값이에요: "${flags.duration}" (양의 숫자 초 단위 필요)`);
	}
	return num;
}

function parseOptionalNumber(flags: FlagMap, key: string): number | undefined {
	const raw = flags[key];
	if (raw === undefined) return undefined;
	if (typeof raw !== "string" || !raw.trim()) {
		throw new Error(`유효하지 않은 --${key} 값이에요 (숫자 필요)`);
	}
	const num = Number(raw);
	if (!Number.isFinite(num)) {
		throw new Error(`유효하지 않은 --${key} 값이에요: "${raw}" (숫자 필요)`);
	}
	return num;
}

function parseFrameFlag(flags: FlagMap): number | undefined {
	if (flags.frame === undefined) return undefined;
	if (typeof flags.frame !== "string" || !/^[1-9]\d*$/.test(flags.frame.trim())) {
		throw new Error(`유효하지 않은 --frame 값이에요: "${String(flags.frame)}" (1 이상의 정수 필요)`);
	}
	return Number(flags.frame.trim());
}

function fail(message: string, asJson = false): VideoCliOutcome {
	return { code: 1, asJson, json: { ok: false, error: message }, lines: [`오류: ${message}`] };
}

function handleCatalog(asJson: boolean): VideoCliOutcome {
	const snap = catalogSnapshot();
	const lines = [
		`디자인 형식 (${snap.formats.length}종): ${snap.formats.map(f => `${f.id}(${f.nameKo})`).join(", ")}`,
		`캐릭터 표현 (${snap.characterModes.length}종): ${snap.characterModes.map(c => `${c.id}(${c.nameKo})`).join(", ")}`,
		`기술스택 (${snap.stacks.length}종): ${snap.stacks.map(s => s.id).join(", ")}`,
		`플랫폼 (${snap.platforms.length}종): ${snap.platforms.map(p => `${p.id} ${p.aspect}`).join(", ")}`,
		`크래프트 프리셋: motion ${snap.motionPresets.length}종 · audio ${snap.audioPresets.length}종 · fx ${snap.fxPresets.length}종 · sfx ${snap.sfxPresets.length}종 · transition ${snap.transitions.length}종`,
	];
	return { code: 0, asJson, json: { ok: true, ...snap }, lines };
}

async function handleSync(pos: string[], flags: FlagMap, asJson: boolean): Promise<VideoCliOutcome> {
	const inputPath = pos[1] ?? getStr(flags, "input");
	if (!inputPath) return fail("sync requires <inputAudioOrVideo>", asJson);
	const res = await runAudioSync(inputPath, {
		fps: parseOptionalNumber(flags, "fps"),
		outPath: getStr(flags, "out"),
		subtitlesPath: getStr(flags, "subtitles"),
		minGapSec: parseOptionalNumber(flags, "min-gap"),
	});
	const lines = [
		`싱크 분석 완료: ${res.durationSec}s @ ${res.fps}fps | BPM=${res.bpm ?? "none"} | 온셋 ${res.onsetsSec.length}건 · 비트 ${res.beatsSec.length}건 · 발화 ${res.speechSegments.length}구간 · 무음 ${res.silenceSegments.length}구간 · 추천 SFX ${res.suggestedCues.length}건`,
		...(res.outPath ? [`[file] ${res.outPath}`] : []),
	];
	return { code: 0, asJson, json: res as unknown as Record<string, unknown>, lines };
}

function handleSfx(pos: string[], flags: FlagMap, asJson: boolean): VideoCliOutcome {
	const sub = pos[1];
	if (sub === "list") {
		const lines = [
			`SFX 프리셋 (${SFX_PRESETS.length}종):`,
			...SFX_PRESETS.map(p => `  ${p.id} (${p.defaultDurationSec}s) — ${p.nameKo}: ${p.description}`),
		];
		return { code: 0, asJson, json: { ok: true, presets: SFX_PRESETS }, lines };
	}
	if (sub === "synth") {
		const preset = pos[2] ?? getStr(flags, "preset");
		if (!preset || !isSfxPreset(preset)) {
			return fail(`지원하지 않는 SFX preset이에요: "${preset ?? ""}" (${SFX_PRESETS.map(p => p.id).join(" | ")})`, asJson);
		}
		const outPath = getStr(flags, "out");
		if (!outPath) return fail("sfx synth requires --out <file.wav>", asJson);
		const res = synthesizeSfxWav(preset, outPath, {
			durationSec: parseDurationFlag(flags),
			pitch: parseOptionalNumber(flags, "pitch"),
			intensity: parseOptionalNumber(flags, "intensity"),
			pan: parseOptionalNumber(flags, "pan"),
			seed: parseOptionalNumber(flags, "seed"),
		});
		const lines = [
			`[file] ${res.outPath}`,
			`SFX 합성 완료: ${res.preset} (${res.durationSec}s, ${res.sampleRate}Hz stereo, peak ${res.peakLevelDbfs} dBFS, rms ${res.rmsLevelDbfs} dBFS)`,
		];
		return { code: 0, asJson, json: res as unknown as Record<string, unknown>, lines };
	}
	return fail("sfx 하위 명령은 list | synth 중 하나여야 해요", asJson);
}

async function handleMix(flags: FlagMap, asJson: boolean): Promise<VideoCliOutcome> {
	const outPath = getStr(flags, "out");
	if (!outPath) return fail("mix requires --out <mix.wav|m4a>", asJson);
	const res = await runAudioMix({
		outPath,
		voicePath: getStr(flags, "voice"),
		bgmPath: getStr(flags, "bgm"),
		cuesPath: getStr(flags, "cues"),
		ambience: getStr(flags, "ambience"),
		durationSec: parseDurationFlag(flags),
		fps: parseOptionalNumber(flags, "fps"),
		bgmLevelDb: parseOptionalNumber(flags, "bgm-db"),
		duckLevelDb: parseOptionalNumber(flags, "duck-db"),
		voiceOffsetSec: parseOptionalNumber(flags, "voice-offset"),
		bgmOffsetSec: parseOptionalNumber(flags, "bgm-offset"),
		lufs: parseOptionalNumber(flags, "lufs"),
		tp: parseOptionalNumber(flags, "tp"),
	});
	const lines = [
		`[file] ${res.outPath}`,
		`오디오 믹스 완료: ${res.durationSec}s | voice=${res.tracks.voice} bgm=${res.tracks.bgm} cues=${res.tracks.cuesCount} ambience=${res.tracks.ambience ?? "none"} | master ${res.master.lufs} LUFS / TP ${res.master.tp} dBTP`,
	];
	return { code: 0, asJson, json: res as unknown as Record<string, unknown>, lines };
}

async function handleFx(pos: string[], flags: FlagMap, asJson: boolean): Promise<VideoCliOutcome> {
	const sub = pos[1];
	if (sub === "presets") {
		const lines = [
			`FX 피니싱 프리셋 (${FX_PRESETS.length}종):`,
			...FX_PRESETS.map(p => `  ${p.id} (${p.nameKo}) — ${p.description}`),
			`트랜지션 (${FX_TRANSITIONS.length}종): ${FX_TRANSITIONS.join(", ")}`,
		];
		return { code: 0, asJson, json: { ok: true, presets: FX_PRESETS, transitions: FX_TRANSITIONS }, lines };
	}
	if (sub === "finish") {
		const inPath = pos[2] ?? getStr(flags, "in");
		if (!inPath) return fail("fx finish requires <in.mp4>", asJson);
		const outPath = getStr(flags, "out");
		if (!outPath) return fail("fx finish requires --out <out.mp4>", asJson);
		const rawPreset = getStr(flags, "preset");
		if (rawPreset && !isFxPreset(rawPreset)) {
			return fail(`지원하지 않는 fx preset이에요: "${rawPreset}" (${FX_PRESETS.map(p => p.id).join(" | ")})`, asJson);
		}
		const res = await runFxFinish(inPath, {
			outPath,
			preset: rawPreset as FxPresetId | undefined,
			grain: parseOptionalNumber(flags, "grain"),
			vignette: parseOptionalNumber(flags, "vignette"),
			bloom: parseOptionalNumber(flags, "bloom"),
			chromatic: parseOptionalNumber(flags, "chromatic"),
			shakeAt: parseShakeAtList(getStr(flags, "shake-at")),
			fadeInSec: parseOptionalNumber(flags, "fade-in"),
			fadeOutSec: parseOptionalNumber(flags, "fade-out"),
			lutPath: getStr(flags, "lut"),
			crf: parseOptionalNumber(flags, "crf"),
		});
		const lines = [
			`[file] ${res.outPath}`,
			`FX 피니싱 완료: preset=${res.preset} (grain=${res.applied.grain}, vignette=${res.applied.vignette}, bloom=${res.applied.bloom}, chromatic=${res.applied.chromatic}, shake=${res.applied.shakeAt.length}건, audio=${res.audioMode})`,
		];
		return { code: 0, asJson, json: res as unknown as Record<string, unknown>, lines };
	}
	if (sub === "concat") {
		const clips = pos.slice(2);
		if (clips.length < 2) return fail("fx concat requires <clip1.mp4> <clip2.mp4> [...]", asJson);
		const outPath = getStr(flags, "out");
		if (!outPath) return fail("fx concat requires --out <out.mp4>", asJson);
		const rawTrans = getStr(flags, "transition");
		if (rawTrans && !isFxTransition(rawTrans)) {
			return fail(`지원하지 않는 transition이에요: "${rawTrans}" (${FX_TRANSITIONS.join(" | ")})`, asJson);
		}
		const res = await runFxConcat(clips, {
			outPath,
			transition: rawTrans as FxTransitionId | undefined,
			transitionDurSec: parseOptionalNumber(flags, "transition-dur"),
			audioFadeSec: parseOptionalNumber(flags, "audio-fade"),
			jcutSec: parseOptionalNumber(flags, "jcut"),
			crf: parseOptionalNumber(flags, "crf"),
		});
		const lines = [
			`[file] ${res.outPath}`,
			`FX 합본 완료: ${res.clipCount}클립 (${res.resolution} @ ${res.fps}fps, ~${res.estimatedDurationSec}s, transition=${res.transition}/${res.transitionDurSec}s, jcut=${res.jcutSec}s)`,
		];
		return { code: 0, asJson, json: res as unknown as Record<string, unknown>, lines };
	}
	return fail("fx 하위 명령은 presets | finish | concat 중 하나여야 해요", asJson);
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

async function handleQc(pos: string[], flags: FlagMap, deps: VideoCliDeps, asJson: boolean): Promise<VideoCliOutcome> {
	const videoPath = pos[1] ?? getStr(flags, "video");
	if (!videoPath) return fail("qc requires <video.mp4>", asJson);
	const rawPlatform = getStr(flags, "platform");
	if (rawPlatform && !isPlatform(rawPlatform)) {
		return fail(`지원하지 않는 platform이에요: "${rawPlatform}" (youtube | shorts | reels | square)`, asJson);
	}
	const report = await runVideoQc(videoPath, {
		platform: rawPlatform as PlatformId | undefined,
		bibleSlug: getStr(flags, "bible"),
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
		const created = createLookbook(deps.dataDir, {
			slug,
			topic: getStr(flags, "topic") ?? "",
			platform: getStr(flags, "platform") ?? "",
			durationSec,
			decisionCardMarkdown: getStr(flags, "decision-card"),
			overwrite: getBool(flags, "overwrite"),
			frames,
		});
		const lines = [
			`시안 룩북을 생성했어요: ${created.lookbook.slug} (${created.lookbook.frames.length}장)`,
			...created.lookbook.frames.map(f => `  #${f.index} ${f.label}: ${f.stack} [${f.previewMode}]`),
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
			syncPath,
			outPath: getStr(flags, "out"),
		});
		const { summaryLines, ...jsonResult } = result;
		return {
			code: 0,
			asJson,
			json: jsonResult as unknown as Record<string, unknown>,
			lines: summaryLines,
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

const USAGE = [
	"usage: bun features/video-direction/bin/video.ts <command> [options]",
	"  env [--json]",
	"  plan lint <plan.json> [--bible <slug>] [--sync <sync-map.json>] [--json]",
	"  plan derive-timing <plan.json> --sync <sync-map.json> [--out <timed-plan.json>] [--fps 30] [--beat-snap] [--jcut 0.25] [--json]",
	"  plan pilot <plan.json> [--shot <id>] [--json]",
	"  qc <video.mp4> [--platform youtube|shorts|reels|square] [--bible <slug>] [--out-dir <dir>] [--strip-fps N] [--silent-ok] [--no-strip] [--json]",
	"  catalog [--json]",
	"  sync <inputAudioOrVideo> [--fps 30] [--out <sync.json>] [--subtitles <srt|vtt|json>] [--min-gap 0.18] [--json]",
	"  sfx list [--json]",
	"  sfx synth <preset> --out <file.wav> [--duration N] [--pitch N] [--intensity 0..1] [--pan -1..1] [--seed N] [--json]",
	"  mix --out <mix.wav|m4a> [--voice <p>] [--bgm <p>] [--cues <json|->] [--ambience <p|room_tone>] [--duration N] [--fps 30] [--bgm-db -12] [--duck-db -20] [--voice-offset N] [--bgm-offset N] [--lufs -14] [--tp -1.5] [--json]",
	"  fx presets [--json]",
	"  fx finish <in.mp4> --out <out.mp4> [--preset <p>] [--grain 0..1] [--vignette 0..1] [--bloom 0..1] [--chromatic 0..1] [--shake-at t1,t2] [--fade-in N] [--fade-out N] [--lut <cube>] [--crf 18] [--json]",
	"  fx concat <clip1.mp4> <clip2.mp4> [...] --out <out.mp4> [--transition <t>] [--transition-dur 0.35] [--audio-fade 0.25] [--jcut N] [--crf 18] [--json]",
	"  lookbook create|get|render <slug> ... [--json]",
	"  bible create|get|list|update|lock|delete|brief ... [--motion-preset ...] [--audio-preset ...] [--fx-preset ...] [--json]",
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
		if (cmd === "plan") return handlePlan(pos, flags, deps, asJson);
		if (cmd === "qc") return await handleQc(pos, flags, deps, asJson);
		if (cmd === "catalog") return handleCatalog(asJson);
		if (cmd === "sync") return await handleSync(pos, flags, asJson);
		if (cmd === "sfx") return handleSfx(pos, flags, asJson);
		if (cmd === "mix") return await handleMix(flags, asJson);
		if (cmd === "fx") return await handleFx(pos, flags, asJson);
		if (cmd === "lookbook") return await handleLookbook(pos, flags, deps, asJson);
		if (cmd === "bible") return handleBible(pos, flags, deps, asJson);
		return fail(`알 수 없는 명령이에요: ${cmd}`, asJson);
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err), asJson);
	}
}
