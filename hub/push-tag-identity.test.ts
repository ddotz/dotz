import { expect, test } from "bun:test";
import { NOTICE_KIND_NAMES } from "./notice-kinds.ts";
import { emit } from "./events.ts";
import { allNotices, dismissNotice, resetNoticesForTest } from "./notices.ts";
import { classify, noticePush, staleTags } from "./push.ts";

const events = (nk: string, second: number) => [
	{ ts: `2031-01-01T00:00:0${second}.000Z`, kind: "out", source: "gateway", target: "alert", text: "[fail] 곧 시작: 11/28 18:00 ~ 19:00 · 회의", nk },
	{ ts: `2031-01-01T00:00:0${second}.100Z`, kind: "out", source: "orchestrator", target: "web", text: "[done] 끝냈어요", nk },
	{ ts: `2031-01-01T00:00:0${second}.200Z`, kind: "lane_report", source: "lane:x1", lane: "x1", text: "[done] 끝냈어요", nk },
];

test("an event that names its kind never gets a notification tag built from a missing id", () => {
	const tags = NOTICE_KIND_NAMES.flatMap(nk => events(nk, 1).map(e => classify(e as never, 999_999)?.tag ?? ""));
	expect(tags.filter(t => t.includes("undefined"))).toEqual([]);
});

test("a reminder posted to 알림 as a monitor report notifies once, from its bell row, and two of them are two notifications", () => {
	resetNoticesForTest();
	const [first] = events("watch", 1), [second] = events("watch", 2);
	expect([classify(first as never), classify(second as never)]).toEqual([undefined, undefined]);
	emit("outbox", first!);
	emit("outbox", { ...second!, text: "[fail] 곧 시작: 11/28 20:00 ~ 21:00 · 저녁" });
	const tags = allNotices().filter(n => n.text.includes("곧 시작")).map(n => noticePush(n)?.tag);
	expect(tags).toHaveLength(2);
	expect(new Set(tags).size).toBe(2);
	expect(tags.every(t => t?.startsWith("watch:") && !t.includes("undefined"))).toBe(true);
});

test("a bell row read or swiped away takes its own phone notification back, and so does opening a mail", () => {
	resetNoticesForTest();
	emit("outbox", { ts: "2031-02-01T00:00:00.000Z", kind: "out", source: "gateway", target: "alert", text: "[fail] 백업이 실패했어요" });
	const n = allNotices().find(i => i.text.includes("백업이 실패했어요"))!;
	const tag = noticePush(n)!.tag;
	expect(tag).toStartWith("alert:");
	expect(staleTags({ kind: "notice_read", ids: [n.id] })).toEqual([tag]);
	expect(dismissNotice(n.id).ok).toBe(true);
	expect(staleTags({ kind: "notice_dismiss", id: n.id })).toEqual([`decision:${n.id}`, tag]);
	expect(staleTags({ kind: "read", target: "mail:inbox-1" })).toEqual(["watch:mail:inbox-1"]);
});

test("a calendar reminder is news, not a warning, and the same title twice in a day is told twice", async () => {
	resetNoticesForTest();
	const { alert } = await import("./outbound.ts");
	const { classOfNotice } = await import("./notice-class.ts");
	alert("곧 시작: 11/28 10:00 ~ 11:00 · 주간 회의", "watch");
	alert("곧 시작: 11/28 15:00 ~ 16:00 · 주간 회의", "watch");
	const told = allNotices().filter(n => n.text.includes("주간 회의"));
	expect(told.map(n => [n.title, classOfNotice(n).cls, n.read])).toEqual([["일정", "news", false], ["일정", "news", false]]);
	expect(new Set(told.map(n => noticePush(n)?.tag)).size).toBe(2);
});
