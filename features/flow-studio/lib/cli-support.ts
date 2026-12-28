import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { ensureVerifiedTransparentPng } from "./alpha.ts";
import type { FlowRegion, MediaKind } from "./meta-prompt.ts";
import type {
	CreateLocalPluginSpec,
	FlowPluginCategory,
	FlowPluginTrigger,
} from "./plugin-manifest.ts";
import { getPlugin, listPlugins, runAutoPostprocessPlugins, runPostprocessPlugin, type PostprocessPluginResult } from "./plugins.ts";
import type { PolicyRetryAttempt } from "./retry.ts";
import { flowRoot, getProject, listProjects, nextAssetHistoryIndex, nextAssetPath, recordAsset, recordDeliveredVariant, type FlowAsset, type FlowDetectedObject, type FlowProject } from "./store.ts";

type ParsedArgs = {
	command: string;
	positionals: string[];
	flags: Record<string, string | boolean>;
};

export type ReplGeneratedAsset = {
	assetId: string;
	editUrl: string;
	outputPath: string;
	downloadedPath?: string;
	suggestedFilename?: string;
	objects?: FlowDetectedObject[];
};

export type ReplResult = {
	ok: boolean;
	reason?: string;
	url?: string;
	message?: string;
	projectId?: string;
	assetId?: string;
	projectUrl?: string;
	editUrl?: string;
	outputPath?: string;
	downloadedPath?: string;
	suggestedFilename?: string;
	objects?: FlowDetectedObject[];
	assets?: ReplGeneratedAsset[];
	transformApplied?: boolean;
	historyIndex?: number;
	selectedHistoryIndex?: number;
	historyCount?: number;
	requestedHistoryIndex?: number;
	alreadySignedIn?: boolean;
	signedIn?: boolean;
	retriesExhausted?: boolean;
	attempts?: PolicyRetryAttempt[];
};

const BOOLEAN_FLAGS = new Set([
	"json",
	"raw",
	"stdin-json",
	"delete-object",
	"overwrite",
	"help",
	"h",
	"transparent",
	"remove-bg",
	"allow-paid-export",
	"sync",
	"chunked",
	"normalize-audio",
	"no-normalize-audio",
	"no-subtitles",
	"static-subtitles",
	"lock-subtitle-pos",
	"no-grade",
	"no-color-match",
	"bridge-next",
	"with-voiceover",
	"no-sfx",
	"no-duck-bgm",
	"cinema-bars",
	"allow-in-frame-text",
	"force",
	"unlock",
	"list",
]);

export function parseArgv(argv: string[]): ParsedArgs {
	const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "";
	const rest = command ? argv.slice(1) : argv;
	const positionals: string[] = [];
	const flags: Record<string, string | boolean> = {};
	for (let i = 0; i < rest.length; i++) {
		const token = rest[i] ?? "";
		if (!token.startsWith("-")) {
			positionals.push(token);
			continue;
		}
		const stripped = token.replace(/^-+/, "");
		const eqIdx = stripped.indexOf("=");
		if (eqIdx >= 0) {
			flags[stripped.slice(0, eqIdx)] = stripped.slice(eqIdx + 1);
			continue;
		}
		if (BOOLEAN_FLAGS.has(stripped)) {
			flags[stripped] = true;
			continue;
		}
		const next = rest[i + 1];
		if (next !== undefined && !next.startsWith("--")) {
			flags[stripped] = next;
			i++;
		} else {
			flags[stripped] = true;
		}
	}
	return { command, positionals, flags };
}

export function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
	const v = flags[key];
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
	return flags[key] === true || flags[key] === "true";
}

export function resolveDataDir(flags: Record<string, string | boolean>): string {
	return strFlag(flags, "data-dir") ?? process.env.DOTZ_DIR ?? join(homedir(), ".dotz");
}

export function parseKind(raw: string | undefined): MediaKind {
	return raw?.toLowerCase() === "video" ? "video" : "image";
}

export function parseBboxFlag(raw: string | undefined): [number, number, number, number] | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (trimmed.startsWith("[")) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (Array.isArray(parsed) && parsed.length === 4 && parsed.every(n => typeof n === "number" && Number.isFinite(n))) {
				return [parsed[0]!, parsed[1]!, parsed[2]!, parsed[3]!];
			}
		} catch (err) {
			void err;
			return undefined;
		}
		return undefined;
	}
	const nums = trimmed.split(",").map(s => Number(s.trim()));
	if (nums.length === 4 && nums.every(n => Number.isFinite(n))) {
		return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
	}
	return undefined;
}

export function parseRegionFlags(flags: Record<string, string | boolean>): FlowRegion | undefined {
	const rawRegion = strFlag(flags, "region");
	const rawPolygon = strFlag(flags, "polygon");
	const region: FlowRegion = {};
	if (rawRegion) {
		if (rawRegion.startsWith("{")) {
			const parsed = JSON.parse(rawRegion) as FlowRegion;
			Object.assign(region, parsed);
		} else {
			const colonIdx = rawRegion.indexOf(":");
			const coordStr = colonIdx >= 0 ? rawRegion.slice(colonIdx + 1) : rawRegion;
			if (colonIdx >= 0) region.label = rawRegion.slice(0, colonIdx).trim();
			const bbox = parseBboxFlag(coordStr);
			if (bbox) {
				region.bbox = bbox;
			} else if (!region.label) {
				region.label = rawRegion;
			}
		}
	}
	if (rawPolygon) {
		if (rawPolygon.startsWith("[")) {
			region.polygon = JSON.parse(rawPolygon) as [number, number][];
		} else {
			const pts = rawPolygon
				.split(";")
				.map(pair => pair.split(",").map(s => Number(s.trim())))
				.filter(pair => pair.length === 2 && pair.every(n => Number.isFinite(n)))
				.map(pair => [pair[0]!, pair[1]!] as [number, number]);
			if (pts.length >= 2) region.polygon = pts;
		}
	}
	return region.label || region.bbox || region.polygon ? region : undefined;
}

function parseReplMarker(stdout: string): ReplResult | null {
	const lines = stdout.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i] ?? "";
		const idx = line.indexOf("FLOW_RESULT_JSON:");
		if (idx >= 0) {
			try {
				return JSON.parse(line.slice(idx + "FLOW_RESULT_JSON:".length)) as ReplResult;
			} catch (err) {
				void err;
			}
		}
	}
	return null;
}

export type RunAsideReplDeps = {
	platform?: string;
	spawnRepl?: (
		args: string[],
		timeoutMs: number,
		env: NodeJS.ProcessEnv,
	) => { exitCode: number | null; stdout: string; stderr: string };
	launchAside?: () => void;
	checkAsidePort?: () => boolean;
	sleepMs?: (ms: number) => void;
	maxWaitAttempts?: number;
	pollIntervalMs?: number;
};

export function isAsideConnectionError(text: string): boolean {
	return /Could not connect to Aside|ECONNREFUSED|127\.0\.0\.1:21420|connection refused/i.test(text);
}

function waitSync(ms: number): void {
	if (ms <= 0) return;
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function defaultSpawnRepl(
	args: string[],
	timeoutMs: number,
	env: NodeJS.ProcessEnv,
	stdinText?: string,
): { exitCode: number | null; stdout: string; stderr: string } {
	const proc = Bun.spawnSync(args, {
		...(stdinText !== undefined ? { stdin: Buffer.from(stdinText, "utf8") } : {}),
		stdout: "pipe",
		stderr: "pipe",
		timeout: timeoutMs,
		env,
	});
	return {
		exitCode: proc.exitCode,
		stdout: proc.stdout ? Buffer.from(proc.stdout).toString("utf8") : "",
		stderr: proc.stderr ? Buffer.from(proc.stderr).toString("utf8") : "",
	};
}

function defaultLaunchAside(): void {
	Bun.spawnSync(["open", "-g", "-j", "-a", "Aside"], {
		stdout: "ignore",
		stderr: "ignore",
		timeout: 5_000,
	});
}

function defaultCheckAsidePort(): boolean {
	const probe = Bun.spawnSync(["nc", "-z", "-w", "1", "127.0.0.1", "21420"], {
		stdout: "ignore",
		stderr: "ignore",
		timeout: 1_500,
	});
	return probe.exitCode === 0;
}

function interpretReplProc(proc: { exitCode: number | null; stdout: string; stderr: string }): {
	kind: "aside_missing" | "done" | "error";
	out: { result: ReplResult; exitCode: number };
} {
	if (proc.exitCode === 127 || /ENOENT|not found/i.test(proc.stderr)) {
		return {
			kind: "aside_missing",
			out: {
				exitCode: 2,
				result: { ok: false, reason: "aside_missing", message: "aside CLI not found in PATH" },
			},
		};
	}

	const parsed = parseReplMarker(proc.stdout);
	if (parsed) {
		if (parsed.ok) return { kind: "done", out: { exitCode: 0, result: parsed } };
		if (parsed.reason === "policy_blocked") return { kind: "done", out: { exitCode: 4, result: parsed } };
		const isAuthBlock =
			parsed.reason === "login_required" ||
			parsed.reason === "captcha_required" ||
			parsed.reason === "mfa_required" ||
			parsed.reason === "invalid_credentials";
		return { kind: "done", out: { exitCode: isAuthBlock ? 3 : 1, result: parsed } };
	}

	return {
		kind: "error",
		out: {
			exitCode: proc.exitCode || 1,
			result: {
				ok: false,
				reason: "repl_error",
				message: (proc.stderr || proc.stdout || `aside repl failed with exit ${proc.exitCode}`).trim().slice(0, 600),
			},
		},
	};
}

export function runAsideRepl(
	title: string,
	script: string,
	timeoutMs: number,
	secretOpts?: { args: string[]; env: Record<string, string> },
	deps?: RunAsideReplDeps,
): { result: ReplResult; exitCode: number } {
	const useStdin = !deps?.spawnRepl && script.length > 48_000;
	const args = useStdin
		? ["aside", "repl", "--agent", "other", "--title", title, ...(secretOpts?.args ?? [])]
		: ["aside", "repl", "--agent", "other", "--title", title, ...(secretOpts?.args ?? []), "--", script];
	const procTimeout = Math.max(timeoutMs + 25_000, 130_000);
	const env = secretOpts ? { ...process.env, ...secretOpts.env } : process.env;
	const spawnRepl = deps?.spawnRepl ?? defaultSpawnRepl;
	const platform = deps?.platform ?? process.platform;
	const runOnce = () => (useStdin ? defaultSpawnRepl(args, procTimeout, env, script) : spawnRepl(args, procTimeout, env));

	let proc = runOnce();
	let interpreted = interpretReplProc(proc);

	if (
		interpreted.kind === "error" &&
		platform === "darwin" &&
		isAsideConnectionError(`${proc.stderr}\n${proc.stdout}`)
	) {
		const launchAside = deps?.launchAside ?? defaultLaunchAside;
		const checkAsidePort = deps?.checkAsidePort ?? defaultCheckAsidePort;
		const sleepMs = deps?.sleepMs ?? waitSync;
		const maxAttempts = deps?.maxWaitAttempts ?? 12;
		const intervalMs = deps?.pollIntervalMs ?? 400;
		launchAside();
		for (let i = 0; i < maxAttempts; i++) {
			if (checkAsidePort()) break;
			sleepMs(intervalMs);
		}
		proc = runOnce();
		interpreted = interpretReplProc(proc);
	}

	return interpreted.out;
}

export function failBlockedOrError(res: ReplResult, exitCode: number, asJson: boolean): never {
	if (asJson) {
		console.log(JSON.stringify(res, null, 2));
	} else if (res.reason === "policy_blocked") {
		const detail = res.message ? ` (사유: ${res.message})` : "";
		console.error(
			`Google Flow 안전 정책에 의해 생성이 차단되었습니다. 표현을 완화해 2회 자동 재시도(총 3회 시도)했으나 계속 차단되어 생성할 수 없습니다.${detail}`,
		);
	} else if (res.reason === "login_required") {
		console.error(
			`Google Flow 로그인이 필요합니다. dotz_auth(kind: "secret", site: "google-flow")로 계정 정보를 받아 \`flow.ts login\`으로 로그인하거나 Aside 브라우저에서 ${res.url || "https://flow.google.com/"}에 직접 로그인한 뒤 다시 시도해 주세요.`,
		);
	} else if (res.reason === "mfa_required") {
		console.error(
			`Google 로그인 추가 인증(2단계 인증·휴대전화·패스키)이 필요합니다. Aside 브라우저에 열어 둔 탭에서 직접 인증을 완료한 뒤 다시 시도해 주세요.`,
		);
	} else if (res.reason === "invalid_credentials") {
		console.error("Google 계정 이메일 또는 비밀번호가 올바르지 않습니다. 자격 증명을 확인한 뒤 다시 시도해 주세요.");
	} else if (res.reason === "captcha_required") {
		console.error("Google Flow에서 사람 확인(CAPTCHA)을 요청했습니다. Aside 브라우저에서 직접 확인을 완료한 뒤 다시 시도해 주세요.");
	} else if (res.reason === "aside_missing") {
		console.error("`aside` CLI를 찾을 수 없습니다. Aside Browser CLI 설치와 PATH를 확인해 주세요.");
	} else {
		console.error(`Flow Studio error (${res.reason ?? "unknown"}): ${res.message ?? "no details"}`);
	}
	process.exit(exitCode);
}

export function readLoginCredentials(flags: Record<string, string | boolean>, dataDir: string): { email: string; password: string } {
	let raw = "";
	if (boolFlag(flags, "stdin-json")) {
		try {
			raw = readFileSync(0, "utf8");
		} catch (err) {
			void err;
			console.error("login --stdin-json failed to read stdin");
			process.exit(1);
		}
	} else {
		const secretName = strFlag(flags, "secret-name");
		if (!secretName) {
			console.error("login requires --stdin-json or --secret-name <name>");
			process.exit(1);
		}
		const secretsCli = join(import.meta.dir, "..", "..", "..", "hub", "secrets-cli.ts");
		const proc = Bun.spawnSync(["bun", secretsCli, "get", secretName], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 15_000,
			env: { ...process.env, DOTZ_DIR: dataDir },
		});
		if (proc.exitCode !== 0) {
			console.error(`Failed to read secret "${secretName}" via hub/secrets-cli.ts`);
			process.exit(1);
		}
		raw = proc.stdout ? Buffer.from(proc.stdout).toString("utf8") : "";
	}

	let parsed: Record<string, unknown>;
	try {
		const candidate = JSON.parse(raw) as unknown;
		if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
			throw new Error("invalid json");
		}
		parsed = candidate as Record<string, unknown>;
	} catch (err) {
		void err;
		console.error("login credentials must be a JSON object containing email/username and password");
		process.exit(1);
	}

	const email =
		typeof parsed.email === "string" && parsed.email.trim()
			? parsed.email.trim()
			: typeof parsed.username === "string" && parsed.username.trim()
				? parsed.username.trim()
				: "";
	const password = typeof parsed.password === "string" ? parsed.password : "";
	if (!email || !password) {
		console.error("login credentials JSON must include non-empty email (or username) and password");
		process.exit(1);
	}
	return { email, password };
}

export function resolveProjectAndAsset(
	dataDir: string,
	projectIdFlag: string | undefined,
	assetIdFlag: string | undefined,
	versionFlag?: string | undefined,
): { project: FlowProject; asset: FlowAsset } {
	let project: FlowProject | null = null;
	if (projectIdFlag) {
		project = getProject(dataDir, projectIdFlag);
	} else if (assetIdFlag) {
		project = listProjects(dataDir).find(p => p.assets.some(a => a.assetId === assetIdFlag)) ?? null;
	}
	if (!project) {
		console.error(`Project not found: ${projectIdFlag ?? assetIdFlag ?? "(missing --project)"}`);
		process.exit(1);
	}
	const wantVer = versionFlag && Number.isFinite(Number(versionFlag)) ? Number(versionFlag) : undefined;
	const asset = wantVer !== undefined
		? project.assets.find(a => a.version === wantVer && (!assetIdFlag || a.assetId === assetIdFlag))
		: assetIdFlag
			? [...project.assets].reverse().find(a => a.assetId === assetIdFlag)
			: project.assets[project.assets.length - 1];
	if (!asset) {
		console.error(`Asset not found in project ${project.projectId}: ${assetIdFlag ?? "(no assets)"}`);
		process.exit(1);
	}
	return { project, asset };
}

export function detectDownloadExt(
	result: Pick<ReplResult, "downloadedPath" | "suggestedFilename">,
	fallbackKind: MediaKind,
): string {
	const raw = extname(result.downloadedPath || result.suggestedFilename || "").replace(/^\./, "").toLowerCase();
	if (/^(png|jpe?g|webp|mp4|webm|mov|m4v)$/.test(raw)) return raw === "jpeg" ? "jpg" : raw;
	return fallbackKind === "video" ? "mp4" : "png";
}

export function parsePluginCreateFlags(flags: Record<string, string | boolean>): CreateLocalPluginSpec {
	const id = strFlag(flags, "id") ?? "";
	const name = strFlag(flags, "name") ?? "";
	if (!id || !name) {
		throw new Error("plugin create requires --id <id> and --name <title>");
	}
	const splitCsv = (raw: string | undefined): string[] | undefined => {
		if (!raw) return undefined;
		const items = raw.split(",").map(s => s.trim()).filter(Boolean);
		return items.length > 0 ? items : undefined;
	};
	const rawKinds = splitCsv(strFlag(flags, "kinds"));
	const rawConfig = strFlag(flags, "config");
	let config: Record<string, unknown> | undefined;
	if (rawConfig) {
		const parsed = JSON.parse(rawConfig) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("plugin create --config must be a JSON object");
		}
		config = parsed as Record<string, unknown>;
	}
	return {
		id,
		name,
		...(strFlag(flags, "summary") ? { summary: strFlag(flags, "summary") } : {}),
		...(strFlag(flags, "description") ? { description: strFlag(flags, "description") } : {}),
		...(splitCsv(strFlag(flags, "used-in")) ? { usedIn: splitCsv(strFlag(flags, "used-in")) } : {}),
		...(rawKinds ? { kinds: rawKinds as ("image" | "video")[] } : {}),
		...(strFlag(flags, "category") ? { category: strFlag(flags, "category") as FlowPluginCategory } : {}),
		...(strFlag(flags, "trigger") ? { trigger: strFlag(flags, "trigger") as FlowPluginTrigger } : {}),
		...(splitCsv(strFlag(flags, "tags")) ? { tags: splitCsv(strFlag(flags, "tags")) } : {}),
		...(strFlag(flags, "author") ? { author: strFlag(flags, "author") } : {}),
		...(strFlag(flags, "entry") ? { entry: strFlag(flags, "entry") } : {}),
		...(strFlag(flags, "runtime") ? { runtime: strFlag(flags, "runtime") as "bun" | "sh" | "exec" } : {}),
		...(strFlag(flags, "version") ? { version: strFlag(flags, "version") } : {}),
		...(config ? { config } : {}),
		...(boolFlag(flags, "overwrite") ? { overwrite: true } : {}),
	};
}

export function moveToFinalPath(sourcePath: string, finalPath: string): string {
	if (sourcePath === finalPath || !existsSync(sourcePath)) return finalPath;
	mkdirSync(dirname(finalPath), { recursive: true });
	try {
		renameSync(sourcePath, finalPath);
	} catch (err) {
		void err;
		copyFileSync(sourcePath, finalPath);
		try {
			unlinkSync(sourcePath);
		} catch (unlinkErr) {
			void unlinkErr;
		}
	}
	return finalPath;
}

function inferStandaloneKind(filePath: string, explicitKind: string | undefined): MediaKind {
	if (explicitKind) return parseKind(explicitKind);
	const ext = extname(filePath).toLowerCase();
	return /^\.(mp4|webm|mov|m4v|mkv|avi)$/.test(ext) ? "video" : "image";
}

export function runStandalonePostprocess(opts: {
	dataDir: string;
	filePath: string;
	pluginId?: string;
	kind?: string;
	outputPath?: string;
}):
	| { ok: true; sourcePath: string; deliveredPath: string; applied: boolean; runs: PostprocessPluginResult[] }
	| { ok: false; error: string; sourcePath?: string; deliveredPath?: string; applied?: boolean; runs?: PostprocessPluginResult[] } {
	const resolvedSource = resolve(opts.filePath);
	if (!existsSync(resolvedSource) || !statSync(resolvedSource).isFile()) {
		return { ok: false, error: `Source file not found: ${resolvedSource}` };
	}
	const canonicalSource = realpathSync(resolvedSource);
	const explicitOutput = opts.outputPath ? resolve(opts.outputPath) : undefined;
	if (explicitOutput) {
		let sameTarget = explicitOutput === resolvedSource;
		if (!sameTarget && existsSync(explicitOutput)) {
			try {
				sameTarget = realpathSync(explicitOutput) === canonicalSource;
			} catch (err) {
				void err;
			}
		}
		if (sameTarget) {
			return { ok: false, error: `Output path must not overwrite source file: ${explicitOutput}` };
		}
	}

	const kind = inferStandaloneKind(resolvedSource, opts.kind);
	const targets = opts.pluginId
		? (() => {
			const plugin = getPlugin(opts.dataDir, opts.pluginId);
			return plugin ? [plugin] : null;
		})()
		: listPlugins(opts.dataDir).filter(
			p => p.enabled && (p.trigger === "auto" || p.autoDeliver === true) && p.kinds.includes(kind),
		);

	if (targets === null) {
		return { ok: false, error: `플러그인을 찾을 수 없습니다: ${opts.pluginId}` };
	}
	if (targets.length === 0) {
		return {
			ok: true,
			sourcePath: resolvedSource,
			deliveredPath: resolvedSource,
			applied: false,
			runs: [],
		};
	}

	const st = statSync(canonicalSource);
	const postprocessedDir = join(flowRoot(opts.dataDir), "postprocessed");
	const safeBase = basename(resolvedSource).replace(/[^a-zA-Z0-9._-]+/g, "_") || "asset";
	let currentSource = resolvedSource;
	const runs: PostprocessPluginResult[] = [];
	for (let i = 0; i < targets.length; i++) {
		const plugin = targets[i]!;
		const shortHash = createHash("sha256")
			.update(`${canonicalSource}:${st.mtimeMs}:${st.size}:${plugin.id}:${i}`)
			.digest("hex")
			.slice(0, 8);
		const isLast = i === targets.length - 1;
		const outputPath =
			isLast && explicitOutput
				? explicitOutput
				: join(postprocessedDir, `${plugin.id}-${shortHash}-${safeBase}`);
		const res = runPostprocessPlugin({
			dataDir: opts.dataDir,
			pluginId: plugin.id,
			sourcePath: currentSource,
			outputPath,
			kind,
			projectId: "standalone",
			assetId: shortHash,
			version: 1,
			allowDisabled: Boolean(opts.pluginId),
		});
		runs.push(res);
		if (res.ok) {
			currentSource = res.localPath;
		}
	}
	const failed = runs.filter((r): r is { ok: false; pluginId: string; error: string } => !r.ok);
	const applied = runs.some(r => r.ok);
	if (failed.length > 0) {
		return {
			ok: false,
			error: failed.map(f => `${f.pluginId}: ${f.error}`).join("; "),
			sourcePath: resolvedSource,
			deliveredPath: currentSource,
			applied,
			runs,
		};
	}
	return {
		ok: true,
		sourcePath: resolvedSource,
		deliveredPath: currentSource,
		applied,
		runs,
	};
}

export type AlphaSummary = {
	rgbaVerified: boolean;
	hasTransparency: boolean;
	transparentRatio: number;
};

export type FinalizedGeneratedAsset = {
	asset: FlowAsset;
	deliveredPath: string;
	alpha?: AlphaSummary;
	postprocess?: PostprocessPluginResult[];
};

export function normalizeTransparentDelivery(
	dataDir: string,
	projectId: string,
	recorded: FlowAsset,
): { asset: FlowAsset; deliveredPath: string; alpha: AlphaSummary } {
	const ensured = ensureVerifiedTransparentPng(recorded.localPath);
	const alpha: AlphaSummary = {
		rgbaVerified: ensured.alpha.rgbaVerified,
		hasTransparency: ensured.alpha.hasTransparency,
		transparentRatio: ensured.alpha.transparentRatio,
	};
	let asset = recorded;
	if (ensured.converted) {
		const updated = recordDeliveredVariant(
			dataDir,
			projectId,
			{ version: recorded.version, assetId: recorded.assetId },
			{
				pluginId: "transparent-png",
				localPath: ensured.outputPath,
				meta: alpha,
				createdAt: new Date().toISOString(),
			},
		);
		if (updated) asset = updated;
	}
	return { asset, deliveredPath: ensured.outputPath, alpha };
}

export function finalizeGeneratedAssets(opts: {
	dataDir: string;
	result: ReplResult;
	kind: MediaKind;
	stagingPath: string;
	title: string;
	prompt: string;
	koSummary: string;
	aspect: string;
	resolution: string;
	transparent?: boolean;
}): FinalizedGeneratedAsset[] {
	const projectId = opts.result.projectId!;
	const projectUrl = opts.result.projectUrl ?? `https://flow.google.com/project/${projectId}`;
	const prevProject = getProject(opts.dataDir, projectId);
	const baseVersion = (prevProject?.assets.reduce((m, a) => Math.max(m, a.version), 0) ?? 0) + 1;
	const rawItems: ReplGeneratedAsset[] =
		Array.isArray(opts.result.assets) && opts.result.assets.length > 0
			? opts.result.assets
			: [
				{
					assetId: opts.result.assetId!,
					editUrl: opts.result.editUrl!,
					outputPath: opts.result.outputPath ?? opts.stagingPath,
					downloadedPath: opts.result.downloadedPath,
					suggestedFilename: opts.result.suggestedFilename,
					objects: opts.result.objects,
				},
			];
	const outcomes: FinalizedGeneratedAsset[] = [];
	for (let i = 0; i < rawItems.length; i++) {
		const item = rawItems[i]!;
		const version = baseVersion + i;
		const realExt = detectDownloadExt(item, opts.kind);
		const sourceFile =
			item.downloadedPath && existsSync(item.downloadedPath)
				? item.downloadedPath
				: item.outputPath || opts.stagingPath;
		const localPath = moveToFinalPath(sourceFile, nextAssetPath(opts.dataDir, projectId, opts.kind, version, realExt));
		const detectedObjects = Array.isArray(item.objects) && item.objects.length > 0 ? item.objects : undefined;
		let recorded = recordAsset(
			opts.dataDir,
			{ projectId, projectUrl, title: opts.title },
			{
				assetId: item.assetId,
				kind: opts.kind,
				version,
				historyIndex: nextAssetHistoryIndex(getProject(opts.dataDir, projectId), item.assetId),
				prompt: opts.prompt,
				koSummary: opts.koSummary,
				editUrl: item.editUrl,
				localPath,
				aspect: opts.aspect,
				resolution: opts.resolution,
				...(detectedObjects ? { objects: detectedObjects } : {}),
			},
		);
		let alpha: AlphaSummary | undefined;
		let baseDeliveredPath = recorded.localPath;
		if (opts.transparent && opts.kind === "image") {
			const norm = normalizeTransparentDelivery(opts.dataDir, projectId, recorded);
			recorded = norm.asset;
			baseDeliveredPath = norm.deliveredPath;
			alpha = norm.alpha;
		}
		const post = runAutoPostprocessPlugins(
			opts.dataDir,
			projectId,
			baseDeliveredPath !== recorded.localPath ? { ...recorded, localPath: baseDeliveredPath } : recorded,
		);
		const finalAsset = getProject(opts.dataDir, projectId)?.assets.find(a => a.version === recorded.version) ?? post.asset;
		outcomes.push({
			asset: finalAsset,
			deliveredPath: post.results.length > 0 ? post.deliveredPath : baseDeliveredPath,
			...(alpha ? { alpha } : {}),
			...(post.results.length ? { postprocess: post.results } : {}),
		});
	}
	return outcomes;
}
