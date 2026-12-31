import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { HUB_TOKEN } from "./config.ts";
import { msg } from "./i18n.ts";
import { createPeerChats, WRITE_WAIT_MS } from "./jandi-peers.ts";
import { normalizeSelfChat, type SelfChatConfig } from "./jandi-selfchat.ts";
import { readMediaModelConfig, saveMediaModelConfig } from "./media-models.ts";
import { get, register, unregister } from "./messenger.ts";
import { selfChatTo } from "./messenger-jandi.ts";
import { pushClasses } from "./notify-route.ts";
import { relayRoute } from "./relay-route.ts";
import { decodeSettings, encodeSettings, type SettingsSet, SETTINGS_MARK, type SettingsValues, toSettingsAsk } from "./relay-settings.ts";
import { changeSetting, SettingRefused } from "./relay-settings-source.ts";
import { encodeSnapshot, MAX_SNAPSHOT_CHARS, type Snapshot } from "./relay-snapshot.ts";
import { createSnapshotSender } from "./relay-snapshot-send.ts";

const NAMED = [{ id: "nano-banana-3", name: "Nano Banana 3" }, { id: "imagen-4", name: "Imagen 4" }];
const values = (): SettingsValues => ({
	version: "v1.2.3",
	models: { orchestrator: { model: "a/one", thinking: "high" }, lanes: { model: "a/one", thinking: "medium" }, workers: { model: "b/two", thinking: "low" } },
	choices: [["a/one", "One", "A", 0, 0], ["b/two", "Two", "B", 0, 0]],
	levels: [["low", "medium", "high"]],
	media: { config: { provider: "google-flow", flowImageModel: "nano-banana-3", flowVideoModel: "veo", gptImageModel: "gpt" }, providers: [{ id: "google-flow", name: "Flow" }], flowImageModels: NAMED, flowVideoModels: [], gptImageModels: [] },
	notify: { ask: true, alert: true, result: true, news: false, conv: true, log: false },
	update: { auto_check: true, auto_apply: false },
});

describe("what may cross the room", () => {
	test("the listed settings pass; anything else, and a listed one with a field or value that is not its own, does not", () => {
		const ok: SettingsSet[] = [
			{ op: "set", key: "model", value: { target: "lanes", model: "a/one", thinking: "high" } },
			{ op: "set", key: "media", value: { flowImageModel: "imagen-4" } },
			{ op: "set", key: "notify", value: { news: true } },
			{ op: "set", key: "update", value: { auto_apply: true } },
		];
		for (const ask of ok) expect(toSettingsAsk(ask)).toEqual(ask);
		for (const [key, value] of [
			["providers", { provider: "openai", key: "k" }], ["accounts", { mode: "pinned" }], ["apikeys", { allow: true }], ["budget", { monthly: 10 }],
			["messengers", { enabled: true }], ["web-access", { mode: "cloudflare" }], ["devices", { code: "1" }], ["desk", { on: true }], ["runtime", { id: "omo" }],
			["update", { auto_check: true, remote: "https://example.test/x.git" }], ["update", { auto_check: "yes" }], ["notify", { everything: true }], ["notify", {}],
			["model", { target: "ch:1", model: "a/one" }], ["model", { target: "lanes" }], ["model", { target: "lanes", model: "a/one", owner_message: "1" }], ["model", { target: "lanes", model: "https://example.test/m" }],
			["media", { flowImageModel: "two words" }], ["__proto__", {}],
		] as const) expect([key, toSettingsAsk({ op: "set", key, value })]).toEqual([key, undefined]);
	});

	test("an answer carries only the listed settings, stays under the room's limit, and keeps the models in use when it is cut", () => {
		const many = Array.from({ length: 78 }, (_, i): [string, string, string, number, 0 | 1] => [`vendor/model-with-a-long-name-${i}`, `Model With A Long Name ${i}`, `Family ${i % 5}`, 0, i > 40 ? 1 : 0]);
		const v = { ...values(), choices: [...many, ...values().choices], token: "sk-not-for-the-room", accounts: [{ email: "someone@example.test" }] };
		const text = encodeSettings("[b]", { v: 1, at: 5, re: "0123abcd", ...v })!;
		expect(text.length).toBeLessThanOrEqual(MAX_SNAPSHOT_CHARS);
		expect(text).not.toContain("sk-not-for-the-room");
		expect(text).not.toContain("example.test");
		const back = decodeSettings(text.slice("[b] ".length))!;
		expect(back.cut).toBe(true);
		expect(back.choices.map(c => c[0])).toEqual(expect.arrayContaining(["a/one", "b/two", "vendor/model-with-a-long-name-0"]));
		expect(back.choices.some(c => c[4] === 1)).toBe(false);
		expect(back.models).toEqual(v.models);
	});
});

describe("a change made through this computer's own settings handlers", () => {
	const media = readMediaModelConfig(), push = pushClasses();
	afterEach(async () => {
		saveMediaModelConfig({ ...media });
		await changeSetting({ op: "set", key: "notify", value: { news: push.news } });
	});
	test("is kept there; one its own check refuses is thrown with that check's reason and changes nothing", async () => {
		await changeSetting({ op: "set", key: "media", value: { flowImageModel: "imagen-4" } });
		expect(readMediaModelConfig().flowImageModel).toBe("imagen-4");
		await changeSetting({ op: "set", key: "notify", value: { news: !push.news } });
		expect(pushClasses()).toEqual({ ...push, news: !push.news });
		const refused = await changeSetting({ op: "set", key: "media", value: { flowImageModel: "no-such-model" } }).catch(e => e);
		expect(refused).toBeInstanceOf(SettingRefused);
		expect(refused.message).toBe("지원하지 않는 Flow 이미지 모델이에요");
		expect(readMediaModelConfig().flowImageModel).toBe("imagen-4");
		const target = await changeSetting({ op: "set", key: "model", value: { target: "lanes", thinking: "no-such-level" } }).catch(e => e);
		expect(target).toBeInstanceOf(SettingRefused);
	});
});

// Two computers in one room: the reader (createPeerChats, behind relayRoute) and the sender (selfChatTo → createSnapshotSender), each line passing through the
// room as text. Only JANDI itself is a list of messages here.
describe("over the room", () => {
	const HOUR = 3600_000;
	const reader = normalizeSelfChat({ enabled: true, team_id: 7, room_id: 100, member_id: 11, bot_id: 22, keyword: "home", reply_prefix: "[home]", peers: [{ name: "work", keyword: "work", reply_prefix: "[work]" }] })!;
	let share: boolean, room: Array<{ id: number; body: string }>, now: number, there: SettingsValues, changes: SettingsSet[], refuse: Error | undefined, chatted: string[], deaf: boolean;
	const realJandi = get("jandi");
	const snapshot = (extra: Partial<Snapshot> = {}) => encodeSnapshot("[work]", { v: 1, at: now, projects: [], sessions: [], monitors: [], todos: { open: 0, items: [] }, notices: [], detail: true, manage: true, settings: true, ...extra })!;
	const post = (body: string) => void room.push({ id: room.length + 1, body });
	const sender = () =>
		createSnapshotSender({
			config: () => normalizeSelfChat({ enabled: true, team_id: 7, room_id: 100, member_id: 11, bot_id: 22, keyword: "work", reply_prefix: "[work]", share_status: share }) as SelfChatConfig,
			build: () => undefined,
			settings: async () => there,
			change: async ask => {
				if (refuse) throw refuse;
				changes.push(ask);
				if (ask.key === "update") there = { ...there, update: { ...there.update, ...ask.value } };
			},
			post: async text => post(text),
			now: () => now,
			store: { load: () => undefined, save: () => {} },
		});
	/** The sender reads the last line, as its poll does with an owner's line behind its keyword. */
	const hear = async () => {
		const line = room.at(-1)!.body;
		if (deaf || !line.startsWith("work ")) return;
		const s = sender(), done: Promise<void>[] = [];
		selfChatTo(line.slice("work ".length), to => chatted.push(to.text), () => {}, () => {}, (id, ask) => done.push(s.answerSettings(id, ask)), () => {});
		await Promise.all(done);
	};
	const call = async (method: "GET" | "POST", body?: unknown, o: { path?: string; headers?: Record<string, string> } = {}) => {
		const url = new URL(`http://x/api/relay/jandi/work/${o.path ?? "settings"}`);
		const r = (await relayRoute(new Request(url, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...o.headers }, ...(body ? { body: JSON.stringify(body) } : {}) }), url))!;
		return { status: r.status, body: (await r.json()) as any };
	};

	beforeEach(() => {
		now = Date.parse("2026-11-02T12:00:00Z");
		[share, room, there, changes, refuse, chatted, deaf] = [true, [], values(), [], undefined, [], false];
		post(snapshot());
		const client = { checkRoom: async () => {}, sendFile: async () => {}, get: async () => ({ records: room.map(m => ({ id: m.id, fromEntity: 11, time: now, message: { content: { body: m.body } } })) }), post: async (_p: string, _v: number, b: { text: string }) => post(b.text) };
		register({ id: "jandi", relay: createPeerChats({ config: () => reader, client: () => client as never, now: () => now }) } as never);
	});
	afterEach(() => {
		unregister("jandi");
		if (realJandi) register(realJandi);
	});

	test("the settings are asked for and answered, a change is waited for until its own answer, and none of it is a chat line", async () => {
		expect((await call("GET")).body).toEqual({ settings: null, supported: true, known: true });
		expect((await call("POST", { op: "get" })).body.sent).toBe(true);
		expect((await call("GET")).body.waiting).toBe(true);
		await hear();
		const at = now;
		now += 3000;   // past the room's read cache
		expect((await call("GET")).body).toMatchObject({ settings: { ...values(), at }, supported: true });

		now += 10_000;
		const { id } = (await call("POST", { op: "set", key: "update", value: { auto_apply: true } })).body;
		const before = (await call("GET")).body;
		expect([before.waiting, before.settings.update.auto_apply]).toEqual([true, false]);
		await hear();
		now += 3000;
		const after = (await call("GET")).body;
		expect([after.waiting, after.settings.re, after.settings.update.auto_apply, after.settings.error]).toEqual([undefined, id, true, undefined]);
		expect(changes).toEqual([{ op: "set", key: "update", value: { auto_apply: true } }]);
		expect(chatted).toEqual([]);
		expect((await call("GET", undefined, { path: "messages" })).body).toEqual([]);
	});

	test("a change that computer refuses comes back with its reason and the value it still has; a costly model switch with the size to agree to", async () => {
		refuse = new SettingRefused("지원하지 않는 모델이에요");
		await call("POST", { op: "set", key: "model", value: { target: "lanes", model: "a/none" } });
		await hear();
		expect((await call("GET")).body.settings).toMatchObject({ error: "지원하지 않는 모델이에요", models: values().models });
		refuse = new SettingRefused("too big", 123_456);
		await call("POST", { op: "set", key: "model", value: { target: "orchestrator", model: "b/two" } });
		now += 3000;
		await hear();
		expect((await call("GET")).body.settings).toMatchObject({ error: "too big", force: 123_456 });
	});

	test("a setting that is not on the list is refused by the reader before it is posted, and by that computer when the line reaches it anyway", async () => {
		const lines = room.length;
		expect((await call("POST", { op: "set", key: "web-access", value: { mode: "cloudflare" } })).status).toBe(400);
		expect(room).toHaveLength(lines);
		post(`work ${SETTINGS_MARK} {"id":"0123abcd","op":"set","key":"web-access","value":{"mode":"cloudflare"}}`);
		await hear();
		expect(decodeSettings(room.at(-1)!.body.slice("[work] ".length))).toMatchObject({ re: "0123abcd", error: msg().relay.settings_refused });
		expect([changes, chatted]).toEqual([[], []]);
	});

	test("a computer on an older version is sent nothing: it would read the line as chat for its agent", async () => {
		post(snapshot({ settings: undefined }));
		const lines = room.length;
		expect((await call("GET")).body).toMatchObject({ supported: false, known: true });
		for (const ask of [{ op: "get" }, { op: "set", key: "update", value: { auto_check: false } }]) expect(await call("POST", ask)).toEqual({ status: 409, body: { error: msg().relay.settings_old } });
		expect(room).toHaveLength(lines);
	});

	test("without an answer the change stays unconfirmed, and a second one waits its turn until the first is given up on", async () => {
		deaf = true;
		await call("POST", { op: "set", key: "update", value: { auto_apply: true } });
		await hear();
		expect((await call("GET")).body).toMatchObject({ settings: null, waiting: true });
		expect(await call("POST", { op: "set", key: "update", value: { auto_apply: false } })).toEqual({ status: 409, body: { error: msg().relay.settings_busy } });
		now += WRITE_WAIT_MS;
		expect((await call("POST", { op: "set", key: "update", value: { auto_apply: false } })).body.sent).toBe(true);
	});

	test("an agent on this computer cannot change them, neither through the route nor by writing the request as chat", async () => {
		const agent = { headers: { "x-dotz-token": HUB_TOKEN } }, lines = room.length;
		expect((await call("POST", { op: "set", key: "update", value: { auto_apply: true } }, agent)).status).toBe(403);
		expect((await call("POST", { text: `${SETTINGS_MARK} {"id":"0123abcd","op":"set","key":"update","value":{"auto_apply":true}}` }, { ...agent, path: "send" })).status).toBe(400);
		expect((await call("POST", { text: `#a1b2c3d4 ${SETTINGS_MARK} {}` }, { path: "send" })).status).toBe(400);
		expect(room).toHaveLength(lines);
	});

	test("a computer that does not share its status answers nothing", async () => {
		share = false;
		await call("POST", { op: "set", key: "update", value: { auto_apply: true } });
		const lines = room.length;
		await hear();
		expect([room.length, changes]).toEqual([lines, []]);
	});
});
