import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { AGENT_AUTHOR } from "./agent-author.ts";
import { chartRoute } from "./chart.ts";
import { canvasRoute, fileRoute } from "./files.ts";
import { approveContact, buildInviteAccept, createInvite, parseInviteCode, receiveInviteAccept } from "./net-contacts.ts";
import { loadOrCreateIdentity } from "./net-crypto.ts";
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
	expect(arch.archetypes).toEqual(arch.items);
	expect(arch.studioKit?.htmlAttr).toBe('data-dotz-kit="studio"');
	expect(arch.studioKit?.jsApi?.global).toBe("window.dotzStudio");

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
	expect(ctx.sources.conversation).toBe(0);

	const laptopCtxRes = await hit("/api/spaces/context", {
		method: "POST",
		body: JSON.stringify({ query: "노트북 맥북 씽크패드 비교", target: "main", maxChars: 1500 }),
	}, depsWithHistory);
	expect(laptopCtxRes.status).toBe(200);
	expect((await laptopCtxRes.json()).sources.conversation).toBe(2);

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

test("space action, converge, and preferences routes enforce owner_only and wire preference learning", async () => {
	const createdCmp = await (
		await hit("/api/spaces", {
			method: "POST",
			body: JSON.stringify({
				id: "laptop-pick",
				title: "노트북 후보 비교",
				archetype: "compare",
				state: {
					options: [
						{ id: "opt-1", name: "맥북 에어", price: "159만원", score: 9.0, pros: ["긴 배터리", "가벼움"], picked: false },
						{ id: "opt-2", name: "고성능 랩톱", price: "290만원", score: 8.5, pros: ["대화면"], picked: false },
					],
				},
			}),
		})
	).json();
	expect(createdCmp.ok).toBe(true);

	const agentDeps = makeDeps([], { actor: AGENT_AUTHOR, isAgent: true });
	const agentAct = await hit(
		"/api/spaces/laptop-pick/action",
		{ method: "POST", body: JSON.stringify({ kind: "create_ledger", title: "구매 진행" }) },
		agentDeps,
	);
	expect(agentAct.status).toBe(403);
	expect((await agentAct.json()).code).toBe("owner_only");

	const missingAct = await hit("/api/spaces/no-such-space/action", {
		method: "POST",
		body: JSON.stringify({ kind: "create_ledger", title: "없는 스페이스" }),
	});
	expect(missingAct.status).toBe(404);

	writeSpaceSharing(dir, {
		spaceId: "laptop-pick", sharedId: "sh_act_ro", ownerId: "dotz:other", role: "viewer",
		keyVersion: 1, spaceKey: "k".repeat(32), lamport: 1, members: [], keyClocks: {}, itemClocks: {}, seenOps: [], activity: [],
	});
	expect((await hit("/api/spaces/laptop-pick/action", { method: "POST", body: JSON.stringify({ kind: "create_ledger", title: "보기 전용 차단" }) })).status).toBe(403);
	rmSync(join(dir, "spaces", "laptop-pick", "sharing.json"), { force: true });

	const liveLed: unknown[] = [], liveSch: unknown[] = [], livePeers: unknown[] = [];
	const peerDir = mkdtempSync(join(tmpdir(), "dotz-routes-peer-"));
	const inv = createInvite(dir, { directUrl: "https://host.example.test" });
	const recPeer = receiveInviteAccept(dir, buildInviteAccept(peerDir, parseInviteCode(inv.code), { directUrl: "https://peer.example.test" }).req);
	approveContact(dir, recPeer.userId);
	rmSync(peerDir, { recursive: true, force: true });
	const liveDeps = makeDeps([], {
		addLedgerItem: input => { liveLed.push(input); return { id: "hub-led-7" }; },
		addSchedule: input => { liveSch.push(input); return { id: "hub-sch-7", at: input.at }; },
		deliverToPeer: async input => { livePeers.push(input); return { ok: true, via: "relay" }; },
	});
	const okAct = await hit("/api/spaces/laptop-pick/action", {
		method: "POST",
		body: JSON.stringify({ action: { kind: "schedule_reminder", title: "맥북 에어 결제", due: "2099-12-30" } }),
	}, liveDeps);
	expect(okAct.status).toBe(200);
	expect(await okAct.json()).toMatchObject({ ok: true, kind: "schedule_reminder", refId: "hub-led-7", scheduleId: "hub-sch-7" });
	const peerAct = await hit("/api/spaces/laptop-pick/action", {
		method: "POST",
		body: JSON.stringify({ action: { kind: "share_to_peer", title: "후보 공유", contactId: recPeer.userId } }),
	}, liveDeps);
	expect(peerAct.status).toBe(200);
	expect(await peerAct.json()).toMatchObject({ ok: true, kind: "share_to_peer", delivered: true, via: "relay" });
	expect(liveLed).toHaveLength(1);
	expect(liveSch).toHaveLength(1);
	expect(livePeers).toHaveLength(1);

	expect((await hit("/api/spaces/laptop-pick/state", { method: "PATCH", body: JSON.stringify({ toggleItem: { listKey: "options", id: "opt-1", field: "picked" } }) })).status).toBe(200);

	const agentPrefPost = await hit("/api/preferences", { method: "POST", body: JSON.stringify({ category: "compare_criteria", signal: "에이전트 금지", pinned: true }) }, agentDeps);
	expect(agentPrefPost.status).toBe(403);
	expect((await agentPrefPost.json()).code).toBe("owner_only");
	expect((await hit("/api/preferences", { method: "POST", body: JSON.stringify({ category: "invalid_cat", signal: "테스트" }) })).status).toBe(400);
	expect((await hit("/api/preferences", { method: "POST", body: JSON.stringify({ category: "compare_criteria", signal: "   " }) })).status).toBe(400);
	expect((await hit("/api/preferences", { method: "POST", body: JSON.stringify({ category: "compare_criteria", signal: "유효", weight: "bad" }) })).status).toBe(400);
	const ownerPrefPost = await hit("/api/preferences", {
		method: "POST",
		body: JSON.stringify({ category: "decision_habit", signal: "항상 총소유비용 우선", pinned: true, weight: 0.9, evidence: "owner" }),
	});
	expect(ownerPrefPost.status).toBe(201);
	expect((await ownerPrefPost.json()).item).toMatchObject({ category: "decision_habit", signal: "항상 총소유비용 우선", pinned: true, weight: 0.9 });

	const prefsRes = await hit("/api/preferences");
	expect(prefsRes.status).toBe(200);
	const prefsList = (await prefsRes.json()).items as { id: string; category: string; signal: string; pinned?: boolean; muted?: boolean }[];
	expect(prefsList.length).toBeGreaterThanOrEqual(2);
	const firstPref = prefsList[0]!;

	const agentPrefPatch = await hit(`/api/preferences/${firstPref.id}`, { method: "PATCH", body: JSON.stringify({ pinned: true }) }, agentDeps);
	expect(agentPrefPatch.status).toBe(403);
	expect((await agentPrefPatch.json()).code).toBe("owner_only");
	const ownerPrefPatch = await hit(`/api/preferences/${firstPref.id}`, { method: "PATCH", body: JSON.stringify({ pinned: true, muted: true }) });
	expect(ownerPrefPatch.status).toBe(200);
	expect((await ownerPrefPatch.json()).item).toMatchObject({ id: firstPref.id, pinned: true, muted: true });
	expect((await hit(`/api/preferences/${firstPref.id}`, { method: "DELETE" }, agentDeps)).status).toBe(403);
	expect((await hit(`/api/preferences/${firstPref.id}`, { method: "DELETE" })).status).toBe(200);
	expect((await hit(`/api/preferences/${firstPref.id}`, { method: "DELETE" })).status).toBe(404);

	const agentConvRes = await hit("/api/spaces/converge", {
		method: "POST",
		body: JSON.stringify({ signal: { kind: "message", key: "agent-conv-1", text: "노트북 견적 제안가 185만원입니다." } }),
	}, agentDeps);
	expect(agentConvRes.status).toBe(403);
	expect((await agentConvRes.json()).code).toBe("owner_only");

	const convMailRes = await hit("/api/spaces/converge", {
		method: "POST",
		body: JSON.stringify({ signal: { kind: "mail", key: "mail-cmp-1", subject: "그램 프로 노트북 견적서", text: "요청하신 노트북 견적 제안가 185만원입니다." } }),
	});
	expect(convMailRes.status).toBe(200);
	const convMailData = await convMailRes.json();
	expect(convMailData.ok).toBe(true);
	expect(convMailData.hits).toEqual([]);
	expect(convMailData.pending).toHaveLength(1);
	expect(convMailData.pending[0].spaceId).toBe("laptop-pick");

	const convMsgDefaultRes = await hit("/api/spaces/converge", {
		method: "POST",
		body: JSON.stringify({ signal: { kind: "message", key: "msg-cmp-ext-1", subject: "그램 프로 노트북 견적서", text: "요청하신 노트북 견적 제안가 185만원입니다." } }),
	});
	expect(convMsgDefaultRes.status).toBe(200);
	const convMsgDefault = await convMsgDefaultRes.json();
	expect(convMsgDefault.ok).toBe(true);
	expect(convMsgDefault.hits).toEqual([]);
	expect(convMsgDefault.pending).toHaveLength(1);
	expect(convMsgDefault.pending[0].spaceId).toBe("laptop-pick");

	const convMsgRes = await hit("/api/spaces/converge", {
		method: "POST",
		body: JSON.stringify({ signal: { kind: "message", trust: "owner", key: "msg-cmp-1", subject: "그램 프로 노트북 견적서", text: "요청하신 노트북 견적 제안가 185만원입니다." } }),
	});
	expect(convMsgRes.status).toBe(200);
	const convData = await convMsgRes.json();
	expect(convData.ok).toBe(true);
	expect(convData.hits).toHaveLength(1);
	expect(convData.hits[0].spaceId).toBe("laptop-pick");
	expect(events.some(e => e.kind === "space_converged" && e.id === "laptop-pick")).toBe(true);

	const convDup = await (await hit("/api/spaces/converge", {
		method: "POST",
		body: JSON.stringify({ kind: "message", trust: "owner", key: "msg-cmp-1", subject: "그램 프로 노트북 견적서", text: "요청하신 노트북 견적 제안가 185만원입니다." }),
	})).json();
	expect(convDup.hits).toEqual([]);

	await hit("/api/spaces", {
		method: "POST",
		body: JSON.stringify({ id: "kyoto-trip", title: "교토 여행 일정", archetype: "planner", state: { days: [{ id: "d1", label: "1일차", items: [{ id: "h1", time: "15:00", title: "교토 그랜드 호텔", done: false }] }] } }),
	});
	const convergeAlerts: string[] = [];
	const cancelRes = await hit("/api/spaces/converge", {
		method: "POST",
		body: JSON.stringify({ signal: { kind: "message", trust: "owner", key: "msg-kyoto-cancel", subject: "교토 그랜드 호텔 예약 취소 확정", text: "교토 그랜드 호텔 예약이 취소 완료되었습니다." } }),
	}, makeDeps([], { onConvergeAlert: text => convergeAlerts.push(text) }));
	expect(cancelRes.status).toBe(200);
	expect(convergeAlerts).toHaveLength(1);
	expect(convergeAlerts[0]).toContain("예약 취소 감지");
});

test("smart-create Tier-2 semantic enrichment preserves Tier-1 data, honors useModel:false, and falls back safely", async () => {
	const prompt = "담주에 제주도 2박 갈건데 애월쪽 카페랑 흑돼지 맛집 위주로 동선 짜줘 예산은 백만원 안쪽으로";
	let calls = 0;
	const okModel = async () => {
		calls++;
		return { text: JSON.stringify({ archetype: "planner", title: "제주 2박3일 애월·맛집 동선", description: "예산 100만원 맞춤 제주 일정", data: { budget: 900_000, days: [{ id: "day-1", label: "1일차", items: [{ time: "13:00", title: "애월쪽 카페", place: "애월", cost: 20_000 }, { time: "18:30", title: "흑돼지 맛집", place: "제주시", cost: 70_000 }] }, { id: "day-2", label: "2일차", items: [{ time: "10:00", title: "협재 해변 산책", place: "한림", cost: 0 }] }] } }) };
	};
	const enriched = await (await hit("/api/spaces/smart-create", { method: "POST", body: JSON.stringify({ prompt }) }, makeDeps([], { callModel: okModel }))).json();
	expect(calls).toBe(1);
	expect(enriched).toMatchObject({ ok: true, needsEnrichment: false, verify: { ok: true } });
	expect(enriched.space.meta).toMatchObject({ archetype: "planner", title: "제주 2박3일 애월·맛집 동선" });
	expect(enriched.space.state.data.budget).toBe(1_000_000);
	expect(enriched.space.state.data.days).toHaveLength(3);
	expect(enriched.seededFrom).toContain("semantic");
	const skipped = await (await hit("/api/spaces/smart-create", { method: "POST", body: JSON.stringify({ prompt, useModel: false }) }, makeDeps([], { callModel: okModel }))).json();
	expect(calls).toBe(1);
	expect(skipped.seededFrom ?? []).not.toContain("semantic");
	const badModels = [async () => ({ error: "timeout" }), async () => ({ text: "garbage" }), async () => ({ text: JSON.stringify({ archetype: "research", title: "bad", data: { notes: [{ title: "x", summary: "y", url: "javascript:alert(1)" }] } }) })];
	for (const badModel of badModels) {
		const res = await hit("/api/spaces/smart-create", { method: "POST", body: JSON.stringify({ prompt: "에어컨 사야되는데 LG 휘센이랑 삼성 무풍 중에 전기세 적게 나오고 조용한거로 골라줘" }) }, makeDeps([], { callModel: badModel }));
		expect(res.status).toBe(201);
		const body = await res.json();
		expect(body.space.meta.archetype).toBe("compare");
		expect(body.space.state.data.options).toHaveLength(2);
		expect(body.seededFrom ?? []).not.toContain("semantic");
	}
});

test("POST /api/spaces/:id/converge/resolve applies, undoes, dismisses, and enforces guards", async () => {
	const created = await hit("/api/spaces", {
		method: "POST",
		body: JSON.stringify({
			id: "busan-trip",
			title: "부산 여행 일정",
			archetype: "planner",
			state: { days: [{ id: "d1", label: "1일차", items: [{ id: "i1", time: "14:00", title: "해운대 호텔 체크인", done: false }] }] },
		}),
	});
	expect(created.status).toBe(201);

	const pendingApply = {
		id: "p-apply",
		at: "2026-05-01T00:00:00.000Z",
		sigKey: "sig-apply-1",
		sourceKind: "message",
		summary: "1일차 광안리 저녁 추가",
		confidence: 0.78,
		certainty: "tentative",
		reason: "tentative",
		op: { spaceId: "busan-trip", op: "planner_add", day: 1, title: "광안리 저녁", time: "19:00", confidence: 0.78, certainty: "tentative", summary: "1일차 광안리 저녁 추가" },
	};
	const pendingDismiss = {
		id: "p-dismiss",
		at: "2026-05-01T00:01:00.000Z",
		sigKey: "sig-dismiss-1",
		sourceKind: "message",
		summary: "1일차 전포 카페 추가",
		confidence: 0.72,
		certainty: "tentative",
		reason: "tentative",
		op: { spaceId: "busan-trip", op: "planner_add", day: 1, title: "전포 카페", time: "16:00", confidence: 0.72, certainty: "tentative", summary: "1일차 전포 카페 추가" },
	};
	expect((await hit("/api/spaces/busan-trip/state", {
		method: "PATCH",
		body: JSON.stringify({ set: { _pendingConverge: [pendingApply, pendingDismiss] } }),
	})).status).toBe(200);

	const agentFlagRes = await hit("/api/spaces/busan-trip/converge/resolve", {
		method: "POST",
		body: JSON.stringify({ pendingId: "p-apply", action: "apply" }),
	}, makeDeps([], { isAgent: true }));
	expect(agentFlagRes.status).toBe(403);
	expect((await agentFlagRes.json()).code).toBe("owner_only");

	const agentActorRes = await hit("/api/spaces/busan-trip/converge/resolve", {
		method: "POST",
		body: JSON.stringify({ pendingId: "p-apply", action: "apply" }),
	}, makeDeps([], { actor: AGENT_AUTHOR }));
	expect(agentActorRes.status).toBe(403);
	expect((await agentActorRes.json()).code).toBe("owner_only");

	expect((await hit("/api/spaces/busan-trip/converge/resolve", {
		method: "POST",
		body: JSON.stringify({ action: "apply" }),
	})).status).toBe(400);

	expect((await hit("/api/spaces/busan-trip/converge/resolve", {
		method: "POST",
		body: JSON.stringify({ pendingId: "p-apply", action: "approve" }),
	})).status).toBe(400);

	expect((await hit("/api/spaces/busan-trip/converge/resolve", {
		method: "POST",
		body: JSON.stringify({ pendingId: "no-such-id", action: "apply" }),
	})).status).toBe(404);

	const dismissRes = await hit("/api/spaces/busan-trip/converge/resolve", {
		method: "POST",
		body: JSON.stringify({ pendingId: "p-dismiss", action: "dismiss" }),
	});
	expect(dismissRes.status).toBe(200);
	const dismissBody = await dismissRes.json();
	expect(dismissBody).toMatchObject({ ok: true, action: "dismiss" });
	expect(dismissBody.state.data._pendingConverge).toHaveLength(1);
	expect(dismissBody.state.data._pendingConverge[0].id).toBe("p-apply");
	expect(dismissBody.state.data.days[0].items).toHaveLength(1);

	const applyRes = await hit("/api/spaces/busan-trip/converge/resolve", {
		method: "POST",
		body: JSON.stringify({ pendingId: "p-apply", action: "apply" }),
	});
	expect(applyRes.status).toBe(200);
	const applyBody = await applyRes.json();
	expect(applyBody).toMatchObject({ ok: true, action: "apply", canUndo: true });
	expect(applyBody.state.data._pendingConverge).toEqual([]);
	expect(applyBody.state.data._convergeLog).toHaveLength(1);
	expect(applyBody.state.data._convergeLog[0].key).toBe("sig-apply-1");
	expect(applyBody.state.data.days[0].items).toHaveLength(2);
	expect(applyBody.state.data.days[0].items[1].title).toBe("광안리 저녁");
	expect(events.some(e => e.kind === "space_converged" && e.id === "busan-trip")).toBe(true);

	const undoRes = await hit("/api/spaces/busan-trip/undo", { method: "POST", body: JSON.stringify({}) });
	expect(undoRes.status).toBe(200);
	const undoBody = await undoRes.json();
	expect(undoBody.ok).toBe(true);
	expect(undoBody.state.data.days[0].items).toHaveLength(1);
	expect(undoBody.state.data._pendingConverge).toHaveLength(1);
	expect(undoBody.state.data._pendingConverge[0].id).toBe("p-apply");

	await hit("/api/spaces", {
		method: "POST",
		body: JSON.stringify({
			id: "ambig-sp",
			title: "호텔 선택",
			archetype: "compare",
			state: {
				options: [
					{ id: "o1", name: "난바 호텔", picked: false },
					{ id: "o2", name: "우메다 호텔", picked: false },
				],
				_pendingConverge: [
					{
						id: "p-ambig",
						at: "2026-05-01T00:00:00.000Z",
						sigKey: "sig-ambig",
						sourceKind: "message",
						summary: "어느 항목인지 확인 필요: 난바 호텔 / 우메다 호텔",
						confidence: 0.9,
						certainty: "confirmed",
						reason: "ambiguous_target",
						ambiguousCandidates: ["난바 호텔", "우메다 호텔"],
						op: { spaceId: "ambig-sp", op: "compare_pick", match: "호텔", confidence: 0.9, certainty: "confirmed", summary: "호텔 선택" },
					},
				],
			},
		}),
	});
	const ambigRes = await hit("/api/spaces/ambig-sp/converge/resolve", {
		method: "POST",
		body: JSON.stringify({ pendingId: "p-ambig", action: "apply", targetItemId: "우메다 호텔" }),
	});
	expect(ambigRes.status).toBe(200);
	const ambigBody = await ambigRes.json();
	expect(ambigBody.state.data.options.find((o: { id: string }) => o.id === "o1").picked).toBe(false);
	expect(ambigBody.state.data.options.find((o: { id: string }) => o.id === "o2").picked).toBe(true);
});

test("onAgentSpaceTouch fires for agent callers including from-report/from-canvas and agent state PATCH does not record preferences", async () => {
	const touched: string[] = [];
	const ownerDeps = makeDeps([], { isAgent: false, onAgentSpaceTouch: id => touched.push(id) });
	const agentDeps = makeDeps([], { isAgent: true, onAgentSpaceTouch: id => touched.push(id) });

	expect((await hit("/api/spaces", {
		method: "POST",
		body: JSON.stringify({ id: "touch-owner", title: "주인 스페이스", archetype: "tracker" }),
	}, ownerDeps)).status).toBe(201);
	expect((await hit("/api/spaces/touch-owner/state", {
		method: "PATCH",
		body: JSON.stringify({ set: { note: "owner edit" } }),
	}, ownerDeps)).status).toBe(200);
	expect(touched).toEqual([]);

	expect((await hit("/api/spaces", {
		method: "POST",
		body: JSON.stringify({
			id: "agent-pref-guard",
			title: "노트북 비교",
			archetype: "compare",
			state: {
				criteria: ["무게", "배터리"],
				options: [{ id: "o1", name: "맥북", price: "150만원", picked: false }],
			},
		}),
	}, ownerDeps)).status).toBe(201);
	expect((await hit("/api/spaces/agent-pref-guard/state", {
		method: "PATCH",
		body: JSON.stringify({ set: { options: [{ id: "o1", name: "맥북", price: "150만원", picked: true }] } }),
	}, agentDeps)).status).toBe(200);
	const prefsAfterAgent = await (await hit("/api/preferences")).json();
	expect(prefsAfterAgent.items).toEqual([]);

	expect((await hit("/api/spaces/touch-owner/state", {
		method: "PATCH",
		body: JSON.stringify({ set: { note: "agent edit" } }),
	}, agentDeps)).status).toBe(200);
	expect((await hit("/api/spaces/touch-owner", {
		method: "PATCH",
		body: JSON.stringify({ title: "에이전트 수정 제목" }),
	}, agentDeps)).status).toBe(200);
	expect((await hit("/api/spaces", {
		method: "POST",
		body: JSON.stringify({ id: "touch-agent", title: "에이전트 스페이스", archetype: "tracker" }),
	}, agentDeps)).status).toBe(201);
	const smartRes = await hit("/api/spaces/smart-create", {
		method: "POST",
		body: JSON.stringify({ id: "touch-smart", prompt: "이번주 장보기 체크리스트", archetype: "tracker", gatherContext: false }),
	}, agentDeps);
	expect(smartRes.status).toBe(201);
	const reportRes = await hit("/api/spaces/from-report", {
		method: "POST",
		body: JSON.stringify({ id: "touch-report", title: "리포트", markdown: "# 리포트\n\n## 요약\n내용입니다." }),
	}, agentDeps);
	expect(reportRes.status).toBe(201);
	const canvasPath = join(root, "agent-canvas.html");
	writeFileSync(canvasPath, "<!doctype html><html><head><title>Canvas</title></head><body><h1>Hi</h1></body></html>");
	const canvasRes = await hit("/api/spaces/from-canvas", {
		method: "POST",
		body: JSON.stringify({ id: "touch-canvas", path: canvasPath }),
	}, agentDeps);
	expect(canvasRes.status).toBe(201);

	expect(touched).toEqual(["agent-pref-guard", "touch-owner", "touch-owner", "touch-agent", "touch-smart", "touch-report", "touch-canvas"]);
});

test("DELETE /api/spaces/:id reports best-effort sync for owner shared spaces and omits sync for non-owner copies", async () => {
	const me = loadOrCreateIdentity(dir);
	expect((await hit("/api/spaces", {
		method: "POST",
		body: JSON.stringify({ id: "owner-shared-del", title: "공유 오너 스페이스", archetype: "tracker", state: { items: [] } }),
	})).status).toBe(201);
	writeSpaceSharing(dir, {
		spaceId: "owner-shared-del",
		sharedId: "sh_owner_del_1",
		ownerId: me.userId,
		role: "owner",
		keyVersion: 1,
		spaceKey: "k".repeat(32),
		lamport: 1,
		members: [
			{ userId: me.userId, displayName: "Owner", role: "owner", joinedAt: "2026-12-28T00:00:00.000Z" },
			{ userId: "dotz:offline-peer", displayName: "Offline", role: "editor", joinedAt: "2026-12-28T00:00:00.000Z" },
		],
		keyClocks: {},
		itemClocks: {},
		seenOps: [],
		activity: [],
	});

	const ownerDel = await hit("/api/spaces/owner-shared-del", { method: "DELETE" });
	expect(ownerDel.status).toBe(200);
	const ownerDelData = await ownerDel.json();
	expect(ownerDelData).toMatchObject({
		ok: true,
		id: "owner-shared-del",
		removed: "owner-shared-del",
		trashId: ownerDelData.removedName,
		sync: { sent: 0, total: 1 },
	});
	expect(events.some(e => e.kind === "space_changed" && e.id === "owner-shared-del" && e.op === "deleted")).toBe(true);

	expect((await hit("/api/spaces", {
		method: "POST",
		body: JSON.stringify({ id: "editor-copy-del", title: "공유 에디터 사본", archetype: "tracker", state: { items: [] } }),
	})).status).toBe(201);
	writeSpaceSharing(dir, {
		spaceId: "editor-copy-del",
		sharedId: "sh_editor_del_1",
		ownerId: "dotz:other-owner",
		role: "editor",
		keyVersion: 1,
		spaceKey: "k".repeat(32),
		lamport: 1,
		members: [
			{ userId: "dotz:other-owner", displayName: "Other", role: "owner", joinedAt: "2026-12-28T00:00:00.000Z" },
			{ userId: me.userId, displayName: "Editor", role: "editor", joinedAt: "2026-12-28T00:00:00.000Z" },
		],
		keyClocks: {},
		itemClocks: {},
		seenOps: [],
		activity: [],
	});

	const editorDel = await hit("/api/spaces/editor-copy-del", { method: "DELETE" });
	expect(editorDel.status).toBe(200);
	const editorDelData = await editorDel.json();
	expect(editorDelData).toMatchObject({
		ok: true,
		id: "editor-copy-del",
		removed: "editor-copy-del",
		trashId: editorDelData.removedName,
	});
	expect(editorDelData.sync).toBeUndefined();
});

test("POST /api/spaces/:id/notify validates permissions, rejects empty body, no-ops unshared, and broadcasts shared alerts", async () => {
	const missing = await hit("/api/spaces/no-such-space/notify", {
		method: "POST",
		body: JSON.stringify({ body: "알림" }),
	});
	expect(missing.status).toBe(404);

	expect((await hit("/api/spaces", {
		method: "POST",
		body: JSON.stringify({ id: "notify-local", title: "로컬 스페이스", archetype: "tracker", state: { items: [] } }),
	})).status).toBe(201);

	const emptyRes = await hit("/api/spaces/notify-local/notify", {
		method: "POST",
		body: JSON.stringify({ body: "   " }),
	});
	expect(emptyRes.status).toBe(400);

	const unsharedRes = await hit("/api/spaces/notify-local/notify", {
		method: "POST",
		body: JSON.stringify({ body: "변동 감지" }),
	});
	expect(unsharedRes.status).toBe(200);
	expect(await unsharedRes.json()).toEqual({ ok: true, sent: 0 });

	const me = loadOrCreateIdentity(dir);
	writeSpaceSharing(dir, {
		spaceId: "notify-local",
		sharedId: "sh_notify_viewer",
		ownerId: "dotz:other-owner",
		role: "viewer",
		keyVersion: 1,
		spaceKey: "k".repeat(32),
		lamport: 1,
		members: [
			{ userId: "dotz:other-owner", displayName: "Other", role: "owner", joinedAt: "2026-12-28T00:00:00.000Z" },
			{ userId: me.userId, displayName: "Viewer", role: "viewer", joinedAt: "2026-12-28T00:00:00.000Z" },
		],
		keyClocks: {},
		itemClocks: {},
		seenOps: [],
		activity: [],
	});
	const viewerRes = await hit("/api/spaces/notify-local/notify", {
		method: "POST",
		body: JSON.stringify({ body: "뷰어 알림 시도" }),
	});
	expect(viewerRes.status).toBe(403);

	writeSpaceSharing(dir, {
		spaceId: "notify-local",
		sharedId: "sh_notify_owner",
		ownerId: me.userId,
		role: "owner",
		keyVersion: 1,
		spaceKey: "k".repeat(32),
		lamport: 1,
		members: [
			{ userId: me.userId, displayName: "Owner", role: "owner", joinedAt: "2026-12-28T00:00:00.000Z" },
			{ userId: "dotz:peer-offline", displayName: "Peer", role: "editor", joinedAt: "2026-12-28T00:00:00.000Z" },
		],
		keyClocks: {},
		itemClocks: {},
		seenOps: [],
		activity: [],
	});
	const ownerRes = await hit("/api/spaces/notify-local/notify", {
		method: "POST",
		body: JSON.stringify({ title: "커스텀 제목", body: "새 업데이트", key: "watch:demo" }),
	});
	expect(ownerRes.status).toBe(200);
	const ownerData = await ownerRes.json();
	expect(ownerData).toMatchObject({ ok: true, sent: 0, opId: expect.any(String) });
});
