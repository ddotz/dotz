import { buildSpriteActionRhythmBlock } from "./flat2d-sprite-rhythm-template.ts";

export type Flat2dPreset = "flat-cel" | "doodle";
export type Flat2dMode = "explainer" | "story" | "music";

export function buildFlat2dTypesTs(): string {
	return `export type ColorToken = "bg" | "bgAlt" | "surface" | "ink" | "primary" | "accent" | "highlight" | "muted";
export type PaletteDef = { id: string; label: string; colors: Record<ColorToken, string> };
import { buildSpriteActionRhythmBlock } from "./flat2d-sprite-rhythm-template.ts";

export type Flat2dPreset = "flat-cel" | "doodle";
export type Flat2dMode = "explainer" | "story" | "music";
export type StageVariant = "color-block" | "split-panel" | "editorial-grid" | "parallax-sky" | "stripes" | "checkerboard" | "parallax-city";
export type CharacterPlacement = "center" | "host-left" | "host-right" | "none";
export type CharacterMode = "normal" | "silhouette" | "colorswap";
export type CharacterRenderer = "svg-rig" | "sprite-sheet";
export type CueKind = "pop" | "reveal" | "callout" | "flip" | "tilt";
export type MouthShape = "X" | "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H";
export type SpritePlayMode = "loop" | "pingpong" | "onset-step" | "kick-snare" | "vocal";
export type SpriteActionTrigger = "beat" | "kick" | "snare" | "onset" | "cue" | "vocal";
export type SpriteAlternatingPair = { anticipation?: number; hit: number; rebound?: number };
export type SpriteActionClip = {
	name: string; frames: number[]; playMode: SpritePlayMode; trigger?: SpriteActionTrigger;
	stepFps?: number; beatsPerCycle?: number; holdSec?: number; anticipationSec?: number;
	reboundSec?: number; readyFrame?: number; accentFrames?: number[];
	alternatingPairs?: SpriteAlternatingPair[]; description?: string;
};
export type SceneCue = { atSec: number; kind: CueKind; label?: string; action?: string };
export type SceneCallout = { stat?: string; statUnit?: string; statValue?: number; badge?: string; bullets?: string[] };
export type StoryboardScene = {
	id: string; label: string; mode: Flat2dMode; startSec: number; endSec: number;
	paletteIndex: number; flipPalette?: boolean; stageVariant: StageVariant;
	headline: string; subline?: string; narration?: string; callout?: SceneCallout;
	characterPlacement: CharacterPlacement; characterMode?: CharacterMode;
	characterAction?: string; characterPlayMode?: SpritePlayMode;
	characterBeatsPerCycle?: number; characterFlipX?: boolean;
	cloneStack?: 1 | 2 | 4; cameraFocus?: { x: number; y: number; zoom: number }; cues: SceneCue[];
};
export type StoryboardDoc = {
	version: 1; title: string; preset: Flat2dPreset; mode: Flat2dMode;
	platform: "youtube" | "shorts" | "reels" | "square"; width: number; height: number;
	fps: number; durationSec: number; audioFile?: string; characterRenderer: CharacterRenderer;
	spriteManifestFile?: string; scenes: StoryboardScene[];
};
export type RhythmSection = {
	id: string; label: "intro" | "verse" | "pre" | "drop" | "bridge" | "outro";
	startSec: number; endSec: number; startFrame: number; endFrame: number;
	energy: number; paletteIndex: number;
};
export type LipSyncCue = { startSec: number; endSec: number; startFrame: number; endFrame: number; mouth: MouthShape };
export type SpeechSegment = { startSec: number; endSec: number; startFrame?: number; endFrame?: number };
export type RhythmSyncData = {
	version: 1; backend: "builtin-dsp" | "demucs-librosa"; audioKind?: "music" | "speech" | "hybrid";
	fps: number; durationSec: number;
	totalFrames: number; bpm: number | null; beatsSec: number[]; beatFrames: number[];
	downbeatsSec: number[]; downbeatFrames: number[]; kickOnsetsSec: number[]; kickOnsetFrames: number[];
	snareOnsetsSec: number[]; snareOnsetFrames: number[]; sections: RhythmSection[];
	vocalEnvelope: number[]; lipSyncCues: LipSyncCue[];
	emphasisCuesSec?: number[]; emphasisCuesFrames?: number[]; speechSegments?: SpeechSegment[];
};
export type SpriteManifest = {
	version: 1 | 2; frameWidth: number; frameHeight: number; frameCount: number;
	cols: number; rows: number; anchor: { x: number; y: number }; padBottom: number; spriteSheet: string;
	defaultAction?: string; anchorMode?: "foot-band" | "bbox-center";
	scaleLock?: { referenceMedianHeightPx: number; frameWidth: number; frameHeight: number; padBottom: number; padTop: number; padX: number };
	actions?: Record<string, SpriteActionClip>;
};
export type ResolvedSpriteFrame = {
	frameIndex: number; actionName: string;
	phase: "ready" | "anticipation" | "hit" | "rebound" | "accent" | "loop";
	hitPulse: number;
};
`;
}

export function buildFlat2dTokensTs(preset: Flat2dPreset): string {
	const cel = `[
	{ id: "cream-cobalt", label: "Warm Cream + Cobalt + Vermilion", colors: { bg: "#F6EFE2", bgAlt: "#EAE0CE", surface: "#FFF9F0", ink: "#1E1D24", primary: "#2051B5", accent: "#E34A2D", highlight: "#F4B93B", muted: "#6B6770" } },
	{ id: "mint-navy", label: "Mint Paper + Deep Navy + Tangerine", colors: { bg: "#E6F0E8", bgAlt: "#D4E5D8", surface: "#F5FAF6", ink: "#162032", primary: "#1C355E", accent: "#F0642A", highlight: "#FFD15C", muted: "#4F646B" } },
	{ id: "amber-teal", label: "Sunlit Sand + Forest Teal + Berry", colors: { bg: "#F9E7C4", bgAlt: "#F1D49E", surface: "#FFF6E6", ink: "#1F1926", primary: "#166E68", accent: "#C93B62", highlight: "#2A4DB8", muted: "#6D5B4B" } },
	{ id: "night-pop", label: "Charcoal Stage + Electric Lime + Coral", colors: { bg: "#1D1F29", bgAlt: "#282B3A", surface: "#2F3344", ink: "#F6F1E5", primary: "#B8E846", accent: "#FF5E57", highlight: "#4CC9F0", muted: "#9AA1B5" } },
]`;
	const doodle = `[
	{ id: "notebook-ink", label: "Sketch Cream + Marker Blue + Red Pen", colors: { bg: "#FBF7EC", bgAlt: "#F0E8D4", surface: "#FFFFFF", ink: "#23222A", primary: "#2F66D0", accent: "#DF473C", highlight: "#F6C945", muted: "#706A5E" } },
	{ id: "chalk-mint", label: "Kraft Paper + Ink Green + Highlighter", colors: { bg: "#EFE7D6", bgAlt: "#E1D6C0", surface: "#F9F4EA", ink: "#1E2220", primary: "#2D7A5C", accent: "#E86F2D", highlight: "#F2D45A", muted: "#6B6559" } },
	{ id: "grid-violet", label: "Warm Grid + Royal Ink + Coral Marker", colors: { bg: "#F4F1EA", bgAlt: "#E6E1D5", surface: "#FCFBF7", ink: "#211E2D", primary: "#5B43B8", accent: "#EB5769", highlight: "#36B39A", muted: "#6E6877" } },
	{ id: "chalkboard-pop", label: "Slate Board + Warm Chalk + Amber", colors: { bg: "#243038", bgAlt: "#2E3D47", surface: "#354652", ink: "#F7F3E8", primary: "#7CE0C3", accent: "#FF7B54", highlight: "#FFD166", muted: "#A3B1B9" } },
]`;
	return `import type { ColorToken, PaletteDef } from "./types";

export const ENGINE_PRESET = ${JSON.stringify(preset)} as const;
export const PALETTES: readonly PaletteDef[] = ${preset === "doodle" ? doodle : cel};
export const STROKE_WIDTH = ${preset === "doodle" ? 5 : 4};
export const SHADOW_OFFSET = ${preset === "doodle" ? 8 : 10};
export const OVERLAY_WHITE = "#FFFFFF";

export function getPalette(index: number): PaletteDef {
	return PALETTES[Math.abs(Math.floor(index)) % PALETTES.length]!;
}

export function resolveScenePalette(palette: PaletteDef, opts: { flip?: boolean; silhouette?: boolean } = {}): Record<ColorToken, string> {
	const c = palette.colors;
	if (opts.silhouette) return { bg: c.accent, bgAlt: c.primary, surface: c.highlight, ink: c.ink, primary: c.ink, accent: c.ink, highlight: c.bg, muted: c.ink };
	if (opts.flip) return { bg: c.primary, bgAlt: c.ink, surface: c.bg, ink: c.bg, primary: c.highlight, accent: c.accent, highlight: c.ink, muted: c.bgAlt };
	return { ...c };
}
`;
}

export function buildFlat2dRhythmTs(): string {
	return `import type { MouthShape, ResolvedSpriteFrame, RhythmSyncData, SceneCue, SpriteActionClip, SpriteManifest, StoryboardScene } from "./types";

export function stepFrame(frame: number, fps: number, stepFps = 12): number {
	return fps <= 0 ? 0 : Math.floor((Math.max(0, frame) * stepFps) / fps);
}

export function bpmLoopIndex(frame: number, fps: number, bpm: number | null | undefined, beatsPerCycle: number, frameCount: number): number {
	if (frameCount <= 1) return 0;
	if (!bpm || bpm <= 0 || beatsPerCycle <= 0 || fps <= 0) return stepFrame(frame, fps, 12) % frameCount;
	const beatPos = ((Math.max(0, frame) / fps) * bpm) / 60;
	const phase = ((beatPos % beatsPerCycle) + beatsPerCycle) % beatsPerCycle;
	return Math.floor((phase / beatsPerCycle) * frameCount + 1e-9) % frameCount;
}

export function onsetDecayPulse(frame: number, fps: number, onsetsSec: readonly number[], attackSec = 0.025, decayTauSec = 0.14): number {
	if (fps <= 0 || onsetsSec.length === 0) return 0;
	const now = Math.max(0, frame) / fps;
	let maxPulse = 0;
	for (let i = 0; i < onsetsSec.length; i++) {
		const dt = now - onsetsSec[i]!;
		if (dt < 0 || dt > attackSec + decayTauSec * 6) continue;
		const p = dt <= attackSec ? dt / Math.max(0.001, attackSec) : Math.exp(-(dt - attackSec) / Math.max(0.01, decayTauSec));
		if (p > maxPulse) maxPulse = p;
	}
	return Math.max(0, Math.min(1, maxPulse));
}

export function unifiedAccentPulse(frame: number, fps: number, sync: RhythmSyncData | null | undefined, sceneCues: readonly SceneCue[] = [], sceneStartSec = 0): number {
	const cuePulse = onsetDecayPulse(frame, fps, sceneCues.map(c => sceneStartSec + c.atSec), 0.03, 0.18);
	if (!sync) return cuePulse;
	const musicPulse = onsetDecayPulse(frame, fps, sync.kickOnsetsSec, 0.025, 0.14);
	const speechPulse = sync.emphasisCuesSec ? onsetDecayPulse(frame, fps, sync.emphasisCuesSec, 0.03, 0.16) : 0;
	return Math.max(musicPulse, speechPulse, cuePulse);
}

export function squashStretchTransform(pulse: number): { scaleX: number; scaleY: number } {
	const p = Math.max(0, Math.min(1, pulse));
	return { scaleX: 1 + p * 0.14, scaleY: 1 - p * 0.12 };
}

export function springOvershoot(progress: number, overshoot = 1.45): number {
	const t = Math.max(0, Math.min(1, progress));
	const c3 = overshoot + 1;
	return 1 + c3 * Math.pow(t - 1, 3) + overshoot * Math.pow(t - 1, 2);
}

export function easeOutCubic(progress: number): number {
	const t = Math.max(0, Math.min(1, progress));
	return 1 - Math.pow(1 - t, 3);
}

export function followThrough(frame: number, fps: number, delayFrames: number, fn: (delayedFrame: number) => number): number {
	const delayed = Math.max(0, frame - Math.max(0, delayFrames));
	const base = fn(delayed);
	const prev = fn(Math.max(0, delayed - Math.max(1, Math.round(fps / 15))));
	return base + (base - prev) * 0.18;
}

export function snareDutchTiltDeg(frame: number, fps: number, snareOnsetsSec: readonly number[], maxDeg = 2.4): number {
	if (fps <= 0 || snareOnsetsSec.length === 0) return 0;
	const now = Math.max(0, frame) / fps;
	let latest = -1;
	for (let i = 0; i < snareOnsetsSec.length; i++) if (snareOnsetsSec[i]! <= now) latest = i;
	if (latest < 0) return 0;
	const dt = now - snareOnsetsSec[latest]!;
	return dt > 0.6 ? 0 : (latest % 2 === 0 ? 1 : -1) * maxDeg * Math.exp(-dt / 0.18);
}

export function whipPanProgress(frame: number, fps: number, sectionStartsSec: readonly number[], durationSec = 0.18): number {
	if (fps <= 0 || sectionStartsSec.length === 0) return 0;
	const now = Math.max(0, frame) / fps;
	for (let i = 0; i < sectionStartsSec.length; i++) {
		const start = sectionStartsSec[i]!;
		const dt = now - start;
		if (start > 0.01 && dt >= 0 && dt <= durationSec) return Math.sin((dt / durationSec) * Math.PI) * (i % 2 === 0 ? 1 : -1);
	}
	return 0;
}

export function sampleVocalEnvelope(frame: number, sync: RhythmSyncData | null | undefined): number {
	if (!sync || sync.vocalEnvelope.length === 0) return 0;
	const idx = Math.max(0, Math.min(sync.vocalEnvelope.length - 1, Math.floor(frame)));
	return Math.max(0, Math.min(1, sync.vocalEnvelope[idx] ?? 0));
}

export function sampleMouthShape(frame: number, fps: number, sync: RhythmSyncData | null | undefined, activeSpeaking = false): MouthShape {
	if (sync && sync.lipSyncCues.length > 0) {
		for (const cue of sync.lipSyncCues) if (frame >= cue.startFrame && frame < cue.endFrame) return cue.mouth;
	}
	const env = sampleVocalEnvelope(frame, sync);
	if (env > 0.65) return "D";
	if (env > 0.35) return "B";
	if (env > 0.15) return "C";
	if (activeSpeaking) {
		const cycle: readonly MouthShape[] = ["X", "B", "D", "C", "A"];
		return cycle[stepFrame(frame, fps, 12) % cycle.length]!;
	}
	return "X";
}

export function isFlipActive(scene: StoryboardScene, frame: number, fps: number): boolean {
	if (scene.flipPalette) return true;
	const now = frame / Math.max(1, fps);
	let flipped = false;
	for (const cue of scene.cues) if (cue.kind === "flip" && now >= scene.startSec + cue.atSec) flipped = !flipped;
	return flipped;
}

export function unwrapRhythmSync(raw: unknown): RhythmSyncData | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	const candidate = obj.rhythm && typeof obj.rhythm === "object" ? (obj.rhythm as Record<string, unknown>) : obj;
	if (!Array.isArray(candidate.kickOnsetsSec) || !Array.isArray(candidate.vocalEnvelope)) return null;
	return candidate as unknown as RhythmSyncData;
}

${buildSpriteActionRhythmBlock()}
`;
}

export function buildL1StageParallaxTsx(): string {
	return `import React from "react";
import { STROKE_WIDTH } from "../tokens";
import type { ColorToken, StageVariant } from "../types";

type Props = { frame: number; fps: number; width: number; height: number; palette: Record<ColorToken, string>; variant: StageVariant; pulse: number };

export const L1StageParallax: React.FC<Props> = ({ frame, fps, width, height, palette, variant, pulse }) => {
	const t = frame / Math.max(1, fps);
	const driftSlow = (t * 28) % width;
	const driftMed = (t * 72) % 240;
	const sunScale = 1 + pulse * 0.06;
	const groundStyle: React.CSSProperties = { position: "absolute", left: 0, right: 0, bottom: 0, height: Math.round(height * 0.12), backgroundColor: palette.primary, borderTop: \`\${STROKE_WIDTH}px solid \${palette.ink}\` };

	if (variant === "split-panel") {
		const splitX = Math.round(width * 0.56);
		const d = Math.round(height * 0.3);
		return (
			<div style={{ position: "absolute", inset: 0, backgroundColor: palette.bg, overflow: "hidden" }}>
				<div style={{ position: "absolute", left: 0, top: 0, width: splitX, height, backgroundColor: palette.bgAlt, borderRight: \`\${STROKE_WIDTH}px solid \${palette.ink}\` }} />
				<div style={{ position: "absolute", left: Math.round(width * 0.66), top: Math.round(height * 0.14), width: d, height: d, borderRadius: "9999px", backgroundColor: palette.highlight, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, transform: \`scale(\${sunScale})\` }} />
				<div style={groundStyle} />
			</div>
		);
	}
	if (variant === "editorial-grid") {
		const cell = 84;
		const sq = Math.round(Math.min(width, height) * 0.28);
		return (
			<div style={{ position: "absolute", inset: 0, backgroundColor: palette.bg, overflow: "hidden" }}>
				<svg width={width} height={height} style={{ position: "absolute", inset: 0, opacity: 0.24 }}>
					{Array.from({ length: Math.ceil(width / cell) + 2 }).map((_, i) => <line key={\`v-\${i}\`} x1={i * cell - (driftMed % cell)} y1={0} x2={i * cell - (driftMed % cell)} y2={height} stroke={palette.ink} strokeWidth={2} />)}
					{Array.from({ length: Math.ceil(height / cell) + 1 }).map((_, i) => <line key={\`h-\${i}\`} x1={0} y1={i * cell} x2={width} y2={i * cell} stroke={palette.ink} strokeWidth={2} />)}
				</svg>
				<div style={{ position: "absolute", right: Math.round(width * 0.08), top: Math.round(height * 0.12), width: sq, height: sq, backgroundColor: palette.highlight, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, transform: \`rotate(\${Math.round(t * 14)}deg) scale(\${sunScale})\` }} />
				<div style={{ ...groundStyle, backgroundColor: palette.bgAlt }} />
			</div>
		);
	}
	if (variant === "stripes") {
		const sw = 96;
		const offset = (t * 150) % (sw * 2);
		return (
			<div style={{ position: "absolute", inset: 0, backgroundColor: palette.bg, overflow: "hidden" }}>
				<div style={{ position: "absolute", inset: -240, display: "flex", transform: \`rotate(-14deg) translateX(-\${offset}px)\` }}>
					{Array.from({ length: Math.ceil((width + 800) / sw) }).map((_, i) => <div key={i} style={{ width: sw, height: "100%", flexShrink: 0, backgroundColor: i % 2 === 0 ? palette.bgAlt : palette.bg }} />)}
				</div>
				<div style={{ ...groundStyle, height: Math.round(height * 0.16) }} />
			</div>
		);
	}
	if (variant === "checkerboard") {
		const tile = 96;
		const cols = Math.ceil(width / tile) + 2;
		const rows = Math.ceil((height * 0.24) / tile) + 1;
		const shift = (t * 140) % (tile * 2);
		const d = Math.round(Math.min(width, height) * 0.56);
		return (
			<div style={{ position: "absolute", inset: 0, backgroundColor: palette.bg, overflow: "hidden" }}>
				<div style={{ position: "absolute", left: "50%", top: Math.round(height * 0.1), width: d, height: d, marginLeft: -Math.round(d / 2), borderRadius: "9999px", backgroundColor: palette.highlight, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, transform: \`scale(\${sunScale})\` }} />
				<div style={{ position: "absolute", left: -shift, bottom: 0, width: cols * tile, height: Math.round(height * 0.22), borderTop: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, overflow: "hidden" }}>
					{Array.from({ length: rows }).map((_, r) => (
						<div key={r} style={{ display: "flex", height: tile }}>
							{Array.from({ length: cols }).map((__, c) => <div key={c} style={{ width: tile, height: tile, flexShrink: 0, backgroundColor: (r + c) % 2 === 0 ? palette.ink : palette.accent }} />)}
						</div>
					))}
				</div>
			</div>
		);
	}
	if (variant === "parallax-city" || variant === "parallax-sky") {
		const blocks = [0.26, 0.34, 0.22, 0.42, 0.3, 0.38, 0.25, 0.33, 0.28];
		const bw = Math.ceil(width / 6);
		const d = Math.round(Math.min(width, height) * 0.24);
		return (
			<div style={{ position: "absolute", inset: 0, backgroundColor: palette.bg, overflow: "hidden" }}>
				<div style={{ position: "absolute", left: Math.round(width * 0.66 - driftSlow * 0.12), top: Math.round(height * 0.12), width: d, height: d, borderRadius: "9999px", backgroundColor: palette.accent, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, transform: \`scale(\${sunScale})\` }} />
				{variant === "parallax-city" ? (
					<div style={{ position: "absolute", left: -(driftMed % bw), bottom: Math.round(height * 0.12), display: "flex", alignItems: "flex-end" }}>
						{blocks.map((bh, i) => <div key={i} style={{ width: bw, height: Math.round(height * bh), flexShrink: 0, backgroundColor: i % 2 === 0 ? palette.bgAlt : palette.primary, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, borderBottom: "none" }} />)}
					</div>
				) : (
					<svg width={width} height={height} style={{ position: "absolute", inset: 0 }}>
						<path d={\`M -100 \${height * 0.88} Q \${width * 0.25} \${height * 0.56} \${width * 0.52} \${height * 0.78} T \${width + 120} \${height * 0.7} L \${width + 120} \${height} L -100 \${height} Z\`} fill={palette.bgAlt} stroke={palette.ink} strokeWidth={STROKE_WIDTH} />
						<path d={\`M -100 \${height * 0.92} Q \${width * 0.35} \${height * 0.68} \${width * 0.7} \${height * 0.86} T \${width + 120} \${height * 0.78} L \${width + 120} \${height} L -100 \${height} Z\`} fill={palette.primary} stroke={palette.ink} strokeWidth={STROKE_WIDTH} />
					</svg>
				)}
				<div style={{ ...groundStyle, backgroundColor: palette.ink }} />
			</div>
		);
	}
	const disc = Math.round(Math.min(width, height) * 0.24);
	return (
		<div style={{ position: "absolute", inset: 0, backgroundColor: palette.bg, overflow: "hidden" }}>
			<div style={{ position: "absolute", right: -Math.round(width * 0.08), top: -Math.round(height * 0.12), width: Math.round(width * 0.42), height: Math.round(height * 0.62), backgroundColor: palette.bgAlt, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, transform: \`rotate(-6deg) scale(\${sunScale})\` }} />
			<div style={{ position: "absolute", left: Math.round(width * 0.06), bottom: Math.round(height * 0.12), width: disc, height: disc, borderRadius: "9999px", backgroundColor: palette.highlight, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\` }} />
			<div style={groundStyle} />
		</div>
	);
};
`;
}

export function buildL2MidgroundTypeTsx(): string {
	return `import React from "react";
import { easeOutCubic, springOvershoot } from "../rhythm";
import { SHADOW_OFFSET, STROKE_WIDTH } from "../tokens";
import type { ColorToken, StoryboardScene } from "../types";

type Props = { scene: StoryboardScene; localFrame: number; fps: number; width: number; height: number; palette: Record<ColorToken, string>; pulse: number; isPortrait: boolean };

export const L2MidgroundType: React.FC<Props> = ({ scene, localFrame, fps, width, height, palette, pulse, isPortrait }) => {
	const localSec = localFrame / Math.max(1, fps);
	const enter = springOvershoot(Math.min(1, localSec / 0.42), 1.3);
	const cloneCount = scene.cloneStack ?? 1;
	const isMusic = scene.mode === "music";
	const hasHost = scene.characterPlacement === "host-left" || scene.characterPlacement === "host-right";
	const safeX = Math.round(width * 0.06);
	const safeTop = Math.round(height * (isPortrait ? 0.12 : 0.08));
	const headlineSize = isPortrait ? Math.round(width * (isMusic ? 0.14 : 0.092)) : Math.round(width * (isMusic ? 0.098 : 0.062));
	const contentLeft = scene.characterPlacement === "host-left" && !isPortrait ? Math.round(width * 0.36) : safeX;
	const contentRight = scene.characterPlacement === "host-right" && !isPortrait ? Math.round(width * 0.36) : safeX;
	const contentWidth = width - contentLeft - contentRight;
	const callout = scene.callout;
	const statDisplay = callout?.statValue !== undefined ? Math.round(callout.statValue * easeOutCubic(Math.min(1, localSec / 0.75))).toLocaleString() : callout?.stat ?? "";
	const font = "Pretendard, Apple SD Gothic Neo, sans-serif";

	return (
		<div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
			{isMusic ? (
				<div style={{ position: "absolute", left: safeX, right: safeX, top: Math.round(height * (isPortrait ? 0.16 : 0.18)), display: "flex", flexDirection: "column", alignItems: "center", gap: cloneCount === 4 ? 4 : 8, transform: \`translateY(\${Math.round((1 - enter) * 40)}px) scale(\${1 + pulse * 0.04})\` }}>
					{Array.from({ length: cloneCount }).map((_, idx) => (
						<div key={idx} style={{ fontFamily: font, fontWeight: 900, fontSize: cloneCount === 4 ? Math.round(headlineSize * 0.68) : headlineSize, lineHeight: 0.94, letterSpacing: "-0.04em", textAlign: "center", wordBreak: "keep-all", color: idx === 0 ? palette.ink : palette.accent, opacity: idx === 0 ? 1 : Math.max(0.28, 0.85 - idx * 0.2) }}>{scene.headline}</div>
					))}
					<div style={{ display: "flex", alignItems: "flex-end", gap: 10, height: 64, marginTop: 18 }}>
						{Array.from({ length: 9 }).map((_, b) => {
							const shape = 0.35 + 0.65 * Math.abs(Math.sin((b + 1) * 0.9 + localSec * 2.4));
							return <div key={b} style={{ width: 14, height: Math.round(14 + (20 + pulse * 36) * shape), backgroundColor: b % 2 === 0 ? palette.primary : palette.accent, border: \`3px solid \${palette.ink}\` }} />;
						})}
					</div>
				</div>
			) : (
				<div style={{ position: "absolute", left: contentLeft, width: contentWidth, top: safeTop, display: "flex", flexDirection: "column", alignItems: hasHost || !isPortrait ? "flex-start" : "center", gap: 18, transform: \`translateY(\${Math.round((1 - enter) * 32)}px)\` }}>
					<div style={{ display: "inline-block", padding: "8px 18px", backgroundColor: palette.accent, color: palette.surface, fontFamily: font, fontWeight: 800, fontSize: isPortrait ? 24 : 20, letterSpacing: "0.06em", border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, boxShadow: \`\${Math.round(SHADOW_OFFSET * 0.6)}px \${Math.round(SHADOW_OFFSET * 0.6)}px 0px \${palette.ink}\` }}>{callout?.badge ?? scene.label}</div>
					<div style={{ fontFamily: font, fontWeight: 900, fontSize: headlineSize, lineHeight: 1.04, letterSpacing: "-0.03em", wordBreak: "keep-all", color: palette.ink }}>{scene.headline}</div>
					<div style={{ width: Math.max(24, Math.round(contentWidth * 0.42 * easeOutCubic(Math.min(1, localSec / 0.36)))), height: 12, backgroundColor: palette.highlight, border: \`3px solid \${palette.ink}\` }} />
					{scene.subline ? <div style={{ fontFamily: font, fontWeight: 600, fontSize: isPortrait ? 30 : 28, lineHeight: 1.32, wordBreak: "keep-all", color: palette.muted, maxWidth: contentWidth }}>{scene.subline}</div> : null}
					{statDisplay ? (
						<div style={{ display: "inline-flex", alignItems: "baseline", gap: 10, padding: "16px 26px", backgroundColor: palette.surface, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, boxShadow: \`\${SHADOW_OFFSET}px \${SHADOW_OFFSET}px 0px \${palette.ink}\`, transform: \`scale(\${1 + pulse * 0.05})\` }}>
							<span style={{ fontFamily: font, fontWeight: 900, fontSize: isPortrait ? 72 : 68, fontVariantNumeric: "tabular-nums", color: palette.primary }}>{statDisplay}</span>
							{callout?.statUnit ? <span style={{ fontWeight: 800, fontSize: isPortrait ? 30 : 28, color: palette.ink }}>{callout.statUnit}</span> : null}
						</div>
					) : null}
					{callout?.bullets && callout.bullets.length > 0 ? (
						<div style={{ display: "flex", flexDirection: "column", gap: 12, marginTop: 6 }}>
							{callout.bullets.map((line, i) => {
								const itemP = easeOutCubic(Math.min(1, Math.max(0, (localSec - i * 0.28) / 0.28)));
								return (
									<div key={i} style={{ display: "flex", alignItems: "center", gap: 14, opacity: itemP, transform: \`translateX(\${Math.round((1 - itemP) * -28)}px)\` }}>
										<div style={{ width: 24, height: 24, backgroundColor: i % 2 === 0 ? palette.primary : palette.accent, border: \`3px solid \${palette.ink}\`, flexShrink: 0 }} />
										<span style={{ fontFamily: font, fontWeight: 700, fontSize: isPortrait ? 28 : 26, color: palette.ink, wordBreak: "keep-all" }}>{line}</span>
									</div>
								);
							})}
						</div>
					) : null}
				</div>
			)}
			{scene.narration ? (
				<div style={{ position: "absolute", left: safeX, right: safeX, bottom: Math.round(height * (isPortrait ? 0.14 : 0.03)), display: "flex", justifyContent: "center" }}>
					<div style={{ padding: "10px 24px", backgroundColor: palette.ink, color: palette.surface, fontFamily: font, fontWeight: 700, fontSize: isPortrait ? 28 : 26, letterSpacing: "-0.01em", wordBreak: "keep-all", maxWidth: Math.round(width * 0.84), textAlign: "center" }}>{scene.narration}</div>
				</div>
			) : null}
		</div>
	);
};
`;
}

export function buildL3CharacterTsx(): string {
	return `import React from "react";
import { staticFile } from "remotion";
import { followThrough, resolveSpriteActionFrame, squashStretchTransform, stepFrame } from "../rhythm";
import { ENGINE_PRESET, STROKE_WIDTH } from "../tokens";
import type { CharacterMode, CharacterPlacement, CharacterRenderer, ColorToken, MouthShape, RhythmSyncData, SpriteManifest, StoryboardScene } from "../types";

type Props = {
	frame: number; fps: number; bpm: number | null; width: number; height: number;
	palette: Record<ColorToken, string>; placement: CharacterPlacement; renderer: CharacterRenderer;
	mode: CharacterMode; pulse: number; mouth: MouthShape;
	scene?: StoryboardScene; sync?: RhythmSyncData | null;
	spriteManifest?: SpriteManifest | null; spriteSheetFile?: string;
};

function mouthRy(mouth: MouthShape): number {
	if (mouth === "D" || mouth === "H") return 16;
	if (mouth === "B" || mouth === "C" || mouth === "E") return 10;
	if (mouth === "A" || mouth === "F" || mouth === "G") return 6;
	return 3;
}

export const L3Character: React.FC<Props> = ({ frame, fps, bpm, width, height, palette, placement, renderer, mode, pulse, mouth, scene, sync, spriteManifest, spriteSheetFile }) => {
	if (placement === "none") return null;
	const stepped = stepFrame(frame, fps, 12);
	const bodyLeanDeg = followThrough(frame, fps, 3, d => Math.sin(stepFrame(d, fps, 12) * 0.45) * 4);
	const earLagDeg = followThrough(frame, fps, 4, d => Math.sin(stepFrame(d, fps, 12) * 0.55) * 9);
	const scarfLagPx = followThrough(frame, fps, 4, d => Math.cos(stepFrame(d, fps, 12) * 0.5) * 14);
	const isPortrait = height > width;
	const charSize = Math.round(Math.min(width, height) * (isPortrait ? 0.5 : 0.46));
	const leftPx = placement === "host-left" ? Math.round(width * (isPortrait ? 0.06 : 0.08)) : placement === "host-right" ? Math.round(width * (isPortrait ? 0.44 : 0.92) - (isPortrait ? 0 : charSize)) : Math.round((width - charSize) / 2);
	const groundBottom = Math.round(height * (isPortrait ? 0.22 : 0.11));
	const isSil = mode === "silhouette";
	const bodyColor = isSil ? palette.ink : mode === "colorswap" ? palette.accent : palette.primary;
	const headColor = isSil ? palette.ink : palette.surface;
	const accentColor = isSil ? palette.ink : mode === "colorswap" ? palette.highlight : palette.accent;
	const strokeW = ENGINE_PRESET === "doodle" ? STROKE_WIDTH + 1 : STROKE_WIDTH;
	const renderSprite = renderer === "sprite-sheet" && Boolean(spriteManifest && spriteSheetFile);
	const cols = Math.max(1, spriteManifest?.cols ?? spriteManifest?.frameCount ?? 1);
	const rows = Math.max(1, spriteManifest?.rows ?? 1);
	const frameW = Math.max(1, spriteManifest?.frameWidth ?? 1);
	const frameH = Math.max(1, spriteManifest?.frameHeight ?? 1);
	const frameScale = Math.min(charSize / frameW, charSize / frameH);
	const drawW = Math.round(frameW * frameScale);
	const drawH = Math.round(frameH * frameScale);
	const fallbackScene: StoryboardScene = scene ?? { id: "s0", label: "", mode: "music", startSec: 0, endSec: 60, paletteIndex: 0, stageVariant: "color-block", headline: "", characterPlacement: placement, cues: [] };
	const resolved = renderSprite ? resolveSpriteActionFrame(frame, fps, bpm, sync, fallbackScene, spriteManifest!) : null;
	const spriteIdx = resolved?.frameIndex ?? 0;
	const colIdx = spriteIdx % cols;
	const rowIdx = Math.floor(spriteIdx / cols);
	const activeClip = resolved && spriteManifest?.actions ? spriteManifest.actions[resolved.actionName] : undefined;
	const activePlayMode = scene?.characterPlayMode ?? activeClip?.playMode ?? "loop";
	const planted = renderSprite && (activePlayMode === "kick-snare" || activePlayMode === "vocal");
	const combinedPulse = Math.max(pulse, (resolved?.hitPulse ?? 0) * 0.85);
	const sq = squashStretchTransform(planted ? combinedPulse * 0.55 : combinedPulse);
	const bounceY = planted ? 0 : Math.round(Math.abs(Math.sin(stepped * 0.55)) * (8 + pulse * 14));
	const flipX = scene?.characterFlipX ? -1 : 1;

	return (
		<div style={{ position: "absolute", left: leftPx, bottom: groundBottom, width: charSize, height: charSize, transformOrigin: "50% 100%", transform: \`translateY(-\${bounceY}px) scaleX(\${sq.scaleX.toFixed(4)}) scaleY(\${sq.scaleY.toFixed(4)})\`, pointerEvents: "none" }}>
			<div style={{ position: "absolute", left: "18%", right: "18%", bottom: -6, height: 18, borderRadius: "9999px", backgroundColor: palette.ink, opacity: 0.22, transform: \`scaleX(\${Math.max(0.7, 1 - bounceY * 0.01)})\` }} />
			{renderSprite ? (
				<div style={{ position: "absolute", left: Math.round((charSize - drawW) / 2), bottom: 0, width: drawW, height: drawH, overflow: "hidden", transformOrigin: "50% 100%", transform: flipX < 0 ? "scaleX(-1)" : "none", filter: isSil ? "brightness(0)" : mode === "colorswap" ? "hue-rotate(120deg) saturate(1.2)" : "none" }}>
					<img src={staticFile(spriteSheetFile!)} alt="" style={{ position: "absolute", left: 0, top: 0, width: \`\${cols * 100}%\`, height: \`\${rows * 100}%\`, maxWidth: "none", transform: \`translate3d(\${((-colIdx * 100) / cols).toFixed(6)}%, \${((-rowIdx * 100) / rows).toFixed(6)}%, 0)\` }} />
				</div>
			) : (
				<svg data-flat2d-placeholder="svg-rig" viewBox="0 0 320 320" width={charSize} height={charSize} style={{ overflow: "visible", transformOrigin: "50% 100%", transform: \`rotate(\${bodyLeanDeg.toFixed(2)}deg)\` }}>
					<path d={\`M 122 206 Q \${84 + scarfLagPx} 226 \${56 + scarfLagPx} 214 L \${64 + scarfLagPx} 236 Q \${96 + scarfLagPx} 248 134 224 Z\`} fill={accentColor} stroke={palette.ink} strokeWidth={strokeW} strokeLinejoin="round" />
					<rect x="126" y="262" width="26" height="48" rx="12" fill={palette.ink} />
					<rect x="168" y="262" width="26" height="48" rx="12" fill={palette.ink} />
					<rect x="106" y="184" width="108" height="92" rx={ENGINE_PRESET === "doodle" ? 34 : 26} fill={bodyColor} stroke={palette.ink} strokeWidth={strokeW} />
					<line x1="108" y1="210" x2="72" y2={String(182 - Math.round(earLagDeg * 2))} stroke={palette.ink} strokeWidth={strokeW * 2.2} strokeLinecap="round" />
					<line x1="212" y1="210" x2="248" y2={String(176 + Math.round(earLagDeg * 2))} stroke={palette.ink} strokeWidth={strokeW * 2.2} strokeLinecap="round" />
					<g transform={\`rotate(\${earLagDeg.toFixed(2)} 122 108)\`}><ellipse cx="114" cy="70" rx="18" ry="38" fill={accentColor} stroke={palette.ink} strokeWidth={strokeW} /></g>
					<g transform={\`rotate(\${(-earLagDeg).toFixed(2)} 198 108)\`}><ellipse cx="206" cy="70" rx="18" ry="38" fill={accentColor} stroke={palette.ink} strokeWidth={strokeW} /></g>
					<ellipse cx="160" cy="132" rx="70" ry="62" fill={headColor} stroke={palette.ink} strokeWidth={strokeW} />
					{!isSil ? (
						<>
							<circle cx="136" cy="124" r={stepped % 24 === 0 ? 2 : 7} fill={palette.ink} />
							<circle cx="184" cy="124" r={stepped % 24 === 0 ? 2 : 7} fill={palette.ink} />
							<circle cx="122" cy="142" r="9" fill={accentColor} opacity="0.45" />
							<circle cx="198" cy="142" r="9" fill={accentColor} opacity="0.45" />
							<ellipse cx="160" cy="150" rx="13" ry={mouthRy(mouth)} fill={palette.ink} />
						</>
					) : null}
				</svg>
			)}
		</div>
	);
};
`;
}

export function buildL4VirtualCameraTsx(): string {
	return `import React from "react";
import { snareDutchTiltDeg, whipPanProgress } from "../rhythm";
import type { RhythmSyncData, StoryboardScene } from "../types";

type Props = { frame: number; fps: number; scene: StoryboardScene; sectionStartsSec: readonly number[]; sync: RhythmSyncData | null; pulse: number; children: React.ReactNode };

export const L4VirtualCamera: React.FC<Props> = ({ frame, fps, scene, sectionStartsSec, sync, pulse, children }) => {
	const t = frame / Math.max(1, fps);
	const isMusic = scene.mode === "music";
	const focus = scene.cameraFocus ?? { x: 0, y: 0, zoom: 1 };
	const zoom = focus.zoom + (isMusic ? pulse * 0.065 : pulse * 0.032);
	const snareTilt = isMusic && sync ? snareDutchTiltDeg(frame, fps, sync.snareOnsetsSec, 2.4) : 0;
	const cueTilt = scene.cues.reduce((acc, cue) => {
		if (cue.kind !== "tilt") return acc;
		const dt = t - (scene.startSec + cue.atSec);
		return dt < 0 || dt > 0.5 ? acc : acc + Math.exp(-dt / 0.16) * 2.1;
	}, 0);
	const whip = whipPanProgress(frame, fps, sectionStartsSec, 0.18);
	const driftX = Math.sin(t * 0.9) * (isMusic ? 10 : 6) + focus.x + whip * 72;
	const driftY = Math.cos(t * 0.7) * (isMusic ? 7 : 4) + focus.y;
	return (
		<div style={{ position: "absolute", inset: 0, overflow: "hidden", transformOrigin: "50% 50%", transform: \`translate3d(\${driftX.toFixed(1)}px, \${driftY.toFixed(1)}px, 0) scale(\${zoom.toFixed(4)}) rotate(\${(snareTilt + cueTilt).toFixed(2)}deg)\` }}>
			{children}
		</div>
	);
};
`;
}

export function buildL5TactileOverlayTsx(): string {
	return `import React from "react";
import { staticFile } from "remotion";
import { stepFrame } from "../rhythm";
import { ENGINE_PRESET, OVERLAY_WHITE } from "../tokens";
import type { ColorToken, Flat2dMode } from "../types";

type Props = { frame: number; fps: number; width: number; height: number; palette: Record<ColorToken, string>; mode: Flat2dMode; pulse: number; flash: boolean };

export const L5TactileOverlay: React.FC<Props> = ({ frame, fps, width, height, palette, mode, pulse, flash }) => {
	const stepped = stepFrame(frame, fps, 12);
	const gx = (stepped * 37) % 128;
	const gy = (stepped * 61) % 128;
	const isDoodle = ENGINE_PRESET === "doodle";
	return (
		<div style={{ position: "absolute", inset: 0, pointerEvents: "none", overflow: "hidden" }}>
			<div style={{ position: "absolute", inset: -128, backgroundImage: \`url(\${staticFile("textures/paper-grain-0.png")})\`, backgroundRepeat: "repeat", backgroundPosition: \`\${gx}px \${gy}px\`, mixBlendMode: "multiply", opacity: isDoodle ? 0.14 : 0.09 }} />
			<div style={{ position: "absolute", inset: 0, backgroundImage: \`url(\${staticFile("textures/halftone-0.png")})\`, backgroundRepeat: "repeat", backgroundPosition: \`\${-gx}px \${gy}px\`, mixBlendMode: "multiply", opacity: 0.07 }} />
			{isDoodle && pulse > 0.35 ? (
				<svg width={width} height={height} style={{ position: "absolute", inset: 0 }}>
					{mode === "music" ? (
						<>
							<line x1={width * 0.1} y1={height * 0.2} x2={width * 0.16} y2={height * 0.14} stroke={palette.accent} strokeWidth={6} strokeLinecap="round" />
							<line x1={width * 0.9} y1={height * 0.22} x2={width * 0.84} y2={height * 0.15} stroke={palette.primary} strokeWidth={6} strokeLinecap="round" />
							<circle cx={width * 0.14} cy={height * 0.72} r={14} fill="none" stroke={palette.highlight} strokeWidth={5} />
						</>
					) : (
						<>
							<path d={\`M \${width * 0.86} \${height * 0.16} L \${width * 0.88} \${height * 0.22} M \${width * 0.82} \${height * 0.19} L \${width * 0.86} \${height * 0.21}\`} stroke={palette.accent} strokeWidth={5} strokeLinecap="round" />
							<circle cx={width * 0.88} cy={height * 0.27} r={7} fill={palette.highlight} stroke={palette.ink} strokeWidth={3} />
						</>
					)}
				</svg>
			) : null}
			{flash ? <div style={{ position: "absolute", inset: 0, backgroundColor: OVERLAY_WHITE, opacity: 0.42 }} /> : null}
		</div>
	);
};
`;
}

export function buildCompositionTsx(opts: { hasAudio: boolean; hasSprite: boolean }): string {
	const audioImport = opts.hasAudio ? `, Audio, staticFile` : "";
	const audioTag = opts.hasAudio ? `\n\t\t\t{storyboard.audioFile ? <Audio src={staticFile(storyboard.audioFile)} /> : null}` : "";
	const spriteImport = opts.hasSprite ? `\nimport rawSpriteManifest from "../public/sprite/manifest.json";` : "";
	const spriteVal = opts.hasSprite ? `rawSpriteManifest as unknown as SpriteManifest` : `null`;
	const spriteSheetProp = opts.hasSprite ? `spriteSheetFile="sprite/sprite-sheet.png"` : `spriteSheetFile={undefined}`;
	return `import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig${audioImport} } from "remotion";
import rawSync from "../audio-sync.json";
import rawStoryboard from "../storyboard.json";
import { L1StageParallax } from "./engine/layers/L1StageParallax";
import { L2MidgroundType } from "./engine/layers/L2MidgroundType";
import { L3Character } from "./engine/layers/L3Character";
import { L4VirtualCamera } from "./engine/layers/L4VirtualCamera";
import { L5TactileOverlay } from "./engine/layers/L5TactileOverlay";
import { isFlipActive, sampleMouthShape, unifiedAccentPulse, unwrapRhythmSync } from "./engine/rhythm";
import { getPalette, resolveScenePalette } from "./engine/tokens";
import type { SpriteManifest, StoryboardDoc } from "./engine/types";${spriteImport}

const storyboard = rawStoryboard as StoryboardDoc;
const sync = unwrapRhythmSync(rawSync);
const spriteManifest: SpriteManifest | null = ${spriteVal};

export const Flat2dComposition: React.FC = () => {
	const frame = useCurrentFrame();
	const { fps, width, height } = useVideoConfig();
	const nowSec = frame / Math.max(1, fps);
	const scene = storyboard.scenes.find(s => nowSec >= s.startSec && nowSec < s.endSec) ?? storyboard.scenes[storyboard.scenes.length - 1]!;
	const localFrame = Math.max(0, frame - Math.round(scene.startSec * fps));
	const pulse = unifiedAccentPulse(frame, fps, sync, scene.cues, scene.startSec);
	const palette = resolveScenePalette(getPalette(scene.paletteIndex), { flip: isFlipActive(scene, frame, fps), silhouette: scene.characterMode === "silhouette" });
	const mouth = sampleMouthShape(frame, fps, sync, Boolean(scene.narration));
	const flash = localFrame < 2 && scene.startSec > 0.05;
	return (
		<AbsoluteFill style={{ backgroundColor: palette.bg }}>
			<L4VirtualCamera frame={frame} fps={fps} scene={scene} sectionStartsSec={storyboard.scenes.map(s => s.startSec)} sync={sync} pulse={pulse}>
				<L1StageParallax frame={frame} fps={fps} width={width} height={height} palette={palette} variant={scene.stageVariant} pulse={pulse} />
				<L2MidgroundType scene={scene} localFrame={localFrame} fps={fps} width={width} height={height} palette={palette} pulse={pulse} isPortrait={height > width} />
				<L3Character frame={frame} fps={fps} bpm={sync?.bpm ?? null} width={width} height={height} palette={palette} placement={scene.characterPlacement} renderer={storyboard.characterRenderer} mode={scene.characterMode ?? "normal"} pulse={pulse} mouth={mouth} scene={scene} sync={sync} spriteManifest={spriteManifest} ${spriteSheetProp} />
			</L4VirtualCamera>
			<L5TactileOverlay frame={frame} fps={fps} width={width} height={height} palette={palette} mode={scene.mode} pulse={pulse} flash={flash} />${audioTag}
		</AbsoluteFill>
	);
};
`;
}

export function buildRootTsx(): string {
	return `import React from "react";
import { Composition } from "remotion";
import rawStoryboard from "../storyboard.json";
import { Flat2dComposition } from "./Composition";
import type { StoryboardDoc } from "./engine/types";

const storyboard = rawStoryboard as StoryboardDoc;

export const RemotionRoot: React.FC = () => (
	<Composition id="Flat2dMain" component={Flat2dComposition} durationInFrames={Math.max(1, Math.round(storyboard.durationSec * storyboard.fps))} fps={storyboard.fps} width={storyboard.width} height={storyboard.height} />
);
`;
}

export function buildIndexTs(): string {
	return `import { registerRoot } from "remotion";\nimport { RemotionRoot } from "./Root";\n\nregisterRoot(RemotionRoot);\n`;
}

export function buildPackageJson(slug: string): string {
	return `${JSON.stringify({ name: slug, private: true, version: "1.0.0", scripts: { studio: "remotion studio src/index.ts", render: "remotion render src/index.ts Flat2dMain out/video.mp4 --codec=h264 --pixel-format=yuv420p", still: "remotion still src/index.ts Flat2dMain out/still.png --frame=0" }, dependencies: { react: "^19.0.0", "react-dom": "^19.0.0", remotion: "^4.0.0", "@remotion/cli": "^4.0.0" }, devDependencies: { "@types/react": "^19.0.0", typescript: "^5.7.0" } }, null, 2)}\n`;
}

export function buildTsconfigJson(): string {
	return `${JSON.stringify({ compilerOptions: { target: "ES2022", lib: ["DOM", "ES2022"], module: "ESNext", moduleResolution: "bundler", jsx: "react-jsx", strict: true, resolveJsonModule: true, esModuleInterop: true, skipLibCheck: true, noEmit: true }, include: ["src/**/*"] }, null, 2)}\n`;
}

export function buildRemotionConfigTs(): string {
	return `import { Config } from "@remotion/cli/config";\n\nConfig.setVideoImageFormat("png");\nConfig.setOverwriteOutput(true);\n`;
}

export function buildStyleMd(preset: Flat2dPreset, mode: Flat2dMode, title: string): string {
	const look = preset === "doodle" ? "Doodle / Marker / Hand-drawn" : "Flat Cel / Risograph";
	return `# STYLE.md — ${title}

- **엔진**: 보편적 플랫 2D 그래픽 모션 엔진 (\`flat2d\`)
- **프리셋**: \`${preset}\` (${look}) · **기본 모드**: \`${mode}\` (씬별 \`explainer | story | music\` 혼합 가능)
- **팔레트 규율**: \`src/engine/tokens.ts\`의 \`ColorToken\`만 참조해요 (원시 Hex/RGB 금지)
- **5-Layer**: \`L1StageParallax\` · \`L2MidgroundType\` · \`L3Character\`(\`50% 100%\`) · \`L4VirtualCamera\` · \`L5TactileOverlay\`(사전 베이크 PNG 12fps)
- **하드 금지**: 3D/WebGL, \`Math.random\`/\`Date.now\`/\`transition:\`, \`backdrop-filter\`, \`Easing.linear\`, raw RMS 직접 바인딩
`;
}
