import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { chatTag } from "./relay-snapshot.ts";
import { type FakeJandi, fakeJandi, type Gateway, seedProjects, SELF_CHAT_A, SELF_CHAT_B, startGateway, tailnetProxy } from "./test/relay-pair.ts";
import { on, type View } from "./test-web.ts";

// 컴퓨터A, reached only through the JANDI room, used from 컴퓨터B's web app: two real gateways, a fake JANDI between them, the real page (hub/test/relay-pair.ts).
// What a screen shows is compared with what 컴퓨터A itself answers, and every change is read back from 컴퓨터A.
const T = "relay:jandi:pca";
const SHOTS = process.env.RELAY_PAIR_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
/** Where 컴퓨터A's session works: outside the temp dir, whose sessions no list shows. */
const work = mkdtempSync("/var/tmp/relay-pair-");
let jandi: FakeJandi, a: Gateway, b: Gateway, front: ReturnType<typeof tailnetProxy>, view: View, page: ReturnType<typeof on>;
type Own = { key: string; name: string; purpose?: string; record?: { title?: string; purpose?: string; pinned?: boolean } };
/** 컴퓨터A's projects as its own screen lists them. */
let own: Array<{ key: string; name: string }> = [];
const ownOf = async (): Promise<Own[]> => (await a.api<{ projects: Own[] }>("/api/custom")).projects.filter(p => !p.key.startsWith("builtin:"));
const onA = async (key: string) => (await ownOf()).find(p => p.key === key)!;

beforeAll(async () => {
	jandi = fakeJandi();
	[a, b] = await Promise.all([
		startGateway({ name: "pca", jandi, selfChat: SELF_CHAT_A, agent: true, seed: data => seedProjects(data, { channel: 28, pinned: 4, session: 4 }) }),
		startGateway({ name: "pcb", jandi, selfChat: SELF_CHAT_B }),
	]);
	own = (await ownOf()).map(p => ({ key: p.key, name: p.record?.title || p.name }));
	front = tailnetProxy(b);
	view = new Bun.WebView({ width: 1280, height: 900 });
	page = on(view);
	await jandi.line(l => l.startsWith("[pca] #dotz-status.v1"), "컴퓨터A's first status");
	await view.navigate(`${front.url}/`);
	await page.waitFor(`typeof PR === "object" && PR.list.some(p => p.key === "pca")`, 15_000);
}, 60_000);
afterAll(async () => {
	view?.close();
	await Promise.all([a?.stop(), b?.stop()]);
	front?.stop();
	jandi?.stop();
	rmSync(work, { recursive: true, force: true });
});

const shot = async (name: string) => { if (SHOTS) await Bun.write(join(SHOTS, `${name}.png`), await view.screenshot()); };
const names = () => page.ev<string[]>(`[...document.querySelectorAll("#v-projects .pl-row .pl-n")].map(n => n.textContent)`);
/** The page again, resolved once the new document is there (WebKit's reload() resolves before it). */
const reload = async () => {
	await page.run(`window.beforeReload = true`);
	await view.reload();
	for (const end = Date.now() + 15_000; Date.now() < end; ) {
		if (await view.evaluate("!window.beforeReload").catch(() => false)) break;
		await new Promise(r => setImmediate(r));
	}
};
/** 프로젝트 of 컴퓨터A, every page of the list unfolded. */
async function openList(): Promise<void> {
	await page.run(`relayShow(${JSON.stringify(T)}, "컴퓨터A", "projects")`);
	await page.waitFor(`current === "projects" && relayCur() === ${JSON.stringify(T)} && document.querySelector("#v-projects .pl-row")`, 15_000);
	await page.run(`if (typeof PJ === "object") { PJ.more = 999; PJ.view = "all"; PJ.q = ""; } renderProjects();`);
}
const openProject = async (name: string) => {
	await openList();
	await page.run(`[...document.querySelectorAll("#v-projects .pl-row")].find(r => r.querySelector(".pl-n").textContent === ${JSON.stringify(name)}).click()`);
	await page.waitFor(`current === "project" && PM.D && PM.D.record && PM.D.record.title === ${JSON.stringify(name)}`, 12_000);
};

describe("컴퓨터A's projects on 컴퓨터B", () => {
	test("all of them are listed: work channels, pinned folders, folders a session worked in, more than one line or thirty rows hold", async () => {
		expect(own.length).toBe(36);
		for (const kind of ["ch:", "/pinned-", "/worked-", "/homed"]) expect(own.some(p => p.key.includes(kind))).toBe(true);
		await openList();
		await page.waitFor(`document.querySelectorAll("#v-projects .pl-row").length >= ${own.length}`, 15_000).catch(() => {});   // the comparison below names what is missing
		const shown = new Set(await names());
		expect(own.filter(p => !shown.has(p.name)).map(p => p.name)).toEqual([]);
		await shot("list-1280");
	}, 40_000);

	test("each one opens its own project screen with what 컴퓨터A says about it, and nothing is asked of 컴퓨터B's own projects", async () => {
		const failed: string[] = [];
		front.seen.length = 0;
		for (const p of own) await openProject(p.name).catch(() => failed.push(`${p.key}: ${p.name}`));
		expect(failed).toEqual([]);
		expect(front.seen.filter(s => /^GET \/api\/(custom\/project|projects)/.test(s))).toEqual([]);
		await shot("project-1280");
	}, 300_000);

	test("the list has this computer's own search and filters, and neither it nor a project screen names the messenger", async () => {
		await openList();
		await page.run(`{ const q = document.querySelector("#pl-q"); q.value = "고정 폴더 2"; q.dispatchEvent(new Event("input")); }`);
		expect(await names()).toEqual(["고정 폴더 2"]);
		expect(await page.ev<string[]>(`[...document.querySelectorAll("#pl-chips [data-view]")].map(b => b.dataset.view)`)).toEqual(["all", "run", "need"]);
		await openProject("고정 폴더 2");
		expect(await page.ev<string>(`document.body.innerText`)).not.toMatch(/잔디|JANDI|읽기 전용/);
		expect(await page.ev<string>(`document.querySelector("#brand-name").textContent`)).toBe("컴퓨터A");
	}, 30_000);

	test("on a phone, after a reload, 컴퓨터A is still the chosen computer and its projects still open", async () => {
		await openList();
		await view.resize(390, 844);
		await reload();
		await page.waitFor(`typeof RELAY === "object" && relayCur() === ${JSON.stringify(T)}`, 15_000);
		await openProject(own.at(-1)!.name);
		await shot("project-390");
		await openList();
		await shot("list-390");
		await view.resize(1280, 900);
	}, 60_000);
});

const send = (g: Gateway, path: string, body: object) => g.api(path, { method: "POST", body: JSON.stringify(body) });
/** Every line the owner's 컴퓨터B put into the room that asks 컴퓨터A to do something. */
const acts = () => jandi.lines.filter(l => l.body.startsWith("pca #dotz-act.v1")).map(l => l.body);
const agentLog = async (): Promise<Array<{ lane: string; op: string; text: string }>> => (await Bun.file(join(a.data, "agent.jsonl")).text().catch(() => "")).split("\n").filter(Boolean).map(l => JSON.parse(l));
type Card = { id: string; title: string; decision?: { state: string; answer?: string } };
const cardOnA = async (title: string) => (await a.api<{ items: Card[] }>("/api/notices?limit=50")).items.find(n => n.title === title);
const runOnA = async (target: string) => (await a.api<{ runs: Record<string, { kind: string; since?: string }> }>("/api/state?limit=0")).runs[target];
/** What `get` gives once it gives something, looked at again on every frame of 컴퓨터A's own event stream. */
const until = async <V>(what: string, get: () => Promise<V | undefined | false>, ms = 15_000): Promise<V> => {
	const signal = AbortSignal.timeout(ms), frames = (await fetch(`${a.base}/api/events`, { headers: { "x-dotz-token": a.token }, signal })).body!.getReader();
	try {
		for (;;) {
			const v = await get();
			if (v) return v;
			await frames.read();
		}
	} catch (e) {
		throw signal.aborted ? new Error(`never: ${what}`) : e;
	} finally {
		await frames.cancel().catch(() => undefined);
	}
};
const openChat = async (t = T) => {
	await page.run(`relayShow(${JSON.stringify(T)}, "컴퓨터A", "chat")`);
	await page.waitFor(`current === "chat" && relayCur() === ${JSON.stringify(T)}`, 10_000);
	if (t !== T) await page.run(`go("chat", ${JSON.stringify(t)})`);
	await page.waitFor(`target === ${JSON.stringify(t)}`, 10_000);
};
const row = (t: string) => `document.querySelector('#chat-convo .cv-row[data-t="${t}"]')`;
const type = (text: string) => page.run(`{ const x = document.querySelector("#text"); x.value = ${JSON.stringify(text)}; x.dispatchEvent(new Event("input")); document.querySelector("#send").requestSubmit(); }`);
const ask = (topic: string) => `[ask] 준비가 끝났어요.\n\n결정: ${topic}\n지금 올리면 5분쯤 멈춰요\n\n**1) 오늘 저녁**\n퇴근 뒤에 올려요\n**2) 내일 아침**\n출근 전에 올려요`;
/** 컴퓨터A's session at work, started when it does not run yet. */
const longJob = async () => {
	if ((await runOnA("lane:long-job"))?.kind === "working") return;
	await send(a, "/api/lanes", { name: "long-job", title: "오래 걸리는 일", cwd: work, why: "여러 시간 걸리는 일이라 따로 돌려요", force: true, hours: 3, est: 1, brief: "자료를 모아 표로 정리해요.\nDone when: command `true`" });
	await until("the session works", async () => (await runOnA("lane:long-job"))?.kind === "working");
};
const LONG = `${T}@${chatTag("lane:long-job")}`;

describe("컴퓨터A's chat on 컴퓨터B", () => {
	test("a decision card is answered with a tap, and 컴퓨터A takes that answer once, however often its line is read", async () => {
		await send(a, "/api/send", { target: "chat", text: ask("배포 시각 · 언제 할까요?") });
		await openChat();
		await page.waitFor(`!document.querySelector("#dcard").hidden && document.querySelectorAll("#tl .dc-inl .dc-row:not(:disabled)").length === 2`, 20_000);
		expect(await page.ev<string>(`document.querySelector("#dcard").textContent`)).toContain("배포 시각 · 언제 할까요?");
		expect(await page.ev<string>(`document.querySelector("#tl .dc-inl").textContent`)).toContain("지금 올리면 5분쯤 멈춰요");
		await shot("chat-card-1280");
		await page.run(`document.querySelectorAll("#tl .dc-inl .dc-row")[1].click()`);
		const card = await until("the card is answered on 컴퓨터A", async () => { const c = await cardOnA("배포 시각 · 언제 할까요?"); return c?.decision?.state === "answered" && c; });
		expect(card.decision!.answer).toContain("2) 내일 아침");
		await page.waitFor(`document.querySelector("#dcard").hidden`, 20_000);
		expect(acts()).toHaveLength(1);
		const said = async () => (await a.api<{ events: Array<{ kind: string; text?: string }> }>("/api/history?target=main")).events.filter(e => e.kind === "message" && e.text?.includes("내일 아침")).length;
		expect(await said()).toBe(1);
		jandi.say(acts()[0]!);
		await send(a, "/api/send", { target: "chat", text: "다음 글이에요" });
		await page.waitFor(`document.querySelector("#tl").textContent.includes("다음 글이에요")`, 15_000);
		expect(await said()).toBe(1);
	}, 90_000);

	test("an agent on 컴퓨터B cannot answer or stop, and a line 컴퓨터A's owner did not write is not taken", async () => {
		await send(a, "/api/send", { target: "chat", text: ask("점검 시각 · 언제 할까요?") });
		const card = (await until("the card", () => cardOnA("점검 시각 · 언제 할까요?")))!, before = acts().length;
		const act = { action: "answer", card: card.id, n: 1, label: "오늘 저녁" };
		const r = await fetch(`${b.base}/api/relay/jandi/pca/act`, { method: "POST", headers: { "x-dotz-token": b.token, "content-type": "application/json" }, body: JSON.stringify(act) });
		expect(r.status).toBe(403);
		const typed = await fetch(`${b.base}/api/relay/jandi/pca/send`, { method: "POST", headers: { "x-dotz-token": b.token, "content-type": "application/json" }, body: JSON.stringify({ text: `#dotz-act.v1 ${JSON.stringify({ id: "0a0a0a0a", ...act })}` }) });
		expect(typed.status).toBe(400);
		expect(acts()).toHaveLength(before);
		jandi.say(`pca #dotz-act.v1 ${JSON.stringify({ id: "0b0b0b0b", ...act })}`, false);
		jandi.say("pca 확인용 글이에요");
		await until("컴퓨터A read past both lines", async () => (await a.api<{ events: Array<{ text?: string }> }>("/api/history?target=main")).events.some(e => e.text?.includes("확인용 글이에요")));
		expect((await cardOnA("점검 시각 · 언제 할까요?"))!.decision!.state).toBe("open");
	}, 60_000);

	test("a send approval is shown but only 컴퓨터A itself settles it: no button here, and an owner's line that names it is refused", async () => {
		await send(a, "/api/send", { target: "chat", text: "[ask] 답장 초안이에요.\n\n> 안녕하세요, 확인했습니다.\n\n결정: 이 답장을 보낼까요? (mail-demo-1)\n**1) 보내기**\n**2) 고치기**\n**3) 보내지 않기**" });
		const card = await until("the approval", async () => (await a.api<{ items: Card[] }>("/api/notices?limit=50")).items.find(n => n.title.includes("답장을 보낼까요")));
		await openChat();
		await page.waitFor(`document.querySelector("#dcard").textContent.includes("답장을 보낼까요")`, 20_000);
		await page.run(`dcUnfold(target); paintDecision()`);
		expect(await page.ev<string>(`document.querySelector("#dcard").textContent`)).toContain("컴퓨터A에서 직접");
		expect(await page.ev<number>(`document.querySelectorAll("#dcard .dc-row, #tl .dc-inl .dc-row:not(:disabled)").length`)).toBe(0);
		await shot("chat-approval-1280");
		const from = jandi.lines.length;
		jandi.say(`pca #dotz-act.v1 ${JSON.stringify({ id: "0d0d0d0d", action: "answer", card: card.id, c: "main", q: card.title, n: 1, label: "보내기" })}`);
		await jandi.line(l => l.includes("#dotz-live.v1") && l.includes('"re":"0d0d0d0d","error"'), "컴퓨터A's refusal", from);
		expect((await a.api<{ items: Card[] }>("/api/notices?limit=50")).items.find(n => n.id === card.id)!.decision!.state).toBe("open");
		const again = jandi.lines.length;
		jandi.say(`pca #dotz-act.v1 ${JSON.stringify({ id: "0e0e0e0e", action: "notice", c: "main", op: "ignore", ids: [card.id] })}`);
		await jandi.line(l => l.includes("#dotz-live.v1") && l.includes('"re":"0e0e0e0e","error"'), "컴퓨터A's refusal to set it aside", again);
		expect((await a.api<{ items: Card[] }>("/api/notices?limit=50")).items.find(n => n.id === card.id)!.decision!.state).toBe("open");
		await send(a, "/api/notices/resolve", { ids: [card.id] });
	}, 60_000);

	test("a session at work says so with its plan and a stop button; stopping it stops that turn on 컴퓨터A and never a later one", async () => {
		await longJob();
		await openChat();
		await page.waitFor(`!!${row(LONG)}`, 30_000);
		await page.run(`${row(LONG)}.click()`);
		await page.waitFor(`target === ${JSON.stringify(LONG)} && !document.querySelector("#runstate").hidden && document.querySelector("#send-btn").classList.contains("stop")`, 20_000);
		expect(await page.ev<string>(`document.querySelector("#runstate").textContent`)).toContain("표로 정리하기");
		expect(await page.ev<boolean>(`document.querySelector("#runstate").offsetHeight > 0 && document.querySelector("#todo").offsetHeight > 0`)).toBe(true);
		expect(await page.ev<string>(`document.querySelector("#todo").textContent`)).toContain("표로 정리하기");
		await shot("chat-running-1280");
		const from = acts().length;
		await page.run(`document.querySelector("#send-btn").click()`);
		await until("the agent was stopped", async () => (await agentLog()).some(x => x.lane === "long-job" && x.op === "abort"));
		await page.waitFor(`!document.querySelector("#send-btn").classList.contains("stop")`, 20_000);
		const stop = acts()[from]!;
		await type("이어서 해 주세요");
		await until("a new turn runs", async () => (await runOnA("lane:long-job"))?.kind === "working");
		jandi.say(stop.replace(/"id":"[0-9a-f]{8}"/, '"id":"0c0c0c0c"'));
		await type("한 가지 더요");
		await until("컴퓨터A read past the old stop", async () => (await agentLog()).some(x => x.op === "send" && x.text.includes("한 가지 더요")));
		expect((await agentLog()).filter(x => x.op === "abort")).toHaveLength(1);
		expect((await runOnA("lane:long-job"))?.kind).toBe("working");
	}, 120_000);

	test("the list shows each conversation's last line and unread count; reading it clears the count, also after a reload", async () => {
		const mainRow = row(T);
		await openChat(LONG);
		await send(a, "/api/send", { target: "chat", text: "안 읽은 글 하나" });
		await send(a, "/api/send", { target: "chat", text: "안 읽은 글 둘" });
		await page.waitFor(`${mainRow}?.querySelector(".nb")?.textContent === "2" && ${mainRow}.textContent.includes("안 읽은 글 둘")`, 20_000);
		await shot("chat-unread-1280");
		await page.run(`${mainRow}.click()`);
		await page.waitFor(`target === ${JSON.stringify(T)} && document.querySelector("#tl").textContent.includes("안 읽은 글 둘") && !${mainRow}.querySelector(".nb")`, 15_000);
		await openChat(LONG);
		await reload();
		await page.waitFor(`typeof RELAY === "object" && relayCur() === ${JSON.stringify(T)} && ${mainRow}?.textContent.includes("안 읽은 글 둘")`, 20_000);
		expect(await page.ev<boolean>(`!!${mainRow}.querySelector(".nb")`)).toBe(false);
	}, 90_000);

	test("a session row of a project opens that session, one that ended too, with what was said in it", async () => {
		await openProject("채널 프로젝트 1");
		const homed = `${T}@${chatTag("lane:homed-1")}`;
		await page.waitFor(`[...document.querySelectorAll("#v-project button")].some(r => r.textContent.includes("homed-1 세션"))`, 15_000);
		await page.run(`[...document.querySelectorAll("#v-project button")].find(r => r.textContent.includes("homed-1 세션")).click()`);
		await page.waitFor(`current === "chat" && target === ${JSON.stringify(homed)}`, 10_000);
		await page.waitFor(`document.querySelector("#tl").textContent.includes("예전에 끝낸 정리예요")`, 20_000);
		expect(await page.ev<string>(`document.querySelector("#tl").textContent`)).not.toContain("안 읽은 글 둘");
	}, 60_000);

	test("a thread's answer comes to its project's chat, which its row opens", async () => {
		const project = `${T}@${chatTag("ch:900002")}`;
		await openProject("채널 프로젝트 2");
		await page.waitFor(`[...document.querySelectorAll("#v-project button")].some(r => r.textContent.includes("가격 조사"))`, 15_000);
		await page.run(`[...document.querySelectorAll("#v-project button")].find(r => r.textContent.includes("가격 조사")).click()`);
		await page.waitFor(`current === "chat" && target === ${JSON.stringify(project)}`, 10_000);
		await send(a, "/api/send", { target: "th:910001", text: "스레드에서 답해요" });
		await page.waitFor(`document.querySelector("#tl").textContent.includes("스레드에서 답해요")`, 20_000);
		await type("프로젝트에 물어요");
		await until("컴퓨터A has it in that project", async () => (await a.api<{ events: Array<{ kind: string; text?: string }> }>("/api/history?target=ch:900002")).events.some(e => e.kind === "message" && e.text?.includes("프로젝트에 물어요")));
	}, 60_000);
});

/** What 컴퓨터A's own bell counts (web/js/31-notices-screen.js nscUnreadIn): its listed notices that are unread. */
const unreadOnA = async () => (await a.api<{ items: Array<Card & { read: boolean; cls?: string; dismissed?: boolean }> }>("/api/notices?limit=300")).items.filter(n => n.cls !== "log" && !n.dismissed && !n.read);
const bell = () => page.ev<string>(`document.querySelector("#bell-n").hidden ? "0" : document.querySelector("#bell-n").textContent`);
const noticeOn = async (g: Gateway, text: string) => (await g.api<{ items: Array<Card & { text: string; read: boolean; handled?: string | null }> }>("/api/notices?limit=300")).items.find(n => n.title.includes(text) || n.text.includes(text));

describe("컴퓨터A's home and alerts on 컴퓨터B", () => {
	test("홈 asks 컴퓨터A's question and takes the answer, and lists what runs there, with this computer's own home", async () => {
		await longJob();
		await send(a, "/api/send", { target: "chat", text: ask("이사 날짜 · 언제 할까요?") });
		await page.run(`relayShow(${JSON.stringify(T)}, "컴퓨터A", "home")`);
		await page.waitFor(`current === "home" && document.querySelector("#home-hub")?.textContent.includes("이사 날짜")`, 20_000);
		expect(await page.ev<string>(`document.querySelector('.hneeds').textContent`)).toContain("이사 날짜");
		await page.waitFor(`document.querySelector('#home-cards .hn[data-k="running"]')?.textContent.includes("오래 걸리는 일")`, 20_000);
		expect(await page.ev<string>(`document.querySelector("#v-home").innerText`)).not.toMatch(/읽기 전용|디스크 여유/);
		await shot("home-1280");
		await page.run(`[...document.querySelectorAll("#home-hub .hub-row, #home-hub [data-id]")].find(r => r.textContent.includes("이사 날짜")).click()`);
		await page.waitFor(`document.querySelector('#home-hub .hub-choice[data-n="2"]')`, 5_000);
		await page.run(`document.querySelector('#home-hub .hub-choice[data-n="2"]').click()`);
		await page.run(`document.querySelector("#home-hub .hub-btn-q-done").click()`);
		const card = await until("the answer", async () => { const c = await cardOnA("이사 날짜 · 언제 할까요?"); return c?.decision?.state === "answered" && c; });
		expect(card.decision!.answer).toContain("2) 내일 아침");
		await page.waitFor(`!document.querySelector(".hneeds").textContent.includes("이사 날짜")`, 15_000);
	}, 90_000);

	test("the bell and 알림 are 컴퓨터A's: the same count, the same list, and ✕ and 모두 읽음 are done there; 컴퓨터B's own come back with it", async () => {
		await send(a, "/api/send", { target: "alert", text: "[fail] 백업을 못 했어요" });
		await send(b, "/api/send", { target: "alert", text: "[fail] 컴퓨터B의 일이에요" });
		await page.run(`relayShow(${JSON.stringify(T)}, "컴퓨터A", "home"); go("notices")`);
		await page.waitFor(`current === "notices" && document.querySelector("#v-notices").textContent.includes("백업을 못 했어요")`, 90_000);
		expect(await bell()).toBe(String((await unreadOnA()).length));
		expect(await page.ev<string>(`document.querySelector("#v-notices").textContent`)).not.toContain("컴퓨터B의 일이에요");
		await shot("notices-1280");
		await page.run(`[...document.querySelectorAll("#v-notices .nsc-r")].find(r => r.textContent.includes("백업을 못 했어요")).querySelector(".nsc-x").click()`);
		await until("컴퓨터A handled it", async () => !!(await noticeOn(a, "백업을 못 했어요"))?.handled);
		await page.run(`[...document.querySelectorAll("#v-notices button")].find(x => x.textContent === TX("misc.nsc.read_all")).click()`);
		const left = await until("컴퓨터A read all but the questions that wait", async () => { const u = await unreadOnA(); return u.every(n => n.decision?.state === "open") && u; });
		await page.waitFor(`document.querySelector("#bell-n").textContent === "${left.length}"`, 15_000);
		expect((await noticeOn(b, "컴퓨터B의 일이에요"))!.read).toBe(false);
		await page.run(`relayLeave()`);
		await page.waitFor(`!relayCur() && !document.querySelector("#bell-n").hidden`, 15_000);
		await page.run(`go("notices")`);
		await page.waitFor(`document.querySelector("#v-notices").textContent.includes("컴퓨터B의 일이에요") && !document.querySelector("#v-notices").textContent.includes("백업을 못 했어요")`, 15_000);
	}, 180_000);
});

type Mon = { name: string; watch?: string; schedule?: string; last_run?: string; last_result?: string; paused?: boolean; every?: string };
const monsOf = async (g: Gateway) => (await g.api<{ items: Mon[] }>("/api/monitors")).items;
const monOn = async (g: Gateway, name: string) => (await monsOf(g)).find(m => m.name === name);
/** 컴퓨터A's 모니터링 on 컴퓨터B with the monitor `name` open. */
const openMonitor = async (name?: string) => {
	await page.run(`relayShow(${JSON.stringify(T)}, "컴퓨터A", "monitoring")`);
	await page.waitFor(`current === "monitoring" && relayCur() === ${JSON.stringify(T)}`, 10_000);
	if (!name) return;
	await page.waitFor(`monItems().some(i => i.name === ${JSON.stringify(name)} && (i.mon.watch || i.mon.schedule))`, 20_000);
	await page.run(`go("monitoring", monItems().find(i => i.name === ${JSON.stringify(name)}).key)`);
	await page.waitFor(`document.querySelector("#mon-head")?.textContent.includes(${JSON.stringify(name)})`, 10_000);
};
const setting = (key: string) => `document.querySelector('#app-sw [data-setting="${key}"]')`;

describe("컴퓨터A's monitors on 컴퓨터B", () => {
	test("모니터링 lists all of 컴퓨터A's, more than a status line holds, and none of 컴퓨터B's", async () => {
		for (let i = 1; i <= 24; i++) await send(a, "/api/watches", { name: `check-${i}`, label: `점검 ${i}`, command: "echo same", every_minutes: 600 });
		await send(a, "/api/watches", { name: "count-up", label: "횟수 세기", command: `echo x >> ${join(work, "runs")}; echo same`, every_minutes: 600 });
		await send(a, "/api/watches", { name: "gated", label: "승인 받는 확인", command: `echo x >> ${join(work, "gated")}`, every_minutes: 600, approval_minutes: 10 });
		await send(a, "/api/schedules", { name: "아침 정리", text: "아침에 할 일을 알려 주세요", kind: "owner", at: new Date(Date.now() + 86_400_000).toISOString(), every_minutes: 1440 });
		await send(a, "/api/watches", { name: "broken", label: "고장 난 확인", command: "exit 1", every_minutes: 600 });
		await send(b, "/api/watches", { name: "own-check", label: "컴퓨터B의 확인", command: "echo b", every_minutes: 600 });
		const want = (await monsOf(a)).map(m => m.name).sort();
		await openMonitor();
		await page.waitFor(`monItems().filter(i => i.mon).length === ${want.length}`, 20_000);
		expect((await page.ev<string[]>(`monItems().filter(i => i.mon).map(i => i.name)`)).sort()).toEqual(want);
		await page.run(`document.querySelector('#mon-side .cv-row[data-k^="fold:"]').click()`);
		await page.waitFor(`document.querySelector("#mon-side").textContent.includes("횟수 세기")`, 5_000);
		const shown = await page.ev<string>(`document.querySelector("#v-monitoring").innerText`);
		expect(shown).not.toMatch(/컴퓨터B의 확인|읽기 전용|잔디|JANDI/);
		await shot("monitoring-1280");
	}, 90_000);

	test("지금 확인 runs it once on 컴퓨터A and shows how it went; one that waits for an approval has no button and is not run when asked", async () => {
		const runs = async (f: string) => (await Bun.file(join(work, f)).text().catch(() => "")).split("\n").filter(Boolean).length;
		await until("the first round is over", async () => !!(await monOn(a, "횟수 세기"))?.last_run);
		const before = await runs("runs"), was = (await monOn(a, "횟수 세기"))!.last_run;
		await openMonitor("횟수 세기");
		await page.run(`document.querySelector("#v-monitoring .mon-run").click()`);
		await until("컴퓨터A ran it", async () => (await monOn(a, "횟수 세기"))!.last_run !== was);
		const now = (await monOn(a, "횟수 세기"))!.last_run;
		await page.waitFor(`NM.items.find(m => m.watch === "count-up").last_run === ${JSON.stringify(now)}`, 20_000);
		expect(await runs("runs")).toBe(before + 1);
		await shot("monitor-1280");
		await openMonitor("승인 받는 확인");
		expect(await page.ev<boolean>(`!!document.querySelector("#v-monitoring .mon-run, #v-monitoring .mon-recheck, #v-monitoring [data-as-more]")`)).toBe(false);
		const gated = await runs("gated");
		await page.run(`window.gatedRun = ""; rvmCall(relayCur(), "/api/watches/gated/run", "POST", {}).then(() => { window.gatedRun = "ran"; }, e => { window.gatedRun = e.message; })`);
		await page.waitFor(`window.gatedRun`, 15_000);
		expect(await page.ev<string>(`window.gatedRun`)).toContain("그 컴퓨터에서 직접");
		expect(await runs("gated")).toBe(gated);
	}, 120_000);

	test("a quick instruction about a failing monitor goes to 컴퓨터A's chat with the monitor's name, not to 컴퓨터B", async () => {
		const said = async (g: Gateway) => (await g.api<{ events: Array<{ kind: string; text?: string }> }>("/api/history?target=main")).events.filter(e => e.kind === "message" && e.text?.includes("고장 난 확인"));
		await openMonitor("고장 난 확인");
		await page.waitFor(`document.querySelector("#v-monitoring .mon-chips [data-chip]")`, 20_000);
		expect(await page.ev<string>(`document.querySelector("#mon-side .cn-tag")?.textContent || ""`)).not.toContain("pcb");
		await page.run(`document.querySelector("#v-monitoring .mon-chips [data-chip]").click()`);
		await until("컴퓨터A has it", async () => (await said(a)).length === 1);
		expect(await said(b)).toEqual([]);
		expect(await page.ev<string>(`target`)).toBe(T);
	}, 60_000);

	test("its settings are read and changed there, and 삭제 deletes it there", async () => {
		await openMonitor("횟수 세기");
		await page.run(`document.querySelector("#v-monitoring [data-as-more]").click()`);
		await page.waitFor(setting("enabled"), 20_000);
		expect(await page.ev<boolean>(`!!${setting("to")}`)).toBe(false);
		await shot("monitor-settings-1280");
		await page.run(`${setting("enabled")}.querySelector("[role=switch]").click()`);
		await until("컴퓨터A paused it", async () => (await monOn(a, "횟수 세기"))?.paused === true);
		await page.waitFor(`${setting("enabled")}.querySelector("[role=switch]").getAttribute("aria-checked") === "false"`, 15_000);
		expect((await monOn(b, "컴퓨터B의 확인"))?.paused).toBeUndefined();
		await page.run(`document.querySelector("#app-sw [data-as-rm]").click()`);
		await page.waitFor(`document.querySelector('#app-sw [data-as-rm="go"]')`, 5_000);
		await page.run(`document.querySelector('#app-sw [data-as-rm="go"]').click()`);
		await until("컴퓨터A deleted it", async () => !(await monOn(a, "횟수 세기")));
		await page.waitFor(`!monItems().some(i => i.name === "횟수 세기") && !ASC.h && MON.list`, 15_000);
		await openMonitor("아침 정리");
		await page.run(`document.querySelector("#v-monitoring [data-as-more]").click()`);
		await page.waitFor(setting("enabled"), 20_000);
		await page.run(`${setting("enabled")}.querySelector("[role=switch]").click()`);
		await until("컴퓨터A paused the schedule", async () => (await monOn(a, "아침 정리"))?.paused === true);
		expect(await page.ev<boolean>(`Object.keys(AS.by).some(asOwn)`)).toBe(true);
		await page.run(`relayShow("relay:jandi:pcc", "컴퓨터C", "monitoring")`);
		await page.waitFor(`NM.pc === "relay:jandi:pcc"`, 5_000);
		expect(await page.ev<boolean>(`Object.keys(AS.by).some(asOwn)`)).toBe(false);
		await page.run(`relayLeave()`);
		await page.run(`go("monitoring", "list")`);
		await page.waitFor(`monItems().some(i => i.name === "컴퓨터B의 확인") && !monItems().some(i => i.name === "점검 1")`, 15_000);
	}, 120_000);
});

describe("leaving 컴퓨터A while something is on its way", () => {
	test("what was asked of 컴퓨터A's monitor is done there, not to the monitor of the same name on 컴퓨터B", async () => {
		type Field = { key: string; value: unknown };
		const values = async (g: Gateway) => Object.fromEntries((await g.api<{ fields: Field[] }>("/api/watches/shared/settings")).fields.map(f => [f.key, f.value]));
		for (const g of [a, b]) await send(g, "/api/watches", { name: "shared", label: "둘 다 있는 확인", command: "echo same", every_minutes: 600 });
		await openChat();
		await page.waitFor(`Date.now() - (RVM.asked[${JSON.stringify(T)}] || 0) > RVM_ENTER_MS`, 15_000);   // opening the screen asks for the list again, but not at once
		await openMonitor("둘 다 있는 확인");
		await page.run(`document.querySelector("#v-monitoring [data-as-more]").click()`);
		await page.waitFor(setting("push"), 20_000);
		jandi.state.held = true;
		for (const key of ["enabled", "push"]) await page.run(`${setting(key)}.querySelector("[role=switch]").click()`);
		await page.run(`relayLeave()`);
		await page.waitFor(`!NM.other && NM.loaded`, 10_000);
		jandi.release();
		await until("컴퓨터A changed both", async () => { const v = await values(a); return v.enabled === false && v.push === false; }, 30_000);
		expect(await values(b)).toMatchObject({ enabled: true, push: true });
	}, 90_000);

	test("컴퓨터B's own alerts that come late do not take the place of 컴퓨터A's", async () => {
		await send(b, "/api/send", { target: "alert", text: "[fail] 늦게 온 컴퓨터B의 일이에요" });
		await page.run(`relayShow(${JSON.stringify(T)}, "컴퓨터A", "notices")`);
		await page.waitFor(`current === "notices" && NT.loaded && relayCur() === ${JSON.stringify(T)}`, 20_000);
		const late = Promise.withResolvers<void>();
		Object.assign(front.slow, { path: "/api/notices", until: late.promise });
		await reload();
		await page.waitFor(`typeof RVN === "object" && ntOther && NT.loaded && ntLoads > 0`, 20_000);
		late.resolve();
		front.slow.path = undefined;
		await page.waitFor(`ntLoads === 0`, 10_000);
		expect(await page.ev<string>(`JSON.stringify(NT.items)`)).not.toContain("늦게 온 컴퓨터B의 일이에요");
	}, 90_000);
});

describe("the command search on 컴퓨터B while 컴퓨터A is chosen", () => {
	const palette = async (text: string) => {
		await page.run(`document.querySelector("dialog.pal")?.close()`);
		await page.waitFor(`!document.querySelector("dialog.pal")`, 5_000);
		await page.run(`openPalette(); { const i = document.querySelector(".pal-in"); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event("input")); }`);
	};
	const enter = () => page.run(`document.querySelector(".pal-in").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`);
	const card = `document.querySelector(".pal-out .pal-res .tag, .pal-out .pal-facts, .pal-out .pal-res.err")`;

	test("a command runs on 컴퓨터A and its card is shown; a login is neither offered nor sent", async () => {
		await longJob();
		await openChat();
		await palette("/lanes");
		await enter();
		await page.waitFor(`document.querySelector(".pal-out .pal-facts")?.textContent.includes("오래 걸리는 일")`, 20_000);
		await shot("command-1280");
		await palette("");
		expect(await page.ev<string>(`document.querySelector(".pal-list").textContent`)).not.toMatch(/\/login|\/logout|\/account|\/terminal/);
		const from = jandi.lines.length;
		await palette("/logout acme");
		await enter();
		await page.waitFor(card, 10_000);
		expect(await page.ev<string>(`document.querySelector(".pal-out").textContent`)).toContain("컴퓨터A에서 직접");
		expect(jandi.lines.slice(from).filter(l => l.body.includes("logout"))).toEqual([]);
	}, 90_000);

	test("a session of 컴퓨터A is found by name and opened, and /stop ends it there", async () => {
		await longJob();
		await openChat();
		await page.waitFor(`rvcSessions().some(s => s.name === "long-job" && s.chat)`, 100_000);   // a session that starts is told within the room's allowance of lines
		await palette("오래 걸리는");
		await page.waitFor(`[...document.querySelectorAll(".pal-i")].some(r => r.textContent.includes("오래 걸리는 일"))`, 15_000);
		await page.run(`[...document.querySelectorAll(".pal-i")].find(r => r.textContent.includes("오래 걸리는 일")).click()`);
		await page.waitFor(`target === ${JSON.stringify(LONG)}`, 10_000);
		await palette("/stop long-job");
		await enter();
		await page.waitFor(card, 15_000);
		expect(await page.ev<string>(`document.querySelector(".pal-out").textContent`)).toContain("오래 걸리는 일");
		await until("컴퓨터A stopped the session", async () => (await runOnA("lane:long-job"))?.kind !== "working", 30_000);
		await page.run(`document.querySelector("dialog.pal").close()`);
	}, 180_000);

	test("an agent of 컴퓨터B cannot run a command, a monitor or a deletion on 컴퓨터A", async () => {
		const from = jandi.lines.length;
		for (const act of [{ action: "command", c: "main", text: "/status" }, { action: "monitor", c: "main", op: "remove", kind: "watch", mon: "check-1" }]) {
			const r = await fetch(`${b.base}/api/relay/jandi/pca/act`, { method: "POST", headers: { "x-dotz-token": b.token, "Content-Type": "application/json" }, body: JSON.stringify(act) });
			expect(r.status).toBe(403);
		}
		expect(jandi.lines.slice(from).filter(l => l.body.includes("#dotz-act.v1"))).toEqual([]);
		expect(await monOn(a, "점검 1")).toBeDefined();
	}, 30_000);
});

describe("a change made on 컴퓨터B", () => {
	test("a description typed on the project screen is what 컴퓨터A then has, and the list shows it without waiting for the half-hourly status", async () => {
		const p = own.find(x => x.key.includes("/pinned-"))!;
		await openProject(p.name);
		await page.run(`rvpAsk(PM.key, { op: "set", field: "purpose", value: "컴퓨터B에서 고친 설명이에요" }).then(pmLoad)`);
		await page.waitFor(`PM.D.record.purpose === "컴퓨터B에서 고친 설명이에요"`, 15_000);
		expect((await onA(p.key)).record?.purpose).toBe("컴퓨터B에서 고친 설명이에요");
		await openList();
		await page.waitFor(`[...document.querySelectorAll("#v-projects .pl-row")].some(r => r.textContent.includes("컴퓨터B에서 고친 설명이에요"))`, 20_000);
	}, 60_000);

	test("while the room swallows the request the screen says it was sent and keeps saying the old value, never that it is done", async () => {
		const p = own.find(x => x.key.includes("/worked-"))!;
		await openProject(p.name);
		jandi.state.lost = true;
		await page.run(`rvpAsk(PM.key, { op: "set", field: "purpose", value: "사라진 요청" }).then(pmLoad)`);
		await page.waitFor(`document.querySelector("#v-project").textContent.includes(TX("relay.write_sent", { pc: "컴퓨터A" }))`, 10_000);
		expect(await page.ev<string>(`PM.D.record.purpose || ""`)).not.toBe("사라진 요청");
		expect((await onA(p.key)).record?.purpose).toBeUndefined();
		jandi.state.lost = false;
	}, 40_000);
});

describe("a change made on 컴퓨터A", () => {
	test("reaches the list open on 컴퓨터B within a couple of minutes, not half an hour", async () => {
		await openList();
		await page.waitFor(`document.querySelectorAll("#v-projects .pl-row").length >= ${own.length}`, 15_000);
		await a.api("/api/projects", { method: "PUT", body: JSON.stringify({ key: "ch:900003", title: "컴퓨터A에서 바꾼 이름" }) });
		await page.waitFor(`[...document.querySelectorAll("#v-projects .pl-n")].some(n => n.textContent === "컴퓨터A에서 바꾼 이름")`, 110_000);
	}, 120_000);
});

describe("컴퓨터A's settings on 컴퓨터B", () => {
	test("설정 opens 컴퓨터A's and an alert switch turned there is turned on 컴퓨터A, not on 컴퓨터B", async () => {
		const classes = async (g: Gateway) => (await g.api<{ classes: Record<string, boolean> }>("/api/push/classes")).classes;
		const [wasA, wasB] = [await classes(a), await classes(b)];
		await page.run(`relayShow(${JSON.stringify(T)}, "컴퓨터A", "notifications")`);
		await page.waitFor(`current === "notifications" && document.querySelector('#v-notifications [data-notify=news] .hs-sw') && document.querySelector("#v-notifications").textContent.includes("컴퓨터A 설정")`, 20_000);
		await page.run(`document.querySelector('#v-notifications [data-notify=news] .hs-sw').click()`);
		await page.waitFor(`document.querySelector('#v-notifications [data-notify=news] .hs-sw').getAttribute("aria-checked") === "${!wasA.news}"`, 15_000);
		expect(await classes(a)).toEqual({ ...wasA, news: !wasA.news });
		expect(await classes(b)).toEqual(wasB);
	}, 60_000);
});
