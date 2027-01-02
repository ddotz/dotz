import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	getAudioPresetSpec,
	getCharacterModeSpec,
	getFormatSpec,
	getMotionPresetSpec,
	getPlatformSpec,
	getStackSpec,
	isAudioPreset,
	isCharacterMode,
	isDesignFormat,
	isFlowStyle,
	isFxPreset,
	isMotionPreset,
	isPlatform,
	isStack,
	type AudioPresetId,
	type CharacterModeId,
	type DesignFormatId,
	type FlowStyleId,
	type FxPresetId,
	type MotionPresetId,
	type PlatformId,
	type StackId,
} from "./catalog.ts";
import { loadJson, normalizeSlug, shellQuote, videoDirectionRoot, writeAtomic } from "./store.ts";
import { isExpressionRange, ON_MODEL_EXPRESSION_PRESETS, type ExpressionRange } from "./unslop.ts";

export type SeriesBible = {
	slug: string;
	name: string;
	platform: PlatformId;
	aspect: "16:9" | "9:16" | "1:1";
	resolution: string;
	format: DesignFormatId;
	characterMode: CharacterModeId;
	stack: StackId;
	codeStyle?: string;
	flowCharacter?: string;
	flowWorld?: string;
	flowStyle?: FlowStyleId;
	expressionRange?: ExpressionRange;
	characterDetail?: string;
	palette?: string;
	subtitleStyle: string;
	safeZone: string;
	motionPreset?: MotionPresetId;
	audioPreset?: AudioPresetId;
	fxPreset?: FxPresetId;
	lookbookRef?: string;
	notes?: string;
	locked: boolean;
	createdAt: string;
	updatedAt: string;
};

export type CreateBibleInput = {
	slug: string;
	name: string;
	platform: string;
	format: string;
	characterMode: string;
	stack: string;
	codeStyle?: string;
	flowCharacter?: string;
	flowWorld?: string;
	flowStyle?: string;
	expressionRange?: string;
	characterDetail?: string;
	palette?: string;
	subtitleStyle?: string;
	motionPreset?: string;
	audioPreset?: string;
	fxPreset?: string;
	lookbookRef?: string;
	notes?: string;
	overwrite?: boolean;
};

export type UpdateBiblePatch = Partial<Omit<CreateBibleInput, "slug" | "overwrite">> & {
	force?: boolean;
};

export type EpisodeCraftSummary = {
	motionPreset?: MotionPresetId;
	audioPreset?: AudioPresetId;
	fxPreset?: FxPresetId;
	summary: string;
	hints: string[];
};

export type EpisodeBrief = {
	slug: string;
	episode: string;
	durationSec: number;
	locked: boolean;
	craft: EpisodeCraftSummary;
	commandHints: string[];
	qcCommand: string;
	summaryLines: string[];
	briefMarkdown: string;
	bible: SeriesBible;
};

const CODE_STACK_REF_FILE: Partial<Record<StackId, string>> = {
	"code-python": "python.md",
	"code-motion-canvas": "motion-canvas.md",
	"code-remotion": "remotion.md",
	"code-threejs": "threejs.md",
	"code-blender": "blender.md",
};

function biblesDir(dataDir: string): string {
	return join(videoDirectionRoot(dataDir), "bibles");
}

function biblePath(dataDir: string, slug: string): string {
	return join(biblesDir(dataDir), `${normalizeSlug(slug, "bible slug")}.json`);
}

function validateEnums(input: {
	platform?: string;
	format?: string;
	characterMode?: string;
	stack?: string;
	flowStyle?: string;
	expressionRange?: string;
	motionPreset?: string;
	audioPreset?: string;
	fxPreset?: string;
}): void {
	if (input.platform !== undefined && !isPlatform(input.platform)) {
		throw new Error(`지원하지 않는 platform이에요: "${input.platform}" (youtube | shorts | reels | square)`);
	}
	if (input.format !== undefined && !isDesignFormat(input.format)) {
		throw new Error(`지원하지 않는 format이에요: "${input.format}"`);
	}
	if (input.characterMode !== undefined && !isCharacterMode(input.characterMode)) {
		throw new Error(`지원하지 않는 character-mode이에요: "${input.characterMode}"`);
	}
	if (input.stack !== undefined && !isStack(input.stack)) {
		throw new Error(`지원하지 않는 stack이에요: "${input.stack}"`);
	}
	if (input.flowStyle !== undefined && input.flowStyle !== "" && !isFlowStyle(input.flowStyle)) {
		throw new Error(`지원하지 않는 flow-style이에요: "${input.flowStyle}"`);
	}
	if (input.expressionRange !== undefined && input.expressionRange !== "" && !isExpressionRange(input.expressionRange)) {
		throw new Error(`지원하지 않는 expression-range이에요: "${input.expressionRange}" (subtle | natural | expressive)`);
	}
	if (input.motionPreset !== undefined && input.motionPreset !== "" && !isMotionPreset(input.motionPreset)) {
		throw new Error(`지원하지 않는 motion-preset이에요: "${input.motionPreset}"`);
	}
	if (input.audioPreset !== undefined && input.audioPreset !== "" && !isAudioPreset(input.audioPreset)) {
		throw new Error(`지원하지 않는 audio-preset이에요: "${input.audioPreset}"`);
	}
	if (input.fxPreset !== undefined && input.fxPreset !== "" && !isFxPreset(input.fxPreset)) {
		throw new Error(`지원하지 않는 fx-preset이에요: "${input.fxPreset}"`);
	}
}

export function getBible(dataDir: string, slug: string): SeriesBible | null {
	try {
		const parsed = loadJson<SeriesBible>(biblePath(dataDir, slug));
		if (!parsed || typeof parsed.slug !== "string" || typeof parsed.format !== "string") return null;
		return parsed;
	} catch {
		return null;
	}
}

export function listBibles(dataDir: string): SeriesBible[] {
	const root = biblesDir(dataDir);
	if (!existsSync(root)) return [];
	const items: SeriesBible[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		const parsed = loadJson<SeriesBible>(join(root, entry.name));
		if (parsed && typeof parsed.slug === "string" && typeof parsed.format === "string") {
			items.push(parsed);
		}
	}
	return items.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.slug.localeCompare(b.slug)));
}

export function createBible(dataDir: string, input: CreateBibleInput): SeriesBible {
	const slug = normalizeSlug(input.slug, "bible slug");
	const file = biblePath(dataDir, slug);
	if (existsSync(file) && !input.overwrite) {
		throw new Error(`이미 존재하는 바이블이에요: ${slug} (--overwrite 또는 bible update를 사용하세요)`);
	}
	const name = input.name.trim();
	if (!name) throw new Error("bible create requires --name");
	validateEnums(input);

	const platform = getPlatformSpec(input.platform as PlatformId);
	const format = getFormatSpec(input.format as DesignFormatId);
	const now = new Date().toISOString();
	const bible: SeriesBible = {
		slug,
		name,
		platform: platform.id,
		aspect: platform.aspect,
		resolution: `${platform.width}x${platform.height}`,
		format: format.id,
		characterMode: input.characterMode as CharacterModeId,
		stack: input.stack as StackId,
		...(input.codeStyle?.trim() ? { codeStyle: input.codeStyle.trim() } : {}),
		...(input.flowCharacter?.trim() ? { flowCharacter: normalizeSlug(input.flowCharacter, "flow-character") } : {}),
		...(input.flowWorld?.trim() ? { flowWorld: normalizeSlug(input.flowWorld, "flow-world") } : {}),
		...(input.flowStyle?.trim() ? { flowStyle: input.flowStyle.trim() as FlowStyleId } : {}),
		expressionRange: (input.expressionRange?.trim() as ExpressionRange) || "natural",
		...(input.characterDetail?.trim() ? { characterDetail: input.characterDetail.trim() } : {}),
		...(input.palette?.trim() ? { palette: input.palette.trim() } : {}),
		subtitleStyle: input.subtitleStyle?.trim() || format.subtitleStyle,
		safeZone: platform.safeZoneKo,
		...(input.motionPreset?.trim() ? { motionPreset: input.motionPreset.trim() as MotionPresetId } : {}),
		...(input.audioPreset?.trim() ? { audioPreset: input.audioPreset.trim() as AudioPresetId } : {}),
		...(input.fxPreset?.trim() ? { fxPreset: input.fxPreset.trim() as FxPresetId } : {}),
		...(input.lookbookRef?.trim() ? { lookbookRef: normalizeSlug(input.lookbookRef, "lookbook-ref") } : {}),
		...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
		locked: false,
		createdAt: now,
		updatedAt: now,
	};
	writeAtomic(file, `${JSON.stringify(bible, null, 2)}\n`);
	return bible;
}

export function updateBible(dataDir: string, slug: string, patch: UpdateBiblePatch): SeriesBible {
	const current = getBible(dataDir, slug);
	if (!current) throw new Error(`바이블을 찾을 수 없어요: ${slug}`);
	if (current.locked && !patch.force) {
		throw new Error(`잠긴 바이블은 수정할 수 없어요: ${current.slug} (lock --unlock 후 수정하거나 --force 사용)`);
	}
	validateEnums(patch);

	const nextPlatform = patch.platform ? getPlatformSpec(patch.platform as PlatformId) : getPlatformSpec(current.platform);
	const next: SeriesBible = {
		...current,
		...(patch.name !== undefined && patch.name.trim() ? { name: patch.name.trim() } : {}),
		platform: nextPlatform.id,
		aspect: nextPlatform.aspect,
		resolution: `${nextPlatform.width}x${nextPlatform.height}`,
		safeZone: nextPlatform.safeZoneKo,
		...(patch.format ? { format: patch.format as DesignFormatId } : {}),
		...(patch.characterMode ? { characterMode: patch.characterMode as CharacterModeId } : {}),
		...(patch.stack ? { stack: patch.stack as StackId } : {}),
		...(patch.codeStyle !== undefined ? { codeStyle: patch.codeStyle.trim() || undefined } : {}),
		...(patch.flowCharacter !== undefined ? { flowCharacter: patch.flowCharacter.trim() ? normalizeSlug(patch.flowCharacter, "flow-character") : undefined } : {}),
		...(patch.flowWorld !== undefined ? { flowWorld: patch.flowWorld.trim() ? normalizeSlug(patch.flowWorld, "flow-world") : undefined } : {}),
		...(patch.flowStyle !== undefined ? { flowStyle: patch.flowStyle.trim() ? (patch.flowStyle.trim() as FlowStyleId) : undefined } : {}),
		...(patch.expressionRange !== undefined ? { expressionRange: (patch.expressionRange.trim() as ExpressionRange) || "natural" } : {}),
		...(patch.characterDetail !== undefined ? { characterDetail: patch.characterDetail.trim() || undefined } : {}),
		...(patch.palette !== undefined ? { palette: patch.palette.trim() || undefined } : {}),
		...(patch.subtitleStyle !== undefined && patch.subtitleStyle.trim() ? { subtitleStyle: patch.subtitleStyle.trim() } : {}),
		...(patch.motionPreset !== undefined ? { motionPreset: patch.motionPreset.trim() ? (patch.motionPreset.trim() as MotionPresetId) : undefined } : {}),
		...(patch.audioPreset !== undefined ? { audioPreset: patch.audioPreset.trim() ? (patch.audioPreset.trim() as AudioPresetId) : undefined } : {}),
		...(patch.fxPreset !== undefined ? { fxPreset: patch.fxPreset.trim() ? (patch.fxPreset.trim() as FxPresetId) : undefined } : {}),
		...(patch.lookbookRef !== undefined ? { lookbookRef: patch.lookbookRef.trim() ? normalizeSlug(patch.lookbookRef, "lookbook-ref") : undefined } : {}),
		...(patch.notes !== undefined ? { notes: patch.notes.trim() || undefined } : {}),
		updatedAt: new Date().toISOString(),
	};
	writeAtomic(biblePath(dataDir, current.slug), `${JSON.stringify(next, null, 2)}\n`);
	return next;
}

export function lockBible(dataDir: string, slug: string, locked = true): SeriesBible {
	const current = getBible(dataDir, slug);
	if (!current) throw new Error(`바이블을 찾을 수 없어요: ${slug}`);
	const next: SeriesBible = { ...current, locked, updatedAt: new Date().toISOString() };
	writeAtomic(biblePath(dataDir, current.slug), `${JSON.stringify(next, null, 2)}\n`);
	return next;
}

export function deleteBible(dataDir: string, slug: string, opts: { force?: boolean } = {}): boolean {
	const file = biblePath(dataDir, slug);
	if (!existsSync(file)) return false;
	const current = getBible(dataDir, slug);
	if (current && current.locked && !opts.force) {
		throw new Error(`잠긴 바이블은 삭제할 수 없어요: ${current.slug} (lock --unlock 후 삭제하거나 --force 사용)`);
	}
	rmSync(file, { force: true });
	return true;
}

function shortEpisodeHash(text: string): string {
	let hash = 2166136261;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(36).slice(0, 6);
}

function buildEpisodeStoryId(bibleSlug: string, episode: string): string {
	const asciiPart = episode
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 12);
	const suffix = asciiPart ? `${asciiPart}-${shortEpisodeHash(episode)}` : shortEpisodeHash(episode);
	return `${bibleSlug.slice(0, 28)}-ep-${suffix}`;
}

function buildCommandHints(bible: SeriesBible, episode: string, durationSec: number, repo: string): string[] {
	const hints: string[] = [];
	const styleFlag = bible.flowStyle ? ` --video-style ${bible.flowStyle}` : "";
	const charFlag = bible.flowCharacter ? ` --character ${bible.flowCharacter}` : "";
	const worldFlag = bible.flowWorld ? ` --world ${bible.flowWorld}` : "";
	const quotedEpisode = shellQuote(episode);

	if (bible.stack === "flow-studio") {
		const storyId = buildEpisodeStoryId(bible.slug, episode);
		const storyAspect = bible.aspect === "1:1" ? "16:9" : bible.aspect;
		if (bible.aspect === "1:1") {
			hints.push("주의: flow.ts story plan은 16:9/9:16만 지원해요(square 1:1 미지원) — 16:9 또는 9:16으로 렌더 후 1:1 크롭/합성하거나 reelforge·code-remotion을 사용하세요");
		}
		hints.push(
			`bun ${repo}/features/flow-studio/bin/flow.ts story plan ${storyId} --title ${quotedEpisode} --premise "<에피소드 1문장 줄거리>" --aspect ${storyAspect} --duration ${durationSec}${charFlag}${worldFlag}${styleFlag} --json`,
		);
		hints.push(
			`bun ${repo}/features/flow-studio/bin/flow.ts story audit ${storyId} --json && bun ${repo}/features/flow-studio/bin/flow.ts story keyframes ${storyId} --json && bun ${repo}/features/flow-studio/bin/flow.ts story approve ${storyId} --json && bun ${repo}/features/flow-studio/bin/flow.ts story render ${storyId} --json`,
		);
		hints.push(
			`bun ${repo}/features/flow-studio/bin/flow.ts story assemble ${storyId} --subtitle-style ${bible.subtitleStyle} --json`,
		);
	} else if (bible.stack === "reelforge" || bible.stack === "hybrid-flow-reelforge") {
		hints.push(`bun ${repo}/features/reelforge/bin/reelforge.ts init <projectDir> --format ${bible.aspect}`);
		hints.push(`bun ${repo}/features/reelforge/bin/reelforge.ts lint <projectDir>`);
		if (bible.stack === "hybrid-flow-reelforge") {
			hints.push(`bun ${repo}/features/reelforge/bin/reelforge.ts images <projectDir>`);
		}
		hints.push(
			`bun ${repo}/features/reelforge/bin/reelforge.ts run <projectDir> --profile real && bun ${repo}/features/reelforge/bin/reelforge.ts strip-qc <projectDir>`,
		);
	} else if (bible.stack === "hybrid-flow-remotion") {
		const transparentFlag = bible.characterMode === "mascot-overlay" ? " --transparent" : "";
		hints.push(
			`bun ${repo}/features/flow-studio/bin/flow.ts generate --kind image${transparentFlag} --title ${shellQuote(`${episode} 비주얼`)} --aspect ${bible.aspect}${charFlag}${worldFlag}${styleFlag} --text "..." --json`,
		);
		hints.push(
			`bun ${repo}/features/video-direction/bin/video.ts compose init <scene25d.json> --platform ${bible.platform} --json && bun ${repo}/features/video-direction/bin/video.ts compose render <scene25d.json> --out <out.mp4> --json (또는 export-remotion으로 Remotion 병행)`,
		);
	} else {
		const refFile = CODE_STACK_REF_FILE[bible.stack];
		const styleLabel = bible.codeStyle ? ` (${bible.codeStyle})` : "";
		hints.push(
			`코드 스택(${bible.stack}${styleLabel})으로 ${bible.resolution} 결정적 프레임 렌더 → 시작·중간·끝 3프레임 PNG 사전 확인 → ffmpeg -c:v libx264 -pix_fmt yuv420p`,
		);
		if (refFile) {
			hints.push(`스택 레퍼런스 참조: ${repo}/features/video-direction/references/code-stacks/${refFile}`);
		}
	}
	return hints;
}

function buildCraftSummary(bible: SeriesBible, repo: string): EpisodeCraftSummary {
	const motionSpec = bible.motionPreset ? getMotionPresetSpec(bible.motionPreset) : null;
	const audioSpec = bible.audioPreset ? getAudioPresetSpec(bible.audioPreset) : null;
	const fxPreset = bible.fxPreset ?? "clean_motion";
	const bin = `bun ${repo}/features/video-direction/bin/video.ts`;

	const parts: string[] = [];
	if (motionSpec) parts.push(`motion=${motionSpec.id}(${motionSpec.cutCadenceSec})`);
	if (audioSpec) parts.push(`audio=${audioSpec.id}(bgm ${audioSpec.bgmLevelDb}dB/duck ${audioSpec.duckLevelDb}dB)`);
	if (bible.fxPreset) parts.push(`fx=${bible.fxPreset}`);
	const summary = parts.length > 0 ? parts.join(" · ") : "기본 크래프트 (sync → mix → fx finish clean_motion)";

	const bgmLevelDb = audioSpec?.bgmLevelDb ?? -12;
	const duckLevelDb = audioSpec?.duckLevelDb ?? -20;
	const ambFlag = audioSpec?.ambience ? ` --ambience ${audioSpec.ambience}` : " --ambience room_tone";
	const hints = [
		`${bin} sync <voice.wav> --fps 30 --out <sync.json> --json`,
		`${bin} mix --out <mix.m4a> --voice <voice.wav> --bgm <bgm.wav> --cues <cues.json>${ambFlag} --bgm-db ${bgmLevelDb} --duck-db ${duckLevelDb} --lufs ${audioSpec?.lufs ?? -14} --json`,
		`${bin} fx finish <raw.mp4> --out <final.mp4> --preset ${fxPreset} --json`,
	];

	return {
		...(bible.motionPreset ? { motionPreset: bible.motionPreset } : {}),
		...(bible.audioPreset ? { audioPreset: bible.audioPreset } : {}),
		...(bible.fxPreset ? { fxPreset: bible.fxPreset } : {}),
		summary,
		hints,
	};
}

export function compileEpisodeBrief(
	bible: SeriesBible,
	opts: { episode: string; durationSec?: number; repoRoot?: string },
): EpisodeBrief {
	const episode = opts.episode.trim();
	if (!episode) throw new Error("bible brief requires --episode");
	if (opts.durationSec !== undefined && (!Number.isFinite(opts.durationSec) || opts.durationSec <= 0)) {
		throw new Error(`유효하지 않은 --duration 값이에요: ${opts.durationSec} (양의 숫자 초 단위 필요)`);
	}
	const durationSec = opts.durationSec !== undefined ? Math.round(opts.durationSec) : 60;
	const repo = opts.repoRoot ?? "{repo}";
	const fmt = getFormatSpec(bible.format);
	const chr = getCharacterModeSpec(bible.characterMode);
	const stk = getStackSpec(bible.stack);
	const plat = getPlatformSpec(bible.platform);
	const craft = buildCraftSummary(bible, repo);
	const commandHints = buildCommandHints(bible, episode, durationSec, repo);
	const qcCommand = `bun ${repo}/features/video-direction/bin/video.ts qc <out.mp4> --platform ${bible.platform} --bible ${bible.slug} --json`;
	const codeRefFile = CODE_STACK_REF_FILE[bible.stack];

	const exprRange: ExpressionRange = bible.expressionRange ?? "natural";
	const presetKeys = Object.keys(ON_MODEL_EXPRESSION_PRESETS).join(", ");
	const summaryLines = [
		`시리즈: ${bible.name} (${bible.slug}) ${bible.locked ? "[잠금]" : "[초안]"}`,
		`에피소드: ${episode} · 목표 길이 ${durationSec}초`,
		`규격: ${plat.nameKo} (${bible.resolution}) · 세이프존: ${bible.safeZone}`,
		`디렉팅: ${fmt.nameKo} × ${chr.nameKo} → ${stk.nameKo}${bible.codeStyle ? ` [${bible.codeStyle}]` : ""}`,
		`크래프트: ${craft.summary}`,
		`표정·캐릭터 규율: on-model ${exprRange} (7종 프리셋: ${presetKeys}; 과장 표정·비율 붕괴 금지)`,
		...(bible.characterDetail ? [`캐릭터 불변 디테일: ${bible.characterDetail}`] : []),
		`자막: ${bible.subtitleStyle} (keep-all · 대비 >= 4.5:1 · 행당 <= ${plat.maxCharsPerLine}자)`,
		...(bible.codeStyle ? [`코드 세부 스타일: ${bible.codeStyle}`] : []),
		...(codeRefFile ? [`코드 스택 레퍼런스: ${repo}/features/video-direction/references/code-stacks/${codeRefFile}`] : []),
		...(bible.flowCharacter || bible.flowWorld || bible.flowStyle
			? [`Flow 연결: ${[bible.flowWorld ? `world=${bible.flowWorld}` : "", bible.flowCharacter ? `character=${bible.flowCharacter}` : "", bible.flowStyle ? `style=${bible.flowStyle}` : ""].filter(Boolean).join(", ")}`]
			: []),
		...(bible.palette ? [`팔레트: ${bible.palette}`] : []),
		...(bible.notes ? [`메모: ${bible.notes}`] : []),
	];

	const briefMarkdown = [
		`## 영상 제작 브리프 — ${bible.name} / ${episode}`,
		...summaryLines.map(line => `- ${line}`),
		"",
		"### 캐릭터 일관성 · AI Unslop · 3-Tier 상용 합성 체크포인트",
		`- **On-Model 표정 (${exprRange})**: 두상·눈 간격·헤어·의상 100% 고정, 눈썹·눈꺼풀·입꼬리 변화만 허용 (${presetKeys}).`,
		...(bible.characterDetail ? [`- **불변 디테일**: ${bible.characterDetail}`] : []),
		"- **AI Unslop**: 프롬프트에 광원·표면 질감·렌즈 물리 근거 명시, 슬롭 버즈워드·AI 번역투 카피·비-컷 전환 35% 초과/3연속 금지.",
		"- **3-Tier 합성**: Tier 1 헤드 앵커 고정 리깅(눈깜빡임 2.8~4.5s·바이짐 립싱크·그림자/림라이트 접지) · Tier 2 클라이맥스 I2V/FLF2V 연기 컷인+공통 색보정 · Tier 3 3D 3점 조명·PBR.",
		"",
		"### 실행 경로",
		...commandHints.map(cmd => `- \`${cmd}\``),
		"",
		"### 크래프트 파이프라인 (싱크·사운드·FX)",
		...craft.hints.map(cmd => `- \`${cmd}\``),
		"",
		"### 마감 QC (상용 게이트 >=85 · A등급+)",
		`- 실측: \`${qcCommand}\``,
		`- 육안: \`<stem>.qc/qc-contact-sheet.jpg\`, \`qc-start/mid/end.jpg\`를 \`read_file\`로 캐릭터 일관성·on-model 표정·림라이트/그림자 접지·세이프존·자막 확인 (${stk.verifyHint})`,
		"- 오디오: -14 LUFS (`loudnorm=I=-14:TP=-1.5:LRA=11`), 발화 구간 BGM 덕킹",
		`- SKILL: \`${repo}/features/video-direction/SKILL.md\``,
	].join("\n");

	return {
		slug: bible.slug,
		episode,
		durationSec,
		locked: bible.locked,
		craft,
		commandHints,
		qcCommand,
		summaryLines,
		briefMarkdown,
		bible,
	};
}
