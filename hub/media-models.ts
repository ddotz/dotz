import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, writeAtomic } from "./config.ts";
import { msg } from "./i18n.ts";
import { isAgentRequest } from "./model-guard.ts";
import { listProviders } from "./providers.ts";
import { body, json } from "./routes-util.ts";
import { runtimeFor } from "./runtime/index.ts";

export type MediaProvider = "google-flow" | "gpt-image" | "builtin";
export type MediaModelOption = { id: string; name: string };
export type MediaProviderOption = { id: MediaProvider; name: string; available: boolean };

export type MediaModelConfig = {
	provider: MediaProvider;
	flowImageModel: string;
	flowVideoModel: string;
	gptImageModel: string;
};

export const FLOW_IMAGE_MODELS: readonly MediaModelOption[] = [
	{ id: "nano-banana-3", name: "Nano Banana 3" },
	{ id: "nano-banana-2", name: "Nano Banana 2" },
	{ id: "imagen-4", name: "Imagen 4" },
];

export const FLOW_VIDEO_MODELS: readonly MediaModelOption[] = [
	{ id: "veo-3.1-fast", name: "Veo 3.1 Fast" },
	{ id: "veo-3.1-quality", name: "Veo 3.1 Quality" },
	{ id: "veo-3.1-lite", name: "Veo 3.1 Lite" },
	{ id: "omni-1.2-flash", name: "Omni 1.2 Flash" },
];

export const GPT_IMAGE_MODELS: readonly MediaModelOption[] = [
	{ id: "gpt-image-1", name: "GPT Image 1" },
	{ id: "gpt-image-1-mini", name: "GPT Image 1 Mini" },
];

const DEFAULT_MEDIA_CONFIG: MediaModelConfig = {
	provider: "google-flow",
	flowImageModel: "nano-banana-3",
	flowVideoModel: "veo-3.1-fast",
	gptImageModel: "gpt-image-1",
};

const VALID_PROVIDERS = new Set<MediaProvider>(["google-flow", "gpt-image", "builtin"]);
const VALID_FLOW_IMAGES = new Set(FLOW_IMAGE_MODELS.map(m => m.id));
const VALID_FLOW_VIDEOS = new Set(FLOW_VIDEO_MODELS.map(m => m.id));
const VALID_GPT_IMAGES = new Set(GPT_IMAGE_MODELS.map(m => m.id));

const mediaConfigPath = (dataDir: string): string => join(dataDir, "media-models.json");
const labelOf = (list: readonly MediaModelOption[], id: string): string => list.find(m => m.id === id)?.name ?? id;

export function readMediaModelConfig(dataDir = DATA_DIR): MediaModelConfig {
	const file = mediaConfigPath(dataDir);
	if (!existsSync(file)) return { ...DEFAULT_MEDIA_CONFIG };
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_MEDIA_CONFIG };
		const provider = typeof raw.provider === "string" && VALID_PROVIDERS.has(raw.provider as MediaProvider)
			? (raw.provider as MediaProvider)
			: DEFAULT_MEDIA_CONFIG.provider;
		const flowImageModel = typeof raw.flowImageModel === "string" && VALID_FLOW_IMAGES.has(raw.flowImageModel)
			? raw.flowImageModel
			: DEFAULT_MEDIA_CONFIG.flowImageModel;
		const flowVideoModel = typeof raw.flowVideoModel === "string" && VALID_FLOW_VIDEOS.has(raw.flowVideoModel)
			? raw.flowVideoModel
			: DEFAULT_MEDIA_CONFIG.flowVideoModel;
		const gptImageModel = typeof raw.gptImageModel === "string" && VALID_GPT_IMAGES.has(raw.gptImageModel)
			? raw.gptImageModel
			: DEFAULT_MEDIA_CONFIG.gptImageModel;
		return { provider, flowImageModel, flowVideoModel, gptImageModel };
	} catch {
		return { ...DEFAULT_MEDIA_CONFIG };
	}
}

export function saveMediaModelConfig(patch: Record<string, unknown>, dataDir = DATA_DIR): MediaModelConfig {
	const cur = readMediaModelConfig(dataDir);
	const next: MediaModelConfig = { ...cur };
	if (patch.provider !== undefined) {
		if (typeof patch.provider !== "string" || !VALID_PROVIDERS.has(patch.provider as MediaProvider)) {
			throw new Error("지원하지 않는 이미지·영상 제공자예요");
		}
		next.provider = patch.provider as MediaProvider;
	}
	if (patch.flowImageModel !== undefined) {
		if (typeof patch.flowImageModel !== "string" || !VALID_FLOW_IMAGES.has(patch.flowImageModel)) {
			throw new Error("지원하지 않는 Flow 이미지 모델이에요");
		}
		next.flowImageModel = patch.flowImageModel;
	}
	if (patch.flowVideoModel !== undefined) {
		if (typeof patch.flowVideoModel !== "string" || !VALID_FLOW_VIDEOS.has(patch.flowVideoModel)) {
			throw new Error("지원하지 않는 Flow 영상 모델이에요");
		}
		next.flowVideoModel = patch.flowVideoModel;
	}
	if (patch.gptImageModel !== undefined) {
		if (typeof patch.gptImageModel !== "string" || !VALID_GPT_IMAGES.has(patch.gptImageModel)) {
			throw new Error("지원하지 않는 GPT 이미지 모델이에요");
		}
		next.gptImageModel = patch.gptImageModel;
	}
	writeAtomic(mediaConfigPath(dataDir), `${JSON.stringify(next, null, 2)}\n`);
	return next;
}

export type MediaModelsDeps = {
	gptConnected?: () => Promise<boolean>;
	builtinModel?: () => string | undefined;
};

async function detectGptConnected(): Promise<boolean> {
	try {
		const { providers } = await listProviders(new Set());
		return providers.some(p => (p.auth === "oauth" || p.auth === "api_key") && /openai|chatgpt|codex/i.test(p.id));
	} catch {
		return false;
	}
}

function detectBuiltinImageModel(): string | undefined {
	try {
		return runtimeFor("orchestrator").caps.imageGen?.model ?? runtimeFor("lane").caps.imageGen?.model;
	} catch {
		return undefined;
	}
}

export async function mediaModelsView(dataDir = DATA_DIR, deps: MediaModelsDeps = {}) {
	const config = readMediaModelConfig(dataDir);
	const gptConnected = deps.gptConnected ? await deps.gptConnected() : await detectGptConnected();
	const builtinModel = deps.builtinModel ? deps.builtinModel() : detectBuiltinImageModel();
	const providers: MediaProviderOption[] = [
		{ id: "google-flow", name: "Google Flow 스튜디오", available: true },
		...(gptConnected || config.provider === "gpt-image"
			? [{ id: "gpt-image" as const, name: "GPT 이미지 (OpenAI)", available: gptConnected }]
			: []),
		...(builtinModel || config.provider === "builtin"
			? [{ id: "builtin" as const, name: builtinModel ? `내장 이미지 모델 (${builtinModel})` : "내장 이미지 모델", available: Boolean(builtinModel) }]
			: []),
	];
	return {
		ok: true,
		config,
		providers,
		flowImageModels: FLOW_IMAGE_MODELS,
		flowVideoModels: FLOW_VIDEO_MODELS,
		gptImageModels: GPT_IMAGE_MODELS,
		gptConnected,
		...(builtinModel ? { builtinModel } : {}),
	};
}

export function mediaPromptNote(builtinModel?: string, dataDir = DATA_DIR): string {
	const cfg = readMediaModelConfig(dataDir);
	const fi = labelOf(FLOW_IMAGE_MODELS, cfg.flowImageModel);
	const fv = labelOf(FLOW_VIDEO_MODELS, cfg.flowVideoModel);
	const gi = labelOf(GPT_IMAGE_MODELS, cfg.gptImageModel);
	if (cfg.provider === "gpt-image") {
		return `이미지·영상 생성 기본 설정: GPT 이미지(${gi}). 이미지 생성·편집 요청은 \`gpt-image\` 스킬을 최우선으로 사용하고(완성 파일은 답에 [file] /절대경로 줄로 첨부), 영상 생성이나 객체 단위 편집이 필요할 때 Flow 스튜디오(\`features/flow-studio/SKILL.md\`)를 사용해요.`;
	}
	if (cfg.provider === "builtin" && builtinModel) {
		return `이미지·영상 생성 기본 설정: 하네스 내장 이미지 모델(${builtinModel}). 이미지 생성·편집 요청은 invoke_subagent의 image-generator를 우선 사용하고(참고 이미지는 로컬 경로 전달, 완성본은 [file] /절대경로 줄 첨부), 영상 생성이나 객체 단위 편집은 Flow 스튜디오(\`features/flow-studio/SKILL.md\`)를 사용해요.`;
	}
	if (builtinModel) {
		return `${msg().imageGenNote(builtinModel)} (Flow 스튜디오 기본 모델 — 이미지: ${fi} · 영상: ${fv})`;
	}
	return `이미지·영상 생성 기본 설정: Google Flow 스튜디오(이미지: ${fi} · 영상: ${fv}). 이미지·영상 생성이나 객체 편집 요청은 항상 Flow 스튜디오(\`features/flow-studio/SKILL.md\`, \`bun features/flow-studio/bin/flow.ts\`)를 최우선으로 사용해요. 완성된 파일은 답에 [file] /절대경로 줄로 붙여 보내요.`;
}

export async function mediaModelsRoute(req: Request, url: URL, dataDir = DATA_DIR, deps: MediaModelsDeps = {}): Promise<Response | undefined> {
	if (url.pathname !== "/api/media-models") return undefined;
	if (req.method === "GET") return json(await mediaModelsView(dataDir, deps));
	if (req.method === "PUT") {
		if (isAgentRequest(req)) return json({ ok: false, error: "owner only" }, 403);
		try {
			const patch = (await body(req)) as Record<string, unknown>;
			if (patch.provider === "gpt-image") {
				const gptConnected = deps.gptConnected ? await deps.gptConnected() : await detectGptConnected();
				if (!gptConnected) return json({ ok: false, error: "GPT(OpenAI) 계정이 연결되어 있지 않아요" }, 400);
			}
			saveMediaModelConfig(patch, dataDir);
			return json(await mediaModelsView(dataDir, deps));
		} catch (error) {
			return json({ ok: false, error: (error as Error).message }, 400);
		}
	}
	return json({ ok: false, error: "method not allowed" }, 405);
}
