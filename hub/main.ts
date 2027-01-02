// Dotz hub entry: bun hub/main.ts. Owns Discord, lanes and the event bus; serves web + API on 127.0.0.1 (Tailnet via tailscale serve).
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { cfg, DATA_DIR, DEFAULTS, HOME, HOST, log, NAME, now, paths, PORT, restartCapMs, takeRecoveries, TZ, writeAtomic } from "./config.ts";
import "./lock.ts"; // must stay right after config.ts: takes the single-instance lock before the other modules load
import "../firstrun/first-run-boot.ts"; // a seed install still in its web onboarding serves only that and never gets past this line (firstrun/first-run-boot.ts)
import { parseCommand, setGatewayRestart } from "./control.ts";
import { bootFallback } from "./fallback.ts";
import * as discord from "./discord.ts";
import * as livestatus from "./livestatus.ts";
import { setAskAnswer } from "./askbuttons.ts";
import { discordGatewayAnswer, discordPicks, settleSends, webAnswer } from "./approval-wire.ts";
import { installFanout, makeCtx, register, setAskApplier, startAll } from "./messenger.ts";
import { setProjectSource, syncAllRooms } from "./messenger-rooms.ts";
import { discordAdapter } from "./messenger-discord.ts";
import { agentAdapter } from "./messenger-agent.ts";
import { jandiAdapter } from "./messenger-jandi.ts";
import { createSlackAdapter } from "./messenger-slack.ts";
import { createTelegramAdapter } from "./messenger-telegram.ts";
import { projectTarget } from "./projectchat.ts";
import { startPeerStreams } from "./peer-stream.ts";
import { notify as pushNotify, setWatchPushOff, startPush } from "./push.ts";
import { msg, textsToReport } from "./i18n.ts";
import { startWebI18n } from "./web-i18n-boot.ts";
import { broadcast, emit, emitDelivery, noteLive, onEmit, ownerMessage, recentEvents, sentFiles, subscriberCount } from "./events.ts";
import { WORK_SWEEP_MS } from "./workrows.ts";
import { startAgentTrees } from "./agent-tree.ts";
import { startEffortLearning } from "./effort-wire.ts";
import { startDataCleanup, startLaneHygiene, startOrphanReaper, startWorktreeCleanup } from "./hygiene.ts";
import { startRecallIndexing } from "./recall-idle.ts";
import { startLaneIdleStop } from "./laneidle.ts";
import { startLaneResumeSweep, stopLaneResumeSweep } from "./laneresume.ts";
import { wakeAfterAccountSwitch } from "./limit-lift.ts";
import { createSessionResume } from "./sessionresume.ts";
import { MAIN, primaryTarget } from "./session-key.ts";
import { startMemoryGuard } from "./memguard.ts";
import { setTrashChannels } from "./lanetrash.ts";
import { laneSpot, rememberSpot } from "./lanestate.ts";
import { migratePostSettings, postSettings, setWebLane } from "./discord-post.ts";
import { resolveAllowed, UPLOAD_MAX_BYTES } from "./files.ts";
import { setDiskNotify } from "./diskguard.ts";
import { budgetProblem, installCrossWorkerNotifier, installEscalations } from "./routes-lanes.ts";
import { approvesBudget, estimateOf, laneBusy, laneWorkers, lanes, restoreLanes, sendToLane, setIdleHandler as setLaneIdleHandler, shutdownLanes, startLaneQueue } from "./lanes.ts";
import { runningCrossWorkers, shutdownCrossWorkers } from "./cross-worker.ts";
import { refreshMachine } from "./limits.ts";
import { setUsageSource, tick as accountTick } from "./account-rules.ts";
import { onSwitch as onAccountSwitch } from "./account-sticky.ts";
import { announceUsedChanges } from "./accounts-api.ts";
import { activeHarness, runtimeFor, runtimeForLane } from "./runtime/index.ts";
import { rolesOn } from "./runtime/runtime-id.ts";
import { applyAccountChange as holdOrchestratorKeepalive, applyAccountPin, createOrchestrator, liveWorkers, main as mainOrch, orch, orchBusy, steer as steerOrchestrator, setErrorHandler, setIdleHandler as setOrchIdleHandler, setRestartedHandler, start as startOrchestrator, stop as stopOrchestrator } from "./orchestrator.ts";
import { restGuard } from "./context.ts";
import { errorAsk, modelReachable, startResumeWatch, watchSession } from "./orch-error.ts";
import { interruptedLanes } from "./lanereconnect.ts";
import { queuedTargets } from "./queue.ts";
import { createRestartGate, gatewayCodeChanged, markRestartPending, promptHeadChanged, RESTART_NOTICE_MS, type RestartBy, restartCapText, takeRestartHeld } from "./restart.ts";
import { modeContract } from "./orchestrator-parts.ts";
import { createWaitCheck, wakeReply } from "./waitcheck.ts";
import { availableModels, forgetAccountUsage, onQuota, QUOTA_REFRESH_MS, refreshQuota, usageSnapshot } from "./providers.ts";
import { sealPlainSecrets } from "./secretbox.ts";
import { allNotices, backfillNotices, draftCardCounts, dropChannelNotices, flushNotices, refreshStoredDrafts, setAppLabelResolver, setDraftHandled, settleHandledDrafts, setConvNameResolver, setLaneTitleResolver, setAppBlocker, setAppResolver, setOrchestratorAvailable, setWatchLabelResolver, setWatchSummarizer, sweepQuestions, tagStoredApps, updateAvailable, updateResolved } from "./notices.ts";
import { channelTitle, laneTitle } from "./notices-lanes.ts";
import { startDayNote } from "./day-note.ts";
import { activeEphemeralKeys, startReflection } from "./reflect.ts";
import { recipeBlock } from "./recipes.ts";
import { stalledBlocked } from "./projectinfo.ts";
import { syncFeatureWatches } from "./features.ts";
import { dropChannelSchedules, startSchedules, stopSchedules } from "./schedule.ts";
import { fireSchedule, namingDeps, startRunWatch } from "./schedule-fire.ts";
import { syncRoutineSchedules } from "./custom.ts";
import { harnessLabel, startHarnessUpdate, updateHooks } from "./update.ts";
import { startOmoEngineWatch } from "./runtime/omo-engine-watch.ts";
import { CARD_AUDIT_ID, type CardAudit, legacyComments, runMigrations } from "./migrations.ts";
import { applyAndSave, defaultExec, onUpdateResolved, startSelfUpdate, updateBoot, diskCommit } from "./selfupdate.ts";
import { createUpdateNow, setUpdateNow, updateNow } from "./update-now.ts";
import { pendingBackups } from "./carryover.ts";
import { clearChannel, endStanding, getSetup, lapseStandings, nameWatches, setupChannel, wakeOnly, watchLabel, watchNoticeKind, watchWakeEvent } from "./workchannels.ts";
import { watchIssueLine, watchLine } from "./watchtext.ts";
import { createWatchSummarizer } from "./watchsummary.ts";
import { clearTrackedTimers, runShutdown, stopWorkBusy, trackTimer } from "./shutdown.ts";
import { addWatch, allWatches, approveWatch, isWatchIssue, setHealedHandler, setHealHandler, setWatchGate, startWatches, stopWatches, type Watch, wakeTarget } from "./watch.ts";
import { watchIssuePost } from "./watch-ask.ts";
import { notifySpacesForWatch } from "./spaces-refresh.ts"; import { broadcastWatchSpaceAlerts, buildWatchSpaceAlerts } from "./spaces-sync-alert.ts";
import { watchOwner } from "./app-features.ts";
import { blockedByOff, newsMuted, watchOff } from "./app-off.ts";
import { loadPlugins, pluginClaim, pluginMailThread, pluginThread, startPlugins } from "./plugins.ts";
import { cardCovers, createDoctorFix, doctorPost, startDoctor } from "./doctor.ts";
import { startZele, zeleAccounts, zeleRead, zeleReplyTo, zeleState } from "./zele.ts";
import { createOpenDraftReconciler, createReconciler, reconcileSummary, type ReconcileResult, zeleCategoryThread } from "./mail-reconcile.ts";
import { createUnansweredWatch } from "./mail-unanswered.ts";
import { backfillMailSummaries, mailSummarizer, registerMailDeadlineForKey } from "./mail-summary-live.ts";
import { placeMail } from "./routes-mailbox.ts";
import { mailByKey, mailDraftBrief, mailByThread, mailRecords, mailTarget, migrateStoredMails, postMail, sentReplyRefs, setMailReadOut, setMailReply, setMailSuggest, storedBodyText, withMailBatch, type MailDeps } from "./mail.ts";
import { ownAddresses, ownAddressesFor, replyExpected } from "./mail-state.ts";
import { offerMailDraft, requestMailDraft, resumeOffers, type OfferDeps } from "../features/reply-drafts/lib/offer.ts";
import { answerDraftById, answerDrafts, DRAFT_ID, draftHeads, draftStoreIntact, draftViews, listDrafts, unlessUnreadable } from "../features/reply-drafts/lib/store.ts";
import { appAccountOf, readMailBody, webmailSite, zeleHistory } from "../features/reply-drafts/lib/senders.ts";
import { installSentMail, realRunner, refreshPairs } from "../features/reply-drafts/lib/tone.ts";
import { defaultCall } from "./reply-mail.ts";
import { gatewayAnswerJudge, setAnswerJudge, triggerOutgoingCheck } from "./answered-by-new-mail.ts";
import { checkOpenDraftExternal, notifyAnsweredDraft, notifyClosedMailDrafts, sender } from "./reply-wire.ts";
import { loadSettings } from "../features/reply-drafts/lib/settings.ts";
import { setFollowupWake } from "./followup.ts";
import { startHostSweep } from "./runtime/omo-hosts.ts";
import { telemetryOff } from "./runtime/omo.ts";
import { installDotzCommand } from "./dotz-command.ts";
import { ensureCodingHarness } from "./dotz-core-install.ts";
import { compressResponse } from "./compress.ts";
import { sends, send, queue, deliver, deliverNow, flushPending, lastOwner, receiptNote, laneFailed, out, alert, deliverSpaceAlert, deliverConvergeAlert, fileRoots, replayPending, replayOpen, installDelivery, clearLeftWebProgress, replies, bgWork, workRows, approvals, convOfTarget, setRefHandled } from "./outbound.ts";
import { reconcileMailCards } from "./mail-card-reconcile.ts";
import { laneBusyLines, sessionBusyLines } from "./busy-lines.ts";
import { convs } from "./convsessions.ts";
import { prewarmAgyPool, timeoutMs as outlangTimeoutMs } from "./outlang.ts";
import { inboxText, bursts, intake, flush, answerCommand, QUEUE_SWEEP_MS, flushQueue, sendWeb, ownerWantsUltrathink } from "./intake.ts";
import { laneRelay, installLaneHandlers } from "./lanewire.ts";
import { mailAction } from "./mail-sync.ts";
import { recoverOriginalDeletes } from "./mail-delete.ts";
import { applyMailStates, deliverAnswer, mailOriginal, mailSyncDeps, makeRoute, netAutoReply, spaceModelCall, startStallSweep, stateWaitlist, webAccess } from "./routes.ts";
import { resolveEffectiveNetSettings, startNetworkBackgroundSync, type NetworkBackgroundSyncHandle } from "./net-transport.ts";
import { createRelayEnvelopeHandler, installNetworkAutoHeal, stopQuickTunnel } from "./routes-network.ts"; import { stopRelayLogin } from "./net-relay-provision.ts";
import { onHangUp } from "./routes-util.ts";
import { waitlistSweep } from "./waitlist.ts";
import { appProxySocket } from "./app-proxy.ts";
import { desk, type DeskWsData } from "./remote-desktop.ts";
import type { ServerWebSocket } from "bun";
import { appEntries, appKeyOf, integrationContext, readAppsFile } from "./integrations.ts";
import { mailFeatureOn } from "./app-feature-flags.ts";
import { applyMemory, mailDiscordOn, setDiscordProbe, unansweredSettings } from "./app-settings.ts";
import { setAuthOpened, setFormLink } from "./auth.ts";
import { openedText } from "./auth-wait.ts";
import { webBase as getWebBase, webLink } from "./weblink.ts";
import { kakaoDraftFacts, startKakaoLive, stopKakaoLive } from "./kakao/gateway.ts";
import { commentDraftFacts, notifyExternalRidingMail } from "./comments/gateway.ts";
import { draftHandled } from "./draft-handled.ts";
import { syncCardFiles } from "./draft-attach.ts";
import { setManualReplyHook } from "./mail-manual.ts";
import { useReplies } from "./reply-actions.ts";

const pathDirs = (process.env.PATH ?? "").split(":").filter(Boolean);
for (const d of ["/usr/sbin", "/sbin"]) if (!pathDirs.includes(d)) pathDirs.push(d);
process.env.PATH = pathDirs.join(":");

// 앱 기억 (hub/app-settings.ts applyMemory): a bot answer that keeps an app's attach folder or follow-up rule is stored at once, in whatever
// conversation the owner said it; other setting changes stay a card the owner applies.
onEmit(e => {
	if (e.kind !== "out" || typeof e.text !== "string" || !e.text.includes("dotz-settings")) return;
	try {
		const r = applyMemory(DATA_DIR, e.text);
		if (r) log(`app memory: ${r.app} kept ${r.keys.join(", ")}`);
	} catch (err) {
		log(`app memory not kept: ${(err as Error).message}`);
	}
});

installDelivery();
// Progress lines left from turns that ran before this start (web and Discord): nothing reports or clears them any more.
clearLeftWebProgress();
// The orchestrator's retries gave up: one [ask] per episode (sent again after a Discord reconnect by the send ledger, pushed
// as an ask); after any restart its open prompts replay; once the model host answers again, one automatic resume.
setErrorHandler(e => alert(errorAsk(NAME, e)));
setRestartedHandler(replayOpen);
convs.everyInstance(c => trackTimer(`error watch ${c.key}`, watchSession(c, convs.ensure, log, () => modelReachable(c.o.orch.activeModel))));
trackTimer("resume watch", startResumeWatch({ interrupted: interruptedLanes, reachable: provider => modelReachable(provider), log }));
setLaneTitleResolver(name => lanes.get(name)?.title);
setWatchLabelResolver(watchLabel);
let zeleWhichCache: { at: number; found: boolean } | undefined;
const hasZeleBin = (): boolean => {
	const t = Date.now();
	if (!zeleWhichCache || t - zeleWhichCache.at >= 60_000) zeleWhichCache = { at: t, found: Boolean(Bun.which("zele")) };
	return zeleWhichCache.found;
};
setAppResolver(n => (n.kind === "watch" && n.watch ? watchOwner(appEntries(DATA_DIR), allWatches().find(w => w.name === n.watch) ?? { name: n.watch }) : undefined) ?? appKeyOf(n, integrationContext(DATA_DIR, cfg.zele?.enabled !== false && hasZeleBin() ? ["zele"] : [])));
setWatchGate(name => {
	const w = allWatches().find(x => x.name === name);
	return watchOff(DATA_DIR, name, w?.session, w);
});
// An off app hides all its notices; a 새 소식 알림 switch that is off (an app instance's or a monitor's) keeps its news out of the bell and the phone.
const watchByName = (name: string) => allWatches().find(w => w.name === name);
setAppBlocker(n => blockedByOff(DATA_DIR, n) || newsMuted(DATA_DIR, n, name => watchByName(name)?.notify === false));
setWatchPushOff(name => watchByName(name)?.push === false);
const orchestratorAvailable = () => orch.status !== "stopped" && orch.status !== "rate-limited";
setOrchestratorAvailable(orchestratorAvailable);
setConvNameResolver(conv => (conv === "main" ? NAME : conv.startsWith("ch:") ? discord.channels.work[conv.slice(3)] ?? discord.channels.threads[conv.slice(3)]?.name : conv.startsWith("mail:") ? mailByKey(conv.slice(5))?.subject : conv.startsWith("settings:") ? appEntries(DATA_DIR).find(e => e.key === conv.slice(9))?.label : undefined));
// An empty bell on the first start with the store: fill it once from the persisted outbox / inbox (no-op when notices.json has items).
backfillNotices();
// A dotz_auth value written before it was stored encrypted is encrypted now (hub/secretbox.ts); a Keychain that refuses leaves it for the next start.
try {
	const sealed = sealPlainSecrets(join(DATA_DIR, "secrets"));
	if (sealed.length) log(`secrets: encrypted ${sealed.length} plain value file(s)`);
} catch (error) {
	log(`secrets: plain values not encrypted yet: ${String(error).slice(0, 200)}`);
}
tagStoredApps();
// A change to how cards show files reaches the cards already waiting: each is re-checked against its staged files once on start.
{ const n = syncCardFiles(); if (n) log(`notices: ${n} draft card(s) now show their staged files`); }
// A file that was still downloading (iCloud) when its draft was made is retried in the background; the waiting card updates when it lands.
const cardFilesChanged = () => void syncCardFiles();
setAppLabelResolver(key => appEntries(DATA_DIR).find(e => e.key === key)?.label ?? key);
// One answer for the notices and the approval queue: is the item behind this send-approval ref (in this conversation) already handled?
const refHandled = (ref: string, conv: string) => draftHandled(ref, { mail: { drafts: draftViews, record: mailByKey, idShape: DRAFT_ID, intact: draftStoreIntact }, comment: commentDraftFacts, kakao: kakaoDraftFacts }, conv);
setDraftHandled((d, _n, ref) => refHandled(ref, d.to)); setRefHandled(refHandled);
setManualReplyHook({ held: id => useReplies()?.held(id), revising: id => useReplies()?.revising(id) ?? false, forget: id => useReplies()?.forget?.(id), notify: ref => useReplies()?.notify?.(ref) });
// Mails that wait are checked against their real thread (zele or a plugin's mailThread, read-only): an answer sent from Gmail or another script makes the mail 답장함 and closes its cards
// and drafts. At most MAIL_RECONCILE_PER_RUN threads per 10 minutes on the sweep timer below; a larger pass at start.
const MAIL_RECONCILE_PER_RUN = 20, MAIL_RECONCILE_EVERY_MS = 10 * 60_000, OPEN_DRAFT_RECONCILE_MS = 60_000, MAIL_RECONCILE_AT_START = 100;
const reconcileDeps = {
	mails: mailRecords, draftRefs: () => new Set(draftHeads().filter(d => d.status === "pending" || d.status === "held").map(d => d.ref)),
	accounts: zeleAccounts, read: zeleRead, own: (accounts: readonly string[]) => ownAddresses(accounts),
	pluginThread: async (m: Parameters<typeof pluginMailThread>[0]) => {
		const direct = await pluginMailThread(m);
		if (direct || zeleState() !== "on") return direct;
		const rec = mailByKey(`${m.source}-${m.id}`) ?? mailRecords().find(r => r.source === m.source && r.id === m.id);
		const to = [rec?.to, ...(rec?.cc ?? [])].filter(Boolean).join(", ");
		return zeleCategoryThread({ ...m, ...(to ? { to } : {}) }, { accounts: async () => { const a = await zeleAccounts(); ownAddresses(a); return a; }, read: zeleRead, appAccount: s => appAccountOf("mail", s), isWebmail: s => Boolean(webmailSite(s)) });
	},
	ownOf: (source: string) => { const own = ownAddressesFor(source); return own.size ? own : ownAddresses(); },
	markReplied: (key: string, at: string) => { const ok = setMailReply(key, "sent", at); if (ok) broadcast({ kind: "mail_unreplied", target: mailTarget(key) }); return ok; },
	answerDrafts, answerDraftById, openDrafts: draftViews, checkExternalDraft: checkOpenDraftExternal, onDraftsClosed: notifyClosedMailDrafts,
};
const mailReconciler = createReconciler(reconcileDeps, { perRun: MAIL_RECONCILE_PER_RUN, everyMs: MAIL_RECONCILE_EVERY_MS });
const openDraftReconciler = createOpenDraftReconciler(reconcileDeps, { perRun: MAIL_RECONCILE_PER_RUN, everyMs: OPEN_DRAFT_RECONCILE_MS });
// 답 없는 메일 다시 묻기, in the same 10-minute beat: no model call until a sent mail is due, and nothing at all while the setting is off.
const unansweredWatch = createUnansweredWatch({
	settings: () => unansweredSettings(DATA_DIR),
	mails: mailRecords,
	body: storedBodyText,
	accounts: zeleAccounts,
	read: zeleRead,
	own: accounts => ownAddresses(accounts),
	openDraft: key => draftHeads().findLast(d => d.ref === key && (d.status === "pending" || d.status === "held"))?.id,
	closeDraft: notifyAnsweredDraft,
	clearChip: key => void setMailSuggest(key, undefined),
	requestDraft: async m => (await mailDeps().requestDraft?.(m)) ?? "off",
	target: mailTarget,
	log,
}, { file: join(DATA_DIR, "mail-unanswered.json"), everyMs: MAIL_RECONCILE_EVERY_MS });
function makeReconcileLog() {
	let last = "";
	return (r: ReconcileResult | undefined) => {
		const line = r && reconcileSummary(r);
		if (!line) return;
		const noop = r.replied === 0;
		if (noop && line === last) return;
		last = noop ? line : "";
		log(line);
	};
}
const mailReconcileLog = makeReconcileLog(), openDraftReconcileLog = makeReconcileLog();
const reconcileMails = (limit: number) => withMailBatch(() => mailReconciler.run(limit)).then(r => (mailReconcileLog(r), r));
const settleSweep = () => {
	settleSends();
	// Questions past their answer time close here, in the pass that already settles handled drafts: no timer of their own.
	const expired = sweepQuestions();
	if (expired) log(`notices: ${expired} questions past their answer time closed`);
	return settleHandledDrafts().then(n => (n && log(`notices: ${n} send approvals closed, their drafts were handled elsewhere`), n), e => (log(`handled-draft sweep failed: ${(e as Error).message}`), 0));
};
// Settle first; then the queue drops held cards that are handled or duplicated, then shows the next one (releaseAll does both, and is a no-op the second time).
const startupSettled = settleSweep();
const HANDLED_SWEEP_MS = 30_000;
const watchUnanswered = () => void unansweredWatch.tick()?.catch(e => log(`mail unanswered failed: ${(e as Error).message}`));
trackTimer("mail and approval sweep", setInterval(() => void withMailBatch(() => openDraftReconciler.tick()).then(openDraftReconcileLog).catch(e => log(`open draft reconcile failed: ${(e as Error).message}`)).then(() => withMailBatch(() => mailReconciler.tick())).then(mailReconcileLog).catch(e => log(`mail reconcile failed: ${(e as Error).message}`)).then(watchUnanswered).then(settleSweep).then(() => approvals.releaseAll()).catch(e => log(`approval queue sweep failed: ${(e as Error).message}`)), HANDLED_SWEEP_MS));
// Start: once, after the sweep above settled what it can (the migration of replies sent from outside dotz).
void startupSettled.then(() => reconcileMails(MAIL_RECONCILE_AT_START)).catch(e => log(`mail reconcile failed: ${(e as Error).message}`));
installLaneHandlers();
installEscalations();
installCrossWorkerNotifier();

// Result files ([file] lines, discord.ts) go out only when GET /api/file would serve them (inside the roots, or named in a [file] line of a sent message); a file too big to attach goes
// out as that route's download link on the tailnet address (config web.public_url, else tailscale's name + HTTPS port).
discord.setFileResolver(p => resolveAllowed(p, fileRoots(), sentFiles()));
// How the web app is reached (hub/web-access.ts): web.access in config.json until the settings screen saves a choice, then web-access.json. "cloudflare" starts the
// Cloudflare Tunnel (hub/cloudflared.ts) and the device gate and sets the address; "local" and "tailscale" keep web.public_url or the tailnet lookup.
void webAccess.start();
setFormLink(() => getWebBase());
// The asking session's conversation (and the messenger rooms it fans out to) hears that a form is open, there because "취소" works
// there; Discord already has the button message when it went to that same conversation.
setAuthOpened((w, discordPosted) => {
	const same = convs.keyOf(w.target) === w.session;
	const to = same ? w.target : primaryTarget(w.session);
	const base = getWebBase();
	void out(to, openedText(w, base ? `${base}/` : undefined), undefined, { source: "gateway", nk: "gateway-note", ...(discordPosted && same ? { discord_route: false } : {}) }).catch(e => log(`auth open notice to ${to} failed: ${e}`));
});
discord.setFileLink(p => webLink(`/api/file?path=${encodeURIComponent(p)}&dl=1`));
// Apple's push service rejects a VAPID subject it cannot parse as a contact: the app's own https URL is one.
startPush({ subject: () => getWebBase() ?? "mailto:dotz@example.com" });
startPeerStreams();

discord.setLaneRecords({ read: laneSpot, remember: rememberSpot });
migratePostSettings(discord.status.enabled);
setWebLane(name => laneSpot(name)?.web === true);
setTrashChannels({ take: discord.takeLaneChannel, put: discord.putLaneChannel, remove: discord.deleteChannel });
discord.setLaneReleaseHandler((id, deleted) => void dropChannelNotices(`ch:${id}`, !deleted));
discord.setChannelGoneHandler(id => { dropChannelNotices(`ch:${id}`); dropChannelSchedules(`ch:${id}`); if (clearChannel(id)) log(`work channel ${id} is gone; its logins and monitors were released`); });

await loadPlugins(DATA_DIR, log);
const onOwner = (m: discord.Incoming) => {
	if (m.id) discord.ack(m.ackChannelId, m.id);
	const target = typeof m.channel === "string" ? m.channel : "lane" in m.channel ? `lane:${m.channel.lane}` : "work" in m.channel ? `ch:${m.channel.work}` : `th:${m.channel.thread}`;
	if (m.id) lastOwner.set(target, m.id);
	const event = { ts: now(), source: "discord", channel: target, message_id: m.id, author: m.author, text: m.content, attachments: m.attachments, reply: m.replyTo, ...(m.picks?.length ? { picks: m.picks } : {}), ...(!(typeof m.channel === "object" && "lane" in m.channel) && convs.forTarget(target)?.o.orch.status === "working" ? { mode: "steer" as const } : {}) };
	if (parseCommand(m.content)) {
		emit("inbox", { ...event, kind: "message" });
		void answerCommand(target, m.content, m.id);
		return;
	}
	if (typeof m.channel === "object" && "thread" in m.channel) {
		const info = discord.threadInfo(m.channel.thread);
		const extra = pluginThread({ thread: m.channel.thread, text: m.content });
		const mail = mailByThread(m.channel.thread);
		const threadEvent = { ...event, channel: `th:${m.channel.thread}`, kind: "message", thread_name: m.channel.name, parent: info?.parentTarget, parent_name: extra?.parentName ?? info?.parentName, ...(mail ? { conv: mailTarget(mail.key) } : {}) };
		emit("inbox", threadEvent);
		intake(extra?.note ? { ...threadEvent, plugin_note: extra.note } : threadEvent, threadEvent.channel, m.id || undefined);
		return;
	}
	if (typeof m.channel === "object" && "work" in m.channel) {
		const workEvent = { ...event, kind: "message", channel_name: m.channel.name, ...(m.channel.first ? { first: true } : {}) };
		emit("inbox", workEvent);
		intake(workEvent, target, m.id || undefined);
		return;
	}
	if (typeof m.channel === "object") {
		const lane = m.channel.lane;
		const ref = m.id || undefined;
		emit("inbox", { ...event, kind: "lane_message", lane, mid: ref });
		const extra = [m.replyTo ? msg().replyingTo(m.replyTo.author, m.replyTo.content) : "", ...m.attachments.map(a => `[attachment] ${a.name} ${a.url}`)].filter(Boolean).join("\n");
		try {
			if (approvesBudget(lane, m.content)) sendToLane(lane, "/budget-ok");
			const busy = lanes.get(lane) ? laneBusy(lanes.get(lane)!) : false;
			const how = sendToLane(lane, [`[owner via Discord] ${m.content}`, extra].filter(Boolean).join("\n"), ref, false, ownerWantsUltrathink(m.content));
			emitDelivery(target, ref, how);
			livestatus.begin(target, `lane:${lane}`);
			// A busy lane answers when its current step allows; until then the owner sees at once that the message reached it,
			// in the lane's one progress message (no answer is sent before it is ready).
			const receipt = receiptNote(busy && how === "received" ? "steered" : how);
			if (receipt) void discord.progress(target, "progress", receipt).catch(e => log(`lane receipt note failed: ${e}`));
		} catch (error) {
			laneFailed(target, lane, ref, error, m.id);
		}
		return;
	}
	emit("inbox", { ...event, kind: "message" });
	intake({ ...event, kind: "message" }, target, m.id || undefined);
};
discord.setClaimHandler(pluginClaim);
discord.connect(onOwner);
void discord.clearLeftProgress().catch(e => log(`left progress messages not cleared: ${e}`));
// A click on a decision button (hub/askbuttons.ts) is the owner typing the answer in that channel: the same inbound path.
setAskAnswer(async (target, content, asked, edit, shown) => {
	// A pick on a draft the reply flow knows (send, 고치기 with the owner's text and words, drop) runs there with no model turn (hub/approval-wire.ts).
	const conv = convOfTarget(target), picks = discordPicks(target, conv, asked, shown), acted = await discordGatewayAnswer(target, conv, content, picks, edit); if (acted) return acted.error;
	const id = target.slice(target.indexOf(":") + 1);
	const channel = target.startsWith("lane:") ? { lane: id } : target.startsWith("ch:") ? { work: id, name: discord.channels.work[id] ?? id, first: false } : target.startsWith("th:") ? { thread: id, name: discord.channels.threads[id]?.name ?? id } : (target as "chat");
	onOwner({ id: "", channelId: "", ackChannelId: "", channel, author: "owner", content, attachments: [], picks });
});
// Other messengers (hub/messenger.ts): Discord is registered native, so the fan-out leaves its sends to hub/outbound.ts.
register(discordAdapter);
register(jandiAdapter);
// Registered unconditionally so their settings rows exist before a token is entered.
register(createSlackAdapter());
register(createTelegramAdapter());
register(agentAdapter);
setAskApplier((id, body, login) => webAnswer(id, body, login, a => deliverAnswer({ ...a, login })));
installFanout();
setProjectSource(() => Object.entries(discord.channels.work).map(([id, name]) => ({ target: `ch:${id}`, name })));
discord.setWorkChangeHandler(() => void syncAllRooms());
void syncAllRooms().then(() => startAll(
	makeCtx(async m => {
		const id = m.target.slice(m.target.indexOf(":") + 1);
		const thread = m.target.startsWith("th:") ? mailByThread(id) : undefined;
		const mail = m.target.startsWith("mail:") ? mailByKey(id) : thread;
		const fixed = m.target.startsWith("ch:") ? discord.fixedConversation(id) : undefined;
		const conv = m.target === "alert" || m.target === "worklog" ? m.target : fixed === "alert" || fixed === "worklog" ? fixed : undefined;
		const project = m.target.startsWith("ch:") && !fixed ? projectTarget(m.target, discord.channels.work) : undefined;
		await sendWeb({ source: m.adapter, channel: "web", text: m.text, mode: "default", login: m.author, ...(m.target.startsWith("lane:") ? { lane: id } : {}), ...(project ? { project } : {}), ...(mail ? { mail } : {}), ...(conv ? { conv } : {}), ...(m.replyTo ? { replyTo: m.replyTo } : {}), ...(m.files?.length ? { files: m.files } : {}), ...(m.quoted ? { quoted: true } : {}) });
	}, m => void pushNotify(m), alert),
)).catch(e => log(`messengers failed to start: ${e}`));

await discord.ensureChannels().catch(e => { discord.status.error = String(e); log(`ensureChannels failed: ${e}`); });
void discord.syncProfile().catch(e => log(`syncProfile failed: ${e}`));

// Each mail is a conversation (hub/mail.ts): zele here and outside posters through POST /api/mail (hub/routes.ts) share these.
let mailChannelId: string | undefined;
setDiscordProbe(() => discord.status.enabled, () => postSettings().news);
const draftDeps = (): OfferDeps => ({ brief: mailDraftBrief, stage: { changed: cardFilesChanged }, send: (target, text) => out(target, text), replyTo: m => zeleReplyTo(m.id, m.account ?? ""), run: realRunner, history: zeleHistory, refreshPairs: () => refreshPairs(realRunner), readBody: (source, id, account) => readMailBody(source, id, realRunner, account), log, suggest: (key, s) => void setMailSuggest(key, s), analyze: defaultCall(loadSettings().model), sentTexts: onRead => installSentMail(realRunner, undefined, onRead), own: source => [...ownAddressesFor(source)] });
const mailDeps = (): MailDeps => ({
	createThread: discord.createThread,
	send: (target, text) => discord.send(target, text),
	mailChannel: async () => {
		if (!discord.status.enabled) return undefined;
		if (mailChannelId && discord.channels.work[mailChannelId]) return mailChannelId;
		const mailName = msg().channelNames.mail;
		const found = Object.entries(discord.channels.work).find(([, n]) => n === mailName)?.[0];
		const id = found ?? (await discord.createWorkChannel(mailName)).id;
		if (!found) setupChannel({ channel: id, purpose: "메일 수신함: 메일마다 스레드 하나(웹에서는 대화 하나), 답장은 확인받은 뒤에만" }, mailName, "");
		return (mailChannelId = id);
	},
	discordOn: discord.status.enabled,
	summarize: (key, hint) => mailSummarizer.request(key, hint),
	onSummary: key => void registerMailDeadlineForKey(key),
	placeMail: placeMail(DATA_DIR),
	// A Discord thread per mail only when the mail's app instance has 디스코드에도 올리기 on (hub/app-settings.ts); web only otherwise.
	threadOn: (_source, key) => mailDiscordOn(DATA_DIR, key),
	newMailOn: (_source, key) => mailFeatureOn(DATA_DIR, key, "new_mail"),
	emit: event => emit("inbox", event as Parameters<typeof emit>[1]),
	wake: (event, target) => deliver(inboxText(event), { target }),
	offerDraft: m => void offerMailDraft(m, draftDeps()).then(r => r === "failed" && log(`mail ${m.key}: reply draft not offered`)),
	requestDraft: m => requestMailDraft(m, draftDeps()), answerDrafts, broadcast, onConvergeAlert: deliverConvergeAlert, convergeModel: spaceModelCall,
	onOutgoing: (o, info) => { for (const k of info.repliedKeys) broadcast({ kind: "mail_unreplied", target: mailTarget(k) }); notifyClosedMailDrafts(info.closedRefs); triggerOutgoingCheck(o, (s, id, acc) => readMailBody(s, id, realRunner, acc)); },
});

function classifyStoredMails(): void {
	const refs = unlessUnreadable(() => sentReplyRefs(listDrafts()), undefined, line => log(`mail: stored mails not classified: ${line}`));
	const n = refs ? migrateStoredMails(refs) : 0; if (n) log(`mail: ${n} stored mails classified`);
}
classifyStoredMails();
setAnswerJudge(gatewayAnswerJudge((target, text) => void out(target, text, undefined, { source: "gateway", nk: "gateway-note" }).catch(e => log(`answered-mail note to ${target} failed: ${e}`)), (id, at, subject) => { notifyExternalRidingMail(id, at, subject); notifyClosedMailDrafts([id]); }));
backfillMailSummaries();
void resumeOffers(draftDeps()).then(results => results.length && log(`mail: ${results.length} reply draft offers resumed from the queue file`));
// A mail he opened in dotz is read in its mailbox too (zele: `mail read-mark`, a plugin: its mailAction): hub/mail-sync.ts, mailbox side only.
setMailReadOut(r => void mailAction(r.key, "read", mailSyncDeps, { providerOnly: true }));
recoverOriginalDeletes(mailOriginal.pending, text => out("alert", text, undefined, { source: "gateway", nk: "alert" }));

void startZele({
	alert,
	calendar: text => alert(text, "watch"),
	// Only a mail that needs his reply (hub/mail-state.ts replyExpected: his address in To, no notice, a request) wakes the orchestrator;
	// a copy (CC / BCC), list mail or a notice is listed in the mail app and nothing more.
	mail: async m => {
		const subject = m.subject.trim() || "(제목 없음)";
		const wake = replyExpected({ from: m.from, to: m.to, cc: m.cc, subject, text: m.snippet });
		await postMail({ source: "zele", id: m.id, messageId: m.message, ...(m.account ? { account: m.account } : {}), from: m.from, to: m.to, ...(m.cc ? { cc: m.cc } : {}), subject, summary: m.snippet, wake }, mailDeps()).catch(e => log(`zele: mail ${m.id} not posted: ${(e as Error).message}`));
	},
	// The owner's own mail: listed as 내가 보냄, never new; a thread he answered becomes 답장함 (hub/mail-state.ts).
	sent: async m => {
		await postMail({ source: "zele", id: m.id, ...(m.account ? { account: m.account } : {}), from: m.from, to: m.to, ...(m.cc ? { cc: m.cc } : {}), subject: m.subject.trim() || "(제목 없음)", summary: m.snippet, direction: "out" }, mailDeps()).catch(e => log(`zele: sent mail ${m.id} not recorded: ${(e as Error).message}`));
	},
	// Gmail's read / replied state of the listed threads, every poll: read there is read here, answered from anywhere is 답장함.
	states: items => void applyMailStates("zele", items),
	// His accounts are known now: stored mails written from them become 내가 보냄, and threads that already have his reply 답장함 (once; a rerun changes nothing).
	accounts: classifyStoredMails,
	brief: text => {
		const target = !discord.status.enabled ? "web" : discord.channels.brief ? "brief" : "chat";
		const event = { ts: now(), kind: "schedule", source: "zele", id: "zele", channel: target, name: "아침 브리핑", text };
		emit("inbox", event);
		deliver(inboxText(event), { target });
	},
});

// First start of a fresh install: the bot speaks first (greeting) and offers the read-only onboarding, once.
const GREETED = join(DATA_DIR, ".greeted");
const restarted = existsSync(GREETED);
if (!restarted) {
	writeAtomic(GREETED, `${now()}\n`);
	const target = discord.status.enabled ? "chat" : "web";
	deliver(msg().firstStart(target), { target });
}

setOrchIdleHandler(() => { queue.redeliverSteered(); laneRelay.flush(); flushQueue("main"); });
// The main conversation is at rest only with nothing queued, open or deferred for it (hub/context.ts restDue).
restGuard.blocked = () => queuedTargets().length > 0 || queue.queued().length > 0 || queue.deferredOpen().length > 0;
setLaneIdleHandler(name => flushQueue(`lane:${name}`));
// Safety net for what the idle hooks miss: items kept over a gateway restart, a lane that went idle without a turn end.
trackTimer("queue sweep", setInterval(() => queuedTargets().forEach(flushQueue), QUEUE_SWEEP_MS));

const isDeskSocket = (ws: ServerWebSocket<unknown>): ws is ServerWebSocket<DeskWsData> => (ws.data as { kind?: string } | undefined)?.kind === "desk";
let netSync: NetworkBackgroundSyncHandle | undefined;
const route = makeRoute({ busyNow, restartGateway, restartGatewayNow, mailDeps, mailReconcile: reconcileMails, onNetworkRelayChanged: () => void netSync?.triggerNow(), onSpacesSync: () => netSync?.triggerDebounced(5_000) });
// Page, script, styles and JSON answers go out gzipped (hub/compress.ts); /api/file keeps its exact bytes and Content-Length.
const server = Bun.serve({
	hostname: HOST,
	port: PORT,
	idleTimeout: 0,
	// Bun's default of 128MB would cut a body under a higher web.upload_max_mb; uploadsFrom refuses by the limit itself.
	maxRequestBodySize: Math.max(128 * 1024 * 1024, UPLOAD_MAX_BYTES * 2 + 65536),
	// A user app's websocket (/apps/<id>/…, hub/app-proxy.ts) is bridged to the app's own server; every other upgrade is refused.
	// The remote desktop's viewers carry data.kind "desk" (hub/remote-desktop.ts); the rest are apps.
	websocket: {
		open: (ws: ServerWebSocket<any>) => (isDeskSocket(ws) ? desk.socket.open(ws) : appProxySocket.open(ws)),
		message: (ws: ServerWebSocket<any>, msg: string | Buffer) => (isDeskSocket(ws) ? desk.socket.message(ws, msg) : appProxySocket.message(ws, msg)),
		drain: (ws: ServerWebSocket<any>) => void (isDeskSocket(ws) && desk.socket.drain(ws)),
		close: (ws: ServerWebSocket<any>) => (isDeskSocket(ws) ? desk.socket.close(ws) : appProxySocket.close(ws)),
	},
	async fetch(req, srv) {
		if (req.url.includes("/api/events") || req.url.includes("/api/pty/stream")) onHangUp(req.signal, () => srv.timeout(req, 1));
		noteLive(req);
		const res = await route(req, srv);
		if (!res) return undefined as unknown as Response;
		return new URL(req.url).pathname === "/api/file" ? res : compressResponse(req, res);
	},
});

// The top update bar's tap (hub/update-now.ts): download and test, then the idle restart; new turns wait for it and go in right after.
setUpdateNow(createUpdateNow({
	dataDir: DATA_DIR,
	apply: () => applyAndSave(),
	restartIdle: () => restartGateway({ by: "owner" }),
	busy: () => busyNow(),
	deliver: deliverNow,
	delivered: (target, ref, steered) => emitDelivery(target, ref, steered ? "steered" : "received"),
	current: diskCommit,
	log,
}));
if (activeHarness().ids.includes("omp") || runtimeFor("lane").caps.doneGate) for (const l of await ensureCodingHarness(DATA_DIR).catch(e => [`coding harness install failed: ${e}`])) log(l);
let replayed = 0;
if (process.env.DOTZ_NO_ORCHESTRATOR !== "1") {
	// OmO updated on disk under the running gateway: restart at the next idle point (hub/runtime/omo-engine-watch.ts, #26).
	if (activeHarness().ids.includes("omo")) startOmoEngineWatch(restartGateway);
	startOrchestrator();
	replayed = replayPending();
	// Messages held for an update go in after the open prompts, in arrival order.
	void Promise.resolve(updateNow()?.boot()).catch((e: unknown) => log(`held messages not delivered: ${e}`));
}
sends.resume();
// Cards from before a restart: a bot-written mail card gives way to the app draft of the same mail that waits under it (older installs), then a
// conversation with no open card shows its next held one (hub/approval-queue.ts). Both passes change nothing the second time.
const startupCards = startupSettled.then(async closed => {
	const replaced = await reconcileMailCards().catch(e => (log(`mail card reconcile failed: ${(e as Error).message}`), 0));
	if (replaced) log(`approval cards: ${replaced} bot mail card(s) replaced by their waiting draft`);
	await Promise.resolve(approvals.releaseAll()).catch((e: unknown) => log(`approval queue release failed: ${(e as Error).message}`));
	return { closed, replaced };
});
// The first machine reading lands before any restored lane asks for room (later ones refresh in the background).
await refreshMachine();
const resumedLanes = restoreLanes();
discord.recordLaneChannels();
for (const name of resumedLanes) void send(`lane:${name}`, "게이트웨이가 재시작돼서 멈췄던 작업을 이어서 하고 있어요.").catch(e => log(`lane resume notice failed: ${e}`));
// A restart that picked work back up says so in worklog (a self-run system event, not a chat answer); a quiet one
// (nothing replayed, no lane resumed) stays in hub.log and the web restart banner, since back-to-back code restarts
// flooded worklog (owner 2026-10-20). Failures to start go to alert elsewhere.
if (restarted) {
	const at = new Date().toLocaleTimeString("ko-KR", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
	if (replayed || resumedLanes.length) void out(discord.status.enabled ? "worklog" : "web", msg().gatewayRestart(replayed, resumedLanes.map(laneTitle)), undefined, { source: "gateway", update_key: "gateway-restart", wk: "system" }).catch(e => log(`restart notice failed: ${e}`));
	else log(`restart at ${at}: nothing interrupted, worklog notice skipped`);
}
// After an update and restart: local changes the updater backed up (dotz-local/<stamp>) and text overrides that no longer fit this version
// each wake the orchestrator once (hub/carryover.ts, hub/texts.ts), so the bot ports them to the custom layer.
function wakeOnce(id: string, text: string, quiet?: true) {
	const channel = discord.status.enabled ? "chat" : "web";
	const event = { ts: now(), kind: "schedule", source: "gateway", channel, id, text };
	emit("inbox", event);
	deliver(inboxText(event), { target: channel, quiet });
}
if (process.env.DOTZ_NO_ORCHESTRATOR !== "1") {
	startWebI18n();
	const lines = textsToReport();
	if (lines.length) wakeOnce("texts-override", msg().textsReport(lines.join("\n")));
	if (takeRestartHeld(DATA_DIR)) wakeOnce("restart-held", msg().restartHeldResume);
	void pendingBackups(defaultExec, join(import.meta.dir, ".."), join(DATA_DIR, "logs"), DATA_DIR)
		// several backups of one update are one wake (the Mac mini got two cards for the same edit, 2026-10-29)
		.then(list => list.length && wakeOnce("self-update-local", list.map(b => msg().carryOver(b.where, b.read, b.stat, b.files)).join("\n\n---\n\n")))
		.catch(e => log(`carry-over check failed: ${e}`));
}
// One Claude account for the orchestrator and its lanes (hub/account-sticky.ts, the owner's rules in hub/account-rules.ts).
// A switch needs no restart: every running OmO process (workers included) asks POST /api/accounts/check at the start of its
// next turn and pins the answer in its own environment. Checked each minute, so a limit or a rule's time window is followed
// without waiting for a turn.
onAccountSwitch(s => {
	forgetAccountUsage(s.to);
	void refreshQuota().catch(e => log(`usage refresh failed: ${(e as Error).message}`));
	const orchOmo = runtimeFor("orchestrator").id === "omo";
	if (orchOmo) {
		holdOrchestratorKeepalive();
		log(`account switch ${s.from ?? "-"} -> ${s.to}: orchestrator ${applyAccountPin()}`);
	}
	if (orchOmo || rolesOn("omo") || [...lanes.values()].some(l => runtimeForLane(l).id === "omo")) wakeAfterAccountSwitch();
});
// The account requests really use changed (a limit, the OmO pin, a rule): one alert saying from which to which and why; the
// owner's own pick in the web stays quiet.
announceUsedChanges();
setUsageSource(usageSnapshot);
void accountTick().catch(e => log(`account check failed: ${(e as Error).message}`));
trackTimer("account tick", setInterval(() => void accountTick().catch(e => log(`account check failed: ${(e as Error).message}`)), 60_000));
onQuota(q => broadcast({ kind: "quota", quota: q }));
trackTimer("quota refresh", setInterval(() => void (subscriberCount() > 0 && refreshQuota().catch(e => log(`usage refresh failed: ${(e as Error).message}`))), QUOTA_REFRESH_MS));
startLaneHygiene();
startWorktreeCleanup();
startDataCleanup();
startEffortLearning({ enabled: () => cfg.orchestrator?.effort_learn !== false, say: (model, effort, evidence) => void out(discord.status.enabled ? "worklog" : "web", msg().effortLearned(model, effort, evidence), undefined, { source: "gateway", wk: "system" }).catch(e => log(`effort notice failed: ${e}`)) });
startRecallIndexing({ busy: busyNow });
startMemoryGuard();
startLaneIdleStop();
convs.startIdleSweep();
setDiskNotify(alert);
startLaneQueue();
startStallSweep((conversation, r) => {
	const text = msg().stallNudge(r.todos ?? 0, r.todos ? r.detail ?? "" : "");
	if (conversation === "main") deliver(text);
	else if (conversation.startsWith("lane:")) sendToLane(conversation.slice(5), text, undefined, true);
	else convs.deliverTo(convs.keyOf(conversation), text, { target: conversation });
});
startOrphanReaper();
startAgentTrees();
startHostSweep();
const scheduleChannel = () => (discord.status.enabled ? "chat" : "web");
startSchedules((s, group, runs) => fireSchedule(s, group, runs, { emit, deliver, inboxText, fallback: scheduleChannel }), process.env.DOTZ_NO_ORCHESTRATOR === "1" ? undefined : namingDeps({ wake: wakeOnce, out, fallback: scheduleChannel }));
startRunWatch(target => {
	const o = (convs.forTarget(target)?.o ?? mainOrch).orch;
	return o.status === "rate-limited" && o.pauseKind === "rate";
}, scheduleChannel);
syncRoutineSchedules();
const stopReflection = startReflection(process.env.DOTZ_NO_ORCHESTRATOR === "1" ? undefined : createOrchestrator, () => orch.sessionFile, text => out("alert", text, undefined, { source: "gateway", nk: "alert" }), text => void steerOrchestrator(text), recipeBlock, alert, text => out("worklog", msg().scheduleCheckLine(text.replace(/\s+/g, " ").slice(0, 300)), undefined, { source: "gateway", wk: "check" }));
netSync = startNetworkBackgroundSync({ dataDir: DATA_DIR, defaultName: NAME, isActive: () => subscriberCount() > 0, activeMaxPollMs: 18_000, getRelayUrl: () => resolveEffectiveNetSettings(DATA_DIR).effectiveRelayUrl, onEnvelope: createRelayEnvelopeHandler({ dataDir: DATA_DIR, broadcast, defaultName: NAME, autoReply: netAutoReply, onSpaceAlert: deliverSpaceAlert, onConvergeAlert: deliverConvergeAlert, convergeModel: spaceModelCall }), onError: err => log(`network sync: ${err}`) });
installNetworkAutoHeal({ dataDir: DATA_DIR, defaultName: NAME, localPort: server.port ?? PORT, webAccessMode: webAccess.mode(), broadcast, log });
startDayNote();
for (const l of telemetryOff()) log(l);
for (const l of installDotzCommand({ dir: DATA_DIR, pkg: join(import.meta.dir, ".."), bun: Bun.which("bun") ?? process.execPath, home: HOME, expose: DATA_DIR === join(HOME, ".dotz"), shell: process.env.SHELL })) log(l);
startHarnessUpdate(...updateHooks(out, alert, restartGateway).harness);
// The hidden doctor (hub/doctor.ts): one night run, at most one morning item: an alert when something is not fixed (a choice block when he must decide),
// a work log entry when dotz fixed everything itself; with doctor_mode "fix" that item is a quiet wake for the assistant instead. The ledger's day-before notices (hub/ledger-tick.ts) start with it and go out as news.
startDoctor(doctorPost(out), log, () => (zeleState() === "on" ? Number(cfg.zele?.brief_hour ?? DEFAULTS.zele_brief_hour) : undefined), { send: (text, project, meta) => out(project ?? (discord.status.enabled ? "chat" : "web"), text, undefined, { source: "gateway", nk: "ledger", news: true, ...(meta?.key ? { ledger_key: meta.key } : {}), ...(meta?.ledger ? { ledger: meta.ledger } : {}) }), waiting: () => draftCardCounts().open + approvals.held().length, stalled: () => stalledBlocked(Date.now()).map(s => ({ key: s.key, project: getSetup(s.key.replace(/^ch:/, ""))?.name, line: s.line, days: s.days })) }, f => cardCovers(allNotices(), Date.now(), { watch: watchLabel, harness: harnessLabel })(f), process.env.DOTZ_NO_ORCHESTRATOR === "1" ? undefined : createDoctorFix({ make: createOrchestrator, post: text => out(scheduleChannel(), text, undefined, { auto: true, session: "main" }), quietNote: text => out("worklog", msg().scheduleCheckLine(text.replace(/\s+/g, " ").slice(0, 300)), undefined, { source: "gateway", wk: "check" }), onAlert: alert, log }));
// Settings → 업데이트: the daily check announces a new dotz version (push + a toast on open pages + one bell item); with self_update.auto_apply
// on it applies it instead (worklog on success, alert with a choice block otherwise) and restarts through the idle restart gate.
onUpdateResolved(updateResolved);
// 이어서 할 일 (hub/followup.ts): one orchestrator turn with the rule and the item ids after an approved reply was posted or sent.
setFollowupWake(text => {
	const channel = discord.status.enabled ? "chat" : "web";
	const event = { ts: now(), kind: "schedule", source: "followup", channel, id: "followup", text };
	emit("inbox", event);
	deliver(inboxText(event), { target: channel });
});
void startSelfUpdate(text => {
	updateAvailable(text);
	broadcast({ ts: now(), kind: "update_available", source: "gateway", text });
}, undefined, updateHooks(out, alert, restartGateway).self).catch(e => log(`self-update start failed: ${e}`));
// An update applied before this start: marked healthy after a quiet settle (ends the rollback watchdog), or the watchdog's rollback told once.
updateBoot({ alert });
// One-time setup steps the new code needs (hub/migrations.ts) run here, once per install: no command is left for the owner's bot after an update.
// The card audit waits for the start's own card passes and counts their work; it adds nothing to the start, and with no orchestrator it stays for a later start.
const cards: CardAudit = {
	known: () => draftCardCounts().all + approvals.held().length,
	closeSent: async () => (await startupCards).closed + (await settleHandledDrafts()),
	refresh: async () => refreshStoredDrafts() + (await startupCards).replaced,
	open: () => draftCardCounts().open,
	turn: c => wakeOnce(CARD_AUDIT_ID, msg().cardAudit(c.closed, c.refreshed, c.open)),
};
bootFallback();
// A state file that did not parse at load (hub/config.ts readJsonOrQuarantine) was set aside; tell the owner what the gateway started from.
for (const r of takeRecoveries()) void out(discord.status.enabled ? "worklog" : "web", msg().fileRecovered(basename(r.file), r.restored), undefined, { source: "gateway", wk: "system" }).catch(e => log(`recovery notice failed: ${e}`));
void runMigrations({ ...(process.env.DOTZ_NO_ORCHESTRATOR === "1" ? {} : { cards, comments: legacyComments(), wake: wakeOnce }), dataDir: DATA_DIR, ask: alert, notify: text => void out(discord.status.enabled ? "worklog" : "web", text, undefined, { source: "gateway", wk: "system" }).catch(e => log(`migration notice failed: ${e}`)) }).catch(e => log(`migrations failed: ${e}`));
setWatchSummarizer(createWatchSummarizer());
nameWatches();
// A monitor's own 디스코드에도 보내기 (hub/watch-settings.ts), or for an app's watch the app's (hub/app-settings.ts appDiscordField; a mail instance's
// switch is about its mail threads, not its watches), decides its report posts while Discord is connected; unset, the 새 소식 class switch does.
const watchRoute = (w: Watch) => {
	if (!discord.status.enabled) return {};
	const app = watchOwner(appEntries(DATA_DIR), w);
	const own = app ? (app.split("-")[0] === "mail" ? undefined : readAppsFile(DATA_DIR)[app]?.discord) : w.discord;
	return typeof own === "boolean" ? { discord_route: own } : {};
};
startWatches((w, reason, output, prev, info, down) => {
	const refreshedSpaces = notifySpacesForWatch(DATA_DIR, w.name, broadcast); if (!isWatchIssue(reason) && output.trim()) broadcastWatchSpaceAlerts(DATA_DIR, refreshedSpaces, w.name, output.trim(), log);
	if (w.to === "orchestrator") {
		const event = watchWakeEvent(w, reason, output, prev);
		const quiet = wakeOnly(w, reason, orchestratorAvailable());
		if (!quiet) emit("inbox", event);
		const wake = inboxText(quiet ? { ...event, wakeOnly: true } : event);
		const target = wakeTarget(w);
		if (!w.channels?.length) return deliver(wake, target ? { target } : undefined);
		const [first, ...others] = w.channels;
		endStanding(first, "once");
		if (!quiet) for (const c of others) void out(`ch:${c}`, (isWatchIssue(reason) ? watchIssueLine(event.label, reason, info, output) : watchLine(event.label, reason, output, { note: `(처리는 #${discord.channels.work[first] ?? first}에서)`, prev, down })).slice(0, 1900), undefined, { source: "gateway", nk: "watch", news: true, ...watchRoute(w) }).catch(() => undefined);
		return deliver(wake, { target: target ?? `ch:${first}` });
	}
	// A failing, stopped or unapproved check is an issue: it goes to alert with a choice block, whatever `to` the watch has.
	const issue = isWatchIssue(reason), label = watchLabel(w.name);
	if (!issue && w.to === "alert" && watchNoticeKind(output) !== "alert" && refreshedSpaces.length && output.trim()) { for (const a of buildWatchSpaceAlerts(DATA_DIR, refreshedSpaces, w.name, watchLine(label, reason, output, { prev, down }).slice(0, 1900), NAME)) deliverSpaceAlert(a); return; }
	void (issue ? out(...watchIssuePost(w, label, reason, info, output)) : out(w.to, watchLine(label, reason, output, { prev, down }).slice(0, 1900), undefined, { source: "gateway", nk: watchNoticeKind(output), news: true, ...watchRoute(w) })).catch(e => log(`watch ${w.name} send failed: ${e}`));
});
// A watch whose check script broke (hub/watch.ts): the fix turn goes quietly to the watch's conversation (or main), and a fix that held is one worklog line.
setHealHandler((w, turn) => { const target = wakeTarget(w); deliver(turn, target ? { target } : undefined); });
setHealedHandler((w, note) => void out(discord.status.enabled ? "worklog" : "web", `스스로 고쳤어요: ${watchLabel(w.name)}${note ? `: ${note}` : ""}`, undefined, { source: "gateway", wk: "system" }).catch(e => log(`watch ${w.name} heal notice failed: ${e}`)));
trackTimer("standing lapse", setInterval(() => lapseStandings(s => void out(`ch:${s.channel}`, `이 채널의 자동 처리 기한이 끝났어요: ${s.standing}\n모니터링은 계속 돌아요. 앞으로 깨어나면 먼저 여쭤볼게요.`, undefined, { source: "gateway", nk: "watch", news: true }).catch(e => log(`standing notice failed: ${e}`))), 60_000));
syncFeatureWatches();
startKakaoLive();
startPlugins({
	dataDir: DATA_DIR,
	log,
	postTo: discord.postTo,
	ack: discord.ack,
	ensureWatch: spec => {
		if (allWatches().find(w => w.name === spec.name)?.command !== String(spec.command ?? "").trim()) addWatch(spec, existsSync(paths.rules) ? readFileSync(paths.rules, "utf8") : "");
	},
	approveWatch: name => void approveWatch(name),
});
writeAtomic(paths.pid, String(process.pid));
log(`hub listening on 127.0.0.1:${server.port} as ${NAME} (discord ${discord.status.enabled ? "on" : discord.dryRunReason ? `off, dry run: ${discord.dryRunReason}; DOTZ_ALLOW_LIVE=1 connects` : "off"})`);
setTimeout(() => { prewarmAgyPool(); void availableModels().catch(e => log(`model pre-warm failed: ${(e as Error).message}`)); }, 2_000).unref?.();
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { log(`hub ${sig}`); void shutdown(); });

// Fixed order, one overall 10 s deadline (see shutdown.ts), longer by one output-language timeout while a reply is still in its
// rewrite. Messages still coalescing go into the ledger before exit, so the next start replays them; the orchestrator's session file is saved as it runs, stop() only keeps it from respawning.
function shutdown(): Promise<never> {
	return runShutdown([
		{ name: "block new input", run: () => (server.stop(), discord.stopIntake()) },
		{
			name: "save state",
			run: () => {
				for (const target of [...bursts.keys()]) flush(target);
				stopLaneResumeSweep();
				shutdownCrossWorkers();
				shutdownLanes();
				for (const c of convs.conversations()) c.o.stop();
				stopOrchestrator();
			},
		},
		// A reply still in its rewrite is waited for, then lands with the original text in the outbox or the unsent ledger.
		{ name: "remote desktop", run: () => desk.stop() },
		{ name: "pending replies", run: async () => void (await replies.flush(outlangTimeoutMs() + 1000)) },
		{ name: "active sends", run: async () => void (await Promise.race([sender.idle(), Bun.sleep(15_000)])) },
		{ name: "discord connection", run: () => discord.disconnect() },
		{ name: "watch and schedule timers", run: () => (stopWatches(), stopSchedules(), stopKakaoLive(), stopReflection(), netSync?.stop(), clearTrackedTimers()) },
		{ name: "cloudflare tunnel", run: async () => { await webAccess.stop(); await stopQuickTunnel(); stopRelayLogin(); } },
		{ name: "notices", run: () => (flushNotices(), flushPending()) },
	], 10_000 + (replies.size() ? outlangTimeoutMs() + 2000 : 0) + (sender.results().some(r => r.state === "queued" || r.state === "sending") ? 15_000 : 0));
}

// Restart the gateway the way the earlier secretary's herdr-restart does: wait until the orchestrator and every lane are idle, task
// workers included, then exit; launchd (KeepAlive) starts the new code. Called during an orchestrator turn, it waits for
// that turn to end, so the answer goes out first. restart.ts: a busy lane is never killed, requests are coalesced.
const DEFER_GRACE_MS = 5 * 60_000;
function busyNow(): string[] {
	// The orchestrator's background task workers die with its process. OmO sends no worker frames, so they are counted from its
	// task store (hub/bgwork.ts), for the orchestrator and every lane; a request deferred to one ([later]) also holds the restart.
	// With no worker running, a deferred request holds the restart only for the few minutes its worker needs to show up in the task store:
	// an older one whose answer went elsewhere held every restart for an hour (2026-10-26, updates received but never applied), and a
	// restart replays the open prompts anyway.
	const justDeferred = (q: { deferredOpen(): { at: number }[] }): boolean => q.deferredOpen().some(d => Date.now() - d.at <= DEFER_GRACE_MS);
	const orchestrator = sessionBusyLines("orchestrator", { turn: orchBusy() ?? "", bgRunning: bgWork.running(), subagents: mainOrch.ompWorkers(), live: liveWorkers(), deferred: justDeferred(queue) });
	// Each conversation session holds a restart the way main does: its turn or compaction, its workers, a request it just deferred.
	const sessions = convs.conversations().flatMap(c => sessionBusyLines(`conversation session ${c.key}`, { turn: orchBusy(c.o.orch) ? `conversation session ${c.key}` : "", bgRunning: c.bg.running(), subagents: c.o.ompWorkers(), live: c.o.liveWorkers(), deferred: justDeferred(c.queue) }));
	return [
		...orchestrator,
		...sessions,
		...sender.results().filter(r => r.state === "undo" || r.state === "queued" || r.state === "sending").map(r => `send ${r.ref}`), replies.size() ? "reply" : "", ...stopWorkBusy(), ...activeEphemeralKeys(),
		...runningCrossWorkers().map(w => `cross-worker ${w.id}`),
		...[...lanes.values()].flatMap(l => laneBusyLines(l.name, laneBusy(l), laneWorkers(l))),
	].filter(Boolean);
}
// An open owner request with nothing running that could answer it: one bounded wake, no model call otherwise (hub/waitcheck.ts).
const WAIT_CHECK_MS = 20_000;
const waitCheck = createWaitCheck({
	restarting: () => restartGate.waiting(),
	log,
	sessions: () => convs.all().map(c => ({
		key: c.key,
		open: c.queue.openRequests,
		drop: c.queue.dropOpen,
		busy: () => Boolean(orchBusy(c.o.orch)) || c.o.orch.status === "rate-limited",
		down: () => c.o.orch.error !== undefined && !c.o.orch.error.probed,
		workers: () => Math.max(c.bg.running(), c.o.liveWorkers()) + runningCrossWorkers().filter(w => (c.key === MAIN ? w.source === "orchestrator" || w.source === "main" : w.source === c.key || w.source === `conv:${c.key}` || w.source === c.primary)).length,
		armed: since => allWatches().some(w => w.once && w.to === "orchestrator" && !w.paused && Date.parse(w.created) >= since),
		lastTurnEndAt: () => c.o.lastTurnEndAt(),
		wake: (open, last) => void convs.deliverTo(c.key, msg().openRequests(open.map(r => ({ ...r, asked: r.replyTo ? ownerMessage(r.replyTo)?.text : undefined })), last), wakeReply(open[0]!)),
	})),
});
trackTimer("wait check", setInterval(waitCheck.tick, WAIT_CHECK_MS));
for (const e of recentEvents(300)) workRows.seen(e);
onEmit(workRows.seen);
trackTimer("work rows sweep", setInterval(() => void (subscriberCount() > 0 && workRows.sweep()), WORK_SWEEP_MS));
const sweepWaitlist = waitlistSweep(stateWaitlist, items => broadcast({ kind: "waitlist", items }));
trackTimer("waitlist sweep", setInterval(() => void (subscriberCount() > 0 && sweepWaitlist()), WORK_SWEEP_MS));
// A previous process's wait is over: this one starts work again.
markRestartPending(DATA_DIR, false);
const restartGate = createRestartGate({
	busy: busyNow,
	collecting: () => bursts.size > 0,
	startedAt: Date.now(),
	minGapMs: Number(process.env.DOTZ_RESTART_MIN_GAP_MS ?? 5 * 60_000),
	noticeAfterMs: RESTART_NOTICE_MS,
	notice: text => void out(discord.status.enabled ? "worklog" : "web", text, undefined, { source: "gateway", wk: "system" }).catch(e => log(`restart wait notice failed: ${e}`)),
	hold: () => markRestartPending(DATA_DIR, true),
	capAfterMs: restartCapMs(),
	cap: (busy, min) => alert(restartCapText(busy, min, (kind, key) => (kind === "lane" ? laneTitle(key) : convs.get(key)?.meta.name?.trim() || channelTitle(convs.get(key)?.primary ?? key)))),
	log,
	headChanged: promptHeadChanged(modeContract),
	codeChanged: gatewayCodeChanged([import.meta.dir, join(import.meta.dir, "..", "features")]),
	contextTokens: () => orch.ctx.tokens,
	headFile: join(DATA_DIR, "restart-head"),
	exit: () => { updateNow()?.restarting(); void shutdown(); },
});
// After the gate exists: the first pass runs now, and a resume waits out a restart in progress.
const sessionResume = createSessionResume({
	file: join(DATA_DIR, "session-resume.json"),
	log,
	sessions: () =>
		convs.resumeSessions(
			c => allNotices().some(n => n.kind === "decision" && n.decision?.state === "open" && (n.decision.to === c.primary || (c.key === MAIN && (n.decision.to === "main" || n.decision.to.startsWith("auth:"))))),
			(target, text) => void out(target, text, undefined, { source: "gateway", nk: "gateway-note" }).catch(e => log(`session resume notice to ${target} failed: ${e}`)),
		),
});
startLaneResumeSweep({ budget: name => { const l = lanes.get(name); return budgetProblem(name, estimateOf(undefined, ""), false, l?.model, l ? runtimeForLane(l).id : undefined); }, restarting: () => restartGate.waiting(), sessions: sessionResume.tick });
function restartGateway(o: { auto?: boolean; by?: RestartBy } = {}): string { return restartGate.request(o); }
// The owner chose '지금 재시작' in settings → 업데이트: running turns are cut (unanswered prompts replay on the next start).
// The short delay lets the HTTP answer reach the page first.
function restartGatewayNow(): string {
	log(`gateway restart now (owner, settings → 업데이트; busy: ${busyNow().join(", ") || "none"})`);
	setTimeout(() => void shutdown(), 500);
	return "gateway restarting now";
}
setGatewayRestart(restartGateway);
