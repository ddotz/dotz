// HTTP routes of the work channels, watches, schedules and lanes (the last part of the route chain). Split out of main.ts.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { boundedMap } from "./bounded.ts";
import { DATA_DIR, lanesModel, log, NAME, now, orchestratorModel, paths, selectorOf, splitThinking, workerModel } from "./config.ts";
import { escalations, pickCandidate, wireEscalations, type Configured } from "./escalate.ts";
import { deliverToSession } from "./lanewire.ts";
import { convOfTarget, ownerGate, ownerOnlyModel } from "./model-guard.ts";
import { ensureRuntimeReady, resolveModel, sessionModel, VerifyRequired } from "./control.ts";
import { abortCrossWorker, CrossWorkerBusyError, CrossWorkerConflictError, defaultCrossWorkerModel, formatCrossWorkerNotice, getCrossWorker, listCrossWorkers, runCrossWorker, setCrossWorkerNotifier, startCrossWorker } from "./cross-worker.ts";
import { codingHarnessDir, ensureCodingHarness } from "./dotz-core-install.ts";
import { deferForLimit, limitWaitStarted } from "./limitwait.ts";
import * as discord from "./discord.ts";
import { emit } from "./events.ts";
import { deleteLanes, restoreLanes as restoreTrashedLanes, trashList } from "./lanetrash.ts";
import { abortLane, BUDGET_WINDOW_HOURS, budgetLine, budgetVerdict, estimateOf, handoverLane, isExpensive, laneJustification, lanes, laneList, launch, restartLane, resumeByName, sendToLane, setLaneMode, stopLane, titleProblem, verifyLane } from "./lanes.ts";
import { anthropicUsage, availableModels } from "./providers.ts";
import { keepHome, parseLaneMode, parseRelayMode, persist } from "./lanestate.ts";
import { closeLaneCards, laneVerified, resolveLedgerNoticeItem } from "./notices.ts";
import { convs } from "./convsessions.ts";
import { MAIN, primaryTarget, QUICK } from "./session-key.ts";
import { doneProblem } from "./donesignals.ts";
import { stripHandoff } from "./tone.ts";
import { answerMovesToLane, lanePlace, startedIn } from "./threads.ts";
import { ledger } from "./ledger.ts";
import { ledgerApi } from "./ledger-api.ts";
import { clearProjectBlocked } from "./projectinfo.ts";
import { addSchedule, checksSharingSlot, listScheduleRuns, listSchedules, patchSchedule, removeSchedule, runNow } from "./schedule.ts";
import { clearChannel, endStanding, listSetups, setupChannel, standingLabelKo } from "./workchannels.ts";
import { MAX_TITLE, saveProject } from "./projects.ts";
import { readWatchSettings, writeWatchSettings } from "./watch-settings.ts";
import { readScheduleSettings, writeScheduleSettings } from "./schedule-settings.ts";
import { addWatch, allWatches, approveWatch, listWatches, patchWatch, putWatchScript, removeWatch, runWatch, watchScript } from "./watch.ts";
import { allowLaneRetarget, deliver, queue, out, progress, send, systemNote } from "./outbound.ts";
import { secretIn } from "./secret-scan.ts";
import { LANE_WORK_TEXT, laneWorkId, openLaneRow } from "./lanework.ts";
import { postSettings } from "./discord-post.ts";
import { json, body } from "./routes-util.ts";
import { activeFleetLaunch } from "./fleet-launch.ts";
import { launchWait, waitingLanes } from "./lanelimits.ts";
import { msg } from "./i18n.ts";
import { resolveModelRuntime, runningModel, runningModelFor, runtimeById, runtimeFor, runtimeForLane, RUNTIME_PROVIDERS, runtimeSupportsModel, splitHyphenThinking } from "./runtime/index.ts";
import { parseRuntimeId, workerRuntimeId } from "./runtime/runtime-id.ts";
import { defaultForRole, effectiveRoleModel } from "./role-defaults.ts";
import { isAnthropicProvider, parseModelTarget } from "./usage-primary.ts";

// Lanes are the expensive work, and the omp budget gate only sees task-tool workers, so lane launches check the quota here.
// Every decision (go / blocked / forced / unknown) leaves exactly one hub.log line.
// A refusal carries the 5h window's reset time when the usage report has it (the deferred work's resume_at).
export async function budgetProblem(name: string, est: number, force: boolean, model?: string, runtimeId?: string): Promise<{ text: string; resetAt?: number } | undefined> {
	if (force) {
		log(budgetLine(name, est, undefined, undefined, "forced"));
		return undefined;
	}
	const rtId = runtimeId ?? runtimeFor("lane").id;
	const laneModel = runningModelFor(rtId, model || selectorOf(lanesModel()));
	if (rtId === "agy" || !isAnthropicProvider(parseModelTarget(laneModel).provider)) {
		log(budgetLine(name, est, undefined, undefined, "not anthropic"));
		return undefined;
	}
	// The account lanes really run on (OmO's pinned account may not be omp's login).
	const r = await anthropicUsage("lane", rtId).catch(() => undefined);
	const fiveLimit = r?.limits.find(l => l.id === `anthropic:${BUDGET_WINDOW_HOURS}h`);
	const five = fiveLimit?.amount.remaining;
	const week = r?.limits.find(l => l.id === "anthropic:7d")?.amount.remaining;
	// The 5h window gates (est % assumed use, default 15, and 10% kept); the week is shown, never gates.
	const verdict = budgetVerdict(five, week, est);
	log(`${budgetLine(name, est, five, week, verdict ? "blocked" : typeof five === "number" ? "go" : "unknown")} (account ${r?.account ?? "?"}${r?.problem ? `, ${r.problem}` : ""})`);
	if (!verdict) return undefined;
	return { text: r ? `${verdict} (account ${r.account})` : verdict, resetAt: fiveLimit?.window.resetsAt };
}
const STATE_FILE = () => join(DATA_DIR, "state.json");
const BAD_MODE = "mode must be coding or assistant";
const BAD_RELAY = "relay must be direct or orchestrator";

const laneRows = boundedMap<string, string>(500);
function laneRow(turn: { target?: string; from?: string; handback?: unknown; bookkeeping?: unknown }, name: string, home?: string): void {
	const lane = lanes.get(name), target = turn.from ? (home ?? turn.target) : turn.target;
	if (!lane || !target || turn.handback || turn.bookkeeping || target === `lane:${name}` || openLaneRow(laneRows, target, name, n => lanes.get(n))) return;
	const id = laneWorkId(name, Date.parse(now()));
	laneRows.set(`${target}|${name}`, id);
	void systemNote(target, LANE_WORK_TEXT(lane.title ?? name), "lane", id).catch(e => log(`lane row in ${target} failed: ${e}`));
}

const THINKING_RANK: Record<string, number> = { minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 };

function modelTier(selector: string): number {
	const m = splitThinking(selector.trim()).model.toLowerCase();
	if (/fable|mythos/.test(m)) return 4;
	if (/opus|codex|(?:^|[-/])o[34](?:-|$)|gpt-5\.4-pro/.test(m)) return 3;
	if (/sonnet|gemini-[\d.]+-pro|gpt-[45]/.test(m)) return 2;
	if (/haiku|flash|mini|nano|lite|neon/.test(m)) return 1;
	return 2;
}

function isUpwardEscalation(callerSelector: string | undefined, targetSelector: string): boolean {
	const callerTier = callerSelector ? modelTier(callerSelector) : 2;
	const targetTier = modelTier(targetSelector);
	if (targetTier > callerTier) return true;
	if (!callerSelector || targetTier < callerTier) return false;
	const c = splitThinking(callerSelector.trim());
	const t = splitThinking(targetSelector.trim());
	const cShort = c.model.split("/").pop()?.toLowerCase();
	const tShort = t.model.split("/").pop()?.toLowerCase();
	if (cShort && cShort === tShort && t.thinking && c.thinking) {
		return (THINKING_RANK[t.thinking] ?? 0) > (THINKING_RANK[c.thinking] ?? 0);
	}
	return false;
}

function crossWorkerQueue(source: string | undefined) {
	if (source?.startsWith("lane:")) return undefined;
	const convKey = source && source !== "orchestrator" && source !== "main" ? convs.keyOf(source.startsWith("conv:") ? source.slice(5) : source) : MAIN;
	return { convKey, q: convKey === MAIN ? queue : convs.get(convKey)?.queue };
}

export function installCrossWorkerNotifier(): void {
	setCrossWorkerNotifier(run => {
		const text = formatCrossWorkerNotice(run);
		const src = run.source;
		const fallback = (why: string, e: unknown) => {
			log(`cross-worker ${run.id} ${why} deliver failed (${(e as Error).message}); delivering to main`);
			deliver(text);
		};
		if (src.startsWith("lane:")) {
			const name = src.slice(5);
			const lane = lanes.get(name);
			if (!lane || lane.ownerStopped) return void deliver(`[lane:${name} stopped]\n${text}`);
			try {
				sendToLane(name, text, undefined, true);
			} catch (e) {
				fallback(`lane:${name}`, e);
			}
			return;
		}
		const routed = crossWorkerQueue(src);
		const link = routed?.q?.linkOf(run.id);
		routed?.q?.workersDone([run.id]);
		const reply = link?.target ? { target: link.target, ...(link.replyTo ? { replyTo: link.replyTo } : {}) } : undefined;
		if (routed && routed.convKey !== MAIN && convs.get(routed.convKey)) {
			try {
				convs.deliverTo(routed.convKey, text, reply ?? { target: primaryTarget(routed.convKey) });
			} catch (e) {
				fallback(routed.convKey, e);
			}
		} else {
			deliver(text, reply);
		}
	});
}

// Stronger-model proposals (hub/escalate.ts): the card is the asking session's own message, an approved step goes through the lane launch
// route below (title, Done-when, budget gate and model rules as any launch), and its report and the gateway's notes reach the asking session.
export function installEscalations(): void {
	wireEscalations({
		post: (target, text, source) => {
			emit("outbox", { ts: now(), kind: "out", source, target, text });
			return send(target, text);
		},
		launch: async req => {
			const url = new URL("http://local/api/lanes");
			const res = await routeLanes(new Request(url, { method: "POST", body: JSON.stringify({ ...req, owner_asked_for_lane: true, escalation: true }) }), url, ["api", "lanes"]);
			const answer = res ? await res.json() : { error: "no launch route" };
			return res?.ok ? { lane: String(answer.lane) } : { error: String(answer.error) };
		},
		tell: deliverToSession,
		stop: stopLane,
	});
}

// dotz_escalate (hub/escalate.ts): the asking session's proposal, turned into one decision card or a refusal the model reads.
async function escalateRoute(b: Record<string, unknown>): Promise<Response> {
	const e = escalations();
	if (!e) return json({ error: "stronger-model proposals are not wired in this gateway" }, 503);
	const asker = typeof b.session === "string" && b.session ? b.session : MAIN;
	const step = String(b.step ?? "").trim(), reason = String(b.reason ?? "").trim();
	if (!step || !reason) return json({ error: "step and reason are required: the hard step in your words and why your model is not enough for it" }, 400);
	const lane = asker.startsWith("lane:") ? lanes.get(asker.slice(5)) : undefined;
	if (asker.startsWith("lane:") && !lane) return json({ error: `no session ${asker}` }, 404);
	const current = sessionModel(asker);
	const configured: Configured[] = [
		{ role: "orchestrator", selector: effectiveRoleModel(runningModel("orchestrator", selectorOf(orchestratorModel())), "primary", "orchestrator") },
		{ role: "lanes", selector: effectiveRoleModel(runningModel("lane", selectorOf(lanesModel())), "primary", "lane") },
		{ role: "workers", selector: effectiveRoleModel(workerModel(), "worker", "lane") },
	];
	const allModels = await availableModels();
	const rtId = lane ? runtimeForLane(lane).id : runtimeFor("orchestrator").id;
	const allowed = RUNTIME_PROVIDERS[rtId];
	const scoped = allowed ? allModels.filter(m => allowed.includes(m.provider)) : allModels;
	const offer = pickCandidate({ current, configured, available: scoped.length ? scoped : allModels, ownerOnly: s => ownerOnlyModel(s) });
	const handover = lane ? { brief: join(paths.lanes, lane.name, "brief.md"), report: join(paths.lanes, lane.name, "report.md") } : {};
	const r = await e.propose({ asker, cwd: lane?.cwd ?? String(b.cwd ?? ""), current, offer, step, reason, est: estimateOf(b.est), ...handover });
	log(`escalate: ${asker} on ${current} -> ${offer ?? "no candidate"}: ${"refused" in r ? `refused (${r.refused})` : "card posted"}`);
	return "refused" in r ? json({ error: r.refused }, 409) : json(r);
}

const readLastReport = (name: string): string => {
	try {
		return stripHandoff(readFileSync(join(paths.lanes, name, "report.md"), "utf8"));
	} catch {
		return "";
	}
};

async function launchLaneRoute(req: Request, agent: boolean): Promise<Response> {
	const b = await body(req);
	if (b.session === QUICK) return json({ error: "the quick chat does not launch sessions; hand it to main with dotz_conv send main" }, 403);
	const mode = parseLaneMode(b.mode);
	if (b.mode !== undefined && !mode) return json({ error: BAD_MODE }, 400);
	const relay = parseRelayMode(b.relay);
	if (b.relay !== undefined && !relay) return json({ error: BAD_RELAY }, 400);
	const conv = typeof b.session === "string" && b.session ? b.session : MAIN;
	const rawRuntime = typeof b.runtime === "string" && b.runtime.trim() ? b.runtime.trim() : undefined;
	const explicitLaneRuntime = rawRuntime ? parseRuntimeId(rawRuntime) : undefined;
	if (rawRuntime && !explicitLaneRuntime) return json({ error: `unknown runtime "${rawRuntime}"` }, 400);
	const rawWorkerRuntime = typeof b.worker_runtime === "string" && b.worker_runtime.trim() ? b.worker_runtime.trim() : undefined;
	const explicitWorkerRuntime = rawWorkerRuntime ? parseRuntimeId(rawWorkerRuntime) : undefined;
	if (rawWorkerRuntime && !explicitWorkerRuntime) return json({ error: `unknown worker_runtime "${rawWorkerRuntime}"` }, 400);
	let laneModelSelector = typeof b.model === "string" && b.model.trim() ? b.model.trim() : undefined;
	let ownerAskedModel = false;
	if (laneModelSelector) {
		const split = splitHyphenThinking(laneModelSelector);
		const baseModel = split.model;
		const baseThinking = split.thinking || undefined;
		if (!baseModel.includes("/")) {
			const all = await availableModels();
			const scoped = explicitLaneRuntime ? all.filter(m => runtimeSupportsModel(explicitLaneRuntime, m.selector)) : all;
			const pool = scoped.length ? scoped : all;
			if (pool.length) {
				try {
					const picked = resolveModel(baseModel, pool);
					laneModelSelector = baseThinking ? `${picked}:${baseThinking}` : picked;
				} catch (e) {
					log(`lane model lookup skipped: ${(e as Error).message}`);
				}
			}
		}
		if (b.owner_message !== undefined) {
			const verifiedSplit = splitThinking(laneModelSelector);
			const modelGate = ownerGate(agent, { conv: convOfTarget(conv), model: verifiedSplit.model, thinking: verifiedSplit.thinking || baseThinking, runtime: explicitLaneRuntime }, b.owner_message);
			if ("denied" in modelGate) return json({ error: modelGate.denied, owner_message_required: true }, 403);
			ownerAskedModel = true;
		}
	}
	let workerModelSelector = typeof b.worker_model === "string" && b.worker_model.trim() ? b.worker_model.trim() : undefined;
	let workerBaseThinking: string | undefined;
	if (workerModelSelector) {
		const wSplit = splitHyphenThinking(workerModelSelector);
		const wBaseModel = wSplit.model;
		workerBaseThinking = wSplit.thinking || undefined;
		if (!wBaseModel.includes("/")) {
			const all = await availableModels();
			const scoped = explicitWorkerRuntime ? all.filter(m => runtimeSupportsModel(explicitWorkerRuntime, m.selector)) : all;
			const pool = scoped.length ? scoped : all;
			if (pool.length) {
				try {
					const picked = resolveModel(wBaseModel, pool);
					workerModelSelector = workerBaseThinking ? `${picked}:${workerBaseThinking}` : picked;
				} catch (e) {
					log(`lane worker model lookup skipped: ${(e as Error).message}`);
				}
			}
		}
	}
	const effectiveWorkerRuntime = resolveModelRuntime(workerModelSelector || workerModel(), {
		explicit: explicitWorkerRuntime,
		explicitModel: Boolean(workerModelSelector),
		role: "worker",
	});
	if (workerModelSelector && !runtimeSupportsModel(effectiveWorkerRuntime, workerModelSelector)) {
		return json({ error: `runtime "${effectiveWorkerRuntime}" does not support worker model "${workerModelSelector}"` }, 400);
	}
	let ownerAskedWorkerModel = false;
	if (agent && (workerModelSelector || explicitWorkerRuntime)) {
		const wVerified = workerModelSelector ? splitThinking(workerModelSelector) : undefined;
		const workerGate = ownerGate(
			agent,
			{
				conv: convOfTarget(conv),
				model: wVerified?.model,
				thinking: wVerified?.thinking || workerBaseThinking || undefined,
				runtime: explicitWorkerRuntime,
			},
			b.owner_message,
		);
		if ("denied" in workerGate) return json({ error: workerGate.denied, owner_message_required: true }, 403);
		ownerAskedWorkerModel = true;
	}
	let targetSelector = laneModelSelector || selectorOf(lanesModel());
	const effectiveLaneRuntime = resolveModelRuntime(targetSelector, { explicit: explicitLaneRuntime, explicitModel: Boolean(laneModelSelector), role: "lane" });
	if (!runtimeSupportsModel(effectiveLaneRuntime, targetSelector)) {
		if (laneModelSelector) {
			return json({ error: `runtime "${effectiveLaneRuntime}" does not support model "${targetSelector}"` }, 400);
		}
		targetSelector = defaultForRole("primary", "lane", effectiveLaneRuntime);
	}
	const launchModel = laneModelSelector ?? (explicitLaneRuntime && !runtimeSupportsModel(effectiveLaneRuntime, selectorOf(lanesModel())) ? targetSelector : undefined);
	const asked = Boolean(b.owner_asked_for_fable) || !agent;
	const dear = [ownerAskedModel ? undefined : laneModelSelector, ownerAskedWorkerModel ? undefined : workerModelSelector].filter(m => m && isExpensive(String(m)));
	if (dear.length && !asked) return json({ error: `Fable and max/xhigh-effort models (${dear.join(", ")}) run only when the owner explicitly asks for them. Use the defaults, or relaunch with owner_asked_for_fable=true after they ask.` }, 409);
	const unjustified = laneJustification(b.why, b.hours, Boolean(b.owner_asked_for_lane) || ownerAskedModel);
	if (unjustified) {
		log(`lane ${String(b.name)} refused: ${unjustified}`);
		return json({ error: unjustified }, 409);
	}
	const briefSecret = secretIn(String(b.brief ?? ""), { dataDir: DATA_DIR });
	if (briefSecret) {
		log(`lane ${String(b.name)} refused: brief ${briefSecret}`);
		return json({ error: `Blocked by dotz: lane brief ${briefSecret}. Pass the file path in ~/.dotz/secrets instead of pasting values.` }, 422);
	}
	const unchecked = doneProblem(String(b.brief ?? ""), Boolean(b.owner_asked_for_lane));
	if (unchecked) {
		log(`lane ${String(b.name)} refused: ${unchecked}`);
		return json({ error: unchecked }, 409);
	}
	const unnamed = titleProblem(b.title, { key: String(b.name), cwd: String(b.cwd ?? "") });
	if (unnamed) {
		log(`lane ${String(b.name)} refused: ${unnamed}`);
		return json({ error: unnamed }, 409);
	}
	const fleetLaunch = activeFleetLaunch();
	const toPlace = () => ({ cwd: String(b.cwd ?? ""), title: String(b.title).trim(), brief: String(b.brief ?? ""), why: String(b.why).trim(), ...(b.hours !== undefined ? { hours: Number(b.hours) } : {}), ...(b.est !== undefined ? { est: Number(b.est) } : {}), ...(b.owner_asked_for_lane ? { owner_asked_for_lane: true } : {}), conv });
	if (typeof b.computer === "string" && b.computer.trim() && !fleetLaunch?.isSelf(b.computer)) {
		if (!fleetLaunch) return json({ error: msg().fleetUnsent }, 409);
		const placed = await fleetLaunch.placeLaunch(toPlace(), { computer: b.computer });
		return placed.ok ? json({ ok: true, placed: placed.computer, lane: placed.lane }) : json({ error: placed.error }, 409);
	}
	const cwdStr = String(b.cwd ?? "");
	if (!cwdStr.startsWith("/") || !existsSync(cwdStr)) return json({ error: `cwd must be an existing absolute path: ${cwdStr}` }, 400);
	if (explicitLaneRuntime || effectiveLaneRuntime !== runtimeFor("lane").id) {
		try {
			await ensureRuntimeReady(effectiveLaneRuntime, Boolean(explicitLaneRuntime));
		} catch (e) {
			if (e instanceof VerifyRequired) return json({ error: e.message, verify_required: true, login_required: e.loginRequired, runtime: e.runtime, ...(e.command ? { command: e.command } : {}) }, 409);
			throw e;
		}
	}
	if (explicitWorkerRuntime || (workerModelSelector && effectiveWorkerRuntime !== workerRuntimeId())) {
		try {
			await ensureRuntimeReady(effectiveWorkerRuntime, Boolean(explicitWorkerRuntime));
		} catch (e) {
			if (e instanceof VerifyRequired) return json({ error: e.message, verify_required: true, login_required: e.loginRequired, runtime: e.runtime, ...(e.command ? { command: e.command } : {}) }, 409);
			throw e;
		}
	}
	const est = estimateOf(b.est, String(b.brief ?? ""));
	const tight = await budgetProblem(String(b.name), est, Boolean(b.force), launchModel, effectiveLaneRuntime);
	if (tight) {
		const resumeAt = new Date(tight.resetAt && tight.resetAt > Date.now() ? tight.resetAt : Date.now() + BUDGET_WINDOW_HOURS * 3600_000).toISOString();
		deferForLimit(STATE_FILE(), String(b.name), String(b.title ?? "").trim(), resumeAt, progress, log);
		return json({ error: `budget gate: ${tight.text}. Ask the owner (now / after reset / smaller); relaunch with force=true only after they say now, or with a smaller est.`, resume_at: resumeAt }, 409);
	}
	const priority = Boolean(b.owner_asked_for_lane);
	const placedAuto = b.peer ? undefined : await fleetLaunch?.placeAuto(toPlace(), launchWait(cwdStr, priority) ?? (priority ? waitingLanes().find(l => l.priority)?.waiting : waitingLanes()[0]?.waiting));
	if (placedAuto?.ok) return json({ ok: true, placed: placedAuto.computer, lane: placedAuto.lane });
	const peer = b.peer && typeof b.peer.name === "string" && typeof b.peer.conv === "string" ? { name: b.peer.name, conv: b.peer.conv } : undefined;
	const home = b.home ? String(b.home) : undefined;
	if (home && discord.status.enabled) discord.homeChannel(home);
	const turns = typeof b.session === "string" && b.session && b.session !== MAIN ? convs.get(b.session)?.queue : queue;
	const asking = b.escalation || peer || !turns ? undefined : turns.current();
	const origin = { home, asking: asking?.from ? primaryTarget(conv) : asking?.target, askingMessage: asking?.from ? undefined : asking?.replyTo, isWork: (id: string) => Boolean(discord.channels.work[id]), threadParent: (id: string) => discord.channels.threads[id]?.parent };
	const place = lanePlace({ ...origin, discordForWeb: postSettings().web_lanes });
	const targetRtForLaunch = explicitLaneRuntime || effectiveLaneRuntime !== runtimeFor("lane").id ? effectiveLaneRuntime : undefined;
	const targetWorkerRtForLaunch = explicitWorkerRuntime || (workerModelSelector && effectiveWorkerRuntime !== workerRuntimeId() ? effectiveWorkerRuntime : undefined);
	if ((mode ?? "coding") === "coding" && runtimeById(effectiveLaneRuntime).caps.doneGate && !codingHarnessDir(DATA_DIR)) {
		for (const line of await ensureCodingHarness(DATA_DIR).catch(e => [`coding harness install failed: ${(e as Error).message}`])) log(line);
	}
	const lane = launch(String(b.name), cwdStr, String(b.brief ?? ""), launchModel, workerModelSelector, asked || (ownerAskedModel && Boolean(laneModelSelector && isExpensive(laneModelSelector))) || (ownerAskedWorkerModel && Boolean(workerModelSelector && isExpensive(workerModelSelector))), String(b.title).trim(), typeof b.session === "string" && b.session && b.session !== MAIN ? b.session : undefined, peer, mode, targetRtForLaunch, targetWorkerRtForLaunch, priority);
	if (relay) {
		lane.relay = relay;
		persist(lane);
	}
	if (place.kind === "web") {
		lane.web = true;
		persist(lane);
	}
	const goal = /^(?:목표|Goal)[^:：]*[:：]\s*(.+)$/im.exec(String(b.brief ?? ""))?.[1]?.slice(0, 300);
	const starter = goal ? `[run] ${b.title ? String(b.title) : lane.name}: ${goal}` : undefined;
	const channel = await discord.laneChannel(lane.name, b.title ? String(b.title) : undefined, place, starter, goal).catch(e => {
		log(`lane channel failed: ${e}`);
		return undefined;
	});
	const parent = discord.channels.homes[lane.name] ?? startedIn(origin);
	if (parent) {
		lane.home = parent;
		const homeName = discord.channels.work[parent];
		if (homeName) lane.homeName = homeName;
		persist(lane);
	}
	if (asking) laneRow(asking, lane.name, primaryTarget(conv));
	if (channel && turns && asking?.target && !asking.from && !asking.handback && !asking.bookkeeping && answerMovesToLane(place, asking.target)) {
		const laneTarget = `lane:${lane.name}`;
		allowLaneRetarget(conv, laneTarget, "lane-retarget");
		turns.retarget(asking.target, laneTarget);
	}
	log(`lane ${lane.name} why (${b.owner_asked_for_lane ? "owner asked" : `${Number(b.hours)}h`}): ${String(b.why).trim().slice(0, 300)}`);
	limitWaitStarted(STATE_FILE(), lane.name, lane.title ?? "", progress, log);
	emit("outbox", { ts: now(), kind: "lane_start", source: "hub", lane: lane.name, ...(lane.title ? { title: lane.title } : {}), text: `lane ${lane.name} started in ${lane.cwd}` });
	return json({ ok: true, lane: lane.name, channel, ...(lane.waiting ? { waiting: lane.waiting } : {}) });
}

async function routeCrossWorkers(req: Request, url: URL, parts: string[], agent: boolean): Promise<Response | undefined> {
	try {
		if (req.method === "GET" && parts.length === 2) {
			return json({ workers: listCrossWorkers(url.searchParams.get("source") ?? undefined) });
		}
		if (req.method === "GET" && parts[2] && parts.length === 3) {
			const worker = getCrossWorker(parts[2]);
			return worker ? json({ worker }) : json({ error: `no cross-worker ${parts[2]}` }, 404);
		}
		if (req.method === "POST" && parts[2] === "run" && parts.length === 3) {
			const b = await body(req);
			const prompt = String(b.prompt ?? "").trim();
			if (!prompt) return json({ error: "prompt is required" }, 400);
			const rawRuntime = typeof b.runtime === "string" && b.runtime.trim() ? b.runtime.trim() : undefined;
			const explicitRuntime = rawRuntime ? parseRuntimeId(rawRuntime) : undefined;
			if (rawRuntime && !explicitRuntime) return json({ error: `unknown runtime "${rawRuntime}"` }, 400);
			const rawModel = typeof b.model === "string" && b.model.trim() ? b.model.trim() : undefined;
			if (!rawModel && !rawRuntime) {
				return json({ error: "specify at least one of model or runtime; use native subagents for same-runtime work" }, 400);
			}
			let modelSelector = rawModel;
			const thinking = typeof b.thinking === "string" && b.thinking.trim() ? b.thinking.trim() : undefined;
			if (modelSelector && !modelSelector.includes("/")) {
				const stripped = splitHyphenThinking(modelSelector);
				const all = await availableModels();
				const scoped = explicitRuntime ? all.filter(m => runtimeSupportsModel(explicitRuntime, m.selector)) : all;
				const pool = scoped.length ? scoped : all;
				if (pool.length) {
					const picked = resolveModel(stripped.model, pool);
					modelSelector = stripped.thinking ? `${picked}:${stripped.thinking}` : picked;
				} else if (stripped.thinking) {
					modelSelector = `${stripped.model}:${stripped.thinking}`;
				}
			}
			const baseSelector = modelSelector || defaultCrossWorkerModel(explicitRuntime);
			const effectiveSelector = thinking ? selectorOf({ model: splitThinking(baseSelector).model, thinking }) : baseSelector;
			const resolvedRt = resolveModelRuntime(effectiveSelector, { explicit: explicitRuntime, explicitModel: Boolean(rawModel), role: "worker" });
			if (!runtimeSupportsModel(resolvedRt, effectiveSelector)) {
				return json({ error: `runtime "${resolvedRt}" does not support model "${effectiveSelector}"` }, 400);
			}
			const effSplit = splitThinking(effectiveSelector);
			const source = typeof b.source === "string" && b.source.trim() ? b.source.trim() : undefined;
			const callerRuntime = typeof b.caller_runtime === "string" ? parseRuntimeId(b.caller_runtime) : undefined;
			const rawCallerModel =
				typeof b.caller_model === "string" && b.caller_model.trim()
					? b.caller_model.trim()
					: source
						? sessionModel(source === "orchestrator" ? MAIN : source)
						: undefined;
			if (callerRuntime && callerRuntime === resolvedRt) {
				const baseOf = (s: string): string => (resolvedRt === "agy" ? splitHyphenThinking(s).model : splitThinking(s).model);
				const effBase = baseOf(effectiveSelector);
				const runningBase = baseOf(runningModelFor(resolvedRt, effectiveSelector));
				const callerBase = rawCallerModel ? baseOf(rawCallerModel) : undefined;
				const callerShort = callerBase?.split("/").pop();
				const sameModel =
					!rawModel ||
					(callerBase !== undefined &&
						(callerBase === effBase ||
							callerBase === runningBase ||
							callerShort === effBase.split("/").pop() ||
							callerShort === runningBase.split("/").pop()));
				if (sameModel) return json({ error: "same runtime and model as caller; use native subagents instead of dotz_worker" }, 400);
			}
			const ownerOnly = isExpensive(effectiveSelector) || Boolean(ownerOnlyModel(effectiveSelector));
			const escalating = isUpwardEscalation(rawCallerModel, effectiveSelector);
			let ownerApproved = !agent;
			if (agent && (ownerOnly || escalating)) {
				const gate = ownerGate(agent, { conv: convOfTarget(source), model: rawModel ? effSplit.model : undefined, thinking: thinking || (rawModel ? effSplit.thinking : undefined), runtime: explicitRuntime }, b.owner_message);
				if ("denied" in gate) return json({ error: gate.denied, owner_message_required: true }, 403);
				ownerApproved = true;
			}
			if (ownerOnly && !ownerApproved && !b.owner_asked_for_fable) {
				return json({ error: `Fable and expensive/max-effort models (${effectiveSelector}) run only when the owner explicitly asks for them.` }, 409);
			}
			const label = typeof b.label === "string" && b.label.trim() ? b.label.trim() : undefined;
			const tight = await budgetProblem(label ?? "cross-worker", estimateOf(b.est, prompt), Boolean(b.force), effectiveSelector, resolvedRt);
			if (tight) {
				const resumeAt = new Date(tight.resetAt && tight.resetAt > Date.now() ? tight.resetAt : Date.now() + BUDGET_WINDOW_HOURS * 3600_000).toISOString();
				return json({ error: `budget gate: ${tight.text}`, resume_at: resumeAt }, 409);
			}
			try {
				await ensureRuntimeReady(resolvedRt, Boolean(explicitRuntime));
			} catch (e) {
				if (e instanceof VerifyRequired) return json({ error: e.message, verify_required: true, login_required: e.loginRequired, runtime: e.runtime, ...(e.command ? { command: e.command } : {}) }, 409);
				throw e;
			}
			const cwOpts = {
				prompt,
				model: modelSelector,
				thinking,
				runtime: resolvedRt,
				cwd: typeof b.cwd === "string" && b.cwd.trim() ? b.cwd.trim() : undefined,
				label,
				source,
				mode: (b.mode === "readonly" ? "readonly" : "edit") as "readonly" | "edit",
				sessionKey: typeof b.session_key === "string" && b.session_key.trim() ? b.session_key.trim() : undefined,
				maxTurns: typeof b.max_turns === "number" ? b.max_turns : undefined,
				maxToolCalls: typeof b.max_tool_calls === "number" ? b.max_tool_calls : undefined,
				maxTokens: typeof b.max_tokens === "number" ? b.max_tokens : undefined,
			};
			if (b.wait === true) {
				const timeoutMs = Math.min(typeof b.timeout_ms === "number" ? b.timeout_ms : 120_000, 120_000);
				const worker = await runCrossWorker({ ...cwOpts, timeoutMs, signal: req.signal });
				return json({ ok: true, worker });
			}
			const started = startCrossWorker({ ...cwOpts, timeoutMs: typeof b.timeout_ms === "number" ? b.timeout_ms : undefined });
			crossWorkerQueue(source)?.q?.workersSpawned([{ id: started.run.id, description: started.run.label }]);
			return json({ ok: true, async: true, worker: started.run }, 202);
		}
		if (req.method === "POST" && parts[2] && parts[3] === "abort" && parts.length === 4) {
			return json({ ok: abortCrossWorker(parts[2]) });
		}
	} catch (error) {
		if (error instanceof CrossWorkerConflictError) return json({ error: error.message }, 409);
		if (error instanceof CrossWorkerBusyError) return json({ error: error.message }, 429);
		return json({ error: (error as Error).message }, 400);
	}
}

export async function routeLanes(req: Request, url: URL, parts: string[], agent = false): Promise<Response | undefined> {
	if (parts[0] === "api" && parts[1] === "channels") {
		try {
			if (req.method === "GET") return json({ work_channels: Object.entries(discord.channels.work).map(([id, name]) => ({ channel: `ch:${id}`, name })), setups: listSetups() });
			if (req.method === "POST" && parts[2] === "create") {
				const wanted = String((await body(req)).name ?? "");
				const plain = titleProblem(wanted);
				if (plain) return json({ error: plain.replace(/^title/, "channel name") }, 409);
				const c = await discord.createWorkChannel(wanted);
				// Its project record, as the web's 새 프로젝트 writes one (hub/projects.ts createProject): the title as asked and the time it was made.
				saveProject({ key: `ch:${c.id}`, title: wanted.trim().slice(0, MAX_TITLE) });
				return json({ ok: true, channel: `ch:${c.id}`, name: c.name });
			}
			if (req.method === "POST" && parts[2] === "thread_status") {
				const b = await body(req);
				const state = String(b.status);
				if (state !== "working" && state !== "waiting" && state !== "done") return json({ error: "status must be working, waiting or done" }, 400);
				const name = await discord.threadStatus(String(b.thread ?? ""), state);
				const parent = state === "done" ? discord.threadInfo(String(b.thread).replace(/^th:/, ""))?.parentTarget : undefined;
				if (parent?.startsWith("ch:")) endStanding(parent, "task");
				return json({ ok: true, name });
			}
			if (req.method === "POST" && parts[2] === "thread") {
				const b = await body(req);
				// The first paragraph is the parent-channel message the thread hangs from; the rest goes inside the thread.
				const text = String(b.text ?? "").trim();
				const cut = text.indexOf("\n\n");
				const starter = cut < 0 ? text : text.slice(0, cut);
				const rest = cut < 0 ? "" : text.slice(cut + 2).trim();
				const t = await discord.createThread(String(b.channel ?? "chat"), String(b.name ?? "").trim(), starter || undefined);
				if (rest) await out(`th:${t.id}`, rest, undefined, { source: "orchestrator" });
				return json({ ok: true, thread: `th:${t.id}`, name: t.name });
			}
			if (req.method === "POST" && parts[2] === "setup") {
				const b = await body(req);
				const id = String(b.channel ?? "").replace(/^ch:/, "");
				const name = discord.channels.work[id];
				if (!name) return json({ error: `ch:${id} is not a work channel (only channels under the ${NAME} category)` }, 400);
				const setup = setupChannel(b, name, existsSync(paths.rules) ? readFileSync(paths.rules, "utf8") : "");
				const rows = [
					setup.purpose ? `- **목적:** ${setup.purpose}` : "",
					setup.logins.length ? `- **로그인 유지:** ${setup.logins.join(", ")}` : "",
					setup.monitors.length ? `- **모니터링:** ${setup.monitors.length}개` : "",
					setup.standing ? `- **자동 처리:** ${setup.standing} (${standingLabelKo(setup)})` : "",
				].filter(Boolean).join("\n");
				void out(`ch:${id}`, `이 채널 자동 관리 설정을 저장했어요.${rows ? `\n\n${rows}` : ""}`, undefined, { source: "gateway" }).catch(e => log(`setup note failed: ${e}`));
				return json({ ok: true, setup });
			}
			if (req.method === "DELETE" && parts[2]) return json({ ok: clearChannel(parts[2]) });
		} catch (error) {
			return json({ error: (error as Error).message }, 400);
		}
	}
	if (parts[0] === "api" && parts[1] === "watches") {
		try {
			if (parts[2] && parts[3] === "script" && parts.length === 4) {
				if (req.method === "GET") return json(watchScript(parts[2]));
				if (req.method === "PUT") return json({ ok: true, ...putWatchScript(parts[2], (await body(req)).text) });
			}
			// A monitor's settings (hub/watch-settings.ts): GET reads, PATCH is the one write path, shared by the switches, a change card and a peer.
			if (parts[2] && parts[3] === "settings" && parts.length === 4 && (req.method === "GET" || req.method === "PATCH")) {
				if (!allWatches().some(w => w.id === parts[2] || w.name === parts[2])) return json({ error: `no watch ${parts[2]}` }, 404);
				return json({ key: `w:${parts[2]}`, fields: req.method === "GET" ? readWatchSettings(parts[2]) : writeWatchSettings(parts[2], (await body(req)).values) });
			}
			if (req.method === "GET") return json(listWatches());
			if (req.method === "POST" && parts[2] && parts[3] === "approve") return json({ ok: true, watch: approveWatch(parts[2]) });
			if (req.method === "PATCH" && parts[2]) return json(patchWatch(parts[2], await body(req)));
			// Run one watch now (the peer action `watch run`, hub/peer-monitor.ts); the round runs behind the request.
			if (req.method === "POST" && parts[2] && parts[3] === "run") {
				if (!allWatches().some(w => w.id === parts[2] || w.name === parts[2])) return json({ error: `no watch ${parts[2]}` }, 404);
				void runWatch(parts[2], true).catch(e => log(`watch run failed: ${(e as Error).message}`));
				return json({ ok: true });
			}
			if (req.method === "POST") return json({ ok: true, watch: addWatch(await body(req), existsSync(paths.rules) ? readFileSync(paths.rules, "utf8") : "") });
			if (req.method === "DELETE" && parts[2]) {
				const owned = allWatches().find(w => (w.id === parts[2] || w.name === parts[2]) && w.channels?.length);
				if (owned) return json({ error: `watch ${owned.name} belongs to a work channel setup (${owned.channels!.map(c => `ch:${c}`).join(", ")}); change that setup instead` }, 409);
				return json({ ok: removeWatch(parts[2]) });
			}
		} catch (error) {
			return json({ error: (error as Error).message }, 400);
		}
	}
	if (parts[0] === "api" && parts[1] === "schedules") {
		try {
			// A schedule's settings screen (hub/schedule-settings.ts): the same GET / PATCH shape as a monitor's.
			if (parts[2] && parts[3] === "settings" && parts.length === 4 && (req.method === "GET" || req.method === "PATCH")) {
				if (!listSchedules().some(s => s.id === parts[2])) return json({ error: `no schedule ${parts[2]}` }, 404);
				return json({ key: `s:${parts[2]}`, fields: req.method === "GET" ? readScheduleSettings(parts[2]) : writeScheduleSettings(parts[2], (await body(req)).values) });
			}
			if (req.method === "POST" && parts[2] && parts[3] === "run" && parts.length === 4) {
				if (!listSchedules().some(s => s.id === parts[2]) && !listScheduleRuns().some(r => r.scheduleId === parts[2])) return json({ error: `no schedule ${parts[2]}` }, 404);
				return json({ run: runNow(parts[2]) });
			}
			if (req.method === "GET") return json({ items: listSchedules(), runs: listScheduleRuns() });
			if (req.method === "POST") {
				const schedule = addSchedule(await body(req));
				// A check fires on the :00 / :30 grid: the answer names its slot and the checks it shares the turn with.
				return json({ ok: true, schedule, ...(schedule.kind === "check" ? { slot: schedule.at, shares_turn_with: checksSharingSlot(schedule) } : {}) });
			}
			if (req.method === "PATCH" && parts[2]) return json(patchSchedule(parts[2], await body(req), agent));
			if (req.method === "DELETE" && parts[2]) return json({ ok: removeSchedule(parts[2]) });
		} catch (error) {
			return json({ error: (error as Error).message }, 400);
		}
	}
	if (parts[0] === "api" && parts[1] === "escalate" && parts.length === 2 && req.method === "POST") return escalateRoute(await body(req));
	if (parts[0] === "api" && parts[1] === "ledger") {
		try {
			const payload = req.method === "GET" ? {} : await body(req);
			const answer = ledgerApi(ledger, req.method, parts.slice(2), url.searchParams, payload, Date.now(), { clearStalled: clearProjectBlocked });
			if (answer) {
				if (answer.status === 200 && req.method === "POST") {
					if (parts[2] === "stalled" && parts[3] === "clear" && typeof payload.key === "string") {
						resolveLedgerNoticeItem({ kind: "stalled", key: payload.key.trim(), ...(typeof payload.line === "string" && payload.line.trim() ? { line: payload.line.trim() } : {}) });
					} else if (parts[2] && (parts[3] === "done" || parts[3] === "cancel")) {
						resolveLedgerNoticeItem({ kind: "ledger", id: parts[2], state: parts[3] === "done" ? "done" : "cancelled" });
					}
				}
				return json(answer.body, answer.status);
			}
		} catch (error) {
			return json({ error: (error as Error).message }, (error as { status?: number }).status ?? 400);
		}
	}
	if (parts[0] === "api" && parts[1] === "lanes") {
		try {
			if (req.method === "GET" && parts.length === 2) return json(laneList());
			// Ended lanes only, into the trash (lanetrash.ts); 409 when nothing could be deleted, with the reason per lane.
			if (req.method === "GET" && parts[2] === "trash" && parts.length === 3) return json({ items: trashList() });
			if (req.method === "POST" && (parts[2] === "delete" || parts[2] === "restore") && parts.length === 3) {
				const b = await body(req);
				const given = parts[2] === "delete" ? b.names : b.ids;
				const list = (Array.isArray(given) ? given : []).map(String);
				if (!list.length) return json({ error: parts[2] === "delete" ? "names required" : "ids required" }, 400);
				const results = parts[2] === "delete" ? deleteLanes(list) : restoreTrashedLanes(list);
				const ok = results.some(r => r.ok);
				return json({ ok, results, ...(ok ? {} : { error: results.map(r => (r.ok ? "" : r.error)).join("; ") }) }, ok ? 200 : 409);
			}
			if (req.method === "DELETE" && parts[3] === "data" && parts.length === 4) {
				const [r] = deleteLanes([parts[2]]);
				return r!.ok ? json(r) : json({ error: r!.error }, 409);
			}
			if (req.method === "POST" && parts.length === 2) return launchLaneRoute(req, agent);
			if (req.method === "POST" && parts[3] === "send") {
				const b = await body(req);
				sendToLane(parts[2], String(b.text ?? ""));
				// Sent in a turn the owner started, this carries his word to the session: its card waits on him no longer. Any other turn's message leaves it open.
				const conv = typeof b.session === "string" && b.session ? b.session : MAIN;
				const turn = (convs.get(conv)?.queue ?? queue).current();
				if (turn?.target && !turn.done) closeLaneCards(parts[2]);
				if (turn) laneRow(turn, parts[2]!, primaryTarget(conv));
				return json({ ok: true });
			}
			if (req.method === "POST" && parts[3] === "restart") {
				await restartLane(parts[2], undefined, true);
				return json({ ok: true });
			}
			if (req.method === "POST" && parts[3] === "mode") {
				const mode = parseLaneMode((await body(req)).mode);
				if (!mode) return json({ error: BAD_MODE }, 400);
				return json({ ok: true, mode, applied: await setLaneMode(parts[2], mode) });
			}
			if (req.method === "POST" && parts[3] === "resume") {
				const text = String((await body(req)).text ?? "").trim();
				resumeByName(parts[2], text || undefined);
				return json({ ok: true });
			}
			if (req.method === "POST" && parts[3] === "handover") {
				const text = String((await body(req)).text ?? "").trim();
				handoverLane(parts[2], text || undefined);
				return json({ ok: true });
			}
			if (req.method === "POST" && parts[3] === "verify") {
				const b = await body(req);
				verifyLane(parts[2], String(b.text ?? ""), b.force === true);
				laneVerified(parts[2], readLastReport(parts[2]));
				return json({ ok: true });
			}
			if (req.method === "POST" && parts[3] === "abort") {
				abortLane(parts[2]);
				return json({ ok: true });
			}
			if (req.method === "DELETE" && parts.length === 3) {
				stopLane(parts[2]);
				keepHome(lanes.get(parts[2]), discord.homeOf(parts[2]));
				void discord.releaseLane(parts[2], lanes.get(parts[2])).catch(e => log(`lane ${parts[2]} thread release failed: ${e}`));
				return json({ ok: true });
			}
		} catch (error) {
			return json({ error: (error as Error).message }, 400);
		}
	}
	if (parts[0] === "api" && parts[1] === "cross-workers") return routeCrossWorkers(req, url, parts, agent);
}
