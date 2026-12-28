// HTTP routes that send: /api/message (with its client-id retry memory), /api/queue, /api/fallback-spend, /api/conv-sessions and /api/send.
// Split out of routes.ts, called there at the same place of the chain; the function answers undefined for every path that is not its own.
import { DATA_DIR, log } from "./config.ts";
import { secretIn } from "./secret-scan.ts";
import { msg } from "./i18n.ts";
import { keyFileOk, spendOnKey } from "./fallback.ts";
import { parseCommand } from "./control.ts";
import * as discord from "./discord.ts";
import { fieldsOf } from "./app-settings.ts";
import { watchOfSubject } from "./watch-settings.ts";
import { historyEvents } from "./events.ts";
import { projectTarget } from "./projectchat.ts";
import { mailByKey } from "./mail.ts";
import { attachmentLines, FileError, ownerFiles } from "./files.ts";
import { ownerElements, pickedLines } from "./picked.ts";
import { ownerRefs, refLines } from "./mentions.ts";
import { getSpace } from "./spaces.ts";
import { lanes } from "./lanes.ts";
import { orch } from "./orchestrator.ts";
import { enqueue, queueItems, restore, take } from "./queue.ts";
import { resolveNotices } from "./notices.ts";
import { ownerOnlyCard } from "./approval-wire.ts";
import { AGENT_AUTHOR } from "./agent-author.ts";
import { agentCall, callerLogin } from "./entry-check.ts";
import { sameConv } from "./promptburst.ts";
import { queue, bgWork, out, ownerSaid, progress } from "./outbound.ts";
import { convs, maxLiveView } from "./convsessions.ts";
import { repostRefusal } from "./lanewire.ts";
import { MAIN, primaryTarget, QUICK } from "./session-key.ts";
import { authHeld, parseReply, replyLine, sendWeb } from "./intake.ts";
import { json, body } from "./routes-util.ts";
import { activeFleetLaunch } from "./fleet-launch.ts";
import { recordHanded } from "./handed.ts";
import { attachNote } from "./attach-lines.ts";
import { askSendNote } from "./answer-words.ts";
import { bannedHits, bannedNote } from "./word-ban.ts";

// Where a forwarded action came from (a machine name), as one short line; the event it makes carries it as `via`.
export const viaOf = (v: unknown): string | undefined => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 40) || undefined : undefined);
// A dotz_send that answers an owner message already answered: it lands as a reply to an old message long after it was asked, which the
// owner reads as an answer that went missing and arrived late (11-18: a 10:47 re-answer to a 08:52 request answered at 09:17).
// News about that matter goes out as a new message, with no reply_to.
export function reanswerRefusal(replyTo: unknown, isAnswered: (id: string) => boolean): string | undefined {
	if (typeof replyTo !== "string" || !replyTo || !isAnswered(replyTo)) return undefined;
	return `${replyTo} was already answered; a second reply to it reads as a late, lost answer. Send news about it without reply_to, or send nothing if it adds nothing.`;
}
// The last web sends by client id, with the answer each got (POST /api/message `cid`). Set before the send so a double tap in flight is a retry too.
const flatCtx = (v: unknown, max: number): string =>
	typeof v === "string" ? v.replace(/[\x00-\x1f\x7f\s]+/g, " ").trim().slice(0, max) : "";

const posInt = (v: unknown, max = 10_000): number | undefined => {
	const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
	return Number.isInteger(n) && n >= 1 && n <= max ? n : undefined;
};

const SPACE_ID_CTX_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const VISUAL_KIND_RE = /^[a-z0-9_-]{1,24}$/i;

function activeSpaceLine(raw: unknown): string | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const r = raw as Record<string, unknown>;
	const id = flatCtx(r.id, 64);
	if (!id || !SPACE_ID_CTX_RE.test(id)) return undefined;
	const title = flatCtx(r.title, 80);
	const sub = flatCtx(r.subContext, 120);
	return [
		`[active_space] id=${id}`,
		...(title ? [`title="${title.replace(/"/g, "'")}"`] : []),
		...(sub ? [`context="${sub.replace(/"/g, "'")}"`] : []),
	].join(" ");
}

function visualContextLine(raw: unknown): string | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const r = raw as Record<string, unknown>;
	const kind = flatCtx(r.kind, 24).toLowerCase();
	if (!kind || !VISUAL_KIND_RE.test(kind)) return undefined;
	const path = flatCtx(r.path, 300);
	const title = flatCtx(r.title, 100);
	if (!path && !title) return undefined;
	const slide = posInt(r.slide);
	const total = posInt(r.total ?? r.totalSlides);
	const section = flatCtx(r.section, 120);
	const slidePart = slide ? `slide=${total && total >= slide ? `${slide}/${total}` : String(slide)}` : "";
	return [
		`[visual_context] kind=${kind}`,
		...(title ? [`title="${title.replace(/"/g, "'")}"`] : []),
		...(path ? [`path="${path.replace(/"/g, "'")}"`] : []),
		...(slidePart ? [slidePart] : []),
		...(section ? [`section="${section.replace(/"/g, "'")}"`] : []),
	].join(" ");
}

const sentCids = new Map<string, unknown>();
const rememberCid = (cid: string, answer: unknown): void => {
	sentCids.set(cid, answer);
	if (sentCids.size > 500) sentCids.delete(sentCids.keys().next().value as string);
};
// The routes that put a message into a conversation: /api/message, the queue, a worker's spend report, the conversation sessions and /api/send; undefined for any other path.
export async function routeSend(req: Request, url: URL, parts: string[], { peer }: { peer: string }): Promise<Response | undefined> {
	if (req.method === "POST" && url.pathname === "/api/message") {
		const b = await body(req);
		// The web's id for one send (`cid`): the same id again is a retry, answered as the first was, stored once.
		const cid = typeof b.cid === "string" && b.cid ? b.cid.slice(0, 80) : "";
		if (cid && sentCids.has(cid)) return json(sentCids.get(cid));
		let files: ReturnType<typeof ownerFiles>;
		try {
			files = ownerFiles(b.files);
		} catch (error) {
			return json({ error: (error as Error).message }, error instanceof FileError ? error.status : 400);
		}
		const elements = ownerElements(b.elements);
		// What the owner named with @ (hub/mentions.ts), resolved against what runs now: one [지칭] line each in the turn.
		const refs = refLines(ownerRefs(b.refs), {
			task: id => [...bgWork.list(), ...convs.conversations().flatMap(c => c.bg.list())].find(w => w.id === id),
			lane: name => lanes.get(name),
			conv: key => { const c = convs.conversations().find(x => x.primary === key); return c && { name: c.meta.name, live: convs.live(c) }; },
			space: id => { const s = getSpace(DATA_DIR, id); return s ? { title: s.meta.title, kind: s.meta.archetype || "custom" } : undefined; },
		});
		if (!String(b.text ?? "").trim() && !files.length && !elements.length) return json({ error: "text required" }, 400);
		const text = String(b.text ?? "");
		const login = callerLogin(req, peer);
		// mode: none (main takes it as the next message, a working lane is steered), "steer" (into the running turn
		// now), "interrupt" (abort the running turn, then send as a new prompt), "queue" (a working target gets it
		// when its turn ends, see queue.ts; an idle target gets it now).
		const mode = b.mode === "steer" || b.mode === "interrupt" || b.mode === "queue" ? b.mode : "default";
		const lane = b.lane ? String(b.lane) : undefined;
		const conv = b.conv === "alert" || b.conv === "worklog" || (b.conv === QUICK && convs.ownKinds().includes(QUICK)) ? b.conv : undefined;
		const channel = b.channel === "terminal" ? "terminal" : "web";
		// A reply to a message (swipe / reply button in the web): the quoted message reaches the model like a Discord reply (intake.ts parseReply).
		const reply = parseReply(b.reply, login);
		let project: { target: string; name: string } | undefined;
		const settings = typeof b.settings === "string" && (fieldsOf(b.settings).length || watchOfSubject(b.settings)) ? b.settings : undefined;
		if ([lane, b.project, b.mail, settings].filter(Boolean).length > 1) return json({ error: "lane, project and mail are exclusive" }, 400);
		const mail = b.mail ? mailByKey(String(b.mail)) : undefined;
		if (b.mail && !mail) return json({ error: `no mail conversation ${String(b.mail)}` }, 404);
		if (b.project) {
			try {
				project = projectTarget(String(b.project), discord.channels.work);
			} catch (error) {
				return json({ error: (error as Error).message }, 404);
			}
		}
		// The queue sends to the main conversation when the turn ends; a project message goes in now (intake merges a burst).
		// The web's computer chip (docs/fleet.md): the main chat's next turn names the computer the owner picked; any other conversation ignores it.
		const computer = lane || project || mail || settings || conv ? undefined : await activeFleetLaunch()?.pickable(b.computer);
		const ctxRefs = [activeSpaceLine(b.activeSpace), visualContextLine(b.visualContext)].filter((x): x is string => Boolean(x));
		const turnRefs = [...refs, ...ctxRefs, ...(computer ? [msg().fleetPicked(computer)] : [])];
		if (mode === "queue" && !project && !mail && !conv && (lane ? lanes.has(lane) : !parseCommand(text) && !authHeld("web")) && (lane ? lanes.get(lane)?.status === "working" : orch.status === "working")) {
			const item = enqueue(lane ? `lane:${lane}` : "main", [reply ? replyLine(reply) : "", text, files.length ? attachmentLines(files) : "", elements.length ? pickedLines(elements) : "", ...turnRefs].filter(Boolean).join("\n"), login, cid || undefined);
			if (cid) rememberCid(cid, { ok: true, queued: item });
			return json({ ok: true, queued: item });
		}
		if (cid) rememberCid(cid, { ok: true });
		try {
			// A decision answer from the chat card: the asking message (its ts) and the chosen option per block (intake.ts decisionLines).
			const picks = login !== AGENT_AUTHOR && Array.isArray(b.picks) ? b.picks.slice(0, 10).flatMap((p: any) => (p && Number.isFinite(Number(p.n)) ? [{ q: String(p.q ?? "").slice(0, 200), n: Number(p.n), label: String(p.label ?? "").slice(0, 120), ...(typeof p.note === "string" && p.note.trim() ? { note: p.note.replace(/\s+/g, " ").trim().slice(0, 500) } : {}) }] : [])) : [];
			await sendWeb({ lane, project, mail, settings, conv: lane || project || mail || settings ? undefined : conv, channel, text, mode: mode === "queue" ? "default" : mode, login, ...(cid ? { cid } : {}), files, ...(elements.length ? { elements } : {}), ...(turnRefs.length ? { refs: turnRefs } : {}), ...(typeof b.reply_to === "string" && b.reply_to ? { replyTo: b.reply_to.slice(0, 40) } : {}), ...(reply ? { reply } : {}), ...(login !== AGENT_AUTHOR && typeof b.decision === "string" && b.decision ? { decision: b.decision.slice(0, 80) } : {}), ...(picks.length ? { picks } : {}), via: viaOf(b.via) });
		} catch (error) {
			sentCids.delete(cid);
			return json({ error: (error as Error).message }, 409);
		}
		return json({ ok: true });
	}
	if (url.pathname === "/api/queue" && req.method === "GET") return json({ items: queueItems() });
	if (parts[0] === "api" && parts[1] === "queue" && parts.length >= 3) {
		const id = decodeURIComponent(parts[2]);
		if (req.method === "DELETE" && parts.length === 3) {
			const item = take(id);
			return item ? json({ text: item.text }) : json({ error: msg().refuse.queueGone }, 404);
		}
		if (req.method === "POST" && parts[3] === "send" && parts.length === 4) {
			const item = take(id);
			if (!item) return json({ error: msg().refuse.queueGone }, 404);
			try {
				await sendWeb({ lane: item.target.startsWith("lane:") ? item.target.slice(5) : undefined, channel: "web", text: item.text, mode: "steer", sendNow: true, login: item.author ?? "local", ...(item.cid ? { cid: item.cid } : {}) });
			} catch (error) {
				restore([item]);
				return json({ error: (error as Error).message }, 409);
			}
			return json({ ok: true });
		}
	}
	// A task worker on an API key reports what a request cost, so its entry's cap counts the workers too (extension keyProvider).
	if (req.method === "POST" && url.pathname === "/api/fallback-spend") {
		const b = await body(req);
		const tokens = Number(b.tokens);
		if (!keyFileOk(String(b.key_file ?? "")) || !(tokens > 0)) return json({ error: "key_file (an existing key file) and tokens are required" }, 400);
		spendOnKey(String(b.key_file), tokens, Number(b.usd) > 0 ? Number(b.usd) : undefined);
		return json({ ok: true });
	}
	// The conversations main oversees (hub/convsessions.ts) for the dotz_conv tool: which have a session of their own, what it is doing,
	// and the exchange a read asks for. A conversation session may write only into main; main may send into any conversation.
	if (req.method === "GET" && url.pathname === "/api/conv-sessions") {
		return json({
			capacity: maxLiveView(),
			items: convs.conversations().map(c => ({ key: c.key, name: c.meta.name || c.primary, primary: c.primary, live: convs.live(c), state: convs.stateOf(c.primary), status: c.o.orch.status, model: c.o.orch.activeModel, ctx: { tokens: c.o.orch.ctx.tokens }, lastOwnerAt: c.meta.lastOwnerAt })),
		});
	}
	{
		const m = /^\/api\/conv-sessions\/([^/]+)\/(history|send)$/.exec(url.pathname);
		const key = m ? decodeURIComponent(m[1]!) : "";
		if (m && m[2] === "history" && req.method === "GET") {
			const c = convs.get(key);
			if (!c) return json({ error: `no conversation session ${key}` }, 404);
			const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 20) || 20, 1), 40);
			return json({ key, primary: c.primary, events: historyEvents(c.primary, limit) });
		}
		if (m && m[2] === "send" && req.method === "POST") {
			const b = await body(req);
			const text = String(b.text ?? "").trim();
			const from = String(b.from ?? "").trim() || MAIN;
			if (!text) return json({ error: "text required" }, 400);
			// A lane (dotz_main) may hand work only to main, and not again while it answers main's own answer: one round.
			if (from.startsWith("lane:")) {
				const lane = lanes.get(from.slice(5));
				if (!lane) return json({ error: `unknown session ${from}` }, 400);
				if (key !== MAIN) return json({ error: `this session may hand work only to ${MAIN}` }, 403);
				if (lane.handedBack) return json({ error: "handed work: answer it here, do not pass it on" }, 409);
				lane.mainAskedAt = Date.now();
				const mainTarget = primaryTarget(MAIN);
				queue.deliver(`[${from}] ${text}`, { target: mainTarget, from, handedId: recordHanded({ to: mainTarget, from, text }) });
				return json({ ok: true, to: MAIN, answers_in: from });
			}
			const sender = convs.get(from);
			if (!sender) return json({ error: `unknown session ${from}` }, 400);
			// One round only: a turn a session was handed another session's work for must not hand it back or onward.
			const cur = sender.queue.current();
			if (cur && !cur.done && (cur.from || cur.handback)) return json({ error: "handed work: answer it here, do not pass it on" }, 409);
			const toMain = from !== MAIN;
			if (!toMain && !convs.get(key) && convs.keyOf(primaryTarget(key)) === key && historyEvents(primaryTarget(key), 1).length) convs.ensure(key);
			if (!toMain && !convs.get(key)) return json({ error: `no conversation session ${key}` }, 404);
			if (toMain) {
				const mainTarget = primaryTarget(MAIN);
				queue.deliver(`[conversation ${from}] ${text}`, { target: mainTarget, replyTo: cur?.replyTo, from, handedId: recordHanded({ to: mainTarget, from, text, ...(b.quiet === true ? { quiet: true } : {}) }), ...(b.quiet === true ? { bookkeeping: true as const } : {}) });
				return json({ ok: true, to: MAIN, answers_in: sender.primary });
			}
			const c = convs.get(key)!;
			const handedId = recordHanded({ to: c.primary, from: MAIN, text, ...(b.quiet === true ? { quiet: true } : {}) });
			convs.deliverTo(key, `[main session] ${text}`, { target: c.primary, handedId, ...(b.back === true ? { from: MAIN } : {}), ...(b.quiet === true ? { bookkeeping: true as const } : {}) });
			return json({ ok: true, to: key, answers_in: b.back === true ? MAIN : c.primary });
		}
	}
	if (req.method === "POST" && url.pathname === "/api/send") {
		const b = await body(req);
		const rawTarget = String(b.target ?? "chat");
		const chId = rawTarget.startsWith("ch:") ? rawTarget.slice(3) : undefined;
		const laneForCh = chId ? Object.entries(discord.channels.lanes).find(([, cid]) => cid === chId)?.[0] : undefined;
		const target = chId ? (discord.fixedConversation(chId) ?? (chId === discord.channels.dm ? "dm" : laneForCh ? `lane:${laneForCh}` : rawTarget)) : rawTarget;
		// Text for the owner only: a brief to a session (lane:<name>) may quote the listed words to forbid them.
		const rawText = String(b.text ?? "");
		const leaked = secretIn(rawText, { dataDir: DATA_DIR });
		if (leaked) return json({ delivered: false, reason: `Blocked by dotz: message ${leaked}. Read secrets from ~/.dotz/secrets at run time instead of pasting values.` }, 422);
		const banned = target.startsWith("lane:") ? [] : bannedHits(rawText);
		if (banned.length) return json({ error: bannedNote(banned) }, 422);
		const unattached = target.startsWith("lane:") ? undefined : attachNote(String(b.text ?? ""));
		if (unattached) return json({ delivered: false, reason: unattached });
		const badAsk = target.startsWith("lane:") || target === "worklog" || b.update_key ? undefined : askSendNote(String(b.text ?? ""));
		if (badAsk) return json({ delivered: false, reason: badAsk });
		// A conversation's own session answers only there (hub/convsessions.ts): a post of it anywhere else, an early text, a progress note or a send with no reply_to alike, is refused, so another window's answer never lands in this one.
		const session = typeof b.session === "string" && b.session ? b.session : MAIN;
		if (session !== MAIN && convs.keyOf(target) !== session) return json({ delivered: false, reason: `this session answers only ${primaryTarget(session)}; hand other work to main with dotz_conv send main` }, 403);
		const sender = convs.get(session)?.queue ?? queue;
		const rawReplyTo = b.reply_to ? String(b.reply_to) : undefined;
		const resolved = !b.update_key && !target.startsWith("lane:") ? sender.resolveReplyTo(target, rawReplyTo) : { replyTo: rawReplyTo };
		const replyTo = resolved.replyTo;
		const refused = !b.update_key && ((session === MAIN && repostRefusal(target, String(b.text ?? ""))) || (!target.startsWith("lane:") && reanswerRefusal(replyTo, id => sender.isAnswered(id))));
		if (refused) return json({ delivered: false, reason: refused });
		if (resolved.correctedFrom && replyTo) log(`dotz_send reply_to ${resolved.correctedFrom} corrected to ${replyTo} in ${target} (${resolved.reason})`);
		// `resolves` (text in the title / text of the open questions it settles, or "*" for all): this post says their matter is over.
		if (typeof b.resolves === "string" && b.resolves.trim()) resolveNotices(b.resolves.trim() === "*" ? { all: true } : { match: b.resolves }, conv => convs.keyOf(conv ?? "") === session, agentCall(req, peer) ? ownerOnlyCard : undefined, ownerSaid(replyTo));
		if (b.update_key) {
			try {
				return json(await progress(target, String(b.update_key), String(b.text ?? ""), replyTo, session, "dotz_send"));
			} catch (error) {
				return json({ delivered: false, reason: (error as Error).message }, 502);
			}
		}
		if (sender.repeated(target, String(b.text ?? ""))) {
			log(`dotz_send to ${target} not posted: the same text went there just before`);
			return json({ delivered: true, duplicate: true, note: "this exact text was already posted to this conversation a moment ago; it was not posted again" });
		}
		if (sender.holdEarly(target, String(b.text ?? ""), replyTo)) {
			void progress(target, "progress", String(b.text ?? ""), replyTo, session, "dotz_send", true).catch(e => log(`early text not shown on the progress line: ${(e as Error).message}`));
			return json({ delivered: true, held: true, note: "held: it is shown on the progress line now and goes out together with your final answer for this request; do not send it again" });
		}
		const answers = sender.sent(target, String(b.text ?? ""), replyTo);
		const cur = sender.current();
		const keepProgress = Boolean(answers && cur && !cur.done && cur.target && sameConv(cur.target, target) && cur.replyTo !== answers && !cur.refs?.includes(answers));
		try {
			return json(await out(target, String(b.text ?? ""), answers, { session, cross: "dotz_send", ...(keepProgress ? { keepProgress: true } : {}) }));
		} catch (error) {
			return json({ delivered: false, reason: (error as Error).message }, 502);
		}
	}
	return undefined;
}
