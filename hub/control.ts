import { compactAtFor, CONTEXT_LIMITS, CONTEXT_RESERVE, contextLimitsOf, lanesCompactAtFor, lanesModel, log, NAME, orchestratorModel, parseSelector, rotateTokensFor, selectorOf, setContextLimits, THINKING_LEVELS, TZ, workerModel } from "./config.ts";
import { label, readAliases } from "./account-alias.ts";
import { AccountsError, accountCommand } from "./accounts-api.ts";
import { HARNESS_NAMES, runningModel, runningModelFor, runningParts, runningPartsFor, runsAs, runsAsFor, runtimeFor, runtimeForLane, runtimeForWorker } from "./runtime/index.ts";
import { parseRuntimeId, workerRuntimeId } from "./runtime/runtime-id.ts";
import { homedir } from "node:os";
import { type Compaction, type Ctx, ctxView, describeCompaction, kTokens, percentOf } from "./context.ts";
import { msg } from "./i18n.ts";
import { RESTART_NOTICE_MS } from "./restart.ts";
import type { AccountSwitch } from "./account-sticky.ts";
import type { AccountReport } from "./usage-account.ts";
import * as discord from "./discord.ts";
import { keepHome, laneWorkerModel } from "./lanestate.ts";
import { convs, type Conv } from "./convsessions.ts";
import { isProjectTarget } from "./projectchat.ts";
import { convOfTarget, type Gate, isAgentRequest, ownerGate } from "./model-guard.ts";
import { abortLane, compactLane, laneLive, lanes, restartLane, resumeByName, stopLane } from "./lanes.ts";
import { cancelByOwner, compact as compactOrchestrator, orch, restart as restartOrchestrator } from "./orchestrator.ts";
import { cancelLogin, completeLogin, ControlError, loginProviders, logoutProvider, pendingLogin, quota, startLogin } from "./providers.ts";
import { modelChoices, modelName } from "./role-defaults.ts";
import { COMPACT_NOTE, convModel, convOf, ensureRuntimeReady, ForceRequired, inheritMain, type ModelChange, modelConv, modelsView, ORCHESTRATOR_NOTE, ownModelOf, projectOf, providersView, resolveModel, roleOfTarget, runtimeModels, sessionModel, setFallback, setLaneWorker, setModel, setModelBinding, VerifyRequired } from "./models-control.ts";

export { ControlError, ensureRuntimeReady, ForceRequired, modelChoices, modelName, modelsView, providersView, resolveModel, sessionModel, setFallback, setModel, setModelBinding, VerifyRequired };

const nativeWindows = new Map<string, number>();

function procCtx(model: string, c: Ctx, roleDefault: number) {
	if (c.window > 0) nativeWindows.set(parseSelector(model).model, c.window);
	const window = contextLimitsOf(model).window ?? c.window;
	return { ...ctxView(c), window, percent: percentOf({ ...c, window }), compact_at: compactAtFor(model, roleDefault) };
}

const orchRoleAt = () => rotateTokensFor(runtimeFor("orchestrator").id);

function convCtx(c: Conv) {
	const running = convs.live(c), { ctx, activeModel, status } = c.o.orch;
	const model = runningModel("orchestrator", (running && activeModel) || selectorOf(convModel(c.key))), id = runningParts("orchestrator", model).model;
	const same = !activeModel || runningParts("orchestrator", activeModel).model === id;
	return { key: c.key, kind: "conversation", status, running, model, ...procCtx(id, same ? ctx : { ...ctx, window: nativeWindows.get(id) ?? 0 }, orchRoleAt()) };
}

const CONTEXT_APPLIES = "저장하면 다음 턴부터 적용돼요. 다시 시작할 필요는 없어요. omp·Claude Code·Antigravity 세션은 다음에 시작하거나 재개할 때 적용돼요.";

export function contextView() {
	const orchModel = runningModel("orchestrator", orch.activeModel || selectorOf(orchestratorModel()));
	const orchId = runningParts("orchestrator", orchModel).model;
	const orchDefault = orchRoleAt();
	const processes = [
		{ name: "orchestrator", kind: "orchestrator", status: orch.status, running: orch.status !== "stopped", model: orchModel, ...procCtx(orchId, orch.ctx, orchDefault) },
		...[...lanes.values()].map(l => {
			const rtId = runtimeForLane(l).id;
			const lm = runningModelFor(rtId, l.activeModel || l.model);
			return { name: l.name, kind: "lane", status: l.status, live: laneLive(l), running: Boolean(l.proc), model: lm, ...procCtx(runningPartsFor(rtId, lm).model, l.ctx, lanesCompactAtFor(rtId)) };
		}),
	];
	const users = new Map<string, { names: string[]; roleDefault: number }>();
	const use = (rtId: string, selector: string, name: string, roleDefault: number) => {
		const id = runningPartsFor(rtId, selector).model;
		const u = users.get(id) ?? { names: [], roleDefault };
		if (!u.names.includes(name)) u.names.push(name);
		users.set(id, u);
	};
	use(runtimeFor("orchestrator").id, orchModel, "orchestrator", orchDefault);
	for (const l of lanes.values()) {
		const rtId = runtimeForLane(l).id;
		use(rtId, l.activeModel || l.model, l.name, lanesCompactAtFor(rtId));
	}
	const laneRtId = runtimeFor("lane").id;
	use(laneRtId, selectorOf(lanesModel()), "lanes", lanesCompactAtFor(laneRtId));
	const models = [...users].map(([model, u]) => {
		const l = contextLimitsOf(model);
		return {
			model,
			used_by: u.names,
			window: l.window ?? null,
			window_default: nativeWindows.get(model) ?? null,
			compact_at: l.compact_at ?? null,
			compact_at_default: l.window ? Math.min(u.roleDefault, l.window - CONTEXT_RESERVE) : u.roleDefault,
		};
	});
	const conversations = convs.conversations().filter(c => convs.live(c) || c.o.orch.ctx.tokens > 0).map(convCtx);
	return { note: COMPACT_NOTE, processes, conversations, conversation_kinds: convs.ownKinds(), models, limits: { ...CONTEXT_LIMITS, applies: CONTEXT_APPLIES } };
}

export function setContextModel(model: string, values: { window?: number | null; compact_at?: number | null }) {
	return setContextLimits(model, values, nativeWindows.get(parseSelector(model).model) ?? 0);
}

const targetKey = (target: string): string => (target === "main" || target === "orchestrator" ? "orchestrator" : (projectOf(target) ?? (isProjectTarget(target) ? "orchestrator" : `lane:${target.replace(/^lane:/, "")}`)));

const choicesFor = async (model: string, role: "orchestrator" | "lane", rtIdOverride?: string) => {
	const rtId = rtIdOverride ?? runtimeFor(role).id;
	const list = await runtimeModels(role, rtIdOverride);
	const keep = runningPartsFor(rtId, model).model;
	const models = modelChoices(list, keep);
	return models.some(m => m.selector === keep) ? models : [...models, ...list.filter(m => m.selector === keep).map(m => ({ ...m, older: false }))];
};

async function projectView(key: string) {
	const c = convs.get(key), cur = convModel(key);
	return { target: key, key: "orchestrator", own: Boolean(ownModelOf(key)), inherited: runningModel("orchestrator", convs.kindModel(key) ?? selectorOf(orchestratorModel())), inherited_kind: Boolean(convs.kindModel(key)), model: cur.model, thinking: cur.thinking, ...runsAs("orchestrator", selectorOf(cur), c?.o.orch.activeModel ?? ""), running: Boolean(c && convs.live(c)), busy: c?.o.orch.status === "working", context: c && convCtx(c), models: await choicesFor(selectorOf(cur), "orchestrator"), thinking_levels: [...THINKING_LEVELS], note: "" };
}

export async function targetView(target: string) {
	const key = targetKey(target), conv = convOf(target);
	if (conv) return projectView(conv);
	const lane = key === "orchestrator" ? undefined : lanes.get(key.slice(5));
	if (key !== "orchestrator" && !lane) throw new ControlError(`no lane ${key.slice(5)}`, 404);
	const role = lane ? "lane" : "orchestrator";
	const rtId = lane ? runtimeForLane(lane).id : runtimeFor("orchestrator").id;
	const cur = lane ? parseSelector(lane.model) : orchestratorModel();
	const proc = contextView().processes.find(p => p.name === (lane ? lane.name : "orchestrator"))!;
	const wRtId = lane ? runtimeForWorker(lane).id : undefined;
	return {
		target: lane ? `lane:${lane.name}` : "main",
		key,
		model: cur.model,
		thinking: cur.thinking,
		...runsAsFor(rtId, selectorOf(cur), (lane ? lane.activeModel : orch.activeModel) ?? ""),
		running: proc.running,
		busy: lane ? lane.status === "working" || lane.status === "starting" : orch.status === "working",
		context: { tokens: proc.tokens, window: proc.window, percent: proc.percent, compaction: proc.compaction },
		models: await choicesFor(selectorOf(cur), role, lane ? rtId : undefined),
		...(lane ? { worker_models: await choicesFor(laneWorkerModel(lane), "lane", wRtId) } : {}),
		thinking_levels: [...THINKING_LEVELS],
		note: lane ? "" : ORCHESTRATOR_NOTE,
	};
}

export async function changeTarget(target: string, change: { model?: string; thinking?: string; runtime?: string; compact?: boolean; force?: boolean; workerModel?: string; byLane?: boolean; inherit?: boolean; req?: Request; ownerMessage?: unknown }) {
	const key = targetKey(target);
	let by = "owner";
	const inherits = change.inherit && Boolean(projectOf(key));
	if (change.req && (change.model || change.thinking || change.workerModel || change.runtime || inherits)) {
		const gate = ownerGate(isAgentRequest(change.req), { conv: convOfTarget(target === "workers" ? target : key), model: inherits ? orchestratorModel().model : (change.model ?? change.workerModel), thinking: inherits ? undefined : change.thinking, runtime: inherits ? undefined : change.runtime }, change.ownerMessage);
		if ("denied" in gate) throw new ControlError(gate.denied, 403);
		by = gate.by;
	}
	if (inherits) return inheritMain(key, change.force === true, by);
	if (change.compact) {
		const r = compactTarget(key.replace(/^lane:/, ""));
		return { ok: true, target: key, compaction: r.compaction.state, note: r.message };
	}
	if (change.workerModel) return target === "workers" ? setModel(target, change.workerModel, undefined, false, by, change.runtime) : setLaneWorker(key, change.workerModel, change.byLane === true, by);
	return setModel(key, change.model, change.thinking, change.force === true, by, change.runtime);
}

export const COMMANDS = ["help", "status", "context", "compact", "lanes", "model", "effort", "restart", "stop", "resume", "abort", "providers", "login", "logout", "quota", "account"];

export function parseCommand(text: string): { name: string; args: string[]; rest: string } | undefined {
	const m = text.trim().match(/^[/!]([a-z][a-z-]*)(?:\s+([\s\S]*))?$/i);
	const name = m?.[1].toLowerCase();
	if (!m || !name || !COMMANDS.includes(name)) return undefined;
	const rest = (m[2] ?? "").trim();
	return { name, args: rest ? rest.split(/\s+/) : [], rest };
}

type CardTone = "ok" | "busy" | "warn" | "err";
type CommandCard = { title: string; tone?: CardTone; facts: { label: string; value: string }[]; note?: string; actions?: { label: string; send: string }[]; text: string };
const CARD_CHOICES_MAX = 5;

const T = () => msg().cmd;
function card(title: string, facts: CommandCard["facts"] = [], rest: Pick<CommandCard, "tone" | "note" | "actions"> = {}): CommandCard {
	const text = [
		`**${title}**`,
		...facts.map(f => (f.value.includes("\n") ? `${f.label}\n${f.value}` : `${f.label}: ${f.value}`)),
		...(rest.note ? [rest.note] : []),
		...(rest.actions?.length ? [rest.actions.map(a => `\`${a.send}\``).join("  ")] : []),
	].join("\n");
	return { title, ...rest, facts, text };
}

type Proc = ReturnType<typeof contextView>["processes"][number];
const clock = (ms: number) => new Date(ms).toLocaleString(msg().harness.locale, { timeZone: TZ, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const word = (status: string) => msg().harness.status[status] ?? status;
const toneOf = (status: string): CardTone | undefined => (status === "working" || status === "starting" ? "busy" : status === "rate-limited" ? "warn" : status === "idle" ? "ok" : undefined);
const laneLabel = (name: string) => lanes.get(name)?.title || name;
const whoIs = (target: string) => (target.startsWith("ch:") ? (discord.channels.work[target.slice(3)] ?? target) : target === "orchestrator" ? NAME : target === "lanes" ? T().newSessions : target === "workers" ? T().subagents : laneLabel(target.replace(/^lane:/, "")));

function ctxValue(p: Pick<Proc, "kind" | "running" | "tokens" | "window" | "percent" | "compaction">): string {
	const t = T();
	const last = !p.running && p.kind === "conversation" && p.tokens > 0;
	if (!p.running && !last) return t.notRunning;
	const figure = p.window ? t.usage(`${Math.round(p.percent ?? 0)}%`, kTokens(p.tokens), kTokens(p.window)) : kTokens(p.tokens);
	return [figure, last ? t.notRunning : "", p.compaction.state ? t.compaction[p.compaction.state] : ""].filter(Boolean).join(" · ");
}

function errorCard(e: unknown, text: string): CommandCard {
	const t = T();
	if (e instanceof VerifyRequired) return card(t.failed, [{ label: "프로그램", value: HARNESS_NAMES[e.runtime] ?? e.runtime }], { tone: "warn", note: e.message });
	if (e instanceof ForceRequired) return card(t.failed, [], { tone: "err", note: t.forceNote, actions: [{ label: t.applyAnyway, send: `${text.trim()} --force` }] });
	if (!(e instanceof ControlError)) log(`command ${text.trim().split(/\s+/)[0]} failed: ${e}`);
	const raw = String((e as Error)?.message ?? e).split("\n")[0]!.replaceAll(homedir(), "~");
	const known = commandErrorKey(raw);
	if (!known && !/[가-힣]/.test(raw)) log(`command ${text.trim().split(/\s+/)[0]} failed: ${raw}`);
	return card(t.failed, [], { tone: "err", note: known ? known.text : /[가-힣]/.test(raw) ? raw : msg().cmdError.other });
}

export const refusedCard = (note: string): CommandCard => card(T().failed, [], { tone: "err", note });

const ERROR_KINDS: [RegExp, Exclude<keyof ReturnType<typeof msg>["cmdError"], "other">][] = [
	[/^unknown target "(.*?)"/, "unknownTarget"],
	[/^no lane (.+)$/, "noLane"],
	[/^unknown model "(.*?)"/, "unknownModel"],
	[/^thinking must be one of (.+)$/, "thinking"],
	[/^usage: (.+)$/, "usage"],
	[/^unknown command "(.*?)"/, "unknownCommand"],
];

export function commandErrorKey(reason: string): { key: string; text: string } | undefined {
	for (const [re, key] of ERROR_KINDS) {
		const m = re.exec(reason);
		if (m) return { key, text: msg().cmdError[key](m[1]!) };
	}
	return undefined;
}

export function limitsCard(r: AccountReport | undefined, last: AccountSwitch | undefined, aliases = readAliases()): CommandCard {
	const t = T();
	if (!r) return card(t.quotaTitle, [], { tone: "warn", note: t.readFailed });
	const lab = (n: string) => label(n, undefined, aliases);
	const facts = r.limits.map(l => ({ label: t.windows[l.id] ?? l.label, value: [t.left(`${Math.round(l.amount.remaining)}%`), l.window.resetsAt ? t.resets(clock(l.window.resetsAt)) : ""].filter(Boolean).join(" · ") }));
	facts.push({ label: t.account, value: lab(r.account) });
	const moved = last && last.kind !== "start" ? last : undefined;
	if (moved) facts.push({ label: t.lastSwitch, value: `${clock(Date.parse(moved.at))} · ${moved.from ? lab(moved.from) : t.none} → ${lab(moved.to)}` });
	const ids = moved ? [moved.from, moved.to].filter((x): x is string => Boolean(x)) : [r.account];
	const idLine = ids.some(n => lab(n) !== n) ? `${t.accountId}: ${ids.join(" → ")}` : undefined;
	const note = [r.problem ? t.problem[r.problem] : r.limits.length ? undefined : t.noLimits, idLine].filter(Boolean).join("\n") || undefined;
	return card(t.quotaTitle, facts, { tone: r.problem ? "warn" : undefined, note });
}

let gatewayRestart: () => string = () => {
	throw new ControlError("gateway restart is not available in this process");
};
export function setGatewayRestart(fn: () => string): void {
	gatewayRestart = fn;
}
export const requestGatewayRestart = (): string => gatewayRestart();

const normalizeTarget = (arg: string) => (arg === "orchestrator" || arg === "lanes" || arg === "workers" || modelConv(arg) ? arg : `lane:${arg.replace(/^lane:/, "")}`);

function currentOf(target: string): { model: string; thinking: string } {
	if (modelConv(target)) return convModel(target);
	const cur = target === "orchestrator" ? orchestratorModel() : target === "lanes" ? lanesModel() : target === "workers" ? parseSelector(workerModel()) : lanes.has(target.slice(5)) ? parseSelector(lanes.get(target.slice(5))!.model) : undefined;
	if (!cur) throw new ControlError(`unknown target "${target.replace(/^lane:/, "")}" (orchestrator, lanes, workers, or a lane name; /lanes lists them)`);
	return cur;
}

const compactWhat = (c: Compaction) => (c.state === "queued" ? "is working: compaction queued, it starts right after the current turn ends" : c.state === "compacting" ? "is compacting now" : describeCompaction(c));

function compactConv(key: string): { target: string; compaction: Compaction; message: string } {
	const c = convs.get(key);
	if (!c || !convs.live(c)) throw new ControlError(`conversation ${key} has no running session: it starts on its next message`, 409);
	const compaction = c.o.compact();
	return { target: key, compaction, message: `conversation ${key} ${compactWhat(compaction)}. ${COMPACT_NOTE}` };
}

export function compactTarget(arg: string): { target: string; compaction: Compaction; message: string } {
	const conv = convOf(arg);
	if (conv) return compactConv(conv);
	const orchestrator = arg === "orchestrator";
	const target = orchestrator ? arg : arg.replace(/^lane:/, "");
	const compaction = orchestrator ? compactOrchestrator() : compactLane(target);
	return { target, compaction, message: `${orchestrator ? "orchestrator" : `lane ${target}`} ${compactWhat(compaction)}. ${COMPACT_NOTE}` };
}

function runtimeIdOfTarget(target: string): string {
	if (target === "workers") return workerRuntimeId();
	if (target.startsWith("lane:")) {
		const lane = lanes.get(target.slice(5));
		if (lane) return runtimeForLane(lane).id;
	}
	return runtimeFor(roleOfTarget(target)).id;
}

async function modelActions(arg: string, current: string, role: "orchestrator" | "lane", rtIdOverride?: string): Promise<CommandCard["actions"]> {
	try {
		return modelChoices(await runtimeModels(role, rtIdOverride), current).filter(m => !m.older && m.selector !== current).slice(0, CARD_CHOICES_MAX).map(m => ({ label: m.name, send: `/model ${arg} ${m.selector}` }));
	} catch (e) {
		log(`model choices unavailable: ${e}`);
		return [];
	}
}

async function targetCard(arg: string, kind: "model" | "effort"): Promise<CommandCard> {
	const t = T(), target = normalizeTarget(arg), role = roleOfTarget(target), rtId = runtimeIdOfTarget(target), cur = runningPartsFor(rtId, selectorOf(currentOf(target)));
	const actions = kind === "model" ? await modelActions(arg, cur.model, role, rtId) : THINKING_LEVELS.filter(l => l !== cur.thinking).map(l => ({ label: l, send: `/effort ${arg} ${l}` }));
	if (ownModelOf(target)) actions?.unshift({ label: t.inheritMain, send: `/${kind} ${arg} inherit` });
	return card((kind === "model" ? t.modelTitle : t.effortTitle)(whoIs(target)), [{ label: t.model, value: modelName(cur.model) }, { label: t.effort, value: cur.thinking }], { actions });
}

function changedCard(r: ModelChange): CommandCard {
	const t = T(), unchanged = r.note === "unchanged";
	const facts = [{ label: t.model, value: modelName(r.model) }, { label: t.effort, value: r.thinking }, ...(r.runtime ? [{ label: "프로그램", value: HARNESS_NAMES[r.runtime] ?? r.runtime }] : [])];
	return card((unchanged ? t.unchanged : t.updated)(whoIs(r.target)), facts, { tone: "ok", note: unchanged ? undefined : [t.applied[r.applied] ?? r.applied, r.target === "orchestrator" ? ORCHESTRATOR_NOTE : ""].filter(Boolean).join(". ") });
}

async function projectCommand(key: string, kind: "model" | "effort", first?: string, second?: string, force = false, by = "owner"): Promise<CommandCard> {
	if (!first) return targetCard(key, kind);
	if (first === "inherit") return changedCard(inheritMain(key, force, by));
	const level = (THINKING_LEVELS as readonly string[]).includes(first);
	return changedCard(await setModel(key, level ? undefined : first, level ? first : second, force, by));
}

function parseModelCmdArgs(second: string, third?: string, fourth?: string): { model?: string; thinking?: string; runtime?: string } {
	const isLevel = (v?: string) => !!v && (THINKING_LEVELS as readonly string[]).includes(v);
	if (fourth) {
		const rt = parseRuntimeId(fourth);
		if (!rt) throw new ControlError(`unknown runtime "${fourth}"`);
		return { model: second, thinking: third, runtime: rt };
	}
	if (third && !isLevel(third)) {
		const rt = parseRuntimeId(third);
		if (rt) return { model: second, runtime: rt };
	}
	if (!third) {
		const rt = parseRuntimeId(second);
		if (rt) return { runtime: rt };
		if (isLevel(second)) return { thinking: second };
	}
	return { model: second, ...(third ? { thinking: third } : {}) };
}

export function modelCommandChange(text: string, from?: string): { target: string; model?: string; thinking?: string; runtime?: string } | undefined {
	const cmd = parseCommand(text);
	if (!cmd || (cmd.name !== "model" && cmd.name !== "effort")) return undefined;
	const [first, second, third, fourth] = cmd.args.filter(a => a !== "--force" && a !== "force");
	const isLevel = (v?: string) => !!v && (THINKING_LEVELS as readonly string[]).includes(v);
	const inProject = (key: string, a?: string, b?: string) => (!a ? undefined : a === "inherit" ? { target: key, model: orchestratorModel().model } : isLevel(a) ? { target: key, thinking: a } : { target: key, model: a, ...(b ? { thinking: b } : {}) });
	if (first && projectOf(first)) return inProject(first, second, third);
	const here = from && projectOf(from);
	if (here && !(first && namesTarget(first))) return inProject(here, first, second);
	if (!first || !second) return undefined;
	const target = normalizeTarget(first);
	if (cmd.name === "effort") return { target, thinking: second };
	if (fourth && !parseRuntimeId(fourth)) return { target, model: second, thinking: third, runtime: fourth };
	return { target, ...parseModelCmdArgs(second, third, fourth) };
}

const namesTarget = (a: string) => a === "orchestrator" || a === "lanes" || a === "workers" || lanes.has(a.replace(/^lane:/, ""));

export function commandGate(line: string, from: string | undefined, agent: boolean, ownerMessage: unknown): Gate {
	const change = modelCommandChange(line, from);
	if (change) return ownerGate(agent, { conv: convOfTarget(change.target), model: change.model, thinking: change.thinking, runtime: change.runtime }, ownerMessage);
	return { by: agent ? "agent" : "owner" };
}

export async function runCommand(text: string, from?: string, by = "owner"): Promise<CommandCard> {
	try {
		return await execute(text, from, by);
	} catch (e) {
		return errorCard(e, text);
	}
}

async function execute(text: string, from?: string, by = "owner"): Promise<CommandCard> {
	const cmd = parseCommand(text);
	if (!cmd) throw new ControlError(`unknown command "${text.trim().split(/\s+/)[0]}"; /help lists them`);
	const t = T();
	const isForce = (a: string) => a === "--force" || a === "force";
	const force = cmd.args.some(isForce);
	const [first, second, third, fourth] = cmd.args.filter(a => !isForce(a));
	const here = from ? convOf(from) : undefined;
	if (cmd.name === "model" || cmd.name === "effort") {
		if (first && projectOf(first)) return projectCommand(first, cmd.name, second, third, force, by);
		const proj = from && projectOf(from);
		if (proj && !(first && namesTarget(first))) return projectCommand(proj, cmd.name, first, second, force, by);
	}
	switch (cmd.name) {
		case "help": {
			const h = t.help(THINKING_LEVELS.join(", "), RESTART_NOTICE_MS / 60_000);
			return card(h.title, h.groups.map(g => ({ label: g.label, value: g.items.map(([c, d]) => `${c}  ${d}`).join("\n") })), { note: h.note });
		}
		case "status": {
			const all = [...lanes.values()];
			const o = orchestratorModel();
			const view = contextView().processes;
			const until = orch.status === "rate-limited" && !Number.isNaN(new Date(orch.rateLimitedUntil).getTime()) ? t.until(clock(new Date(orch.rateLimitedUntil).getTime())) : "";
			const discordState = discord.status.enabled ? (discord.status.connected ? t.discord.connected : t.discord.disconnected) : t.discord.off;
			return card(
				t.statusTitle,
				[
					{ label: NAME, value: [word(orch.status), until, ctxValue(view[0])].filter(Boolean).join(" · ") },
					{ label: t.model, value: ((r: { model: string; thinking: string }) => [modelName(r.model), r.thinking].filter(Boolean).join(" · "))(runningParts("orchestrator", selectorOf(o))) },
					{ label: t.sessions, value: t.sessionsValue(all.length, word("working"), all.filter(l => l.status === "working").length) },
					...view.slice(1).filter(p => p.running).map(p => ({ label: laneLabel(p.name), value: `${word(p.status)} · ${ctxValue(p)}` })),
					{ label: t.subagents, value: ((w: { model: string; thinking: string }) => `${modelName(w.model)} · ${w.thinking}`)(runningPartsFor(workerRuntimeId(), workerModel())) },
					{ label: "Discord", value: discordState },
				],
				{ tone: toneOf(orch.status) },
			);
		}
		case "context": {
			const conv = here && convs.get(here);
			if (here) return card(t.contextTitle, [{ label: t.thisConversation, value: conv ? ctxValue(convCtx(conv)) : t.notRunning }], { note: t.compactNote });
			return card(t.contextTitle, contextView().processes.filter(p => p.kind === "orchestrator" || p.running).map(p => ({ label: p.kind === "orchestrator" ? NAME : laneLabel(p.name), value: ctxValue(p) })), { note: t.compactNote });
		}
		case "compact": {
			if (!first && !here) throw new ControlError("usage: /compact <orchestrator|lane>");
			const r = compactTarget(first ?? here!);
			const state = r.compaction.state ?? "compacting";
			const who = r.target === "orchestrator" ? NAME : convOf(r.target) ? t.thisConversation : laneLabel(r.target);
			return card(t.compactTitle[state](who), [], { tone: state === "done" ? "ok" : state === "error" ? "err" : "busy", note: state === "error" ? r.compaction.error : t.compactNote });
		}
		case "lanes": {
			const all = [...lanes.values()];
			return card(t.sessionsTitle, all.map(l => ({ label: laneLabel(l.name), value: `${word(l.status)} · ${modelName(runningPartsFor(runtimeForLane(l).id, l.model).model)}` })), { note: all.length ? undefined : t.noSessions });
		}
		case "model": {
			if (first && second) {
				const target = normalizeTarget(first);
				const parsed = parseModelCmdArgs(second, third, fourth);
				return changedCard(await setModel(target, parsed.model, parsed.thinking, force, by, parsed.runtime));
			}
			if (first) return targetCard(first, "model");
			const targets = ["orchestrator", "lanes", "workers", ...lanes.keys()].map(normalizeTarget);
			return card(t.modelsTitle, targets.map(tg => { const c = runningPartsFor(runtimeIdOfTarget(tg), selectorOf(currentOf(tg))); return { label: whoIs(tg), value: `${c.model} · ${c.thinking}` }; }), { actions: await modelActions("orchestrator", runningParts("orchestrator", selectorOf(orchestratorModel())).model, "orchestrator"), note: t.modelsNote });
		}
		case "effort": {
			if (first && second) return changedCard(await setModel(normalizeTarget(first), undefined, second, force, by));
			return targetCard(first ?? "orchestrator", "effort");
		}
		case "restart":
			if (first === "gateway") {
				gatewayRestart();
				return card(t.restartGateway, [], { tone: "busy", note: t.restartGatewayNote(RESTART_NOTICE_MS / 60_000) });
			}
			if (first === "orchestrator") {
				restartOrchestrator("/restart orchestrator");
				return card(t.restartMain(NAME), [], { tone: "busy" });
			}
			if (!first) throw new ControlError("usage: /restart gateway|orchestrator|<lane>");
			await restartLane(first, undefined, true);
			return card(t.restartSession(laneLabel(first)), [], { tone: "ok" });
		case "stop":
			if (!first) throw new ControlError("usage: /stop <lane>");
			stopLane(first);
			keepHome(lanes.get(first), discord.homeOf(first));
			void discord.releaseLane(first, lanes.get(first)).catch(e => log(`lane ${first} thread release failed: ${e}`));
			return card(t.stopping(laneLabel(first)), [], { tone: "busy" });
		case "resume":
			if (!first) throw new ControlError("usage: /resume <lane> [text]");
			resumeByName(first, cmd.rest.slice(first.length).trim() || undefined);
			return card(t.resumed(laneLabel(first)), [], { tone: "ok" });
		case "abort":
			if (!first || first === "orchestrator") {
				cancelByOwner();
				return card(t.aborted(NAME), [], { tone: "ok" });
			}
			abortLane(first);
			return card(t.aborted(laneLabel(first)), [], { tone: "ok" });
		case "providers": {
			const { providers: rows, addable } = await providersView();
			const facts = rows.map(p => ({ label: p.name, value: [p.auth === "oauth" ? t.signedIn(p.account) : p.auth === "api_key" ? t.apiKey : t.disconnected, t.models(p.models), p.in_use ? t.inUse : ""].filter(Boolean).join(" · ") }));
			return card(t.providersTitle, facts, {
				note: facts.length ? (addable.length ? t.addable(addable.map(a => a.name).join(", ")) : undefined) : t.noProviders,
				actions: addable.filter(a => a.kind === "oauth").slice(0, CARD_CHOICES_MAX).map(a => ({ label: a.name, send: `/login ${a.id}` })),
			});
		}
		case "login": {
			const code = cmd.rest.slice(first?.length ?? 0).trim();
			const pending = pendingLogin();
			if (!first) return card(t.loginPick, [], { actions: (await loginProviders()).map(p => ({ label: p.name, send: `/login ${p.id}` })) });
			if (first === "cancel") {
				if (!pending) return card(t.loginNone);
				await cancelLogin(pending.provider);
				return card(t.loginCancelled(pending.provider), [], { tone: "ok" });
			}
			if (pending && pending.provider === first && code) {
				const r = await completeLogin(first, pending.id, code);
				if (r.status === "done") return card(r.outcome === "refreshed" ? t.loginRefreshed(r.account ?? first) : r.outcome === "added" ? t.loginAdded(r.account ?? first) : t.loginDone(first), [], { tone: "ok" });
				return card(t.loginOpen, r.url ? [{ label: t.link, value: r.url }] : [], { tone: "busy", note: [r.instructions, r.prompt, t.loginMore(first)].filter(Boolean).join("\n") });
			}
			if (pending) throw new ControlError(pending.provider === first ? `${first} login is in progress; finish the approval in the browser or send the code with /login ${first} <code>` : `${pending.provider} login is in progress; /login cancel stops it`, 409);
			const r = await startLogin(first);
			return card(t.loginOpen, r.url ? [{ label: t.link, value: r.url }] : [], {
				tone: "busy",
				note: [r.instructions, r.needs_code ? t.loginCode(first) : t.loginAfter, r.needs_code ? r.prompt : ""].filter(Boolean).join("\n"),
				actions: [{ label: t.cancel, send: "/login cancel" }],
			});
		}
		case "logout":
			if (!first) throw new ControlError("usage: /logout <provider>");
			await logoutProvider(first);
			return card(t.logoutDone(first), [], { tone: "ok", note: t.logoutNote });
		case "quota": {
			const q = await quota();
			const facts = [
				...q.providers.flatMap(p => {
					const acct = "account" in p && typeof p.account === "string" ? p.account : undefined;
					return p.limits.map(l => ({ label: `${p.provider}${acct ? ` (${label(acct)})` : ""} · ${l.label}`, value: [l.remaining === null ? t.none : t.left(l.unit === "percent" || l.limit === 100 ? `${Math.round(l.remaining)}%` : kTokens(l.remaining)), l.resets_at ? t.resets(clock(l.resets_at)) : ""].filter(Boolean).join(" · ") }));
				}),
				...q.unavailable.map(u => ({ label: u.provider, value: u.reason })),
			];
			return card(t.quotaTitle, facts, { note: facts.length ? undefined : t.noQuota });
		}
		case "account":
			return accountCommand(cmd.rest).then(s => card(t.accountTitle, [], { note: s }), e => {
				if (e instanceof AccountsError) throw new ControlError(e.message, e.status);
				throw e;
			});
		default:
			throw new ControlError(`unknown command "${cmd.name}"`);
	}
}
