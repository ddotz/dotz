// Self-update of the dotz checkout the gateway runs from (settings → 업데이트). Only released versions are installed: the newest
// tag v<YYMMDD.N>[.<M>] of the remote (docs/releases.md, hub/release.ts), never a bare commit on main. The check reads the disk VERSION
// and lists the commits between it and that release tag (origin/main by default); a checkout already at the newest release says
// 업데이트 없음 even when main moved ahead. Local commits upstream already has are dropped, the rest are re-applied on the new
// version in a temporary worktree (hub/selfupdate-local.ts) with the same checks; what cannot be carried over (conflict, failing checks,
// uncommitted changes) is saved first (branch dotz-local/<stamp> + patch files in the logs dir) and waits for the owner's button, or is
// moved aside automatically by auto_apply on a non-developer install. The update then fast-forwards, runs `bun install`
// when package.json or the lockfile changed, runs the update gate (hub/update-gate.json of the new version: a smoke start of its gateway)
// and goes back to the old commit if it fails. An applied update leaves <data>/update-pending.json and, from the gateway, a detached
// watchdog (hub/update-watchdog.ts) that rolls it back when the restarted gateway never comes up healthy (updateBoot clears it). The
// restart itself is main.ts's restart gate (waits for running turns) or, on the owner's word, an immediate restart.
// The checks run every 10 minutes (CHECK_EVERY_MS, one timer); a check with nothing new only logs. self_update.auto_apply (default on) sends a new release through the same apply()
// (ff-only, bun install, tests, revert on failure) and the idle restart gate, once a night at omp_update.at (nightSlot; until then it is only announced); a refusal or failure goes to alert.
// Every check and update leaves lines in ~/.dotz/logs/update-YYYYMMDD.log.
// A tarball install (install.sh without --git: no .git, a .dotz-install stamp with repo, ref, commit sha, source kind and
// auth) updates the same way: the check asks GitHub for the newest release tag of the stamped repo (an install with no version, or an
// old stamp without one, is older than any tag) and apply downloads that tag's tarball, records its version in the stamp,
// runs bun install and the tests there, then swaps the dirs (the old one stays as <dir>.prev, one copy) and leaves the restart to
// the same gate. A failed step removes the staging dir and keeps the old code. GitHub auth order: GITHUB_TOKEN/GH_TOKEN,
// <data dir>/secrets/github-token (0600, saved by install.sh), `gh api` when gh is signed in, then none (public repos).
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { installGitHooks } from "./git-hooks.ts";
import { rewriteNote, rewriteState } from "./history-rewrite.ts";
import type { AutoUpdateFacts } from "./card-text.ts";
import { CONFIG_FILE, cfg, DATA_DIR, DEFAULTS, HUB_TOKEN, log, PORT, writeAtomic } from "./config.ts";
import { FORMAT, type Keep, keepLine, openTrial, parseCommits, type Saved, saveLocal, savedNote, splitEquivalent, writeSavedSummary } from "./selfupdate-local.ts";
import { compareReleases, diskRelease, failedTestNames, failureBlocks, gateIn, nightSlot, parseRelease, releaseTags, testFailure, testSummary } from "./selfupdate-parse.ts";
import { type SigMode, type Signature, signatureAlert as signatureText, signed, verifyGitTag, wantOf } from "./release-verify.ts";
import { json } from "./routes-util.ts";
import { applyTarball, checkTarball, type Kit } from "./selfupdate-tarball.ts";
import { trackTimer } from "./shutdown.ts";
import { autoAlert } from "./selfupdate-card.ts";
import { type Pending, rolledBackText } from "./update-watchdog.ts";
import { SELF_UPDATE_CARD_ID, SELF_UPDATE_LEAD } from "./worklog-kind.ts";

export { authOrder } from "./selfupdate-tarball.ts";
export type Exec = (cmd: string[], cwd: string, timeoutMs: number) => Promise<{ code: number; out: string }>;
export type Commit = { sha: string; short: string; date: string; subject: string };
export type Version =
	| { kind: "git"; commit: Commit; branch: string; release?: string }
	| { kind: "tarball"; commit: Commit; origin: "github" | "url"; repo: string; ref: string; auth: string; source: string; installed: string; release?: string }
	| { kind: "install"; source: string; installed: string; release?: string }
	| { kind: "unknown"; detail: string };
export type CheckError = { reason: string; fix: string; detail: string };
export type CheckResult = {
	at: string;
	version: Version;
	ok: boolean;
	error?: CheckError;
	upstream: string;
	remoteHead?: string;
	// The newest released version the remote offers (tag v<version>) and a one-line check text the screen prints:
	// "업데이트 없음 (261103.1)" or "261103.1 → 261103.2". Commits alone no longer make an update.
	available?: string;
	summary?: string;
	incoming: Commit[];
	incomingTotal: number;
	ahead: Commit[];
	// Local commits upstream already has (same patch, or nothing left to apply): skipped, never counted as local work.
	dropped: Commit[];
	dirty: string[];
	blocked: string[];
	// Local work that cannot be carried onto the new version by itself (already saved): settings shows the 'keep and update' button.
	keep?: Keep;
	rewrite?: { saved?: Saved }; // this install is on a history the remote rewrote (hub/history-rewrite.ts); `saved` holds its local commits
	signature?: Signature; // the newest release tag checked against the release-signers of the version installed now (hub/release-verify.ts)
};
export type Job = {
	id: number;
	startedAt: string;
	endedAt?: string;
	status: "running" | "updated" | "current" | "refused" | "failed";
	phase: string;
	message: string;
	from?: string;
	to?: string;
	steps: { at: string; text: string }[];
	check?: CheckResult;
	keep?: Keep;
	note?: string;
	halfway?: NonNullable<AutoUpdateFacts["halfway"]> & { why: string };
};
export type Options = {
	dir: string;
	remote?: string;
	branch?: string;
	exec?: Exec;
	testCmd?: string[];
	logDir?: string;
	// Tarball installs only: the network (default fetch), the environment tokens come from, the data dir holding secrets/github-token.
	http?: Http;
	env?: Record<string, string | undefined>;
	dataDir?: string;
	// Set when the running gateway applies an update to its own code: arm the rollback watchdog for this gateway pid and port.
	watch?: Watch;
	signatures?: SigMode; // tests: instead of self_update.signatures
	sshKeygen?: string; // tests: the ssh-keygen to run
	alert?: (text: string) => void; // tests: where the once-per-tag signature alert goes
};
// spawn: starts the watchdog detached (default spawnDetached); tests pass a fake.
export type Watch = { pid: number; port: number; spawn?: (cmd: string[]) => void };
export type Http = (url: string, init?: { headers?: Record<string, string> }) => Promise<Response>;
export type Tarball = Extract<Version, { kind: "tarball" }>;

const REPO_DIR = join(import.meta.dir, "..");
const STATE_FILE = join(DATA_DIR, "self-update.json");
const LOCK_FILES = ["package.json", "bun.lock", "bun.lockb"];
const LIST_MAX = 30;
export const PENDING_FILE = "update-pending.json";
// The watchdog text of the version running now, read once at start: by the time it is spawned the files on disk are already the new version's.
const WATCHDOG_SRC = (() => {
	try {
		return readFileSync(join(import.meta.dir, "update-watchdog.ts"), "utf8");
	} catch {
		return undefined;
	}
})();
let gatewayWatch: Watch | undefined;

export const defaultExec: Exec = async (cmd, cwd, timeoutMs) => {
	// No credential prompt can ever wait for a terminal: a missing login fails at once with a message we can explain.
	const env = { ...process.env, DOTZ_TEST_MAX_MS: String(timeoutMs) /* a test run it starts stops no sooner than this */, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" };
	try {
		const p = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: timeoutMs });
		const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
		return { code, out: `${out}${err ? `\n${err}` : ""}`.trim() };
	} catch (e) {
		return { code: -1, out: String(e) };
	}
};

// Credentials embedded in a remote URL (https://user:token@host) never reach the page or the log.
export const scrub = (s: string) => s.replace(/(https?:\/\/)[^/@\s]+@/g, "$1***@").replace(/\b(gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, "***");
const lastLine = (s: string) => scrub(s.split("\n").map(l => l.trim()).filter(Boolean).pop() ?? "").slice(0, 300);
const undoLine = (dir: string, from: string) => `git -C ${JSON.stringify(dir)} stash && git -C ${JSON.stringify(dir)} reset --keep ${from.slice(0, 12)}`;

// Does this check mean an install should move? Releases decide by version; a DOTZ_TARBALL install (no tags) still decides by bytes.
export function updateAvailable(c: CheckResult): boolean {
	if (!c.ok) return false;
	if (c.rewrite) return true;
	if (c.available) return !("release" in c.version) || !c.version.release || compareReleases(c.version.release, c.available) < 0;
	return c.incomingTotal > 0;
}

// The check line: "업데이트 없음 (261103.1)" or "261103.1 → 261103.2". Commits stay beside it.
// Each install checks every 10 minutes while auto_check is on; the owner cuts releases (docs/releases.md), so a new tag reaches
// users within 10 minutes. A check with nothing new only logs; a new version is announced once (state.notified).
export const CHECK_EVERY_MS = 10 * 60_000;

// Why a fetch failed, in the owner's words, and what fixes it.
export function fetchError(out: string, remote: string): CheckError {
	const detail = lastLine(out);
	if (/could not read Username|terminal prompts disabled|Authentication failed|Invalid username or password|Repository not found|returned error: 40[13]|Write access to repository not granted/i.test(out))
		return { reason: "GitHub 인증이 없어 비공개 저장소를 받을 수 없어요.", fix: "이 Mac의 터미널에서 `gh auth login`으로 로그인한 뒤 `gh auth setup-git`을 실행해 주세요. (토큰을 쓰는 git 자격 증명도 돼요)", detail };
	if (/Permission denied \(publickey\)|Host key verification failed/i.test(out))
		return { reason: "SSH 키로 GitHub에 접속하지 못했어요.", fix: "`ssh -T git@github.com`으로 확인하고, 키가 없으면 `gh ssh-key add ~/.ssh/id_ed25519.pub`로 등록해 주세요.", detail };
	if (/Could not resolve host|Failed to connect|Connection (refused|timed out)|Network is unreachable|Operation timed out|timed out|SIGTERM/i.test(out))
		return { reason: "원격 저장소에 연결하지 못했어요 (네트워크).", fix: "인터넷 연결을 확인하고 잠시 뒤 다시 확인해 주세요.", detail };
	if (/does not appear to be a git repository|No such remote/i.test(out))
		return { reason: `원격 '${remote}'이 없어요.`, fix: `\`git remote add ${remote} https://github.com/ddotz/dotz.git\`로 원격을 등록해 주세요.`, detail };
	if (/couldn't find remote ref/i.test(out)) return { reason: "원격에 추적하는 브랜치가 없어요.", fix: "config.json의 self_update.branch를 확인해 주세요.", detail };
	return { reason: "원격 저장소를 받지 못했어요.", fix: "터미널에서 `git fetch`를 실행해 원인을 확인해 주세요.", detail };
}

function settings() {
	const raw: unknown = "self_update" in cfg ? (cfg as Record<string, unknown>).self_update : undefined;
	const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	return {
		auto_check: o.auto_check !== false,
		auto_apply: o.auto_apply !== false,
		remote: typeof o.remote === "string" && o.remote ? o.remote : "origin",
		branch: typeof o.branch === "string" && o.branch ? o.branch : "main",
		keep_local: typeof o.keep_local === "boolean" ? o.keep_local : undefined,
		signatures: o.signatures === "enforce" ? ("enforce" as const) : ("warn" as const),
	};
}
const sigMode = (o: Options): SigMode => o.signatures ?? settings().signatures;

const today = () => new Date().toISOString().slice(0, 10).replace(/-/g, "");
function record(logDir: string, text: string): void {
	try {
		mkdirSync(logDir, { recursive: true });
		appendFileSync(join(logDir, `update-${today()}.log`), `${new Date().toISOString()} ${scrub(text)}\n`);
	} catch (e) {
		log(`self-update: log write failed: ${e}`);
	}
}

function resolve(o: Options) {
	const s = settings();
	const watch = o.watch ?? (gatewayWatch && o.dir === REPO_DIR ? gatewayWatch : undefined);
	return { dir: o.dir, remote: o.remote ?? s.remote, branch: o.branch ?? s.branch, exec: o.exec ?? defaultExec, testCmd: o.testCmd, logDir: o.logDir ?? join(DATA_DIR, "logs"), watch };
}

type Stamp = Record<string, string>;
const readStamp = (dir: string): Stamp | undefined => {
	try {
		const kv: Stamp = {};
		for (const l of readFileSync(join(dir, ".dotz-install"), "utf8").split("\n")) {
			const i = l.indexOf("=");
			if (i > 0) kv[l.slice(0, i)] = l.slice(i + 1).trim();
		}
		return kv;
	} catch {
		return undefined;
	}
};
const stampText = (kv: Stamp) => `${Object.entries(kv).map(([k, v]) => `${k}=${v}`).join("\n")}\n`;
// A stamp from before the sha was recorded only has `source=github.com/OWNER/REPO@REF`: enough to check, with an unknown sha.
function tarballVersion(kv: Stamp): Tarball | undefined {
	let { kind: origin, repo, ref } = kv;
	if (!origin) {
		const m = /^github\.com\/([^/@\s]+\/[^/@\s]+)@(.+)$/.exec(kv.source ?? "");
		if (m) [origin, repo, ref] = ["github", m[1], m[2]];
	}
	const installed = kv.installed ?? "?";
	const sha = kv.sha ?? "";
	const release = parseRelease(kv.version ?? "")?.text;
	const commit: Commit = { sha, short: sha.slice(0, 7) || "?", date: installed, subject: "" };
	const common = { kind: "tarball" as const, commit, auth: kv.auth ?? "?", source: scrub(kv.source ?? "?"), installed, ...(release ? { release } : {}) };
	if (origin === "github" && repo && ref) return { ...common, origin, repo, ref };
	if (origin === "url" && kv.tarball) return { ...common, origin, repo: "", ref: "" };
	return undefined;
}

// The version on disk: the checked-out commit, or the install.sh stamp for a tarball install.
export async function version(o: Options): Promise<Version> {
	const { dir, exec } = resolve(o);
	if (!existsSync(join(dir, ".git"))) {
		const kv = readStamp(dir);
		if (!kv) return { kind: "unknown", detail: "git 저장소도 install.sh 설치본도 아니에요" };
		const release = parseRelease(kv.version ?? "")?.text;
		return tarballVersion(kv) ?? { kind: "install", source: scrub(kv.source ?? "?"), installed: kv.installed ?? "?", ...(release ? { release } : {}) };
	}
	const [c, b] = await Promise.all([exec(["git", "log", "-1", FORMAT], dir, 15_000), exec(["git", "rev-parse", "--abbrev-ref", "HEAD"], dir, 15_000)]);
	const commit = parseCommits(c.out)[0];
	if (c.code !== 0 || !commit) return { kind: "unknown", detail: lastLine(c.out) };
	const release = diskRelease(dir);
	return { kind: "git", commit, branch: b.code === 0 ? b.out.trim() : "?", ...(release ? { release } : {}) };
}

// Detached from the gateway's process group, so the service manager does not take it down with the gateway. Under systemd the whole
// unit cgroup is stopped when the gateway exits, so it runs in a transient unit of its own there.
function spawnDetached(cmd: string[]): void {
	const systemd = process.platform === "linux" && process.env.INVOCATION_ID && Bun.which("systemd-run");
	const p = Bun.spawn(systemd ? ["systemd-run", "--user", "--collect", "--quiet", ...cmd] : cmd, { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	p.unref();
}

// After an update is applied: <data>/update-pending.json for the next start to clear (updateBoot), and, when the running gateway
// applied it to its own code, the rollback watchdog started from a copy in the data dir (hub/update-watchdog.ts says why).
function markPending(o: Options, p: Pick<Pending, "kind" | "dir" | "from" | "to" | "prev" | "deps">, step: (phase: string, text: string) => void): void {
	const { watch, logDir } = resolve(o);
	const data = o.dataDir ?? DATA_DIR;
	const file = join(data, PENDING_FILE);
	const marker: Pending = { ...p, at: new Date().toISOString(), status: "pending", ...(watch ? { gatewayPid: watch.pid, port: watch.port } : {}) };
	try {
		mkdirSync(data, { recursive: true });
		writeAtomic(file, `${JSON.stringify(marker)}\n`);
		if (!watch) return record(logDir, "update: pending marker written, no watchdog (not the running gateway's own code)");
		if (!WATCHDOG_SRC) return record(logDir, "update: no watchdog source in the running version; no automatic rollback");
		const copy = join(data, "update-watchdog.ts");
		writeFileSync(copy, WATCHDOG_SRC);
		(watch.spawn ?? spawnDetached)([process.execPath, copy, file]);
		step("확인", "재시작한 게이트웨이가 3분 안에 정상으로 뜨지 않으면 이전 버전으로 자동으로 되돌려요");
	} catch (e) {
		record(logDir, `update: pending marker or watchdog failed: ${e}`);
	}
}

// The helpers hub/selfupdate-tarball.ts needs from this file (it cannot import them back: that would be an import cycle).
const tarballKit: Kit = { resolve, record, scrub, lastLine, readStamp, stampText, sigMode, markPending };

// Fetch the tracked branch and compare. Never changes the working tree.
export async function check(o: Options): Promise<CheckResult> {
	const { dir, remote, branch, exec, logDir } = resolve(o);
	const upstream = `${remote}/${branch}`;
	const v = await version(o);
	const base: CheckResult = { at: new Date().toISOString(), version: v, ok: false, upstream, incoming: [], incomingTotal: 0, ahead: [], dropped: [], dirty: [], blocked: [] };
	if (v.kind === "tarball") return checkTarball(o, v, base, tarballKit);
	if (v.kind !== "git") {
		const r = {
			...base,
			error: {
				reason: v.kind === "install" ? "install.sh 설치본의 출처를 알 수 없어서 새 버전을 확인할 수 없어요." : "업데이트할 수 있는 dotz 사본이 아니에요.",
				fix: "설치 스크립트를 다시 실행하면 최신으로 바뀌고, 그다음부터는 여기서 업데이트해요: `curl -fsSL https://raw.githubusercontent.com/ddotz/dotz/main/install.sh | sh` (비공개 저장소면 먼저 `gh auth login`)",
				detail: v.kind === "install" ? `source=${v.source} installed=${v.installed}` : v.detail,
			},
		};
		record(logDir, `check: not a git checkout (${r.error.detail})`);
		return r;
	}
	// Released versions only: the newest tag v<YYMMDD.N>[.<M>] of the remote, not the branch head. A new commit on main with no tag is not
	// an update; an install already at that version (or newer) stays put even when main moved ahead.
	const ls = await exec(["git", "ls-remote", "--tags", remote], dir, 60_000);
	if (ls.code !== 0) {
		const error = fetchError(ls.out, remote);
		record(logDir, `check: ls-remote --tags ${remote} failed: ${error.reason} (${error.detail})`);
		return { ...base, error };
	}
	const newest = releaseTags(ls.out)[0];
	if (!newest) {
		record(logDir, `check: ${remote} has no release tag; no update`);
		return { ...base, ok: true, upstream, summary: "업데이트 없음 (릴리스 없음)" };
	}
	const old = await rewriteState(exec, dir, remote, ls.out, `refs/tags/${newest.tag}`).catch(e => (record(logDir, `check: history rewrite marker unreadable: ${e}`), undefined));
	if (!old && v.release && compareReleases(v.release, newest.version) >= 0) {
		record(logDir, `check: 업데이트 없음 (${v.release} is at or past ${newest.tag}; main may be ahead)`);
		return { ...base, ok: true, available: newest.version, summary: `업데이트 없음 (${v.release})` };
	}
	const tagRef = `refs/dotz/tags/${newest.tag}`;
	const f = await exec(["git", "fetch", "--quiet", "--no-tags", remote, `+refs/heads/${branch}:refs/remotes/${upstream}`, `+refs/tags/${newest.tag}:${tagRef}`], dir, 90_000);
	if (f.code !== 0) {
		const error = fetchError(f.out, remote);
		record(logDir, `check: fetch ${upstream} and ${newest.tag} failed: ${error.reason} (${error.detail})`);
		return { ...base, error };
	}
	const [rev, inc, count, ahead, dirty] = await Promise.all([
		exec(["git", "rev-parse", "--verify", `${tagRef}^{commit}`], dir, 15_000),
		exec(["git", "log", FORMAT, "-n", String(LIST_MAX), `HEAD..${tagRef}`], dir, 15_000),
		exec(["git", "rev-list", "--count", `HEAD..${tagRef}`], dir, 15_000),
		exec(["git", "log", FORMAT, "-n", String(LIST_MAX), `${upstream}..HEAD`], dir, 15_000),
		exec(["git", "status", "--porcelain"], dir, 15_000),
	]);
	const r: CheckResult = {
		...base,
		ok: true,
		available: newest.version,
		summary: `${v.release ?? "설치본"} → ${newest.version}`,
		remoteHead: rev.code === 0 ? rev.out.trim() : newest.sha,
		incoming: parseCommits(inc.out),
		incomingTotal: Number(count.out.trim()) || 0,
		ahead: parseCommits(ahead.out),
		// exec trims its output, which takes the first line's leading blank (" M hub/x.ts" -> "M hub/x.ts"): put the two-column status back,
		// or the screen reads the path one letter short ("ub/x.ts").
		dirty: dirty.out.split("\n").filter(Boolean).map(l => (/^\S /.test(l) ? ` ${l}` : l)).slice(0, 40),
		...(old ? { ahead: old.local, incoming: [], incomingTotal: 0, rewrite: old.local.length ? { saved: await saveLocal(exec, dir, logDir, old.local, false).catch(e => (record(logDir, `check: save failed: ${e}`), undefined)) } : {} } : {}),
	};
	r.signature = signed(newest.tag, await verifyGitTag(exec, dir, tagRef, wantOf(dir, newest.tag, r.remoteHead ?? "", o.sshKeygen)), sigMode(o), t => record(logDir, t));
	if (v.branch !== branch) r.blocked.push(`지금 브랜치가 ${v.branch}이에요. ${branch}에서만 업데이트해요.`);
	if (r.remoteHead && (r.ahead.length || r.dirty.length)) {
		let why: string | undefined;
		if (r.ahead.length) {
			const split = old ? { dropped: [], rest: r.ahead } : await splitEquivalent(exec, dir, upstream);
			r.dropped = split.dropped;
			r.ahead = split.rest;
			if (split.rest.length) {
				const t = await openTrial(exec, dir, r.remoteHead, split.rest);
				if (t.ok) {
					r.dropped = [...r.dropped, ...t.emptied];
					r.ahead = t.kept;
					await t.close();
				} else why = t.reason;
			}
		}
		if (why || r.dirty.length) {
			const commits = why ? r.ahead : [];
			r.keep = { line: keepLine(commits, r.dirty.length, why), commits, dirty: r.dirty };
			r.keep.saved = await saveLocal(exec, dir, logDir, commits, r.dirty.length > 0).catch(e => (record(logDir, `check: save failed: ${e}`), undefined));
		}
	}
	record(logDir, `check: ${r.summary} (${newest.tag}, ${r.incomingTotal} commits, ${r.ahead.length} local-only, ${r.dropped.length} already upstream, ${r.dirty.length} dirty${r.keep ? ", needs keep" : ""})`);
	return r;
}

let jobSeq = 0;
let job: Job | undefined;

// `how.keep`: skip the trial rebase of local commits and save them aside at once (an older client's '보관하고 새 버전 받기'). `how.auto`:
// the daily auto-apply. Both, like a plain apply, never stop at local work: it is saved and the update goes on.
// A step that throws (a sync fs call, an injected or spawned exec) ends the job as failed: a job left 'running' would make every later apply return it.
export async function apply(o: Options, how: { keep?: boolean; auto?: boolean; retry?: boolean } = {}): Promise<Job> {
	if (job?.status === "running") return job;
	try {
		return await runApply(o, how);
	} catch (e) {
		const j = job;
		if (j?.status !== "running") throw e;
		const why = e instanceof Error ? ((e as { code?: unknown }).code ?? e.name) : typeof e;
		const text = `예기치 않은 오류로 업데이트를 멈췄어요 (${String(why).slice(0, 40)}). 다시 시도하면 처음부터 해요.`;
		Object.assign(j, { phase: "끝", message: text, status: "failed", endedAt: new Date().toISOString() });
		const { dir, exec, logDir } = resolve(o);
		const at = j.from && j.check?.version.kind === "git" ? (await exec(["git", "rev-parse", "HEAD"], dir, 15_000).catch(err => (record(logDir, `update #${j.id}: HEAD unreadable: ${lastLine(String(err))}`), undefined)))?.out.trim() : undefined;
		if (at && j.from && at !== j.from) j.halfway = { why: text, at: at.slice(0, 7), undo: undoLine(dir, j.from) };
		j.steps.push({ at: j.endedAt as string, text });
		record(resolve(o).logDir, `update #${j.id}: ${text} ${lastLine(String(e))}`);
		log(`self-update #${j.id}: failed: ${text}`);
		// the tarball staging dir, as the failure paths of applyTarball clean it; the job is settled already if this throws too
		if (j.check?.version.kind === "tarball") await rm(`${o.dir}.update`, { recursive: true, force: true }).catch(err => record(resolve(o).logDir, `update #${j.id}: staging cleanup failed: ${lastLine(String(err))}`));
		return j;
	}
}

async function runApply(o: Options, how: { keep?: boolean; auto?: boolean; retry?: boolean }): Promise<Job> {
	const { dir, remote, branch, exec, testCmd, logDir } = resolve(o);
	const upstream = `${remote}/${branch}`;
	const j: Job = { id: ++jobSeq, startedAt: new Date().toISOString(), status: "running", phase: "확인", message: "새 버전을 확인하고 있어요", steps: [] };
	job = j;
	const step = (phase: string, text: string) => {
		j.phase = phase;
		j.message = text;
		j.steps.push({ at: new Date().toISOString(), text });
		record(logDir, `update #${j.id}: ${text}`);
	};
	const end = (status: Job["status"], text: string) => {
		step(status === "updated" ? "완료" : status === "running" ? j.phase : "끝", text);
		j.status = status;
		j.endedAt = new Date().toISOString();
		if (status === "updated" || status === "current") resolvedFn?.();
		log(`self-update #${j.id}: ${status}: ${text}`);
		return j;
	};
	step("확인", `업데이트 시작 (${upstream})`);
	const c = await check(o);
	j.check = c;
	const v = c.version;
	if (!c.ok || (v.kind !== "git" && v.kind !== "tarball")) return end("failed", `확인 실패: ${c.error?.reason ?? "?"}`);
	const from = v.commit.sha;
	j.from = from;
	if (c.signature && c.signature.status !== "verified") {
		signalSignature(o, c);
		if (c.signature.mode === "enforce") return end("refused", signatureText(c.signature));
	}
	if (v.kind === "tarball") {
		if (!updateAvailable(c) || !c.remoteHead) return end("current", `이미 최신이에요 (${v.commit.short}).`);
		return applyTarball(o, c, v, j, step, end, tarballKit);
	}
	if (c.blocked.length) return end("refused", `업데이트하지 않았어요. ${c.blocked.join(" ")}`);
	if (!updateAvailable(c) || !c.remoteHead) return end("current", `이미 최신이에요 (${v.commit.short}).`);
	const to = (j.to = c.remoteHead);
	if (!how.retry && readState().autoFailed === to) return end("failed", `같은 커밋(${to.slice(0, 7)})은 이미 확인을 통과하지 못해서 다시 해 보지 않았어요. 쓰던 버전 그대로예요. 새 커밋이 오거나 다시 해 달라고 하시면 다시 해요.`);

	const runTests = async (cwd: string, where: string) => {
		const gate = gateIn(cwd, testCmd);
		step("테스트", `${gate.cmd.join(" ")} 실행 중${where}`);
		const t = await exec(gate.cmd, cwd, gate.ms);
		const summary = testSummary(t.out);
		if (summary) record(logDir, `update #${j.id}: tests${where}: ${summary}`);
		if (t.code === 0) return { ok: true as const, why: "" };
		const blocks = failureBlocks(t.out);
		if (blocks) record(logDir, `update #${j.id}: failed tests\n${blocks}`);
		record(logDir, `update #${j.id}: test output (tail, exit ${t.code})\n${t.out.split("\n").slice(-40).join("\n")}`);
		const names = failedTestNames(t.out);
		return { ok: false as const, why: testFailure(t.code, names) };
	};

	// Local work: commits upstream already has are skipped; the rest is re-applied on the new version in a temporary worktree with the
	// same checks (bun install, tests) and only a clean, green result moves the live checkout. Anything else is saved first and moved
	// aside: a local edit never stops a shipped update (owner 2026-10-29: "개별 사용자가 로컬에서 수정해서 사용하는거때문에 내가 배포한
	// 업뎃이 실패하면 안됨"). Uncommitted changes come back on top below as a local patch; the rest is carried to the custom layer.
	if (c.rewrite && c.ahead.length && !c.rewrite.saved?.branch) return end("failed", "내 수정을 보관하지 못해서 아무것도 바꾸지 않았어요.");
	let target = to, hard = false, failed: string | undefined, saved: Saved | undefined, note = c.rewrite ? rewriteNote(c.rewrite.saved?.branch) : "";
	if (note) j.note = note.trim();
	let lost: Commit[] = [];
	if (c.dropped.length) step("확인", `이미 새 버전에 있는 로컬 커밋 ${c.dropped.length}개는 건너뛰어요: ${c.dropped.slice(0, 3).map(d => d.subject.slice(0, 40)).join(" / ")}`);
	if (c.ahead.length) {
		if (how.keep) lost = c.ahead;
		else {
			step("얹기", `로컬 커밋 ${c.ahead.length}개를 임시 작업 폴더에서 새 버전 위에 얹어 봐요`);
			const t = await openTrial(exec, dir, to, c.ahead);
			if (!t.ok) failed = t.reason;
			else {
				try {
					const deps = existsSync(join(t.wt, "package.json")) ? await exec(["bun", "install"], t.wt, 10 * 60_000) : { code: 0, out: "" };
					if (deps.code !== 0) failed = `bun install 실패: ${lastLine(deps.out)}`;
					else {
						const r = await runTests(t.wt, " (임시 작업 폴더)");
						if (r.ok) target = t.sha;
						else failed = r.why;
					}
				} finally {
					await t.close();
				}
			}
			if (failed) lost = c.ahead;
		}
	}
	if (lost.length || c.dirty.length) {
		try {
			saved = await saveLocal(exec, dir, logDir, lost, c.dirty.length > 0);
		} catch (e) {
			return end("failed", `내 수정을 보관하지 못해서 아무것도 바꾸지 않았어요: ${lastLine(String(e))}`);
		}
		step("보관", `내 수정을 보관했어요: ${[saved.branch, saved.patch, saved.dirtyPatch].filter(Boolean).join(", ")}`);
		if (failed) step("보관", `로컬 커밋 ${lost.length}개는 새 버전 위에 얹을 수 없어서 보관만 해요 — ${failed}`);
		hard = true;
		note += ` ${savedNote(saved, upstream)}`;
		j.note = note.trim();
		if (lost.length) {
			try {
				const s = await writeSavedSummary(exec, dir, o.dataDir ?? DATA_DIR, lost, saved);
				step("보관", `보관한 커밋 요약을 적었어요: ${s.file}`);
				localSavedFn?.(s);
			} catch (e) {
				record(logDir, `update #${j.id}: summary failed: ${e}`);
			}
		}
	}

	const rebased = target !== to;
	// A release can sit behind a local main head (main moved past the tag): the install moves to the release itself.
	const ff = (await exec(["git", "merge-base", "--is-ancestor", from, to], dir, 15_000)).code === 0;
	const verArrow = c.available ? `${v.release ?? "설치본"} → ${c.available} ` : "";
	step("병합", rebased ? `${verArrow}${v.commit.short} → ${target.slice(0, 7)} 새 버전 위에 얹은 로컬 커밋 ${c.ahead.length}개와 함께 옮겨요` : `${verArrow}${v.commit.short} → ${to.slice(0, 7)} ${hard || c.dropped.length || !ff ? "새 버전으로 옮겨요" : "fast-forward"} (${c.incomingTotal}개 커밋)`);
	const m = rebased || hard || c.dropped.length || !ff ? await exec(["git", "reset", hard ? "--hard" : "--keep", target], dir, 60_000) : await exec(["git", "merge", "--ff-only", to], dir, 60_000);
	if (m.code !== 0) return end("failed", `새 버전으로 합칠 수 없어요: ${lastLine(m.out)}`);

	const back = async (why: string, deps: boolean) => {
		saveState({ ...readState(), autoFailed: to });
		step("되돌리기", `${why} → ${v.commit.short}로 되돌려요`);
		// --keep moves HEAD and the files the merge changed only; it refuses rather than overwrite anything else.
		const r = await exec(["git", "reset", hard ? "--hard" : "--keep", from], dir, 60_000);
		if (r.code === 0 && hard && saved?.dirtyPatch) await exec(["git", "apply", saved.dirtyPatch], dir, 60_000);
		if (r.code !== 0) return ((j.halfway = { why, at: target.slice(0, 7), undo: undoLine(dir, from) }), end("failed", `${why}. 되돌리기도 실패했어요(지금 ${to.slice(0, 7)}): ${lastLine(r.out)} — 터미널에서 \`${undoLine(dir, from)}\`로 되돌려 주세요.`));
		if (deps) {
			const i = await exec(["bun", "install"], dir, 10 * 60_000);
			if (i.code !== 0) step("되돌리기", `이전 의존성 bun install 실패: ${lastLine(i.out)}`);
		}
		return end("failed", `${why}. 쓰던 버전 그대로예요.`);
	};

	const changed = await exec(["git", "diff", "--name-only", from, target], dir, 15_000);
	const deps = changed.out.split("\n").some(f => LOCK_FILES.includes(f.trim()));
	if (deps) {
		step("의존성", "package.json/lockfile이 바뀌어 bun install을 실행해요");
		const i = await exec(["bun", "install"], dir, 10 * 60_000);
		if (i.code !== 0) return back(`bun install 실패: ${lastLine(i.out)}`, true);
	}

	if (!rebased) {
		const t = await runTests(dir, "");
		if (!t.ok) return back(t.why, deps);
	}
	// The uncommitted changes go back on top as a local patch when they still apply and the tests still pass with them; otherwise the
	// new version stays clean and the patch stays in the backup for the carry-over (docs/customization.md, Surviving updates).
	if (hard && saved?.dirtyPatch && c.dirty.length) {
		const patch = saved.dirtyPatch;
		if ((await exec(["git", "apply", "--check", patch], dir, 60_000)).code !== 0) {
			const inside = (await exec(["git", "apply", "-R", "--check", patch], dir, 60_000)).code === 0;
			note += inside ? " 로컬 수정은 이미 새 버전에 들어 있어요." : ` 로컬 수정은 새 버전과 겹쳐서 다시 얹지 않고 보관만 했어요(${patch}).`;
			step("로컬 수정", inside ? "로컬 수정은 이미 새 버전에 들어 있어요" : "로컬 수정이 새 버전과 겹쳐서 보관만 해요");
		} else {
			const a = await exec(["git", "apply", patch], dir, 60_000);
			if (a.code !== 0) note += ` 로컬 수정을 다시 얹지 못해서 보관만 했어요(${patch}).`;
			else {
				step("로컬 수정", "보관한 로컬 수정을 새 버전 위에 다시 얹었어요");
				const t = await runTests(dir, " (로컬 수정 포함)");
				if (t.ok) {
					note += " 로컬 수정은 새 버전 위에 다시 얹었어요.";
				} else {
					await exec(["git", "apply", "-R", patch], dir, 60_000);
					note += ` 로컬 수정을 얹으면 ${t.why}여서 빼고 보관만 했어요(${patch}).`;
				}
			}
		}
		j.note = note.trim();
	}
	markPending(o, { kind: "git", dir, from, to: target, deps }, step);
	const extra = `${rebased ? ` 로컬 커밋 ${c.ahead.length}개는 새 버전 위에 얹었어요.` : ""}${c.dropped.length ? ` 이미 새 버전에 있는 로컬 커밋 ${c.dropped.length}개는 건너뛰었어요.` : ""}${note}`;
	const arrow = c.available ? `${v.release ?? "설치본"} → ${c.available} (${v.commit.short} → ${target.slice(0, 7)})` : `${v.commit.short} → ${target.slice(0, 7)}`;
	return end("updated", `${arrow} 받았어요. 재시작하면 적용돼요.${extra}`);
}

// The commit of the checkout this gateway runs from.
export const diskCommit = (): Promise<string | undefined> => version({ dir: REPO_DIR }).then(v => ("commit" in v ? v.commit.sha : undefined));

// apply with the check it made saved as the last one (what the settings page and the update bar read).
export async function applyAndSave(o: Options = { dir: REPO_DIR }): Promise<Job> {
	const j = await apply(o);
	if (j.status === "updated" || j.check) saveState({ ...readState(), lastCheck: j.status === "updated" ? undefined : j.check });
	return j;
}

type State = { lastCheck?: CheckResult; notified?: string; autoFailed?: string; autoRefused?: string; signatureNotified?: string; night?: string };
const readState = (): State => {
	try {
		return existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {};
	} catch {
		return {};
	}
};
const saveState = (s: State) => writeAtomic(STATE_FILE, `${JSON.stringify(s)}\n`);

// The stored check only counts while the disk is still the version it was made on: after an update it describes the old install.
const sameInstall = (a: Version, b: Version) => ("commit" in a && "commit" in b && a.commit.sha && b.commit.sha ? a.commit.sha === b.commit.sha : a.kind === b.kind && ("release" in a ? a.release : "") === ("release" in b ? b.release : ""));

// The version this process runs (captured at start), so a pulled-but-not-restarted update shows as such.
let running: Version | undefined;
// The commit this gateway started from (read once at start, so an update applied since does not move it): hub/done-live.ts.
export const bootCommit = (): string | undefined => (running && "commit" in running ? running.commit.sha : undefined);
let notifyFn: ((text: string, count: number) => void) | undefined;
let resolvedFn: (() => void) | undefined;
// Called when a check finds the checkout current or an update was applied: the "new version" notice is no longer true.
export const onUpdateResolved = (fn: () => void) => void (resolvedFn = fn);
// Called once after local commits were saved and moved aside: the summary file, its text and the orchestrator turn text (main.ts asks the orchestrator to re-create the personal parts).
let localSavedFn: ((s: { file: string; text: string; turn: string }) => void) | undefined;
export const onLocalSaved = (fn: (s: { file: string; text: string; turn: string }) => void) => void (localSavedFn = fn);
const settled = (c: CheckResult) => {
	if (c.ok && !updateAvailable(c)) resolvedFn?.();
};

// What auto_apply needs from main.ts: a worklog post, an alert, and the idle restart gate (never launchctl).
export type AutoHooks = { worklog: (text: string) => void; alert: (text: string, cardIds?: string[]) => void; restartIdle: () => string };
let autoHooks: AutoHooks | undefined;

// One owner alert per release tag that could not be verified (warn applies anyway, enforce refuses); self-update.json remembers the tag.
function signalSignature(o: Options, c: CheckResult, hooks: Pick<AutoHooks, "alert"> | undefined = autoHooks): void {
	const s = c.signature;
	const send = o.alert ?? hooks?.alert ?? (notifyFn && ((t: string) => notifyFn?.(t, 0)));
	if (!s || s.status === "verified" || !send || readState().signatureNotified === s.tag) return;
	send(signatureText(s));
	saveState({ ...readState(), signatureNotified: s.tag });
}

// auto_apply: runs only when upstream has something new, the checkout is clean and nothing is ahead of origin (check() lists
// both as `blocked`). A failed apply is not retried for the same upstream commit; a refusal is re-evaluated daily but alerted once.
async function autoApply(o: Options, c: CheckResult, s: State, hooks: AutoHooks): Promise<void> {
	const remoteHead = c.remoteHead as string;
	const { logDir } = resolve(o);
	const short = remoteHead.slice(0, 7);
	const rel = c.available && "release" in c.version && c.version.release ? `${c.version.release} → ${c.available}` : c.available ?? short;
	if (s.autoFailed === remoteHead) return;
	if (c.blocked.length) {
		record(logDir, `auto-apply: refused ${rel} (${short}): ${c.blocked.join(" ")}`);
		if (s.autoRefused === remoteHead) return;
		s.autoRefused = remoteHead;
		hooks.alert(autoAlert({ failed: false, rel: c.available ? rel : "", why: c.blocked.join(" "), commits: c.incomingTotal, latest: c.incoming[0]?.subject ?? "" }), [SELF_UPDATE_CARD_ID]);
		return;
	}
	record(logDir, `auto-apply: applying ${rel} (${short})`);
	const j = await apply(o, { auto: true });
	if (j.status === "running") return;
	if (j.status === "updated") {
		delete s.autoRefused;
		delete s.autoFailed;
		hooks.worklog(`${SELF_UPDATE_LEAD} (${rel}, ${c.rewrite ? "저장소 기록 정리" : `커밋 ${c.incomingTotal}개`}, 테스트 통과).${j.note ? ` ${j.note}` : ""} 하던 일이 모두 끝나면 다시 시작해요.${c.available ? ` 릴리스 노트: https://github.com/ddotz/dotz/releases/tag/v${c.available}` : ""}`);
		hooks.restartIdle();
		return;
	}
	if (j.status === "failed") s.autoFailed = remoteHead;
	if (j.status === "refused") s.autoRefused = remoteHead;
	if (j.status === "current" || (j.status === "refused" && j.check?.signature?.status !== "verified" && j.check?.signature)) return; // the signature alert already told the owner
	hooks.alert(autoAlert({ failed: j.status === "failed", rel: c.available ? rel : "", why: j.halfway?.why ?? j.message, commits: c.incomingTotal, latest: c.incoming[0]?.subject ?? "", halfway: j.halfway }), [SELF_UPDATE_CARD_ID]);
}

// `install`: false outside the nightly slot (schedule): a new release is announced like auto_apply off, and installed at the slot.
export async function autoCheck(o: Options, hooks: AutoHooks | undefined = autoHooks, install = true): Promise<CheckResult> {
	const c = await check(o);
	signalSignature(o, c, hooks);
	const s = readState();
	s.lastCheck = c;
	settled(c);
	if (settings().auto_apply && hooks && install && updateAvailable(c) && c.remoteHead) await autoApply(o, c, s, hooks);
	else if (updateAvailable(c) && c.remoteHead && s.notified !== c.remoteHead) {
		s.notified = c.remoteHead;
		const rel = c.available && "release" in c.version && c.version.release ? `${c.version.release} → ${c.available}` : c.available ?? "";
		const text = `새 버전이 있어요: ${rel ? `${rel} ` : ""}커밋 ${c.incomingTotal}개 (${c.incoming[0]?.subject.slice(0, 60) ?? ""}). 설정 → 업데이트에서 적용해요.${c.available ? ` 릴리스 노트: https://github.com/ddotz/dotz/releases/tag/v${c.available}` : ""}${c.keep ? ` ${c.keep.line}` : ""}`;
		record(resolve(o).logDir, `auto-check: notified ${c.remoteHead.slice(0, 7)}${settings().auto_apply ? " (auto-apply waits for the nightly slot)" : ""}`);
		notifyFn?.(text, c.incomingTotal);
	}
	saveState(s);
	return c;
}

// One timer, rearmed after each check finishes (a slow fetch never overlaps the next one).
let autoTimer: Timer | undefined;
function schedule(o: Options): void {
	clearTimeout(autoTimer);
	autoTimer = undefined;
	if (!settings().auto_check) return;
	autoTimer = setTimeout(async () => {
		const up: unknown = "omp_update" in cfg ? (cfg as Record<string, unknown>).omp_update : undefined;
		const at = up && typeof up === "object" && "at" in up && typeof up.at === "string" ? up.at : DEFAULTS.update_at;
		const night = nightSlot(at, new Date(Date.now())), due = night !== undefined && readState().night !== night;
		const c = await autoCheck(o, autoHooks, due).catch(e => void log(`self-update auto-check failed: ${e}`));
		if (due && c?.ok) saveState({ ...readState(), night }); // one install per night: a release found later waits for the next slot
		schedule(o);
	}, CHECK_EVERY_MS);
	trackTimer("self update check", autoTimer);
}

// The gateway's start (main.ts, once it listens): a pending update of this code is marked healthy (the marker deleted) after a quiet
// settle while /api/health answers, which ends its watchdog; a rollback the watchdog did is told once through alert, and its version is
// not auto-applied again (autoFailed). Never a second rollback: the watchdog only acts on status "pending".
export const SETTLE_MS = 45_000;
const readPending = (file: string): Pending | undefined => {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as Pending;
	} catch {
		return undefined;
	}
};
export function updateBoot(hooks: { alert: (text: string) => void }, o: { dir?: string; dataDir?: string; settleMs?: number; health?: () => Promise<boolean> } = {}): void {
	const dir = o.dir ?? REPO_DIR;
	installGitHooks(dir);
	const data = o.dataDir ?? DATA_DIR;
	const file = join(data, PENDING_FILE);
	const logDir = join(data, "logs");
	const m = readPending(file);
	if (!m || m.dir !== dir) return;
	if (m.status === "rolled-back" || m.status === "rollback-failed") {
		const text = m.message ?? rolledBackText(m.to, m.from);
		record(logDir, `boot: ${text}`);
		hooks.alert(text);
		const s = readState();
		s.autoFailed = m.to;
		saveState(s);
		rmSync(file, { force: true });
		return;
	}
	if (m.status !== "pending") return;
	const health = o.health ?? (() => fetch(`http://127.0.0.1:${PORT}/api/health`, { headers: { "x-dotz-token": HUB_TOKEN }, signal: AbortSignal.timeout(5000) }).then(r => r.status === 200, () => false));
	trackTimer("update settle", setTimeout(async () => {
		if (!(await health())) return record(logDir, `boot: ${m.to.slice(0, 7)} does not answer /api/health after the settle; leaving it pending`);
		const now = readPending(file);
		if (!now || now.to !== m.to || now.at !== m.at || now.status !== "pending") return;
		rmSync(file, { force: true });
		record(logDir, `boot: update ${m.from.slice(0, 7)} -> ${m.to.slice(0, 7)} is healthy`);
	}, o.settleMs ?? SETTLE_MS));
}

export async function startSelfUpdate(notify: (text: string, count: number) => void, o: Options = { dir: REPO_DIR }, auto?: AutoHooks): Promise<void> {
	notifyFn = notify;
	gatewayWatch = { pid: process.pid, port: PORT };
	autoHooks = auto;
	running = await version(o).catch(() => undefined);
	schedule(o);
}

function setSettings(values: { auto_check?: unknown; auto_apply?: unknown }, o: Options = { dir: REPO_DIR }): ReturnType<typeof settings> {
	const next: Record<string, unknown> = {};
	if (typeof values.auto_check === "boolean") next.auto_check = values.auto_check;
	if (typeof values.auto_apply === "boolean") next.auto_apply = values.auto_apply;
	const disk = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
	disk.self_update = { ...disk.self_update, ...next };
	delete disk.self_update.at;
	writeAtomic(CONFIG_FILE, `${JSON.stringify(disk, null, 2)}\n`);
	(cfg as Record<string, unknown>).self_update = { ...((cfg as Record<string, unknown>).self_update as object), ...next };
	schedule(o);
	return settings();
}

// `now`: the top update bar's tap (hub/update-now.ts): download, test and apply at the idle restart in one go.
type RouteDeps = { boot: string; busy: () => string[]; restartIdle: () => string; restartNow: () => string; options?: Options; now?: { start: () => { phase: string }; flow: () => unknown } };

// /api/update*: settings → 업데이트. Same tailnet auth as every other /api route (checked by main.ts).
export async function updateRoute(req: Request, url: URL, deps: RouteDeps): Promise<Response | undefined> {
	if (url.pathname !== "/api/update" && !url.pathname.startsWith("/api/update/")) return undefined;
	const o = deps.options ?? { dir: REPO_DIR };
	const p = url.pathname;
	if (req.method === "GET" && p === "/api/update") {
		const disk = await version(o);
		running ??= disk;
		const last = readState().lastCheck;
		return json({ boot: deps.boot, running, disk, lastCheck: last && sameInstall(last.version, disk) ? last : null, job: job ?? null, flow: deps.now?.flow() ?? null, busy: deps.busy(), settings: settings() });
	}
	if (req.method === "POST" && p === "/api/update/check") {
		const c = await check(o);
		saveState({ ...readState(), lastCheck: c });
		settled(c);
		return json(c);
	}
	if (req.method === "POST" && p === "/api/update/now" && deps.now) {
		const f = deps.now.flow() as { phase?: string } | undefined;
		const active = f && ["download", "waiting", "restarting"].includes(f.phase ?? "");
		if (job?.status === "running" && !active) return json({ error: "업데이트가 이미 진행 중이에요", job }, 409);
		return json({ flow: deps.now.start() }, 202);
	}
	if (req.method === "POST" && p === "/api/update/restart") {
		if (job?.status === "running") return json({ error: "업데이트가 아직 진행 중이에요" }, 409);
		const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
		const now = b.when === "now";
		record(join(DATA_DIR, "logs"), `restart requested (${now ? "now" : "when idle"}; busy: ${deps.busy().join(", ") || "none"})`);
		return json({ ok: true, output: now ? deps.restartNow() : deps.restartIdle() });
	}
	if (req.method === "PUT" && p === "/api/update/settings") {
		try {
			return json({ ok: true, settings: setSettings((await req.json().catch(() => ({}))) as Record<string, unknown>, o) });
		} catch (e) {
			return json({ error: (e as Error).message }, 400);
		}
	}
	return json({ error: "unknown update route" }, 404);
}

if (import.meta.main) {
	// bun hub/selfupdate.ts --check|--apply [--dir PATH] [--test-cmd SHELL]: the same flow from a terminal (prints JSON).
	const i = process.argv.indexOf("--dir");
	const t = process.argv.indexOf("--test-cmd");
	const o: Options = { dir: i > 0 ? process.argv[i + 1] : REPO_DIR, ...(t > 0 ? { testCmd: ["sh", "-c", process.argv[t + 1]] } : {}) };
	if (process.argv.includes("--apply")) console.log(JSON.stringify(await apply(o, { keep: process.argv.includes("--keep"), retry: true }), null, 2));
	else if (process.argv.includes("--check")) {
		const c = await check(o);
		// The first line is the owner-facing check line; the JSON below keeps every field for scripts.
		if (c.summary) console.log(c.summary);
		console.log(JSON.stringify(c, null, 2));
	} else console.log("usage: bun hub/selfupdate.ts --check|--apply [--keep] [--dir PATH] [--test-cmd SHELL]");
}
