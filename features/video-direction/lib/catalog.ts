export type DesignFormatId =
	| "character-story-mv"
	| "host-explainer"
	| "kinetic-infographic"
	| "live-motion-overlay"
	| "illustrated-essay";

export type CharacterModeId =
	| "mascot-overlay"
	| "svg-rig"
	| "ai-keyframe-i2v"
	| "hybrid-ai-code"
	| "3d-cg"
	| "none";

export type StackId =
	| "flow-studio"
	| "reelforge"
	| "hybrid-flow-remotion"
	| "hybrid-flow-reelforge"
	| "code-python"
	| "code-motion-canvas"
	| "code-remotion"
	| "code-threejs"
	| "code-blender";

export type PlatformId = "youtube" | "shorts" | "reels" | "square";

export type FlowStyleId =
	| "luxury_cf"
	| "k_drama_cinema"
	| "anime_feature"
	| "pixar_3d"
	| "webtoon_motion"
	| "clay_stopmotion"
	| "cyber_neon"
	| "vintage_analog"
	| "editorial_docu"
	| "viral_shorts_pop";

export type DesignFormatSpec = {
	id: DesignFormatId;
	nameKo: string;
	summary: string;
	bestFor: string[];
	defaultCharacterMode: CharacterModeId;
	defaultStack: StackId;
	defaultFlowStyle: FlowStyleId;
	subtitleStyle: string;
	visualDirectionEn: string;
};

export type CharacterModeSpec = {
	id: CharacterModeId;
	nameKo: string;
	summary: string;
	pipelineHint: string;
	promptDirectiveEn: string;
};

export type StackSpec = {
	id: StackId;
	nameKo: string;
	family: "ai-studio" | "html-motion" | "hybrid" | "code";
	summary: string;
	whenToUse: string;
	verifyHint: string;
};

export type PlatformSpec = {
	id: PlatformId;
	nameKo: string;
	aspect: "16:9" | "9:16" | "1:1";
	width: number;
	height: number;
	safeZoneKo: string;
	safeZoneEn: string;
	maxCharsPerLine: number;
};

export const DESIGN_FORMATS: readonly DesignFormatSpec[] = [
	{
		id: "character-story-mv",
		nameKo: "캐릭터 스토리·뮤비형",
		summary: "캐릭터 연기와 리듬감 있는 씬 전환이 서사·음악을 이끄는 형식",
		bestFor: ["동요·뮤직비디오", "캐릭터 IP 단편", "스토리 쇼츠"],
		defaultCharacterMode: "ai-keyframe-i2v",
		defaultStack: "flow-studio",
		defaultFlowStyle: "anime_feature",
		subtitleStyle: "variety_pop",
		visualDirectionEn: "Expressive character-driven narrative music-video still frame with vibrant storytelling staging and generous lower breathing space for lyrics",
	},
	{
		id: "host-explainer",
		nameKo: "호스트·설명형",
		summary: "화면 한쪽의 마스코트·호스트와 본 영역의 자료·도표·코드가 함께 전개되는 형식",
		bestFor: ["강의·해설", "언어·지식 레슨", "뉴스·리뷰 브리핑"],
		defaultCharacterMode: "mascot-overlay",
		defaultStack: "hybrid-flow-remotion",
		defaultFlowStyle: "webtoon_motion",
		subtitleStyle: "news_lower_third",
		visualDirectionEn: "Clean educational explainer layout with a charming host character positioned on the lower corner and an uncluttered visual canvas reserved for diagrams or slides",
	},
	{
		id: "kinetic-infographic",
		nameKo: "키네틱 타이포·인포그래픽형",
		summary: "굵은 타이포, 숫자, 도표·다이어그램과 리듬 전환으로 메시지를 전달하는 형식",
		bestFor: ["지식 쇼츠", "통계·리포트", "수식·코드 설명", "제품 기능 소개"],
		defaultCharacterMode: "none",
		defaultStack: "reelforge",
		defaultFlowStyle: "viral_shorts_pop",
		subtitleStyle: "shorts_kinetic",
		visualDirectionEn: "Bold editorial motion-graphic visual anchor with crisp geometric hierarchy, high contrast focal object, and clean negative space for kinetic typography",
	},
	{
		id: "live-motion-overlay",
		nameKo: "실사+모션 오버레이형",
		summary: "실사 촬영·실사 AI 컷 위에 로워서드, 콜아웃, 단어별 자막을 얹는 형식",
		bestFor: ["브이로그", "제품 리뷰", "인터뷰·다큐", "브랜드 필름"],
		defaultCharacterMode: "none",
		defaultStack: "hybrid-flow-remotion",
		defaultFlowStyle: "editorial_docu",
		subtitleStyle: "editorial_bar",
		visualDirectionEn: "Refined live-action editorial cinematography on 35mm cinema prime with natural window lighting and clean lower-third negative space for motion overlays",
	},
	{
		id: "illustrated-essay",
		nameKo: "일러스트·에세이형",
		summary: "일관된 화풍의 삽화에 은은한 카메라 움직임과 정갈한 나레이션·자막을 얹는 형식",
		bestFor: ["감성 에세이", "오디오북", "역사·인문 해설", "동화"],
		defaultCharacterMode: "ai-keyframe-i2v",
		defaultStack: "flow-studio",
		defaultFlowStyle: "vintage_analog",
		subtitleStyle: "cinema_clean",
		visualDirectionEn: "Poetic illustrated essay keyframe with cohesive painterly texture, warm atmospheric light, and calm framing suited for gentle parallax and clean subtitles",
	},
];

export const CHARACTER_MODES: readonly CharacterModeSpec[] = [
	{
		id: "mascot-overlay",
		nameKo: "2D PNG 컷아웃 마스코트",
		summary: "Flow --transparent 표정·포즈 3~5장 투명 PNG + 코드 바운스·립싱크",
		pipelineHint: "flow.ts generate --kind image --transparent 로 표정 3~5장 추출 후 코드 합성",
		promptDirectiveEn: "Appealing 2D mascot character illustration with crisp silhouette and uniform lighting, clean framing ready for cutout overlay",
	},
	{
		id: "svg-rig",
		nameKo: "SVG/벡터 파츠 리깅",
		summary: "머리·눈·입·팔 벡터 파츠를 Motion Canvas·Remotion·HTML로 직접 리깅",
		pipelineHint: "외곽선 두께·팔레트를 theme 상수로 통일하고 파츠별 이징 제어",
		promptDirectiveEn: "Flat vector cartoon character with uniform bold dark outlines, clean solid color fills, and crisp geometric shapes",
	},
	{
		id: "ai-keyframe-i2v",
		nameKo: "AI 키프레임 + I2V 멀티씬",
		summary: "Flow character 턴어라운드·포트레이트 잠금 후 story 멀티씬 I2V 렌더",
		pipelineHint: "flow.ts world/character 잠금 → story plan/audit/keyframes/render/assemble",
		promptDirectiveEn: "Consistent theatrical animated character in mid-action pose, clear facial features and repeatable outfit silhouette across scenes",
	},
	{
		id: "hybrid-ai-code",
		nameKo: "하이브리드 AI 비주얼 + 코드 합성",
		summary: "Flow 캐릭터·배경에 Remotion/ReelForge로 가사·도표·자막·박자 싱크 합성",
		pipelineHint: "Flow 에셋 생성(화면 텍스트 금지) → 코드 스택에서 박자·자막·오버레이 합성",
		promptDirectiveEn: "Vibrant AI-crafted character and scenic backdrop with intentional open margin reserved for code-rendered lyrics, diagrams, or captions",
	},
	{
		id: "3d-cg",
		nameKo: "3D 캐릭터 CG",
		summary: "Three.js/R3F 실시간 3D 또는 Blender EEVEE 스타일라이즈드 3D 캐릭터",
		pipelineHint: "저해상도 3프레임 사전 검증 후 프레임 번호 기반 결정적 PNG 시퀀스 렌더",
		promptDirectiveEn: "Stylized toy-like 3D CGI character with soft subsurface shading, smooth matte materials, studio rim lighting, and clean depth separation",
	},
	{
		id: "none",
		nameKo: "캐릭터 없음",
		summary: "타이포·도표·실사·오브젝트·풍경 중심으로 메시지를 직접 전달",
		pipelineHint: "정적 슬라이드 금지 — 씬당 시각 이벤트 1개 이상 유지",
		promptDirectiveEn: "No human or mascot character needed; focus on a single striking hero visual object, geometric composition, and clear hierarchy",
	},
];

export const TECH_STACKS: readonly StackSpec[] = [
	{
		id: "flow-studio",
		nameKo: "Flow 스튜디오 (순수 AI 멀티씬)",
		family: "ai-studio",
		summary: "Google Flow 10종 상업 스타일 + 캐릭터·세계관 시트 + story 멀티씬 합본",
		whenToUse: "캐릭터 연기·감정선·시네마틱 카메라워크가 핵심인 단편·뮤비·광고",
		verifyHint: "flow.ts story audit + story qc 2x2 컨택트 시트 검수",
	},
	{
		id: "reelforge",
		nameKo: "ReelForge (HTML 모션 + TTS)",
		family: "html-motion",
		summary: "브리프·대본 기반 HTML 모션그래픽 + edge-tts + 1fps Strip QC",
		whenToUse: "지식 쇼츠·뉴스 요약·데이터/타이포 나레이션 영상",
		verifyHint: "reelforge.ts lint + reelforge.ts strip-qc 13종 금지 심사",
	},
	{
		id: "hybrid-flow-remotion",
		nameKo: "하이브리드 (Flow + Remotion)",
		family: "hybrid",
		summary: "Flow 캐릭터·배경·투명 컷아웃 + Remotion 박자·가사·도표·자막·템플릿 합성",
		whenToUse: "동요·뮤비 가사 싱크, 마스코트 강의, 실사+자막 오버레이, 시리즈 반복 제작",
		verifyHint: "1fps ffmpeg 스트립 추출 + 시작·중간·끝 3프레임 육안 검수",
	},
	{
		id: "hybrid-flow-reelforge",
		nameKo: "하이브리드 (Flow + ReelForge)",
		family: "hybrid",
		summary: "reelforge.ts images(Flow 어댑터) 삽화 공급 + HTML 모션·TTS·Strip QC",
		whenToUse: "일러스트 에세이·마스코트 브리핑·삽화형 지식 쇼츠",
		verifyHint: "reelforge.ts lint + images PNG 검증 + strip-qc",
	},
	{
		id: "code-python",
		nameKo: "Python (Manim · matplotlib · Pillow · Pyxel)",
		family: "code",
		summary: "칠판 수식 변환, CSV 차트 애니메이션, 페인터리 질감, 픽셀아트, 제너러티브",
		whenToUse: "수학·알고리즘 증명, 데이터 차트, 그림책 질감, 레트로 도트",
		verifyHint: "3프레임 PNG 사전 확인 + ffmpeg -pix_fmt yuv420p",
	},
	{
		id: "code-motion-canvas",
		nameKo: "Motion Canvas (2D 벡터 · 코드 · 다이어그램)",
		family: "code",
		summary: "TypeScript generator 기반 플랫 벡터·외곽선·코드 diff·선 draw-on·타임 이벤트",
		whenToUse: "개발 코드 튜토리얼, 구조도·흐름도, 탄성 이징 만화풍 설명",
		verifyHint: "yield* 누락 점검 + 시작·중간·끝 3프레임 확인",
	},
	{
		id: "code-remotion",
		nameKo: "Remotion (React 템플릿 · 숏폼 자막)",
		family: "code",
		summary: "useCurrentFrame 기반 결정적 React 영상, Whisper 자막, zod 파라미터 대량 렌더",
		whenToUse: "데이터 기반 반복 시리즈, 웹 모션그래픽, 오디오그램, 숏폼 자막",
		verifyHint: "delayRender 폰트 로드 확인 + 1fps 스트립 검수",
	},
	{
		id: "code-threejs",
		nameKo: "Three.js / R3F (실시간 WebGL 3D)",
		family: "code",
		summary: "네온 bloom, 카툰 셀셰이딩, 로우폴리 디오라마, 파티클 셰이더, glTF 제품 뷰",
		whenToUse: "빠른 3D 인트로, 빛/파티클 연출, 웹과 공유하는 3D 에셋 영상",
		verifyHint: "frame/fps 결정적 타임스텝 + 3프레임 PNG 검수",
	},
	{
		id: "code-blender",
		nameKo: "Blender (EEVEE · Cycles · Grease Pencil)",
		family: "code",
		summary: "장난감 스타일라이즈드 CG, 실사 제품 턴테이블, NPR 툰, Geometry Nodes",
		whenToUse: "고품질 3D 마스코트 단편, 실사 빛/재질 제품 광고, 3D 모션그래픽",
		verifyHint: "blender --version API 확인 + 25~50% 해상도 3프레임 사전 렌더",
	},
];

export const PLATFORMS: readonly PlatformSpec[] = [
	{
		id: "youtube",
		nameKo: "유튜브 가로 (16:9)",
		aspect: "16:9",
		width: 1920,
		height: 1080,
		safeZoneKo: "좌우 5% · 상단 5% · 하단 12% 플레이어/CC 자막 회피",
		safeZoneEn: "Keep key subject and text clear of bottom 12% player bar and 5% outer edges",
		maxCharsPerLine: 22,
	},
	{
		id: "shorts",
		nameKo: "유튜브 쇼츠 (9:16)",
		aspect: "9:16",
		width: 1080,
		height: 1920,
		safeZoneKo: "상단 14% · 우측 15%(액션 버튼) · 하단 22%(제목/오디오) 회피",
		safeZoneEn: "Keep focal subject and captions inside vertical 14%-76% and clear of right 15% action buttons",
		maxCharsPerLine: 12,
	},
	{
		id: "reels",
		nameKo: "인스타 릴스 (9:16)",
		aspect: "9:16",
		width: 1080,
		height: 1920,
		safeZoneKo: "상단 14% · 우측 15%(아이콘) · 하단 24%(계정/캡션) 회피",
		safeZoneEn: "Keep focal subject and captions inside vertical 14%-74% and clear of right 15% icons",
		maxCharsPerLine: 12,
	},
	{
		id: "square",
		nameKo: "피드 정방형 (1:1)",
		aspect: "1:1",
		width: 1080,
		height: 1080,
		safeZoneKo: "사방 8% · 하단 14% 자막 영역 확보",
		safeZoneEn: "Keep focal subject centered with 8% outer margin and clean bottom 14% subtitle band",
		maxCharsPerLine: 16,
	},
];

export const FLOW_STYLE_IDS: readonly FlowStyleId[] = [
	"luxury_cf",
	"k_drama_cinema",
	"anime_feature",
	"pixar_3d",
	"webtoon_motion",
	"clay_stopmotion",
	"cyber_neon",
	"vintage_analog",
	"editorial_docu",
	"viral_shorts_pop",
];

export function isDesignFormat(v: string | undefined): v is DesignFormatId {
	return Boolean(v && DESIGN_FORMATS.some(item => item.id === v));
}

export function isCharacterMode(v: string | undefined): v is CharacterModeId {
	return Boolean(v && CHARACTER_MODES.some(item => item.id === v));
}

export function isStack(v: string | undefined): v is StackId {
	return Boolean(v && TECH_STACKS.some(item => item.id === v));
}

export function isPlatform(v: string | undefined): v is PlatformId {
	return Boolean(v && PLATFORMS.some(item => item.id === v));
}

export function isFlowStyle(v: string | undefined): v is FlowStyleId {
	return Boolean(v && FLOW_STYLE_IDS.includes(v as FlowStyleId));
}

export function getFormatSpec(id: DesignFormatId): DesignFormatSpec {
	return DESIGN_FORMATS.find(item => item.id === id)!;
}

export function getCharacterModeSpec(id: CharacterModeId): CharacterModeSpec {
	return CHARACTER_MODES.find(item => item.id === id)!;
}

export function getStackSpec(id: StackId): StackSpec {
	return TECH_STACKS.find(item => item.id === id)!;
}

export function getPlatformSpec(id: PlatformId): PlatformSpec {
	return PLATFORMS.find(item => item.id === id)!;
}

export function catalogSnapshot() {
	return {
		formats: DESIGN_FORMATS,
		characterModes: CHARACTER_MODES,
		stacks: TECH_STACKS,
		platforms: PLATFORMS,
		flowStyles: FLOW_STYLE_IDS,
	};
}
