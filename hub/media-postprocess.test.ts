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
});
