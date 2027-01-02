import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StackId } from "./catalog.ts";
import { buildExtraPath } from "./store.ts";

export type ToolName = "ffmpeg" | "ffprobe" | "python3" | "bun" | "node" | "npx" | "aside" | "blender" | "manim";

export type ToolProbe = {
	available: boolean;
	path: string | null;
};

export type FeatureProbe = {
	enabled: boolean;
	cliExists: boolean;
	installed: boolean;
	ready: boolean;
	reason?: string;
	note?: string;
};

export type SetupNeededStack = {
	stack: StackId;
	reasons: string[];
};

export type VideoEnvReport = {
	tools: Record<ToolName, ToolProbe>;
	features: {
		flowStudio: FeatureProbe;
		reelforge: FeatureProbe;
	};
	readyStacks: StackId[];
	setupNeededStacks: SetupNeededStack[];
	stackNotes: Partial<Record<StackId, string>>;
	summaryLines: string[];
};

export type ProbeEnvOptions = {
	whichFn?: (bin: string) => string | null;
	existsFn?: (path: string) => boolean;
	readFileFn?: (path: string) => string | null;
};

const TOOL_NAMES: readonly ToolName[] = [
	"ffmpeg",
	"ffprobe",
	"python3",
	"bun",
	"node",
	"npx",
	"aside",
	"blender",
	"manim",
];

const VALID_TRIGGERS = new Set([
	"메시지 도착",
	"정해진 시각",
	"변화 감지",
	"도구 실행 직전",
	"워커 생성 시",
	"턴 끝",
	"답장 전송 전",
	"항상(프롬프트)",
]);

const VALID_APPLIES = new Set(["orchestrator", "lanes", "workers", "all"]);
const REQUIRED_FM_KEYS = ["name", "what", "trigger", "stage"] as const;

function defaultReadFile(filePath: string): string | null {
	try {
		return readFileSync(filePath, "utf8");
	} catch {
		return null;
	}
}

function parseFeatureFrontmatter(content: string | null): { enabled: boolean } | null {
	if (!content) return null;
	const fm = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
	if (!fm) return null;
	const meta: Record<string, string> = {};
	let inDeny = false;
	for (const raw of (fm[1] ?? "").split("\n")) {
		const line = raw.replace(/\r$/, "");
		if (inDeny) {
			if (/^\s+-\s+.*\S\s*$/.test(line) || !line.trim()) continue;
			inDeny = false;
		}
		const kv = /^([\w-]+):\s*(.*)$/.exec(line);
		if (!kv) continue;
		if (kv[1] === "deny") {
			inDeny = true;
			continue;
		}
		meta[kv[1]!] = (kv[2] ?? "").trim().replace(/^(["'])([\s\S]*)\1$/, "$2");
	}
	for (const key of REQUIRED_FM_KEYS) {
		if (!meta[key]) return null;
	}
	if (!VALID_TRIGGERS.has(meta.trigger!)) return null;
	const applies = meta.applies_to || "all";
	if (!VALID_APPLIES.has(applies)) return null;
	if (meta.enabled !== undefined && !/^(true|false)$/.test(meta.enabled)) return null;
	return { enabled: meta.enabled !== "false" };
}

function resolveFeatureEnabled(
	dataDir: string,
	repoRoot: string,
	featureId: string,
	existsFn: (path: string) => boolean,
	readFileFn: (path: string) => string | null,
): boolean {
	const personalMd = join(dataDir, "features", featureId, "feature.md");
	if (existsFn(personalMd)) {
		const parsed = parseFeatureFrontmatter(readFileFn(personalMd));
		if (parsed !== null) return parsed.enabled;
	}

	const shippedMd = join(repoRoot, "features", featureId, "feature.md");
	if (existsFn(shippedMd)) {
		const parsed = parseFeatureFrontmatter(readFileFn(shippedMd));
		if (parsed !== null) return parsed.enabled;
	}

	return false;
}

function checkStack(
	stack: StackId,
	checks: readonly { ok: boolean; reason: string }[],
	readyStacks: StackId[],
	setupNeededStacks: SetupNeededStack[],
): void {
	const reasons = checks.filter(c => !c.ok).map(c => c.reason);
	if (reasons.length === 0) {
		readyStacks.push(stack);
	} else {
		setupNeededStacks.push({ stack, reasons });
	}
}

const ENV_CACHE_TTL_MS = 10_000;
const envProbeCache = new Map<string, { at: number; report: VideoEnvReport }>();

export function probeVideoEnv(dataDir: string, repoRoot: string, opts: ProbeEnvOptions = {}): VideoEnvReport {
	const extraPath = buildExtraPath();
	const canCache = !opts.whichFn && !opts.existsFn && !opts.readFileFn;
	const cacheKey = canCache ? `${dataDir}\0${repoRoot}\0${extraPath}` : "";
	if (canCache) {
		const hit = envProbeCache.get(cacheKey);
		if (hit && Date.now() - hit.at < ENV_CACHE_TTL_MS) return hit.report;
	}
	const whichFn = opts.whichFn ?? (bin => Bun.which(bin, { PATH: extraPath }));
	const existsFn = opts.existsFn ?? existsSync;
	const readFileFn = opts.readFileFn ?? defaultReadFile;

	const tools = {} as Record<ToolName, ToolProbe>;
	for (const name of TOOL_NAMES) {
		const resolved = whichFn(name) ?? null;
		tools[name] = { available: Boolean(resolved), path: resolved };
	}

	const flowCliExists = existsFn(join(repoRoot, "features", "flow-studio", "bin", "flow.ts"));
	const flowEnabled = resolveFeatureEnabled(dataDir, repoRoot, "flow-studio", existsFn, readFileFn);
	const flowDataExists = existsFn(join(dataDir, "flow"));
	const flowReady = flowCliExists && flowEnabled;
	const flowReason = !flowCliExists
		? "flow-studio CLI 없음"
		: !flowEnabled
			? "flow-studio 기능 비활성화됨"
			: undefined;
	const flowNote = flowReady && !flowDataExists
		? "첫 실행 전 (<dataDir>/flow 미생성, 실행 시 자동 초기화)"
		: undefined;

	const rfCliExists = existsFn(join(repoRoot, "features", "reelforge", "bin", "reelforge.ts"));
	const rfEnabled = resolveFeatureEnabled(dataDir, repoRoot, "reelforge", existsFn, readFileFn);
	const rfEngineBin = join(dataDir, "reelforge", "engine", "bin", "vf");
	const rfHyperframesBin = join(dataDir, "reelforge", "engine", "node_modules", ".bin", "hyperframes");
	const rfInstalled = existsFn(rfEngineBin) && existsFn(rfHyperframesBin);
	const rfReady = rfCliExists && rfEnabled && rfInstalled;
	const rfReasons: string[] = [];
	if (!rfCliExists) rfReasons.push("reelforge CLI 없음");
	if (!rfEnabled) rfReasons.push("reelforge 기능 비활성화됨");
	if (!rfInstalled) rfReasons.push("reelforge 엔진 미설치 (bun features/reelforge/bin/onboard.ts)");

	const features = {
		flowStudio: {
			enabled: flowEnabled,
			cliExists: flowCliExists,
			installed: flowDataExists,
			ready: flowReady,
			...(flowReason ? { reason: flowReason } : {}),
			...(flowNote ? { note: flowNote } : {}),
		},
		reelforge: {
			enabled: rfEnabled,
			cliExists: rfCliExists,
			installed: rfInstalled,
			ready: rfReady,
			...(rfReasons.length > 0 ? { reason: rfReasons.join(", ") } : {}),
		},
	};

	const readyStacks: StackId[] = [];
	const setupNeededStacks: SetupNeededStack[] = [];

	checkStack("flow-studio", [
		{ ok: features.flowStudio.ready, reason: features.flowStudio.reason ?? "flow-studio 준비 안 됨" },
		{ ok: tools.bun.available, reason: "bun 미설치" },
		{ ok: tools.aside.available, reason: "aside CLI 미설치" },
	], readyStacks, setupNeededStacks);

	checkStack("reelforge", [
		{ ok: features.reelforge.ready, reason: features.reelforge.reason ?? "reelforge 준비 안 됨" },
		{ ok: tools.bun.available, reason: "bun 미설치" },
		{ ok: tools.node.available, reason: "node 미설치" },
		{ ok: tools.ffmpeg.available, reason: "ffmpeg 미설치" },
	], readyStacks, setupNeededStacks);

	checkStack("hybrid-flow-remotion", [
		{ ok: features.flowStudio.ready, reason: features.flowStudio.reason ?? "flow-studio 준비 안 됨" },
		{ ok: tools.bun.available, reason: "bun 미설치" },
		{ ok: tools.aside.available, reason: "aside CLI 미설치" },
		{ ok: tools.node.available, reason: "node 미설치" },
		{ ok: tools.npx.available, reason: "npx 미설치" },
		{ ok: tools.ffmpeg.available, reason: "ffmpeg 미설치" },
	], readyStacks, setupNeededStacks);

	checkStack("hybrid-flow-reelforge", [
		{ ok: features.flowStudio.ready, reason: features.flowStudio.reason ?? "flow-studio 준비 안 됨" },
		{ ok: features.reelforge.ready, reason: features.reelforge.reason ?? "reelforge 준비 안 됨" },
		{ ok: tools.bun.available, reason: "bun 미설치" },
		{ ok: tools.aside.available, reason: "aside CLI 미설치" },
		{ ok: tools.node.available, reason: "node 미설치" },
		{ ok: tools.ffmpeg.available, reason: "ffmpeg 미설치" },
	], readyStacks, setupNeededStacks);

	checkStack("code-python", [
		{ ok: tools.python3.available, reason: "python3 미설치" },
		{ ok: tools.ffmpeg.available, reason: "ffmpeg 미설치" },
	], readyStacks, setupNeededStacks);

	checkStack("code-motion-canvas", [
		{ ok: tools.bun.available, reason: "bun 미설치" },
		{ ok: tools.node.available, reason: "node 미설치" },
		{ ok: tools.npx.available, reason: "npx 미설치" },
		{ ok: tools.ffmpeg.available, reason: "ffmpeg 미설치" },
	], readyStacks, setupNeededStacks);

	checkStack("code-remotion", [
		{ ok: tools.bun.available, reason: "bun 미설치" },
		{ ok: tools.node.available, reason: "node 미설치" },
		{ ok: tools.npx.available, reason: "npx 미설치" },
		{ ok: tools.ffmpeg.available, reason: "ffmpeg 미설치" },
	], readyStacks, setupNeededStacks);

	checkStack("code-threejs", [
		{ ok: tools.bun.available, reason: "bun 미설치" },
		{ ok: tools.ffmpeg.available, reason: "ffmpeg 미설치" },
	], readyStacks, setupNeededStacks);

	checkStack("code-blender", [
		{ ok: tools.blender.available, reason: "blender 미설치" },
		{ ok: tools.ffmpeg.available, reason: "ffmpeg 미설치" },
	], readyStacks, setupNeededStacks);

	const stackNotes: Partial<Record<StackId, string>> = {};
	if (readyStacks.includes("code-python")) {
		stackNotes["code-python"] = tools.manim.available
			? "Manim CLI 준비됨 (칠판 수식 스타일 바로 실행 가능)"
			: "Manim CLI 미설치 (수식 스타일 필요 시 manim + LaTeX 설치; matplotlib/Pillow/Pyxel은 바로 가능)";
	}

	const availableTools = TOOL_NAMES.filter(t => tools[t].available);
	const missingTools = TOOL_NAMES.filter(t => !tools[t].available);

	const summaryLines: string[] = [
		`로컬 도구: 사용 가능 [${availableTools.join(", ") || "없음"}] · 미설치 [${missingTools.join(", ") || "없음"}]`,
		`dotz 기능: flow-studio=${features.flowStudio.ready ? `준비됨${features.flowStudio.note ? ` (${features.flowStudio.note})` : ""}` : `대기(${features.flowStudio.reason})`} · reelforge=${features.reelforge.ready ? "준비됨" : `대기(${features.reelforge.reason})`}`,
		`즉시 실행 가능 스택 (${readyStacks.length}): ${readyStacks.join(", ") || "없음"}`,
		...(stackNotes["code-python"] ? [`code-python 참고: ${stackNotes["code-python"]}`] : []),
		...(setupNeededStacks.length > 0
			? [
				`설치·활성 필요 스택 (${setupNeededStacks.length}):`,
				...setupNeededStacks.map(item => `  - ${item.stack}: ${item.reasons.join(" / ")}`),
			]
			: []),
	];

	const report: VideoEnvReport = { tools, features, readyStacks, setupNeededStacks, stackNotes, summaryLines };
	if (canCache) envProbeCache.set(cacheKey, { at: Date.now(), report });
	return report;
}
