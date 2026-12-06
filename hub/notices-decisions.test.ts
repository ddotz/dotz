import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, statSync, truncateSync } from "node:fs";
import { paths } from "./config.ts";
import { emit } from "./events.ts";
import { listNotices, resetNoticesForTest } from "./notices.ts";
import { items, reconcileStored } from "./notices-store.ts";

const outboxSize = existsSync(paths.outbox) ? statSync(paths.outbox).size : 0;
afterAll(() => {
	if (existsSync(paths.outbox)) truncateSync(paths.outbox, outboxSize);
});

const ts = () => new Date().toISOString();
const send = (text: string) => emit("outbox", { ts: ts(), kind: "out", source: "orchestrator", target: "web", text });
const cards = () => listNotices().items.filter(n => n.decision && !n.dismissed);

beforeEach(resetNoticesForTest);

test("send approval card with 정할 것 prose and bullet list produces ONE send card with full options and zero 0-option phantom card", () => {
	send(
		[
			"[ask] 답장 초안을 확인해 주세요.",
			"> 받는이: partner@example.com",
			"> 제목: Re: 자료 요청",
			">",
			"> 요청하신 자료는 확인 후 다시 안내드리겠습니다.",
			">",
			"> 정할 것:",
			"> - 파일 첨부 여부",
			"",
			"정할 것:",
			"없으면 파일을 추가할지 거절할지 정해주세요.",
			"- 파일 추가해서 보내기",
			"- 거절 메일로 보내기",
			"",
			"결정: 이 답장 보낼까요? (R76E20D)",
			"**1) 보내기**",
			"그대로 보내요",
			"**2) 고치기 …**",
			"무엇을 고칠지 알려 주세요",
			"**3) 보내지 않기**",
			"보내지 않아요",
			"**4) 답장 안 함**",
			"답장하지 않아요",
		].join("\n"),
	);
	const got = cards();
	expect(got.length).toBe(1);
	expect(got[0]!.decision!.kind).toBe("send");
	expect(got[0]!.decision!.draft?.ref).toBe("R76E20D");
	expect(got[0]!.decision!.options.map(o => o.label)).toEqual(["보내기", "고치기", "보내지 않기", "답장 안 함"]);
});

test("reconcileStored dismisses a legacy 0-option send card when another open card already owns its draft.ref with options", () => {
	const at = ts();
	items.push(
		{
			id: "real0001",
			ts: at,
			updated: at,
			at,
			kind: "decision",
			tone: "ask",
			title: "이 답장 보낼까요? (R76E20D)",
			text: "초안",
			open: "mail:m1",
			src: "mail:m1",
			key: "dec:mail:m1:real",
			read: false,
			decision: {
				kind: "send",
				state: "open",
				to: "mail:m1",
				group: 2,
				place: 0,
				draft: { toLabel: "받는이", to: "partner@example.com", body: "안녕하세요.", ref: "R76E20D" },
				options: [
					{ n: 1, label: "보내기", desc: "그대로 보내요" },
					{ n: 2, label: "고치기", desc: "수정", detail: true },
					{ n: 3, label: "보내지 않기", desc: "보내지 않아요" },
				],
			},
		},
		{
			id: "76e20d3c",
			ts: at,
			updated: at,
			at,
			kind: "decision",
			tone: "ask",
			title: "없으면 파일을 추가할지 거절할지 정해주세요",
			text: "초안",
			open: "mail:m1",
			src: "mail:m1",
			key: "dec:mail:m1:phantom",
			read: false,
			decision: {
				kind: "send",
				state: "open",
				to: "mail:m1",
				group: 2,
				place: 1,
				draft: { toLabel: "받는이", to: "partner@example.com", body: "안녕하세요.", ref: "R76E20D" },
				options: [],
			},
		},
	);
	reconcileStored();
	const open = items.filter(n => n.decision?.state === "open" && !n.dismissed);
	expect(open.map(n => n.id)).toEqual(["real0001"]);
	const phantom = items.find(n => n.id === "76e20d3c")!;
	expect(phantom.dismissed).toBe(true);
	expect(phantom.decision!.state).toBe("answered");
	expect(phantom.decision!.resolved).toBe(true);
});

test("reconcileStored restores DRAFT_OPTIONS on an orphan legacy 0-option send card so it never traps the owner", () => {
	const at = ts();
	items.push({
		id: "76e20d3d",
		ts: at,
		updated: at,
		at,
		kind: "decision",
		tone: "ask",
		title: "이 답장 보낼까요? (RORPHAN1)",
		text: "초안\n**1) 보내기**\n**2) 고치기**\n**3) 보내지 않기**",
		open: "mail:m2",
		src: "mail:m2",
		key: "dec:mail:m2:orphan",
		read: false,
		decision: {
			kind: "send",
			state: "open",
			to: "mail:m2",
			group: 1,
			place: 0,
			draft: { toLabel: "받는이", to: "partner@example.com", body: "안녕하세요.", ref: "RORPHAN1" },
			options: [],
		},
	});
	reconcileStored();
	const card = items.find(n => n.id === "76e20d3d")!;
	expect(card.dismissed).toBeUndefined();
	expect(card.decision!.state).toBe("open");
	expect(card.decision!.options.map(o => o.label)).toEqual(["보내기", "고치기", "보내지 않기"]);
});
