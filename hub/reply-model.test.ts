import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { replyCall } from "../features/reply-drafts/lib/flow.ts";
import { loadSettings, setApp } from "../features/reply-drafts/lib/settings.ts";
import { fieldsOf, readSettings, setReplyModelChoices, SettingsError, writeSettings } from "./app-settings.ts";
import { callReplyModel, DRAFT_TIMEOUT_MS, instanceOf, KAKAO_AGY_REPLY_DEFAULT, pickReplyModel, REPLY_DEFAULT, replyModel, type ReplyCall } from "./reply-model.ts";
import { replyDefaultView, replyModelChoices, replyModelLabel, setReplyDefault } from "./reply-model-choices.ts";
import { cfg } from "./config.ts";
import { appEntries } from "./integrations.ts";
import { modelArgv } from "./outlang.ts";

const m = (selector: string, name: string, reasoning = true, provider = "anthropic") => ({ provider, selector: `${provider}/${selector}`, name, reasoning });
const LIST = [m("claude-sonnet-5-5", "Claude Sonnet 5.5"), m("claude-opus-5-5", "Claude Opus 5.5"), m("claude-haiku-4-5", "Claude Haiku 4.5"), m("gpt-5", "GPT 5", true, "openai")];
const SONNET = "anthropic/claude-sonnet-5-5";
const WORKER = `${SONNET}:high`;
const OPUS = "anthropic/claude-opus-5-5:high";

let dir = "";
let saved: string | undefined;
const config = () => JSON.parse(readFileSync(join(dir, "custom/reply-drafts/config.json"), "utf8"));
const seed = (rel: string, v: unknown) => {
	mkdirSync(dirname(join(dir, rel)), { recursive: true });
	writeFileSync(join(dir, rel), JSON.stringify(v));
};
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "rm-"));
	saved = process.env.DOTZ_DIR;
	process.env.DOTZ_DIR = dir;
	setReplyModelChoices(replyModelChoices(LIST));
});
afterEach(() => {
	if (saved === undefined) delete process.env.DOTZ_DIR;
	else process.env.DOTZ_DIR = saved;
	rmSync(dir, { recursive: true, force: true });
});

describe("the model list of the setting", () => {
	test("every subscription model is offered, older and every Haiku included, each a bare name and effort with no hint", () => {
		const c = replyModelChoices([...LIST, m("claude-haiku-5-5", "Claude Haiku 5.5"), m("claude-haiku-4-5-20251001", "Claude Haiku 4.5")]);
		expect(c.options[0]).toBe("");
		expect(c.options).toContain(WORKER);
		expect(c.options).toContain(OPUS);
		expect(c.options).toContain("anthropic/claude-haiku-4-5-20251001:low");
		expect(c.labels["anthropic/claude-haiku-4-5-20251001:low"]).toBe("Haiku 4.5 · 낮음");
		expect(c.options).toContain("anthropic/claude-haiku-5-5:low");
		expect(c.labels["anthropic/claude-haiku-5-5:low"]).toBe("Haiku 5.5 · 낮음");
		expect(c.labels[WORKER]).toBe("Sonnet 5.5 · 높음");
		expect(c.labels[`${SONNET}:low`]).toContain("Sonnet 5.5 · 낮음");
	});
	test("every other connected provider's models follow with the provider's name and every effort, mini and flash included (owner 2026-10-27)", () => {
		const c = replyModelChoices([...LIST, m("openai/gpt-5.5", "openai/gpt-5.5", true, "opengateway"), m("openai/gpt-5-mini", "openai/gpt-5-mini", true, "opengateway"), m("openai/gpt-4o", "openai/gpt-4o", false, "opengateway")]);
		expect(c.options).toContain("openai/gpt-5:medium");
		expect(c.labels["openai/gpt-5:medium"]).toBe("OpenAI · GPT 5 · 보통");
		expect(c.labels["opengateway/openai/gpt-5.5:medium"]).toBe("OpenGateway · openai/gpt-5.5 · 보통");
		expect(c.labels["opengateway/openai/gpt-4o"]).toBe("OpenGateway · openai/gpt-4o");
		expect(c.options).toContain("opengateway/openai/gpt-5-mini:low");
		expect(c.options).toContain("openai/gpt-5:high");
		expect(new Set(c.options).size).toBe(c.options.length);
		expect(c.options.indexOf("openai/gpt-5:medium")).toBeGreaterThan(c.options.indexOf(OPUS));
	});
	test("the default option is the reply default, Sonnet 5.5 high, or the global reply model when one is set, never the subagent model", () => {
		expect(replyModelChoices(LIST).labels[""]).toBe("답장 기본값 · Sonnet 5.5 · 높음");
		expect(replyModelChoices(LIST, OPUS).labels[""]).toBe("답장 기본값 · Opus 5.5 · 높음");
	});
	test("the default option's label names exactly the model a draft with no app setting calls", async () => {
		expect(replyModelChoices(LIST).labels[""]).toBe(`답장 기본값 · ${replyModelLabel(await replyModel("mail", undefined, { dataDir: dir }))}`);
		seed("custom/reply-drafts/config.json", { enabled: true, model: OPUS });
		expect(replyModelChoices(LIST, loadSettings().model).labels[""]).toBe(`답장 기본값 · ${replyModelLabel(await replyModel("mail", undefined, { dataDir: dir }))}`);
	});
});

describe("the field per app and instance", () => {
	test("every app that drafts replies has it, with no help line; an app that does not draft has none", () => {
		for (const app of ["mail", "kakao", "youtube", "instagram", "site", "mail-2"]) {
			const f = fieldsOf(app).find(x => x.key === "reply_model");
			expect(f?.label).toBe("답장 모델");
			expect(f?.help).toBe("");   // a pick only, no description (owner 2026-10-26)
			expect(f?.options?.[0]).toBe("");
		}
		expect(fieldsOf("nope")).toEqual([]);
	});
	test("saved per app and per instance, read back, and an unknown model is rejected whole", () => {
		writeSettings(dir, "mail", { reply_model: OPUS });
		writeSettings(dir, "mail-2", { reply_model: `${SONNET}:low` });
		writeSettings(dir, "kakao", { reply_model: WORKER });
		expect(config().models).toEqual({ mail: OPUS, "mail-2": `${SONNET}:low`, kakao: WORKER });
		expect(readSettings(dir, "mail").find(f => f.key === "reply_model")?.value).toBe(OPUS);
		expect(readSettings(dir, "mail-2").find(f => f.key === "reply_model")?.value).toBe(`${SONNET}:low`);
		expect(readSettings(dir, "youtube").find(f => f.key === "reply_model")?.value).toBe("");
		expect(() => writeSettings(dir, "mail", { reply_model: "anthropic/claude-haiku-4-5" })).toThrow(SettingsError);
		expect(config().models.mail).toBe(OPUS);
	});
	test("the reply-drafts switches keep the models when they are written", () => {
		writeSettings(dir, "mail", { reply_model: OPUS });
		setApp("mail", true);
		expect(loadSettings().models).toEqual({ mail: OPUS });
		expect(loadSettings().apps.mail).toEqual({ auto: true });
	});
	test("a model alone does not make the app drafting on its own switch", () => {
		writeSettings(dir, "kakao", { reply_model: WORKER });
		expect(loadSettings().apps).toEqual({});
	});
});

describe("which model a draft uses", () => {
	test("the app setting first, then the global reply model, then the reply default", async () => {
		expect(await replyModel("mail", undefined, { dataDir: dir })).toBe(REPLY_DEFAULT);
		seed("custom/reply-drafts/config.json", { enabled: true, model: `${SONNET}:low` });
		expect(await replyModel("mail", undefined, { dataDir: dir })).toBe(`${SONNET}:low`);
		writeSettings(dir, "mail", { reply_model: OPUS });
		expect(await replyModel("mail", undefined, { dataDir: dir })).toBe(OPUS);
		expect(await replyModel("kakao", undefined, { dataDir: dir })).toBe(`${SONNET}:low`);
	});
	test("'기본값' (empty) falls back to the reply default", async () => {
		writeSettings(dir, "mail", { reply_model: OPUS });
		writeSettings(dir, "mail", { reply_model: "" });
		expect(loadSettings().models).toBeUndefined();
		expect(await replyModel("mail", undefined, { dataDir: dir })).toBe(REPLY_DEFAULT);
	});
	test("답장 기본값 is its own setting: saved as the global reply model, an unknown model refused, empty back to Sonnet 5.5 high", async () => {
		const r = await setReplyDefault(OPUS, LIST);
		expect(r.value).toBe(OPUS);
		expect(config().model).toBe(OPUS);
		expect(await replyModel("youtube", undefined, { dataDir: dir })).toBe(OPUS);
		expect(fieldsOf("mail").find(x => x.key === "reply_model")?.labels?.[""]).toBe("답장 기본값 · Opus 5.5 · 높음");
		await expect(setReplyDefault("x/nope", LIST)).rejects.toThrow();
		expect(config().model).toBe(OPUS);
		await setReplyDefault("", LIST);
		expect(config().model).toBeUndefined();
		expect((await replyDefaultView(LIST)).model).toBe(REPLY_DEFAULT);
	});
	test("an instance is chosen by the conversation its filter claims, and falls back to the default, not to its app", async () => {
		seed("custom/apps.json", { "mail-2": { app: "mail", label: "개인", filter: { conv: ["mail:naver-"] } } });
		const entries = appEntries(dir);
		expect(instanceOf(entries, "mail", "mail:naver-1")).toBe("mail-2");
		expect(instanceOf(entries, "mail", "mail:gmail-1")).toBe("mail");
		expect(instanceOf(entries, "mail")).toBe("mail");
		writeSettings(dir, "mail", { reply_model: OPUS });
		writeSettings(dir, "mail-2", { reply_model: `${SONNET}:low` });
		expect(await replyModel("mail", "mail:naver-1", { dataDir: dir })).toBe(`${SONNET}:low`);
		expect(await replyModel("mail", "mail:gmail-1", { dataDir: dir })).toBe(OPUS);
		writeSettings(dir, "mail-2", { reply_model: "" });
		expect(await replyModel("mail", "mail:naver-1", { dataDir: dir })).toBe(REPLY_DEFAULT);
	});
	test("the owner's pick is used as picked, a small model too; a role never is", () => {
		const base = { enabled: true, decided: true, auto: true, apps: {}, senders: { only: [], skip: [] } };
		const pick = (model: string) => pickReplyModel({ ...base, models: { mail: model } }, "mail");
		expect(pick("anthropic/claude-haiku-5-5:low")).toBe("anthropic/claude-haiku-5-5:low");
		expect(pick("opengateway/openai/gpt-5-mini:low")).toBe("opengateway/openai/gpt-5-mini:low");
		expect(pick("@tiny")).toBe(REPLY_DEFAULT);
		expect(pickReplyModel({ ...base, model: "@tiny" }, "mail")).toBe(REPLY_DEFAULT);
	});
});

describe("the draft paths call the model they resolved", () => {
	const recorder = () => {
		const seen: { model?: string; timeoutMs?: number }[] = [];
		const call: ReplyCall = async (_s, _u, opts) => (seen.push(opts), { text: "답", inputTokens: 1, outputTokens: 1 });
		return { seen, call };
	};
	test("callReplyModel (kakao and comments) passes the app's model to callModel", async () => {
		const { seen, call } = recorder();
		writeSettings(dir, "kakao", { reply_model: OPUS });
		await callReplyModel("kakao", "kakao:1", "s", "u", call, { dataDir: dir });
		await callReplyModel("youtube", undefined, "s", "u", call, { dataDir: dir });
		expect(seen.map(s => s.model)).toEqual([OPUS, REPLY_DEFAULT]);
	});
	test("every draft kind (mail, kakao, comment) with no setting calls Sonnet 5.5 high", async () => {
		const { seen, call } = recorder();
		for (const app of ["mail", "kakao", "youtube", "site"]) await callReplyModel(app, undefined, "s", "u", call, { dataDir: dir });
		expect(seen.map(s => s.model)).toEqual(Array(4).fill("anthropic/claude-sonnet-5-5:high"));
	});
	test("a draft waits at most 45 s (a spent provider is refused before the call)", async () => {
		const { seen, call } = recorder();
		await callReplyModel("kakao", undefined, "s", "u", call, { dataDir: dir });
		expect(seen.map(s => s.timeoutMs)).toEqual([DRAFT_TIMEOUT_MS]);
	});
	test("the mail/comment flow call (replyCall) uses the instance's model", async () => {
		const { seen, call } = recorder();
		seed("custom/apps.json", { "mail-2": { app: "mail", label: "개인", filter: { conv: ["mail:naver-"] } } });
		writeSettings(dir, "mail-2", { reply_model: `${SONNET}:low` });
		expect(await replyCall("mail", "mail:naver-9", call)("s", "u")).toBe("답");
		expect(seen[0]?.model).toBe(`${SONNET}:low`);
	});
	// Owner 2026-10-27: only the draft text runs on the reply model; what he asks in the mail conversation runs on the
	// orchestrator (hub/runtime/omo.ts writeOrchestratorProfile, extension/guard.ts pinOmoTaskModel).
	test("a mail conversation's reply draft keeps the mail app's reply model, whatever the orchestrator runs on", async () => {
		const { seen, call } = recorder();
		writeSettings(dir, "mail", { reply_model: `${SONNET}:medium` });
		await callReplyModel("mail", "mail:acme-67010497", "s", "u", call, { dataDir: dir });
		expect(seen.map(s => s.model)).toEqual([`${SONNET}:medium`]);
	});
	test("on agy runtime, kakao defaults to the fast hydrogen-high reply model while mail keeps neon-medium and explicit picks win", () => {
		const was = { runtime: cfg.runtime, orchestrator: cfg.orchestrator };
		try {
			cfg.runtime = "agy";
			cfg.orchestrator = undefined;
			expect(pickReplyModel({ enabled: true, apps: {} }, "kakao")).toBe(KAKAO_AGY_REPLY_DEFAULT);
			expect(pickReplyModel({ enabled: true, apps: {} }, "kakao:123")).toBe(KAKAO_AGY_REPLY_DEFAULT);
			expect(pickReplyModel({ enabled: true, apps: {} }, "mail")).toBe("agy/gemini-4-neon:medium");
			expect(pickReplyModel({ enabled: true, apps: {}, model: "agy/gemini-4-neon:high" }, "kakao")).toBe("agy/gemini-4-neon:high");
			expect(pickReplyModel({ enabled: true, apps: {}, models: { kakao: "agy/gemini-4-hydrogen:medium" } }, "kakao")).toBe("agy/gemini-4-hydrogen:medium");
			const agyList = [m("gemini-4-neon", "Gemini 4 Neon", true, "agy"), m("gemini-4-hydrogen", "Gemini 4 Hydrogen", true, "agy")];
			setReplyModelChoices(replyModelChoices(agyList));
			expect(fieldsOf("kakao").find(f => f.key === "reply_model")?.labels?.[""]).toBe("카톡 기본값 · Gemini 4 Hydrogen · 보통");
			expect(fieldsOf("mail").find(f => f.key === "reply_model")?.labels?.[""]).toBe("답장 기본값 · Gemini 4 Neon · 보통");
		} finally {
			cfg.runtime = was.runtime;
			cfg.orchestrator = was.orchestrator;
		}
	});
});

describe("the effort reaches the model process", () => {
	const flag = (argv: string[], name: string) => argv[argv.indexOf(name) + 1];
	test("a selector with an effort sets --thinking; without one the call thinks off as before", () => {
		const high = modelArgv("sys", WORKER);
		expect(flag(high, "--thinking")).toBe("high");
		expect(flag(high, "--model")).toBe("anthropic-subscription/claude-sonnet-5-5");
		expect(flag(modelArgv("sys", SONNET), "--thinking")).toBe("off");
		expect(flag(modelArgv("sys", undefined), "--thinking")).toBe("off");
	});
});
