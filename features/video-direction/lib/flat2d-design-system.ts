import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Flat2dMode } from "./flat2d-templates.ts";

export const FLAT2D_STAGE_MOTIFS = [
	"none",
	"halftone-dots",
	"fine-grid",
	"diagonal-grain",
	"warm-vignette",
	"ruled-editorial",
] as const;

export type Flat2dStageMotif = (typeof FLAT2D_STAGE_MOTIFS)[number];

export type Flat2dDesignPalette = {
	bg: string;
	surface: string;
	surfaceAlt: string;
	ink: string;
	inkMuted: string;
	accent: string;
	accentAlt: string;
	highlight: string;
	hairline: string;
};

export type Flat2dDesignTypography = {
	displayFont: string;
	bodyFont: string;
	displayWeight: number;
	displayTracking: string;
	uppercaseDisplay?: boolean;
};

export type Flat2dDesignCraft = {
	strokeWidthPx: number;
	shadowOffsetPx: number;
	cornerRadiusPx: number;
	paperGrainOpacity: number;
	stageMotif: Flat2dStageMotif;
};

export type Flat2dDesignSystem = {
	name: string;
	referenceNotes: string[];
	palette: Flat2dDesignPalette;
	scenePalettes?: Array<{ id?: string; label?: string; colors: Partial<Flat2dDesignPalette> }>;
	typography: Flat2dDesignTypography;
	craft: Flat2dDesignCraft;
	worldStyleLock: string;
	characterDirection: string;
	antiSlopNegatives: string[];
	customNeeded?: boolean;
};

export type ThemeColorToken = "bg" | "bgAlt" | "surface" | "ink" | "primary" | "accent" | "highlight" | "muted";

export type ThemePaletteDef = {
	id: string;
	label: string;
	colors: Record<ThemeColorToken, string>;
};

export const DEFAULT_ANTI_SLOP_NEGATIVES: readonly string[] = [
	"NO generic bald clipart mascot",
	"NO Corporate Memphis / Alegria corporate vector art",
	"NO stock icon look",
	"NO cheap 2000s flash game art",
	"NO babyish stiff chibi proportions",
	"NO gaudy neon colors",
	"NO 3D/airbrush gradients",
];

export const ANTI_CLIPART_GUARD = DEFAULT_ANTI_SLOP_NEGATIVES.join(", ");

export const NEUTRAL_STARTER_DESIGN_SYSTEM: Flat2dDesignSystem = {
	name: "neutral-starter",
	referenceNotes: [],
	palette: {
		bg: "#F6F4EF",
		surface: "#FCFAF6",
		surfaceAlt: "#EAE6DD",
		ink: "#1E1D1B",
		inkMuted: "#68645D",
		accent: "#C65D47",
		accentAlt: "#3E5C76",
		highlight: "#D9A441",
		hairline: "#D2CDC2",
	},
	typography: {
		displayFont: "Pretendard, Apple SD Gothic Neo, sans-serif",
		bodyFont: "Pretendard, Apple SD Gothic Neo, sans-serif",
		displayWeight: 900,
		displayTracking: "-0.035em",
		uppercaseDisplay: false,
	},
	craft: {
		strokeWidthPx: 2.5,
		shadowOffsetPx: 4,
		cornerRadiusPx: 2,
		paperGrainOpacity: 0.08,
		stageMotif: "fine-grid",
	},
	worldStyleLock: "",
	characterDirection: "",
	antiSlopNegatives: [...DEFAULT_ANTI_SLOP_NEGATIVES],
	customNeeded: true,
};

export function buildArtDirectionResearchGuide(topic: string, mode: Flat2dMode): string[] {
	const subject = topic.trim() || mode;
	return [
		`주제("${subject}")와 시청자·플랫폼에 맞는 실제 스튜디오·매거진·필름 레퍼런스 2~3개를 먼저 리서치하세요 (고정 프리셋 재사용 금지).`,
		"palette: 저채도/고대비 조화 hex 9종(bg, surface, surfaceAlt, ink, inkMuted, accent, accentAlt, highlight, hairline) 설계 — ink/bg WCAG 대비 >= 4.5 확보.",
		"typography: 주제 톤에 맞는 displayFont/bodyFont/displayWeight/displayTracking/uppercaseDisplay 지정.",
		"craft: strokeWidthPx(1.5~3.5), shadowOffsetPx(0~6), cornerRadiusPx, paperGrainOpacity(0.03~0.14), stageMotif(none|halftone-dots|fine-grid|diagonal-grain|warm-vignette|ruled-editorial) 결정.",
		"worldStyleLock & characterDirection: 매체·질감·선굵기·조명·캐릭터 비율·헤어·의상·소품을 영문으로 구체 기술하고 referenceNotes에 근거를 남기세요.",
		"작성한 JSON을 `flat2d brief --design-system <path.json>` 또는 `flat2d init <dir> --brief <brief.json> --design-system <path.json>`으로 주입하세요.",
	];
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function expandHex(raw: string): string | null {
	const s = raw.trim();
	if (!HEX_COLOR_RE.test(s)) return null;
	if (s.length === 4) {
		return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`.toUpperCase();
	}
	return s.toUpperCase();
}

export function hexToRgbTuple(hex: string): [number, number, number] | null {
	const full = expandHex(hex);
	if (!full) return null;
	return [
		parseInt(full.slice(1, 3), 16),
		parseInt(full.slice(3, 5), 16),
		parseInt(full.slice(5, 7), 16),
	];
}

function relativeLuminance(r: number, g: number, b: number): number {
	const chan = (c: number) => {
		const s = c / 255;
		return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
	};
	return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
}

export function contrastRatioHex(hexA: string, hexB: string): number {
	const a = hexToRgbTuple(hexA);
	const b = hexToRgbTuple(hexB);
	if (!a || !b) return 0;
	const la = relativeLuminance(a[0], a[1], a[2]);
	const lb = relativeLuminance(b[0], b[1], b[2]);
	const hi = la > lb ? la : lb;
	const lo = la > lb ? lb : la;
	return (hi + 0.05) / (lo + 0.05);
}

const READABLE_TEXT_FALLBACKS: readonly string[] = ["#F8F6F0", "#1A1918", "#FFFFFF", "#111111", "#000000"];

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

export function resolveScenePaletteColors(
	colors: Record<ThemeColorToken, string>,
	opts: { flip?: boolean; silhouette?: boolean } = {},
): Record<ThemeColorToken, string> {
	const c = colors;
	if (opts.silhouette) {
		return {
			bg: c.accent,
			bgAlt: c.primary,
			surface: c.surface,
			ink: pickReadableTextColor(c.accent, [c.ink, c.bg, c.surface]),
			primary: c.ink,
			accent: c.ink,
			highlight: pickReadableTextColor(c.ink, [c.bg, c.surface, c.highlight]),
			muted: c.ink,
		};
	}
	if (opts.flip) {
		const bg = c.primary;
		const ink = pickReadableTextColor(bg, [c.bg, c.surface, c.ink]);
		const primary = c.highlight;
		const surface = pickReadableTextColor(primary, [c.bg, c.surface, c.ink]);
		return {
			bg,
			bgAlt: c.ink,
			surface,
			ink,
			primary,
			accent: c.accent,
			highlight: pickReadableTextColor(c.ink, [c.surface, c.bg, c.highlight]),
			muted: c.bgAlt,
		};
	}
	return { ...c };
}

function isStageMotif(value: string): value is Flat2dStageMotif {
	return (FLAT2D_STAGE_MOTIFS as readonly string[]).includes(value);
}

const REQUIRED_PALETTE_KEYS: readonly (keyof Flat2dDesignPalette)[] = [
	"bg",
	"surface",
	"surfaceAlt",
	"ink",
	"inkMuted",
	"accent",
	"accentAlt",
	"highlight",
	"hairline",
];

export function validateDesignSystem(
	raw: unknown,
): { ok: true; designSystem: Flat2dDesignSystem } | { ok: false; error: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: "designSystem JSON은 객체여야 해요" };
	}
	const obj = raw as Record<string, unknown>;
	const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : "";
	if (!name) return { ok: false, error: "designSystem.name 문자열이 필요해요" };

	const rawPal = obj.palette;
	if (!rawPal || typeof rawPal !== "object" || Array.isArray(rawPal)) {
		return { ok: false, error: "designSystem.palette 객체가 필요해요" };
	}
	const palObj = rawPal as Record<string, unknown>;
	const palette = {} as Flat2dDesignPalette;
	for (const key of REQUIRED_PALETTE_KEYS) {
		const val = palObj[key];
		const expanded = typeof val === "string" ? expandHex(val) : null;
		if (!expanded) {
			return { ok: false, error: `designSystem.palette.${key}에 유효한 hex 색(#rrggbb)이 필요해요` };
		}
		palette[key] = expanded;
	}

	const rawTypo = (obj.typography && typeof obj.typography === "object" ? obj.typography : {}) as Record<string, unknown>;
	const typography: Flat2dDesignTypography = {
		displayFont:
			typeof rawTypo.displayFont === "string" && rawTypo.displayFont.trim()
				? rawTypo.displayFont.trim()
				: NEUTRAL_STARTER_DESIGN_SYSTEM.typography.displayFont,
		bodyFont:
			typeof rawTypo.bodyFont === "string" && rawTypo.bodyFont.trim()
				? rawTypo.bodyFont.trim()
				: NEUTRAL_STARTER_DESIGN_SYSTEM.typography.bodyFont,
		displayWeight:
			typeof rawTypo.displayWeight === "number" && Number.isFinite(rawTypo.displayWeight)
				? Math.max(400, Math.min(900, Math.round(rawTypo.displayWeight)))
				: 900,
		displayTracking:
			typeof rawTypo.displayTracking === "string" && rawTypo.displayTracking.trim()
				? rawTypo.displayTracking.trim()
				: "-0.035em",
		...(typeof rawTypo.uppercaseDisplay === "boolean" ? { uppercaseDisplay: rawTypo.uppercaseDisplay } : {}),
	};

	const rawCraft = (obj.craft && typeof obj.craft === "object" ? obj.craft : {}) as Record<string, unknown>;
	const rawMotif = typeof rawCraft.stageMotif === "string" ? rawCraft.stageMotif.trim() : "fine-grid";
	if (!isStageMotif(rawMotif)) {
		return {
			ok: false,
			error: `designSystem.craft.stageMotif 값이 유효하지 않아요: "${rawMotif}" (${FLAT2D_STAGE_MOTIFS.join(" | ")})`,
		};
	}
	const craft: Flat2dDesignCraft = {
		strokeWidthPx:
			typeof rawCraft.strokeWidthPx === "number" && Number.isFinite(rawCraft.strokeWidthPx)
				? Math.max(0.5, Math.min(8, rawCraft.strokeWidthPx))
				: 2.5,
		shadowOffsetPx:
			typeof rawCraft.shadowOffsetPx === "number" && Number.isFinite(rawCraft.shadowOffsetPx)
				? Math.max(0, Math.min(10, rawCraft.shadowOffsetPx))
				: 4,
		cornerRadiusPx:
			typeof rawCraft.cornerRadiusPx === "number" && Number.isFinite(rawCraft.cornerRadiusPx)
				? Math.max(0, Math.min(32, rawCraft.cornerRadiusPx))
				: 2,
		paperGrainOpacity:
			typeof rawCraft.paperGrainOpacity === "number" && Number.isFinite(rawCraft.paperGrainOpacity)
				? Math.max(0, Math.min(0.4, rawCraft.paperGrainOpacity))
				: 0.08,
		stageMotif: rawMotif,
	};

	let scenePalettes: Flat2dDesignSystem["scenePalettes"];
	if (obj.scenePalettes !== undefined) {
		if (!Array.isArray(obj.scenePalettes)) {
			return { ok: false, error: "designSystem.scenePalettes는 배열이어야 해요" };
		}
		scenePalettes = [];
		for (let i = 0; i < obj.scenePalettes.length; i++) {
			const item = obj.scenePalettes[i];
			if (!item || typeof item !== "object" || Array.isArray(item)) {
				return { ok: false, error: `designSystem.scenePalettes[${i}]는 객체여야 해요` };
			}
			const sp = item as Record<string, unknown>;
			if (!sp.colors || typeof sp.colors !== "object" || Array.isArray(sp.colors)) {
				return { ok: false, error: `designSystem.scenePalettes[${i}].colors 객체가 필요해요` };
			}
			const colorsObj = sp.colors as Record<string, unknown>;
			const parsedColors: Partial<Flat2dDesignPalette> = {};
			for (const [key, val] of Object.entries(colorsObj)) {
				if (!(REQUIRED_PALETTE_KEYS as readonly string[]).includes(key)) {
					return { ok: false, error: `designSystem.scenePalettes[${i}].colors.${key}는 알 수 없는 토큰이에요` };
				}
				const ex = typeof val === "string" ? expandHex(val) : null;
				if (!ex) {
					return { ok: false, error: `designSystem.scenePalettes[${i}].colors.${key}에 유효한 hex 색(#rrggbb)이 필요해요` };
				}
				parsedColors[key as keyof Flat2dDesignPalette] = ex;
			}
			scenePalettes.push({
				...(typeof sp.id === "string" ? { id: sp.id } : {}),
				...(typeof sp.label === "string" ? { label: sp.label } : {}),
				colors: parsedColors,
			});
		}
	}

	const referenceNotes = Array.isArray(obj.referenceNotes)
		? obj.referenceNotes.filter((n): n is string => typeof n === "string" && n.trim().length > 0).map(n => n.trim())
		: [];
	const antiSlopNegatives = Array.isArray(obj.antiSlopNegatives)
		? obj.antiSlopNegatives.filter((n): n is string => typeof n === "string" && n.trim().length > 0).map(n => n.trim())
		: [...DEFAULT_ANTI_SLOP_NEGATIVES];

	const designSystem: Flat2dDesignSystem = {
		name,
		referenceNotes,
		palette,
		...(scenePalettes && scenePalettes.length > 0 ? { scenePalettes } : {}),
		typography,
		craft,
		worldStyleLock: typeof obj.worldStyleLock === "string" ? obj.worldStyleLock.trim() : "",
		characterDirection: typeof obj.characterDirection === "string" ? obj.characterDirection.trim() : "",
		antiSlopNegatives,
		...(typeof obj.customNeeded === "boolean" ? { customNeeded: obj.customNeeded } : {}),
	};
	return { ok: true, designSystem };
}

export function loadDesignSystemFile(filePath: string): Flat2dDesignSystem {
	const abs = resolve(filePath);
	if (!existsSync(abs)) {
		throw new Error(`--design-system 파일을 찾을 수 없어요: ${abs}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(abs, "utf8"));
	} catch (err) {
		throw new Error(`--design-system JSON 파싱 실패: ${abs} (${err instanceof Error ? err.message : String(err)})`);
	}
	const res = validateDesignSystem(parsed);
	if (!res.ok) {
		throw new Error(`--design-system 스키마 오류(${abs}): ${res.error}`);
	}
	return res.designSystem;
}

export function designSystemToThemePalettes(ds: Flat2dDesignSystem): ThemePaletteDef[] {
	const toDef = (p: Flat2dDesignPalette, id: string, label: string): ThemePaletteDef => ({
		id,
		label,
		colors: {
			bg: p.bg,
			bgAlt: p.surfaceAlt,
			surface: p.surface,
			ink: p.ink,
			primary: p.accentAlt,
			accent: p.accent,
			highlight: p.highlight,
			muted: p.inkMuted,
		},
	});
	if (ds.scenePalettes && ds.scenePalettes.length > 0) {
		return ds.scenePalettes.map((sp, i) =>
			toDef({ ...ds.palette, ...sp.colors }, sp.id ?? `${ds.name}-${i}`, sp.label ?? `${ds.name} ${i + 1}`),
		);
	}
	const p = ds.palette;
	return [
		toDef(p, `${ds.name}-base`, `${ds.name} base`),
		toDef({ ...p, bg: p.surfaceAlt, surfaceAlt: p.hairline, accentAlt: p.accent, accent: p.accentAlt }, `${ds.name}-alt`, `${ds.name} alt`),
		toDef({ ...p, bg: p.surface, accentAlt: p.ink, highlight: p.accent }, `${ds.name}-focus`, `${ds.name} focus`),
		toDef({ ...p, bg: p.ink, surface: p.accentAlt, surfaceAlt: p.inkMuted, ink: p.bg, inkMuted: p.hairline }, `${ds.name}-invert`, `${ds.name} invert`),
	];
}

export function buildDesignSystemWorldLockPrompt(ds: Flat2dDesignSystem, paletteIndex = 0): string {
	const count = ds.scenePalettes?.length ?? 0;
	const safeIdx = count > 0 ? ((Math.floor(paletteIndex) % count) + count) % count : 0;
	const spColors = count > 0 ? ds.scenePalettes?.[safeIdx]?.colors : undefined;
	const p = spColors ? { ...ds.palette, ...spColors } : ds.palette;
	const neg = ds.antiSlopNegatives.length > 0 ? ds.antiSlopNegatives.join(", ") : ANTI_CLIPART_GUARD;
	const base = ds.worldStyleLock.trim()
		|| "editorial flat 2D illustration with crisp ink linework, matte paper texture, and restrained 2-tone cel shading";
	const refs = ds.referenceNotes.length > 0 ? `; refs: ${ds.referenceNotes.slice(0, 2).join(" | ")}` : "";
	return `[STYLE LOCK: ${ds.name}] ${base}; palette hex: bg ${p.bg}, ink ${p.ink}, accent ${p.accent}, alt ${p.accentAlt}, highlight ${p.highlight}${refs}; ${neg}, NO photorealism, NO text/letters/numbers inside image, NO cast shadow, NO watermarks.`;
}
