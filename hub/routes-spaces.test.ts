import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { AGENT_AUTHOR } from "./agent-author.ts";
import { chartRoute } from "./chart.ts";
import { canvasRoute, fileRoute } from "./files.ts";
import { routeSpaces, routeVisualPreview, type SpaceRouteDeps } from "./routes-spaces.ts";
import { SPACE_HTML_MAX } from "./spaces.ts";
import { SPACE_CSP } from "./spaces-serve.ts";
import { writeSpaceSharing } from "./spaces-sync-core.ts";

let dir = "";
let root = "";
let events: any[] = [];

function makeDeps(listed: string[] = [], extra: Partial<SpaceRouteDeps> = {}): SpaceRouteDeps {
	return {
		dataDir: dir,
		broadcast: ev => events.push(ev),
		fileRoots: () => [root],
		listedFiles: () => new Set(listed),
		actor: "owner",
		...extra,
	};
}

async function hit(path: string, init: RequestInit = {}, deps = makeDeps()): Promise<Response> {
	const url = new URL(`http://localhost${path}`);
	const res = await routeSpaces(new Request(url, init), url, deps);
	if (!res) throw new Error(`unhandled route ${init.method ?? "GET"} ${path}`);
	return res;
}

async function hitVisual(path: string, init: RequestInit = {}, deps = makeDeps()): Promise<Response> {
	const url = new URL(`http://localhost${path}`);
	const res = await routeVisualPreview(new Request(url, init), url, deps);
	if (!res) throw new Error(`unhandled visual route ${init.method ?? "GET"} ${path}`);
	return res;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-routes-spaces-"));
	root = mkdtempSync(join(tmpdir(), "dotz-canvas-root-"));
	events = [];
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	rmSync(root, { recursive: true, force: true });
});

test("CRUD, state conflict 409, history, rollback, restore undo, serving, and SSE broadcasts", async () => {
	const createdRes = await hit("/api/spaces", {
		method: "POST",
		body: JSON.stringify({
			id: "planner",
			title: "플래너",
			html: "<html><head></head><body><h1>v1</h1></body></html>",
			state: { tasks: ["a"] },
		}),
	});
	expect(createdRes.status).toBe(201);
	const created = await createdRes.json();
	expect(created.ok).toBe(true);
	expect(created.meta.id).toBe("planner");
	expect(created.href).toBe("/spaces/planner");
	expect(events.at(-1)).toMatchObject({ kind: "space_changed", id: "planner", op: "created" });

	const listRes = await hit("/api/spaces");
	expect(listRes.status).toBe(200);
	const list = await listRes.json();
	expect(list.items.map((x: any) => x.id)).toEqual(["planner"]);

	const detailRes = await hit("/api/spaces/planner");
	expect(detailRes.status).toBe(200);
	const detail = await detailRes.json();
	expect(detail.html).toContain("v1");

	const patchRes = await hit("/api/spaces/planner/state", {
		method: "PATCH",
		body: JSON.stringify({ baseRev: 1, set: { tasks: ["a", "b"] } }),
	});
	expect(patchRes.status).toBe(200);
	const patched = await patchRes.json();
	expect(patched.state.rev).toBe(2);
	expect(events.at(-1)).toMatchObject({ kind: "space_state", id: "planner", state: { rev: 2 } });

	const conflictRes = await hit("/api/spaces/planner/state", {
		method: "PATCH",
		body: JSON.stringify({ baseRev: 1, set: { stale: true } }),
	});
	expect(conflictRes.status).toBe(409);
	const conflict = await conflictRes.json();
	expect(conflict.conflict).toBe(true);
	expect(conflict.current.rev).toBe(2);

	const stateGet = await hit("/api/spaces/planner/state");
	expect((await stateGet.json()).state.rev).toBe(2);

	const updRes = await hit("/api/spaces/planner", {
		method: "PATCH",
		body: JSON.stringify({ html: "<html><head></head><body><h1>v2</h1></body></html>", reason: "upgrade" }),
	});
	expect(updRes.status).toBe(200);
	expect((await updRes.json()).meta.uiRev).toBe(2);
	expect(events.at(-1)).toMatchObject({ kind: "space_changed", id: "planner", op: "updated" });

	const histRes = await hit("/api/spaces/planner/history");
	const hist = await histRes.json();
	expect(hist.items.length).toBe(1);

	const rbRes = await hit("/api/spaces/planner/rollback", {
		method: "POST",
		body: JSON.stringify({ snapId: hist.items[0].id }),
	});
	expect(rbRes.status).toBe(200);
	expect((await rbRes.json()).meta.uiRev).toBe(3);
	expect(events.slice(-2).map(e => e.kind)).toEqual(["space_changed", "space_state"]);
	expect(events.at(-2)?.op).toBe("rollback");

	const pageRes = await hit("/spaces/planner?pick=1");
	expect(pageRes.status).toBe(200);
	expect(pageRes.headers.get("content-security-policy")).toBe(SPACE_CSP);
	const pageText = await pageRes.text();
	expect(pageText).toContain("window.dotzSpace");
	expect(pageText).toContain("dotz-pick");

	const headRes = await hit("/spaces/planner/", { method: "HEAD" });
	expect(headRes.status).toBe(200);

	const delRes = await hit("/api/spaces/planner", { method: "DELETE" });
	expect(delRes.status).toBe(200);
	const deleted = await delRes.json();
	expect(deleted.removed).toBe("planner");
	expect(typeof deleted.removedName).toBe("string");
	expect(events.at(-1)).toMatchObject({ kind: "space_changed", id: "planner", op: "deleted" });
	expect((await hit("/api/spaces/planner")).status).toBe(404);

	const restoreRes = await hit("/api/spaces/restore", {
		method: "POST",
		body: JSON.stringify({ removedName: deleted.removedName }),
	});
	expect(restoreRes.status).toBe(201);
	expect((await restoreRes.json()).meta.id).toBe("planner");
	expect((await hit("/api/spaces/planner")).status).toBe(200);
});

test("from-canvas validates size and HTML security, rejects non-HTML and disallowed paths", async () => {
	const htmlPath = join(root, "report.html");
	writeFileSync(htmlPath, "<html><head><title>매출 리포트</title></head><body><p>ok</p></body></html>");
	const badHtmlPath = join(root, "evil.html");
	writeFileSync(badHtmlPath, '<html><body><script src="https://evil.example/x.js"></script></body></html>');
	const bigHtmlPath = join(root, "big.html");
	writeFileSync(bigHtmlPath, `<html><body>${"a".repeat(SPACE_HTML_MAX + 32)}</body></html>`);
	const txtPath = join(root, "notes.txt");
	writeFileSync(txtPath, "hello");
	const secretDir = join(root, "secrets");
	mkdirSync(secretDir, { recursive: true });
	const secretHtml = join(secretDir, "leak.html");
	writeFileSync(secretHtml, "<p>secret</p>");

	const okRes = await hit("/api/spaces/from-canvas", {
		method: "POST",
		body: JSON.stringify({ path: htmlPath }),
	});
	expect(okRes.status).toBe(201);
	const ok = await okRes.json();
	expect(ok.meta.title).toBe("매출 리포트");
	expect(ok.meta.sourceCanvas).toContain("report.html");
	expect(events.at(-1)).toMatchObject({ kind: "space_changed", op: "created" });

	const badRes = await hit("/api/spaces/from-canvas", {
		method: "POST",
		body: JSON.stringify({ path: badHtmlPath }),
	});
	expect(badRes.status).toBe(422);

	const bigRes = await hit("/api/spaces/from-canvas", {
		method: "POST",
		body: JSON.stringify({ path: bigHtmlPath }),
	});
	expect(bigRes.status).toBe(413);

	const nonHtml = await hit("/api/spaces/from-canvas", {
		method: "POST",
		body: JSON.stringify({ path: txtPath }),
	});
	expect(nonHtml.status).toBe(415);

	const blockedSecret = await hit("/api/spaces/from-canvas", {
		method: "POST",
		body: JSON.stringify({ path: secretHtml }),
	});
	expect(blockedSecret.status).toBe(403);

	const blockedRel = await hit("/api/spaces/from-canvas", {
		method: "POST",
		body: JSON.stringify({ path: "../etc/passwd" }),
	});
	expect(blockedRel.status).toBe(400);

	const badJson = await hit("/api/spaces", { method: "POST", body: "{not-json" });
	expect(badJson.status).toBe(400);

	const unhandled = await routeSpaces(new Request("http://localhost/api/other"), new URL("http://localhost/api/other"), makeDeps());
	expect(unhandled).toBeUndefined();
});

test("archetypes, mandatory verification (no verify:false bypass), agent share block, from-report, assets, verify, and proactive", async () => {
	const archRes = await hit("/api/spaces/archetypes");
	expect(archRes.status).toBe(200);
	const arch = await archRes.json();
	expect(arch.items.map((x: any) => x.id)).toEqual(["tracker", "planner", "compare", "research", "dashboard", "report", "deck"]);

	const createdRes = await hit("/api/spaces", {
		method: "POST",
		body: JSON.stringify({
			id: "trip-check",
			title: "도쿄 준비물",
			archetype: "tracker",
			state: { items: [{ id: "1", text: "여권 확인", done: false, due: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10) }] },
		}),
	});
	expect(createdRes.status).toBe(201);
	const created = await createdRes.json();
	expect(created.verification.ok).toBe(true);
	expect(created.state.data.items.length).toBe(1);

	const bypassAttempt = await hit("/api/spaces", {
		method: "POST",
		body: JSON.stringify({
			title: "깨진 앱",
			verify: false,
			html: "<html><head></head><body><script>const x = (;</script></body></html>",
		}),
	});
	expect(bypassAttempt.status).toBe(422);

	const badPatchRes = await hit("/api/spaces/trip-check", {
		method: "PATCH",
		body: JSON.stringify({
			verify: false,
			html: '<html><head><script src="https://evil.example/a.js"></script></head><body></body></html>',
		}),
	});
	expect(badPatchRes.status).toBe(422);

	const agentDeps = makeDeps([], { actor: AGENT_AUTHOR, isAgent: true });
	const agentShare = await hit(
		"/api/spaces/trip-check/share",
		{ method: "POST", body: JSON.stringify({ contactId: "dotz:bob", role: "editor" }) },
		agentDeps,
	);
	expect(agentShare.status).toBe(403);
	const agentUnshare = await hit("/api/spaces/trip-check/share/dotz:bob", { method: "DELETE" }, agentDeps);
	expect(agentUnshare.status).toBe(403);

	const reportRes = await hit("/api/spaces/from-report", {
		method: "POST",
		body: JSON.stringify({
			id: "q4-rep",
			markdown: "# Q4 성과 보고서\n\n핵심 성과 요약입니다.\n\n## 매출 추이\n\n| 월 | 매출 |\n| --- | --- |\n| 10월 | 12억 |",
			theme: "paper",
		}),
	});
	expect(reportRes.status).toBe(201);
	const report = await reportRes.json();
	expect(report.meta.archetype).toBe("report");
	expect(report.state.data.sections.length).toBe(1);

	const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>').toString("base64");
	const assetUp = await hit("/api/spaces/q4-rep/assets", {
		method: "POST",
		body: JSON.stringify({ name: "chart.svg", mime: "image/svg+xml", dataBase64: svgB64 }),
	});
	expect(assetUp.status).toBe(201);
	const assetData = await assetUp.json();
	const assetGet = await hit(assetData.asset.url);
	expect(assetGet.status).toBe(200);
	expect(assetGet.headers.get("content-type")).toBe("image/svg+xml");
	const etag = assetGet.headers.get("etag")!;
	const asset304 = await hit(assetData.asset.url, { headers: { "if-none-match": etag } });
	expect(asset304.status).toBe(304);

	const verifyRes = await hit("/api/spaces/q4-rep/verify", {
		method: "POST",
		body: JSON.stringify({ visual: false }),
	});
	expect(verifyRes.status).toBe(200);
	expect((await verifyRes.json()).ok).toBe(true);

	const themedRes = await hit("/spaces/trip-check?theme=dark");
	expect(themedRes.status).toBe(200);
	expect(await themedRes.text()).toContain('document.documentElement.dataset.theme="dark"');

	const depsWithHistory: SpaceRouteDeps = {
		...makeDeps(),
		historyOf: () => [
			{ role: "owner", text: "노트북 후보 비교 좀 정리해줘. 맥북 에어 vs 레노버 씽크패드 가격과 장단점을 꼼꼼하게 비교해 보고 최종 후보를 고르고 싶어." },
			{ role: "assistant", text: "후보 A 맥북 에어(159만원): 배터리와 휴대성이 장점이고 포트가 적은 게 단점이에요. 후보 B 씽크패드 X1(210만원): 키보드와 확장성이 장점이고 가격이 단점이에요." },
		],
		ledgerItems: () => [{ id: "ld1", what: "도쿄 항공권 발권", state: "open" }],
	};

	const ctxRes = await hit("/api/spaces/context", {
		method: "POST",
		body: JSON.stringify({ query: "도쿄 준비물 항공권", target: "main", maxChars: 1500 }),
	}, depsWithHistory);
	expect(ctxRes.status).toBe(200);
	const ctx = await ctxRes.json();
	expect(ctx.relatedSpaces.some((s: any) => s.id === "trip-check")).toBe(true);
	expect(ctx.sources.ledger).toBe(1);
	expect(ctx.sources.conversation).toBe(2);

	const promoOnly = await (await hit("/api/spaces/proactive?target=main&mode=promotion", {}, depsWithHistory)).json();
	expect(promoOnly.promotion?.archetype).toBe("compare");
	expect(promoOnly.followups).toEqual([]);
	expect(existsSync(join(dir, "spaces-proactive.json"))).toBe(false);

	const proRes = await hit("/api/spaces/proactive?target=main&all=1", {}, depsWithHistory);
	expect(proRes.status).toBe(200);
	const pro = await proRes.json();
	expect(pro.promotion?.archetype).toBe("compare");
	expect(pro.followups.some((f: any) => f.spaceId === "trip-check" && f.kind === "due_soon")).toBe(true);

	const disRes = await hit("/api/spaces/proactive/dismiss", {
		method: "POST",
		body: JSON.stringify({ key: pro.promotion.key, snoozeHours: 24 }),
	}, depsWithHistory);
	expect(disRes.status).toBe(200);

	const proAfter = await (await hit("/api/spaces/proactive?target=main&all=1", {}, depsWithHistory)).json();
	expect(proAfter.promotion).toBeNull();
});

test("routeVisualPreview, chart PNG format, file fit, and canvas relative image rewriting", async () => {
	const txtPath = join(root, "bad.txt");
	writeFileSync(txtPath, "nope");
	expect((await hitVisual(`/api/deck/preview?path=${encodeURIComponent(txtPath)}`)).status).toBe(415);
	expect((await hitVisual(`/api/doc/pages?path=${encodeURIComponent(txtPath)}`)).status).toBe(415);
	expect((await hitVisual("/api/deck/thumb?key=invalid&slide=1")).status).toBe(404);
	expect((await hitVisual("/api/visual/verify", { method: "POST", body: JSON.stringify({}) })).status).toBe(400);

	const chartSpec = JSON.stringify({ type: "bar", data: [{ x: "A", y: 10 }, { x: "B", y: 20 }] });
	const pngRes = await chartRoute(
		new Request("http://localhost/api/chart", {
			method: "POST",
			body: JSON.stringify({ spec: chartSpec, format: "png", theme: "light" }),
		}),
	);
	expect(pngRes.status).toBe(200);
	expect(pngRes.headers.get("content-type")).toBe("image/png");
	const pngBytes = new Uint8Array(await pngRes.arrayBuffer());
	expect(pngBytes[0]).toBe(0x89);
	expect(pngBytes[1]).toBe(0x50);

	const imgPath = join(root, "photo.png");
	writeFileSync(imgPath, pngBytes);
	const fitUrl = new URL(`http://localhost/api/file?path=${encodeURIComponent(imgPath)}&fit=256`);
	const fitRes = await fileRoute(new Request(fitUrl), fitUrl, [root], new Set());
	expect(fitRes.status).toBe(200);

	const canvasHtml = join(root, "with-img.html");
	writeFileSync(canvasHtml, '<html><body><img src="./photo.png" alt="ok"><img src="../escape.png"></body></html>');
	const cUrl = new URL(`http://localhost/api/canvas?path=${encodeURIComponent(canvasHtml)}`);
	const cRes = canvasRoute(new Request(cUrl), cUrl, [root], new Set());
	const cBody = await cRes.text();
	expect(cBody).toContain("/api/file?path=");
	expect(cBody).toContain('src="../escape.png"');
});

function miniZip(files: Record<string, string>): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const [name, content] of Object.entries(files)) {
		const nameBuf = Buffer.from(name, "utf8");
		const raw = Buffer.from(content, "utf8");
		const comp = deflateRawSync(raw);
		const local = Buffer.alloc(30 + nameBuf.length);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(8, 8);
		local.writeUInt32LE(comp.length, 18);
		local.writeUInt32LE(raw.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		nameBuf.copy(local, 30);
		locals.push(local, comp);
		const cd = Buffer.alloc(46 + nameBuf.length);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(20, 4);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(8, 10);
		cd.writeUInt32LE(comp.length, 20);
		cd.writeUInt32LE(raw.length, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt32LE(offset, 42);
		nameBuf.copy(cd, 46);
		centrals.push(cd);
		offset += local.length + comp.length;
	}
	const cdBuf = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(Object.keys(files).length, 8);
	eocd.writeUInt16LE(Object.keys(files).length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cdBuf, eocd]);
}

test("spaces contract alignments: pickNonce ETag, trashId restore, from-report path (.md/.pptx), /api/spaces/verify, sync error passthrough, and deck meta/path routes", async () => {
	const created = await (
		await hit("/api/spaces", {
			method: "POST",
			body: JSON.stringify({ id: "contract-sp", title: "계약 테스트", archetype: "tracker", state: { items: [] } }),
		})
	).json();
	expect(created.ok).toBe(true);

	const p1 = await hit("/spaces/contract-sp/?pick=1&pickNonce=nonce-aaa");
	const p2 = await hit("/spaces/contract-sp/?pick=1&pickNonce=nonce-bbb");
	expect(p1.status).toBe(200);
	expect(p1.headers.get("etag")).not.toBe(p2.headers.get("etag"));
	expect(await p1.text()).toContain("nonce-aaa");
	expect(await p2.text()).toContain("nonce-bbb");

	const delRes = await hit("/api/spaces/contract-sp", { method: "DELETE" });
	const delData = await delRes.json();
	expect(delData.ok).toBe(true);
	expect(delData.id).toBe("contract-sp");
	expect(delData.trashId).toBe(delData.removedName);

	const restoreTrash = await hit("/api/spaces/restore", {
		method: "POST",
		body: JSON.stringify({ trashId: delData.trashId }),
	});
	expect(restoreTrash.status).toBe(201);

	const del2 = await (await hit("/api/spaces/contract-sp", { method: "DELETE" })).json();
	const restoreBackup = await hit("/api/spaces/restore", {
		method: "POST",
		body: JSON.stringify({ backupId: del2.trashId }),
	});
	expect(restoreBackup.status).toBe(201);

	const verifyGood = await hit("/api/spaces/verify", {
		method: "POST",
		body: JSON.stringify({
			html: '<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><script>window.dotzSpace.bind(function(){});</script></body></html>',
		}),
	});
	expect(verifyGood.status).toBe(200);
	expect((await verifyGood.json()).ok).toBe(true);

	const verifyBad = await hit("/api/spaces/verify", {
		method: "POST",
		body: JSON.stringify({ html: '<script src="https://evil.example/a.js"></script>' }),
	});
	expect(verifyBad.status).toBe(200);
	expect((await verifyBad.json()).ok).toBe(false);
	expect((await hit("/api/spaces/verify", { method: "POST", body: JSON.stringify({}) })).status).toBe(400);

	const mdPath = join(root, "quarterly.md");
	writeFileSync(mdPath, "# Q4 성과\n\n## 요약\n\n매출 20% 증가");
	const fromMdRes = await hit("/api/spaces/from-report", {
		method: "POST",
		body: JSON.stringify({ path: mdPath }),
	});
	expect(fromMdRes.status).toBe(201);
	const fromMd = await fromMdRes.json();
	expect(fromMd.meta.archetype).toBe("report");
	expect(fromMd.meta.title).toBe("Q4 성과");

	const bigMdPath = join(root, "huge.md");
	writeFileSync(bigMdPath, "x".repeat(SPACE_HTML_MAX + 64));
	expect((await hit("/api/spaces/from-report", { method: "POST", body: JSON.stringify({ path: bigMdPath }) })).status).toBe(413);

	const pptxPath = join(root, "deck.pptx");
	writeFileSync(
		pptxPath,
		miniZip({
			"ppt/presentation.xml": '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
			"ppt/_rels/presentation.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>',
			"ppt/slides/slide1.xml": '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>전략 발표</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
		}),
	);
	const fromPptxRes = await hit("/api/spaces/from-report", {
		method: "POST",
		body: JSON.stringify({ path: pptxPath, title: "전략 발표", archetype: "deck" }),
	});
	expect(fromPptxRes.status).toBe(201);
	const fromPptx = await fromPptxRes.json();
	expect(fromPptx.meta.archetype).toBe("deck");
	expect(fromPptx.state.data.sourcePptx).toContain("deck.pptx");

	const metaPreview = await hitVisual(`/api/deck/preview?path=${encodeURIComponent(pptxPath)}&meta=1`);
	expect(metaPreview.status).toBe(200);
	const metaData = await metaPreview.json();
	expect(metaData.slideCount).toBe(1);
	expect(metaData.slides[0]?.title).toBe("전략 발표");

	const cacheDir = join(dir, "deck-previews", metaData.key);
	mkdirSync(cacheDir, { recursive: true });
	const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X8cAAAAASUVORK5CYII=", "base64");
	writeFileSync(join(cacheDir, "slide-1.png"), tinyPng);
	writeFileSync(join(cacheDir, "meta.json"), JSON.stringify({ key: metaData.key, count: 1 }));

	const metaCached = await (await hitVisual(`/api/deck/preview?path=${encodeURIComponent(pptxPath)}&meta=1`)).json();
	expect(metaCached.mode).toBe("rendered");
	expect(metaCached.slides[0]?.thumbUrl).toContain(`key=${metaData.key}`);

	const slideByPath = await hitVisual(`/api/deck/slide?path=${encodeURIComponent(pptxPath)}&slide=1`);
	expect(slideByPath.status).toBe(200);
	expect(slideByPath.headers.get("content-type")).toBe("image/png");

	const thumbByPath = await hitVisual(`/api/deck/thumb?path=${encodeURIComponent(pptxPath)}&slide=1`);
	expect(thumbByPath.status).toBe(200);

	writeSpaceSharing(dir, {
		spaceId: "contract-sp",
		sharedId: "sh_err_test",
		ownerId: "dotz:owner",
		role: "owner",
		keyVersion: 1,
		spaceKey: "k".repeat(32),
		lamport: 1,
		members: [],
		keyClocks: {},
		itemClocks: {},
		seenOps: [],
		activity: [],
	});
	mkdirSync(join(dir, "secrets"), { recursive: true });
	writeFileSync(join(dir, "secrets", "net-identity.json"), "{corrupt-json");
	const patchErrRes = await hit("/api/spaces/contract-sp/state", {
		method: "PATCH",
		body: JSON.stringify({ set: { synced: false } }),
	});
	expect(patchErrRes.status).toBe(200);
	const patchErrData = await patchErrRes.json();
	expect(patchErrData.sync).toBeDefined();
	expect(patchErrData.sync.sent).toBe(0);
	expect(typeof patchErrData.sync.error).toBe("string");

	const uiErrRes = await hit("/api/spaces/contract-sp", {
		method: "PATCH",
		body: JSON.stringify({ title: "계약 테스트 수정" }),
	});
	expect(uiErrRes.status).toBe(200);
	const uiErrData = await uiErrRes.json();
	expect(uiErrData.sync).toBeDefined();
	expect(uiErrData.sync.sent).toBe(0);
	expect(typeof uiErrData.sync.error).toBe("string");
});

test("smart-create 1-shot synthesis, atomic item-level patch, HTML auto-repair, and server-side state undo route", async () => {
	const richRes = await hit(
		"/api/spaces/smart-create",
		{
			method: "POST",
			body: JSON.stringify({
				prompt: "맥북 프로 280만원 vs 씽크패드 240만원 vs 그램 190만원 비교표 만들어줘",
				target: "main",
				gatherContext: true,
			}),
		},
		makeDeps([], { ledgerItems: () => [{ id: "l1", what: "노트북 견적 확인", state: "open" }] }),
	);
	expect(richRes.status).toBe(201);
	const rich = await richRes.json();
	expect(rich.ok).toBe(true);
	expect(rich.inferred.archetype).toBe("compare");
	expect(rich.space.meta.archetype).toBe("compare");
	expect(rich.seededCount).toBe(3);
	expect(rich.needsEnrichment).toBe(false);
	expect(rich.verify.ok).toBe(true);
	expect(rich.space.state.data.options.length).toBe(3);
	expect(events.at(-1)).toMatchObject({ kind: "space_changed", id: rich.space.meta.id, op: "created" });

	const spaceId = rich.space.meta.id as string;
	const detail0 = await (await hit(`/api/spaces/${spaceId}`)).json();
	expect(detail0.canUndo).toBe(false);

	const appendRes = await hit(`/api/spaces/${spaceId}/state`, {
		method: "PATCH",
		body: JSON.stringify({ appendItem: { listKey: "options", item: { id: "opt-4", name: "델 XPS", price: "260만원", picked: false } } }),
	});
	expect(appendRes.status).toBe(200);
	const appended = await appendRes.json();
	expect(appended.state.data.options.length).toBe(4);
	expect(appended.canUndo).toBe(true);

	const toggleRes = await hit(`/api/spaces/${spaceId}/state`, {
		method: "PATCH",
		body: JSON.stringify({ toggleItem: { listKey: "options", id: "opt-4", field: "picked" } }),
	});
	expect(toggleRes.status).toBe(200);
	expect((await toggleRes.json()).state.data.options[3].picked).toBe(true);

	const undo1 = await hit(`/api/spaces/${spaceId}/undo`, { method: "POST", body: JSON.stringify({}) });
	expect(undo1.status).toBe(200);
	const undo1Body = await undo1.json();
	expect(undo1Body.ok).toBe(true);
	expect(undo1Body.state.data.options[3].picked).toBe(false);
	expect(undo1Body.canUndo).toBe(true);
	expect(events.at(-1)).toMatchObject({ kind: "space_state", id: spaceId });

	const undo2 = await hit(`/api/spaces/${spaceId}/undo`, { method: "POST" });
	expect(undo2.status).toBe(200);
	const undo2Body = await undo2.json();
	expect(undo2Body.state.data.options.length).toBe(3);
	expect(undo2Body.canUndo).toBe(false);

	const undoEmpty = await hit(`/api/spaces/${spaceId}/undo`, { method: "POST" });
	expect(undoEmpty.status).toBe(409);

	const repairCreate = await hit("/api/spaces", {
		method: "POST",
		body: JSON.stringify({
			id: "auto-repaired",
			title: "자동 복구",
			html: '<html><head></head><body><img src="/api/file?path=pic.png"><p>{{PLACEHOLDER_VAR}}</p></body></html>',
		}),
	});
	expect(repairCreate.status).toBe(201);
	const repairedDetail = await (await hit("/api/spaces/auto-repaired")).json();
	expect(repairedDetail.html).toContain('name="viewport"');
	expect(repairedDetail.html).toContain('data-dz-file="/api/file?path=pic.png"');
	expect(repairedDetail.html).not.toContain("{{PLACEHOLDER_VAR}}");
});
