// Approval-gated KakaoTalk reply. A reply is a draft the owner approves in the gateway; only then is it sent, and only by UI automation
// of the KakaoTalk app by macOS Accessibility (room.jxa.js).
// One send is a bounded ladder (one try, an in-place retry, a reopened window, a deeper list read, KakaoTalk to the front) and each rung
// re-verifies the room before anything is typed. A pressed 전송 is confirmed from KakaoTalk's own database and never pressed twice. Text
// dotz itself left in a room's input is recognized (kakao/input.json) and cleared; the owner's own draft is never touched.
// There is no Kakao message API, HTTP or private-protocol path in this module.
import { randomBytes } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BoundedMap } from "../bounded.ts";
import { claimHolder, claimSend, claimToken, keepClaimToken } from "../draft-claim.ts";
import { claimLearned } from "../edit-learned.ts";
import { withLock } from "../file-lock.ts";
import { readState } from "../statefile.ts";
import { approvalHash, draftApprovalBlock, draftVerdict, type DraftVerdict, SPENT_REFUSED, WAITING_REFUSED } from "../draft-approval.ts";
import { ownerLint } from "../reply-draft.ts";
import { reasonOf } from "../reply-reasons.ts";
import type { DraftView } from "../reply-types.ts";
import { type Confirmer, dbConfirmer, dbPreview } from "./confirm.ts";
import { writePrivate } from "./creds.ts";
import { draftParts } from "./draft.ts";
import { type AxStep, axSend, closeWindow, type Focus, type FoundRow, normalizeTitle, openRoom, previewSame, REFUSE, type RoomFact, sameText, type SendOut, twinsOf } from "./room.ts";
import { KAKAO_BUNDLE, type KakaoPaths, type Runner } from "./types.ts";

export type DraftStatus = "pending" | "sent" | "dropped" | "stale" | "answered";
// tokens: what the one model call behind the draft used (estimated = counted from characters, not reported by the model).
export type DraftTokens = { in: number; out: number; estimated?: true };
// unconfirmed: the 전송 button was pressed but the send was not confirmed; the draft counts as sent so it is never sent again.
// sentParts: how many parts of the text (draft.ts draftParts) are already in the room; a retry sends only the rest, so no part goes twice.
// intent: a message the owner asked for himself ("내일 7시로 미루자고 정중하게"), not a reply to the room's last message.
// pressing: written before a part is typed and cleared once its outcome is known. Still there on the next send means the sender died at the
// press: the database decides whether that part went out, and it is never pressed again on a guess.
export type Pressing = { part: number; text: string; at: number };
// replaces: the code of the draft this one replaced (a revise). editedFrom: the model's text before the owner's first direct edit (editDraft),
// never overwritten. own: a message the owner typed himself; its send skips the newer-incoming-message check, as a typed send does.
export type Draft = { code: string; chatId: string; roomName: string; text: string; basisLogId: string; created: string; status: DraftStatus; sentAt?: string; tokens?: DraftTokens; unconfirmed?: true; sentParts?: number; intent?: string; pressing?: Pressing; replaces?: string; editedFrom?: string; own?: true; closedAt?: string; closedHow?: "external"; /** What the draft-time lint still found after one retry (design 3.6), shown on the card. */ notes?: string[] };
export type OwnMsg = { logId: string; text: string; sentAt: number };
// `later`: how the idle close of a kept window is scheduled (tests pass their own; the default is an unref'd timer). `sleep`: how a
// confirmation poll waits (tests pass the fake clock). `confirm`: whether a pressed text reached the database; without it an install's own
// database is asked through confirm.ts, and when there is none the press result stands.
export type SendDeps = { paths: KakaoPaths; runner: Runner; now?: () => number; later?: (fn: () => void, ms: number) => void; sleep?: (ms: number) => Promise<void>; confirm?: Confirmer; recentOwn?: (chatId: string) => Promise<OwnMsg[]> };
// ms: wall time of each phase of one send; ax: every Accessibility step of it (room.ts AxStep) with its time and, where it failed, the exact
// failing step. Both are kept on the send record (sends.json), so a slow or failed send can be read from data.
export type SendMs = { front: number; pick: number; send: number; total: number; keep?: true };
// Recovery is which rung of the ladder an attempt was: the first try, an in-place retry, a reopened window, a deeper list read, or
// KakaoTalk brought to the front (last resort). `left`: what the room's input still held after the attempt (our text, recorded per room).
export type Recovery = "none" | "retry" | "reopen" | "deep" | "front";
export type SendAttempt = { n: number; recovery: Recovery; ok: boolean; state: "sent" | "failed" | "unconfirmed"; reason?: string; ms: number; ax: AxStep[]; at: number; left?: string };
// focus: kept on the send record only when the send had to open the KakaoTalk list window (room.ts Focus). `ax`: the steps of the attempt
// that ended the send (a recovered send keeps its earlier attempts under `attempts`).
// A send that did not end as sent says whether anything may be in the room (`sent`, by the KakaoTalk table of the reply design's failure
// taxonomy) and why (`code`, a reason code of hub/reply-reasons.ts): "no" nothing went out, "maybe" it may have, "partial" `done` of `total`
// parts are in the room and the failing part is judged by its code. `reason` stays the plain sentence the surfaces show today.
type SendCode = "gone" | "changed" | "not_pending" | "needs_resolve" | "already_sent" | "already_sending" | "interrupted" | "press_unconfirmed" | "state_write" | "empty" | "too_long" | "placeholder" | "not_approved" | "app_not_ready" | "stale" | "input_busy" | "room_unknown" | "lease_held" | "lease_unknown";
export type SendResult = { ok: boolean; reason?: string; sent?: "no" | "maybe" | "partial"; code?: SendCode; done?: number; total?: number; ms?: SendMs; ax?: AxStep[]; focus?: Focus; unconfirmed?: true; attempts?: SendAttempt[] };

// One KakaoTalk message (a typed send, one part of a draft) and a whole draft of several parts.
const MAX_TEXT = 1000;
const MAX_DRAFT_TEXT = 3000;
// Why a draft text cannot be sent (empty, a part over MAX_TEXT, the whole over MAX_DRAFT_TEXT), else undefined.
export const draftTextError = (text: string): string | undefined =>
	!text.trim() ? "답장 글이 비어 있어요" : [...text].length > MAX_DRAFT_TEXT ? `답장은 모두 합쳐 ${MAX_DRAFT_TEXT}자까지예요` : draftParts(text).some(p => [...p].length > MAX_TEXT) ? `메시지 하나는 ${MAX_TEXT}자까지예요` : undefined;
const textCode = (text: string): SendCode => (text.trim() ? "too_long" : "empty");
const MAX_DRAFTS = 200;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** The shape of a draft code newCode() makes. */
export const KAKAO_CODE = new RegExp(`^K[${ALPHABET}]{4}$`);

const nowMs = (d: SendDeps) => (d.now ?? Date.now)();

// Not hub/config.ts's log: that module refuses to load outside a configured hub, and the send CLI (also a second sender in another process) must not need it.
const noteDamage = (paths: KakaoPaths) => (line: string) => {
	try {
		appendFileSync(join(paths.dataDir, "hub.log"), `${new Date().toISOString()} ${line}\n`);
	} catch {
		// a log that cannot be written must not fail the read
	}
};

export function readDrafts(paths: KakaoPaths): Draft[] {
	const read = readState(paths.drafts, noteDamage(paths));
	return read.state === "ok" && Array.isArray(read.value) ? read.value.filter(d => d && typeof d.code === "string" && typeof d.chatId === "string") : [];
}

const writeDrafts = (paths: KakaoPaths, list: Draft[]) => writePrivate(paths.drafts, `${JSON.stringify(list.slice(-MAX_DRAFTS), null, 1)}\n`);
const lockDrafts = <T>(paths: KakaoPaths, fn: () => T): T => withLock(paths.drafts, "카카오톡 초안 저장소", fn);

/** Marks sent draft `code` as taken for learning the owner's edit, in `edit-learned.json` beside the drafts file (claimLearned): true for the one caller that marks it, false when it is gone, not sent or already marked. */
export function claimEditLearned(paths: KakaoPaths, code: string): boolean {
	const d = readDrafts(paths).find(x => x.code === code), file = join(dirname(paths.drafts), "edit-learned.json");
	return d?.status === "sent" && claimLearned(file, `${d.code}:${d.created}`, marks => writePrivate(file, `${JSON.stringify(marks)}\n`));
}

export async function listDrafts(deps: SendDeps): Promise<Draft[]> {
	return readDrafts(deps.paths);
}

function newCode(taken: Set<string>): string {
	for (;;) {
		const code = `K${Array.from(randomBytes(4), (b: number) => ALPHABET[b % 32]).join("")}`;
		if (!taken.has(code)) return code;
	}
}

export async function createDraft(input: { chatId: string; roomName: string; text: string; basisLogId: string; tokens?: DraftTokens; intent?: string; replaces?: string; own?: true; notes?: string[] }, deps: SendDeps): Promise<Draft> {
	const bad = draftTextError(input.text);
	if (bad) throw new Error(bad);
	if (!input.chatId || !input.roomName.trim()) throw new Error("대화방 정보가 비어 있어요");
	if (input.roomName.trim() === "(unknown)") throw new Error("이름을 알 수 없는 대화방이라 화면 자동화로 찾을 수 없어요");
	return lockDrafts(deps.paths, () => {
		const list = readDrafts(deps.paths);
		for (const d of list) if (d.chatId === input.chatId && d.status === "pending") d.status = "stale";
		const draft: Draft = { code: newCode(new Set(list.map(d => d.code))), ...input, created: new Date(nowMs(deps)).toISOString(), status: "pending" };
		writeDrafts(deps.paths, [...list, draft]);
		return draft;
	});
}

export function draftBlock(d: Draft): string {
	return draftApprovalBlock({ to: d.roomName, toLabel: "대화방", body: d.text, ref: d.code, question: "카톡 답장 보낼까요?", skip: true });
}

const ms = (ts: string) => Date.parse(ts);

type Verdict = "approved" | "cancelled" | "none" | "waiting" | "spent";

const VERDICT_OF: Record<DraftVerdict["verdict"], Verdict> = { send: "approved", edit: "cancelled", drop: "cancelled", skip: "cancelled", "send-main": "none", "send-main-as-is": "none", "send-mail": "none", "send-mail-as-is": "none", own: "none", "send-as-is": "approved", undo: "none", none: "none", changed: "none", waiting: "waiting", spent: "spent" };

const STATE: Record<string, DraftView["draft"]["state"]> = { pending: "pending", dropped: "dropped", stale: "stale", sent: "sent" };
/** A room draft as the one reply flow shows it (hub/kakao/reply-adapter.ts): the view its cards draw and its approvalHash reads; `drafts` holds the one it replaced. */
export function kakaoView(d: Draft, drafts: Draft[]): DraftView {
	const pending = d.status === "pending";
	const before = d.replaces ? drafts.find(x => x.code === d.replaces) : undefined;
	const fixed = (d.sentParts ?? 0) > 0;
	const parts = draftParts(d.text);
	return {
		item: `kakao:${d.chatId}`,
		ref: d.code,
		kind: "kakao",
		app: "kakao",
		label: d.roomName,
		conv: `kakao:${d.chatId}`,
		at: Date.parse(d.created) || 0,
		can: { send: pending, revise: pending && !fixed, edit: pending && !fixed, drop: pending && !fixed, restore: d.status === "dropped" },
		draft: {
			state: d.status === "sent" && d.unconfirmed ? "pending" : (STATE[d.status] ?? "closed"),
			toLabel: "대화방",
			to: d.roomName,
			text: d.text,
			...(parts.length > 1 ? { parts } : {}),
			...(d.sentParts ? { sentParts: d.sentParts } : {}),
			...(d.notes?.length ? { notes: d.notes } : {}),
			...(before ? { replaces: { ref: before.code, text: before.text } } : {}),
			...(d.editedFrom !== undefined ? { edited: true as const } : {}),
		},
	};
}

function rawVerdict(d: Draft, paths: KakaoPaths): DraftVerdict {
	return draftVerdict(paths.inbox, d.code, ms(d.created), approvalHash(kakaoView(d, readDrafts(paths))));
}
function verdict(d: Draft, paths: KakaoPaths): Verdict {
	return VERDICT_OF[rawVerdict(d, paths).verdict];
}

export async function approval(code: string, deps: SendDeps): Promise<boolean> {
	const d = readDrafts(deps.paths).find(x => x.code === code);
	return d ? verdict(d, deps.paths) === "approved" : false;
}

const updateDraftStatus = (paths: KakaoPaths, code: string, status: DraftStatus, extra: Partial<Draft> = {}) =>
	writeDrafts(paths, readDrafts(paths).map(d => (d.code === code ? { ...d, ...extra, status } : d)));

const setStatus = (paths: KakaoPaths, code: string, status: DraftStatus, extra: Partial<Draft> = {}) =>
	lockDrafts(paths, () => updateDraftStatus(paths, code, status, extra));

const ownMs = (sentAt: number): number => (sentAt > 1e11 ? sentAt : sentAt * 1000);
const afterDraft = (d: Draft, m: OwnMsg): boolean => {
	const createdMs = Date.parse(d.created);
	if (Number.isFinite(createdMs)) return ownMs(m.sentAt) > createdMs;
	return !d.own && !!d.basisLogId && !!m.logId && newer(m.logId, d.basisLogId);
};

/** Finds a manual owner `fromMe` message after draft `d` (excluding already-confirmed `sentParts`). */
export function hasManualOwnReply(d: Draft, own: readonly OwnMsg[]): OwnMsg | undefined {
	const after = own.filter(m => afterDraft(d, m));
	const confirmed = draftParts(d.text).slice(0, d.sentParts ?? 0);
	return after.findLast(m => { const i = confirmed.findIndex(p => sameText(p, m.text)); return i >= 0 ? (confirmed.splice(i, 1), false) : true; });
}

/** Closes pending (or targeted `code`) drafts in `chatId` answered externally via a newer `fromMe` row; skips in-flight sends. */
export function answerChatDrafts(paths: KakaoPaths, chatId: string, opts: { afterLogId?: string; at?: string; code?: string } = {}): string[] {
	return lockDrafts(paths, () => {
		const list = readDrafts(paths), closed: string[] = [], optAt = opts.at !== undefined ? Date.parse(opts.at) : Number.NaN;
		const next = list.map(d => {
			const hit = opts.code ? d.code === opts.code && (d.status === "pending" || (d.status === "sent" && d.unconfirmed)) : d.chatId === chatId && d.status === "pending";
			if (!hit || claimHolder(claimFile(paths, d.code)) === "live") return d;
			const createdMs = Date.parse(d.created);
			const match = !!opts.code || (opts.at === undefined && opts.afterLogId === undefined) || (Number.isFinite(optAt) && Number.isFinite(createdMs) && createdMs <= optAt) || (!d.own && !!opts.afterLogId && !!d.basisLogId && newer(opts.afterLogId, d.basisLogId));
			if (!match) return d;
			closed.push(d.code);
			const { unconfirmed: _u, pressing: _p, ...rest } = d;
			const closedAt = opts.at && (!Number.isFinite(createdMs) || Date.parse(opts.at) >= createdMs) ? opts.at : new Date().toISOString();
			return { ...rest, status: "answered" as const, closedAt, closedHow: "external" as const };
		});
		if (closed.length) writeDrafts(paths, next);
		return closed;
	});
}

export const newer = (latest: string, basis: string) => (/^\d+$/.test(latest) && /^\d+$/.test(basis) ? BigInt(latest) > BigInt(basis) : latest !== basis);

const sending = new Set<string>();
// Nothing of this send reached the room / it may have.
const refuse = (reason: string, code: SendCode): SendResult => ({ ok: false, reason, sent: "no", code });
const maybe = (reason: string, code: SendCode): SendResult => ({ ok: false, reason, sent: "maybe", code });

// Every send of the gateway (typed, draft, CLI) goes through this chain: one at a time, because they drive the one KakaoTalk list.
let sendChain: Promise<unknown> = Promise.resolve();
const oneAtATime = <T>(job: () => Promise<T>): Promise<T> => {
	const run = sendChain.then(job, job);
	sendChain = run.catch(() => { /* keep the serialized send chain alive after a rejected job */ });
	return run;
};

// The app in front before the send (bundle id), so the owner's screen goes back to it, and whether KakaoTalk shows a window now (only
// then may a send keep its window open). Never throws: a failure only skips the restore and the keeping.
const FRONT_SCRIPT = `tell application "System Events"
set f to bundle identifier of first application process whose frontmost is true
set v to "0"
try
set k to first application process whose bundle identifier is "${KAKAO_BUNDLE}"
if (visible of k) and ((count of windows of k) > 0) then set v to "1"
end try
return f & " " & v
end tell`;
type Front = { id?: string; kakaoShown: boolean; ms: number };
async function frontState(runner: Runner): Promise<Front> {
	const t0 = performance.now();
	const out: Front = { kakaoShown: false, ms: 0 };
	try {
		const r = await runner(["osascript", "-e", FRONT_SCRIPT], { timeoutMs: 5_000 });
		const [id, shown] = r.stdout.trim().split(/\s+/);
		if (r.code === 0 && id && /^[A-Za-z0-9.-]+$/.test(id)) {
			out.id = id;
			out.kakaoShown = shown === "1";
		}
	} catch { /* best-effort frontmost lookup: failure only skips focus restore and window keep */ }
	out.ms = Math.round(performance.now() - t0);
	return out;
}

// A send that kept its chat window open makes the next send of that room skip the row open (the open window is only verified).
// The window is closed again after KEEP_IDLE_MS without a send, in the send queue so it never closes a window under a send.
const KEEP_IDLE_MS = 5 * 60_000;
let warm: { id: string; epoch: number; runner: Runner } | undefined;
let warmEpoch = 0;
export const forgetWarm = () => {
	warm = undefined;
	warmEpoch++;
};
function keepWarm(id: string, deps: SendDeps, name?: string) {
	const epoch = ++warmEpoch;
	warm = { id, epoch, runner: deps.runner };
	const fire = () => {
		void oneAtATime(async () => {
			if (warm?.epoch !== epoch) return;
			warm = undefined;
			await closeWindow(deps.runner, name);
		});
	};
	if (deps.later) deps.later(fire, KEEP_IDLE_MS);
	else (setTimeout(fire, KEEP_IDLE_MS) as { unref?: () => void }).unref?.();
}

// `roomNames` lists every room of the database with its type and member count (kind, members); the send is checked against them.
type RoomNames = () => Promise<RoomFact[]>;

const UNCONFIRMED = "카카오톡 전송 버튼은 눌렀지만 보내졌는지 확인하지 못했어요. 다시 보내지 않았으니 카카오톡에서 확인해 주세요";
const INPUT_WHY: Record<string, string> = {
	no_window: "열린 대화창을 찾지 못해서 보내지 않았어요",
	no_input: "카카오톡 대화창에서 입력창을 찾지 못했어요",
	no_button: "카카오톡 대화창에서 전송 버튼을 찾지 못했어요",
	not_set: "카카오톡 입력창에 글이 들어가지 않아서 보내지 못했어요",
	not_ready: "카카오톡 전송 버튼이 켜지지 않아서 보내지 못했어요",
	stuck: "카카오톡 입력창에 글이 남아 있어서 보내지 못했어요",
	failed: "카카오톡 입력창에 글을 넣지 못했어요",
};
// The owner's own draft in the input is never cleared; it is reported with its first characters, so he knows what to do.
const inputReason = (r: SendOut): string =>
	r.why === "prior_left"
		? `이전에 전송을 누른 글이 입력창에 남아 있어서 이 글은 넣지도 보내지도 않았어요${r.preview ? ` ('${r.preview}')` : ""}. 카카오톡에서 그 글을 보내거나 지운 뒤 다시 보내 주세요`
		: r.why === "owner_text" || r.why === "busy"
		? `카카오톡 입력창에 보내지 않은 글이 있어서 보내지 않았어요${r.preview ? ` ('${r.preview}')` : ""}. 그 글은 지우지 않았어요`
		: (INPUT_WHY[r.why ?? ""] ?? "카카오톡 입력창에 글을 넣지 못했어요");

const kakaoFile = (paths: KakaoPaths, name: string) => join(dirname(paths.drafts), name);
const MAX_SENDS = 200;
const MAX_ATTEMPTS = 8;
// What an attempt left in a room's input: our own text, with the time and whether 전송 was pressed without confirmation. It is how the next
// attempt tells dotz's leftover from the owner's draft.
type Left = { text: string; at: number; pressed?: true };
const readLeft = (paths: KakaoPaths): Record<string, Left> => {
	try {
		const raw = JSON.parse(readFileSync(kakaoFile(paths, "input.json"), "utf8"));
		return raw && typeof raw === "object" ? (raw as Record<string, Left>) : {};
	} catch {
		return {};
	}
};
// A state write that fails is logged and answered false: the send then ends as state_write (it may have gone out) once it pressed.
const writeState = (paths: KakaoPaths, name: string, text: string): boolean => {
	try {
		writePrivate(kakaoFile(paths, name), text);
		return true;
	} catch (e) {
		noteDamage(paths)(`kakao send: state file ${name} could not be written (${(e as Error).message})`);
		return false;
	}
};
const writeLeft = (paths: KakaoPaths, chatId: string, left: Left | undefined): boolean => {
	const all = readLeft(paths);
	if (left) all[chatId] = left;
	else delete all[chatId];
	return writeState(paths, "input.json", `${JSON.stringify(all, null, 1)}\n`);
};
// The list row each room was last opened from, per chat id (rows.json next to the other kakao state, so separate CLI sends share it). The
// database order only guesses the list order; the row the room really sat in is the first row the next scan reads. A stale entry costs one
// row read: the open step rechecks the row and the window is verified, so it can never open a wrong room.
const MAX_ROW_MEMO = 500;
const readRowMemo = (paths: KakaoPaths): Record<string, number> => {
	try {
		const raw = JSON.parse(readFileSync(kakaoFile(paths, "rows.json"), "utf8"));
		return raw && typeof raw === "object" ? Object.fromEntries(Object.entries(raw).filter(([, v]) => Number.isInteger(v) && (v as number) >= 0)) as Record<string, number> : {};
	} catch {
		// No file yet, or one that does not parse: no memo, the scan starts from the database-order hint as before.
		return {};
	}
};
const writeRowMemo = (paths: KakaoPaths, chatId: string, row: number | undefined) => {
	const all = readRowMemo(paths);
	delete all[chatId];
	if (row !== undefined) all[chatId] = row;
	try {
		writePrivate(kakaoFile(paths, "rows.json"), `${JSON.stringify(Object.fromEntries(Object.entries(all).slice(-MAX_ROW_MEMO)))}\n`);
	} catch {
		// The memo only speeds the next scan up; a failed write must not fail the send.
	}
};
// Texts dotz typed into a room in this process (a kept window's input can still show the last one).
const recentTyped = new BoundedMap<string, string[]>(256, { lru: true });
const rememberTyped = (chatId: string, text: string) => {
	const list = [...(recentTyped.get(chatId) ?? []).filter(t => t !== text), text].slice(-3);
	recentTyped.set(chatId, list);
};

// Every attempt of a send is kept on that send's record in sends.json (the same store the web shows): attempt number, recovery rung, the
// failing Accessibility step, ms and reason. Bounded: 8 attempts per send, 200 sends.
const saveAttempts = (paths: KakaoPaths, key: { chatId: string; text: string }, attempts: SendAttempt[], final: SendResult, at: number): boolean => {
	const file = kakaoFile(paths, "sends.json");
	let list: Record<string, unknown>[] = [];
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (Array.isArray(raw)) list = raw;
	} catch (e) {
		// No file yet is the normal start; anything else is logged (the write below then starts a fresh list).
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") noteDamage(paths)(`kakao send: state file sends.json could not be read (${(e as Error).message})`);
	}
	const since = at - 15 * 60_000;
	const i = list.findLastIndex(r => r && r.chatId === key.chatId && r.state === "sending" && typeof r.at === "number" && r.at >= since);
	const trimmed = attempts.slice(-MAX_ATTEMPTS);
	if (i >= 0) {
		const prev = Array.isArray(list[i]!.attempts) ? (list[i]!.attempts as SendAttempt[]) : [];
		list[i] = { ...list[i], attempts: [...prev, ...trimmed].slice(-MAX_ATTEMPTS) };
	}
	else
		list.push({
			id: `S${at.toString(36)}${randomBytes(3).toString("hex")}`,
			chatId: key.chatId,
			text: key.text,
			state: final.ok ? "sent" : "failed",
			at,
			...(final.ok ? {} : { reason: final.reason ?? "보내지 못했어요" }),
			...(final.ms ? { ms: final.ms } : {}),
			...(final.ax ? { ax: final.ax } : {}),
			attempts: trimmed,
		});
	return writeState(paths, "sends.json", `${JSON.stringify(list.slice(-MAX_SENDS), null, 1)}\n`);
};

// Last resort of the ladder: KakaoTalk to the front for the menu and the press, and the app the owner had in front put back after that attempt.
async function activateKakao(runner: Runner): Promise<AxStep> {
	const t = performance.now();
	let ok = false;
	try {
		const r = await runner(["osascript", "-e", `tell application id "${KAKAO_BUNDLE}" to activate`], { timeoutMs: 4_000 });
		ok = r.code === 0;
	} catch { /* ok remains false and is recorded on the activate AxStep */ }
	return { step: "activate", ms: Math.round(performance.now() - t), ok };
}

async function restoreFront(runner: Runner, front: Front) {
	if (!front.id || front.id === KAKAO_BUNDLE) return;
	try {
		await runner(["osascript", "-e", `tell application "System Events" to set frontmost of (first application process whose bundle identifier is "${front.id}") to true`], { timeoutMs: 4_000 });
	} catch { /* best-effort focus restore: failure must not fail the send */ }
}

const simMs = (ms: SendMs): number => ms.pick + ms.send;
// The time after which no further rung of the ladder starts. A rung usually costs up to ~8 s open + ~11 s input + 10 s confirm, so a send
// normally ends inside the web watchdog (web.ts STUCK_MS 60 s); a rung that hangs longer is covered by the watchdog waiting for a send
// that is still running instead of reporting it failed.
export const LADDER_MS = 30_000;

// After a press (or a press we know happened earlier): the database is the only proof. "sent" and "unconfirmed" both end the send; a send
// that was not pressed keeps its failure.
type Settled = { state: "sent" } | { state: "unconfirmed" } | { state: "failed"; reason: string };
const confirmers = new Map<string, Confirmer>();
function confirmerOf(deps: SendDeps): Confirmer {
	let confirmer = deps.confirm;
	if (!confirmer) {
		const key = deps.paths.config;
		confirmer = confirmers.get(key);
		if (!confirmer) {
			confirmer = dbConfirmer(deps.paths, deps.runner, { ...(deps.now ? { now: deps.now } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) });
			confirmers.set(key, confirmer);
		}
	}
	return confirmer;
}
// Any attempt that may have reached the press (pressed, a throwing press, a lost or unreadable answer) is asked about in the database; only
// an attempt that provably did not press keeps its failure and may go on to the next rung.
async function settle(deps: SendDeps & { roomNames?: RoomNames }, r: SendOut, input: { chatId: string; text: string }, since: number): Promise<Settled> {
	if (!r.ok && !r.pressed) return { state: "failed", reason: inputReason(r) };
	let confirmed: boolean | undefined;
	try {
		confirmed = await confirmerOf(deps)({ chatId: input.chatId, text: input.text, since });
	} catch { /* unreadable confirmation DB leaves confirmed undefined so pressed sends stay unconfirmed */ }
	if (confirmed === true) return { state: "sent" };
	if (confirmed === false) return { state: "unconfirmed" };
	return r.ok ? { state: "sent" } : { state: "unconfirmed" };
}

// The ladder of one send, cheapest first: the first try, an in-place retry, a closed and reopened room window, a deeper list read (a room
// far down the list), and last KakaoTalk brought to the front. Each rung re-verifies the room before anything is typed.
const RUNGS: { recovery: Recovery; deep: boolean; reopen: boolean; front: boolean }[] = [
	{ recovery: "none", deep: false, reopen: false, front: false },
	{ recovery: "retry", deep: false, reopen: false, front: false },
	{ recovery: "reopen", deep: false, reopen: true, front: false },
	{ recovery: "deep", deep: true, reopen: false, front: false },
	{ recovery: "front", deep: false, reopen: false, front: true },
];

const STATE_WRITE = "카카오톡으로 보냈을 수 있지만 보낸 기록을 남기지 못했어요. 다시 보내지 않았으니 카카오톡에서 확인해 주세요";

const sendTextNow = async (input: { chatId: string; roomName: string; text: string; parts?: string[] }, deps: SendDeps & { roomNames?: RoomNames }): Promise<SendResult> => {
	if (input.roomName.trim() === "(unknown)") return refuse("이름을 알 수 없는 대화방이라 화면 자동화로 찾을 수 없어요", "room_unknown");
	const t0 = performance.now();
	// The frontmost lookup runs beside the room open and the send; it is waited for only where its answer is needed.
	const frontP = frontState(deps.runner);
	const ms: SendMs = { front: 0, pick: 0, send: 0, total: 0 };
	let ax: AxStep[] = [];
	let focus: Focus | undefined;
	let attempts: SendAttempt[] = [];
	// A state write of this send that failed (logged where it failed). A send that pressed then ends as state_write: it may be in the room
	// and its record is incomplete, so it is never pressed again. An attempt that provably did not press keeps its own code.
	let lost = false;
	const fin = (r: SendResult): SendResult => {
		const out: SendResult = { ...r, attempts, ms: { ...ms, total: Math.round(performance.now() - t0) }, ax, ...(focus ? { focus } : {}) };
		if (attempts.length && !saveAttempts(deps.paths, { chatId: input.chatId, text: input.text }, attempts, out, nowMs(deps))) lost = true;
		return lost && (out.ok || out.unconfirmed) ? { ...out, ...maybe(STATE_WRITE, "state_write"), unconfirmed: true } : out;
	};
	const keepLeft = (left: Left | undefined) => {
		if (!writeLeft(deps.paths, input.chatId, left)) lost = true;
	};
	let all: RoomFact[] = [];
	if (deps.roomNames) {
		try {
			all = await deps.roomNames();
		} catch {
			return fin(refuse("대화방 목록을 확인하지 못해서 보내지 않았어요", "app_not_ready"));
		}
	}
	const known = all.find(r => r.chatId === input.chatId);
	const axKey = `ax:${input.chatId}`;
	// Same-name rooms can only be told apart by the newest message the list shows under the name: the caller's facts may omit it, then the
	// install's database answers (one small read, only when a name is shared). Twins (same name and size) are read too, one by one, until
	// one of them cannot be told from the asked room: openRoom refuses then, so the rest is not needed.
	let room: RoomFact = { ...known, chatId: input.chatId, name: input.roomName };
	if (all.some(r => r.chatId !== input.chatId && normalizeTitle(r.name) === normalizeTitle(input.roomName))) {
		const preview = dbPreview(deps.paths, deps.runner);
		if (!room.preview) room = { ...room, preview: await preview(input.chatId) };
		for (const t of room.preview ? twinsOf(room, all) : []) {
			const p = t.preview ?? (await preview(t.chatId));
			all = all.map(r => (r.chatId === t.chatId ? { ...r, preview: p } : r));
			if (p === undefined || previewSame(p, room.preview!)) break;
		}
	}
	// The database lists rooms newest first, the same order as KakaoTalk's chat list: the row index is a hint that saves reading ~100 rows.
	const hint = all.findIndex(r => r.chatId === input.chatId);
	const left = readLeft(deps.paths)[input.chatId];
	let memo: number | undefined = readRowMemo(deps.paths)[input.chatId];
	const priorPressed = left?.pressed ? [left.text] : [];
	// Text dotz may have left in this room's input (a failed attempt, a kept window) is dotz's, not the owner's: unwrap it. An owner text is
	// any other value, and JXA then refuses to touch it.
	const ours = [...(left && !left.pressed ? [left.text] : []), ...(recentTyped.get(input.chatId) ?? []), ...(input.parts ?? []), input.text];
	let lastReason = "";
	let lastCode: SendCode = "app_not_ready";
	// The owner's own draft is never touched; the window holding it is left open (closing it could lose what he typed).
	let keepForOwner = false;
	let leftPressed = left?.pressed ? left : undefined;
	// The row a rung chose when its menu did not open: the next rung opens that row again instead of reading the list again.
	let reuse: FoundRow | undefined;
	for (const [i, rung] of RUNGS.entries()) {
		// No new rung starts once the ladder has used its time: the web watchdog (web.ts STUCK_MS) must not outlive a send that can still press.
		if (i > 0 && performance.now() - t0 > LADDER_MS) break;
		const aAt = nowMs(deps);
		const steps: AxStep[] = [];
		const frontBefore = rung.front ? await frontP : undefined;
		if (rung.front) steps.push(await activateKakao(deps.runner));
		const back = async () => {
			if (frontBefore) await restoreFront(deps.runner, frontBefore);
		};
		if (rung.reopen) await closeWindow(deps.runner, input.roomName);
		const p = performance.now();
		const opened = await openRoom(room, all, deps.runner, { deep: rung.deep, ...(hint >= 0 ? { hint } : {}), ...(memo === undefined ? {} : { memo }), ...(reuse ? { reuse } : {}) });
		reuse = opened.ok ? undefined : opened.found;
		ms.pick = Math.round(performance.now() - p);
		if (opened.ok && opened.row !== undefined && opened.row !== memo) writeRowMemo(deps.paths, input.chatId, (memo = opened.row));
		else if (!opened.ok && opened.reason === REFUSE.mismatch && memo !== undefined) {
			memo = undefined;
			writeRowMemo(deps.paths, input.chatId, undefined);
		}
		focus = opened.focus ?? focus;
		steps.push(...opened.steps);
		if (!opened.ok) {
			lastReason = opened.reason;
			// final: the whole list was read without the room, its twins cannot be told apart, or its window takes no text.
			lastCode = opened.final ? "room_unknown" : "app_not_ready";
			attempts.push({ n: attempts.length + 1, recovery: rung.recovery, ok: false, state: "failed", reason: opened.reason, ms: simMs(ms) + (steps.find(s => s.step === "activate")?.ms ?? 0), ax: steps, at: aAt });
			ax = steps;
			await back();
			if (warm?.id === axKey) forgetWarm();
			if (opened.reason === REFUSE.mismatch) await closeWindow(deps.runner, input.roomName);
			// KakaoTalk has no window and its own menu did not open one: no rung of the ladder can change that.
			if (opened.reason === REFUSE.noList || opened.final) break;
			continue;
		}
		const s = performance.now();
		let r = await axSend(input.roomName, input.text, deps.runner, { ours, priorPressed });
		// Another text whose press was not confirmed still fills the input. When the database shows it did go out (the input only lags), it is
		// dotz's own leftover: cleared and replaced by this text. Otherwise nothing is typed or pressed and the send fails as it is.
		if (r.why === "prior_left" && leftPressed) {
			let sent: boolean | undefined;
			try {
				sent = await confirmerOf(deps)({ chatId: input.chatId, text: leftPressed.text, since: leftPressed.at, once: true });
			} catch { /* unreadable confirmation DB leaves sent undefined so leftover text is not overwritten */ }
			if (sent === true) {
				const done = leftPressed.text;
				keepLeft(undefined);
				leftPressed = undefined;
				priorPressed.splice(0, priorPressed.length, ...priorPressed.filter(t => t !== done));
				ours.push(done);
				r = await axSend(input.roomName, input.text, deps.runner, { ours, priorPressed });
			}
		}
		const sendMs = Math.round(performance.now() - s);
		ms.send = sendMs;
		steps.push({ step: "input", ms: sendMs, ok: r.ok, ...(r.ok ? {} : { why: [r.why ?? "failed", r.preview ? `preview:${r.preview}` : "", r.left ? `left:${r.left.slice(0, 40)}` : ""].filter(Boolean).join(":") }) });
		if (r.ok || r.pressed) rememberTyped(input.chatId, input.text);
		// The same text pressed before keeps its first press time (the database is asked from then); a prior press of another text stays recorded.
		const again = r.why === "prior_pressed" && leftPressed !== undefined && sameText(leftPressed.text, input.text);
		if (r.pressed && !again) keepLeft({ text: input.text, at: aAt, pressed: true });
		else if (r.left && r.why !== "prior_left" && !again) keepLeft({ text: r.left, at: aAt });
		const settled = await settle(deps, r, input, again ? leftPressed!.at : aAt);
		const attempt: SendAttempt = { n: attempts.length + 1, recovery: rung.recovery, ok: settled.state === "sent", state: settled.state, ...(settled.state === "failed" ? { reason: settled.reason } : settled.state === "unconfirmed" ? { reason: UNCONFIRMED } : {}), ms: simMs(ms), ax: steps, at: aAt, ...(r.left ? { left: r.left } : {}) };
		attempts.push(attempt);
		ax = steps;
		await back();
		if (settled.state === "failed") {
			lastReason = settled.reason;
			if (r.why === "owner_text" || r.why === "busy" || r.why === "prior_left") {
				lastCode = "input_busy";
				keepForOwner = true;
				break;
			}
			lastCode = "app_not_ready";
			continue;
		}
		const front = await frontP;
		ms.front = front.ms;
		if (settled.state === "sent") {
			keepLeft(undefined);
			const keep = warm?.id === axKey || front.kakaoShown;
			if (keep) {
				keepWarm(axKey, deps, input.roomName);
				ms.keep = true;
			} else {
				if (warm?.id === axKey) forgetWarm();
				await closeWindow(deps.runner, input.roomName);
			}
			return fin({ ok: true });
		}
		// Pressed but unconfirmed: the input keeps the text as ours and it is never pressed again.
		if (r.ok) keepLeft(undefined);
		if (warm?.id === axKey || front.kakaoShown) {
			keepWarm(axKey, deps, input.roomName);
			ms.keep = true;
		} else {
			if (warm?.id === axKey) forgetWarm();
			await closeWindow(deps.runner, input.roomName);
		}
		return fin({ ...maybe(UNCONFIRMED, "press_unconfirmed"), unconfirmed: true });
	}
	if (keepForOwner) {
		if (warm?.id !== axKey) keepWarm(axKey, deps, input.roomName);
		ms.keep = true;
	} else {
		await closeWindow(deps.runner, input.roomName);
		if (warm?.id === axKey) forgetWarm();
	}
	ms.front = (await frontP).ms;
	const tried = attempts.length > 1;
	return fin(refuse(tried ? `여러 번 다시 시도했지만 ${lastReason || "보내지 못했어요"}` : lastReason || "보내지 못했어요", lastCode));
};

// The one path of every send: the exact list row is opened and its window verified (room.ts), then the text goes in by Accessibility.
export const sendText = (input: { chatId: string; roomName: string; text: string; parts?: string[] }, deps: SendDeps & { roomNames?: RoomNames }): Promise<SendResult> => oneAtATime(() => sendTextNow(input, deps));

const claimFile = (paths: KakaoPaths, code: string) => join(dirname(paths.drafts), "sending", code);
export const draftClaimFile = claimFile;

export function dropDraft(code: string, deps: Pick<SendDeps, "paths">): SendResult {
	return lockDrafts(deps.paths, () => {
		const d = readDrafts(deps.paths).find(x => x.code === code);
		if (!d) return refuse("그 초안을 찾지 못했어요", "gone");
		if (d.status !== "pending") return refuse("더 이상 보낼 수 없는 초안이에요", "not_pending");
		if (d.pressing || claimHolder(claimFile(deps.paths, code)) === "live") return refuse("보내는 중인 초안이라 버릴 수 없어요", "already_sending");
		updateDraftStatus(deps.paths, code, "dropped");
		return { ok: true };
	});
}

// 되돌리기 after 보내지 않기: the dropped draft waits again, unless a newer draft of the room came meanwhile (that one is the room's draft now).
export function restoreDraft(code: string, deps: Pick<SendDeps, "paths">): SendResult {
	return lockDrafts(deps.paths, () => {
		const list = readDrafts(deps.paths), d = list.find(x => x.code === code);
		if (!d) return refuse("그 초안을 찾지 못했어요", "gone");
		if (d.status !== "dropped") return refuse("보내지 않기로 한 초안만 되돌릴 수 있어요", "not_pending");
		if (list.some(x => x.chatId === d.chatId && x.code !== code && x.status === "pending")) return refuse("그사이 새 초안이 와서 되돌리지 않았어요", "not_pending");
		updateDraftStatus(deps.paths, code, "pending");
		return { ok: true };
	});
}

// 직접 수정: the owner's text replaces the draft's under the same code, as it is. The model's text is kept once in `editedFrom`. Refused once
// a part is in the room (an edit then could not be told apart from what is there) and while a press is under way.
export function editDraft(code: string, text: string, deps: Pick<SendDeps, "paths">): SendResult {
	return lockDrafts(deps.paths, () => {
		const d = readDrafts(deps.paths).find(x => x.code === code);
		if (!d) return refuse("그 초안을 찾지 못했어요", "gone");
		if (d.status !== "pending") return refuse("더 이상 고칠 수 없는 초안이에요", "not_pending");
		if (d.unconfirmed) return refuse("전송 버튼을 이미 눌렀던 초안이라 고칠 수 없어요. 카카오톡에서 확인해 주세요", "needs_resolve");
		if (d.sentParts) return refuse("일부가 이미 대화방에 나간 초안이라 고칠 수 없어요", "already_sent");
		if (d.pressing || claimHolder(claimFile(deps.paths, code)) === "live") return refuse("보내는 중인 초안이라 고칠 수 없어요", "already_sending");
		const bad = draftTextError(text);
		if (bad) return refuse(bad, textCode(text));
		if (ownerLint({ to: "", body: text }, { kind: "chat", app: "kakao", from: "", text: "" }, { rules: [], corrections: [], forbidden: [], samples: [] }).length) return refuse(reasonOf("placeholder").text, "placeholder");
		updateDraftStatus(deps.paths, code, "pending", { text, editedFrom: d.editedFrom ?? d.text });
		return { ok: true };
	});
}

// The owner says an unconfirmed send went out (나갔어요): the draft is plainly sent.
export function confirmSent(code: string, deps: Pick<SendDeps, "paths">): SendResult {
	return lockDrafts(deps.paths, () => {
		const d = readDrafts(deps.paths).find(x => x.code === code);
		if (!d) return refuse("그 초안을 찾지 못했어요", "gone");
		if (claimHolder(claimFile(deps.paths, code)) === "live") return refuse("보내는 중인 초안이라 완료할 수 없어요", "already_sending");
		const stuckPressing = d.status === "pending" && d.pressing !== undefined;
		if (!stuckPressing && (d.status !== "sent" || !d.unconfirmed)) return refuse("확인할 전송이 없는 초안이에요", "not_pending");
		updateDraftStatus(deps.paths, code, "sent", { unconfirmed: undefined, pressing: undefined, ...(d.sentAt ? {} : { sentAt: new Date().toISOString() }) });
		return { ok: true };
	});
}

// `ownerApproved`: the owner clicked 보내기 in the web app, which replaces the inbox verdict; every other check stays. `text`: the owner's edit.
export function sendDraft(code: string, deps: SendDeps & { latestIncoming: (chatId: string) => Promise<string | undefined>; roomNames?: RoomNames; ownerApproved?: boolean; text?: string; retry?: boolean }): Promise<SendResult> {
	if (sending.has(code)) return Promise.resolve(refuse("이미 보내는 중이에요", "already_sending"));
	sending.add(code);
	return oneAtATime(() => sendDraftNow(code, deps)).finally(() => sending.delete(code));
}

// The in-process guard above does not see another process (the CLI the bot runs beside the gateway's button): a claim file does (hub/draft-claim.ts).
async function sendDraftNow(code: string, deps: SendDeps & { latestIncoming: (chatId: string) => Promise<string | undefined>; roomNames?: RoomNames; ownerApproved?: boolean; text?: string; retry?: boolean }): Promise<SendResult> {
	// A sender that died holding the claim may have pressed send already: only the owner's 다시 보내기 (`retry`) takes it over, a plain send is refused.
	const claim = claimFile(deps.paths, code);
	if (!deps.retry && claimHolder(claim) === "dead") return maybe("지난번에 보내다가 멈춰서 보낸 메시지가 이미 나갔을 수 있어요. 카카오톡방을 확인하고, 안 나갔을 때만 다시 보내기를 눌러 주세요", "interrupted");
	const release = claimSend(claim, deps.retry === true);
	if (!release) return refuse("이미 보내는 중이에요", "already_sending");
	try {
		return await sendClaimed(code, deps);
	} finally {
		release();
	}
}

const PRESS_UNKNOWN = "지난번 전송 중에 멈춰서 보내졌는지 카카오톡 기록으로 확인하지 못했어요. 다시 보내지 않았어요. 카카오톡방을 확인해 주세요";

// A part whose sender died at the press: one database read decides. In the database: the part counts as sent (the draft ends as sent when
// it was the last part, else the rest goes on). Not found or no answer: the draft ends as sent but unconfirmed, like a press whose answer
// was lost, because the read covers only the room's newest messages and "not found" cannot prove the press never happened.
async function resolvePressing(d: Draft, p: Pressing, deps: SendDeps): Promise<"partial" | "done" | "unknown"> {
	const parts = draftParts(p.text);
	const sentAt = new Date(nowMs(deps)).toISOString();
	let sent: boolean | undefined;
	try {
		sent = await confirmerOf(deps)({ chatId: d.chatId, text: parts[p.part] ?? "", since: p.at, once: true });
	} catch {
		// An unreadable database is no answer: handled below as unknown, never as "not sent".
	}
	if (sent !== true) {
		setStatus(deps.paths, d.code, "sent", { text: p.text, sentParts: p.part + 1, sentAt, unconfirmed: true as const, pressing: undefined });
		return "unknown";
	}
	const done = p.part + 1, last = done >= parts.length;
	setStatus(deps.paths, d.code, last ? "sent" : "pending", { text: p.text, sentParts: done, pressing: undefined, ...(last ? { sentAt } : {}) });
	return last ? "done" : "partial";
}

async function sendClaimed(code: string, deps: SendDeps & { latestIncoming: (chatId: string) => Promise<string | undefined>; roomNames?: RoomNames; ownerApproved?: boolean; text?: string; retry?: boolean }): Promise<SendResult> {
	let d = readDrafts(deps.paths).find(x => x.code === code);
	if (!d) return refuse("그 초안을 찾지 못했어요", "gone");
	if (d.status === "pending" && d.pressing) {
		const was = await resolvePressing(d, d.pressing, deps);
		if (was !== "partial") return was === "done" ? { ok: true } : { ...maybe(PRESS_UNKNOWN, "press_unconfirmed"), unconfirmed: true };
		d = readDrafts(deps.paths).find(x => x.code === code);
		if (!d) return refuse("그 초안을 찾지 못했어요", "gone");
	}
	if (d.status === "sent") return d.unconfirmed ? refuse("전송 버튼을 이미 눌렀던 초안이라 다시 보내지 않아요. 카카오톡에서 확인해 주세요", "needs_resolve") : refuse("이미 보낸 초안이에요", "already_sent");
	if (d.status !== "pending") return refuse("더 이상 보낼 수 없는 초안이에요", "gone");
	// After a part already went out the text is fixed: an edit then could not be told apart from what is in the room.
	const text = d.sentParts ? d.text : (deps.text ?? d.text);
	const bad = draftTextError(text);
	if (bad) return refuse(bad, textCode(text));
	if (!deps.ownerApproved) {
		// The inbox pick names the stored text: another text handed in here is a version he never approved.
		if (deps.text !== undefined && deps.text !== d.text) return refuse(reasonOf("changed").text, "changed");
		const raw = rawVerdict(d, deps.paths);
		const v = VERDICT_OF[raw.verdict];
		if (v === "cancelled") {
			setStatus(deps.paths, code, "dropped");
			return refuse("보내지 않기로 한 초안이에요", "not_approved");
		}
		if (v === "waiting" || v === "spent") return refuse(v === "waiting" ? WAITING_REFUSED : SPENT_REFUSED, "not_approved");
		if (v !== "approved") return refuse("아직 보내도 된다는 답을 받지 못했어요", "not_approved");
		const claim = claimFile(deps.paths, code);
		if (raw.token && (raw.go || deps.retry) && claimToken(claim) === raw.token) return refuse(SPENT_REFUSED, "not_approved");
		if (raw.token) keepClaimToken(claim, raw.token);
	}
	// A message the owner typed himself answers what he sees: no newer-message check, as a typed send never had one.
	if (!d.own) {
		let latest: string | undefined;
		try { latest = await deps.latestIncoming(d.chatId); } catch { return refuse("새 메시지가 왔는지 확인하지 못해서 보내지 않았어요", "app_not_ready"); }
		if (latest && newer(latest, d.basisLogId)) { setStatus(deps.paths, code, "stale"); return refuse("그사이 새 메시지가 와서 초안이 낡았어요", "stale"); }
	}
	if (deps.recentOwn) {
		let own: OwnMsg[];
		try { own = await deps.recentOwn(d.chatId); } catch { return refuse("이미 직접 답장했는지 확인하지 못해서 보내지 않았어요", "app_not_ready"); }
		if (hasManualOwnReply(d, own)) { setStatus(deps.paths, code, "answered", { closedAt: new Date(nowMs(deps)).toISOString(), closedHow: "external" }); return refuse("이미 카카오톡에서 직접 답장했어요", "stale"); }
	}
	const now = readDrafts(deps.paths).find(x => x.code === code);
	if (now?.status !== "pending") return refuse(now ? "더 이상 보낼 수 없는 초안이에요" : "그 초안을 찾지 못했어요", "gone");
	// Each part is its own message, in order. The count of parts in the room is stored after every part, so a failed part is retried alone
	// and an unconfirmed press ends the draft as sent (never pressed again).
	const parts = draftParts(text);
	let done = d.sentParts ?? 0;
	let r: SendResult = { ok: true };
	while (done < parts.length) {
		setStatus(deps.paths, code, "pending", { pressing: { part: done, text, at: nowMs(deps) } });
		r = await sendTextNow({ chatId: d.chatId, roomName: d.roomName, text: parts[done]!, parts }, deps);
		if (!r.ok && !r.unconfirmed) {
			setStatus(deps.paths, code, "pending", { pressing: undefined });
			break;
		}
		done++;
		if (r.unconfirmed) break;
		if (done < parts.length) setStatus(deps.paths, code, "pending", { text, sentParts: done, pressing: undefined });
	}
	if (r.ok && done >= parts.length) setStatus(deps.paths, code, "sent", { text, sentParts: done, sentAt: new Date(nowMs(deps)).toISOString(), pressing: undefined });
	else if (r.unconfirmed) {
		setStatus(deps.paths, code, "sent", { text, sentParts: done, sentAt: new Date(nowMs(deps)).toISOString(), unconfirmed: true as const, pressing: undefined });
		// The unconfirmed part is the last one counted in `done`; the parts before it are surely in the room.
		if (done > 1) return { ...r, sent: "partial", done: done - 1, total: parts.length };
	} else if (done > 0) return { ...r, sent: "partial", done, total: parts.length, reason: `${parts.length}개 중 ${done}개를 보냈어요. 다시 보내면 나머지만 보내요: ${r.reason ?? "보내지 못했어요"}` };
	return r;
}
