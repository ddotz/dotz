import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	getCharacterModeSpec,
	getFormatSpec,
	getPlatformSpec,
	getStackSpec,
	isCharacterMode,
	isDesignFormat,
	isFlowStyle,
	isPlatform,
	isStack,
	type CharacterModeId,
	type DesignFormatId,
	type FlowStyleId,
	type PlatformId,
	type StackId,
} from "./catalog.ts";
import { loadJson, normalizeSlug, videoDirectionRoot, writeAtomic } from "./store.ts";

export type SeriesBible = {
	slug: string;
	name: string;
	platform: PlatformId;
	aspect: "16:9" | "9:16" | "1:1";
	resolution: string;
	format: DesignFormatId;
	characterMode: CharacterModeId;
	stack: StackId;
	flowCharacter?: string;
	flowWorld?: string;
	flowStyle?: FlowStyleId;
	palette?: string;
	subtitleStyle: string;
	safeZone: string;
	lookbookRef?: string;
	notes?: string;
	locked: boolean;
	createdAt: string;
	updatedAt: string;
};

export type CreateBibleInput = {
	slug: string;
	name: string;
	platform: string;
	format: string;
	characterMode: string;
	stack: string;
	flowCharacter?: string;
	flowWorld?: string;
	flowStyle?: string;
	palette?: string;
	subtitleStyle?: string;
	lookbookRef?: string;
	notes?: string;
	overwrite?: boolean;
};

export type UpdateBiblePatch = Partial<Omit<CreateBibleInput, "slug" | "overwrite">> & {
	force?: boolean;
};

export type EpisodeBrief = {
	slug: string;
	episode: string;
	durationSec: number;
	locked: boolean;
	commandHints: string[];
	summaryLines: string[];
	briefMarkdown: string;
	bible: SeriesBible;
};

function biblesDir(dataDir: string): string {
	return join(videoDirectionRoot(dataDir), "bibles");
}

function biblePath(dataDir: string, slug: string): string {
	return join(biblesDir(dataDir), `${normalizeSlug(slug, "bible slug")}.json`);
}

function validateEnums(input: { platform?: string; format?: string; characterMode?: string; stack?: string; flowStyle?: string }): void {
	if (input.platform !== undefined && !isPlatform(input.platform)) {
		throw new Error(`지원하지 않는 platform이에요: "${input.platform}" (youtube | shorts | reels | square)`);
	}
	if (input.format !== undefined && !isDesignFormat(input.format)) {
		throw new Error(`지원하지 않는 format이에요: "${input.format}"`);
	}
	if (input.characterMode !== undefined && !isCharacterMode(input.characterMode)) {
		throw new Error(`지원하지 않는 character-mode이에요: "${input.characterMode}"`);
	}
	if (input.stack !== undefined && !isStack(input.stack)) {
		throw new Error(`지원하지 않는 stack이에요: "${input.stack}"`);
	}
	if (input.flowStyle !== undefined && input.flowStyle !== "" && !isFlowStyle(input.flowStyle)) {
		throw new Error(`지원하지 않는 flow-style이에요: "${input.flowStyle}"`);
	}
}

export function getBible(dataDir: string, slug: string): SeriesBible | null {
	try {
		const parsed = loadJson<SeriesBible>(biblePath(dataDir, slug));
		if (!parsed || typeof parsed.slug !== "string" || typeof parsed.format !== "string") return null;
		return parsed;
	} catch {
		return null;
	}
}

export function listBibles(dataDir: string): SeriesBible[] {
	const root = biblesDir(dataDir);
	if (!existsSync(root)) return [];
	const items: SeriesBible[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		const parsed = loadJson<SeriesBible>(join(root, entry.name));
		if (parsed && typeof parsed.slug === "string" && typeof parsed.format === "string") {
			items.push(parsed);
		}
	}
	return items.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.slug.localeCompare(b.slug)));
}

export function createBible(dataDir: string, input: CreateBibleInput): SeriesBible {
	const slug = normalizeSlug(input.slug, "bible slug");
	const file = biblePath(dataDir, slug);
	if (existsSync(file) && !input.overwrite) {
		throw new Error(`이미 존재하는 바이블이에요: ${slug} (--overwrite 또는 bible update를 사용하세요)`);
	}
	const name = input.name.trim();
	if (!name) throw new Error("bible create requires --name");
	validateEnums(input);

	const platform = getPlatformSpec(input.platform as PlatformId);
	const format = getFormatSpec(input.format as DesignFormatId);
	const now = new Date().toISOString();
	const bible: SeriesBible = {
		slug,
		name,
		platform: platform.id,
		aspect: platform.aspect,
		resolution: `${platform.width}x${platform.height}`,
		format: format.id,
		characterMode: input.characterMode as CharacterModeId,
		stack: input.stack as StackId,
		...(input.flowCharacter?.trim() ? { flowCharacter: normalizeSlug(input.flowCharacter, "flow-character") } : {}),
		...(input.flowWorld?.trim() ? { flowWorld: normalizeSlug(input.flowWorld, "flow-world") } : {}),
		...(input.flowStyle?.trim() ? { flowStyle: input.flowStyle.trim() as FlowStyleId } : {}),
		...(input.palette?.trim() ? { palette: input.palette.trim() } : {}),
		subtitleStyle: input.subtitleStyle?.trim() || format.subtitleStyle,
		safeZone: platform.safeZoneKo,
		...(input.lookbookRef?.trim() ? { lookbookRef: normalizeSlug(input.lookbookRef, "lookbook-ref") } : {}),
		...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
		locked: false,
		createdAt: now,
		updatedAt: now,
	};
	writeAtomic(file, `${JSON.stringify(bible, null, 2)}\n`);
	return bible;
}

export function updateBible(dataDir: string, slug: string, patch: UpdateBiblePatch): SeriesBible {
	const current = getBible(dataDir, slug);
	if (!current) throw new Error(`바이블을 찾을 수 없어요: ${slug}`);
	if (current.locked && !patch.force) {
		throw new Error(`잠긴 바이블은 수정할 수 없어요: ${current.slug} (lock --unlock 후 수정하거나 --force 사용)`);
	}
	validateEnums(patch);

	const nextPlatform = patch.platform ? getPlatformSpec(patch.platform as PlatformId) : getPlatformSpec(current.platform);
	const next: SeriesBible = {
		...current,
		...(patch.name !== undefined && patch.name.trim() ? { name: patch.name.trim() } : {}),
		platform: nextPlatform.id,
		aspect: nextPlatform.aspect,
		resolution: `${nextPlatform.width}x${nextPlatform.height}`,
		safeZone: nextPlatform.safeZoneKo,
		...(patch.format ? { format: patch.format as DesignFormatId } : {}),
		...(patch.characterMode ? { characterMode: patch.characterMode as CharacterModeId } : {}),
		...(patch.stack ? { stack: patch.stack as StackId } : {}),
		...(patch.flowCharacter !== undefined ? { flowCharacter: patch.flowCharacter.trim() ? normalizeSlug(patch.flowCharacter, "flow-character") : undefined } : {}),
		...(patch.flowWorld !== undefined ? { flowWorld: patch.flowWorld.trim() ? normalizeSlug(patch.flowWorld, "flow-world") : undefined } : {}),
		...(patch.flowStyle !== undefined ? { flowStyle: patch.flowStyle.trim() ? (patch.flowStyle.trim() as FlowStyleId) : undefined } : {}),
		...(patch.palette !== undefined ? { palette: patch.palette.trim() || undefined } : {}),
		...(patch.subtitleStyle !== undefined && patch.subtitleStyle.trim() ? { subtitleStyle: patch.subtitleStyle.trim() } : {}),
		...(patch.lookbookRef !== undefined ? { lookbookRef: patch.lookbookRef.trim() ? normalizeSlug(patch.lookbookRef, "lookbook-ref") : undefined } : {}),
		...(patch.notes !== undefined ? { notes: patch.notes.trim() || undefined } : {}),
		updatedAt: new Date().toISOString(),
	};
	writeAtomic(biblePath(dataDir, current.slug), `${JSON.stringify(next, null, 2)}\n`);
	return next;
}

export function lockBible(dataDir: string, slug: string, locked = true): SeriesBible {
	const current = getBible(dataDir, slug);
	if (!current) throw new Error(`바이블을 찾을 수 없어요: ${slug}`);
	const next: SeriesBible = { ...current, locked, updatedAt: new Date().toISOString() };
	writeAtomic(biblePath(dataDir, current.slug), `${JSON.stringify(next, null, 2)}\n`);
	return next;
}

export function deleteBible(dataDir: string, slug: string): boolean {
	const current = getBible(dataDir, slug);
	if (!current) return false;
	rmSync(biblePath(dataDir, current.slug), { force: true });
	return true;
}

function buildCommandHints(bible: SeriesBible, episode: string, durationSec: number): string[] {
	const hints: string[] = [];
	if (bible.stack === "flow-studio") {
		const styleFlag = bible.flowStyle ? ` --video-style ${bible.flowStyle}` : "";
		const charFlag = bible.flowCharacter ? ` --character ${bible.flowCharacter}` : "";
		const worldFlag = bible.flowWorld ? ` --world ${bible.flowWorld}` : "";
		hints.push(`bun {repo}/features/flow-studio/bin/flow.ts story plan ${bible.slug}-ep --title "${episode}" --aspect ${bible.aspect} --duration ${durationSec}${charFlag}${worldFlag}${styleFlag} --json`);
		hints.push(`bun {repo}/features/flow-studio/bin/flow.ts story assemble ${bible.slug}-ep --subtitle-style ${bible.subtitleStyle} --json`);
	} else if (bible.stack === "reelforge" || bible.stack === "hybrid-flow-reelforge") {
		hints.push(`bun {repo}/features/reelforge/bin/reelforge.ts init <projectDir> --format ${bible.aspect}`);
		if (bible.stack === "hybrid-flow-reelforge") {
			hints.push("bun {repo}/features/reelforge/bin/reelforge.ts images <projectDir>");
		}
		hints.push("bun {repo}/features/reelforge/bin/reelforge.ts run <projectDir> --profile real && bun {repo}/features/reelforge/bin/reelforge.ts strip-qc <projectDir>");
	} else if (bible.stack === "hybrid-flow-remotion") {
		const transparentFlag = bible.characterMode === "mascot-overlay" ? " --transparent" : "";
		hints.push(`bun {repo}/features/flow-studio/bin/flow.ts generate --kind image${transparentFlag} --title "${episode} 비주얼" --aspect ${bible.aspect} --text "..." --json`);
		hints.push("Remotion Composition에서 useCurrentFrame()으로 가사·도표·자막·마스코트 합성 후 1fps 스트립 QC");
	} else {
		hints.push(`코드 스택(${bible.stack})으로 ${bible.resolution} 결정적 프레임 렌더 → 3프레임 PNG 확인 → ffmpeg -pix_fmt yuv420p`);
	}
	return hints;
}

export function compileEpisodeBrief(bible: SeriesBible, opts: { episode: string; durationSec?: number }): EpisodeBrief {
	const episode = opts.episode.trim();
	if (!episode) throw new Error("bible brief requires --episode");
	const durationSec = Number.isFinite(opts.durationSec) && (opts.durationSec ?? 0) > 0 ? Math.round(opts.durationSec!) : 60;
	const fmt = getFormatSpec(bible.format);
	const chr = getCharacterModeSpec(bible.characterMode);
	const stk = getStackSpec(bible.stack);
	const plat = getPlatformSpec(bible.platform);
	const commandHints = buildCommandHints(bible, episode, durationSec);

	const summaryLines = [
		`시리즈: ${bible.name} (${bible.slug}) ${bible.locked ? "[잠금]" : "[초안]"}`,
		`에피소드: ${episode} · 목표 길이 ${durationSec}초`,
		`규격: ${plat.nameKo} (${bible.resolution}) · 세이프존: ${bible.safeZone}`,
		`디렉팅: ${fmt.nameKo} × ${chr.nameKo} → ${stk.nameKo}`,
		`자막: ${bible.subtitleStyle} (keep-all · 대비 >= 4.5:1 · 행당 <= ${plat.maxCharsPerLine}자)`,
		...(bible.flowCharacter || bible.flowWorld || bible.flowStyle
			? [`Flow 연결: ${[bible.flowWorld ? `world=${bible.flowWorld}` : "", bible.flowCharacter ? `character=${bible.flowCharacter}` : "", bible.flowStyle ? `style=${bible.flowStyle}` : ""].filter(Boolean).join(", ")}`]
			: []),
		...(bible.palette ? [`팔레트: ${bible.palette}`] : []),
		...(bible.notes ? [`메모: ${bible.notes}`] : []),
	];

	const briefMarkdown = [
		`## 영상 제작 브리프 — ${bible.name} / ${episode}`,
		...summaryLines.map(line => `- ${line}`),
		"",
		"### 실행 경로",
		...commandHints.map(cmd => `- \`${cmd}\``),
		"",
		"### 마감 QC",
		`- 시각: ${stk.verifyHint} (시작·중간·끝 3프레임 PNG 육안 점검 포함)`,
		"- 오디오: 통합 음압 -14 LUFS (`loudnorm=I=-14:TP=-1.5:LRA=11`), 발화 구간 BGM 덕킹",
		"- 참조: `{repo}/features/video-direction/SKILL.md`",
	].join("\n");

	return {
		slug: bible.slug,
		episode,
		durationSec,
		locked: bible.locked,
		commandHints,
		summaryLines,
		briefMarkdown,
		bible,
	};
}
