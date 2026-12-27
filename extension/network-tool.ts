export const NETWORK_TOOL = "dotz_network";

type NetworkAction = "me" | "contacts" | "invite" | "ask_peer" | "reply" | "threads" | "propose_commit";

type NetworkToolParams = {
	action: NetworkAction;
	contactId?: string;
	threadId?: string;
	topic?: string;
	text?: string;
	note?: string;
	ttlHours?: number;
	directUrl?: string;
	relayUrl?: string;
};

const NETWORK_DESCRIPTION =
	"dotz Network (E2E A2A): me|contacts|invite|ask_peer|reply|threads|propose_commit; extra opts in data.";

const MAX_OUT_CHARS = 6000;

function pickDefined(obj: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (v !== undefined) out[k] = v;
	}
	return out;
}

function stripQrSvg(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const rec = value as Record<string, unknown>;
	if (!("qrSvg" in rec) || rec.qrSvg === undefined) return value;
	const { qrSvg: _qr, ...rest } = rec;
	return { ...rest, qrSvgOmitted: true };
}

function formatResult(value: unknown, forceError?: boolean): { content: [{ type: "text"; text: string }]; isError?: boolean } {
	const cleaned = stripQrSvg(value);
	const raw = JSON.stringify(cleaned);
	const text = raw.length > MAX_OUT_CHARS ? `${raw.slice(0, MAX_OUT_CHARS)}…[truncated ${raw.length - MAX_OUT_CHARS} chars]` : raw;
	const isErr =
		forceError === true ||
		Boolean(cleaned && typeof cleaned === "object" && !Array.isArray(cleaned) && ("error" in cleaned || (cleaned as Record<string, unknown>).ok === false));
	return isErr ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

export function networkTool(pi: any, call: (path: string, init?: RequestInit) => Promise<any>): void {
	const z = pi.zod;
	const anyVal = typeof z.unknown === "function" ? z.unknown() : typeof z.any === "function" ? z.any() : {};

	pi.registerTool({
		name: NETWORK_TOOL,
		label: "Dotz network",
		description: NETWORK_DESCRIPTION,
		exposure: "search",
		searchText: "network a2a peer agent contact invite thread encrypted message friend family colleague",
		parameters: z.object({
			action: z.enum(["me", "contacts", "invite", "ask_peer", "reply", "threads", "propose_commit"]),
			contactId: z.string().optional(),
			threadId: z.string().optional(),
			topic: z.string().optional(),
			text: z.string().optional(),
			data: z.record(z.string(), anyVal).optional(),
		}),
		async execute(_id: string, raw: NetworkToolParams & { data?: unknown }, signal?: AbortSignal) {
			if (raw.data !== undefined && (typeof raw.data !== "object" || raw.data === null || Array.isArray(raw.data))) {
				return formatResult({ error: "data must be a plain object" }, true);
			}
			const bag = raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? (raw.data as Partial<NetworkToolParams>) : undefined;
			const p: NetworkToolParams = { ...(bag ?? {}), ...pickDefined(raw as Record<string, unknown>) } as NetworkToolParams;
			const opt = signal ? { signal } : undefined;
			try {
				if (p.action === "me") {
					return formatResult(await call("/api/network/me", opt));
				}
				if (p.action === "contacts") {
					return formatResult(await call("/api/network/contacts", opt));
				}
				if (p.action === "invite") {
					const payload = pickDefined({
						note: p.note,
						ttlHours: p.ttlHours,
						directUrl: p.directUrl,
						relayUrl: p.relayUrl,
					});
					return formatResult(await call("/api/network/invites", { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
				}
				if (p.action === "threads") {
					if (process.env.DOTZ_NET_SESSION === "1") {
						return formatResult({ error: "dotz_network threads is blocked in external A2A session (DOTZ_NET_SESSION=1)" }, true);
					}
					const cid = typeof p.contactId === "string" ? p.contactId.trim() : "";
					const qs = cid ? `?contactId=${encodeURIComponent(cid)}` : "";
					return formatResult(await call(`/api/network/threads${qs}`, opt));
				}
				if (p.action === "ask_peer") {
					const contactId = typeof p.contactId === "string" ? p.contactId.trim() : "";
					const topic = typeof p.topic === "string" ? p.topic.trim() : "";
					const text = typeof p.text === "string" ? p.text.trim() : "";
					if (!contactId || !topic || !text) {
						return formatResult({ error: "contactId, topic, text를 모두 입력해 주세요" }, true);
					}
					return formatResult(
						await call("/api/network/threads", {
							method: "POST",
							body: JSON.stringify({ contactId, topic, text, kind: "message" }),
							...(opt ?? {}),
						}),
					);
				}
				if (p.action === "reply" || p.action === "propose_commit") {
					const threadId = typeof p.threadId === "string" ? p.threadId.trim() : "";
					if (!threadId) {
						return formatResult({ error: "threadId를 입력해 주세요" }, true);
					}
					const text = typeof p.text === "string" ? p.text.trim() : "";
					if (!text) {
						return formatResult({ error: "보낼 메시지 text를 입력해 주세요" }, true);
					}
					const enc = encodeURIComponent(threadId);
					const kind = p.action === "reply" ? "message" : "proposal";
					return formatResult(
						await call(`/api/network/threads/${enc}/send`, {
							method: "POST",
							body: JSON.stringify({ text, kind }),
							...(opt ?? {}),
						}),
					);
				}
				return formatResult({ error: `Invalid action: ${String(p.action)}` }, true);
			} catch (err) {
				return formatResult({ error: err instanceof Error ? err.message : String(err) }, true);
			}
		},
	});
}
