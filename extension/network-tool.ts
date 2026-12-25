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
	"dotz Network (E2E A2A). me|contacts|invite|ask_peer|reply|threads|propose_commit; extra fields (topic,text,note) in data.";

function pickDefined(obj: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (v !== undefined) out[k] = v;
	}
	return out;
}

function formatResult(value: unknown): { content: [{ type: "text"; text: string }] } {
	return { content: [{ type: "text", text: JSON.stringify(value, null, 2).slice(0, 6000) }] };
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
			text: z.string().optional(),
			data: z.record(z.string(), anyVal).optional(),
		}),
		async execute(_id: string, raw: NetworkToolParams & { data?: Record<string, unknown> }, signal?: AbortSignal) {
			const p: NetworkToolParams = { ...(raw.data as Partial<NetworkToolParams> | undefined), ...raw };
			const opt = signal ? { signal } : undefined;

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
				const cid = typeof p.contactId === "string" ? p.contactId.trim() : "";
				const qs = cid ? `?contactId=${encodeURIComponent(cid)}` : "";
				return formatResult(await call(`/api/network/threads${qs}`, opt));
			}
			if (p.action === "ask_peer") {
				const contactId = typeof p.contactId === "string" ? p.contactId.trim() : "";
				const topic = typeof p.topic === "string" ? p.topic.trim() : "";
				const text = typeof p.text === "string" ? p.text.trim() : "";
				if (!contactId || !topic || !text) {
					return formatResult({ error: "contactId, topic, text를 모두 입력해 주세요" });
				}
				return formatResult(
					await call("/api/network/threads", {
						method: "POST",
						body: JSON.stringify({ contactId, topic, text, kind: "message" }),
						...(opt ?? {}),
					}),
				);
			}
			const threadId = typeof p.threadId === "string" ? p.threadId.trim() : "";
			if (!threadId) {
				return formatResult({ error: "threadId를 입력해 주세요" });
			}
			const text = typeof p.text === "string" ? p.text.trim() : "";
			if (!text) {
				return formatResult({ error: "보낼 메시지 text를 입력해 주세요" });
			}
			const enc = encodeURIComponent(threadId);
			if (p.action === "reply") {
				return formatResult(
					await call(`/api/network/threads/${enc}/send`, {
						method: "POST",
						body: JSON.stringify({ text, kind: "message" }),
						...(opt ?? {}),
					}),
				);
			}
			if (p.action === "propose_commit") {
				return formatResult(
					await call(`/api/network/threads/${enc}/send`, {
						method: "POST",
						body: JSON.stringify({ text, kind: "proposal" }),
						...(opt ?? {}),
					}),
				);
			}
			return formatResult({ error: "지원하지 않는 action이에요" });
		},
	});
}
