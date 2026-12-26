import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { runImages } from "./images.ts";
import type { Exec } from "./onboard-core.ts";
import {
	engineDir,
	flowBinPath,
	formatDimensions,
	PIN,
	venvBinDir,
	voiceBinPath,
	writeFileAtomic,
} from "./paths.ts";
import { runVoicePolish } from "./voice.ts";

export type CliDeps = {
	dataDir: string;
	repoRoot: string;
	env: NodeJS.ProcessEnv;
	exec: Exec;
	which(bin: string): boolean;
	exists(path: string): boolean;
};

export type CliOutcome = {
	code: number;
	json: Record<string, unknown>;
	lines: string[];
};

export type ParsedCliArgs = {
	pos: string[];
	flags: Record<string, string | boolean>;
};

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
	const pos: string[] = [];
	const flags: Record<string, string | boolean> = {};
	const BOOL_FLAGS = new Set(["json", "help", "h", "dry-run", "force", "rebuild", "full-smoke", "status"]);
	for (let i = 0; i < argv.length; i++) {
		const tok = argv[i]!;
		if (tok === "--") {
			pos.push(...argv.slice(i + 1));
			break;
		}
		if (tok.startsWith("--")) {
			const eq = tok.indexOf("=");
			if (eq >= 0) {
				flags[tok.slice(2, eq)] = tok.slice(eq + 1);
			} else {
				const key = tok.slice(2);
				const next = argv[i + 1];
				if (!BOOL_FLAGS.has(key) && next !== undefined && !next.startsWith("-")) {
					flags[key] = next;
					i++;
				} else {
					flags[key] = true;
				}
			}
		} else if (tok === "-h") {
			flags.help = true;
		} else {
			pos.push(tok);
		}
	}
	return { pos, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
	const v = flags[key];
	return typeof v === "string" && v.length > 0 ? v : undefined;
}

function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
	return flags[key] === true || flags[key] === "true";
}

export function injectVenvPath(venvBin: string, currentPath: string | undefined): string {
	const parts = (currentPath ?? "").split(":").filter(Boolean);
	if (parts[0] === venvBin) return parts.join(":");
	return [venvBin, ...parts.filter(p => p !== venvBin)].join(":");
}

function collectPngFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...collectPngFiles(full));
		else if (entry.isFile() && entry.name.toLowerCase().endsWith(".png")) out.push(full);
	}
	return out;
}

export async function handleStatus(deps: CliDeps): Promise<CliOutcome> {
	const eng = engineDir(deps.dataDir);
	const engineInstalled = deps.exists(join(eng, "bin", "vf"));
	let engineHead: string | null = null;
	let pinMatch = false;
	if (engineInstalled && deps.exists(join(eng, ".git"))) {
		const head = await deps.exec(["git", "-C", eng, "rev-parse", "HEAD"], { timeoutMs: 10_000 });
		if (head.code === 0) {
			engineHead = head.stdout.trim();
			pinMatch = engineHead === PIN;
		}
	}
	const hyperframesBin = join(eng, "node_modules", ".bin", "hyperframes");
	const hyperframesOk = deps.exists(hyperframesBin);
	const ffmpegOk = deps.which("ffmpeg");
	const edgeTtsPath = join(venvBinDir(deps.dataDir), "edge-tts");
	const edgeTtsOk = deps.exists(edgeTtsPath);
	const flowOk = deps.exists(flowBinPath(deps.repoRoot));
	const voiceOk = deps.exists(voiceBinPath(deps.repoRoot));

	const payload = {
		ok: engineInstalled && pinMatch && hyperframesOk && ffmpegOk,
		pin: PIN,
		engine: { path: eng, installed: engineInstalled, head: engineHead, pinMatch },
		hyperframes: { installed: hyperframesOk, bin: hyperframesBin },
		ffmpeg: { available: ffmpegOk },
		edgeTts: { installed: edgeTtsOk, bin: edgeTtsPath },
		integrations: {
			flowStudio: { available: flowOk, bin: flowBinPath(deps.repoRoot) },
			publishVoice: { available: voiceOk, bin: voiceBinPath(deps.repoRoot) },
		},
	};
	const lines = [
		`엔진: ${engineInstalled ? (pinMatch ? `설치됨 (PIN 일치 ${PIN.slice(0, 10)})` : `설치됨 (PIN 불일치: ${engineHead?.slice(0, 10) ?? "알 수 없음"})`) : "미설치"}`,
		`hyperframes: ${hyperframesOk ? "있음" : "없음"} · ffmpeg: ${ffmpegOk ? "있음" : "없음"} · edge-tts: ${edgeTtsOk ? "있음" : "없음(mock 가능)"}`,
		`연동: flow-studio ${flowOk ? "가능" : "없음"} · publish-voice ${voiceOk ? "가능" : "없음"}`,
	];
	return { code: 0, json: payload, lines };
}

export function handleInit(projectDirArg: string | undefined, flags: Record<string, string | boolean>): CliOutcome {
	if (!projectDirArg) {
		return { code: 1, json: { ok: false, error: "프로젝트 경로가 필요해요: init <dir> [--format 9:16|16:9|1:1]" }, lines: ["오류: init <dir> [--format 9:16|16:9|1:1]"] };
	}
	let dims: ReturnType<typeof formatDimensions>;
	try {
		dims = formatDimensions(strFlag(flags, "format") ?? "9:16");
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		return { code: 1, json: { ok: false, error: msg }, lines: [`오류: ${msg}`] };
	}
	const dir = resolve(projectDirArg);
	const dirs = [
		join(dir, "direction"),
		join(dir, "scenes-src"),
		join(dir, "assets", "images", "runner", "results"),
		join(dir, "reports"),
	];
	for (const d of dirs) mkdirSync(d, { recursive: true });

	const created: string[] = [];
	const writeIfMissing = (rel: string, content: string) => {
		const target = join(dir, rel);
		if (!existsSync(target)) {
			writeFileAtomic(target, content);
			created.push(rel);
		}
	};

	writeIfMissing(
		"reelforge.project.json",
		`${JSON.stringify({ format: dims.format, width: dims.width, height: dims.height, createdAt: new Date().toISOString() }, null, 2)}\n`,
	);
	writeIfMissing(
		"direction/concept.md",
		`# D1 Concept\n\n- Format: ${dims.format} (${dims.width}x${dims.height})\n- Dominant object:\n- World metaphor:\n- Scene visual events:\n`,
	);
	writeIfMissing(
		"direction/arc.json",
		`${JSON.stringify({ preset: "ramp", bpm: 120, scenes: [] }, null, 2)}\n`,
	);
	writeIfMissing(
		"direction/STORYBOARD.md",
		"# D3 Storyboard\n\n| sceneId | duration | intent | intensity | refId | handoffAnchor |\n| --- | --- | --- | --- | --- | --- |\n",
	);
	writeIfMissing(
		"direction/copy.md",
		"# D4 Copy\n\n<!-- 씬별 화면 문구와 나레이션을 적어요 -->\n",
	);

	return {
		code: 0,
		json: { ok: true, projectDir: dir, format: dims.format, width: dims.width, height: dims.height, created },
		lines: [`ReelForge 프로젝트를 초기화했어요: ${dir} (${dims.format}, ${dims.width}x${dims.height})`],
	};
}

export async function handleLint(deps: CliDeps, projectDirArg: string | undefined): Promise<CliOutcome> {
	if (!projectDirArg) {
		return { code: 1, json: { ok: false, error: "프로젝트 경로가 필요해요: lint <projectDir>" }, lines: ["오류: lint <projectDir>"] };
	}
	const eng = engineDir(deps.dataDir);
	const script = join(eng, "scripts", "direction-lint.mjs");
	if (!deps.exists(script)) {
		const err = `direction-lint.mjs가 없어요. 먼저 onboard.ts로 엔진을 설치해 주세요 (${script})`;
		return { code: 1, json: { ok: false, error: err }, lines: [`오류: ${err}`] };
	}
	const projectDir = resolve(projectDirArg);
	const res = await deps.exec(["node", script, projectDir], { cwd: eng, timeoutMs: 60_000 });
	return {
		code: res.code,
		json: { ok: res.code === 0, projectDir, exitCode: res.code, stdout: res.stdout.trim(), stderr: res.stderr.trim() },
		lines: [res.stdout.trim(), res.stderr.trim()].filter(Boolean),
	};
}

export async function handleRun(
	deps: CliDeps,
	projectDirArg: string | undefined,
	flags: Record<string, string | boolean>,
): Promise<CliOutcome> {
	if (!projectDirArg) {
		return { code: 1, json: { ok: false, error: "프로젝트 경로가 필요해요: run <projectDir> [--profile mock|real] [--until <step>] [--only <step>] [--force]" }, lines: ["오류: run <projectDir>"] };
	}
	const eng = engineDir(deps.dataDir);
	const vfBin = join(eng, "bin", "vf");
	if (!deps.exists(vfBin)) {
		const err = `ReelForge 엔진이 설치되어 있지 않아요. 먼저 onboard.ts를 실행해 주세요 (${vfBin})`;
		return { code: 1, json: { ok: false, error: err }, lines: [`오류: ${err}`] };
	}
	const profile = strFlag(flags, "profile");
	if (profile && profile !== "mock" && profile !== "real") {
		const err = `--profile은 mock 또는 real이어야 해요 (입력값: ${profile})`;
		return { code: 1, json: { ok: false, error: err }, lines: [`오류: ${err}`] };
	}
	const projectDir = resolve(projectDirArg);
	const argv = ["node", vfBin, "pipeline", "run", projectDir];
	if (profile) argv.push("--profile", profile);
	const until = strFlag(flags, "until");
	if (until) argv.push("--until", until);
	const only = strFlag(flags, "only");
	if (only) argv.push("--only", only);
	if (boolFlag(flags, "force")) argv.push("--force");

	const injectedPath = injectVenvPath(venvBinDir(deps.dataDir), deps.env.PATH);
	const res = await deps.exec(argv, {
		cwd: eng,
		env: { ...deps.env, PATH: injectedPath },
		timeoutMs: 600_000,
	});
	return {
		code: res.code,
		json: {
			ok: res.code === 0,
			projectDir,
			argv,
			injectedVenvBin: venvBinDir(deps.dataDir),
			exitCode: res.code,
			stdout: res.stdout.trim(),
			stderr: res.stderr.trim(),
		},
		lines: [res.stdout.trim(), res.stderr.trim()].filter(Boolean),
	};
}

export async function handleStripQc(
	deps: CliDeps,
	projectDirArg: string | undefined,
	flags: Record<string, string | boolean>,
): Promise<CliOutcome> {
	if (!projectDirArg) {
		return { code: 1, json: { ok: false, error: "프로젝트 경로가 필요해요: strip-qc <projectDir>" }, lines: ["오류: strip-qc <projectDir>"] };
	}
	const eng = engineDir(deps.dataDir);
	const script = join(eng, "scripts", "craft-contact-sheet.mjs");
	if (!deps.exists(script)) {
		const err = `craft-contact-sheet.mjs가 없어요. 먼저 onboard.ts로 엔진을 설치해 주세요 (${script})`;
		return { code: 1, json: { ok: false, error: err }, lines: [`오류: ${err}`] };
	}
	const projectDir = resolve(projectDirArg);
	const outDir = resolve(strFlag(flags, "out") ?? join(projectDir, "reports", "strip-qc"));
	const argv = ["node", script, "--out", outDir];
	const blocks = strFlag(flags, "blocks");
	if (blocks) argv.push("--blocks", blocks);
	const presets = strFlag(flags, "presets");
	if (presets) argv.push("--presets", presets);

	const res = await deps.exec(argv, { cwd: eng, timeoutMs: 300_000 });
	const strips = collectPngFiles(outDir);
	return {
		code: res.code,
		json: {
			ok: res.code === 0,
			projectDir,
			outDir,
			strips,
			exitCode: res.code,
			stdout: res.stdout.trim(),
			stderr: res.stderr.trim(),
		},
		lines: [
			...(strips.length > 0 ? strips.map(s => `[file] ${s}`) : []),
			...[res.stdout.trim(), res.stderr.trim()].filter(Boolean),
		],
	};
}

export async function handleStudio(
	deps: CliDeps,
	projectDirArg: string | undefined,
	flags: Record<string, string | boolean>,
): Promise<CliOutcome> {
	if (!projectDirArg) {
		return { code: 1, json: { ok: false, error: "프로젝트 경로가 필요해요: studio <projectDir> [--port <port>]" }, lines: ["오류: studio <projectDir> [--port <port>]"] };
	}
	const eng = engineDir(deps.dataDir);
	const vfBin = join(eng, "bin", "vf");
	if (!deps.exists(vfBin)) {
		const err = `ReelForge 엔진이 설치되어 있지 않아요. 먼저 onboard.ts를 실행해 주세요 (${vfBin})`;
		return { code: 1, json: { ok: false, error: err }, lines: [`오류: ${err}`] };
	}
	const projectDir = resolve(projectDirArg);
	const argv = ["node", vfBin, "studio", projectDir];
	const port = strFlag(flags, "port");
	if (port) argv.push("--port", port);
	const res = await deps.exec(argv, { cwd: eng, timeoutMs: 600_000 });
	return {
		code: res.code,
		json: { ok: res.code === 0, projectDir, argv, exitCode: res.code, stdout: res.stdout.trim(), stderr: res.stderr.trim() },
		lines: [res.stdout.trim(), res.stderr.trim()].filter(Boolean),
	};
}

export const USAGE_LINES = [
	"usage: bun features/reelforge/bin/reelforge.ts <명령> [옵션]",
	"  status                                                        엔진·PIN·hyperframes·ffmpeg·edge-tts·연동 상태",
	"  init <dir> [--format 9:16|16:9|1:1]                           프로젝트 디렉터리 및 D1-D4 기본 구조 생성",
	"  lint <projectDir>                                             Direction Freeze 린트 (direction-lint.mjs)",
	"  voice-polish <projectDir> [--voice <name>] [--cell <cell>]    direction/copy.md를 publish-voice로 다듬기/점검",
	"  images <projectDir> [--dry-run] [--style <style>] [--resolution <res>]  prompts.jsonl을 flow-studio로 생성해 resultPath 저장",
	"  run <projectDir> [--profile mock|real] [--until <step>] [--only <step>] [--force]  vf pipeline run 실행 (.venv/bin PATH 주입)",
	"  strip-qc <projectDir> [--out <dir>] [--blocks <csv>] [--presets <csv>]  contact-sheet 생성 및 PNG 경로 반환",
	"  studio <projectDir> [--port <port>]                           vf studio 실행",
	"공통 옵션: --json, --help",
];

export async function dispatchCli(argv: readonly string[], deps: CliDeps): Promise<CliOutcome> {
	const { pos, flags } = parseCliArgs(argv);
	const cmd = pos[0];
	if (!cmd || boolFlag(flags, "help") || cmd === "help") {
		return { code: 0, json: { ok: true, usage: USAGE_LINES }, lines: USAGE_LINES };
	}

	switch (cmd) {
		case "status":
			return handleStatus(deps);
		case "init":
			return handleInit(pos[1], flags);
		case "lint":
			return handleLint(deps, pos[1]);
		case "voice-polish": {
			if (!pos[1]) {
				return { code: 1, json: { ok: false, error: "프로젝트 경로가 필요해요: voice-polish <projectDir>" }, lines: ["오류: voice-polish <projectDir>"] };
			}
			const r = await runVoicePolish({
				projectDir: pos[1],
				repoRoot: deps.repoRoot,
				exec: deps.exec,
				voice: strFlag(flags, "voice"),
				cell: strFlag(flags, "cell"),
			});
			const lines = r.skipped
				? [r.reason ?? "문체 다듬기를 건너뛰었어요"]
				: r.error
					? [`오류: ${r.error}`]
					: [r.briefOutput ?? "", typeof r.checkOutput === "string" ? r.checkOutput : JSON.stringify(r.checkOutput)].filter(Boolean);
			return { code: r.code, json: r as unknown as Record<string, unknown>, lines };
		}
		case "images": {
			if (!pos[1]) {
				return { code: 1, json: { ok: false, error: "프로젝트 경로가 필요해요: images <projectDir>" }, lines: ["오류: images <projectDir>"] };
			}
			const r = await runImages({
				projectDir: pos[1],
				repoRoot: deps.repoRoot,
				exec: deps.exec,
				dryRun: boolFlag(flags, "dry-run"),
				style: strFlag(flags, "style"),
				resolution: strFlag(flags, "resolution"),
			});
			const lines = r.error
				? [`오류: ${r.error}`]
				: [
					`이미지 처리 완료: 전체 ${r.total}건 (생성 ${r.generated}, 건너뜀 ${r.skipped}, 예정 ${r.planned}, 실패 ${r.failed})`,
					...r.items.filter(i => i.status === "failed").map(i => `- 실패 [${i.sceneId}/${i.id}]: ${i.error}`),
				];
			return { code: r.code, json: r as unknown as Record<string, unknown>, lines };
		}
		case "run":
			return handleRun(deps, pos[1], flags);
		case "strip-qc":
			return handleStripQc(deps, pos[1], flags);
		case "studio":
			return handleStudio(deps, pos[1], flags);
		default:
			return { code: 1, json: { ok: false, error: `알 수 없는 명령이에요: ${cmd}` }, lines: [`오류: 알 수 없는 명령이에요: ${cmd}`, ...USAGE_LINES] };
	}
}
