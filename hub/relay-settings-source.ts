import { splitThinking } from "./config.ts";
import { mediaModelsRoute, mediaModelsView } from "./media-models.ts";
import { modelsView } from "./models-control.ts";
import { pushClasses } from "./notify-route.ts";
import { pushRoute } from "./push.ts";
import type { ModelRow, SettingsSet, SettingsValues } from "./relay-settings.ts";
import { routeSettings } from "./routes-settings.ts";
import { runningVersion, setUpdateSettings, updateSettings } from "./selfupdate.ts";

// This computer's settings as a request over the messenger room reads and changes them (hub/relay-settings.ts). A change goes through the same handler, with
// the same checks, as one made on this computer's own 설정. Loaded by hub/messenger-jandi.ts only when a request comes.

/** A change the settings screen's own check refused; `tokens`: it only needs the owner's yes to writing that much context again. */
export class SettingRefused extends Error {
	constructor(message: string, readonly tokens?: number) {
		super(message);
	}
}

async function put(handler: (req: Request, url: URL) => Promise<Response | undefined>, path: string, value: object): Promise<void> {
	const url = new URL(path, "http://127.0.0.1");
	const res = await handler(new Request(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(value) }), url);
	if (res?.ok) return;
	const b = (await res?.json()) as { error?: string; requires_force?: boolean; context_tokens?: number } | undefined;
	throw new SettingRefused(b?.error || "refused", b?.requires_force ? b.context_tokens : undefined);
}

/** Makes one change of the list; throws the reason when the settings screen would refuse it too. */
export async function changeSetting(ask: SettingsSet): Promise<void> {
	switch (ask.key) {
		case "model":
			return put((req, url) => routeSettings(req, url, ["api", "models"]), "/api/models", ask.value);
		case "media":
			return put((req, url) => mediaModelsRoute(req, url), "/api/media-models", ask.value);
		case "notify":
			return put(pushRoute, "/api/push/classes", { classes: ask.value });
		case "update":
			setUpdateSettings(ask.value);
	}
}

export async function settingsHere(): Promise<SettingsValues> {
	const [m, media, v] = await Promise.all([modelsView(), mediaModelsView(), runningVersion()]);
	const levels: string[][] = [];
	const levelsOf = (list: string[]): number => {
		const i = levels.findIndex(l => l.join() === list.join());
		return i < 0 ? levels.push(list) - 1 : i;
	};
	const shown = (t: { model: string; thinking?: string; runs_as?: string }) => {
		const s = t.runs_as ? splitThinking(t.runs_as) : t;
		return { model: s.model, thinking: s.thinking ?? "" };
	};
	const u = updateSettings(), release = "release" in v && v.release ? `v${v.release}` : v.kind === "git" ? v.commit.short : undefined;
	return {
		...(release ? { version: release } : {}),
		models: { orchestrator: shown(m.orchestrator), lanes: shown(m.lanes_default), workers: shown(m.workers) },
		choices: m.pickable.map((c): ModelRow => [c.selector, c.name, c.family ?? c.provider, levelsOf(c.thinking ?? m.thinking_levels), c.older ? 1 : 0]),
		levels,
		media: { config: media.config, providers: media.providers.filter(p => p.available || p.id === media.config.provider), flowImageModels: [...media.flowImageModels], flowVideoModels: [...media.flowVideoModels], gptImageModels: [...media.gptImageModels] },
		notify: pushClasses(),
		update: { auto_check: u.auto_check, auto_apply: u.auto_apply },
	};
}
