export const SPACE_TOOL = "dotz_space";

type SpaceToolAction =
	| "list"
	| "get"
	| "create"
	| "smart_create"
	| "update"
	| "patch_state"
	| "undo"
	| "history"
	| "rollback"
	| "delete"
	| "archetypes"
	| "gather_context"
	| "verify"
	| "from_report";

type SpaceToolArchetype = "tracker" | "planner" | "compare" | "research" | "dashboard" | "report" | "deck";

type SpaceToolParams = {
	action: SpaceToolAction;
	id?: string;
	prompt?: string;
	gatherContext?: boolean;
	title?: string;
	description?: string;
	icon?: string;
	html?: string;
	markdown?: string;
	path?: string;
	archetype?: SpaceToolArchetype;
	query?: string;
	target?: string;
	pinned?: boolean;
	state?: Record<string, unknown>;
	set?: Record<string, unknown>;
	patch?: Record<string, unknown>;
	replace?: Record<string, unknown>;
	unset?: string[];
	appendItem?: Record<string, unknown>;
	upsertItem?: Record<string, unknown>;
	removeItem?: Record<string, unknown>;
	toggleItem?: Record<string, unknown>;
	baseRev?: number;
	snapId?: string;
	reason?: string;
	refresh?: Record<string, unknown>;
	includeHtml?: boolean;
};

const SPACE_DESCRIPTION =
	"dotz Spaces: smart_create (1-shot), patch_state (appendItem/upsertItem/removeItem/toggleItem), undo, or .dz-* + window.dotzSpace.bind(render); reply [space:<id>].";

const CONTROL_KEYS = new Set([
	"action", "id", "prompt", "gatherContext", "title", "description", "icon", "html", "markdown", "path",
	"archetype", "query", "target", "pinned", "state", "set", "patch", "replace", "unset",
	"appendItem", "upsertItem", "removeItem", "toggleItem", "baseRev", "snapId", "reason", "refresh", "includeHtml", "data",
]);

const DEFAULT_OUT_CAP = 6000;
const GET_HTML_CAP = 64_000;

function pickDefined(obj: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (v !== undefined) out[k] = v;
	}
	return out;
}

function formatOut(value: unknown, cap = DEFAULT_OUT_CAP): { content: [{ type: "text"; text: string }] } {
	return { content: [{ type: "text", text: JSON.stringify(value, null, 2).slice(0, cap) }] };
}

function sliceHtmlCleanly(html: string, maxChars: number): string {
	if (html.length <= maxChars) return html;
	const head = html.slice(0, maxChars);
	const lastClose = Math.max(head.lastIndexOf(">"), head.lastIndexOf("\n"));
	return lastClose >= Math.floor(maxChars * 0.5) ? head.slice(0, lastClose + 1) : head;
}

function formatGetOut(value: unknown, includeHtml: boolean): { content: [{ type: "text"; text: string }] } {
	if (!value || typeof value !== "object" || Array.isArray(value)) return formatOut(value, GET_HTML_CAP);
	const rec = value as Record<string, unknown>;
	if (typeof rec.html !== "string") return formatOut(value, GET_HTML_CAP);
	if (!includeHtml) {
		const { html, ...rest } = rec;
		return formatOut({ ...rest, htmlOmitted: true, htmlTotalChars: html.length }, DEFAULT_OUT_CAP);
	}
	const full = JSON.stringify(rec, null, 2);
	if (full.length <= GET_HTML_CAP) return { content: [{ type: "text", text: full }] };
	const { html, ...rest } = rec;
	const metaLen = JSON.stringify({ ...rest, html: "", htmlTruncated: true, htmlTotalChars: html.length }, null, 2).length;
	const room = Math.max(1024, Math.floor((GET_HTML_CAP - metaLen) * 0.85));
	const sliced = sliceHtmlCleanly(html, room);
	return {
		content: [
			{
				type: "text",
				text: JSON.stringify({ ...rest, html: sliced, htmlTruncated: true, htmlTotalChars: html.length }, null, 2),
			},
		],
	};
}

export function spaceTool(pi: any, call: (path: string, init?: RequestInit) => Promise<any>): void {
	const z = pi.zod;
	const anyVal = typeof z.unknown === "function" ? z.unknown() : typeof z.any === "function" ? z.any() : {};

	pi.registerTool({
		name: SPACE_TOOL,
		label: "Dotz space",
		description: SPACE_DESCRIPTION,
		exposure: "search",
		searchText: "space spaces mini app interactive workspace dashboard tracker checklist planner compare research report deck slides presentation visual board create smart_create undo edit state html canvas",
		parameters: z.object({
			action: z.enum([
				"list",
				"get",
				"create",
				"smart_create",
				"update",
				"patch_state",
				"undo",
				"history",
				"rollback",
				"delete",
				"archetypes",
				"gather_context",
				"verify",
				"from_report",
			]),
			id: z.string().optional(),
			prompt: z.string().optional(),
			title: z.string().optional(),
			description: z.string().optional(),
			archetype: z.enum(["tracker", "planner", "compare", "research", "dashboard", "report", "deck"]).optional(),
			html: z.string().optional(),
			path: z.string().optional(),
			state: z.record(z.string(), anyVal).optional(),
			set: z.record(z.string(), anyVal).optional(),
			unset: z.array(z.string()).optional(),
			replace: z.record(z.string(), anyVal).optional(),
			baseRev: z.number().optional(),
			query: z.string().optional(),
			target: z.string().optional(),
			snapId: z.string().optional(),
			refresh: z.record(z.string(), anyVal).optional(),
			includeHtml: z.boolean().optional(),
			data: z.record(z.string(), anyVal).optional(),
		}),
		async execute(_id: string, raw: SpaceToolParams & { data?: Record<string, unknown> }, signal?: AbortSignal) {
			const bag = raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? raw.data : undefined;
			const p: SpaceToolParams & Record<string, unknown> = { ...(bag ?? {}), ...raw };
			const opt = signal ? { signal } : undefined;
			if (p.action === "archetypes") {
				return formatOut(await call("/api/spaces/archetypes", opt));
			}
			if (p.action === "gather_context") {
				const query = typeof p.query === "string" ? p.query.trim() : "";
				if (!query) return formatOut({ error: "컨텍스트를 수집할 query를 입력해 주세요" });
				const payload = pickDefined({ query, target: p.target });
				return formatOut(await call("/api/spaces/context", { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
			}
			if (p.action === "list") {
				return formatOut(await call("/api/spaces", opt));
			}
			if (p.action === "smart_create") {
				let extraData: Record<string, unknown> | undefined = p.state;
				if (!extraData && bag) {
					const kept: Record<string, unknown> = {};
					for (const [k, v] of Object.entries(bag)) {
						if (!CONTROL_KEYS.has(k) && v !== undefined) kept[k] = v;
					}
					if (Object.keys(kept).length) extraData = kept;
				}
				const payload = pickDefined({
					id: p.id,
					prompt: p.prompt ?? p.query ?? p.title,
					title: p.title,
					description: p.description,
					icon: p.icon,
					archetype: p.archetype,
					target: p.target,
					gatherContext: p.gatherContext,
					data: extraData,
					pinned: p.pinned,
					refresh: p.refresh,
				});
				return formatOut(await call("/api/spaces/smart-create", { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
			}
			if (p.action === "create") {
				const payload = pickDefined({
					id: p.id,
					title: p.title,
					description: p.description,
					icon: p.icon,
					html: p.html,
					archetype: p.archetype,
					state: p.state,
					pinned: p.pinned,
					refresh: p.refresh,
				});
				return formatOut(await call("/api/spaces", { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
			}
			if (p.action === "from_report") {
				const payload = pickDefined({
					...(bag ?? {}),
					id: p.id,
					title: p.title,
					description: p.description,
					icon: p.icon,
					archetype: p.archetype,
					html: p.html,
					markdown: p.markdown,
					path: p.path,
					state: p.state,
					pinned: p.pinned,
					refresh: p.refresh,
				});
				return formatOut(await call("/api/spaces/from-report", { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
			}
			const rawId = typeof p.id === "string" ? p.id.trim() : "";
			if (p.action === "verify") {
				const payload = pickDefined({ html: p.html, state: p.state });
				if (rawId) {
					return formatOut(await call(`/api/spaces/${encodeURIComponent(rawId)}/verify`, { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
				}
				if (typeof p.html === "string" && p.html.trim()) {
					return formatOut(await call("/api/spaces/verify", { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
				}
				return formatOut({ error: "검증할 스페이스 id 또는 html을 입력해 주세요" });
			}
			if (!rawId) return formatOut({ error: "스페이스 id를 입력해 주세요" });
			const enc = encodeURIComponent(rawId);

			if (p.action === "get") {
				return formatGetOut(await call(`/api/spaces/${enc}`, opt), p.includeHtml !== false);
			}
			if (p.action === "update") {
				const payload = pickDefined({
					title: p.title,
					description: p.description,
					icon: p.icon,
					html: p.html,
					pinned: p.pinned,
					refresh: p.refresh,
					reason: p.reason,
				});
				return formatOut(await call(`/api/spaces/${enc}`, { method: "PATCH", body: JSON.stringify(payload), ...(opt ?? {}) }));
			}
			if (p.action === "patch_state") {
				const payload = pickDefined({
					baseRev: p.baseRev,
					set: p.set,
					patch: p.patch,
					unset: p.unset,
					replace: p.replace,
					appendItem: p.appendItem,
					upsertItem: p.upsertItem,
					removeItem: p.removeItem,
					toggleItem: p.toggleItem,
				});
				return formatOut(await call(`/api/spaces/${enc}/state`, { method: "PATCH", body: JSON.stringify(payload), ...(opt ?? {}) }));
			}
			if (p.action === "undo") {
				return formatOut(await call(`/api/spaces/${enc}/undo`, { method: "POST", body: JSON.stringify({}), ...(opt ?? {}) }));
			}
			if (p.action === "history") {
				return formatOut(await call(`/api/spaces/${enc}/history`, opt));
			}
			if (p.action === "rollback") {
				return formatOut(await call(`/api/spaces/${enc}/rollback`, { method: "POST", body: JSON.stringify({ snapId: p.snapId }), ...(opt ?? {}) }));
			}
			if (p.action === "delete") {
				return formatOut(await call(`/api/spaces/${enc}`, { method: "DELETE", ...(opt ?? {}) }));
			}
			return formatOut({ error: "지원하지 않는 action이에요" });
		},
	});
}
