import { afterAll, afterEach, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { ev, fakeHub, idleState, json, run, waitFor } from "./test-web.ts";

const MP4_1920X1080 = gunzipSync(Buffer.from(
	"H4sICCm5N2sCA3Rlc3QtMTkyMHgxMDgwLm1wNADtVD+PHDUU996FCwVCFIc4nQ7JEUFccbs3M/uH48REwBGxBUg0pEBIg9f23IzWHvts795uqhQpolSp+A4UUIIUKVIKCiK+ACfRIAECIQHfYHmezbJ7CSAalMbWb+z3/H7v+fm9mUEI4dxNdWmVRGgN+RWehIxpLHUnRmh9Uyo1RggJOS4YOjfWf4ZpFzWQx3I0zrMe1d9A/zrWAFecIUOQP3LD+sz1v4m2+5jnfzj34g2ELhzU6mXOnIV1hwvrVjx2l76NLyQrCQhYskfvntSpfvBVrTQLJszCMi4ZX2VeA131ScUE95wGkWWVg7A5lnXQ1TQvs7lthxmeryT1zMgIPJcbl6wbCJDvWWfZCucz37R/KAVcHK7dB6G/YDz/LvB7SSs5aMVRhEU5mCS9zorL1mwGcxtYR4237u/Ovkfbx7CeocnaKz/ef9t35YKfvn794we4gTaKb27wPagvek4Tqx8m4Z/NgTPzCm/eXTR/y7q6+mjJW/PyDlyKnt9fxgHb9blp+9Zyj6olfx3SQoMRc75rH0per35cWu0QdNUQrcVqgZrl/DV4+VOnfMAXGamd60pCqXIoVZz4UoH+dG449Hj7jgQWZG42nprNqu+u/nLvp7P+l5/sfYvPXvrtd19P3MRUGY7jXhebdpIkeNDu9qIuAUO/BYT9996/+k6zg9+8dgRMxikYjpSeCp47nERRu5lESRc2C+f04f7+6elpy79hSpCqpczxvj+lVTgpgKO0K1VlDzElA0LTCMNblLYx4wOh6DCND6PDCJOKiKnlaTQBfRLHMZY8LfgE29EApFexttM09nNmWBq3InCCCctywlnmI3qPzJDqmKdxD9PCKEkycI2xM1yI0oJ0MDlg1EEK9ETCzDhh11XF0yTegxNzYl2m7bDUQH0Y4ERnKs8td2kzwa4w4AGBulgoNSQFaNliM8FWlJQvNyJcmfoQWkrifCJl5bgRBEiwPxAjQ6YZVVKTOiWoEfxhygpCANEQz8kNkdyHOuXlceE0SEM+BXOadBdiBp8uqNhSXnE6cmknwnUAXxbDbeFLTrO/MvZ2Q1NqcizhI+A+M1DSLlQVn/h80qjVA1H7wPVKJmnvNRCs4zrt4FJDoaGp0AeIRU6gh74jCL6zrWf5rZsvPLiNNn54MuPXz+8GBAQEBAQEBAQEBAQEBAQEBAQEBAQEBPyv+ONPFd1DKswdAAA=",
	"base64",
));

const SVG_PIC = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#4a8"/></svg>`;

let history: Record<string, unknown>[] = [];
let headCounts: Record<string, number> = {};

function serveVideo(req: Request): Response {
	const total = MP4_1920X1080.length;
	const base = { "Content-Type": "video/mp4", "Accept-Ranges": "bytes" };
	if (req.method === "HEAD") return new Response(null, { status: 200, headers: { ...base, "Content-Length": String(total) } });
	const range = req.headers.get("range");
	const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
	if (m) {
		const start = Number(m[1]);
		const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
		const slice = MP4_1920X1080.subarray(start, end + 1);
		return new Response(slice, {
			status: 206,
			headers: { ...base, "Content-Length": String(slice.length), "Content-Range": `bytes ${start}-${end}/${total}` },
		});
	}
	return new Response(MP4_1920X1080, { status: 200, headers: { ...base, "Content-Length": String(total) } });
}

const hub = fakeHub({
	state: () => idleState(),
	api(req, url) {
		if (url.pathname === "/api/history") return json({ target: url.searchParams.get("target") ?? "main", events: history });
		if (url.pathname === "/api/file") {
			const fp = url.searchParams.get("path") ?? "";
			if (req.method === "HEAD") headCounts[fp] = (headCounts[fp] || 0) + 1;
			if (fp.endsWith(".mp4")) return serveVideo(req);
			if (fp.endsWith(".svg")) {
				if (req.method === "HEAD") return new Response(null, { status: 200, headers: { "Content-Type": "image/svg+xml", "Content-Length": String(SVG_PIC.length) } });
				return new Response(SVG_PIC, { headers: { "Content-Type": "image/svg+xml" } });
			}
			if (req.method === "HEAD") return new Response(null, { status: 200, headers: { "Content-Type": "text/plain", "Content-Length": "4096" } });
			return new Response("hello", { headers: { "Content-Type": "text/plain" } });
		}
		if (url.pathname === "/api/items" || url.pathname === "/api/activity" || url.pathname === "/api/notices" || url.pathname === "/api/monitors" || url.pathname === "/api/integrations" || url.pathname === "/api/conversations") {
			return json({ items: [] });
		}
		return undefined;
	},
});

afterEach(() => {
	hub.release();
	history = [];
	headCounts = {};
});
afterAll(() => hub.stop());

test("video vthumb defaults to preload=none, avoids forced seek, lazy-loads on viewport entry, and caches HEAD probes", async () => {
	const filler = Array.from({ length: 18 }, (_, i) => ({
		ts: `2026-11-12T01:00:${String(i + 1).padStart(2, "0")}.000Z`,
		kind: "out",
		source: "orchestrator",
		text: `채움 메시지 ${i + 1}\n\n${"가나다라마바사 아자차카타파하 ".repeat(14)}`,
	}));
	history = [
		{
			ts: "2026-11-12T01:00:00.000Z",
			kind: "out",
			source: "orchestrator",
			text: "상단 오프스크린 영상\n[file] /tmp/top-offscreen.mp4\n[file] /tmp/shared-doc.txt",
		},
		...filler,
		{
			ts: "2026-11-12T01:01:00.000Z",
			kind: "out",
			source: "orchestrator",
			text: "하단 가시 영상\n[file] /tmp/bottom-visible.mp4\n[file] /tmp/shared-doc.txt",
		},
	];
	const v = await hub.view({ width: 390, height: 640 }, "/#chat/main");
	await waitFor(v, `typeof renderAll0 === "function" && ts("main").hLoaded && CV.full && document.querySelectorAll("#timeline video.vthumb").length === 2`);
	await waitFor(v, `(() => { const vs = [...document.querySelectorAll("#timeline video.vthumb")]; return vs[1] && vs[1].preload === "metadata" && vs[1].videoWidth === 1920; })()`);

	const before = await ev<{ topPreload: string; bottomPreload: string; bottomTime: number; docMeta: string[]; noIoPreload: string }>(v, `(() => {
		const vs = [...document.querySelectorAll("#timeline video.vthumb")];
		const metas = [...document.querySelectorAll("#timeline .fi-m")].map(n => n.textContent);
		const origIO = window.IntersectionObserver;
		window.IntersectionObserver = undefined;
		const item = fileItem({ path: "/tmp/no-io.mp4", name: "no-io.mp4" });
		const noIoPreload = item.querySelector("video.vthumb").getAttribute("preload") || "";
		window.IntersectionObserver = origIO;
		return {
			topPreload: vs[0].getAttribute("preload") || vs[0].preload,
			bottomPreload: vs[1].getAttribute("preload") || vs[1].preload,
			bottomTime: vs[1].currentTime,
			docMeta: metas,
			noIoPreload,
		};
	})()`);

	expect(before.topPreload).toBe("none");
	expect(before.bottomPreload).toBe("metadata");
	expect(before.bottomTime).toBe(0);
	expect(before.noIoPreload).toBe("none");
	expect(before.docMeta.every(m => m.includes("4KB"))).toBe(true);
	expect(headCounts["/tmp/shared-doc.txt"]).toBe(1);
	expect(headCounts["/tmp/top-offscreen.mp4"]).toBe(1);
	expect(headCounts["/tmp/bottom-visible.mp4"]).toBe(1);

	await run(v, `timeline.scrollTop = 0`);
	await waitFor(v, `document.querySelector("#timeline video.vthumb").preload === "metadata"`);

	await run(v, `resetChat(); renderAll0(true);`);
	await waitFor(v, `document.querySelectorAll("#timeline video.vthumb").length === 2`);
	expect(headCounts["/tmp/shared-doc.txt"]).toBe(1);
	expect(headCounts["/tmp/top-offscreen.mp4"]).toBe(1);
	expect(headCounts["/tmp/bottom-visible.mp4"]).toBe(1);

	const cacheBound = await ev<{ size: number; oldestKept: boolean; newestKept: boolean }>(v, `(() => {
		FILE_HEAD_CACHE.clear();
		for (let i = 0; i < 210; i++) {
			fileHeadPut("/api/file?path=f" + i, { ok: true, headers: { get: () => "10" } });
		}
		return {
			size: FILE_HEAD_CACHE.size,
			oldestKept: FILE_HEAD_CACHE.has("/api/file?path=f0"),
			newestKept: FILE_HEAD_CACHE.has("/api/file?path=f209"),
		};
	})()`);
	expect(cacheBound).toEqual({ size: 200, oldestKept: false, newestKept: true });
}, 30_000);

test("renderAll0 preserves video/img DOM identity on unchanged and tail-append updates and falls back on edits", async () => {
	history = [
		{
			ts: "2026-11-12T02:00:00.000Z",
			kind: "out",
			source: "orchestrator",
			text: "미디어 메시지\n[file] /tmp/keep-img.svg\n[file] /tmp/keep-vid.mp4",
		},
		{
			ts: "2026-11-12T02:00:05.000Z",
			kind: "message",
			source: "web",
			text: "첫 질문",
		},
	];
	const v = await hub.view({ width: 420, height: 760 }, "/#chat/main");
	await waitFor(v, `ts("main").hLoaded && CV.full && !!document.querySelector("#timeline video.vthumb") && !!document.querySelector("#timeline .thumb img")`);

	const res = await ev<{
		sameAfterNoop: boolean;
		sameAfterAppend: boolean;
		appendCount: number;
		optPreserved: boolean;
		sameAfterOptAndSse: boolean;
		optCountAfter: number;
		rebuiltAfterEdit: boolean;
		editedText: string;
		rebuiltAfterBotRename: boolean;
	}>(v, `(() => {
		const vid0 = document.querySelector("#timeline video.vthumb");
		const img0 = document.querySelector("#timeline .thumb img");
		const row0 = vid0.closest(".bm");

		renderAll0();
		const sameAfterNoop = document.querySelector("#timeline video.vthumb") === vid0
			&& document.querySelector("#timeline .thumb img") === img0
			&& document.querySelector("#timeline .bm") === row0;

		const s = ts("main");
		const m3 = { ts: "2026-11-12T02:00:10.000Z", kind: "out", source: "orchestrator", text: "증분 꼬리 응답" };
		s.mk.add(msgKey(m3));
		s.msgs.push(m3);
		renderAll0();
		const sameAfterAppend = document.querySelector("#timeline video.vthumb") === vid0
			&& document.querySelector("#timeline .thumb img") === img0
			&& document.querySelector("#timeline .bm") === row0;
		const appendCount = document.querySelectorAll("#timeline .bm, #timeline .um").length;

		optSendShow("main", "cid-inc-1", "낙관적 메시지");
		const optNode = document.querySelector("#timeline .opt-send");
		renderAll0();
		const optPreserved = document.querySelector("#timeline .opt-send") === optNode;
		ingestMsg({ ts: "2026-11-12T02:00:15.000Z", kind: "message", source: "web", cid: "cid-inc-1", text: "낙관적 메시지" });
		renderAll0();
		const sameAfterOptAndSse = document.querySelector("#timeline video.vthumb") === vid0
			&& document.querySelector("#timeline .thumb img") === img0;
		const optCountAfter = document.querySelectorAll("#timeline .opt-send").length;

		s.msgs[1] = { ts: "2026-11-12T02:00:05.000Z", kind: "message", source: "web", text: "수정된 질문" };
		renderAll0();
		const vid1 = document.querySelector("#timeline video.vthumb");
		const rebuiltAfterEdit = vid1 !== vid0;
		const editedText = [...document.querySelectorAll("#timeline .um .ub")][0]?.textContent || "";

		const oldBot = botName;
		botName = "renamed-bot";
		renderAll0();
		const rebuiltAfterBotRename = document.querySelector("#timeline video.vthumb") !== vid1;
		botName = oldBot;

		return { sameAfterNoop, sameAfterAppend, appendCount, optPreserved, sameAfterOptAndSse, optCountAfter, rebuiltAfterEdit, editedText, rebuiltAfterBotRename };
	})()`);

	expect(res.sameAfterNoop).toBe(true);
	expect(res.sameAfterAppend).toBe(true);
	expect(res.appendCount).toBe(3);
	expect(res.optPreserved).toBe(true);
	expect(res.sameAfterOptAndSse).toBe(true);
	expect(res.optCountAfter).toBe(0);
	expect(res.rebuiltAfterEdit).toBe(true);
	expect(res.editedText).toBe("수정된 질문");
	expect(res.rebuiltAfterBotRename).toBe(true);
}, 30_000);

test("refreshState clears pending scheduleState timer and throttles burst context reads", async () => {
	history = [{ ts: "2026-11-12T03:00:00.000Z", kind: "out", source: "orchestrator", text: "안녕" }];
	const v = await hub.view({ width: 390, height: 700 }, "/#chat/main");
	await waitFor(v, `typeof refreshState === "function" && S && C && ts("main").hLoaded && CV.full`);

	const raw = (await v.evaluate(`(async () => {
		let ctxCalls = 0;
		const origLoadCtx = loadContext;
		loadContext = () => { ctxCalls++; return Promise.resolve(); };
		try {
			scheduleState(150);
			const hadTimer = !!stateTimer;
			await refreshState();
			const timerCleared = hadTimer && !stateTimer;
			await refreshState();
			await refreshState();
			return JSON.stringify({ timerCleared, ctxCalls });
		} finally {
			loadContext = origLoadCtx;
		}
	})()`)) as string;
	const res = JSON.parse(raw) as { timerCleared: boolean; ctxCalls: number };

	expect(res.timerCleared).toBe(true);
	expect(res.ctxCalls).toBeLessThanOrEqual(1);
}, 30_000);
