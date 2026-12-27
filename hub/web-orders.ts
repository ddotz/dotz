import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isSealed, readSealKey, sealLine } from "./approval-seal.ts";
import { maskSecrets } from "./public-scrub.ts";
import { clearOrderDomainCooldown, isWebOrderBlockKind, recordOrderOutcome, type WebOrderBlockKind } from "./web-order-health.ts";
import { getOrderPlaybook, matchOrderPlaybook, type WebOrderKind } from "./web-order-playbooks.ts";

export class OrderError extends Error {
	readonly status: number;
	readonly code?: string;
	constructor(message: string, status: number, code?: string) {
		super(message);
		this.name = "OrderError";
		this.status = status;
		this.code = code;
	}
}

export type WebOrderStatus =
	| "preparing"
	| "blocked"
	| "awaiting_approval"
	| "approved"
	| "handoff"
	| "completed"
	| "rejected"
	| "failed"
	| "expired";

export type WebOrderMerchant = { name: string; url?: string; domain?: string; category?: string; playbookId?: string };
export type WebOrderItem = { name: string; qty?: number; option?: string; price?: number; note?: string };
export type WebOrderSchedule = { date?: string; time?: string; endDate?: string; partySize?: number; location?: string };
export type WebOrderStepStatus = "done" | "run" | "warn" | "fail";
export type WebOrderStep = { at: string; label: string; status: WebOrderStepStatus; detail?: string; screenshotUrl?: string };

export type WebOrder = {
	id: string;
	kind: WebOrderKind;
	status: WebOrderStatus;
	merchant: WebOrderMerchant;
	title: string;
	items: WebOrderItem[];
	schedule?: WebOrderSchedule;
	totalAmount?: number;
	currency: string;
	paymentRequired: boolean;
	paymentMethodHint?: string;
	cancelPolicy: string;
	assumptions?: string[];
	notes?: string;
	steps: WebOrderStep[];
	asideTabUrl?: string;
	handoffReason?: string;
	blockKind?: WebOrderBlockKind;
	blockReason?: string;
	resumedAt?: string;
	confirmationRef?: string;
	spaceId?: string;
	target: string;
	revision: number;
	approvalHash: string;
	approvalSeal?: string;
	approvedAt?: string;
	approvedBy?: string;
	ownerNote?: string;
	decidedAt?: string;
	completedAt?: string;
	createdAt: string;
	updatedAt: string;
};

export type CreateWebOrderInput = {
	kind?: WebOrderKind;
	merchant: WebOrderMerchant;
	title: string;
	items?: WebOrderItem[];
	schedule?: WebOrderSchedule;
	totalAmount?: number;
	currency?: string;
	paymentRequired?: boolean;
	paymentMethodHint?: string;
	cancelPolicy?: string;
	assumptions?: string[];
	notes?: string;
	asideTabUrl?: string;
	handoffReason?: string;
	spaceId?: string;
	target?: string;
	requestApproval?: boolean;
	initialStep?: { label: string; status?: WebOrderStepStatus; detail?: string; screenshotUrl?: string };
};

export type UpdateWebOrderInput = {
	kind?: WebOrderKind;
	merchant?: Partial<WebOrderMerchant>;
	title?: string;
	items?: WebOrderItem[];
	schedule?: WebOrderSchedule | null;
	totalAmount?: number | null;
	currency?: string;
	paymentRequired?: boolean;
	paymentMethodHint?: string | null;
	cancelPolicy?: string;
	assumptions?: string[];
	notes?: string | null;
	asideTabUrl?: string | null;
	handoffReason?: string | null;
	spaceId?: string | null;
};

type ApprovalBoundOrder = Pick<
	WebOrder,
	"id" | "kind" | "merchant" | "title" | "items" | "schedule" | "totalAmount" | "currency" | "paymentRequired" | "cancelPolicy" | "revision"
>;

const MAX_ORDERS = 200;
const MAX_STEPS = 30;
const DEFAULT_CANCEL_POLICY = "취소·환불 규정 미확인 — 승인 전 사이트에서 직접 확인해 주세요";
const DEFAULT_HANDOFF_REASON = "결제·본인인증은 주인이 브라우저에서 직접 완료해 주세요";
const ACTIVE_STATUSES = new Set<WebOrderStatus>(["preparing", "blocked", "awaiting_approval", "approved", "handoff"]);
const TERMINAL_STATUSES = new Set<WebOrderStatus>(["completed", "rejected", "failed", "expired"]);
const VALID_KINDS = new Set<WebOrderKind>(["booking", "order", "inquiry"]);
const VALID_STEP_STATUSES = new Set<WebOrderStepStatus>(["done", "run", "warn", "fail"]);
const KOREAN_RRN_RE = /(?<!\d)\d{6}-\d{7}(?!\d)/g;
const CARD_NUMBER_RE = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

const dirLocks = new Map<string, Promise<unknown>>();
let lastTimestampMs = 0;

function nextIsoTimestamp(): string {
	const now = Date.now();
	lastTimestampMs = now > lastTimestampMs ? now : lastTimestampMs + 1;
	return new Date(lastTimestampMs).toISOString();
}

export async function withOrderLock<T>(dataDir: string, fn: () => Promise<T> | T): Promise<T> {
	const key = resolve(dataDir);
	const prev = dirLocks.get(key) ?? Promise.resolve();
	const run = prev.then(() => fn());
	const clear = () => {
		if (dirLocks.get(key) === tail) dirLocks.delete(key);
	};
	const tail = run.then(clear, clear);
	dirLocks.set(key, tail);
	return run;
}

function scrubOrderText(value: string): string {
	return maskSecrets(value).text.replace(KOREAN_RRN_RE, "[가림:rrn]").replace(CARD_NUMBER_RE, "[가림:card]");
}

function cleanOptionalText(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const trimmed = scrubOrderText(value).trim();
	return trimmed || undefined;
}

function assignOptional<T extends Record<string, unknown>, K extends keyof T>(obj: T, key: K, value: T[K] | undefined): void {
	if (value !== undefined) obj[key] = value;
	else delete obj[key];
}

function validateWebUrl(raw: string | undefined): string | undefined {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (CONTROL_CHARS_RE.test(trimmed)) throw new OrderError("URL에 허용되지 않는 제어 문자가 포함되어 있어요", 400, "invalid_url");
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch (err) {
		void err;
		throw new OrderError("유효한 http/https URL이 아니에요", 400, "invalid_url");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new OrderError("http 또는 https URL만 허용돼요", 400, "invalid_url");
	}
	return trimmed;
}

function validateScreenshotUrl(raw: string | undefined): string | undefined {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (CONTROL_CHARS_RE.test(trimmed) || /[\s\\]/.test(trimmed)) {
		throw new OrderError("유효하지 않은 스크린샷 경로예요", 400, "invalid_screenshot_url");
	}
	if (!/^\/api\/(?:file\?.+|orders\/.+)$/.test(trimmed)) {
		throw new OrderError("스크린샷 경로는 /api/file 또는 /api/orders 내부 경로만 허용돼요", 400, "invalid_screenshot_url");
	}
	if (/(?:^|\/)\.\.(?:\/|$|\?|#)/.test(trimmed) || /%2e%2e/i.test(trimmed)) {
		throw new OrderError("스크린샷 경로에 상위 경로 이동은 허용되지 않아요", 400, "invalid_screenshot_url");
	}
	return trimmed;
}

function validateNonNegativeNumber(value: number | undefined, fieldLabel: string): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new OrderError(`${fieldLabel} 값이 올바르지 않아요`, 400, "invalid_number");
	}
	return value;
}

function normalizeKind(kind: WebOrderKind | undefined): WebOrderKind {
	const value = kind ?? "order";
	if (!VALID_KINDS.has(value)) throw new OrderError("지원하지 않는 주문/예약 유형이에요", 400, "invalid_kind");
	return value;
}

function normalizeMerchant(merchant: WebOrderMerchant, titleForMatch: string, kind: WebOrderKind): WebOrderMerchant {
	const name = cleanOptionalText(merchant?.name);
	if (!name) throw new OrderError("업체명이 필요해요", 400, "invalid_merchant");
	const url = validateWebUrl(merchant.url);
	const domain = cleanOptionalText(merchant.domain)?.toLowerCase() ?? (url ? new URL(url).hostname.toLowerCase() : undefined);
	const category = cleanOptionalText(merchant.category);
	const explicitPlaybook = merchant.playbookId ? getOrderPlaybook(merchant.playbookId)?.id : undefined;
	const playbookId = explicitPlaybook ?? matchOrderPlaybook(url || domain || `${name} ${titleForMatch}`, kind).id;
	const out: WebOrderMerchant = { name, playbookId };
	assignOptional(out, "url", url);
	assignOptional(out, "domain", domain);
	assignOptional(out, "category", category);
	return out;
}

function normalizeItems(items: WebOrderItem[] | undefined): WebOrderItem[] {
	if (!items) return [];
	if (!Array.isArray(items)) throw new OrderError("품목 목록 형식이 올바르지 않아요", 400, "invalid_items");
	return items.map(item => {
		const name = cleanOptionalText(item?.name);
		if (!name) throw new OrderError("품목 이름이 필요해요", 400, "invalid_item");
		const out: WebOrderItem = { name };
		assignOptional(out, "qty", validateNonNegativeNumber(item.qty, "수량"));
		assignOptional(out, "option", cleanOptionalText(item.option));
		assignOptional(out, "price", validateNonNegativeNumber(item.price, "금액"));
		assignOptional(out, "note", cleanOptionalText(item.note));
		return out;
	});
}

function normalizeSchedule(schedule: WebOrderSchedule | undefined): WebOrderSchedule | undefined {
	if (!schedule) return undefined;
	const out: WebOrderSchedule = {};
	assignOptional(out, "date", cleanOptionalText(schedule.date));
	assignOptional(out, "time", cleanOptionalText(schedule.time));
	assignOptional(out, "endDate", cleanOptionalText(schedule.endDate));
	assignOptional(out, "partySize", validateNonNegativeNumber(schedule.partySize, "인원"));
	assignOptional(out, "location", cleanOptionalText(schedule.location));
	return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeAssumptions(assumptions: string[] | undefined): string[] | undefined {
	if (assumptions === undefined) return undefined;
	const cleaned = assumptions.map(entry => scrubOrderText(entry).trim()).filter(Boolean);
	return cleaned.length > 0 ? cleaned : undefined;
}

function normalizeStep(
	step: { label: string; status?: WebOrderStepStatus; detail?: string; screenshotUrl?: string },
	at: string,
): WebOrderStep {
	const label = cleanOptionalText(step.label);
	if (!label) throw new OrderError("진행 단계 이름이 필요해요", 400, "invalid_step");
	const status = step.status ?? "done";
	if (!VALID_STEP_STATUSES.has(status)) throw new OrderError("지원하지 않는 진행 단계 상태예요", 400, "invalid_step_status");
	const out: WebOrderStep = { at, label, status };
	assignOptional(out, "detail", cleanOptionalText(step.detail));
	assignOptional(out, "screenshotUrl", validateScreenshotUrl(step.screenshotUrl));
	return out;
}

function pushStep(order: WebOrder, step: WebOrderStep): void {
	order.steps.push(step);
	if (order.steps.length > MAX_STEPS) order.steps = order.steps.slice(-MAX_STEPS);
}

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(item => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => a.localeCompare(b));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function approvalBoundSnapshot(order: Omit<ApprovalBoundOrder, "id" | "revision">): Record<string, unknown> {
	return {
		kind: order.kind,
		merchant: { name: order.merchant.name, url: order.merchant.url ?? "", domain: order.merchant.domain ?? "" },
		title: order.title,
		items: order.items,
		schedule: order.schedule ?? null,
		totalAmount: order.totalAmount ?? null,
		currency: order.currency,
		paymentRequired: order.paymentRequired,
		cancelPolicy: order.cancelPolicy,
	};
}

export function computeOrderApprovalHash(order: ApprovalBoundOrder): string {
	const payload = { id: order.id, ...approvalBoundSnapshot(order), revision: order.revision };
	return createHash("sha256").update(canonicalJson(payload)).digest("hex").slice(0, 24);
}

export function sealOrderPayload(
	order: Pick<WebOrder, "id" | "revision" | "approvalHash" | "paymentRequired">,
	actor: string,
): { kind: "web_order_approval"; id: string; revision: number; approvalHash: string; paymentRequired: boolean; approvedBy: string } {
	return {
		kind: "web_order_approval",
		id: order.id,
		revision: order.revision,
		approvalHash: order.approvalHash,
		paymentRequired: order.paymentRequired,
		approvedBy: actor,
	};
}

export function sealOrderApproval(
	dataDir: string,
	order: Pick<WebOrder, "id" | "revision" | "approvalHash" | "paymentRequired">,
	actor: string,
): string {
	const sealedLine = sealLine(join(dataDir, "inbox.jsonl"), sealOrderPayload(order, actor));
	const parsed = JSON.parse(sealedLine) as { seal?: unknown };
	if (typeof parsed.seal !== "string" || !parsed.seal) throw new OrderError("승인 봉인 생성에 실패했어요", 500, "seal_failed");
	return parsed.seal;
}

export function verifyOrderApprovalSeal(dataDir: string, order: WebOrder): boolean {
	if (!order.approvalSeal || !order.approvedBy) return false;
	if (computeOrderApprovalHash(order) !== order.approvalHash) return false;
	const key = readSealKey(join(dataDir, "inbox.jsonl"));
	return isSealed(key, { ...sealOrderPayload(order, order.approvedBy), seal: order.approvalSeal });
}

const ordersFilePath = (dataDir: string): string => join(dataDir, "web-orders.json");

function quarantineCorruptFile(dataDir: string, file: string): void {
	try {
		renameSync(file, join(dataDir, `web-orders.json.corrupt-${Date.now()}`));
	} catch (err) {
		void err;
	}
}

function loadOrdersSync(dataDir: string): WebOrder[] {
	const file = ordersFilePath(dataDir);
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
	if (!raw.trim()) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (Array.isArray(parsed)) return parsed as WebOrder[];
		if (parsed && typeof parsed === "object" && Array.isArray((parsed as { orders?: unknown }).orders)) {
			return (parsed as { orders: WebOrder[] }).orders;
		}
		quarantineCorruptFile(dataDir, file);
		return [];
	} catch (err) {
		void err;
		quarantineCorruptFile(dataDir, file);
		return [];
	}
}

function pruneOrders(orders: WebOrder[]): WebOrder[] {
	if (orders.length <= MAX_ORDERS) return orders;
	const ranked = orders
		.map((order, index) => ({
			index,
			terminal: TERMINAL_STATUSES.has(order.status) ? 0 : 1,
			updatedAt: order.updatedAt,
			createdAt: order.createdAt,
		}))
		.sort((a, b) => a.terminal - b.terminal || a.updatedAt.localeCompare(b.updatedAt) || a.createdAt.localeCompare(b.createdAt) || a.index - b.index);
	const drop = new Set(ranked.slice(0, orders.length - MAX_ORDERS).map(item => item.index));
	return orders.filter((_, index) => !drop.has(index));
}

function saveOrdersSync(dataDir: string, orders: WebOrder[]): void {
	mkdirSync(dataDir, { recursive: true });
	const file = ordersFilePath(dataDir);
	const tmp = join(dataDir, `.web-orders.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	writeFileSync(tmp, JSON.stringify({ version: 1, orders: pruneOrders(orders) }, null, 2), { mode: 0o600 });
	renameSync(tmp, file);
}

function findOrderOrThrow(orders: WebOrder[], id: string): WebOrder {
	const found = orders.find(order => order.id === id);
	if (!found) throw new OrderError("주문/예약을 찾을 수 없어요", 404, "not_found");
	return found;
}

function clearApproval(order: WebOrder): void {
	delete order.approvalSeal;
	delete order.approvedAt;
	delete order.approvedBy;
}

function clearBlock(order: WebOrder): void {
	delete order.blockKind;
	delete order.blockReason;
}

function resolveNullable<T>(incoming: T | null | undefined, current: T | undefined, parse: (v: T) => T | undefined): T | undefined {
	if (incoming === null) return undefined;
	return incoming !== undefined ? parse(incoming) : current;
}

function applyOrderPatch(order: WebOrder, patch: UpdateWebOrderInput): boolean {
	const beforeBound = canonicalJson(approvalBoundSnapshot(order));
	const nextKind = patch.kind !== undefined ? normalizeKind(patch.kind) : order.kind;
	const nextTitle = patch.title !== undefined ? cleanOptionalText(patch.title) : order.title;
	if (!nextTitle) throw new OrderError("주문/예약 제목이 필요해요", 400, "invalid_title");

	let nextMerchant = order.merchant;
	if (patch.merchant !== undefined) {
		const pm = patch.merchant;
		const merged: WebOrderMerchant = {
			name: pm.name !== undefined ? pm.name : order.merchant.name,
			url: pm.url !== undefined ? pm.url : order.merchant.url,
			domain: pm.domain !== undefined ? pm.domain : pm.url !== undefined ? undefined : order.merchant.domain,
			category: pm.category !== undefined ? pm.category : order.merchant.category,
			playbookId: pm.playbookId !== undefined ? pm.playbookId : pm.url !== undefined || pm.domain !== undefined || pm.name !== undefined ? undefined : order.merchant.playbookId,
		};
		nextMerchant = normalizeMerchant(merged, nextTitle, nextKind);
	}

	order.kind = nextKind;
	order.merchant = nextMerchant;
	order.title = nextTitle;
	order.items = patch.items !== undefined ? normalizeItems(patch.items) : order.items;
	assignOptional(order, "schedule", resolveNullable(patch.schedule, order.schedule, normalizeSchedule));
	assignOptional(order, "totalAmount", resolveNullable(patch.totalAmount, order.totalAmount, v => validateNonNegativeNumber(v, "총 금액")));
	order.currency = patch.currency !== undefined ? cleanOptionalText(patch.currency)?.toUpperCase() || "KRW" : order.currency;
	order.paymentRequired = patch.paymentRequired !== undefined ? Boolean(patch.paymentRequired) : order.paymentRequired;
	order.cancelPolicy = patch.cancelPolicy !== undefined ? cleanOptionalText(patch.cancelPolicy) || DEFAULT_CANCEL_POLICY : order.cancelPolicy;
	assignOptional(order, "paymentMethodHint", resolveNullable(patch.paymentMethodHint, order.paymentMethodHint, cleanOptionalText));
	assignOptional(order, "assumptions", patch.assumptions !== undefined ? normalizeAssumptions(patch.assumptions) : order.assumptions);
	assignOptional(order, "notes", resolveNullable(patch.notes, order.notes, cleanOptionalText));
	assignOptional(order, "asideTabUrl", resolveNullable(patch.asideTabUrl, order.asideTabUrl, validateWebUrl));
	assignOptional(order, "handoffReason", resolveNullable(patch.handoffReason, order.handoffReason, cleanOptionalText));
	assignOptional(order, "spaceId", resolveNullable(patch.spaceId, order.spaceId, cleanOptionalText));

	const boundChanged = beforeBound !== canonicalJson(approvalBoundSnapshot(order));
	if (boundChanged) {
		order.revision += 1;
		order.approvalHash = computeOrderApprovalHash(order);
		clearApproval(order);
		if (order.status === "approved" || order.status === "handoff") order.status = "awaiting_approval";
	}
	return boundChanged;
}

export async function listWebOrders(
	dataDir: string,
	opts?: { status?: WebOrderStatus | "active"; target?: string; limit?: number },
): Promise<WebOrder[]> {
	return withOrderLock(dataDir, () => {
		let orders = loadOrdersSync(dataDir);
		if (opts?.status === "active") orders = orders.filter(order => ACTIVE_STATUSES.has(order.status));
		else if (opts?.status) orders = orders.filter(order => order.status === opts.status);
		if (opts?.target) orders = orders.filter(order => order.target === opts.target);
		orders.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
		if (opts?.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0) orders = orders.slice(0, Math.floor(opts.limit));
		return orders;
	});
}

export async function getWebOrder(dataDir: string, id: string): Promise<WebOrder | undefined> {
	return withOrderLock(dataDir, () => loadOrdersSync(dataDir).find(order => order.id === id));
}

export async function createWebOrder(dataDir: string, input: CreateWebOrderInput): Promise<WebOrder> {
	return withOrderLock(dataDir, () => {
		const now = nextIsoTimestamp();
		const kind = normalizeKind(input.kind);
		const title = cleanOptionalText(input.title);
		if (!title) throw new OrderError("주문/예약 제목이 필요해요", 400, "invalid_title");
		const order: WebOrder = {
			id: `ord_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`,
			kind,
			status: input.requestApproval ? "awaiting_approval" : "preparing",
			merchant: normalizeMerchant(input.merchant, title, kind),
			title,
			items: normalizeItems(input.items),
			currency: cleanOptionalText(input.currency)?.toUpperCase() || "KRW",
			paymentRequired: Boolean(input.paymentRequired),
			cancelPolicy: cleanOptionalText(input.cancelPolicy) || DEFAULT_CANCEL_POLICY,
			steps: input.initialStep ? [normalizeStep(input.initialStep, now)] : [],
			target: cleanOptionalText(input.target) || "owner",
			revision: 1,
			approvalHash: "",
			createdAt: now,
			updatedAt: now,
		};
		assignOptional(order, "schedule", normalizeSchedule(input.schedule));
		assignOptional(order, "totalAmount", validateNonNegativeNumber(input.totalAmount, "총 금액"));
		assignOptional(order, "paymentMethodHint", cleanOptionalText(input.paymentMethodHint));
		assignOptional(order, "assumptions", normalizeAssumptions(input.assumptions));
		assignOptional(order, "notes", cleanOptionalText(input.notes));
		assignOptional(order, "asideTabUrl", validateWebUrl(input.asideTabUrl));
		assignOptional(order, "handoffReason", cleanOptionalText(input.handoffReason));
		assignOptional(order, "spaceId", cleanOptionalText(input.spaceId));
		order.approvalHash = computeOrderApprovalHash(order);

		const orders = loadOrdersSync(dataDir);
		orders.push(order);
		saveOrdersSync(dataDir, orders);
		return order;
	});
}

export async function addWebOrderStep(
	dataDir: string,
	id: string,
	step: { label: string; status?: WebOrderStepStatus; detail?: string; screenshotUrl?: string; asideTabUrl?: string },
): Promise<WebOrder> {
	return withOrderLock(dataDir, () => {
		const orders = loadOrdersSync(dataDir);
		const order = findOrderOrThrow(orders, id);
		if (TERMINAL_STATUSES.has(order.status)) throw new OrderError("종료된 주문/예약에는 진행 단계를 추가할 수 없어요", 409, "terminal");
		const now = nextIsoTimestamp();
		const normalized = normalizeStep(step, now);
		if (step.asideTabUrl !== undefined) assignOptional(order, "asideTabUrl", validateWebUrl(step.asideTabUrl));
		pushStep(order, normalized);
		order.updatedAt = now;
		saveOrdersSync(dataDir, orders);
		return order;
	});
}

export async function updateWebOrder(dataDir: string, id: string, patch: UpdateWebOrderInput): Promise<WebOrder> {
	return withOrderLock(dataDir, () => {
		const orders = loadOrdersSync(dataDir);
		const order = findOrderOrThrow(orders, id);
		if (TERMINAL_STATUSES.has(order.status)) throw new OrderError("종료된 주문/예약은 수정할 수 없어요", 409, "terminal");
		applyOrderPatch(order, patch);
		order.updatedAt = nextIsoTimestamp();
		saveOrdersSync(dataDir, orders);
		return order;
	});
}

export async function requestWebOrderApproval(dataDir: string, id: string, patch?: UpdateWebOrderInput): Promise<WebOrder> {
	return withOrderLock(dataDir, () => {
		const orders = loadOrdersSync(dataDir);
		const order = findOrderOrThrow(orders, id);
		if (TERMINAL_STATUSES.has(order.status)) throw new OrderError("종료된 주문/예약은 승인을 요청할 수 없어요", 409, "terminal");
		if (patch) applyOrderPatch(order, patch);
		if (!order.cancelPolicy.trim()) order.cancelPolicy = DEFAULT_CANCEL_POLICY;
		clearApproval(order);
		clearBlock(order);
		order.status = "awaiting_approval";
		order.approvalHash = computeOrderApprovalHash(order);
		const now = nextIsoTimestamp();
		pushStep(order, { at: now, label: "승인 카드 요청", status: "done" });
		order.updatedAt = now;
		saveOrdersSync(dataDir, orders);
		return order;
	});
}

export async function decideWebOrder(
	dataDir: string,
	id: string,
	input: { action: "approve" | "handoff" | "reject" | "revise"; expectedHash?: string; note?: string; actor: string; handoffReason?: string },
): Promise<WebOrder> {
	return withOrderLock(dataDir, () => {
		const orders = loadOrdersSync(dataDir);
		const order = findOrderOrThrow(orders, id);
		if (TERMINAL_STATUSES.has(order.status)) throw new OrderError("이미 종료된 주문/예약은 결정할 수 없어요", 409, "terminal");
		const actor = cleanOptionalText(input.actor);
		if (!actor) throw new OrderError("결정자(actor) 정보가 필요해요", 400, "invalid_actor");
		const note = input.note !== undefined ? cleanOptionalText(input.note) : undefined;
		const now = nextIsoTimestamp();
		const stepNote = note ? { detail: note } : {};

		if (input.action === "approve") {
			if (order.status !== "awaiting_approval") throw new OrderError("승인 대기 상태의 주문/예약만 승인할 수 있어요", 409, "invalid_status");
			const currentHash = computeOrderApprovalHash(order);
			if (!input.expectedHash || input.expectedHash !== order.approvalHash || currentHash !== order.approvalHash) {
				throw new OrderError("주문/예약 내용이 변경되어 다시 확인이 필요해요", 409, "changed");
			}
			order.approvalSeal = sealOrderApproval(dataDir, order, actor);
			order.approvedAt = now;
			order.approvedBy = actor;
			order.decidedAt = now;
			if (input.note !== undefined) assignOptional(order, "ownerNote", note);
			if (order.paymentRequired) {
				order.status = "handoff";
				order.handoffReason = cleanOptionalText(input.handoffReason) || order.handoffReason || DEFAULT_HANDOFF_REASON;
				pushStep(order, { at: now, label: "주인 승인 — 결제 인계", status: "done", ...stepNote });
			} else {
				order.status = "approved";
				pushStep(order, { at: now, label: "주인 승인 완료", status: "done", ...stepNote });
			}
		} else if (input.action === "handoff") {
			order.status = "handoff";
			clearBlock(order);
			order.handoffReason = cleanOptionalText(input.handoffReason) || order.handoffReason || DEFAULT_HANDOFF_REASON;
			order.decidedAt = now;
			if (input.note !== undefined) assignOptional(order, "ownerNote", note);
			pushStep(order, { at: now, label: "주인에게 직접 진행 인계", status: "warn", ...stepNote });
		} else if (input.action === "revise") {
			order.status = "preparing";
			clearBlock(order);
			if (input.note !== undefined) assignOptional(order, "ownerNote", note);
			clearApproval(order);
			order.revision += 1;
			order.approvalHash = computeOrderApprovalHash(order);
			pushStep(order, { at: now, label: "주인 수정 요청", status: "warn", ...stepNote });
		} else if (input.action === "reject") {
			order.status = "rejected";
			clearBlock(order);
			order.decidedAt = now;
			if (input.note !== undefined) assignOptional(order, "ownerNote", note);
			clearApproval(order);
			pushStep(order, { at: now, label: "주인이 취소함", status: "fail", ...stepNote });
		} else {
			throw new OrderError("지원하지 않는 결정 액션이에요", 400, "invalid_action");
		}

		order.updatedAt = now;
		saveOrdersSync(dataDir, orders);
		return order;
	});
}

export async function completeWebOrder(
	dataDir: string,
	id: string,
	input: { confirmationRef?: string; summary?: string; byOwner?: boolean },
): Promise<WebOrder> {
	return withOrderLock(dataDir, () => {
		const orders = loadOrdersSync(dataDir);
		const order = findOrderOrThrow(orders, id);
		if (TERMINAL_STATUSES.has(order.status)) throw new OrderError("이미 종료된 주문/예약이에요", 409, "terminal");
		const confirmationRef = cleanOptionalText(input.confirmationRef);
		const summary = cleanOptionalText(input.summary);

		if (!input.byOwner) {
			if (order.status !== "approved" && order.status !== "handoff") {
				throw new OrderError("승인 또는 인계 상태에서만 완료 처리할 수 있어요", 409, "invalid_status");
			}
			if (!verifyOrderApprovalSeal(dataDir, order)) {
				throw new OrderError("주인의 유효한 승인 봉인이 없어 완료 처리할 수 없어요", 403, "unsealed");
			}
			if (order.paymentRequired && order.status === "handoff" && !confirmationRef) {
				throw new OrderError("결제 인계 건은 예약/주문 번호(confirmationRef) 확인 후 완료할 수 있어요", 400, "ref_required");
			}
		}

		const now = nextIsoTimestamp();
		order.status = "completed";
		clearBlock(order);
		if (confirmationRef) order.confirmationRef = confirmationRef;
		order.completedAt = now;
		order.updatedAt = now;
		const detail = summary || (confirmationRef ? `확인 번호: ${confirmationRef}` : undefined);
		pushStep(order, { at: now, label: input.byOwner ? "주인이 완료 처리" : "주문/예약 완료", status: "done", ...(detail ? { detail } : {}) });
		saveOrdersSync(dataDir, orders);
		recordOrderOutcome(dataDir, { domain: order.merchant.domain, playbookId: order.merchant.playbookId, outcome: "ok" });
		return order;
	});
}

export async function blockWebOrder(
	dataDir: string,
	id: string,
	input: { kind: WebOrderBlockKind; reason: string; asideTabUrl?: string },
): Promise<WebOrder> {
	return withOrderLock(dataDir, () => {
		const orders = loadOrdersSync(dataDir);
		const order = findOrderOrThrow(orders, id);
		if (TERMINAL_STATUSES.has(order.status)) throw new OrderError("종료된 주문/예약은 차단 상태로 전환할 수 없어요", 409, "terminal");
		if (!isWebOrderBlockKind(input.kind)) throw new OrderError("지원하지 않는 차단 유형이에요", 400, "invalid_block_kind");
		const reason = cleanOptionalText(input.reason);
		if (!reason) throw new OrderError("차단 사유가 필요해요", 400, "invalid_reason");
		if (input.asideTabUrl !== undefined) assignOptional(order, "asideTabUrl", validateWebUrl(input.asideTabUrl));
		const now = nextIsoTimestamp();
		order.status = "blocked";
		order.blockKind = input.kind;
		order.blockReason = reason;
		pushStep(order, { at: now, label: `차단·확인 필요 (${input.kind})`, status: "warn", detail: reason });
		order.updatedAt = now;
		saveOrdersSync(dataDir, orders);
		recordOrderOutcome(dataDir, {
			domain: order.merchant.domain,
			playbookId: order.merchant.playbookId,
			outcome: "blocked",
			reasonKind: input.kind,
			detail: reason,
		});
		return order;
	});
}

export async function resumeWebOrder(
	dataDir: string,
	id: string,
	input: { actor: string; note?: string },
): Promise<WebOrder> {
	return withOrderLock(dataDir, () => {
		const orders = loadOrdersSync(dataDir);
		const order = findOrderOrThrow(orders, id);
		if (order.status !== "blocked") throw new OrderError("차단 대기 상태인 건만 이어서 진행할 수 있어요", 409, "invalid_status");
		const actor = cleanOptionalText(input.actor);
		if (!actor) throw new OrderError("결정자(actor) 정보가 필요해요", 400, "invalid_actor");
		const note = input.note !== undefined ? cleanOptionalText(input.note) : undefined;
		const now = nextIsoTimestamp();
		order.status = "preparing";
		clearBlock(order);
		order.resumedAt = now;
		if (note !== undefined) assignOptional(order, "ownerNote", note);
		pushStep(order, { at: now, label: "주인 통과 완료 · 이어서 진행", status: "done", ...(note ? { detail: note } : {}) });
		order.updatedAt = now;
		saveOrdersSync(dataDir, orders);
		clearOrderDomainCooldown(dataDir, order.merchant.domain || order.merchant.playbookId);
		if (order.merchant.domain && order.merchant.playbookId && order.merchant.domain !== order.merchant.playbookId) {
			clearOrderDomainCooldown(dataDir, order.merchant.playbookId);
		}
		return order;
	});
}

export async function failWebOrder(dataDir: string, id: string, reason: string, reasonKind?: WebOrderBlockKind): Promise<WebOrder> {
	return withOrderLock(dataDir, () => {
		const orders = loadOrdersSync(dataDir);
		const order = findOrderOrThrow(orders, id);
		if (TERMINAL_STATUSES.has(order.status)) throw new OrderError("이미 종료된 주문/예약이에요", 409, "terminal");
		if (reasonKind !== undefined && !isWebOrderBlockKind(reasonKind)) throw new OrderError("지원하지 않는 차단 유형이에요", 400, "invalid_block_kind");
		const now = nextIsoTimestamp();
		const detail = cleanOptionalText(reason) || "알 수 없는 오류";
		order.status = "failed";
		clearBlock(order);
		order.updatedAt = now;
		pushStep(order, { at: now, label: "진행 실패", status: "fail", detail });
		saveOrdersSync(dataDir, orders);
		recordOrderOutcome(dataDir, {
			domain: order.merchant.domain,
			playbookId: order.merchant.playbookId,
			outcome: "failed",
			...(reasonKind ? { reasonKind } : {}),
			detail,
		});
		return order;
	});
}
