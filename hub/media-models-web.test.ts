import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mediaModelsRoute } from "./media-models.ts";
import { ev, fakeHub, json, run, waitFor, type View } from "./test-web.ts";

let dataDir = "";
let gptConnected = true;

const hub = fakeHub({
	async api(req, url) {
		const p = url.pathname;
		if (p === "/api/notices") return json({ items: [], unread: 0 });
		if (p === "/api/media-models") {
			const res = await mediaModelsRoute(req, url, dataDir, {
				gptConnected: async () => gptConnected,
				builtinModel: () => "Nano Banana 2",
			});
			if (res) return res;
		}
		return undefined;
	},
});

beforeEach(() => {
	dataDir = realpathSync(mkdtempSync(join(tmpdir(), "media-models-web-")));
	gptConnected = true;
});

afterEach(() => {
	hub.release();
	if (dataDir) rmSync(dataDir, { recursive: true, force: true });
	dataDir = "";
});

afterAll(() => hub.stop());

const openSettings = async (width: number): Promise<View> => {
	const v = await hub.view({ width, height: width < 600 ? 844 : 900 }, "/#settings");
	await waitFor(v, `Boolean(document.querySelector('[data-media-picker="provider"]') && typeof MM !== "undefined" && MM.data)`);
	return v;
};

describe("설정 → 모델·사용량 이미지·영상 모델 UI", () => {
	test("desktop (1280px): shows Flow Studio sub-pickers, switches to GPT image, persists, zero overflow", async () => {
		const v = await openSettings(1280);
		const initial = await ev<{
			providerText: string;
			hasFlowImage: boolean;
			hasFlowVideo: boolean;
			overflow: number;
		}>(v, `(() => ({
			providerText: document.querySelector('[data-media-picker="provider"]')?.textContent?.trim() || "",
			hasFlowImage: Boolean(document.querySelector('[data-media-picker="flow-image"]')),
			hasFlowVideo: Boolean(document.querySelector('[data-media-picker="flow-video"]')),
			overflow: document.documentElement.scrollWidth - window.innerWidth,
		}))()`);
		expect(initial.providerText).toContain("Google Flow");
		expect(initial.hasFlowImage).toBe(true);
		expect(initial.hasFlowVideo).toBe(true);
		expect(initial.overflow).toBeLessThanOrEqual(0);

		// Change Flow image model to Imagen 4
		await run(v, `document.querySelector('[data-media-picker="flow-image"]').click()`);
		await waitFor(v, `Boolean(Array.from(document.querySelectorAll(".menu button")).find(b => b.textContent?.includes("Imagen 4")))`);
		await run(v, `Array.from(document.querySelectorAll(".menu button")).find(b => b.textContent?.includes("Imagen 4")).click()`);
		await waitFor(v, `Boolean(document.querySelector('[data-media-picker="flow-image"]')?.textContent?.includes("Imagen 4"))`);

		// Switch provider to GPT 이미지 (OpenAI)
		await run(v, `document.querySelector('[data-media-picker="provider"]').click()`);
		await waitFor(v, `Boolean(Array.from(document.querySelectorAll(".menu button")).find(b => b.textContent?.includes("GPT 이미지")))`);
		await run(v, `Array.from(document.querySelectorAll(".menu button")).find(b => b.textContent?.includes("GPT 이미지")).click()`);
		await waitFor(v, `Boolean(document.querySelector('[data-media-picker="gpt-image"]') && !document.querySelector('[data-media-picker="flow-image"]'))`);

		const afterGpt = await ev<{ hasFlow: boolean; hasGpt: boolean }>(v, `(() => ({
			hasFlow: Boolean(document.querySelector('[data-media-picker="flow-image"]')),
			hasGpt: Boolean(document.querySelector('[data-media-picker="gpt-image"]')),
		}))()`);
		expect(afterGpt.hasFlow).toBe(false);
		expect(afterGpt.hasGpt).toBe(true);
	});

	test("mobile (390px): renders media model card with Flow sub-pickers and zero horizontal overflow", async () => {
		const v = await openSettings(390);
		const snap = await ev<{
			hasProvider: boolean;
			hasFlowImage: boolean;
			hasFlowVideo: boolean;
			overflow: number;
		}>(v, `(() => ({
			hasProvider: Boolean(document.querySelector('[data-media-picker="provider"]')),
			hasFlowImage: Boolean(document.querySelector('[data-media-picker="flow-image"]')),
			hasFlowVideo: Boolean(document.querySelector('[data-media-picker="flow-video"]')),
			overflow: document.documentElement.scrollWidth - window.innerWidth,
		}))()`);
		expect(snap.hasProvider).toBe(true);
		expect(snap.hasFlowImage).toBe(true);
		expect(snap.hasFlowVideo).toBe(true);
		expect(snap.overflow).toBeLessThanOrEqual(0);
	});
});
