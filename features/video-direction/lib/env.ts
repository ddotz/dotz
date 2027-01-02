import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	getCharacterModeSpec,
	getFormatSpec,
	getPlatformSpec,
	getStackSpec,
	TECH_STACKS,
	type CharacterModeId,
	type DesignFormatId,
	type PlatformId,
	type PreviewStrategy,
	type StackId,
	type StackSpec,
	type SyncPrecision,
	type TurnaroundSpeed,
} from "./catalog.ts";
import { probeVideoEngines, type EngineStatus } from "./engines.ts";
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
	engines: {
		depth: EngineStatus;
		portraitMlx: EngineStatus;
		rhythmAudio: EngineStatus;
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
	platform?: NodeJS.Platform;
	arch?: string;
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
	const canCache = !opts.whichFn && !opts.existsFn && !opts.readFileFn && !opts.platform && !opts.arch;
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
	if (readyStacks.includes("hybrid-flow-remotion")) {
		stackNotes["hybrid-flow-remotion"] = tools.node.available && tools.npx.available
			? "내장 2.5D 엔진(video.ts compose) + Remotion 내보내기 모두 바로 실행 가능"
			: "내장 2.5D 엔진(video.ts compose) 바로 실행 가능 (Remotion CLI 병행 시 node/npx 설치)";
	}
	if (readyStacks.includes("code-python")) {
		stackNotes["code-python"] = tools.manim.available
			? "Manim CLI 준비됨 (칠판 수식 스타일 바로 실행 가능)"
			: "Manim CLI 미설치 (수식 스타일 필요 시 manim + LaTeX 설치; matplotlib/Pillow/Pyxel은 바로 가능)";
	}
	stackNotes["code-blender"] = "외부 GLB/FBX/USD·CAD 임포트 또는 Flow 2.5D 카메라 투영 전용 (빈 씬 bpy 프리미티브 모델링 금지)";

	const enginesProbe = probeVideoEngines(dataDir, repoRoot, {
		whichFn,
		existsFn,
		readFileFn,
		platform: opts.platform,
		arch: opts.arch,
	});
	const engines = {
		depth: enginesProbe.depth,
		portraitMlx: enginesProbe.portraitMlx,
		rhythmAudio: enginesProbe.rhythmAudio,
	};

	const availableTools = TOOL_NAMES.filter(t => tools[t].available);
	const missingTools = TOOL_NAMES.filter(t => !tools[t].available);

	const summaryLines: string[] = [
		`로컬 도구: 사용 가능 [${availableTools.join(", ") || "없음"}] · 미설치 [${missingTools.join(", ") || "없음"}]`,
		`dotz 기능: flow-studio=${features.flowStudio.ready ? `준비됨${features.flowStudio.note ? ` (${features.flowStudio.note})` : ""}` : `대기(${features.flowStudio.reason})`} · reelforge=${features.reelforge.ready ? "준비됨" : `대기(${features.reelforge.reason})`}`,
		enginesProbe.summaryLine,
		`즉시 실행 가능 스택 (${readyStacks.length}): ${readyStacks.join(", ") || "없음"}`,
		...(stackNotes["code-python"] ? [`code-python 참고: ${stackNotes["code-python"]}`] : []),
		...(setupNeededStacks.length > 0
			? [
				`설치·활성 필요 스택 (${setupNeededStacks.length}):`,
				...setupNeededStacks.map(item => `  - ${item.stack}: ${item.reasons.join(" / ")}`),
			]
			: []),
	];

	const report: VideoEnvReport = { tools, features, engines, readyStacks, setupNeededStacks, stackNotes, summaryLines };
	if (canCache) envProbeCache.set(cacheKey, { at: Date.now(), report });
	return report;
}

export type StackComparisonOptions = {
	format?: DesignFormatId;
	characterMode?: CharacterModeId;
	platform?: PlatformId;
	includeSetupNeeded?: boolean;
	maxOptions?: number;
};

export type StackComparisonOption = {
	rank: number;
	role: "recommended" | "alternative";
	stack: StackId;
	nameKo: string;
	family: StackSpec["family"];
	ready: boolean;
	fitScore: number;
	fitReason: string;
	visualCeiling: string;
	motionProfile: string;
	strengths: string;
	limitations: readonly string[];
	syncPrecision: SyncPrecision;
	turnaround: TurnaroundSpeed;
	previewStrategy: PreviewStrategy;
	upgradeTo?: StackId;
	setupSummary?: string;
	setupCommand?: string;
	setupEstimate?: string;
	note?: string;
};

export type StackComparisonResult = {
	format?: DesignFormatId;
	characterMode?: CharacterModeId;
	platform?: PlatformId;
	recommended: StackComparisonOption | null;
	alternatives: StackComparisonOption[];
	options: StackComparisonOption[];
	decisionCardLines: string[];
};

const FORMAT_AFFINITY: Record<DesignFormatId, { primary: readonly StackId[]; secondary: readonly StackId[] }> = {
	"character-story-mv": {
		primary: ["hybrid-flow-remotion", "hybrid-flow-reelforge"],
		secondary: ["flow-studio", "code-threejs"],
	},
	"host-explainer": {
		primary: ["hybrid-flow-remotion", "hybrid-flow-reelforge"],
		secondary: ["code-remotion", "code-motion-canvas", "reelforge"],
	},
	"kinetic-infographic": {
		primary: ["reelforge", "code-remotion", "code-motion-canvas"],
		secondary: ["code-python", "hybrid-flow-reelforge", "hybrid-flow-remotion"],
	},
	"live-motion-overlay": {
		primary: ["hybrid-flow-remotion", "code-remotion"],
		secondary: ["hybrid-flow-reelforge", "flow-studio"],
	},
	"illustrated-essay": {
		primary: ["hybrid-flow-remotion", "hybrid-flow-reelforge"],
		secondary: ["flow-studio", "code-python"],
	},
};

const CHARACTER_AFFINITY: Record<CharacterModeId, readonly StackId[]> = {
	"mascot-overlay": ["hybrid-flow-remotion", "hybrid-flow-reelforge", "code-remotion"],
	"svg-rig": ["code-motion-canvas", "code-remotion", "reelforge"],
	"ai-keyframe-i2v": ["hybrid-flow-remotion", "flow-studio", "hybrid-flow-reelforge"],
	"hybrid-ai-code": ["hybrid-flow-remotion", "hybrid-flow-reelforge"],
	"3d-cg": ["code-threejs", "code-blender", "hybrid-flow-remotion"],
	none: ["reelforge", "code-remotion", "code-motion-canvas", "code-python", "hybrid-flow-remotion", "hybrid-flow-reelforge", "code-threejs", "flow-studio"],
};

function describeSetupGuidance(reasons: readonly string[]): {
	setupSummary: string;
	setupCommand?: string;
	setupEstimate?: string;
} {
	const commands: string[] = [];
	let maxMinutes = 1;
	for (const r of reasons) {
		if (r.includes("reelforge 엔진 미설치")) {
			commands.push("bun features/reelforge/bin/onboard.ts");
			maxMinutes = Math.max(maxMinutes, 3);
		} else if (r.includes("blender 미설치")) {
			commands.push("brew install --cask blender");
			maxMinutes = Math.max(maxMinutes, 5);
		} else if (r.includes("ffmpeg 미설치")) {
			commands.push("brew install ffmpeg");
			maxMinutes = Math.max(maxMinutes, 2);
		} else if (r.includes("node 미설치") || r.includes("npx 미설치")) {
			commands.push("brew install node");
			maxMinutes = Math.max(maxMinutes, 2);
		} else if (r.includes("python3 미설치")) {
			commands.push("brew install python");
			maxMinutes = Math.max(maxMinutes, 2);
		} else if (r.includes("aside CLI 미설치")) {
			commands.push("aside CLI 설치 후 브라우저 연결");
			maxMinutes = Math.max(maxMinutes, 2);
		} else if (r.includes("비활성화됨")) {
			commands.push("dotz 기능 feature.md에서 enabled: true 활성화");
			maxMinutes = Math.max(maxMinutes, 1);
		}
	}
	const uniqueCommands = [...new Set(commands)];
	const setupEstimate = maxMinutes <= 1 ? "1분 미만" : `약 ${maxMinutes}분`;
	return {
		setupSummary: reasons.join(" / "),
		...(uniqueCommands.length > 0 ? { setupCommand: uniqueCommands.join(" && ") } : {}),
		setupEstimate,
	};
}

function scoreStackForComparison(
	spec: StackSpec,
	ready: boolean,
	opts: StackComparisonOptions,
): { score: number; reasons: string[] } {
	let score = 40;
	const reasons: string[] = [];

	if (opts.format) {
		const fmt = getFormatSpec(opts.format);
		const aff = FORMAT_AFFINITY[opts.format];
		if (fmt.defaultStack === spec.id) {
			score += 24;
			reasons.push(`${fmt.nameKo} 기본 권장 스택`);
		} else if (aff.primary.includes(spec.id)) {
			score += 20;
			reasons.push(`${fmt.nameKo} 1순위 적합`);
		} else if (aff.secondary.includes(spec.id)) {
			score += 10;
			reasons.push(`${fmt.nameKo} 대안 적합`);
		} else {
			score -= 8;
		}
	}

	if (opts.characterMode) {
		const cm = getCharacterModeSpec(opts.characterMode);
		const list = CHARACTER_AFFINITY[opts.characterMode];
		const idx = list.indexOf(spec.id);
		if (idx === 0) {
			score += 22;
			reasons.push(`${cm.nameKo} 최적 지원`);
		} else if (idx > 0 && idx <= 2) {
			score += 14;
			reasons.push(`${cm.nameKo} 지원`);
		} else if (idx > 2) {
			score += 6;
		} else {
			score -= 10;
		}
	}

	if (opts.platform === "square") {
		if (spec.id === "flow-studio") {
			score -= 6;
			reasons.push("1:1 정방은 크롭/패딩 필요");
		} else if (spec.family === "code" || spec.family === "hybrid") {
			score += 4;
		}
	} else if (opts.platform === "shorts" || opts.platform === "reels") {
		if (spec.turnaround === "fast") score += 4;
		if (spec.syncPrecision === "frame-exact") score += 3;
	}

	if (ready) {
		score += 14;
		reasons.push("즉시 실행 가능");
	} else {
		score -= 6;
	}

	if (reasons.length === 0) {
		reasons.push(spec.whenToUse);
	}
	return { score: Math.max(0, Math.min(100, score)), reasons };
}

export function buildStackComparison(
	env: VideoEnvReport,
	opts: StackComparisonOptions = {},
): StackComparisonResult {
	const includeSetupNeeded = opts.includeSetupNeeded ?? true;
	const maxOptions = Math.max(1, Math.min(TECH_STACKS.length, Math.round(opts.maxOptions ?? 3)));
	const readySet = new Set<StackId>(env.readyStacks);
	const setupMap = new Map<StackId, readonly string[]>(
		env.setupNeededStacks.map(item => [item.stack, item.reasons]),
	);

	const candidates = TECH_STACKS
		.filter(spec => includeSetupNeeded || readySet.has(spec.id))
		.map(spec => {
			const ready = readySet.has(spec.id);
			const { score, reasons } = scoreStackForComparison(spec, ready, opts);
			const missingReasons = setupMap.get(spec.id) ?? [];
			const setup = !ready && missingReasons.length > 0 ? describeSetupGuidance(missingReasons) : undefined;
			return {
				spec,
				ready,
				score,
				fitReason: reasons.join(" · "),
				setup,
			};
		})
		.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			if (a.ready !== b.ready) return a.ready ? -1 : 1;
			return a.spec.id.localeCompare(b.spec.id);
		});

	const picked: typeof candidates = [];
	if (candidates.length > 0) {
		const topReady = candidates.find(c => c.ready);
		const topOverall = candidates[0]!;
		const first = topReady && topOverall.score - topReady.score <= 16 ? topReady : topOverall;
		picked.push(first);

		const remaining = candidates.filter(c => c.spec.id !== first.spec.id);
		const usedFamilies = new Set<StackSpec["family"]>([first.spec.family]);

		while (picked.length < maxOptions && remaining.length > 0) {
			const diverseIdx = remaining.findIndex(c => !usedFamilies.has(c.spec.family));
			const pickIdx = diverseIdx >= 0 ? diverseIdx : 0;
			const next = remaining.splice(pickIdx, 1)[0]!;
			picked.push(next);
			usedFamilies.add(next.spec.family);
		}
	}

	const options: StackComparisonOption[] = picked.map((entry, idx) => ({
		rank: idx + 1,
		role: idx === 0 ? "recommended" : "alternative",
		stack: entry.spec.id,
		nameKo: entry.spec.nameKo,
		family: entry.spec.family,
		ready: entry.ready,
		fitScore: entry.score,
		fitReason: entry.fitReason,
		visualCeiling: entry.spec.visualCeiling,
		motionProfile: entry.spec.motionProfile,
		strengths: entry.spec.whenToUse,
		limitations: entry.spec.notFor,
		syncPrecision: entry.spec.syncPrecision,
		turnaround: entry.spec.turnaround,
		previewStrategy: entry.spec.previewStrategy,
		...(entry.spec.upgradeTo ? { upgradeTo: entry.spec.upgradeTo } : {}),
		...(entry.setup ? entry.setup : {}),
		...(env.stackNotes[entry.spec.id] ? { note: env.stackNotes[entry.spec.id] } : {}),
	}));

	const headerParts: string[] = [];
	if (opts.format) headerParts.push(getFormatSpec(opts.format).nameKo);
	if (opts.characterMode) headerParts.push(getCharacterModeSpec(opts.characterMode).nameKo);
	if (opts.platform) headerParts.push(getPlatformSpec(opts.platform).nameKo);

	const decisionCardLines: string[] = [
		headerParts.length > 0
			? `제작 스택 추천 (${headerParts.join(" · ")})`
			: "제작 스택 추천",
	];
	for (const opt of options) {
		const badge = opt.role === "recommended" ? "1순위 추천" : `대안 ${opt.rank - 1}`;
		const readiness = opt.ready
			? "즉시 실행 가능"
			: `설치 필요(${opt.setupEstimate ?? "확인 필요"}${opt.setupCommand ? `: ${opt.setupCommand}` : ""})`;
		decisionCardLines.push(`[${badge}] ${opt.nameKo} (${opt.stack}) — 준비: ${readiness}`);
		decisionCardLines.push(`  그림·움직임: ${opt.visualCeiling} / ${opt.motionProfile}`);
		decisionCardLines.push(`  강점 vs 한계: ${opt.strengths} | 한계: ${opt.limitations.slice(0, 2).join(", ")}`);
	}

	return {
		...(opts.format ? { format: opts.format } : {}),
		...(opts.characterMode ? { characterMode: opts.characterMode } : {}),
		...(opts.platform ? { platform: opts.platform } : {}),
		recommended: options[0] ?? null,
		alternatives: options.slice(1),
		options,
		decisionCardLines,
	};
}
