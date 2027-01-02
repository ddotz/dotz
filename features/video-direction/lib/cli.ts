import { readFileSync } from "node:fs";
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
import { probeVideoEnv, type ProbeEnvOptions } from "./env.ts";
import {
	createLookbook,
	getLookbook,
	renderLookbook,
	type LookbookFrameInput,
	type LookbookRunner,
} from "./lookbook.ts";
import { runVideoQc, type QcRunner } from "./qc.ts";

export type VideoCliDeps = {
	dataDir: string;
	repoRoot: string;
	lookbookRunner?: LookbookRunner;
	qcRunner?: QcRunner;
	envProbeOpts?: ProbeEnvOptions;
};

export type VideoCliOutcome = {
	code: number;
	asJson: boolean;
	json: Record<string, unknown>;
	lines: string[];
};

type FlagMap = Record<string, string | boolean>;

const BOOL_OPTIONS = new Set([
	"json",
	"help",
	"h",
	"dry-run",
	"force",
	"overwrite",
	"unlock",
	"silent-ok",
	"no-strip",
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
				if (BOOL_OPTIONS.has(key)) {
					flags[key] = true;
				} else {
					const next = argv[i + 1];
					if (next === undefined || next.startsWith("--") || next === "-h") {
						throw new Error(`옵션 --${key}에 값이 필요해요`);
					}
					flags[key] = next;
					i++;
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

function getOptionalStr(flags: FlagMap, key: string): string | undefined {
	const val = flags[key];
	return typeof val === "string" ? val : undefined;
}

function getBool(flags: FlagMap, key: string): boolean {
	return flags[key] === true || flags[key] === "true";
}

function parseDurationFlag(flags: FlagMap): number | undefined {
	if (flags.duration === undefined) return undefined;
	if (typeof flags.duration !== "string" || !flags.duration.trim()) {
		throw new Error("유효하지 않은 --duration 값이에요 (양의 숫자 초 단위 필요)");
	}
	const num = Number(flags.duration);
	if (!Number.isFinite(num) || num <= 0) {
		throw new Error(`유효하지 않은 --duration 값이에요: "${flags.duration}" (양의 숫자 초 단위 필요)`);
	}
	return num;
}

function parseFrameFlag(flags: FlagMap): number | undefined {
	if (flags.frame === undefined) return undefined;
	if (typeof flags.frame !== "string" || !/^[1-9]\d*$/.test(flags.frame.trim())) {
		throw new Error(`유효하지 않은 --frame 값이에요: "${String(flags.frame)}" (1 이상의 정수 필요)`);
	}
	return Number(flags.frame.trim());
}

function fail(message: string, asJson = false): VideoCliOutcome {
	return { code: 1, asJson, json: { ok: false, error: message }, lines: [`오류: ${message}`] };
}

function handleCatalog(asJson: boolean): VideoCliOutcome {
	const snap = catalogSnapshot();
	const lines = [
		`디자인 형식 (${snap.formats.length}종): ${snap.formats.map(f => `${f.id}(${f.nameKo})`).join(", ")}`,
		`캐릭터 표현 (${snap.characterModes.length}종): ${snap.characterModes.map(c => `${c.id}(${c.nameKo})`).join(", ")}`,
		`기술스택 (${snap.stacks.length}종): ${snap.stacks.map(s => s.id).join(", ")}`,
		`플랫폼 (${snap.platforms.length}종): ${snap.platforms.map(p => `${p.id} ${p.aspect}`).join(", ")}`,
	];
	return { code: 0, asJson, json: { ok: true, ...snap }, lines };
}

function handleEnv(deps: VideoCliDeps, asJson: boolean): VideoCliOutcome {
	const report = probeVideoEnv(deps.dataDir, deps.repoRoot, deps.envProbeOpts);
	const { summaryLines, ...jsonReport } = report;
	return {
		code: 0,
		asJson,
		json: { ok: true, ...jsonReport },
		lines: summaryLines,
	};
}

async function handleQc(pos: string[], flags: FlagMap, deps: VideoCliDeps, asJson: boolean): Promise<VideoCliOutcome> {
	const videoPath = pos[1] ?? getStr(flags, "video");
	if (!videoPath) return fail("qc requires <video.mp4>", asJson);
	const rawPlatform = getStr(flags, "platform");
	if (rawPlatform && !isPlatform(rawPlatform)) {
		return fail(`지원하지 않는 platform이에요: "${rawPlatform}" (youtube | shorts | reels | square)`, asJson);
	}
	const report = await runVideoQc(videoPath, {
		platform: rawPlatform as PlatformId | undefined,
		bibleSlug: getStr(flags, "bible"),
		dataDir: deps.dataDir,
		outDir: getStr(flags, "out-dir"),
		silentOk: getBool(flags, "silent-ok"),
		skipStrip: getBool(flags, "no-strip"),
		runner: deps.qcRunner,
		whichFn: deps.envProbeOpts?.whichFn,
	});
	const { summaryLines, ...jsonReport } = report;
	return {
		code: report.ok ? 0 : 1,
		asJson,
		json: jsonReport as unknown as Record<string, unknown>,
		lines: summaryLines,
	};
}

function parseFramesArg(flags: FlagMap): LookbookFrameInput[] {
	const framesFile = getStr(flags, "frames-file");
	const framesJson = getStr(flags, "frames-json");
	if (!framesFile && !framesJson) {
		throw new Error("lookbook create requires --frames-file <json|-> or --frames-json '[...]'");
	}
	const rawText = framesFile
		? framesFile === "-"
			? readFileSync(0, "utf8")
			: readFileSync(framesFile, "utf8")
		: framesJson!;
	const parsed = JSON.parse(rawText) as unknown;
	const list = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).frames)
			? (parsed as Record<string, unknown>).frames
			: null;
	if (!Array.isArray(list)) {
		throw new Error("frames JSON은 배열이거나 { frames: [...] } 객체여야 해요");
	}
	return list as LookbookFrameInput[];
}

async function handleLookbook(pos: string[], flags: FlagMap, deps: VideoCliDeps, asJson: boolean): Promise<VideoCliOutcome> {
	const sub = pos[1];
	const slug = pos[2] ?? getStr(flags, "slug");
	if (sub === "create") {
		if (!slug) return fail("lookbook create requires <slug> or --slug <id>", asJson);
		const durationSec = parseDurationFlag(flags);
		const frames = parseFramesArg(flags);
		const created = createLookbook(deps.dataDir, {
			slug,
			topic: getStr(flags, "topic") ?? "",
			platform: getStr(flags, "platform") ?? "",
			durationSec,
			decisionCardMarkdown: getStr(flags, "decision-card"),
			overwrite: getBool(flags, "overwrite"),
			frames,
		});
		const lines = [
			`시안 룩북을 생성했어요: ${created.lookbook.slug} (${created.lookbook.frames.length}장)`,
			...created.lookbook.frames.map(f => `  #${f.index} ${f.label}: ${f.stack} [${f.previewMode}]`),
			...(created.warnings.length > 0 ? ["프롬프트 위생 경고:", ...created.warnings.map(w => `  - ${w}`)] : []),
		];
		return {
			code: 0,
			asJson,
			json: { ok: true, lookbook: created.lookbook, warnings: created.warnings },
			lines,
		};
	}
	if (sub === "get") {
		if (!slug) return fail("lookbook get requires <slug>", asJson);
		const found = getLookbook(deps.dataDir, slug);
		if (!found) return fail(`시안 룩북을 찾을 수 없어요: ${slug}`, asJson);
		const lines = [
			`${found.slug} | ${found.topic} (${found.platform} ${found.aspect})`,
			...found.frames.map(
				f => `  #${f.index} ${f.label}: ${f.format} × ${f.characterMode} → ${f.stack} [${f.previewMode}/${f.status}]${f.imagePath ? ` ${f.imagePath}` : ""}`,
			),
		];
		return { code: 0, asJson, json: { ok: true, lookbook: found }, lines };
	}
	if (sub === "render") {
		if (!slug) return fail("lookbook render requires <slug> or --slug <id>", asJson);
		const frame = parseFrameFlag(flags);
		const out = await renderLookbook(deps.dataDir, slug, {
			dryRun: getBool(flags, "dry-run"),
			force: getBool(flags, "force"),
			frame,
			repoRoot: deps.repoRoot,
			runner: deps.lookbookRunner,
		});
		const lines = out.dryRun
			? [
				`[dry-run] Flow 시안 ${out.commands.length}장 생성 예정 (${slug})`,
				...out.commands.map((c, i) => `  #${i + 1}: ${c.join(" ")}`),
				...out.skippedCodeFrames.map(s => `  [skip #${s.index}] ${s.guidance}`),
			]
			: [
				...out.files.map(file => `[file] ${file}`),
				...out.skippedCodeFrames.map(s => `[code-preview #${s.index}] ${s.guidance}`),
				`시안 룩북 렌더 결과 (${slug}): 렌더 ${out.renderedCount}건 · 코드스킵 ${out.skippedCodeFrames.length}건 · 실패 ${out.failedCount}건`,
			];
		const { commands, ...restOut } = out;
		const jsonPayload = out.dryRun ? out : restOut;
		return { code: out.ok ? 0 : 1, asJson, json: jsonPayload as unknown as Record<string, unknown>, lines };
	}
	return fail("lookbook 하위 명령은 create | get | render 중 하나여야 해요", asJson);
}

function handleBibleMutation(
	sub: string,
	slug: string | undefined,
	flags: FlagMap,
	deps: VideoCliDeps,
	asJson: boolean,
): VideoCliOutcome {
	if (!slug) return fail(`bible ${sub} requires <slug>`, asJson);
	if (sub === "create") {
		const bible = createBible(deps.dataDir, {
			slug,
			name: getStr(flags, "name") ?? "",
			platform: getStr(flags, "platform") ?? "",
			format: getStr(flags, "format") ?? "",
			characterMode: getStr(flags, "character-mode") ?? "",
			stack: getStr(flags, "stack") ?? "",
			codeStyle: getStr(flags, "code-style"),
			flowCharacter: getStr(flags, "flow-character"),
			flowWorld: getStr(flags, "flow-world"),
			flowStyle: getStr(flags, "flow-style"),
			palette: getStr(flags, "palette"),
			subtitleStyle: getStr(flags, "subtitle-style"),
			lookbookRef: getStr(flags, "lookbook-ref"),
			notes: getStr(flags, "notes"),
			overwrite: getBool(flags, "overwrite"),
		});
		return { code: 0, asJson, json: { ok: true, bible }, lines: [`시리즈 바이블을 생성했어요: ${bible.slug} (${bible.name})`] };
	}
	if (sub === "update") {
		const bible = updateBible(deps.dataDir, slug, {
			name: getStr(flags, "name"),
			platform: getStr(flags, "platform"),
			format: getStr(flags, "format"),
			characterMode: getStr(flags, "character-mode"),
			stack: getStr(flags, "stack"),
			codeStyle: getOptionalStr(flags, "code-style"),
			flowCharacter: getOptionalStr(flags, "flow-character"),
			flowWorld: getOptionalStr(flags, "flow-world"),
			flowStyle: getOptionalStr(flags, "flow-style"),
			palette: getOptionalStr(flags, "palette"),
			subtitleStyle: getStr(flags, "subtitle-style"),
			lookbookRef: getOptionalStr(flags, "lookbook-ref"),
			notes: getOptionalStr(flags, "notes"),
			force: getBool(flags, "force"),
		});
		return { code: 0, asJson, json: { ok: true, bible }, lines: [`시리즈 바이블을 수정했어요: ${bible.slug}`] };
	}
	if (sub === "lock") {
		const locked = !getBool(flags, "unlock");
		const bible = lockBible(deps.dataDir, slug, locked);
		return { code: 0, asJson, json: { ok: true, bible }, lines: [`시리즈 바이블을 ${locked ? "잠갔어요" : "잠금 해제했어요"}: ${bible.slug}`] };
	}
	const deleted = deleteBible(deps.dataDir, slug, { force: getBool(flags, "force") });
	if (!deleted) return fail(`바이블을 찾을 수 없어요: ${slug}`, asJson);
	return { code: 0, asJson, json: { ok: true, deleted: true, slug }, lines: [`시리즈 바이블을 삭제했어요: ${slug}`] };
}

function handleBible(pos: string[], flags: FlagMap, deps: VideoCliDeps, asJson: boolean): VideoCliOutcome {
	const sub = pos[1];
	const slug = pos[2] ?? getStr(flags, "slug");
	if (sub === "list") {
		const bibles = listBibles(deps.dataDir);
		const lines = bibles.length
			? bibles.map(b => `${b.slug} | ${b.name} | ${b.platform}(${b.aspect}) | ${b.format} × ${b.characterMode} → ${b.stack}${b.codeStyle ? `[${b.codeStyle}]` : ""} ${b.locked ? "[잠금]" : "[초안]"}`)
			: ["저장된 시리즈 바이블이 없어요."];
		return { code: 0, asJson, json: { ok: true, bibles }, lines };
	}
	if (sub === "get") {
		if (!slug) return fail("bible get requires <slug>", asJson);
		const bible = getBible(deps.dataDir, slug);
		if (!bible) return fail(`바이블을 찾을 수 없어요: ${slug}`, asJson);
		return {
			code: 0,
			asJson,
			json: { ok: true, bible },
			lines: [`${bible.slug} (${bible.name}) | ${bible.platform} ${bible.resolution} | ${bible.format} × ${bible.characterMode} → ${bible.stack}${bible.codeStyle ? `[${bible.codeStyle}]` : ""} ${bible.locked ? "[잠금]" : "[초안]"}`],
		};
	}
	if (sub === "brief") {
		if (!slug) return fail("bible brief requires <slug>", asJson);
		const bible = getBible(deps.dataDir, slug);
		if (!bible) return fail(`바이블을 찾을 수 없어요: ${slug}`, asJson);
		const durationSec = parseDurationFlag(flags);
		const brief = compileEpisodeBrief(bible, {
			episode: getStr(flags, "episode") ?? "",
			durationSec,
			repoRoot: deps.repoRoot,
		});
		const { summaryLines: _summaryLines, ...jsonBrief } = brief;
		return { code: 0, asJson, json: { ok: true, ...jsonBrief }, lines: [brief.briefMarkdown] };
	}
	if (sub === "create" || sub === "update" || sub === "lock" || sub === "delete") {
		return handleBibleMutation(sub, slug, flags, deps, asJson);
	}
	return fail("bible 하위 명령은 create | get | list | update | lock | delete | brief 중 하나여야 해요", asJson);
}

const USAGE = [
	"usage: bun features/video-direction/bin/video.ts <command> [options]",
	"  env [--json]",
	"  qc <video.mp4> [--platform youtube|shorts|reels|square] [--bible <slug>] [--out-dir <dir>] [--silent-ok] [--no-strip] [--json]",
	"  catalog [--json]",
	"  lookbook create <slug> --topic \"...\" --platform <p> (--frames-file <json|-> | --frames-json '[...]') [--duration N] [--overwrite] [--json]",
	"  lookbook get <slug> [--json]",
	"  lookbook render <slug> [--frame N] [--dry-run] [--force] [--json]",
	"  bible create <slug> --name \"...\" --platform ... --format ... --character-mode ... --stack ... [--code-style ...] [--overwrite] [--json]",
	"  bible get|list|update|lock|delete|brief ... [--force] [--unlock] [--json]",
];

export async function dispatchVideoCli(argv: readonly string[], deps: VideoCliDeps): Promise<VideoCliOutcome> {
	const rawAsJson = argv.includes("--json") || argv.includes("--json=true");
	let pos: string[];
	let flags: FlagMap;
	try {
		const parsed = parseVideoArgs(argv);
		pos = parsed.pos;
		flags = parsed.flags;
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err), rawAsJson);
	}
	const asJson = getBool(flags, "json");
	const cmd = pos[0];
	if (!cmd || cmd === "help" || getBool(flags, "help")) {
		return { code: 0, asJson, json: { ok: true, usage: USAGE }, lines: USAGE };
	}
	try {
		if (cmd === "env") return handleEnv(deps, asJson);
		if (cmd === "qc") return await handleQc(pos, flags, deps, asJson);
		if (cmd === "catalog") return handleCatalog(asJson);
		if (cmd === "lookbook") return await handleLookbook(pos, flags, deps, asJson);
		if (cmd === "bible") return handleBible(pos, flags, deps, asJson);
		return fail(`알 수 없는 명령이에요: ${cmd}`, asJson);
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err), asJson);
	}
}
