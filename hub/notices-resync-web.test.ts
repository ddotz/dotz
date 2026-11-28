import { afterAll, afterEach, expect, test } from "bun:test";
import { cardBlock } from "./choices.ts";
import { emit } from "./events.ts";
import { listNotices, resetNoticesForTest, unreadCount } from "./notices.ts";
import { ev, fakeHub, idleState, json, waitFor } from "./test-web.ts";

// A stream gap that cannot be replayed (web/js/99-boot.js reset): the notice list is read again, since one card closing while another opens
// leaves the unread count ntSync compares unchanged.
const card = (subject: string) => cardBlock({ subject, question: "진행할까요?", evidence: [`${subject} 근거 줄이에요.`], options: [{ name: "진행", result: "바로 해요" }, { name: "보류", result: "그대로 둬요" }] });
const post = (subject: string) => emit("outbox", { ts: new Date().toISOString(), kind: "out", source: "gateway", target: "alert", text: card(subject) });
const reset = (id: string) => { for (const c of hub.streams) c.enqueue(new TextEncoder().encode(`event: reset\nid: ${id}\ndata: {}\n\n`)); };
const hub = fakeHub({
	stream: "fake",
	state: () => idleState({ notices_unread: unreadCount() }),
	api: (req, url) => (url.pathname === "/api/notices" && req.method === "GET" ? json(listNotices(300, true)) : undefined),
});
afterEach(() => hub.release());
afterAll(() => hub.stop());

test("after a stream reset the open cards are the gateway's, also when the unread count did not change", async () => {
	resetNoticesForTest();
	post("항목A");
	const opened = hub.nextStream();
	const v = await hub.view({}, "/#chat");
	await waitFor(v, `typeof NT === "object" && NT.loaded && NT.items.some(n => n.decision)`);
	await opened;
	reset("r1");
	const before = await ev(v, `NT.items.filter(n => n.decision && n.decision.state === "open").map(n => n.title)`);
	resetNoticesForTest();
	post("항목B");
	reset("r2");
	await waitFor(v, `NT.items.some(n => n.title.includes("항목B"))`);
	expect([before, await ev(v, `NT.items.filter(n => n.decision && n.decision.state === "open").map(n => n.title)`)]).toEqual([[expect.stringContaining("항목A")], [expect.stringContaining("항목B")]]);
});
