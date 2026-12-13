import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { flowPluginsRoute } from "./flow-plugins.ts";
import { ev, fakeHub, json, run, waitFor, type View } from "./test-web.ts";

let dataDir = "";

function buildZip(files: Record<string, string>): Buffer {
	const stage = realpathSync(mkdtempSync(join(tmpdir(), "plg-zip-src-")));
	const outZip = join(tmpdir(), `plg-zip-out-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.zip`);
	try {
		for (const [rel, content] of Object.entries(files)) {
			const full = join(stage, rel);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content);
		}
		const proc = Bun.spawnSync(["zip", "-r", "-q", outZip, "."], { cwd: stage, stdout: "pipe", stderr: "pipe", timeout: 15_000 });
		if (proc.exitCode !== 0) throw new Error(`zip failed: ${proc.stderr.toString("utf8")}`);
		return readFileSync(outZip);
	} finally {
		rmSync(stage, { recursive: true, force: true });
		rmSync(outZip, { force: true });
	}
}

function readZipEntry(zipBytes: Buffer, entryPath: string): string {
	const tmpZip = join(tmpdir(), `plg-zip-read-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.zip`);
	try {
		writeFileSync(tmpZip, zipBytes);
		const proc = Bun.spawnSync(["unzip", "-p", tmpZip, entryPath], { stdout: "pipe", stderr: "pipe", timeout: 15_000 });
		if (proc.exitCode !== 0) throw new Error(`unzip failed: ${proc.stderr.toString("utf8")}`);
		return proc.stdout.toString("utf8");
	} finally {
		rmSync(tmpZip, { force: true });
	}
}

const hub = fakeHub({
	async api(req, url) {
		const p = url.pathname;
		if (p === "/api/notices") return json({ items: [], unread: 0 });
		if (p.startsWith("/api/flow/plugins")) {
			const res = await flowPluginsRoute(req, url, dataDir);
			if (res) return res;
		}
		return undefined;
	},
});

beforeEach(() => {
	dataDir = realpathSync(mkdtempSync(join(tmpdir(), "settings-plugins-web-")));
});

afterEach(() => {
	hub.release();
	if (dataDir) rmSync(dataDir, { recursive: true, force: true });
	dataDir = "";
});

afterAll(() => hub.stop());

const open = async (width: number): Promise<View> => {
	const v = await hub.view({ width, height: width < 600 ? 844 : 900 }, "/#settings");
	await waitFor(v, `typeof S !== "undefined" && S && typeof go === "function" && !!document.querySelector("#settings > *")`);
	return v;
};

for (const width of [1280, 390]) {
	describe(`screen-plugins (${width}px)`, () => {
		test("settings system menu places 플러그인 right below 스킬팩 and manages import/toggle/export/delete with zero overflow", async () => {
			const v = await open(width);
			if (width >= 1024) {
				await run(v, `document.querySelector('#settings [data-st2-tab="system"]').click()`);
				await waitFor(v, `!document.querySelector('#settings [data-st2-pane="system"]').hidden`);
			}
			const rows = await ev<string[]>(v, `(() => {
				const scope = document.querySelector('#settings [data-st2-pane="system"]') || document.querySelector("#settings .st2-mob > .list:last-child");
				return [...scope.querySelectorAll(".li .hd")].map(n => n.textContent.trim());
			})()`);
			const skillsIdx = rows.indexOf("스킬 팩");
			const pluginsIdx = rows.indexOf("플러그인");
			expect(skillsIdx).toBeGreaterThanOrEqual(0);
			expect(pluginsIdx).toBe(skillsIdx + 1);

			await run(v, `(() => {
				const scope = document.querySelector('#settings [data-st2-pane="system"]') || document.querySelector("#settings .st2-mob > .list:last-child");
				const btn = [...scope.querySelectorAll("button.li")].find(b => b.querySelector(".hd")?.textContent.trim() === "플러그인");
				btn.click();
			})()`);
			await waitFor(v, `current === "plugins" && Array.isArray(PLG.list) && !!document.querySelector("#plugins .plg-import") && !!document.querySelector("#plugins .card.empty")`);

			const emptyState = await ev<{
				importAria: string;
				importHasIcon: boolean;
				exportAria: string;
				exportHasIcon: boolean;
				exportDisabled: boolean;
				hasIntroNote: boolean;
				emptyText: string;
				overflow: boolean;
			}>(v, `(() => {
				const imp = document.querySelector("#plugins .plg-import");
				const exp = document.querySelector("#plugins .plg-export-all");
				return {
					importAria: imp ? (imp.getAttribute("aria-label") || "") : "",
					importHasIcon: !!(imp && imp.querySelector("svg.ic")),
					exportAria: exp ? (exp.getAttribute("aria-label") || "") : "",
					exportHasIcon: !!(exp && exp.querySelector("svg.ic")),
					exportDisabled: !!(exp && exp.disabled),
					hasIntroNote: !!document.querySelector("#plugins > .note"),
					emptyText: document.querySelector("#plugins .card.empty").textContent.trim(),
					overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
				};
			})()`);
			expect(emptyState.importAria).toBe("가져오기");
			expect(emptyState.importHasIcon).toBe(true);
			expect(emptyState.exportAria).toBe("전체 내보내기");
			expect(emptyState.exportHasIcon).toBe(true);
			expect(emptyState.exportDisabled).toBe(true);
			expect(emptyState.hasIntroNote).toBe(false);
			expect(emptyState.emptyText).toBe("설치된 플러그인이 없어요");
			expect(emptyState.overflow).toBe(false);

			const zipB64 = buildZip({
				"plugin.json": JSON.stringify({
					schemaVersion: 1,
					id: "film-lut",
					name: "필름 톤 LUT",
					version: "1.4.0",
					category: "postprocess",
					summary: "따뜻한 35mm 필름 색감을 입혀요",
					description: "생성된 이미지와 영상에 35mm 코닥 필름 톤 커브와 미세 그레인을 적용합니다.",
					usedIn: ["Flow 스튜디오 · 이미지 후처리"],
					kinds: ["image", "video"],
					trigger: "auto",
					entry: "run.sh",
					runtime: "sh",
					author: "dotz",
					tags: ["lut", "film"],
				}),
				"run.sh": "#!/bin/sh\nexit 0\n",
			}).toString("base64");

			await run(v, `(async () => {
				await api("/api/flow/plugins/import", "POST", { name: "film-lut.zip", dataBase64: ${JSON.stringify(zipB64)} });
				await loadPlugins();
			})()`);
			await waitFor(v, `!!document.querySelector('#plugins .plg-row[data-plugin="film-lut"]')`);

			const card = await ev<{
				name: string;
				ver: string;
				where: string;
				desc: string;
				hasMeta: boolean;
				swChecked: string;
				expHref: string;
				expDownload: boolean;
				expAria: string;
				expHasIcon: boolean;
				topExpHref: string;
				delAria: string;
				delHasIcon: boolean;
				overflow: boolean;
			}>(v, `(() => {
				const row = document.querySelector('#plugins .plg-row[data-plugin="film-lut"]');
				const exp = row.querySelector(".plg-exp");
				const del = row.querySelector('[data-plg-del="film-lut"]');
				const topExp = document.querySelector("#plugins .plg-export-all");
				return {
					name: row.querySelector(".plg-name").textContent.trim(),
					ver: row.querySelector(".plg-ver") ? row.querySelector(".plg-ver").textContent.trim() : "",
					where: row.querySelector(".plg-where").textContent.trim(),
					desc: row.querySelector(".plg-desc").textContent.trim(),
					hasMeta: !!row.querySelector(".plg-meta"),
					swChecked: row.querySelector('[data-plg-sw="film-lut"]').getAttribute("aria-checked"),
					expHref: exp ? exp.getAttribute("href") : "",
					expDownload: !!(exp && exp.hasAttribute("download")),
					expAria: exp ? (exp.getAttribute("aria-label") || "") : "",
					expHasIcon: !!(exp && exp.querySelector("svg.ic")),
					topExpHref: topExp ? topExp.getAttribute("href") : "",
					delAria: del ? (del.getAttribute("aria-label") || "") : "",
					delHasIcon: !!(del && del.querySelector("svg.ic")),
					overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
				};
			})()`);

			expect(card.name).toBe("필름 톤 LUT");
			expect(card.ver).toBe("v1.4.0");
			expect(card.where).toBe("Flow 스튜디오 · 이미지 후처리");
			expect(card.desc).toBe("따뜻한 35mm 필름 색감을 입혀요");
			expect(card.hasMeta).toBe(false);
			expect(card.swChecked).toBe("true");
			expect(card.expHref).toBe("/api/flow/plugins/film-lut/export");
			expect(card.expDownload).toBe(true);
			expect(card.expAria).toBe("내보내기");
			expect(card.expHasIcon).toBe(true);
			expect(card.topExpHref).toBe("/api/flow/plugins/export");
			expect(card.delAria).toBe("삭제");
			expect(card.delHasIcon).toBe(true);
			expect(card.overflow).toBe(false);

			const expRes = await flowPluginsRoute(new Request("http://x/api/flow/plugins/film-lut/export"), new URL("http://x/api/flow/plugins/film-lut/export"), dataDir);
			expect(expRes!.status).toBe(200);
			const expBytes = Buffer.from(await expRes!.arrayBuffer());
			expect(expBytes[0]).toBe(0x50);
			expect(expBytes[1]).toBe(0x4b);

			await run(v, `document.querySelector('#plugins [data-plg-sw="film-lut"]').click()`);
			await waitFor(v, `document.querySelector('#plugins [data-plg-sw="film-lut"]')?.getAttribute("aria-checked") === "false"`);

			await run(v, `document.querySelector('#plugins [data-plg-del="film-lut"]').click()`);
			await waitFor(v, `!!document.querySelector("dialog[open]:not([data-leaving])")`);
			await run(v, `[...document.querySelectorAll("dialog[open]:not([data-leaving]) button")].find(b => b.textContent.trim() === TX("common.delete")).click()`);
			await waitFor(v, `!document.querySelector('#plugins .plg-row[data-plugin="film-lut"]') && !!document.querySelector("#plugins .card.empty")`);
			expect(await ev<boolean>(v, `!!document.querySelector("#plugins .plg-export-all").disabled`)).toBe(true);
			expect(await ev<boolean>(v, `document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`)).toBe(false);
		}, 25_000);

		test("supports drag-and-drop import on #v-plugins for both .zip archive and external folder payload with zero overflow", async () => {
			const v = await open(width);
			await run(v, `go("plugins")`);
			await waitFor(v, `current === "plugins" && Array.isArray(PLG.list) && !!document.querySelector("#v-plugins > .st-drop-veil")`);

			const dropZipB64 = buildZip({
				"plugin.json": JSON.stringify({
					schemaVersion: 1,
					id: "drop-grain",
					name: "드롭 필름 그레인",
					version: "1.0.0",
					category: "postprocess",
					summary: "은은한 필름 그레인을 더해요",
					usedIn: ["Flow 스튜디오"],
					kinds: ["image"],
					trigger: "manual",
					entry: "index.ts",
					runtime: "bun",
				}),
				"index.ts": "console.log('grain');\n",
			}).toString("base64");

			const dragOver = await ev<string>(v, `(() => {
				const sec = document.getElementById("v-plugins");
				const dt = new DataTransfer();
				dt.items.add(new File(["x"], "drop-grain.zip", { type: "application/zip" }));
				sec.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
				return sec.dataset.dropOver || "";
			})()`);
			expect(dragOver).toBe("1");

			await run(v, `(() => {
				const bin = atob(${JSON.stringify(dropZipB64)});
				const bytes = new Uint8Array(bin.length);
				for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
				const dt = new DataTransfer();
				dt.items.add(new File([bytes], "drop-grain.zip", { type: "application/zip" }));
				document.getElementById("v-plugins").dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
			})()`);
			await waitFor(v, `!!document.querySelector('#plugins .plg-row[data-plugin="drop-grain"]')`);
			expect(await ev<string>(v, `document.getElementById("v-plugins").dataset.dropOver || ""`)).toBe("");

			const pkgJson = JSON.stringify({
				name: "@ext/folder-denoise",
				version: "1.2.0",
				main: "index.ts",
				description: "Removes high-ISO noise from frames cleanly.",
			});
			const entryCode = 'console.log("denoise");\n';
			await run(v, `(() => {
				const fPkg = new File([${JSON.stringify(pkgJson)}], "package.json", { type: "application/json" });
				const fIdx = new File([${JSON.stringify(entryCode)}], "index.ts", { type: "text/plain" });
				Object.defineProperty(fPkg, "webkitRelativePath", { value: "folder-denoise/package.json", configurable: true });
				Object.defineProperty(fIdx, "webkitRelativePath", { value: "folder-denoise/index.ts", configurable: true });
				const ev = new Event("drop", { bubbles: true, cancelable: true });
				Object.defineProperty(ev, "dataTransfer", { value: { types: ["Files"], files: [fPkg, fIdx], items: [] } });
				document.getElementById("v-plugins").dispatchEvent(ev);
			})()`);
			await waitFor(v, `!!document.querySelector('#plugins .plg-row[data-plugin="folder-denoise"]')`);

			const folderInfo = await ev<{ name: string; desc: string; schema: number; convertedFrom: string; overflow: boolean }>(v, `(() => {
				const row = document.querySelector('#plugins .plg-row[data-plugin="folder-denoise"]');
				const item = (PLG.list || []).find(p => p.id === "folder-denoise") || {};
				return {
					name: row.querySelector(".plg-name").textContent.trim(),
					desc: row.querySelector(".plg-desc").textContent.trim(),
					schema: item.schemaVersion || 0,
					convertedFrom: item.convertedFrom || "",
					overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
				};
			})()`);
			expect(folderInfo.name).toBe("@ext/folder-denoise");
			expect(folderInfo.desc).toBe("Removes high-ISO noise from frames cleanly.");
			expect(folderInfo.schema).toBe(1);
			expect(folderInfo.convertedFrom).toBe("package-json");
			expect(folderInfo.overflow).toBe(false);
		}, 25_000);
	});
}

describe("external archive conversion", () => {
	test("converts package.json + README.md + index.ts archive non-destructively to schemaVersion 1, renders cleanly, and exports as v1 zip", async () => {
		const originalIndex = 'console.log(JSON.stringify({ ok: true, untouched: "exact-bytes" }));\n';
		const extZip = buildZip({
			"package.json": JSON.stringify({
				name: "@community/sharp-upscale",
				version: "2.1.0",
				main: "index.ts",
				author: { name: "Community Lab" },
				keywords: ["upscale", "sharp"],
			}),
			"README.md": "# Sharp Upscale\n\nUpscales generated images cleanly without artifacts. Supports batch mode.\n",
			"index.ts": originalIndex,
		});

		const impReq = new Request("http://x/api/flow/plugins/import", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: "sharp-upscale.zip", dataBase64: extZip.toString("base64") }),
		});
		const impRes = await flowPluginsRoute(impReq, new URL(impReq.url), dataDir);
		expect(impRes!.status).toBe(200);
		const impBody = await impRes!.json();
		expect(impBody.ok).toBe(true);
		expect(impBody.plugin.schemaVersion).toBe(1);
		expect(impBody.plugin.id).toBe("sharp-upscale");
		expect(impBody.plugin.convertedFrom).toBe("package-json");
		expect(impBody.plugin.category).toBe("postprocess");
		expect(impBody.plugin.usedIn).toEqual(["Flow 스튜디오"]);
		expect(impBody.plugin.trigger).toBe("manual");
		expect(impBody.plugin.entry).toBe("index.ts");
		expect(impBody.plugin.runtime).toBe("bun");
		expect(impBody.plugin.author).toBe("Community Lab");
		expect(impBody.plugin.tags).toEqual(["upscale", "sharp"]);
		expect(impBody.plugin.summary).toBe("Upscales generated images cleanly without artifacts.");

		const diskIndex = readFileSync(join(dataDir, "flow", "plugins", "sharp-upscale", "index.ts"), "utf8");
		expect(diskIndex).toBe(originalIndex);

		const expRes = await flowPluginsRoute(new Request("http://x/api/flow/plugins/sharp-upscale/export"), new URL("http://x/api/flow/plugins/sharp-upscale/export"), dataDir);
		expect(expRes!.status).toBe(200);
		const expBytes = Buffer.from(await expRes!.arrayBuffer());
		const exportedManifest = JSON.parse(readZipEntry(expBytes, "plugin.json"));
		expect(exportedManifest.schemaVersion).toBe(1);
		expect(exportedManifest.convertedFrom).toBe("package-json");
		expect(readZipEntry(expBytes, "index.ts")).toBe(originalIndex);

		const v = await open(1280);
		await run(v, `go("plugins")`);
		await waitFor(v, `current === "plugins" && !!document.querySelector('#plugins .plg-row[data-plugin="sharp-upscale"]')`);
		const rendered = await ev<{ name: string; where: string; desc: string; overflow: boolean }>(v, `(() => {
			const row = document.querySelector('#plugins .plg-row[data-plugin="sharp-upscale"]');
			return {
				name: row.querySelector(".plg-name").textContent.trim(),
				where: row.querySelector(".plg-where").textContent.trim(),
				desc: row.querySelector(".plg-desc").textContent.trim(),
				overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
			};
		})()`);
		expect(rendered.name).toBe("@community/sharp-upscale");
		expect(rendered.where).toBe("Flow 스튜디오");
		expect(rendered.desc).toBe("Upscales generated images cleanly without artifacts.");
		expect(rendered.overflow).toBe(false);
	}, 25_000);
});
