import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	assertSafeRemoteOrigin,
	resolveEffectiveNetSettings,
	saveNetSettings,
	type EffectiveNetSettings,
	type NetSettings,
} from "./net-contacts.ts";
import { runLimited, type Ran, type RunOptions } from "./run-limited.ts";
import { readSecretFile } from "./secretbox.ts";

export type RelayAuthSource = "env" | "secret" | "wrangler" | "none";

export type RelayProvisionStatus = {
	available: boolean;
	authenticated: boolean;
	authSource: RelayAuthSource;
};

export type RelayProvisionSuccess = {
	ok: true;
	status: 200;
	relayUrl: string;
	settings: NetSettings;
	effective: EffectiveNetSettings;
};

export type RelayProvisionFailure = {
	ok: false;
	status: number;
	code: string;
	error: string;
	loginHint?: string;
	detail?: string;
};

export type RelayProvisionResult = RelayProvisionSuccess | RelayProvisionFailure;

export type RelayLoginResult = {
	ok: boolean;
	status?: number;
	started?: boolean;
	code?: string;
	error?: string;
	loginHint?: string;
};

export type RelayProvisionOpts = {
	dataDir?: string;
	homeDir?: string;
	env?: Record<string, string | undefined>;
	relayDir?: string;
	which?: (bin: string) => string | null;
	run?: (argv: readonly string[], limitMs: number, opts?: RunOptions) => Promise<Ran>;
};

const PROVISION_TIMEOUT_MS = 90_000;
const LOGIN_TIMEOUT_MS = 180_000;
const LOGIN_HINT = "bunx wrangler login";
const WORKERS_DEV_RE = /https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.workers\.dev\b/i;
const ANSI_RE = /\u001b\[[0-9;]*[a-zA-Z]/g;

let activeLoginProc: Bun.Subprocess | undefined;

export function defaultRelayDir(): string {
	return join(import.meta.dir, "..", "extras", "cf-net-relay");
}

function readCloudflareSecretToken(paths: string[]): string | undefined {
	for (const file of paths) {
		if (!existsSync(file)) continue;
		try {
			const raw = readSecretFile(file).trim();
			if (!raw) continue;
			if (raw.startsWith("{")) {
				const parsed = JSON.parse(raw) as { code?: unknown; token?: unknown };
				const tok = typeof parsed.code === "string" ? parsed.code.trim() : typeof parsed.token === "string" ? parsed.token.trim() : "";
				if (tok) return tok;
				continue;
			}
			return raw;
		} catch (err) {
			void err;
		}
	}
	return undefined;
}

function hasWranglerOAuthConfig(homeDir: string): boolean {
	const candidates = [
		join(homeDir, ".wrangler", "config", "default.toml"),
		join(homeDir, ".config", ".wrangler", "config", "default.toml"),
		join(homeDir, "Library", "Preferences", ".wrangler", "config", "default.toml"),
	];
	for (const file of candidates) {
		if (!existsSync(file)) continue;
		try {
			const text = readFileSync(file, "utf8");
			if (/^\s*oauth_token\s*=\s*"[^"]+"/m.test(text)) return true;
		} catch (err) {
			void err;
		}
	}
	return false;
}

function secretCandidatePaths(dataDir: string | undefined, homeDir: string): string[] {
	const defaultDataDir = resolve(homeDir, ".dotz");
	if (dataDir) {
		const out = [join(dataDir, "secrets", "cloudflare")];
		if (resolve(dataDir) === defaultDataDir) {
			const homeSecret = join(defaultDataDir, "secrets", "cloudflare");
			if (!out.includes(homeSecret)) out.push(homeSecret);
		}
		return out;
	}
	return [join(defaultDataDir, "secrets", "cloudflare")];
}

function detectAuth(opts?: RelayProvisionOpts): { source: RelayAuthSource; apiToken?: string } {
	const env = opts?.env ?? process.env;
	const envTok = typeof env.CLOUDFLARE_API_TOKEN === "string" ? env.CLOUDFLARE_API_TOKEN.trim() : "";
	if (envTok) return { source: "env", apiToken: envTok };
	const homeDir = opts?.homeDir ?? homedir();
	const secretTok = readCloudflareSecretToken(secretCandidatePaths(opts?.dataDir, homeDir));
	if (secretTok) return { source: "secret", apiToken: secretTok };
	if (hasWranglerOAuthConfig(homeDir)) return { source: "wrangler" };
	return { source: "none" };
}

function resolveWranglerArgv(subArgs: string[], whichFn: (bin: string) => string | null): string[] | undefined {
	if (whichFn("wrangler")) return ["wrangler", ...subArgs];
	if (whichFn("bunx")) return ["bunx", "wrangler", ...subArgs];
	return undefined;
}

function sanitizeDetail(text: string): string {
	return text
		.replace(ANSI_RE, "")
		.replace(/(?:Bearer\s+|CLOUDFLARE_API_TOKEN=)[^\s"']+/gi, "[redacted]")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 280);
}

export function parseWorkersDevUrl(output: string): string | undefined {
	const cleaned = output.replace(ANSI_RE, "");
	const match = WORKERS_DEV_RE.exec(cleaned);
	if (!match) return undefined;
	try {
		return assertSafeRemoteOrigin(match[0], { allowLoopback: false, label: "릴레이 주소" });
	} catch {
		return undefined;
	}
}

export function checkRelayProvisionStatus(opts?: RelayProvisionOpts): RelayProvisionStatus {
	const relayDir = opts?.relayDir ?? defaultRelayDir();
	const whichFn = opts?.which ?? (bin => Bun.which(bin));
	const hasTemplate = existsSync(join(relayDir, "wrangler.jsonc"));
	const available = hasTemplate && Boolean(resolveWranglerArgv(["--version"], whichFn));
	const auth = detectAuth(opts);
	return {
		available,
		authenticated: auth.source !== "none",
		authSource: auth.source,
	};
}

export async function provisionUserRelay(opts: RelayProvisionOpts & { dataDir: string }): Promise<RelayProvisionResult> {
	const relayDir = opts.relayDir ?? defaultRelayDir();
	if (!existsSync(join(relayDir, "wrangler.jsonc"))) {
		return {
			ok: false,
			status: 500,
			code: "relay_template_missing",
			error: "릴레이 워커 템플릿을 찾을 수 없어요",
		};
	}
	const whichFn = opts.which ?? (bin => Bun.which(bin));
	const argv = resolveWranglerArgv(["deploy"], whichFn);
	if (!argv) {
		return {
			ok: false,
			status: 500,
			code: "wrangler_missing",
			error: "wrangler 또는 bunx를 찾을 수 없어요",
		};
	}
	const auth = detectAuth(opts);
	if (auth.source === "none") {
		return {
			ok: false,
			status: 412,
			code: "cf_auth_required",
			error: "Cloudflare 계정에 먼저 로그인해 주세요",
			loginHint: LOGIN_HINT,
		};
	}
	const baseEnv = opts.env ?? process.env;
	const childEnv: Record<string, string | undefined> = { ...baseEnv, CI: "1" };
	if (auth.apiToken && !childEnv.CLOUDFLARE_API_TOKEN) {
		childEnv.CLOUDFLARE_API_TOKEN = auth.apiToken;
	}
	const runner = opts.run ?? runLimited;
	const res = await runner(argv, PROVISION_TIMEOUT_MS, { cwd: relayDir, env: childEnv });
	if (res.timedOut) {
		return {
			ok: false,
			status: 504,
			code: "provision_timeout",
			error: "릴레이 자동 배포 시간이 초과됐어요. 잠시 후 다시 시도해 주세요",
		};
	}
	const combined = `${res.stdout}\n${res.stderr}`;
	if (res.code !== 0) {
		if (/not authenticated|authentication error|invalid.*token|please run.*wrangler login|unauthorized|code:\s*10000|code:\s*9109/i.test(combined)) {
			return {
				ok: false,
				status: 412,
				code: "cf_auth_required",
				error: "Cloudflare 인증이 필요하거나 만료됐어요. 로그인 후 다시 시도해 주세요",
				loginHint: LOGIN_HINT,
			};
		}
		if (/workers\.dev subdomain|register a workers\.dev/i.test(combined)) {
			return {
				ok: false,
				status: 412,
				code: "cf_subdomain_required",
				error: "Cloudflare에서 무료 workers.dev 서브도메인을 먼저 한 번 활성화해 주세요",
			};
		}
		return {
			ok: false,
			status: 502,
			code: "provision_failed",
			error: "릴레이 자동 배포에 실패했어요",
			detail: sanitizeDetail(combined),
		};
	}
	const relayUrl = parseWorkersDevUrl(combined);
	if (!relayUrl) {
		return {
			ok: false,
			status: 502,
			code: "relay_url_not_found",
			error: "배포된 릴레이 주소를 출력에서 찾지 못했어요",
			detail: sanitizeDetail(combined),
		};
	}
	const settings = saveNetSettings(opts.dataDir, { relayUrl, relayOrigin: "auto" });
	const effective = resolveEffectiveNetSettings(opts.dataDir);
	return { ok: true, status: 200, relayUrl, settings, effective };
}

export async function startWranglerLogin(opts?: {
	env?: Record<string, string | undefined>;
	which?: (bin: string) => string | null;
	spawn?: (argv: string[]) => Bun.Subprocess;
}): Promise<RelayLoginResult> {
	const env = opts?.env ?? process.env;
	if (!opts?.spawn && (env.NODE_ENV === "test" || env.DOTZ_TEST_NO_DEPS === "1")) {
		return { ok: true, status: 200, started: false, loginHint: LOGIN_HINT };
	}
	const whichFn = opts?.which ?? (bin => Bun.which(bin));
	const argv = resolveWranglerArgv(["login"], whichFn);
	if (!argv) {
		return {
			ok: false,
			status: 500,
			code: "wrangler_missing",
			error: "wrangler 또는 bunx를 찾을 수 없어요",
			loginHint: LOGIN_HINT,
		};
	}
	if (activeLoginProc && activeLoginProc.exitCode === null) {
		return { ok: true, status: 200, started: true, loginHint: LOGIN_HINT };
	}
	try {
		const proc = opts?.spawn
			? opts.spawn(argv)
			: Bun.spawn(argv, {
					env,
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					timeout: LOGIN_TIMEOUT_MS,
				});
		activeLoginProc = proc;
		if (typeof proc.unref === "function") proc.unref();
		void proc.exited.finally(() => {
			if (activeLoginProc === proc) activeLoginProc = undefined;
		});
		return { ok: true, status: 200, started: true, loginHint: LOGIN_HINT };
	} catch (err) {
		return {
			ok: false,
			status: 500,
			code: "login_spawn_failed",
			error: err instanceof Error ? err.message : "Cloudflare 로그인을 열지 못했어요",
			loginHint: LOGIN_HINT,
		};
	}
}

export async function stopRelayLogin(): Promise<void> {
	const proc = activeLoginProc;
	activeLoginProc = undefined;
	if (!proc || proc.exitCode !== null) return;
	try { proc.kill("SIGTERM"); } catch (err) { void err; }
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		proc.exited.catch(() => 0),
		new Promise<void>(r => {
			timer = setTimeout(r, 1_500);
			if (typeof timer.unref === "function") timer.unref();
		}),
	]);
	if (timer) clearTimeout(timer);
	if (proc.exitCode === null) {
		try { proc.kill("SIGKILL"); } catch (err) { void err; }
	}
}
