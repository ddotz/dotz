import {
	compileEpisodeBrief,
	createBible,
	deleteBible,
	getBible,
	listBibles,
	lockBible,
	updateBible,
} from "./bible.ts";
import { catalogSnapshot, isPlatform, type PlatformId } from "./catalog.ts";
import { getLookbook, planLookbook, renderLookbook, type LookbookRunner } from "./lookbook.ts";
import { recommendDirection, type RecommendInput } from "./recommend.ts";

export type VideoCliDeps = {
	dataDir: string;
	repoRoot: string;
	lookbookRunner?: LookbookRunner;
};

export type VideoCliOutcome = {
	code: number;
	json: Record<string, unknown>;
	lines: string[];
};

type FlagMap = Record<string, string | boolean>;

const BOOL_OPTIONS = new Set([
	"json",
	"help",
	"h",
	"character",
	"no-character",
	"text-heavy",
	"music-sync",
	"live",
	"3d",
	"dry-run",
	"force",
	"overwrite",
	"unlock",
]);

export function parseVideoArgs(argv: readonly string[]): { pos: string[]; flags: FlagMap } {
	const pos: string[] = [];
	const flags: FlagMap = {};
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i]!;
		if (token === "--") {
			pos.push(...argv.slice(i + 1));
			break;
		}
		if (token.startsWith("--")) {
			const eq = token.indexOf("=");
			if (eq >= 0) {
				flags[token.slice(2, eq)] = token.slice(eq + 1);
			} else {
				const key = token.slice(2);
				const next = argv[i + 1];
				if (!BOOL_OPTIONS.has(key) && next !== undefined && !next.startsWith("-")) {
					flags[key] = next;
					i++;
				} else {
					flags[key] = true;
				}
			}
		} else if (token === "-h") {
			flags.help = true;
		} else {
			pos.push(token);
		}
	}
	return { pos, flags };
}

function getStr(flags: FlagMap, key: string): string | undefined {
	const val = flags[key];
	return typeof val === "string" && val.length > 0 ? val : undefined;
}

function getBool(flags: FlagMap, key: string): boolean {
	return flags[key] === true || flags[key] === "true";
}

function fail(message: string): VideoCliOutcome {
	return { code: 1, json: { ok: false, error: message }, lines: [`오류: ${message}`] };
}

function parseRecommendInput(flags: FlagMap): RecommendInput {
	const topic = getStr(flags, "topic") ?? "";
	const rawPlatform = getStr(flags, "platform");
	if (rawPlatform && !isPlatform(rawPlatform)) {
		throw new Error(`지원하지 않는 platform이에요: "${rawPlatform}" (youtube | shorts | reels | square)`);
	}
	const rawDuration = getStr(flags, "duration");
	const durationSec = rawDuration ? Number(rawDuration) : undefined;
	const hasChar = getBool(flags, "character");
	const noChar = getBool(flags, "no-character");
	return {
		topic,
		platform: rawPlatform as PlatformId | undefined,
		durationSec,
		needsCharacter: hasChar ? true : noChar ? false : undefined,
		textHeavy: getBool(flags, "text-heavy"),
		musicSync: getBool(flags, "music-sync"),
		liveFootage: getBool(flags, "live"),
		wants3d: getBool(flags, "3d"),
	};
}

function handleCatalog(): VideoCliOutcome {
	const snap = catalogSnapshot();
	const lines = [
		`디자인 형식 (${snap.formats.length}종): ${snap.formats.map(f => `${f.id}(${f.nameKo})`).join(", ")}`,
		`캐릭터 표현 (${snap.characterModes.length}종): ${snap.characterModes.map(c => `${c.id}(${c.nameKo})`).join(", ")}`,
		`기술스택 (${snap.stacks.length}종): ${snap.stacks.map(s => s.id).join(", ")}`,
		`플랫폼 (${snap.platforms.length}종): ${snap.platforms.map(p => `${p.id} ${p.aspect}`).join(", ")}`,
	];
	return { code: 0, json: { ok: true, ...snap }, lines };
}

function handleRecommend(flags: FlagMap): VideoCliOutcome {
	const result = recommendDirection(parseRecommendInput(flags));
	return {
		code: 0,
		json: { ok: true, ...result },
		lines: [result.decisionCardMarkdown],
	};
}

async function handleLookbook(pos: string[], flags: FlagMap, deps: VideoCliDeps): Promise<VideoCliOutcome> {
	const sub = pos[1];
	if (sub === "plan") {
		const slug = getStr(flags, "slug") ?? pos[2];
		if (!slug) return fail("lookbook plan requires --slug <id>");
		const record = planLookbook(deps.dataDir, { ...parseRecommendInput(flags), slug });
		return {
			code: 0,
			json: { ok: true, lookbook: record },
			lines: [`시안 룩북 계획을 저장했어요: ${record.slug} (${record.frames.length}장)`, "", record.decisionCardMarkdown],
		};
	}
	if (sub === "get") {
		const slug = pos[2] ?? getStr(flags, "slug");
		if (!slug) return fail("lookbook get requires <slug>");
		const found = getLookbook(deps.dataDir, slug);
		if (!found) return fail(`시안 룩북을 찾을 수 없어요: ${slug}`);
		const lines = [
			`${found.slug} | ${found.topic} (${found.platform} ${found.aspect})`,
			...found.frames.map(f => `  #${f.index} ${f.label}: ${f.format} × ${f.characterMode} → ${f.stack} [${f.status}]${f.imagePath ? ` ${f.imagePath}` : ""}`),
		];
		return { code: 0, json: { ok: true, lookbook: found }, lines };
	}
	if (sub === "render") {
		const slug = getStr(flags, "slug") ?? pos[2];
		if (!slug) return fail("lookbook render requires --slug <id>");
		const out = await renderLookbook(deps.dataDir, slug, {
			dryRun: getBool(flags, "dry-run"),
			force: getBool(flags, "force"),
			repoRoot: deps.repoRoot,
			runner: deps.lookbookRunner,
		});
		const lines = out.dryRun
			? [`[dry-run] 시안 ${out.commands.length}장 생성 예정 (${slug})`, ...out.commands.map((c, i) => `  #${i + 1}: ${c.join(" ")}`)]
			: [
				...out.files.map(file => `[file] ${file}`),
				`시안 룩북 렌더 결과 (${slug}): 성공 ${out.renderedCount}건 · 실패 ${out.failedCount}건`,
			];
		return { code: out.ok ? 0 : 1, json: out as unknown as Record<string, unknown>, lines };
	}
	return fail("lookbook 하위 명령은 plan | get | render 중 하나여야 해요");
}

function handleBibleMutation(sub: string, slug: string | undefined, flags: FlagMap, deps: VideoCliDeps): VideoCliOutcome {
	if (!slug) return fail(`bible ${sub} requires <slug>`);
	if (sub === "create") {
		const bible = createBible(deps.dataDir, {
			slug,
			name: getStr(flags, "name") ?? "",
			platform: getStr(flags, "platform") ?? "",
			format: getStr(flags, "format") ?? "",
			characterMode: getStr(flags, "character-mode") ?? "",
			stack: getStr(flags, "stack") ?? "",
			flowCharacter: getStr(flags, "flow-character"),
			flowWorld: getStr(flags, "flow-world"),
			flowStyle: getStr(flags, "flow-style"),
			palette: getStr(flags, "palette"),
			subtitleStyle: getStr(flags, "subtitle-style"),
			lookbookRef: getStr(flags, "lookbook-ref"),
			notes: getStr(flags, "notes"),
			overwrite: getBool(flags, "overwrite"),
		});
		return { code: 0, json: { ok: true, bible }, lines: [`시리즈 바이블을 생성했어요: ${bible.slug} (${bible.name})`] };
	}
	if (sub === "update") {
		const bible = updateBible(deps.dataDir, slug, {
			name: getStr(flags, "name"),
			platform: getStr(flags, "platform"),
			format: getStr(flags, "format"),
			characterMode: getStr(flags, "character-mode"),
			stack: getStr(flags, "stack"),
			flowCharacter: getStr(flags, "flow-character"),
			flowWorld: getStr(flags, "flow-world"),
			flowStyle: getStr(flags, "flow-style"),
			palette: getStr(flags, "palette"),
			subtitleStyle: getStr(flags, "subtitle-style"),
			lookbookRef: getStr(flags, "lookbook-ref"),
			notes: getStr(flags, "notes"),
			force: getBool(flags, "force"),
		});
		return { code: 0, json: { ok: true, bible }, lines: [`시리즈 바이블을 수정했어요: ${bible.slug}`] };
	}
	if (sub === "lock") {
		const locked = !getBool(flags, "unlock");
		const bible = lockBible(deps.dataDir, slug, locked);
		return { code: 0, json: { ok: true, bible }, lines: [`시리즈 바이블을 ${locked ? "잠갔어요" : "잠금 해제했어요"}: ${bible.slug}`] };
	}
	const deleted = deleteBible(deps.dataDir, slug);
	if (!deleted) return fail(`바이블을 찾을 수 없어요: ${slug}`);
	return { code: 0, json: { ok: true, deleted: true, slug }, lines: [`시리즈 바이블을 삭제했어요: ${slug}`] };
}

function handleBible(pos: string[], flags: FlagMap, deps: VideoCliDeps): VideoCliOutcome {
	const sub = pos[1];
	const slug = pos[2] ?? getStr(flags, "slug");
	if (sub === "list") {
		const bibles = listBibles(deps.dataDir);
		const lines = bibles.length
			? bibles.map(b => `${b.slug} | ${b.name} | ${b.platform}(${b.aspect}) | ${b.format} × ${b.characterMode} → ${b.stack} ${b.locked ? "[잠금]" : "[초안]"}`)
			: ["저장된 시리즈 바이블이 없어요."];
		return { code: 0, json: { ok: true, bibles }, lines };
	}
	if (sub === "get") {
		if (!slug) return fail("bible get requires <slug>");
		const bible = getBible(deps.dataDir, slug);
		if (!bible) return fail(`바이블을 찾을 수 없어요: ${slug}`);
		return {
			code: 0,
			json: { ok: true, bible },
			lines: [`${bible.slug} (${bible.name}) | ${bible.platform} ${bible.resolution} | ${bible.format} × ${bible.characterMode} → ${bible.stack} ${bible.locked ? "[잠금]" : "[초안]"}`],
		};
	}
	if (sub === "brief") {
		if (!slug) return fail("bible brief requires <slug>");
		const bible = getBible(deps.dataDir, slug);
		if (!bible) return fail(`바이블을 찾을 수 없어요: ${slug}`);
		const rawDur = getStr(flags, "duration");
		const brief = compileEpisodeBrief(bible, {
			episode: getStr(flags, "episode") ?? "",
			durationSec: rawDur ? Number(rawDur) : undefined,
		});
		return { code: 0, json: { ok: true, ...brief }, lines: [brief.briefMarkdown] };
	}
	if (sub === "create" || sub === "update" || sub === "lock" || sub === "delete") {
		return handleBibleMutation(sub, slug, flags, deps);
	}
	return fail("bible 하위 명령은 create | get | list | update | lock | delete | brief 중 하나여야 해요");
}

const USAGE = [
	"usage: bun features/video-direction/bin/video.ts <command> [options]",
	"  catalog [--json]",
	"  recommend --topic \"...\" [--platform youtube|shorts|reels|square] [--duration 60] [--character|--no-character] [--text-heavy] [--music-sync] [--live] [--3d] [--json]",
	"  lookbook plan --slug <id> --topic \"...\" [recommend 옵션] [--json]",
	"  lookbook get <slug> [--json]",
	"  lookbook render --slug <id> [--dry-run] [--force] [--json]",
	"  bible create <slug> --name \"...\" --platform ... --format ... --character-mode ... --stack ... [--json]",
	"  bible get|list|update|lock|delete|brief ... [--json]",
];

export async function dispatchVideoCli(argv: readonly string[], deps: VideoCliDeps): Promise<VideoCliOutcome> {
	const { pos, flags } = parseVideoArgs(argv);
	const cmd = pos[0];
	if (!cmd || cmd === "help" || getBool(flags, "help")) {
		return { code: 0, json: { ok: true, usage: USAGE }, lines: USAGE };
	}
	try {
		if (cmd === "catalog") return handleCatalog();
		if (cmd === "recommend") return handleRecommend(flags);
		if (cmd === "lookbook") return await handleLookbook(pos, flags, deps);
		if (cmd === "bible") return handleBible(pos, flags, deps);
		return fail(`알 수 없는 명령이에요: ${cmd}`);
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err));
	}
}
