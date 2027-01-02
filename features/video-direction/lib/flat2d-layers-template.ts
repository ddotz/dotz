export function buildL1StageParallaxTsx(): string {
	return `import React from "react";
import { staticFile } from "remotion";
import { STROKE_WIDTH } from "../tokens";
import type { ColorToken, SceneBgLayer, StageVariant } from "../types";

type Props = { frame: number; fps: number; width: number; height: number; palette: Record<ColorToken, string>; variant: StageVariant; pulse: number; bgLayers?: readonly SceneBgLayer[]; flipTint?: boolean };

const GRID_LINE_INDICES = Array.from({ length: 64 }, (_, i) => i);
const STRIPE_INDICES = Array.from({ length: 48 }, (_, i) => i);
const CHECKER_ROW_INDICES = Array.from({ length: 12 }, (_, i) => i);
const CHECKER_COL_INDICES = Array.from({ length: 48 }, (_, i) => i);
const CITY_FAR_BLOCKS = [0.42, 0.56, 0.38, 0.62, 0.48, 0.52, 0.4, 0.58, 0.46, 0.5];
const CITY_NEAR_BLOCKS = [0.22, 0.32, 0.18, 0.36, 0.26, 0.33, 0.2, 0.28, 0.24, 0.3];

export const L1StageParallax: React.FC<Props> = ({ frame, fps, width, height, palette, variant, pulse, bgLayers, flipTint = false }) => {
	const t = frame / Math.max(1, fps);
	const driftSlow = (t * 28) % width;
	const driftMed = (t * 72) % 240;
	const pulseScale = 1 + pulse * 0.05;
	const bleedStyle: React.CSSProperties = { position: "absolute", inset: "-10%", backgroundColor: palette.bg, overflow: "hidden" };
	const canvasStyle: React.CSSProperties = { position: "absolute", inset: 0, pointerEvents: "none" };
	const groundBleed = Math.round(height * 0.1);
	const groundBase = Math.round(height * 0.14);
	const groundHeight = groundBase + groundBleed;
	const groundStyle: React.CSSProperties = { position: "absolute", left: 0, right: 0, bottom: 0, height: groundHeight, backgroundColor: palette.primary, borderTop: \`\${STROKE_WIDTH}px solid \${palette.ink}\` };

	const flowLayers = bgLayers && bgLayers.length > 0 ? bgLayers : null;
	if (flowLayers) {
		return (
			<div style={bleedStyle}>
				{flowLayers.map((layer, idx) => {
					const speed = layer.parallaxSpeed ?? (layer.depth === "mid" ? 0.36 : 0.14);
					const panX = Math.sin(t * 0.45 + idx * 0.9) * width * 0.025 * speed;
					const panY = Math.cos(t * 0.35 + idx * 0.7) * height * 0.01 * speed;
					return <img key={\`\${layer.file}-\${idx}\`} src={staticFile(layer.file)} alt="" style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", opacity: layer.opacity ?? 1, transform: \`translate3d(\${panX.toFixed(1)}px, \${panY.toFixed(1)}px, 0) scale(1.04)\` }} />;
				})}
				{flipTint ? (
					<div style={{ position: "absolute", inset: 0, backgroundColor: palette.accent, opacity: 0.12, mixBlendMode: "multiply", pointerEvents: "none" }} />
				) : null}
				<div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: Math.round(height * 0.07) + groundBleed, backgroundColor: palette.ink, opacity: 0.12 }} />
			</div>
		);
	}

	if (variant === "split-panel") {
		const splitX = Math.round(width * 0.54);
		const slab = Math.round(Math.min(width, height) * 0.22);
		return (
			<>
				<div style={bleedStyle}>
					<div style={{ position: "absolute", left: 0, top: 0, width: Math.round(width * 0.1) + splitX, height: "100%", backgroundColor: palette.bgAlt, borderRight: \`\${STROKE_WIDTH}px solid \${palette.ink}\` }} />
					<div style={{ ...groundStyle, backgroundColor: palette.bgAlt, borderTop: \`\${STROKE_WIDTH}px solid \${palette.ink}\` }} />
				</div>
				<div style={canvasStyle}>
					<div style={{ position: "absolute", left: -Math.round(width * 0.04), top: Math.round(height * 0.16), width: Math.round(width * 0.58), height: 14, backgroundColor: palette.accent, opacity: 0.16, transform: "rotate(-9deg)" }} />
					<div style={{ position: "absolute", right: Math.round(width * 0.08), top: Math.round(height * 0.14), width: slab, height: Math.round(slab * 0.34), backgroundColor: palette.highlight, opacity: 0.82, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, transform: \`rotate(-4deg) scale(\${pulseScale.toFixed(3)})\` }} />
					<div style={{ position: "absolute", right: Math.round(width * 0.13), bottom: groundBase + 28, width: Math.round(slab * 0.64), height: Math.round(slab * 0.64), borderRadius: "9999px", backgroundColor: palette.primary, opacity: 0.14, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\` }} />
				</div>
			</>
		);
	}

	if (variant === "editorial-grid") {
		const cell = 96;
		const vCount = Math.min(GRID_LINE_INDICES.length, Math.ceil(width / cell) + 2);
		const hCount = Math.min(GRID_LINE_INDICES.length, Math.ceil(height / cell) + 1);
		const sq = Math.round(Math.min(width, height) * 0.2);
		return (
			<>
				<div style={bleedStyle}>
					<div style={{ position: "absolute", right: -Math.round(width * 0.04), top: 0, width: Math.round(width * 0.42), height: "100%", backgroundColor: palette.bgAlt, opacity: 0.72, transform: "skewX(-6deg)" }} />
					<div style={{ ...groundStyle, backgroundColor: palette.bgAlt, borderTop: \`\${STROKE_WIDTH}px solid \${palette.ink}\` }} />
				</div>
				<div style={canvasStyle}>
					<svg width="100%" height="100%" viewBox={\`0 0 \${width} \${height}\`} preserveAspectRatio="none" style={{ position: "absolute", inset: 0, opacity: 0.12 }}>
						{GRID_LINE_INDICES.slice(0, vCount).map(i => <line key={\`v-\${i}\`} x1={i * cell - (driftMed % cell)} y1={0} x2={i * cell - (driftMed % cell)} y2={height} stroke={palette.ink} strokeWidth={1.5} />)}
						{GRID_LINE_INDICES.slice(0, hCount).map(i => <line key={\`h-\${i}\`} x1={0} y1={i * cell} x2={width} y2={i * cell} stroke={palette.ink} strokeWidth={1.5} />)}
					</svg>
					<div style={{ position: "absolute", right: Math.round(width * 0.07), top: Math.round(height * 0.12), width: sq, height: Math.round(sq * 0.42), backgroundColor: palette.highlight, opacity: 0.75, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, transform: \`rotate(-3deg) scale(\${pulseScale.toFixed(3)})\` }} />
					<div style={{ position: "absolute", left: Math.round(width * 0.05), top: Math.round(height * 0.24), width: 10, height: Math.round(height * 0.42), backgroundColor: palette.accent, opacity: 0.85 }} />
				</div>
			</>
		);
	}

	if (variant === "stripes") {
		const sw = 128;
		const offset = (t * 68) % (sw * 2);
		const stripeCount = Math.min(STRIPE_INDICES.length, Math.ceil((width + 900) / sw));
		return (
			<>
				<div style={bleedStyle}>
					<div style={{ position: "absolute", inset: -240, display: "flex", transform: \`rotate(-12deg) translateX(-\${offset}px)\`, opacity: 0.65 }}>
						{STRIPE_INDICES.slice(0, stripeCount).map(i => <div key={i} style={{ width: sw, height: "100%", flexShrink: 0, backgroundColor: i % 2 === 0 ? palette.bgAlt : palette.bg }} />)}
					</div>
					<div style={{ ...groundStyle, height: Math.round(height * 0.15) + groundBleed, backgroundColor: palette.bgAlt, borderTop: \`\${STROKE_WIDTH}px solid \${palette.ink}\` }} />
				</div>
				<div style={canvasStyle}>
					<div style={{ position: "absolute", left: "14%", top: Math.round(height * 0.26), width: Math.round(width * 0.72), height: Math.round(height * 0.48), borderRadius: "9999px", backgroundColor: palette.primary, opacity: 0.12, transform: \`scale(\${pulseScale.toFixed(3)})\` }} />
					<div style={{ position: "absolute", left: 0, right: 0, bottom: Math.round(height * 0.15), height: 10, backgroundColor: palette.highlight, opacity: 0.88 }} />
				</div>
			</>
		);
	}

	if (variant === "checkerboard") {
		const tile = 96;
		const cols = Math.min(CHECKER_COL_INDICES.length, Math.ceil((width * 1.24) / tile) + 2);
		const rows = Math.min(CHECKER_ROW_INDICES.length, Math.ceil((height * 0.29) / tile) + 1);
		const shift = (t * 72) % (tile * 2);
		return (
			<>
				<div style={bleedStyle}>
					<div style={{ position: "absolute", left: -shift, bottom: 0, width: cols * tile, height: Math.round(height * 0.19) + groundBleed, borderTop: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, overflow: "hidden" }}>
						{CHECKER_ROW_INDICES.slice(0, rows).map(r => (
							<div key={r} style={{ display: "flex", height: tile }}>
								{CHECKER_COL_INDICES.slice(0, cols).map(c => <div key={c} style={{ width: tile, height: tile, flexShrink: 0, backgroundColor: (r + c) % 2 === 0 ? palette.bgAlt : palette.surface, opacity: (r + c) % 2 === 0 ? 0.95 : 0.7 }} />)}
							</div>
						))}
					</div>
				</div>
				<div style={canvasStyle}>
					<div style={{ position: "absolute", left: -Math.round(width * 0.08), top: Math.round(height * 0.18), width: Math.round(width * 1.16), height: Math.round(height * 0.22), backgroundColor: palette.bgAlt, opacity: 0.85, borderTop: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, borderBottom: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, transform: "rotate(-3deg)" }} />
					<div style={{ position: "absolute", right: Math.round(width * 0.08), top: Math.round(height * 0.22), width: 108, height: 108, borderRadius: "9999px", backgroundColor: palette.accent, opacity: 0.22, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, transform: \`scale(\${pulseScale.toFixed(3)})\` }} />
					<div style={{ position: "absolute", left: 0, right: 0, bottom: Math.round(height * 0.19), height: 4, backgroundColor: palette.accent, opacity: 0.72 }} />
				</div>
			</>
		);
	}

	if (variant === "parallax-city" || variant === "parallax-sky") {
		const bw = Math.ceil((width * 1.2) / 6);
		return (
			<>
				<div style={bleedStyle}>
					<div style={{ position: "absolute", left: 0, right: 0, top: 0, height: "54%", backgroundColor: palette.bgAlt, opacity: 0.55 }} />
					<div style={{ ...groundStyle, backgroundColor: palette.bgAlt, borderTop: \`\${STROKE_WIDTH}px solid \${palette.ink}\` }} />
				</div>
				<div style={canvasStyle}>
					<div style={{ position: "absolute", right: Math.round(width * 0.12), top: Math.round(height * 0.14), width: Math.round(Math.min(width, height) * 0.24), height: Math.round(Math.min(width, height) * 0.24), borderRadius: "9999px", backgroundColor: palette.highlight, opacity: 0.55 }} />
					{variant === "parallax-city" ? (
						<>
							<div style={{ position: "absolute", left: -(driftSlow % bw), bottom: groundBase, display: "flex", alignItems: "flex-end", opacity: 0.32 }}>
								{CITY_FAR_BLOCKS.map((bh, i) => <div key={i} style={{ width: bw, height: Math.round(height * bh), flexShrink: 0, backgroundColor: palette.muted, borderLeft: \`1.5px solid \${palette.ink}\`, borderTop: \`1.5px solid \${palette.ink}\` }} />)}
							</div>
							<div style={{ position: "absolute", left: -(driftMed % bw), bottom: groundBase, display: "flex", alignItems: "flex-end" }}>
								{CITY_NEAR_BLOCKS.map((bh, i) => (
									<div key={i} style={{ width: bw, height: Math.round(height * bh), flexShrink: 0, backgroundColor: i % 2 === 0 ? palette.bgAlt : palette.primary, opacity: i % 2 === 0 ? 0.92 : 0.84, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, borderBottom: "none", display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, padding: 16, boxSizing: "border-box", alignContent: "start" }}>
										<div style={{ height: 10, backgroundColor: palette.highlight, opacity: 0.52 }} />
										<div style={{ height: 10, backgroundColor: palette.surface, opacity: 0.36 }} />
									</div>
								))}
							</div>
						</>
					) : (
						<svg width="100%" height="100%" viewBox={\`0 0 \${width} \${height}\`} preserveAspectRatio="none" style={{ position: "absolute", inset: 0 }}>
							<path d={\`M -120 \${height * 0.84} Q \${width * 0.24} \${height * 0.56} \${width * 0.54} \${height * 0.74} T \${width + 160} \${height * 0.64} L \${width + 160} \${height} L -120 \${height} Z\`} fill={palette.bgAlt} stroke={palette.ink} strokeWidth={STROKE_WIDTH} />
							<path d={\`M -120 \${height * 0.9} Q \${width * 0.34} \${height * 0.7} \${width * 0.72} \${height * 0.84} T \${width + 160} \${height * 0.74} L \${width + 160} \${height} L -120 \${height} Z\`} fill={palette.primary} opacity={0.86} stroke={palette.ink} strokeWidth={STROKE_WIDTH} />
						</svg>
					)}
				</div>
			</>
		);
	}

	return (
		<>
			<div style={bleedStyle}>
				<div style={{ ...groundStyle, backgroundColor: palette.bgAlt, borderTop: \`\${STROKE_WIDTH}px solid \${palette.ink}\` }} />
			</div>
			<div style={canvasStyle}>
				<div style={{ position: "absolute", right: -Math.round(width * 0.06), top: -Math.round(height * 0.06), width: Math.round(width * 0.44), height: Math.round(height * 0.76), backgroundColor: palette.bgAlt, opacity: 0.9, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, transform: \`rotate(-5deg) scale(\${pulseScale.toFixed(3)})\` }} />
				<div style={{ position: "absolute", left: -Math.round(width * 0.04), top: Math.round(height * 0.08), width: Math.round(width * 0.26), height: 10, backgroundColor: palette.accent, opacity: 0.86, transform: "rotate(-2deg)" }} />
				<div style={{ position: "absolute", left: Math.round(width * 0.06), bottom: groundBase, width: Math.round(width * 0.14), height: Math.round(height * 0.14), backgroundColor: palette.highlight, opacity: 0.55, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, borderBottom: "none", transform: "skewX(-8deg)" }} />
			</div>
		</>
	);
};
`;
}

export function buildL2MidgroundTypeTsx(): string {
	return `import React from "react";
import { staticFile } from "remotion";
import { easeOutCubic, springOvershoot, stepFrame } from "../rhythm";
import { BODY_FONT, CORNER_RADIUS, DISPLAY_FONT, DISPLAY_TRACKING, DISPLAY_WEIGHT, pickReadableTextColor, SHADOW_OFFSET, STROKE_WIDTH, UPPERCASE_DISPLAY } from "../tokens";
import type { ColorToken, SceneLayout, ScenePropAsset, SceneStepItem, StoryboardScene } from "../types";

type Props = { scene: StoryboardScene; localFrame: number; fps: number; width: number; height: number; palette: Record<ColorToken, string>; basePalette?: Record<ColorToken, string>; flipActive?: boolean; pulse: number; isPortrait: boolean };
type PropLayerProps = { propsList?: readonly ScenePropAsset[]; layer: "behind" | "front"; localFrame: number; fps: number; width: number; height: number; palette: Record<ColorToken, string>; pulse: number; isPortrait: boolean };

function resolveLayout(scene: StoryboardScene): SceneLayout {
	if (scene.layout) return scene.layout;
	if (scene.mode === "music") return "music-stage";
	if (scene.compare) return "split-compare";
	if (scene.steps && scene.steps.length > 0) return "step-sequence";
	if (scene.propAssets && scene.propAssets.length > 0) return "visual-metaphor";
	return "hero-stat";
}

function propPlacementStyle(
	placement: ScenePropAsset["placement"],
	width: number,
	height: number,
	isPortrait: boolean,
): React.CSSProperties {
	const boxSize = Math.round(Math.min(width, height) * (isPortrait ? 0.34 : 0.32));
	if (placement === "left") return { left: Math.round(width * 0.08), top: Math.round(height * 0.34), width: boxSize, height: boxSize };
	if (placement === "center") return { left: Math.round((width - boxSize) / 2), top: Math.round(height * 0.3), width: boxSize, height: boxSize };
	if (placement === "top-right") return { right: Math.round(width * 0.07), top: Math.round(height * 0.14), width: Math.round(boxSize * 0.85), height: Math.round(boxSize * 0.85) };
	if (placement === "bottom-left") return { left: Math.round(width * 0.07), bottom: Math.round(height * 0.18), width: Math.round(boxSize * 0.85), height: Math.round(boxSize * 0.85) };
	return { right: Math.round(width * 0.08), top: Math.round(height * 0.28), width: boxSize, height: boxSize };
}

export const L2PropLayer: React.FC<PropLayerProps> = ({ propsList, layer, localFrame, fps, width, height, palette, pulse, isPortrait }) => {
	if (!propsList || propsList.length === 0) return null;
	const filtered = propsList.filter(p => (layer === "front" ? p.behindCharacter === false : p.behindCharacter !== false));
	if (filtered.length === 0) return null;
	const localSec = localFrame / Math.max(1, fps);
	const stepped = stepFrame(localFrame, fps, 12);

	return (
		<div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
			{filtered.map((p, idx) => {
				const delay = idx * 0.12;
				const prog = Math.min(1, Math.max(0, (localSec - delay) / 0.38));
				const ent = springOvershoot(prog, 1.35);
				const entrance = p.entrance ?? "pop";
				const motion = p.motion ?? "float";
				let tx = 0;
				let ty = 0;
				let entScale = 1;
				if (entrance === "pop") entScale = 0.2 + 0.8 * ent;
				else if (entrance === "slide-up") ty += Math.round((1 - ent) * 64);
				else if (entrance === "slide-left") tx += Math.round((1 - ent) * 72);
				else if (entrance === "bounce") ty += Math.round(Math.abs(1 - ent) * -58);

				if (motion === "float") ty += Math.round(Math.sin(stepped * 0.42 + idx) * 8);
				else if (motion === "bob") ty += Math.round(Math.abs(Math.sin(stepped * 0.55 + idx)) * -10);
				else if (motion === "pulse") entScale *= 1 + pulse * 0.1;

				const scaleVal = (p.scale ?? 1) * entScale;
				return (
					<div
						key={p.id}
						style={{
							position: "absolute",
							...propPlacementStyle(p.placement, width, height, isPortrait),
							opacity: entrance === "none" ? 1 : Math.min(1, prog * 2.2),
							transform: \`translate3d(\${tx}px, \${ty}px, 0) scale(\${scaleVal.toFixed(3)})\`,
							transformOrigin: "50% 50%",
							...(p.hardShadow ? { filter: \`drop-shadow(\${SHADOW_OFFSET}px \${SHADOW_OFFSET}px 0px \${palette.ink})\` } : {}),
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
						}}
					>
						<img src={staticFile(p.file)} alt="" style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain" }} />
					</div>
				);
			})}
		</div>
	);
};

export const L2MidgroundType: React.FC<Props> = ({ scene, localFrame, fps, width, height, palette, basePalette, flipActive = false, pulse, isPortrait }) => {
	const localSec = localFrame / Math.max(1, fps);
	const stepped = stepFrame(localFrame, fps, 12);
	const enter = springOvershoot(Math.min(1, localSec / 0.42), 1.28);
	const layout = resolveLayout(scene);
	const hasBgLayers = Boolean(scene.bgLayers && scene.bgLayers.length > 0);
	const cloneCount = Math.min(4, Math.max(1, scene.cloneStack ?? 1));
	const hasHost = scene.characterPlacement === "host-left" || scene.characterPlacement === "host-right";
	const safeX = Math.round(width * 0.065);
	const safeTop = Math.round(height * (layout === "hero-stat" ? 0.055 : isPortrait ? 0.1 : 0.08));
	const contentLeft = scene.characterPlacement === "host-left" && !isPortrait ? Math.round(width * 0.36) : safeX;
	const contentRight = scene.characterPlacement === "host-right" && !isPortrait ? Math.round(width * 0.36) : safeX;
	const contentWidth = width - contentLeft - contentRight;
	const displayTransform: React.CSSProperties["textTransform"] = UPPERCASE_DISPLAY ? "uppercase" : "none";
	const callout = scene.callout;
	const statDisplay = callout?.statValue !== undefined ? Math.round(callout.statValue * easeOutCubic(Math.min(1, localSec / 0.72))).toLocaleString() : callout?.stat ?? "";

	const rawHeadlineSegments = scene.headline.split(/\\r?\\n/);
	const estimatedWrapLines = rawHeadlineSegments.reduce(
		(sum, seg) => sum + Math.max(1, Math.ceil(seg.length / (isPortrait ? 12 : 18))),
		0,
	);
	const headlineLines = Math.max(1, rawHeadlineSegments.length, estimatedWrapLines);
	const cloneScale = cloneCount <= 1 ? 1 : cloneCount === 2 ? 0.78 : cloneCount === 3 ? 0.64 : 0.54;
	const cloneGap = cloneCount >= 3 ? 2 : 4;
	const musicBaseSize = isPortrait ? Math.round(width * 0.11) : Math.round(width * 0.068);
	const topSafeBudget = Math.max(
		24,
		Math.round(height * 0.28) - (hasBgLayers ? 22 : 0) - cloneGap * Math.max(0, cloneCount - 1),
	);
	const maxFontForSafeZone = Math.max(14, Math.floor(topSafeBudget / (cloneCount * headlineLines * 0.96)));
	const musicFontSize = Math.min(
		maxFontForSafeZone,
		Math.round(musicBaseSize * (headlineLines >= 2 ? 0.72 : 1) * cloneScale),
	);
	const headlineSize = isPortrait ? Math.round(width * 0.08) : Math.round(width * 0.052);
	const softShadow = \`\${SHADOW_OFFSET}px \${SHADOW_OFFSET}px 0px \${palette.ink}\`;
	const leftCardText = pickReadableTextColor(palette.surface, [palette.ink]);
	const leftBadgeText = pickReadableTextColor(palette.muted, [palette.surface, palette.ink]);
	const rightCardText = pickReadableTextColor(palette.primary, [palette.surface, palette.ink]);
	const rightBadgeText = pickReadableTextColor(palette.highlight, [palette.ink, palette.surface]);
	const verdictText = pickReadableTextColor(palette.accent, [palette.surface, palette.ink]);
	const narrationText = pickReadableTextColor(palette.ink, [palette.surface]);
	const quoteBadgeText = pickReadableTextColor(palette.ink, [palette.highlight, palette.surface]);
	const stepBadgeEvenText = pickReadableTextColor(palette.accent, [palette.surface, palette.ink]);
	const stepBadgeOddText = pickReadableTextColor(palette.primary, [palette.surface, palette.ink]);
	const useBaseScrim = hasBgLayers && flipActive && Boolean(basePalette);
	const scrimBg = useBaseScrim ? basePalette!.bg : palette.bg;
	const topHeadlineColor = useBaseScrim ? pickReadableTextColor(scrimBg, [palette.highlight, palette.accent, basePalette!.ink]) : palette.ink;
	const topAccentColor = useBaseScrim ? pickReadableTextColor(scrimBg, [palette.accent, palette.highlight, basePalette!.accent, basePalette!.ink]) : palette.accent;
	const topSubColor = useBaseScrim ? pickReadableTextColor(scrimBg, [basePalette!.ink, palette.ink]) : palette.muted;
	const stepCardBg = useBaseScrim ? basePalette!.bg : palette.bg;
	const stepCardText = hasBgLayers ? pickReadableTextColor(stepCardBg, [palette.ink, basePalette?.ink ?? palette.ink]) : palette.ink;
	const stepDetailText = hasBgLayers ? pickReadableTextColor(stepCardBg, [basePalette?.muted ?? palette.muted, palette.muted, stepCardText]) : palette.muted;
	const topScrim = (heightPct: number) =>
		hasBgLayers ? (
			<div style={{ position: "absolute", left: "-10%", right: "-10%", top: "-10%", height: \`\${heightPct + 10}%\`, background: \`linear-gradient(180deg, \${scrimBg}ee 0%, \${scrimBg}cc 55%, \${scrimBg}00 100%)\`, pointerEvents: "none" }} />
		) : null;

	const renderBody = () => {
		if (layout === "music-stage") {
			const barBottom = Math.round(height * (isPortrait ? 0.2 : 0.12));
			const sideBarCount = 4;
			const barW = isPortrait ? 8 : 13;
			const barGap = isPortrait ? 4 : 6;
			const barEdge = isPortrait ? Math.round(width * 0.025) : safeX;
			const barAreaStyle = (side: "left" | "right"): React.CSSProperties => ({
				position: "absolute",
				[side]: barEdge,
				bottom: barBottom,
				display: "flex",
				alignItems: "flex-end",
				gap: barGap,
				height: Math.round(height * (isPortrait ? 0.12 : 0.16)),
			});
			return (
				<>
					{topScrim(34)}
					<div style={{ position: "absolute", left: safeX, right: safeX, top: Math.round(height * 0.045), display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "flex-start", gap: cloneGap, transform: \`translateY(\${Math.round((1 - enter) * 18)}px) scale(\${1 + pulse * 0.024})\` }}>
						{Array.from({ length: cloneCount }).map((_, idx) => (
							<div key={idx} style={{ fontFamily: DISPLAY_FONT, fontWeight: DISPLAY_WEIGHT, fontSize: musicFontSize, lineHeight: 0.96, letterSpacing: DISPLAY_TRACKING, textTransform: displayTransform, textAlign: "center", wordBreak: "keep-all", whiteSpace: "pre-line", color: idx === 0 ? topHeadlineColor : topAccentColor, opacity: idx === 0 ? 1 : Math.max(0.28, 0.78 - idx * 0.18) }}>{scene.headline}</div>
						))}
						{hasBgLayers ? (
							<div style={{ marginTop: 8, height: 14, display: "flex", alignItems: "flex-end", gap: 4, opacity: 0.85 }}>
								{Array.from({ length: 12 }).map((_, b) => {
									const shape = 0.25 + 0.75 * Math.abs(Math.sin((b + 1) * 0.85 + localSec * 3.1));
									return <div key={b} style={{ width: 6, height: Math.round(3 + (5 + pulse * 6) * shape), backgroundColor: b % 2 === 0 ? palette.accent : palette.primary, borderRadius: 1 }} />;
								})}
							</div>
						) : null}
					</div>
					{!hasBgLayers ? (["left", "right"] as const).map(side => (
						<div key={side} style={barAreaStyle(side)}>
							{Array.from({ length: sideBarCount }).map((_, b) => {
								const phase = side === "left" ? b + 1 : sideBarCount - b + 2;
								const shape = 0.24 + 0.76 * Math.abs(Math.sin(phase * 0.95 + localSec * 2.8));
								return <div key={b} style={{ width: barW, height: Math.round(14 + (28 + pulse * 48) * shape), backgroundColor: (b + (side === "right" ? 1 : 0)) % 2 === 0 ? palette.primary : palette.accent, opacity: 0.9, borderRadius: CORNER_RADIUS }} />;
							})}
						</div>
					)) : null}
				</>
			);
		}

		if (layout === "split-compare") {
			const cmp = scene.compare ?? { leftLabel: "이전", leftValue: "기존 방식", rightLabel: "핵심", rightValue: "새 접근" };
			const wipeP = easeOutCubic(Math.min(1, localSec / 0.45));
			const verdictScale = springOvershoot(Math.min(1, Math.max(0, (localSec - 0.32) / 0.3)), 1.35);
			if (hasBgLayers) {
				const cardW = isPortrait ? "100%" : "48%";
				return (
					<>
						{topScrim(32)}
						<div style={{ position: "absolute", left: safeX, right: safeX, top: Math.round(height * (isPortrait ? 0.065 : 0.06)), display: "flex", flexDirection: "column", alignItems: "center", gap: isPortrait ? 18 : 20 }}>
							<div style={{ fontFamily: DISPLAY_FONT, fontWeight: DISPLAY_WEIGHT, fontSize: Math.round(headlineSize * 0.72), lineHeight: 1.04, color: topHeadlineColor, wordBreak: "keep-all", letterSpacing: DISPLAY_TRACKING, textTransform: displayTransform, textAlign: "center" }}>{scene.headline}</div>
							<div style={{ position: "relative", width: isPortrait ? "92%" : "82%", display: "flex", flexDirection: isPortrait ? "column" : "row", alignItems: "stretch", justifyContent: "space-between", gap: isPortrait ? 14 : 24 }}>
								<div style={{ width: cardW, backgroundColor: \`\${palette.surface}e8\`, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, boxShadow: softShadow, borderRadius: CORNER_RADIUS, padding: isPortrait ? "18px 20px" : "22px 26px", boxSizing: "border-box", display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 10 }}>
									<div style={{ padding: "4px 12px", backgroundColor: palette.muted, color: leftBadgeText, fontFamily: BODY_FONT, fontWeight: 700, fontSize: isPortrait ? 18 : 15, letterSpacing: "0.08em", borderRadius: CORNER_RADIUS }}>{cmp.leftLabel}</div>
									<div style={{ fontFamily: DISPLAY_FONT, fontWeight: DISPLAY_WEIGHT, fontSize: isPortrait ? 34 : 36, color: leftCardText, wordBreak: "keep-all", lineHeight: 1.12, letterSpacing: DISPLAY_TRACKING }}>{cmp.leftValue}</div>
								</div>
								<div style={{ width: cardW, backgroundColor: \`\${palette.primary}ea\`, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, boxShadow: softShadow, borderRadius: CORNER_RADIUS, padding: isPortrait ? "18px 20px" : "22px 26px", boxSizing: "border-box", display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 10, clipPath: \`inset(0 \${Math.round((1 - wipeP) * 100)}% 0 0)\` }}>
									<div style={{ padding: "4px 12px", backgroundColor: palette.highlight, color: rightBadgeText, fontFamily: BODY_FONT, fontWeight: 800, fontSize: isPortrait ? 18 : 15, letterSpacing: "0.08em", borderRadius: CORNER_RADIUS }}>{cmp.rightLabel}</div>
									<div style={{ fontFamily: DISPLAY_FONT, fontWeight: DISPLAY_WEIGHT, fontSize: isPortrait ? 34 : 36, color: rightCardText, wordBreak: "keep-all", lineHeight: 1.12, letterSpacing: DISPLAY_TRACKING, transform: \`scale(\${1 + pulse * 0.025})\`, transformOrigin: "0% 50%" }}>{cmp.rightValue}</div>
								</div>
							</div>
							{cmp.verdict ? (
								<div style={{ display: "flex", justifyContent: "center", width: "100%" }}>
									<div style={{ transform: \`rotate(-2deg) scale(\${verdictScale.toFixed(3)})\`, padding: "6px 18px", backgroundColor: palette.accent, color: verdictText, fontFamily: BODY_FONT, fontWeight: 800, fontSize: isPortrait ? 19 : 17, letterSpacing: "0.04em", border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, boxShadow: softShadow, borderRadius: CORNER_RADIUS, whiteSpace: "nowrap" }}>{cmp.verdict}</div>
								</div>
							) : null}
						</div>
					</>
				);
			}
			const bleedPadX = Math.round(width * 0.1);
			return (
				<div style={{ position: "absolute", inset: "-10%" }}>
					<div style={{ position: "absolute", left: 0, top: 0, width: "50%", height: "100%", backgroundColor: palette.bgAlt, borderRight: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, display: "flex", flexDirection: "column", justifyContent: "center", alignItems: "center", padding: safeX, paddingLeft: safeX + bleedPadX, boxSizing: "border-box", gap: 18 }}>
						<div style={{ padding: "6px 16px", backgroundColor: palette.muted, color: leftBadgeText, fontFamily: BODY_FONT, fontWeight: 700, fontSize: isPortrait ? 22 : 17, letterSpacing: "0.08em", borderRadius: CORNER_RADIUS }}>{cmp.leftLabel}</div>
						<div style={{ fontFamily: DISPLAY_FONT, fontWeight: DISPLAY_WEIGHT, fontSize: isPortrait ? 46 : 54, color: pickReadableTextColor(palette.bgAlt, [palette.ink]), textAlign: "center", wordBreak: "keep-all", lineHeight: 1.1, letterSpacing: DISPLAY_TRACKING }}>{cmp.leftValue}</div>
					</div>
					<div style={{ position: "absolute", left: "50%", top: 0, width: "50%", height: "100%", backgroundColor: palette.primary, borderLeft: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, clipPath: \`inset(0 \${Math.round((1 - wipeP) * 100)}% 0 0)\`, display: "flex", flexDirection: "column", justifyContent: "center", alignItems: "center", padding: safeX, paddingRight: safeX + bleedPadX, boxSizing: "border-box", gap: 18 }}>
						<div style={{ padding: "6px 16px", backgroundColor: palette.highlight, color: rightBadgeText, fontFamily: BODY_FONT, fontWeight: 800, fontSize: isPortrait ? 22 : 17, letterSpacing: "0.08em", borderRadius: CORNER_RADIUS }}>{cmp.rightLabel}</div>
						<div style={{ fontFamily: DISPLAY_FONT, fontWeight: DISPLAY_WEIGHT, fontSize: isPortrait ? 46 : 54, color: rightCardText, textAlign: "center", wordBreak: "keep-all", lineHeight: 1.1, letterSpacing: DISPLAY_TRACKING, transform: \`scale(\${1 + pulse * 0.03})\` }}>{cmp.rightValue}</div>
					</div>
					<div style={{ position: "absolute", left: safeX + bleedPadX, right: safeX + bleedPadX, top: safeTop + Math.round(height * 0.1), textAlign: "center", fontFamily: DISPLAY_FONT, fontWeight: DISPLAY_WEIGHT, fontSize: Math.round(headlineSize * 0.68), color: leftCardText, wordBreak: "keep-all", letterSpacing: DISPLAY_TRACKING, textTransform: displayTransform }}>
						<span style={{ backgroundColor: palette.surface, padding: "8px 22px", border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, boxShadow: softShadow, borderRadius: CORNER_RADIUS }}>{scene.headline}</span>
					</div>
					{cmp.verdict ? (
						<div style={{ position: "absolute", left: "50%", bottom: Math.round(height * 0.22), transform: \`translateX(-50%) rotate(-3deg) scale(\${verdictScale.toFixed(3)})\`, padding: "10px 22px", backgroundColor: palette.accent, color: verdictText, fontFamily: BODY_FONT, fontWeight: 800, fontSize: isPortrait ? 24 : 21, letterSpacing: "0.04em", border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, boxShadow: softShadow, borderRadius: CORNER_RADIUS, whiteSpace: "nowrap" }}>{cmp.verdict}</div>
					) : null}
				</div>
			);
		}

		if (layout === "kinetic-quote") {
			const lenFactor = Math.max(0.56, Math.min(1, 14 / Math.max(8, scene.headline.length)));
			const quoteSize = Math.round(Math.min(width, height) * (isPortrait ? 0.14 : 0.16) * lenFactor);
			return (
				<>
					{topScrim(40)}
					<div style={{ position: "absolute", left: safeX, right: safeX, top: Math.round(height * 0.09), display: "flex", flexDirection: "column", alignItems: "center", gap: 14, transform: \`translateY(\${Math.round((1 - enter) * 24)}px)\` }}>
						<div style={{ padding: "5px 14px", backgroundColor: palette.ink, color: quoteBadgeText, fontFamily: BODY_FONT, fontWeight: 700, fontSize: isPortrait ? 19 : 15, letterSpacing: "0.14em", borderRadius: CORNER_RADIUS }}>{scene.label}</div>
						<div style={{ fontFamily: DISPLAY_FONT, fontWeight: DISPLAY_WEIGHT, fontSize: quoteSize, lineHeight: 0.98, letterSpacing: DISPLAY_TRACKING, textTransform: displayTransform, textAlign: "center", wordBreak: "keep-all", color: topHeadlineColor, opacity: 0.94, transform: \`scale(\${1 + pulse * 0.026})\` }}>{scene.headline}</div>
						{scene.subline ? <div style={{ fontFamily: BODY_FONT, fontWeight: 600, fontSize: isPortrait ? 25 : 23, color: leftCardText, textAlign: "center", wordBreak: "keep-all", backgroundColor: palette.surface, padding: "6px 18px", borderBottom: \`3px solid \${palette.accent}\`, borderRadius: CORNER_RADIUS }}>{scene.subline}</div> : null}
					</div>
				</>
			);
		}

		if (layout === "step-sequence") {
			const steps: SceneStepItem[] = scene.steps && scene.steps.length > 0 ? scene.steps : (callout?.bullets ?? []).map((b, i) => ({ num: String(i + 1).padStart(2, "0"), label: b }));
			return (
				<>
					{topScrim(38)}
					<div style={{ position: "absolute", left: contentLeft, width: contentWidth, top: safeTop, display: "flex", flexDirection: "column", gap: 20 }}>
						<div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
							<div style={{ fontFamily: BODY_FONT, fontWeight: 700, fontSize: isPortrait ? 18 : 15, letterSpacing: "0.14em", color: topAccentColor }}>{scene.label}</div>
							<div style={{ fontFamily: DISPLAY_FONT, fontWeight: DISPLAY_WEIGHT, fontSize: Math.round(headlineSize * 0.86), lineHeight: 1.06, letterSpacing: DISPLAY_TRACKING, textTransform: displayTransform, color: topHeadlineColor, wordBreak: "keep-all" }}>{scene.headline}</div>
						</div>
						<div style={{ display: "flex", flexDirection: "column", gap: 14, maxWidth: isPortrait ? contentWidth : Math.round(contentWidth * 0.92), ...(hasBgLayers ? { backgroundColor: \`\${stepCardBg}f2\`, padding: "14px 18px", borderRadius: CORNER_RADIUS, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\` } : {}) }}>
							{steps.map((st, idx) => {
								const itemP = springOvershoot(Math.min(1, Math.max(0, (localSec - idx * 0.24) / 0.34)), 1.22);
								return (
									<div key={idx} style={{ display: "flex", alignItems: "center", gap: 18, opacity: Math.min(1, Math.max(0, (localSec - idx * 0.24) * 4)), transform: \`translateX(\${Math.round((1 - itemP) * -28)}px)\`, borderBottom: idx < steps.length - 1 ? \`1.5px solid \${palette.bgAlt}\` : "none", paddingBottom: idx < steps.length - 1 ? 12 : 0 }}>
										<div style={{ width: 48, height: 48, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", backgroundColor: idx % 2 === 0 ? palette.accent : palette.primary, color: idx % 2 === 0 ? stepBadgeEvenText : stepBadgeOddText, fontFamily: BODY_FONT, fontWeight: 800, fontSize: 20, fontVariantNumeric: "tabular-nums", border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, boxShadow: softShadow, borderRadius: CORNER_RADIUS }}>{st.num}</div>
										<div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
											<div style={{ fontFamily: BODY_FONT, fontWeight: 800, fontSize: isPortrait ? 26 : 25, color: stepCardText, wordBreak: "keep-all", letterSpacing: "-0.02em" }}>{st.label}</div>
											{st.detail ? <div style={{ fontFamily: BODY_FONT, fontWeight: 500, fontSize: isPortrait ? 20 : 18, color: stepDetailText, wordBreak: "keep-all" }}>{st.detail}</div> : null}
										</div>
									</div>
								);
							})}
						</div>
					</div>
				</>
			);
		}

		if (layout === "visual-metaphor") {
			const hasProps = Boolean(scene.propAssets && scene.propAssets.length > 0);
			return (
				<>
					{topScrim(34)}
					<div style={{ position: "absolute", left: safeX, right: safeX, top: safeTop, display: "flex", flexDirection: "column", alignItems: hasHost ? "flex-start" : "center", gap: 10, transform: \`translateY(\${Math.round((1 - enter) * 20)}px)\` }}>
						<div style={{ padding: "5px 14px", backgroundColor: palette.accent, color: verdictText, fontFamily: BODY_FONT, fontWeight: 700, fontSize: isPortrait ? 19 : 15, letterSpacing: "0.12em", borderRadius: CORNER_RADIUS }}>{scene.label}</div>
						<div style={{ fontFamily: DISPLAY_FONT, fontWeight: DISPLAY_WEIGHT, fontSize: headlineSize, lineHeight: 1.04, letterSpacing: DISPLAY_TRACKING, textTransform: displayTransform, color: topHeadlineColor, wordBreak: "keep-all", textAlign: hasHost ? "left" : "center" }}>{scene.headline}</div>
					</div>
					{!hasProps ? (
						<div style={{ position: "absolute", right: Math.round(width * 0.1), top: Math.round(height * 0.34), width: Math.round(Math.min(width, height) * 0.28), height: Math.round(Math.min(width, height) * 0.28), transform: \`scale(\${enter.toFixed(3)}) rotate(\${Math.round(stepped * 1.5)}deg)\` }}>
							<div style={{ position: "absolute", inset: "10%", backgroundColor: palette.primary, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\`, boxShadow: softShadow, borderRadius: CORNER_RADIUS }} />
							<div style={{ position: "absolute", right: 0, top: 0, width: "44%", height: "44%", borderRadius: "9999px", backgroundColor: palette.highlight, border: \`\${STROKE_WIDTH}px solid \${palette.ink}\` }} />
						</div>
					) : null}
				</>
			);
		}

		return (
			<>
				{topScrim(38)}
				<div style={{ position: "absolute", left: contentLeft, width: contentWidth, top: safeTop, display: "flex", flexDirection: "column", alignItems: hasHost || !isPortrait ? "flex-start" : "center", gap: 10, transform: \`translateY(\${Math.round((1 - enter) * 20)}px)\` }}>
					<div style={{ display: "inline-block", padding: "4px 12px", backgroundColor: palette.ink, color: quoteBadgeText, fontFamily: BODY_FONT, fontWeight: 700, fontSize: isPortrait ? 18 : 14, letterSpacing: "0.12em", borderRadius: CORNER_RADIUS }}>{callout?.badge ?? scene.label}</div>
					<div style={{ fontFamily: DISPLAY_FONT, fontWeight: DISPLAY_WEIGHT, fontSize: Math.round(headlineSize * 0.84), lineHeight: 1.02, letterSpacing: DISPLAY_TRACKING, textTransform: displayTransform, wordBreak: "keep-all", color: topHeadlineColor }}>{scene.headline}</div>
					{statDisplay ? (
						<div style={{ display: "inline-flex", alignItems: "baseline", gap: 10, transform: \`scale(\${1 + pulse * 0.035})\`, transformOrigin: "0% 50%" }}>
							<span style={{ fontFamily: DISPLAY_FONT, fontWeight: DISPLAY_WEIGHT, fontSize: isPortrait ? 84 : 88, lineHeight: 0.9, fontVariantNumeric: "tabular-nums", letterSpacing: "-0.05em", color: palette.primary }}>{statDisplay}</span>
							{callout?.statUnit ? <span style={{ fontFamily: BODY_FONT, fontWeight: 800, fontSize: isPortrait ? 26 : 28, color: palette.accent }}>{callout.statUnit}</span> : null}
						</div>
					) : null}
					<div style={{ width: Math.max(24, Math.round(contentWidth * 0.24 * easeOutCubic(Math.min(1, localSec / 0.36)))), height: 4, backgroundColor: palette.accent }} />
					{scene.subline ? <div style={{ fontFamily: BODY_FONT, fontWeight: 600, fontSize: isPortrait ? 23 : 21, lineHeight: 1.28, wordBreak: "keep-all", color: useBaseScrim ? topSubColor : hasBgLayers ? palette.ink : palette.muted, maxWidth: contentWidth }}>{scene.subline}</div> : null}
					{callout?.bullets && callout.bullets.length > 0 ? (
						<div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 2 }}>
							{callout.bullets.map((line, i) => {
								const itemP = easeOutCubic(Math.min(1, Math.max(0, (localSec - i * 0.24) / 0.28)));
								return (
									<div key={i} style={{ display: "flex", alignItems: "center", gap: 10, opacity: itemP, transform: \`translateX(\${Math.round((1 - itemP) * -18)}px)\` }}>
										<div style={{ width: 9, height: 9, backgroundColor: i % 2 === 0 ? palette.primary : palette.accent, flexShrink: 0 }} />
										<span style={{ fontFamily: BODY_FONT, fontWeight: 600, fontSize: isPortrait ? 22 : 20, color: useBaseScrim ? topSubColor : palette.ink, wordBreak: "keep-all" }}>{line}</span>
									</div>
								);
							})}
						</div>
					) : null}
				</div>
			</>
		);
	};

	return (
		<div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
			{renderBody()}
			<L2PropLayer propsList={scene.propAssets} layer="behind" localFrame={localFrame} fps={fps} width={width} height={height} palette={palette} pulse={pulse} isPortrait={isPortrait} />
			{scene.narration ? (
				<div style={{ position: "absolute", left: safeX, right: safeX, bottom: Math.round(height * (isPortrait ? 0.14 : 0.035)), display: "flex", justifyContent: "center" }}>
					<div style={{ padding: "8px 20px", backgroundColor: palette.ink, color: narrationText, fontFamily: BODY_FONT, fontWeight: 600, fontSize: isPortrait ? 24 : 22, letterSpacing: "-0.01em", wordBreak: "keep-all", maxWidth: Math.round(width * 0.84), textAlign: "center", borderRadius: CORNER_RADIUS }}>{scene.narration}</div>
				</div>
			) : null}
		</div>
	);
};
`;
}

export function buildL4VirtualCameraTsx(): string {
	return `import React from "react";
import { staticFile } from "remotion";
import { snareDutchTiltDeg, whipPanProgress } from "../rhythm";
import type { ColorToken, ForegroundVariant, RhythmSyncData, SceneForegroundLayer, StoryboardScene } from "../types";

type CameraProps = { frame: number; fps: number; scene: StoryboardScene; sectionStartsSec: readonly number[]; sync: RhythmSyncData | null; pulse: number; children: React.ReactNode };
type FgProps = { frame: number; fps: number; width: number; height: number; palette: Record<ColorToken, string>; variant?: ForegroundVariant; layers?: readonly SceneForegroundLayer[] };

export const L4ForegroundParallax: React.FC<FgProps> = ({ frame, fps, width, height, palette, variant = "none", layers }) => {
	const t = frame / Math.max(1, fps);
	const shiftX = Math.sin(t * 0.9) * 26;
	const hasLayers = Boolean(layers && layers.length > 0);
	if (!hasLayers && variant === "none") return null;

	return (
		<div style={{ position: "absolute", inset: "-4%", pointerEvents: "none", overflow: "hidden" }}>
			{layers?.map((layer, idx) => {
				const speed = layer.parallaxSpeed ?? 1.7;
				const lx = ((t * 58 * speed) % (width * 0.12)) - width * 0.06;
				const posStyle: React.CSSProperties =
					layer.side === "left"
						? { left: -10, top: 0, width: "30%", height: "100%", objectFit: "contain", objectPosition: "left bottom" }
						: layer.side === "right"
							? { right: -10, top: 0, width: "30%", height: "100%", objectFit: "contain", objectPosition: "right bottom" }
							: { inset: 0, width: "100%", height: "100%", objectFit: "cover" };
				return (
					<img
						key={\`\${layer.file}-\${idx}\`}
						src={staticFile(layer.file)}
						alt=""
						style={{
							position: "absolute",
							...posStyle,
							opacity: layer.opacity ?? 0.9,
							transform: \`translate3d(\${(lx * (idx % 2 === 0 ? -1 : 1)).toFixed(1)}px, 0, 0)\`,
						}}
					/>
				);
			})}
			{variant === "studio-frame" ? (
				<>
					<div style={{ position: "absolute", left: 0, top: 0, width: Math.round(width * 0.032), height: "100%", backgroundColor: palette.ink, opacity: 0.78, transform: \`translateX(\${(shiftX * 0.4).toFixed(1)}px)\` }} />
					<div style={{ position: "absolute", right: 0, top: 0, width: Math.round(width * 0.032), height: "100%", backgroundColor: palette.ink, opacity: 0.78, transform: \`translateX(\${(shiftX * 0.4).toFixed(1)}px)\` }} />
					<div style={{ position: "absolute", left: 0, right: 0, top: 0, height: Math.round(height * 0.025), backgroundColor: palette.ink, opacity: 0.8 }} />
				</>
			) : null}
			{variant === "speed-bars" ? (
				<>
					<div style={{ position: "absolute", left: 0, top: "44%", width: Math.round(width * 0.068), height: 7, backgroundColor: palette.ink, opacity: 0.72, transform: \`skewX(-24deg) translateX(\${(shiftX * 0.45).toFixed(1)}px)\` }} />
					<div style={{ position: "absolute", left: 0, top: "51%", width: Math.round(width * 0.062), height: 5, backgroundColor: palette.accent, opacity: 0.76, transform: \`skewX(-24deg) translateX(\${(shiftX * 0.35).toFixed(1)}px)\` }} />
					<div style={{ position: "absolute", right: 0, top: "62%", width: Math.round(width * 0.072), height: 8, backgroundColor: palette.accent, opacity: 0.76, transform: \`skewX(-24deg) translateX(\${(-shiftX * 0.45).toFixed(1)}px)\` }} />
					<div style={{ position: "absolute", right: 0, top: "69%", width: Math.round(width * 0.06), height: 5, backgroundColor: palette.ink, opacity: 0.68, transform: \`skewX(-24deg) translateX(\${(-shiftX * 0.35).toFixed(1)}px)\` }} />
				</>
			) : null}
			{variant === "botanical-edge" ? (
				<svg width="100%" height="100%" viewBox={\`0 0 \${width} \${height}\`} style={{ position: "absolute", inset: 0, transform: \`translate3d(\${(shiftX * 0.8).toFixed(1)}px, 0, 0)\` }}>
					<path d={\`M 0 \${height * 0.3} Q \${width * 0.08} \${height * 0.42} 0 \${height * 0.58} Z\`} fill={palette.ink} opacity={0.86} />
					<path d={\`M \${width} \${height * 0.18} Q \${width * 0.91} \${height * 0.34} \${width} \${height * 0.48} Z\`} fill={palette.ink} opacity={0.86} />
				</svg>
			) : null}
			{variant === "stage-lights" ? (
				<>
					<div style={{ position: "absolute", left: "2%", top: -18, width: 64, height: 36, backgroundColor: palette.ink, borderRadius: "0 0 14px 14px", transform: \`rotate(-16deg) translateX(\${(shiftX * 0.5).toFixed(1)}px)\` }} />
					<div style={{ position: "absolute", right: "2%", top: -18, width: 64, height: 36, backgroundColor: palette.ink, borderRadius: "0 0 14px 14px", transform: \`rotate(16deg) translateX(\${(shiftX * 0.5).toFixed(1)}px)\` }} />
					<div style={{ position: "absolute", left: -12, bottom: -12, width: 44, height: Math.round(height * 0.28), backgroundColor: palette.ink, opacity: 0.84 }} />
					<div style={{ position: "absolute", right: -12, bottom: -12, width: 44, height: Math.round(height * 0.28), backgroundColor: palette.ink, opacity: 0.84 }} />
				</>
			) : null}
			{variant === "city-poles" ? (
				<>
					<div style={{ position: "absolute", left: Math.round(width * 0.025), top: 0, width: 16, height: "100%", backgroundColor: palette.ink, opacity: 0.85, transform: \`translateX(\${(-shiftX * 1.3).toFixed(1)}px)\` }} />
					<div style={{ position: "absolute", right: Math.round(width * 0.03), top: "18%", width: 12, height: "82%", backgroundColor: palette.ink, opacity: 0.72, transform: \`translateX(\${(-shiftX * 1.8).toFixed(1)}px)\` }} />
				</>
			) : null}
		</div>
	);
};

export const L4VirtualCamera: React.FC<CameraProps> = ({ frame, fps, scene, sectionStartsSec, sync, pulse, children }) => {
	const t = frame / Math.max(1, fps);
	const isMusic = scene.mode === "music";
	const focus = scene.cameraFocus ?? { x: 0, y: 0, zoom: 1 };
	const snareTilt = isMusic && sync ? snareDutchTiltDeg(frame, fps, sync.snareOnsetsSec, 2.4) : 0;
	const cueTilt = scene.cues.reduce((acc, cue) => {
		if (cue.kind !== "tilt") return acc;
		const dt = t - (scene.startSec + cue.atSec);
		return dt < 0 || dt > 0.5 ? acc : acc + Math.exp(-dt / 0.16) * 2.1;
	}, 0);
	const totalRot = snareTilt + cueTilt;
	const whip = whipPanProgress(frame, fps, sectionStartsSec, 0.18);
	const overscan = 1 + Math.abs(totalRot) * 0.02 + Math.abs(whip) * 0.09;
	const zoom = (focus.zoom + (isMusic ? pulse * 0.065 : pulse * 0.032)) * overscan;
	const driftX = Math.sin(t * 0.9) * (isMusic ? 10 : 6) + focus.x + whip * 64;
	const driftY = Math.cos(t * 0.7) * (isMusic ? 7 : 4) + focus.y;
	return (
		<div style={{ position: "absolute", inset: 0, overflow: "hidden" }}>
			<div style={{ position: "absolute", inset: 0, overflow: "visible", transformOrigin: "50% 50%", transform: \`translate3d(\${driftX.toFixed(1)}px, \${driftY.toFixed(1)}px, 0) scale(\${zoom.toFixed(4)}) rotate(\${totalRot.toFixed(2)}deg)\` }}>
				{children}
			</div>
		</div>
	);
};
`;
}

export function buildL5TactileOverlayTsx(): string {
	return `import React from "react";
import { staticFile } from "remotion";
import { easeOutCubic, stepFrame } from "../rhythm";
import { ENGINE_PRESET, OVERLAY_WHITE, PAPER_GRAIN_OPACITY, STAGE_MOTIF } from "../tokens";
import type { ColorToken, Flat2dMode, SceneTransitionIn } from "../types";

type Props = { frame: number; localFrame: number; fps: number; width: number; height: number; palette: Record<ColorToken, string>; mode: Flat2dMode; pulse: number; flash?: boolean; transitionIn?: SceneTransitionIn; sceneStartSec?: number };

export const L5TactileOverlay: React.FC<Props> = ({ frame, localFrame, fps, width, height, palette, mode, pulse, flash = false, transitionIn = "cut", sceneStartSec = 0 }) => {
	const stepped = stepFrame(frame, fps, 12);
	const gx = (stepped * 37) % 128;
	const gy = (stepped * 61) % 128;
	const isDoodle = ENGINE_PRESET === "doodle";
	const showRegMarks = STAGE_MOTIF === "ruled-editorial" || STAGE_MOTIF === "fine-grid";
	const showHalftone = STAGE_MOTIF === "halftone-dots" || STAGE_MOTIF === "ruled-editorial" || STAGE_MOTIF === "fine-grid";
	const showVignette = STAGE_MOTIF === "warm-vignette";
	const showDiagonal = STAGE_MOTIF === "diagonal-grain";
	const localSec = localFrame / Math.max(1, fps);
	const trDur = 10 / Math.max(1, fps);
	const trActive = sceneStartSec > 0.05 && transitionIn !== "cut" && localSec < trDur;
	const trP = trActive ? easeOutCubic(Math.min(1, localSec / trDur)) : 1;
	const showImpact = pulse > 0.54;
	const showFlash = flash || (trActive && transitionIn === "flash" && localFrame < 2);
	const rayAngleBase = (stepped % 6) * 15;
	const markLen = 18;
	const markPad = 24;

	return (
		<div style={{ position: "absolute", inset: 0, pointerEvents: "none", overflow: "hidden" }}>
			{PAPER_GRAIN_OPACITY > 0 ? (
				<div style={{ position: "absolute", inset: -128, backgroundImage: \`url(\${staticFile("textures/paper-grain-0.png")})\`, backgroundRepeat: "repeat", backgroundPosition: \`\${gx}px \${gy}px\`, mixBlendMode: "multiply", opacity: PAPER_GRAIN_OPACITY }} />
			) : null}
			{showHalftone ? (
				<div style={{ position: "absolute", inset: 0, backgroundImage: \`url(\${staticFile("textures/halftone-0.png")})\`, backgroundRepeat: "repeat", backgroundPosition: \`\${-gx}px \${gy}px\`, mixBlendMode: "multiply", opacity: 0.05 }} />
			) : null}
			{showVignette ? (
				<div style={{ position: "absolute", inset: 0, background: \`radial-gradient(ellipse at center, \${palette.ink}00 58%, \${palette.ink}22 100%)\` }} />
			) : null}
			{showDiagonal ? (
				<div style={{ position: "absolute", inset: -64, backgroundImage: \`repeating-linear-gradient(-45deg, \${palette.ink}0c 0px, \${palette.ink}0c 2px, \${palette.ink}00 2px, \${palette.ink}00 18px)\`, opacity: 0.65 }} />
			) : null}
			{showRegMarks ? (
				<svg width={width} height={height} style={{ position: "absolute", inset: 0, opacity: 0.28 }}>
					<path d={\`M \${markPad} \${markPad + markLen} L \${markPad} \${markPad} L \${markPad + markLen} \${markPad}\`} fill="none" stroke={palette.ink} strokeWidth={2} />
					<path d={\`M \${width - markPad - markLen} \${markPad} L \${width - markPad} \${markPad} L \${width - markPad} \${markPad + markLen}\`} fill="none" stroke={palette.ink} strokeWidth={2} />
					<path d={\`M \${markPad} \${height - markPad - markLen} L \${markPad} \${height - markPad} L \${markPad + markLen} \${height - markPad}\`} fill="none" stroke={palette.ink} strokeWidth={2} />
					<path d={\`M \${width - markPad - markLen} \${height - markPad} L \${width - markPad} \${height - markPad} L \${width - markPad} \${height - markPad - markLen}\`} fill="none" stroke={palette.ink} strokeWidth={2} />
				</svg>
			) : null}
			{showImpact ? (
				<>
					<div style={{ position: "absolute", inset: 10, border: \`2px solid \${palette.accent}\`, opacity: 0.36, transform: "translate3d(2px, -2px, 0)" }} />
					<div style={{ position: "absolute", inset: 10, border: \`2px solid \${palette.highlight}\`, opacity: 0.28, transform: "translate3d(-2px, 2px, 0)" }} />
					<svg width={width} height={height} style={{ position: "absolute", inset: 0 }}>
						{Array.from({ length: mode === "music" ? 8 : 4 }).map((_, i) => {
							const angle = ((i * (360 / (mode === "music" ? 8 : 4)) + rayAngleBase) * Math.PI) / 180;
							const r0 = Math.min(width, height) * 0.43;
							const r1 = Math.min(width, height) * 0.54;
							const cx = width * 0.5;
							const cy = height * 0.5;
							return (
								<line
									key={i}
									x1={cx + Math.cos(angle) * r0}
									y1={cy + Math.sin(angle) * r0}
									x2={cx + Math.cos(angle) * r1}
									y2={cy + Math.sin(angle) * r1}
									stroke={i % 2 === 0 ? palette.accent : palette.highlight}
									strokeWidth={2}
									strokeLinecap="round"
									opacity={Math.min(0.65, (pulse - 0.35) * 1.1)}
								/>
							);
						})}
					</svg>
				</>
			) : null}
			{isDoodle && pulse > 0.4 ? (
				<svg width={width} height={height} style={{ position: "absolute", inset: 0, opacity: 0.65 }}>
					<line x1={width * 0.1} y1={height * 0.18} x2={width * 0.135} y2={height * 0.145} stroke={palette.accent} strokeWidth={2.5} strokeLinecap="round" />
					<line x1={width * 0.9} y1={height * 0.2} x2={width * 0.865} y2={height * 0.165} stroke={palette.primary} strokeWidth={2.5} strokeLinecap="round" />
					<circle cx={width * 0.12} cy={height * 0.72} r={7} fill="none" stroke={palette.highlight} strokeWidth={2.5} />
				</svg>
			) : null}
			{trActive && transitionIn === "wipe-left" ? (
				<>
					<div style={{ position: "absolute", top: 0, bottom: 0, left: \`\${((1 - trP) * 100).toFixed(2)}%\`, width: 10, backgroundColor: palette.accent, opacity: 1 - trP * 0.4 }} />
					<div style={{ position: "absolute", top: 0, bottom: 0, left: \`calc(\${((1 - trP) * 100).toFixed(2)}% + 10px)\`, width: 4, backgroundColor: palette.ink, opacity: 1 - trP * 0.6 }} />
				</>
			) : null}
			{trActive && transitionIn === "wipe-up" ? (
				<div style={{ position: "absolute", left: 0, right: 0, top: \`\${((1 - trP) * 100).toFixed(2)}%\`, height: 10, backgroundColor: palette.accent, opacity: 1 - trP * 0.4 }} />
			) : null}
			{trActive && transitionIn === "iris" ? (
				<div style={{ position: "absolute", left: "50%", top: "50%", width: \`\${(trP * 250).toFixed(2)}%\`, aspectRatio: "1 / 1", borderRadius: "9999px", border: \`14px solid \${palette.accent}\`, transform: "translate(-50%, -50%)", boxSizing: "border-box", opacity: 1 - trP * 0.7 }} />
			) : null}
			{trActive && transitionIn === "color-blocks" ? (
				<>
					<div style={{ position: "absolute", top: 0, bottom: 0, left: \`\${((1 - trP) * 100).toFixed(2)}%\`, width: 22, backgroundColor: palette.ink, opacity: (1 - trP) * 0.9 }} />
					<div style={{ position: "absolute", top: 0, bottom: 0, left: \`calc(\${((1 - trP) * 100).toFixed(2)}% + 20px)\`, width: 14, backgroundColor: palette.accent, opacity: (1 - trP) * 0.9 }} />
					<div style={{ position: "absolute", top: 0, bottom: 0, left: \`calc(\${((1 - trP) * 100).toFixed(2)}% + 34px)\`, width: 10, backgroundColor: palette.highlight, opacity: (1 - trP) * 0.9 }} />
				</>
			) : null}
			{trActive && transitionIn === "whip" ? (
				<>
					{[0.18, 0.44, 0.72].map((yp, i) => (
						<div key={i} style={{ position: "absolute", left: 0, top: \`\${Math.round(yp * 100)}%\`, width: "100%", height: 18, backgroundColor: i % 2 === 0 ? palette.accent : palette.ink, opacity: 1 - trP, transform: \`translateX(\${((1 - trP) * (i % 2 === 0 ? 1 : -1) * 40).toFixed(1)}%)\` }} />
					))}
				</>
			) : null}
			{showFlash ? <div style={{ position: "absolute", inset: 0, backgroundColor: OVERLAY_WHITE, opacity: 0.42 }} /> : null}
		</div>
	);
};
`;
}
