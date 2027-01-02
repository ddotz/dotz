import { buildSpriteActionRhythmBlock } from "./flat2d-sprite-rhythm-template.ts";
import {
	designSystemToThemePalettes,
	resolveDesignSystemFallback,
	type Flat2dDesignSystem,
	type Flat2dTheme,
} from "./flat2d-themes.ts";

export {
	buildL1StageParallaxTsx,
	buildL2MidgroundTypeTsx,
	buildL4VirtualCameraTsx,
	buildL5TactileOverlayTsx,
} from "./flat2d-layers-template.ts";

export type Flat2dPreset = "flat-cel" | "doodle";
export type Flat2dMode = "explainer" | "story" | "music";

export function buildFlat2dTypesTs(): string {
	return `export type ColorToken = "bg" | "bgAlt" | "surface" | "ink" | "primary" | "accent" | "highlight" | "muted";
export type PaletteDef = { id: string; label: string; colors: Record<ColorToken, string> };
export type Flat2dPreset = "flat-cel" | "doodle";
export type Flat2dTheme = string;
export type StageMotif = "none" | "halftone-dots" | "fine-grid" | "diagonal-grain" | "warm-vignette" | "ruled-editorial";
export type Flat2dMode = "explainer" | "story" | "music";
export type StageVariant = "color-block" | "split-panel" | "editorial-grid" | "parallax-sky" | "stripes" | "checkerboard" | "parallax-city";
export type SceneLayout = "hero-stat" | "split-compare" | "visual-metaphor" | "kinetic-quote" | "step-sequence" | "music-stage";
export type CharacterShot = "wide" | "full" | "medium" | "closeup" | "silhouette-cut";
export type SceneTransitionIn = "cut" | "wipe-left" | "wipe-up" | "iris" | "color-blocks" | "flash" | "whip";
export type ForegroundVariant = "none" | "studio-frame" | "speed-bars" | "botanical-edge" | "stage-lights" | "city-poles";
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
export type SceneBgLayer = { file: string; depth?: "far" | "mid"; parallaxSpeed?: number; opacity?: number };
export type ScenePropAsset = {
	id: string; file: string;
	placement?: "left" | "right" | "center" | "top-right" | "bottom-left";
	entrance?: "pop" | "slide-up" | "slide-left" | "bounce" | "none";
	motion?: "float" | "bob" | "pulse" | "none";
	scale?: number; behindCharacter?: boolean; hardShadow?: boolean;
};
export type SceneForegroundLayer = { file: string; parallaxSpeed?: number; side?: "left" | "right" | "full"; opacity?: number };
export type SceneCompareData = { leftLabel: string; leftValue: string; rightLabel: string; rightValue: string; verdict?: string };
export type SceneStepItem = { num: string; label: string; detail?: string };
export type StoryboardAssetRecord = {
	id: string; kind: "bg" | "prop" | "fg"; file: string; width: number; height: number;
	placement?: ScenePropAsset["placement"]; entrance?: ScenePropAsset["entrance"];
	motion?: "float" | "bob" | "pulse" | "parallax-slow" | "parallax-fast" | "none";
	scale?: number; parallaxSpeed?: number;
};
export type SceneCue = { atSec: number; kind: CueKind; label?: string; action?: string };
export type SceneCallout = { stat?: string; statUnit?: string; statValue?: number; badge?: string; bullets?: string[] };
export type StoryboardScene = {
	id: string; label: string; mode: Flat2dMode; startSec: number; endSec: number;
	paletteIndex: number; flipPalette?: boolean; stageVariant: StageVariant;
	layout?: SceneLayout; characterShot?: CharacterShot; transitionIn?: SceneTransitionIn;
	foregroundVariant?: ForegroundVariant; bgLayers?: SceneBgLayer[];
	propAssets?: ScenePropAsset[]; foregroundLayers?: SceneForegroundLayer[];
	compare?: SceneCompareData; steps?: SceneStepItem[];
	headline: string; subline?: string; narration?: string; callout?: SceneCallout;
	characterPlacement: CharacterPlacement; characterMode?: CharacterMode;
	characterAction?: string; characterPlayMode?: SpritePlayMode;
	characterBeatsPerCycle?: number; characterFlipX?: boolean;
	characterBottomPct?: number; characterScale?: number;
	cloneStack?: 1 | 2 | 3 | 4; cameraFocus?: { x: number; y: number; zoom: number }; cues: SceneCue[];
};
export type StoryboardDoc = {
	version: 1; title: string; preset: Flat2dPreset; theme?: Flat2dTheme; designSystemFile?: string; mode: Flat2dMode;
	platform: "youtube" | "shorts" | "reels" | "square"; width: number; height: number;
	fps: number; durationSec: number; audioFile?: string; characterRenderer: CharacterRenderer;
	spriteManifestFile?: string; assets?: StoryboardAssetRecord[]; scenes: StoryboardScene[];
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

export function buildFlat2dTokensTs(
	preset: Flat2dPreset,
	theme?: Flat2dTheme,
	designSystem?: Flat2dDesignSystem,
): string {
	const ds = designSystem ?? resolveDesignSystemFallback(theme, preset);
	const palettesJson = JSON.stringify(designSystemToThemePalettes(ds), null, "\t");
	return `import type { ColorToken, Flat2dPreset, Flat2dTheme, PaletteDef, StageMotif } from "./types";

export const ENGINE_PRESET: Flat2dPreset = ${JSON.stringify(preset)};
export const ENGINE_THEME: Flat2dTheme = ${JSON.stringify(ds.name)};
export const PALETTES: readonly PaletteDef[] = ${palettesJson};
export const STROKE_WIDTH = ${ds.craft.strokeWidthPx};
export const SHADOW_OFFSET = ${ds.craft.shadowOffsetPx};
export const CORNER_RADIUS = ${ds.craft.cornerRadiusPx};
export const PAPER_GRAIN_OPACITY = ${ds.craft.paperGrainOpacity};
export const STAGE_MOTIF: StageMotif = ${JSON.stringify(ds.craft.stageMotif)};
export const DISPLAY_FONT = ${JSON.stringify(ds.typography.displayFont)};
export const BODY_FONT = ${JSON.stringify(ds.typography.bodyFont)};
export const DISPLAY_WEIGHT = ${ds.typography.displayWeight};
export const DISPLAY_TRACKING = ${JSON.stringify(ds.typography.displayTracking)};
export const UPPERCASE_DISPLAY = ${Boolean(ds.typography.uppercaseDisplay)};
export const OVERLAY_WHITE = "#FAF7F2";
const READABLE_TEXT_FALLBACKS: readonly string[] = ["#F8F6F0", "#1A1918", "#FFFFFF", "#111111", "#000000"];

function parseHexRgb(hex: string): [number, number, number] | null {
	const s = hex.trim();
	if (/^#[0-9a-fA-F]{3}$/.test(s)) {
		return [parseInt(s[1]! + s[1]!, 16), parseInt(s[2]! + s[2]!, 16), parseInt(s[3]! + s[3]!, 16)];
	}
	if (/^#[0-9a-fA-F]{6}$/.test(s)) {
		return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
	}
	return null;
}

function relativeLuminance(r: number, g: number, b: number): number {
	const chan = (v: number) => {
		const s = v / 255;
		return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
	};
	return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
}

export function contrastRatioHex(hexA: string, hexB: string): number {
	const a = parseHexRgb(hexA);
	const b = parseHexRgb(hexB);
	if (!a || !b) return 0;
	const la = relativeLuminance(a[0], a[1], a[2]);
	const lb = relativeLuminance(b[0], b[1], b[2]);
	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function pickReadableTextColor(bgHex: string, candidates: readonly string[], minContrast = 4.5): string {
	const pool = [...candidates, ...READABLE_TEXT_FALLBACKS];
	let best = pool[0] ?? "#1A1918";
	let bestRatio = -1;
	for (const candidate of pool) {
		const ratio = contrastRatioHex(candidate, bgHex);
		if (ratio >= minContrast) return candidate;
		if (ratio > bestRatio) {
			bestRatio = ratio;
			best = candidate;
		}
	}
	return best;
}

export function getPalette(index: number): PaletteDef {
	return PALETTES[Math.abs(Math.floor(index)) % PALETTES.length]!;
}

export function resolveScenePalette(palette: PaletteDef, opts: { flip?: boolean; silhouette?: boolean } = {}): Record<ColorToken, string> {
	const c = palette.colors;
	if (opts.silhouette) return { bg: c.accent, bgAlt: c.primary, surface: c.surface, ink: pickReadableTextColor(c.accent, [c.ink, c.bg, c.surface]), primary: c.ink, accent: c.ink, highlight: pickReadableTextColor(c.ink, [c.bg, c.surface, c.highlight]), muted: c.ink };
	if (opts.flip) {
		const bg = c.primary;
		const primary = c.highlight;
		return { bg, bgAlt: c.ink, surface: pickReadableTextColor(primary, [c.bg, c.surface, c.ink]), ink: pickReadableTextColor(bg, [c.bg, c.surface, c.ink]), primary, accent: c.accent, highlight: pickReadableTextColor(c.ink, [c.surface, c.bg, c.highlight]), muted: c.bgAlt };
	}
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

export function buildL3CharacterTsx(): string {
	return `import React from "react";
import { staticFile } from "remotion";
import { followThrough, resolveSpriteActionFrame, squashStretchTransform, stepFrame } from "../rhythm";
import { ENGINE_PRESET, STROKE_WIDTH } from "../tokens";
import type { CharacterMode, CharacterPlacement, CharacterRenderer, CharacterShot, ColorToken, MouthShape, RhythmSyncData, SpriteManifest, StoryboardScene } from "../types";

type Props = {
	frame: number; fps: number; bpm: number | null; width: number; height: number;
	palette: Record<ColorToken, string>; placement: CharacterPlacement; renderer: CharacterRenderer;
	mode: CharacterMode; shot?: CharacterShot; pulse: number; mouth: MouthShape;
	scene?: StoryboardScene; sync?: RhythmSyncData | null;
	spriteManifest?: SpriteManifest | null; spriteSheetFile?: string;
};

function mouthRy(mouth: MouthShape): number {
	if (mouth === "D" || mouth === "H") return 16;
	if (mouth === "B" || mouth === "C" || mouth === "E") return 10;
	if (mouth === "A" || mouth === "F" || mouth === "G") return 6;
	return 3;
}

type ShotProfile = { sizeRatio: number; bottomShiftRatio: number; isSilShot: boolean };

const SHOT_PROFILES: Record<CharacterShot, (isPortrait: boolean) => ShotProfile> = {
	wide: (isPortrait) => ({ sizeRatio: isPortrait ? 0.42 : 0.36, bottomShiftRatio: isPortrait ? 0.04 : 0.03, isSilShot: false }),
	full: (isPortrait) => ({ sizeRatio: isPortrait ? 0.5 : 0.48, bottomShiftRatio: isPortrait ? 0.06 : 0.05, isSilShot: false }),
	medium: (isPortrait) => ({ sizeRatio: isPortrait ? 0.66 : 0.68, bottomShiftRatio: isPortrait ? -0.05 : -0.06, isSilShot: false }),
	closeup: (isPortrait) => ({ sizeRatio: isPortrait ? 0.88 : 0.9, bottomShiftRatio: isPortrait ? -0.12 : -0.16, isSilShot: false }),
	"silhouette-cut": (isPortrait) => ({ sizeRatio: isPortrait ? 0.64 : 0.64, bottomShiftRatio: isPortrait ? 0.02 : 0.04, isSilShot: true }),
};

function resolveShotRatio(shot: CharacterShot, isPortrait: boolean): ShotProfile {
	return (SHOT_PROFILES[shot] ?? SHOT_PROFILES.full)(isPortrait);
}

export const L3Character: React.FC<Props> = ({ frame, fps, bpm, width, height, palette, placement, renderer, mode, shot = "full", pulse, mouth, scene, sync, spriteManifest, spriteSheetFile }) => {
	if (placement === "none") return null;
	const stepped = stepFrame(frame, fps, 12);
	const bodyLeanDeg = followThrough(frame, fps, 3, d => Math.sin(stepFrame(d, fps, 12) * 0.45) * 4);
	const earLagDeg = followThrough(frame, fps, 4, d => Math.sin(stepFrame(d, fps, 12) * 0.55) * 9);
	const scarfLagPx = followThrough(frame, fps, 4, d => Math.cos(stepFrame(d, fps, 12) * 0.5) * 14);
	const isPortrait = height > width;
	const shotSpec = resolveShotRatio(shot, isPortrait);
	const clampedScale = scene?.characterScale !== undefined && Number.isFinite(scene.characterScale) ? Math.max(0.6, Math.min(1.6, scene.characterScale)) : 1;
	const charSize = Math.round(Math.min(width, height) * shotSpec.sizeRatio * clampedScale);
	const rawLeftPx = placement === "host-left" ? Math.round(width * (isPortrait ? 0.06 : 0.08)) : placement === "host-right" ? Math.round(width * 0.92 - charSize) : Math.round((width - charSize) / 2);
	const marginX = Math.round(width * 0.04);
	const leftPx = Math.max(marginX, Math.min(width - charSize - marginX, rawLeftPx));
	const bottomRatio = scene?.characterBottomPct !== undefined && Number.isFinite(scene.characterBottomPct) ? scene.characterBottomPct / 100 : shotSpec.bottomShiftRatio;
	const groundBottom = Math.round(height * bottomRatio);
	const isSil = mode === "silhouette" || shotSpec.isSilShot;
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
	const bounceY = planted || shot === "closeup" || shot === "medium" ? 0 : Math.round(Math.abs(Math.sin(stepped * 0.55)) * (8 + pulse * 14));
	const flipX = scene?.characterFlipX ? -1 : 1;

	return (
		<div style={{ position: "absolute", left: leftPx, bottom: groundBottom, width: charSize, height: charSize, transformOrigin: "50% 100%", transform: \`translateY(-\${bounceY}px) scaleX(\${sq.scaleX.toFixed(4)}) scaleY(\${sq.scaleY.toFixed(4)})\`, pointerEvents: "none" }}>
			{shotSpec.isSilShot ? (
				<div style={{ position: "absolute", left: "6%", top: "6%", width: "88%", height: "88%", borderRadius: "9999px", border: \`\${STROKE_WIDTH * 2}px solid \${palette.highlight}\`, opacity: 0.9, transform: \`scale(\${(1 + pulse * 0.08).toFixed(3)})\` }} />
			) : null}
			{bottomRatio >= 0 && !shotSpec.isSilShot && (shot === "wide" || shot === "full") ? (
				<div style={{ position: "absolute", left: "18%", right: "18%", bottom: -6, height: 14, borderRadius: "9999px", backgroundColor: palette.ink, opacity: 0.18, transform: \`scaleX(\${Math.max(0.7, 1 - bounceY * 0.01)})\` }} />
			) : null}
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

export function buildCompositionTsx(opts: { hasAudio: boolean; hasSprite: boolean }): string {
	const audioImport = opts.hasAudio ? `, Audio, staticFile` : "";
	const audioTag = opts.hasAudio ? `\n\t\t\t{storyboard.audioFile ? <Audio src={staticFile(storyboard.audioFile)} /> : null}` : "";
	const spriteImport = opts.hasSprite ? `\nimport rawSpriteManifest from "../public/sprite/manifest.json";` : "";
	const spriteVal = opts.hasSprite ? `rawSpriteManifest as unknown as SpriteManifest` : `null`;
	const spriteSheetProp = opts.hasSprite ? `spriteSheetFile="sprite/sprite-sheet.png"` : `spriteSheetFile={undefined}`;
	return `import React from "react";
import { AbsoluteFill, Sequence, useCurrentFrame, useVideoConfig${audioImport} } from "remotion";
import rawSync from "../audio-sync.json";
import rawStoryboard from "../storyboard.json";
import { L1StageParallax } from "./engine/layers/L1StageParallax";
import { L2MidgroundType, L2PropLayer } from "./engine/layers/L2MidgroundType";
import { L3Character } from "./engine/layers/L3Character";
import { L4ForegroundParallax, L4VirtualCamera } from "./engine/layers/L4VirtualCamera";
import { L5TactileOverlay } from "./engine/layers/L5TactileOverlay";
import { easeOutCubic, isFlipActive, sampleMouthShape, unifiedAccentPulse, unwrapRhythmSync } from "./engine/rhythm";
import { getPalette, resolveScenePalette } from "./engine/tokens";
import type { SceneTransitionIn, StoryboardScene } from "./engine/types";
import type { SpriteManifest, StoryboardDoc } from "./engine/types";${spriteImport}

const storyboard = rawStoryboard as StoryboardDoc;
const sync = unwrapRhythmSync(rawSync);
const spriteManifest: SpriteManifest | null = ${spriteVal};
const TRANSITION_OVERLAP_FRAMES = 10;

function isOverlapTransition(tr?: SceneTransitionIn): boolean {
	return Boolean(tr && tr !== "cut" && tr !== "flash");
}

function getIncomingRevealStyle(tr: SceneTransitionIn | undefined, localFrame: number, sceneStartSec: number): React.CSSProperties {
	if (sceneStartSec <= 0.05 || !isOverlapTransition(tr) || localFrame >= TRANSITION_OVERLAP_FRAMES) return {};
	const trP = easeOutCubic(Math.min(1, localFrame / TRANSITION_OVERLAP_FRAMES));
	if (tr === "wipe-left" || tr === "color-blocks") return { clipPath: \`inset(0 0 0 \${((1 - trP) * 100).toFixed(2)}%)\` };
	if (tr === "wipe-up") return { clipPath: \`inset(\${((1 - trP) * 100).toFixed(2)}% 0 0 0)\` };
	if (tr === "iris") return { clipPath: \`circle(\${(trP * 125).toFixed(2)}% at 50% 50%)\` };
	if (tr === "whip") return { transform: \`translateX(\${((1 - trP) * 100).toFixed(2)}%)\` };
	return {};
}

const SceneLayer: React.FC<{ scene: StoryboardScene; startFrame: number }> = ({ scene, startFrame }) => {
	const localFrame = useCurrentFrame();
	const { fps, width, height } = useVideoConfig();
	const frame = startFrame + localFrame;
	const pulse = unifiedAccentPulse(frame, fps, sync, scene.cues, scene.startSec);
	const flipActive = isFlipActive(scene, frame, fps);
	const hasBgLayers = Boolean(scene.bgLayers && scene.bgLayers.length > 0);
	const basePalette = getPalette(scene.paletteIndex).colors;
	const palette = resolveScenePalette(getPalette(scene.paletteIndex), { flip: flipActive, silhouette: scene.characterMode === "silhouette" });
	const mouth = sampleMouthShape(frame, fps, sync, Boolean(scene.narration));
	const revealStyle = getIncomingRevealStyle(scene.transitionIn, localFrame, scene.startSec);
	return (
		<AbsoluteFill style={revealStyle}>
			<L4VirtualCamera frame={frame} fps={fps} scene={scene} sectionStartsSec={storyboard.scenes.map(s => s.startSec)} sync={sync} pulse={pulse}>
				<L1StageParallax frame={frame} fps={fps} width={width} height={height} palette={palette} variant={scene.stageVariant} pulse={pulse} bgLayers={scene.bgLayers} flipTint={hasBgLayers && flipActive} />
				<L2MidgroundType scene={scene} localFrame={localFrame} fps={fps} width={width} height={height} palette={palette} basePalette={basePalette} flipActive={flipActive} pulse={pulse} isPortrait={height > width} />
				<L3Character frame={frame} fps={fps} bpm={sync?.bpm ?? null} width={width} height={height} palette={palette} placement={scene.characterPlacement} renderer={storyboard.characterRenderer} mode={scene.characterMode ?? "normal"} shot={scene.characterShot ?? "full"} pulse={pulse} mouth={mouth} scene={scene} sync={sync} spriteManifest={spriteManifest} ${spriteSheetProp} />
				<L2PropLayer propsList={scene.propAssets} layer="front" localFrame={localFrame} fps={fps} width={width} height={height} palette={palette} pulse={pulse} isPortrait={height > width} />
				<L4ForegroundParallax frame={frame} fps={fps} width={width} height={height} palette={palette} variant={scene.foregroundVariant} layers={scene.foregroundLayers} />
			</L4VirtualCamera>
			<L5TactileOverlay frame={frame} localFrame={localFrame} fps={fps} width={width} height={height} palette={palette} mode={scene.mode} pulse={pulse} transitionIn={scene.transitionIn} sceneStartSec={scene.startSec} />
		</AbsoluteFill>
	);
};

export const Flat2dComposition: React.FC = () => {
	const { fps } = useVideoConfig();
	const totalFrames = Math.max(1, Math.round(storyboard.durationSec * fps));
	const fallbackBg = getPalette(storyboard.scenes[0]?.paletteIndex ?? 0).colors.bg;
	return (
		<AbsoluteFill style={{ backgroundColor: fallbackBg }}>
			{storyboard.scenes.map((scene, idx) => {
				const startFrame = Math.max(0, Math.round(scene.startSec * fps));
				const nextScene = storyboard.scenes[idx + 1];
				const rawEndFrame = nextScene ? Math.min(totalFrames, Math.round(nextScene.startSec * fps)) : totalFrames;
				const baseDuration = Math.max(1, rawEndFrame - startFrame);
				const nextEndFrame = nextScene ? (idx + 1 === storyboard.scenes.length - 1 ? totalFrames : Math.min(totalFrames, Math.round(nextScene.endSec * fps))) : rawEndFrame;
				const nextDuration = Math.max(0, nextEndFrame - rawEndFrame);
				const overlapFrames = nextScene && isOverlapTransition(nextScene.transitionIn)
					? Math.max(0, Math.min(TRANSITION_OVERLAP_FRAMES, totalFrames - rawEndFrame, nextDuration))
					: 0;
				const durationInFrames = Math.max(1, baseDuration + overlapFrames);
				return (
					<Sequence key={scene.id} from={startFrame} durationInFrames={durationInFrames}>
						<SceneLayer scene={scene} startFrame={startFrame} />
					</Sequence>
				);
			})}${audioTag}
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

export function buildStyleMd(
	preset: Flat2dPreset,
	mode: Flat2dMode,
	title: string,
	theme?: Flat2dTheme,
	designSystem?: Flat2dDesignSystem,
): string {
	const ds = designSystem ?? resolveDesignSystemFallback(theme, preset);
	const refsLine = ds.referenceNotes.length > 0 ? ds.referenceNotes.join(" · ") : "미지정 (주제별 레퍼런스 리서치 후 design-system.json 작성 권장)";
	return `# STYLE.md — ${title}

- **엔진**: 보편적 플랫 2D 그래픽 모션 엔진 (\`flat2d\`)
- **디자인 시스템**: \`${ds.name}\` · **프리셋**: \`${preset}\` · **기본 모드**: \`${mode}\` (씬별 혼합 가능)
- **레퍼런스 근거**: ${refsLine}
- **팔레트 규율**: \`src/engine/tokens.ts\`의 \`ColorToken\`만 참조해요 (원시 Hex/RGB 금지)
- **선·그림자·모티프**: \`strokeWidth=${ds.craft.strokeWidthPx}px\` · \`shadowOffset=${ds.craft.shadowOffsetPx}px\` · \`stageMotif=${ds.craft.stageMotif}\` · \`grain=${ds.craft.paperGrainOpacity}\`
- **5-Layer**: \`L1StageParallax\` · \`L2MidgroundType\`/\`L2PropLayer\` · \`L3Character\`(\`50% 100%\`) · \`L4VirtualCamera\` · \`L5TactileOverlay\`(사전 베이크 PNG 12fps)
- **하드 금지**: 3D/WebGL, \`Math.random\`/\`Date.now\`/\`transition:\`, \`backdrop-filter\`, \`Easing.linear\`, raw RMS 직접 바인딩
`;
}
