import { resolve } from "node:path";
import { isSfxPreset, runAudioMix, SFX_PRESETS, synthesizeSfxWav } from "./audio.ts";
import { catalogSnapshot } from "./catalog.ts";
import {
	FX_KEN_BURNS_MODES,
	FX_LETTERBOX_MODES,
	FX_PRESETS,
	FX_TRANSITIONS,
	FX_TRANSITION_SPECS,
	isFxKenBurnsMode,
	isFxLetterboxMode,
	isFxPreset,
	isFxTransition,
	loadConcatBoundariesFromPlan,
	parsePunchAtList,
	parseShakeAtList,
	runFxConcat,
	runFxFinish,
	type FxKenBurnsMode,
	type FxLetterboxMode,
	type FxPresetId,
	type FxTransitionId,
} from "./fx.ts";
import {
	isMotionCurveKind,
	MOTION_CURVE_KINDS,
	sampleMotionCurve,
	type StaggerCurve,
} from "./motion-curves.ts";
import { writeAtomic } from "./store.ts";
import { runAudioSync, type RhythmBackendRequest } from "./sync.ts";

export type VideoCliOutcome = {
	code: number;
	asJson: boolean;
	json: Record<string, unknown>;
	lines: string[];
};

export type FlagMap = Record<string, string | boolean>;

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
	"spectral",
	"rhythm",
	"include-setup",
	"pilot",
	"with-joyvasa",
	"rebuild",
	"animal",
	"retarget-eyes",
	"retarget-lip",
	"placeholder-svg",
]);

const OPTIONAL_VALUE_OPTIONS = new Set(["decision-card"]);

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
				} else if (OPTIONAL_VALUE_OPTIONS.has(key)) {
					const next = argv[i + 1];
					if (next === undefined || next.startsWith("--") || next === "-h") {
						flags[key] = true;
					} else {
						flags[key] = next;
						i++;
					}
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

export function getStr(flags: FlagMap, key: string): string | undefined {
	const val = flags[key];
	return typeof val === "string" && val.length > 0 ? val : undefined;
}

export function getOptionalStr(flags: FlagMap, key: string): string | undefined {
	const val = flags[key];
	return typeof val === "string" ? val : undefined;
}

export function getBool(flags: FlagMap, key: string): boolean {
	return flags[key] === true || flags[key] === "true";
}

export function getOptionalBool(flags: FlagMap, key: string): boolean | undefined {
	const val = flags[key];
	if (val === undefined) return undefined;
	if (val === true || val === "true" || val === "1") return true;
	if (val === false || val === "false" || val === "0") return false;
	throw new Error(`유효하지 않은 --${key} 값이에요: "${String(val)}" (true | false)`);
}

export function parseDurationFlag(flags: FlagMap): number | undefined {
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

export function parseOptionalNumber(flags: FlagMap, key: string): number | undefined {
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

export function parseFrameFlag(flags: FlagMap): number | undefined {
	if (flags.frame === undefined) return undefined;
	if (typeof flags.frame !== "string" || !/^[1-9]\d*$/.test(flags.frame.trim())) {
		throw new Error(`유효하지 않은 --frame 값이에요: "${String(flags.frame)}" (1 이상의 정수 필요)`);
	}
	return Number(flags.frame.trim());
}

export function fail(message: string, asJson = false): VideoCliOutcome {
	return { code: 1, asJson, json: { ok: false, error: message }, lines: [`오류: ${message}`] };
}

function parseTransitionList(raw: string | undefined): FxTransitionId[] | undefined {
	if (!raw || !raw.trim()) return undefined;
	const parts = raw
		.split(",")
		.map(s => s.trim())
		.filter(Boolean);
	if (parts.length === 0) {
		throw new Error(`유효하지 않은 --transitions 값이에요: "${raw}"`);
	}
	const out: FxTransitionId[] = [];
	for (const p of parts) {
		if (!isFxTransition(p)) {
			throw new Error(`지원하지 않는 transition이에요: "${p}" (${FX_TRANSITIONS.join(" | ")})`);
		}
		out.push(p);
	}
	return out;
}

function parseTransitionDurList(raw: string | undefined): number[] | undefined {
	if (!raw || !raw.trim()) return undefined;
	const parts = raw
		.split(",")
		.map(s => s.trim())
		.filter(Boolean);
	if (parts.length === 0) {
		throw new Error(`유효하지 않은 --transition-durs 값이에요: "${raw}"`);
	}
	const out: number[] = [];
	for (const p of parts) {
		const n = Number(p);
		if (!Number.isFinite(n) || n < 0) {
			throw new Error(`유효하지 않은 --transition-durs 값이에요: "${p}" (0 이상 숫자 필요)`);
		}
		out.push(n);
	}
	return out;
}

export function handleCatalog(asJson: boolean): VideoCliOutcome {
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

export async function handleSync(
	pos: string[],
	flags: FlagMap,
	asJson: boolean,
	deps?: { dataDir?: string; repoRoot?: string },
): Promise<VideoCliOutcome> {
	const inputPath = pos[1] ?? getStr(flags, "input");
	if (!inputPath) return fail("sync requires <inputAudioOrVideo>", asJson);
	const rawBackend = getStr(flags, "backend");
	if (rawBackend && rawBackend !== "auto" && rawBackend !== "builtin" && rawBackend !== "demucs") {
		return fail(`지원하지 않는 --backend 값이에요: "${rawBackend}" (auto | builtin | demucs)`, asJson);
	}
	const res = await runAudioSync(inputPath, {
		fps: parseOptionalNumber(flags, "fps"),
		outPath: getStr(flags, "out"),
		subtitlesPath: getStr(flags, "subtitles"),
		minGapSec: parseOptionalNumber(flags, "min-gap"),
		spectral: getBool(flags, "spectral"),
		rhythm: getBool(flags, "rhythm"),
		rhythmBackend: rawBackend as RhythmBackendRequest | undefined,
		rhythmOutPath: getStr(flags, "rhythm-out"),
		stemsDir: getStr(flags, "stems-dir"),
		dataDir: deps?.dataDir,
		repoRoot: deps?.repoRoot,
	});
	const r = res.rhythm;
	const rhythmSummary = r
		? ` · 리듬[${r.backend}/${r.audioKind}] BPM=${r.bpm ?? "none"} kick=${r.kickOnsetsSec.length} snare=${r.snareOnsetsSec.length} downbeat=${r.downbeatsSec.length} sec=${r.sections.length} cue=${r.emphasisCuesSec.length}`
		: "";
	const lines = [
		`싱크 분석 완료: ${res.durationSec}s @ ${res.fps}fps | BPM=${res.bpm ?? "none"} | 온셋 ${res.onsetsSec.length}건 · 비트 ${res.beatsSec.length}건 · 발화 ${res.speechSegments.length}구간 · 무음 ${res.silenceSegments.length}구간 · 추천 SFX ${res.suggestedCues.length}건${res.spectralFrameCount ? ` · 스펙트럼 ${res.spectralFrameCount}f` : ""}${rhythmSummary}`,
		...(res.outPath ? [`[file] ${res.outPath}`] : []),
		...(res.rhythmOutPath ? [`[file] ${res.rhythmOutPath}`] : []),
	];
	return { code: 0, asJson, json: res as unknown as Record<string, unknown>, lines };
}

export function handleSfx(pos: string[], flags: FlagMap, asJson: boolean): VideoCliOutcome {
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

export async function handleMix(flags: FlagMap, asJson: boolean): Promise<VideoCliOutcome> {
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

export async function handleFx(pos: string[], flags: FlagMap, asJson: boolean): Promise<VideoCliOutcome> {
	const sub = pos[1];
	if (sub === "presets") {
		const lines = [
			`FX 피니싱 프리셋 (${FX_PRESETS.length}종):`,
			...FX_PRESETS.map(p => `  ${p.id} (${p.nameKo}) — ${p.description}`),
			`트랜지션 (${FX_TRANSITION_SPECS.length}종): ${FX_TRANSITION_SPECS.map(t => t.id).join(", ")}`,
			`Ken Burns 모드 (${FX_KEN_BURNS_MODES.length}종): ${FX_KEN_BURNS_MODES.join(", ")}`,
			`레터박스 모드 (${FX_LETTERBOX_MODES.length}종): ${FX_LETTERBOX_MODES.join(", ")}`,
		];
		return {
			code: 0,
			asJson,
			json: {
				ok: true,
				presets: FX_PRESETS,
				transitions: FX_TRANSITION_SPECS,
				kenBurnsModes: FX_KEN_BURNS_MODES,
				letterboxModes: FX_LETTERBOX_MODES,
			},
			lines,
		};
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
		const rawKenBurns = getStr(flags, "ken-burns");
		if (rawKenBurns && !isFxKenBurnsMode(rawKenBurns)) {
			return fail(`지원하지 않는 --ken-burns 모드에요: "${rawKenBurns}" (${FX_KEN_BURNS_MODES.join(" | ")})`, asJson);
		}
		const rawLetterbox = getStr(flags, "letterbox");
		if (rawLetterbox && !isFxLetterboxMode(rawLetterbox)) {
			return fail(`지원하지 않는 --letterbox 모드에요: "${rawLetterbox}" (${FX_LETTERBOX_MODES.join(" | ")})`, asJson);
		}
		const res = await runFxFinish(inPath, {
			outPath,
			preset: rawPreset as FxPresetId | undefined,
			grain: parseOptionalNumber(flags, "grain"),
			vignette: parseOptionalNumber(flags, "vignette"),
			bloom: parseOptionalNumber(flags, "bloom"),
			chromatic: parseOptionalNumber(flags, "chromatic"),
			shakeAt: parseShakeAtList(getStr(flags, "shake-at")),
			kenBurns: rawKenBurns as FxKenBurnsMode | undefined,
			punchAt: parsePunchAtList(getStr(flags, "punch-at")),
			punchStrength: parseOptionalNumber(flags, "punch-strength"),
			punchDurSec: parseOptionalNumber(flags, "punch-dur"),
			scrimBottom: parseOptionalNumber(flags, "scrim-bottom"),
			letterbox: rawLetterbox as FxLetterboxMode | undefined,
			fadeInSec: parseOptionalNumber(flags, "fade-in"),
			fadeOutSec: parseOptionalNumber(flags, "fade-out"),
			lutPath: getStr(flags, "lut"),
			crf: parseOptionalNumber(flags, "crf"),
		});
		const lines = [
			`[file] ${res.outPath}`,
			`FX 피니싱 완료: preset=${res.preset} (grain=${res.applied.grain}, vignette=${res.applied.vignette}, bloom=${res.applied.bloom}, chromatic=${res.applied.chromatic}, kenBurns=${res.applied.kenBurns}, punch=${res.applied.punchAt.length}건, scrim=${res.applied.scrimBottom}, letterbox=${res.applied.letterbox}, shake=${res.applied.shakeAt.length}건, audio=${res.audioMode})`,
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
		const transitions = parseTransitionList(getStr(flags, "transitions"));
		const transitionDurs = parseTransitionDurList(getStr(flags, "transition-durs"));
		const planPath = getStr(flags, "plan");
		const boundarySpecs = planPath ? loadConcatBoundariesFromPlan(planPath) : undefined;
		const emitSfxCuesPath = getStr(flags, "emit-sfx-cues");
		const res = await runFxConcat(clips, {
			outPath,
			transition: rawTrans as FxTransitionId | undefined,
			transitions,
			transitionDurSec: parseOptionalNumber(flags, "transition-dur"),
			transitionDurs,
			boundarySpecs,
			audioFadeSec: parseOptionalNumber(flags, "audio-fade"),
			jcutSec: parseOptionalNumber(flags, "jcut"),
			lcutSec: parseOptionalNumber(flags, "lcut"),
			emitSfxCues: true,
			crf: parseOptionalNumber(flags, "crf"),
		});
		let absSfxCuesPath: string | undefined;
		if (emitSfxCuesPath) {
			absSfxCuesPath = resolve(emitSfxCuesPath);
			writeAtomic(absSfxCuesPath, `${JSON.stringify({ suggestedSfxCues: res.suggestedSfxCues }, null, 2)}\n`);
		}
		const boundarySummary = res.boundaries.map(b => `${b.transition}(${b.durationSec}s)`).join(", ");
		const lines = [
			`[file] ${res.outPath}`,
			...(absSfxCuesPath ? [`[file] ${absSfxCuesPath}`] : []),
			`FX 합본 완료: ${res.clipCount}클립 (${res.resolution} @ ${res.fps}fps, ~${res.estimatedDurationSec}s, 경계=[${boundarySummary}], jcut=${res.jcutSec}s, lcut=${res.lcutSec}s, SFX=${res.suggestedSfxCues.length}건)`,
		];
		const jsonPayload: Record<string, unknown> = {
			...(res as unknown as Record<string, unknown>),
			...(absSfxCuesPath ? { sfxCuesPath: absSfxCuesPath } : {}),
		};
		return { code: 0, asJson, json: jsonPayload, lines };
	}
	return fail("fx 하위 명령은 presets | finish | concat 중 하나여야 해요", asJson);
}

export function handleMotion(pos: string[], flags: FlagMap, asJson: boolean): VideoCliOutcome {
	const sub = pos[1];
	if (sub !== "curve") {
		return fail("motion 하위 명령은 curve만 지원해요 (motion curve <spring|anticipation|overshoot|breathe|stagger>)", asJson);
	}
	const kind = pos[2] ?? getStr(flags, "kind");
	if (!kind || !isMotionCurveKind(kind)) {
		return fail(`지원하지 않는 motion curve 종류예요: "${kind ?? ""}" (${MOTION_CURVE_KINDS.join(" | ")})`, asJson);
	}
	const rawStaggerCurve = getStr(flags, "stagger-curve");
	if (rawStaggerCurve && rawStaggerCurve !== "linear" && rawStaggerCurve !== "ease-out" && rawStaggerCurve !== "center-out") {
		return fail(`지원하지 않는 --stagger-curve 값이에요: "${rawStaggerCurve}" (linear | ease-out | center-out)`, asJson);
	}
	const res = sampleMotionCurve(kind, {
		fps: parseOptionalNumber(flags, "fps"),
		durationSec: parseDurationFlag(flags),
		stiffness: parseOptionalNumber(flags, "stiffness"),
		damping: parseOptionalNumber(flags, "damping"),
		mass: parseOptionalNumber(flags, "mass"),
		from: parseOptionalNumber(flags, "from"),
		to: parseOptionalNumber(flags, "to"),
		pullback: parseOptionalNumber(flags, "pullback"),
		amount: parseOptionalNumber(flags, "amount"),
		periodSec: parseOptionalNumber(flags, "period"),
		amplitude: parseOptionalNumber(flags, "amplitude"),
		count: parseOptionalNumber(flags, "count"),
		stepSec: parseOptionalNumber(flags, "step"),
		curve: rawStaggerCurve as StaggerCurve | undefined,
	});
	const outPath = getStr(flags, "out");
	let absOut: string | undefined;
	if (outPath) {
		absOut = resolve(outPath);
		writeAtomic(absOut, `${JSON.stringify(res, null, 2)}\n`);
	}
	const lines = [
		...(absOut ? [`[file] ${absOut}`] : []),
		kind === "stagger"
			? `모션 커브(stagger): ${res.frameCount}개 @ ${res.fps}fps | times=[${(res.staggerSec ?? []).join(", ")}]`
			: `모션 커브(${res.kind}): ${res.frameCount}f @ ${res.fps}fps (${res.durationSec}s)${res.settleSec !== undefined ? ` | settle=${res.settleSec}s(${res.settleFrame}f)` : ""} | start=${res.values[0]} -> end=${res.values[res.values.length - 1]}`,
	];
	const jsonPayload: Record<string, unknown> = {
		...(res as unknown as Record<string, unknown>),
		...(absOut ? { outPath: absOut } : {}),
	};
	return { code: 0, asJson, json: jsonPayload, lines };
}
