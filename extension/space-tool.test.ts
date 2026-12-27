import { expect, test } from "bun:test";
import { jsonZod, params } from "./schema.ts";
import { SPACE_TOOL, spaceTool } from "./space-tool.ts";

function setup(responder?: (path: string, init?: RequestInit) => any) {
	let registered: any;
	const calls: { path: string; init?: RequestInit }[] = [];
	const pi = {
		zod: jsonZod,
		registerTool(tool: any) {
			registered = { ...tool, parameters: params(tool.parameters) };
		},
	};
	spaceTool(pi, async (path, init) => {
		calls.push({ path, init });
		return responder ? responder(path, init) : { ok: true, path };
	});
	return { tool: registered, calls };
}

test("spaceTool registers deferred search tool with jsonZod-compatible schema", () => {
	const { tool } = setup();
	expect(tool.name).toBe(SPACE_TOOL);
	expect(tool.exposure).toBe("search");
	expect(tool.searchText).toContain("space");
	expect(tool.description).toContain("window.dotzSpace");
	expect(tool.parameters.type).toBe("object");
	expect(tool.parameters.required).toEqual(["action"]);
});

test("spaceTool maps every action to the expected HTTP method, path, and body", async () => {
	const { tool, calls } = setup();

	await tool.execute("1", { action: "list" });
	expect(calls.at(-1)).toEqual({ path: "/api/spaces", init: undefined });

	await tool.execute("2", {
		action: "create",
		id: "board",
		title: "Board",
		html: "<p>hi</p>",
		state: { n: 1 },
		pinned: true,
	});
	expect(calls.at(-1)?.path).toBe("/api/spaces");
	expect(calls.at(-1)?.init?.method).toBe("POST");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
		id: "board",
		title: "Board",
		html: "<p>hi</p>",
		state: { n: 1 },
		pinned: true,
	});

	await tool.execute("3", { action: "get", id: "board" });
	expect(calls.at(-1)).toEqual({ path: "/api/spaces/board", init: undefined });

	await tool.execute("4", { action: "update", id: "board", title: "Board 2", html: "<p>v2</p>", reason: "edit" });
	expect(calls.at(-1)?.path).toBe("/api/spaces/board");
	expect(calls.at(-1)?.init?.method).toBe("PATCH");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({ title: "Board 2", html: "<p>v2</p>", reason: "edit" });

	await tool.execute("5", { action: "patch_state", id: "board", baseRev: 2, set: { a: 1 }, unset: ["old"] });
	expect(calls.at(-1)?.path).toBe("/api/spaces/board/state");
	expect(calls.at(-1)?.init?.method).toBe("PATCH");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({ baseRev: 2, set: { a: 1 }, unset: ["old"] });

	await tool.execute("6", { action: "history", id: "board" });
	expect(calls.at(-1)).toEqual({ path: "/api/spaces/board/history", init: undefined });

	await tool.execute("7", { action: "rollback", id: "board", snapId: "snap-1" });
	expect(calls.at(-1)?.path).toBe("/api/spaces/board/rollback");
	expect(calls.at(-1)?.init?.method).toBe("POST");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({ snapId: "snap-1" });

	await tool.execute("7b", { action: "add_asset", id: "board", url: "https://example.com/photo.jpg", name: "photo.jpg" });
	expect(calls.at(-1)?.path).toBe("/api/spaces/board/assets");
	expect(calls.at(-1)?.init?.method).toBe("POST");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({ url: "https://example.com/photo.jpg", name: "photo.jpg" });

	await tool.execute("8", { action: "delete", id: "board" });
	expect(calls.at(-1)?.path).toBe("/api/spaces/board");
	expect(calls.at(-1)?.init?.method).toBe("DELETE");

	await tool.execute("9", { action: "archetypes" });
	expect(calls.at(-1)).toEqual({ path: "/api/spaces/archetypes", init: undefined });

	await tool.execute("10", { action: "gather_context", query: "오사카 여행", target: "main" });
	expect(calls.at(-1)?.path).toBe("/api/spaces/context");
	expect(calls.at(-1)?.init?.method).toBe("POST");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({ query: "오사카 여행", target: "main" });

	await tool.execute("11", { action: "create", title: "준비물", archetype: "tracker", state: { items: [] } });
	expect(calls.at(-1)?.path).toBe("/api/spaces");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
		title: "준비물",
		archetype: "tracker",
		state: { items: [] },
	});

	const missing = await tool.execute("12", { action: "get" });
	expect(missing.isError).toBe(true);
	expect(JSON.parse(missing.content[0].text).error).toContain("id");

	const invalid = await tool.execute("13", { action: "bogus" });
	expect(invalid.isError).toBe(true);
	expect(JSON.parse(invalid.content[0].text).error).toContain("Invalid action");
});

test("spaceTool bounds returned compact JSON text with a truncation notice", async () => {
	const { tool } = setup(() => ({ huge: "x".repeat(9000) }));
	const out = await tool.execute("1", { action: "list" });
	expect(out.content[0].text).toContain("…[truncated ");
	expect(out.content[0].text.length).toBeLessThan(6060);
	expect(out.content[0].text).not.toContain("\n  ");
});

test("spaceTool exposes typed top-level params, report/deck archetypes, verify/from_report actions, and clean HTML get handling", async () => {
	const { tool, calls } = setup(path => {
		if (path === "/api/spaces/big") return { meta: { id: "big" }, html: `<div>${"<p>row</p>".repeat(1200)}</div>` };
		if (path === "/api/spaces/huge") return { meta: { id: "huge" }, html: `<div>${"<p>item</p>".repeat(8000)}</div>` };
		if (path === "/api/spaces/archetypes") {
			const list = [{ id: "tracker", label: "Tracker" }];
			return { items: list, archetypes: list, studioKit: { version: 2, tokens: [".dz-card"] } };
		}
		if (path === "/api/spaces/smart-create") {
			const sp = { meta: { id: "s1", title: "Compare" }, state: { rev: 1 }, href: "/spaces/s1" };
			return { ok: true, space: sp, ...sp, verify: { ok: true }, verification: { ok: true } };
		}
		if (path === "/api/spaces/verify") {
			return { ok: true, static: { ok: true, warnings: [] }, verification: { ok: true, warnings: [] } };
		}
		return { ok: true, path };
	});
	const props = tool.parameters.properties;
	for (const key of [
		"state", "set", "patch", "unset", "replace", "appendItem", "upsertItem", "removeItem", "toggleItem",
		"baseRev", "query", "target", "snapId", "refresh", "description", "icon", "markdown", "gatherContext",
		"reason", "pinned", "includeHtml", "data",
	]) {
		expect(props[key]).toBeDefined();
	}
	expect(props.archetype.enum).toEqual(expect.arrayContaining(["report", "deck"]));
	expect(props.action.enum).toEqual(expect.arrayContaining(["verify", "from_report"]));

	await tool.execute("v1", { action: "verify", id: "big", html: "<p>ok</p>" });
	expect(calls.at(-1)?.path).toBe("/api/spaces/big/verify");
	const v2 = await tool.execute("v2", { action: "verify", html: "<p>ok</p>" });
	expect(calls.at(-1)?.path).toBe("/api/spaces/verify");
	const v2Parsed = JSON.parse(v2.content[0].text);
	expect(v2Parsed.static).toEqual({ ok: true, warnings: [] });
	expect(v2Parsed.verification).toBeUndefined();

	const arch = await tool.execute("a1", { action: "archetypes" });
	const archParsed = JSON.parse(arch.content[0].text);
	expect(archParsed.items).toBeUndefined();
	expect(archParsed.archetypes).toEqual([{ id: "tracker", label: "Tracker" }]);
	expect(archParsed.studioKit).toEqual({ version: 2, tokens: [".dz-card"] });

	await tool.execute("fr", { action: "from_report", title: "분기 보고", archetype: "report", state: { sections: [] } });
	expect(calls.at(-1)?.path).toBe("/api/spaces/from-report");
	await tool.execute("fr2", { action: "from_report", path: "/tmp/deck.pptx", markdown: "# hi" });
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({ path: "/tmp/deck.pptx", markdown: "# hi" });

	const defaultGet = await tool.execute("g0", { action: "get", id: "big" });
	const defaultParsed = JSON.parse(defaultGet.content[0].text);
	expect(defaultParsed.html).toBeUndefined();
	expect(defaultParsed.htmlOmitted).toBe(true);
	expect(defaultParsed.hasHtml).toBe(true);
	expect(defaultParsed.htmlBytes).toBeGreaterThan(10000);
	expect(defaultParsed.hint).toContain("includeHtml: true");

	const fullGet = await tool.execute("g1", { action: "get", id: "big", includeHtml: true });
	const fullParsed = JSON.parse(fullGet.content[0].text);
	expect(fullParsed.html.length).toBeGreaterThan(10000);
	expect(fullParsed.html.endsWith("</div>")).toBe(true);

	const noHtml = await tool.execute("g2", { action: "get", id: "big", includeHtml: false });
	const noHtmlParsed = JSON.parse(noHtml.content[0].text);
	expect(noHtmlParsed.html).toBeUndefined();
	expect(noHtmlParsed.htmlOmitted).toBe(true);

	const hugeGet = await tool.execute("g3", { action: "get", id: "huge", includeHtml: true });
	const hugeParsed = JSON.parse(hugeGet.content[0].text);
	expect(hugeParsed.htmlTruncated).toBe(true);
	expect(hugeParsed.html.endsWith(">")).toBe(true);

	expect(props.action.enum).toEqual(expect.arrayContaining(["smart_create", "undo"]));
	expect(props.prompt).toBeDefined();
	expect(props.data).toBeDefined();

	const sc1 = await tool.execute("sc1", { action: "smart_create", prompt: "맥북 vs 그램 비교표", target: "main", gatherContext: true, state: { criteria: ["가격"] } });
	expect(calls.at(-1)?.path).toBe("/api/spaces/smart-create");
	expect(calls.at(-1)?.init?.method).toBe("POST");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
		prompt: "맥북 vs 그램 비교표",
		target: "main",
		gatherContext: true,
		data: { criteria: ["가격"] },
	});
	const sc1Parsed = JSON.parse(sc1.content[0].text);
	expect(sc1Parsed.space).toBeUndefined();
	expect(sc1Parsed.verification).toBeUndefined();
	expect(sc1Parsed.meta.id).toBe("s1");
	expect(sc1Parsed.verify).toEqual({ ok: true });

	await tool.execute("ps1", {
		action: "patch_state",
		id: "big",
		appendItem: { listKey: "items", item: { text: "새 항목" } },
		toggleItem: { id: "i-1", field: "done" },
	});
	expect(calls.at(-1)?.path).toBe("/api/spaces/big/state");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
		appendItem: { listKey: "items", item: { text: "새 항목" } },
		toggleItem: { id: "i-1", field: "done" },
	});

	await tool.execute("u1", { action: "undo", id: "big" });
	expect(calls.at(-1)?.path).toBe("/api/spaces/big/undo");
	expect(calls.at(-1)?.init?.method).toBe("POST");
});

test("spaceTool enforces DOTZ_NET_SESSION=1 on list, forwards verify visual/theme/timeoutMs/html, and caps nested space.html", async () => {
	const savedNet = process.env.DOTZ_NET_SESSION;
	try {
		const { tool, calls } = setup(path => {
			if (path === "/api/spaces/nested-huge") {
				return { ok: true, space: { meta: { id: "nested-huge" }, html: `<div>${"<p>item</p>".repeat(8000)}</div>` } };
			}
			return { ok: true, path };
		});

		process.env.DOTZ_NET_SESSION = "1";
		const blockedList = await tool.execute("l1", { action: "list" });
		expect(blockedList.isError).toBe(true);
		expect(calls).toHaveLength(0);
		delete process.env.DOTZ_NET_SESSION;

		await tool.execute("v-opts", { action: "verify", id: "s1", html: "<p>v</p>", visual: true, theme: "dark", timeoutMs: 8000 });
		expect(calls.at(-1)?.path).toBe("/api/spaces/s1/verify");
		expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({ html: "<p>v</p>", visual: true, theme: "dark", timeoutMs: 8000 });

		const nestedNoHtml = await tool.execute("g-no", { action: "get", id: "nested-huge" });
		const parsedNo = JSON.parse(nestedNoHtml.content[0].text);
		expect(parsedNo.space.html).toBeUndefined();
		expect(parsedNo.space.htmlOmitted).toBe(true);

		const nestedWithHtml = await tool.execute("g-yes", { action: "get", id: "nested-huge", includeHtml: true });
		expect(nestedWithHtml.content[0].text.length).toBeLessThanOrEqual(64_000);
		const parsedYes = JSON.parse(nestedWithHtml.content[0].text);
		expect(parsedYes.space.htmlTruncated).toBe(true);
		expect(parsedYes.space.html.endsWith(">")).toBe(true);
	} finally {
		if (savedNet === undefined) delete process.env.DOTZ_NET_SESSION;
		else process.env.DOTZ_NET_SESSION = savedNet;
	}
});

test("spaceTool flags create/update as isError with visualFixRequired when auto visual verification fails", async () => {
	const { tool } = setup(path => {
		if (path === "/api/spaces" || path === "/api/spaces/bad-ui") {
			return {
				ok: true,
				meta: { id: "bad-ui", title: "Bad UI" },
				visual: { ok: false, score: 84, counts: { "svg-overlap": 1 }, violations: [{ rule: "svg-overlap", value: "'12.1억' ↔ '12.5억'" }], shots: ["/tmp/shot.png"] },
			};
		}
		return { ok: true };
	});
	const created = await tool.execute("v1", { action: "create", id: "bad-ui", title: "Bad UI", html: "<svg></svg>" });
	expect(created.isError).toBe(true);
	const body = JSON.parse(created.content[0].text);
	expect(body.visualFixRequired).toBe(true);
	expect(body.nextAction).toContain("dotz_space update");

	const updated = await tool.execute("v2", { action: "update", id: "bad-ui", html: "<svg></svg>" });
	expect(updated.isError).toBe(true);
	expect(JSON.parse(updated.content[0].text).visualFixRequired).toBe(true);
});

test("spaceTool attaches designReview on custom create with clean shots and omits it on clean update", async () => {
	const { tool } = setup(path => {
		if (path === "/api/spaces" || path === "/api/spaces/good-ui") {
			return {
				ok: true,
				meta: { id: "good-ui", title: "Good UI" },
				visual: { ok: true, score: 100, counts: {}, violations: [], shots: ["/tmp/1280-light.png", "/tmp/390-dark.png"] },
			};
		}
		return { ok: true };
	});
	const created = await tool.execute("c1", { action: "create", id: "good-ui", title: "Good UI", html: "<main></main>" });
	expect(created.isError).toBeUndefined();
	const createdBody = JSON.parse(created.content[0].text);
	expect(createdBody.designReview?.required).toBe(true);
	expect(createdBody.designReview?.shots).toEqual(["/tmp/1280-light.png", "/tmp/390-dark.png"]);

	const updated = await tool.execute("u1", { action: "update", id: "good-ui", html: "<main></main>" });
	expect(updated.isError).toBeUndefined();
	expect(JSON.parse(updated.content[0].text).designReview).toBeUndefined();
});
