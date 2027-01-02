// HTTP routing of the hub: the install files, the identity check and the first part of the route chain; the rest is routes-settings.ts and routes-lanes.ts.
// Split out of main.ts; the restart hooks come from main as plumbing, so this module never imports it.
import { readFileSync } from "node:fs";
import { boundedMap } from "./bounded.ts";
import { dropAnsweredMailDraft } from "./draft-drop.ts";
import { approvalRoute, webAnswer } from "./approval-wire.ts";
import { replies, setReplyBot } from "./reply-wire.ts";
import { replyRoute } from "./reply-route.ts";
import { join } from "node:path";
import { cloudflareGate } from "./devices.ts";
import { type Confirm, nativeConfirm } from "./local-login-dialog.ts";
import { createLocalLogin } from "./local-login.ts";
import { createWebAccess, localBrowser, WebAccessError, webAccessRoute } from "./web-access.ts";
import type { Server } from "bun";
import { ADDRESS, cfg, DATA_DIR, HUB_TOKEN, log, NAME, now, PORT, setMachineName } from "./config.ts";
import { runningModel } from "./runtime/index.ts";
import { lang, msg } from "./i18n.ts";
import { buildWaitlist } from "./waitlist.ts";
import { keyedSelector } from "./fallback.ts";
import { changeTarget, ControlError, resolveModel, targetView, ForceRequired, VerifyRequired } from "./control.ts";
import { isAgentRequest } from "./model-guard.ts";
import * as discord from "./discord.ts";
import { authRoute, pendingAuth } from "./auth.ts";
import { pushRoute } from "./push.ts";
import { INTEGRATIONS } from "./integrations.ts";
import { allWatches } from "./watch.ts";
import { RECONNECT_ACTION } from "./watch-ask.ts";
import { reconnectFromCard, reconnectWatch } from "./watch-reconnect.ts";
import { isSettingsTarget } from "./app-settings.ts";
import { markRead } from "./reads.ts";
import { activityItems, broadcast, historyEvents, historyPage, locateMessage, ownerMessage, sentFiles, sseResponse } from "./events.ts";
import { subagentLists } from "./activity.ts";
import { cancelLaneWorker, type CancelResult, retryText, runningOmoWork, workConversation } from "./bgwork.ts";
import { lastTurnActed, lastTurnEnd, lastTurnFailed, mailConversation, openTodos, runIntent, runState, stallStep, workConversationRuns, type RunState, type StallMemo } from "./runstate.ts";
import { isProjectTarget, projectTarget } from "./projectchat.ts";
import { isMailTarget } from "./conv-model.ts";
import { syncCardFiles } from "./draft-attach.ts";
import { mailOpened, mailByKey, mailByThread, sentMailEvent, type MailDeps } from "./mail.ts";
import { canvasRoute, FileError, messageFiles, ownerFiles, serveFile, UPLOAD_MAX_BYTES, uploadsFrom } from "./files.ts";
import { laneCapacity, laneClosed, lanes, laneSummary, laneWatching } from "./lanes.ts";
import { withHomes } from "./laneviews.ts";
import { main as mainOrch, orch } from "./orchestrator.ts";
import { listMonitors } from "./monitors.ts";
import { type DecisionSend, type Notice, openDecisionNotices, listNotices, dismissedAlertAts, readConversationNotices, unreadCount } from "./notices.ts";
import { createDeps, createProject, loadProjects, ProjectCreateError, saveProject } from "./projects.ts";
import { deleteProject, planDelete, ProjectDeleteError } from "./projectdelete.ts";
import { addSchedule, listSchedules } from "./schedule.ts";
import { answerRunDecision } from "./schedule-fire.ts";
import { RUN_DECISION } from "./notices-schedule.ts";
import { laneTodo } from "./todo.ts";
import { customRoute, ownFolders } from "./custom.ts";
import { activateFleetLaunch, activeFleetLaunch, createFleetLaunch } from "./fleet-launch.ts";
import { deliverToSession } from "./lanewire.ts";
import { deleteKey, importOmoKey, keysView, saveKey } from "./apikey-store.ts";
import { updateRoute } from "./selfupdate.ts";
import { updateNow } from "./update-now.ts";
import { harnessUpdateRoute } from "./harness-update.ts";
import { appAsset, committedText, indexPage, manifestI18n, setAppLang, setAppName, swAsset, webBuild } from "./webapp.ts";
import { forgetRoute, listPeers, ownLogin, peerFrameOrigins } from "./peers.ts";
import { AGENT_AUTHOR } from "./agent-author.ts";
import { actSurface, agentCall, ambientWrite, callerLogin, entryHost, ownTailnetName, refuse, tokenOk } from "./entry-check.ts";
import { peerProjects } from "./peer-projects.ts";
import { relayRoute, relayRows } from "./relay-route.ts";
import { handlePair, PAIR_PATH } from "./peer-pair.ts";
import { checkPeer, type PeerCheck } from "./peer-auth.ts";
import { activatePeerMonitor, createPeerMonitor } from "./peer-monitor.ts";
import { activateFleet, createFleet, loadCore } from "./fleet.ts";
import { peerLimitNotice } from "./limit-peer.ts";
import { mailCodeRoute } from "./mail-otp.ts";
import { handleLease, type LeaseReq } from "./send-lease.ts";
import { cleanName, friendlyName, resolveName } from "./machine-name.ts";
import { machineHost } from "./hostname.ts";
import type { RestartBy } from "./restart.ts";
import { queue, bgWork, workRows, out, fileRoots, deliverSpaceAlert, deliverConvergeAlert } from "./outbound.ts";
import { convs, maxLiveView } from "./convsessions.ts";
import { QUICK } from "./session-key.ts";
import { sendWeb } from "./intake.ts";
import { json, body, terminals, BodyError } from "./routes-util.ts";
import { cachedLimitWaits, cachedNetworkPending, cachedOpenMonitor, cachedReadTodo, createStateProjection, hubScalarSig, hubWatchedPaths, routeStateSlices } from "./state-projection.ts";
import { ptyRoute } from "./pty.ts";
import { desk } from "./remote-desktop.ts";
import { listedFileRoute } from "./listed-files.ts";
import { routeApps } from "./routes-apps.ts";
import { routeSpaces, routeVisualPreview } from "./routes-spaces.ts";
import { noteOrchestratorSpaceTouch } from "./ambient-intake.ts";
import { deliverA2AProposalForSpace, routeNetworkOwner, routeNetworkPublic } from "./routes-network.ts";
import { quickTunnelHost } from "./net-auto-tunnel.ts";
import { trackTimer } from "./shutdown.ts";
import { callModel, lookupModel } from "./outlang.ts";
import { ledger } from "./ledger.ts";
import { routeLanes } from "./routes-lanes.ts";
import { escalations } from "./escalate.ts";
import { routeNotices } from "./routes-notices.ts"; import { routeOrders } from "./routes-orders.ts"; import { upsertOrderNotice } from "./notices-signals.ts";
import { addInputDiag } from "./input-diag.ts";
import { routeSettings } from "./routes-settings.ts";
import { routeMail, unrepliedMailList } from "./routes-mail.ts";
import { routeRecall } from "./routes-recall.ts";
import { routeSend, viaOf } from "./routes-send.ts";
import { reasonOf } from "./reply-reasons.ts";
import { commentsRoute } from "./comments/gateway.ts";
import { userApp } from "./user-apps.ts";
import { proxyMatch, proxyRequest } from "./app-proxy.ts";
import { igDmRoute } from "./ig-dm-gateway.ts";
import { kakaoRoute } from "./kakao/gateway.ts";
import { defaultOnboardDeps, onboardingService, setOnboardDeps } from "./onboarding.ts";
import { saveWebAccessInput } from "./web-access-input.ts";
import { createSetupGate } from "../firstrun/setup-gate.ts";
import { chartRoute } from "./chart.ts";
import { flowAssetRoute } from "./flow-asset.ts";
import { flowPluginsRoute } from "./flow-plugins.ts";
import { mediaModelsRoute } from "./media-models.ts";

const BOOT_ID = Date.now().toString(36);
setAppName(NAME); setAppLang(lang());
// Installable-app files next to index.html: manifest, service worker (never cached by HTTP, so an update is seen at once), icons.
const APP_FILES: Record<string, [string, string]> = {
	"/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
	"/sw.js": ["sw.js", "text/javascript; charset=utf-8"],
	"/icons/icon-192.png": ["icons/icon-192.png", "image/png"],
	"/icons/icon-512.png": ["icons/icon-512.png", "image/png"],
	"/icons/maskable-512.png": ["icons/maskable-512.png", "image/png"],
	"/icons/apple-touch-icon.png": ["icons/apple-touch-icon.png", "image/png"],
	"/icons/dotz.svg": ["icons/dotz.svg", "image/svg+xml"],
	"/icons/badge-96.png": ["icons/badge-96.png", "image/png"],
	"/icons/monochrome-192.png": ["icons/monochrome-192.png", "image/png"],
	"/icons/monochrome-512.png": ["icons/monochrome-512.png", "image/png"],
	// xterm.js for the web terminal (web/js/36-shell.js loads it on first open); library code, no secrets.
	"/vendor/xterm.js": ["vendor/xterm.js", "text/javascript; charset=utf-8"],
	"/vendor/addon-fit.js": ["vendor/addon-fit.js", "text/javascript; charset=utf-8"],
	"/vendor/xterm.css": ["vendor/xterm.css", "text/css; charset=utf-8"],
};
export const ALLOW = new Set((cfg.web?.allow_logins ?? []).map(s => s.toLowerCase()));

// Runtime web access (hub/web-access.ts, 설정 → 웹 접속): web.access = "cloudflare" is switched on and off live, so the gates below are read through it per request.
// In that mode a valid Cloudflare Access token (hub/cf-access.ts) is checked once at the route entry (it needs the key fetch), then passed in as cfOk,
// and only paired devices (hub/devices.ts) get in; Access, when set up, is required on top of the device session.
// The Tailscale-User-Login header is trusted only in "tailscale" mode: elsewhere nothing vouches for it, so whoever reaches the port could write it.
// In "local" (이 컴퓨터만) a browser on this computer logs in once: a button on the login page makes the gateway ask on the owner's screen (or the bot hands out a
// link, hub/web-login-cli.ts). In every mode the `dotz` command logs a browser on this computer in with that same link, once the owner allows it in the same on-screen dialog (an agent holds the hub token too); changing the mode voids such sessions (hub/local-login.ts).
let confirmLogin: Confirm = nativeConfirm;
/** Tests replace the native confirmation dialog of the login page (hub/local-login-dialog.ts) with a fake whose answer they control. */
export const setLoginConfirm = (c: Confirm): void => { confirmLogin = c; };
export const localLogin = createLocalLogin({ dir: DATA_DIR, confirm: number => confirmLogin(number) });
export const webAccess = createWebAccess({ dir: DATA_DIR, allow: ALLOW, notify: text => out("alert", text, undefined, { source: "gateway" }), onModeChange: () => localLogin.clear() });
localLogin.keepMode(webAccess.mode());

function authorized(req: Request, cfOk = false, devOk = false, peerIp?: string, tailnet = false): boolean {
	if (tokenOk(req)) return true;
	if (localBrowser(req, peerIp) && localLogin.verify(req, webAccess.mode())) return true;
	if (webAccess.devices() ? cloudflareGate({ device: devOk, accessConfigured: !!webAccess.cfAccess(), access: cfOk }) : cfOk) return true;
	const login = (req.headers.get("tailscale-user-login") ?? "").toLowerCase();
	if (login && tailnet && ALLOW.has(login) && webAccess.mode() === "tailscale") return true;
	const seen = [...req.headers.keys()].filter(k => k.startsWith("tailscale-")).map(k => `${k}=${req.headers.get(k)}`).join(" ");
	log(`denied ${new URL(req.url).pathname} ${seen || "(no tailscale identity headers)"} from ${req.headers.get("x-forwarded-for") ?? "unknown"}`);
	return false;
}

const compactingNow = (ctx: { compaction?: { state?: string } } | undefined): boolean => ctx?.compaction?.state === "queued" || ctx?.compaction?.state === "compacting";
// Every 30 s: a conversation (main, a conversation session or a session) resting with plan tasks left and nothing to wait for is told to go on
// (runstate.ts stallStep); `nudge` delivers the prompt into that conversation's own session.
export function startStallSweep(nudge: (conversation: string, r: RunState) => void): void {
	const told = boundedMap<string, StallMemo>(500);
	const timer = setInterval(() => {
		try {
			const liveConvs = convs.conversations().filter(c => convs.live(c));
			const liveLanes = [...lanes.values()].filter(l => !!l.proc && !laneClosed(l));
			const anyIdle = orch.status === "idle" || liveConvs.some(c => c.o.orch.status === "idle") || liveLanes.some(l => l.status === "idle");
			if (!anyIdle) return;
			const runs = stateRuns(undefined, undefined, { liveOnly: true }), now = Date.now();
			const keys = ["main", ...liveConvs.map(c => c.primary), ...liveLanes.map(l => `lane:${l.name}`)];
			for (const k of keys) {
				const r = runs[k], step = r && stallStep(r, now, told.get(k) ?? { at: [] });
				if (step) told.set(k, step.memo);
				if (!r || !step?.nudge) continue;
				log(`stall: ${k} rested (${r.todos ? `${r.todos} task(s) left` : "promised work not done"}) since ${r.since}; told to go on`);
				nudge(k, r);
			}
		} catch (e) {
			log(`stall sweep failed: ${e}`);
		}
	}, 30_000);
	timer.unref();
	trackTimer("stall sweep", timer);
}
type ConvWork = { conv: ReturnType<typeof convs.conversations>[number]; list: ReturnType<typeof bgWork.list> };
function liveConvWorks(): Map<string, ConvWork> {
	const works = new Map<string, ConvWork>();
	for (const c of convs.conversations()) if (convs.live(c)) works.set(c.key, { conv: c, list: c.bg.list() });
	return works;
}
// The run state of every conversation (/api/state `runs`): what each session is doing, and when it is idle with plan tasks left, why.
function stateRuns(convWorks: Map<string, ConvWork> = liveConvWorks(), works = bgWork.list(), opts?: { liveOnly?: boolean }): Record<string, RunState> {
	const nowMs = Date.now();
	const running = works.filter(w => w.status === "running");
	const deferred = queue.deferredOpen();
	const asks = openDecisionNotices()
		.sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));
	const askFor = (target: string) => {
		const n = asks.find(x => { const to = x.decision!.to; return to === target || (target === "main" && to.startsWith("auth:")); });
		return n ? { text: n.text || n.title, at: n.at } : undefined;
	};
	const turnStart = (source: string, fallback: string) => lastTurnStart(activityItems(source)) ?? fallback;
	const mainItems = activityItems("orchestrator");
	const subs = subagentLists();
	const childrenOf = (source: string) =>
		(subs[source] || []).filter(s => s.status === "running").map(s => ({ name: s.id, description: s.description || s.agent }));
	const main = runState({
		status: orch.status,
		since: (orch.status === "stopped" ? orch.stoppedAt || orch.startedAt : turnStart("orchestrator", orch.startedAt)) || undefined,
		intent: runIntent(mainItems),
		rateLimitedUntil: orch.rateLimitedUntil,
		pauseKind: orch.pauseKind, pauseCause: orch.pauseCause, pauseProvider: orch.pauseProvider,
		stoppedBy: orch.stoppedBy || undefined,
		error: orch.error ? { text: orch.error.text, since: orch.error.since } : undefined,
		ask: askFor("main"),
		work: running.filter(w => mainWork(w.target)),
		// a failure a later turn took up (bgwork.ts handled) is over: the line no longer shows it
		failed: (w => (w && !w.handled ? w : undefined))(works.find(w => w.status !== "running" && mainWork(w.target))),
		children: childrenOf("orchestrator"),
		later: deferred.filter(d => d.target === "web" || d.target === "terminal").length,
		lastTurnEnd: lastTurnEnd(mainItems),
		turnFailed: lastTurnFailed(mainItems),
		resuming: orch.resuming,
		lastAnswer: orch.lastText, acted: lastTurnActed(mainItems),
		compacting: compactingNow(orch.ctx),
		queued: mainOrch.heldCount(),
		watching: cachedOpenMonitor(orch.sessionFile),
		todos: openTodos(cachedReadTodo(orch.sessionFile)),
		proseWait: false,
		now: nowMs,
	});
	const lanesOut: Record<string, RunState> = {};
	for (const lane of lanes.values()) {
		if (opts?.liveOnly && (!lane.proc || laneClosed(lane) || lane.status === "exited")) continue;
		const source = `lane:${lane.name}`, items = activityItems(source), live = lane.status !== "exited" || Boolean(lane.proc);
		const workers = live ? runningOmoWork(lane.sessionFile) : [];
		lanesOut[source] = runState({
			status: lane.status,
			since: turnStart(source, lane.workingSince ? new Date(lane.workingSince).toISOString() : lane.startedAt),
			intent: runIntent(items),
			ask: lane.pendingAsk ? { text: lane.pendingAsk.text, at: lane.pendingAsk.at } : undefined,
			work: workers,
			children: childrenOf(source),
			later: deferred.filter(d => d.target === source).length,
			capacity: lane.waiting, resumeDue: lane.resumeDue,
			lastTurnEnd: lastTurnEnd(items),
			turnFailed: lastTurnFailed(items),
			resuming: lane.resuming,
			lastAnswer: lane.lastText, acted: lastTurnActed(items),
			compacting: compactingNow(lane.ctx),
			watching: live ? laneWatching(lane) : undefined,
			todos: openTodos(laneTodo(lane)),
			now: nowMs,
		});
	}
	// A conversation with a session of its own (hub/convsessions.ts) shows that session's line, so its window shows its turn, its
	// waiting worker and its own 중단; its state wins over the worker-only line below.
	const convOut: Record<string, RunState> = {};
	for (const { conv: c, list: own } of convWorks.values()) {
		const source = `conv:${c.key}`, items = activityItems(source);
		convOut[c.primary] = runState({
			status: c.o.orch.status,
			since: (c.o.orch.status === "stopped" ? c.o.orch.stoppedAt || c.o.orch.startedAt : turnStart(source, c.o.orch.startedAt)) || undefined,
			intent: runIntent(items),
			rateLimitedUntil: c.o.orch.rateLimitedUntil,
			pauseKind: c.o.orch.pauseKind, pauseCause: c.o.orch.pauseCause, pauseProvider: c.o.orch.pauseProvider,
			stoppedBy: c.o.orch.stoppedBy || undefined,
			error: c.o.orch.error ? { text: c.o.orch.error.text, since: c.o.orch.error.since } : undefined,
			ask: askFor(c.primary),
			work: own.filter(w => w.status === "running"),
			failed: (w => (w && !w.handled ? w : undefined))(own.find(w => w.status !== "running")),
			children: childrenOf(source),
			later: c.queue.deferredOpen().length,
			lastTurnEnd: lastTurnEnd(items),
			turnFailed: lastTurnFailed(items),
			resuming: c.o.orch.resuming,
			lastAnswer: c.o.orch.lastText, acted: lastTurnActed(items),
			compacting: compactingNow(c.o.orch.ctx),
			queued: c.o.heldCount(),
			proseWait: false,
			watching: cachedOpenMonitor(c.o.orch.sessionFile),
			todos: openTodos(cachedReadTodo(c.o.orch.sessionFile)),
			now: nowMs,
		});
	}
	// A mail conversation with no session of its own: the worker its owner message was deferred to is its run state (a thread target
	// and the mail key name the same conversation). Peer snapshots show the same lines, so the other computer's mail is not silent.
	const mailRuns = opts?.liveOnly ? {} : workConversationRuns(works, t => mailConversation(t, thread => mailByThread(thread)?.key));
	return { main, ...lanesOut, ...mailRuns, ...convOut };
}

type StateSharedCtx = { convWorks: Map<string, ConvWork>; mainWorks: ReturnType<typeof bgWork.list>; summary: ReturnType<typeof laneSummary> };
const hubState = createStateProjection({
	dataDir: DATA_DIR, staticFields: () => ({ name: NAME, address: ADDRESS, upload_max: UPLOAD_MAX_BYTES, web_build: webBuild() }),
	sharedContext: (): StateSharedCtx => ({ convWorks: liveConvWorks(), mainWorks: bgWork.list(), summary: laneSummary() }),
	slices: {
		discord: () => discord.status, channels: () => discord.channels, terminals: () => Object.fromEntries(terminals),
		orchestrator: () => ({ ...orch, activeModel: runningModel("orchestrator", orch.activeModel), lastText: orch.lastText.slice(0, 600), key_fallback: keyedSelector(orch.activeModel) }),
		lanes: ctx => withHomes((ctx as StateSharedCtx).summary, discord.channels), runs: ctx => stateRuns((ctx as StateSharedCtx).convWorks, (ctx as StateSharedCtx).mainWorks),
		capacity: () => laneCapacity(), schedules: () => listSchedules(), auth: () => pendingAuth(), notices_unread: () => unreadCount(), networkPending: () => cachedNetworkPending(DATA_DIR),
		work: ctx => (ctx as StateSharedCtx).mainWorks, convs: ctx => stateConvs((ctx as StateSharedCtx).convWorks), waitlist: ctx => stateWaitlist((ctx as StateSharedCtx).convWorks, (ctx as StateSharedCtx).summary, (ctx as StateSharedCtx).mainWorks), desk: () => desk.summary(),
	},
	scalarSig: () => hubScalarSig({ orch, lanes: lanes.values(), works: bgWork.list(), held: mainOrch.heldCount(), terminals: terminals.size, unread: unreadCount(), auth: pendingAuth().length, deferred: queue.deferredOpen().length, discordConnected: Boolean(discord.status.connected), discordWork: Object.keys(discord.channels.work ?? {}).length, desk: desk.summary(), webBuild: webBuild(), convs: convs.conversations().filter(c => convs.live(c)).map(c => ({ key: c.key, status: c.o.orch.status, works: c.bg.list().length, deferred: c.queue.deferredOpen().length, held: c.o.heldCount() })) }),
	watchedPaths: () => hubWatchedPaths(DATA_DIR, orch.sessionFile, lanes.values(), convs.conversations().filter(c => convs.live(c)).map(c => c.o.orch.sessionFile)),
});
const stateResponse = (req: Request, url: URL): Response => hubState.handleRequest(req, url);

export const spaceModelCall =
	process.env.NODE_ENV === "test" || process.env.DOTZ_TEST_NO_DEPS === "1"
		? undefined
		: (system: string, text: string, opts?: { timeoutMs?: number }) => callModel(system, text, { model: lookupModel(), ...(opts ?? {}) });
export const netAutoReply = {
	callModel: (system: string, text: string, opts?: { timeoutMs?: number }) => callModel(system, text, opts),
	ledgerItems: () => ledger.list().map(x => ({ due: x.due, state: x.state })),
};
// The app conversations whose own session runs (/api/state `convs`, 홈 지금 진행 중 in 08-home.js): the mail's subject as its title
// (the page may not have loaded the mail list) and the background workers that session runs now, listed under its row.
function stateConvs(convWorks: Map<string, ConvWork> = liveConvWorks()): { target: string; name?: string; work: ReturnType<typeof bgWork.list> }[] {
	return [...convWorks.values()].map(({ conv: c, list }) => {
		const mail = c.primary.startsWith("mail:") ? mailByKey(c.primary.slice(5)) : undefined;
		return { target: c.primary, ...(mail?.subject ? { name: mail.subject } : {}), work: list.filter(w => w.status === "running").map(w => ({ ...w, target: c.primary })) };
	});
}
async function cancelInSession(id: string, source: string): Promise<CancelResult> {
	if (source === "orchestrator") return bgWork.cancel(id);
	const lane = source.startsWith("lane:") ? lanes.get(source.slice(5)) : undefined;
	if (lane) return cancelLaneWorker(id, lane, w => void lane.proc?.send(msg().ownerStopped(w.name, w.description), "steer"));
	const conv = convs.conversations().find(c => c.o.source === source && convs.live(c));
	return conv ? conv.bg.cancel(id) : { ok: false, status: 404, error: "이 작업을 찾을 수 없어요" };
}
async function cancelWorkOfAnySession(id: string, source?: string): Promise<CancelResult> {
	if (source) return cancelInSession(id, source);
	let stopped = await bgWork.cancel(id);
	for (const c of convs.conversations().filter(c => convs.live(c))) if (!stopped.ok && stopped.status === 404) stopped = await c.bg.cancel(id);
	for (const lane of lanes.values()) if (!stopped.ok && stopped.status === 404) stopped = await cancelInSession(id, `lane:${lane.name}`);
	return stopped;
}
export const stateWaitlist = (convWorks?: Map<string, ConvWork>, summary = laneSummary(), mainWorks?: ReturnType<typeof bgWork.list>) => buildWaitlist({
	deferred: cachedLimitWaits(join(DATA_DIR, "state.json")),
	lanes: summary,
	work: [
		...(mainWorks ? mainWorks.filter(w => w.status === "running" && w.queued) : bgWork.queuedWork()),
		...(convWorks
			? [...convWorks.values()].flatMap(({ conv: c, list }) => list.filter(w => w.status === "running" && w.queued).map(w => ({ ...w, target: c.primary })))
			: convs.conversations().filter(c => convs.live(c)).flatMap(c => c.bg.queuedWork().map(w => ({ ...w, target: c.primary })))),
	],
});
// Fleet (hub/fleet.ts): this computer's load for its peers, and GET /api/fleet for the computer sheet.
const fleet = createFleet({ name: () => resolveName(cfg.web?.machine_name, machineHost()), sent: () => activeFleetLaunch()?.sent() ?? [], local: () => { const liveConvs = convs.conversations().filter(c => convs.live(c)); return loadCore({ sessions: { live: liveConvs.length, ...maxLiveView() }, capacity: laneCapacity(), waitlist: stateWaitlist().length, orchestrator: orch.status, lanes: laneSummary(), convs: liveConvs.map(c => ({ status: c.o.orch.status })) }); } });
activateFleet(fleet);
const machine = () => resolveName(cfg.web?.machine_name, machineHost());
// A session started on another paired computer (hub/fleet-launch.ts, docs/fleet.md).
const fleetLaunch = createFleetLaunch({ name: machine, autoOn: () => cfg.fleet?.auto_place === true, fleet: () => fleet.fleet(), folders: () => ownFolders({ lanes: () => withHomes(laneSummary(), discord.channels), channels: () => discord.channels, machine }), deliver: deliverToSession });
activateFleetLaunch(fleetLaunch);
const mainWork = (t: string | undefined) => t === "web" || t === "terminal" || !t;
const lastTurnStart = (items: ReturnType<typeof activityItems>): string | undefined => { for (let i = items.length - 1; i >= 0; i--) if (items[i]!.type === "turn_start") return items[i]!.ts; return undefined; };

type RestartHooks = { /** This node's tailnet name (tests); default `tailscale status`. */ tailnetName?: () => Promise<string | undefined>; busyNow: () => string[]; restartGateway: (o?: { auto?: boolean; by?: RestartBy }) => string; restartGatewayNow: () => string; mailDeps?: () => MailDeps; /** One mail reconcile round of at most `limit` mails (hub/mail-reconcile.ts); absent = not wired in this process. */ mailReconcile?: (limit: number) => Promise<{ checked: number; replied: number; notChecked: number; skipped: number }>; onNetworkRelayChanged?: () => void; onSpacesSync?: () => Promise<boolean | void> | void };
// A card's answer to where its question came from (chat, session, project chat, mail or login request): the bot's turn.
export async function deliverAnswer(a: Parameters<DecisionSend>[0] & { login: string; via?: ReturnType<typeof viaOf> }): Promise<void> {
	if (a.to.startsWith(RUN_DECISION)) return void answerRunDecision(a.to.slice(RUN_DECISION.length), a.action);
	if (a.to === "alert" && a.action === RECONNECT_ACTION) return reconnectFromCard(a.picks?.[0]?.q ?? "", a.notice);
	if (a.to.startsWith("auth:")) {
		const path = `/api/auth/${a.to.slice(5)}`;
		const res = await authRoute(new Request(`http://local${path}`, { method: "POST", body: JSON.stringify({ action: a.action }) }), new URL(`http://local${path}`));
		if (!res?.ok) throw new Error("로그인 요청을 처리하지 못했어요");
		return;
	}
	// A card asked in the main Discord chat, DM, lane channel, alert or worklog channel stored with conv `ch:<that channel's id>` answers that conversation.
	const rawId = a.to.startsWith("ch:") ? a.to.slice(3) : undefined;
	const laneByCh = rawId ? Object.entries(discord.channels.lanes).find(([, cid]) => cid === rawId)?.[0] : undefined;
	const to = rawId ? (discord.fixedConversation(rawId) ?? (rawId === discord.channels.dm ? "chat" : laneByCh ? `lane:${laneByCh}` : a.to)) : a.to;
	const lane = to.startsWith("lane:") ? to.slice(5) : undefined;
	let project: { target: string; name: string } | undefined;
	if (to.startsWith("ch:")) {
		try {
			project = projectTarget(to, discord.channels.work);
		} catch {
			throw new Error("이 카드를 물어본 채널을 찾을 수 없어요");
		}
	}
	const conv = to === "alert" || to === "worklog" || to === "quick" ? to : undefined;
	const mail = to.startsWith("mail:") ? mailByKey(to.slice(5)) : undefined;
	if (to.startsWith("mail:") && !mail) throw new Error("이 메일 대화를 찾을 수 없어요");
	// The owner's answer to a stronger-model card (hub/escalate.ts) is acted on here, then reaches the asking session like any answer.
	if (a.picks?.length === 1 && a.login !== AGENT_AUTHOR) await escalations()?.answer({ to: a.to, label: a.picks[0]!.label }).catch(e => log(`stronger-model answer failed: ${(e as Error).message}`));
	await sendWeb({ lane, project, mail, conv, channel: "web", text: a.text, mode: "default", login: a.login, replyTo: a.replyTo, decision: a.notice, picks: a.picks, files: a.files, via: a.via });
}

export { applyMailStates, mailOriginal, mailSyncDeps } from "./routes-mail.ts";

// A hand-written card's answer (kind `card`) is one owner message to the bot, as its own numbered answer would be.
setReplyBot((to, text, agent) => deliverAnswer({ to, text, picks: [], notice: "", login: agent ? AGENT_AUTHOR : "local" }));

const agentKakaoOwnerOnly = (req: Request, url: URL, peer: string): Response | undefined =>
	((req.method === "POST" && /^\/api\/kakao\/chat\/[^/]+\/(send|ask\/drop|no-reply)$/.test(url.pathname)) || (req.method === "DELETE" && /^\/api\/kakao\/chat\/[^/]+\/no-reply$/.test(url.pathname))) && agentCall(req, peer)
		? json({ ok: false, code: "owner_only", error: reasonOf("owner_only").text }, 403)
		: undefined;

let manifestMemo: { key: string; body: string } | undefined;
function manifestBody(file: string): string {
	const i18n = manifestI18n(NAME), key = `${NAME}:${JSON.stringify(i18n)}`;
	if (manifestMemo?.key === key) return manifestMemo.body;
	const m = JSON.parse(committedText(file) ?? readFileSync(join(import.meta.dir, "..", "web", file), "utf8"));
	const body = JSON.stringify({ ...m, name: NAME, short_name: NAME, ...i18n, gateway: "dotz" });
	manifestMemo = { key, body };
	return body;
}

const CARD_SYNC_TTL_MS = 3_000;
let lastCardSync = 0;
function maybeSyncCardFiles(req: Request, url: URL): void {
	if (req.method === "GET" && url.pathname === "/api/notices") {
		const at = Date.now();
		if (at >= lastCardSync && at - lastCardSync < CARD_SYNC_TTL_MS) return;
		lastCardSync = at;
		syncCardFiles();
	} else if (req.method !== "GET" && req.method !== "HEAD" && /^\/api\/(notices|drafts|reply|mail|send)\b/.test(url.pathname)) {
		lastCardSync = 0;
	}
}

async function peerDenied(req: Request, url: URL, srv: Server<unknown> | undefined, tailnet: boolean, cfAccess: ReturnType<typeof webAccess.cfAccess>, devices: ReturnType<typeof webAccess.devices>, tailnetName: () => Promise<string | undefined>): Promise<Response | undefined> {
	const peerIp = srv?.requestIP(req)?.address;
	const [cfOk, devOk] = await Promise.all([cfAccess ? cfAccess.verifyRequest(req) : false, devices ? devices.verifySession(req) : false]);
	if (authorized(req, cfOk, devOk, peerIp, tailnet)) return undefined;
	return (await localLogin.deniedNav(req, url, { mode: webAccess.mode(), peerIp, cfHostname: webAccess.hostname(), allowCount: ALLOW.size, tailnetName })) ?? (devices ? devices.denied(req, url) : webAccess.mode() === "local" ? localLogin.hint(req, peerIp) : new Response("forbidden", { status: 403 }));
}

function publicPreambleRoute(req: Request, url: URL, tailnet: boolean): Response | Promise<Response> | undefined {
	const appFile = req.method === "GET" || req.method === "HEAD" ? APP_FILES[url.pathname] : undefined;
	if (appFile && url.pathname === "/manifest.webmanifest") {
		return new Response(req.method === "HEAD" ? null : manifestBody(appFile[0]), { headers: { "Content-Type": appFile[1], "Cache-Control": "no-cache" } });
	}
	if (appFile) return new Response(req.method === "HEAD" ? null : url.pathname === "/sw.js" ? swAsset(appFile[0]) : committedText(appFile[0]) ?? Bun.file(join(import.meta.dir, "..", "web", appFile[0])), { headers: { "Content-Type": appFile[1], "Cache-Control": url.pathname === "/sw.js" || url.pathname.endsWith(".webmanifest") ? "no-cache" : "public, max-age=86400" } });
	if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/api/peer-info") return json({ name: resolveName(cfg.web?.machine_name, machineHost()) });
	if (req.method === "POST" && url.pathname === PAIR_PATH) return tailnet && webAccess.mode() === "tailscale" ? (ambientWrite(req, url.pathname) ?? handlePair(req, { ownLogin })) : refuse("pairing outside the tailnet", req);
	return undefined;
}

async function webAccessOnboardRoute(req: Request): Promise<Response> {
	if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
	const b = await body(req);
	if (b.mode === "local") {
		try {
			await webAccess.change({ mode: "local" });
		} catch (error) {
			if (error instanceof WebAccessError) return json({ error: error.message }, 400);
			throw error;
		}
		return json(onboardingService().markDone("web-access"));
	}
	if (b.mode !== "cloudflare") return json({ error: "mode must be cloudflare or local" }, 400);
	const hostname = typeof b.hostname === "string" ? b.hostname.trim() : "";
	if (hostname) saveWebAccessInput(DATA_DIR, { hostname });
	return json(onboardingService().start("web-access"));
}

async function projectsAndKeysRoute(req: Request, url: URL, parts: string[]): Promise<Response | undefined> {
	if (url.pathname === "/api/projects" && (req.method === "PUT" || req.method === "POST")) {
		try {
			const b = await body(req);
			return json(req.method === "PUT" ? saveProject(b).record : await createProject(b, createDeps((key, model) => changeTarget(key, { req, model, ownerMessage: b.owner_message }), resolveModel), isAgentRequest(req)));
		} catch (error) {
			return json({ error: (error as Error).message }, error instanceof ProjectCreateError || error instanceof ControlError ? error.status : 400);
		}
	}
	if (url.pathname === "/api/projects" && req.method === "GET") return json({ projects: loadProjects() });
	const projectDelete = /^\/api\/projects\/([^/]+)(\/delete-plan)?$/.exec(url.pathname);
	if (projectDelete && ((projectDelete[2] && req.method === "GET") || (!projectDelete[2] && req.method === "DELETE"))) {
		const key = decodeURIComponent(projectDelete[1]!);
		try {
			if (projectDelete[2]) return json(planDelete(key));
			return json(await deleteProject(key, { archive: (await body(req)).archive !== false }));
		} catch (error) {
			return json({ error: (error as Error).message }, error instanceof ProjectDeleteError ? error.status : 400);
		}
	}
	if (url.pathname === "/api/todo" && req.method === "GET") {
		const target = url.searchParams.get("target") ?? "main";
		if (target !== "main" && target !== QUICK && !target.startsWith("lane:") && !isProjectTarget(target)) return json({ error: "target must be main, quick, lane:<name> or ch:<id>" }, 400);
		const lane = target.startsWith("lane:") ? lanes.get(target.slice(5)) : undefined;
		if (target.startsWith("lane:") && !lane) return json({ error: `no lane ${target.slice(5)}` }, 404);
		return json(lane ? laneTodo(lane) : cachedReadTodo(target === QUICK ? convs.get(QUICK)?.o.orch.sessionFile : orch.sessionFile));
	}
	if (parts[0] === "api" && parts[1] === "apikeys") {
		try {
			if (req.method === "GET" && parts.length === 2) return json(keysView());
			if (req.method === "PUT" && parts.length === 2) {
				const b = await body(req);
				return json(b.from === "omo" ? await importOmoKey() : await saveKey(String(b.provider ?? ""), String(b.key ?? "")));
			}
			if (req.method === "DELETE" && parts.length === 3) return json(deleteKey(parts[2]));
			return json({ error: "not found" }, 404);
		} catch (error) {
			return json({ error: (error as Error).message }, error instanceof ControlError ? error.status : 400);
		}
	}
	return undefined;
}

async function workerActionRoute(req: Request, url: URL, peer: PeerCheck, id: string, action: string): Promise<Response> {
	if (action === "cancel") {
		const r = await cancelWorkOfAnySession(id, url.searchParams.get("source") ?? undefined);
		if (r.ok) workRows.stopped(id);
		return r.ok ? json({ ok: true, item: bgWork.list().find(w => w.id === id) }) : json({ error: r.error }, r.status);
	}
	const w = bgWork.list().find(x => x.id === id);
	if (!w) return json({ error: "이 작업을 찾을 수 없어요" }, 404);
	if (w.status !== "failed") return json({ error: w.status === "running" ? "아직 하고 있는 작업이에요" : "이미 끝난 작업이에요" }, 409);
	const to = workConversation(w.target, thread => mailByThread(thread)?.key);
	const mail = to.startsWith("mail:") ? mailByKey(to.slice(5)) : undefined;
	try {
		const fixed = to.startsWith("ch:") ? discord.fixedConversation(to.slice(3)) : undefined;
		const project = to.startsWith("ch:") && !fixed ? projectTarget(to, discord.channels.work) : undefined;
		const conv = fixed === "alert" || fixed === "worklog" ? fixed : undefined;
		await sendWeb({ mail, project, ...(conv ? { conv } : {}), settings: to.startsWith("settings:") ? to.slice(9) : undefined, channel: "web", text: retryText(w, w.reply_to ? ownerMessage(w.reply_to)?.text : undefined), mode: "default", login: callerLogin(req, peer) });
	} catch (error) {
		return json({ error: (error as Error).message }, 409);
	}
	return json({ ok: true, to });
}

export function makeRoute({ tailnetName = ownTailnetName, busyNow, restartGateway, restartGatewayNow, mailDeps, mailReconcile, onNetworkRelayChanged, onSpacesSync }: RestartHooks): (req: Request, srv?: Server<unknown>) => Promise<Response> {
	lastCardSync = 0;
	const setupGate = createSetupGate({ dir: DATA_DIR, localHeaders: () => localLogin.sessionHeaders(), restart: () => void restartGatewayNow(), providers: routeSettings, log });
	setOnboardDeps(
		defaultOnboardDeps(DATA_DIR, {
			restart: async () => void restartGateway(),
			applyWebAccess: async input => {
				await webAccess.change(input);
			},
		}),
	);
	const handle = async (req: Request, srv?: Server<unknown>): Promise<Response> => {
		const url = new URL(req.url);
		const activeQtHost = quickTunnelHost().toLowerCase().replace(/:\d+$/, "").replace(/\.+$/, "");
		const reqHost = (req.headers.get("host") ?? "").toLowerCase().replace(/:\d+$/, "").replace(/\.+$/, "");
		const isQtReq = Boolean(activeQtHost && reqHost === activeQtHost);
		if (isQtReq && !url.pathname.startsWith("/api/net/")) return new Response("forbidden", { status: 403 });
		const qtHost = url.pathname.startsWith("/api/net/") ? quickTunnelHost() : "";
		const rawTailnet = await entryHost(req, srv?.port ?? PORT, tailnetName, webAccess.hostname(), qtHost ? [qtHost] : []); if (rawTailnet instanceof Response) return rawTailnet;
		const tailnet = isQtReq ? false : rawTailnet;
		const pub = publicPreambleRoute(req, url, tailnet);
		if (pub) return pub;
		const netPub = await routeNetworkPublic(req, url, {
			dataDir: DATA_DIR,
			broadcast,
			defaultName: NAME,
			remoteKey: srv?.requestIP(req)?.address,
			cfHostname: webAccess.hostname(),
			autoReply: netAutoReply,
			onSpaceAlert: deliverSpaceAlert,
			onConvergeAlert: deliverConvergeAlert, convergeModel: spaceModelCall, ledgerItems: () => ledger.list(),
		});
		if (netPub) return netPub;
		const devices = webAccess.devices();
		const cfAccess = webAccess.cfAccess();
		const pairing = await devices?.pairRoute(req, url, cfAccess ? r => cfAccess.verifyRequest(r) : undefined);
		if (pairing) return pairing;
		const peer = checkPeer(req, undefined, tailnet);
		if (peer === "denied") return new Response("forbidden", { status: 403 });
		if (peer === "none") { const r = await localLogin.route(req, url, { mode: webAccess.mode(), peerIp: srv?.requestIP(req)?.address, cfHostname: webAccess.hostname(), allowCount: ALLOW.size, tailnetName }); if (r) return r; }
		if (peer === "none") { const r = await setupGate.route(req, url, srv?.requestIP(req)?.address); if (r) return r; }
		if (peer === "none") { const r = await peerDenied(req, url, srv, tailnet, cfAccess, devices, tailnetName); if (r) return r; }
		if (peer === "none") { const r = ambientWrite(req, url.pathname); if (r) return r; }
		const deviceApi = peer === "none" ? await devices?.apiRoute(req, url) : undefined;
		if (deviceApi) return deviceApi;
		const accessApi = peer === "none" ? await webAccessRoute(req, url, webAccess) : undefined;
		if (accessApi) return accessApi;
		const loginLink = peer === "none" ? localLogin.loginLink(req, url, { port: PORT, tokenOk: tokenOk(req), local: localBrowser(req, srv?.requestIP(req)?.address) }) : undefined;
		if (loginLink) return loginLink;
		if (peer === "none" && url.pathname === "/api/web-access/onboard") return webAccessOnboardRoute(req);
		const peerResponse = (await peers.route(req, url)) ?? (await fleet.route(req, url));
		if (peerResponse) return peerResponse;
		// 화면 공유 (hub/remote-desktop.ts): /desk/, /api/desk/*, the peer's Chrome opener; null = upgraded to a websocket.
		const deskResponse = await desk.route(req, url, srv, webAccess.mode());
		if (deskResponse !== undefined) return deskResponse as Response;
		// A computer reached only through a messenger (the adapter's relay): its chat JSON and the old chat page's redirect, behind the same gate (hub/relay-route.ts).
		const relayed = peer === "none" ? await relayRoute(req, url) : undefined;
		if (relayed) return relayed;
		// A user app's own web UI (hub/user-apps.ts, hub/app-proxy.ts): /apps/<id>/… -> its loopback server, same gate as the API.
		const proxied = proxyMatch(url.pathname);
		if (proxied) {
			const app = userApp(DATA_DIR, proxied.id, INTEGRATIONS.map(i => i.key));
			if (!app) return new Response("not found", { status: 404 });
			if (app.off) return new Response("이 앱은 꺼 두었어요", { status: 409 });
			return (await proxyRequest(req, url, app, proxied, srv)) as Response;
		}
		const parts = url.pathname.split("/").filter(Boolean);
		const mailCode = mailCodeRoute(req, url.pathname, { peer, hubToken: tokenOk(req) }); if (mailCode) return mailCode;
		const authResponse = authRoute(req, url, agentCall(req, peer));
		if (authResponse) return authResponse;
		if (url.pathname.startsWith("/api/pty/") && agentCall(req, peer)) return json({ ok: false, code: "owner_only", error: "터미널은 주인만 열 수 있어요" }, 403);
		const ptyResponse = await ptyRoute(req, url);
		if (ptyResponse) return ptyResponse;
		if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/") return indexPage(req, peerFrameOrigins());
		const asset = appAsset(req, url.pathname);
		if (asset) return asset;
		if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/custom.js") {
			const file = Bun.file(join(import.meta.dir, "..", "web", "custom.js"));
			// No file is an empty script, not a 404: the service worker caches it with the shell, and one failed file would stop the whole cache.
			const body = req.method === "HEAD" ? null : (await file.exists()) ? file : "";
			return new Response(body, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" } });
		}
		const pushResponse = await pushRoute(req, url);
		if (pushResponse) return pushResponse;
		const updateResponse = await updateRoute(req, url, { boot: BOOT_ID, busy: busyNow, restartIdle: () => restartGateway(agentCall(req, peer) ? {} : { by: "owner" }), restartNow: restartGatewayNow, now: updateNow() });
		if (updateResponse) return updateResponse;
		// Settings → 업데이트 → 실행 하네스 (hub/harness-update.ts): the harness binary itself, from the package registry.
		const harnessUpdateResponse = await harnessUpdateRoute(req, url, { busy: busyNow, restartIdle: restartGateway });
		if (harnessUpdateResponse) return harnessUpdateResponse;
		const customResponse = await customRoute(req, url, { lanes: () => withHomes(laneSummary(), discord.channels), channels: () => discord.channels, work: () => bgWork.list(), send: (target, text, login) => sendWeb({ ...(target === "main" ? {} : { lane: target.slice(5) }), channel: "web", text, mode: "default", login }), caller: callerLogin(req, peer), agent: agentCall(req, peer), machine: () => resolveName(cfg.web?.machine_name, machineHost()), peerProjects });
		if (customResponse) return customResponse;
		const projKeyRes = await projectsAndKeysRoute(req, url, parts);
		if (projKeyRes) return projKeyRes;
		if (url.pathname === "/api/health") return json({ ok: true });
		if (req.method === "POST" && url.pathname === "/api/chart") return chartRoute(req);
		if (url.pathname === "/api/peers" && (req.method === "GET" || req.method === "DELETE")) return req.method === "GET" ? json([...(await listPeers()), ...(await relayRows())]) : forgetRoute(url);
		// Send lease of another gateway (hub/send-lease.ts): claim, release or record a sent id before an app message goes out.
		if (req.method === "POST" && url.pathname === "/api/peer/lease") return json(handleLease((await body(req)) as LeaseReq, Date.now()));
		// Another gateway spent a 리셋권 (hub/limit-peer.ts): this one checks its own usage now and lifts only when that read agrees.
		if (req.method === "POST" && url.pathname === "/api/peer/limit-lift") return json(await peerLimitNotice());
		// This computer's name for the settings screen: the one in use, the one the owner set (empty = none), and the hostname default.
		if (url.pathname === "/api/machine" && req.method === "GET") return json({ name: resolveName(cfg.web?.machine_name, machineHost()), custom: cleanName(cfg.web?.machine_name), default: friendlyName(machineHost()) });
		if (url.pathname === "/api/machine" && req.method === "PUT") {
			const name = cleanName((await body(req)).name);
			setMachineName(name);
			return json({ name: resolveName(name, machineHost()), custom: name, default: friendlyName(machineHost()) });
		}
		if (req.method === "GET" && url.pathname === "/api/workers") return json({ items: bgWork.list() });
		// 중단 (the worker's process ends; a lane's worker too) and 다시 맡기기 (its request goes to the orchestrator again, in its own conversation).
		const workerAct = req.method === "POST" ? /^\/api\/workers\/([\w.~-]{1,80})\/(cancel|retry)$/.exec(url.pathname) : null;
		if (workerAct) return workerActionRoute(req, url, peer, workerAct[1]!, workerAct[2]!);
		if (req.method === "POST" && url.pathname === "/api/gateway/restart") return json({ ok: true, output: restartGateway({ auto: (await body(req)).now !== true }) });
		if (url.pathname === "/api/state") return stateResponse(req, url);
		maybeSyncCardFiles(req, url);
		if (req.method === "GET" && url.pathname === "/api/notices") return json({ ...listNotices(Number(url.searchParams.get("limit") ?? 100), true), gone: dismissedAlertAts() });
		if (req.method === "GET" && url.pathname === "/api/monitors") return json({ items: listMonitors() });
		// Run one watch now (the web's 지금 확인 / 지금 다시 확인): the same runner the timer uses, awaited so the answer carries the new result.
		const watchRun = req.method === "POST" ? /^\/api\/watches\/([a-z0-9-]{1,40})\/run$/.exec(url.pathname) : null;
		if (watchRun) {
			const name = watchRun[1]!;
			const w = allWatches().find(x => x.name === name || x.id === name);
			if (!w) return json({ error: `no watch ${name}` }, 404);
			// A disconnected watch behind an approval gate (a login that sends a push to the owner's phone) reconnects only with his yes; the tap
			// on 다시 연결 is that yes, so it is approved (approveWatch runs it) instead of a plain run that would only report it still waits.
			const { approved, done } = reconnectWatch(w);
			await done;
			const item = listMonitors().find(m => m.kind === "watch" && m.watch === name);
			return json({ ok: true, ...(approved ? { approved } : {}), ...(item ? { item } : {}) });
		}
		const appsResponse = await routeApps(req, url, unrepliedMailList);
		if (appsResponse) return appsResponse;
		const isAgent = agentCall(req, peer);
		const spacesResponse = await routeSpaces(req, url, {
			dataDir: DATA_DIR, broadcast, fileRoots, listedFiles: sentFiles, actor: callerLogin(req, peer), isAgent,
			historyOf: (target, limit = 30) => historyEvents(target, limit).filter(e => typeof e.text === "string" && e.text.trim().length > 0).map(e => ({ role: e.kind === "message" || e.kind === "lane_message" ? "owner" : "assistant", text: e.text, ts: e.ts })),
			ledgerItems: () => ledger.list().map(x => ({ id: x.id, what: x.what, due: x.due, next: x.next, state: x.state })),
			addLedgerItem: item => ledger.add(item),
			addSchedule: item => addSchedule(item),
			sendMessage: prompt => sendWeb({ channel: "web", text: prompt, mode: "default", login: callerLogin(req, peer) }),
			deliverToPeer: o => deliverA2AProposalForSpace({ dataDir: DATA_DIR, defaultName: NAME, broadcast, ...o }),
			onConvergeAlert: deliverConvergeAlert,
			callModel: spaceModelCall, onAgentSpaceTouch: noteOrchestratorSpaceTouch,
			...(onSpacesSync ? { triggerSync: onSpacesSync } : {}),
		});
		if (spacesResponse) return spacesResponse;
		const visualPreview = await routeVisualPreview(req, url, { dataDir: DATA_DIR, fileRoots, listedFiles: sentFiles }); if (visualPreview) return visualPreview;
		const orderRes = await routeOrders(req, url, { dataDir: DATA_DIR, broadcast, actor: callerLogin(req, peer), isAgent, emitCard: (order, text) => void out(order.target || "main", text, undefined, { source: "gateway", nk: "order", order }).catch(e => log(`order card failed: ${e}`)), syncNotice: upsertOrderNotice, sendMessage: prompt => sendWeb({ channel: "web", text: prompt, mode: "default", login: callerLogin(req, peer) }), addLedgerItem: item => ledger.add({ ...item, source: { kind: "conversation", ref: "main" } }) }); if (orderRes) return orderRes;
		const netOwner = await routeNetworkOwner(req, url, {
			dataDir: DATA_DIR, broadcast, defaultName: NAME, isAgent, localPort: srv?.port ?? PORT, onRelayChanged: onNetworkRelayChanged, autoReply: netAutoReply, onSpaceAlert: deliverSpaceAlert,
			onConvergeAlert: deliverConvergeAlert, convergeModel: spaceModelCall, ledgerItems: () => ledger.list(), addLedgerItem: item => ledger.add(item),
		});
		if (netOwner) return netOwner;
		const noticesResponse = await routeNotices(req, url, agentCall(req, peer));
		if (noticesResponse) return noticesResponse;
		// The phone's input diagnostic reports itself here (web/js/34-input-diag.js): known fields only, into a capped file under the data dir.
		if (req.method === "POST" && url.pathname === "/api/input-diag") return json({ ok: true, kept: addInputDiag(await body(req)) }, 201);
		// The one reply flow (hub/reply-route.ts) and a session CLI's failed-send report (hub/approval-wire.ts).
		if (url.pathname.startsWith("/api/reply/") || url.pathname === "/api/approvals/failed") {
			const login = callerLogin(req, peer);
			const res = (await replyRoute(req, url, { replies, login, agent: login === AGENT_AUTHOR, triageMin: 1, undoSec: cfg.web.send_undo_sec ?? 10, surface: actSurface(req, peer) })) ?? (await approvalRoute(req, url));
			if (res) return res;
		}
		// A button of a decision notice: the answer goes where the question came from (chat, session, project chat or login request).
		const decide = req.method === "POST" ? /^\/api\/notices\/([^/]+)\/answer$/.exec(url.pathname) : null;
		if (decide) {
			const login = callerLogin(req, peer);
			const answer = await body(req);
			const via = viaOf(answer.via);
			let files: ReturnType<typeof ownerFiles>;
			try {
				files = ownerFiles(answer.files);
			} catch (error) {
				return json({ error: (error as Error).message }, error instanceof FileError ? error.status : 400);
			}
			// 보내기 on a draft the gateway sends itself takes its path (hub/approval-wire.ts webAnswer); every other answer goes to the bot. The hub token is an agent's: on a draft's card it may only ask for a change.
			const r = await webAnswer(decodeURIComponent(decide[1]!), { ...answer, files }, login, a => deliverAnswer({ ...a, login, via }), agentCall(req, peer));
			// 보내지 않기 on a mail reply draft drops it in the reply-drafts store at once (not only when the bot gets to it), so every count and
			// list, here and on the other computer, sees it gone.
			if (r.status === 200 && !r.body.already) await dropAnsweredMailDraft(r.body.item as Notice | undefined, Number(answer.n), log, typeof answer.note === "string" ? answer.note : undefined);
			return json(r.body, r.status);
		}
		if (req.method === "POST" && url.pathname === "/api/read") {
			const r = markRead(await body(req));
			// Reading a conversation reads its unread answer up to there (and a mail's new-mail notice), whether or not the position moved; every other
			// notice is read by the owner's tap, ✕ or read-all (/api/notices/read).
			if (r.ok) readConversationNotices(r.target, r.ts, "viewed");
			// A mail he opened here is read in its mailbox too, where that is one cheap call (hub/mail.ts mailOpened).
			if (r.ok && r.moved) mailOpened(r.target);
			return json(r, r.ok ? 200 : 400);
		}
		const mailResponse = await routeMail(req, url, { peer, isAgent, mailDeps, mailReconcile });
		if (mailResponse) return mailResponse;
		if (url.pathname === "/api/events") return sseResponse(req.headers.get("last-event-id") ?? url.searchParams.get("last"), req.signal);
		if (req.method === "GET" && url.pathname === "/api/history") {
			const target = url.searchParams.get("target") ?? "main", locate = url.searchParams.get("locate"); if (locate) return json({ convs: locateMessage(locate) });
			if (target !== "main" && target !== "alert" && target !== "worklog" && target !== "quick" && !target.startsWith("lane:") && !isProjectTarget(target) && !isMailTarget(target) && !isSettingsTarget(target)) return json({ error: "target must be main, alert, worklog, quick, lane:<name>, ch:<id>, mail:<key> or settings:<app>" }, 400);
			const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") ?? 150) || 150, 500));
			const around = url.searchParams.get("around"), after = url.searchParams.get("after");
			// A quote's original outside what the page holds (web/js/39-reply.js rpJump), and the messages of the gap that leaves.
			if (around || after) {
				const page = historyPage(target, limit, around ? { around } : { after: after as string });
				return json({ target, ...page, events: workRows.stamp(page.events) });
			}
			const before = url.searchParams.get("before") ?? undefined, events: unknown[] = workRows.stamp(historyEvents(target, limit, before));
			// A sent mail has no conversation event of its own: its conversation opens on the mail itself (hub/mail.ts sentMailEvent).
			const sent = !before && isMailTarget(target) && !events.some(e => (e as { kind?: string }).kind === "mail") ? sentMailEvent(target.slice(5)) : undefined;
			return json({ target, events: sent ? [sent, ...events] : events });
		}
		if (req.method === "POST" && url.pathname === "/api/attach") {
			const b = await body(req);
			if (b.detach) terminals.delete(String(b.session));
			else terminals.set(String(b.session), { cwd: b.cwd, at: now() });
			return json({ ok: true });
		}
		if (req.method === "POST" && url.pathname === "/api/upload") {
			try {
				return json({ ok: true, files: await uploadsFrom(req) });
			} catch (error) {
				return json({ error: (error as Error).message }, error instanceof FileError ? error.status : 400);
			}
		}
		if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/api/file") {
			return listedFileRoute(req, url, fileRoots(), () => bgWork.list());
		}
		if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/api/canvas") {
			return canvasRoute(req, url, fileRoots(), sentFiles());
		}
		if (req.method === "GET" && url.pathname === "/api/flow/asset") return flowAssetRoute(url);
		if (url.pathname.startsWith("/api/flow/plugins")) {
			if (req.method === "POST" && url.pathname === "/api/flow/plugins/import" && agentCall(req, peer)) return json({ ok: false, code: "owner_only", error: "플러그인 설치는 주인만 할 수 있어요" }, 403);
			const r = await flowPluginsRoute(req, url);
			if (r) return r;
		}
		if (url.pathname === "/api/media-models") { const r = await mediaModelsRoute(req, url); if (r) return r; }
		if (url.pathname === "/api/recall") { const r = await routeRecall(req, url, { dataDir: DATA_DIR }); if (r) return r; }
		if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/api/peer/file") {
			const [f] = messageFiles([{ path: url.searchParams.get("path") ?? "" }]);
			if (!f) return listedFileRoute(req, url, fileRoots(), () => bgWork.list(), { noLoose: true });
			const res = serveFile(f.path, req, url.searchParams.get("download") === "1");
			return req.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
		}
		if (url.pathname === "/api/target") {
			const fail = (error: unknown) =>
				error instanceof VerifyRequired
					? json({ error: error.message, verify_required: true, login_required: error.loginRequired, runtime: error.runtime, ...(error.command ? { command: error.command } : {}) }, error.status)
					: json({ error: (error as Error).message, ...(error instanceof ForceRequired ? { requires_force: true, context_tokens: error.contextTokens } : {}) }, error instanceof ControlError ? error.status : 400);
			try {
				if (req.method === "GET") return json(await targetView(url.searchParams.get("target") ?? "main"));
				if (req.method === "PUT") {
					const b = await body(req);
					return json(await changeTarget(String(b.target ?? "main"), { req, ownerMessage: b.owner_message, model: b.model ? String(b.model) : undefined, thinking: b.thinking ? String(b.thinking) : undefined, compact: b.compact === true, force: b.force === true, inherit: b.inherit === true, workerModel: b.worker_model ? String(b.worker_model) : undefined, byLane: b.by === "lane" }));
				}
			} catch (error) {
				return fail(error);
			}
		}
		const subResponse = (await routeSend(req, url, parts, { peer })) ?? (await commentsRoute(req, url, parts, isAgent)) ?? (await igDmRoute(req, url, parts)) ?? agentKakaoOwnerOnly(req, url, peer) ?? (await kakaoRoute(req, url, parts, isAgent)) ?? (await routeSettings(req, url, parts)) ?? (await routeLanes(req, url, parts, isAgent));
		if (subResponse) return subResponse;
		return new Response("not found", { status: 404 });
	};
	const route = (req: Request, srv?: Server<unknown>): Promise<Response> => handle(req, srv).then(res => { const s = req.method !== "GET" && req.method !== "HEAD" && res.status < 400 ? routeStateSlices(req.method, new URL(req.url).pathname) : null; if (s) hubState.markStateDirty(s); return res; }, error => { if (error instanceof BodyError) return json({ error: error.message }, 400); throw error; });
	const peers = createPeerMonitor({ launch: fleetLaunch, name: () => resolveName(cfg.web?.machine_name, machineHost()), bot: () => NAME, local: route, localHeaders: { "x-dotz-token": HUB_TOKEN }, orchestrator: () => ({ status: orch.status, pauseKind: orch.pauseKind, ...(orch.pauseCause ? { pauseCause: orch.pauseCause } : {}), ...(orch.pauseProvider ? { pauseProvider: orch.pauseProvider } : {}) }), runs: () => stateRuns() });
	activatePeerMonitor(peers);
	return route;
}
