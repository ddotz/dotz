import {
	getCharacterModeSpec,
	getFormatSpec,
	getPlatformSpec,
	getStackSpec,
	type CharacterModeId,
	type DesignFormatId,
	type FlowStyleId,
	type PlatformId,
	type PlatformSpec,
	type StackId,
} from "./catalog.ts";

export type RecommendInput = {
	topic: string;
	platform?: PlatformId;
	durationSec?: number;
	needsCharacter?: boolean;
	textHeavy?: boolean;
	musicSync?: boolean;
	liveFootage?: boolean;
	wants3d?: boolean;
	maxCandidates?: number;
};

export type InferredSignals = {
	needsCharacter: boolean | null;
	textHeavy: boolean;
	musicSync: boolean;
	liveFootage: boolean;
	wants3d: boolean;
	mathOrData: boolean;
	codeOrDiagram: boolean;
	lectureOrScore: boolean;
	storyOrEssay: boolean;
	isShortForm: boolean;
};

export type DirectionCandidate = {
	rank: number;
	label: string;
	score: number;
	format: DesignFormatId;
	formatNameKo: string;
	characterMode: CharacterModeId;
	characterModeNameKo: string;
	stack: StackId;
	stackNameKo: string;
	flowStyle?: FlowStyleId;
	subtitleStyle: string;
	rationale: string;
	lookbookTitle: string;
	lookbookPrompt: string;
	aspect: "16:9" | "9:16" | "1:1";
};

export type RecommendResult = {
	topic: string;
	platform: PlatformSpec;
	durationSec: number;
	signals: InferredSignals;
	candidates: DirectionCandidate[];
	decisionCardMarkdown: string;
};

type CandidateBlueprint = {
	format: DesignFormatId;
	characterMode: CharacterModeId;
	stack: StackId;
	flowStyle?: FlowStyleId;
	rationale: string;
	score: (s: InferredSignals) => number;
};

const RE_MUSIC = /(동요|뮤비|뮤직|노래|가사|리듬|박자|mv|music|song|beat|melody)/i;
const RE_LIVE = /(실사|브이로그|촬영|인터뷰|리뷰|언박싱|현장|vlog|live|footage|product)/i;
const RE_3D = /(3d|블렌더|blender|three\.?js|픽사|pixar|cgi|로우폴리|턴테이블|입체)/i;
const RE_MATH = /(수식|수학|물리|미적분|푸리에|증명|방정식|차트|통계|그래프|csv|manim|matplotlib|알고리즘)/i;
const RE_CODE = /(코드\s*(?:블록|튜토리얼|리팩|리뷰|diff)|프로그래밍|개발|리팩터링|아키텍처|구조도|흐름도|다이어그램|typescript|javascript|python|sql|api)/i;
const RE_LECTURE = /(강의|설명|레슨|해설|교재|이론|진행|선생님|호스트|진행자|브리핑|마스코트)/i;
const RE_ESSAY = /(에세이|동화|오디오북|인문|역사|감성|스토리|시낭송|일러스트)/i;
const RE_TEXT = /(타이포|자막|요약|지식|뉴스|리스트|탑\d|인포그래픽|핵심|정리|가이드)/i;
const RE_CHAR = /(캐릭터|마스코트|주인공|동물|소녀|소년|호스트|아바타)/i;

function inferSignals(input: RecommendInput, platform: PlatformSpec, durationSec: number): InferredSignals {
	const t = input.topic;
	const inferredChar = RE_CHAR.test(t) ? true : null;
	return {
		needsCharacter: input.needsCharacter !== undefined ? input.needsCharacter : inferredChar,
		textHeavy: Boolean(input.textHeavy || RE_TEXT.test(t)),
		musicSync: Boolean(input.musicSync || RE_MUSIC.test(t)),
		liveFootage: Boolean(input.liveFootage || RE_LIVE.test(t)),
		wants3d: Boolean(input.wants3d || RE_3D.test(t)),
		mathOrData: RE_MATH.test(t),
		codeOrDiagram: RE_CODE.test(t),
		lectureOrScore: RE_LECTURE.test(t),
		storyOrEssay: RE_ESSAY.test(t),
		isShortForm: platform.aspect === "9:16" || durationSec <= 65,
	};
}

function characterBias(mode: CharacterModeId, needsCharacter: boolean | null): number {
	if (needsCharacter === true) return mode === "none" ? -45 : 18;
	if (needsCharacter === false) return mode === "none" ? 28 : -40;
	return 0;
}

const BLUEPRINTS: readonly CandidateBlueprint[] = [
	{
		format: "character-story-mv",
		characterMode: "hybrid-ai-code",
		stack: "hybrid-flow-remotion",
		flowStyle: "anime_feature",
		rationale: "AI 캐릭터·배경 매력과 코드 기반 박자·가사·자막 정밀 싱크를 동시에 확보",
		score: s =>
			34 +
			characterBias("hybrid-ai-code", s.needsCharacter) +
			(s.musicSync ? 48 : 0) +
			(s.textHeavy ? 12 : 0) +
			(s.storyOrEssay ? 10 : 0) -
			(s.liveFootage ? 20 : 0) -
			(s.wants3d ? 12 : 0),
	},
	{
		format: "character-story-mv",
		characterMode: "ai-keyframe-i2v",
		stack: "flow-studio",
		flowStyle: "anime_feature",
		rationale: "캐릭터 턴어라운드 잠금과 Frames I2V 멀티씬으로 풍부한 연기·카메라워크 구현",
		score: s =>
			32 +
			characterBias("ai-keyframe-i2v", s.needsCharacter) +
			(s.musicSync ? 30 : 0) +
			(s.storyOrEssay ? 16 : 0) +
			(s.wants3d ? 8 : 0) -
			(s.textHeavy ? 12 : 0) -
			(s.liveFootage ? 18 : 0),
	},
	{
		format: "character-story-mv",
		characterMode: "3d-cg",
		stack: "code-blender",
		flowStyle: "pixar_3d",
		rationale: "Blender EEVEE 스타일라이즈드 3D로 입체 조명·질감·캐릭터 일관성 극대화",
		score: s =>
			22 +
			characterBias("3d-cg", s.needsCharacter) +
			(s.wants3d ? 62 : -28) +
			(s.musicSync ? 12 : 0) +
			(s.storyOrEssay ? 10 : 0) -
			(s.liveFootage ? 20 : 0),
	},
	{
		format: "character-story-mv",
		characterMode: "3d-cg",
		stack: "code-threejs",
		flowStyle: "pixar_3d",
		rationale: "Three.js/R3F 실시간 3D로 빠른 반복·셀셰이딩·네온 bloom 연출에 최적화",
		score: s =>
			20 +
			characterBias("3d-cg", s.needsCharacter) +
			(s.wants3d ? 54 : -30) +
			(s.codeOrDiagram ? 10 : 0) -
			(s.liveFootage ? 18 : 0),
	},
	{
		format: "host-explainer",
		characterMode: "mascot-overlay",
		stack: "hybrid-flow-remotion",
		flowStyle: "webtoon_motion",
		rationale: "Flow 투명 PNG 마스코트 표정 3~5장 + Remotion 도표·자료·자막 정밀 동기화",
		score: s =>
			30 +
			characterBias("mascot-overlay", s.needsCharacter) +
			(s.lectureOrScore ? 44 : 0) +
			(s.textHeavy ? 22 : 0) +
			(s.musicSync ? 14 : 0) -
			(s.liveFootage ? 15 : 0),
	},
	{
		format: "host-explainer",
		characterMode: "mascot-overlay",
		stack: "hybrid-flow-reelforge",
		flowStyle: "webtoon_motion",
		rationale: "Flow 마스코트 삽화 + ReelForge HTML 모션·edge-tts·1fps Strip QC 일괄 처리",
		score: s =>
			26 +
			characterBias("mascot-overlay", s.needsCharacter) +
			(s.lectureOrScore ? 32 : 0) +
			(s.textHeavy ? 20 : 0) +
			(s.isShortForm ? 10 : 0),
	},
	{
		format: "host-explainer",
		characterMode: "svg-rig",
		stack: "code-motion-canvas",
		rationale: "Motion Canvas 벡터 파츠 리깅 + 코드 diff·다이어그램·나레이션 이벤트 싱크",
		score: s =>
			22 +
			characterBias("svg-rig", s.needsCharacter) +
			(s.codeOrDiagram ? 36 : 0) +
			(s.lectureOrScore ? 28 : 0) +
			(s.textHeavy ? 14 : 0),
	},
	{
		format: "kinetic-infographic",
		characterMode: "none",
		stack: "reelforge",
		rationale: "HTML 결정론 모션 + edge-tts + 1fps Strip QC로 지식·타이포 쇼츠 고속 제작",
		score: s =>
			32 +
			characterBias("none", s.needsCharacter) +
			(s.textHeavy ? 38 : 0) +
			(s.isShortForm ? 18 : 0) +
			(s.lectureOrScore ? 10 : 0) -
			(s.mathOrData ? 14 : 0) -
			(s.liveFootage ? 16 : 0) -
			(s.wants3d ? 18 : 0),
	},
	{
		format: "kinetic-infographic",
		characterMode: "none",
		stack: "code-python",
		rationale: "Manim 수식 변환·matplotlib CSV 차트로 수학·알고리즘·통계 시각화 최적화",
		score: s =>
			18 +
			characterBias("none", s.needsCharacter) +
			(s.mathOrData ? 68 : -24) +
			(s.codeOrDiagram ? 16 : 0) +
			(s.textHeavy ? 10 : 0),
	},
	{
		format: "kinetic-infographic",
		characterMode: "none",
		stack: "code-motion-canvas",
		rationale: "Motion Canvas 코드 블록 diff·선 draw-on 다이어그램·탄성 이징 설명 영상",
		score: s =>
			22 +
			characterBias("none", s.needsCharacter) +
			(s.codeOrDiagram ? 48 : 0) +
			(s.mathOrData ? 36 : 0) +
			(s.lectureOrScore ? 8 : 0) +
			(s.textHeavy ? 16 : 0),
	},
	{
		format: "kinetic-infographic",
		characterMode: "none",
		stack: "code-remotion",
		rationale: "Remotion React 컴포넌트·zod 파라미터로 반복 템플릿·숏폼 자막 대량 생산",
		score: s =>
			26 +
			characterBias("none", s.needsCharacter) +
			(s.textHeavy ? 28 : 0) +
			(s.isShortForm ? 14 : 0) +
			(s.musicSync ? 12 : 0),
	},
	{
		format: "live-motion-overlay",
		characterMode: "none",
		stack: "hybrid-flow-remotion",
		flowStyle: "editorial_docu",
		rationale: "실사·실사 AI 컷 위에 Whisper 단어 자막·로워서드·콜아웃을 결정론 오버레이",
		score: s =>
			24 +
			characterBias("none", s.needsCharacter) +
			(s.liveFootage ? 64 : -22) +
			(s.textHeavy ? 14 : 0) +
			(s.isShortForm ? 10 : 0),
	},
	{
		format: "live-motion-overlay",
		characterMode: "none",
		stack: "flow-studio",
		flowStyle: "k_drama_cinema",
		rationale: "Flow 실사 시네마틱 멀티씬 렌더 + 20fps 프레임 적응형 키네틱 자막 합본",
		score: s =>
			20 +
			characterBias("none", s.needsCharacter) +
			(s.liveFootage ? 50 : -24) +
			(s.storyOrEssay ? 10 : 0),
	},
	{
		format: "live-motion-overlay",
		characterMode: "mascot-overlay",
		stack: "hybrid-flow-remotion",
		flowStyle: "editorial_docu",
		rationale: "실사 배경 컷 위에 투명 PNG 마스코트 리액션과 콜아웃 자막을 결합",
		score: s =>
			18 +
			characterBias("mascot-overlay", s.needsCharacter) +
			(s.liveFootage ? 46 : -26) +
			(s.lectureOrScore ? 12 : 0),
	},
	{
		format: "illustrated-essay",
		characterMode: "ai-keyframe-i2v",
		stack: "flow-studio",
		flowStyle: "vintage_analog",
		rationale: "일관된 세계관 삽화 키프레임 + 잔잔한 카메라 움직임과 정갈한 감성 자막",
		score: s =>
			24 +
			characterBias("ai-keyframe-i2v", s.needsCharacter) +
			(s.storyOrEssay ? 38 : 0) -
			(s.liveFootage ? 15 : 0) -
			(s.mathOrData ? 15 : 0),
	},
	{
		format: "illustrated-essay",
		characterMode: "none",
		stack: "hybrid-flow-reelforge",
		flowStyle: "vintage_analog",
		rationale: "Flow 화풍 고정 삽화 + ReelForge 나레이션 TTS·자막·Strip QC 자동 마감",
		score: s =>
			22 +
			characterBias("none", s.needsCharacter) +
			(s.storyOrEssay ? 36 : 0) +
			(s.textHeavy ? 14 : 0) -
			(s.liveFootage ? 14 : 0),
	},
];

function buildLookbookPrompt(
	topic: string,
	platform: PlatformSpec,
	formatId: DesignFormatId,
	charId: CharacterModeId,
	stackId: StackId,
): string {
	const format = getFormatSpec(formatId);
	const char = getCharacterModeSpec(charId);
	const stack = getStackSpec(stackId);
	return [
		`Single key lookbook concept frame for video topic: "${topic}".`,
		`Format Direction (${format.id}): ${format.visualDirectionEn}.`,
		`Character Treatment (${char.id}): ${char.promptDirectiveEn}.`,
		`Target Pipeline Aesthetic (${stack.id}): ${stack.summary}.`,
		`Framing & Safe Zone (${platform.aspect}, ${platform.width}x${platform.height}): ${platform.safeZoneEn}.`,
		"Strict Constraint: Zero garbled text, zero watermarks, clean readable composition ready for production lookbook review.",
	].join("\n");
}

function buildDecisionCard(topic: string, platform: PlatformSpec, candidates: DirectionCandidate[]): string {
	const shortTopic = topic.length > 18 ? `${topic.slice(0, 17)}…` : topic;
	const lines = [`결정: ${shortTopic} · 어떤 영상 방향으로 갈까요?`];
	for (const c of candidates) {
		const recTag = c.rank === 1 ? " (추천)" : "";
		const meta = [c.stackNameKo, platform.aspect, c.subtitleStyle, ...(c.flowStyle ? [`Flow ${c.flowStyle}`] : [])].join(" · ");
		lines.push(
			`**${c.rank}) ${c.formatNameKo} × ${c.characterModeNameKo}${recTag}**`,
			`${c.rationale} (${meta})`,
		);
	}
	return lines.join("\n");
}

export function recommendDirection(input: RecommendInput): RecommendResult {
	const topic = input.topic.trim();
	if (!topic) throw new Error("recommend requires --topic");
	const platform = getPlatformSpec(input.platform ?? "youtube");
	const durationSec = Number.isFinite(input.durationSec) && (input.durationSec ?? 0) > 0 ? Math.round(input.durationSec!) : 60;
	const maxCandidates = Math.max(2, Math.min(3, input.maxCandidates ?? 3));
	const signals = inferSignals(input, platform, durationSec);

	const scored = BLUEPRINTS.map(bp => ({ bp, score: bp.score(signals) })).sort((a, b) => b.score - a.score);
	const picked: typeof scored = [];
	const seenFormatStack = new Set<string>();
	const formatCharCount = new Map<string, number>();

	for (const item of scored) {
		const fsKey = `${item.bp.format}:${item.bp.stack}`;
		const fcKey = `${item.bp.format}:${item.bp.characterMode}`;
		const fcUsed = formatCharCount.get(fcKey) ?? 0;
		if (seenFormatStack.has(fsKey) || fcUsed >= 2) continue;
		seenFormatStack.add(fsKey);
		formatCharCount.set(fcKey, fcUsed + 1);
		picked.push(item);
		if (picked.length >= maxCandidates) break;
	}

	const labels = ["추천안 A", "대안 B", "대안 C"];
	const candidates: DirectionCandidate[] = picked.map((item, idx) => {
		const fmt = getFormatSpec(item.bp.format);
		const chr = getCharacterModeSpec(item.bp.characterMode);
		const stk = getStackSpec(item.bp.stack);
		const effectiveFlowStyle = signals.wants3d && item.bp.stack === "flow-studio" ? "pixar_3d" : item.bp.flowStyle;
		return {
			rank: idx + 1,
			label: labels[idx] ?? `후보 ${idx + 1}`,
			score: item.score,
			format: fmt.id,
			formatNameKo: fmt.nameKo,
			characterMode: chr.id,
			characterModeNameKo: chr.nameKo,
			stack: stk.id,
			stackNameKo: stk.nameKo,
			...(effectiveFlowStyle ? { flowStyle: effectiveFlowStyle } : {}),
			subtitleStyle: fmt.subtitleStyle,
			rationale: item.bp.rationale,
			lookbookTitle: `${topic.slice(0, 24)} - ${labels[idx] ?? idx + 1} (${fmt.id})`,
			lookbookPrompt: buildLookbookPrompt(topic, platform, fmt.id, chr.id, stk.id),
			aspect: platform.aspect,
		};
	});

	return {
		topic,
		platform,
		durationSec,
		signals,
		candidates,
		decisionCardMarkdown: buildDecisionCard(topic, platform, candidates),
	};
}
