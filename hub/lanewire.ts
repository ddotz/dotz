// Lane report, progress and notice handlers: how a session's text reaches the orchestrator, the web chat and Discord. Split out of main.ts.
import { join } from "node:path";
import { BoundedMap } from "./bounded.ts";
import { log, now, paths } from "./config.ts";
import * as discord from "./discord.ts";
import { msg } from "./i18n.ts";
import { AGENT_AUTHOR } from "./agent-author.ts";
import { emit, emitDelivery, eventTarget, isPeerMessage, onBroadcast, onEmit, type HubEvent } from "./events.ts";
import { escalations } from "./escalate.ts";
import { lanes, sendToLane, setNoticeHandler as setLaneNoticeHandler, setOpenCardCheck, setOwnerNoteHandlers, setProgressHandler, setReportHandler, setVerifiedHandler } from "./lanes.ts";
import { allNotices, decisionsOf, laneHasOpenCard, laneVerified, onDecisionClosed, onDraftRepost, ownerOnlyCard, readNoticesByOwner, resolveNotices } from "./notices.ts";
import { laneEndedWithoutReport } from "./notices-judging.ts";
import type { OwnerSaid } from "./notices-types.ts";
import { orch, steer as steerOrchestrator } from "./orchestrator.ts";
import { convs } from "./convsessions.ts";
import { ASK_ITEM, createLaneRelay, ownerAlone } from "./lanerelay.ts";
import { canDirectRelay, directRelay } from "./direct-relay.ts";
import { workersOf } from "./lanevis.ts";
import { inOrder, localize, localizeOrSkip, noteHandoffLeak } from "./outlang.ts";
import { parkedTone, parseTone, resolvesOf, splitTone, stripHandoff } from "./tone.ts";
import { send, deliver, onConvIdle, out, queue } from "./outbound.ts";
import { MAIN, primaryTarget } from "./session-key.ts";
import { dropForLine, forLines, waitsOnMain } from "./forline.ts";
import { recordHanded } from "./handed.ts";
import { type Lane, persist, setMainWroteHandler } from "./lanestate.ts";
import { askedMainThisTurn, clearAsk, REPORT_DEBOUNCE_MS } from "./lanereport.ts";
import { useKeptHooks } from "./agent-tree.ts";
import { clipKeepingAsk, normalizeAsk, plainBareAsk } from "./ask-normalize.ts";
import { withDoneLive } from "./done-live-wire.ts";
import { attachDraftPreviews } from "./draft-preview.ts";
import { activeFleetLaunch } from "./fleet-launch.ts";
import { errorKo } from "./notice.ts";
import { route } from "./notify-route.ts";

// A gateway-written [lane error] line carries the provider's or harness's own words ("Provider stream start timed out after 300000ms (raise
// streamStartTimeoutMs ...)", 2026-11-11): the owner reads them in plain words. The orchestrator and report.md keep the raw report.
const LANE_ERROR = /^(\[lane error\][ \t]*)(\S.*)$/gm;
const ownerErrors = (text: string): string => (text.includes("[lane error]") ? text.replace(LANE_ERROR, (_m, head: string, err: string) => head + errorKo(err)) : text);

// A gateway note or a report for a session: main, a conversation session, or a lane (a stronger-model step reports to the lane that
// asked for it, hub/escalate.ts; sendToLane steers it into a running turn). A lane that cannot take it any more passes it to main.
export function deliverToSession(key: string, text: string): void {
	if (!key.startsWith("lane:")) return void (key === MAIN ? deliver(text) : convs.deliverTo(key, text, { target: primaryTarget(key) }));
	try {
		sendToLane(key.slice(5), text, undefined, true);
	} catch (e) {
		log(`${key} could not take a report (${(e as Error).message}); it goes to main`);
		deliver(text);
	}
}

// Steers a lane's report into the running turn of its session (`steerOf` finds that session's steer); false leaves the report to the
// relay, which holds it for the session's idle point (hub/lanerelay.ts flush). Main's turn takes only an [ask]: it multiplexes every
// conversation, and any report steered into it made it drop the work it was doing (39 such steers 2026-11-06..13; 2026-11-07T06:49Z),
// but a question waits on main, so it goes in at once (owner 2026-11-13). The tone is read from the relay item's
// `status=` line (hub/lanerelay.ts relayItem).
export const reportSteer =
	(steerOf: (key: string) => ((note: string) => boolean) | undefined) =>
	(text: string, key: string): boolean =>
		(key !== MAIN || ASK_ITEM.test(text)) && (steerOf(key)?.(msg().laneReportSteer(text)) ?? false);

// A lane started from a conversation session (or from a lane) reports to that session (its key is the lane's `from`); the rest report to main.
export const laneRelay = createLaneRelay({
	busy: key => !key.startsWith("lane:") && (key === MAIN ? orch : convs.get(key)?.o.orch)?.status === "working",
	deliver: (text, key) => deliverToSession(key, text),
	lead: n => msg().inboxLaneReports(n),
	steer: reportSteer(key => (key === MAIN ? steerOrchestrator : convs.get(key)?.o.steer)),
});

// A [wait] on main from a lane main started is main's handed work from that lane, the queue entry its dotz_main request makes
// (hub/routes-send.ts): main's answer goes back to the lane (hub/prompts.ts handBack). Relayed as a plain report, the answer went to
// main's own channel and the lane heard nothing until the owner pushed (review-a G9). Not in the turn that answers main's own answer
// (one round, as dotz_main refuses it); the same wait again is dropped, as the relay drops a repeat. Undefined: not such a wait.
const handedWaits = new BoundedMap<string, string>(256, { lru: true });
export function handWaitToMain(lane: Pick<Lane, "name" | "from">, text: string, answeringMain: boolean): "relayed" | "duplicate" | undefined {
	if (answeringMain || (lane.from ?? MAIN) !== MAIN || parseTone(text).tone !== "wait" || !waitsOnMain(text)) return void handedWaits.delete(lane.name);
	const key = text.replace(/\s+/g, " ").trim();
	if (handedWaits.get(lane.name) === key) return "duplicate";
	handedWaits.set(lane.name, key);
	const from = `lane:${lane.name}`;
	recordHanded({ to: primaryTarget(MAIN), from, text });
	queue.deliver(`[${from}] ${text}`, { target: from, from });
	return "relayed";
}

// Why this orchestrator post may not go out, when it would ask a session's open question a second time. A session's [ask] is already in 답변 필요 and the owner's answer
// there reaches the session, so the turn that heard it makes no card of its own, in any words (2026-11-05 publish-voice: two cards 9 s apart; the same
// on 2026-11-04 for web-onboarding, cloudflare-webapp and code-health, each a dotz_send). The card is what the post would make, read as the notices read
// it; a send approval is its own card. Nothing is read unless this turn heard a question.
export function repostRefusal(target: string, text: string): string | undefined {
	const open = laneRelay.asked().filter(name => laneHasOpenCard(name) || lanes.get(name)?.pendingAsk);
	if (!open.length) return undefined;
	const cards = decisionsOf({ ts: now(), kind: "out", source: "orchestrator", target, text: normalizeAsk(stripHandoff(text)) });
	if (!cards.some(c => !c.draft)) return undefined;
	log(`orchestrator post to ${target} refused: it repeats the open question of ${open.join(", ")}`);
	return msg().laneAskWaiting(open.join(", "));
}

export function directResultRead(laneName: string): string[] {
	const key = `lane:${laneName}`;
	const ids = allNotices().filter(n => n.kind === "result" && !n.read && n.key === key).map(n => n.id);
	if (ids.length) readNoticesByOwner({ ids });
	return ids;
}

export function formatDirectMain(label: string, local: string): string {
	const { head, rest } = splitTone(local);
	const body = rest.startsWith(`**${label}**`) ? rest : `**${label}**\n${rest}`;
	return head ? `${head}${body}` : body;
}

export function relayedResultsRead(e: HubEvent, taken: (key: string) => string[] = laneRelay.takeHeardResults): string[] {
	if (e.kind !== "out" || e.source !== "orchestrator" || e.update_key || e.reply_to || e.direct_lane) return [];
	const key = typeof e.session === "string" && e.session ? e.session : MAIN;
	if ((eventTarget(e) ?? MAIN) !== key) return [];
	const lanes = taken(key).map(lane => `lane:${lane}`);
	const ids = allNotices().filter(n => n.kind === "result" && !n.read && lanes.includes(n.key ?? "")).map(n => n.id);
	if (ids.length) readNoticesByOwner({ ids });
	return ids;
}

const laneSaid = new BoundedMap<string, OwnerSaid>(256, { lru: true });
let laneGlobalHooks = false;
function settleLaneResolves(channel: string, raw: string, said?: OwnerSaid): void {
	for (const words of resolvesOf(raw)) {
		const r = resolveNotices(words === "*" ? { all: true } : { match: words }, conv => conv === channel, ownerOnlyCard, said);
		if (!r.resolved) log(`resolves line of ${channel} matched no open question: ${words.slice(0, 80)}`);
	}
}

export function installLaneHandlers(): void {
	if (!laneGlobalHooks) {
		laneGlobalHooks = true;
		onEmit(e => {
			void relayedResultsRead(e);
			if (e.kind === "lane_message" && !isPeerMessage(e) && e.author !== AGENT_AUTHOR && typeof e.lane === "string" && e.lane && typeof e.ts === "string") {
				laneSaid.set(`lane:${e.lane}`, { ts: e.ts, text: String(e.text ?? "") });
			}
		});
		onConvIdle(key => void laneRelay.flush(key));
		onDraftRepost((n, note) => deliverToSession(n.by?.startsWith("lane:") ? n.by : convs.keyOf(n.decision!.to), note));
		onDecisionClosed(to => {
			if (!to.startsWith("lane:")) return;
			const name = to.slice(5);
			const lane = lanes.get(name);
			if (!lane?.pendingAsk || laneHasOpenCard(name)) return;
			clearAsk(lane);
			persist(lane);
		});
		onBroadcast(e => {
			if (e.kind !== "lanes" || typeof e.lane !== "string" || !e.lane) return;
			const name = e.lane;
			if (e.status === "exited" || e.status === "rate-limited") return void laneEndedWithoutReport(name);
			if (e.status !== "idle") return;
			const lane = lanes.get(name);
			if (!lane || !lane.unreported || lane.silent || !lane.lastText) return void laneEndedWithoutReport(name);
			const idleAt = now();
			setTimeout(() => {
				const cur = lanes.get(name);
				if (!cur || (cur.status !== "working" && cur.status !== "starting" && !cur.timer && !cur.unreported)) laneEndedWithoutReport(name, idleAt);
			}, REPORT_DEBOUNCE_MS + 50);
		});
	}
	setMainWroteHandler(name => {
		handedWaits.delete(name);
		laneRelay.forget(name);
	});
	setVerifiedHandler((name, text) => laneVerified(name, text));
	setOpenCardCheck(laneHasOpenCard);
	setReportHandler((lane, raw, answering, pause) => {
		const channel = `lane:${lane.name}`;
		settleLaneResolves(channel, raw, laneSaid.get(channel));
		noteHandoffLeak(channel, raw);
		const answeringMain = lane.handedBack === true;
		lane.handedBack = undefined;
		const text = stripHandoff(raw);
		activeFleetLaunch()?.report(lane, text);
		// A bare [wait] in the turn that already asked main with dotz_main is that request's wait: main has it once already.
		const askedAlready = parseTone(text).tone === "wait" && !forLines(text) && askedMainThisTurn(lane);
		const handed = askedAlready ? undefined : handWaitToMain(lane, text, answeringMain);
		if (handed === "relayed") log(`lane ${lane.name} [wait] on main handed to main as its request; the answer goes back to the lane`);
		const ownerOnly = ownerAlone(lane, pause === true, workersOf(`lane:${lane.name}`).length);
		const reportFile = join(paths.lanes, lane.name, "report.md");
		const direct = !askedAlready && !handed && canDirectRelay({ relay: lane.relay, from: lane.from, ownerOnly, raw, text, claimState: lane.claim?.state, claimProblems: lane.claim?.problems });
		const how = askedAlready ? "disk" : handed ?? laneRelay.report(lane.name, raw, reportFile, ownerOnly, lane.from, direct);
		if (how === "relayed" || how === "held" || how === "steered" || how === "direct") lane.orchAsked = false;
		const tone = parseTone(text).tone;
		if (escalations()?.reported(lane.name, tone)) log(`lane ${lane.name} ended: its stronger-model step reported back`);
		if (how === "direct") log(`lane ${lane.name} ${tone ?? "report"} posted directly to main chat (0 LLM tokens)`);
		else if (how === "steered") log(`lane ${lane.name} report steered into the orchestrator's turn`);
		else if (how === "relayed") log(`lane ${lane.name} report relayed to the orchestrator`);
		else if (how === "held") log(`lane ${lane.name} report held for the orchestrator's next idle point`);
		else log(`lane ${lane.name} report ${how === "disk" ? "kept on disk (routine progress)" : how === "owner" ? "kept on disk (answer to the owner in the lane channel)" : "dropped (same as the last one)"}`);
		// A [run] or [wait] report is progress: it edits the lane's one progress message (on the web the newest one takes the older one's place, chatPush). Results, questions and failures are real messages.
		// A [run] text that is the answer to an owner message is that answer, not progress to edit away.
		const running = parkedTone(tone) && !answering;
		// The owner-visible part is localized once, before it is recorded: the web chat, the bell, push and Discord all show that
		// text (the web showed a lane's English report while only Discord got the rewrite). The orchestrator and report.md keep
		// the raw report, and the "For <bot>:" line stays as written (notices.ts reads it).
		const shownText = ownerErrors(text);
		const body = dropForLine(shownText);
		if (how === "direct" && (tone === "done" || tone === "fail" || tone === "ask")) {
			directRelay.record({ lane: lane.name, title: lane.title ?? lane.name, tone, text: body, file: reportFile });
		}
		const directPost = how === "direct" && (tone === "done" || tone === "fail");
		void inOrder(channel, async () => {
			const local = attachDraftPreviews(await localize(body, channel, "lane"));
			const kept = local === body ? shownText : [local, forLines(text)].filter(Boolean).join("\n\n");
			// `answering`: the report answers an owner message (the bell and push treat it as the session's answer, hub/notices.ts, hub/push.ts).
			// An ask's event carries the ask's own time: the docked card (pendingAsk) and the decision notice (this event) must name one message, or an answer on one leaves the other open (pilot-stage1 2026-11-05: tapped twice, 2 ms apart).
			const ts = lane.pendingAsk?.text === text ? lane.pendingAsk.at : now();
			emit("inbox", { ts, kind: "lane_report", source: channel, lane: lane.name, text: kept, ...(answering ? { answering: true } : {}), ...(directPost ? { direct_posted: true } : {}) });
			let directText: string | undefined;
			if (directPost) {
				directText = formatDirectMain(lane.title ?? lane.name, local);
				emit("outbox", { ts: now(), kind: "out", source: "orchestrator", target: "web", session: MAIN, direct_lane: lane.name, text: directText });
				directResultRead(lane.name);
			}
			return { shown: clipKeepingAsk(local, 1800), directText };
		})
			.then(async ({ shown, directText }) => {
				if (directText && discord.channels.chat && route({ target: "web", text: directText, extra: { source: "orchestrator", session: MAIN } }).messengers.discord) await send("chat", clipKeepingAsk(directText, 1800));
				if (running) return void (await discord.progress(channel, "progress", shown));
				if ((await send(channel, shown)).delivered) await discord.clearProgress(channel);
			})
			.catch(e => log(`lane report send failed: ${e}`));
	});

	// A session's short answer to an owner message, said before a tool call mid-turn (the footer asks for it): a real message in the
	// session's chat and Discord channel at once, with the progress line it replaces cleared; the owner's messages become "answered".
	setOwnerNoteHandlers({
		note: (lane, raw, refs) => {
			const channel = `lane:${lane}`;
			settleLaneResolves(channel, raw, laneSaid.get(channel));
			noteHandoffLeak(channel, raw);
			void inOrder(channel, async () => {
				const shown = await localize(clipKeepingAsk(dropForLine(plainBareAsk(normalizeAsk(stripHandoff(raw)))), 900), channel, "lane");
				emit("outbox", { ts: now(), kind: "out", source: channel, target: channel, text: shown, answers: refs });
				return shown;
			})
				.then(shown => send(channel, shown))
				.then(r => (r.delivered ? discord.clearProgress(channel) : undefined))
				.catch(e => log(`lane answer note failed: ${e}`));
		},
		answered: (lane, refs) => refs.forEach(ref => emitDelivery(`lane:${lane}`, ref, "answered")),
		refused: (lane, refs) => {
			laneEndedWithoutReport(lane);
			refs.forEach(ref => emitDelivery(`lane:${lane}`, ref, "failed", "세션이 이 메시지를 따르지 않았어요. 다시 보내 주세요"));
		},
		lost: (lane, refs) => {
			laneEndedWithoutReport(lane);
			refs.forEach(ref => emitDelivery(`lane:${lane}`, ref, "failed", "세션이 끝났어요"));
		},
	});

	// Mid-turn lane text: an [ask], [fail] or [done] line is something the owner must see and keep, so it is a real message;
	// anything else edits the lane channel's one progress message.
	setProgressHandler((lane, raw) => {
		const text = ownerErrors(withDoneLive(plainBareAsk(normalizeAsk(stripHandoff(raw)))));
		const channel = `lane:${lane.name}`;
		const tone = parseTone(text).tone;
		const real = tone === "ask" || tone === "fail" || tone === "done";
		void inOrder(channel, async () => {
			const clipped = clipKeepingAsk(dropForLine(text), real ? 1800 : 900);
			const local = real ? await localize(clipped, channel, "lane") : await localizeOrSkip(clipped, channel, "lane");
			if (local === undefined) return undefined;
			const shown = real || parkedTone(tone) ? local : `[run] ${local}`;
			emit("outbox", { ts: now(), kind: "out", source: channel, target: channel, text: shown, ...(real ? {} : { update_key: "progress" }) });
			return shown;
		})
			.then(shown => (shown === undefined ? undefined : real ? send(channel, shown) : discord.progress(channel, "progress", shown)))
			.catch(e => log(`lane progress send failed: ${e}`));
	});

	// A model fallback of a lane (and its task workers) is one plain line in the lane's channel, the orchestrator's task workers' one in worklog (the orchestrator's own goes to the alert channel). None wakes the orchestrator.
	convs.everyInstance(c => c.o.setNoticeHandler(text => void out(discord.status.enabled ? "worklog" : "web", text, undefined, { source: "gateway" }).catch(e => log(`model fallback notice failed: ${e}`))));
	// A line the owner must act on (`owner`) is a warning that pushes; any other is the gateway's bookkeeping, unread in the bell without a push (hub/push.ts noticePush).
	const laneLine = (channel: string, text: string, owner = false): void => {
		void inOrder(channel, async () => {
			const shown = await localize(text, channel, "lane");
			emit("outbox", { ts: now(), kind: "out", source: channel, target: channel, text: shown, ...(owner ? { nk: "alert" } : {}) });
			return shown;
		})
			.then(shown => send(channel, shown))
			.catch(e => log(`lane model fallback notice failed: ${e}`));
	};
	setLaneNoticeHandler((lane, text, owner) => laneLine(`lane:${lane.name}`, text, owner));
	// A kept process (hub/agent-tree.ts) that ends is one plain line in its session's channel; a stopped or deleted session ends them.
	useKeptHooks({
		say: (owner, text) => {
			if (owner.startsWith("lane:")) return laneLine(owner, text);
			const target = convs.get(owner)?.primary ?? (discord.status.enabled ? "worklog" : "web");
			void out(target, text, undefined, { source: "gateway" }).catch(e => log(`kept process notice failed: ${e}`));
		},
		ended: owner => {
			if (owner.startsWith("lane:")) {
				const lane = lanes.get(owner.slice(5));
				return !lane || (lane.ownerStopped === true && !lane.proc);
			}
			const c = convs.get(owner);
			return !c || (c.o.orch.stoppedBy === "owner" && c.o.orchestratorPid() === undefined);
		},
	});
}
