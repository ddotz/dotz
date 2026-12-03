// A chat turn in a project changes what its page shows (owner 2026-11-05: the page only ever showed the purpose set at creation). The real answer
// path (outbound.out), the real project detail (hub/custom.ts) and the real page; the only thing not real is the stream's transport.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { customRoute } from "./custom.ts";
import { type HubEvent, onBroadcast, onEmit } from "./events.ts";
import { out } from "./outbound.ts";
import { loadProjectInfo } from "./projectinfo.ts";
import { loadProjects, saveProject } from "./projects.ts";
import { ev, fakeHub, idleState, json, run, waitFor, type View } from "./test-web.ts";

const SHOTS = process.env.PROJECT_INFO_SHOTS;
const SHOTS_TAG = process.env.PROJECT_INFO_TAG ?? "after";
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const work: Record<string, string> = { "7001": "윈도우-화면앱", "7002": "윈도우-화면앱", "7003": "고정-시험" };
const folderLanes = [{ name: "dir-lane", cwd: "/tmp-dir-proj/alpha", status: "idle", live: false, startedAt: "2026-10-21T00:00:00Z", reports: 0, lastText: "" }];
const deps = { lanes: () => folderLanes, channels: () => ({ work }), send: async () => {}, caller: "local" };
const hub = fakeHub({
	stream: "fake",
	slowTimers: true,   // the page's 20 s refresh never runs here: only the stream can change the screen
	state: idleState({ channels: { work } }),
	api: async (req, url) => {
		if (url.pathname.startsWith("/api/custom")) return customRoute(req, url, deps);
		if (url.pathname === "/api/projects" && req.method === "PUT") {
			try { return json(saveProject(await req.json()).record); } catch (e) { return json({ error: (e as Error).message }, 400); }
		}
		if (url.pathname === "/api/history") return json({ target: url.searchParams.get("target"), events: [] });
		if (url.pathname === "/api/conversations" || url.pathname === "/api/monitors") return json({ items: [] });
		if (url.pathname === "/api/notices") return json({ unread: 0, items: [] });
	},
});
onBroadcast(e => hub.push(e));
const sent: HubEvent[] = [];
onEmit(e => void (e.kind === "out" && sent.push(e)));
afterAll(() => { hub.stop(); });

const TURN = `레지스트리에 없는 키는 빼고, OCR은 PC 안에서 끝내기로 정리했어요.

<project-info>
summary: 회사 PC에서 쓸 화면 글자·표 복사 앱을 설계하는 중이에요. 코드는 아직 없어요.
decided: OCR은 AI 서버를 쓰지 않고 PC 안에서 끝낸다
next: 회사 PC에서 한국어 OCR이 깔려 있는지 확인
blocked: 사내 AI 서버 인증 방식을 형이 회사에서 확인해야 해요
result: 처리 경계를 문서로 정리했어요
file: 설계 메모 | ~/.dotz/projects/windows-screen-app/README.md
pref: 답은 결론부터 짧게
</project-info>`;

test("고정하기 in the menu pins the project and the menu then offers to unpin; its next steps are edited on the 지금 상황 page", async () => {
	const key = "ch:7003";
	saveProject({ key, title: "고정 시험" });
	const v = await hub.view({ width: 390, height: 844 });
	const opened = hub.nextStream();
	await v.navigate(`${hub.origin}/`);
	await opened;
	await waitFor(v, `typeof S !== "undefined" && S && typeof PRJ !== "undefined"`);
	await run(v, `go("project", ${JSON.stringify(key)})`);
	// A project with a work channel opens as its chat with the project beside it: the menu is the conversation's.
	await waitFor(v, `PM.D && document.querySelector(".cvmenu")`);
	const menu = async () => {
		await run(v, `closeMenu(); document.querySelector(".cvmenu").click()`);
		await waitFor(v, `document.querySelector(".menu .mi")`);
		return ev<string[]>(v, `[...document.querySelectorAll(".menu .mi")].map(m => m.textContent.trim())`);
	};
	expect(await menu()).toEqual(["고정하기", "프로젝트 수정", "프로젝트 삭제"]);
	await run(v, `document.querySelector(".menu .mi").click()`);
	await waitFor(v, `(PRJ.projects || []).some(p => p.key === ${JSON.stringify(key)} && p.pinned)`);
	expect(loadProjects()[key]?.pinned).toBe(true);
	expect((await menu())[0]).toBe("고정 풀기");
	await run(v, `closeMenu(); pmSheet("info")`);
	await waitFor(v, `document.querySelector(".pdv .pmv-next")`);
	await run(v, `document.querySelector(".pdv .pmv-next").click()`);
	await waitFor(v, `document.querySelector(".pdv .pmv-ed textarea")`);
	await run(v, `(() => { const f = document.querySelector(".pdv .pmv-ed textarea"); f.value = "테스트 돌리기\\n배포"; [...document.querySelectorAll(".pdv .pmv-acts .btn")].at(-1).click(); })()`);
	await waitFor(v, `document.querySelector(".pdv .pmv-next")?.textContent.includes("배포")`);
	expect(loadProjectInfo()[key]?.next).toEqual(["테스트 돌리기", "배포"]);
});

const shot = async (v: View, name: string) => { if (SHOTS) await Bun.write(join(SHOTS, name), await v.screenshot()); };
const text = (v: View) => ev<string>(v, `document.querySelector("#pv-panel").innerText`);

for (const [width, id] of [[390, "7001"], [1280, "7002"]] as const)
	test(`a chat turn in the project changes its page at once (${width}px)`, async () => {
		const key = `ch:${id}`;
		saveProject({ key, title: "윈도우 화면 앱", purpose: "Cracker를 참고한 윈도우용 화면 글자 복사·표 복사·번역 앱." });
		const v = await hub.view({ width, height: 844 });
		const opened = hub.nextStream();
		await v.navigate(`${hub.origin}/`);
		await opened;
		await waitFor(v, `typeof S !== "undefined" && S && typeof PRJ !== "undefined"`);
		await run(v, `if (dotzTheme.get() === "dark") dotzTheme.toggle(); go("project", ${JSON.stringify(key)})`);
		await waitFor(v, `current === "chat" && pvShown() && PM.D && document.querySelector("#pv-panel .pm-o")`);
		expect(await text(v)).not.toContain("PC 안에서 끝낸다");

		await out(key, TURN);
		await shot(v, `${SHOTS_TAG}-${width}.png`);
		// What the owner reads is the answer alone, and everything the page got came down the stream.
		expect(String(sent.find(e => e.target === key)?.text)).toBe("레지스트리에 없는 키는 빼고, OCR은 PC 안에서 끝내기로 정리했어요.");
		await waitFor(v, `document.querySelector("#pv-panel").innerText.includes("PC 안에서 끝낸다")`);
		await waitFor(v, `document.getAnimations().every(a => a.playState !== "running")`);
		await shot(v, `${SHOTS_TAG}-${width}.png`);
		const shown = await text(v);
		for (const fact of ["코드는 아직 없어요", "한국어 OCR이 깔려 있는지", "사내 AI 서버 인증 방식", "처리 경계를 문서로", "설계 메모"]) expect(shown).toContain(fact);
		expect(shown).not.toContain(".dotz");
		expect(await ev<number>(v, `document.documentElement.scrollWidth - innerWidth`)).toBeLessThanOrEqual(0);
	});

test("a folder-only project shows the ⋯ menu with 목록에서 숨기기 and hides itself via PUT /api/projects", async () => {
	const key = "dir:/tmp-dir-proj/alpha";
	const v = await hub.view({ width: 1280, height: 844 });
	const opened = hub.nextStream();
	await v.navigate(`${hub.origin}/`);
	await opened;
	await waitFor(v, `typeof S !== "undefined" && S && typeof PRJ !== "undefined"`);
	await run(v, `go("project", ${JSON.stringify(key)})`);
	await waitFor(v, `current === "project" && document.querySelector("#v-project .pmv-more")`);
	await run(v, `document.querySelector("#v-project .pmv-more").click()`);
	await waitFor(v, `document.querySelector(".menu .mi")`);
	expect(await ev<string[]>(v, `[...document.querySelectorAll(".menu .mi")].map(m => m.textContent.trim())`)).toEqual(["고정하기", "프로젝트 수정", "목록에서 숨기기"]);
	await run(v, `[...document.querySelectorAll(".menu .mi")].find(m => m.textContent.includes("숨기기")).click()`);
	await waitFor(v, `!(PRJ.projects || []).some(p => p.key === ${JSON.stringify(key)})`);
	expect(loadProjects()[key]?.hidden).toBe(true);
});
