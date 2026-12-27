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
	| "from_report"
	| "add_asset";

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
	visual?: boolean;
	theme?: string;
	timeoutMs?: number;
	url?: string;
	name?: string;
	mime?: string;
	dataBase64?: string;
};

const SPACE_DESCRIPTION =
	'dotz Spaces: smart_create, create/update (center default view on user core goal, <=3 tabs, <=5 filter chips, surface editable domain formulas & dedup items, update existing id on revisions; style custom HTML as an independent commercial web app via :root brand tokens or data-dotz-nokit; dotzStudio charts/openDrawer, window.dotzSpace fetchData/openUrl/loadImage/renderChart/runAction), add_asset(url), patch_state, undo; reply [space:<id>].';

const CONTROL_KEYS = new Set([
	"action", "id", "prompt", "gatherContext", "title", "description", "icon", "html", "markdown", "path",
	"archetype", "query", "target", "pinned", "state", "set", "patch", "replace", "unset",
	"appendItem", "upsertItem", "removeItem", "toggleItem", "baseRev", "snapId", "reason", "refresh",
	"includeHtml", "visual", "theme", "timeoutMs", "data", "url", "name", "mime", "dataBase64",
]);

const ID_ACTIONS = new Set(["get", "update", "patch_state", "undo", "history", "rollback", "delete", "add_asset"]);

const DEFAULT_OUT_CAP = 6000;
const GET_HTML_CAP = 64_000;

function pickDefined(obj: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (v !== undefined) out[k] = v;
	}
	return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function formatOut(value: unknown, cap = DEFAULT_OUT_CAP, forceError?: boolean): { content: [{ type: "text"; text: string }]; isError?: boolean } {
	const raw = JSON.stringify(value);
	const text = raw.length > cap ? `${raw.slice(0, cap)}…[truncated ${raw.length - cap} chars]` : raw;
	const isErr = forceError === true || (isPlainRecord(value) && ("error" in value || value.ok === false));
	return isErr ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

function formatMutationOut(value: unknown, isCreate: boolean): { content: [{ type: "text"; text: string }]; isError?: boolean } {
	if (isPlainRecord(value) && isPlainRecord(value.visual)) {
		if (value.visual.ok === false) {
			const rules = Array.isArray(value.visual.violations)
				? Array.from(new Set(value.visual.violations.map((v: unknown) => (isPlainRecord(v) && typeof v.rule === "string" ? v.rule : "")).filter(Boolean)))
				: [];
			const enriched = {
				...value,
				visualFixRequired: true,
				nextAction: `시각 결함(${rules.join(", ") || "visual.violations"})이 발견됐어요. visual.shots 스크린샷을 확인하고 위반을 고친 뒤 dotz_space update로 다시 저장해 주세요.`,
			};
			return formatOut(enriched, DEFAULT_OUT_CAP, true);
		}
		if (isCreate && value.visual.ok === true && Array.isArray(value.visual.shots) && value.visual.shots.length > 0) {
			const enriched = {
				...value,
				designReview: {
					required: true,
					shots: value.visual.shots,
					checklist: [
						"사용자의 핵심 목적(기본 화면·기본 정렬·핵심 판정 기준)이 첫 화면에 곧바로 드러나고, 도메인 계산 근거(적정가·할인·가정값)가 투명하며, 중복 항목·과다 필터(칩 5개 이하·모바일 1줄)가 없는가",
						"dotz 기본 회색/파란 앱 테마를 그대로 쓰지 않고, 고른 상용 레퍼런스만의 브랜드 팔레트·표면 깊이·시각 앵커가 살아 있는가",
						"카드 1장에 핵심 3~4개 값만 두고 상세·메모는 드로어/패널로 분리했으며, 모바일(390×844)·다크 모드에서도 자연스러운가",
					],
					instruction: "visual.shots 스크린샷을 직접 확인하고, dotz 기본 화면처럼 밋밋하거나 AI 템플릿 느낌이 나면 dotz_space update로 1회 다듬으세요. 스크린샷은 내부 점검용이니 사용자 답장에는 [space:<id>]만 안내하세요.",
				},
			};
			return formatOut(enriched);
		}
	}
	return formatOut(value);
}

function sliceHtmlCleanly(html: string, maxChars: number): string {
	if (html.length <= maxChars) return html;
	const head = html.slice(0, maxChars);
	const lastClose = Math.max(head.lastIndexOf(">"), head.lastIndexOf("\n"));
	return lastClose >= Math.floor(maxChars * 0.5) ? head.slice(0, lastClose + 1) : head;
}

function stripHtmlField(obj: Record<string, unknown>, includeHtml: boolean): { value: Record<string, unknown>; hasHtml: boolean } {
	let out: Record<string, unknown> = obj;
	let hasHtml = false;
	if (typeof obj.html === "string") {
		hasHtml = true;
		if (!includeHtml) {
			const { html, ...rest } = obj;
			out = {
				...rest,
				htmlOmitted: true,
				hasHtml: html.length > 0,
				htmlBytes: Buffer.byteLength(html),
				htmlTotalChars: html.length,
				hint: "Pass includeHtml: true to inspect HTML",
			};
		}
	}
	if (isPlainRecord(out.space) && typeof out.space.html === "string") {
		const inner = stripHtmlField(out.space, includeHtml);
		hasHtml = hasHtml || inner.hasHtml;
		if (!includeHtml) out = { ...out, space: inner.value };
	}
	return { value: out, hasHtml };
}

function formatGetOut(value: unknown, includeHtml: boolean): { content: [{ type: "text"; text: string }]; isError?: boolean } {
	if (!isPlainRecord(value)) return formatOut(value, GET_HTML_CAP);
	const stripped = stripHtmlField(value, includeHtml);
	if (!stripped.hasHtml) return formatOut(value, GET_HTML_CAP);
	if (!includeHtml) return formatOut(stripped.value, DEFAULT_OUT_CAP);
	const full = JSON.stringify(value);
	if (full.length <= GET_HTML_CAP) return formatOut(value, GET_HTML_CAP);
	const topHtml = typeof value.html === "string" ? value.html : undefined;
	const nestedSpace = isPlainRecord(value.space) ? value.space : undefined;
	const nestedHtml = nestedSpace && typeof nestedSpace.html === "string" ? nestedSpace.html : undefined;
	const html = topHtml ?? nestedHtml ?? "";
	const { html: _h, ...restBase } = value;
	const rest: Record<string, unknown> = { ...restBase };
	if (nestedSpace && typeof nestedSpace.html === "string") {
		const { html: _sh, ...spaceRest } = nestedSpace;
		rest.space = spaceRest;
	}
	const build = (sliced: string) =>
		topHtml !== undefined
			? { ...rest, html: sliced, htmlTruncated: true, htmlTotalChars: html.length }
			: { ...rest, space: { ...(rest.space as Record<string, unknown>), html: sliced, htmlTruncated: true, htmlTotalChars: html.length } };
	const metaLen = JSON.stringify(build("")).length;
	let room = Math.max(0, GET_HTML_CAP - metaLen);
	let text = JSON.stringify(build(sliceHtmlCleanly(html, room)));
	while (text.length > GET_HTML_CAP && room > 0) {
		const over = text.length - GET_HTML_CAP;
		room = Math.max(0, room - Math.max(over, Math.ceil(room * 0.1)));
		text = JSON.stringify(build(sliceHtmlCleanly(html, room)));
	}
	if (text.length > GET_HTML_CAP) return formatOut(build(""), GET_HTML_CAP);
	return { content: [{ type: "text", text }] };
}

function compactArchetypes(value: unknown): unknown {
	if (!isPlainRecord(value)) return value;
	const archetypes = value.archetypes ?? value.items;
	if (archetypes === undefined) return value;
	const { items: _items, archetypes: _arch, studioKit, ...rest } = value;
	return pickDefined({ ...rest, archetypes, studioKit });
}

function compactSmartCreate(value: unknown): unknown {
	if (!isPlainRecord(value)) return value;
	const rec: Record<string, unknown> = { ...value };
	if (isPlainRecord(rec.space)) {
		if (rec.meta === undefined && rec.space.meta !== undefined) rec.meta = rec.space.meta;
		if (rec.state === undefined && rec.space.state !== undefined) rec.state = rec.space.state;
		if (rec.href === undefined && rec.space.href !== undefined) rec.href = rec.space.href;
		delete rec.space;
	}
	if (rec.verify !== undefined && rec.verification !== undefined) delete rec.verification;
	return rec;
}

function compactVerify(value: unknown): unknown {
	if (!isPlainRecord(value)) return value;
	if (value.static === undefined || value.verification === undefined) return value;
	const { verification: _dup, ...rest } = value;
	return rest;
}

export function spaceTool(pi: any, call: (path: string, init?: RequestInit) => Promise<any>): void {
	const z = pi.zod;
	const anyVal = typeof z.unknown === "function" ? z.unknown() : typeof z.any === "function" ? z.any() : {};

	pi.registerTool({
		name: SPACE_TOOL,
		label: "Dotz space",
		description: SPACE_DESCRIPTION,
		exposure: "search",
		searchText: "space spaces mini app interactive workspace dashboard tracker checklist planner compare research report deck slides presentation visual board studio simulator calculator action create smart_create undo edit state html canvas",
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
				"add_asset",
			]),
			id: z.string().optional(),
			prompt: z.string().optional(),
			gatherContext: z.boolean().optional(),
			title: z.string().optional(),
			description: z.string().optional(),
			icon: z.string().optional(),
			archetype: z.enum(["tracker", "planner", "compare", "research", "dashboard", "report", "deck"]).optional(),
			html: z.string().optional(),
			markdown: z.string().optional(),
			path: z.string().optional(),
			pinned: z.boolean().optional(),
			state: z.record(z.string(), anyVal).optional(),
			set: z.record(z.string(), anyVal).optional(),
			patch: z.record(z.string(), anyVal).optional(),
			unset: z.array(z.string()).optional(),
			replace: z.record(z.string(), anyVal).optional(),
			appendItem: z.record(z.string(), anyVal).optional(),
			upsertItem: z.record(z.string(), anyVal).optional(),
			removeItem: z.record(z.string(), anyVal).optional(),
			toggleItem: z.record(z.string(), anyVal).optional(),
			baseRev: z.number().optional(),
			query: z.string().optional(),
			target: z.string().optional(),
			snapId: z.string().optional(),
			reason: z.string().optional(),
			refresh: z.record(z.string(), anyVal).optional(),
			includeHtml: z.boolean().optional(),
			visual: z.boolean().optional(),
			theme: z.string().optional(),
			timeoutMs: z.number().optional(),
			url: z.string().optional(),
			name: z.string().optional(),
			mime: z.string().optional(),
			dataBase64: z.string().optional(),
			data: z.record(z.string(), anyVal).optional(),
		}),
		async execute(_id: string, raw: SpaceToolParams & { data?: Record<string, unknown> }, signal?: AbortSignal) {
			const bag = raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? raw.data : undefined;
			const p: SpaceToolParams & Record<string, unknown> = { ...(bag ?? {}), ...raw };
			const opt = signal ? { signal } : undefined;
			try {
				if (p.action === "archetypes") {
					return formatOut(compactArchetypes(await call("/api/spaces/archetypes", opt)));
				}
				if (p.action === "gather_context") {
					const query = typeof p.query === "string" ? p.query.trim() : "";
					if (!query) return formatOut({ error: "컨텍스트를 수집할 query를 입력해 주세요" }, DEFAULT_OUT_CAP, true);
					const payload = pickDefined({ query, target: p.target });
					return formatOut(await call("/api/spaces/context", { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
				}
				if (p.action === "list") {
					if (process.env.DOTZ_NET_SESSION === "1") {
						return formatOut({ error: "dotz_space list is blocked in external A2A session (DOTZ_NET_SESSION=1)" }, DEFAULT_OUT_CAP, true);
					}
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
					return formatOut(compactSmartCreate(await call("/api/spaces/smart-create", { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) })));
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
					return formatMutationOut(await call("/api/spaces", { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }), true);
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
					const payload = pickDefined({
						html: p.html,
						state: p.state,
						visual: p.visual,
						theme: p.theme,
						timeoutMs: p.timeoutMs,
					});
					if (rawId) {
						return formatOut(compactVerify(await call(`/api/spaces/${encodeURIComponent(rawId)}/verify`, { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) })));
					}
					if (typeof p.html === "string" && p.html.trim()) {
						return formatOut(compactVerify(await call("/api/spaces/verify", { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) })));
					}
					return formatOut({ error: "검증할 스페이스 id 또는 html을 입력해 주세요" }, DEFAULT_OUT_CAP, true);
				}
				if (!ID_ACTIONS.has(String(p.action))) {
					return formatOut({ error: `Invalid action: ${String(p.action)}` }, DEFAULT_OUT_CAP, true);
				}
				if (!rawId) return formatOut({ error: "스페이스 id를 입력해 주세요" }, DEFAULT_OUT_CAP, true);
				const enc = encodeURIComponent(rawId);

				if (p.action === "get") {
					return formatGetOut(await call(`/api/spaces/${enc}`, opt), p.includeHtml === true);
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
					return formatMutationOut(await call(`/api/spaces/${enc}`, { method: "PATCH", body: JSON.stringify(payload), ...(opt ?? {}) }), false);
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
				if (p.action === "add_asset") {
					const payload = pickDefined({ url: p.url, name: p.name, mime: p.mime, dataBase64: p.dataBase64 });
					return formatOut(await call(`/api/spaces/${enc}/assets`, { method: "POST", body: JSON.stringify(payload), ...(opt ?? {}) }));
				}
				return formatOut(await call(`/api/spaces/${enc}`, { method: "DELETE", ...(opt ?? {}) }));
			} catch (err) {
				return formatOut({ error: err instanceof Error ? err.message : String(err) }, DEFAULT_OUT_CAP, true);
			}
		},
	});
}
