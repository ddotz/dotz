import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recallContract } from "./recall-contract.ts";

// What a session re-reads after a compaction (extension/index.ts recall()): the whole contract, or, where the runtime keeps identity and MODE in its system
// prompt (caps.modeInSystem, DOTZ_MODE_IN_SYSTEM), the rest of it. The parts are measured whole either way (hub/prompt-health.ts).
const root = mkdtempSync(join(tmpdir(), "dotz-recall-contract-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// One install: a data dir with a marker per part and a package dir with a MODE file per shipped language.
function install(name: string, language: string): { data: string; pkg: string } {
	const data = join(root, name, "data");
	const pkg = join(root, name, "pkg");
	mkdirSync(join(data, "identity"), { recursive: true });
	mkdirSync(pkg, { recursive: true });
	writeFileSync(join(data, "config.json"), JSON.stringify({ identity: { language } }));
	writeFileSync(join(data, "identity", "IDENTITY.md"), "identity marker 7f3a");
	writeFileSync(join(data, "RULES.md"), "rule marker 41c9");
	writeFileSync(join(data, "LESSONS.md"), "lesson marker 88d2");
	writeFileSync(join(data, "channel-setups.json"), JSON.stringify([{ name: "ops", channel: "1", purpose: "setup marker 2b6d" }]));
	writeFileSync(join(data, "state.json"), JSON.stringify({ open_tasks: [{ id: "t1", what: "state marker 5e10" }] }));
	writeFileSync(join(pkg, "MODE.md"), "# Mode\n\n## Inputs\nmode marker en\n");
	writeFileSync(join(pkg, "MODE.ko.md"), "# 모드\n\n## 입력\nmode marker ko\n");
	return { data, pkg };
}

const KEPT = ["rule marker 41c9", "lesson marker 88d2", "setup marker 2b6d", "state marker 5e10"];

test("English: the flag leaves identity and MODE out of the re-read, keeps the rest and says where the two are", () => {
	const { data, pkg } = install("en", "en");
	const whole = recallContract(data, pkg);
	expect(whole.text.startsWith("[dotz] Contract re-read after compaction:\n\nIdentity:\nidentity marker 7f3a\n\n# Mode")).toBe(true);
	for (const part of ["mode marker en", "Owner rules:\nrule marker 41c9", "Lessons:\nlesson marker 88d2", "Current state.json:\nopen_tasks:\n- t1: state marker 5e10"]) expect(whole.text).toContain(part);

	const rest = recallContract(data, pkg, { modeInSystem: true });
	for (const gone of ["identity marker 7f3a", "mode marker en", "Identity:", "# Mode"]) expect(rest.text).not.toContain(gone);
	for (const kept of KEPT) expect(rest.text).toContain(kept);
	expect(rest.text.startsWith("[dotz] Contract re-read after compaction (your identity and the contract are in your system prompt):\n\nOwner rules:\nrule marker 41c9")).toBe(true);
	expect(rest.text.length).toBeLessThan(whole.text.length);
	expect(rest.parts).toEqual(whole.parts); // what prompt-health measures does not move with the layout
});

test("Korean: the same, in the Korean text", () => {
	const { data, pkg } = install("ko", "ko");
	const whole = recallContract(data, pkg);
	expect(whole.text.startsWith("[dotz] 컨텍스트 압축 뒤 계약을 다시 읽어요:\n\n정체성:\nidentity marker 7f3a\n\n# 모드")).toBe(true);

	const rest = recallContract(data, pkg, { modeInSystem: true });
	for (const gone of ["identity marker 7f3a", "mode marker ko", "정체성:", "# 모드"]) expect(rest.text).not.toContain(gone);
	for (const kept of KEPT) expect(rest.text).toContain(kept);
	expect(rest.text.startsWith("[dotz] 컨텍스트 압축 뒤 계약을 다시 읽어요 (정체성과 계약은 시스템 프롬프트에 있어요):\n\n오너 규칙:\nrule marker 41c9")).toBe(true);
	expect(rest.parts).toEqual(whole.parts);
});

test("another language keeps its reply line either way", () => {
	const { data, pkg } = install("ja", "ja");
	const line = "Reply to the owner in Japanese (ja).";
	expect(recallContract(data, pkg).text.endsWith(line)).toBe(true);
	const rest = recallContract(data, pkg, { modeInSystem: true }).text;
	expect(rest.endsWith(line)).toBe(true);
	expect(rest).not.toContain("mode marker en");
});

test("the re-read carries the owner memory: owner.md and every boundaries.md entry, bracketed date or not, never the bare template", () => {
	const { data, pkg } = install("memory", "en");
	mkdirSync(join(data, "memory"));
	writeFileSync(join(data, "memory", "owner.md"), "# Owner\n\n- [2026-11-01] owner marker 3c1e\n");
	writeFileSync(join(data, "memory", "boundaries.md"), "# Boundaries\n\ntemplate note 0f7e\n");
	expect(recallContract(data, pkg).text).not.toContain("template note 0f7e");

	writeFileSync(join(data, "memory", "boundaries.md"), `# Boundaries\n\n- [10-17] "bracketed marker 22c4"\n- 2026-11-05: "bare marker 9a0b"\n`);
	const rest = recallContract(data, pkg, { modeInSystem: true }).text;
	for (const marker of ["owner marker 3c1e", "bracketed marker 22c4", "bare marker 9a0b"]) expect(rest).toContain(marker);
	expect(rest.indexOf("Owner memory:")).toBeLessThan(rest.indexOf("bare marker 9a0b"));
});

test("recallContract strips ## Blocked commands from RULES.md while keeping ## Rules", () => {
	const { data, pkg } = install("blocked", "en");
	writeFileSync(join(data, "RULES.md"), "# Owner rules\n\n## Rules\n- keep-rule-marker-3f2a\n\n## Blocked commands\n- deny: rm\\s+-rf | blocked-marker-8c4d\n");
	const read = recallContract(data, pkg);
	expect(read.text).toContain("keep-rule-marker-3f2a");
	expect(read.parts.rules).toContain("keep-rule-marker-3f2a");
	expect(read.text).not.toContain("blocked-marker-8c4d");
	expect(read.parts.rules).not.toContain("blocked-marker-8c4d");
});

test("recallContract light mode applies quickMode, omits setups/state and off-features, preserves recipes for reflect, and strips recipes for quick/mail", () => {
	const { data, pkg } = install("light", "en");
	mkdirSync(join(data, "memory"), { recursive: true });
	mkdirSync(join(data, "features", "f-on"), { recursive: true });
	mkdirSync(join(data, "features", "f-off"), { recursive: true });
	mkdirSync(join(data, "custom", "recipes", "r-one"), { recursive: true });
	writeFileSync(join(pkg, "MODE.md"), "# Mode\n\n## Inputs\nmode-keep-9a1b\n\n## Routing\nmode-drop-4c8d\n");
	writeFileSync(join(data, "memory", "boundaries.md"), `# Boundaries\n\n- [11-01] "boundary-marker-6e2f"\n`);
	writeFileSync(join(data, "features", "f-on", "feature.md"), "---\nname: f-on\nwhat: custom rule\ntrigger: 메시지 도착\nstage: s\napplies_to: orchestrator\ncustom: true\n---\ncustom-feature-marker-3d7a\n");
	writeFileSync(join(data, "features", "f-off", "feature.md"), "---\nname: f-off\nwhat: off feature\ntrigger: 메시지 도착\nstage: s\nenabled: false\napplies_to: orchestrator\ncustom: true\nsetup: setup-marker-8f1c\n---\noff-body\n");
	writeFileSync(join(data, "custom", "recipes", "r-one", "recipe.md"), "---\nname: Recipe One\nwhen: weekly report\n---\nsteps\n");

	const full = recallContract(data, pkg);
	for (const s of ["mode-keep-9a1b", "mode-drop-4c8d", "setup marker 2b6d", "state marker 5e10", "setup-marker-8f1c", "Recipe One", "custom-feature-marker-3d7a", "boundary-marker-6e2f"]) expect(full.text).toContain(s);

	const reflect = recallContract(data, pkg, { light: true });
	for (const keep of ["identity marker 7f3a", "mode-keep-9a1b", "rule marker 41c9", "lesson marker 88d2", "boundary-marker-6e2f", "custom-feature-marker-3d7a", "Recipe One"]) expect(reflect.text).toContain(keep);
	for (const drop of ["mode-drop-4c8d", "setup marker 2b6d", "state marker 5e10", "setup-marker-8f1c", "Work channel setups", "Current state.json:"]) expect(reflect.text).not.toContain(drop);
	expect([reflect.parts.setups, reflect.parts.state]).toEqual(["", ""]);

	for (const conv of ["quick", "mail:acme-1"]) {
		const slim = recallContract(data, pkg, { light: true, conv });
		expect(slim.text).not.toContain("Recipe One");
		expect(slim.text).toContain("custom-feature-marker-3d7a");
		expect(slim.text).toContain("boundary-marker-6e2f");
	}
});

test("recallContract includes yesterday day note, urgent ledger items and today corrections", () => {
	const { data, pkg } = install("continuity", "ko");
	const now = Date.parse("2026-12-14T14:00:00+09:00");
	writeFileSync(join(data, "config.json"), JSON.stringify({ identity: { language: "ko", timezone: "Asia/Seoul" }, day_note: { enabled: true } }));
	mkdirSync(join(data, "memory", "days"), { recursive: true });
	const yesterdayFile = join(data, "memory", "days", "2026-12-13.md");
	writeFileSync(yesterdayFile, "---\nday: 2026-12-13\n---\n## 한 일\n- 완료\n");
	writeFileSync(join(data, "ledger.json"), JSON.stringify([{ id: "u1", what: "법인카드 정산", due: "2026-12-15", state: "open", source: { kind: "conversation" }, created: "2026-12-10T00:00:00Z" }]));
	writeFileSync(join(data, "corrections.jsonl"), `${JSON.stringify({ ts: "2026-12-14T11:00:00+09:00", topic: "copy", conv: "main", text: "영어 단어 빼고 써줘" })}\n`);

	const read = recallContract(data, pkg, { now });
	expect(read.text).toContain(yesterdayFile);
	expect(read.text).toContain("법인카드 정산");
	expect(read.text).toContain("영어 단어 빼고 써줘");
});

test("recallContract scopes ch:* sessions to their own channel setup, omits global state and personal memory bodies, and compacts features", () => {
	const { data, pkg } = install("scoped-ch", "ko");
	mkdirSync(join(data, "memory"), { recursive: true });
	mkdirSync(join(data, "features", "f-long"), { recursive: true });
	writeFileSync(join(data, "memory", "personal.md"), "# 개인 메모\n비밀 간식 7c19\n");
	writeFileSync(join(data, "channel-setups.json"), JSON.stringify([
		{ name: "alpha", channel: "111", purpose: "alpha-only-44a1", logins: [], monitors: [] },
		{ name: "beta", channel: "222", purpose: "beta-other-99b2", logins: [], monitors: [] },
	]));
	writeFileSync(join(data, "features", "f-long", "feature.md"), `---\nname: 긴기능\nwhat: 핵심 설명 한 줄\ntrigger: 메시지 도착\nstage: s\napplies_to: orchestrator\ncustom: true\n---\n${"자세한 본문 ".repeat(40)}\n`);

	const ch = recallContract(data, pkg, { conv: "ch:111", modeInSystem: true });
	expect(ch.text).toContain("alpha-only-44a1");
	expect(ch.text).not.toContain("beta-other-99b2");
	expect(ch.text).not.toContain("state marker 5e10");
	expect(ch.text).toContain("personal.md");
	expect(ch.text).not.toContain("비밀 간식 7c19");
	expect(ch.text).toContain("- 긴기능 (");
	expect(ch.text).not.toContain("### 긴기능 (");
});

test("recallContract trims MODE sections for settings:* and mail:* across both shipped EN and KO MODE files", () => {
	const repo = join(import.meta.dir, "..");
	for (const language of ["en", "ko"] as const) {
		const { data } = install(`role-${language}`, language);
		const full = recallContract(data, repo);
		const settings = recallContract(data, repo, { conv: "settings:mail-1" });
		const mail = recallContract(data, repo, { conv: "mail:acme-1" });

		expect(settings.parts.mode.length).toBeLessThan(full.parts.mode.length);
		expect(settings.parts.mode).toContain("## Inputs");
		expect(settings.parts.mode).toContain("## Message layout");
		expect(settings.parts.mode).toContain("## Confirmation gates");
		expect(settings.parts.mode).toContain("## Memory, rules, lessons");
		expect(settings.parts.mode).not.toContain("## Routing");
		expect(settings.parts.mode).not.toContain("## Sessions and subagents");
		expect(settings.parts.mode).not.toContain("## Mail and calendar");

		expect(mail.parts.mode.length).toBeLessThan(full.parts.mode.length);
		expect(mail.parts.mode).toContain("## Inputs");
		expect(mail.parts.mode).toContain("## Mail and calendar");
		expect(mail.parts.mode).toContain("## Message layout");
		expect(mail.parts.mode).toContain(language === "ko" ? "## 미션 끝내기" : "## Finishing the mission");
		expect(mail.parts.mode).not.toContain("## Routing");
		expect(mail.parts.mode).not.toContain("## Sessions and subagents");
		expect(mail.parts.mode).not.toContain("## Monitoring");
	}
});
