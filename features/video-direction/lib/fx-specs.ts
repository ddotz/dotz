import { runMediaCommand } from "./store.ts";

export type FxPresetId =
	| "clean_motion"
	| "cinema_warm"
	| "anime_pop"
	| "neon_cyber"
	| "vintage_16mm"
	| "editorial_clean";

export type FxTransitionId =
	| "cut"
	| "fade"
	| "dissolve"
	| "wipeleft"
	| "wiperight"
	| "slideleft"
	| "slideright"
	| "smoothleft"
	| "smoothright"
	| "zoomin"
	| "circleopen"
	| "whip_left"
	| "whip_right"
	| "whip_up"
	| "whip_down"
	| "flash_white"
	| "warm_flash"
	| "dip_black"
	| "zoom_in"
	| "cross_blur";

export type FxKenBurnsMode = "none" | "slow_in" | "slow_out" | "drift_right" | "drift_left" | "breathe";
export type FxLetterboxMode = "none" | "cinema_239" | "wide_200";

export type FxPresetSpec = {
	id: FxPresetId;
	nameKo: string;
	description: string;
	gradeFilters: string[];
	warmHalation?: boolean;
	defaults: { grain: number; vignette: number; bloom: number; chromatic: number };
};

export type FxTransitionSpec = {
	id: FxTransitionId;
	nameKo: string;
	category: "cut" | "dissolve" | "whip" | "flash" | "motion" | "wipe";
	xfadeName: string | null;
	defaultDurationSec: number;
	suggestedSfx: string | null;
	suggestedSfxGainDb: number;
	sfxLeadSec: number;
	description: string;
};

export type ClipProbe = {
	path: string;
	width: number;
	height: number;
	fps: number;
	durationSec: number;
	hasAudio: boolean;
};

export const FX_PRESETS: readonly FxPresetSpec[] = [
	{
		id: "clean_motion",
		nameKo: "클린 모션",
		description: "선명한 대비·미세 샤프닝·깔끔한 모션그래픽 마감",
		gradeFilters: ["eq=contrast=1.04:saturation=1.05:brightness=0.01", "unsharp=5:5:0.4:5:5:0.0"],
		defaults: { grain: 0, vignette: 0.08, bloom: 0, chromatic: 0 },
	},
	{
		id: "cinema_warm",
		nameKo: "시네마 웜",
		description: "따뜻한 하이라이트·틸 섀도우·은은한 필름 그레인·비네팅",
		gradeFilters: [
			"colorbalance=rs=0.04:gs=0.01:bs=-0.04:rm=0.03:gm=0.01:bm=-0.02:rh=0.05:gh=0.02:bh=-0.03",
			"eq=contrast=1.08:saturation=1.06:gamma=0.97",
		],
		warmHalation: true,
		defaults: { grain: 0.22, vignette: 0.35, bloom: 0.18, chromatic: 0 },
	},
	{
		id: "anime_pop",
		nameKo: "애니 팝",
		description: "채도·하이라이트 블룸·선명한 윤곽 강조",
		gradeFilters: ["eq=contrast=1.09:saturation=1.22:brightness=0.015", "unsharp=5:5:0.55:5:5:0.0"],
		defaults: { grain: 0.05, vignette: 0.12, bloom: 0.28, chromatic: 0.08 },
	},
	{
		id: "neon_cyber",
		nameKo: "네온 사이버",
		description: "고대비 시안·마젠타 글로우·색수차·야간 네온 톤",
		gradeFilters: [
			"colorbalance=rs=-0.04:gs=0.01:bs=0.08:rm=0.02:gm=-0.02:bm=0.06:rh=0.08:gh=-0.02:bh=0.05",
			"eq=contrast=1.14:saturation=1.24:brightness=-0.02",
		],
		defaults: { grain: 0.15, vignette: 0.4, bloom: 0.4, chromatic: 0.32 },
	},
	{
		id: "vintage_16mm",
		nameKo: "빈티지 16mm",
		description: "따뜻한 필름 감마·입자 그레인·부드러운 색수차·비네팅",
		gradeFilters: [
			"colorbalance=rs=0.06:gs=0.03:bs=-0.05:rm=0.03:gm=0.02:bm=-0.04:rh=0.07:gh=0.04:bh=-0.05",
			"eq=contrast=0.96:saturation=0.86:brightness=0.02:gamma=1.04",
		],
		warmHalation: true,
		defaults: { grain: 0.45, vignette: 0.48, bloom: 0.22, chromatic: 0.18 },
	},
	{
		id: "editorial_clean",
		nameKo: "에디토리얼 클린",
		description: "절제된 채도·차분한 다큐/매거진 톤·가벼운 비네팅",
		gradeFilters: [
			"colorbalance=rs=-0.01:gs=0.0:bs=0.01:rh=0.01:gh=0.01:bh=0.0",
			"eq=contrast=1.06:saturation=0.94",
			"unsharp=5:5:0.35:5:5:0.0",
		],
		defaults: { grain: 0.1, vignette: 0.18, bloom: 0, chromatic: 0 },
	},
];

export const FX_TRANSITION_SPECS: readonly FxTransitionSpec[] = [
	{ id: "cut", nameKo: "하드 컷", category: "cut", xfadeName: null, defaultDurationSec: 0, suggestedSfx: null, suggestedSfxGainDb: -12, sfxLeadSec: 0, description: "시각적 뭉개짐 없는 깔끔한 하드컷(+선택적 J/L-cut 오디오 오버랩)" },
	{ id: "fade", nameKo: "크로스 페이드", category: "dissolve", xfadeName: "fade", defaultDurationSec: 0.35, suggestedSfx: "soft_swoosh", suggestedSfxGainDb: -13, sfxLeadSec: 0.04, description: "부드러운 선형 크로스페이드" },
	{ id: "dissolve", nameKo: "디졸브", category: "dissolve", xfadeName: "dissolve", defaultDurationSec: 0.42, suggestedSfx: "soft_swoosh", suggestedSfxGainDb: -14, sfxLeadSec: 0.05, description: "시간 경과·감정 연결용 유기적 디졸브" },
	{ id: "wipeleft", nameKo: "와이프 좌", category: "wipe", xfadeName: "wipeleft", defaultDurationSec: 0.32, suggestedSfx: "soft_swoosh", suggestedSfxGainDb: -11, sfxLeadSec: 0.03, description: "오른쪽에서 왼쪽으로 스치는 와이프" },
	{ id: "wiperight", nameKo: "와이프 우", category: "wipe", xfadeName: "wiperight", defaultDurationSec: 0.32, suggestedSfx: "soft_swoosh", suggestedSfxGainDb: -11, sfxLeadSec: 0.03, description: "왼쪽에서 오른쪽으로 스치는 와이프" },
	{ id: "slideleft", nameKo: "슬라이드 좌", category: "wipe", xfadeName: "slideleft", defaultDurationSec: 0.3, suggestedSfx: "soft_swoosh", suggestedSfxGainDb: -11, sfxLeadSec: 0.03, description: "왼쪽 방향 슬라이드 전환" },
	{ id: "slideright", nameKo: "슬라이드 우", category: "wipe", xfadeName: "slideright", defaultDurationSec: 0.3, suggestedSfx: "soft_swoosh", suggestedSfxGainDb: -11, sfxLeadSec: 0.03, description: "오른쪽 방향 슬라이드 전환" },
	{ id: "smoothleft", nameKo: "스무스 좌", category: "wipe", xfadeName: "smoothleft", defaultDurationSec: 0.32, suggestedSfx: "soft_swoosh", suggestedSfxGainDb: -11, sfxLeadSec: 0.03, description: "부드러운 경계의 왼쪽 전환" },
	{ id: "smoothright", nameKo: "스무스 우", category: "wipe", xfadeName: "smoothright", defaultDurationSec: 0.32, suggestedSfx: "soft_swoosh", suggestedSfxGainDb: -11, sfxLeadSec: 0.03, description: "부드러운 경계의 오른쪽 전환" },
	{ id: "zoomin", nameKo: "줌 인", category: "motion", xfadeName: "zoomin", defaultDurationSec: 0.32, suggestedSfx: "whip_whoosh", suggestedSfxGainDb: -10, sfxLeadSec: 0.04, description: "피사체 중심으로 파고드는 줌 전환" },
	{ id: "circleopen", nameKo: "서클 오픈", category: "wipe", xfadeName: "circleopen", defaultDurationSec: 0.4, suggestedSfx: "soft_swoosh", suggestedSfxGainDb: -12, sfxLeadSec: 0.04, description: "원형 아이리스가 열리는 전환" },
	{ id: "whip_left", nameKo: "휩 팬 좌", category: "whip", xfadeName: "smoothleft", defaultDurationSec: 0.24, suggestedSfx: "whip_whoosh", suggestedSfxGainDb: -9, sfxLeadSec: 0.04, description: "방향성 수평 모션블러 펄스를 결합한 카메라 휩팬 좌 전환" },
	{ id: "whip_right", nameKo: "휩 팬 우", category: "whip", xfadeName: "smoothright", defaultDurationSec: 0.24, suggestedSfx: "whip_whoosh", suggestedSfxGainDb: -9, sfxLeadSec: 0.04, description: "방향성 수평 모션블러 펄스를 결합한 카메라 휩팬 우 전환" },
	{ id: "whip_up", nameKo: "휩 틸트 상", category: "whip", xfadeName: "smoothup", defaultDurationSec: 0.24, suggestedSfx: "whip_whoosh", suggestedSfxGainDb: -9, sfxLeadSec: 0.04, description: "방향성 수직 모션블러 펄스를 결합한 카메라 휩틸트 상 전환" },
	{ id: "whip_down", nameKo: "휩 틸트 하", category: "whip", xfadeName: "smoothdown", defaultDurationSec: 0.24, suggestedSfx: "whip_whoosh", suggestedSfxGainDb: -9, sfxLeadSec: 0.04, description: "방향성 수직 모션블러 펄스를 결합한 카메라 휩틸트 하 전환" },
	{ id: "flash_white", nameKo: "화이트 플래시", category: "flash", xfadeName: "fadewhite", defaultDurationSec: 0.28, suggestedSfx: "warm_pad_swell", suggestedSfxGainDb: -11, sfxLeadSec: 0.1, description: "고에너지·기억 전환용 화이트 플래시" },
	{ id: "warm_flash", nameKo: "웜 필름 플래시", category: "flash", xfadeName: "fadewhite", defaultDurationSec: 0.34, suggestedSfx: "warm_pad_swell", suggestedSfxGainDb: -11, sfxLeadSec: 0.12, description: "따뜻한 필름 번 앰버 톤을 얹은 시네마틱 플래시 전환" },
	{ id: "dip_black", nameKo: "딥 투 블랙", category: "flash", xfadeName: "fadeblack", defaultDurationSec: 0.5, suggestedSfx: "warm_pad_swell", suggestedSfxGainDb: -13, sfxLeadSec: 0.14, description: "챕터·시간 구분용 딥 투 블랙" },
	{ id: "zoom_in", nameKo: "시네마 줌 인", category: "motion", xfadeName: "zoomin", defaultDurationSec: 0.3, suggestedSfx: "whip_whoosh", suggestedSfxGainDb: -10, sfxLeadSec: 0.04, description: "에너지 상승·디테일 진입용 줌 인 전환" },
	{ id: "cross_blur", nameKo: "크로스 블러", category: "dissolve", xfadeName: "dissolve", defaultDurationSec: 0.4, suggestedSfx: "soft_swoosh", suggestedSfxGainDb: -12, sfxLeadSec: 0.05, description: "초점 아웃-인 블러 펄스가 결합된 시네마틱 디졸브" },
];

export const FX_TRANSITIONS: readonly FxTransitionId[] = FX_TRANSITION_SPECS.map(s => s.id);
export const FX_KEN_BURNS_MODES: readonly FxKenBurnsMode[] = ["none", "slow_in", "slow_out", "drift_right", "drift_left", "breathe"];
export const FX_LETTERBOX_MODES: readonly FxLetterboxMode[] = ["none", "cinema_239", "wide_200"];

export function isFxPreset(v: string | undefined): v is FxPresetId {
	return Boolean(v && FX_PRESETS.some(p => p.id === v));
}

export function isFxTransition(v: string | undefined): v is FxTransitionId {
	return Boolean(v && FX_TRANSITIONS.includes(v as FxTransitionId));
}

export function isFxKenBurnsMode(v: string | undefined): v is FxKenBurnsMode {
	return Boolean(v && FX_KEN_BURNS_MODES.includes(v as FxKenBurnsMode));
}

export function isFxLetterboxMode(v: string | undefined): v is FxLetterboxMode {
	return Boolean(v && FX_LETTERBOX_MODES.includes(v as FxLetterboxMode));
}

export function getFxTransitionSpec(id: FxTransitionId): FxTransitionSpec {
	return FX_TRANSITION_SPECS.find(s => s.id === id)!;
}

export function getFxPresetSpec(id: FxPresetId): FxPresetSpec {
	return FX_PRESETS.find(p => p.id === id)!;
}

export function round3(n: number): number {
	return Math.round(n * 1000) / 1000;
}

function parseFpsFraction(raw: unknown): number {
	if (typeof raw !== "string" || !raw.includes("/")) return Number(raw) || 30;
	const [nStr, dStr] = raw.split("/");
	const n = Number(nStr);
	const d = Number(dStr);
	if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0) return 30;
	const fps = n / d;
	return fps > 0 && fps <= 240 ? Number(fps.toFixed(3)) : 30;
}

export async function probeClip(filePath: string): Promise<ClipProbe> {
	const res = await runMediaCommand(
		["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
		{ timeoutMs: 25_000 },
	);
	if (res.exitCode !== 0) {
		throw new Error(`ffprobe 실패(${filePath}): ${res.stderr.trim() || `exit ${res.exitCode}`}`);
	}
	const parsed = JSON.parse(res.stdout) as { streams?: Record<string, unknown>[]; format?: Record<string, unknown> };
	const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
	const video = streams.find(s => s.codec_type === "video" && !(s.disposition as Record<string, unknown> | undefined)?.attached_pic);
	if (!video) throw new Error(`비디오 스트림을 찾을 수 없어요: ${filePath}`);
	const audio = streams.find(s => s.codec_type === "audio");
	const fmtDur = Number(parsed.format?.duration ?? 0);
	const vDur = Number(video.duration ?? 0);
	const durationSec = Number((Number.isFinite(vDur) && vDur > 0 ? vDur : fmtDur).toFixed(3));
	const width = Math.max(2, Math.floor(Number(video.width ?? 0) / 2) * 2);
	const height = Math.max(2, Math.floor(Number(video.height ?? 0) / 2) * 2);
	return {
		path: filePath,
		width,
		height,
		fps: parseFpsFraction(video.avg_frame_rate ?? video.r_frame_rate),
		durationSec: Math.max(0.05, durationSec),
		hasAudio: Boolean(audio),
	};
}

export function assertUnitRange(val: number | undefined, name: string): number | undefined {
	if (val === undefined) return undefined;
	if (!Number.isFinite(val) || val < 0 || val > 1) {
		throw new Error(`유효하지 않은 --${name} 값이에요: ${val} (0..1)`);
	}
	return val;
}

export function escapeFilterPath(p: string): string {
	return p.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}
