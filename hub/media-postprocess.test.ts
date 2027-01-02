import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postprocessMediaLines } from "./media-postprocess.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function installPlugin(
	dataDir: string,
	spec: {
		id: string;
		enabled?: boolean;
		category?: string;
		trigger?: string;
		usedIn?: string[];
		kinds?: Array<"image" | "video">;
		omitInstallDir?: boolean;
		script: string;
		config?: Record<string, unknown>;
	},
) {
	const pluginDir = join(dataDir, "flow", "plugins", spec.id);
	mkdirSync(pluginDir, { recursive: true });
	writeFileSync(join(pluginDir, "index.ts"), spec.script, "utf8");
	const regPath = join(dataDir, "flow", "plugins.json");
	const prev = existsSync(regPath) ? (JSON.parse(readFileSync(regPath, "utf8")) as { plugins: unknown[] }).plugins : [];
	const entry: Record<string, unknown> = {
		schemaVersion: 1,
		id: spec.id,
		name: spec.id,
		version: "1.0.0",
		category: spec.category ?? "postprocess",
		trigger: spec.trigger ?? "auto",
		usedIn: spec.usedIn ?? ["dotz 이미지 생성"],
		kinds: spec.kinds ?? ["image"],
		entry: "index.ts",
		runtime: "bun",
		enabled: spec.enabled ?? true,
		...(spec.config ? { config: spec.config } : {}),
		...(!spec.omitInstallDir ? { installDir: pluginDir } : {}),
	};
	writeFileSync(regPath, `${JSON.stringify({ plugins: [...prev, entry] }, null, 2)}\n`, "utf8");
}

const STAMP_PLUGIN_SCRIPT = `
import { readFileSync, writeFileSync } from "node:fs";
const raw = await new Response(Bun.stdin).text();
const payload = JSON.parse(raw);
const src = readFileSync(payload.sourcePath, "utf8");
const tag = String(payload.config?.tag ?? "processed");
writeFileSync(payload.outputPath, src + ":" + tag, "utf8");
process.stdout.write(JSON.stringify({ ok: true, outputPath: payload.outputPath, meta: { tag } }) + "\\n");
`;

const FAILING_PLUGIN_SCRIPT = `
process.stderr.write("intentional failure\\n");
process.stdout.write(JSON.stringify({ ok: false, error: "boom" }) + "\\n");
process.exit(1);
`;

describe("postprocessMediaLines", () => {
	test("transforms [file] media for enabled auto plugin with dotz image generator scope and preserves original", async () => {
		const dataDir = makeTempDir("dotz-media-pp-");
		const srcDir = makeTempDir("dotz-media-src-");
		const origFile = join(srcDir, "gen.png");
		writeFileSync(origFile, "ORIGINAL_IMAGE_BYTES", "utf8");

		installPlugin(dataDir, {
			id: "tone-enhancer",
			usedIn: ["dotz 이미지 생성"],
			kinds: ["image"],
			omitInstallDir: true,
			config: { tag: "enhanced" },
			script: STAMP_PLUGIN_SCRIPT,
		});

		const input = `생성 완료했어요.\n[file] ${origFile}\n확인해 주세요.`;
		const output = await postprocessMediaLines(input, dataDir);

		expect(output).not.toBe(input);
		const lines = output.split("\n");
		expect(lines[0]).toBe("생성 완료했어요.");
		expect(lines[2]).toBe("확인해 주세요.");
		const m = /^\[file\]\s+(.+)$/.exec(lines[1]!);
		expect(m).not.toBeNull();
		const outPath = m![1]!;
		expect(outPath.startsWith(join(dataDir, "flow", "postprocessed"))).toBe(true);
		expect(outPath).toContain("tone-enhancer-");
		expect(outPath.endsWith("-gen.png")).toBe(true);
		expect(readFileSync(outPath, "utf8")).toBe("ORIGINAL_IMAGE_BYTES:enhanced");
		expect(readFileSync(origFile, "utf8")).toBe("ORIGINAL_IMAGE_BYTES");

		const secondPass = await postprocessMediaLines(output, dataDir);
		expect(secondPass).toBe(output);
	});

	test("does not run plugin scoped only to Google Flow on non-Flow images", async () => {
		const dataDir = makeTempDir("dotz-media-flowonly-");
		const srcDir = makeTempDir("dotz-media-src-");
		const origFile = join(srcDir, "gen.png");
		writeFileSync(origFile, "RAW", "utf8");

		installPlugin(dataDir, {
			id: "flow-only-filter",
			usedIn: ["Google Flow 이미지·영상"],
			kinds: ["image"],
			script: STAMP_PLUGIN_SCRIPT,
		});

		const input = `결과\n[file] ${origFile}`;
		const output = await postprocessMediaLines(input, dataDir);
		expect(output).toBe(input);
		expect(existsSync(join(dataDir, "flow", "postprocessed"))).toBe(false);
	});

	test("does not double-process already-processed Flow project plugin outputs", async () => {
		const dataDir = makeTempDir("dotz-media-nodouble-");
		const projDir = join(dataDir, "flow", "projects", "proj-1");
		mkdirSync(projDir, { recursive: true });
		const alreadyDone = join(projDir, "tone-enhancer-v1-image.png");
		writeFileSync(alreadyDone, "ALREADY_CLEANED", "utf8");

		installPlugin(dataDir, {
			id: "tone-enhancer",
			usedIn: ["Google Flow 이미지·영상", "dotz 이미지 생성"],
			kinds: ["image"],
			script: STAMP_PLUGIN_SCRIPT,
		});

		const input = `Flow 결과\n[file] ${alreadyDone}`;
		const output = await postprocessMediaLines(input, dataDir);
		expect(output).toBe(input);
		expect(existsSync(join(dataDir, "flow", "postprocessed"))).toBe(false);
	});

	test("leaves [file] lines inside fenced code blocks untouched", async () => {
		const dataDir = makeTempDir("dotz-media-fence-");
		const srcDir = makeTempDir("dotz-media-src-");
		const origFile = join(srcDir, "sample.png");
		writeFileSync(origFile, "RAW", "utf8");

		installPlugin(dataDir, {
			id: "tone-enhancer",
			usedIn: ["dotz 이미지 생성"],
			kinds: ["image"],
			script: STAMP_PLUGIN_SCRIPT,
		});

		const input = `예시:\n\`\`\`\n[file] ${origFile}\n\`\`\`\n끝`;
		const output = await postprocessMediaLines(input, dataDir);
		expect(output).toBe(input);
	});

	test("fails open and keeps original [file] line when a plugin fails", async () => {
		const dataDir = makeTempDir("dotz-media-failopen-");
		const srcDir = makeTempDir("dotz-media-src-");
		const origFile = join(srcDir, "photo.png");
		writeFileSync(origFile, "RAW_PHOTO", "utf8");

		installPlugin(dataDir, {
			id: "broken-filter",
			usedIn: ["dotz 이미지 생성"],
			kinds: ["image"],
			script: FAILING_PLUGIN_SCRIPT,
		});

		const input = `이미지입니다.\n[file] ${origFile}`;
		const output = await postprocessMediaLines(input, dataDir);
		expect(output).toBe(input);
		expect(readFileSync(origFile, "utf8")).toBe("RAW_PHOTO");
	});

	test("kills hung child process group on timeout and cleans up partial outputPath", async () => {
		const dataDir = makeTempDir("dotz-media-timeout-");
		const srcDir = makeTempDir("dotz-media-src-");
		const origFile = join(srcDir, "hang.png");
		writeFileSync(origFile, "RAW_HANG", "utf8");

		const pluginDir = join(dataDir, "flow", "plugins", "hang-filter");
		mkdirSync(pluginDir, { recursive: true });
		writeFileSync(
			join(pluginDir, "index.sh"),
			"#!/bin/sh\nout=$(cat | sed -n 's/.*\"outputPath\":\"\\([^\"]*\\)\".*/\\1/p')\nprintf 'partial' > \"$out\"\nsleep 30 &\nsleep 30\n",
			"utf8",
		);
		writeFileSync(
			join(dataDir, "flow", "plugins.json"),
			JSON.stringify({
				plugins: [{
					schemaVersion: 1,
					id: "hang-filter",
					name: "hang-filter",
					version: "1.0.0",
					category: "postprocess",
					trigger: "auto",
					usedIn: ["dotz 이미지 생성"],
					kinds: ["image"],
					entry: "index.sh",
					runtime: "sh",
					enabled: true,
					installDir: pluginDir,
				}],
			}),
			"utf8",
		);

		const input = `결과\n[file] ${origFile}`;
		const output = await postprocessMediaLines(input, dataDir, { timeoutMs: 250 });
		expect(output).toBe(input);
		const postDir = join(dataDir, "flow", "postprocessed");
		const leftovers = existsSync(postDir) ? new Bun.Glob("*").scanSync({ cwd: postDir }).toArray() : [];
		expect(leftovers).toEqual([]);
	});

	test("rejects 0-byte output and cleans up partial output on failure or outside path", async () => {
		const dataDir = makeTempDir("dotz-media-zero-");
		const srcDir = makeTempDir("dotz-media-src-");
		const origFile = join(srcDir, "zero.png");
		writeFileSync(origFile, "RAW_ZERO", "utf8");

		installPlugin(dataDir, {
			id: "zero-filter",
			usedIn: ["dotz 이미지 생성"],
			kinds: ["image"],
			script: `
import { writeFileSync } from "node:fs";
const payload = JSON.parse(await new Response(Bun.stdin).text());
writeFileSync(payload.outputPath, "");
process.stdout.write(JSON.stringify({ ok: true, outputPath: payload.outputPath }) + "\\n");
`,
		});

		const input = `결과\n[file] ${origFile}`;
		expect(await postprocessMediaLines(input, dataDir)).toBe(input);
		const postDir = join(dataDir, "flow", "postprocessed");
		expect(new Bun.Glob("*").scanSync({ cwd: postDir }).toArray()).toEqual([]);

		const escapeDataDir = makeTempDir("dotz-media-escape-");
		const outsideFile = join(srcDir, "outside.png");
		writeFileSync(outsideFile, "OUTSIDE_BYTES", "utf8");
		installPlugin(escapeDataDir, {
			id: "escape-filter",
			usedIn: ["dotz 이미지 생성"],
			kinds: ["image"],
			script: `
import { writeFileSync } from "node:fs";
const payload = JSON.parse(await new Response(Bun.stdin).text());
writeFileSync(payload.outputPath, "PARTIAL");
process.stdout.write(JSON.stringify({ ok: true, outputPath: ${JSON.stringify(outsideFile)} }) + "\\n");
`,
		});
		expect(await postprocessMediaLines(input, escapeDataDir)).toBe(input);
		expect(new Bun.Glob("*").scanSync({ cwd: join(escapeDataDir, "flow", "postprocessed") }).toArray()).toEqual([]);
		expect(readFileSync(outsideFile, "utf8")).toBe("OUTSIDE_BYTES");
	});

	test("does not toggle fence state on single-line inline triple-backtick code", async () => {
		const dataDir = makeTempDir("dotz-media-inline-");
		const srcDir = makeTempDir("dotz-media-src-");
		const origFile = join(srcDir, "inline.png");
		writeFileSync(origFile, "INLINE_RAW", "utf8");

		installPlugin(dataDir, {
			id: "tone-enhancer",
			usedIn: ["dotz 이미지 생성"],
			kinds: ["image"],
			config: { tag: "ok" },
			script: STAMP_PLUGIN_SCRIPT,
		});

		const input = `\`\`\`inline\`\`\`\n[file] ${origFile}`;
		const output = await postprocessMediaLines(input, dataDir);
		expect(output).not.toBe(input);
		expect(output).toContain("tone-enhancer-");
	});

	test("skips non-Flow local videos for Flow+dotz-image plugins while still processing Flow videos and local images", async () => {
		const dataDir = makeTempDir("dotz-media-scope-");
		const scratchDir = makeTempDir("dotz-media-scratch-");
		const localVideo = join(scratchDir, "render-clip.mp4");
		const localImage = join(scratchDir, "gen-frame.png");
		const flowVideoDir = join(dataDir, "flow", "projects", "p1");
		mkdirSync(flowVideoDir, { recursive: true });
		const flowVideo = join(flowVideoDir, "clip.mp4");
		writeFileSync(localVideo, "LOCAL_RENDER_MP4", "utf8");
		writeFileSync(localImage, "LOCAL_IMAGE_PNG", "utf8");
		writeFileSync(flowVideo, "FLOW_VIDEO_MP4", "utf8");

		installPlugin(dataDir, {
			id: "flow-watermark-cleaner",
			usedIn: ["Google Flow 이미지·영상", "dotz 이미지 생성"],
			kinds: ["image", "video"],
			config: { tag: "clean" },
			script: STAMP_PLUGIN_SCRIPT,
		});

		const localVideoInput = `[file] ${localVideo}`;
		expect(await postprocessMediaLines(localVideoInput, dataDir)).toBe(localVideoInput);

		const localImageOut = await postprocessMediaLines(`[file] ${localImage}`, dataDir);
		expect(localImageOut).toContain("flow-watermark-cleaner-");

		const flowVideoOut = await postprocessMediaLines(`[file] ${flowVideo}`, dataDir);
		expect(flowVideoOut).toContain("flow-watermark-cleaner-");
	});

	test("reuses cached postprocessed output without re-running the plugin and processes multiple files concurrently", async () => {
		const dataDir = makeTempDir("dotz-media-cache-");
		const srcDir = makeTempDir("dotz-media-src-");
		const countFile = join(srcDir, "runs.log");
		const f1 = join(srcDir, "a.png");
		const f2 = join(srcDir, "b.png");
		writeFileSync(f1, "IMG_A", "utf8");
		writeFileSync(f2, "IMG_B", "utf8");

		const activeDir = join(srcDir, "active");
		mkdirSync(activeDir, { recursive: true });
		const concurrentFlag = join(srcDir, "saw-concurrent");

		installPlugin(dataDir, {
			id: "counting-filter",
			usedIn: ["dotz 이미지 생성"],
			kinds: ["image"],
			script: `
import { appendFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const payload = JSON.parse(await new Response(Bun.stdin).text());
const marker = join(${JSON.stringify(activeDir)}, basename(payload.sourcePath) + "." + process.pid);
writeFileSync(marker, "1");
appendFileSync(${JSON.stringify(countFile)}, payload.sourcePath + "\\n");
const deadline = Date.now() + 1500;
while (Date.now() < deadline) {
	if (readdirSync(${JSON.stringify(activeDir)}).length >= 2) {
		writeFileSync(${JSON.stringify(concurrentFlag)}, "yes");
		break;
	}
	await Bun.sleep(0);
}
const src = readFileSync(payload.sourcePath, "utf8");
writeFileSync(payload.outputPath, src + ":cached", "utf8");
rmSync(marker, { force: true });
process.stdout.write(JSON.stringify({ ok: true, outputPath: payload.outputPath }) + "\\n");
`,
		});

		const input = `[file] ${f1}\n[file] ${f2}`;
		const first = await postprocessMediaLines(input, dataDir);
		expect(first).not.toBe(input);
		expect(existsSync(concurrentFlag)).toBe(true);
		expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(2);

		const second = await postprocessMediaLines(input, dataDir);
		expect(second).toBe(first);
		expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(2);
	});
});
