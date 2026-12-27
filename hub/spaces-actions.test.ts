import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLedger, localDate } from "./ledger.ts";
import { getThread } from "./net-a2a.ts";
import {
	approveContact,
	buildInviteAccept,
	createInvite,
	parseInviteCode,
	receiveInviteAccept,
	setContactBlocked,
} from "./net-contacts.ts";
import { SpaceError } from "./spaces.ts";
import { executeSpaceAction, type SpaceActionRequest } from "./spaces-actions.ts";

let dir = "";
let extraDirs: string[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-spaces-actions-test-"));
	extraDirs = [];
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	for (const d of extraDirs) rmSync(d, { recursive: true, force: true });
});

function setupPeerContact(state: "pending" | "active" | "blocked"): string {
	const peerDir = mkdtempSync(join(tmpdir(), "dotz-spaces-actions-peer-"));
	extraDirs.push(peerDir);
	const inv = createInvite(dir, { directUrl: "https://host.example.test" });
	const parsed = parseInviteCode(inv.code);
	const accepted = buildInviteAccept(peerDir, parsed, { directUrl: "https://peer.example.test" });
	const received = receiveInviteAccept(dir, accepted.req);
	if (state === "active") approveContact(dir, received.userId);
	if (state === "blocked") {
		approveContact(dir, received.userId);
		setContactBlocked(dir, received.userId, true);
	}
	return received.userId;
}

test("create_ledger opens a real ledger item, broadcasts, and appends audit jsonl", async () => {
	const events: unknown[] = [];
	const res = await executeSpaceAction({
		dataDir: dir,
		spaceId: "laptop-compare",
		spaceTitle: "노트북 비교",
		action: {
			kind: "create_ledger",
			title: "맥북 에어 최종 선택",
			detail: "가격 159만원 · 점수 9.2",
			due: "2026-06-15",
			itemId: "opt-1",
		},
		broadcast: ev => events.push(ev),
	});

	expect(res.ok).toBe(true);
	expect(res.kind).toBe("create_ledger");
	expect(res.refId).toBeTruthy();
	expect(res.summary).toContain("맥북 에어 최종 선택");

	const store = createLedger({ file: join(dir, "ledger.json"), now: () => Date.now() });
	const items = store.list();
	expect(items.length).toBe(1);
	expect(items[0]?.id).toBe(res.refId);
	expect(items[0]?.what).toBe("[스페이스: 노트북 비교] 맥북 에어 최종 선택");
	expect(items[0]?.due).toBe("2026-06-15");
	expect(items[0]?.next).toBe("가격 159만원 · 점수 9.2");
	expect(items[0]?.state).toBe("open");
	expect(items[0]?.source).toEqual({ kind: "conversation", ref: "space:laptop-compare" });
	expect(events.length).toBe(1);

	const audit = readFileSync(join(dir, "spaces", "laptop-compare", "actions.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map(l => JSON.parse(l) as Record<string, unknown>);
	expect(audit.length).toBe(1);
	expect(audit[0]?.kind).toBe("create_ledger");
	expect(audit[0]?.refId).toBe(res.refId);
	expect(audit[0]?.itemId).toBe("opt-1");
});

test("schedule_reminder defaults due date to tomorrow and broadcasts event", async () => {
	const events: Record<string, unknown>[] = [];
	const expectedDefault = localDate(Date.now(), 1);
	const res = await executeSpaceAction({
		dataDir: dir,
		spaceId: "tokyo-trip",
		spaceTitle: "도쿄 일정",
		action: {
			kind: "schedule_reminder",
			title: "도쿄 여행 준비 점검",
		},
		broadcast: ev => events.push(ev as Record<string, unknown>),
	});

	expect(res.ok).toBe(true);
	expect(res.kind).toBe("schedule_reminder");
	expect(res.refId).toBeTruthy();
	expect(res.summary).toContain(expectedDefault);

	const store = createLedger({ file: join(dir, "ledger.json"), now: () => Date.now() });
	const item = store.list().find(x => x.id === res.refId);
	expect(item?.what).toBe("[리마인더 · 도쿄 일정] 도쿄 여행 준비 점검");
	expect(item?.due).toBe(expectedDefault);
	expect(item?.next).toBe("예정 일정 확인");
	expect(events.length).toBe(1);
	expect(events[0]?.action).toBe("schedule_reminder");
	expect(events[0]?.due).toBe(expectedDefault);
});

test("draft_mail builds approval-gated prompt without sending mail directly and records staged request", async () => {
	const prompts: string[] = [];
	const withSender = await executeSpaceAction({
		dataDir: dir,
		spaceId: "q4-review",
		spaceTitle: "Q4 리뷰",
		action: {
			kind: "draft_mail",
			title: "Q4 정산 확인 요청",
			to: "finance@example.org",
			detail: "첨부 표 검토 부탁드립니다.",
		},
		sendMessage: prompt => {
			prompts.push(prompt);
		},
	});

	expect(withSender.ok).toBe(true);
	expect(withSender.kind).toBe("draft_mail");
	expect(withSender.refId?.startsWith("draft_")).toBe(true);
	expect(prompts.length).toBe(1);
	expect(prompts[0]).toContain("[스페이스 요청] Q4 리뷰 기준으로 메일 초안을 작성해 주세요(발송 전 승인 필수)");
	expect(prompts[0]).toContain("finance@example.org");
	expect(prompts[0]).toContain("Q4 정산 확인 요청");

	const stagedOnly = await executeSpaceAction({
		dataDir: dir,
		spaceId: "q4-review",
		spaceTitle: "Q4 리뷰",
		action: {
			kind: "draft_mail",
			title: "후속 안내 초안",
		},
	});
	expect(stagedOnly.ok).toBe(true);
	expect(stagedOnly.refId?.startsWith("draft_")).toBe(true);

	const audit = readFileSync(join(dir, "spaces", "q4-review", "actions.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map(l => JSON.parse(l) as Record<string, unknown>);
	expect(audit.length).toBe(2);
	expect(audit[0]?.dispatched).toBe(true);
	expect(audit[1]?.dispatched).toBe(false);
});

test("share_to_peer enforces active contact and creates A2A proposal thread", async () => {
	await expect(
		executeSpaceAction({
			dataDir: dir,
			spaceId: "trip",
			spaceTitle: "여행",
			action: { kind: "share_to_peer", title: "일정 공유" },
		}),
	).rejects.toMatchObject({ name: "SpaceError", status: 400 });

	await expect(
		executeSpaceAction({
			dataDir: dir,
			spaceId: "trip",
			spaceTitle: "여행",
			action: { kind: "share_to_peer", title: "일정 공유", contactId: "dotz:missing" },
		}),
	).rejects.toMatchObject({ name: "SpaceError", status: 404 });

	const pendingId = setupPeerContact("pending");
	await expect(
		executeSpaceAction({
			dataDir: dir,
			spaceId: "trip",
			spaceTitle: "여행",
			action: { kind: "share_to_peer", title: "일정 공유", contactId: pendingId },
		}),
	).rejects.toMatchObject({ name: "SpaceError", status: 403 });

	const blockedId = setupPeerContact("blocked");
	await expect(
		executeSpaceAction({
			dataDir: dir,
			spaceId: "trip",
			spaceTitle: "여행",
			action: { kind: "share_to_peer", title: "일정 공유", contactId: blockedId },
		}),
	).rejects.toMatchObject({ name: "SpaceError", status: 403 });

	const activeId = setupPeerContact("active");
	const prompts: string[] = [];
	const res = await executeSpaceAction({
		dataDir: dir,
		spaceId: "trip",
		spaceTitle: "도쿄 일정",
		action: {
			kind: "share_to_peer",
			title: "1일차 동선 확정 제안",
			detail: "오전 10시 공항 출발 기준",
			contactId: activeId,
		},
		sendMessage: p => {
			prompts.push(p);
		},
	});

	expect(res.ok).toBe(true);
	expect(res.kind).toBe("share_to_peer");
	expect(res.refId?.startsWith("thr_")).toBe(true);
	const thread = getThread(dir, res.refId!);
	expect(thread).toBeDefined();
	expect(thread?.contactId).toBe(activeId);
	expect(thread?.entries[0]?.kind).toBe("proposal");
	expect(thread?.entries[0]?.text).toContain("1일차 동선 확정 제안");
	expect(prompts.length).toBe(1);
	expect(prompts[0]).toContain(res.refId!);
});

test("executeSpaceAction rejects invalid kind, empty/oversized title, bad due dates, and truncates long detail", async () => {
	const cases: unknown[] = [
		{ kind: "delete_all", title: "x" },
		{ kind: "create_ledger", title: "   " },
		{ kind: "create_ledger", title: "a".repeat(201) },
		{ kind: "create_ledger", title: "ok", due: "2026/05/01" },
		{ kind: "create_ledger", title: "ok", due: "2026-02-31" },
		{ kind: "create_ledger", title: "ok", due: "2026-13-01" },
	];

	for (const bad of cases) {
		try {
			await executeSpaceAction({
				dataDir: dir,
				spaceId: "s1",
				spaceTitle: "S1",
				action: bad as SpaceActionRequest,
			});
			throw new Error("expected SpaceError");
		} catch (err) {
			expect(err).toBeInstanceOf(SpaceError);
			expect((err as SpaceError).status).toBe(400);
		}
	}

	const longDetail = "가".repeat(1400);
	const res = await executeSpaceAction({
		dataDir: dir,
		spaceId: "s1",
		spaceTitle: "S1",
		action: { kind: "create_ledger", title: "제어\u0007문자\n제거", detail: longDetail },
	});
	const store = createLedger({ file: join(dir, "ledger.json"), now: () => Date.now() });
	const item = store.list().find(x => x.id === res.refId);
	expect(item?.what).toBe("[스페이스: S1] 제어 문자 제거");
	expect(item?.next?.length).toBe(1000);
});

test("executeSpaceAction wires addLedgerItem, addSchedule, deliverToPeer, and async sendMessage cleanly", async () => {
	const ledgerCalls: Array<{ what: string; source: { kind: "conversation"; ref: string }; due?: string; next?: string }> = [];
	const schedCalls: Array<{ name: string; text: string; at: string; kind: "owner" }> = [];
	const events: Record<string, unknown>[] = [];

	const ledRes = await executeSpaceAction({
		dataDir: dir,
		spaceId: "live-sp",
		spaceTitle: "라이브 스페이스",
		action: { kind: "create_ledger", title: "공유 원장 항목", due: "2027-01-15" },
		addLedgerItem: input => {
			ledgerCalls.push(input);
			return { id: "live-led-1" };
		},
	});
	expect(ledRes).toMatchObject({ ok: true, kind: "create_ledger", refId: "live-led-1" });
	expect(ledgerCalls).toHaveLength(1);
	expect(ledgerCalls[0]?.source).toEqual({ kind: "conversation", ref: "space:live-sp" });

	const remFuture = await executeSpaceAction({
		dataDir: dir,
		spaceId: "live-sp",
		spaceTitle: "도쿄 일정",
		action: { kind: "schedule_reminder", title: "출국 체크인", detail: "여권과 바우처 확인", due: "2099-05-10" },
		broadcast: ev => events.push(ev as Record<string, unknown>),
		addLedgerItem: input => {
			ledgerCalls.push(input);
			return { id: "live-led-2" };
		},
		addSchedule: input => {
			schedCalls.push(input);
			return { id: "sch-99", at: input.at };
		},
	});
	expect(remFuture).toMatchObject({ ok: true, kind: "schedule_reminder", refId: "live-led-2", scheduleId: "sch-99" });
	expect(schedCalls).toHaveLength(1);
	expect(schedCalls[0]?.kind).toBe("owner");
	expect(schedCalls[0]?.at.startsWith("2099-05-10T09:00:00")).toBe(true);
	expect(Number.isFinite(Date.parse(schedCalls[0]!.at))).toBe(true);
	expect(events.at(-1)?.scheduleId).toBe("sch-99");

	const today = localDate(Date.now(), 0);
	const beforeTodayCall = Date.now();
	const remToday = await executeSpaceAction({
		dataDir: dir,
		spaceId: "live-sp",
		spaceTitle: "도쿄 일정",
		action: { kind: "schedule_reminder", title: "오늘 체크", due: today },
		addLedgerItem: () => ({ id: "live-led-3" }),
		addSchedule: input => {
			schedCalls.push(input);
			return { id: "sch-today", at: input.at };
		},
	});
	expect(remToday.scheduleId).toBe("sch-today");
	const todayAt = schedCalls[1]!.at;
	expect(Number.isFinite(Date.parse(todayAt))).toBe(true);
	const local9 = new Date(beforeTodayCall);
	local9.setHours(9, 0, 0, 0);
	if (beforeTodayCall >= local9.getTime()) {
		expect(Date.parse(todayAt)).toBeGreaterThanOrEqual(beforeTodayCall + 59 * 60_000);
	} else {
		expect(todayAt.startsWith(`${today}T09:00:00`)).toBe(true);
	}

	let mailAwaited = false;
	const mailRes = await executeSpaceAction({
		dataDir: dir,
		spaceId: "live-sp",
		spaceTitle: "도쿄 일정",
		action: { kind: "draft_mail", title: "예약 확인 메일", to: "hotel@example.test" },
		sendMessage: async () => {
			await Promise.resolve();
			mailAwaited = true;
		},
	});
	expect(mailAwaited).toBe(true);
	expect(mailRes.dispatched).toBe(true);

	const mailStaged = await executeSpaceAction({
		dataDir: dir,
		spaceId: "live-sp",
		spaceTitle: "도쿄 일정",
		action: { kind: "draft_mail", title: "로컬 기록만" },
	});
	expect(mailStaged.dispatched).toBe(false);

	const activeId = setupPeerContact("active");
	const deliveredPayloads: unknown[] = [];
	const fallbackPrompts: string[] = [];
	const sentRes = await executeSpaceAction({
		dataDir: dir,
		spaceId: "live-sp",
		spaceTitle: "도쿄 일정",
		action: { kind: "share_to_peer", title: "호텔 확정안", detail: "신주쿠 2박", contactId: activeId },
		deliverToPeer: async req => {
			deliveredPayloads.push(req);
			return { ok: true, via: "direct" };
		},
		sendMessage: p => {
			fallbackPrompts.push(p);
		},
	});
	expect(sentRes).toMatchObject({ ok: true, kind: "share_to_peer", delivered: true, via: "direct" });
	expect(sentRes.summary).toContain("전송했어요");
	expect(deliveredPayloads).toHaveLength(1);
	expect(deliveredPayloads[0]).toMatchObject({ contactId: activeId, kind: "a2a_proposal", payload: { threadId: sentRes.refId } });
	expect(fallbackPrompts).toHaveLength(0);

	const queuedRes = await executeSpaceAction({
		dataDir: dir,
		spaceId: "live-sp",
		spaceTitle: "도쿄 일정",
		action: { kind: "share_to_peer", title: "식당 후보", contactId: activeId },
		deliverToPeer: async () => ({ ok: false, queued: true, error: "peer offline" }),
	});
	expect(queuedRes).toMatchObject({ ok: true, kind: "share_to_peer", delivered: false, queued: true });
	expect(queuedRes.summary).toContain("전송 대기열에 저장했어요");

	const audit = readFileSync(join(dir, "spaces", "live-sp", "actions.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map(l => JSON.parse(l) as Record<string, unknown>);
	expect(audit.some(r => r.kind === "schedule_reminder" && r.scheduleId === "sch-99")).toBe(true);
	expect(audit.some(r => r.kind === "share_to_peer" && r.delivered === true && r.via === "direct")).toBe(true);
	expect(audit.some(r => r.kind === "share_to_peer" && r.queued === true)).toBe(true);
});

test("schedule_reminder rejects past dates with 400 and runs addSchedule before addToLedger", async () => {
	let ledgerCalls = 0;
	await expect(
		executeSpaceAction({
			dataDir: dir,
			spaceId: "past-sp",
			spaceTitle: "테스트",
			action: { kind: "schedule_reminder", title: "과거 리마인더", due: "2020-01-01" },
			addLedgerItem: () => {
				ledgerCalls++;
				return { id: "l-1" };
			},
		}),
	).rejects.toMatchObject({ name: "SpaceError", status: 400 });
	expect(ledgerCalls).toBe(0);

	await expect(
		executeSpaceAction({
			dataDir: dir,
			spaceId: "fail-sched",
			spaceTitle: "테스트",
			action: { kind: "schedule_reminder", title: "스케줄 실패", due: "2099-12-31" },
			addSchedule: () => {
				throw new SpaceError("스케줄러 오류", 500);
			},
			addLedgerItem: () => {
				ledgerCalls++;
				return { id: "l-2" };
			},
		}),
	).rejects.toMatchObject({ name: "SpaceError", status: 500 });
	expect(ledgerCalls).toBe(0);
});
