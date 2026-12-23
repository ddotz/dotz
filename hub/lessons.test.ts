import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	canonicalRepo,
	GLOBAL_LESSON_CAP,
	lessonsGraduationNote,
	lessonsPath,
	readLessons,
	recordLesson,
	renderLaneLessons,
	REPO_LESSON_CAP,
	selectLessons,
	setLessonOutcome,
} from "./lessons.ts";

let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-lessons-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("selectLessons isolates repos by realpath, enforces global(4)/repo(8) caps, and prioritizes helped over pending", () => {
	const repoA = join(dir, "repo-a");
	const repoB = join(dir, "repo-b");
	const linkA = join(dir, "repo-a-link");
	mkdirSync(repoA);
	mkdirSync(repoB);
	symlinkSync(repoA, linkA);

	for (let i = 1; i <= 6; i++) {
		recordLesson({ id: `g${i}`, scope: "global", text: `global rule ${i}`, outcome: i === 2 ? "helped" : "pending", now: `2026-12-0${i}T00:00:00Z` }, dir);
	}
	for (let i = 1; i <= 10; i++) {
		recordLesson({ id: `a${i}`, scope: "repo", repo: repoA, text: `repo-a rule ${i}`, outcome: i === 3 ? "helped" : "pending", now: `2026-12-${String(i).padStart(2, "0")}T00:00:00Z` }, dir);
	}
	recordLesson({ id: "b1", scope: "repo", repo: repoB, text: "repo-b only rule", outcome: "helped", now: "2026-12-20T00:00:00Z" }, dir);

	const picked = selectLessons(readLessons(dir), linkA);
	expect(canonicalRepo(linkA)).toBe(canonicalRepo(repoA));
	expect(picked.global).toHaveLength(GLOBAL_LESSON_CAP);
	expect(picked.global[0]!.id).toBe("g2");
	expect(picked.repo).toHaveLength(REPO_LESSON_CAP);
	expect(picked.repo[0]!.id).toBe("a3");
	expect(picked.repo.some(e => e.id === "b1")).toBe(false);

	const rendered = renderLaneLessons(dir, linkA);
	expect(rendered).toContain("Active repo lessons:");
	expect(rendered).toContain("repo-a rule 3");
	expect(rendered).not.toContain("repo-b only rule");
});

test("outcome graduation retires encoded, harmful, and no-effect lessons from prompt injection", () => {
	const repoA = join(dir, "repo-a");
	mkdirSync(repoA);
	const l1 = recordLesson({ id: "l1", scope: "repo", repo: repoA, text: "always run bun run check", outcome: "pending" }, dir);
	const l2 = recordLesson({ id: "l2", scope: "repo", repo: repoA, text: "bad heuristic", outcome: "pending" }, dir);
	const l3 = recordLesson({ id: "l3", scope: "global", text: "no-op advice", outcome: "pending" }, dir);
	const l4 = recordLesson({ id: "l4", scope: "global", text: "useful global lesson", outcome: "helped" }, dir);

	expect(setLessonOutcome(l1.id, "encoded", "hub/check.ts", dir)?.encodedIn).toBe("hub/check.ts");
	expect(setLessonOutcome(l2.id, "harmful", undefined, dir)?.outcome).toBe("harmful");
	expect(setLessonOutcome(l3.id, "no-effect", undefined, dir)?.outcome).toBe("no-effect");

	const rendered = renderLaneLessons(dir, repoA);
	expect(rendered).not.toContain("always run bun run check");
	expect(rendered).not.toContain("bad heuristic");
	expect(rendered).not.toContain("no-op advice");
	expect(rendered).toContain(l4.text);

	const note = lessonsGraduationNote(dir);
	expect(note).toContain(l4.id);
	expect(note).not.toContain(l1.id);
});

test("readLessons skips corrupted JSONL lines without losing valid entries", () => {
	writeFileSync(lessonsPath(dir), '{"id":"ok1","text":"keep me","scope":"global","outcome":"helped"}\n{broken json\n');
	expect(readLessons(dir).map(e => e.id)).toEqual(["ok1"]);
});
