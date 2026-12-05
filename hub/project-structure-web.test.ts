// Per-project 구성 · 스킬 button (web/js/19-project-main.js) and 4-block structure sheet (web/js/19-project-structure.js).
// Headless Bun.WebView tests at 390px and 1280px.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { ev, fakeHub, json, run, waitFor, type View } from "./test-web.ts";

type SkillSpec = string | { pack: string; only?: string[]; disabled?: string[] };

const AT = "2026-12-05T09:00:00.000Z";
const PACKS = [
	{
		name: "writing-kit",
		dir: "~/.dotz/skill-packs/writing-kit",
		skills: [
			{ name: "meeting-notes", description: "회의 메모를 결정과 할 일로 정리해요." },
			{ name: "daily-brief", description: "일정과 메일을 아침 브리핑으로 묶어요." },
			{ name: "tone-polish", description: "말투를 자연스럽게 다듬어요." },
		],
		rules: ["style.md"],
		agents: [],
	},
];

let globalActive: SkillSpec[] = [{ pack: "writing-kit", only: ["meeting-notes", "daily-brief"] }];
let projectOverride: SkillSpec[] | null = null;
let projectEffortOverridden = true;
let projectHasInstructions = true;
let putLog: Array<Record<string, unknown>> = [];
let fileRequests: Array<{ key: string; file: string }> = [];

const specName = (s: SkillSpec) => (typeof s === "string" ? s.trim() : s.pack.trim());

function skillPacksView() {
	const byName = new Map(globalActive.map(s => [specName(s), typeof s === "string" ? { pack: s.trim() } : s]));
	return {
		dotzCore: { installed: true, commit: "abc1234" },
		active: globalActive,
		packs: PACKS.map(p => {
			const sp = byName.get(p.name);
			const enabled = Boolean(sp);
			const only = sp && "only" in sp && Array.isArray(sp.only) ? new Set(sp.only) : null;
			const disabled = sp && "disabled" in sp && Array.isArray(sp.disabled) ? new Set(sp.disabled) : null;
			const skills = p.skills.map(s => ({
				...s,
				enabled: enabled && (!only || only.has(s.name)) && (!disabled || !disabled.has(s.name)),
			}));
			return { ...p, enabled, activeSkills: skills.filter(s => s.enabled).map(s => s.name), skills };
		}),
	};
}

function structureView(key: string) {
	const specs = projectOverride !== null ? projectOverride : globalActive;
	const byName = new Map(PACKS.map(p => [p.name, p]));
	const effectivePacks = specs.map(spec => {
		const name = specName(spec);
		const pack = byName.get(name);
		const obj = typeof spec === "object" ? spec : null;
		const only = obj && Array.isArray(obj.only) ? new Set(obj.only) : null;
		const disabled = obj && Array.isArray(obj.disabled) ? new Set(obj.disabled) : null;
		const all = pack ? pack.skills.map(s => s.name) : [];
		const activeSkills = all.filter(n => (!only || only.has(n)) && (!disabled || !disabled.has(n)));
		return {
			name,
			activeSkills,
			totalSkills: all.length,
			...(only ? { only: [...only] } : {}),
			...(disabled ? { disabled: [...disabled] } : {}),
		};
	});
	return {
		key,
		recordKey: key,
		title: key === "dir:/tmp/alpha" ? "알파 폴더" : "문서 자동화",
		cwd: "/tmp/alpha",
		isCoding: true,
		dotzCore: { installed: true, commit: "abc1234" },
		runtime: { effective: "omo", global: "omo", overridden: false },
		model: { effective: "anthropic/claude-sonnet-4", global: "anthropic/claude-sonnet-4", overridden: false },
		effort: {
			effective: projectEffortOverridden ? "high" : "medium",
			global: "medium",
			overridden: projectEffortOverridden,
		},
		skills: {
			inherited: projectOverride === null,
			override: projectOverride,
			effectivePacks,
			repoSkills: [{ name: "repo-linter", description: "프로젝트 전용 린트를 돌려요.", source: ".dotz/skills" }],
		},
		instructions: projectHasInstructions
			? [
				{ file: "AGENTS.md", label: "AGENTS.md", bytes: 420, modified: AT, heading: "핵심 규칙" },
				{ file: "CLAUDE.md", label: "CLAUDE.md", bytes: 180, modified: AT },
			]
			: [],
		denyRules: projectHasInstructions ? [{ pattern: "rm -rf /", reason: "루트 강제 삭제 막기", file: "AGENTS.md" }] : [],
		automation: {
			purpose: "공문 양식을 자동으로 채우는 프로젝트예요.",
			watches: [{ id: "w1", name: "양식 변경 확인", every_minutes: 60, on: "change", paused: false }],
			schedules: [{ id: "s1", name: "아침 점검", text: "ch:9001 매일 점검", at: AT, every_minutes: 1440, paused: false }],
		},
		chatTarget: key.startsWith("ch:") ? key : "main",
	};
}

const folderProject = {
	key: "dir:/tmp/alpha",
	recordKey: "dir:/tmp/alpha",
	name: "알파 폴더",
	pinned: false,
	record: { title: "알파 폴더", purpose: "폴더 프로젝트예요.", updated: AT },
	lanes: [],
};
const chatProject = {
	key: "ch:9001",
	recordKey: "ch:9001",
	channel: { id: "9001", name: "문서 자동화" },
	name: "문서 자동화",
	pinned: false,
	record: { title: "문서 자동화", purpose: "공문 양식을 자동으로 채우는 프로젝트예요.", updated: AT },
	lanes: [],
};
const builtinProject = {
	key: "builtin:custom",
	name: "커스텀",
	builtin: true,
	pinned: true,
	lanes: [],
};

const hub = fakeHub({
	async api(req, url) {
		const p = url.pathname;
		if (p === "/api/state") {
			return json({
				name: "dotz",
				orchestrator: { status: "idle" },
				lanes: [],
				terminals: {},
				channels: { work: { "9001": "문서 자동화" }, homes: {}, lanes: {}, threads: {} },
				discord: {},
				notices_unread: 0,
			});
		}
		if (p === "/api/custom") {
			return json({ dir: "~/.dotz/custom", cards: [], projects: [builtinProject, folderProject, chatProject], routines: [], links: [] });
		}
		if (p === "/api/custom/project") {
			const key = url.searchParams.get("key") || "";
			const found = [folderProject, chatProject].find(x => x.key === key);
			return found
				? json({ key, record: found.record, monitors: [], routines: [], schedules: [], lanes: [], work: [], results: [], summary: { lanes: 0, running: 0, waiting: 0, lastActivity: AT } })
				: json({ error: "not found" }, 404);
		}
		if (p === "/api/skill-packs") return json(skillPacksView());
		if (p === "/api/project-structure") {
			const key = url.searchParams.get("key") || "";
			return json(structureView(key));
		}
		if (p === "/api/project-structure/file") {
			const key = url.searchParams.get("key") || "";
			const file = url.searchParams.get("file") || "";
			fileRequests.push({ key, file });
			return json({ file, content: "# 핵심 규칙\n\n- 테스트를 먼저 돌려요.\n- 모든 변경은 짧게 요약해요.", truncated: false });
		}
		if (p === "/api/projects" && req.method === "PUT") {
			const body = (await req.json()) as Record<string, unknown>;
			putLog.push(body);
			if ("skill_packs" in body) {
				projectOverride = body.skill_packs === null ? null : (body.skill_packs as SkillSpec[]);
			}
			return json({ ok: true });
		}
		if (p === "/api/history") return json({ target: url.searchParams.get("target") || "main", events: [] });
		if (p === "/api/conversations" || p === "/api/monitors") return json({ items: [] });
		if (p === "/api/notices") return json({ unread: 0, items: [] });
		if (p === "/api/todo" || p === "/api/activity") return json({ items: [] });
		return undefined;
	},
});

afterEach(() => {
	hub.release();
	globalActive = [{ pack: "writing-kit", only: ["meeting-notes", "daily-brief"] }];
	projectOverride = null;
	projectEffortOverridden = true;
	projectHasInstructions = true;
	putLog = [];
	fileRequests = [];
});
afterAll(() => hub.stop());

const open = async (width: number): Promise<View> => {
	const v = await hub.view({ width, height: width < 600 ? 844 : 900 }, "/#home");
	await waitFor(v, `typeof S !== "undefined" && S && typeof go === "function"`);
	return v;
};

for (const width of [390, 1280]) {
	describe(`project structure sheet (${width}px)`, () => {
		test("button renders on normal projects (#v-project & #pv-panel), hidden on builtin and relay", async () => {
			const v = await open(width);

			// Normal folder project (#v-project)
			await run(v, `go("project", "dir:/tmp/alpha")`);
			await waitFor(v, `current === "project" && !!document.querySelector('#v-project [data-k="structure"]')`);
			expect(await ev<string>(v, `document.querySelector('#v-project [data-k="structure"] .hd').textContent`)).toBe("구성 · 스킬");

			// Normal chat project (#pv-panel)
			await run(v, `go("project", "ch:9001")`);
			await waitFor(v, `current === "chat" && pvShown() && !!document.querySelector('#pv-panel [data-k="structure"]')`);
			expect(await ev<string>(v, `document.querySelector('#pv-panel [data-k="structure"] .hd').textContent`)).toBe("구성 · 스킬");

			// Hidden on builtin & relay
			const visibility = await ev<{ builtin: boolean; relay: boolean }>(v, `({
				builtin: !!pmStructureEntry({ key: "builtin:custom", name: "커스텀", builtin: true, lanes: [] }),
				relay: !!pmStructureEntry({ key: "relay:pc2:ch:1", name: "원격", relay: { pc: "pc2", supported: true, at: "${AT}" }, lanes: [] }),
			})`);
			expect(visibility).toEqual({ builtin: false, relay: false });
		}, 20_000);

		test("4-block sheet, per-project skill override toggle & compact PUT, and instruction preview via fsOpen", async () => {
			const v = await open(width);
			await run(v, `go("project", "ch:9001")`);
			await waitFor(v, `current === "chat" && pvShown() && !!document.querySelector('#pv-panel [data-k="structure"]')`);

			// Open structure sheet
			await run(v, `document.querySelector('#pv-panel [data-k="structure"]').click()`);
			await waitFor(v, `!!document.querySelector('.fs-card.pdv [data-pms-root]')`);

			const initial = await ev<{
				blocks: string[];
				execText: string;
				skillsText: string;
				instText: string;
				autoText: string;
				modeGlobal: string;
				hasGlobalLink: boolean;
				overflow: boolean;
			}>(v, `(() => {
				const r = document.querySelector('.fs-card.pdv [data-pms-root]');
				return {
					blocks: [...r.querySelectorAll('[data-pms-block]')].map(n => n.dataset.pmsBlock),
					execText: r.querySelector('[data-pms-block="exec"]').textContent,
					skillsText: r.querySelector('[data-pms-block="skills"]').textContent,
					instText: r.querySelector('[data-pms-block="instructions"]').textContent,
					autoText: r.querySelector('[data-pms-block="automation"]').textContent,
					modeGlobal: r.querySelector('[data-pms-mode="global"]').getAttribute("aria-pressed"),
					hasGlobalLink: !!r.querySelector('[data-pms-global-skills]'),
					overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
				};
			})()`);

			expect(initial.blocks).toEqual(["exec", "skills", "instructions", "automation"]);
			expect(initial.execText).toContain("기본 안전 검증");
			expect(initial.execText).toContain("켜짐");
			expect(initial.execText).toContain("이 프로젝트에만 적용");
			expect(initial.skillsText).toContain("writing-kit");
			expect(initial.skillsText).toContain("이 프로젝트 폴더에 포함된 스킬");
			expect(initial.skillsText).toContain("repo-linter");
			expect(initial.instText).toContain("작업 지침");
			expect(initial.instText).toContain("AGENTS.md");
			expect(initial.instText).toContain("Claude 지침");
			expect(initial.instText).toContain("자동으로 막는 명령 1개");
			expect(initial.autoText).toContain("공문 양식을 자동으로 채우는 프로젝트예요.");
			expect(initial.autoText).toContain("양식 변경 확인");
			expect(initial.autoText).toContain("아침 점검");
			expect(initial.modeGlobal).toBe("true");
			expect(initial.hasGlobalLink).toBe(true);
			expect(initial.overflow).toBe(false);

			// Switch from 전역 설정 따르기 -> 이 프로젝트만 따로 고르기
			await run(v, `document.querySelector('[data-pms-mode="custom"]').click()`);
			await waitFor(v, `document.querySelector('[data-pms-mode="custom"]')?.getAttribute("aria-pressed") === "true" && !!document.querySelector('[data-pms-skill-sw="tone-polish"]')`);
			expect(putLog.at(-1)).toEqual({
				key: "ch:9001",
				skill_packs: [{ pack: "writing-kit", only: ["meeting-notes", "daily-brief"] }],
			});

			// Toggle ON 3rd skill (tone-polish) -> all 3/3 active -> compact string "writing-kit"
			await run(v, `document.querySelector('[data-pms-skill-sw="tone-polish"]').click()`);
			await waitFor(v, `document.querySelector('[data-pms-skill-sw="tone-polish"]')?.getAttribute("aria-checked") === "true"`);
			expect(putLog.at(-1)).toEqual({ key: "ch:9001", skill_packs: ["writing-kit"] });

			// Toggle OFF daily-brief -> 2/3 active -> compact { pack, disabled: ["daily-brief"] }
			await run(v, `document.querySelector('[data-pms-skill-sw="daily-brief"]').click()`);
			await waitFor(v, `document.querySelector('[data-pms-skill-sw="daily-brief"]')?.getAttribute("aria-checked") === "false"`);
			expect(putLog.at(-1)).toEqual({ key: "ch:9001", skill_packs: [{ pack: "writing-kit", disabled: ["daily-brief"] }] });

			// Switch back to 전역 설정 따르기 -> sends skill_packs: null
			await run(v, `document.querySelector('[data-pms-mode="global"]').click()`);
			await waitFor(v, `document.querySelector('[data-pms-mode="global"]')?.getAttribute("aria-pressed") === "true" && !document.querySelector('[data-pms-skill-sw]')`);
			expect(putLog.at(-1)).toEqual({ key: "ch:9001", skill_packs: null });

			// Click instruction file -> fetches /api/project-structure/file and displays in fsOpen
			await run(v, `document.querySelector('[data-pms-inst="AGENTS.md"]').click()`);
			await waitFor(v, `!!document.querySelector('.fs-card.mid .pms-pre')`);
			expect(fileRequests.at(-1)).toEqual({ key: "ch:9001", file: "AGENTS.md" });
			const prevText = await ev<string>(v, `document.querySelector('.fs-card.mid').textContent`);
			expect(prevText).toContain("작업 지침");
			expect(prevText).toContain("테스트를 먼저 돌려요.");
			expect(prevText).toContain("이 지침 다듬기");

			// Click 이 지침 다듬기 -> closes sheets and drafts into data.chatTarget (ch:9001)
			await run(v, `document.querySelector('[data-pms-refine="AGENTS.md"]').click()`);
			await waitFor(v, `!document.querySelector('.fs-card') && ta.value.includes("AGENTS.md")`);
			expect(await ev<string>(v, `target`)).toBe("ch:9001");
		}, 25_000);

		test("empty instruction state renders friendly hint and create button", async () => {
			projectHasInstructions = false;
			projectEffortOverridden = false;
			const v = await open(width);
			await run(v, `go("project", "dir:/tmp/alpha")`);
			await waitFor(v, `current === "project" && !!document.querySelector('#v-project [data-k="structure"]')`);
			await run(v, `document.querySelector('#v-project [data-k="structure"]').click()`);
			await waitFor(v, `!!document.querySelector('.fs-card.pdv [data-pms-create-inst]')`);

			const state = await ev<{ exec: string; inst: string; hasCustomTag: boolean }>(v, `({
				exec: document.querySelector('[data-pms-block="exec"]').textContent,
				inst: document.querySelector('[data-pms-block="instructions"]').textContent,
				hasCustomTag: !!document.querySelector('[data-pms-exec] .tag.pri'),
			})`);
			expect(state.exec).toContain("전역 기본 설정 그대로 사용 중");
			expect(state.hasCustomTag).toBe(false);
			expect(state.inst).toContain("아직 따로 적어 둔 프로젝트 지침이 없어요.");
			expect(state.inst).toContain("지침 만들기 요청");
		}, 20_000);
	});
}
