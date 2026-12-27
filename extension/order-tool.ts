export const ORDER_TOOL = "dotz_order";

type OrderAction = "playbook" | "create" | "step" | "update" | "block" | "request_approval" | "status" | "list" | "complete" | "fail";

type OrderToolParams = {
	action: OrderAction;
	id?: string;
	query?: string;
	url?: string;
	kind?: "booking" | "order" | "inquiry";
	status?: string;
	title?: string;
	merchant?: string | Record<string, unknown>;
	items?: unknown[];
	schedule?: Record<string, unknown>;
	totalAmount?: number;
	currency?: string;
	paymentRequired?: boolean;
	paymentMethodHint?: string;
	cancelPolicy?: string;
	assumptions?: string[];
	notes?: string;
	label?: string;
	stepStatus?: "done" | "run" | "warn" | "fail";
	detail?: string;
	screenshotUrl?: string;
	asideTabUrl?: string;
	confirmationRef?: string;
	summary?: string;
	reason?: string;
	blockKind?: "captcha" | "login" | "2fa" | "waf" | "app_only" | "dom_changed" | "sold_out" | "timeout";
	spaceId?: string;
	target?: string;
	requestApproval?: boolean;
	limit?: number;
};

const ORDER_DESCRIPTION =
	"Web booking & ordering: playbook|create|step|update|block|request_approval|status|list|complete|fail; extra fields in data. Pause at request_approval before submit/payment; call block on CAPTCHA/WAF/login/2FA/app_only.";

const MAX_OUT_CHARS = 6000;

function pickDefined(obj: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (v !== undefined) out[k] = v;
	}
	return out;
}

function formatResult(value: unknown, forceError?: boolean): { content: [{ type: "text"; text: string }]; isError?: boolean } {
	const raw = JSON.stringify(value);
	const text = raw.length > MAX_OUT_CHARS ? `${raw.slice(0, MAX_OUT_CHARS)}…[truncated ${raw.length - MAX_OUT_CHARS} chars]` : raw;
	const isErr =
		forceError === true ||
		Boolean(value && typeof value === "object" && !Array.isArray(value) && ("error" in value || (value as Record<string, unknown>).ok === false));
	return isErr ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

function normalizeMerchant(raw: unknown, urlFallback?: string): Record<string, unknown> | undefined {
	if (typeof raw === "string" && raw.trim()) {
		return pickDefined({ name: raw.trim(), url: urlFallback?.trim() || undefined });
	}
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		const rec = raw as Record<string, unknown>;
		return pickDefined({ ...rec, url: rec.url ?? (urlFallback?.trim() || undefined) });
	}
	return undefined;
}

function buildOrderPayload(p: OrderToolParams, includeDefaultTarget: boolean): Record<string, unknown> {
	const merchant = normalizeMerchant(p.merchant, p.url);
	const target = typeof p.target === "string" && p.target.trim() ? p.target.trim() : includeDefaultTarget ? (process.env.DOTZ_CONV || "main") : undefined;
	return pickDefined({
		kind: p.kind,
		merchant,
		title: p.title,
		items: p.items,
		schedule: p.schedule,
		totalAmount: p.totalAmount,
		currency: p.currency,
		paymentRequired: p.paymentRequired,
		paymentMethodHint: p.paymentMethodHint,
		cancelPolicy: p.cancelPolicy,
		assumptions: p.assumptions,
		notes: p.notes,
		asideTabUrl: p.asideTabUrl,
		spaceId: p.spaceId,
		target,
		requestApproval: p.requestApproval,
	});
}

export function orderTool(pi: any, call: (path: string, init?: RequestInit) => Promise<any>): void {
	const z = pi.zod;
	const anyVal = typeof z.unknown === "function" ? z.unknown() : typeof z.any === "function" ? z.any() : {};

	pi.registerTool({
		name: ORDER_TOOL,
		label: "Dotz web order",
		description: ORDER_DESCRIPTION,
		exposure: "search",
		searchText: "order booking reserve reservation buy shop cart checkout playbook approval handoff restaurant hotel flight train ticket",
		parameters: z.object({
			action: z.enum(["playbook", "create", "step", "update", "block", "request_approval", "status", "list", "complete", "fail"]),
			id: z.string().optional(),
			query: z.string().optional(),
			url: z.string().optional(),
			kind: z.enum(["booking", "order", "inquiry"]).optional(),
			title: z.string().optional(),
			label: z.string().optional(),
			detail: z.string().optional(),
			data: z.record(z.string(), anyVal).optional(),
		}),
		async execute(_id: string, raw: OrderToolParams & { data?: unknown }, signal?: AbortSignal) {
			if (process.env.DOTZ_NET_SESSION === "1") {
				return formatResult({ error: "dotz_order is blocked in external A2A session (DOTZ_NET_SESSION=1)" }, true);
			}
			if (process.env.DOTZ_CONV === "quick") {
				return formatResult({ error: "dotz_order is blocked in quick chat; hand off to main" }, true);
			}
			if (raw.data !== undefined && (typeof raw.data !== "object" || raw.data === null || Array.isArray(raw.data))) {
				return formatResult({ error: "data must be a plain object" }, true);
			}
			const bag = raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? (raw.data as Partial<OrderToolParams>) : undefined;
			const p: OrderToolParams = { ...(bag ?? {}), ...pickDefined(raw as Record<string, unknown>) } as OrderToolParams;
			const opt = signal ? { signal } : undefined;
			try {
				if (p.action === "playbook") {
					const qs = new URLSearchParams();
					const q = (p.query ?? p.url ?? "").trim();
					if (q) qs.set("q", q);
					if (p.kind) qs.set("kind", p.kind);
					const suffix = qs.toString() ? `?${qs.toString()}` : "";
					return formatResult(await call(`/api/orders/playbooks${suffix}`, opt));
				}
				if (p.action === "list") {
					const qs = new URLSearchParams();
					if (typeof p.status === "string" && p.status.trim()) qs.set("status", p.status.trim());
					if (typeof p.limit === "number" && Number.isFinite(p.limit)) qs.set("limit", String(Math.trunc(p.limit)));
					const suffix = qs.toString() ? `?${qs.toString()}` : "";
					return formatResult(await call(`/api/orders${suffix}`, opt));
				}
				if (p.action === "create") {
					const payload = buildOrderPayload(p, true);
					if (typeof p.label === "string" && p.label.trim()) {
						payload.initialStep = pickDefined({ label: p.label.trim(), status: p.stepStatus ?? "run", detail: p.detail, screenshotUrl: p.screenshotUrl });
					}
					return formatResult(await call("/api/orders", { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
				}
				const orderId = typeof p.id === "string" ? p.id.trim() : "";
				if (!orderId) return formatResult({ error: "id를 입력해 주세요" }, true);
				const enc = encodeURIComponent(orderId);
				if (p.action === "status") {
					return formatResult(await call(`/api/orders/${enc}`, opt));
				}
				if (p.action === "step") {
					const label = typeof p.label === "string" ? p.label.trim() : "";
					if (!label) return formatResult({ error: "진행 단계 label을 입력해 주세요" }, true);
					const payload = pickDefined({
						label,
						status: p.stepStatus ?? "done",
						detail: p.detail,
						screenshotUrl: p.screenshotUrl,
						asideTabUrl: p.asideTabUrl,
					});
					return formatResult(await call(`/api/orders/${enc}/steps`, { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
				}
				if (p.action === "update") {
					const payload = buildOrderPayload(p, false);
					return formatResult(await call(`/api/orders/${enc}`, { method: "PATCH", body: JSON.stringify(payload), ...(opt ?? {}) }));
				}
				if (p.action === "block") {
					const reason = typeof p.reason === "string" && p.reason.trim() ? p.reason.trim() : typeof p.detail === "string" ? p.detail.trim() : "";
					if (!reason) return formatResult({ error: "차단 사유 reason을 입력해 주세요" }, true);
					const payload = pickDefined({ kind: p.blockKind ?? "waf", reason, asideTabUrl: p.asideTabUrl });
					return formatResult(await call(`/api/orders/${enc}/block`, { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
				}
				if (p.action === "request_approval") {
					const payload = buildOrderPayload(p, false);
					return formatResult(await call(`/api/orders/${enc}/request-approval`, { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
				}
				if (p.action === "complete") {
					const payload = pickDefined({ confirmationRef: p.confirmationRef, summary: p.summary });
					return formatResult(await call(`/api/orders/${enc}/complete`, { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
				}
				if (p.action === "fail") {
					const reason = typeof p.reason === "string" && p.reason.trim() ? p.reason.trim() : typeof p.detail === "string" ? p.detail.trim() : "";
					if (!reason) return formatResult({ error: "실패 사유 reason을 입력해 주세요" }, true);
					const payload = pickDefined({ reason, kind: p.blockKind });
					return formatResult(await call(`/api/orders/${enc}/fail`, { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
				}
				return formatResult({ error: `지원하지 않는 action이에요: ${String(p.action)}` }, true);
			} catch (err) {
				return formatResult({ error: err instanceof Error ? err.message : String(err) }, true);
			}
		},
	});
}
