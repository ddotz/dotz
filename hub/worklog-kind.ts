// What a 작업내역 post is, for the web's row label and state (docs/web-app-design.md): `wk` the kind, `wst` the state. A writer that knows its kind says it
// (an option of out()); anything stored before that, and anything a writer does not tag, is classified here when it is served (history, live frames,
// notices). The gateway's own lines are told by the openers its writers build them from, exported below and used by the writer and by this file alike,
// so a reworded line changes both. Pure: no I/O, and the writers import this file, never the other way round.
import { DOCTOR_LEAD_EN as DOCTOR_EN, DOCTOR_LEAD_KO as DOCTOR_KO } from "./doctor-text.ts";
import { NIGHT_LEAD as NIGHT_EN, SCHEDULE_CHECK_LEAD as CHECK_EN } from "./i18n-en.ts";
import { NIGHT_LEAD as NIGHT_KO, SCHEDULE_CHECK_LEAD as CHECK_KO } from "./i18n-ko.ts";
import { splitTone, type Tone } from "./tone.ts";

export const WORKLOG_KINDS = ["session", "check", "night", "update", "account", "system", "note", "doctor"] as const;
export type WorklogKind = (typeof WORKLOG_KINDS)[number];
const STATES: readonly Tone[] = ["done", "run", "wait", "ask", "fail"];

// hub/selfupdate.ts: the auto-update line. hub/update.ts: the pieces a harness update line is built from. hub/accounts-api.ts switchNotice: the account line.
export const SELF_UPDATE_LEAD = "dotz를 새 버전으로 자동 업데이트했어요";
export const HARNESS_ASK_TAIL = " 설치는 확인한 뒤에 해요.";
export const HARNESS_BLOCKED_TAIL = ". 그 설치 방식대로 올려 주세요.";
export const HARNESS_RESTART_TAIL = " 올리고 재시작해요 (하던 일이 끝나면).";
export const HARNESS_FAILED_MID = " 설치하지 못했어요(";
/** The middle of the log line a harness update pass writes when it finds the harness up to date (`<id> update: <label>는 최신이에요 (<version>).`); the doctor's update check reads it as the harness working again. */
export const HARNESS_CURRENT_MID = "는 최신이에요 (";
export const ACCOUNT_LEAD = "계정을 ";
export const ACCOUNT_CHANGED = "바꿨어요.";
export const ACCOUNT_PICKED = "정했어요.";
/** The id the card of a refused or failed dotz self-update is posted with (hub/selfupdate.ts, `card_ids`): the key of the doctor's finding about it. */
export const SELF_UPDATE_CARD_ID = "update:self";
/** The id the card of a failed install of harness `id` is posted with (hub/update.ts, `card_ids`): the key of the doctor's finding about that harness. */
export const harnessCardId = (id: string): string => `update:${id}`;
/** The title of the self-update card older code posted without an id; the doctor still finds such a stored card by it (hub/doctor.ts cardCovers). */
export const SELF_UPDATE_CARD_TITLE = "원인을 확인할까요, 자동 업데이트를 끌까요?";
/** The title of the failed-install card older code posted without an id, the same for every harness: its text starts with the harness label (harnessLabel). */
export const HARNESS_RETRY_TITLE = "지금 다시 설치해 볼까요, 다음 점검까지 둘까요?";

const HARNESS_TAILS = [HARNESS_ASK_TAIL, HARNESS_BLOCKED_TAIL, HARNESS_RESTART_TAIL, HARNESS_FAILED_MID];
const isHarnessLine = (t: string): boolean => HARNESS_TAILS.some(tail => t.includes(tail));
const isAccountLine = (t: string): boolean => t.startsWith(ACCOUNT_LEAD) && (t.includes(ACCOUNT_CHANGED) || t.includes(ACCOUNT_PICKED));

type Posted = { kind?: unknown; wk?: unknown; wst?: unknown; text?: unknown; source?: unknown; update_key?: unknown };
const kindOf = (v: unknown): WorklogKind | undefined => WORKLOG_KINDS.find(k => k === v);
const stateOf = (v: unknown): Tone | undefined => STATES.find(s => s === v);

export function worklogKind(e: Posted): { wk: WorklogKind; wst?: Tone } {
	const text = typeof e.text === "string" ? e.text : "";
	const gateway = e.source === "gateway";
	const { tone, rest } = splitTone(text);
	const body = rest.trimStart();
	const wk: WorklogKind =
		kindOf(e.wk) ??
		(typeof e.update_key === "string" && e.update_key.startsWith("lane:") ? "session"
			: [NIGHT_KO, NIGHT_EN].some(lead => body.startsWith(lead)) ? "night"
			: !gateway ? "note"
			: [DOCTOR_KO, DOCTOR_EN].some(lead => text.startsWith(lead)) ? "doctor"
			: [CHECK_KO, CHECK_EN].some(lead => text.startsWith(lead)) ? "check"
			: text.startsWith(SELF_UPDATE_LEAD) || isHarnessLine(text) ? "update"
			: isAccountLine(text) ? "account"
			: "system");
	const wst = stateOf(e.wst) ?? (wk === "update" && text.includes(HARNESS_FAILED_MID) ? "fail" : wk === "session" || gateway ? tone : undefined);
	return wst ? { wk, wst } : { wk };
}

// A worklog post as it is served: the stored event with `wk` / `wst` filled in when it carries none. An 알림 post is only ever the doctor's (its own kind, `wk` set when the
// writer did not, as for a post stored before the kind existed); other targets and the owner's own messages are returned as they are.
export function withWorklogKind<E extends { kind: string; target?: unknown }>(e: E): E {
	if (e.kind !== "out" && e.kind !== "lane_report") return e;
	const have = e as { wk?: unknown; wst?: unknown };
	if (e.target === "alert") return have.wk !== "doctor" && worklogKind(e).wk === "doctor" ? { ...e, wk: "doctor" } : e;
	if (e.target !== "worklog") return e;
	const k = worklogKind(e);
	return have.wk === k.wk && have.wst === k.wst ? e : { ...e, ...k };
}
