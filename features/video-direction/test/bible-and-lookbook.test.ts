import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileEpisodeBrief, createBible, deleteBible, getBible, listBibles, lockBible, updateBible } from "../lib/bible.ts";
import { dispatchVideoCli } from "../lib/cli.ts";
import { getLookbook, planLookbook, renderLookbook, type LookbookRenderRequest } from "../lib/lookbook.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const createdTmp: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-video-direction-"));
	createdTmp.push(dir);
	return dir;
}

afterEach(() => {
	while (createdTmp.length > 0) {
		rmSync(createdTmp.pop()!, { recursive: true, force: true });
	}
});

test("bible CRUD, 잠금 보호, 브리프 컴파일 및 잘못된 입력 거부를 검증해요", () => {
	const dataDir = makeTempDir();

	expect(() =>
		createBible(dataDir, {
			slug: "!!!",
			name: "잘못된 슬러그",
			platform: "youtube",
			format: "character-story-mv",
			characterMode: "hybrid-ai-code",
			stack: "hybrid-flow-remotion",
		}),
	).toThrow();

	expect(() =>
		createBible(dataDir, {
			slug: "bad-format",
			name: "잘못된 형식",
			platform: "youtube",
			format: "unknown-format",
			characterMode: "none",
			stack: "reelforge",
		}),
	).toThrow();

	const created = createBible(dataDir, {
		slug: "Kids_Song",
		name: "동요 캐릭터 시리즈",
		platform: "youtube",
		format: "character-story-mv",
		characterMode: "hybrid-ai-code",
		stack: "hybrid-flow-remotion",
		flowCharacter: "milo",
		flowWorld: "pastel-town",
		flowStyle: "anime_feature",
		palette: "warm cream, sky blue",
		subtitleStyle: "variety_pop",
		lookbookRef: "kids-song-v1",
		notes: "가사 박자 정확히 맞추기",
	});
	expect(created.slug).toBe("kids_song");
	expect(created.resolution).toBe("1920x1080");
	expect(created.locked).toBe(false);

	expect(getBible(dataDir, "kids_song")?.name).toBe("동요 캐릭터 시리즈");
	expect(listBibles(dataDir).length).toBe(1);

	const updated = updateBible(dataDir, "kids_song", { palette: "cream, coral, mint" });
	expect(updated.palette).toBe("cream, coral, mint");

	const locked = lockBible(dataDir, "kids_song", true);
	expect(locked.locked).toBe(true);
	expect(() => updateBible(dataDir, "kids_song", { notes: "차단되어야 함" })).toThrow();

	const forced = updateBible(dataDir, "kids_song", { notes: "강제 갱신", force: true });
	expect(forced.notes).toBe("강제 갱신");

	const brief = compileEpisodeBrief(forced, { episode: "2화 별빛 기차", durationSec: 90 });
	expect(brief.locked).toBe(true);
	expect(brief.briefMarkdown).toContain("2화 별빛 기차");
	expect(brief.briefMarkdown).toContain("90초");
	expect(brief.briefMarkdown).toContain("-14 LUFS");
	expect(brief.briefMarkdown).toContain("flow.ts generate");

	expect(deleteBible(dataDir, "kids_song")).toBe(true);
	expect(getBible(dataDir, "kids_song")).toBeNull();
});

test("lookbook plan, dry-run, 주입 runner 렌더·실패 복구를 검증해요", async () => {
	const dataDir = makeTempDir();
	const planned = planLookbook(dataDir, {
		slug: "kids-song-v1",
		topic: "어린이 동요 캐릭터 뮤비",
		platform: "youtube",
		durationSec: 90,
		needsCharacter: true,
		musicSync: true,
	});
	expect(planned.frames.length).toBe(3);
	expect(getLookbook(dataDir, "kids-song-v1")?.frames.every(f => f.status === "planned")).toBe(true);

	const dry = await renderLookbook(dataDir, "kids-song-v1", { dryRun: true, repoRoot: REPO_ROOT });
	expect(dry.ok).toBe(true);
	expect(dry.dryRun).toBe(true);
	expect(dry.commands.length).toBe(3);
	expect(dry.commands[0]!.join(" ")).toContain("flow.ts generate --kind image");
	expect(getLookbook(dataDir, "kids-song-v1")?.frames[0]!.status).toBe("planned");

	const calls: number[] = [];
	const partial = await renderLookbook(dataDir, "kids-song-v1", {
		repoRoot: REPO_ROOT,
		runner: async (req: LookbookRenderRequest) => {
			calls.push(req.frame.index);
			if (req.frame.index === 2) return { ok: false, error: "simulated timeout" };
			return {
				ok: true,
				imagePath: join(dataDir, `frame-${req.frame.index}.png`),
				projectId: `proj-${req.frame.index}`,
				assetId: `asset-${req.frame.index}`,
			};
		},
	});
	expect(partial.ok).toBe(false);
	expect(partial.renderedCount).toBe(2);
	expect(partial.failedCount).toBe(1);
	expect(partial.lookbook.frames[1]!.status).toBe("failed");
	expect(partial.lookbook.frames[1]!.error).toBe("simulated timeout");

	const retryCalls: number[] = [];
	const recovered = await renderLookbook(dataDir, "kids-song-v1", {
		repoRoot: REPO_ROOT,
		runner: async (req: LookbookRenderRequest) => {
			retryCalls.push(req.frame.index);
			return {
				ok: true,
				imagePath: join(dataDir, `frame-${req.frame.index}.png`),
				projectId: `proj-${req.frame.index}`,
				assetId: `asset-${req.frame.index}`,
			};
		},
	});
	expect(retryCalls).toEqual([2]);
	expect(recovered.ok).toBe(true);
	expect(recovered.renderedCount).toBe(3);
	expect(recovered.failedCount).toBe(0);
	expect(recovered.files.length).toBe(3);
});

test("CLI 디스패처가 catalog, recommend, lookbook, bible 전 명령을 일관되게 처리해요", async () => {
	const dataDir = makeTempDir();
	const deps = {
		dataDir,
		repoRoot: REPO_ROOT,
		lookbookRunner: async (req: LookbookRenderRequest) => ({
			ok: true,
			imagePath: join(dataDir, `cli-frame-${req.frame.index}.png`),
		}),
	};

	const cat = await dispatchVideoCli(["catalog", "--json"], deps);
	expect(cat.code).toBe(0);
	expect(cat.json.ok).toBe(true);

	const rec = await dispatchVideoCli(["recommend", "--topic", "60초 경제 지식 요약 쇼츠", "--platform", "shorts", "--no-character", "--text-heavy", "--json"], deps);
	expect(rec.code).toBe(0);
	expect(rec.json.ok).toBe(true);

	const lp = await dispatchVideoCli(["lookbook", "plan", "--slug", "econ-v1", "--topic", "60초 경제 지식 요약 쇼츠", "--platform", "shorts", "--no-character", "--text-heavy"], deps);
	expect(lp.code).toBe(0);

	const lr = await dispatchVideoCli(["lookbook", "render", "--slug", "econ-v1"], deps);
	expect(lr.code).toBe(0);
	expect(lr.lines.some(l => l.startsWith("[file] "))).toBe(true);

	const bc = await dispatchVideoCli([
		"bible",
		"create",
		"econ-shorts",
		"--name",
		"경제 지식 쇼츠",
		"--platform",
		"shorts",
		"--format",
		"kinetic-infographic",
		"--character-mode",
		"none",
		"--stack",
		"reelforge",
		"--lookbook-ref",
		"econ-v1",
	], deps);
	expect(bc.code).toBe(0);

	const bl = await dispatchVideoCli(["bible", "lock", "econ-shorts"], deps);
	expect(bl.code).toBe(0);

	const bb = await dispatchVideoCli(["bible", "brief", "econ-shorts", "--episode", "금리 인하 핵심 3가지", "--duration", "55"], deps);
	expect(bb.code).toBe(0);
	expect(bb.lines.join("\n")).toContain("reelforge.ts");

	const bad = await dispatchVideoCli(["bible", "create", "bad", "--name", "x", "--platform", "invalid", "--format", "kinetic-infographic", "--character-mode", "none", "--stack", "reelforge"], deps);
	expect(bad.code).toBe(1);
});
