import { now } from "./config.ts";
import { body, json } from "./routes-util.ts";
import { assessOrderSiteHealth, isWebOrderBlockKind, listOrderSiteHealth } from "./web-order-health.ts";
import { getOrderPlaybook, listOrderPlaybooks, matchOrderPlaybook, type WebOrderKind } from "./web-order-playbooks.ts";
import {
	addWebOrderStep, blockWebOrder, completeWebOrder, createWebOrder, decideWebOrder, failWebOrder, getWebOrder,
	listWebOrders, OrderError, requestWebOrderApproval, resumeWebOrder, updateWebOrder, type WebOrder, type WebOrderStatus,
} from "./web-orders.ts";

export type PublicWebOrder = Omit<WebOrder, "approvalSeal"> & { sealed: boolean };

export type OrderRouteDeps = {
	dataDir: string;
	broadcast: (ev: unknown) => void;
	emitCard?: (order: PublicWebOrder, text: string) => void;
	syncNotice?: (order: PublicWebOrder) => void;
	sendMessage?: (prompt: string) => Promise<void> | void;
	addLedgerItem?: (item: { what: string; due?: string; next?: string }) => unknown;
	actor: string;
	isAgent?: boolean;
};

export function publicWebOrder(order: WebOrder): PublicWebOrder {
	const { approvalSeal, ...rest } = order;
	return { ...rest, sealed: typeof approvalSeal === "string" && approvalSeal.length > 0 };
}

function decodeOrderId(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		throw new OrderError("주문 ID가 올바르지 않아요", 400);
	}
}

function isOrderKind(v: string | null): v is WebOrderKind {
	return v === "booking" || v === "order" || v === "inquiry";
}

function isOrderStatusFilter(v: string | null): v is WebOrderStatus | "active" {
	return (
		v === "active" ||
		v === "preparing" ||
		v === "blocked" ||
		v === "awaiting_approval" ||
		v === "approved" ||
		v === "handoff" ||
		v === "completed" ||
		v === "rejected" ||
		v === "failed" ||
		v === "expired"
	);
}

function extractHostHint(raw?: string): string | undefined {
	const s = raw?.trim();
	if (!s || !/^https?:\/\//i.test(s)) return undefined;
	try {
		return new URL(s).hostname.toLowerCase();
	} catch (err) {
		void err;
		return undefined;
	}
}

function orderSummaryText(order: PublicWebOrder): string {
	if (order.status === "blocked") {
		return `[ask] 차단·확인 필요: ${order.merchant.name} — ${order.title}${order.blockReason ? ` (${order.blockReason})` : ""}`;
	}
	const kindLabel = order.kind === "booking" ? "예약" : order.kind === "order" ? "주문" : "문의";
	const amount = typeof order.totalAmount === "number" ? ` · ${order.totalAmount.toLocaleString("ko-KR")} ${order.currency}` : "";
	const pay = order.paymentRequired ? " · 결제 필요" : "";
	return `[ask] ${kindLabel} 승인 요청: ${order.merchant.name} — ${order.title}${amount}${pay}`;
}

function emitOrderUpdate(deps: OrderRouteDeps, order: WebOrder, postCard = false): PublicWebOrder {
	const pub = publicWebOrder(order);
	deps.broadcast({ ts: now(), kind: "order_updated", source: "gateway", order: pub });
	if (postCard) deps.emitCard?.(pub, orderSummaryText(pub));
	deps.syncNotice?.(pub);
	return pub;
}

function ownerWakePrompt(action: "approve" | "handoff" | "reject" | "revise", order: PublicWebOrder, note?: string): string | undefined {
	if (action === "approve" && order.status === "approved") {
		return `[예약·주문 주인 승인 완료] id=${order.id} · "${order.title}" (${order.merchant.name}) · revision=${order.revision} · hash=${order.approvalHash}. 결제가 없는 예약이므로 승인된 조건대로 최종 확정한 뒤 예약번호(confirmationRef)와 함께 dotz_order complete를 기록해 주세요.`;
	}
	if (action === "revise") {
		return `[예약·주문 수정 요청] id=${order.id} · "${order.title}" (${order.merchant.name}) · 주인 요청: ${note?.trim() || "조건을 다시 확인해 주세요"}. 수정한 뒤 dotz_order request_approval로 새 승인 카드를 올려 주세요.`;
	}
	if (action === "reject") {
		return `[예약·주문 주인 취소] id=${order.id} · "${order.title}" (${order.merchant.name}) · 주인이 취소했어요${note?.trim() ? ` (${note.trim()})` : ""}. 더 진행하지 말고 열어 둔 탭을 정리해 주세요.`;
	}
	return undefined;
}

function errResponse(err: unknown): Response {
	if (err instanceof OrderError) {
		return json({ ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status);
	}
	return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
}

export async function routeOrders(req: Request, url: URL, deps: OrderRouteDeps): Promise<Response | undefined> {
	if (!url.pathname.startsWith("/api/orders")) return undefined;
	try {
		if (req.method === "GET" && url.pathname === "/api/orders/health") {
			const domain = url.searchParams.get("domain")?.trim() || undefined;
			const playbookId = url.searchParams.get("playbookId")?.trim() || undefined;
			if (domain || playbookId) {
				const pb = playbookId ? getOrderPlaybook(playbookId) : undefined;
				return json({ ok: true, health: assessOrderSiteHealth(deps.dataDir, { domain, playbookId, verifiedAt: pb?.verifiedAt }) });
			}
			return json({ ok: true, sites: listOrderSiteHealth(deps.dataDir) });
		}

		if (req.method === "GET" && url.pathname === "/api/orders/playbooks") {
			const id = url.searchParams.get("id")?.trim();
			if (id) {
				const pb = getOrderPlaybook(id);
				if (!pb) return json({ ok: false, error: "플레이북을 찾지 못했어요" }, 404);
				const health = assessOrderSiteHealth(deps.dataDir, { playbookId: pb.id, verifiedAt: pb.verifiedAt });
				return json({ ok: true, playbook: pb, health });
			}
			const q = url.searchParams.get("q")?.trim();
			const kindRaw = url.searchParams.get("kind");
			const kind = isOrderKind(kindRaw) ? kindRaw : undefined;
			const playbooks = listOrderPlaybooks();
			if (q) {
				const pb = matchOrderPlaybook(q, kind);
				const health = assessOrderSiteHealth(deps.dataDir, { domain: extractHostHint(q), playbookId: pb.id, verifiedAt: pb.verifiedAt });
				return json({ ok: true, playbook: pb, health, playbooks });
			}
			return json({ ok: true, playbooks });
		}

		if (req.method === "GET" && url.pathname === "/api/orders") {
			const stRaw = url.searchParams.get("status");
			const status = isOrderStatusFilter(stRaw) ? stRaw : undefined;
			const target = url.searchParams.get("target")?.trim() || undefined;
			const limitRaw = Number(url.searchParams.get("limit") ?? 50);
			const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.trunc(limitRaw), 200) : 50;
			const orders = (await listWebOrders(deps.dataDir, { status, target, limit })).map(publicWebOrder);
			return json({ ok: true, orders });
		}

		if (req.method === "POST" && url.pathname === "/api/orders") {
			const payload = await body(req);
			const order = await createWebOrder(deps.dataDir, payload as never);
			const pub = emitOrderUpdate(deps, order, order.status === "awaiting_approval");
			const playbook = getOrderPlaybook(order.merchant.playbookId ?? "generic-web");
			const health = assessOrderSiteHealth(deps.dataDir, { domain: order.merchant.domain, playbookId: playbook?.id, verifiedAt: playbook?.verifiedAt });
			return json({ ok: true, order: pub, ...(playbook ? { playbook } : {}), health }, 201);
		}

		const one = /^\/api\/orders\/([^/]+)$/.exec(url.pathname);
		if (one) {
			const id = decodeOrderId(one[1]!);
			if (req.method === "GET") {
				const order = await getWebOrder(deps.dataDir, id);
				if (!order) return json({ ok: false, error: "주문·예약 건을 찾지 못했어요" }, 404);
				return json({ ok: true, order: publicWebOrder(order) });
			}
			if (req.method === "PATCH") {
				const payload = await body(req);
				const order = await updateWebOrder(deps.dataDir, id, payload as never);
				const pub = emitOrderUpdate(deps, order, false);
				return json({ ok: true, order: pub });
			}
		}

		const sub = /^\/api\/orders\/([^/]+)\/(steps|request-approval|decide|complete|block|resume|fail)$/.exec(url.pathname);
		if (sub && req.method === "POST") {
			const id = decodeOrderId(sub[1]!);
			const action = sub[2]!;
			const payload = await body(req);

			if (action === "steps") {
				const order = await addWebOrderStep(deps.dataDir, id, payload as never);
				return json({ ok: true, order: emitOrderUpdate(deps, order, false) });
			}

			if (action === "block") {
				const kindRaw = payload.kind;
				if (!isWebOrderBlockKind(kindRaw)) {
					return json({ ok: false, error: "kind는 captcha, login, 2fa, waf, app_only, dom_changed, sold_out, timeout 중 하나여야 해요" }, 400);
				}
				const order = await blockWebOrder(deps.dataDir, id, {
					kind: kindRaw,
					reason: typeof payload.reason === "string" ? payload.reason : "",
					asideTabUrl: typeof payload.asideTabUrl === "string" ? payload.asideTabUrl : undefined,
				});
				const pub = emitOrderUpdate(deps, order, true);
				const pb = getOrderPlaybook(order.merchant.playbookId ?? "generic-web");
				const health = assessOrderSiteHealth(deps.dataDir, { domain: order.merchant.domain, playbookId: pb?.id, verifiedAt: pb?.verifiedAt });
				return json({ ok: true, order: pub, health });
			}

			if (action === "resume") {
				if (deps.isAgent) {
					return json({ ok: false, code: "owner_only", error: "차단 통과 후 재개는 주인만 할 수 있어요" }, 403);
				}
				const note = typeof payload.note === "string" ? payload.note : undefined;
				const order = await resumeWebOrder(deps.dataDir, id, { actor: deps.actor, note });
				const pub = emitOrderUpdate(deps, order, false);
				if (deps.sendMessage) {
					const wake = `[예약·주문 차단 통과 · 이어서 진행] id=${pub.id} · "${pub.title}" (${pub.merchant.name}) · 주인이 브라우저에서 인증·차단을 통과했어요${note?.trim() ? ` (${note.trim()})` : ""}. 열린 탭 세션 그대로 이어서 진행해 주세요.`;
					await Promise.resolve(deps.sendMessage(wake)).catch(err => {
						console.error(`order resume wake failed: ${err}`);
					});
				}
				return json({ ok: true, order: pub });
			}

			if (action === "request-approval") {
				const order = await requestWebOrderApproval(deps.dataDir, id, payload as never);
				return json({ ok: true, order: emitOrderUpdate(deps, order, true) });
			}

			if (action === "decide") {
				if (deps.isAgent) {
					return json({ ok: false, code: "owner_only", error: "예약·주문 승인 및 결정은 주인만 할 수 있어요" }, 403);
				}
				const act = String(payload.action ?? "").trim();
				if (act !== "approve" && act !== "handoff" && act !== "reject" && act !== "revise") {
					return json({ ok: false, error: "action은 approve, handoff, reject, revise 중 하나여야 해요" }, 400);
				}
				const note = typeof payload.note === "string" ? payload.note : undefined;
				const order = await decideWebOrder(deps.dataDir, id, {
					action: act,
					expectedHash: typeof payload.expectedHash === "string" ? payload.expectedHash : undefined,
					note,
					actor: deps.actor,
					handoffReason: typeof payload.handoffReason === "string" ? payload.handoffReason : undefined,
				});
				const pub = emitOrderUpdate(deps, order, false);
				const wake = ownerWakePrompt(act, pub, note);
				if (wake && deps.sendMessage) {
					await Promise.resolve(deps.sendMessage(wake)).catch(err => {
						console.error(`order wake failed: ${err}`);
					});
				}
				const handoffUrl = pub.status === "handoff" ? (pub.asideTabUrl || pub.merchant.url) : undefined;
				return json({ ok: true, order: pub, ...(handoffUrl ? { handoffUrl } : {}) });
			}

			if (action === "complete") {
				const order = await completeWebOrder(deps.dataDir, id, {
					confirmationRef: typeof payload.confirmationRef === "string" ? payload.confirmationRef : undefined,
					summary: typeof payload.summary === "string" ? payload.summary : undefined,
					byOwner: !deps.isAgent,
				});
				const pub = emitOrderUpdate(deps, order, false);
				if (deps.addLedgerItem && pub.kind === "booking" && pub.schedule?.date) {
					const ref = pub.confirmationRef ? ` (${pub.confirmationRef})` : "";
					try {
						deps.addLedgerItem({ what: `${pub.merchant.name} ${pub.title}${ref}`, due: pub.schedule.date, next: pub.schedule.time || undefined });
					} catch (err) {
						console.error(`order ledger add failed: ${err}`);
					}
				}
				return json({ ok: true, order: pub });
			}

			if (action === "fail") {
				const reason = typeof payload.reason === "string" ? payload.reason : "";
				const kind = isWebOrderBlockKind(payload.kind) ? payload.kind : undefined;
				const order = await failWebOrder(deps.dataDir, id, reason, kind);
				return json({ ok: true, order: emitOrderUpdate(deps, order, false) });
			}
		}

		return json({ ok: false, error: "지원하지 않는 경로예요" }, 404);
	} catch (err) {
		return errResponse(err);
	}
}
