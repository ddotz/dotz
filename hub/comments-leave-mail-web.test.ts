import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { ev, fakeHub, json, run, waitFor, type View } from "./test-web.ts";

// Leaving a comment app (30-monitoring-comments.js cmMode) for mail or another non-comment item when 30-kakao.js
// has not been loaded: #v-monitoring must drop .kk-on (and #cm must drop .chat-open) so #mon-timeline and #mon-head
// are not hidden by 17-kakao.css / 20-monitoring.css.
const NOW = Date.UTC(2026, 11, 10, 12, 0);
const MAIL_CONV = {
	target: "mail:t1",
	label: "메일 제목 A",
	ts: NOW - 60_000,
	unread: 1,
	mail: {
		key: "t1",
		subject: "메일 제목 A",
		from: "보낸사람 <sender@example.com>",
		snippet: "본문 미리보기",
		ts: NOW - 60_000,
		dir: "in",
		unread: true,
		box: "box-a",
	},
};

const hub = fakeHub({
	api: (_req, url) => {
		const p = url.pathname;
		if (p === "/api/history") return json({ target: url.searchParams.get("target"), events: [] });
		if (p === "/api/activity") return json({ items: [], more: false, history: false });
		if (p === "/api/notices") return json({ unread: 0, items: [] });
		if (p === "/api/monitors") return json({ items: [] });
		if (p === "/api/reply/queue") return json({ items: [], counts: {}, triageMin: 1, undoSec: 10 });
		if (p === "/api/conversations") return json({ items: [MAIL_CONV] });
		if (p === "/api/integrations") return json({
			items: [
				{
					key: "mail",
					app: "mail",
					label: "메일",
					icon: "mail",
					kind: "app",
					conv: ["mail:"],
					notices: [],
					state: "connected",
					unread: 1,
					needs: { drafts: 0, unread: 1, sentToday: 0, unreplied: 0 },
					boxes: [
						{ id: "box-a", name: "메일함 A", icon: "mail", mode: "default" },
						{ id: "base", name: "일반", icon: "mail", base: true },
					],
				},
				{
					key: "kakao",
					app: "kakao",
					label: "카카오톡",
					icon: "kakao",
					kind: "app",
					conv: [],
					notices: [],
					state: "connected",
					unread: 1,
					needs: { drafts: 0, unread: 1, sentToday: 0, unreplied: 1 },
				},
				{
					key: "youtube",
					app: "youtube",
					label: "유튜브",
					icon: "youtube",
					kind: "app",
					conv: [],
					notices: [],
					state: "connected",
					unread: 1,
					needs: { drafts: 0, unread: 1, sentToday: 0, unreplied: 1 },
				},
			],
			available: [],
		});
		if (p === "/api/comments/sources") return json({
			on: true,
			sources: [{ key: "youtube", kind: "youtube", label: "유튜브 댓글", watch: ["*"], autoDraft: false, autoSend: false, error: null, ranAt: NOW }],
		});
		if (p === "/api/comments/threads") return json({
			threads: [{ source: "youtube", thread: "v1", title: "게시물 A", link: "https://example.com/v1", lastAt: NOW - 120_000, lastText: "댓글 내용", lastAuthor: "작성자", unread: 1, drafts: 0, unreplied: 1 }],
		});
		if (p === "/api/comments/thread/youtube/v1") return json({
			source: { key: "youtube", kind: "youtube", label: "유튜브 댓글" },
			thread: { id: "v1", title: "게시물 A", link: "https://example.com/v1" },
			comments: [{ id: "cm:youtube:c1", parent: null, author: "작성자", text: "댓글 내용", at: NOW - 120_000, mine: false, needsReply: true }],
			read: null,
			drafts: [],
			sends: [],
		});
		if (p === "/api/comments/thread/youtube/v1/read") return json({ ok: true });
		if (p === "/api/kakao/rooms") return json({
			on: true,
			rooms: [{ chatId: "100", name: "홍길동", kind: "direct", watched: true, autoDraft: false, unread: 1, lastAt: NOW - 30_000, lastText: "안녕하세요" }],
		});
		if (p === "/api/kakao/chat/100") return json({
			room: { chatId: "100", name: "홍길동", kind: "direct", group: false, watched: true },
			messages: [{ logId: "1", authorId: "u1", sender: "홍길동", text: "안녕하세요", type: 1, sentAt: NOW - 30_000, fromMe: false, unread: 0 }],
			read: "1",
			kakaoUnread: 0,
			drafts: [],
			sends: [],
		});
		if (p === "/api/kakao/chat/100/read") return json({ ok: true });
		if (p === "/api/integrations/youtube/settings" || p === "/api/integrations/mail/settings" || p === "/api/integrations/kakao/settings") return json({ fields: [] });
		return undefined;
	},
});

afterEach(() => hub.release());
afterAll(() => hub.stop());

async function boot(width: number, height: number): Promise<View> {
	const v = await hub.view({ width, height });
	await v.navigate(`${hub.origin}/`);
	await waitFor(v, `typeof go === "function" && INTG.loaded && CV.loaded`);
	await run(v, `loadChunk("monitoring")`);
	await waitFor(v, `typeof CM !== "undefined" && CM.apps.has("youtube")`);
	await run(v, `go("monitoring")`);
	await waitFor(v, `document.querySelector('#mon-side [data-k="i:mail"]') && document.querySelector('#mon-side [data-k="i:youtube"]')`);
	return v;
}

describe("leaving a comment app without kakao loaded", () => {
	test("desktop: switching from an open comment thread to 메일 clears kk-on and chat-open so #mon-head and #mon-timeline stay visible", async () => {
		const v = await boot(1280, 860);
		expect(await ev<string>(v, `typeof kkMode`)).toBe("undefined");

		// Open comment app and open a thread inside it
		await run(v, `document.querySelector('#mon-side [data-k="i:youtube"]').click()`);
		await waitFor(v, `CM.vis && document.querySelector('#mon-side .mon-acc-body[data-acc="i:youtube"] .mon-acc-item')`);
		await run(v, `document.querySelector('#mon-side .mon-acc-body[data-acc="i:youtube"] .mon-acc-item').click()`);
		await waitFor(v, `CM.open && document.querySelector("#cm").classList.contains("chat-open")`);

		// Now click 메일 in the sidebar
		await run(v, `document.querySelector('#mon-side [data-k="i:mail"]').click()`);
		await waitFor(v, `MON.sel === "i:mail" && !MON.list && document.querySelector("#mon-tl .mr")`);

		const state = await ev<{
			kkLoaded: boolean;
			hasKkOn: boolean;
			cmChatOpen: boolean;
			headDisplay: string;
			headW: number;
			tlDisplay: string;
			tlW: number;
			mrCount: number;
		}>(v, `(() => {
			const vmon = document.querySelector("#v-monitoring");
			const cm = document.querySelector("#cm");
			const head = document.querySelector("#mon-head");
			const tl = document.querySelector("#mon-timeline");
			return {
				kkLoaded: typeof kkMode === "function",
				hasKkOn: vmon.classList.contains("kk-on"),
				cmChatOpen: cm.classList.contains("chat-open"),
				headDisplay: getComputedStyle(head).display,
				headW: Math.round(head.getBoundingClientRect().width),
				tlDisplay: getComputedStyle(tl).display,
				tlW: Math.round(tl.getBoundingClientRect().width),
				mrCount: document.querySelectorAll("#mon-tl .mr").length,
			};
		})()`);

		expect(state.kkLoaded).toBe(false);
		expect(state.hasKkOn).toBe(false);
		expect(state.cmChatOpen).toBe(false);
		expect(state.headDisplay).not.toBe("none");
		expect(state.headW).toBeGreaterThan(0);
		expect(state.tlDisplay).not.toBe("none");
		expect(state.tlW).toBeGreaterThan(0);
		expect(state.mrCount).toBe(1);
	}, 20_000);

	test("phone: returning from a comment app to the list and opening 메일 shows the mail timeline", async () => {
		const v = await boot(390, 844);
		expect(await ev<string>(v, `typeof kkMode`)).toBe("undefined");

		// Open comment app on phone, then go back to list
		await run(v, `document.querySelector('#mon-side [data-k="i:youtube"]').click()`);
		await waitFor(v, `CM.vis && MON.sel === "i:youtube" && !MON.list`);
		await run(v, `document.querySelector("#back").click()`);
		await waitFor(v, `MON.list && document.querySelector('#mon-side [data-k="i:mail"]')`);

		// Open 메일 on phone
		await run(v, `document.querySelector('#mon-side [data-k="i:mail"]').click()`);
		await waitFor(v, `MON.sel === "i:mail" && !MON.list && document.querySelector("#mon-tl .mr")`);

		const state = await ev<{ hasKkOn: boolean; tlDisplay: string; tlW: number; mrCount: number }>(v, `(() => {
			const vmon = document.querySelector("#v-monitoring");
			const tl = document.querySelector("#mon-timeline");
			return {
				hasKkOn: vmon.classList.contains("kk-on"),
				tlDisplay: getComputedStyle(tl).display,
				tlW: Math.round(tl.getBoundingClientRect().width),
				mrCount: document.querySelectorAll("#mon-tl .mr").length,
			};
		})()`);

		expect(state.hasKkOn).toBe(false);
		expect(state.tlDisplay).not.toBe("none");
		expect(state.tlW).toBeGreaterThan(0);
		expect(state.mrCount).toBe(1);
	}, 20_000);

	test("desktop: switching from an open KakaoTalk room to a comment app clears #kk.chat-open so #mon-head stays visible", async () => {
		const v = await boot(1280, 860);
		await run(v, `document.querySelector('#mon-side [data-k="i:kakao"]').click()`);
		await waitFor(v, `typeof KK !== "undefined" && KK.vis && document.querySelector('#mon-side .mon-acc-body[data-acc="i:kakao"] .mon-acc-item')`);
		await run(v, `document.querySelector('#mon-side .mon-acc-body[data-acc="i:kakao"] .mon-acc-item').click()`);
		await waitFor(v, `KK.open === "100" && document.querySelector("#kk").classList.contains("chat-open")`);

		await run(v, `document.querySelector('#mon-side [data-k="i:youtube"]').click()`);
		await waitFor(v, `MON.sel === "i:youtube" && CM.vis && !CM.open`);

		const state = await ev<{
			kkHidden: boolean;
			kkChatOpen: boolean;
			cmChatOpen: boolean;
			headDisplay: string;
			headW: number;
		}>(v, `(() => {
			const kk = document.querySelector("#kk");
			const cm = document.querySelector("#cm");
			const head = document.querySelector("#mon-head");
			return {
				kkHidden: kk.hidden,
				kkChatOpen: kk.classList.contains("chat-open"),
				cmChatOpen: cm.classList.contains("chat-open"),
				headDisplay: getComputedStyle(head).display,
				headW: Math.round(head.getBoundingClientRect().width),
			};
		})()`);

		expect(state.kkHidden).toBe(true);
		expect(state.kkChatOpen).toBe(false);
		expect(state.cmChatOpen).toBe(false);
		expect(state.headDisplay).not.toBe("none");
		expect(state.headW).toBeGreaterThan(0);
	}, 20_000);

	test("desktop: returning from an open comment thread to 모니터링 home (MON.list) clears kk-on, hides #cm, and clears chat-open", async () => {
		const v = await boot(1280, 860);
		await run(v, `document.querySelector('#mon-side [data-k="i:youtube"]').click()`);
		await waitFor(v, `CM.vis && document.querySelector('#mon-side .mon-acc-body[data-acc="i:youtube"] .mon-acc-item')`);
		await run(v, `document.querySelector('#mon-side .mon-acc-body[data-acc="i:youtube"] .mon-acc-item').click()`);
		await waitFor(v, `CM.open && document.querySelector("#cm").classList.contains("chat-open")`);

		await run(v, `location.hash = "#monitoring"`);
		await waitFor(v, `MON.list && document.querySelector("#v-monitoring").classList.contains("mon-home")`);

		const state = await ev<{
			hasKkOn: boolean;
			cmHidden: boolean;
			cmChatOpen: boolean;
			tlDisplay: string;
		}>(v, `(() => {
			const vmon = document.querySelector("#v-monitoring");
			const cm = document.querySelector("#cm");
			const tl = document.querySelector("#mon-timeline");
			return {
				hasKkOn: vmon.classList.contains("kk-on"),
				cmHidden: cm.hidden,
				cmChatOpen: cm.classList.contains("chat-open"),
				tlDisplay: getComputedStyle(tl).display,
			};
		})()`);

		expect(state.hasKkOn).toBe(false);
		expect(state.cmHidden).toBe(true);
		expect(state.cmChatOpen).toBe(false);
		expect(state.tlDisplay).not.toBe("none");
	}, 20_000);
});
