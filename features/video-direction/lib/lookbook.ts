import { join } from "node:path";
import type { CharacterModeId, DesignFormatId, FlowStyleId, PlatformId, StackId } from "./catalog.ts";
import { recommendDirection, type RecommendInput } from "./recommend.ts";
import { loadJson, normalizeSlug, resolveRepoRoot, videoDirectionRoot, writeAtomic } from "./store.ts";

export type LookbookFrame = {
	index: number;
	label: string;
	format: DesignFormatId;
	characterMode: CharacterModeId;
	stack: StackId;
	flowStyle?: FlowStyleId;
	aspect: "16:9" | "9:16" | "1:1";
	title: string;
	prompt: string;
	status: "planned" | "rendered" | "failed";
	imagePath?: string;
	projectId?: string;
	assetId?: string;
	error?: string;
	renderedAt?: string;
};

export type LookbookRecord = {
	slug: string;
	topic: string;
	platform: PlatformId;
	durationSec: number;
	aspect: "16:9" | "9:16" | "1:1";
	decisionCardMarkdown: string;
	frames: LookbookFrame[];
	createdAt: string;
	updatedAt: string;
};

export type LookbookRenderRequest = {
	slug: string;
	frame: LookbookFrame;
	command: string[];
};

export type LookbookRenderResult = {
	ok: boolean;
	imagePath?: string;
	projectId?: string;
	assetId?: string;
	error?: string;
};

export type LookbookRunner = (req: LookbookRenderRequest) => Promise<LookbookRenderResult>;

export type RenderLookbookOutput = {
	ok: boolean;
	dryRun: boolean;
	lookbook: LookbookRecord;
	commands: string[][];
	renderedCount: number;
	failedCount: number;
	files: string[];
};

function lookbookPath(dataDir: string, slug: string): string {
	return join(videoDirectionRoot(dataDir), "lookbooks", `${normalizeSlug(slug, "lookbook slug")}.json`);
}

export function getLookbook(dataDir: string, slug: string): LookbookRecord | null {
	try {
		const parsed = loadJson<LookbookRecord>(lookbookPath(dataDir, slug));
		if (!parsed || typeof parsed.slug !== "string" || !Array.isArray(parsed.frames)) return null;
		return parsed;
	} catch {
		return null;
	}
}

export function planLookbook(dataDir: string, opts: RecommendInput & { slug: string }): LookbookRecord {
	const slug = normalizeSlug(opts.slug, "lookbook slug");
	const rec = recommendDirection(opts);
	const now = new Date().toISOString();
	const frames: LookbookFrame[] = rec.candidates.map(c => ({
		index: c.rank,
		label: c.label,
		format: c.format,
		characterMode: c.characterMode,
		stack: c.stack,
		...(c.flowStyle ? { flowStyle: c.flowStyle } : {}),
		aspect: c.aspect,
		title: c.lookbookTitle,
		prompt: c.lookbookPrompt,
		status: "planned",
	}));
	const record: LookbookRecord = {
		slug,
		topic: rec.topic,
		platform: rec.platform.id,
		durationSec: rec.durationSec,
		aspect: rec.platform.aspect,
		decisionCardMarkdown: rec.decisionCardMarkdown,
		frames,
		createdAt: now,
		updatedAt: now,
	};
	writeAtomic(lookbookPath(dataDir, slug), `${JSON.stringify(record, null, 2)}\n`);
	return record;
}

function buildFlowCommand(repoRoot: string, frame: LookbookFrame): string[] {
	const flowBin = join(repoRoot, "features", "flow-studio", "bin", "flow.ts");
	const cmd = [
		"bun",
		flowBin,
		"generate",
		"--kind",
		"image",
		"--title",
		frame.title,
		"--aspect",
		frame.aspect,
		"--text",
		frame.prompt,
		"--count",
		"1",
		"--json",
	];
	if (frame.flowStyle) cmd.push("--video-style", frame.flowStyle);
	return cmd;
}

function parseFlowJson(stdout: string): Record<string, unknown> | null {
	const start = stdout.indexOf("{");
	const end = stdout.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		return JSON.parse(stdout.slice(start, end + 1)) as Record<string, unknown>;
	} catch {
		return null;
	}
}

function createFlowLookbookRunner(dataDir: string, timeoutMs = 180_000): LookbookRunner {
	return async req => {
		const proc = Bun.spawnSync(req.command, {
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, DOTZ_DIR: dataDir },
			timeout: timeoutMs,
		});
		const stdout = proc.stdout ? Buffer.from(proc.stdout).toString("utf8") : "";
		const stderr = proc.stderr ? Buffer.from(proc.stderr).toString("utf8") : "";
		const parsed = parseFlowJson(stdout);
		if (proc.exitCode === 0 && parsed && parsed.ok === true && typeof parsed.deliveredPath === "string") {
			return {
				ok: true,
				imagePath: parsed.deliveredPath,
				projectId: typeof parsed.projectId === "string" ? parsed.projectId : undefined,
				assetId:
					parsed.asset && typeof (parsed.asset as Record<string, unknown>).assetId === "string"
						? ((parsed.asset as Record<string, unknown>).assetId as string)
						: undefined,
			};
		}
		const msg =
			(parsed && typeof parsed.message === "string" ? parsed.message : undefined) ??
			(stderr.trim() || stdout.trim() || `flow.ts exited with code ${proc.exitCode}`);
		return { ok: false, error: msg };
	};
}

export async function renderLookbook(
	dataDir: string,
	slug: string,
	opts: { dryRun?: boolean; force?: boolean; repoRoot?: string; runner?: LookbookRunner } = {},
): Promise<RenderLookbookOutput> {
	const current = getLookbook(dataDir, slug);
	if (!current) throw new Error(`시안 룩북을 찾을 수 없어요: ${slug} (먼저 lookbook plan을 실행하세요)`);
	const repoRoot = opts.repoRoot ?? resolveRepoRoot(import.meta.dir);
	const commands = current.frames.map(f => buildFlowCommand(repoRoot, f));

	if (opts.dryRun) {
		return {
			ok: true,
			dryRun: true,
			lookbook: current,
			commands,
			renderedCount: 0,
			failedCount: 0,
			files: [],
		};
	}

	const runner = opts.runner ?? createFlowLookbookRunner(dataDir);
	const nextFrames: LookbookFrame[] = [];
	const files: string[] = [];
	let renderedCount = 0;
	let failedCount = 0;

	for (let i = 0; i < current.frames.length; i++) {
		const frame = current.frames[i]!;
		if (frame.status === "rendered" && frame.imagePath && !opts.force) {
			nextFrames.push(frame);
			files.push(frame.imagePath);
			renderedCount++;
			continue;
		}
		const res = await runner({ slug: current.slug, frame, command: commands[i]! });
		if (res.ok && res.imagePath) {
			const updated: LookbookFrame = {
				...frame,
				status: "rendered",
				imagePath: res.imagePath,
				...(res.projectId ? { projectId: res.projectId } : {}),
				...(res.assetId ? { assetId: res.assetId } : {}),
				error: undefined,
				renderedAt: new Date().toISOString(),
			};
			nextFrames.push(updated);
			files.push(res.imagePath);
			renderedCount++;
		} else {
			nextFrames.push({
				...frame,
				status: "failed",
				error: res.error ?? "lookbook frame render failed",
			});
			failedCount++;
		}
	}

	const updatedRecord: LookbookRecord = {
		...current,
		frames: nextFrames,
		updatedAt: new Date().toISOString(),
	};
	writeAtomic(lookbookPath(dataDir, current.slug), `${JSON.stringify(updatedRecord, null, 2)}\n`);
	return {
		ok: failedCount === 0,
		dryRun: false,
		lookbook: updatedRecord,
		commands,
		renderedCount,
		failedCount,
		files,
	};
}
