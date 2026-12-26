import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchCli, injectVenvPath, type CliDeps } from "../lib/cli.ts";
import { PIN } from "../lib/paths.ts";
import { runVoicePolish } from "../lib/voice.ts";

test("runVoicePolish skips gracefully when publish-voice has no profile", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-rf-voice-"));
	try {
		mkdirSync(join(dir, "direction"), { recursive: true });
		writeFileSync(join(dir, "direction", "copy.md"), "# Copy\n안녕하세요.\n");

		const calls: string[][] = [];
		const res = await runVoicePolish({
			projectDir: dir,
			repoRoot: "/repo",
			exec: async argv => {
				calls.push(argv);
				return {
					code: 0,
					stdout: "니즈(계산하는 칸): 아직 없음\n읽기 범위: 아직 없음\n다음: needs add로 쓸 칸을 정해요\n",
					stderr: "",
				};
			},
		});

		expect(res.ok).toBe(true);
		expect(res.code).toBe(0);
		expect(res.skipped).toBe(true);
		expect(res.reason).toContain("프로필");
		expect(calls.length).toBe(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runVoicePolish runs brief and check when publish-voice profile exists", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-rf-voice-on-"));
	try {
		mkdirSync(join(dir, "direction"), { recursive: true });
		writeFileSync(join(dir, "direction", "copy.md"), "# Copy\n오늘 핵심 지표를 정리해요.\n");

		const calls: string[][] = [];
		const res = await runVoicePolish({
			projectDir: dir,
			repoRoot: "/repo",
			voice: "me",
			cell: "short_casual",
			exec: async argv => {
				calls.push(argv);
				const sub = argv[2];
				if (sub === "status") {
					return {
						code: 0,
						stdout: "니즈(계산하는 칸): short_casual\nme 목소리(내 글, 글 12편):\n다음: 준비됐어요, brief로 쓰면 돼요\n",
						stderr: "",
					};
				}
				if (sub === "brief") {
					return { code: 0, stdout: "문체 가이드 요약", stderr: "" };
				}
				if (sub === "check") {
					return { code: 0, stdout: JSON.stringify({ blocked: false, issues: [] }), stderr: "" };
				}
				return { code: 1, stdout: "", stderr: "unexpected" };
			},
		});

		expect(res.ok).toBe(true);
		expect(res.code).toBe(0);
		expect(res.skipped).toBe(false);
		expect(calls.map(c => c[2])).toEqual(["status", "brief", "check"]);
		expect(calls[1]).toContain("--voice");
		expect(calls[1]).toContain("me");
		expect(calls[1]).toContain("--cell");
		expect(calls[1]).toContain("short_casual");
		expect(res.briefOutput).toBe("문체 가이드 요약");
		expect(res.checkOutput).toEqual({ blocked: false, issues: [] });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("dispatchCli run injects <dataDir>/reelforge/.venv/bin at front of PATH and forwards flags", async () => {
	expect(injectVenvPath("/d/reelforge/.venv/bin", "/usr/bin:/bin")).toBe("/d/reelforge/.venv/bin:/usr/bin:/bin");
	expect(injectVenvPath("/d/reelforge/.venv/bin", "/usr/bin:/d/reelforge/.venv/bin:/bin")).toBe("/d/reelforge/.venv/bin:/usr/bin:/bin");

	let capturedArgv: string[] = [];
	let capturedPath = "";
	const deps: CliDeps = {
		dataDir: "/data",
		repoRoot: "/repo",
		env: { PATH: "/usr/local/bin:/usr/bin" },
		which: () => true,
		exists: p => p === "/data/reelforge/engine/bin/vf",
		exec: async (argv, opts) => {
			capturedArgv = argv;
			capturedPath = opts?.env?.PATH ?? "";
			return { code: 0, stdout: "pipeline done\n", stderr: "" };
		},
	};

	const out = await dispatchCli(
		["run", "/tmp/my-proj", "--profile", "real", "--until", "compile", "--force"],
		deps,
	);
	expect(out.code).toBe(0);
	expect(capturedPath.startsWith("/data/reelforge/.venv/bin:")).toBe(true);
	expect(capturedArgv).toEqual([
		"node",
		"/data/reelforge/engine/bin/vf",
		"pipeline",
		"run",
		"/tmp/my-proj",
		"--profile",
		"real",
		"--until",
		"compile",
		"--force",
	]);
});

test("dispatchCli init scaffolds project structure and strip-qc returns generated PNG paths", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-rf-cli-"));
	try {
		const deps: CliDeps = {
			dataDir: "/data",
			repoRoot: "/repo",
			env: { PATH: "/usr/bin" },
			which: bin => bin === "ffmpeg",
			exists: p =>
				p === "/data/reelforge/engine/bin/vf" ||
				p === "/data/reelforge/engine/.git" ||
				p === "/data/reelforge/engine/node_modules/.bin/hyperframes" ||
				p === "/data/reelforge/engine/scripts/craft-contact-sheet.mjs" ||
				p === "/repo/features/flow-studio/bin/flow.ts" ||
				p === "/repo/features/publish-voice/bin/voice.ts",
			exec: async argv => {
				if (argv[0] === "git") return { code: 0, stdout: `${PIN}\n`, stderr: "" };
				const outIdx = argv.indexOf("--out");
				if (outIdx >= 0) {
					const outDir = argv[outIdx + 1]!;
					mkdirSync(outDir, { recursive: true });
					writeFileSync(join(outDir, "strip-01.png"), "png");
				}
				return { code: 0, stdout: "sheet ok\n", stderr: "" };
			},
		};

		const st = await dispatchCli(["status"], deps);
		expect(st.code).toBe(0);
		expect(st.json.ok).toBe(true);

		const projDir = join(dir, "demo");
		const initRes = await dispatchCli(["init", projDir, "--format", "16:9"], deps);
		expect(initRes.code).toBe(0);
		expect(existsSync(join(projDir, "direction", "concept.md"))).toBe(true);
		expect(existsSync(join(projDir, "direction", "STORYBOARD.md"))).toBe(true);
		const meta = JSON.parse(readFileSync(join(projDir, "reelforge.project.json"), "utf8"));
		expect(meta.width).toBe(1920);
		expect(meta.height).toBe(1080);

		const qc = await dispatchCli(["strip-qc", projDir], deps);
		expect(qc.code).toBe(0);
		expect((qc.json.strips as string[]).some(s => s.endsWith("strip-01.png"))).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
