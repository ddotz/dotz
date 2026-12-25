import { existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { FrameBand, FrameDirectedCue } from "./frame-analyzer.ts";
import { stripMarkup, wrapKoreanSubtitleLines } from "./subtitle-engine.ts";

export type RenderedKineticOverlay = {
	videoPath: string;
	x: number;
	y: number;
	width: number;
	height: number;
	startSec: number;
	endSec: number;
	fps: number;
	frameCount: number;
};

type WordToken = {
	text: string;
	strong: boolean;
	wordIdx: number;
};

function escapeXml(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function tokenizeLineWords(line: string, startWordIdx: number): { tokens: WordToken[]; nextIdx: number } {
	const rawTokens = line.match(/\*\*[^*]+\*\*|\S+/g) ?? [line];
	const tokens: WordToken[] = [];
	let idx = startWordIdx;
	for (const raw of rawTokens) {
		const isStrong = raw.startsWith("**") && raw.endsWith("**") && raw.length > 4;
		tokens.push({
			text: isStrong ? raw.slice(2, -2) : raw,
			strong: isStrong,
			wordIdx: idx++,
		});
	}
	return { tokens, nextIdx: idx };
}

function pickResvgFontConfig(fontFiles?: string[]): { fontFiles: string[]; loadSystemFonts: boolean; family: string } {
	const installed = (fontFiles ?? []).filter(p => existsSync(p));
	if (installed.length > 0) {
		return {
			fontFiles: installed,
			loadSystemFonts: false,
			family: "Paperlogy, Pretendard, AppleGothic, sans-serif",
		};
	}
	const fastKo = "/System/Library/Fonts/Supplemental/AppleGothic.ttf";
	if (existsSync(fastKo)) {
		return {
			fontFiles: [fastKo],
			loadSystemFonts: false,
			family: "AppleGothic, sans-serif",
		};
	}
	return {
		fontFiles: [],
		loadSystemFonts: true,
		family: "Apple SD Gothic Neo, sans-serif",
	};
}

function bandCenterY(band: FrameBand, height: number, isVertical: boolean): number {
	if (band === "top") return Math.round(height * (isVertical ? 0.17 : 0.15));
	if (band === "upper_mid") return Math.round(height * 0.32);
	if (band === "center") return Math.round(height * 0.5);
	if (band === "lower_third") return Math.round(height * (isVertical ? 0.71 : 0.78));
	return Math.round(height * (isVertical ? 0.76 : 0.84));
}

function clamp01(v: number): number {
	return Math.max(0, Math.min(1, v));
}

function easeOutCubic(t: number): number {
	const c = clamp01(t);
	return 1 - (1 - c) ** 3;
}

function springScale(elapsedSec: number, amplitude: number, freq: number, damping: number): number {
	if (elapsedSec <= 0) return Math.max(0.55, 1 - amplitude);
	const val = 1 - amplitude * Math.exp(-damping * elapsedSec) * Math.cos(freq * elapsedSec);
	return Math.max(0.55, Math.min(1.38, val));
}

function estimateWordWidthPx(word: string, fontSize: number): number {
	let units = 0;
	for (const ch of word) {
		units += /[\uAC00-\uD7A3\u3130-\u318F\u4E00-\u9FFF]/.test(ch) ? 0.96 : 0.54;
	}
	return Math.max(fontSize * 0.6, units * fontSize);
}

function resolveActiveWordIndex(
	cue: FrameDirectedCue,
	elapsedSec: number,
	durationSec: number,
	totalWords: number,
): number {
	if (cue.wordTimings && cue.wordTimings.length > 0) {
		const absSec = cue.globalStartSec + elapsedSec;
		for (let i = 0; i < cue.wordTimings.length; i++) {
			const wt = cue.wordTimings[i]!;
			if (absSec >= wt.startSec - 0.04 && absSec <= wt.endSec + 0.06) {
				return Math.min(totalWords - 1, i);
			}
		}
		const passed = cue.wordTimings.filter(wt => absSec >= wt.startSec).length - 1;
		return Math.max(0, Math.min(totalWords - 1, passed));
	}
	return Math.min(totalWords - 1, Math.floor((elapsedSec / Math.max(0.22, durationSec * 0.9)) * totalWords));
}

function renderKineticFrameSvg(opts: {
	cue: FrameDirectedCue;
	stripW: number;
	stripH: number;
	elapsedSec: number;
	durationSec: number;
	fontFamily: string;
	lines: WordToken[][];
	totalWords: number;
	isVertical: boolean;
}): string {
	const { cue, stripW, stripH, elapsedSec, durationSec, fontFamily, lines, totalWords, isVertical } = opts;
	const intensityScale =
		cue.intensity === "whisper" ? 0.84 : cue.intensity === "emphasis" ? 1.12 : cue.intensity === "punch" ? 1.26 : 1.0;
	const baseFont = isVertical ? Math.round(stripW * 0.056) : Math.round(stripW * 0.032);
	const fontSize = Math.round(baseFont * intensityScale);
	const lineHeight = Math.round(fontSize * 1.28);
	const totalTextH = lines.length * lineHeight + (cue.subtitle ? Math.round(fontSize * 0.85) : 0);

	const fadeOutDur = Math.min(0.16, durationSec * 0.22);
	const remainSec = durationSec - elapsedSec;
	const exitAlpha = remainSec < fadeOutDur ? clamp01(remainSec / Math.max(0.01, fadeOutDur)) : 1;

	let entryAlpha = 1;
	let scale = 1;
	let dx = 0;
	let dy = 0;
	let rot = 0;
	let wipeProgress = 1;
	let barProgress = 1;
	let activeWordIdx = -1;

	if (cue.motionPreset === "gentle_drift") {
		const p = easeOutCubic(elapsedSec / 0.35);
		entryAlpha = p;
		dy = Math.round((1 - p) * 14 - (elapsedSec / Math.max(0.5, durationSec)) * 6);
	} else if (cue.motionPreset === "bar_wipe") {
		barProgress = easeOutCubic(elapsedSec / 0.16);
		wipeProgress = easeOutCubic((elapsedSec - 0.06) / 0.24);
		entryAlpha = easeOutCubic((elapsedSec - 0.08) / 0.22);
		dy = Math.round((1 - entryAlpha) * 12);
	} else if (cue.motionPreset === "word_karaoke") {
		const p = easeOutCubic(elapsedSec / 0.18);
		entryAlpha = p;
		dy = Math.round((1 - p) * 10);
		activeWordIdx = resolveActiveWordIndex(cue, elapsedSec, durationSec, totalWords);
	} else if (cue.motionPreset === "spring_pop") {
		entryAlpha = clamp01(elapsedSec / 0.1);
		scale = springScale(elapsedSec, 0.32, 24, 9.5);
		activeWordIdx = resolveActiveWordIndex(cue, elapsedSec, durationSec, totalWords);
	} else {
		entryAlpha = clamp01(elapsedSec / 0.07);
		scale = springScale(elapsedSec, 0.42, 28, 8.5);
		if (elapsedSec < 0.2) {
			const decay = 1 - elapsedSec / 0.2;
			dx = Math.round(Math.sin(elapsedSec * 95) * 7 * decay);
			dy = Math.round(Math.cos(elapsedSec * 80) * 3 * decay);
		}
		rot = cue.style === "variety_pop" ? -2.4 : cue.style === "shorts_kinetic" ? -1.4 : 0;
		activeWordIdx = resolveActiveWordIndex(cue, elapsedSec, durationSec, totalWords);
	}

	const baseOpacity = cue.intensity === "whisper" ? 0.84 : 1.0;
	const groupOpacity = Number((baseOpacity * entryAlpha * exitAlpha).toFixed(3));
	const isLeft = cue.backdropMode === "lower_third" || cue.backdropMode === "bar";
	const cx = isLeft ? Math.round(stripW * 0.09) : Math.round(stripW / 2);
	const anchor = isLeft ? "start" : "middle";
	const midY = Math.round(stripH / 2);
	const blockTopY = Math.round(midY - totalTextH / 2);

	const maxLineChars = Math.max(
		4,
		...lines.map(toks => toks.map(t => t.text).join(" ").length),
	);
	const boxW = Math.min(Math.round(stripW * 0.88), Math.max(220, Math.round(maxLineChars * fontSize * 0.94) + 74));
	const boxH = totalTextH + (cue.badge ? 34 : 0) + 34;
	const boxX = isLeft ? cx - 22 : Math.round((stripW - boxW) / 2);
	const boxY = blockTopY - (cue.badge ? 26 : 16);

	const bgEls: string[] = [];
	if (cue.backdropMode === "scrim") {
		bgEls.push(`<rect x="${boxX}" y="${boxY}" width="${boxW}" height="${boxH}" rx="18" fill="rgba(8,10,16,0.58)"/>`);
	} else if (cue.backdropMode === "pill") {
		bgEls.push(`<rect x="${boxX}" y="${boxY}" width="${boxW}" height="${boxH}" rx="${Math.round(boxH * 0.3)}" fill="${cue.backdropFill}"/>`);
	} else if (cue.backdropMode === "bar" || cue.backdropMode === "lower_third") {
		const curW = Math.max(8, Math.round(boxW * wipeProgress));
		const curBarH = Math.max(8, Math.round(boxH * barProgress));
		bgEls.push(`<rect x="${boxX}" y="${boxY}" width="${curW}" height="${boxH}" rx="12" fill="${cue.backdropFill}"/>`);
		bgEls.push(`<rect x="${boxX}" y="${boxY}" width="8" height="${curBarH}" rx="4" fill="${cue.barColor}"/>`);
	}

	if (cue.badge?.trim()) {
		const bt = escapeXml(cue.badge.trim());
		const bw = Math.min(240, Math.max(78, bt.length * 16 + 32));
		const bx = isLeft ? cx : Math.round(stripW / 2 - bw / 2);
		const by = boxY - 14;
		bgEls.push(`<rect x="${bx}" y="${by}" width="${bw}" height="28" rx="14" fill="${cue.barColor}"/>`);
		bgEls.push(`<text x="${bx + Math.round(bw / 2)}" y="${by + 19}" text-anchor="middle" fill="#101218" font-family="${fontFamily}" font-size="15" font-weight="800">${bt}</text>`);
	}

	const textEls: string[] = [];
	const strokeAttr =
		cue.strokeWidth > 0
			? ` stroke="${cue.strokeColor}" stroke-width="${cue.strokeWidth}" stroke-linejoin="round" paint-order="stroke fill"`
			: "";
	const useDoubleOutline = (cue.style === "variety_pop" || cue.style === "shorts_kinetic") && cue.strokeWidth >= 7;
	const useWordHighlightPill =
		(cue.style === "shorts_kinetic" || cue.style === "variety_pop" || cue.style === "editorial_bar") &&
		activeWordIdx >= 0 &&
		cue.intensity !== "whisper";

	for (let li = 0; li < lines.length; li++) {
		const toks = lines[li]!;
		const y = blockTopY + fontSize + li * lineHeight;
		if (useWordHighlightPill) {
			const spaceW = fontSize * 0.34;
			const widths = toks.map(t => estimateWordWidthPx(t.text, fontSize));
			const totalLineW = widths.reduce((a, b) => a + b, 0) + Math.max(0, toks.length - 1) * spaceW;
			let curX = isLeft ? cx : Math.round(cx - totalLineW / 2);
			for (let ti = 0; ti < toks.length; ti++) {
				const tok = toks[ti]!;
				const wPx = widths[ti]!;
				if (tok.wordIdx === activeWordIdx) {
					const padX = Math.round(fontSize * 0.2);
					const padY = Math.round(fontSize * 0.14);
					const pillFill = cue.style === "variety_pop" ? "rgba(255,62,92,0.88)" : "rgba(255,214,10,0.28)";
					bgEls.push(
						`<rect x="${Math.round(curX - padX)}" y="${Math.round(y - fontSize + 2 - padY)}" width="${Math.round(wPx + padX * 2)}" height="${Math.round(fontSize + padY * 2 + 4)}" rx="${Math.round(fontSize * 0.24)}" fill="${pillFill}"/>`,
					);
				}
				curX += wPx + spaceW;
			}
		}

		const tspans = toks
			.map((tok, ti) => {
				const isActive = tok.wordIdx === activeWordIdx;
				const isPast = activeWordIdx >= 0 && tok.wordIdx < activeWordIdx;
				const highlight = tok.strong || isActive || cue.intensity === "punch";
				const fill = highlight ? cue.accentColor : isPast && cue.motionPreset === "word_karaoke" ? "rgba(255,255,255,0.9)" : cue.textColor;
				const sz = tok.strong || isActive ? Math.round(fontSize * 1.1) : fontSize;
				const fw = highlight ? 900 : 700;
				const prefix = ti > 0 ? " " : "";
				return `<tspan fill="${fill}" font-size="${sz}" font-weight="${fw}">${prefix}${escapeXml(tok.text)}</tspan>`;
			})
			.join("");
		if (useDoubleOutline) {
			const outerW = Number((cue.strokeWidth + 6).toFixed(1));
			const outerTspans = toks
				.map((tok, ti) => {
					const isActive = tok.wordIdx === activeWordIdx;
					const sz = tok.strong || isActive ? Math.round(fontSize * 1.1) : fontSize;
					const fw = tok.strong || isActive || cue.intensity === "punch" ? 900 : 700;
					return `<tspan font-size="${sz}" font-weight="${fw}">${ti > 0 ? " " : ""}${escapeXml(tok.text)}</tspan>`;
				})
				.join("");
			textEls.push(
				`<text x="${cx}" y="${y}" text-anchor="${anchor}" font-family="${fontFamily}" fill="none" stroke="rgba(255,255,255,0.92)" stroke-width="${outerW}" stroke-linejoin="round" filter="url(#ks)">${outerTspans}</text>`,
			);
		}
		textEls.push(
			`<text x="${cx}" y="${y}" text-anchor="${anchor}" font-family="${fontFamily}"${useDoubleOutline ? "" : ' filter="url(#ks)"'}${strokeAttr}>${tspans}</text>`,
		);
	}

	if (cue.motionPreset === "impact_punch") {
		const lineW = Math.round(Math.min(boxW * 0.72, stripW * 0.65) * easeOutCubic((elapsedSec - 0.08) / 0.24));
		if (lineW > 12) {
			const lx = isLeft ? cx : Math.round((stripW - lineW) / 2);
			const ly = blockTopY + lines.length * lineHeight + 10;
			textEls.push(`<rect x="${lx}" y="${ly}" width="${lineW}" height="5" rx="2.5" fill="${cue.accentColor}"/>`);
		}
	}

	if (cue.subtitle?.trim()) {
		const subY = blockTopY + lines.length * lineHeight + (cue.motionPreset === "impact_punch" ? 30 : 12);
		const subSize = Math.max(16, Math.round(fontSize * 0.54));
		textEls.push(
			`<text x="${cx}" y="${subY}" text-anchor="${anchor}" fill="rgba(245,247,250,0.9)" font-family="${fontFamily}" font-size="${subSize}" font-weight="600" filter="url(#ks)">${escapeXml(cue.subtitle.trim())}</text>`,
		);
	}

	const pivotX = Math.round(stripW / 2);
	const pivotY = midY;
	const transform = `translate(${dx} ${dy}) translate(${pivotX} ${pivotY}) rotate(${rot}) scale(${scale.toFixed(4)}) translate(${-pivotX} ${-pivotY})`;

	return `<svg xmlns="http://www.w3.org/2000/svg" width="${stripW}" height="${stripH}" viewBox="0 0 ${stripW} ${stripH}">
  <defs>
    <filter id="ks" x="-15%" y="-15%" width="130%" height="130%">
      <feDropShadow dx="0" dy="4" stdDeviation="5" flood-color="#000000" flood-opacity="0.62"/>
    </filter>
  </defs>
  <g opacity="${groupOpacity}" transform="${transform}">
    ${bgEls.join("\n    ")}
    ${textEls.join("\n    ")}
  </g>
</svg>`;
}

export async function renderKineticCueVideo(opts: {
	cue: FrameDirectedCue;
	videoWidth: number;
	videoHeight: number;
	outputPath: string;
	fontFiles?: string[];
	fps?: number;
}): Promise<RenderedKineticOverlay> {
	const { Resvg } = await import("@resvg/resvg-js");
	const fps = Math.max(12, Math.min(30, opts.fps ?? 20));
	const durationSec = Math.max(0.4, opts.cue.globalEndSec - opts.cue.globalStartSec);
	const frameCount = Math.max(6, Math.ceil(durationSec * fps));
	const isVertical = opts.videoHeight > opts.videoWidth;

	const stripW = opts.videoWidth;
	const stripH = Math.min(opts.videoHeight, isVertical ? 320 : 240);
	const centerY = bandCenterY(opts.cue.resolvedBand, opts.videoHeight, isVertical);
	const stripY = Math.max(0, Math.min(opts.videoHeight - stripH, Math.round(centerY - stripH / 2)));

	const maxChars = opts.cue.intensity === "punch" ? (isVertical ? 11 : 16) : isVertical ? 14 : 22;
	const rawLines = wrapKoreanSubtitleLines(opts.cue.text, maxChars, 2);
	const lines: WordToken[][] = [];
	let wordCursor = 0;
	for (const rl of rawLines) {
		const res = tokenizeLineWords(rl, wordCursor);
		lines.push(res.tokens);
		wordCursor = res.nextIdx;
	}
	const totalWords = Math.max(1, wordCursor);
	const fontCfg = pickResvgFontConfig(opts.fontFiles);

	const absOut = resolve(opts.outputPath);
	mkdirSync(dirname(absOut), { recursive: true });
	const tmpOut = `${absOut}.${process.pid}.${Date.now()}.tmp.mov`;

	const frameBytes = stripW * stripH * 4;
	const allFrames = new Uint8Array(frameBytes * frameCount);
	const resvgFontOpt = {
		loadSystemFonts: fontCfg.loadSystemFonts,
		...(fontCfg.fontFiles.length > 0 ? { fontFiles: fontCfg.fontFiles } : {}),
	};

	for (let f = 0; f < frameCount; f++) {
		const elapsedSec = f / fps;
		const svg = renderKineticFrameSvg({
			cue: opts.cue,
			stripW,
			stripH,
			elapsedSec,
			durationSec,
			fontFamily: fontCfg.family,
			lines,
			totalWords,
			isVertical,
		});
		const rendered = new Resvg(svg, { font: resvgFontOpt }).render();
		allFrames.set(rendered.pixels, f * frameBytes);
	}

	const proc = Bun.spawnSync(
		[
			"ffmpeg",
			"-y",
			"-v",
			"error",
			"-f",
			"rawvideo",
			"-pix_fmt",
			"rgba",
			"-s",
			`${stripW}x${stripH}`,
			"-r",
			String(fps),
			"-i",
			"pipe:0",
			"-c:v",
			"qtrle",
			"-pix_fmt",
			"argb",
			tmpOut,
		],
		{ stdin: allFrames, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
	);
	if (proc.exitCode !== 0 || !existsSync(tmpOut)) {
		try {
			if (existsSync(tmpOut)) unlinkSync(tmpOut);
		} catch (err) {
			void err;
		}
		const errText = proc.stderr ? Buffer.from(proc.stderr).toString("utf8").trim() : `exit ${proc.exitCode}`;
		throw new Error(`Kinetic cue render failed (${stripMarkup(opts.cue.text)}): ${errText}`);
	}
	renameSync(tmpOut, absOut);

	return {
		videoPath: absOut,
		x: 0,
		y: stripY,
		width: stripW,
		height: stripH,
		startSec: opts.cue.globalStartSec,
		endSec: opts.cue.globalEndSec,
		fps,
		frameCount,
	};
}
