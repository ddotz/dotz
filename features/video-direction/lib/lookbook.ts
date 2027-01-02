import { existsSync } from "node:fs";
import { join } from "node:path";
import { getPlatformSpec, getStackSpec, isCharacterMode, isDesignFormat, isFlowStyle, isPlatform, isStack } from "./catalog.ts";
import type { CharacterModeId, DesignFormatId, FlowStyleId, PlatformId, StackId } from "./catalog.ts";
import type { VideoEnvReport } from "./env.ts";
import { buildExtraPath, loadJson, normalizeSlug, resolveRepoRoot, videoDirectionRoot, writeAtomic } from "./store.ts";
import { auditVideoPromptUnslop } from "./unslop.ts";

export type LookbookPreviewMode = "flow-image" | "code-preview";

export type LookbookFrameInput = {
	label: string;
	format: string;
	characterMode: string;
	stack: string;
	flowStyle?: string;
	previewMode?: LookbookPreviewMode;
	title?: string;
	prompt: string;
};

export type LookbookFrame = {
	index: number;
	label: string;
	format: DesignFormatId;
	characterMode: CharacterModeId;
	stack: StackId;
	previewMode: LookbookPreviewMode;
	flowStyle?: FlowStyleId;
	aspect: "16:9" | "9:16" | "1:1";
	title: string;
	prompt: string;
	promptWarnings?: string[];
	status: "planned" | "rendered" | "skipped-code-preview" | "failed";
	imagePath?: string;
	projectId?: string;
	assetId?: string;
	error?: string;
	reason?: string;
	exitCode?: number;
	renderedAt?: string;
};

export type LookbookRecord = {
	slug: string;
	topic: string;
	platform: PlatformId;
	durationSec: number;
	aspect: "16:9" | "9:16" | "1:1";
	decisionCardMarkdown?: string;
	frames: LookbookFrame[];
	createdAt: string;
	updatedAt: string;
};

export type CreateLookbookInput = {
	slug: string;
	topic: string;
	platform: string;
	durationSec?: number;
	decisionCardMarkdown?: string;
	env?: VideoEnvReport;
	overwrite?: boolean;
	frames: LookbookFrameInput[];
};

export type CreateLookbookResult = {
	lookbook: LookbookRecord;
	warnings: string[];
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
	reason?: string;
	exitCode?: number;
};

export type LookbookRunner = (req: LookbookRenderRequest) => Promise<LookbookRenderResult>;

export type RenderLookbookOutput = {
	ok: boolean;
	dryRun: boolean;
	lookbook: LookbookRecord;
	commands: string[][];
	renderedCount: number;
	skippedCodeFrames: { index: number; stack: StackId; guidance: string }[];
	failedCount: number;
	files: string[];
};

const FLOW_STYLE_TO_IMAGE_STYLE: Record<FlowStyleId, "photoreal" | "editorial" | "illustration" | "3d"> = {
	anime_feature: "illustration",
	webtoon_motion: "illustration",
	pixar_3d: "3d",
	clay_stopmotion: "3d",
	luxury_cf: "editorial",
	editorial_docu: "editorial",
	k_drama_cinema: "photoreal",
	cyber_neon: "photoreal",
	vintage_analog: "photoreal",
	viral_shorts_pop: "photoreal",
};

const TECH_JARGON_RE =
	/\b(Remotion|ReelForge|edge-tts|Strip\s*QC|ffmpeg|ffprobe|Motion\s*Canvas|Manim|Three\.js|Blender|useCurrentFrame|loudnorm|yuv420p|flow-studio|hybrid-flow(?:-[a-z]+)?|code-[a-z-]*|hyperframes|Nano\s*Banana|Veo|1fps|WebGL|GLSL|bpy|R3F|EEVEE|Cycles|pycairo|Pillow|Pyxel|matplotlib|LaTeX|After\s*Effects|GSAP)\b/gi;
const HANGUL_RE = /[\uAC00-\uD7A3\u3131-\u318E]/;

export function inspectLookbookPrompt(prompt: string): string[] {
	const warnings: string[] = [];
	const jargonHits = [...new Set([...prompt.matchAll(TECH_JARGON_RE)].map(m => m[0]))];
	if (jargonHits.length > 0) {
		warnings.push(`스택·기술 용어가 이미지 프롬프트에 섞여 있어요: ${jargonHits.join(", ")}`);
	}
	if (HANGUL_RE.test(prompt)) {
		warnings.push("한글이 이미지 프롬프트에 포함되어 있어요 (Flow 시안 프롬프트는 순수 영문 시각 묘사 권장)");
	}
	const unslop = auditVideoPromptUnslop(prompt, { checkPhysicalGrounding: true });
	for (const issue of unslop.issues) {
		warnings.push(`[${issue.code}] ${issue.message}`);
	}
	return warnings;
}

export function buildLookbookDecisionCard(
	frames: readonly LookbookFrame[],
	opts: {
		topic?: string;
		platform?: PlatformId;
		env?: VideoEnvReport;
		customMarkdown?: string;
	} = {},
): string {
	const readySet = opts.env ? new Set<StackId>(opts.env.readyStacks) : null;
	const setupMap = opts.env
		? new Map<StackId, string>(opts.env.setupNeededStacks.map(item => [item.stack, item.reasons.join(" / ")]))
		: null;

	const cardLines: string[] = [];
	const custom = opts.customMarkdown?.trim();
	if (custom) {
		cardLines.push(custom);
	} else {
		const platformName = opts.platform ? getPlatformSpec(opts.platform).nameKo : "";
		const title = opts.topic ? `### 시안 비교 카드 — ${opts.topic}${platformName ? ` (${platformName})` : ""}` : "### 시안 비교 카드";
		cardLines.push(title);
	}

	const summaryLines: string[] = [];
	for (const frame of frames) {
		const spec = getStackSpec(frame.stack);
		const readiness = readySet
			? readySet.has(frame.stack)
				? "즉시 실행 가능"
				: `설치 필요(${setupMap?.get(frame.stack) ?? "환경 확인 필요"})`
			: frame.previewMode === "flow-image"
				? "Flow 시안 즉시 생성"
				: "코드 3프레임 사전 렌더";
		summaryLines.push(
			`- **#${frame.index} ${frame.label}** (${spec.nameKo} · ${readiness}) — ${spec.visualCeiling} / ${spec.motionProfile}`,
		);
		summaryLines.push(
			`  강점: ${spec.whenToUse} · 한계: ${spec.notFor.slice(0, 2).join(", ")}`,
		);
	}

	if (custom) {
		cardLines.push("", "#### 후보별 스택 능력·한계·준비 상태", ...summaryLines);
	} else {
		cardLines.push(...summaryLines);
	}
	return cardLines.join("\n");
}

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

export function createLookbook(dataDir: string, input: CreateLookbookInput): CreateLookbookResult {
	const slug = normalizeSlug(input.slug, "lookbook slug");
	const file = lookbookPath(dataDir, slug);
	if (existsSync(file) && !input.overwrite) {
		throw new Error(`이미 존재하는 시안 룩북이에요: ${slug} (--overwrite로 덮어쓰거나 다른 --slug를 사용하세요)`);
	}
	const topic = typeof input.topic === "string" ? input.topic.trim() : "";
	if (!topic) throw new Error("lookbook create requires --topic");
	if (!isPlatform(input.platform)) {
		throw new Error(`지원하지 않는 platform이에요: "${input.platform}" (youtube | shorts | reels | square)`);
	}
	if (input.durationSec !== undefined && (!Number.isFinite(input.durationSec) || input.durationSec <= 0)) {
		throw new Error(`유효하지 않은 --duration 값이에요: ${input.durationSec} (양의 숫자 초 단위 필요)`);
	}
	if (!Array.isArray(input.frames) || input.frames.length === 0 || input.frames.length > 6) {
		throw new Error("lookbook create requires 1~6 frames");
	}

	const platform = getPlatformSpec(input.platform);
	const durationSec = input.durationSec !== undefined ? Math.round(input.durationSec) : 60;
	const now = new Date().toISOString();
	const allWarnings: string[] = [];

	const frames: LookbookFrame[] = input.frames.map((raw, idx) => {
		const index = idx + 1;
		if (!raw || typeof raw !== "object") {
			throw new Error(`frame #${index}: 프레임 항목은 JSON 객체여야 해요`);
		}
		if (typeof raw.label !== "string" || !raw.label.trim()) {
			throw new Error(`frame #${index}: label은 비어 있지 않은 문자열이어야 해요`);
		}
		if (typeof raw.format !== "string" || !isDesignFormat(raw.format)) {
			throw new Error(`frame #${index}: 지원하지 않는 format "${String(raw.format)}"`);
		}
		if (typeof raw.characterMode !== "string" || !isCharacterMode(raw.characterMode)) {
			throw new Error(`frame #${index}: 지원하지 않는 characterMode "${String(raw.characterMode)}"`);
		}
		if (typeof raw.stack !== "string" || !isStack(raw.stack)) {
			throw new Error(`frame #${index}: 지원하지 않는 stack "${String(raw.stack)}"`);
		}
		if (raw.flowStyle !== undefined) {
			if (typeof raw.flowStyle !== "string" || (raw.flowStyle !== "" && !isFlowStyle(raw.flowStyle))) {
				throw new Error(`frame #${index}: 지원하지 않는 flowStyle "${String(raw.flowStyle)}"`);
			}
		}
		if (raw.previewMode !== undefined && raw.previewMode !== "flow-image" && raw.previewMode !== "code-preview") {
			throw new Error(`frame #${index}: 지원하지 않는 previewMode "${String(raw.previewMode)}" (flow-image | code-preview)`);
		}
		if (raw.title !== undefined && typeof raw.title !== "string") {
			throw new Error(`frame #${index}: title은 문자열이어야 해요`);
		}
		if (raw.prompt !== undefined && typeof raw.prompt !== "string") {
			throw new Error(`frame #${index}: prompt는 문자열이어야 해요`);
		}

		const label = raw.label.trim();
		const stackSpec = getStackSpec(raw.stack);
		const defaultMode: LookbookPreviewMode =
			stackSpec.family === "ai-studio" || stackSpec.family === "hybrid" ? "flow-image" : "code-preview";
		const previewMode: LookbookPreviewMode = raw.previewMode ?? defaultMode;
		const prompt = (raw.prompt ?? "").trim();
		if (previewMode === "flow-image" && !prompt) {
			throw new Error(`frame #${index}: flow-image 프레임은 영문 prompt가 필요해요`);
		}

		const promptWarnings = previewMode === "flow-image" ? inspectLookbookPrompt(prompt) : [];
		for (const w of promptWarnings) {
			allWarnings.push(`#${index} (${label}): ${w}`);
		}

		return {
			index,
			label,
			format: raw.format,
			characterMode: raw.characterMode,
			stack: raw.stack,
			previewMode,
			...(raw.flowStyle ? { flowStyle: raw.flowStyle as FlowStyleId } : {}),
			aspect: platform.aspect,
			title: (raw.title ?? `${topic} 시안 ${index} (${label})`).trim().slice(0, 64),
			prompt,
			...(promptWarnings.length > 0 ? { promptWarnings } : {}),
			status: previewMode === "code-preview" ? "skipped-code-preview" : "planned",
		};
	});

	const decisionCardMarkdown = buildLookbookDecisionCard(frames, {
		topic,
		platform: platform.id,
		env: input.env,
		customMarkdown: input.decisionCardMarkdown,
	});

	const record: LookbookRecord = {
		slug,
		topic,
		platform: platform.id,
		durationSec,
		aspect: platform.aspect,
		decisionCardMarkdown,
		frames,
		createdAt: now,
		updatedAt: now,
	};
	writeAtomic(file, `${JSON.stringify(record, null, 2)}\n`);
	return { lookbook: record, warnings: allWarnings };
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
	if (frame.flowStyle) {
		cmd.push("--style", FLOW_STYLE_TO_IMAGE_STYLE[frame.flowStyle]);
		cmd.push("--video-style", frame.flowStyle);
	}
	return cmd;
}

export function parseFlowJson(stdout: string): Record<string, unknown> | null {
	const trimmed = stdout.trim();
	if (!trimmed) return null;
	const end = trimmed.lastIndexOf("}");
	if (end < 0) return null;
	for (let pos = trimmed.lastIndexOf("{", end); pos >= 0; pos = trimmed.lastIndexOf("{", pos - 1)) {
		if (pos > 0 && trimmed[pos - 1] !== "\n" && trimmed[pos - 1] !== "\r") continue;
		try {
			const parsed = JSON.parse(trimmed.slice(pos, end + 1)) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			continue;
		}
	}
	for (let pos = trimmed.lastIndexOf("{", end); pos >= 0; pos = trimmed.lastIndexOf("{", pos - 1)) {
		try {
			const parsed = JSON.parse(trimmed.slice(pos, end + 1)) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			continue;
		}
	}
	return null;
}

async function readCappedStream(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
	if (!stream) return "";
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	const chunks: string[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			const text = decoder.decode(value, { stream: true });
			chunks.push(text);
			total += value.byteLength;
			while (total > maxBytes && chunks.length > 1) {
				const dropped = chunks.shift()!;
				total -= Buffer.byteLength(dropped, "utf8");
			}
		}
		const tail = decoder.decode();
		if (tail) chunks.push(tail);
	} finally {
		reader.releaseLock();
	}
	const joined = chunks.join("");
	return joined.length > maxBytes ? joined.slice(-maxBytes) : joined;
}

function createFlowLookbookRunner(dataDir: string, timeoutMs = 180_000): LookbookRunner {
	const extraPath = buildExtraPath();
	return async req => {
		const proc = Bun.spawn(req.command, {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, DOTZ_DIR: dataDir, PATH: extraPath },
			timeout: timeoutMs,
			killSignal: "SIGTERM",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			readCappedStream(proc.stdout, 512 * 1024),
			readCappedStream(proc.stderr, 64 * 1024),
			proc.exited,
		]);
		if (proc.signalCode === "SIGTERM") {
			return {
				ok: false,
				error: `flow.ts 타임아웃 (${Math.round(timeoutMs / 1000)}초 초과, SIGTERM 종료)`,
				reason: "timeout",
				exitCode,
			};
		}
		const parsed = parseFlowJson(stdout);
		if (exitCode === 0 && parsed && parsed.ok === true && typeof parsed.deliveredPath === "string") {
			return {
				ok: true,
				imagePath: parsed.deliveredPath,
				projectId: typeof parsed.projectId === "string" ? parsed.projectId : undefined,
				assetId:
					parsed.asset && typeof (parsed.asset as Record<string, unknown>).assetId === "string"
						? ((parsed.asset as Record<string, unknown>).assetId as string)
						: undefined,
				exitCode,
			};
		}
		const reason = parsed && typeof parsed.reason === "string" ? parsed.reason : undefined;
		const parsedMsg =
			(parsed && typeof parsed.error === "string" ? parsed.error : undefined) ??
			(parsed && typeof parsed.message === "string" ? parsed.message : undefined) ??
			reason;
		const msg = parsedMsg ?? (stderr.trim() || stdout.trim() || `flow.ts exited with code ${exitCode}`);
		return {
			ok: false,
			error: msg,
			...(reason ? { reason } : {}),
			exitCode,
		};
	};
}

export async function renderLookbook(
	dataDir: string,
	slug: string,
	opts: { dryRun?: boolean; force?: boolean; frame?: number; repoRoot?: string; runner?: LookbookRunner } = {},
): Promise<RenderLookbookOutput> {
	const current = getLookbook(dataDir, slug);
	if (!current) throw new Error(`시안 룩북을 찾을 수 없어요: ${slug} (먼저 lookbook create를 실행하세요)`);
	if (opts.frame !== undefined && (!Number.isInteger(opts.frame) || opts.frame < 1 || opts.frame > current.frames.length)) {
		throw new Error(`유효하지 않은 --frame 번호예요: ${opts.frame} (1~${current.frames.length})`);
	}

	const repoRoot = opts.repoRoot ?? resolveRepoRoot(import.meta.dir);
	const isTargeted = (f: LookbookFrame) => opts.frame === undefined || f.index === opts.frame;
	const isCached = (f: LookbookFrame) =>
		f.status === "rendered" && Boolean(f.imagePath) && existsSync(f.imagePath!) && !opts.force;
	const skippedCodeFrames: { index: number; stack: StackId; guidance: string }[] = [];
	const commands: string[][] = [];
	const frameCommands = new Map<number, string[]>();

	for (const frame of current.frames) {
		if (!isTargeted(frame)) continue;
		if (frame.previewMode === "code-preview") {
			skippedCodeFrames.push({
				index: frame.index,
				stack: frame.stack,
				guidance: `${frame.stack} 스택은 Flow AI 가짜 시안 대신 실제 코드로 시작·중간·끝 3프레임 PNG를 사전 렌더해 검수하세요`,
			});
		} else if (!isCached(frame)) {
			const cmd = buildFlowCommand(repoRoot, frame);
			commands.push(cmd);
			frameCommands.set(frame.index, cmd);
		}
	}

	if (opts.dryRun) {
		return {
			ok: true,
			dryRun: true,
			lookbook: current,
			commands,
			renderedCount: 0,
			skippedCodeFrames,
			failedCount: 0,
			files: [],
		};
	}

	const runner = opts.runner ?? createFlowLookbookRunner(dataDir);
	const nextFrames: LookbookFrame[] = current.frames.map(f => ({ ...f }));
	const files: string[] = [];
	let renderedCount = 0;
	let failedCount = 0;
	let dirty = false;
	let latestRecord = current;
	const file = lookbookPath(dataDir, current.slug);

	const persist = (): LookbookRecord => {
		const updatedRecord: LookbookRecord = {
			...current,
			frames: nextFrames,
			updatedAt: new Date().toISOString(),
		};
		writeAtomic(file, `${JSON.stringify(updatedRecord, null, 2)}\n`);
		latestRecord = updatedRecord;
		dirty = false;
		return updatedRecord;
	};

	for (let idx = 0; idx < nextFrames.length; idx++) {
		const frame = nextFrames[idx]!;
		if (!isTargeted(frame)) continue;
		if (frame.previewMode === "code-preview") {
			if (frame.status !== "skipped-code-preview") {
				nextFrames[idx] = { ...frame, status: "skipped-code-preview" };
				dirty = true;
			}
			continue;
		}
		if (isCached(frame)) {
			files.push(frame.imagePath!);
			renderedCount++;
			continue;
		}
		const cmd = frameCommands.get(frame.index) ?? buildFlowCommand(repoRoot, frame);
		const res = await runner({ slug: current.slug, frame, command: cmd });
		if (res.ok && res.imagePath) {
			nextFrames[idx] = {
				...frame,
				status: "rendered",
				imagePath: res.imagePath,
				...(res.projectId ? { projectId: res.projectId } : {}),
				...(res.assetId ? { assetId: res.assetId } : {}),
				error: undefined,
				reason: undefined,
				exitCode: res.exitCode,
				renderedAt: new Date().toISOString(),
			};
			files.push(res.imagePath);
			renderedCount++;
		} else {
			nextFrames[idx] = {
				...frame,
				status: "failed",
				error: res.error ?? "lookbook frame render failed",
				...(res.reason ? { reason: res.reason } : {}),
				...(res.exitCode !== undefined ? { exitCode: res.exitCode } : {}),
			};
			failedCount++;
		}
		persist();
	}

	const finalRecord = dirty ? persist() : latestRecord;
	return {
		ok: failedCount === 0,
		dryRun: false,
		lookbook: finalRecord,
		commands,
		renderedCount,
		skippedCodeFrames,
		failedCount,
		files,
	};
}
