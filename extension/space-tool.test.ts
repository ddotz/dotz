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
	expect(JSON.parse(missing.content[0].text).error).toContain("id");
});

test("spaceTool bounds returned JSON text to 6000 characters", async () => {
	const { tool } = setup(() => ({ huge: "x".repeat(9000) }));
	const out = await tool.execute("1", { action: "list" });
	expect(out.content[0].text.length).toBe(6000);
});

test("spaceTool exposes typed top-level params, report/deck archetypes, verify/from_report actions, and clean HTML get handling", async () => {
	const { tool, calls } = setup(path => {
		if (path === "/api/spaces/big") return { meta: { id: "big" }, html: `<div>${"<p>row</p>".repeat(1200)}</div>` };
		if (path === "/api/spaces/huge") return { meta: { id: "huge" }, html: `<div>${"<p>item</p>".repeat(8000)}</div>` };
		return { ok: true, path };
	});
	const props = tool.parameters.properties;
	for (const key of ["state", "set", "unset", "replace", "baseRev", "query", "target", "snapId", "refresh", "description", "includeHtml", "data"]) {
		expect(props[key]).toBeDefined();
	}
	expect(props.archetype.enum).toEqual(expect.arrayContaining(["report", "deck"]));
	expect(props.action.enum).toEqual(expect.arrayContaining(["verify", "from_report"]));

	await tool.execute("v1", { action: "verify", id: "big", html: "<p>ok</p>" });
	expect(calls.at(-1)?.path).toBe("/api/spaces/big/verify");
	await tool.execute("v2", { action: "verify", html: "<p>ok</p>" });
	expect(calls.at(-1)?.path).toBe("/api/spaces/verify");
	await tool.execute("fr", { action: "from_report", title: "분기 보고", archetype: "report", state: { sections: [] } });
	expect(calls.at(-1)?.path).toBe("/api/spaces/from-report");
	await tool.execute("fr2", { action: "from_report", path: "/tmp/deck.pptx", markdown: "# hi" });
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({ path: "/tmp/deck.pptx", markdown: "# hi" });

	const fullGet = await tool.execute("g1", { action: "get", id: "big" });
	const fullParsed = JSON.parse(fullGet.content[0].text);
	expect(fullParsed.html.length).toBeGreaterThan(10000);
	expect(fullParsed.html.endsWith("</div>")).toBe(true);

	const noHtml = await tool.execute("g2", { action: "get", id: "big", includeHtml: false });
	const noHtmlParsed = JSON.parse(noHtml.content[0].text);
	expect(noHtmlParsed.html).toBeUndefined();
	expect(noHtmlParsed.htmlOmitted).toBe(true);

	const hugeGet = await tool.execute("g3", { action: "get", id: "huge" });
	const hugeParsed = JSON.parse(hugeGet.content[0].text);
	expect(hugeParsed.htmlTruncated).toBe(true);
	expect(hugeParsed.html.endsWith(">")).toBe(true);

	expect(props.action.enum).toEqual(expect.arrayContaining(["smart_create", "undo"]));
	expect(props.prompt).toBeDefined();
	expect(props.data).toBeDefined();

	await tool.execute("sc1", { action: "smart_create", prompt: "맥북 vs 그램 비교표", target: "main", gatherContext: true, state: { criteria: ["가격"] } });
	expect(calls.at(-1)?.path).toBe("/api/spaces/smart-create");
	expect(calls.at(-1)?.init?.method).toBe("POST");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
		prompt: "맥북 vs 그램 비교표",
		target: "main",
		gatherContext: true,
		data: { criteria: ["가격"] },
	});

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
