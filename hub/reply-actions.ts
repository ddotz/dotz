// The one place every surface acts on a reply (the reply unification design, 1.6 and 3.1): the queue, 빠른 처리, the two-panes, the bell,
// a typed chat message, Discord and the other computer all call `act`. It guards the draft and send states, writes the owner's word to the
// inbox before anything is queued (the CLIs' own gate reads it there), runs a revise, moves the cards to the new ref and then learns. One
// vocabulary (the reply clarity design, 2026-11-16): `send` only sends the version the owner sees (its pick and job carry its approvalHash),
// `revise` (AI로 고치기) and `edit` (직접 고치기) only change, and an agent caller may only revise. A send the model read from the owner's words
// (`confirm`, the reply intent design 2026-11-16) sends nothing: it posts the card again to be pressed. Everything it touches is injected: it
// imports no adapter, no notice code and no route.
import { approvalHash, type SendJob, type SendResult } from "./approval-send.ts";
import { DRAFT_DROP, DRAFT_HAND_EDIT, DRAFT_ONLY_MAIL_AS_IS, DRAFT_ONLY_MAIN_AS_IS, DRAFT_SKIP, draftApprovalBlock, parseDraftApproval } from "./draft-approval.ts";
import { draftHead } from "./reply-chat.ts";
import { policyOf, reasonOf } from "./reply-reasons.ts";
import { sinceMidnight } from "./reply-route.ts";
import type { DraftView, EditBundle, EditFiles, EditPart, EditRecipients, FileShown, LearnFlip, LearnInput, Learnt, LessonScope, OwnerAction, Part, Reason, ReasonCode, ReplyAdapter, ReplyItem, ReplyKind, SendState } from "./reply-types.ts";

/** `owner`: the owner's chat message the model read this act from (its marker line); his pick then names that message. */
/** `notice`: the id of the card the owner pressed; the act, its pick and its version check stand on that card, not on the first open card of the ref. */
export type ActCtx = { surface: "web" | "discord" | "chat" | "peer" | "cli"; login?: string; agent?: boolean; owner?: { mid: string; text: string }; notice?: string };
/** `hash`: the draft.hash of the item the caller showed (a send act of another version is refused `changed`; "" = it showed none the hub can
 * name, refused the same). `scope`: where `learn-scope` moves what the card learned. `subject`: an edit's new subject (mail, or the bundled mail with part "mail"). */
export type ActInput = { ref: string; action: string; change?: string; text?: string; subject?: string; account?: string; edits?: EditPart[]; recipients?: EditRecipients; files?: EditFiles; part?: Part; noMail?: boolean; dropMail?: boolean; scope?: LessonScope; asIs?: boolean; as?: "sent" | "retry"; hash?: string; reopen?: true };
export type ActResult = { status: number; body: { ok: true; item?: ReplyItem } | { ok: false; code: ReasonCode | "bad_request" | "unknown_ref" | "card_mismatch"; error: string; lint?: string[]; item?: ReplyItem } };
type Sender = {
	enqueue: (j: SendJob, approved?: (until: number) => void) => boolean;
	cancel: (ref: string) => "cancelled" | "late" | "none";
	settle: (j: SendJob, state: "sent" | "failed", text?: string) => void;
	forget: (ref: string) => boolean;
	results: () => SendResult[];
};
/** An open send-approval card (a notice) that shows draft `ref` in conversation `conv`; `hash`: the version it was last drawn with; `discord`: the
 * version its Discord message shows; `asked`: the ts of the post that asked it (a web quote names it); `posts`: its Discord message ids (a Discord reply names one);
 * `shown`: when the card was last drawn as it reads now (made, revised, reopened); `draft`: what the card's own lines say it sends (notices
 * decision.draft), which a hand-written card's item shows since no store holds it. */
export type OpenCard = { ref: string; conv: string; notice: string; title: string; hash?: string; discord?: string; asked?: string; posts?: string[]; shown?: string; draft?: CardDraft };
type CardDraft = { toLabel: string; to: string; cc?: string[]; subject?: string; body: string; attachments?: FileShown[] };
export type ReplyDeps = {
	adapters: ReplyAdapter[];
	sender: Sender;
	/** The owner's word, sealed into the inbox (the CLIs' gate reads it): the one writer of a pick. */
	/** `until`: on a 보내기, when its undo window ends (the CLIs' gate counts it only from then). */
	recordPick: (p: { surface: ActCtx["surface"]; conv: string; q: string; n: number; label: string; note?: string; hash?: string; until?: number; from?: ActCtx["owner"]; notice?: string }) => void;
	/** A plain line from the owner in the card's conversation (나갔어요), no pick. */
	recordText?: (conv: string, text: string) => void;
	say?: (conv: string, ref: string, text: string) => void;
	/** The one learning entry (hub/reply-mail.ts replyLearning): `learn` stores what an owner's correction teaches and says remembered or once, `shown` reads what was said of `ref`, `flip` turns it to another scope, once or kept. */
	learning: { learn: (input: LearnInput) => Promise<Learnt>; shown: (ref: string) => Learnt | undefined; flip: (ref: string, to: LearnFlip) => Promise<Learnt | undefined> };
	/** `rewrite` and `replace` draw a card anew (every surface, Discord included) and store `hash`, the version it now shows. `repost` posts the open card
	 * of `ref` again at the bottom of its conversation (the same notice; `text` and `hash` when given), its old post marked moved. */
	cards: { open: () => OpenCard[]; replace: (oldRef: string, newRef: string, text: string, hash: string | undefined) => void; rewrite: (ref: string, text: string, hash: string | undefined) => void; repost: (ref: string, text: string | undefined, hash: string | undefined) => Promise<void>; close: (ref: string, label?: string) => void;
		/** The conversation of the newest card of `ref`, open or already answered. */
		convOf?: (ref: string) => string | undefined };
	/** A card a session wrote by hand (kind `card`): its answer goes to the bot as one message per conversation. */
	toBot: (conv: string, text: string, agent: boolean) => Promise<void>;
	emit: (e: { kind: "reply"; ref: string; item?: ReplyItem; next?: string; revising?: true; why?: string }) => void;
	log: (line: string) => void;
	/** One settle pass (hub/reply-wire.ts: the handled-draft sweep and `settleOwed`): list() asks for it when an open card shows a draft that waits no more, or a failed or unsure send is owed to a draft that was closed. */
	settle?: () => void;
	now?: () => number;
};

/** What a card closed by the bot's `[handled]` marker shows as its answer, before the reason. */
export const HANDLED_LABEL = "이미 처리됨";
const SEND_LABEL = { send: "보내기", "send-as-is": "이대로 보내기", "send-main": "답글만 보내기", "send-main-as-is": DRAFT_ONLY_MAIN_AS_IS, "send-mail": "메일만 보내기", "send-mail-as-is": DRAFT_ONLY_MAIL_AS_IS } as const;
const ACTIONS = new Set(["send", "revise", "edit", "save", "drop", "skip", "restore", "retry", "resolve", "undo", "forget", "learn-scope", "learn-once", "learn-keep"]);
const PARTS = new Set<unknown>(["reply", "mail"] satisfies Part[]), SCOPES = new Set<unknown>(["recipient", "channel", "request", "everywhere"] satisfies LessonScope[]);
const BAD_ACT = "ref와 action이 필요하고, 다른 값은 정해진 형식이어야 해요";
const isRecObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isEditPart = (v: unknown): v is EditPart => isRecObj(v) && (v.part === undefined || PARTS.has(v.part)) && (v.text === undefined || typeof v.text === "string") && (v.subject === undefined || typeof v.subject === "string");
function isActInput(x: unknown): x is ActInput {
	if (!isRecObj(x)) return false;
	const text = (v: unknown) => v === undefined || typeof v === "string";
	return typeof x.ref === "string" && !!x.ref && typeof x.action === "string" && ACTIONS.has(x.action) && text(x.change) && text(x.text) && text(x.subject) && text(x.account) && text(x.hash)
		&& (x.edits === undefined || (Array.isArray(x.edits) && x.edits.every(isEditPart))) && (x.recipients === undefined || isRecObj(x.recipients)) && (x.files === undefined || isRecObj(x.files))
		&& (x.part === undefined || PARTS.has(x.part)) && (x.noMail === undefined || typeof x.noMail === "boolean") && (x.dropMail === undefined || typeof x.dropMail === "boolean") && (x.scope === undefined || SCOPES.has(x.scope)) && (x.asIs === undefined || typeof x.asIs === "boolean")
		&& (x.as === undefined || x.as === "sent" || x.as === "retry") && (x.reopen === undefined || x.reopen === true);
}
const refOf = (x: unknown): string => (typeof x === "object" && x !== null && "ref" in x && typeof x.ref === "string" ? x.ref : "");
const fail = (status: number, code: ActResult["body"] extends infer B ? (B extends { ok: false; code: infer C } ? C : never) : never, error: string, lint?: string[]): ActResult => ({ status, body: { ok: false, code, error, ...(lint ? { lint } : {}) } });
const refused = (status: number, code: ReasonCode, vars?: Record<string, string | number>): ActResult => fail(status, code, reasonOf(code, vars).text);
const LIVE = new Set(["undo", "queued", "sending"]);
const CARD_MISMATCH = "카드에 보인 글이 저장된 초안과 달라서 보내지 않았어요. 세션이 카드를 저장된 초안대로 다시 올려야 해요";
/** A body as the open card shows it (the one reading of a block: hub/draft-approval.ts), so the card's text and the store's compare like for like. */
const cardBodyOf = (body: string): string => parseDraftApproval(draftApprovalBlock({ to: "-", body, ref: "x" }))?.body ?? body;

/** The send state the queue holds for `ref`, as every surface reads it, with the owner's buttons for one that needs him. */
export function sendOf(r: SendResult | undefined, now: number = Date.now()): (SendState & { actions: OwnerAction[] }) | undefined {
	if (!r || r.state === "back") return undefined;
	const n = r.attempts ?? 0;
	if (r.state === "undo") return { state: "undo", at: r.at, until: r.until ?? r.at, actions: [] };
	if (r.state === "queued" || r.state === "sending") return { state: r.state, at: r.at, attempt: n, actions: [] };
	if (r.state === "sent") return { state: "sent", at: r.at, how: "owner", today: sinceMidnight(r.at, now), actions: [] };
	if (r.state === "failed" && r.safeToAuto === true && r.auto?.slow) return { state: "queued", at: r.at, attempt: n, slow: true, actions: [] };
	const reason: Reason = r.reason ?? { code: r.state === "unsure" ? "unknown" : "tool_before_send", text: r.text };
	const { actions, reopen } = policyOf(reason.code);
	if (r.state === "unsure") return { state: "unsure", at: r.at, reason, attempts: n, actions };
	return { state: "failed", at: r.at, reason, safeToAuto: r.safeToAuto === true, attempts: n, ...(r.auto ? { auto: r.auto } : {}), actions: actions.includes("retry") || reopen ? actions : ["retry", ...actions] };
}

const SENDS = new Set(["send", "retry", "resolve"]);
// Every job here is the owner's own act, on the version `view` holds.
const job = (a: ReplyAdapter, view: DraftView, action: keyof typeof SEND_LABEL, extra: Partial<SendJob> = {}): SendJob => ({ ref: view.ref, conv: view.conv, action, title: a.question(view.ref), hash: approvalHash(view), by: "owner", ...extra });

function sendAction(input: ActInput): keyof typeof SEND_LABEL {
	if (input.part === "reply") return input.asIs ? "send-main-as-is" : "send-main";
	if (input.part === "mail") return input.asIs ? "send-mail-as-is" : "send-mail";
	return input.asIs ? "send-as-is" : "send";
}

/** Runs revise learning in the background after the revised draft is already shown, then updates the card headline and emits a follow-up event. */
function runReviseLearning(
	c: { deps: ReplyDeps; itemOf: (v: DraftView) => ReplyItem; running: Set<Promise<void>> },
	a: ReplyAdapter,
	ref: string,
	lesson: NonNullable<Extract<Awaited<ReturnType<ReplyAdapter["revise"]>>, { ok: true }>["lesson"]>,
	fallback: DraftView | undefined,
	drawn: boolean,
): void {
	const learnRun = (async () => {
		try {
			const taught = await c.deps.learning.learn({ source: "revise", ref, ...lesson });
			if (!taught) return;
			const latest = (await a.get(ref)) ?? fallback;
			if (drawn && (!latest || latest.draft.state === "pending")) {
				try {
					const text = await a.ask(ref, `고친 초안이에요. ${taught.text}`);
					if (text) c.deps.cards.rewrite(ref, text, latest && approvalHash(latest));
				} catch (e) {
					c.deps.log(`reply ${ref}: card headline update after learning failed: ${(e as Error).message}`);
				}
			}
			c.deps.emit({ kind: "reply", ref, ...(latest ? { item: c.itemOf(latest) } : {}) });
		} catch (e) {
			c.deps.log(`reply learning for ${ref} failed: ${(e as Error).message}`);
		}
	})().finally(() => {
		c.running.delete(learnRun);
	});
	c.running.add(learnRun);
}

/** The cards of `ref` show the version the store holds now, and keep its hash (a pick from one of them is checked against it). */
async function redraw(deps: ReplyDeps, a: ReplyAdapter, ref: string, now: DraftView | undefined, headline?: string) {
	const text = await a.ask(ref, headline ?? deps.learning.shown(ref)?.text);
	if (text) deps.cards.rewrite(ref, text, now && approvalHash(now));
}
/** The owner's pick on `view`, kept as his answer on the card; an agent's call records none. */
function pick(deps: ReplyDeps, ctx: ActCtx, a: ReplyAdapter, view: DraftView, n: number, label: string, o: { note?: string; hash?: string; until?: number } = {}) {
	if (!ctx.agent) deps.recordPick({ surface: ctx.surface, conv: view.conv, q: a.question(view.ref), n, label, ...o, ...(ctx.owner ? { from: ctx.owner } : {}), ...(ctx.notice ? { notice: ctx.notice } : {}) });
}
/** The one rule for which open card of draft `ref` an act stands on: the card pressed (`notice`), else the first open card of the ref. */
export const cardOf = (cards: OpenCard[], ref: string, notice?: string): OpenCard | undefined => (notice ? cards.find(c => c.ref === ref && c.notice === notice) : undefined) ?? cards.find(c => c.ref === ref);

function makeRefLock() {
	const acting = new Map<string, Promise<void>>();
	return async function withRefLock<T>(ref: string, fn: () => Promise<T>): Promise<T> {
		const prev = acting.get(ref);
		let release!: () => void;
		const next = new Promise<void>(r => (release = r));
		const tail = (prev ?? Promise.resolve()).then(() => next);
		acting.set(ref, tail);
		if (prev) await prev;
		try {
			return await fn();
		} finally {
			release();
			if (acting.get(ref) === tail) acting.delete(ref);
		}
	};
}

function forgetSend(c: { deps: ReplyDeps; itemOf: (v: DraftView) => ReplyItem }, view: DraftView): ActResult {
	if (!c.deps.sender.forget(view.ref)) return refused(409, "not_pending");
	const item = c.itemOf(view);
	c.deps.emit({ kind: "reply", ref: view.ref, item });
	return { status: 200, body: { ok: true, item } };
}

async function applyEdit(c: { deps: ReplyDeps; editable: (v: DraftView) => ActResult | undefined; itemOf: (v: DraftView) => ReplyItem }, ctx: ActCtx, a: ReplyAdapter, view: DraftView, input: ActInput): Promise<ActResult> {
	if (Object.hasOwn(input, "send")) return fail(400, "bad_request", "직접 고치기는 저장만 해요. 보내려면 저장한 뒤 보내기를 눌러 주세요");
	if (!view.can.edit) return refused(409, "not_supported");
	const guard = c.editable(view);
	if (guard) return guard;
	const isBundle = input.action === "save" || input.edits !== undefined || input.recipients !== undefined || input.files !== undefined || input.account !== undefined;
	if (isBundle) {
		const edits: EditPart[] = input.edits ?? (input.text !== undefined || input.subject !== undefined ? [{ ...(input.part ? { part: input.part } : {}), ...(input.text !== undefined ? { text: input.text } : {}), ...(input.subject !== undefined ? { subject: input.subject } : {}) }] : []);
		for (const e of edits) {
			if (e.text !== undefined && !e.text.trim()) return refused(400, "empty");
			const mp = e.part === "mail" ? !!view.draft.mail : view.kind === "mail" || view.kind === "webmail";
			if (e.subject !== undefined && !mp) return fail(400, "bad_request", "제목은 메일에만 있어요");
		}
		if (!edits.length && !input.recipients && !input.files && input.account === undefined) return fail(400, "bad_request", "바뀐 내용이 없어요");
		if (!a.editBundle) return refused(409, "not_supported");
		const bundle = { ...(edits.length ? { edits } : {}), ...(input.recipients ? { recipients: input.recipients } : {}), ...(input.files ? { files: input.files } : {}), ...(input.account !== undefined ? { account: input.account } : {}) } as EditBundle;
		const r = await a.editBundle(view.ref, bundle);
		if (!r.ok) {
			if (r.reason.code === "changed") {
				const fresh = (await a.get(view.ref)) ?? view;
				await redraw(c.deps, a, view.ref, fresh);
				const item = c.itemOf(fresh);
				c.deps.emit({ kind: "reply", ref: view.ref, item });
				return { status: 409, body: { ok: false, code: "changed", error: r.reason.text, item } };
			}
			return fail(r.status ?? 422, r.reason.code, r.reason.text, r.lint);
		}
	} else {
		if (typeof input.text !== "string" || !input.text.trim()) return refused(400, "empty");
		const mailPart = input.part === "mail" ? !!view.draft.mail : view.kind === "mail" || view.kind === "webmail";
		if (input.subject !== undefined && (typeof input.subject !== "string" || !mailPart)) return fail(400, "bad_request", "제목은 메일에만 있어요");
		const r = await a.edit(view.ref, input.text, input.part, input.subject);
		if (!r.ok) return fail(422, r.reason.code, r.reason.text, "lint" in r ? r.lint : undefined);
	}
	pick(c.deps, ctx, a, view, 0, DRAFT_HAND_EDIT);
	c.deps.sender.forget(view.ref);
	const next = await a.get(view.ref);
	await redraw(c.deps, a, view.ref, next);
	const item = c.itemOf(next ?? view);
	c.deps.emit({ kind: "reply", ref: view.ref, item });
	return { status: 200, body: { ok: true, item } };
}

export function createReplyActions(deps: ReplyDeps) {
	const revising = new Set<string>();
	const running = new Set<Promise<void>>();
	const withRefLock = makeRefLock();
	const ledger = (ref: string) => deps.sender.results().findLast(r => r.ref === ref);

	async function known(ref: string): Promise<{ adapter: ReplyAdapter; view: DraftView } | undefined> {
		for (const adapter of deps.adapters) {
			const view = await adapter.get(ref);
			if (view) return { adapter, view };
		}
		return undefined;
	}
	/** The adapter that knows `ref` and its current view; `card` when only an open card names it. */
	async function resolve(ref: string): Promise<Resolved | undefined> {
		const found = await known(ref);
		if (found) return found;
		const card = deps.cards.open().find(c => c.ref === ref);
		return card ? { card } : undefined;
	}

	const itemOf = (view: DraftView): ReplyItem => itemFor(view, ledger(view.ref), revising.has(view.ref), deps.now?.() ?? Date.now(), deps.learning.shown(view.ref));
	/** A send or an edit whose `hash` names another version than the store holds: refused with the fresh item, nothing queued or saved, and its
	 * cards redrawn and every surface told (another device repaints too). */
	const stale = async (a: ReplyAdapter, view: DraftView, input: ActInput): Promise<ActResult | undefined> => {
		if ((!SENDS.has(input.action) && input.action !== "edit" && input.action !== "save") || (input.action === "resolve" && input.as !== "retry") || typeof input.hash !== "string" || input.hash === approvalHash(view)) return undefined;
		await redraw(deps, a, view.ref, view);
		const item = itemOf(view);
		deps.emit({ kind: "reply", ref: view.ref, item });
		return { status: 409, body: { ok: false, code: "changed", error: reasonOf("changed").text, item } };
	};
	/** The owner's 보내기 on the version `view` holds: his pick carries its fingerprint and the end of its undo window (the sender's own, handed
	 *  over before the job is held or queued), so no CLI counts it before the gateway's sender would run it (qa-clean-7 N13). */
	const sendPicked = (ctx: ActCtx, a: ReplyAdapter, view: DraftView, action: keyof typeof SEND_LABEL, extra: Partial<SendJob> = {}): ActResult => {
		if (!deps.sender.enqueue(job(a, view, action, extra), until => pick(deps, ctx, a, view, action === "send-as-is" || action === "send-main-as-is" || action === "send-mail-as-is" ? 4 : 1, SEND_LABEL[action], { hash: approvalHash(view), until }))) return refused(409, "not_supported");
		return { status: 200, body: { ok: true, item: itemOf(view) } };
	};
	/** Why a send of `ref` holds its draft still: one waits, runs or may have gone out. */
	const held = (ref: string): "needs_resolve" | "already_sending" | undefined => {
		const st = ledger(ref)?.state;
		return st === "unsure" ? "needs_resolve" : st && LIVE.has(st) ? "already_sending" : undefined;
	};
	const announce = async (a: ReplyAdapter, ref: string) => {
		const view = await a.get(ref);
		deps.emit({ kind: "reply", ref, ...(view ? { item: itemOf(view) } : {}) });
		return view;
	};

	/** Why `view` cannot be sent now (a send's and a confirm card's guards, in this order), or undefined. */
	const unsendable = (view: DraftView): ActResult | undefined => {
		const hold = held(view.ref);
		const code = (view.mailLeft && hold === "needs_resolve" ? undefined : hold) ?? (ledger(view.ref)?.state === "sent" || view.draft.state === "sent" ? "already_sent" : view.draft.state !== "pending" ? "not_pending" : revising.has(view.ref) ? "revising" : undefined);
		return code && refused(409, code);
	};
	// A failed send is no shortcut: 보내기 on it is a new approval of the version shown now, as on any other draft.
	async function send(ctx: ActCtx, a: ReplyAdapter, view: DraftView, input: ActInput): Promise<ActResult> {
		if (input.part === "mail" && view.draft.state === "sent" && view.mailLeft === true) {
			const st = ledger(view.ref)?.state, code = st && LIVE.has(st) ? "already_sending" : st === "sent" ? "already_sent" : revising.has(view.ref) ? "revising" : undefined;
			return code ? refused(409, code) : sendPicked(ctx, a, view, input.asIs ? "send-mail-as-is" : "send-mail", st === "unsure" ? { force: true } : {});
		}
		const no = unsendable(view);
		if (no) return no;
		// What the owner read on the open card is what goes out, to the character: another body (the hash covers the rest) refuses the send.
		const shown = cardOf(deps.cards.open(), view.ref, ctx.notice)?.draft;
		if (view.kind === "mail" && shown?.toLabel === "받는이" && shown.body !== cardBodyOf(view.draft.text)) return fail(409, "card_mismatch", CARD_MISMATCH);
		return sendPicked(ctx, a, view, sendAction(input));
	}

	// 다시 보내기 of a surely-failed send: a fresh 보내기 on the current version (the CLIs' gates count from it), with no cancel window. A failure that
	// voids what the earlier send stood on (the mail draft went away, no pick counted) is sent as a new one, not as a retry of the old.
	function retry(ctx: ActCtx, a: ReplyAdapter, view: DraftView, input: ActInput): ActResult {
		const last = ledger(view.ref);
		if (last?.state !== "failed") return refused(409, "not_pending");
		if (view.draft.state !== "pending") return refused(409, view.draft.state === "sent" ? "already_sent" : "not_pending");
		const reapprove = Boolean(last.reason && policyOf(last.reason.code).reapprove);
		const action = reapprove && (input.part || input.asIs) ? sendAction(input) : (last.action ?? sendAction(input));
		return sendPicked(ctx, a, view, action, reapprove ? {} : { retry: true });
	}

	function revise(ctx: ActCtx, a: ReplyAdapter, view: DraftView, input: ActInput): ActResult {
		const change = (input.change ?? "").replace(/\s+/g, " ").trim();
		if (!change) return fail(400, "bad_request", "무엇을 고칠지 적어 주세요");
		const noMail = input.noMail === true || input.dropMail === true;
		if (noMail && input.part === "mail") return fail(400, "bad_request", "메일만 고치면서 함께 보낼 메일을 뺄 수 없어요");
		const guard = editable(view);
		if (guard) return guard;
		revising.add(view.ref);
		pick(deps, ctx, a, view, 2, "고치기", { note: change });
		// Code's own retry of an earlier failed send would send the text this changes.
		deps.sender.forget(view.ref);
		deps.emit({ kind: "reply", ref: view.ref, revising: true, item: itemOf(view) });
		const run = runRevise(a, view, change, input.part, ctx.surface, noMail).finally(() => {
			revising.delete(view.ref);
			running.delete(run);
		});
		running.add(run);
		return { status: 202, body: { ok: true, item: itemOf(view) } };
	}

	async function runRevise(a: ReplyAdapter, view: DraftView, change: string, part: Part | undefined, surface: ActCtx["surface"], noMail = false): Promise<void> {
		const tell = (why: string) => void (surface === "discord" && deps.say?.(view.conv, view.ref, `${why} (${view.ref})`));
		let r: Awaited<ReturnType<ReplyAdapter["revise"]>>;
		try {
			r = await a.revise(view.ref, change, part, noMail ? { noMail: true } : undefined);
		} catch (e) {
			deps.log(`reply ${view.ref}: revise threw: ${(e as Error).stack ?? (e as Error).message}`);
			r = { ok: false, reason: reasonOf("revise_failed") };
		}
		// A rewritten text under the same ref would let an older 보내기 stand for it; only a bundled mail's revise keeps its card's ref.
		if (r.ok && r.ref === view.ref && part !== "mail") {
			deps.log(`reply ${view.ref}: revise kept the same ref; refused`);
			r = { ok: false, reason: reasonOf("revise_failed") };
		}
		if (!r.ok) {
			deps.emit({ kind: "reply", ref: view.ref, why: `고치지 못했어요 - ${r.reason.text}`, item: itemOf(view) });
			tell(`고치지 못했어요 - ${r.reason.text}`);
			return;
		}
		const moved = r.ref !== view.ref;
		if (moved) revising.add(r.ref);
		const next = await a.get(r.ref);
		let drawn = true;
		try {
			const text = await a.ask(r.ref);
			if (text && !moved) deps.cards.rewrite(view.ref, text, next && approvalHash(next));
			else if (text) deps.cards.replace(view.ref, r.ref, text, next && approvalHash(next));
		} catch (e) {
			// The new draft is stored but its cards could not be drawn: every surface leaves 고치는 중 and says so.
			drawn = false;
			deps.log(`reply ${view.ref}: card of the revised draft ${r.ref} not drawn: ${(e as Error).stack ?? (e as Error).message}`);
			deps.emit({ kind: "reply", ref: view.ref, ...(moved ? { next: r.ref } : {}), why: "고친 초안을 카드에 올리지 못했어요", ...(next ? { item: itemOf(next) } : {}) });
			tell("고친 초안을 카드에 올리지 못했어요");
		} finally {
			if (moved) revising.delete(r.ref);
		}
		if (!moved) revising.delete(view.ref);
		if (drawn) deps.emit({ kind: "reply", ref: view.ref, ...(moved ? { next: r.ref } : {}), ...(next ? { item: itemOf(next) } : {}) });
		if (r.lesson) runReviseLearning({ deps, itemOf, running }, a, r.ref, r.lesson, next, drawn);
	}

	/** A draft that can still change: no revise replacing it, pending, with no send waiting, running or unsure. */
	function editable(view: DraftView): ActResult | undefined {
		if (revising.has(view.ref)) return refused(409, "revising");
		if (view.draft.state !== "pending") return refused(409, "not_pending");
		const hold = held(view.ref);
		return hold ? refused(409, hold) : undefined;
	}

	const edit = (ctx: ActCtx, a: ReplyAdapter, view: DraftView, input: ActInput): Promise<ActResult> =>
		applyEdit({ deps, editable, itemOf }, ctx, a, view, input);

	async function drop(ctx: ActCtx, a: ReplyAdapter, view: DraftView, reason?: string, closeItem = false, part?: Part): Promise<ActResult> {
		if (part === "mail" && closeItem) return fail(400, "bad_request", "메일만 빼기는 답장 안 함과 함께 쓸 수 없어요");
		const mark = a.skip;
		if (closeItem && !(view.can.skip && mark)) return refused(409, "not_supported");
		const guard = editable(view);
		if (guard) return guard;
		const r = await a.drop(view.ref, reason, part);
		if (!r.ok) return fail(409, r.reason.code, r.reason.text);
		if (part === "mail") {
			deps.sender.forget(view.ref);
			const next = await a.get(view.ref);
			await redraw(deps, a, view.ref, next);
			const item = itemOf(next ?? view);
			deps.emit({ kind: "reply", ref: view.ref, item });
			return { status: 200, body: { ok: true, item } };
		}
		const closed = closeItem && mark ? await mark(view.ref, true) : r;
		if (!closed.ok) return fail(409, closed.reason.code, closed.reason.text);
		pick(deps, ctx, a, view, closeItem ? 0 : 3, closeItem ? DRAFT_SKIP : DRAFT_DROP, reason ? { note: reason } : {});
		deps.sender.forget(view.ref);
		deps.cards.close(view.ref);
		return { status: 200, body: { ok: true, item: itemOf((await announce(a, view.ref)) ?? view) } };
	}

	const resolveSend = (ctx: ActCtx, a: ReplyAdapter, view: DraftView, as: ActInput["as"]): Promise<ActResult> => resolveUnsure({ deps, ledger, announce, itemOf, sendPicked }, ctx, a, view, as);

	function undo(view: DraftView): ActResult {
		const r = deps.sender.cancel(view.ref);
		if (r === "late") return refused(409, "already_sending");
		if (r === "none") return refused(409, "not_pending");
		return { status: 200, body: { ok: true, item: itemOf(view) } };
	}

	async function act(input: ActInput, ctx: ActCtx): Promise<ActResult> {
		if (!isActInput(input)) return fail(400, "bad_request", BAD_ACT);
		// An agent caller may only revise; it never writes the owner's word and never sends.
		if (ctx.agent && input.action !== "revise") return refused(403, "owner_only");
		return withRefLock(input.ref, async () => {
			const found = await resolve(input.ref);
			if (!found) return fail(404, "unknown_ref", "그 초안을 찾지 못했어요");
			if ("card" in found) return toBot(deps, ctx, found.card, input);
			const card = cardOf(deps.cards.open(), input.ref, ctx.notice);
			const conv = card?.conv ?? deps.cards.convOf?.(input.ref);
			const a = found.adapter, view = conv ? { ...found.view, conv } : found.view;
			const shown = input.hash ?? (SENDS.has(input.action) ? (card?.hash ?? "") : undefined);
			const old = await stale(a, view, shown === undefined ? input : { ...input, hash: shown });
			if (old) return old;
			switch (input.action) {
				case "send": return send(ctx, a, view, input);
				case "revise": return revise(ctx, a, view, input);
				case "edit":
				case "save": return edit(ctx, a, view, input);
				case "drop": return drop(ctx, a, view, input.change?.trim() || undefined, false, input.part);
				case "skip": return drop(ctx, a, view, input.change?.trim() || undefined, true, input.part);
				case "restore": return restore({ announce, itemOf }, a, view, input.reopen === true);
				case "retry": return retry(ctx, a, view, input);
				case "resolve": return resolveSend(ctx, a, view, input.as);
				case "forget": return forgetSend({ deps, itemOf }, view);
				case "learn-scope":
				case "learn-once":
				case "learn-keep": return flipLesson({ deps, itemOf }, a, view, input);
				default: return undo(view);
			}
		});
	}

	return {
		act,
		held,
		sendState: (ref: string): SendResult["state"] | undefined => ledger(ref)?.state,
		cancel: (ref: string): "cancelled" | "late" | "none" => deps.sender.cancel(ref),
		forget: (ref: string): boolean => deps.sender.forget(ref),
		notify: (ref: string): void => {
			deps.emit({ kind: "reply", ref });
			void known(ref).then(k => k && deps.emit({ kind: "reply", ref, item: itemOf(k.view) }), e => deps.log(`reply ${ref}: notify view failed: ${(e as Error).message}`));
		},
		confirm: (input: { ref: string }, ctx: ActCtx): Promise<ActResult> => withRefLock(input.ref, async () => confirm({ deps, found: await resolve(input.ref), unsendable, itemOf }, input.ref, ctx)),
		revising: (ref: string): boolean => revising.has(ref),
		handled: (input: { ref: string; why: string }): Promise<ActResult> => withRefLock(input.ref, async () => handled({ deps, found: await resolve(input.ref), editable, announce, itemOf }, input)),
		prove: (ref: string) => withRefLock(ref, () => proveRef({ deps, known, ledger, announce }, ref)),
		/** A 고치기 form posted as one (Discord's; the reply clarity design, amendment A): the owner's own text is saved first, then his words, if any,
		 * revise that saved version. A failed save revises nothing. */
		async amend(input: { ref: string; text: string; change?: string; part?: Part }, ctx: ActCtx): Promise<ActResult> {
			const part = input.part ? { part: input.part } : {};
			const saved = await act({ ref: input.ref, action: "edit", text: input.text, ...part }, ctx);
			const change = input.change?.trim();
			return saved.body.ok && change ? act({ ref: input.ref, action: "revise", change, ...part }, ctx) : saved;
		},
		/** The card text of `ref` built from its store now (a held approval card is shown with it, hub/approval-queue.ts), or undefined when no store knows `ref`. */
		async ask(ref: string): Promise<string | undefined> {
			const found = await resolve(ref);
			return found && "view" in found ? found.adapter.ask(ref) : undefined;
		},
		knows: (ref: string): boolean => deps.adapters.some(a => a.target(ref)),
		/** One reply as every surface shows it (Discord's 고치기 form reads its text), or undefined when no store knows `ref`. */
		async view(ref: string): Promise<ReplyItem | undefined> {
			const found = await resolve(ref);
			return found && "view" in found ? itemOf(found.view) : undefined;
		},
		/** List mode: one result per item, in order; hand-written cards of one conversation go to the bot as one message. */
		async batch(items: unknown[], ctx: ActCtx) {
			if (!Array.isArray(items) || !items.length || items.length > 100) return { status: 400, body: { ok: false, code: "bad_request", error: "items는 1개에서 100개 사이여야 해요" } };
			const results: { ref: string; ok: boolean; code?: string; error?: string; item?: ReplyItem }[] = [];
			const forBot: BotBatch = new Map();
			for (const it of items) {
				if (!isActInput(it)) { results.push({ ref: refOf(it), ok: false, code: "bad_request", error: BAD_ACT }); continue; }
				const found = !ctx.agent ? await resolve(it.ref) : undefined;
				const line = found && "card" in found ? cardAnswer(found.card, it) : undefined;
				if (found && "card" in found && line) {
					const conv = forBot.get(found.card.conv) ?? { lines: [], refs: [] };
					forBot.set(found.card.conv, { lines: [...conv.lines, line], refs: [...conv.refs, { at: results.length, ref: found.card.ref, closes: answers(it), drop: it.action === "drop" }] });
					results.push({ ref: it.ref, ok: true });
					continue;
				}
				const r = await act(it, ctx);
				results.push(r.body.ok ? { ref: it.ref, ok: true, ...(r.body.item ? { item: r.body.item } : {}) } : { ref: it.ref, ok: false, code: r.body.code, error: r.body.error });
			}
			await cardsToBot(deps, forBot, results, ctx.agent === true);
			return { status: 200, body: { results } };
		},
		/** Every reply every surface shows: the adapters' drafts with their sends, then the hand-written cards. A draft with an open card is in the
		 * card's conversation and names its notice (as `act` places its pick), so a typed answer or the model's marker there finds it. */
		list: (): Promise<ReplyItem[]> => listAll({ deps, known, itemOf, ledger }),
		settleOwed: (): Promise<number> => settleOwed({ deps, known, ledger, revising }),
		/** The open cards of conversation `conv`, as stored (no list needed): what a typed answer and the model's marker there may name. */
		open: (conv: string): OpenCard[] => deps.cards.open().filter(c => c.conv === conv),
		/** Resolves when every running revise has finished (tests, shutdown). */
		idle: async () => {
			while (running.size) await Promise.all([...running]);
		},
	};
}

// A hand-written card has no store here: its answer is one message to the bot, as the card's own numbered answer would be. The model's own
// revise marker on such a card goes the same way, as its 2) 고치기 line. The owner's 보내기 or 보내지 않기 answers it: the card closes, so the
// conversation's held approval card comes up. The model's own markers (surface chat) are never the owner's word on the page: its [drop] only
// closes the card (echoed back as a 결정 답 line it read as the owner's press and dropped the card again, six times in one conversation,
// 2026-11-23), and its [revise] goes to the bot as the agent's line, shown as the bot's and not as a message the owner wrote.
const answers = (input: ActInput): boolean => input.action === "send" || input.action === "drop";
// False when the card's conversation cannot take the answer any more (a work channel or mail that is gone); the cause stays in hub.log.
const tellBot = (deps: ReplyDeps, conv: string, text: string, agent: boolean): Promise<boolean> =>
	deps.toBot(conv, text, agent).then(
		() => true,
		(e: unknown) => (deps.log(`reply: answer to ${conv} not delivered: ${e instanceof Error ? e.message : String(e)}`), false),
	);
// List mode's hand-written cards: one message per conversation. Unreached, a card's send or revise fails while its drop still closes it.
type BotBatch = Map<string, { lines: string[]; refs: { at: number; ref: string; closes: boolean; drop: boolean }[] }>;
async function cardsToBot(deps: ReplyDeps, forBot: BotBatch, results: { ref: string; ok: boolean; code?: string; error?: string }[], agent: boolean): Promise<void> {
	for (const [conv, { lines, refs }] of forBot) {
		const reached = await tellBot(deps, conv, lines.join("\n"), agent);
		for (const { at, ref, closes, drop } of refs) {
			if (!reached && !drop) results[at] = { ref: results[at]!.ref, ok: false, code: "unreachable", error: reasonOf("unreachable").text };
			else if (closes) deps.cards.close(ref);
		}
	}
}
async function toBot(deps: ReplyDeps, ctx: ActCtx, card: OpenCard, input: ActInput): Promise<ActResult> {
	if (ctx.agent && input.action !== "revise") return refused(403, "owner_only");
	const line = cardAnswer(card, input);
	if (!line) return refused(409, "not_supported");
	const marker = ctx.surface === "chat";
	const reached = marker && input.action === "drop" ? true : await tellBot(deps, card.conv, line, ctx.agent === true || marker);
	// The owner's 보내지 않기 always closes the card, even when its conversation is gone.
	if (!reached && input.action !== "drop") return refused(409, "unreachable");
	if (answers(input)) deps.cards.close(card.ref);
	return { status: 200, body: { ok: true } };
}

/** The bot's `[handled <ref>] <why>` (hub/reply-chat.ts): the card's work was done outside dotz, so its cards close showing `why` and a stored draft is
 * dropped with it. Nothing is sent and no owner word is written: the one card act an agent may take besides a revise. */
async function handled(c: { deps: ReplyDeps; found: Resolved | undefined; editable: (v: DraftView) => ActResult | undefined; announce: (a: ReplyAdapter, ref: string) => Promise<DraftView | undefined>; itemOf: (v: DraftView) => ReplyItem }, input: { ref: string; why: string }): Promise<ActResult> {
	const why = input.why?.replace(/\s+/g, " ").trim();
	if (!why) return fail(400, "bad_request", "왜 닫는지 적어 주세요");
	if (!c.found) return fail(404, "unknown_ref", "그 초안을 찾지 못했어요");
	const label = `${HANDLED_LABEL}: ${why}`;
	if ("card" in c.found) {
		c.deps.cards.close(c.found.card.ref, label);
		return { status: 200, body: { ok: true } };
	}
	const { adapter, view } = c.found;
	const guard = c.editable(view);
	if (guard) return guard;
	const r = await adapter.drop(input.ref, why);
	if (!r.ok) return fail(409, r.reason.code, r.reason.text);
	c.deps.sender.forget(input.ref);
	c.deps.cards.close(input.ref, label);
	return { status: 200, body: { ok: true, item: c.itemOf((await c.announce(adapter, input.ref)) ?? view) } };
}

async function restore(c: { announce: (a: ReplyAdapter, ref: string) => Promise<DraftView | undefined>; itemOf: (v: DraftView) => ReplyItem }, a: ReplyAdapter, view: DraftView, reopenItem: boolean): Promise<ActResult> {
	if (view.draft.state !== "dropped") return refused(409, "not_pending");
	const r = await a.restore(view.ref);
	if (!r.ok) return fail(409, r.reason.code, r.reason.text);
	const reopened = reopenItem && a.skip ? await a.skip(view.ref, false) : r;
	if (!reopened.ok) return fail(409, reopened.reason.code, reopened.reason.text);
	return { status: 200, body: { ok: true, item: c.itemOf((await c.announce(a, view.ref)) ?? view) } };
}

/** What the card says it learned, turned to another scope, once or kept: allowed on any draft state, since the lesson outlives the draft. */
async function flipLesson(c: { deps: ReplyDeps; itemOf: (v: DraftView) => ReplyItem }, a: ReplyAdapter, view: DraftView, input: ActInput): Promise<ActResult> {
	const to: LearnFlip | undefined = input.action === "learn-once" ? { once: true } : input.action === "learn-keep" ? { keep: true } : input.scope ? { scope: input.scope } : undefined;
	if (!to) return fail(400, "bad_request", "어느 범위로 바꿀지 적어 주세요 (scope)");
	const learnt = await c.deps.learning.flip(view.ref, to);
	if (!learnt) return fail(404, "unknown_ref", "이 카드에서 배운 것이 없어요");
	const next = (await a.get(view.ref)) ?? view;
	await redraw(c.deps, a, view.ref, next, learnt.text);
	const item = c.itemOf(next);
	c.deps.emit({ kind: "reply", ref: view.ref, item });
	return { status: 200, body: { ok: true, item } };
}

type Resolved = { adapter: ReplyAdapter; view: DraftView } | { card: OpenCard };
const OWED = new Set(["failed", "unsure"]);
const owes = (v: DraftView): boolean => v.draft.state === "pending" || v.mailLeft === true;
function itemFor(v: DraftView, last: SendResult | undefined, revising: boolean, now: number, learnt: Learnt | undefined): ReplyItem {
	const { sent, mailLeft: _m, ...view } = v;
	const held = sendOf(!owes(v) && OWED.has(last?.state ?? "") ? undefined : last, now);
	const send = (held && v.draft.state !== "pending" && (held.state === "failed" || held.state === "unsure") ? { ...held, actions: v.mailLeft ? ((held.state === "unsure" ? ["resolve_sent", "open_channel", "send-mail"] : ["send-mail"]) as OwnerAction[]) : [] } : held) ?? (sent && { state: "sent" as const, at: sent.at, how: sent.how, today: sinceMidnight(sent.at, now), actions: [] });
	const back = last?.state === "back" && last.cause === "restart" && v.draft.state === "pending" ? { at: last.at, cause: "restart" as const } : undefined;
	return { ...view, draft: { ...view.draft, hash: approvalHash(view), ...(revising ? { revising: true as const } : {}), ...(learnt ? { learned: { state: learnt.state, text: learnt.text, scope: learnt.scope, scopes: learnt.scopes } } : {}) }, ...(send ? { send, why: "reason" in send ? send.reason.text : view.why } : {}), ...(back && !send ? { back } : {}) };
}
const MAIL_LEFT_TEXT = "답글은 올라갔지만 함께 보낼 메일은 아직 보내지 않았어요";
async function resolveUnsure(
	c: { deps: ReplyDeps; ledger: (ref: string) => SendResult | undefined; announce: (a: ReplyAdapter, ref: string) => Promise<DraftView | undefined>; itemOf: (v: DraftView) => ReplyItem; sendPicked: (ctx: ActCtx, a: ReplyAdapter, view: DraftView, action: keyof typeof SEND_LABEL, extra?: Partial<SendJob>) => ActResult },
	ctx: ActCtx,
	a: ReplyAdapter,
	view: DraftView,
	as: ActInput["as"],
): Promise<ActResult> {
	if (c.ledger(view.ref)?.state !== "unsure") return refused(409, "not_pending");
	if (as === "sent") {
		if (view.draft.state !== "pending" && !view.mailLeft) {
			c.deps.sender.forget(view.ref), c.deps.cards.close(view.ref);
			return { status: 200, body: { ok: true, item: c.itemOf((await c.announce(a, view.ref)) ?? view) } };
		}
		const r = await a.markSent(view.ref);
		if (!r.ok) return fail(409, r.reason.code, r.reason.text);
		const refreshed = await a.get(view.ref);
		if (refreshed?.mailLeft) {
			c.deps.sender.settle(job(a, view, "send"), "failed", MAIL_LEFT_TEXT);
			c.deps.recordText?.(view.conv, "나갔어요");
			return { status: 200, body: { ok: true, item: c.itemOf((await c.announce(a, view.ref)) ?? refreshed) } };
		}
		c.deps.sender.settle(job(a, view, view.mailLeft ? "send-mail" : "send"), "sent");
		c.deps.recordText?.(view.conv, "나갔어요");
		c.deps.cards.close(view.ref);
		return { status: 200, body: { ok: true, item: c.itemOf((await c.announce(a, view.ref)) ?? view) } };
	}
	if (as !== "retry") return fail(400, "bad_request", "as는 sent 또는 retry여야 해요");
	// The owner decided again after 확인 필요: a fresh 보내기, and the send may go out again (force).
	if (view.draft.state !== "pending") return refused(409, view.draft.state === "sent" ? "already_sent" : "not_pending");
	return c.sendPicked(ctx, a, view, c.ledger(view.ref)?.action ?? "send", { force: true });
}
async function proveRef(
	c: { deps: ReplyDeps; known: (ref: string) => Promise<{ adapter: ReplyAdapter; view: DraftView } | undefined>; ledger: (ref: string) => SendResult | undefined; announce: (a: ReplyAdapter, ref: string) => Promise<DraftView | undefined> },
	ref: string,
): Promise<{ ok: true; state: "sent" | "unknown"; how?: "external" | "proved"; at?: number; checked: true; query?: string }> {
	const found = await c.known(ref);
	if (!found) return { ok: true, state: "unknown", checked: true };
	const rawTo = found.view.kind === "mail" || found.view.kind === "webmail" ? found.view.draft.to : found.view.mailLeft ? found.view.draft.mail?.to : undefined;
	const addr = rawTo ? (/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/.exec(rawTo)?.[0] ?? rawTo.trim()) : undefined;
	const query = addr ? `in:sent to:${addr}` : undefined;
	const wasUnsure = c.ledger(ref)?.state === "unsure";
	let state = (await found.adapter.prove?.(ref, { unsure: wasUnsure }).catch(e => (c.deps.log(`reply ${ref}: prove failed: ${(e as Error).message}`), "unknown" as const))) ?? "unknown";
	let ridingAt: number | undefined;
	if (state !== "sent" && found.view.mailLeft && found.view.draft.mail?.ref) {
		const mailKnown = await c.known(found.view.draft.mail.ref);
		if (mailKnown) {
			state = (await mailKnown.adapter.prove?.(mailKnown.view.ref, { unsure: false }).catch(e => (c.deps.log(`reply ${ref}: riding mail prove failed: ${(e as Error).message}`), "unknown" as const))) ?? "unknown";
			if (state === "sent") ridingAt = (await mailKnown.adapter.get(mailKnown.view.ref))?.sent?.at ?? Date.now();
		}
	}
	if (state !== "sent") return { ok: true, state: "unknown", checked: true, ...(query ? { query } : {}) };
	if (wasUnsure) {
		const last = c.ledger(ref)!;
		c.deps.sender.settle(job(found.adapter, found.view, last.action ?? "send"), "sent");
		c.deps.cards.close(ref);
		c.deps.settle?.();
		const view = await c.announce(found.adapter, ref);
		const at = ridingAt ?? view?.sent?.at ?? c.ledger(ref)?.at ?? Date.now();
		return { ok: true, state: "sent", how: ridingAt !== undefined ? "external" : "proved", at, checked: true, ...(query ? { query } : {}) };
	}
	c.deps.sender.forget(ref);
	c.deps.cards.close(ref);
	c.deps.settle?.();
	const view = (await c.announce(found.adapter, ref)) ?? found.view;
	const how: "external" | "proved" = ridingAt !== undefined || view.sent?.how === "external" || view.draft.state === "closed" ? "external" : "proved";
	const at = ridingAt ?? view.sent?.at ?? Date.now();
	return { ok: true, state: "sent", how, at, checked: true, ...(query ? { query } : {}) };
}

type Settler = { deps: ReplyDeps; known: (ref: string) => Promise<{ view: DraftView } | undefined>; ledger: (ref: string) => SendResult | undefined; revising: Set<string> };
async function settleOwed(c: Settler): Promise<number> {
	let n = 0;
	for (const ref of new Set(c.deps.sender.results().map(r => r.ref))) {
		if (!OWED.has(c.ledger(ref)?.state ?? "") || c.revising.has(ref)) continue;
		const found = await c.known(ref).catch(e => (c.deps.log(`reply settle of ${ref} failed: ${(e as Error).message}`), undefined));
		if (found && !owes(found.view) && c.deps.sender.forget(ref)) n++;
	}
	return n;
}
type Lister = { deps: ReplyDeps; known: (ref: string) => Promise<{ view: DraftView } | undefined>; itemOf: (v: DraftView) => ReplyItem; ledger: (ref: string) => SendResult | undefined };
async function listAll(c: Lister): Promise<ReplyItem[]> {
	const { deps } = c, now = deps.now?.() ?? Date.now();
	const views = (await Promise.all(deps.adapters.map(a => a.list().catch(e => (deps.log(`reply list of ${a.kind} failed: ${(e as Error).message}`), [] as DraftView[]))))).flat();
	const open = deps.cards.open();
	const listed = new Set(views.map(v => v.ref));
	const owed = deps.sender.results().filter(r => OWED.has(c.ledger(r.ref)?.state ?? "")).map(r => r.ref);
	const more = [...new Set([...owed, ...open.map(x => x.ref)])].filter(ref => !listed.has(ref));
	const landed = deps.sender.results().filter(r => r.state === "sent" && sinceMidnight(r.at, now)).map(r => r.ref).filter(ref => !listed.has(ref) && !more.includes(ref));
	const viewOf = (ref: string) => c.known(ref).then(k => k?.view, e => (deps.log(`reply view of ${ref} failed: ${(e as Error).message}`), undefined));
	const extra = await Promise.all(more.map(viewOf));
	const back = (await Promise.all(landed.map(viewOf))).filter(v => v?.draft.state === "sent");
	const found = [...views, ...extra.flatMap(v => v ?? []), ...back.flatMap(v => v ?? [])];
	const left = found.filter(v => !owes(v) && OWED.has(c.ledger(v.ref)?.state ?? ""));
	const all = found.filter(v => !left.includes(v) || v.sent !== undefined || open.some(x => x.ref === v.ref));
	const known = new Set(all.map(v => v.ref));
	if (left.length || all.some(v => v.draft.state !== "pending" && open.some(x => x.ref === v.ref))) deps.settle?.();
	const shown = all.map(v => {
		const card = open.find(x => x.ref === v.ref);
		return card ? { ...c.itemOf({ ...v, conv: card.conv }), notice: card.notice } : c.itemOf(v);
	});
	return [...shown.filter(i => i.notice !== undefined || i.send?.state !== "sent" || i.send.today), ...open.filter(x => !known.has(x.ref)).map(x => cardItem(x, now))];
}
const confirmHead = (v: DraftView): string => `보낼까요? → ${v.draft.toLabel} ${v.draft.to}: "${draftHead(v.draft.text)}"`;
/** A send the model read from the owner's words sends nothing (the reply intent design, 4.3): the draft's card is drawn again from its store at the
 * bottom of its conversation, headed 보낼까요? with the recipient and the start of the text and bound to the version it shows. Its 보내기 is the owner's,
 * refused `changed` once the draft moved. A hand-written card is posted again as it is: its bot is not told to send on the model's reading. */
async function confirm(c: { deps: ReplyDeps; found: Resolved | undefined; unsendable: (v: DraftView) => ActResult | undefined; itemOf: (v: DraftView) => ReplyItem }, ref: string, ctx: ActCtx): Promise<ActResult> {
	const { deps, found } = c;
	if (!found) return fail(404, "unknown_ref", "그 초안을 찾지 못했어요");
	const why = ctx.owner ? ` for owner msg ${ctx.owner.mid}` : "";
	if ("card" in found) {
		await deps.cards.repost(ref, undefined, found.card.hash);
		deps.log(`reply ${ref}: hand-written card posted again to confirm${why}`);
		return { status: 200, body: { ok: true } };
	}
	const card = cardOf(deps.cards.open(), ref, ctx.notice);
	const view = card ? { ...found.view, conv: card.conv } : found.view;
	const no = c.unsendable(view);
	if (no) return no;
	const text = await found.adapter.ask(ref, confirmHead(view));
	if (!text) return refused(409, "not_supported");
	const item = c.itemOf(view);
	await deps.cards.repost(ref, text, item.draft.hash);
	deps.emit({ kind: "reply", ref, item });
	deps.log(`reply ${ref}: confirm card posted${why} "${draftHead(view.draft.text)}" hash ${item.draft.hash}`);
	return { status: 200, body: { ok: true, item } };
}

function cardAnswer(card: OpenCard, input: ActInput): string | undefined {
	const q = card.title;
	if (input.action === "send") return `결정 답: ${q} → 1) 보내기`;
	if (input.action === "drop") return `결정 답: ${q} → 3) 보내지 않기`;
	if (input.action === "revise" && input.change?.trim()) return `결정 답: ${q} → 2) 고치기 - ${input.change.trim()}`;
	return undefined;
}

function cardItem(c: OpenCard, at: number): ReplyItem {
	const kind: ReplyKind = "card";
	const d = c.draft;
	const draft = d ? { toLabel: d.toLabel, to: d.to, ...(d.cc?.length ? { cc: d.cc } : {}), ...(d.subject ? { subject: d.subject } : {}), text: d.body, ...(d.attachments?.length ? { attachments: d.attachments.map(f => ({ name: f.name, ...(f.size ? { size: f.size } : {}) })) } : {}) } : { toLabel: "", to: "", text: "" };
	return { item: `card:${c.conv}|${c.ref}`, ref: c.ref, kind, app: "card", label: c.title, conv: c.conv, notice: c.notice, at, can: { send: true, revise: true, edit: false, drop: true, restore: false }, draft: { state: "pending", ...draft } };
}

let live: ReturnType<typeof createReplyActions> | undefined;
// The cards open in conversation `conv` (hub/outbound.ts convOfTarget of a chat target), read from the stored cards: what a turn's note and the
// orchestrator's marker line may name, right after a restart too.
export const openRefsOf = (conv: string): string[] => live?.open(conv).map(c => c.ref) ?? [];
/** The live instance, for modules the wiring imports (late binding, like setRefHandled in hub/outbound.ts); undefined in tests that build a surface alone. */
export const useReplies = () => live;
export const setReplies = (r: ReturnType<typeof createReplyActions> | undefined): void => void (live = r);
