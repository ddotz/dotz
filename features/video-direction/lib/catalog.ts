import { SFX_PRESETS } from "./audio.ts";
import { FX_PRESETS, FX_TRANSITIONS, isFxPreset, type FxPresetId } from "./fx.ts";

export { isFxPreset, type FxPresetId };

export type MotionPresetId =
	| "snappy_pop"
	| "smooth_editorial"
	| "energetic_shorts"
	| "cinematic_drift"
	| "minimal_clean";

export type AudioPresetId =
	| "podcast_crisp"
	| "shorts_punchy"
	| "cinematic_score"
	| "lofi_essay"
	| "minimal_voice";

export type MotionPresetSpec = {
	id: MotionPresetId;
	nameKo: string;
	summary: string;
	cutCadenceSec: string;
};

export type AudioPresetSpec = {
	id: AudioPresetId;
	nameKo: string;
	summary: string;
	bgmLevelDb: number;
	duckLevelDb: number;
	lufs: number;
	ambience: string | null;
};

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

export type SafeMargins = {
	top: number;
	bottom: number;
	left: number;
	right: number;
};

export type DesignFormatSpec = {
	id: DesignFormatId;
	nameKo: string;
	summary: string;
	bestFor: string[];
	defaultCharacterMode: CharacterModeId;
	defaultStack: StackId;
	defaultFlowStyle: FlowStyleId;
	subtitleStyle: string;
};

export type CharacterModeSpec = {
	id: CharacterModeId;
	nameKo: string;
	summary: string;
	pipelineHint: string;
};

export type SyncPrecision = "frame-exact" | "beat-approx" | "cut-level";
export type TurnaroundSpeed = "fast" | "medium" | "heavy";
export type PreviewStrategy = "flow-lookbook" | "pilot-3frame" | "style-compare";

export type StackSpec = {
	id: StackId;
	nameKo: string;
	family: "ai-studio" | "html-motion" | "hybrid" | "code";
	summary: string;
	whenToUse: string;
	verifyHint: string;
	notFor: readonly string[];
	visualCeiling: string;
	motionProfile: string;
	syncPrecision: SyncPrecision;
	turnaround: TurnaroundSpeed;
	previewStrategy: PreviewStrategy;
	upgradeTo?: StackId;
};

export type PlatformSpec = {
	id: PlatformId;
	nameKo: string;
	aspect: "16:9" | "9:16" | "1:1";
	width: number;
	height: number;
	safeZoneKo: string;
	safeMargins: SafeMargins;
	maxCharsPerLine: number;
};

export const DESIGN_FORMATS: readonly DesignFormatSpec[] = [
	{
		id: "character-story-mv",
		nameKo: "캐릭터 스토리·뮤비형",
		summary: "Flow 이미지·투명 컷아웃·표정 시트를 2.5D 레이어 합성으로 연출하는 서사·뮤비 형식",
		bestFor: ["동요·뮤직비디오", "캐릭터 IP 단편", "스토리 쇼츠"],
		defaultCharacterMode: "hybrid-ai-code",
		defaultStack: "hybrid-flow-remotion",
		defaultFlowStyle: "anime_feature",
		subtitleStyle: "variety_pop",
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
	},
	{
		id: "live-motion-overlay",
		nameKo: "실사+모션 오버레이형",
		summary: "실사 촬영·Flow 배경 레이어 위에 2.5D 모션, 로워서드, 콜아웃, 단어별 자막을 얹는 형식",
		bestFor: ["브이로그", "제품 리뷰", "인터뷰·다큐", "브랜드 필름"],
		defaultCharacterMode: "none",
		defaultStack: "hybrid-flow-remotion",
		defaultFlowStyle: "editorial_docu",
		subtitleStyle: "editorial_bar",
	},
	{
		id: "illustrated-essay",
		nameKo: "일러스트·에세이형",
		summary: "일관된 화풍의 Flow 레이어 삽화에 2.5D 패럴랙스 카메라와 정갈한 나레이션·자막을 얹는 형식",
		bestFor: ["감성 에세이", "오디오북", "역사·인문 해설", "동화"],
		defaultCharacterMode: "hybrid-ai-code",
		defaultStack: "hybrid-flow-remotion",
		defaultFlowStyle: "vintage_analog",
		subtitleStyle: "cinema_clean",
	},
];

export const CHARACTER_MODES: readonly CharacterModeSpec[] = [
	{
		id: "mascot-overlay",
		nameKo: "2D PNG 컷아웃 마스코트",
		summary: "Flow --transparent 표정·포즈 3~5장 투명 PNG + 코드 바운스·립싱크",
		pipelineHint: "flow.ts generate --kind image --transparent 로 표정 3~5장 추출 후 코드 합성",
	},
	{
		id: "svg-rig",
		nameKo: "SVG/벡터 파츠 리깅",
		summary: "머리·눈·입·팔 벡터 파츠를 Motion Canvas·Remotion·HTML로 직접 리깅",
		pipelineHint: "외곽선 두께·팔레트를 theme 상수로 통일하고 파츠별 이징 제어",
	},
	{
		id: "ai-keyframe-i2v",
		nameKo: "AI 키프레임 + I2V 멀티씬",
		summary: "Flow character 턴어라운드·포트레이트 잠금 후 story 멀티씬 I2V 렌더",
		pipelineHint: "flow.ts world/character 잠금 → story plan/audit/keyframes/render/assemble",
	},
	{
		id: "hybrid-ai-code",
		nameKo: "하이브리드 AI 비주얼 + 코드 합성",
		summary: "Flow 캐릭터·배경에 Remotion/ReelForge로 가사·도표·자막·박자 싱크 합성",
		pipelineHint: "Flow 에셋 생성(화면 텍스트 금지) → 코드 스택에서 박자·자막·오버레이 합성",
	},
	{
		id: "3d-cg",
		nameKo: "3D 캐릭터 CG",
		summary: "Three.js/R3F 실시간 3D 또는 Blender EEVEE 스타일라이즈드 3D 캐릭터",
		pipelineHint: "저해상도 3프레임 사전 검증 후 프레임 번호 기반 결정적 PNG 시퀀스 렌더",
	},
	{
		id: "none",
		nameKo: "캐릭터 없음",
		summary: "타이포·도표·실사·오브젝트·풍경 중심으로 메시지를 직접 전달",
		pipelineHint: "정적 슬라이드 금지 — 씬당 시각 이벤트 1개 이상 유지",
	},
];

export const TECH_STACKS: readonly StackSpec[] = [
	{
		id: "flow-studio",
		nameKo: "Flow 스튜디오 (선택형 히어로·B-roll 영상 컷)",
		family: "ai-studio",
		summary: "Google Flow Veo/Omni 생성 영상 — 기본은 이미지·레이어 에셋 팩토리로 쓰고, 영상 생성은 선택적 히어로·B-roll 컷에만 제한 사용",
		whenToUse: "2.5D 합성만으로 표현하기 어려운 짧은 3~6초 히어로 연기·특수 물리 B-roll 컷 보강",
		verifyHint: "flow.ts story audit + video.ts qc 컨택트 시트 검수 (확률적 모션·타이밍·표정 드리프트 확인)",
		notFor: [
			"기본 전체 본편 제작(확률적 모션·타이밍·표정 드리프트 위험 → hybrid-flow-remotion 2.5D 기본 사용)",
			"화면 한글 타이포·가사 직접 렌더",
			"프레임 단위 박자·립싱크 정밀 제어",
		],
		visualCeiling: "단발 시네마틱 히어로·B-roll 컷(확률적 변동 존재)",
		motionProfile: "짧은 생성형 I2V/FLF2V 히어로 컷(전체 타임라인 기본 스택 아님)",
		syncPrecision: "cut-level",
		turnaround: "medium",
		previewStrategy: "flow-lookbook",
		upgradeTo: "hybrid-flow-remotion",
	},
	{
		id: "reelforge",
		nameKo: "ReelForge (HTML 모션 + TTS)",
		family: "html-motion",
		summary: "브리프·대본 기반 HTML 모션그래픽 + edge-tts + 1fps Strip QC",
		whenToUse: "지식 쇼츠·뉴스 요약·데이터/타이포 나레이션 영상",
		verifyHint: "reelforge.ts lint + reelforge.ts strip-qc + video.ts qc",
		notFor: ["실사 인물 연기·고화질 캐릭터 표정", "3D 라이팅·물리 시뮬레이션", "시네마틱 필름 룩"],
		visualCeiling: "에디토리얼 HTML 모션그래픽·지식/뉴스 쇼츠급",
		motionProfile: "카드 슬라이드·키네틱 타이포·TTS 연동 컷 전환",
		syncPrecision: "beat-approx",
		turnaround: "fast",
		previewStrategy: "style-compare",
		upgradeTo: "hybrid-flow-reelforge",
	},
	{
		id: "hybrid-flow-remotion",
		nameKo: "Flow 에셋 + 2.5D 합성 엔진 (기본 · Remotion 호환)",
		family: "hybrid",
		summary: "Flow 배경·--transparent 컷아웃·layers 분리·표정 시트 + 내장 2.5D 엔진(video.ts compose) / Remotion 결정론 합성",
		whenToUse: "캐릭터 스토리·뮤비, 마스코트 호스트 강의, 일러스트 에세이, 실사+자막 오버레이 1순위 기본 스택",
		verifyHint: "video.ts compose lint/render + video.ts qc 컨택트 시트·세이프존·-14 LUFS 실측 검수",
		notFor: ["실시간 360도 3D 턴테이블·물리 렌더", "초단기 단발 텍스트 쇼츠(reelforge 권장)"],
		visualCeiling: "Flow 화풍·캐릭터 일관성 100% + 결정론 2.5D 패럴랙스·표정 리깅·방송급 한글 자막",
		motionProfile: "Z-depth 다중 평면 패럴랙스·비트 카메라 펀치·눈깜빡임/립싱크 리깅·접지 림라이트",
		syncPrecision: "frame-exact",
		turnaround: "medium",
		previewStrategy: "flow-lookbook",
	},
	{
		id: "hybrid-flow-reelforge",
		nameKo: "하이브리드 (Flow + ReelForge)",
		family: "hybrid",
		summary: "reelforge.ts images(Flow 어댑터) 삽화 공급 + HTML 모션·TTS·Strip QC",
		whenToUse: "일러스트 에세이·마스코트 브리핑·삽화형 지식 쇼츠",
		verifyHint: "reelforge.ts lint + images PNG 검증 + video.ts qc",
		notFor: ["복잡한 다중 캐릭터 연기 I2V", "프레임 정밀 립싱크·박자 뮤비", "실시간 3D 씬"],
		visualCeiling: "고품질 AI 삽화·캐릭터 + 정돈된 HTML 모션·TTS 내레이션",
		motionProfile: "삽화 켄번즈·패럴랙스 + HTML 텍스트·자막 리듬 전개",
		syncPrecision: "beat-approx",
		turnaround: "fast",
		previewStrategy: "flow-lookbook",
		upgradeTo: "hybrid-flow-remotion",
	},
	{
		id: "code-python",
		nameKo: "Python (Manim · matplotlib · Pillow · Pyxel)",
		family: "code",
		summary: "칠판 수식 변환, CSV 차트 애니메이션, 페인터리 질감, 픽셀아트, 제너러티브",
		whenToUse: "수학·알고리즘 증명, 데이터 차트, 그림책 질감, 레트로 도트",
		verifyHint: "3프레임 PNG 사전 확인 + video.ts qc (yuv420p/블랙/프리즈 검증)",
		notFor: ["실사 인물·고화질 애니 캐릭터 연기", "복잡한 3D PBR 라이팅", "빠른 시네마틱 컷 편집"],
		visualCeiling: "수식 증명·정밀 데이터 차트·페인터리/픽셀 아트 특화",
		motionProfile: "수식 변형·데이터 보간·결정적 수학 곡선 모션",
		syncPrecision: "frame-exact",
		turnaround: "medium",
		previewStrategy: "pilot-3frame",
		upgradeTo: "code-motion-canvas",
	},
	{
		id: "code-motion-canvas",
		nameKo: "Motion Canvas (2D 벡터 · 코드 · 다이어그램)",
		family: "code",
		summary: "TypeScript generator 기반 플랫 벡터·외곽선·코드 diff·선 draw-on·타임 이벤트",
		whenToUse: "개발 코드 튜토리얼, 구조도·흐름도, 탄성 이징 만화풍 설명",
		verifyHint: "yield* 누락 점검 + 3프레임 사전 확인 + video.ts qc",
		notFor: ["실사 영상·AI 일러스트 화풍", "3D 볼륨·재질 라이팅", "자연스러운 캐릭터 표정 연기"],
		visualCeiling: "프리미엄 2D 벡터 다이어그램·코드 diff·만화풍 UI 설명",
		motionProfile: "제너레이터 기반 탄성 이징·선 draw-on·정밀 시간축 이벤트",
		syncPrecision: "frame-exact",
		turnaround: "medium",
		previewStrategy: "pilot-3frame",
		upgradeTo: "code-remotion",
	},
	{
		id: "code-remotion",
		nameKo: "Remotion (React 템플릿 · 플랫 2D 상용 엔진)",
		family: "code",
		summary: "useCurrentFrame 기반 결정적 React 영상, 플랫 2D 상용 엔진(flat2d), Whisper 자막, zod 대량 렌더",
		whenToUse: "데이터 기반 반복 시리즈, 웹 모션그래픽, 오디오그램, 숏폼 자막",
		verifyHint: "delayRender 폰트 로드 확인 + video.ts qc",
		notFor: ["순수 AI 캐릭터 연기·시네마틱 실사 생성", "복잡한 3D PBR 셰이딩"],
		visualCeiling: "방송·SNS 템플릿급 React UI·단어별 자막·데이터 시리즈",
		motionProfile: "useCurrentFrame 기반 스프링·키프레임 결정적 모션",
		syncPrecision: "frame-exact",
		turnaround: "fast",
		previewStrategy: "pilot-3frame",
		upgradeTo: "hybrid-flow-remotion",
	},
	{
		id: "code-threejs",
		nameKo: "Three.js / R3F (실시간 WebGL 3D)",
		family: "code",
		summary: "네온 bloom, 카툰 셀셰이딩, 로우폴리 디오라마, 파티클 셰이더, glTF 제품 뷰",
		whenToUse: "빠른 3D 인트로, 빛/파티클 연출, 웹과 공유하는 3D 에셋 영상",
		verifyHint: "frame/fps 결정적 타임스텝 + 3프레임 PNG 사전 확인 + video.ts qc",
		notFor: ["실사 인물 연기·표정 서사", "오프라인 레이트레이싱 포토리얼 광고", "긴 나레이션 자막 중심 에세이"],
		visualCeiling: "실시간 WebGL 네온·셀셰이딩·로우폴리 디오라마·파티클 3D",
		motionProfile: "360도 카메라 궤도·셰이더 파티클·결정적 타임스텝 3D 모션",
		syncPrecision: "frame-exact",
		turnaround: "medium",
		previewStrategy: "pilot-3frame",
		upgradeTo: "code-blender",
	},
	{
		id: "code-blender",
		nameKo: "Blender (외부 GLB/CAD · 2.5D 카메라 투영 전용)",
		family: "code",
		summary: "Image-to-3D GLB·외부 CAD/리그 임포트 조명·카메라 및 Flow 레이어 2.5D 투영 전용(빈 씬 bpy 프리미티브 모델링 금지)",
		whenToUse: "승인된 GLB/FBX/USD·CAD 제품 메쉬 턴테이블 또는 Flow 레이어 2.5D 카메라 투영이 명시된 3D 샷",
		verifyHint: "VD-BLENDER-001 에셋 소스 통과 + blender --version API 확인 + 3프레임 사전 렌더 + video.ts qc",
		notFor: [
			"빈 씬에서 bpy 프리미티브(구·큐브·메타볼)로 캐릭터·배경 직접 모델링(금지)",
			"일반 캐릭터 스토리·에세이·쇼츠 기본 제작(hybrid-flow-remotion 2.5D 사용)",
		],
		visualCeiling: "외부 GLB/CAD 기반 실사 PBR 턴테이블·2.5D 카메라 투영 시네마틱",
		motionProfile: "임포트 에셋 카메라 워크·3점 조명·2.5D 프로젝션 패럴랙스",
		syncPrecision: "frame-exact",
		turnaround: "heavy",
		previewStrategy: "pilot-3frame",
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
		safeMargins: { top: 0.05, bottom: 0.12, left: 0.05, right: 0.05 },
		maxCharsPerLine: 22,
	},
	{
		id: "shorts",
		nameKo: "유튜브 쇼츠 (9:16)",
		aspect: "9:16",
		width: 1080,
		height: 1920,
		safeZoneKo: "상단 14% · 좌측 6% · 우측 15%(액션 버튼) · 하단 22%(제목/오디오) 회피",
		safeMargins: { top: 0.14, bottom: 0.22, left: 0.06, right: 0.15 },
		maxCharsPerLine: 12,
	},
	{
		id: "reels",
		nameKo: "인스타 릴스 (9:16)",
		aspect: "9:16",
		width: 1080,
		height: 1920,
		safeZoneKo: "상단 14% · 좌측 6% · 우측 15%(아이콘) · 하단 24%(계정/캡션) 회피",
		safeMargins: { top: 0.14, bottom: 0.24, left: 0.06, right: 0.15 },
		maxCharsPerLine: 12,
	},
	{
		id: "square",
		nameKo: "피드 정방형 (1:1)",
		aspect: "1:1",
		width: 1080,
		height: 1080,
		safeZoneKo: "사방 8% · 하단 14% 자막 영역 확보",
		safeMargins: { top: 0.08, bottom: 0.14, left: 0.08, right: 0.08 },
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

export const MOTION_PRESETS: readonly MotionPresetSpec[] = [
	{ id: "snappy_pop", nameKo: "스내피 팝", summary: "탄성 오버슈트·빠른 스태거·키네틱 강조", cutCadenceSec: "1.8~2.5s" },
	{ id: "smooth_editorial", nameKo: "스무스 에디토리얼", summary: "부드러운 ease-out·정갈한 카드 슬라이드", cutCadenceSec: "3.0~4.5s" },
	{ id: "energetic_shorts", nameKo: "에너제틱 쇼츠", summary: "비트 정렬 컷·마이크로 줌·임팩트 쉐이크", cutCadenceSec: "1.2~2.0s" },
	{ id: "cinematic_drift", nameKo: "시네마틱 드리프트", summary: "느린 카메라 푸시인·패럴랙스·부드러운 디졸브", cutCadenceSec: "3.5~6.0s" },
	{ id: "minimal_clean", nameKo: "미니멀 클린", summary: "절제된 페이드·미세 트래킹·여백 중심 모션", cutCadenceSec: "3.0~5.0s" },
];

export const AUDIO_PRESETS: readonly AudioPresetSpec[] = [
	{ id: "podcast_crisp", nameKo: "팟캐스트 크리스프", summary: "음성 중심 + 은은한 룸톤·깊은 덕킹", bgmLevelDb: -16, duckLevelDb: -24, lufs: -14, ambience: "room_tone" },
	{ id: "shorts_punchy", nameKo: "쇼츠 펀치", summary: "타이트한 보이스 + SFX 포인트 + 리듬 BGM", bgmLevelDb: -11, duckLevelDb: -19, lufs: -14, ambience: null },
	{ id: "cinematic_score", nameKo: "시네마틱 스코어", summary: "풍성한 BGM·넓은 공간감·임팩트/라이저 전환", bgmLevelDb: -10, duckLevelDb: -18, lufs: -14, ambience: "room_tone" },
	{ id: "lofi_essay", nameKo: "로파이 에세이", summary: "따뜻한 잔잔 BGM + 룸톤 + 절제된 클릭 SFX", bgmLevelDb: -14, duckLevelDb: -21, lufs: -14, ambience: "room_tone" },
	{ id: "minimal_voice", nameKo: "미니멀 보이스", summary: "나레이션 단독 + 룸톤 공백 방지", bgmLevelDb: -18, duckLevelDb: -24, lufs: -14, ambience: "room_tone" },
];

export function isMotionPreset(v: string | undefined): v is MotionPresetId {
	return Boolean(v && MOTION_PRESETS.some(item => item.id === v));
}

export function isAudioPreset(v: string | undefined): v is AudioPresetId {
	return Boolean(v && AUDIO_PRESETS.some(item => item.id === v));
}

export function getMotionPresetSpec(id: MotionPresetId): MotionPresetSpec {
	return MOTION_PRESETS.find(item => item.id === id)!;
}

export function getAudioPresetSpec(id: AudioPresetId): AudioPresetSpec {
	return AUDIO_PRESETS.find(item => item.id === id)!;
}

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

export type CodeStylePresetId = "flat2d-rhythm";

export type CodeStylePresetSpec = {
	id: CodeStylePresetId;
	nameKo: string;
	stack: StackId;
	presets: readonly string[];
	modes: readonly string[];
	summary: string;
};

export const CODE_STYLE_PRESETS: readonly CodeStylePresetSpec[] = [
	{
		id: "flat2d-rhythm",
		nameKo: "플랫 2D 상용 모션 엔진 (설명·스토리·음악 공통)",
		stack: "code-remotion",
		presets: ["flat-cel", "doodle"],
		modes: ["explainer", "story", "music"],
		summary: "flat2d brief(worldStyleLock)·Flow bg/prop/fg/캐릭터 에셋·비슬라이드 에디토리얼 6종·샷 스케일 5종·전환 7종·근경 패럴랙스·7항목 QA 게이트",
	},
];

export function catalogSnapshot() {
	return {
		formats: DESIGN_FORMATS,
		characterModes: CHARACTER_MODES,
		stacks: TECH_STACKS,
		platforms: PLATFORMS,
		flowStyles: FLOW_STYLE_IDS,
		codeStyles: CODE_STYLE_PRESETS,
		motionPresets: MOTION_PRESETS,
		audioPresets: AUDIO_PRESETS,
		fxPresets: FX_PRESETS,
		sfxPresets: SFX_PRESETS,
		transitions: FX_TRANSITIONS,
	};
}
