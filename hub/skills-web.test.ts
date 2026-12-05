// 설정 > 스킬 팩 (web/js/25-settings-skills.js) + simplified 기능 보기 (29-harness-features.js) + slim project cards (28-harness-project.js)
// Headless Bun.WebView tests at 390px and 1280px.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { ev, fakeHub, json, run, waitFor, type View } from "./test-web.ts";

type SkillSpec = string | { pack: string; only?: string[]; disabled?: string[] };
type PackSeed = {
	name: string;
	dir: string;
	skills: Array<{ name: string; description: string }>;
	rules: string[];
	agents: string[];
	source?: Record<string, unknown>;
	adaptNotes?: string;
};

let activeSpecs: SkillSpec[] = [];
let installedPacks: PackSeed[] = [];
let putLog: Array<{ active: SkillSpec[] }> = [];
let deleteLog: string[] = [];

const specName = (s: SkillSpec) => (typeof s === "string" ? s.trim() : s.pack.trim());
function buildView() {
	const byName = new Map(activeSpecs.map(s => [specName(s), typeof s === "string" ? { pack: s.trim() } : s]));
	return {
		dotzCore: { installed: true, commit: "c0ffee1" },
		active: activeSpecs,
		packs: installedPacks.map(p => {
			const sp = byName.get(p.name);
			const enabled = Boolean(sp);
			const only = sp && "only" in sp && Array.isArray(sp.only) ? new Set(sp.only) : null;
			const disabled = sp && "disabled" in sp && Array.isArray(sp.disabled) ? new Set(sp.disabled) : null;
			const skills = p.skills.map(s => ({
				...s,
				enabled: enabled && (!only || only.has(s.name)) && (!disabled || !disabled.has(s.name)),
			}));
			return {
				...p,
				enabled,
				activeSkills: skills.filter(s => s.enabled).map(s => s.name),
				skills,
			};
		}),
	};
}

const pstackSeed = (): PackSeed => ({
	name: "pstack",
	dir: "~/.dotz/skill-packs/pstack",
	skills: [
		{ name: "s1", description: "First skill description" },
		{ name: "s2", description: "Second skill description" },
		{ name: "s3", description: "Third skill description" },
		{ name: "s4", description: "Fourth skill description" },
	],
	rules: ["base.md"],
	agents: [],
	source: { repo: "example/pstack", license: "MIT" },
	adaptNotes: "# Custom notes\n\n- Keep answers short.",
});

const harnessFixture = {
	name: "dotz",
	origin_view: false,
	data_dir: "~/.dotz",
	nodes: [
		{ id: "gateway", kind: "gateway", group: "flow", label: "게이트웨이", status: "ok", summary: "정상", desc: "", facts: [], settings: [] },
		{ id: "orchestrator", kind: "orchestrator", group: "flow", label: "어시스턴트", status: "ok", summary: "정상", desc: "", facts: [], settings: [] },
	],
	edges: [{ from: "gateway", to: "orchestrator", label: "전달" }],
	projects: [
		{
			id: "p-custom",
			name: "커스텀 프로젝트",
			status: "idle",
			status_text: "대기",
			overrides: 1,
			cwd: "~/projects/custom",
			channels: [{ kind: "work", kind_text: "작업 채널", name: "custom" }],
			fields: {
				model: { value: "claude-opus-4-8", global: "claude-opus-4-8", source: "global" },
				effort: { value: "xhigh", global: "high", source: "project" },
				worker_model: { value: "claude-sonnet-5-5", global: "claude-sonnet-5-5", source: "global" },
				worker_effort: { value: "medium", global: "medium", source: "global" },
				runtime: { value: "omo", global: "omo", source: "global" },
				fallback: { value: [], global: [], source: "global" },
				worker_fallback: { value: [], global: [], source: "global" },
			},
			files: [],
			features: [],
			deny: [],
			setup: null,
			map: { nodes: [], edges: [] },
		},
		{
			id: "p-default",
			name: "기본 프로젝트",
			status: "idle",
			status_text: "대기",
			overrides: 0,
			cwd: "~/projects/default",
			channels: [{ kind: "home", kind_text: "홈 채널", name: "default" }],
			fields: {
				model: { value: "claude-opus-4-8", global: "claude-opus-4-8", source: "global" },
				effort: { value: "high", global: "high", source: "global" },
				worker_model: { value: "claude-sonnet-5-5", global: "claude-sonnet-5-5", source: "global" },
				worker_effort: { value: "medium", global: "medium", source: "global" },
				runtime: { value: "omo", global: "omo", source: "global" },
				fallback: { value: [], global: [], source: "global" },
				worker_fallback: { value: [], global: [], source: "global" },
			},
			files: [],
			features: [],
			deny: [],
			setup: null,
			map: { nodes: [], edges: [] },
		},
	],
};

const featuresFixture = {
	harness: { id: "omo", name: "OmO", dirs: [] },
	forms: ["차단 명령", "글 지시", "스킬", "예약", "게이트웨이 기능"],
	triggers: ["도구 실행 직전", "항상(프롬프트)", "정해진 시각"],
	features: [
		{ id: "f-deny", form: "차단 명령", name: "위험 삭제 막기", what: "rm -rf를 막아요", trigger: "도구 실행 직전", stage: "orchestrator", strength: "enforced", source: { label: "RULES.md:3" }, enabled: true, toggleable: false },
		{ id: "f-skill", form: "스킬", name: "pstack:s1", what: "패키지 스킬이에요", trigger: "항상(프롬프트)", stage: "orchestrator", strength: "advisory", source: { label: "~/.dotz/skill-packs/pstack/skills/s1/SKILL.md" }, enabled: true, toggleable: false, pack: "pstack" },
		{ id: "f-sched", form: "예약", name: "아침 브리핑", what: "매일 9시 실행", trigger: "정해진 시각", stage: "gateway", strength: "advisory", source: { label: "schedules.json" }, enabled: true, toggleable: false },
		{ id: "f-gw", form: "게이트웨이 기능", name: "자동 재연결", what: "연결이 끊기면 다시 붙여요", trigger: "항상(프롬프트)", stage: "gateway", strength: "enforced", source: { label: "hub/main.ts" }, enabled: true, toggleable: false },
	],
};

const hub = fakeHub({
	async api(req, url) {
		const p = url.pathname;
		if (p === "/api/notices") return json({ items: [], unread: 0 });
		if (p === "/api/skill-packs") {
			if (req.method === "GET") return json(buildView());
			if (req.method === "PUT") {
				const b = (await req.json()) as { active: SkillSpec[] };
				putLog.push(b);
				activeSpecs = b.active;
				return json(buildView());
			}
		}
		const del = /^\/api\/skill-packs\/([^/]+)$/.exec(p);
		if (del && req.method === "DELETE") {
			const name = decodeURIComponent(del[1]!);
			deleteLog.push(name);
			installedPacks = installedPacks.filter(x => x.name !== name);
			activeSpecs = activeSpecs.filter(s => specName(s) !== name);
			return json(buildView());
		}
		if (p === "/api/harness") return json(harnessFixture);
		if (p === "/api/features") return json(featuresFixture);
		return undefined;
	},
});

afterEach(() => {
	hub.release();
	activeSpecs = [];
	installedPacks = [];
	putLog = [];
	deleteLog = [];
});
afterAll(() => hub.stop());

const open = async (width: number): Promise<View> => {
	const v = await hub.view({ width, height: width < 600 ? 844 : 900 }, "/#home");
	await waitFor(v, `typeof S !== "undefined" && S && typeof go === "function"`);
	return v;
};

for (const width of [390, 1280]) {
	describe(`screen-skills (${width}px)`, () => {
		test("empty state renders built-in safety status row and chat hint with no horizontal overflow", async () => {
			installedPacks = [];
			activeSpecs = [];
			const v = await open(width);
			await run(v, `go("skills")`);
			await waitFor(v, `current === "skills" && !!document.querySelector("#skills [data-skp-core]") && !!document.querySelector("#skills .card.empty")`);

			const state = await ev<{ core: string; empty: string; overflow: boolean; hasCoreSwitch: boolean }>(v, `({
				core: document.querySelector("#skills [data-skp-core]").textContent,
				empty: document.querySelector("#skills .card.empty").textContent,
				overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
				hasCoreSwitch: !!document.querySelector("#skills [data-skp-core] .hs-sw"),
			})`);
			expect(state.core).toContain("기본 안전 검증");
			expect(state.core).toContain("켜짐");
			expect(state.hasCoreSwitch).toBe(false);
			expect(state.empty).toContain("채팅으로");
			expect(state.overflow).toBe(false);
		}, 20_000);

		test("pack ON/OFF, individual skill spec transitions (only/disabled/string), adaptNotes fsOpen, and delete with confirm", async () => {
			installedPacks = [pstackSeed()];
			activeSpecs = [];
			const v = await open(width);
			await run(v, `go("skills")`);
			await waitFor(v, `current === "skills" && !!document.querySelector('#skills [data-pack="pstack"]')`);

			// Pack initially OFF -> toggle ON -> compact string "pstack"
			expect(await ev<string>(v, `document.querySelector('#skills [data-pack-sw="pstack"]').getAttribute("aria-checked")`)).toBe("false");
			await run(v, `document.querySelector('#skills [data-pack-sw="pstack"]').click()`);
			await waitFor(v, `document.querySelector('#skills [data-pack-sw="pstack"]')?.getAttribute("aria-checked") === "true"`);
			expect(putLog.at(-1)).toEqual({ active: ["pstack"] });
			expect(await ev<string>(v, `document.querySelector('#skills [data-pack="pstack"] .sup').textContent`)).toContain("전체 4개 사용 중");

			// Toggle OFF -> removed from active
			await run(v, `document.querySelector('#skills [data-pack-sw="pstack"]').click()`);
			await waitFor(v, `document.querySelector('#skills [data-pack-sw="pstack"]')?.getAttribute("aria-checked") === "false"`);
			expect(putLog.at(-1)).toEqual({ active: [] });

			// Click row to open detail view
			await run(v, `document.querySelector('#skills [data-pack="pstack"]').click()`);
			await waitFor(v, `!!document.querySelector('#skills [data-skp-detail="pstack"]')`);
			expect(await ev<string>(v, `location.hash`)).toBe("#skills/pstack");
			expect(await ev<string>(v, `document.querySelector('#skills [data-skp-detail="pstack"]').textContent`)).toContain("example/pstack");

			// Individual skill toggles: 1/4 -> only, 2/4 -> only, 3/4 -> disabled, 4/4 -> string
			await run(v, `document.querySelector('#skills [data-skill-sw="s1"]').click()`);
			await waitFor(v, `document.querySelector('#skills [data-skill-sw="s1"]')?.getAttribute("aria-checked") === "true"`);
			expect(putLog.at(-1)).toEqual({ active: [{ pack: "pstack", only: ["s1"] }] });

			await run(v, `document.querySelector('#skills [data-skill-sw="s2"]').click()`);
			await waitFor(v, `document.querySelector('#skills [data-skill-sw="s2"]')?.getAttribute("aria-checked") === "true"`);
			expect(putLog.at(-1)).toEqual({ active: [{ pack: "pstack", only: ["s1", "s2"] }] });

			await run(v, `document.querySelector('#skills [data-skill-sw="s3"]').click()`);
			await waitFor(v, `document.querySelector('#skills [data-skill-sw="s3"]')?.getAttribute("aria-checked") === "true"`);
			expect(putLog.at(-1)).toEqual({ active: [{ pack: "pstack", disabled: ["s4"] }] });

			await run(v, `document.querySelector('#skills [data-skill-sw="s4"]').click()`);
			await waitFor(v, `document.querySelector('#skills [data-skill-sw="s4"]')?.getAttribute("aria-checked") === "true"`);
			expect(putLog.at(-1)).toEqual({ active: ["pstack"] });

			// adaptNotes preview via fsOpen
			await run(v, `document.querySelector('#skills [data-skp-notes]').click()`);
			await waitFor(v, `!!document.querySelector(".fs-card")`);
			const notesText = await ev<string>(v, `document.querySelector(".fs-card").textContent`);
			expect(notesText).toContain("맞춤 조정 메모");
			expect(notesText).toContain("Keep answers short.");
			await run(v, `document.querySelector(".fs-card .fs-x").click()`);
			await waitFor(v, `!document.querySelector(".fs-card")`);

			// Delete pack with confirmation + motionGone
			await run(v, `window.__gone = 0; document.addEventListener("motion-gone", () => { window.__gone++; }, { once: true }); document.querySelector('#skills [data-skp-del]').click()`);
			await waitFor(v, `!!document.querySelector("dialog[open]:not([data-leaving])")`);
			await run(v, `[...document.querySelectorAll("dialog[open]:not([data-leaving]) button")].find(b => b.textContent.trim() === TX("common.delete")).click()`);
			await waitFor(v, `!!document.querySelector("#skills .card.empty") && window.__gone >= 1`);
			expect(deleteLog).toEqual(["pstack"]);
			expect(await ev<string>(v, `location.hash`)).toBe("#skills");
		}, 25_000);

		test("deep-link go('skills', 'pstack'), simplified 기능 보기, pack jump, and slim project cards", async () => {
			installedPacks = [pstackSeed()];
			activeSpecs = ["pstack"];
			const v = await open(width);

			// Deep-link directly to pack detail
			await run(v, `go("skills", "pstack")`);
			await waitFor(v, `current === "skills" && !!document.querySelector('#skills [data-skp-detail="pstack"]')`);
			expect(await ev<string>(v, `location.hash`)).toBe("#skills/pstack");
			await run(v, `document.querySelector('#skills [data-skp-back]').click()`);
			await waitFor(v, `!!document.querySelector('#skills [data-pack="pstack"]')`);

			// Open harness: verify simplified 기능 보기 + slim project cards
			await run(v, `go("harness")`);
			await waitFor(v, `current === "harness" && !!document.querySelector("#v-harness .fc-bar")`);
			const hInfo = await ev<{
				selects: number;
				segBtns: string[];
				groups: string[];
				hasMore: boolean;
				customFields: number;
				defaultFields: number;
				defaultText: string;
			}>(v, `(() => {
				const cards = [...document.querySelectorAll("#v-harness .pj-card")];
				return {
					selects: document.querySelectorAll("#v-harness .fc-bar .sel").length,
					segBtns: [...document.querySelectorAll("#v-harness .fc-bar .seg button")].map(b => b.textContent),
					groups: [...document.querySelectorAll("#v-harness .fc-gh")].map(g => g.dataset.fcGrp),
					hasMore: !!document.querySelector('#v-harness [data-fc-more="show"]'),
					customFields: cards[0].querySelectorAll(".pj-f").length,
					defaultFields: cards[1].querySelectorAll(".pj-f").length,
					defaultText: cards[1].querySelector(".pj-fs").textContent,
				};
			})()`);
			expect(hInfo.selects).toBe(0);
			expect(hInfo.segBtns).toEqual(["전체", "자동으로 지킴", "참고 지침"]);
			expect(hInfo.groups).toEqual(["rules", "skills", "auto"]);
			expect(hInfo.hasMore).toBe(true);
			expect(hInfo.customFields).toBe(1);
			expect(hInfo.defaultFields).toBe(0);
			expect(hInfo.defaultText).toContain("전역 기본 설정 그대로 사용 중");

			// Reveal built-in/other group via quiet toggle
			await run(v, `document.querySelector('#v-harness [data-fc-more="show"]').click()`);
			await waitFor(v, `!!document.querySelector('#v-harness [data-fc-grp="__other"]')`);

			// Clicking a skill card with f.pack jumps directly to go("skills", "pstack")
			await run(v, `[...document.querySelectorAll("#v-harness .fc-card")].find(c => c.textContent.includes("pstack:s1")).click()`);
			await waitFor(v, `current === "skills" && !!document.querySelector('#skills [data-skp-detail="pstack"]')`);
			expect(await ev<string>(v, `location.hash`)).toBe("#skills/pstack");
		}, 25_000);
	});
}
