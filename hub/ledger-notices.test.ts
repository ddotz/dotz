import { beforeEach, describe, expect, test } from "bun:test";
import { feed, items, resetNoticesForTest } from "./notices-store.ts";
import { resolveLedgerNoticeItem } from "./notices-signals.ts";

describe("ledger notices dedup and item resolution", () => {
	beforeEach(() => {
		resetNoticesForTest();
	});

	test("same-day ledger notices upsert by ledger_key instead of creating duplicates", () => {
		const payload = {
			date: "2026-12-26",
			items: [
				{ kind: "stalled" as const, key: "ch:100", project: "대출채권-주석-관리", line: "Windows Excel 확인 대기", days: 49 },
				{ kind: "due" as const, id: "abc123", title: "세금계산서 발행", due: "2026-12-26" },
			],
		};
		for (let i = 0; i < 5; i++) {
			feed({
				ts: `2026-12-26T0${i}:30:00.000Z`,
				kind: "out",
				source: "gateway",
				target: "web",
				text: "멈춰서 기다리는 일이 1건 있어요.",
				nk: "ledger",
				ledger_key: "ledger:morning:2026-12-26",
				ledger: payload,
			});
		}
		const ledgerNotices = items.filter(n => n.nk === "ledger");
		expect(ledgerNotices).toHaveLength(1);
		expect(ledgerNotices[0]!.key).toBe("ledger:morning:2026-12-26");
		expect(ledgerNotices[0]!.ledger?.items).toHaveLength(2);
	});

	test("resolving all actionable items marks notice read", () => {
		feed({
			ts: "2026-12-26T00:00:00.000Z",
			kind: "out",
			source: "gateway",
			target: "web",
			text: "챙길 일",
			nk: "ledger",
			ledger_key: "ledger:morning:2026-12-26",
			ledger: {
				date: "2026-12-26",
				items: [
					{ kind: "due", id: "l1", title: "계약서 검토", due: "2026-12-26" },
					{ kind: "stalled", key: "ch:200", project: "주석관리", line: "엑셀 확인", days: 49 },
				],
			},
		});
		const notice = items.find(n => n.nk === "ledger")!;
		expect(notice.read).toBe(false);
		expect(resolveLedgerNoticeItem({ kind: "ledger", id: "l1", state: "done" })).toBe(1);
		expect(notice.read).toBe(false);
		expect(resolveLedgerNoticeItem({ kind: "stalled", key: "ch:200", line: "엑셀 확인" })).toBe(1);
		expect(notice.read).toBe(true);
		expect(notice.ledger?.items.map(i => ("state" in i ? i.state : undefined))).toEqual(["done", "cleared"]);
	});
});
