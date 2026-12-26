import { expect, test } from "bun:test";
import { join } from "node:path";
import { PIN, readOnboardStatus, runOnboard, type ExecResult, type OnboardIo } from "../lib/onboard-core.ts";

type FakeOpts = {
	missingBins?: string[];
	nodeVersion?: string;
	failAt?: (argv: string[]) => ExecResult | undefined;
};

function makeFakeIo(opts: FakeOpts = {}) {
	const files = new Map<string, string>();
	const dirs = new Set<string>();
	const calls: { argv: string[]; cwd?: string }[] = [];
	const logs: string[] = [];

	const repo = "/fake/repo";
	const dataDir = "/fake/data";
	files.set(
		join(repo, "features", "reelforge", "feature.md"),
		"---\nname: 모션 영상 제작\nwhat: test\ntrigger: 항상(프롬프트)\nstage: orchestrator\nenabled: false\napplies_to: orchestrator\n---\n본문\n",
	);

	const eng = join(dataDir, "reelforge", "engine");
	const venv = join(dataDir, "reelforge", ".venv");

	const io: OnboardIo = {
		dataDir,
		repo,
		which: bin => !(opts.missingBins ?? []).includes(bin),
		exists: p => files.has(p) || dirs.has(p),
		read: p => files.get(p),
		write: (p, text) => {
			files.set(p, text);
		},
		remove: p => {
			for (const k of [...files.keys()]) {
				if (k === p || k.startsWith(`${p}/`)) files.delete(k);
			}
			for (const k of [...dirs]) {
				if (k === p || k.startsWith(`${p}/`)) dirs.delete(k);
			}
		},
		copyDir: (_src, dst) => {
			dirs.add(dst);
			files.set(join(dst, "scene_specs.json"), "{}");
		},
		say: line => {
			logs.push(line);
		},
		exec: async (argv, execOpts) => {
			calls.push({ argv, cwd: execOpts?.cwd });
			const custom = opts.failAt?.(argv);
			if (custom) return custom;

			if (argv[0] === "node" && argv[1] === "-v") {
				return { code: 0, stdout: `${opts.nodeVersion ?? "v22.12.0"}\n`, stderr: "" };
			}
			if (argv[0] === "git" && argv[1] === "clone") {
				dirs.add(eng);
				dirs.add(join(eng, ".git"));
				return { code: 0, stdout: "", stderr: "" };
			}
			if (argv[0] === "git" && argv[3] === "checkout") {
				files.set(join(eng, "bin", "vf"), "#!/usr/bin/env node\n");
				files.set(join(eng, "fixtures", "golden-specs", "minimal-3scene", "scene_specs.json"), "{}");
				return { code: 0, stdout: "", stderr: "" };
			}
			if (argv[0] === "git" && argv[3] === "rev-parse") {
				return { code: 0, stdout: `${PIN}\n`, stderr: "" };
			}
			if (argv[0] === "npm" && argv[1] === "ci") {
				files.set(join(eng, "node_modules", ".bin", "hyperframes"), "");
				return { code: 0, stdout: "added 100 packages\n", stderr: "" };
			}
			if (argv[0]?.endsWith("/hyperframes") && argv[1] === "doctor") {
				return { code: 0, stdout: "doctor ok\n", stderr: "" };
			}
			if (argv[0] === "python3" && argv[1] === "-m" && argv[2] === "venv") {
				files.set(join(venv, "bin", "pip"), "");
				return { code: 0, stdout: "", stderr: "" };
			}
			if (argv[0]?.endsWith("/pip") && argv[1] === "install") {
				files.set(join(venv, "bin", "edge-tts"), "");
				return { code: 0, stdout: "", stderr: "" };
			}
			if (argv[0] === "node" && argv[1]?.endsWith("/bin/vf")) {
				return { code: 0, stdout: "compile ok\n", stderr: "" };
			}
			return { code: 0, stdout: "", stderr: "" };
		},
	};

	return { io, files, calls, logs, eng };
}

test("runOnboard completes all steps and writes personal switch file", async () => {
	const { io, files, calls } = makeFakeIo();
	const before = readOnboardStatus(io);
	expect(before.installed).toBe(false);
	expect(before.enabled).toBe(false);
	expect(before.saved).toBeNull();

	const res = await runOnboard(io);
	expect(res.code).toBe(0);
	expect(res.status).toBe("done");
	expect(res.done).toEqual(["preflight", "engine", "deps", "tts", "smoke", "enable"]);
	expect(res.ttsAvailable).toBe(true);

	const switchText = files.get("/fake/data/features/reelforge/feature.md");
	expect(switchText).toContain("enabled: true");

	const after = readOnboardStatus(io);
	expect(after.installed).toBe(true);
	expect(after.enabled).toBe(true);
	expect(after.saved?.pin).toBe(PIN);
	expect(calls.some(c => c.argv.includes("--until") && c.argv.includes("compile"))).toBe(true);
});

test("runOnboard resumes from failed step without repeating finished steps", async () => {
	let failDepsOnce = true;
	const { io, calls } = makeFakeIo({
		failAt: argv => {
			if (failDepsOnce && argv[0] === "npm" && argv[1] === "ci") {
				failDepsOnce = false;
				return { code: 1, stdout: "", stderr: "network timeout" };
			}
			return undefined;
		},
	});

	const first = await runOnboard(io);
	expect(first.code).toBe(1);
	expect(first.status).toBe("failed");
	expect(first.step).toBe("deps");
	expect(first.done).toEqual(["preflight", "engine"]);

	calls.length = 0;
	const second = await runOnboard(io);
	expect(second.code).toBe(0);
	expect(second.status).toBe("done");
	// git clone was already done and must not run again on resume
	expect(calls.some(c => c.argv[0] === "git" && c.argv[1] === "clone")).toBe(false);
	expect(calls.some(c => c.argv[0] === "npm" && c.argv[1] === "ci")).toBe(true);
});

test("runOnboard --rebuild reinstalls engine, deps, and smoke", async () => {
	const { io, calls } = makeFakeIo();
	expect((await runOnboard(io)).code).toBe(0);

	calls.length = 0;
	const rebuilt = await runOnboard(io, { rebuild: true });
	expect(rebuilt.code).toBe(0);
	expect(calls.some(c => c.argv[0] === "git" && c.argv[1] === "clone")).toBe(true);
	expect(calls.some(c => c.argv[0] === "npm" && c.argv[1] === "ci")).toBe(true);
	expect(calls.some(c => c.argv[0] === "node" && c.argv[1]?.endsWith("/bin/vf"))).toBe(true);
});

test("runOnboard fails with exit 1 when required tools are missing or node < 20", async () => {
	const missingFfmpeg = makeFakeIo({ missingBins: ["ffmpeg"] });
	const r1 = await runOnboard(missingFfmpeg.io);
	expect(r1.code).toBe(1);
	expect(r1.step).toBe("preflight");
	expect(r1.error).toContain("ffmpeg");

	const oldNode = makeFakeIo({ nodeVersion: "v18.19.0" });
	const r2 = await runOnboard(oldNode.io);
	expect(r2.code).toBe(1);
	expect(r2.step).toBe("preflight");
	expect(r2.error).toContain("20");
});

test("runOnboard warns and continues with mock fallback when edge-tts install fails", async () => {
	const { io } = makeFakeIo({
		failAt: argv => (argv[0]?.endsWith("/pip") ? { code: 1, stdout: "", stderr: "no wheel" } : undefined),
	});
	const res = await runOnboard(io);
	expect(res.code).toBe(0);
	expect(res.ttsAvailable).toBe(false);
	expect(res.warnings.length).toBeGreaterThan(0);
	expect(res.warnings[0]).toContain("--profile mock");
});
