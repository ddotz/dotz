// Hub signals that close a waiting failure or question (rerun passed, update, account). A part of the notice store split out of hub/notices.ts, code unchanged.
import { plainDecisions } from "./choices.ts";
import { log, now } from "./config.ts";
import { broadcast, emit } from "./events.ts";
import { applyLedgerNoticeMatch, type LedgerNoticeMatch } from "./ledger.ts";
import type { PublicWebOrder } from "./routes-orders.ts";
import { clean, originOf } from "./notices-rules.ts";
import { laneTitle } from "./notices-lanes.ts";
import { summary } from "./notices-read.ts";
import { items, markNoticesRead, resolveAsks, save, unreadCount, upsert } from "./notices-store.ts";
import type { Notice } from "./notices-types.ts";

// A session's work was checked by the orchestrator: its result item turns unread "done" and, once, a compact card goes into
// the main chat (a [done] that is only reported, not yet verified, stays in the bell).
const safeSlice = (s: string, n: number): string => s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");

const ORDER_STATUS_KO: Record<string, string> = {
	preparing: "준비 중",
	running: "진행 중",
	awaiting_approval: "승인 대기",
	approved: "승인됨",
	handoff: "직접 완료 필요",
	blocked: "확인 필요",
	completed: "완료",
	rejected: "취소됨",
	failed: "실패",
	expired: "만료됨",
};

function formatOrderAmount(amount: number | undefined, currency: string | undefined): string {
	if (typeof amount !== "number" || !Number.isFinite(amount)) return "";
	const cur = (currency || "KRW").toUpperCase();
	if (/^[A-Z]{3}$/.test(cur)) {
		try {
			const maximumFractionDigits = cur === "KRW" || cur === "JPY" ? 0 : 2;
			return new Intl.NumberFormat("ko-KR", { style: "currency", currency: cur, maximumFractionDigits }).format(amount);
		} catch (err) {
			log(`order currency format failed (${cur}): ${err}`);
		}
	}
	return `${amount.toLocaleString("ko-KR")} ${cur}`;
}

export function laneVerified(name: string, fallbackText: string): void {
	const key = `lane:${name}`;
	const title = laneTitle(name);
	const prior = items.find(n => n.key === key);
	const text = safeSlice((prior?.tone === "done" ? prior.text : clean(fallbackText).text) || "확인을 마쳤어요", 600);
	// The notice points at the compact card in the main chat, which carries the same ts.
	const at = now();
	resolveAsks(i => originOf(i) === key, at);
	upsert({ kind: "result", tone: "done", title, text, open: key, key, unread: true, src: "main", at });
	emit("outbox", { ts: at, kind: "result", source: "gateway", target: "web", session: name, title, tone: "done", verified: true, text: summary(plainDecisions(text)), open: key });
}

// The daily self-update check found a new dotz version: one fixed-key item in the bell (a later check updates it in place and
// turns it unread again), opening 설정 → 업데이트.
export const UPDATE_NOTICE_KEY = "self-update";
export function updateAvailable(text: string): void {
	upsert({ kind: "alert", tone: "", title: "새 버전", text: clean(text).text, open: "settings", key: UPDATE_NOTICE_KEY, unread: true });
}

// The Claude account requests really use changed without the owner's pick in the web: only logged. It is no notice (owner 2026-10-23:
// not needed); 설정's account list shows which account is in use.
export function accountUsedChanged(text: string, key: string): void {
	log(`account used changed (${key}): ${clean(text).text}`);
}

// The update was applied or the checkout is current again: the item stays in the list but is read.
export function updateResolved(): void {
	const item = items.find(n => n.key === UPDATE_NOTICE_KEY);
	if (item) markNoticesRead({ ids: [item.id] });
}

export function resolveLedgerNoticeItem(match: LedgerNoticeMatch): number {
	const at = now(), updated = [];
	for (const n of items) {
		if (n.dismissed || !n.ledger?.items?.length) continue;
		const r = applyLedgerNoticeMatch(n.ledger, match);
		if (!r.hit) continue;
		if (r.allDone) n.read = true;
		n.updated = at;
		updated.push(n);
	}
	if (updated.length) {
		save();
		for (const n of updated) broadcast({ ts: at, kind: "notice", source: "gateway", item: n, unread: unreadCount() });
	}
	return updated.length;
}

export function upsertOrderNotice(order: PublicWebOrder): void {
	const key = `order:${order.id}`;
	const existing = items.find(n => n.key === key);
	const needsOwner = order.status === "awaiting_approval" || order.status === "handoff" || order.status === "blocked";
	if (!needsOwner && !existing) return;
	const kindLabel = order.kind === "booking" ? "예약" : order.kind === "order" ? "주문" : "문의";
	const title = safeSlice(`${order.merchant.name} · ${order.title}`, 60);
	const statusLabel = ORDER_STATUS_KO[order.status] ?? "진행 중";
	const amount = formatOrderAmount(order.totalAmount, order.currency);
	const tail = ((order.status === "blocked" && order.blockReason ? order.blockReason : order.cancelPolicy) ?? "").trim();
	const text = [`${kindLabel} (${statusLabel})`, amount, tail].filter(Boolean).join(" · ");
	const tone = order.status === "failed" ? "fail" : order.status === "completed" ? "done" : needsOwner ? "wait" : "";
	upsert({
		kind: "alert",
		tone,
		title,
		text,
		open: order.target || "main",
		key,
		nk: "order",
		by: "gateway",
		order,
		read: !needsOwner,
		unread: needsOwner,
	});
}

export function recordSpaceAlertNotice(alert: {
	spaceId: string;
	sharedId: string;
	opId: string;
	title: string;
	body: string;
	at: string;
	authorId: string;
	authorName: string;
	alertKey?: string;
	watch?: string;
}): Notice {
	const key = alert.alertKey ? `space-alert:${alert.spaceId}:${alert.alertKey}` : `space-alert:${alert.spaceId}:${alert.opId}`;
	const existing = items.find(n => n.key === key);
	return upsert({
		kind: "watch",
		tone: "",
		title: alert.title || alert.spaceId,
		text: alert.body,
		open: `space:${alert.spaceId}`,
		key,
		by: alert.authorName || alert.authorId,
		ref: alert.opId,
		at: alert.at || now(),
		nk: "space-alert",
		...(alert.watch ? { watch: alert.watch } : {}),
		unread: true,
		...(existing ? { repeat: true } : {}),
	});
}
