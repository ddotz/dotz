import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HUB_TOKEN } from "./config.ts";
import {
	mediaModelsRoute,
	mediaModelsView,
	mediaPromptNote,
	readMediaModelConfig,
	saveMediaModelConfig,
} from "./media-models.ts";

let dataDir = "";

beforeEach(() => {
	dataDir = realpathSync(mkdtempSync(join(tmpdir(), "dotz-media-models-")));
});

afterEach(() => {
	if (dataDir) rmSync(dataDir, { recursive: true, force: true });
	dataDir = "";
});

describe("media-models config and prompt note", () => {
	test("defaults to Google Flow Studio (Nano Banana 3 / Veo 3.1 Fast) and persists updates", () => {
		const initial = readMediaModelConfig(dataDir);
		expect(initial).toEqual({
			provider: "google-flow",
			flowImageModel: "nano-banana-3",
			flowVideoModel: "veo-3.1-fast",
			gptImageModel: "gpt-image-1",
		});

		const updated = saveMediaModelConfig(
			{ flowImageModel: "imagen-4", flowVideoModel: "veo-3.1-quality" },
			dataDir,
		);
		expect(updated.flowImageModel).toBe("imagen-4");
		expect(updated.flowVideoModel).toBe("veo-3.1-quality");
		expect(readMediaModelConfig(dataDir)).toEqual(updated);
	});

	test("exposes GPT image provider only when OpenAI/ChatGPT is connected", async () => {
		const withoutGpt = await mediaModelsView(dataDir, {
			gptConnected: async () => false,
			builtinModel: () => undefined,
		});
		expect(withoutGpt.gptConnected).toBe(false);
		expect(withoutGpt.providers.map(p => p.id)).toEqual(["google-flow"]);

		const withGpt = await mediaModelsView(dataDir, {
			gptConnected: async () => true,
			builtinModel: () => "Nano Banana 2",
		});
		expect(withGpt.gptConnected).toBe(true);
		expect(withGpt.providers.map(p => p.id)).toEqual(["google-flow", "gpt-image", "builtin"]);
	});

	test("mediaPromptNote prioritizes Google Flow by default and reflects GPT or builtin when chosen", () => {
		const flowNote = mediaPromptNote("Nano Banana 2", dataDir);
		expect(flowNote).toContain("Flow");
		expect(flowNote).toContain("Nano Banana 3");
		expect(flowNote).toContain("Veo 3.1 Fast");

		saveMediaModelConfig({ provider: "gpt-image", gptImageModel: "gpt-image-1-mini" }, dataDir);
		const gptNote = mediaPromptNote("Nano Banana 2", dataDir);
		expect(gptNote).toContain("GPT 이미지");
		expect(gptNote).toContain("GPT Image 1 Mini");
		expect(gptNote).toContain("gpt-image");

		saveMediaModelConfig({ provider: "builtin" }, dataDir);
		const builtinNote = mediaPromptNote("Nano Banana 2", dataDir);
		expect(builtinNote).toContain("내장 이미지 모델(Nano Banana 2)");
		expect(builtinNote).toContain("image-generator");
	});
});

describe("mediaModelsRoute HTTP API", () => {
	test("GET returns view, owner PUT updates, agent PUT is 403, disconnected GPT is 400", async () => {
		const deps = { gptConnected: async () => false, builtinModel: () => "Nano Banana 2" };
		const getRes = await mediaModelsRoute(
			new Request("http://local/api/media-models"),
			new URL("http://local/api/media-models"),
			dataDir,
			deps,
		);
		expect(getRes?.status).toBe(200);
		const body = (await getRes!.json()) as { config: { provider: string }; gptConnected: boolean };
		expect(body.config.provider).toBe("google-flow");
		expect(body.gptConnected).toBe(false);

		const agentPut = await mediaModelsRoute(
			new Request("http://local/api/media-models", {
				method: "PUT",
				headers: { "content-type": "application/json", "x-dotz-token": HUB_TOKEN },
				body: JSON.stringify({ flowImageModel: "nano-banana-2" }),
			}),
			new URL("http://local/api/media-models"),
			dataDir,
			deps,
		);
		expect(agentPut?.status).toBe(403);

		const blockedGpt = await mediaModelsRoute(
			new Request("http://local/api/media-models", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ provider: "gpt-image" }),
			}),
			new URL("http://local/api/media-models"),
			dataDir,
			deps,
		);
		expect(blockedGpt?.status).toBe(400);

		const connectedDeps = { gptConnected: async () => true, builtinModel: () => "Nano Banana 2" };
		const okPut = await mediaModelsRoute(
			new Request("http://local/api/media-models", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ provider: "gpt-image", gptImageModel: "gpt-image-1-mini" }),
			}),
			new URL("http://local/api/media-models"),
			dataDir,
			connectedDeps,
		);
		expect(okPut?.status).toBe(200);
		const saved = (await okPut!.json()) as { config: { provider: string; gptImageModel: string } };
		expect(saved.config.provider).toBe("gpt-image");
		expect(saved.config.gptImageModel).toBe("gpt-image-1-mini");
	});
});
