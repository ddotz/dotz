import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PlatformId } from "./catalog.ts";
import type { Flat2dMode, Flat2dPreset } from "./flat2d-templates.ts";
import {
	ANTI_CLIPART_GUARD,
	buildArtDirectionResearchGuide,
	buildDesignSystemWorldLockPrompt,
	getThemeSpec,
	loadDesignSystemFile,
	NEUTRAL_STARTER_DESIGN_SYSTEM,
	resolveDesignSystemFallback,
	themeSpecToDesignSystem,
	type Flat2dDesignSystem,
	type Flat2dTheme,
} from "./flat2d-themes.ts";
import { writeAtomic } from "./store.ts";

export const BRIEF_INPUT_KINDS = [
	"vague-one-liner",
	"script-heavy",
	"audio-led",
	"character-led",
] as const;
export type BriefInputKind = (typeof BRIEF_INPUT_KINDS)[number];

export type WorldStyleLock = {
	preset: Flat2dPreset;
	theme: Flat2dTheme;
	paletteIndex: number;
	paletteTone: string;
	lineWeight: string;
	surfaceTexture: string;
	negativeTokens: string;
	dnaPrompt: string;
};

export type BriefAssetSpec = {
	kind: "character" | "bg" | "prop" | "fg";
	subject: string;
	safeZoneHint?: string;
	command: string;
};

export type BriefScenePlan = {
	id: string;
	label: string;
	mode: Flat2dMode;
	layout: "hero-stat" | "split-compare" | "visual-metaphor" | "kinetic-quote" | "step-sequence" | "music-stage";
	startSec: number;
	endSec: number;
	paletteIndex: number;
	headline: string;
	subline?: string;
	narration?: string;
	characterPlacement: "center" | "host-left" | "host-right" | "none";
	characterShot: "wide" | "full" | "medium" | "closeup" | "silhouette-cut";
	characterAction?: string;
	transitionIn: "cut" | "wipe-left" | "wipe-up" | "iris" | "color-blocks" | "flash" | "whip";
	foregroundVariant: "none" | "studio-frame" | "speed-bars" | "botanical-edge" | "stage-lights" | "city-poles";
	compare?: { leftLabel: string; leftValue: string; rightLabel: string; rightValue: string; verdict?: string };
	steps?: Array<{ num: string; label: string; detail?: string }>;
	statValue?: number;
	statUnit?: string;
	assets: BriefAssetSpec[];
};

export type Flat2dBriefDoc = {
	version: 1;
	inputKind: BriefInputKind;
	classificationReason: string;
	title: string;
	mode: Flat2dMode;
	preset: Flat2dPreset;
	theme: Flat2dTheme;
	platform: PlatformId;
	durationSec: number;
	hasCharacter: boolean;
	characterDescription: string | null;
	audioPath: string | null;
	customNeeded: boolean;
	designSystem: Flat2dDesignSystem;
	artDirectionResearchGuide: string[];
	worldStyleLock: WorldStyleLock;
	scenes: BriefScenePlan[];
	pipelineSteps: string[];
	summaryLines: string[];
};

export type BuildBriefOptions = {
	topic?: string;
	text?: string;
	scriptFile?: string;
	audioPath?: string;
	mode?: "auto" | Flat2dMode;
	preset?: "auto" | Flat2dPreset;
	theme?: "auto" | Flat2dTheme;
	designSystemPath?: string;
	platform?: "auto" | PlatformId;
	character?: string;
	durationSec?: number;
	outPath?: string;
};

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildWorldStyleLock(
	preset: Flat2dPreset,
	paletteIndex = 0,
	theme?: Flat2dTheme,
	designSystem?: Flat2dDesignSystem,
): WorldStyleLock {
	const resolvedDs = designSystem ?? resolveDesignSystemFallback(theme, preset);
	const neg = resolvedDs.antiSlopNegatives.length > 0 ? resolvedDs.antiSlopNegatives.join(", ") : ANTI_CLIPART_GUARD;
	const dnaPrompt = buildDesignSystemWorldLockPrompt(resolvedDs, paletteIndex);
	return {
		preset,
		theme: resolvedDs.name,
		paletteIndex: Math.max(0, Math.floor(paletteIndex)),
		paletteTone: `bg ${resolvedDs.palette.bg}, surface ${resolvedDs.palette.surface}, ink ${resolvedDs.palette.ink}, accent ${resolvedDs.palette.accent}, alt ${resolvedDs.palette.accentAlt}, highlight ${resolvedDs.palette.highlight}`,
		lineWeight: `${resolvedDs.craft.strokeWidthPx}px ink outline`,
		surfaceTexture: resolvedDs.worldStyleLock || `editorial flat 2D (${resolvedDs.craft.stageMotif})`,
		negativeTokens: `${neg}, NO photorealism, NO text/letters/numbers inside image, NO cast shadow, NO watermarks`,
		dnaPrompt,
	};
}

export function loadBriefDoc(briefPath: string): Flat2dBriefDoc | null {
	const abs = resolve(briefPath);
	if (!existsSync(abs)) return null;
	try {
		const raw = JSON.parse(readFileSync(abs, "utf8")) as Partial<Flat2dBriefDoc>;
		if (raw && raw.worldStyleLock && typeof raw.worldStyleLock.dnaPrompt === "string") {
			return raw as Flat2dBriefDoc;
		}
		return null;
	} catch {
		return null;
	}
}

function stripCommandSuffix(raw: string): string {
	let s = raw
		.replace(/[\r\n\t]+/g, " ")
		.replace(/["'“”‘’]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
	const suffixRules = [
		/\s*(?:소개|설명|홍보|쇼츠|릴스|리뷰)?\s*영상(?:을|를)?\s*(?:만들어\s*줘|만들어\s*주세요|제작해\s*줘|제작해\s*주세요|뽑아\s*줘|만들어|부탁해|좀\s*만들어줘)\s*[.!?~]*$/i,
		/\s*(?:만들어\s*줘|만들어\s*주세요|제작해\s*줘|제작해\s*주세요|설명해\s*줘|설명해\s*주세요|보여\s*줘|알려\s*줘|소개해\s*줘|정리해\s*줘)\s*[.!?~]*$/i,
		/\s+(?:소개|설명|쇼츠|릴스)\s*영상\s*[.!?~]*$/i,
		/\s+영상\s*[.!?~]*$/i,
	];
	for (const re of suffixRules) {
		const next = s.replace(re, "").trim();
		if (next.length >= 2) s = next;
	}
	return s.replace(/[.!?~,;:\s]+$/, "").trim();
}

export function compactHeadline(raw: string, maxChars = 16, maxWords = 5): string {
	const cleaned = stripCommandSuffix(raw);
	if (!cleaned) return "핵심 포인트";
	const words = cleaned.split(" ").filter(Boolean);
	const picked: string[] = [];
	let len = 0;
	for (const w of words) {
		if (picked.length >= maxWords) break;
		const nextLen = picked.length === 0 ? w.length : len + 1 + w.length;
		if (picked.length > 0 && nextLen > maxChars) break;
		picked.push(w);
		len = nextLen;
	}
	return picked.join(" ") || words[0] || "핵심 포인트";
}

function splitSentences(raw: string): string[] {
	return raw
		.split(/(?:[.!?。！？\n]+|;\s+)/)
		.map(s => s.replace(/^[-*•\d.)\s]+/, "").trim())
		.filter(s => s.length >= 4);
}

function extractFirstNumber(text: string): { value: number; unit: string } | null {
	const m = /(\d+(?:\.\d+)?)\s*(%|배|초|분|시간|fps|회|개|단계|x|만|억|건|원|px)?/i.exec(text);
	if (!m) return null;
	const value = Number(m[1]);
	if (!Number.isFinite(value)) return null;
	return { value, unit: m[2] ?? "" };
}

function extractComparePair(sentences: readonly string[]): {
	leftLabel: string;
	leftValue: string;
	rightLabel: string;
	rightValue: string;
	verdict: string;
} | null {
	for (const s of sentences) {
		const vsMatch = /(.+?)\s*(?:vs\.?|대비|대신|보다)\s*(.+)/i.exec(s);
		if (vsMatch) {
			return {
				leftLabel: "이전",
				leftValue: compactHeadline(vsMatch[1]!, 14, 3),
				rightLabel: "변화",
				rightValue: compactHeadline(vsMatch[2]!, 14, 3),
				verdict: "핵심 대비",
			};
		}
	}
	return null;
}

function classifyInput(opts: {
	topic: string;
	scriptText: string;
	audioPath: string | null;
	characterArg: string | null;
}): { inputKind: BriefInputKind; reason: string } {
	if (opts.audioPath) {
		return { inputKind: "audio-led", reason: "음원 파일(--audio)이 제공되어 리듬·섹션 중심 음악 구도로 설계했어요" };
	}
	if (opts.scriptText.length >= 160 || splitSentences(opts.scriptText).length >= 4) {
		return { inputKind: "script-heavy", reason: "긴 원고 입력이 감지되어 비슬라이드 에디토리얼 비트로 증류했어요" };
	}
	if (opts.characterArg && opts.characterArg.toLowerCase() !== "none") {
		return { inputKind: "character-led", reason: "캐릭터 설명(--character)이 중심이므로 포즈·샷 스케일·화풍 고정 중심으로 설계했어요" };
	}
	return { inputKind: "vague-one-liner", reason: "짧은 한 줄 요청이므로 질문 없이 상용 기본값(3막·샷/전환 변화)으로 설계도를 만들었어요" };
}

function countMatches(text: string, regex: RegExp): number {
	const matches = text.match(regex);
	return matches ? matches.length : 0;
}

function detectMode(
	inputKind: BriefInputKind,
	combinedText: string,
	scriptLength: number,
	sentenceCount: number,
	reqMode?: "auto" | Flat2dMode,
): Flat2dMode {
	if (reqMode && reqMode !== "auto") return reqMode;
	if (inputKind === "audio-led") return "music";

	const musicHits = countMatches(
		combinedText,
		/뮤비|비트|드럼|노래|리듬|멜로디|작곡|음악|그루브|밴드|기타|신스|bpm|\bmv\b|\bmusic\b|\bbeat\b|\bsong\b|\btrack\b|\brhythm\b/gi,
	);
	const explainerHits = countMatches(
		combinedText,
		/설명|원리|방법|단계|비교|분석|핵심|가이드|이유|장단점|특징|정리|효율|데이터|수치|팁|전략|구조|추출|비결|차이|첫째|둘째|셋째/gi,
	);
	const storyHits = countMatches(
		combinedText,
		/이야기|스토리|동화|에피소드|주인공|모험|하루|여정|장면|여행|\bstory\b|\bchapter\b|\btale\b/gi,
	);

	const isLongScript = scriptLength >= 160 || sentenceCount >= 4;
	const musicScore = musicHits * (isLongScript ? 1.2 : 2.2);
	const explainerScore = explainerHits * 1.6 + (isLongScript ? 2.5 : 0.4);
	const storyScore = storyHits * 1.8 + (inputKind === "character-led" ? 2.2 : 0);

	if (musicScore > explainerScore && musicScore > storyScore && musicHits >= (isLongScript ? 3 : 1)) {
		return "music";
	}
	if (storyScore > explainerScore && storyScore >= musicScore && (storyHits >= 1 || inputKind === "character-led")) {
		return "story";
	}
	return "explainer";
}

function detectPreset(
	combinedText: string,
	_mode: Flat2dMode,
	theme: Flat2dTheme,
	reqPreset?: "auto" | Flat2dPreset,
): Flat2dPreset {
	if (reqPreset && reqPreset !== "auto") return reqPreset;
	if (/두들|노트|손그림|스케치|마커|doodle|sketch|notebook/i.test(combinedText)) return "doodle";
	return getThemeSpec(theme)?.defaultPreset ?? "flat-cel";
}

function detectPlatform(combinedText: string, reqPlatform?: "auto" | PlatformId): PlatformId {
	if (reqPlatform && reqPlatform !== "auto") return reqPlatform;
	if (/쇼츠|shorts|릴스|reels|세로|9:16/i.test(combinedText)) return "shorts";
	if (/정방형|1:1|square|인스타\s*피드/i.test(combinedText)) return "square";
	return "youtube";
}

export function bgSafeZoneForScene(layout: BriefScenePlan["layout"], placement: BriefScenePlan["characterPlacement"]): string {
	if (layout === "music-stage") {
		return "Keep the upper 24% band completely clean for stacked rhythm typography and keep bottom 15% flat for grounding; leave left/right lower edges uncluttered for equalizer bars.";
	}
	if (layout === "split-compare") {
		return "Keep simple symmetrical left/right background fields with generous open center negative space for the bold 2-plane comparison.";
	}
	if (layout === "kinetic-quote") {
		return "Keep the entire central 65% field minimal and low-contrast so oversized Z-depth typography reads effortlessly behind the character.";
	}
	if (placement === "host-left") {
		return "Keep the right 55% and upper 35% clean open negative space for editorial headlines/stats, and keep the left bottom clear for character grounding.";
	}
	if (placement === "host-right") {
		return "Keep the left 55% and upper 35% clean open negative space for editorial headlines/stats, and keep the right bottom clear for character grounding.";
	}
	return "Keep the upper 35% clean open negative space for bold typography and keep the bottom 15% a flat clear horizontal ground plane.";
}

function round1(n: number): number {
	return Math.round(n * 10) / 10;
}

function resolveBriefDesignSystem(opts: BuildBriefOptions): {
	designSystem: Flat2dDesignSystem;
	customNeeded: boolean;
} {
	if (opts.designSystemPath) {
		return { designSystem: loadDesignSystemFile(opts.designSystemPath), customNeeded: false };
	}
	const explicitSpec = opts.theme && opts.theme !== "auto" ? getThemeSpec(opts.theme) : undefined;
	if (explicitSpec) {
		return { designSystem: themeSpecToDesignSystem(explicitSpec), customNeeded: false };
	}
	const requestedName = opts.theme && opts.theme !== "auto" ? opts.theme.trim() : "";
	const designSystem = requestedName
		? { ...NEUTRAL_STARTER_DESIGN_SYSTEM, name: requestedName, customNeeded: true }
		: { ...NEUTRAL_STARTER_DESIGN_SYSTEM, customNeeded: true };
	return { designSystem, customNeeded: true };
}

function buildBriefPipelineSteps(opts: {
	customNeeded: boolean;
	theme: Flat2dTheme;
	preset: Flat2dPreset;
	audioPath: string | null;
	briefFlag: string;
	dsFlag: string;
	hasCharacter: boolean;
	firstAction: string;
	charFlag: string;
	hasAnyFg: boolean;
	refCount: number;
}): string[] {
	return [
		opts.customNeeded
			? "1. 레퍼런스 리서치 → 맞춤형 design-system.json 설계 (주제·시청자·플랫폼별 색/타이포/모티프/화풍/캐릭터 DNA 새로 설계; 고정 프리셋 금지)"
			: `1. 맞춤형 디자인 시스템 잠금 확인 (designSystem=${opts.theme}, refs=${opts.refCount}건, preset=${opts.preset})`,
		`2. 원스톱 프로젝트 초기화: ${opts.audioPath ? `sync ${shellQuote(opts.audioPath)} --rhythm → ` : ""}flat2d init <projectDir>${opts.briefFlag || " --brief <brief.json>"}${opts.dsFlag || (opts.customNeeded ? " --design-system <design-system.json>" : "")}`,
		opts.hasCharacter
			? `3. 캐릭터 시트 생성·연결: sprite plan ${opts.firstAction} --style ${opts.preset}${opts.charFlag}${opts.briefFlag} → Flow → sprite normalize → flat2d sprite-bind <projectDir> <manifest.json>`
			: "3. 캐릭터 없음(none) 모드 — 타이포·도형·소품·배경 중심으로 진행",
		`4. 씬별 ${opts.hasAnyFg ? "배경·소품·근경" : "배경·소품"} 생성: flat2d asset plan <projectDir> → Flow → flat2d asset add`,
		"5. 린트·QA 하네스 루프: flat2d lint <projectDir> → flat2d qa <projectDir> (harnessGate=pass 목표) → 컨택트 시트 검수 → 최종 렌더 및 video.ts qc",
	];
}

export function buildFlat2dBrief(opts: BuildBriefOptions): Flat2dBriefDoc {
	const topicRaw = opts.topic?.trim() ?? "";
	const inlineText = opts.text?.trim() ?? "";
	if (opts.scriptFile && !existsSync(resolve(opts.scriptFile))) {
		throw new Error(`--script-file을 찾을 수 없어요: ${resolve(opts.scriptFile)}`);
	}
	const fileText = opts.scriptFile ? readFileSync(resolve(opts.scriptFile), "utf8").trim() : "";
	const scriptText = [inlineText, fileText].filter(Boolean).join("\n");
	const combinedText = [topicRaw, scriptText].filter(Boolean).join(" ").trim();

	let audioPath: string | null = null;
	if (opts.audioPath) {
		const absAudio = resolve(opts.audioPath);
		if (!existsSync(absAudio)) {
			throw new Error(`--audio 파일을 찾을 수 없어요: ${absAudio}`);
		}
		audioPath = absAudio;
	}
	const charOpt = opts.character?.trim() || null;

	const sentences = splitSentences(scriptText || topicRaw);
	const { inputKind, reason } = classifyInput({ topic: topicRaw, scriptText, audioPath, characterArg: charOpt });
	const mode = detectMode(inputKind, combinedText, scriptText.length, sentences.length, opts.mode);
	const { designSystem, customNeeded } = resolveBriefDesignSystem(opts);
	const theme: Flat2dTheme = designSystem.name;
	const preset = detectPreset(combinedText, mode, theme, opts.preset);
	const platform = detectPlatform(combinedText, opts.platform);
	const hasCharacter = charOpt?.toLowerCase() !== "none";
	const characterDescription = hasCharacter
		? charOpt || designSystem.characterDirection || null
		: null;
	const worldStyleLock = buildWorldStyleLock(preset, 0, theme, designSystem);
	const artDirectionResearchGuide = customNeeded ? buildArtDirectionResearchGuide(topicRaw || combinedText, mode) : [];
	const dsFlag = opts.designSystemPath ? ` --design-system ${shellQuote(resolve(opts.designSystemPath))}` : "";

	const cleanTopic = stripCommandSuffix(topicRaw);
	const title = compactHeadline(cleanTopic || sentences[0] || (mode === "music" ? "RHYTHM STAGE" : "핵심 브리핑"), 16, 5);
	const domainSubject = compactHeadline(cleanTopic || title, 10, 2);
	const numHint = extractFirstNumber(combinedText);
	const cmpHint = extractComparePair(sentences);
	const defaultDur = inputKind === "script-heavy" ? Math.min(30, Math.max(12, sentences.length * 3.5)) : 12;
	const durationSec = round1(Math.max(4, opts.durationSec ?? defaultDur));
	const sceneCount = inputKind === "script-heavy" && durationSec >= 16 ? 4 : 3;
	const segDur = durationSec / sceneCount;
	const briefFlag = opts.outPath ? ` --brief ${shellQuote(resolve(opts.outPath))}` : "";
	const charFlag =
		hasCharacter && characterDescription
			? ` --character ${shellQuote(characterDescription)}`
			: "";

	const makePlace = (p: BriefScenePlan["characterPlacement"]): BriefScenePlan["characterPlacement"] =>
		hasCharacter ? p : "none";

	const scenes: BriefScenePlan[] = [];
	if (mode === "music") {
		const configs: Array<{
			label: string;
			shot: BriefScenePlan["characterShot"];
			action: string;
			tr: BriefScenePlan["transitionIn"];
			fg: BriefScenePlan["foregroundVariant"];
			pal: number;
			headline: string;
		}> = [
			{ label: "INTRO", shot: "full", action: "idle", tr: "cut", fg: "none", pal: 0, headline: title },
			{ label: "VERSE", shot: "medium", action: "drum", tr: "wipe-left", fg: "stage-lights", pal: 1, headline: compactHeadline(sentences[1] ?? "RHYTHM FLOW") },
			{ label: "DROP", shot: "closeup", action: "drum", tr: "color-blocks", fg: "speed-bars", pal: 3, headline: "PEAK GROOVE" },
			{ label: "OUTRO", shot: "wide", action: "idle", tr: "iris", fg: "studio-frame", pal: 2, headline: "ENCORE" },
		];
		for (let i = 0; i < sceneCount; i++) {
			const c = configs[i]!;
			const startSec = round1(i * segDur);
			const endSec = round1(i === sceneCount - 1 ? durationSec : (i + 1) * segDur);
			const placement = makePlace("center");
			scenes.push({
				id: `s${i + 1}`,
				label: c.label,
				mode: "music",
				layout: "music-stage",
				startSec,
				endSec,
				paletteIndex: c.pal,
				headline: c.headline,
				characterPlacement: placement,
				characterShot: c.shot,
				characterAction: c.action,
				transitionIn: i === 0 ? "cut" : c.tr,
				foregroundVariant: c.fg,
				assets: [
					...(hasCharacter && i === 0
						? [{ kind: "character" as const, subject: `${c.action} sprite sheet`, command: `bun features/video-direction/bin/video.ts sprite plan ${c.action} --style ${preset}${charFlag}${briefFlag} --json` }]
						: []),
					{ kind: "bg", subject: `${c.label.toLowerCase()} ${theme} music stage backdrop`, safeZoneHint: bgSafeZoneForScene("music-stage", placement), command: `bun features/video-direction/bin/video.ts flat2d asset plan . --scene s${i + 1} --kind bg --subject "${c.label.toLowerCase()} editorial music stage" --style ${preset}${briefFlag} --json` },
					...(c.fg !== "none"
						? [{ kind: "fg" as const, subject: `${c.fg} silhouette edge`, command: `bun features/video-direction/bin/video.ts flat2d asset plan . --scene s${i + 1} --kind fg --subject "${c.fg} silhouette edge" --style ${preset}${briefFlag} --json` }]
						: []),
				],
			});
		}
	} else if (mode === "story") {
		const storySpecs: Array<{
			label: string;
			layout: BriefScenePlan["layout"];
			shot: BriefScenePlan["characterShot"];
			place: BriefScenePlan["characterPlacement"];
			action: string;
			tr: BriefScenePlan["transitionIn"];
			fg: BriefScenePlan["foregroundVariant"];
			pal: number;
			fallbackHead: string;
			fallbackNarr: string;
		}> = [
			{ label: "CHAPTER 01", layout: "visual-metaphor", shot: "full", place: "host-left", action: "walk", tr: "cut", fg: "botanical-edge", pal: 0, fallbackHead: title, fallbackNarr: `${domainSubject}의 첫 장면이 천천히 열려요.` },
			{ label: "CHAPTER 02", layout: "kinetic-quote", shot: "silhouette-cut", place: "center", action: "talk", tr: "wipe-left", fg: "none", pal: 2, fallbackHead: "결정적 전환점", fallbackNarr: `흐름이 바뀌는 순간을 선명하게 담아요.` },
			{ label: "CHAPTER 03", layout: "hero-stat", shot: "closeup", place: "host-right", action: "idle", tr: "color-blocks", fg: "city-poles", pal: 1, fallbackHead: "남겨진 여운", fallbackNarr: `${domainSubject} 이야기가 다음 장면으로 이어져요.` },
			{ label: "EPILOGUE", layout: "visual-metaphor", shot: "wide", place: "center", action: "idle", tr: "flash", fg: "studio-frame", pal: 0, fallbackHead: "계속되는 이야기", fallbackNarr: `작은 장면들이 모여 하나의 기억이 돼요.` },
		];
		for (let i = 0; i < sceneCount; i++) {
			const c = storySpecs[i]!;
			const startSec = round1(i * segDur);
			const endSec = round1(i === sceneCount - 1 ? durationSec : (i + 1) * segDur);
			const placement = makePlace(c.place);
			const line = sentences[i];
			const narration = line ? compactHeadline(line, 44, 10) : c.fallbackNarr;
			scenes.push({
				id: `s${i + 1}`,
				label: c.label,
				mode: "story",
				layout: c.layout,
				startSec,
				endSec,
				paletteIndex: c.pal,
				headline: i === 0 ? title : (line ? compactHeadline(line) : c.fallbackHead),
				narration,
				characterPlacement: placement,
				characterShot: c.shot,
				characterAction: c.action,
				transitionIn: i === 0 ? "cut" : c.tr,
				foregroundVariant: c.fg,
				assets: [
					...(hasCharacter && i === 0
						? [{ kind: "character" as const, subject: `${c.action} sprite sheet`, command: `bun features/video-direction/bin/video.ts sprite plan ${c.action} --style ${preset}${charFlag}${briefFlag} --json` }]
						: []),
					{ kind: "bg", subject: `${c.label.toLowerCase()} story scene`, safeZoneHint: bgSafeZoneForScene(c.layout, placement), command: `bun features/video-direction/bin/video.ts flat2d asset plan . --scene s${i + 1} --kind bg --subject "${title} chapter ${i + 1} stage" --style ${preset}${briefFlag} --json` },
					{ kind: "prop", subject: `${domainSubject} story prop`, command: `bun features/video-direction/bin/video.ts flat2d asset plan . --scene s${i + 1} --kind prop --subject "iconic story object for scene ${i + 1}" --style ${preset}${briefFlag} --json` },
				],
			});
		}
	} else {
		const stepSeeds = sentences.slice(0, 3).map((s, idx) => ({
			num: String(idx + 1).padStart(2, "0"),
			label: compactHeadline(s, 16, 4),
		}));
		const steps =
			stepSeeds.length >= 2
				? stepSeeds
				: [
						{ num: "01", label: `${domainSubject} 준비`, detail: "핵심 요소와 흐름을 먼저 잡아요" },
						{ num: "02", label: "원리 이해", detail: "가장 큰 차이를 만드는 포인트" },
						{ num: "03", label: "실전 적용", detail: "바로 따라 하는 정리 루틴" },
					];
		const expSpecs: Array<{
			label: string;
			layout: BriefScenePlan["layout"];
			shot: BriefScenePlan["characterShot"];
			place: BriefScenePlan["characterPlacement"];
			action: string;
			tr: BriefScenePlan["transitionIn"];
			fg: BriefScenePlan["foregroundVariant"];
			pal: number;
			fallbackNarr: string;
		}> = [
			{ label: "POINT 01", layout: "hero-stat", shot: "full", place: "host-left", action: "talk", tr: "cut", fg: "studio-frame", pal: 0, fallbackNarr: `${domainSubject}에서 놓치기 쉬운 핵심만 골랐어요.` },
			{ label: "POINT 02", layout: "split-compare", shot: "wide", place: "none", action: "explain", tr: "wipe-left", fg: "none", pal: 1, fallbackNarr: `익숙한 방식과 핵심 접근의 차이를 비교해요.` },
			{ label: "POINT 03", layout: "step-sequence", shot: "medium", place: "host-right", action: "explain", tr: "color-blocks", fg: "speed-bars", pal: 2, fallbackNarr: `세 단계만 기억하면 ${domainSubject}가 훨씬 쉬워져요.` },
			{ label: "SUMMARY", layout: "visual-metaphor", shot: "closeup", place: "host-left", action: "idle", tr: "iris", fg: "botanical-edge", pal: 0, fallbackNarr: `오늘 정리한 포인트로 바로 시작해 보세요.` },
		];
		for (let i = 0; i < sceneCount; i++) {
			const c = expSpecs[i]!;
			const startSec = round1(i * segDur);
			const endSec = round1(i === sceneCount - 1 ? durationSec : (i + 1) * segDur);
			const placement = makePlace(c.place);
			const srcLine = sentences[i];
			const narration = srcLine && srcLine !== topicRaw ? compactHeadline(srcLine, 48, 12) : c.fallbackNarr;
			scenes.push({
				id: `s${i + 1}`,
				label: c.label,
				mode: "explainer",
				layout: c.layout,
				startSec,
				endSec,
				paletteIndex: c.pal,
				headline:
					i === 0
						? title
						: i === 1
							? `${domainSubject} 핵심 비교`
							: i === 2
								? `${domainSubject} 3단계`
								: compactHeadline(srcLine || "한눈에 정리"),
				narration,
				...(i === 0 && numHint ? { statValue: numHint.value, statUnit: numHint.unit } : {}),
				...(i === 1
					? {
							compare: cmpHint ?? {
								leftLabel: "이전",
								leftValue: "복잡한 과정",
								rightLabel: "핵심",
								rightValue: `${domainSubject} 원리`,
								verdict: "한눈에 비교",
							},
						}
					: {}),
				...(i === 2 ? { steps } : {}),
				characterPlacement: placement,
				characterShot: c.shot,
				characterAction: c.action,
				transitionIn: i === 0 ? "cut" : c.tr,
				foregroundVariant: c.fg,
				assets: [
					...(hasCharacter && i === 0
						? [{ kind: "character" as const, subject: `${c.action} sprite sheet`, command: `bun features/video-direction/bin/video.ts sprite plan ${c.action} --style ${preset}${charFlag}${briefFlag} --json` }]
						: []),
					{ kind: "bg", subject: `${c.label.toLowerCase()} editorial backdrop`, safeZoneHint: bgSafeZoneForScene(c.layout, placement), command: `bun features/video-direction/bin/video.ts flat2d asset plan . --scene s${i + 1} --kind bg --subject "${domainSubject} editorial backdrop scene ${i + 1}" --style ${preset}${briefFlag} --json` },
					{ kind: "prop", subject: `${domainSubject} visual icon`, command: `bun features/video-direction/bin/video.ts flat2d asset plan . --scene s${i + 1} --kind prop --subject "${domainSubject} iconic object scene ${i + 1}" --style ${preset}${briefFlag} --json` },
				],
			});
		}
	}

	const pipelineSteps = buildBriefPipelineSteps({
		customNeeded,
		theme,
		preset,
		audioPath,
		briefFlag,
		dsFlag,
		hasCharacter,
		firstAction: scenes[0]?.characterAction ?? "talk",
		charFlag,
		hasAnyFg: scenes.some(s => s.foregroundVariant !== "none"),
		refCount: designSystem.referenceNotes.length,
	});

	const summaryLines = [
		`Flat 2D 디렉팅 브리프 생성: inputKind=${inputKind} · designSystem=${theme}${customNeeded ? " (리서치 필요)" : ""} · mode=${mode} · preset=${preset} · platform=${platform} · ${durationSec}s · ${scenes.length}씬`,
		`  사유: ${reason}`,
		`  [worldStyleLock] ${worldStyleLock.dnaPrompt}`,
		...(characterDescription ? [`  [character] ${characterDescription}`] : []),
		...(artDirectionResearchGuide.length > 0
			? ["  [art-direction-research]", ...artDirectionResearchGuide.map(g => `    - ${g}`)]
			: []),
		...scenes.map(s => `  [${s.id}] ${s.layout} (${s.startSec}~${s.endSec}s, shot=${s.characterShot}, tr=${s.transitionIn}, fg=${s.foregroundVariant}) — "${s.headline}"`),
		"  [pipeline]",
		...pipelineSteps.map(p => `    ${p}`),
	];

	const doc: Flat2dBriefDoc = {
		version: 1,
		inputKind,
		classificationReason: reason,
		title,
		mode,
		preset,
		theme,
		platform,
		durationSec,
		hasCharacter,
		characterDescription,
		audioPath,
		customNeeded,
		designSystem,
		artDirectionResearchGuide,
		worldStyleLock,
		scenes,
		pipelineSteps,
		summaryLines,
	};

	if (opts.outPath) {
		const absOut = resolve(opts.outPath);
		const { summaryLines: _sl, ...jsonBody } = doc;
		writeAtomic(absOut, `${JSON.stringify(jsonBody, null, 2)}\n`);
		summaryLines.push(`[file] ${absOut}`);
	}

	return doc;
}
