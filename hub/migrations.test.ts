import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOnboard, type Gateway } from "../features/comments/bin/onboard.ts";
import { createApp } from "./app-off.ts";
import { createEngine } from "./comments/engine.ts";
import type { CommentAdapter } from "./comments/contract.ts";
import { cfg } from "./config.ts";
import { msg } from "./i18n.ts";
import { LEGACY_ID, legacyAnswer, type LegacyComments, MIGRATIONS, MIGRATIONS_FILE, RULES_INBOX_ID, runMigrations, SNS_COMMENTS_ID, type Migration } from "./migrations.ts";

// Temp data dirs only; the token values are placeholders that must never reach a notice, a reply or a log line.
const VALUE = "placeholder-refresh-token-value";
const KEPT = { dotz: process.env.DOTZ_DIR, legacy: process.env.DOTZ_LEGACY_SECRETS };
let root: string;
let dir: string;
let old: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "dz-migrations-"));
	dir = join(root, "now");
	old = join(root, "earlier", "secrets");
	mkdirSync(dir, { recursive: true });
	process.env.DOTZ_DIR = dir;
	process.env.DOTZ_LEGACY_SECRETS = "";
});
afterEach(() => {
	for (const [k, v] of [["DOTZ_DIR", KEPT.dotz], ["DOTZ_LEGACY_SECRETS", KEPT.legacy]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
	rmSync(root, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, text);
};
const site = (key: string, label: string) => ({ key, kind: "website", label, watch: ["*"], autoDraft: false, site: { read: { kind: "rss", url: "http://x.test/feed" }, post: { kind: "webhook", url: "http://x.test/post" } } });
const putSites = (at: string, sources: object[]) => put(join(at, "custom", "comments", "config.json"), JSON.stringify({ enabled: true, sources: Object.fromEntries(sources.map((s: any) => [s.key, s])) }));
const readApps = (at: string) => JSON.parse(readFileSync(join(at, "custom", "apps.json"), "utf8"));
const spy = () => {
	const asks: string[] = [], notes: string[] = [], logs: string[] = [];
	return { asks, notes, logs, deps: (migrations?: Migration[]) => ({ dataDir: dir, ask: (t: string) => void asks.push(t), notify: (t: string) => void notes.push(t), log: (s: string) => void logs.push(s), ...(migrations ? { migrations } : {}) }) };
};
const putLegacy = () => {
	put(join(old, "youtube-oauth.json"), JSON.stringify({ refresh_token: VALUE }));
	put(join(old, "instagram.json"), JSON.stringify({ access_token: VALUE }));
	process.env.DOTZ_LEGACY_SECRETS = old;
};

describe("runner", () => {
	test("a migration runs once, the state file records it, one log line each", async () => {
		const s = spy();
		let runs = 0;
		const m: Migration = { id: "one", label: "하나", run: () => (runs++, "하나를 했어요") };
		await runMigrations(s.deps([m]));
		await runMigrations(s.deps([m]));
		expect(runs).toBe(1);
		expect(JSON.parse(readFileSync(join(dir, MIGRATIONS_FILE), "utf8")).done.one.note).toBe("하나를 했어요");
		expect(s.logs).toEqual(["migration one: 하나를 했어요"]);
	});

	test("a failure leaves a Korean notice, is not marked done, and is retried at the next start", async () => {
		const s = spy();
		let fail = true;
		const m: Migration = { id: "flaky", label: "불안정한 설정", run: () => { if (fail) throw new Error("디스크가 가득 찼어요"); return "마쳤어요"; } };
		const first = await runMigrations(s.deps([m]));
		expect(first.failed).toEqual(["flaky"]);
		expect(s.notes).toHaveLength(1);
		expect(s.notes[0]).toContain("불안정한 설정");
		expect(s.notes[0]).toContain("디스크가 가득 찼어요");
		fail = false;
		const second = await runMigrations(s.deps([m]));
		expect(second.ran).toEqual(["마쳤어요"]);
		expect((await runMigrations(s.deps([m]))).ran).toEqual([]);
	});

	test("the update-done notice lists the migrations that changed something in one line, and stays quiet when none did", async () => {
		const s = spy();
		const a: Migration = { id: "a", label: "가", run: () => "가를 했어요" };
		const b: Migration = { id: "b", label: "나", run: () => undefined };
		const c: Migration = { id: "c", label: "다", run: () => "다를 했어요" };
		await runMigrations(s.deps([a, b, c]));
		expect(s.notes).toEqual(["업데이트 뒤 필요한 설정을 자동으로 마쳤어요: 가를 했어요, 다를 했어요"]);
		const quiet = spy();
		rmSync(join(dir, MIGRATIONS_FILE));
		await runMigrations(quiet.deps([b]));
		expect(quiet.notes).toEqual([]);
	});
});

describe("site comment apps", () => {
	test("creates the missing instance for each website source, leaves existing ones alone, and is idempotent", async () => {
		putSites(dir, [site("site-mapia", "맵이 블로그"), site("site-shop", "가게"), { ...site("yt", "유튜브"), kind: "youtube" }]);
		createApp(dir, { app: "site", id: "site-shop", label: "내가 바꾼 이름", filter: { source: "shop" } });
		const s = spy();
		const r = await runMigrations(s.deps(MIGRATIONS.filter(m => m.id === "site-comment-apps")));
		expect(r.ran).toEqual(["웹사이트 댓글 앱 1개 만듦 (mapia)"]);
		const apps = readApps(dir);
		expect(Object.keys(apps).sort()).toEqual(["site-mapia", "site-shop"]);
		expect(apps["site-shop"].label).toBe("내가 바꾼 이름");
		const before = readFileSync(join(dir, "custom", "apps.json"), "utf8");
		rmSync(join(dir, MIGRATIONS_FILE));
		const again = await runMigrations(s.deps(MIGRATIONS.filter(m => m.id === "site-comment-apps")));
		expect(again.ran).toEqual([]);
		expect(readFileSync(join(dir, "custom", "apps.json"), "utf8")).toBe(before);
	});

	test("the result equals what onboard.ts on --app site --name X makes", async () => {
		const other = join(root, "onboarded");
		mkdirSync(other, { recursive: true });
		process.env.DOTZ_DIR = other;
		const adapter: CommentAdapter = { kind: "website", list: async () => ({ comments: [] }), reply: async () => ({ ok: false, reason: "x" }), ownReplies: async () => [] };
		const engine = createEngine({ dir: join(other, "custom", "comments"), now: () => 1000, collector: "m", adapters: { website: adapter } });
		const gateway: Gateway = { watches: async () => [], add: async () => undefined, pause: async () => undefined, app: async b => void createApp(other, b) };
		const r = await runOnboard(["on", "--app", "site", "--name", "mapia", "--label", "맵이 블로그", "--read-kind", "rss", "--read", "http://x.test/feed", "--post-kind", "webhook", "--post", "http://x.test/post"], { engine, gateway });
		expect(r.code).toBe(0);
		process.env.DOTZ_DIR = dir;
		putSites(dir, [JSON.parse(readFileSync(join(other, "custom", "comments", "config.json"), "utf8")).sources["site-mapia"]]);
		await runMigrations(spy().deps(MIGRATIONS.filter(m => m.id === "site-comment-apps")));
		expect(readApps(dir)).toEqual(readApps(other));
	});

	test("with no website source nothing is written", async () => {
		const r = await runMigrations(spy().deps(MIGRATIONS.filter(m => m.id === "site-comment-apps")));
		expect(r.ran).toEqual([]);
		expect(existsSync(join(dir, "custom", "apps.json"))).toBe(false);
	});
});

describe("legacy YouTube/Instagram tokens", () => {
	const legacyOnly = MIGRATIONS.filter(m => m.id === LEGACY_ID);
	const secret = (name: string) => join(dir, "secrets", name);

	test("asks once with what it found as a card in the owner's language, copies nothing before the yes", async () => {
		putLegacy();
		const s = spy();
		const was = cfg.identity;
		cfg.identity = { ...was!, language: "ko" };
		try {
			await runMigrations(s.deps(legacyOnly));
		} finally {
			cfg.identity = was;
		}
		expect(s.asks).toHaveLength(1);
		expect(s.asks[0]).toContain("[ask] 예전 유튜브·인스타 연결을 찾았어요.");
		expect(s.asks[0]).toContain("결정: 예전 유튜브·인스타 연결 · 가져올까요?");
		expect(s.asks[0]).toContain("찾은 연결: 유튜브, 인스타그램");
		expect(s.asks[0]).toContain("1) 가져오기");
		expect(s.asks[0]).toContain("2) 안 가져오기");
		expect(s.asks[0]).not.toContain(VALUE);
		expect(existsSync(secret("youtube-oauth.json"))).toBe(false);
		await runMigrations(s.deps(legacyOnly));
		expect(s.asks).toHaveLength(1);
	});

	test("yes imports both files with 0600 and never prints a value; a second answer is ignored", async () => {
		putLegacy();
		await runMigrations(spy().deps(legacyOnly));
		const reply = legacyAnswer(dir, "1) 가져오기");
		expect(reply).toContain("youtube-oauth.json");
		expect(reply).not.toContain(VALUE);
		for (const f of ["youtube-oauth.json", "instagram.json"]) {
			expect(statSync(secret(f)).mode & 0o777).toBe(0o600);
			expect(readFileSync(secret(f), "utf8")).toContain(VALUE);
		}
		expect(legacyAnswer(dir, "1) 가져오기")).toBeUndefined();
	});

	test("no records the refusal and copies nothing; it is not asked again", async () => {
		putLegacy();
		const s = spy();
		await runMigrations(s.deps(legacyOnly));
		expect(legacyAnswer(dir, "2) 안 가져오기")).toContain("가져오지 않아요");
		expect(existsSync(secret("youtube-oauth.json"))).toBe(false);
		expect(existsSync(join(dir, "custom", "sns", "legacy-import.json"))).toBe(true);
		rmSync(join(dir, MIGRATIONS_FILE));
		await runMigrations(s.deps(legacyOnly));
		expect(s.asks).toHaveLength(1);
	});

	test("the English labels answer it too: Bring it over imports, Do not bring it over records the refusal", async () => {
		putLegacy();
		await runMigrations(spy().deps(legacyOnly));
		expect(legacyAnswer(dir, "2) Do not bring it over")).toBeDefined();
		expect(existsSync(secret("youtube-oauth.json"))).toBe(false);
		expect(existsSync(join(dir, "custom", "sns", "legacy-import.json"))).toBe(true);
		rmSync(join(dir, "custom", "sns", "legacy-import.json"));
		rmSync(join(dir, MIGRATIONS_FILE));
		await runMigrations(spy().deps(legacyOnly));
		expect(legacyAnswer(dir, "1) Bring it over")).toContain("youtube-oauth.json");
		expect(statSync(secret("youtube-oauth.json")).mode & 0o777).toBe(0o600);
	});

	test("no question when there is nothing to import or the tokens are already there, and an answer with no open question does nothing", async () => {
		const s = spy();
		await runMigrations(s.deps(legacyOnly));
		expect(s.asks).toEqual([]);
		putLegacy();
		put(secret("youtube-oauth.json"), "{}");
		put(secret("instagram.json"), "{}");
		rmSync(join(dir, MIGRATIONS_FILE));
		await runMigrations(s.deps(legacyOnly));
		expect(s.asks).toEqual([]);
		expect(legacyAnswer(dir, "1) 가져오기")).toBeUndefined();
		expect(legacyAnswer(dir, "안녕")).toBeUndefined();
	});
});

describe("sns comment replies move to the comments app", () => {
	const only = () => MIGRATIONS.filter(m => m.id === SNS_COMMENTS_ID);
	const fake = (running: ("youtube" | "instagram")[], jobs: number) => {
		const onboarded: string[] = [];
		let open = jobs;
		const comments: LegacyComments = { active: () => running.filter(k => !onboarded.includes(k)), onboard: async k => (onboarded.push(k), true), closeJobs: () => { const n = open; open = 0; return n; } };
		return { comments, onboarded };
	};
	test("an install still on the old watches gets the comments app for each, its open reply jobs closed, once", async () => {
		const s = spy(), f = fake(["youtube", "instagram"], 2);
		const r = await runMigrations({ ...s.deps(only()), comments: f.comments });
		expect(f.onboarded).toEqual(["youtube", "instagram"]);
		expect(r.ran).toEqual(["유튜브·인스타그램 댓글 답글을 댓글 앱으로 옮김, 예전 답글 작업 2건 닫음"]);
		expect((await runMigrations({ ...s.deps(only()), comments: f.comments })).ran).toEqual([]);
	});
	test("an install already on the comments app changes nothing", async () => {
		const s = spy(), f = fake([], 0);
		const r = await runMigrations({ ...s.deps(only()), comments: f.comments });
		expect(f.onboarded).toEqual([]);
		expect(r.ran).toEqual([]);
		expect(s.notes).toEqual([]);
	});
	test("without the running gateway (the update smoke check) it waits for the next real start", async () => {
		const s = spy();
		expect(await runMigrations(s.deps(only()))).toEqual({ ran: [], failed: [] });
		expect(existsSync(join(dir, MIGRATIONS_FILE)) ? JSON.parse(readFileSync(join(dir, MIGRATIONS_FILE), "utf8")).done[SNS_COMMENTS_ID] : undefined).toBeUndefined();
	});
});

describe("rules inbox", () => {
	const only = () => MIGRATIONS.filter(m => m.id === RULES_INBOX_ID);
	const boundaries = () => join(dir, "memory", "boundaries.md");
	test("entries, dated in brackets or not, wake the orchestrator once with their count; a start with no orchestrator leaves it for later", async () => {
		put(boundaries(), `# Boundaries\n\n- [10-17] "first"\n- 2026-11-05: "second"\n`);
		const s = spy(), woke: string[] = [];
		const wake = (id: string, text: string) => void woke.push(`${id} ${text}`);
		await runMigrations(s.deps(only()));
		expect(woke).toEqual([]);
		await runMigrations({ ...s.deps(only()), wake });
		await runMigrations({ ...s.deps(only()), wake });
		expect(woke).toEqual([`${RULES_INBOX_ID} ${msg().rulesInboxReview(2)}`]);
	});
	test("the bare template wakes nothing", async () => {
		put(boundaries(), "# Boundaries\n\nformat note\n");
		const s = spy(), woke: string[] = [];
		await runMigrations({ ...s.deps(only()), wake: (id: string) => void woke.push(id) });
		expect(woke).toEqual([]);
	});
});

describe("model-picks-baseline migration", () => {
	const only = () => MIGRATIONS.filter(m => m.id === "model-picks-baseline");
	const picksFile = () => join(dir, "state", "model-picks.json");

	test("does not fabricate anthropic/opus defaults when config.json only sets thinking or leaves models unset", async () => {
		put(join(dir, "config.json"), JSON.stringify({ runtime: "agy", models: { orchestrator: { thinking: "high" }, lanes: {}, workers: { thinking: "low" } } }));
		const s = spy();
		const r = await runMigrations(s.deps(only()));
		expect(r.ran).toEqual([]);
		expect(existsSync(picksFile())).toBe(false);
	});

	test("records explicit configured models with their thinking or sweet spot across providers", async () => {
		put(join(dir, "config.json"), JSON.stringify({
			runtime: "omp",
			models: {
				orchestrator: { model: "openai-codex/gpt-5.5", thinking: "high" },
				workers: { model: "agy/gemini-4-neon" },
			},
		}));
		const s = spy();
		const r = await runMigrations(s.deps(only()));
		expect(r.ran).toHaveLength(1);
		const picks = JSON.parse(readFileSync(picksFile(), "utf8"));
		expect(picks.orchestrator).toMatchObject({ model: "openai-codex/gpt-5.5", thinking: "high", by: "owner" });
		expect(picks.workers).toMatchObject({ model: "agy/gemini-4-neon", thinking: "medium", by: "owner" });
		expect(picks.lanes).toBeUndefined();
	});
});
