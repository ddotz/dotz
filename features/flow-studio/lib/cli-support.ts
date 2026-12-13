import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import type { FlowRegion, MediaKind } from "./meta-prompt.ts";
import type {
	CreateLocalPluginSpec,
	FlowPluginCategory,
	FlowPluginTrigger,
} from "./plugin-manifest.ts";
import type { PolicyRetryAttempt } from "./retry.ts";
import { getProject, listProjects, type FlowAsset, type FlowDetectedObject, type FlowProject } from "./store.ts";

type ParsedArgs = {
	command: string;
	positionals: string[];
	flags: Record<string, string | boolean>;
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
	transformApplied?: boolean;
	alreadySignedIn?: boolean;
	signedIn?: boolean;
	retriesExhausted?: boolean;
	attempts?: PolicyRetryAttempt[];
};

const BOOLEAN_FLAGS = new Set(["json", "raw", "stdin-json", "delete-object", "overwrite", "help", "h"]);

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

export function runAsideRepl(
	title: string,
	script: string,
	timeoutMs: number,
	secretOpts?: { args: string[]; env: Record<string, string> },
): { result: ReplResult; exitCode: number } {
	const args = ["aside", "repl", "--agent", "other", "--title", title, ...(secretOpts?.args ?? []), "--", script];
	const proc = Bun.spawnSync(args, {
		stdout: "pipe",
		stderr: "pipe",
		timeout: Math.max(timeoutMs + 25_000, 130_000),
		env: secretOpts ? { ...process.env, ...secretOpts.env } : process.env,
	});
	const stdout = proc.stdout ? Buffer.from(proc.stdout).toString("utf8") : "";
	const stderr = proc.stderr ? Buffer.from(proc.stderr).toString("utf8") : "";

	if (proc.exitCode === 127 || /ENOENT|not found/i.test(stderr)) {
		return {
			exitCode: 2,
			result: { ok: false, reason: "aside_missing", message: "aside CLI not found in PATH" },
		};
	}

	const parsed = parseReplMarker(stdout);
	if (parsed) {
		if (parsed.ok) return { exitCode: 0, result: parsed };
		if (parsed.reason === "policy_blocked") return { exitCode: 4, result: parsed };
		const isAuthBlock =
			parsed.reason === "login_required" ||
			parsed.reason === "captcha_required" ||
			parsed.reason === "mfa_required" ||
			parsed.reason === "invalid_credentials";
		return { exitCode: isAuthBlock ? 3 : 1, result: parsed };
	}

	return {
		exitCode: proc.exitCode || 1,
		result: {
			ok: false,
			reason: "repl_error",
			message: (stderr || stdout || `aside repl failed with exit ${proc.exitCode}`).trim().slice(0, 600),
		},
	};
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

export function detectDownloadExt(result: ReplResult, fallbackKind: MediaKind): string {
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
