import {
	ANTI_CLIPART_GUARD,
	buildArtDirectionResearchGuide,
	buildDesignSystemWorldLockPrompt,
	contrastRatioHex,
	DEFAULT_ANTI_SLOP_NEGATIVES,
	designSystemToThemePalettes,
	hexToRgbTuple,
	loadDesignSystemFile,
	NEUTRAL_STARTER_DESIGN_SYSTEM,
	pickReadableTextColor,
	resolveScenePaletteColors,
	validateDesignSystem,
	type Flat2dDesignSystem,
	type Flat2dStageMotif,
	type ThemePaletteDef,
} from "./flat2d-design-system.ts";
import type { Flat2dMode, Flat2dPreset } from "./flat2d-templates.ts";

export {
	ANTI_CLIPART_GUARD,
	buildArtDirectionResearchGuide,
	buildDesignSystemWorldLockPrompt,
	contrastRatioHex,
	designSystemToThemePalettes,
	hexToRgbTuple,
	loadDesignSystemFile,
	NEUTRAL_STARTER_DESIGN_SYSTEM,
	pickReadableTextColor,
	resolveScenePaletteColors,
	validateDesignSystem,
	type Flat2dDesignSystem,
};

export const FLAT2D_THEMES = [
	"riso-editorial",
	"retro-cel",
	"cozy-doodle",
	"midnight-groove",
	"swiss-pop",
] as const;

export type Flat2dTheme = string;
type Flat2dLegacyTheme = (typeof FLAT2D_THEMES)[number];

export type Flat2dThemeSpec = {
	id: Flat2dLegacyTheme;
	labelKo: string;
	defaultPreset: Flat2dPreset;
	defaultMode: Flat2dMode;
	strokeWidth: number;
	shadowOffset: number;
	motif: Flat2dStageMotif;
	palettes: readonly ThemePaletteDef[];
	paletteToneDesc: readonly string[];
	lineWeight: string;
	surfaceTexture: string;
	characterDna: string;
};

export function themeSpecToDesignSystem(spec: Flat2dThemeSpec): Flat2dDesignSystem {
	const first = spec.palettes[0]!.colors;
	return {
		name: spec.id,
		referenceNotes: [`legacy-seed:${spec.id} (${spec.labelKo})`],
		palette: {
			bg: first.bg,
			surface: first.surface,
			surfaceAlt: first.bgAlt,
			ink: first.ink,
			inkMuted: first.muted,
			accent: first.accent,
			accentAlt: first.primary,
			highlight: first.highlight,
			hairline: first.bgAlt,
		},
		scenePalettes: spec.palettes.map(p => ({
			id: p.id,
			label: p.label,
			colors: {
				bg: p.colors.bg,
				surface: p.colors.surface,
				surfaceAlt: p.colors.bgAlt,
				ink: p.colors.ink,
				inkMuted: p.colors.muted,
				accent: p.colors.accent,
				accentAlt: p.colors.primary,
				highlight: p.colors.highlight,
				hairline: p.colors.bgAlt,
			},
		})),
		typography: { ...NEUTRAL_STARTER_DESIGN_SYSTEM.typography },
		craft: {
			strokeWidthPx: spec.strokeWidth,
			shadowOffsetPx: spec.shadowOffset,
			cornerRadiusPx: 2,
			paperGrainOpacity: spec.defaultPreset === "doodle" ? 0.12 : 0.08,
			stageMotif: spec.motif,
		},
		worldStyleLock: `${spec.surfaceTexture}; ${spec.lineWeight}; palette: ${spec.paletteToneDesc[0] ?? ""}`,
		characterDirection: `${spec.characterDna}, no green clothing`,
		antiSlopNegatives: [...DEFAULT_ANTI_SLOP_NEGATIVES],
		customNeeded: false,
	};
}

function p(
	id: string,
	label: string,
	bg: string,
	bgAlt: string,
	surface: string,
	ink: string,
	primary: string,
	accent: string,
	highlight: string,
	muted: string,
): ThemePaletteDef {
	return { id, label, colors: { bg, bgAlt, surface, ink, primary, accent, highlight, muted } };
}

export const FLAT2D_THEME_SPECS: Record<Flat2dLegacyTheme, Flat2dThemeSpec> = {
	"riso-editorial": {
		id: "riso-editorial",
		labelKo: "리소 에디토리얼",
		defaultPreset: "flat-cel",
		defaultMode: "explainer",
		strokeWidth: 2.5,
		shadowOffset: 4,
		motif: "ruled-editorial",
		palettes: [
			p("archive-vermilion", "Archive Vermilion", "#F4EFE6", "#E8E0D2", "#FBF8F3", "#1C1B22", "#2B4C8C", "#D85038", "#E5B34B", "#6E6A63"),
			p("ink-edition", "Ink Edition", "#1D1E26", "#282A36", "#303342", "#F3EEE4", "#4C6EA8", "#DE644B", "#E5B857", "#9BA0AC"),
		],
		paletteToneDesc: [
			"warm archive paper, deep charcoal ink, muted vermilion, dusty cobalt, ochre gold",
			"deep charcoal paper, warm off-white ink, dusty cobalt, muted coral, brass yellow",
		],
		lineWeight: "refined uniform deep charcoal ink outline (never pure harsh black)",
		surfaceTexture: "editorial risograph print magazine illustration with uncoated paper grain and flat 2-tone cel shading",
		characterDna: "indie editorial animation character (1:3.8 ratio), textured hair, layered knitwear, deep charcoal ink linework",
	},
	"retro-cel": {
		id: "retro-cel",
		labelKo: "레트로 셀",
		defaultPreset: "flat-cel",
		defaultMode: "story",
		strokeWidth: 2.5,
		shadowOffset: 4,
		motif: "halftone-dots",
		palettes: [
			p("sunlit-citypop", "Sunlit Citypop", "#FAF3E3", "#EFE5CE", "#FFFBF2", "#1B2438", "#2F8F8B", "#E96949", "#F2CE5B", "#616C7B"),
			p("citypop-night", "Citypop Night", "#1B2438", "#25314B", "#2E3C5A", "#FAF3E3", "#43A19C", "#EE7455", "#F3D166", "#95A2B8"),
		],
		paletteToneDesc: [
			"sunlit cream, deep slate navy ink, tangerine coral, teal seafoam, butter yellow",
			"deep slate indigo night, sunlit cream ink, seafoam teal, sunset coral, butter yellow",
		],
		lineWeight: "crisp deep slate navy ink cel linework (never pure black)",
		surfaceTexture: "Japanese indie retro cel animation aesthetic with warm film tones and flat 2-tone shading",
		characterDna: "indie cel-animation character (1:4 ratio), windswept hair, retro collared jacket, slate navy ink outline",
	},
	"cozy-doodle": {
		id: "cozy-doodle",
		labelKo: "코지 두들",
		defaultPreset: "doodle",
		defaultMode: "explainer",
		strokeWidth: 3,
		shadowOffset: 3,
		motif: "warm-vignette",
		palettes: [
			p("linen-espresso", "Linen Espresso", "#F6F1E7", "#EAE2D3", "#FCF9F4", "#2A221E", "#52735D", "#C66244", "#E2B24A", "#766A61"),
			p("evening-cafe", "Evening Cafe", "#26201D", "#332B27", "#3D342F", "#F4EDE2", "#6E947B", "#D97556", "#E8BE60", "#A99D93"),
		],
		paletteToneDesc: [
			"soft linen paper, warm espresso ink, muted terracotta, sage olive, honey mustard",
			"dark espresso chalkboard, cream chalk ink, muted sage, terracotta coral, warm honey",
		],
		lineWeight: "organic warm espresso ink pen outline (never pure black)",
		surfaceTexture: "Korean indie editorial doodle illustration, warm linen texture, flat matte gouache fills",
		characterDna: "indie editorial character (1:3.6 ratio), soft wavy hair, cozy knitwear or apron, warm espresso ink outline",
	},
	"midnight-groove": {
		id: "midnight-groove",
		labelKo: "미드나잇 그루브",
		defaultPreset: "flat-cel",
		defaultMode: "music",
		strokeWidth: 2.5,
		shadowOffset: 4,
		motif: "diagonal-grain",
		palettes: [
			p("obsidian-coral", "Obsidian Coral", "#151722", "#222638", "#292E42", "#F3EEE4", "#4BB8B8", "#F25C54", "#F4B942", "#8F96AB"),
			p("vinyl-cream", "Vinyl Cream", "#F0EAE0", "#E1D9CB", "#FAF6F0", "#151722", "#318E91", "#E5534B", "#E9AF3A", "#666A78"),
		],
		paletteToneDesc: [
			"warm obsidian stage, off-white ink, electric coral, warm amber, muted cyan",
			"vintage vinyl sleeve cream, obsidian ink, muted cyan, electric coral, warm amber",
		],
		lineWeight: "sharp studio ink contour with high-contrast album-cover clarity",
		surfaceTexture: "indie album cover live session style, matte risograph grain, flat 2-tone stage lighting",
		characterDna: "indie band animation character (1:4 ratio), textured hair, oversized vintage jacket, headphones accent",
	},
	"swiss-pop": {
		id: "swiss-pop",
		labelKo: "스위스 팝",
		defaultPreset: "flat-cel",
		defaultMode: "explainer",
		strokeWidth: 2.5,
		shadowOffset: 3,
		motif: "fine-grid",
		palettes: [
			p("gallery-signal", "Gallery Signal", "#F4F2EC", "#E7E4DC", "#FBFAF6", "#18181B", "#2447B8", "#DC3C2A", "#E6B83A", "#65656B"),
			p("keynote-dark", "Keynote Dark", "#18181B", "#232329", "#2B2B33", "#F4F2EC", "#3D63DC", "#E34A38", "#EBBF44", "#9898A2"),
		],
		paletteToneDesc: [
			"gallery chalk white, carbon ink, signal red, ultramarine blue, warm ochre",
			"matte carbon dark, chalk white ink, ultramarine blue, signal red, warm ochre",
		],
		lineWeight: "razor-clean thin carbon ink hairline (Swiss graphic precision)",
		surfaceTexture: "contemporary Swiss poster motion graphic style, modular grid, solid matte color blocking",
		characterDna: "contemporary editorial studio character (1:4 ratio), cropped jacket, minimal carbon ink outline",
	},
};

export function isFlat2dTheme(value: string): value is Flat2dLegacyTheme {
	return (FLAT2D_THEMES as readonly string[]).includes(value);
}

export function getThemeSpec(theme: string): Flat2dThemeSpec | undefined {
	if (isFlat2dTheme(theme)) return FLAT2D_THEME_SPECS[theme];
	return undefined;
}

export function resolveDesignSystemFallback(theme?: string, preset?: Flat2dPreset): Flat2dDesignSystem {
	if (theme && isFlat2dTheme(theme)) {
		return themeSpecToDesignSystem(FLAT2D_THEME_SPECS[theme]);
	}
	if (preset === "doodle") {
		return {
			...NEUTRAL_STARTER_DESIGN_SYSTEM,
			craft: { ...NEUTRAL_STARTER_DESIGN_SYSTEM.craft, strokeWidthPx: 3, shadowOffsetPx: 3, paperGrainOpacity: 0.12, stageMotif: "warm-vignette" },
		};
	}
	return NEUTRAL_STARTER_DESIGN_SYSTEM;
}
