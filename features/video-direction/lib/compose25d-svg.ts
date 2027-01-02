import { getPlatformSpec } from "./catalog.ts";
import type {
	EvaluatedCharacterState,
	EvaluatedFrameState,
	EvaluatedPlaneState,
} from "./compose25d-eval.ts";
import type { Compose25dSpec } from "./compose25d-spec.ts";
import { overshootEase } from "./motion-curves.ts";

export type LoadedImageAsset = {
	absPath: string;
	dataUri: string;
	width: number;
	height: number;
};

function escXml(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function fmt(n: number): string {
	return Number.isFinite(n) ? Number(n.toFixed(2)).toString() : "0";
}

function wrapKoreanLines(text: string, maxCharsPerLine: number): string[] {
	const words = text.trim().split(/\s+/).filter(Boolean);
	if (words.length === 0) return [];
	const lines: string[] = [];
	let cur = "";
	for (const w of words) {
		const cand = cur ? `${cur} ${w}` : w;
		if (cand.length <= maxCharsPerLine || !cur) {
			cur = cand;
		} else {
			lines.push(cur);
			cur = w;
		}
	}
	if (cur) lines.push(cur);
	if (lines.length > 2) {
		return [lines[0]!, lines.slice(1).join(" ")];
	}
	return lines;
}

function renderPlaneNode(
	plane: EvaluatedPlaneState,
	asset: LoadedImageAsset | undefined,
	width: number,
	height: number,
	defs: string[],
): string {
	if (!asset) return "";
	const filterId = `plane-fx-${plane.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
	let filterAttr = "";
	if (plane.blurPx > 0.05) {
		defs.push(
			`<filter id="${filterId}" x="-12%" y="-12%" width="124%" height="124%"><feGaussianBlur stdDeviation="${fmt(plane.blurPx)}"/></filter>`,
		);
		filterAttr = ` filter="url(#${filterId})"`;
	}

	const aspect = asset.width > 0 && asset.height > 0 ? asset.width / asset.height : width / height;
	const canvasAspect = width / height;
	let drawW = width;
	let drawH = height;
	if (plane.role === "bg") {
		if (aspect > canvasAspect) {
			drawH = height;
			drawW = height * aspect;
		} else {
			drawW = width;
			drawH = width / aspect;
		}
	} else {
		drawH = height * (plane.role === "fg" ? 0.85 : 0.92);
		drawW = drawH * aspect;
	}

	const cx = width * 0.5 + plane.tx;
	const cy = height * 0.5 + plane.ty;
	const px = (plane.pivotX - 0.5) * drawW;
	const py = (plane.pivotY - 0.5) * drawH;
	const transform = [
		`translate(${fmt(cx)},${fmt(cy)})`,
		`translate(${fmt(px)},${fmt(py)})`,
		`rotate(${fmt(plane.rotateDeg)})`,
		`scale(${fmt(plane.scale)})`,
		`translate(${fmt(-px)},${fmt(-py)})`,
	].join(" ");

	const tintRect =
		plane.tintColor && plane.tintOpacity > 0
			? `<rect x="${fmt(-drawW / 2)}" y="${fmt(-drawH / 2)}" width="${fmt(drawW)}" height="${fmt(drawH)}" fill="${escXml(plane.tintColor)}" opacity="${fmt(plane.tintOpacity)}"/>`
			: "";

	return `<g opacity="${fmt(plane.opacity)}" transform="${transform}"${filterAttr}><image href="${asset.dataUri}" x="${fmt(-drawW / 2)}" y="${fmt(-drawH / 2)}" width="${fmt(drawW)}" height="${fmt(drawH)}" preserveAspectRatio="xMidYMid meet"/>${tintRect}</g>`;
}

function renderCharacterNode(
	ch: EvaluatedCharacterState,
	asset: LoadedImageAsset | undefined,
	defs: string[],
): string {
	if (!asset) return "";
	const safeId = ch.id.replace(/[^a-zA-Z0-9_-]/g, "_");
	const aspect = asset.width > 0 && asset.height > 0 ? asset.width / asset.height : 0.72;
	const drawH = ch.boxH;
	const drawW = drawH * aspect;

	const g = ch.grounding;
	const out: string[] = [];

	if (g.contactShadow && g.shadowOpacity > 0.01) {
		const shadowGradId = `char-sh-${safeId}`;
		defs.push(
			`<radialGradient id="${shadowGradId}" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#07090F" stop-opacity="${fmt(g.shadowOpacity)}"/><stop offset="62%" stop-color="#07090F" stop-opacity="${fmt(g.shadowOpacity * 0.42)}"/><stop offset="100%" stop-color="#07090F" stop-opacity="0"/></radialGradient>`,
		);
		const footY = ch.cy + drawH * (1 - ch.pivotY) * ch.scaleY + g.shadowOffsetY;
		const rx = drawW * 0.48 * g.shadowScaleX * ch.scaleX;
		const ry = Math.max(12, drawH * 0.065 * ch.scaleY);
		out.push(
			`<ellipse cx="${fmt(ch.cx)}" cy="${fmt(footY)}" rx="${fmt(rx)}" ry="${fmt(ry)}" fill="url(#${shadowGradId})"/>`,
		);
	}

	let charFilterAttr = "";
	if (g.rimLightOpacity > 0.01) {
		const rimId = `char-rim-${safeId}`;
		const rad = (g.rimLightAngleDeg * Math.PI) / 180;
		const dx = Math.cos(rad) * 4.5;
		const dy = Math.sin(rad) * 4.5;
		defs.push(
			`<filter id="${rimId}" x="-15%" y="-15%" width="130%" height="130%"><feDropShadow dx="${fmt(dx)}" dy="${fmt(dy)}" stdDeviation="3.2" flood-color="${escXml(g.rimLightColor)}" flood-opacity="${fmt(g.rimLightOpacity)}"/></filter>`,
		);
		charFilterAttr = ` filter="url(#${rimId})"`;
	}

	const px = (ch.pivotX - 0.5) * drawW;
	const py = (ch.pivotY - 0.5) * drawH;
	const transform = [
		`translate(${fmt(ch.cx)},${fmt(ch.cy)})`,
		`translate(${fmt(px)},${fmt(py)})`,
		`rotate(${fmt(ch.rotateDeg)})`,
		`scale(${fmt(ch.scaleX)},${fmt(ch.scaleY)})`,
		`translate(${fmt(-px)},${fmt(-py)})`,
	].join(" ");

	out.push(
		`<g transform="${transform}"${charFilterAttr}><image href="${asset.dataUri}" x="${fmt(-drawW / 2)}" y="${fmt(-drawH / 2)}" width="${fmt(drawW)}" height="${fmt(drawH)}" preserveAspectRatio="xMidYMid meet"/></g>`,
	);
	return out.join("");
}

function renderSubtitleNode(
	spec: Compose25dSpec,
	state: EvaluatedFrameState,
	fontFamily: string,
	defs: string[],
): string {
	const sub = state.subtitle;
	const plat = getPlatformSpec(spec.platform);
	const { width, height } = state;
	const scrimStrength = spec.subtitles?.scrimBottom ?? 0.42;
	const parts: string[] = [];

	if (scrimStrength > 0.01) {
		const scrimH = Math.round(height * Math.max(0.24, plat.safeMargins.bottom + 0.14));
		defs.push(
			`<linearGradient id="c25d-scrim" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#06080E" stop-opacity="0"/><stop offset="100%" stop-color="#06080E" stop-opacity="${fmt(scrimStrength)}"/></linearGradient>`,
		);
		parts.push(`<rect x="0" y="${height - scrimH}" width="${width}" height="${scrimH}" fill="url(#c25d-scrim)"/>`);
	}

	if (!sub) return parts.join("");

	const isVertical = height > width;
	const fontSize = Math.round(isVertical ? width * 0.048 : height * 0.046);
	const lineHeight = Math.round(fontSize * 1.32);
	const lines = wrapKoreanLines(sub.text, plat.maxCharsPerLine);
	if (lines.length === 0) return parts.join("");

	const safeBottomPx = Math.round(height * plat.safeMargins.bottom);
	const safeLeftPx = Math.round(width * plat.safeMargins.left);
	const safeRightPx = Math.round(width * plat.safeMargins.right);
	const safeCenterX = Math.round(safeLeftPx + (width - safeLeftPx - safeRightPx) / 2);

	const entryU = Math.min(1, sub.elapsedSec / 0.22);
	const entryEase = overshootEase(entryU, 0.08);
	const fadeOutSec = Math.min(0.14, sub.durationSec * 0.2);
	const remain = sub.durationSec - sub.elapsedSec;
	const exitAlpha = remain < fadeOutSec ? Math.max(0, remain / Math.max(0.01, fadeOutSec)) : 1;
	const alpha = Math.min(1, sub.elapsedSec / 0.1) * exitAlpha;
	const dy = (1 - entryEase) * 16;

	const blockH = lines.length * lineHeight;
	const baseBottomY = height - safeBottomPx - Math.round(height * 0.035);
	const topY = baseBottomY - blockH;

	const maxChars = Math.max(...lines.map(l => l.length));
	const maxSafeW = width - safeLeftPx - safeRightPx - 24;
	const pillW = Math.min(maxSafeW, Math.max(240, Math.round(maxChars * fontSize * 0.92 + 56)));
	const pillH = blockH + 28;
	const pillX = Math.round(safeCenterX - pillW / 2);
	const pillY = topY - 14;

	const accentColor = spec.subtitles?.accentColor ?? "#FFE600";
	const allWords = lines.flatMap(l => l.split(/\s+/).filter(Boolean));
	const activeWordIdx = Math.min(allWords.length - 1, Math.floor(sub.progress * allWords.length));

	const textLines: string[] = [];
	let wordCursor = 0;
	for (let li = 0; li < lines.length; li++) {
		const words = lines[li]!.split(/\s+/).filter(Boolean);
		const y = topY + fontSize + li * lineHeight;
		const tspans = words
			.map((w, wi) => {
				const isActive = wordCursor++ === activeWordIdx;
				const fill = isActive ? accentColor : "#FFFFFF";
				const prefix = wi > 0 ? " " : "";
				return `<tspan fill="${fill}">${escXml(prefix + w)}</tspan>`;
			})
			.join("");
		textLines.push(
			`<text x="${safeCenterX}" y="${y}" text-anchor="middle" font-family="${escXml(fontFamily)}" font-size="${fontSize}" font-weight="800" stroke="#080A10" stroke-width="${Math.max(4, Math.round(fontSize * 0.14))}" stroke-linejoin="round" paint-order="stroke fill">${tspans}</text>`,
		);
	}

	parts.push(
		`<g opacity="${fmt(alpha)}" transform="translate(0,${fmt(dy)})"><rect x="${pillX}" y="${pillY}" width="${pillW}" height="${pillH}" rx="16" fill="rgba(8,10,16,0.62)"/>${textLines.join("")}</g>`,
	);
	return parts.join("");
}

export function buildCompose25dFrameSvg(opts: {
	spec: Compose25dSpec;
	state: EvaluatedFrameState;
	assets: Map<string, LoadedImageAsset>;
	fontFamily: string;
	preBakedPlaneIds?: Set<string>;
}): string {
	const { spec, state, assets, fontFamily, preBakedPlaneIds } = opts;
	const { width, height } = state;
	const defs: string[] = [];
	const bgColor = spec.atmosphere?.backgroundColor ?? "#141824";

	type DepthItem = { z: number; svg: string };
	const items: DepthItem[] = [];

	for (const plane of state.planes) {
		const isPreBaked = Boolean(preBakedPlaneIds?.has(plane.id));
		const planeAsset = isPreBaked ? assets.get(`plane:${plane.id}`) ?? assets.get(plane.path) : assets.get(plane.path);
		const effectivePlane = isPreBaked ? { ...plane, blurPx: 0 } : plane;
		items.push({
			z: plane.z,
			svg: renderPlaneNode(effectivePlane, planeAsset, width, height, defs),
		});
	}
	for (const ch of state.characters) {
		items.push({
			z: ch.z,
			svg: renderCharacterNode(ch, assets.get(ch.variantPath), defs),
		});
	}

	items.sort((a, b) => b.z - a.z);

	const atmoParts: string[] = [];
	const lg = spec.atmosphere?.lightGradient;
	if (lg && lg.opacity > 0.005) {
		const rad = ((lg.angleDeg ?? 35) * Math.PI) / 180;
		const x2 = 50 + Math.cos(rad) * 50;
		const y2 = 50 + Math.sin(rad) * 50;
		defs.push(
			`<linearGradient id="c25d-light" x1="0%" y1="0%" x2="${fmt(x2)}%" y2="${fmt(y2)}%"><stop offset="0%" stop-color="${escXml(lg.color)}" stop-opacity="${fmt(lg.opacity)}"/><stop offset="70%" stop-color="${escXml(lg.color)}" stop-opacity="0"/></linearGradient>`,
		);
		atmoParts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="url(#c25d-light)"/>`);
	}

	if (state.particles.length > 0) {
		const pColor = escXml(spec.atmosphere?.particles?.color ?? "#FFF6DC");
		const circles = state.particles
			.map(p => `<circle cx="${fmt(p.x)}" cy="${fmt(p.y)}" r="${fmt(p.r)}" fill="${pColor}" opacity="${fmt(p.opacity)}"/>`)
			.join("");
		atmoParts.push(`<g>${circles}</g>`);
	}

	const vig = spec.atmosphere?.vignette ?? 0;
	if (vig > 0.01) {
		defs.push(
			`<radialGradient id="c25d-vig" cx="50%" cy="50%" r="72%"><stop offset="55%" stop-color="#000000" stop-opacity="0"/><stop offset="100%" stop-color="#000000" stop-opacity="${fmt(Math.min(0.85, vig))}"/></radialGradient>`,
		);
		atmoParts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="url(#c25d-vig)"/>`);
	}

	const grain = spec.atmosphere?.grain ?? 0;
	if (grain > 0.01) {
		const shiftX = (state.frame * 37) % 19;
		const shiftY = (state.frame * 53) % 19;
		atmoParts.push(
			`<g opacity="${fmt(Math.min(0.12, grain * 0.28))}" transform="translate(${shiftX},${shiftY})"><rect x="-20" y="-20" width="${width + 40}" height="${height + 40}" fill="none" stroke="#FFFFFF" stroke-width="1" stroke-dasharray="1 17"/></g>`,
		);
	}

	const subtitleSvg = renderSubtitleNode(spec, state, fontFamily, defs);

	return [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
		defs.length > 0 ? `<defs>${defs.join("")}</defs>` : "",
		`<rect x="0" y="0" width="${width}" height="${height}" fill="${escXml(bgColor)}"/>`,
		items.map(i => i.svg).join(""),
		atmoParts.join(""),
		subtitleSvg,
		"</svg>",
	].join("");
}
