// End to end on the real modules, nothing faked but the mail CLI: a send-approval card the session wrote by hand (its text and `[file]` lines)
// goes out through the gateway's outbound path -> a new-mail draft holding the files -> GET /api/reply/queue and GET /api/drafts/<id>/files show
// them -> POST /api/reply/act 보내기 -> at the undo window's end the gateway's sender runs the draft CLI, whose `zele` (a recording script ahead
// on PATH) gets `mail send --attach <file>` with the file's bytes. And a hand-written card whose conversation is gone still closes on 보내지 않기.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import fc from "fast-check";
import { getDraft, listDrafts } from "../features/reply-drafts/lib/store.ts";
import { stagedFiles } from "../features/reply-drafts/lib/staged.ts";
import { cfg, paths } from "./config.ts";
import * as discord from "./discord.ts";
import { draftApprovalBlock } from "./draft-approval.ts";
import { draftAttachRoute } from "./draft-attach.ts";
import { listNotices } from "./notices.ts";
import { out } from "./outbound.ts";
import { replyRoute } from "./reply-route.ts";
import { replies } from "./reply-wire.ts";
import "./routes.ts";
import { advance, flush, realSetTimeout } from "./runtime/test-clock.ts";

process.env.DOTZ_DIR = dirname(paths.inbox);
beforeEach(() => void (cfg.web.send_undo_sec = 10));

const tmp = mkdtempSync(join(tmpdir(), "dotz-send-e2e-"));
const lib = join(tmp, "Mobile Documents", "com~apple~CloudDocs", "수업 & 연습 자료, 모음");
const bin = join(tmp, "bin");
const calls = join(tmp, "calls");
const got = join(tmp, "got");
for (const d of [lib, bin, got]) mkdirSync(d, { recursive: true });
// The fake mail CLI: one line of JSON per call, and a copy of every file handed to `--attach` as it was at that moment.
writeFileSync(
	join(bin, "zele"),
	`#!/bin/sh\nif [ "$1" = whoami ]; then echo "me@example.com"; exit 0; fi\nprev=\nfor a in "$@"; do [ "$prev" = --attach ] && cp "$a" "${got}/"; prev=$a; done\n"${process.execPath}" -e 'require("fs").appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)) + "\\n")' "${calls}" "$@"\necho sent\n`,
	{ mode: 0o755 },
);
const path0 = process.env.PATH, port0 = process.env.DOTZ_PORT;
const channels0 = { chat: discord.channels.chat, alert: discord.channels.alert, worklog: discord.channels.worklog, work: discord.channels.work };
const ids = { chat: "900000000000000001", alert: "900000000000000002", worklog: "900000000000000003", work: "900000000000000004" };
Object.assign(discord.channels, { chat: ids.chat, alert: ids.alert, worklog: ids.worklog, work: { [ids.work]: "작업방" } });
process.env.PATH = `${bin}:${path0 ?? ""}`;
// The draft CLI tells the gateway after a send: no gateway of this test listens, and it must never be the machine's own.
process.env.DOTZ_PORT = "9";
afterAll(() => {
	process.env.PATH = path0;
	if (port0 === undefined) delete process.env.DOTZ_PORT;
	else process.env.DOTZ_PORT = port0;
	Object.assign(discord.channels, channels0);
	rmSync(tmp, { recursive: true, force: true });
});

const get = (path: string) => new Request(`http://local${path}`);
const act = async (b: object, agent = false) => {
	const r = (await replyRoute(new Request("http://local/api/reply/act", { method: "POST", body: JSON.stringify(b) }), new URL("http://local/api/reply/act"), { replies, login: "owner@example.com", agent }))!;
	return { status: r.status, body: (await r.json()) as { ok?: boolean; code?: string; results?: { ok: boolean }[] } };
};
const queue = async () => ((await (await replyRoute(get("/api/reply/queue"), new URL("http://local/api/reply/queue"), { replies, login: "owner@example.com", agent: false }))!.json()) as { items: { ref: string; kind: string; conv?: string; draft: { hash: string; attachments?: { name: string }[] } }[] }).items;
const openCard = (ref: string) => listNotices(500).items.find(n => n.decision?.state === "open" && n.decision.draft?.ref === ref);
const sentCalls = (): string[][] => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(l => JSON.parse(l) as string[]) : []);
// The sender's CLI is a real process: its end is waited for on the real clock, the fake one stands still.
const until = async (done: () => boolean) => {
	for (let i = 0; i < 300 && !done(); i++) (await new Promise(r => realSetTimeout(r, 50)), await flush());
};

test("a hand-written send card with [file] lines: the queue item holds the files and the approved mail goes out with them", async () => {
	// Bun.which reads the PATH the process started with unless it is handed the one of now.
	expect(Bun.which("zele", { PATH: process.env.PATH })).toBe(join(bin, "zele"));
	const files = [join(lib, "겨울노래 연습 자료 (2).pdf"), join(lib, "겨울노래 A&B 녹음.mp3")];
	files.forEach((f, i) => writeFileSync(f, `bytes of file ${i}`));
	const to = "e2e-files@example.com", body = "요청하신 자료 보내 드립니다.\n확인 부탁드려요.";
	const block = draftApprovalBlock({ to, toLabel: "받는이", subject: "겨울노래 연습 자료 보내드립니다", body, attachments: [{ name: basename(files[0]!), size: 2_429_508 }, { name: basename(files[1]!) }], ref: "mail:1a2b3c4d5e6f7a8b.1", question: "이대로 보낼까?" });
	await out("main", `[ask] 메일 초안이에요\n${block}\n${files.map(f => `[file] ${f}`).join("\n")}`);

	const rec = listDrafts().find(d => d.compose && d.to === to)!;
	expect(rec).toMatchObject({ kind: "mail", status: "pending", source: "zele" });
	const names = files.map(f => basename(f));
	expect(stagedFiles(rec.id).map(f => f.name)).toEqual(names);
	expect(openCard(rec.id)).toBeDefined();

	const item = (await queue()).find(i => i.ref === rec.id)!;
	expect(item.draft.attachments?.map(a => a.name)).toEqual(names);
	const listed = (await (await draftAttachRoute(get(`/api/drafts/${rec.id}/files`), new URL(`http://local/api/drafts/${rec.id}/files`), rec.id, "files")).json()) as { files: { name: string }[] };
	expect(listed.files.map(f => f.name)).toEqual(names);

	expect(await act({ ref: rec.id, action: "send", hash: item.draft.hash })).toMatchObject({ status: 200 });
	expect(sentCalls()).toEqual([]);
	await advance(11_000);
	await until(() => getDraft(rec.id)?.status === "sent");

	expect(getDraft(rec.id)?.status).toBe("sent");
	const sends = sentCalls().filter(c => c[0] === "mail");
	expect(sends).toHaveLength(1);
	const argv = sends[0]!;
	expect(argv.slice(0, 2)).toEqual(["mail", "send"]);
	expect(argv[argv.indexOf("--to") + 1]).toBe(to);
	expect(argv[argv.indexOf("--body") + 1]).toBe(body);
	const attached = argv.flatMap((a, i) => (a === "--attach" ? [argv[i + 1]!] : []));
	expect(attached.map(p => basename(p))).toEqual(names);
	expect(names.map(n => readFileSync(join(got, n), "utf8"))).toEqual(["bytes of file 0", "bytes of file 1"]);
	expect(openCard(rec.id)).toBeUndefined();
}, 30_000);

test("a hand-written card whose conversation is gone: 보내기 says it cannot be reached, 보내지 않기 closes it, neither is a 500", async () => {
	const conv = "ch:100200300400500699";
	// Two recipients: no store draft is made of it, so the card stays as written and its answer is the bot's turn in that conversation.
	const card = `[ask] 메일 초안이에요\n${draftApprovalBlock({ to: "a@example.com, b@example.com", toLabel: "받는이", subject: "공지", body: "안녕하세요.", ref: "hand-gone", question: "이대로 보낼까?" })}`;
	await out(conv, card);
	const item = (await queue()).find(i => i.kind === "card" && i.conv === conv)!;
	expect(item).toBeDefined();
	expect(await act({ ref: item.ref, action: "send" })).toMatchObject({ status: 409, body: { code: "unreachable" } });
	expect(await act({ ref: item.ref, action: "revise", change: "더 짧게" })).toMatchObject({ status: 409, body: { code: "unreachable" } });
	expect((await queue()).some(i => i.ref === item.ref)).toBe(true);
	expect(await act({ ref: item.ref, action: "drop" })).toMatchObject({ status: 200 });
	expect((await queue()).some(i => i.ref === item.ref)).toBe(false);
	expect(listNotices(500).items.some(n => n.decision?.state === "open" && n.decision.to === conv)).toBe(false);
});

// Where a hand-written card can have been asked: the web's main chat and 알림, the Discord main, 알림 and 작업 기록 channels, a work channel;
// and the ones that take no answer any more: a channel that is no work channel now, a mail that is gone, a session that is gone.
const REACHED = ["main", "alert", `ch:${ids.chat}`, `ch:${ids.alert}`, `ch:${ids.worklog}`, `ch:${ids.work}`];
const GONE = ["ch:900000000000000099", "mail:nokey", "lane:nope"];
// A field of the posted JSON: mostly a value its act reads, sometimes any text or what is no text at all.
const junk = fc.oneof(fc.string(), fc.constantFrom<unknown>(7, null, true, false, [], {}));
const words = fc.oneof(fc.string(), fc.constantFrom("", "  ", "더 짧게", "a'b\"c & d; $(x) `y` ~", "한\u1100\u1161 글"));
const field = (good: fc.Arbitrary<unknown>) => fc.oneof({ weight: 5, arbitrary: good }, { weight: 1, arbitrary: junk });
const oneAct = fc.record(
	{
		ref: fc.constantFrom<unknown>("@card", "@card", "@card", "@card", "@card", "NOPE", "", 3, null),
		action: fc.constantFrom("send", "revise", "edit", "drop", "skip", "restore", "retry", "resolve", "undo", "learn-scope", "learn-once", "learn-keep", "bogus", ""),
		change: field(words), text: field(words), subject: field(words), hash: field(words),
		part: field(fc.constantFrom("reply", "mail")), scope: field(fc.constantFrom("recipient", "channel", "request", "everywhere")),
		asIs: field(fc.boolean()), as: field(fc.constantFrom("sent", "retry")), reopen: field(fc.constant(true)),
	},
	{ requiredKeys: ["ref", "action"] },
);
// What the gateway takes as an act: text where text is read, one of the named values where a choice is read. Written out here, apart from the code under test.
const text = (v: unknown) => v === undefined || typeof v === "string";
const wellFormed = (a: Record<string, unknown>) =>
	typeof a.ref === "string" && a.ref !== "" && a.action !== "bogus" && a.action !== "" && text(a.change) && text(a.text) && text(a.subject) && text(a.hash)
	&& [undefined, "reply", "mail"].includes(a.part as undefined) && [undefined, "recipient", "channel", "request", "everywhere"].includes(a.scope as undefined)
	&& [undefined, true, false].includes(a.asIs as undefined) && [undefined, "sent", "retry"].includes(a.as as undefined) && [undefined, true].includes(a.reopen as undefined);
const step = fc.record({ acts: fc.array(oneAct, { minLength: 1, maxLength: 3 }), batch: fc.boolean(), agent: fc.boolean() });
let made = 0;

// Found by the property below (seed -848717339): a `change` that is no text threw inside the card's answer line, a 500 at the server.
test("an act whose field is not the type it is read as is refused 400 and leaves the card open, alone or in a list", async () => {
	await out("main", `[ask] 메일 초안이에요\n${draftApprovalBlock({ to: "a@example.com, b@example.com", toLabel: "받는이", subject: "공지", body: "안녕하세요.", ref: "hand-bad", question: "이대로 보낼까?" })}`);
	for (const bad of [{ change: true }, { change: 7 }, { text: {} }, { subject: [] }, { hash: 1 }, { part: "both" }, { scope: 3 }, { asIs: "yes" }, { as: "later" }, { reopen: "y" }]) {
		for (const action of ["revise", "drop", "send"]) {
			expect(await act({ ref: "hand-bad", action, ...bad })).toMatchObject({ status: 400, body: { ok: false, code: "bad_request" } });
			expect((await act({ items: [{ ref: "hand-bad", action, ...bad }] })).body.results).toMatchObject([{ ref: "hand-bad", ok: false, code: "bad_request" }]);
		}
	}
	expect((await act({ items: [null, 3, "x", { ref: "hand-bad" }] })).body.results).toMatchObject([{ ok: false }, { ok: false }, { ok: false }, { ok: false }]);
	expect(openCard("hand-bad")).toBeDefined();
	expect(await act({ ref: "hand-bad", action: "drop" })).toMatchObject({ status: 200 });
	expect(openCard("hand-bad")).toBeUndefined();
});

test("property: on a hand-written card of any conversation, no act of any shape is a 500, only the owner's 보내기 or 보내지 않기 closes it, and 보내지 않기 always does", async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...REACHED, ...GONE), fc.array(step, { maxLength: 6 }), async (conv, steps) => {
			const ref = `hand-p${made++}`;
			await out(conv, `[ask] 메일 초안이에요\n${draftApprovalBlock({ to: "a@example.com, b@example.com", toLabel: "받는이", subject: "공지", body: "안녕하세요.", ref, question: "이대로 보낼까?" })}`);
			const inQueue = async () => (await queue()).some(i => i.ref === ref);
			let open = true;
			expect(await inQueue()).toBe(open);
			for (const s of steps) {
				const acts = (s.batch ? s.acts : s.acts.slice(0, 1)).map(a => ({ ...a, ref: a.ref === "@card" ? ref : a.ref }));
				const r = await act(s.batch ? { items: acts } : acts[0]!, s.agent);
				expect([200, 202, 400, 403, 404, 409]).toContain(r.status);
				const oks = s.batch ? r.body.results!.map(x => x.ok) : [r.body.ok];
				const mine = acts.map(a => !s.agent && a.ref === ref && wellFormed(a));
				acts.forEach((a, i) => void (!wellFormed(a) && expect(s.batch ? oks[i] : r.status).toBe(s.batch ? false : 400)));
				acts.forEach((a, i) => void (open && mine[i] && a.action === "drop" && expect(oks[i]).toBe(true)));
				open &&= !acts.some((a, i) => mine[i] && (a.action === "drop" || (a.action === "send" && REACHED.includes(conv))));
				expect(await inQueue()).toBe(open);
			}
			if (open) expect(await act({ ref, action: "drop" })).toMatchObject({ status: 200 });
			expect(await inQueue()).toBe(false);
			expect(openCard(ref)).toBeUndefined();
		}),
		{ numRuns: 200 },
	);
}, 60_000);
