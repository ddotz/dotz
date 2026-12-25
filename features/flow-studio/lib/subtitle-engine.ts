import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { OverlayPosition, SceneOverlaySpec } from "./cinema-spec.ts";
import { flowRoot, writeAtomic } from "./store.ts";

export type SubtitleStylePreset =
	| "cinema_clean"
	| "editorial_bar"
	| "shorts_kinetic"
	| "variety_pop"
	| "minimal_vlog"
	| "news_lower_third";

export type SubtitleIntensity = "whisper" | "normal" | "emphasis" | "punch";
export type SubtitleRole = "dialogue" | "narration" | "caption" | "hook" | "cta" | "sfx_text";

export type SceneSubtitleCue = {
	text: string;
	startSec?: number;
	endSec?: number;
	intensity?: SubtitleIntensity;
	role?: SubtitleRole;
	speaker?: string;
	position?: OverlayPosition;
	accentColor?: string;
};

export type ResolvedSubtitleCue = {
	id: string;
	sceneNumber: number;
	text: string;
	subtitle?: string;
	badge?: string;
	globalStartSec: number;
	globalEndSec: number;
	intensity: SubtitleIntensity;
	role: SubtitleRole;
	position: OverlayPosition;
	style: SubtitleStylePreset;
	accentColor?: string;
};

export type CommercialFontEntry = {
	id: string;
	family: string;
	category: "body" | "impact" | "serif";
	license: string;
	sourceUrl: string;
	downloadUrl: string;
	filename: string;
};

export const COMMERCIAL_KO_FONTS: readonly CommercialFontEntry[] = [
	{
		id: "pretendard-bold",
		family: "Pretendard",
		category: "body",
		license: "SIL OFL 1.1",
		sourceUrl: "https://github.com/orioncactus/pretendard",
		downloadUrl: "https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/packages/pretendard/dist/public/static/Pretendard-Bold.otf",
		filename: "Pretendard-Bold.otf",
	},
	{
		id: "pretendard-extrabold",
		family: "Pretendard",
		category: "impact",
		license: "SIL OFL 1.1",
		sourceUrl: "https://github.com/orioncactus/pretendard",
		downloadUrl: "https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/packages/pretendard/dist/public/static/Pretendard-ExtraBold.otf",
		filename: "Pretendard-ExtraBold.otf",
	},
	{
		id: "paperlogy-bold",
		family: "Paperlogy",
		category: "impact",
		license: "SIL OFL 1.1",
		sourceUrl: "https://github.com/fonts-archive/Paperlogy",
		downloadUrl: "https://cdn.jsdelivr.net/gh/fonts-archive/Paperlogy/Paperlogy-7Bold.ttf",
		filename: "Paperlogy-7Bold.ttf",
	},
	{
		id: "paperlogy-extrabold",
		family: "Paperlogy",
		category: "impact",
		license: "SIL OFL 1.1",
		sourceUrl: "https://github.com/fonts-archive/Paperlogy",
		downloadUrl: "https://cdn.jsdelivr.net/gh/fonts-archive/Paperlogy/Paperlogy-8ExtraBold.ttf",
		filename: "Paperlogy-8ExtraBold.ttf",
	},
	{
		id: "gmarketsans-bold",
		family: "Gmarket Sans",
		category: "impact",
		license: "Free Commercial (Gmarket)",
		sourceUrl: "https://corp.gmarket.com/fonts/",
		downloadUrl: "https://cdn.jsdelivr.net/gh/projectnoonnu/noonfonts_2001@1.1/GmarketSansBold.woff",
		filename: "GmarketSansBold.woff",
	},
];

export function flowFontsDir(dataDir: string): string {
	return join(flowRoot(dataDir), "fonts");
}

export function listInstalledFlowFonts(dataDir: string): string[] {
	const dir = flowFontsDir(dataDir);
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const ext = extname(entry.name).toLowerCase();
		if (ext === ".ttf" || ext === ".otf" || ext === ".ttc") {
			out.push(join(dir, entry.name));
		}
	}
	return out.sort();
}

export async function installCommercialFonts(
	dataDir: string,
	ids?: string[],
): Promise<{ installed: Array<{ id: string; path: string }>; failed: Array<{ id: string; error: string }> }> {
	const dir = flowFontsDir(dataDir);
	mkdirSync(dir, { recursive: true });
	const targets = ids && ids.length > 0
		? COMMERCIAL_KO_FONTS.filter(f => ids.includes(f.id) && !f.filename.endsWith(".woff"))
		: COMMERCIAL_KO_FONTS.filter(f => f.filename.endsWith(".otf") || f.filename.endsWith(".ttf"));

	const installed: Array<{ id: string; path: string }> = [];
	const failed: Array<{ id: string; error: string }> = [];
	for (const font of targets) {
		const dest = join(dir, font.filename);
		if (existsSync(dest)) {
			installed.push({ id: font.id, path: dest });
			continue;
		}
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 20_000);
		try {
			const res = await fetch(font.downloadUrl, { signal: controller.signal });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const buf = new Uint8Array(await res.arrayBuffer());
			if (buf.byteLength < 10_000) throw new Error("downloaded font file too small");
			const tmpDest = `${dest}.${process.pid}.${Date.now()}.tmp`;
			writeFileSync(tmpDest, buf);
			renameSync(tmpDest, dest);
			installed.push({ id: font.id, path: dest });
		} catch (err) {
			failed.push({ id: font.id, error: err instanceof Error ? err.message : String(err) });
		} finally {
			clearTimeout(timer);
		}
	}
	return { installed, failed };
}

function escapeXml(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

export function stripMarkup(raw: string): string {
	return raw.replace(/\*\*(.+?)\*\*/g, "$1").replace(/\s+/g, " ").trim();
}

export function inferCueIntensity(text: string, role: SubtitleRole = "dialogue", explicit?: SubtitleIntensity): SubtitleIntensity {
	if (explicit) return explicit;
	const clean = text.trim();
	if (role === "hook" || role === "sfx_text") return "punch";
	if (role === "cta") return "emphasis";
	if (/^\(.*\)$|…|\.{3}$|속삭|조용히|혼잣말/i.test(clean)) return "whisper";
	if (/[!?]{2,}|!\s*$/.test(clean) && stripMarkup(clean).length <= 16) return "punch";
	if (/\*\*.+?\*\*|[!]|진짜|완전|최고|단\s*하나|지금\s*바로|절대/i.test(clean)) return "emphasis";
	return "normal";
}

type StyledSegment = { text: string; strong: boolean };

function parseInlineSegments(line: string): StyledSegment[] {
	const segs: StyledSegment[] = [];
	const re = /\*\*(.+?)\*\*/g;
	let lastIdx = 0;
	for (const m of line.matchAll(re)) {
		const idx = m.index ?? 0;
		if (idx > lastIdx) segs.push({ text: line.slice(lastIdx, idx), strong: false });
		if (m[1]) segs.push({ text: m[1], strong: true });
		lastIdx = idx + m[0].length;
	}
	if (lastIdx < line.length) segs.push({ text: line.slice(lastIdx), strong: false });
	return segs.length > 0 ? segs : [{ text: line, strong: false }];
}

export function wrapKoreanSubtitleLines(raw: string, maxChars = 16, maxLines = 2): string[] {
	const cleaned = raw.trim().replace(/\s+/g, " ");
	if (!cleaned) return [];
	if (stripMarkup(cleaned).length <= maxChars) return [cleaned];

	const tokens = cleaned.match(/\*\*[^*]+\*\*|\S+/g) ?? [cleaned];
	const lines: string[] = [];
	let current = "";
	for (const tok of tokens) {
		const candidate = current ? `${current} ${tok}` : tok;
		if (stripMarkup(candidate).length <= maxChars || !current) {
			current = candidate;
		} else {
			lines.push(current);
			current = tok;
			if (lines.length === maxLines - 1) {
				const restIdx = tokens.indexOf(tok);
				if (restIdx >= 0 && restIdx < tokens.length - 1) {
					current = tokens.slice(restIdx).join(" ");
					break;
				}
			}
		}
	}
	if (current) lines.push(current);
	return lines.slice(0, maxLines);
}

export function splitDialogueIntoTimedCues(opts: {
	sceneNumber: number;
	text: string;
	sceneStartSec: number;
	sceneDurationSec: number;
	style: SubtitleStylePreset;
	role?: SubtitleRole;
	speaker?: string;
	position?: OverlayPosition;
	maxCharsPerCue?: number;
}): ResolvedSubtitleCue[] {
	const clean = opts.text.trim();
	if (!clean) return [];
	const maxChars = opts.maxCharsPerCue ?? 26;
	const clauses = clean
		.split(/(?<=[.!?…])\s+|,\s+/)
		.map(s => s.trim())
		.filter(Boolean);
	const merged: string[] = [];
	for (const cl of clauses) {
		const prev = merged[merged.length - 1];
		if (prev && stripMarkup(`${prev} ${cl}`).length <= maxChars) {
			merged[merged.length - 1] = `${prev} ${cl}`;
		} else {
			merged.push(cl);
		}
	}
	const chunks = merged.length > 0 ? merged : [clean];
	const usableDur = Math.max(0.8, opts.sceneDurationSec - 0.35);
	const totalWeight = chunks.reduce((sum, c) => sum + Math.max(4, stripMarkup(c).length), 0);
	let cursor = opts.sceneStartSec + 0.18;
	const role = opts.role ?? "dialogue";

	return chunks.map((chunk, idx) => {
		const weight = Math.max(4, stripMarkup(chunk).length);
		const dur = Math.max(0.7, (weight / totalWeight) * usableDur);
		const start = cursor;
		const end = Math.min(opts.sceneStartSec + opts.sceneDurationSec - 0.12, start + dur);
		cursor = end + 0.04;
		return {
			id: `s${opts.sceneNumber}-d${idx + 1}`,
			sceneNumber: opts.sceneNumber,
			text: chunk,
			...(opts.speaker ? { badge: opts.speaker } : {}),
			globalStartSec: Number(start.toFixed(3)),
			globalEndSec: Number(Math.max(start + 0.5, end).toFixed(3)),
			intensity: inferCueIntensity(chunk, role),
			role,
			position: opts.position ?? "bottom",
			style: opts.style,
		};
	});
}

function mapOverlayStyleToPreset(style?: SceneOverlaySpec["style"]): SubtitleStylePreset {
	if (style === "bold_shorts") return "shorts_kinetic";
	if (style === "cinema_title") return "cinema_clean";
	if (style === "minimal") return "minimal_vlog";
	return "editorial_bar";
}

export function buildStorySubtitleTrack(opts: {
	defaultStyle: SubtitleStylePreset;
	scenes: Array<{
		sceneNumber: number;
		startSec: number;
		durationSec: number;
		dialogue?: string;
		speaker?: string;
		overlay?: SceneOverlaySpec;
		subtitles?: SceneSubtitleCue[];
	}>;
}): ResolvedSubtitleCue[] {
	const track: ResolvedSubtitleCue[] = [];
	for (const scene of opts.scenes) {
		if (scene.overlay?.headline) {
			const relStart = Math.max(0.1, scene.overlay.startSec ?? 0.25);
			const relEnd = Math.min(scene.durationSec - 0.1, scene.overlay.endSec ?? Math.max(relStart + 1.4, scene.durationSec - 0.2));
			if (relEnd > relStart + 0.2) {
				track.push({
					id: `s${scene.sceneNumber}-ov`,
					sceneNumber: scene.sceneNumber,
					text: scene.overlay.headline,
					...(scene.overlay.subtitle ? { subtitle: scene.overlay.subtitle } : {}),
					...(scene.overlay.badge ? { badge: scene.overlay.badge } : {}),
					globalStartSec: Number((scene.startSec + relStart).toFixed(3)),
					globalEndSec: Number((scene.startSec + relEnd).toFixed(3)),
					intensity: scene.overlay.position === "center" ? "punch" : "emphasis",
					role: scene.sceneNumber === 1 ? "hook" : "cta",
					position: scene.overlay.position ?? "bottom",
					style: mapOverlayStyleToPreset(scene.overlay.style),
				});
			}
		}

		if (scene.subtitles && scene.subtitles.length > 0) {
			const n = scene.subtitles.length;
			const slotDur = Math.max(0.7, (scene.durationSec - 0.3) / n);
			for (let i = 0; i < n; i++) {
				const c = scene.subtitles[i]!;
				const relStart = c.startSec ?? 0.15 + i * slotDur;
				const relEnd = Math.min(scene.durationSec - 0.1, c.endSec ?? relStart + slotDur - 0.05);
				if (relEnd <= relStart + 0.15) continue;
				const role = c.role ?? "caption";
				track.push({
					id: `s${scene.sceneNumber}-sub${i + 1}`,
					sceneNumber: scene.sceneNumber,
					text: c.text,
					...(c.speaker ? { badge: c.speaker } : {}),
					globalStartSec: Number((scene.startSec + relStart).toFixed(3)),
					globalEndSec: Number((scene.startSec + relEnd).toFixed(3)),
					intensity: inferCueIntensity(c.text, role, c.intensity),
					role,
					position: c.position ?? "bottom",
					style: opts.defaultStyle,
					...(c.accentColor ? { accentColor: c.accentColor } : {}),
				});
			}
		} else if (scene.dialogue?.trim()) {
			track.push(
				...splitDialogueIntoTimedCues({
					sceneNumber: scene.sceneNumber,
					text: scene.dialogue,
					sceneStartSec: scene.startSec,
					sceneDurationSec: scene.durationSec,
					style: opts.defaultStyle,
					role: "dialogue",
					speaker: scene.speaker,
					position: "bottom",
				}),
			);
		}
	}
	return track.sort((a, b) => a.globalStartSec - b.globalStartSec);
}

type StyleTheme = {
	fontFamily: string;
	baseColor: string;
	accentColor: string;
	strokeColor: string;
	strokeWidth: number;
	backdropFill: string;
	backdropMode: "none" | "pill" | "scrim" | "bar" | "lower_third";
	barColor: string;
	letterSpacing: number;
	tiltPunchDeg: number;
};

const STYLE_THEMES: Record<SubtitleStylePreset, StyleTheme> = {
	cinema_clean: {
		fontFamily: "Pretendard, AppleMyungjo, Apple SD Gothic Neo, sans-serif",
		baseColor: "#F9F7F2",
		accentColor: "#F4D078",
		strokeColor: "rgba(10,10,12,0.72)",
		strokeWidth: 4,
		backdropFill: "none",
		backdropMode: "none",
		barColor: "#F4D078",
		letterSpacing: 1.2,
		tiltPunchDeg: 0,
	},
	editorial_bar: {
		fontFamily: "Pretendard, Apple SD Gothic Neo, sans-serif",
		baseColor: "#FFFFFF",
		accentColor: "#FFD166",
		strokeColor: "rgba(10,12,18,0.55)",
		strokeWidth: 3,
		backdropFill: "rgba(10,12,18,0.68)",
		backdropMode: "bar",
		barColor: "#FFD166",
		letterSpacing: 0.4,
		tiltPunchDeg: 0,
	},
	shorts_kinetic: {
		fontFamily: "Paperlogy, Pretendard, Apple SD Gothic Neo, sans-serif",
		baseColor: "#FFFFFF",
		accentColor: "#FFE600",
		strokeColor: "#0B0D12",
		strokeWidth: 10,
		backdropFill: "none",
		backdropMode: "none",
		barColor: "#FFE600",
		letterSpacing: -0.3,
		tiltPunchDeg: -1.8,
	},
	variety_pop: {
		fontFamily: "Paperlogy, Gmarket Sans, Apple SD Gothic Neo, sans-serif",
		baseColor: "#FFFFFF",
		accentColor: "#FFDE3B",
		strokeColor: "#141124",
		strokeWidth: 12,
		backdropFill: "rgba(255,82,102,0.92)",
		backdropMode: "pill",
		barColor: "#FF5266",
		letterSpacing: -0.4,
		tiltPunchDeg: -2.6,
	},
	minimal_vlog: {
		fontFamily: "Pretendard, Apple SD Gothic Neo, sans-serif",
		baseColor: "#FDFBF7",
		accentColor: "#F7D9A8",
		strokeColor: "rgba(0,0,0,0.28)",
		strokeWidth: 2,
		backdropFill: "rgba(18,18,22,0.48)",
		backdropMode: "pill",
		barColor: "#F7D9A8",
		letterSpacing: 1.6,
		tiltPunchDeg: 0,
	},
	news_lower_third: {
		fontFamily: "Pretendard, Apple SD Gothic Neo, sans-serif",
		baseColor: "#FFFFFF",
		accentColor: "#5EEAD4",
		strokeColor: "none",
		strokeWidth: 0,
		backdropFill: "rgba(12,18,28,0.84)",
		backdropMode: "lower_third",
		barColor: "#14B8A6",
		letterSpacing: 0.2,
		tiltPunchDeg: 0,
	},
};

const INTENSITY_METRICS: Record<SubtitleIntensity, { scale: number; weight: number; opacity: number; strokeBoost: number }> = {
	whisper: { scale: 0.84, weight: 500, opacity: 0.84, strokeBoost: 0.75 },
	normal: { scale: 1.0, weight: 700, opacity: 0.98, strokeBoost: 1.0 },
	emphasis: { scale: 1.14, weight: 800, opacity: 1.0, strokeBoost: 1.15 },
	punch: { scale: 1.32, weight: 900, opacity: 1.0, strokeBoost: 1.3 },
};

export function buildSubtitleCueSvg(cue: ResolvedSubtitleCue, width: number, height: number): string {
	const theme = STYLE_THEMES[cue.style] ?? STYLE_THEMES.shorts_kinetic;
	const metrics = INTENSITY_METRICS[cue.intensity] ?? INTENSITY_METRICS.normal;
	const isVertical = height > width;
	const baseFont = isVertical ? Math.round(width * 0.058) : Math.round(height * 0.052);
	const fontSize = Math.round(baseFont * metrics.scale);
	const lineHeight = Math.round(fontSize * 1.28);
	const maxChars = cue.intensity === "punch" ? (isVertical ? 11 : 16) : isVertical ? 14 : 22;
	const lines = wrapKoreanSubtitleLines(cue.text, maxChars, 2);
	const accent = cue.accentColor || theme.accentColor;
	const strokeW = Number((theme.strokeWidth * metrics.strokeBoost).toFixed(1));
	const totalTextH = lines.length * lineHeight + (cue.subtitle ? Math.round(fontSize * 0.9) : 0);

	const isLowerThird = cue.position === "lower_third" || theme.backdropMode === "lower_third";
	const anchorY =
		cue.position === "top"
			? Math.round(height * (isVertical ? 0.16 : 0.14))
			: cue.position === "center"
				? Math.round(height * 0.5 - totalTextH / 2)
				: isLowerThird
					? Math.round(height * (isVertical ? 0.73 : 0.78))
					: Math.round(height * (isVertical ? 0.75 : 0.84) - totalTextH / 2);

	const cx = isLowerThird ? Math.round(width * 0.08) : Math.round(width / 2);
	const textAnchor = isLowerThird ? "start" : "middle";
	const maxLineLen = Math.max(4, ...lines.map(l => stripMarkup(l).length));
	const estBoxW = Math.min(Math.round(width * 0.86), Math.max(220, Math.round(maxLineLen * fontSize * 0.92) + 72));
	const boxH = totalTextH + (cue.badge ? 40 : 0) + 38;
	const boxX = isLowerThird ? cx - 22 : Math.round((width - estBoxW) / 2);
	const boxY = anchorY - (cue.badge ? 34 : 18);

	const backdropParts: string[] = [];
	if (theme.backdropMode === "pill") {
		const fill = cue.intensity === "punch" && cue.style === "variety_pop" ? theme.backdropFill : "rgba(14,16,22,0.58)";
		backdropParts.push(`<rect x="${boxX}" y="${boxY}" width="${estBoxW}" height="${boxH}" rx="${Math.round(boxH * 0.28)}" fill="${fill}"/>`);
	} else if (theme.backdropMode === "bar" || theme.backdropMode === "lower_third") {
		backdropParts.push(`<rect x="${boxX}" y="${boxY}" width="${estBoxW}" height="${boxH}" rx="14" fill="${theme.backdropFill}"/>`);
		backdropParts.push(`<rect x="${boxX}" y="${boxY}" width="8" height="${boxH}" rx="4" fill="${theme.barColor}"/>`);
	}

	if (cue.badge?.trim()) {
		const badgeText = escapeXml(cue.badge.trim());
		const bw = Math.min(260, Math.max(84, badgeText.length * 16 + 34));
		const bx = isLowerThird ? cx : Math.round(width / 2 - bw / 2);
		const by = boxY - 12;
		backdropParts.push(`<rect x="${bx}" y="${by}" width="${bw}" height="30" rx="15" fill="${theme.barColor}"/>`);
		backdropParts.push(`<text x="${bx + Math.round(bw / 2)}" y="${by + 21}" text-anchor="middle" fill="#101218" font-family="${theme.fontFamily}" font-size="16" font-weight="800">${badgeText}</text>`);
	}

	const textEls: string[] = [];
	const startTextY = anchorY + fontSize;
	for (let i = 0; i < lines.length; i++) {
		const segs = parseInlineSegments(lines[i]!);
		const tspans = segs
			.map(seg => {
				const fill = seg.strong || cue.intensity === "punch" ? accent : theme.baseColor;
				const sz = seg.strong ? Math.round(fontSize * 1.12) : fontSize;
				const fw = seg.strong ? 900 : metrics.weight;
				return `<tspan fill="${fill}" font-size="${sz}" font-weight="${fw}">${escapeXml(seg.text)}</tspan>`;
			})
			.join("");
		const y = startTextY + i * lineHeight;
		const strokeAttr = strokeW > 0 ? ` stroke="${theme.strokeColor}" stroke-width="${strokeW}" stroke-linejoin="round" paint-order="stroke fill"` : "";
		textEls.push(
			`<text x="${cx}" y="${y}" text-anchor="${textAnchor}" font-family="${theme.fontFamily}" letter-spacing="${theme.letterSpacing}" filter="url(#sh)"${strokeAttr}>${tspans}</text>`,
		);
	}

	if (cue.subtitle?.trim()) {
		const subY = startTextY + lines.length * lineHeight + 6;
		const subSize = Math.max(18, Math.round(fontSize * 0.56));
		textEls.push(
			`<text x="${cx}" y="${subY}" text-anchor="${textAnchor}" fill="rgba(245,247,250,0.88)" font-family="${theme.fontFamily}" font-size="${subSize}" font-weight="600" filter="url(#sh)">${escapeXml(cue.subtitle.trim())}</text>`,
		);
	}

	const tilt = cue.intensity === "punch" && theme.tiltPunchDeg !== 0
		? ` transform="rotate(${theme.tiltPunchDeg} ${Math.round(width / 2)} ${Math.round(anchorY + totalTextH / 2)})"`
		: "";

	return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <filter id="sh" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="4" stdDeviation="6" flood-color="#000000" flood-opacity="0.58"/>
    </filter>
  </defs>
  <g opacity="${metrics.opacity}"${tilt}>
    ${backdropParts.join("\n    ")}
    ${textEls.join("\n    ")}
  </g>
</svg>`;
}

export async function renderSubtitleCuePng(opts: {
	cue: ResolvedSubtitleCue;
	width: number;
	height: number;
	outputPath: string;
	fontFiles?: string[];
}): Promise<string> {
	const { Resvg } = await import("@resvg/resvg-js");
	const svg = buildSubtitleCueSvg(opts.cue, opts.width, opts.height);
	const resvg = new Resvg(svg, {
		font: {
			loadSystemFonts: true,
			...(opts.fontFiles && opts.fontFiles.length > 0 ? { fontFiles: opts.fontFiles } : {}),
		},
	});
	const png = resvg.render().asPng();
	const absOut = resolve(opts.outputPath);
	mkdirSync(join(absOut, ".."), { recursive: true });
	const tmpOut = `${absOut}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmpOut, png);
	renameSync(tmpOut, absOut);
	return absOut;
}

function formatSrtTime(sec: number): string {
	const msTotal = Math.max(0, Math.round(sec * 1000));
	const hh = Math.floor(msTotal / 3_600_000);
	const mm = Math.floor((msTotal % 3_600_000) / 60_000);
	const ss = Math.floor((msTotal % 60_000) / 1000);
	const ms = msTotal % 1000;
	const pad = (v: number, n = 2) => String(v).padStart(n, "0");
	return `${pad(hh)}:${pad(mm)}:${pad(ss)},${pad(ms, 3)}`;
}

export function exportSrtFile(cues: ResolvedSubtitleCue[], outputPath: string): string {
	const blocks = cues.map((cue, idx) => {
		const lines = wrapKoreanSubtitleLines(cue.text, 18, 2).map(stripMarkup);
		if (cue.subtitle?.trim()) lines.push(cue.subtitle.trim());
		return `${idx + 1}\n${formatSrtTime(cue.globalStartSec)} --> ${formatSrtTime(cue.globalEndSec)}\n${lines.join("\n")}`;
	});
	const absOut = resolve(outputPath);
	writeAtomic(absOut, `${blocks.join("\n\n")}\n`);
	return absOut;
}
