import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { buildCompositionTsx } from "./flat2d-templates.ts";
import { writeAtomic } from "./store.ts";

export type ParsedSpriteManifest = {
	spriteSheet?: string;
	frameCount?: number;
	defaultAction?: string;
	actions?: Record<string, unknown>;
	[key: string]: unknown;
};

export type BindSpritePackOptions = {
	force?: boolean;
};

export type BindSpritePackResult = {
	ok: true;
	projectDir: string;
	manifestPath: string;
	sheetPath: string;
	frameCount: number;
	actions: string[];
	updatedScenes: number;
	compositionUpdated: boolean;
	summaryLines: string[];
};

const COMP_IMPORT_TARGET = `import type { SpriteManifest, StoryboardDoc } from "./engine/types";`;
const COMP_MANIFEST_TARGET = `const spriteManifest: SpriteManifest | null = null;`;
const COMP_SHEET_TARGET = `spriteSheetFile={undefined}`;

export function resolveSafeManifestSheetPath(manifestDir: string, sheetRel: string): string {
	const trimmed = sheetRel.trim();
	if (!trimmed || trimmed.includes("\0") || isAbsolute(trimmed)) {
		throw new Error(`유효하지 않은 manifest.spriteSheet 경로예요: "${sheetRel}"`);
	}
	const baseDir = resolve(manifestDir);
	const absSheet = resolve(baseDir, trimmed);
	const rel = relative(baseDir, absSheet);
	if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel)) {
		throw new Error(`manifest.spriteSheet 경로가 manifest 디렉터리를 벗어났어요: "${sheetRel}"`);
	}
	return absSheet;
}

export function loadSpriteManifestSafe(manifestPath: string): {
	absManifest: string;
	manifest: ParsedSpriteManifest;
	sheetRel: string;
	absSheet: string;
} {
	const absManifest = resolve(manifestPath);
	if (!existsSync(absManifest)) {
		throw new Error(`스프라이트 manifest.json을 찾을 수 없어요: ${absManifest}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(absManifest, "utf8"));
	} catch (err) {
		throw new Error(`스프라이트 manifest.json 파싱 실패: ${absManifest} (${err instanceof Error ? err.message : String(err)})`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`스프라이트 manifest.json은 객체여야 해요: ${absManifest}`);
	}
	const manifest = parsed as ParsedSpriteManifest;
	if (typeof manifest.spriteSheet !== "string" || !manifest.spriteSheet.trim()) {
		throw new Error(`manifest.spriteSheet 문자열 필드가 필요해요: ${absManifest}`);
	}
	const sheetRel = manifest.spriteSheet.trim();
	const absSheet = resolveSafeManifestSheetPath(dirname(absManifest), sheetRel);
	if (!existsSync(absSheet)) {
		throw new Error(`스프라이트 시트 PNG를 찾을 수 없어요: ${absSheet}`);
	}
	return { absManifest, manifest, sheetRel, absSheet };
}

export function pickAvailableAction(
	available: readonly string[],
	defaultAction: string | undefined,
	preferred: readonly string[],
): string | undefined {
	if (available.length === 0) return undefined;
	for (const p of preferred) {
		if (available.includes(p)) return p;
	}
	if (defaultAction && available.includes(defaultAction)) return defaultAction;
	return available[0];
}

export function bindSpritePackToProject(
	projectDir: string,
	manifestPath: string,
	opts: BindSpritePackOptions = {},
): BindSpritePackResult {
	const absDir = resolve(projectDir);
	const sbPath = join(absDir, "storyboard.json");
	if (!existsSync(sbPath)) {
		throw new Error(`storyboard.json을 찾을 수 없어요: ${sbPath}`);
	}
	const { absManifest, manifest: manifestObj, sheetRel, absSheet } = loadSpriteManifestSafe(manifestPath);

	let sbParsed: unknown;
	try {
		sbParsed = JSON.parse(readFileSync(sbPath, "utf8"));
	} catch (err) {
		throw new Error(`storyboard.json 파싱 실패: ${sbPath} (${err instanceof Error ? err.message : String(err)})`);
	}
	if (!sbParsed || typeof sbParsed !== "object" || Array.isArray(sbParsed)) {
		throw new Error(`유효하지 않은 storyboard.json 형식이에요: ${sbPath}`);
	}
	const sb = sbParsed as {
		audioFile?: string;
		characterRenderer?: string;
		spriteManifestFile?: string;
		scenes: Array<Record<string, unknown>>;
	};

	const compPath = join(absDir, "src", "Composition.tsx");
	let nextCompContent: string | null = null;
	if (existsSync(compPath)) {
		const rawComp = readFileSync(compPath, "utf8");
		if (!rawComp.includes("../public/sprite/manifest.json")) {
			const hasImport = rawComp.includes(COMP_IMPORT_TARGET);
			const hasManifest = rawComp.includes(COMP_MANIFEST_TARGET);
			const hasSheet = rawComp.includes(COMP_SHEET_TARGET);
			if (hasImport && hasManifest && hasSheet) {
				const nextImportLine = `${COMP_IMPORT_TARGET}\nimport rawSpriteManifest from "../public/sprite/manifest.json";`;
				nextCompContent = rawComp
					.replace(COMP_IMPORT_TARGET, nextImportLine)
					.replace(COMP_MANIFEST_TARGET, `const spriteManifest: SpriteManifest | null = rawSpriteManifest as unknown as SpriteManifest;`)
					.replace(COMP_SHEET_TARGET, `spriteSheetFile="sprite/sprite-sheet.png"`);
			} else if (opts.force) {
				nextCompContent = buildCompositionTsx({ hasAudio: Boolean(sb.audioFile), hasSprite: true });
			} else {
				const missing: string[] = [];
				if (!hasImport) missing.push("types import");
				if (!hasManifest) missing.push("spriteManifest null 선언");
				if (!hasSheet) missing.push("spriteSheetFile={undefined}");
				throw new Error(
					`Composition.tsx 자동 패치 패턴이 일치하지 않아요(누락: ${missing.join(", ")}). 커스텀 코드를 보존하려면 수동 연결하거나 전체 재생성이 필요하면 --force를 사용하세요: ${compPath}`,
				);
			}
		}
	}

	const dstDir = join(absDir, "public", "sprite");
	const dstManifest = join(dstDir, "manifest.json");
	const dstSheet = join(dstDir, "sprite-sheet.png");
	mkdirSync(dstDir, { recursive: true });
	copyFileSync(absSheet, dstSheet);
	if (sheetRel !== "sprite-sheet.png") {
		writeAtomic(dstManifest, `${JSON.stringify({ ...manifestObj, spriteSheet: "sprite-sheet.png" }, null, 2)}\n`);
	} else {
		copyFileSync(absManifest, dstManifest);
	}

	const actions =
		manifestObj.actions && typeof manifestObj.actions === "object"
			? Object.keys(manifestObj.actions)
			: [];
	const defaultAction = typeof manifestObj.defaultAction === "string" ? manifestObj.defaultAction : undefined;

	sb.characterRenderer = "sprite-sheet";
	sb.spriteManifestFile = "sprite/manifest.json";

	let updatedScenes = 0;
	if (Array.isArray(sb.scenes)) {
		for (const scene of sb.scenes) {
			const placement = typeof scene.characterPlacement === "string" ? scene.characterPlacement : "none";
			if (placement === "none" || actions.length === 0) continue;
			const curAction = typeof scene.characterAction === "string" ? scene.characterAction : undefined;
			if (!curAction || !actions.includes(curAction)) {
				const preferred = curAction
					? [curAction, "idle", "talk", "explain", "drum"]
					: ["idle", "talk", "explain", "drum"];
				const picked = pickAvailableAction(actions, defaultAction, preferred);
				if (picked) {
					scene.characterAction = picked;
					updatedScenes++;
				}
			}
		}
	}
	writeAtomic(sbPath, `${JSON.stringify(sb, null, 2)}\n`);

	let compositionUpdated = false;
	if (nextCompContent !== null) {
		writeAtomic(compPath, nextCompContent);
		compositionUpdated = true;
	}

	const frameCount = typeof manifestObj.frameCount === "number" ? manifestObj.frameCount : 0;
	return {
		ok: true,
		projectDir: absDir,
		manifestPath: dstManifest,
		sheetPath: dstSheet,
		frameCount,
		actions,
		updatedScenes,
		compositionUpdated,
		summaryLines: [
			`스프라이트 팩 연결 완료: ${absDir} (기존 storyboard.json 씬·배경·소품 보존)`,
			`  프레임 ${frameCount}장 · 액션 [${actions.join(", ") || "default"}] · 액션 보정 씬 ${updatedScenes}개 · Composition 갱신=${compositionUpdated}`,
			`[file] ${dstManifest}`,
			`[file] ${dstSheet}`,
		],
	};
}
