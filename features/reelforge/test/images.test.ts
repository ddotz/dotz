import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractFlowDeliveredPath, parsePromptsJsonl, runImages } from "../lib/images.ts";
import { aspectFromDimensions, IMAGE_RUNNER_CONTRACT_VERSION, PNG_SIGNATURE } from "../lib/paths.ts";

const VALID_PNG = Buffer.concat([PNG_SIGNATURE, Buffer.from([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])]);

function makeProject(lines: object[]) {
	const dir = mkdtempSync(join(tmpdir(), "dotz-rf-img-"));
	mkdirSync(join(dir, "assets", "images", "runner", "results"), { recursive: true });
	writeFileSync(
		join(dir, "assets", "images", "runner", "prompts.jsonl"),
		`${lines.map(l => JSON.stringify(l)).join("\n")}\n`,
	);
	return dir;
}

test("aspectFromDimensions maps pixel sizes to 9:16, 16:9, 1:1, and 4:5", () => {
	expect(aspectFromDimensions(1080, 1920)).toBe("9:16");
	expect(aspectFromDimensions(1280, 720)).toBe("16:9");
	expect(aspectFromDimensions(1024, 1024)).toBe("1:1");
	expect(aspectFromDimensions(768, 1024)).toBe("4:5");
	expect(aspectFromDimensions(1080, 1350)).toBe("4:5");
});

test("parsePromptsJsonl rejects bad contractVersion, path traversal, and resultPath === finalPath", () => {
	const dir = "/tmp/rf-parse-test";
	expect(() =>
		parsePromptsJsonl(
			JSON.stringify({
				contractVersion: "wrong.v0",
				id: "a",
				sceneId: "s01",
				gen: "gen_01",
				prompt: "hi",
				width: 1024,
				height: 1024,
				resultPath: "./assets/images/runner/results/a.png",
				finalPath: "./assets/images/s01_gen_01.png",
			}),
			dir,
		),
	).toThrow("contractVersion");

	expect(() =>
		parsePromptsJsonl(
			JSON.stringify({
				contractVersion: IMAGE_RUNNER_CONTRACT_VERSION,
				id: "a",
				sceneId: "s01",
				gen: "gen_01",
				prompt: "hi",
				width: 1024,
				height: 1024,
				resultPath: "../outside.png",
				finalPath: "./assets/images/s01_gen_01.png",
			}),
			dir,
		),
	).toThrow("프로젝트 폴더 밖");

	expect(() =>
		parsePromptsJsonl(
			JSON.stringify({
				contractVersion: IMAGE_RUNNER_CONTRACT_VERSION,
				id: "a",
				sceneId: "s01",
				gen: "gen_01",
				prompt: "hi",
				width: 1024,
				height: 1024,
				resultPath: "./assets/images/s01_gen_01.png",
				finalPath: "./assets/images/s01_gen_01.png",
			}),
			dir,
		),
	).toThrow("finalPath 직접 덮어쓰기 금지");
});

test("extractFlowDeliveredPath parses flow.ts stdout with [file] prefix and JSON payload", () => {
	const out = `[file] /tmp/a.png\n${JSON.stringify({ ok: true, deliveredPath: "/tmp/delivered.png" }, null, 2)}\n`;
	expect(extractFlowDeliveredPath(out)).toBe("/tmp/delivered.png");
});

test("runImages skips valid existing resultPath, invokes flow.ts with computed aspect, verifies PNG, and never touches finalPath", async () => {
	const projectDir = makeProject([
		{
			contractVersion: IMAGE_RUNNER_CONTRACT_VERSION,
			id: "image_s01_gen_01",
			sceneId: "s01",
			gen: "gen_01",
			prompt: "Dark editorial studio shot of a glowing glass cube",
			width: 1280,
			height: 720,
			resultPath: "./assets/images/runner/results/image_s01_gen_01.png",
			finalPath: "./assets/images/s01_gen_01.png",
		},
		{
			contractVersion: IMAGE_RUNNER_CONTRACT_VERSION,
			id: "image_s02_gen_01",
			sceneId: "s02",
			gen: "gen_01",
			prompt: "Minimalist vertical poster of a neon compass",
			width: 1080,
			height: 1920,
			resultPath: "./assets/images/runner/results/image_s02_gen_01.png",
			finalPath: "./assets/images/s02_gen_01.png",
		},
	]);
	const flowOutDir = mkdtempSync(join(tmpdir(), "dotz-rf-flowout-"));
	try {
		// Pre-populate s01 with a valid PNG so it must be skipped on resume
		const s01Result = join(projectDir, "assets", "images", "runner", "results", "image_s01_gen_01.png");
		writeFileSync(s01Result, VALID_PNG);

		// Create a sentinel finalPath for s02 to verify runImages never overwrites it
		const s02Final = join(projectDir, "assets", "images", "s02_gen_01.png");
		writeFileSync(s02Final, "do-not-touch");

		const deliveredFile = join(flowOutDir, "gen-s02.png");
		writeFileSync(deliveredFile, VALID_PNG);

		const calledArgvs: string[][] = [];
		const res = await runImages({
			projectDir,
			repoRoot: "/repo",
			style: "editorial",
			resolution: "2K",
			exec: async argv => {
				calledArgvs.push(argv);
				return {
					code: 0,
					stdout: `[file] ${deliveredFile}\n${JSON.stringify({ ok: true, deliveredPath: deliveredFile })}\n`,
					stderr: "",
				};
			},
		});

		expect(res.ok).toBe(true);
		expect(res.code).toBe(0);
		expect(res.skipped).toBe(1);
		expect(res.generated).toBe(1);
		expect(res.failed).toBe(0);
		expect(calledArgvs.length).toBe(1);

		const argv = calledArgvs[0]!;
		expect(argv).toContain("/repo/features/flow-studio/bin/flow.ts");
		expect(argv).toContain("--kind");
		expect(argv).toContain("image");
		expect(argv).toContain("--aspect");
		expect(argv).toContain("9:16");
		expect(argv).toContain("--title");
		expect(argv).toContain("s02");
		expect(argv).toContain("--style");
		expect(argv).toContain("editorial");
		expect(argv).toContain("--resolution");
		expect(argv).toContain("2K");
		expect(argv).toContain("--json");

		const s02Result = join(projectDir, "assets", "images", "runner", "results", "image_s02_gen_01.png");
		expect(existsSync(s02Result)).toBe(true);
		expect(readFileSync(s02Result).equals(VALID_PNG)).toBe(true);
		// finalPath untouched
		expect(readFileSync(s02Final, "utf8")).toBe("do-not-touch");
	} finally {
		rmSync(projectDir, { recursive: true, force: true });
		rmSync(flowOutDir, { recursive: true, force: true });
	}
});

test("runImages rejects non-PNG delivered file and reports flow.ts failure", async () => {
	const projectDir = makeProject([
		{
			contractVersion: IMAGE_RUNNER_CONTRACT_VERSION,
			id: "image_s01_gen_01",
			sceneId: "s01",
			gen: "gen_01",
			prompt: "Bad png test",
			width: 1024,
			height: 1024,
			resultPath: "./assets/images/runner/results/image_s01_gen_01.png",
			finalPath: "./assets/images/s01_gen_01.png",
		},
		{
			contractVersion: IMAGE_RUNNER_CONTRACT_VERSION,
			id: "image_s02_gen_01",
			sceneId: "s02",
			gen: "gen_01",
			prompt: "Flow fail test",
			width: 768,
			height: 1024,
			resultPath: "./assets/images/runner/results/image_s02_gen_01.png",
			finalPath: "./assets/images/s02_gen_01.png",
		},
	]);
	const flowOutDir = mkdtempSync(join(tmpdir(), "dotz-rf-badpng-"));
	try {
		const fakeJpg = join(flowOutDir, "not-a-png.png");
		writeFileSync(fakeJpg, Buffer.from("JFIF-not-png-bytes"));

		let idx = 0;
		const res = await runImages({
			projectDir,
			repoRoot: "/repo",
			exec: async () => {
				idx++;
				if (idx === 1) {
					return { code: 0, stdout: JSON.stringify({ ok: true, deliveredPath: fakeJpg }), stderr: "" };
				}
				return { code: 3, stdout: "", stderr: "login_required" };
			},
		});

		expect(res.ok).toBe(false);
		expect(res.code).toBe(1);
		expect(res.failed).toBe(2);
		expect(res.items[0]!.error).toContain("invalid-signature");
		expect(res.items[1]!.error).toContain("exit 3");
		expect(existsSync(join(projectDir, "assets", "images", "runner", "results", "image_s01_gen_01.png"))).toBe(false);
	} finally {
		rmSync(projectDir, { recursive: true, force: true });
		rmSync(flowOutDir, { recursive: true, force: true });
	}
});
