// The model of a reply draft (owner 2026-10-23: the 답장 모델 setting of every app that drafts replies). Order: the app instance's own setting
// (custom/reply-drafts/config.json models.<app or instance id>), then the global reply-drafts `model` (the 답장 기본값 setting, 모델·폴백),
// then REPLY_DEFAULT, Sonnet 5.5 high (owner 2026-11-04, RULES.md: its own default, no longer the subagent model).
// Light on purpose: the CLI draft path imports it, so nothing here pulls in the web, the orchestrator or the model list (reply-model-choices.ts does).
import { appOn, dataDir as installDir, loadSettings, monitored, type Settings } from "../features/reply-drafts/lib/settings.ts";
import { appEntries, inConv, type IntegrationEntry } from "./integrations.ts";
import { DRAFT_MODEL } from "./kakao/draft.ts";
import { effectiveRoleModel } from "./role-defaults.ts";
import { runtimeIdOf } from "./runtime/runtime-id.ts";

export type ReplyCall = (system: string, user: string, opts: { model?: string; timeoutMs?: number }) => Promise<{ text: string; inputTokens: number; outputTokens: number }>;

/** The reply default when the owner set none: Sonnet 5.5 high on the subscription. */
export const REPLY_DEFAULT = DRAFT_MODEL;
/** Fast, context-accurate default for KakaoTalk replies on agy when the owner left both kakao and global reply models unset (benchmarked 9-12s vs 19-22s on high/neon). */
export const KAKAO_AGY_REPLY_DEFAULT = "agy/gemini-4-hydrogen:medium";

/** The app instance a draft belongs to: the created instance whose filter claims `conv` (e.g. `kakao:<chat>`, `mail:<source>-<id>`), else the app itself. */
export function instanceOf(entries: readonly IntegrationEntry[], app: string, conv?: string): string {
	if (!conv) return app;
	const mine = entries.filter(e => e.app === app && inConv(e, conv));
	return (mine.find(e => e.created) ?? mine[0])?.key ?? app;
}

const real = (m?: string): m is string => Boolean(m) && !m!.startsWith("@");
/** The global reply default as the call uses it: the owner's 답장 기본값, else REPLY_DEFAULT. A role (@tiny) is never a reply model. */
export const replyDefault = (s: Pick<Settings, "model">): string => effectiveRoleModel(real(s.model) ? s.model : undefined, "reply", "orchestrator");
/** Pure choice: the instance setting as the owner picked it (any listed model, owner 2026-10-27), else the reply default. */
export const pickReplyModel = (s: Settings, instance: string): string => {
	const own = s.models?.[instance];
	if (real(own)) return effectiveRoleModel(own, "reply", "orchestrator");
	if (!real(s.model) && (instance === "kakao" || instance.startsWith("kakao:")) && runtimeIdOf("orchestrator") === "agy") return KAKAO_AGY_REPLY_DEFAULT;
	return replyDefault(s);
};

/** Whether the app drafts on its own, as the drafting decides it (the 자동 초안 switch of the settings screen shows this, not only what is stored). */
export const autoDraftOn = (app: string, dataDir: string): boolean => appOn(loadSettings(dataDir), app, a => monitored(a, dataDir));

export async function replyModel(app: string, conv?: string, o: { dataDir?: string } = {}): Promise<string> {
	return pickReplyModel(loadSettings(), instanceOf(appEntries(o.dataDir ?? installDir()), app, conv));
}

// A draft on a warm process answers in a few seconds; 45 s leaves room for a long room prompt and a slow model, and an
// unusable provider is refused before the call (hub/model-runner.ts), so nobody waits 120 s for a draft that cannot come.
export const DRAFT_TIMEOUT_MS = 45_000;

/** The one model call of a reply draft for `app` (subscription only, hub/outlang.ts); `call` is injected by tests. `timeoutMs` (what is left of a
 *  draft's overall budget) only shortens the per-call limit. */
export async function callReplyModel(app: string, conv: string | undefined, system: string, user: string, call?: ReplyCall, o: { dataDir?: string; timeoutMs?: number } = {}) {
	const model = await replyModel(app, conv, o);
	return (call ?? (await import("./outlang.ts")).callModel)(system, user, { model, timeoutMs: Math.min(o.timeoutMs ?? DRAFT_TIMEOUT_MS, DRAFT_TIMEOUT_MS) });
}
