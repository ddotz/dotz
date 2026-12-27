import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	clearStagedOwnerTurn,
	enqueueAmbientConversation,
	extractMailAttachmentText,
	getAmbientStats,
	isDirectSpaceEditRequest,
	noteOrchestratorSpaceTouch,
	notifyOwnerTurnEnded,
	processAmbientConversation,
	recentAgentTouchedSpaces,
	resetAmbientIntakeStateForTest,
	setDefaultAmbientLedger,
	setOwnerTurnEndListener,
	stageOwnerTurn,
	takeStagedOwnerTurn,
} from "./ambient-intake.ts";
import { isSensitivePreferenceText, loadPreferences } from "./preference-graph.ts";
import { createSpace, getSpaceState, patchSpaceState } from "./spaces.ts";
import { renderArchetypeSpace } from "./spaces-archetypes.ts";
import { resolvePendingConverge } from "./spaces-converge.ts";
import { resetSemanticConvergeRateLimit, type ConvergeModelCaller } from "./spaces-converge-llm.ts";

let dir = "";
let outsideDir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-ambient-intake-"));
	outsideDir = mkdtempSync(join(tmpdir(), "dotz-ambient-outside-"));
	resetAmbientIntakeStateForTest();
	resetSemanticConvergeRateLimit();
});

afterEach(() => {
	resetAmbientIntakeStateForTest();
	resetSemanticConvergeRateLimit();
	rmSync(dir, { recursive: true, force: true });
	rmSync(outsideDir, { recursive: true, force: true });
});

function seedSpace(
	id: string,
	title: string,
	archetype: "planner" | "compare" | "tracker" | "dashboard" | "research",
	data: Record<string, unknown>,
	actor = "owner",
) {
	const rendered = renderArchetypeSpace(archetype, { title, data });
	createSpace(dir, { id, title, archetype, html: rendered.html, state: rendered.state, actor });
}

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
function createDeferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(r => {
		resolve = r;
	});
	return { promise, resolve };
}

describe("extractMailAttachmentText", () => {
	test("extracts unfolded ICS fields, bounded TXT text, and PDF text via runner, failing gracefully on PDF errors", async () => {
		const mailRoot = join(dir, "mail-files", "m1");
		mkdirSync(mailRoot, { recursive: true });

		writeFileSync(
			join(mailRoot, "invite.ics"),
			[
				"BEGIN:VCALENDAR",
				"BEGIN:VEVENT",
				"SUMMARY:오사카 난바",
				" 저녁 미팅",
				"DTSTART;TZID=Asia/Seoul:20261230T190000",
				"DTEND;TZID=Asia/Seoul:20261230T210000",
				"LOCATION:난바 이자카야\\, 2층",
				"STATUS:CONFIRMED",
				"DESCRIPTION:예약자 확인\\n시간 엄수",
				"END:VEVENT",
				"END:VCALENDAR",
			].join("\r\n"),
		);
		writeFileSync(join(mailRoot, "notes.txt"), "확정 안내:\x00  체크인   15:00\n조식 포함");
		writeFileSync(join(mailRoot, "voucher.pdf"), "%PDF-1.4 fake");
		writeFileSync(join(mailRoot, "inline.txt"), "inline ignored");

		const icsAndTxt = await extractMailAttachmentText(
			dir,
			[
				{ name: "inline.txt", file: "m1/inline.txt", inline: true },
				{ name: "huge.txt", file: "m1/notes.txt", size: 6 * 1024 * 1024 },
				{ name: "invite.ics", file: "m1/invite.ics" },
				{ name: "notes.txt", file: "m1/notes.txt" },
				{ name: "voucher.pdf", file: "m1/voucher.pdf" },
			],
			{ maxChars: 1200 },
		);

		expect(icsAndTxt).toContain("[일정 첨부: invite.ics]");
		expect(icsAndTxt).toContain("제목: 오사카 난바저녁 미팅");
		expect(icsAndTxt).toContain("시작: 2026-12-30 19:00");
		expect(icsAndTxt).toContain("장소: 난바 이자카야, 2층");
		expect(icsAndTxt).toContain("[첨부: notes.txt] 확정 안내: 체크인 15:00 조식 포함");
		expect(icsAndTxt).not.toContain("inline ignored");
		expect(icsAndTxt).not.toContain("voucher.pdf");

		const pdfOk = await extractMailAttachmentText(
			dir,
			[{ name: "voucher.pdf", file: "m1/voucher.pdf" }],
			{
				maxChars: 120,
				pdfRunner: async () => "항공권 예약번호 ABC123 출발 10:30 도착 12:20 ".repeat(8),
			},
		);
		expect(pdfOk).toContain("[PDF 첨부: voucher.pdf]");
		expect(pdfOk).toContain("항공권 예약번호 ABC123");
		expect(pdfOk.length).toBeLessThanOrEqual(120);

		const pdfFail = await extractMailAttachmentText(
			dir,
			[{ name: "voucher.pdf", file: "m1/voucher.pdf" }],
			{
				pdfRunner: async () => {
					throw new Error("pdftotext missing");
				},
			},
		);
		expect(pdfFail).toBe("");
	});

	test("strictly rejects path traversal and symlinks escaping mail-files", async () => {
		const mailRoot = join(dir, "mail-files");
		mkdirSync(mailRoot, { recursive: true });
		const secretPath = join(outsideDir, "secret.txt");
		writeFileSync(secretPath, "TOP_SECRET_DATA");
		writeFileSync(join(dir, "sibling.txt"), "SIBLING_SECRET");
		symlinkSync(secretPath, join(mailRoot, "escape-link.txt"));

		const extracted = await extractMailAttachmentText(dir, [
			{ name: "passwd.txt", file: "../../etc/passwd" },
			{ name: "sibling.txt", file: "../sibling.txt" },
			{ name: "escape-link.txt", file: "escape-link.txt" },
			{ name: "abs.txt", file: secretPath },
		]);
		expect(extracted).toBe("");
	});
});

describe("double-mutation guard and post-turn staging", () => {
	test("noteOrchestratorSpaceTouch skips mutating that Space while still extracting ledger and owner preferences", async () => {
		seedSpace("osaka-trip", "오사카 3박4일 여행", "planner", {
			budget: 1_000_000,
			days: [{ id: "day-1", label: "1일차", items: [] }],
		});
		const nowMs = Date.now();
		noteOrchestratorSpaceTouch("osaka-trip", nowMs);

		let seenCandidateIds: string[] = [];
		const mockModel: ConvergeModelCaller = async (_sys, userText) => {
			const ids = [...userText.matchAll(/spaceId["']?\s*[:=]\s*["']?([a-z0-9-]+)/gi)].map(m => m[1]!);
			seenCandidateIds = ids;
			return {
				text: JSON.stringify({
					ops: [{ spaceId: "osaka-trip", op: "planner_add", day: 1, title: "난바 저녁", confidence: 0.95, certainty: "confirmed", summary: "난바 저녁 추가" }],
					ledger: [{ what: "여권 수령", due: "2026-12-28", time: "14:00", confidence: 0.93, certainty: "confirmed" }],
					preferences: [{ category: "travel_style", signal: "해산물 알레르기 — 회·갑각류 제외", confidence: 0.92, speaker: "owner" }],
				}),
			};
		};

		const addedLedger: { id: string; what: string; due?: string; next?: string }[] = [];
		const res = await processAmbientConversation({
			dataDir: dir,
			nowMs,
			signal: {
				kind: "message",
				key: "owner-turn-1",
				trust: "owner",
				speaker: "owner",
				text: "오사카 1일차 저녁 예약 확정했고, 12월 28일 오후 2시에 여권 수령해야 해. 그리고 나 해산물 알레르기 있어서 회는 못 먹어.",
			},
			callModel: mockModel,
			ledgerItems: () => addedLedger.map(it => ({ ...it, state: "open" })),
			addLedgerItem: input => {
				const item = { id: `l-${addedLedger.length + 1}`, what: input.what, due: input.due, next: input.next };
				addedLedger.push(item);
				return item;
			},
		});

		expect(res.hits).toHaveLength(0);
		expect(seenCandidateIds).not.toContain("osaka-trip");
		const state = getSpaceState(dir, "osaka-trip");
		expect((state?.data.days as { items: unknown[] }[])[0]!.items).toHaveLength(0);
		expect(res.ledgerAdded).toHaveLength(1);
		expect(res.ledgerAdded[0]!.what).toBe("여권 수령");
		expect(addedLedger[0]!.next).toBe("14:00");
		expect(res.preferencesAdded.some(p => p.signal.includes("해산물 알레르기"))).toBe(true);
	});

	test("recentAgentTouchedSpaces detects cross-process agent state updates and ignores owner updates", () => {
		seedSpace("agent-space", "에이전트 편집", "tracker", { items: [] }, "owner");
		seedSpace("owner-space", "오너 편집", "tracker", { items: [] }, "owner");
		patchSpaceState(dir, "agent-space", { set: { items: [{ id: "t1", text: "완료", done: false }] }, actor: "agent:dotz" });
		patchSpaceState(dir, "owner-space", { set: { items: [{ id: "t2", text: "메모", done: false }] }, actor: "owner" });

		const updatedMs = Date.parse(getSpaceState(dir, "agent-space")!.updatedAt);
		const touched = recentAgentTouchedSpaces(dir, 20_000, updatedMs + 5_000);
		expect(touched.has("agent-space")).toBe(true);
		expect(touched.has("owner-space")).toBe(false);

		const expired = recentAgentTouchedSpaces(dir, 20_000, updatedMs + 25_000);
		expect(expired.has("agent-space")).toBe(false);
	});

	test("[Space: ...] direct edit prompt skips Space ops and isDirectSpaceEditRequest classifies accurately", async () => {
		expect(isDirectSpaceEditRequest("[Space: 오사카 여행 (osaka)] 2일차 저녁 변경해줘")).toBe(true);
		expect(isDirectSpaceEditRequest("여행 스페이스 수정해줘")).toBe(true);
		expect(isDirectSpaceEditRequest("오사카 여행 2일차에 저녁 예약 확정했어")).toBe(false);

		seedSpace("osaka", "오사카 여행", "planner", {
			days: [{ id: "day-1", label: "1일차", items: [] }],
		});
		const mockModel: ConvergeModelCaller = async () => ({
			text: JSON.stringify({
				ops: [{ spaceId: "osaka", op: "planner_add", day: 1, title: "중복 추가", confidence: 0.95, certainty: "confirmed", summary: "중복" }],
				ledger: [],
				preferences: [],
			}),
		});

		const res = await processAmbientConversation({
			dataDir: dir,
			signal: {
				kind: "message",
				key: "direct-space-cmd-1",
				trust: "owner",
				speaker: "owner",
				text: "[Space: 오사카 여행 (osaka)] 1일차 호텔 체크인 15:00 확정으로 바꿔줘",
			},
			callModel: mockModel,
		});
		expect(res.hits).toHaveLength(0);
		expect((getSpaceState(dir, "osaka")?.data.days as { items: unknown[] }[])[0]!.items).toHaveLength(0);

		resetSemanticConvergeRateLimit();
		const resNatural = await processAmbientConversation({
			dataDir: dir,
			signal: {
				kind: "message",
				key: "direct-space-cmd-2",
				trust: "owner",
				speaker: "owner",
				text: "오사카 스페이스 수정해줘 1일차 호텔 15:00 확정",
			},
			callModel: mockModel,
		});
		expect(resNatural.hits).toHaveLength(0);
		expect((getSpaceState(dir, "osaka")?.data.days as { items: unknown[] }[])[0]!.items).toHaveLength(0);
	});

	test("stageOwnerTurn merges steered messages, takeStagedOwnerTurn consumes once, and bounds map size", () => {
		stageOwnerTurn("conv-1", {
			key: "k-1",
			target: "web:main",
			from: "owner",
			text: "첫 번째 메시지",
			at: "2026-12-26T06:00:00.000Z",
			startedAtMs: 1000,
			contextMessages: [{ role: "owner", text: "이전" }],
		});
		stageOwnerTurn("conv-1", {
			key: "k-2",
			target: "web:main",
			from: "owner",
			text: "추가 지시 메시지",
			at: "2026-12-26T06:00:05.000Z",
			startedAtMs: 5000,
			contextMessages: [{ role: "owner", text: "이전" }, { role: "owner", text: "첫 번째 메시지" }],
		});

		const taken = takeStagedOwnerTurn("conv-1");
		expect(taken?.text).toBe("첫 번째 메시지\n추가 지시 메시지");
		expect(taken?.startedAtMs).toBe(1000);
		expect(taken?.key).toBe("k-2");
		expect(takeStagedOwnerTurn("conv-1")).toBeUndefined();

		stageOwnerTurn("conv-clear", {
			key: "k-c",
			target: "web:main",
			from: "owner",
			text: "지울 메시지",
			at: "2026-12-26T06:01:00.000Z",
			startedAtMs: 6000,
			contextMessages: [],
		});
		clearStagedOwnerTurn("conv-clear");
		expect(takeStagedOwnerTurn("conv-clear")).toBeUndefined();

		for (let i = 0; i < 35; i++) {
			stageOwnerTurn(`room-${i}`, {
				key: `k-${i}`,
				target: `t-${i}`,
				from: "owner",
				text: `msg-${i}`,
				at: "2026-12-26T06:02:00.000Z",
				startedAtMs: i,
				contextMessages: [],
			});
		}
		expect(takeStagedOwnerTurn("room-0")).toBeUndefined();
		expect(takeStagedOwnerTurn("room-34")?.text).toBe("msg-34");

		const endedKeys: string[] = [];
		setOwnerTurnEndListener(convKey => endedKeys.push(convKey));
		notifyOwnerTurnEnded("conv-1");
		expect(endedKeys).toEqual(["conv-1"]);
		setOwnerTurnEndListener(() => {
			throw new Error("listener boom");
		});
		expect(() => notifyOwnerTurnEnded("conv-2")).not.toThrow();
		setOwnerTurnEndListener(undefined);
	});
});

describe("multi-target commit, deduplication, owner-only and PII guards", () => {
	test("commits confirmed high-confidence ledger & owner preference, dedupes repeats, blocks tentative/low-conf/other-speaker/PII", async () => {
		const ledgerStore: { id: string; what: string; due?: string; next?: string; state: string }[] = [];
		const alerts: string[] = [];

		const mockModel: ConvergeModelCaller = async () => ({
			text: JSON.stringify({
				ops: [],
				ledger: [
					{ what: "치과 예약", due: "2026-12-30", time: "15:00", confidence: 0.92, certainty: "confirmed" },
					{ what: "저녁 약속", due: "2026-12-31", confidence: 0.91, certainty: "tentative" },
					{ what: "택배 확인", due: "2026-12-29", confidence: 0.75, certainty: "confirmed" },
				],
				preferences: [
					{ category: "travel_style", signal: "해산물 알레르기 — 회·갑각류 제외", confidence: 0.91, speaker: "owner" },
					{ category: "travel_style", signal: "비밀번호 123456 메모", confidence: 0.95, speaker: "owner" },
					{ category: "travel_style", signal: "땅콩 알레르기", confidence: 0.95, speaker: "other" },
				],
			}),
		});

		const runOnce = (key: string) =>
			processAmbientConversation({
				dataDir: dir,
				signal: {
					kind: "message",
					key,
					trust: "owner",
					speaker: "owner",
					text: "12월 30일 오후 3시에 치과 예약 확정했어. 그리고 난 해산물 알레르기 있어서 회랑 갑각류는 못 먹어.",
				},
				callModel: mockModel,
				ledgerItems: () => ledgerStore,
				addLedgerItem: input => {
					const item = { id: `led-${ledgerStore.length + 1}`, what: input.what, due: input.due, next: input.next, state: "open" };
					ledgerStore.push(item);
					return item;
				},
				onLedgerAdded: item => alerts.push(item.what),
			});

		const first = await runOnce("owner-msg-1");
		expect(first.ledgerAdded).toHaveLength(1);
		expect(first.ledgerAdded[0]!.what).toBe("치과 예약");
		expect(first.ledgerAdded[0]!.due).toBe("2026-12-30");
		expect(ledgerStore[0]!.next).toBe("15:00");
		expect(alerts).toEqual(["치과 예약"]);

		const prefs = loadPreferences(dir);
		expect(prefs.some(p => p.signal === "해산물 알레르기 — 회·갑각류 제외")).toBe(true);
		expect(prefs.some(p => p.signal.includes("비밀번호"))).toBe(false);
		expect(prefs.some(p => p.signal.includes("땅콩"))).toBe(false);

		const second = await runOnce("owner-msg-2");
		expect(second.ledgerAdded).toHaveLength(0);
		expect(ledgerStore).toHaveLength(1);
	});

	test("blocks preferences from incoming external mail and Kakao rooms without owner speech, but allows Kakao when owner spoke", async () => {
		const mockModel: ConvergeModelCaller = async () => ({
			text: JSON.stringify({
				ops: [],
				ledger: [],
				preferences: [
					{ category: "travel_style", signal: "창가 좌석 선호", confidence: 0.94, speaker: "owner" },
				],
			}),
		});

		const mailRes = await processAmbientConversation({
			dataDir: dir,
			signal: {
				kind: "mail",
				key: "mail-ext-1",
				trust: "external",
				speaker: "other",
				from: "partner@example.com",
				text: "비행기 예약 안내입니다. 창가 좌석 선호하시는지 알려주세요.",
			},
			callModel: mockModel,
		});
		expect(mailRes.preferencesAdded).toHaveLength(0);
		expect(loadPreferences(dir)).toHaveLength(0);

		const kakaoOtherOnly = await processAmbientConversation({
			dataDir: dir,
			signal: {
				kind: "kakao",
				key: "kakao-room-1",
				trust: "external",
				text: "친구: 나는 창가 좌석 선호해 비행기 예약할 때 참고해",
				contextMessages: [{ role: "other", from: "친구", text: "항공권 알아보는 중" }],
			},
			callModel: mockModel,
		});
		expect(kakaoOtherOnly.preferencesAdded).toHaveLength(0);
		expect(loadPreferences(dir)).toHaveLength(0);

		const kakaoWithOwner = await processAmbientConversation({
			dataDir: dir,
			signal: {
				kind: "kakao",
				key: "kakao-room-2",
				trust: "external",
				text: "친구: 자리 어디가 좋아? 항공권 예약 확정하자",
				contextMessages: [{ role: "owner", text: "나는 항상 창가 좌석 선호해" }],
			},
			callModel: mockModel,
		});
		expect(kakaoWithOwner.preferencesAdded).toHaveLength(1);
		expect(kakaoWithOwner.preferencesAdded[0]!.signal).toBe("창가 좌석 선호");
	});

	test("isSensitivePreferenceText catches passwords, API keys, OTP, SSN, and card numbers", () => {
		expect(isSensitivePreferenceText("비밀번호 123456")).toBe(true);
		expect(isSensitivePreferenceText("api_key=sk-abcdefghijkl1234")).toBe(true);
		expect(isSensitivePreferenceText("인증번호 482910")).toBe(true);
		expect(isSensitivePreferenceText("카드번호 4111-2222-3333-4444")).toBe(true);
		expect(isSensitivePreferenceText("해산물 알레르기 — 회·갑각류 제외")).toBe(false);
	});
});

describe("email full-body upgrade with attachments", () => {
	test("mail-full:<key> with skipTier1 feeds attachment text into semantic extraction without duplicating Space items", async () => {
		seedSpace("tokyo-trip", "도쿄 3박4일 여행", "planner", {
			budget: 1_500_000,
			days: [
				{ id: "day-1", label: "1일차", items: [] },
				{ id: "day-2", label: "2일차", items: [] },
			],
		});
		const mailDir = join(dir, "mail-files", "m-up");
		mkdirSync(mailDir, { recursive: true });
		writeFileSync(
			join(mailDir, "dinner.ics"),
			[
				"BEGIN:VCALENDAR",
				"BEGIN:VEVENT",
				"SUMMARY:도쿄 긴자 스시 예약",
				"DTSTART:20261230T193000",
				"LOCATION:긴자 본점",
				"STATUS:CONFIRMED",
				"END:VEVENT",
				"END:VCALENDAR",
			].join("\n"),
		);

		const initial = await processAmbientConversation({
			dataDir: dir,
			signal: {
				kind: "mail",
				key: "mail:m-up",
				trust: "external",
				speaker: "other",
				subject: "[예약확정] 도쿄 신주쿠 호텔 체크인",
				text: "1일차 체크인 15:00 장소: 신주쿠 호텔 결제금액 200,000원 예약 확정",
			},
		});
		expect(initial.hits).toHaveLength(0);
		expect(initial.pending).toHaveLength(1);
		expect(initial.pending[0]!.item.reason).toBe("external_signal");
		const day1BeforeApprove = (getSpaceState(dir, "tokyo-trip")?.data.days as { items: unknown[] }[])[0]!.items.length;
		expect(day1BeforeApprove).toBe(0);
		const appliedInitial = await resolvePendingConverge({
			dataDir: dir,
			spaceId: initial.pending[0]!.spaceId,
			pendingId: initial.pending[0]!.item.id,
			action: "apply",
			actor: "owner",
		});
		expect(appliedInitial.ok).toBe(true);
		const day1AfterInitial = (getSpaceState(dir, "tokyo-trip")?.data.days as { items: unknown[] }[])[0]!.items.length;
		expect(day1AfterInitial).toBe(1);

		let seenModelInput = "";
		const mockModel: ConvergeModelCaller = async (_sys, userText) => {
			seenModelInput = userText;
			return {
				text: JSON.stringify({
					ops: [
						{
							spaceId: "tokyo-trip",
							op: "planner_add",
							day: 2,
							title: "긴자 스시 예약",
							time: "19:30",
							place: "긴자 본점",
							confidence: 0.93,
							certainty: "confirmed",
							summary: "2일차 긴자 스시 예약 추가",
						},
					],
					ledger: [],
					preferences: [],
				}),
			};
		};

		const upgraded = await processAmbientConversation({
			dataDir: dir,
			signal: {
				kind: "mail",
				key: "mail-full:m-up",
				trust: "external",
				speaker: "other",
				skipTier1: true,
				subject: "[예약확정] 도쿄 신주쿠 호텔 체크인",
				text: "1일차 체크인 15:00 장소: 신주쿠 호텔 결제금액 200,000원 예약 확정. 첨부 일정도 확인해주세요.",
			},
			attachments: [{ name: "dinner.ics", file: "m-up/dinner.ics" }],
			callModel: mockModel,
		});

		expect(seenModelInput).toContain("도쿄 긴자 스시 예약");
		expect(seenModelInput).toContain("긴자 본점");
		expect(upgraded.hits).toHaveLength(0);
		expect(upgraded.pending).toHaveLength(1);
		expect(upgraded.pending[0]!.item.reason).toBe("external_signal");
		const appliedUpgrade = await resolvePendingConverge({
			dataDir: dir,
			spaceId: upgraded.pending[0]!.spaceId,
			pendingId: upgraded.pending[0]!.item.id,
			action: "apply",
			actor: "owner",
		});
		expect(appliedUpgrade.ok).toBe(true);
		const days = getSpaceState(dir, "tokyo-trip")?.data.days as { items: { title: string }[] }[];
		expect(days[0]!.items).toHaveLength(1);
		expect(days[1]!.items).toHaveLength(1);
		expect(days[1]!.items[0]!.title).toBe("긴자 스시 예약");
	});
});

describe("enqueueAmbientConversation bounded concurrency queue", () => {
	test("limits concurrency to 2, deduplicates queued keys, and drops oldest beyond 12 waiting jobs", async () => {
		const allGates: Deferred<{ text: string }>[] = [];
		const started: string[] = [];
		const logs: string[] = [];
		let active = 0;
		let maxActive = 0;

		const makeOpts = (key: string) => {
			const gate = createDeferred<{ text: string }>();
			allGates.push(gate);
			return {
				dataDir: dir,
				log: (msg: string) => logs.push(msg),
				signal: {
					kind: "message" as const,
					key,
					trust: "owner" as const,
					speaker: "owner" as const,
					text: `12월 30일 오후 3시에 예약 확정 ${key}`,
				},
				callModel: (async () => {
					resetSemanticConvergeRateLimit();
					active++;
					if (active > maxActive) maxActive = active;
					started.push(key);
					const out = await gate.promise;
					active--;
					return out;
				}) as ConvergeModelCaller,
			};
		};

		const promises: Promise<Awaited<ReturnType<typeof enqueueAmbientConversation>>>[] = [];
		for (let i = 0; i < 16; i++) {
			promises.push(enqueueAmbientConversation(makeOpts(`job-${i}`)));
		}

		const dupResult = await enqueueAmbientConversation(makeOpts("job-5"));
		expect(dupResult.hits).toEqual([]);

		expect(maxActive).toBeLessThanOrEqual(2);
		expect(started).toEqual(["job-0", "job-1"]);

		const dropped0 = await promises[2]!;
		const dropped1 = await promises[3]!;
		expect(dropped0).toEqual({ hits: [], pending: [], ledgerAdded: [], preferencesAdded: [] });
		expect(dropped1).toEqual({ hits: [], pending: [], ledgerAdded: [], preferencesAdded: [] });
		expect(logs.some(l => l.includes("dropped job-2"))).toBe(true);
		expect(logs.some(l => l.includes("dropped job-3"))).toBe(true);

		for (const gate of allGates) {
			gate.resolve({ text: JSON.stringify({ ops: [], ledger: [], preferences: [] }) });
		}
		await Promise.all(promises);

		expect(maxActive).toBe(2);
		expect(started).toContain("job-0");
		expect(started).toContain("job-1");
		expect(started).not.toContain("job-2");
		expect(started).not.toContain("job-3");
		expect(started).toContain("job-4");
		expect(started).toContain("job-15");
		expect(started.filter(k => k === "job-5")).toHaveLength(1);
	});

	test("untrusted external jobs never evict queued owner jobs", async () => {
		const gates: Deferred<{ text: string }>[] = [];
		const started: string[] = [];
		const makeJob = (key: string, trust: "owner" | "external") => {
			const gate = createDeferred<{ text: string }>();
			gates.push(gate);
			return enqueueAmbientConversation({
				dataDir: dir,
				signal: { kind: trust === "owner" ? "message" : "mail", key, trust, speaker: trust === "owner" ? "owner" : "other", text: `12월 30일 일정 ${key}` },
				runRegexPreferences: false,
				callModel: async () => {
					resetSemanticConvergeRateLimit();
					started.push(key);
					return gate.promise;
				},
			});
		};

		const promises: Promise<unknown>[] = [];
		promises.push(makeJob("run-0", "owner"), makeJob("run-1", "owner"));
		for (let i = 0; i < 12; i++) promises.push(makeJob(`own-${i}`, "owner"));
		const droppedExt = await makeJob("ext-noise-1", "external");
		expect(droppedExt).toEqual({ hits: [], pending: [], ledgerAdded: [], preferencesAdded: [] });
		expect(getAmbientStats().queueDropped).toBe(1);

		for (const g of gates) g.resolve({ text: JSON.stringify({ ops: [], ledger: [], preferences: [] }) });
		await Promise.all(promises);
		for (let i = 0; i < 12; i++) expect(started).toContain(`own-${i}`);
		expect(started).not.toContain("ext-noise-1");
	});
});

describe("default ambient ledger sink and telemetry stats", () => {
	test("setDefaultAmbientLedger applies only when dataDir matches and never leaks into another temp dir", async () => {
		const store: { id: string; what: string; due?: string; next?: string; state: string }[] = [];
		const alerted: string[] = [];
		setDefaultAmbientLedger({
			dataDir: dir,
			ledgerItems: () => store,
			addLedgerItem: input => {
				const item = { id: `def-${store.length + 1}`, what: input.what, due: input.due, next: input.next, state: "open" };
				store.push(item);
				return item;
			},
			onLedgerAdded: item => alerted.push(item.what),
		});

		const mockModel: ConvergeModelCaller = async () => ({
			text: JSON.stringify({
				ops: [],
				ledger: [{ what: "비자 서류 제출", due: "2026-12-29", confidence: 0.94, certainty: "confirmed" }],
				preferences: [],
			}),
		});

		const otherRes = await processAmbientConversation({
			dataDir: outsideDir,
			signal: {
				kind: "message",
				key: "owner-other-dir-1",
				trust: "owner",
				speaker: "owner",
				text: "12월 29일까지 비자 서류 제출 확정했어.",
			},
			callModel: mockModel,
		});
		expect(otherRes.ledgerAdded).toHaveLength(0);
		expect(store).toHaveLength(0);
		expect(alerted).toEqual([]);

		resetSemanticConvergeRateLimit();
		const externalRes = await processAmbientConversation({
			dataDir: dir,
			signal: {
				kind: "mail",
				key: "mail-external-blocked-1",
				trust: "external",
				speaker: "other",
				text: "12월 29일까지 비자 서류 제출 확정 안내드립니다.",
			},
			callModel: mockModel,
		});
		expect(externalRes.ledgerAdded).toHaveLength(0);
		expect(store).toHaveLength(0);
		expect(alerted).toEqual([]);

		resetSemanticConvergeRateLimit();
		const matchedRes = await processAmbientConversation({
			dataDir: dir,
			signal: {
				kind: "message",
				key: "owner-matched-dir-1",
				trust: "owner",
				speaker: "owner",
				text: "12월 29일까지 비자 서류 제출 확정했어.",
			},
			callModel: mockModel,
		});
		expect(matchedRes.ledgerAdded).toHaveLength(1);
		expect(matchedRes.ledgerAdded[0]!.what).toBe("비자 서류 제출");
		expect(store).toHaveLength(1);
		expect(alerted).toEqual(["비자 서류 제출"]);
	});

	test("getAmbientStats tracks processed, autoApplied, stagedPending, ledgerAdded, preferencesAdded, skippedByAgentGuard, and queueDropped", async () => {
		seedSpace("seoul-trip", "서울 출장 일정", "planner", {
			budget: 500_000,
			days: [{ id: "day-1", label: "1일차", items: [] }],
		});
		const store: { id: string; what: string; due?: string; next?: string; state: string }[] = [];
		const addLedgerItem = (input: { what: string; due?: string; next?: string }) => {
			const item = { id: `st-${store.length + 1}`, what: input.what, due: input.due, next: input.next, state: "open" };
			store.push(item);
			return item;
		};

		const firstRes = await processAmbientConversation({
			dataDir: dir,
			signal: {
				kind: "message",
				key: "stats-1",
				trust: "owner",
				speaker: "owner",
				text: "서울 출장 1일차 15:00 미팅 확정이고, 12월 30일 영수증 정산해야 해. 그리고 난 매운 음식 싫어해.",
			},
			runRegexPreferences: false,
			ledgerItems: () => store,
			addLedgerItem,
			callModel: async () => ({
				text: JSON.stringify({
					ops: [
						{ spaceId: "seoul-trip", op: "planner_add", day: 1, title: "강남 미팅", time: "15:00", confidence: 0.95, certainty: "confirmed", summary: "강남 미팅 추가" },
						{ spaceId: "seoul-trip", op: "planner_add", day: 1, title: "저녁 식사 후보", time: "19:00", confidence: 0.78, certainty: "tentative", summary: "저녁 식사 후보" },
					],
					ledger: [{ what: "영수증 정산", due: "2026-12-30", confidence: 0.93, certainty: "confirmed" }],
					preferences: [{ category: "travel_style", signal: "조용한 숙소 선호", confidence: 0.92, speaker: "owner" }],
				}),
			}),
		});
		expect(firstRes.hits).toHaveLength(1);
		expect(firstRes.pending).toHaveLength(1);

		const nowMs = Date.now();
		noteOrchestratorSpaceTouch("seoul-trip", nowMs);
		resetSemanticConvergeRateLimit();
		await processAmbientConversation({
			dataDir: dir,
			nowMs,
			signal: {
				kind: "message",
				key: "stats-guarded",
				trust: "owner",
				speaker: "owner",
				text: "서울 출장 일정 확인 완료",
			},
			runRegexPreferences: false,
			callModel: async () => ({ text: JSON.stringify({ ops: [], ledger: [], preferences: [] }) }),
		});

		const gates: Deferred<{ text: string }>[] = [];
		const queuedPromises: Promise<unknown>[] = [];
		for (let i = 0; i < 15; i++) {
			const gate = createDeferred<{ text: string }>();
			gates.push(gate);
			queuedPromises.push(
				enqueueAmbientConversation({
					dataDir: dir,
					nowMs: nowMs + 30_000,
					signal: {
						kind: "message",
						key: `stats-q-${i}`,
						trust: "owner",
						speaker: "owner",
						text: `12월 31일 일정 확인 ${i}`,
					},
					runRegexPreferences: false,
					callModel: async () => {
						resetSemanticConvergeRateLimit();
						return gate.promise;
					},
				}),
			);
		}

		const mid = getAmbientStats();
		expect(mid.active).toBe(2);
		expect(mid.queued).toBe(12);
		expect(mid.queueDropped).toBe(1);

		for (const gate of gates) gate.resolve({ text: JSON.stringify({ ops: [], ledger: [], preferences: [] }) });
		await Promise.all(queuedPromises);

		const final = getAmbientStats();
		expect(final).toEqual({
			processed: 16,
			autoApplied: 1,
			stagedPending: 1,
			ledgerAdded: 1,
			preferencesAdded: 1,
			skippedByAgentGuard: 1,
			queueDropped: 1,
			active: 0,
			queued: 0,
		});
	});
});
