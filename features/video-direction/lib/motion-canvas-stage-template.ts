export function buildHybridStageTs(): string {
	return `import { drawSafeZoneOverlay, getSafeZoneRect, type SafeZoneFormatId } from "./safe-zones.ts";
import { breathe, clamp01, easeOutBack, easeOutElastic, OUTLINE_WIDTH, PALETTE, squashStretch } from "./theme.ts";

export type SpectralFrame = {
	frame: number;
	t: number;
	rms: number;
	bass: number;
	mid: number;
	high: number;
	onset: number;
	beatPhase: number;
	chroma12: number[];
	dominantPitchClass: number;
};

export type StageSection = {
	id: string;
	startSec: number;
	endSec: number;
	pose: string;
	label: string;
};

export type StageConfig = {
	preset: "comic-music" | "editorial-promo";
	format: SafeZoneFormatId;
	width: number;
	height: number;
	fps: number;
	title: string;
	subtitle: string;
	artist: string;
	audio: { clipStartSec: number; clipDurationSec: number; preserveMaster: boolean };
	safeZone: { showDebugOverlay: boolean };
	assets: { lightTintHex: string; characterOutlinePx: number };
	sections: StageSection[];
	notation: { enabled: boolean; barsVisible: number; notesPerBar: number; playheadColor: string };
	cta: { badge: string; headline: string; subline: string; urlHint: string };
};

export type LoadedStageAssets = {
	background: HTMLImageElement | null;
	poses: Record<string, HTMLImageElement | null>;
};

const WHITE_PCS = [0, 2, 4, 5, 7, 9, 11];
const BLACK_KEY_OFFSETS: Array<{ pc: number; afterWhite: number }> = [
	{ pc: 1, afterWhite: 0 },
	{ pc: 3, afterWhite: 1 },
	{ pc: 6, afterWhite: 3 },
	{ pc: 8, afterWhite: 4 },
	{ pc: 10, afterWhite: 5 },
];

function drawRoundedRect(
	ctx: CanvasRenderingContext2D,
	x: number,
	y: number,
	w: number,
	h: number,
	r: number,
): void {
	const radius = Math.min(r, w / 2, h / 2);
	ctx.beginPath();
	ctx.moveTo(x + radius, y);
	ctx.arcTo(x + w, y, x + w, y + h, radius);
	ctx.arcTo(x + w, y + h, x, y + h, radius);
	ctx.arcTo(x, y + h, x, y, radius);
	ctx.arcTo(x, y, x + w, y, radius);
	ctx.closePath();
}

function drawBackgroundParallax(
	ctx: CanvasRenderingContext2D,
	cfg: StageConfig,
	bg: HTMLImageElement | null,
	t: number,
	sf: SpectralFrame,
): void {
	const { width, height } = cfg;
	const grad = ctx.createLinearGradient(0, 0, 0, height);
	grad.addColorStop(0, PALETTE.bgTop);
	grad.addColorStop(1, PALETTE.bgBottom);
	ctx.fillStyle = grad;
	ctx.fillRect(0, 0, width, height);

	const driftX = Math.sin(t * 0.45) * width * 0.012;
	const driftY = Math.cos(t * 0.35) * height * 0.008 - sf.bass * 6;
	const zoom = 1.05 + sf.bass * 0.018 + (breathe(t, 4.8, 0.01) - 1);

	if (bg && bg.naturalWidth > 0) {
		ctx.save();
		ctx.translate(width / 2 + driftX, height / 2 + driftY);
		ctx.scale(zoom, zoom);
		const scale = Math.max(width / bg.naturalWidth, height / bg.naturalHeight);
		const dw = bg.naturalWidth * scale;
		const dh = bg.naturalHeight * scale;
		ctx.drawImage(bg, -dw / 2, -dh / 2, dw, dh);
		ctx.restore();
	} else {
		ctx.save();
		ctx.fillStyle = cfg.assets.lightTintHex;
		ctx.globalAlpha = 0.16;
		ctx.beginPath();
		ctx.arc(width * 0.78 + driftX, height * 0.22 + driftY, Math.min(width, height) * 0.28, 0, Math.PI * 2);
		ctx.fill();
		ctx.restore();
	}

	const scrim = ctx.createLinearGradient(0, height * 0.45, 0, height);
	scrim.addColorStop(0, "rgba(0, 0, 0, 0)");
	scrim.addColorStop(1, PALETTE.scrim);
	ctx.fillStyle = scrim;
	ctx.fillRect(0, 0, width, height);
}

function resolveSection(sections: StageSection[], t: number): { section: StageSection; elapsed: number } {
	for (const sec of sections) {
		if (t >= sec.startSec && t < sec.endSec) {
			return { section: sec, elapsed: Math.max(0, t - sec.startSec) };
		}
	}
	const fallback = sections[sections.length - 1] ?? {
		id: "main",
		startSec: 0,
		endSec: 999,
		pose: "idle",
		label: "MAIN",
	};
	return { section: fallback, elapsed: Math.max(0, t - fallback.startSec) };
}

function drawCharacterLayer(
	ctx: CanvasRenderingContext2D,
	cfg: StageConfig,
	poses: Record<string, HTMLImageElement | null>,
	t: number,
	sf: SpectralFrame,
	anchorX: number,
	groundY: number,
	targetH: number,
): void {
	const { section, elapsed } = resolveSection(cfg.sections, t);
	const swapProgress = clamp01(elapsed / 0.42);
	const swapBounce = easeOutElastic(swapProgress);
	const pulse = Math.pow(1 - sf.beatPhase, 2) * sf.rms;
	const sq = squashStretch(Math.max(sf.onset * 0.85, pulse * 0.55), 0.11);
	const idleScale = breathe(t, 2.8, 0.018);
	const liftY = Math.max(0, sf.bass * 18 + sf.onset * 22);
	const tiltRad = Math.sin(t * 2.4) * 0.025 + (sf.dominantPitchClass - 5.5) * 0.004;

	ctx.save();
	const shadowScale = Math.max(0.65, 1 - liftY / 140);
	ctx.fillStyle = "rgba(18, 16, 26, 0.34)";
	ctx.beginPath();
	ctx.ellipse(anchorX, groundY + 6, targetH * 0.24 * shadowScale, targetH * 0.045 * shadowScale, 0, 0, Math.PI * 2);
	ctx.fill();

	const rim = ctx.createRadialGradient(anchorX, groundY - targetH * 0.55, targetH * 0.08, anchorX, groundY - targetH * 0.55, targetH * 0.52);
	rim.addColorStop(0, PALETTE.rimLight);
	rim.addColorStop(1, "rgba(255, 224, 153, 0)");
	ctx.globalAlpha = 0.24 + sf.mid * 0.18;
	ctx.fillStyle = rim;
	ctx.beginPath();
	ctx.arc(anchorX, groundY - targetH * 0.55, targetH * 0.52, 0, Math.PI * 2);
	ctx.fill();
	ctx.globalAlpha = 1;

	ctx.translate(anchorX, groundY - liftY);
	ctx.rotate(tiltRad);
	ctx.scale(sq.scaleX * (0.92 + 0.08 * swapBounce), sq.scaleY * idleScale * (0.92 + 0.08 * swapBounce));

	const img = poses[section.pose] ?? poses.idle ?? null;
	if (img && img.naturalWidth > 0) {
		const aspect = img.naturalWidth / img.naturalHeight;
		const dw = targetH * aspect;
		ctx.shadowColor = cfg.assets.lightTintHex;
		ctx.shadowBlur = 18;
		ctx.drawImage(img, -dw / 2, -targetH, dw, targetH);
		ctx.shadowBlur = 0;
		ctx.globalCompositeOperation = "source-atop";
		ctx.fillStyle = cfg.assets.lightTintHex;
		ctx.globalAlpha = 0.12 + sf.high * 0.06;
		ctx.fillRect(-dw / 2, -targetH, dw, targetH);
		ctx.globalCompositeOperation = "source-over";
	} else {
		const headR = targetH * 0.22;
		const bodyW = targetH * 0.34;
		const bodyH = targetH * 0.44;
		ctx.fillStyle = PALETTE.cream;
		ctx.strokeStyle = PALETTE.ink;
		ctx.lineWidth = cfg.assets.characterOutlinePx || OUTLINE_WIDTH;
		drawRoundedRect(ctx, -bodyW / 2, -bodyH, bodyW, bodyH, bodyW * 0.38);
		ctx.fill();
		ctx.stroke();
		ctx.beginPath();
		ctx.arc(0, -bodyH - headR * 0.72, headR, 0, Math.PI * 2);
		ctx.fillStyle = PALETTE.accent;
		ctx.fill();
		ctx.stroke();
		ctx.fillStyle = PALETTE.ink;
		ctx.beginPath();
		ctx.arc(-headR * 0.32, -bodyH - headR * 0.78, headR * 0.11, 0, Math.PI * 2);
		ctx.arc(headR * 0.32, -bodyH - headR * 0.78, headR * 0.11, 0, Math.PI * 2);
		ctx.fill();
	}
	ctx.restore();
}

function drawChromaKeyboard(
	ctx: CanvasRenderingContext2D,
	x: number,
	y: number,
	width: number,
	height: number,
	sf: SpectralFrame,
): void {
	const octaves = 2;
	const whiteCount = WHITE_PCS.length * octaves;
	const keyW = width / whiteCount;
	const blackW = keyW * 0.62;
	const blackH = height * 0.62;

	ctx.save();
	drawRoundedRect(ctx, x - 8, y - 8, width + 16, height + 16, 16);
	ctx.fillStyle = PALETTE.ink;
	ctx.fill();

	for (let oct = 0; oct < octaves; oct++) {
		for (let i = 0; i < WHITE_PCS.length; i++) {
			const pc = WHITE_PCS[i]!;
			const energy = sf.chroma12[pc] ?? 0;
			const active = energy > 0.42 || (pc === sf.dominantPitchClass && sf.rms > 0.08);
			const kx = x + (oct * 7 + i) * keyW;
			const dip = active ? Math.round(energy * 6) : 0;
			drawRoundedRect(ctx, kx + 1, y + dip, keyW - 2, height - dip, 6);
			ctx.fillStyle = active ? PALETTE.keyActive : PALETTE.keyWhite;
			ctx.fill();
			ctx.strokeStyle = PALETTE.ink;
			ctx.lineWidth = Math.max(2, OUTLINE_WIDTH - 1);
			ctx.stroke();
		}
	}

	for (let oct = 0; oct < octaves; oct++) {
		for (const bk of BLACK_KEY_OFFSETS) {
			const energy = sf.chroma12[bk.pc] ?? 0;
			const active = energy > 0.42 || (bk.pc === sf.dominantPitchClass && sf.rms > 0.08);
			const kx = x + (oct * 7 + bk.afterWhite + 1) * keyW - blackW / 2;
			const dip = active ? Math.round(energy * 5) : 0;
			drawRoundedRect(ctx, kx, y + dip, blackW, blackH, 5);
			ctx.fillStyle = active ? PALETTE.keyActiveBlack : PALETTE.keyBlack;
			ctx.fill();
			ctx.strokeStyle = PALETTE.ink;
			ctx.lineWidth = Math.max(2, OUTLINE_WIDTH - 2);
			ctx.stroke();
		}
	}
	ctx.restore();
}

function drawStaffNotation(
	ctx: CanvasRenderingContext2D,
	cfg: StageConfig,
	x: number,
	y: number,
	width: number,
	height: number,
	t: number,
	sf: SpectralFrame,
): void {
	if (!cfg.notation.enabled) return;
	const drawProgress = clamp01(t / 0.9);
	const bars = Math.max(1, cfg.notation.barsVisible);
	const totalNotes = bars * Math.max(2, cfg.notation.notesPerBar);
	const lineGap = Math.max(18, Math.round(height / 7.5));
	const staffTop = y + (height - lineGap * 4) / 2;
	const padX = 36;
	const innerW = Math.max(80, width - padX * 2);

	ctx.save();
	drawRoundedRect(ctx, x, y, width, height, 20);
	ctx.fillStyle = PALETTE.cream;
	ctx.fill();
	ctx.strokeStyle = PALETTE.ink;
	ctx.lineWidth = OUTLINE_WIDTH;
	ctx.stroke();

	ctx.strokeStyle = PALETTE.ink;
	ctx.lineWidth = Math.max(2.5, OUTLINE_WIDTH * 0.55);
	const endX = x + padX + innerW * easeOutBack(drawProgress, 0.45);
	for (let i = 0; i < 5; i++) {
		const ly = staffTop + i * lineGap;
		ctx.beginPath();
		ctx.moveTo(x + padX, ly);
		ctx.lineTo(Math.min(x + width - padX, endX), ly);
		ctx.stroke();
	}

	const barStep = innerW / bars;
	for (let b = 0; b <= bars; b++) {
		const bx = x + padX + b * barStep;
		if (bx <= endX) {
			ctx.beginPath();
			ctx.moveTo(bx, staffTop);
			ctx.lineTo(bx, staffTop + lineGap * 4);
			ctx.stroke();
		}
	}

	const cycleDuration = Math.max(1.5, bars * 2.0);
	const cyclePos = (t % cycleDuration) / cycleDuration;
	const playheadX = x + padX + innerW * cyclePos;

	for (let n = 0; n < totalNotes; n++) {
		const frac = (n + 0.5) / totalNotes;
		const nx = x + padX + innerW * frac;
		if (nx > endX) continue;
		const stepShift = (sf.dominantPitchClass + n * 2) % 7;
		const ny = staffTop + lineGap * 4 - stepShift * (lineGap * 0.5);
		const nearPlayhead = Math.abs(nx - playheadX) < innerW / (totalNotes * 1.4);
		const headRx = Math.max(11, lineGap * 0.62) * (nearPlayhead ? 1.18 : 1);
		const headRy = Math.max(8, lineGap * 0.44) * (nearPlayhead ? 1.18 : 1);

		ctx.save();
		ctx.translate(nx, ny);
		ctx.rotate(-0.28);
		ctx.fillStyle = nearPlayhead ? cfg.notation.playheadColor : PALETTE.ink;
		ctx.beginPath();
		ctx.ellipse(0, 0, headRx, headRy, 0, 0, Math.PI * 2);
		ctx.fill();
		ctx.restore();

		ctx.strokeStyle = nearPlayhead ? cfg.notation.playheadColor : PALETTE.ink;
		ctx.lineWidth = Math.max(3, OUTLINE_WIDTH * 0.65);
		ctx.beginPath();
		ctx.moveTo(nx + headRx * 0.8, ny);
		ctx.lineTo(nx + headRx * 0.8, ny - lineGap * 2.4);
		ctx.stroke();
	}

	ctx.strokeStyle = cfg.notation.playheadColor || PALETTE.playhead;
	ctx.lineWidth = Math.max(4, OUTLINE_WIDTH);
	ctx.shadowColor = cfg.notation.playheadColor || PALETTE.playhead;
	ctx.shadowBlur = 12;
	ctx.beginPath();
	ctx.moveTo(playheadX, staffTop - lineGap * 0.8);
	ctx.lineTo(playheadX, staffTop + lineGap * 4.8);
	ctx.stroke();
	ctx.restore();
}

export function renderHybridStage(
	ctx: CanvasRenderingContext2D,
	cfg: StageConfig,
	assets: LoadedStageAssets,
	frameIdx: number,
	spectralFrames: readonly SpectralFrame[],
	opts: { debugSafeZone?: boolean } = {},
): void {
	const t = frameIdx / cfg.fps;
	const sf: SpectralFrame = spectralFrames[frameIdx] ?? {
		frame: frameIdx,
		t,
		rms: 0.25,
		bass: 0.2,
		mid: 0.25,
		high: 0.15,
		onset: 0,
		beatPhase: (t * 2) % 1,
		chroma12: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
		dominantPitchClass: 0,
	};
	const safe = getSafeZoneRect(cfg.format, cfg.width, cfg.height);
	const isVertical = cfg.height > cfg.width;

	drawBackgroundParallax(ctx, cfg, assets.background, t, sf);

	ctx.save();
	const badgeScale = easeOutBack(clamp01(t / 0.55));
	ctx.translate(safe.x, safe.y);
	ctx.scale(badgeScale, badgeScale);
	const badgeW = Math.min(safe.width, isVertical ? safe.width * 0.92 : 620);
	const badgeH = isVertical ? 116 : 96;
	drawRoundedRect(ctx, 0, 0, badgeW, badgeH, 20);
	ctx.fillStyle = PALETTE.cream;
	ctx.fill();
	ctx.strokeStyle = PALETTE.ink;
	ctx.lineWidth = OUTLINE_WIDTH;
	ctx.stroke();
	ctx.fillStyle = PALETTE.ink;
	ctx.font = \`800 \${isVertical ? 40 : 34}px "Apple SD Gothic Neo", "Pretendard", system-ui, sans-serif\`;
	ctx.fillText(cfg.title, 26, isVertical ? 52 : 46);
	ctx.fillStyle = PALETTE.secondary;
	ctx.font = \`600 \${isVertical ? 24 : 22}px "Apple SD Gothic Neo", "Pretendard", system-ui, sans-serif\`;
	ctx.fillText(\`\${cfg.subtitle} · \${cfg.cta.badge}\`, 26, isVertical ? 92 : 78);
	ctx.restore();

	if (isVertical) {
		const charGroundY = safe.y + safe.height * 0.56;
		drawCharacterLayer(ctx, cfg, assets.poses, t, sf, safe.x + safe.width * 0.5, charGroundY, safe.height * 0.36);
		const staffY = safe.y + safe.height * 0.6;
		const staffH = Math.round(safe.height * 0.16);
		drawStaffNotation(ctx, cfg, safe.x, staffY, safe.width, staffH, t, sf);
		const keysY = staffY + staffH + 22;
		const keysH = Math.min(180, safe.y + safe.height - keysY);
		drawChromaKeyboard(ctx, safe.x + 8, keysY, safe.width - 16, Math.max(96, keysH), sf);
	} else {
		const charGroundY = safe.y + safe.height * 0.94;
		drawCharacterLayer(ctx, cfg, assets.poses, t, sf, safe.x + safe.width * 0.22, charGroundY, safe.height * 0.68);
		const rightX = safe.x + safe.width * 0.44;
		const rightW = safe.width * 0.56;
		const staffY = safe.y + safe.height * 0.2;
		const staffH = Math.round(safe.height * 0.34);
		drawStaffNotation(ctx, cfg, rightX, staffY, rightW, staffH, t, sf);
		const keysY = staffY + staffH + 28;
		const keysH = Math.min(210, safe.y + safe.height - keysY);
		drawChromaKeyboard(ctx, rightX + 8, keysY, rightW - 16, Math.max(120, keysH), sf);
	}

	if (opts.debugSafeZone || cfg.safeZone.showDebugOverlay) {
		drawSafeZoneOverlay(ctx, cfg.format, cfg.width, cfg.height);
	}
}
`;
}
