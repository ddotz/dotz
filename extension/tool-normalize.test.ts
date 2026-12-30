import { describe, expect, test } from "bun:test";
import { jsonZod, params } from "./schema.ts";
import { compactWireSchema, normalizeToolArgs, validateToolArgs, wrapDotzTool } from "./tool-normalize.ts";

describe("tool-normalize", () => {
	const laneSchema = params(
		jsonZod.object({
			action: jsonZod.enum(["launch", "list", "send", "stop"]),
			name: jsonZod.string().optional(),
			text: jsonZod.string().optional(),
		}),
	);

	test("heals multi-candidate enum aliases and param aliases", () => {
		expect(normalizeToolArgs({ action: "start", lane: "demo" }, laneSchema, "dotz_lane")).toEqual({
			action: "launch",
			name: "demo",
		});
		expect(normalizeToolArgs({ action: "kill", lane: "demo" }, laneSchema, "dotz_lane")).toEqual({
			action: "stop",
			name: "demo",
		});
		expect(normalizeToolArgs({ action: "send", lane: "demo", body: "hello" }, laneSchema, "dotz_lane")).toEqual({
			action: "send",
			name: "demo",
			text: "hello",
		});
	});

	test("supports multi-candidate rm/del aliases across delete vs remove enums", () => {
		const delSchema = params(jsonZod.object({ action: jsonZod.enum(["list", "delete"]), id: jsonZod.string().optional() }));
		const remSchema = params(jsonZod.object({ action: jsonZod.enum(["list", "remove"]), id: jsonZod.string().optional() }));
		expect(normalizeToolArgs({ action: "rm", spaceId: "s1" }, delSchema, "dotz_space")).toEqual({ action: "delete", id: "s1" });
		expect(normalizeToolArgs({ action: "del", id: "w1" }, remSchema, "dotz_watch")).toEqual({ action: "remove", id: "w1" });
	});

	test("wrapDotzTool normalizes args and returns typo hints for OmO/omp dotz_* tools", async () => {
		let seen: unknown;
		const wrapped = wrapDotzTool({
			name: "dotz_lane",
			parameters: laneSchema,
			async execute(_id: string, p: Record<string, unknown>) {
				seen = p;
				return { content: [{ type: "text", text: "ok" }] };
			},
		});
		const ok = await wrapped.execute("1", { action: "start", lane: "alpha", body: "hi" });
		expect(ok.isError).toBeUndefined();
		expect(seen).toEqual({ action: "launch", name: "alpha", text: "hi" });

		const bad = await wrapped.execute("2", { action: "luanch" });
		expect(bad.isError).toBe(true);
		expect(bad.content[0].text).toContain('Did you mean "launch"?');
	});

	test("wrapDotzTool supports Zod-shaped parameter schemas (omp host)", async () => {
		const fakeZod = {
			shape: {
				action: { _def: { typeName: "ZodEnum", values: ["list", "stop"] } },
				name: { _def: { typeName: "ZodOptional", innerType: { _def: { typeName: "ZodString" } } } },
			},
		};
		let seen: unknown;
		const wrapped = wrapDotzTool({
			name: "dotz_lane",
			parameters: fakeZod,
			async execute(_id: string, p: Record<string, unknown>) {
				seen = p;
				return { content: [{ type: "text", text: "ok" }] };
			},
		});
		const res = await wrapped.execute("1", { action: "cancel", lane: "beta" });
		expect(res.isError).toBeUndefined();
		expect(seen).toEqual({ action: "stop", name: "beta" });
		expect(validateToolArgs({ action: "stpo" }, fakeZod, "dotz_lane")).toContain('Did you mean "stop"?');
	});

	test("compactWireSchema strips $schema and empty/false additionalProperties", () => {
		expect(compactWireSchema({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", additionalProperties: false, properties: { a: { type: "string" } } })).toEqual({
			type: "object",
			properties: { a: { type: "string" } },
		});
	});
});
