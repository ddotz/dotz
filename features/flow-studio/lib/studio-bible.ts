import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { VoiceProfile } from "./audio-studio.ts";
import { flowRoot, loadJsonFile, writeAtomic } from "./store.ts";
import { getUnslopNegativeTerms, mergeNegativeTerms } from "./unslop.ts";
import { isVideoStylePreset, type VideoStylePreset } from "./video-styles.ts";

import {
	buildOnModelExpressionGuardrail,
	isCharacterExpressionRange,
	isOnModelExpressionPresetId,
	ON_MODEL_EXPRESSION_BANS,
	ON_MODEL_EXPRESSION_PRESETS,
	type CharacterDetailSpec,
	type CharacterExpressionRange,
	type FlowRefSlot,
	type OnModelExpressionPreset,
	type OnModelExpressionPresetId,
} from "./studio-expressions.ts";

export { buildOnModelExpressionGuardrail, isCharacterExpressionRange, isOnModelExpressionPresetId, ON_MODEL_EXPRESSION_BANS, ON_MODEL_EXPRESSION_PRESETS };
export type { CharacterDetailSpec, CharacterExpressionRange, FlowRefSlot, OnModelExpressionPreset, OnModelExpressionPresetId };

export type FlowRefAssetLink = {
	projectId: string;
	assetId: string;
	editUrl: string;
	localPath: string;
	deliveredPath?: string;
	updatedAt: string;
};

export type FlowCharacterSheet = {
	id: string;
	name: string;
	role?: string;
	summary: string;
	visualLock: string;
	detailSpec?: CharacterDetailSpec;
	expressionRange?: CharacterExpressionRange;
	defaultOutfit: string;
	outfits: Record<string, string>;
	voiceAndTone?: string;
	voiceProfile?: VoiceProfile;
	rules: string[];
	avoid: string[];
	worldId?: string;
	refs: {
		heroPortrait?: string;
		turnaround?: string;
		expressions?: string;
		extra?: string[];
	};
	refAssets?: Partial<Record<FlowRefSlot, FlowRefAssetLink>>;
	locked: boolean;
	createdAt: string;
	updatedAt: string;
};

export type FlowWorldLocation = {
	name: string;
	description: string;
	refPath?: string;
	projectId?: string;
	assetId?: string;
};

export type FlowWorldSheet = {
	id: string;
	name: string;
	summary: string;
	stylePreset?: VideoStylePreset;
	styleGuide: string;
	palette?: string;
	lighting?: string;
	locations: Record<string, FlowWorldLocation>;
	rules: string[];
	avoid: string[];
	characterIds: string[];
	refs: {
		styleBoard?: string;
		extra?: string[];
	};
	createdAt: string;
	updatedAt: string;
};

export type ContinuityBundle = {
	characters: FlowCharacterSheet[];
	world: FlowWorldSheet | null;
	continuityPromptBlock: string;
	avoid: string[];
	ingredientPaths: string[];
	koSummaryNote: string;
};

export function studioRoot(dataDir: string): string {
	return join(flowRoot(dataDir), "studio");
}

export function normalizeStudioId(raw: string, label = "id"): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	if (!cleaned || !/^[a-z0-9][a-z0-9_-]*$/.test(cleaned)) {
		throw new Error(`Invalid ${label}: "${raw}" (use lowercase letters, numbers, -, _)`);
	}
	return cleaned;
}

function characterDir(dataDir: string, id: string): string {
	return join(studioRoot(dataDir), "characters", normalizeStudioId(id, "character id"));
}

function characterSheetPath(dataDir: string, id: string): string {
	return join(characterDir(dataDir, id), "sheet.json");
}

function worldDir(dataDir: string, id: string): string {
	return join(studioRoot(dataDir), "worlds", normalizeStudioId(id, "world id"));
}

function worldSheetPath(dataDir: string, id: string): string {
	return join(worldDir(dataDir, id), "sheet.json");
}

function dedupeStrings(items: Array<string | undefined>): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of items) {
		const v = (raw ?? "").trim();
		if (!v || seen.has(v)) continue;
		seen.add(v);
		out.push(v);
	}
	return out;
}

export function getCharacter(dataDir: string, id: string): FlowCharacterSheet | null {
	try {
		const parsed = loadJsonFile<FlowCharacterSheet>(characterSheetPath(dataDir, id));
		if (!parsed || typeof parsed.id !== "string" || typeof parsed.visualLock !== "string") return null;
		return parsed;
	} catch (err) {
		void err;
		return null;
	}
}

export function listCharacters(dataDir: string): FlowCharacterSheet[] {
	const root = join(studioRoot(dataDir), "characters");
	if (!existsSync(root)) return [];
	const list: FlowCharacterSheet[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const parsed = loadJsonFile<FlowCharacterSheet>(join(root, entry.name, "sheet.json"));
		if (parsed && typeof parsed.id === "string" && typeof parsed.visualLock === "string") {
			list.push(parsed);
		}
	}
	return list.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

function sanitizeDetailSpec(spec?: CharacterDetailSpec): CharacterDetailSpec | undefined {
	if (!spec) return undefined;
	const clean: CharacterDetailSpec = {};
	const keys: Array<keyof CharacterDetailSpec> = [
		"proportions",
		"hair",
		"eyes",
		"skinOrSurface",
		"outfitDetails",
		"signatureProps",
		"lineworkOrRender",
	];
	for (const k of keys) {
		const v = spec[k]?.trim();
		if (v) clean[k] = v;
	}
	return Object.keys(clean).length > 0 ? clean : undefined;
}

export function buildCharacterLockPrompt(
	char: FlowCharacterSheet,
	opts?: { outfitKey?: string; includeExpressionGuardrail?: boolean },
): string {
	const outfitText = (opts?.outfitKey && char.outfits[opts.outfitKey]) || char.defaultOutfit;
	const parts: string[] = [`- ${char.name}: ${char.visualLock}.`];
	const ds = char.detailSpec;
	if (ds) {
		const tokens: string[] = [];
		if (ds.proportions) tokens.push(`Proportions: ${ds.proportions}`);
		if (ds.hair) tokens.push(`Hair: ${ds.hair}`);
		if (ds.eyes) tokens.push(`Eyes: ${ds.eyes}`);
		if (ds.skinOrSurface) tokens.push(`Skin/Surface: ${ds.skinOrSurface}`);
		if (ds.outfitDetails) tokens.push(`Outfit Palette & Details: ${ds.outfitDetails}`);
		if (ds.signatureProps) tokens.push(`Signature Props: ${ds.signatureProps}`);
		if (ds.lineworkOrRender) tokens.push(`Linework/Render: ${ds.lineworkOrRender}`);
		if (tokens.length > 0) parts.push(`Immutable Detail Tokens (${tokens.join("; ")}).`);
	}
	parts.push(`Wearing ${outfitText}.`);
	if (char.voiceAndTone) parts.push(`Voice/Manner: ${char.voiceAndTone}.`);
	if (char.rules.length) parts.push(`Must keep: ${char.rules.join(", ")}.`);
	if (opts?.includeExpressionGuardrail !== false) {
		parts.push(buildOnModelExpressionGuardrail(char.expressionRange ?? "natural"));
	}
	return parts.join(" ");
}

export function createCharacter(
	dataDir: string,
	spec: {
		id: string;
		name: string;
		role?: string;
		summary?: string;
		visualLock: string;
		detailSpec?: CharacterDetailSpec;
		expressionRange?: CharacterExpressionRange;
		defaultOutfit?: string;
		outfits?: Record<string, string>;
		voiceAndTone?: string;
		voiceProfile?: VoiceProfile;
		rules?: string[];
		avoid?: string[];
		worldId?: string;
		refs?: FlowCharacterSheet["refs"];
		overwrite?: boolean;
	},
): FlowCharacterSheet {
	const id = normalizeStudioId(spec.id, "character id");
	const path = characterSheetPath(dataDir, id);
	if (existsSync(path) && !spec.overwrite) {
		throw new Error(`Character already exists: ${id} (pass --overwrite or use character update)`);
	}
	const name = spec.name.trim();
	const visualLock = spec.visualLock.trim();
	if (!name) throw new Error("character requires --name");
	if (!visualLock) throw new Error("character requires --visual-lock");
	const now = new Date().toISOString();
	const worldId = spec.worldId ? normalizeStudioId(spec.worldId, "world id") : undefined;
	const defaultOutfit = (spec.defaultOutfit ?? "").trim() || "signature everyday outfit matching the character concept";
	const outfits: Record<string, string> = { default: defaultOutfit, ...(spec.outfits ?? {}) };
	const cleanDetail = sanitizeDetailSpec(spec.detailSpec);
	const expressionRange = isCharacterExpressionRange(spec.expressionRange) ? spec.expressionRange : undefined;
	const sheet: FlowCharacterSheet = {
		id,
		name,
		...(spec.role?.trim() ? { role: spec.role.trim() } : {}),
		summary: (spec.summary ?? "").trim() || `${name} 캐릭터 설정시트`,
		visualLock,
		...(cleanDetail ? { detailSpec: cleanDetail } : {}),
		...(expressionRange ? { expressionRange } : {}),
		defaultOutfit,
		outfits,
		...(spec.voiceAndTone?.trim() ? { voiceAndTone: spec.voiceAndTone.trim() } : {}),
		...(spec.voiceProfile ? { voiceProfile: spec.voiceProfile } : {}),
		rules: dedupeStrings(spec.rules ?? []),
		avoid: dedupeStrings(spec.avoid ?? []),
		...(worldId ? { worldId } : {}),
		refs: {
			...(spec.refs?.heroPortrait ? { heroPortrait: resolve(spec.refs.heroPortrait) } : {}),
			...(spec.refs?.turnaround ? { turnaround: resolve(spec.refs.turnaround) } : {}),
			...(spec.refs?.expressions ? { expressions: resolve(spec.refs.expressions) } : {}),
			...(spec.refs?.extra?.length ? { extra: spec.refs.extra.map(p => resolve(p)) } : {}),
		},
		locked: false,
		createdAt: now,
		updatedAt: now,
	};
	writeAtomic(path, `${JSON.stringify(sheet, null, 2)}\n`);
	if (worldId) {
		const world = getWorld(dataDir, worldId);
		if (world && !world.characterIds.includes(id)) {
			updateWorld(dataDir, worldId, { characterIds: [...world.characterIds, id] });
		}
	}
	return sheet;
}

export function updateCharacter(
	dataDir: string,
	id: string,
	patch: Partial<Omit<FlowCharacterSheet, "id" | "createdAt" | "updatedAt">>,
): FlowCharacterSheet {
	const current = getCharacter(dataDir, id);
	if (!current) throw new Error(`Character not found: ${id}`);
	const mergedDetail =
		patch.detailSpec !== undefined
			? sanitizeDetailSpec({ ...(current.detailSpec ?? {}), ...patch.detailSpec })
			: current.detailSpec;
	const next: FlowCharacterSheet = {
		...current,
		...(patch.name !== undefined ? { name: patch.name.trim() || current.name } : {}),
		...(patch.role !== undefined ? { role: patch.role.trim() } : {}),
		...(patch.summary !== undefined ? { summary: patch.summary.trim() } : {}),
		...(patch.visualLock !== undefined ? { visualLock: patch.visualLock.trim() || current.visualLock } : {}),
		...(mergedDetail ? { detailSpec: mergedDetail } : {}),
		...(patch.expressionRange !== undefined && isCharacterExpressionRange(patch.expressionRange)
			? { expressionRange: patch.expressionRange }
			: {}),
		...(patch.defaultOutfit !== undefined ? { defaultOutfit: patch.defaultOutfit.trim() || current.defaultOutfit } : {}),
		...(patch.outfits !== undefined ? { outfits: { ...current.outfits, ...patch.outfits } } : {}),
		...(patch.voiceAndTone !== undefined ? { voiceAndTone: patch.voiceAndTone.trim() } : {}),
		...(patch.voiceProfile !== undefined ? { voiceProfile: patch.voiceProfile } : {}),
		...(patch.rules !== undefined ? { rules: dedupeStrings(patch.rules) } : {}),
		...(patch.avoid !== undefined ? { avoid: dedupeStrings(patch.avoid) } : {}),
		...(patch.worldId !== undefined ? { worldId: patch.worldId ? normalizeStudioId(patch.worldId, "world id") : undefined } : {}),
		...(patch.refs !== undefined ? { refs: { ...current.refs, ...patch.refs } } : {}),
		...(patch.refAssets !== undefined ? { refAssets: { ...(current.refAssets ?? {}), ...patch.refAssets } } : {}),
		...(patch.locked !== undefined ? { locked: Boolean(patch.locked) } : {}),
		updatedAt: new Date().toISOString(),
	};
	if (patch.defaultOutfit !== undefined && next.defaultOutfit) {
		next.outfits = { ...next.outfits, default: next.defaultOutfit };
	}
	writeAtomic(characterSheetPath(dataDir, current.id), `${JSON.stringify(next, null, 2)}\n`);
	return next;
}

export function attachCharacterRef(
	dataDir: string,
	id: string,
	slot: FlowRefSlot,
	filePath: string,
	assetLink?: Omit<FlowRefAssetLink, "updatedAt">,
): FlowCharacterSheet {
	const resolvedPath = resolve(filePath);
	const current = getCharacter(dataDir, id);
	if (!current) throw new Error(`Character not found: ${id}`);
	const now = new Date().toISOString();
	return updateCharacter(dataDir, id, {
		refs: { ...current.refs, [slot]: resolvedPath },
		...(assetLink
			? {
				refAssets: {
					...(current.refAssets ?? {}),
					[slot]: { ...assetLink, localPath: resolve(assetLink.localPath), updatedAt: now },
				},
			}
			: {}),
	});
}

export function lockCharacter(dataDir: string, id: string, locked = true): FlowCharacterSheet {
	return updateCharacter(dataDir, id, { locked });
}

export function deleteCharacter(dataDir: string, id: string): boolean {
	const current = getCharacter(dataDir, id);
	if (!current) return false;
	rmSync(characterDir(dataDir, current.id), { recursive: true, force: true });
	return true;
}

export function getWorld(dataDir: string, id: string): FlowWorldSheet | null {
	try {
		const parsed = loadJsonFile<FlowWorldSheet>(worldSheetPath(dataDir, id));
		if (!parsed || typeof parsed.id !== "string" || typeof parsed.styleGuide !== "string") return null;
		return parsed;
	} catch (err) {
		void err;
		return null;
	}
}

export function listWorlds(dataDir: string): FlowWorldSheet[] {
	const root = join(studioRoot(dataDir), "worlds");
	if (!existsSync(root)) return [];
	const list: FlowWorldSheet[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const parsed = loadJsonFile<FlowWorldSheet>(join(root, entry.name, "sheet.json"));
		if (parsed && typeof parsed.id === "string" && typeof parsed.styleGuide === "string") {
			list.push(parsed);
		}
	}
	return list.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

export function createWorld(
	dataDir: string,
	spec: {
		id: string;
		name: string;
		summary?: string;
		stylePreset?: VideoStylePreset;
		styleGuide: string;
		palette?: string;
		lighting?: string;
		locations?: Record<string, FlowWorldLocation>;
		rules?: string[];
		avoid?: string[];
		characterIds?: string[];
		styleBoardPath?: string;
		overwrite?: boolean;
	},
): FlowWorldSheet {
	const id = normalizeStudioId(spec.id, "world id");
	const path = worldSheetPath(dataDir, id);
	if (existsSync(path) && !spec.overwrite) {
		throw new Error(`World already exists: ${id} (pass --overwrite or use world update)`);
	}
	const name = spec.name.trim();
	const styleGuide = spec.styleGuide.trim();
	if (!name) throw new Error("world requires --name");
	if (!styleGuide) throw new Error("world requires --style-guide");
	const now = new Date().toISOString();
	const sheet: FlowWorldSheet = {
		id,
		name,
		summary: (spec.summary ?? "").trim() || `${name} 세계관 설정시트`,
		...(isVideoStylePreset(spec.stylePreset) ? { stylePreset: spec.stylePreset } : {}),
		styleGuide,
		...(spec.palette?.trim() ? { palette: spec.palette.trim() } : {}),
		...(spec.lighting?.trim() ? { lighting: spec.lighting.trim() } : {}),
		locations: spec.locations ?? {},
		rules: dedupeStrings(spec.rules ?? []),
		avoid: dedupeStrings(spec.avoid ?? []),
		characterIds: dedupeStrings((spec.characterIds ?? []).map(c => normalizeStudioId(c, "character id"))),
		refs: {
			...(spec.styleBoardPath ? { styleBoard: resolve(spec.styleBoardPath) } : {}),
		},
		createdAt: now,
		updatedAt: now,
	};
	writeAtomic(path, `${JSON.stringify(sheet, null, 2)}\n`);
	return sheet;
}

export function updateWorld(
	dataDir: string,
	id: string,
	patch: Partial<Omit<FlowWorldSheet, "id" | "createdAt" | "updatedAt">>,
): FlowWorldSheet {
	const current = getWorld(dataDir, id);
	if (!current) throw new Error(`World not found: ${id}`);
	const next: FlowWorldSheet = {
		...current,
		...(patch.name !== undefined ? { name: patch.name.trim() || current.name } : {}),
		...(patch.summary !== undefined ? { summary: patch.summary.trim() } : {}),
		...(patch.stylePreset !== undefined ? { stylePreset: isVideoStylePreset(patch.stylePreset) ? patch.stylePreset : undefined } : {}),
		...(patch.styleGuide !== undefined ? { styleGuide: patch.styleGuide.trim() || current.styleGuide } : {}),
		...(patch.palette !== undefined ? { palette: patch.palette.trim() } : {}),
		...(patch.lighting !== undefined ? { lighting: patch.lighting.trim() } : {}),
		...(patch.locations !== undefined ? { locations: { ...current.locations, ...patch.locations } } : {}),
		...(patch.rules !== undefined ? { rules: dedupeStrings(patch.rules) } : {}),
		...(patch.avoid !== undefined ? { avoid: dedupeStrings(patch.avoid) } : {}),
		...(patch.characterIds !== undefined ? { characterIds: dedupeStrings(patch.characterIds) } : {}),
		...(patch.refs !== undefined ? { refs: { ...current.refs, ...patch.refs } } : {}),
		updatedAt: new Date().toISOString(),
	};
	writeAtomic(worldSheetPath(dataDir, current.id), `${JSON.stringify(next, null, 2)}\n`);
	return next;
}

export function setWorldLocation(
	dataDir: string,
	worldId: string,
	locationKey: string,
	loc: { name?: string; description: string; refPath?: string; projectId?: string; assetId?: string },
): FlowWorldSheet {
	const key = normalizeStudioId(locationKey, "location key");
	const world = getWorld(dataDir, worldId);
	if (!world) throw new Error(`World not found: ${worldId}`);
	const existing = world.locations[key];
	const nextLoc: FlowWorldLocation = {
		name: (loc.name ?? existing?.name ?? key).trim(),
		description: loc.description.trim(),
		...(loc.refPath ? { refPath: resolve(loc.refPath) } : existing?.refPath ? { refPath: existing.refPath } : {}),
		...(loc.projectId ? { projectId: loc.projectId } : existing?.projectId ? { projectId: existing.projectId } : {}),
		...(loc.assetId ? { assetId: loc.assetId } : existing?.assetId ? { assetId: existing.assetId } : {}),
	};
	return updateWorld(dataDir, world.id, { locations: { ...world.locations, [key]: nextLoc } });
}

export function deleteWorld(dataDir: string, id: string): boolean {
	const current = getWorld(dataDir, id);
	if (!current) return false;
	rmSync(worldDir(dataDir, current.id), { recursive: true, force: true });
	return true;
}

export function compileCharacterSheetPrompt(
	char: FlowCharacterSheet,
	world: FlowWorldSheet | null,
	variant: "turnaround" | "portrait" | "expressions" = "turnaround",
	outfitKey?: string,
	opts?: { expressionRange?: CharacterExpressionRange; expressionPresets?: OnModelExpressionPresetId[] },
): { prompt: string; koSummary: string; aspect: "16:9" | "1:1" | "3:4" } {
	const outfit = (outfitKey && char.outfits[outfitKey]) || char.defaultOutfit;
	const range = opts?.expressionRange ?? char.expressionRange ?? "natural";
	const lockLine = buildCharacterLockPrompt(char, { outfitKey, includeExpressionGuardrail: false });
	const styleLine = world
		? `${world.styleGuide}${world.palette ? `. Palette: ${world.palette}` : ""}`
		: "Clean consistent studio character art with crisp anatomy, accurate proportions, and repeatable design details";
	const avoidList = mergeNegativeTerms(
		[
			"text labels",
			"watermarks",
			"inconsistent facial features",
			"cropped head or limbs",
		],
		getUnslopNegativeTerms(world?.stylePreset),
		variant === "expressions" ? ON_MODEL_EXPRESSION_BANS : undefined,
		char.avoid,
		world?.avoid,
	);

	if (variant === "portrait") {
		const prompt = [
			`Character Hero Portrait Reference (${char.name}): Front-facing medium close-up portrait showing exact facial structure, eyes, hair silhouette, and upper outfit clearly.`,
			`Identity Lock: ${lockLine}`,
			`Outfit: ${outfit}.`,
			`Visual Style: ${styleLine}.`,
			"Head Anchor & Lighting: Neutral soft studio key light, solid flat pale backdrop, identical centered eye-line framing, zero harsh shadows obscuring facial features.",
			buildOnModelExpressionGuardrail(range),
			...(char.rules.length ? [`Design Rules: ${char.rules.join("; ")}.`] : []),
			`Constraints: Avoid ${avoidList.join(", ")}.`,
		].join("\n");
		return {
			prompt,
			koSummary: `${char.name} 대표 포트레이트 레퍼런스 시트 (1:1, Ingredients 고정용)`,
			aspect: "1:1",
		};
	}

	if (variant === "expressions") {
		const presetIds: OnModelExpressionPresetId[] =
			opts?.expressionPresets && opts.expressionPresets.length > 0
				? opts.expressionPresets.slice(0, 6)
				: ["neutral", "warm_smile", "gentle_laugh", "curious_focus", "soft_surprise", "eyes_closed_blink"];
		const panelLines = presetIds.map((pid, idx) => {
			const p = ON_MODEL_EXPRESSION_PRESETS[pid];
			return `${idx + 1}) ${p.id}: ${p.facialCueEn} (${p.allowedMotionEn})`;
		});
		const prompt = [
			`Character On-Model Expression Sheet (${char.name}): Clean 3x2 grid of 6 matching head-and-shoulders portraits of the exact same character.`,
			`Identity Lock: ${lockLine}`,
			`Outfit Collar/Upper Detail: ${outfit}.`,
			`Visual Style: ${styleLine}.`,
			`Structured On-Model Expressions (${range}): ${panelLines.join("; ")}.`,
			buildOnModelExpressionGuardrail(range),
			"Head Anchor Alignment for Swap Assets: Identical skull ratio, locked horizontal eye-line height, identical front/three-quarter head angle and framing, uniform shadowless neutral studio lighting, and flat solid pale backdrop across all 6 panels so frame swaps never pop or drift in scale.",
			`Constraints: Avoid ${avoidList.join(", ")}.`,
		].join("\n");
		return {
			prompt,
			koSummary: `${char.name} 6종 On-Model 표정 설정시트 (${range}, 16:9)`,
			aspect: "16:9",
		};
	}

	const prompt = [
		`Character Turnaround Model Sheet (${char.name}): Clean 4-view full-body character reference sheet arranged side by side horizontally — front view, 3/4 view, side profile view, and back view — of the exact same character in a relaxed A-pose.`,
		`Identity Lock: ${lockLine}`,
		`Signature Outfit: ${outfit}.`,
		`Visual Style: ${styleLine}.`,
		"Sheet Layout & Lighting: Even neutral studio lighting, solid light neutral backdrop, identical head height, eye-line, and proportions aligned across all four views, crisp repeatable costume details.",
		...(char.rules.length ? [`Design Rules: ${char.rules.join("; ")}.`] : []),
		`Constraints: Avoid ${avoidList.join(", ")}.`,
	].join("\n");
	return {
		prompt,
		koSummary: `${char.name} 4면 턴어라운드 캐릭터 설정시트 (16:9)`,
		aspect: "16:9",
	};
}

export function compileCharacterExpressionAssetPrompt(
	char: FlowCharacterSheet,
	world: FlowWorldSheet | null,
	presetId: OnModelExpressionPresetId,
	opts?: { outfitKey?: string; expressionRange?: CharacterExpressionRange; transparent?: boolean },
): { prompt: string; koSummary: string; aspect: "1:1" } {
	const preset = ON_MODEL_EXPRESSION_PRESETS[presetId];
	const range = opts?.expressionRange ?? char.expressionRange ?? "natural";
	const outfit = (opts?.outfitKey && char.outfits[opts.outfitKey]) || char.defaultOutfit;
	const lockLine = buildCharacterLockPrompt(char, { outfitKey: opts?.outfitKey, includeExpressionGuardrail: false });
	const styleLine = world
		? `${world.styleGuide}${world.palette ? `. Palette: ${world.palette}` : ""}`
		: "Clean consistent studio character art with uniform linework and repeatable design details";
	const avoidList = mergeNegativeTerms(
		["text labels", "watermarks", "cast shadows", "background props", "cropped head"],
		getUnslopNegativeTerms(world?.stylePreset),
		ON_MODEL_EXPRESSION_BANS,
		char.avoid,
		world?.avoid,
	);
	const bgRule = opts?.transparent
		? "completely flat uniform solid pale background (#FFFFFF) with zero cast shadows, zero props, and clean alpha cutout edges"
		: "clean flat uniform solid pale studio backdrop with zero background props";

	const prompt = [
		`Single On-Model Expression Swap Asset (${char.name} — ${preset.id}): Front/three-quarter head-and-shoulders character portrait ready for frame-aligned expression swap.`,
		`Identity Lock: ${lockLine}`,
		`Outfit Collar/Upper Detail: ${outfit}.`,
		`Target Expression (${preset.id}): ${preset.facialCueEn}. ${preset.allowedMotionEn}.`,
		buildOnModelExpressionGuardrail(range),
		`Head Anchor & Cutout Lock: Identical skull proportion, fixed horizontal eye-line alignment, consistent camera angle and framing, uniform even studio lighting, on a ${bgRule}.`,
		`Visual Style: ${styleLine}.`,
		`Constraints: Avoid ${avoidList.join(", ")}.`,
	].join("\n");

	return {
		prompt,
		koSummary: `${char.name} On-Model 표정 애셋 (${preset.labelKo}, ${range}, 1:1)`,
		aspect: "1:1",
	};
}

export function resolveContinuityBundle(
	dataDir: string,
	opts: {
		characterIds?: string[];
		worldId?: string;
		outfit?: string;
		location?: string;
		extraIngredients?: string[];
	},
): ContinuityBundle {
	const characters: FlowCharacterSheet[] = [];
	for (const rawId of opts.characterIds ?? []) {
		const trimmed = rawId.trim();
		if (!trimmed) continue;
		const char = getCharacter(dataDir, trimmed);
		if (!char) throw new Error(`Character not found: ${trimmed}`);
		characters.push(char);
	}
	const inferredWorldId = opts.worldId?.trim() || characters.find(c => c.worldId)?.worldId;
	let world: FlowWorldSheet | null = null;
	if (inferredWorldId) {
		world = getWorld(dataDir, inferredWorldId);
		if (!world && opts.worldId?.trim()) {
			throw new Error(`World not found: ${opts.worldId.trim()}`);
		}
	}

	const lines: string[] = [];
	if (characters.length > 0) {
		lines.push("Character Continuity Lock (maintain exact likeness, proportions, hair, and outfit):");
		for (const c of characters) {
			lines.push(buildCharacterLockPrompt(c, { outfitKey: opts.outfit }));
		}
	}
	if (world) {
		const worldBits = [`World & Style Lock (${world.name}): ${world.styleGuide}.`];
		if (world.palette) worldBits.push(`Color Palette: ${world.palette}.`);
		if (world.lighting) worldBits.push(`Lighting Guide: ${world.lighting}.`);
		if (world.rules.length) worldBits.push(`World Rules: ${world.rules.join(", ")}.`);
		lines.push(worldBits.join(" "));
		if (opts.location?.trim()) {
			const locKey = normalizeStudioId(opts.location, "location");
			const matched =
				world.locations[locKey] ??
				Object.values(world.locations).find(l => l.name.toLowerCase() === opts.location!.trim().toLowerCase());
			if (matched) {
				lines.push(`Recurring Location (${matched.name}): ${matched.description}.`);
			} else {
				lines.push(`Location: ${opts.location.trim()}.`);
			}
		}
	}

	const rawCandidates: Array<string | undefined> = [...(opts.extraIngredients ?? [])];
	for (const c of characters) {
		rawCandidates.push(c.refs.heroPortrait, c.refs.turnaround, c.refs.expressions);
		if (c.refs.extra) rawCandidates.push(...c.refs.extra);
	}
	if (world) {
		if (opts.location?.trim()) {
			const locKey = normalizeStudioId(opts.location, "location");
			const matched =
				world.locations[locKey] ??
				Object.values(world.locations).find(l => l.name.toLowerCase() === opts.location!.trim().toLowerCase());
			if (matched?.refPath) rawCandidates.push(matched.refPath);
		}
		rawCandidates.push(world.refs.styleBoard);
		if (world.refs.extra) rawCandidates.push(...world.refs.extra);
	}

	const ingredientPaths: string[] = [];
	const seenPaths = new Set<string>();
	for (const candidate of rawCandidates) {
		if (!candidate?.trim()) continue;
		const abs = resolve(candidate.trim());
		if (seenPaths.has(abs) || !existsSync(abs)) continue;
		seenPaths.add(abs);
		ingredientPaths.push(abs);
		if (ingredientPaths.length >= 4) break;
	}

	const avoid = dedupeStrings([
		...characters.flatMap(c => c.avoid),
		...(world?.avoid ?? []),
	]);

	const summaryBits: string[] = [];
	if (characters.length) summaryBits.push(`캐릭터: ${characters.map(c => c.name).join(", ")}`);
	if (world) summaryBits.push(`세계관: ${world.name}`);
	if (ingredientPaths.length) summaryBits.push(`레퍼런스 ${ingredientPaths.length}장 자동 첨부`);

	return {
		characters,
		world,
		continuityPromptBlock: lines.join("\n"),
		avoid,
		ingredientPaths,
		koSummaryNote: summaryBits.join(" · "),
	};
}
