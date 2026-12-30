// Which conversation each page shows, and which answers stay quiet. A part of the notice store split out of hub/notices.ts, code unchanged.

/* ---------- unread answers: one bell item per conversation the owner is not looking at ---------- */
const VIEW_MS = 60_000;
// What each open web page reports it is showing (id -> conversation, "" = hidden / not a chat). A report older than VIEW_MS no longer counts.
export const viewers = new Map<string, { conv: string; at: number }>();
export function isViewing(conv: string, nowMs = Date.now()): boolean {
	for (const [id, v] of viewers) {
		if (nowMs - v.at >= VIEW_MS) viewers.delete(id);
		else if (v.conv === conv) return true;
	}
	return false;
}
// The reply to a choice-button answer is a quiet reply: no push, no corner toast, no message item. A button answer is the owner's message
// carrying `picks` or `decision` (hub/intake.ts sendWeb); the first answer after it in that conversation is its reply. A reply that asks or
// fails still speaks up, and so does a session's [done] (its result item). Safe to call twice for one event (push and notices both do).
export const QUIET_MS = 10 * 60_000;
export const awaitingReply = new Map<string, number>();
export const quietReplies = new Set<string>();
export const ownerWroteAt = new Map<string, string>();

const SPACE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ACTIVE_SPACE_REF_RE = /^\[active_space\]\s+id=([a-z0-9][a-z0-9-]{0,39})\b/;
const SPACE_LINE_RE = /^\s*\[space:([a-z0-9][a-z0-9-]{0,39})\]\s*$/;
export const ACTIVE_SPACE_MS = 30 * 60_000;
const ACTIVE_SPACE_MAX = 200;
export const activeSpaces = new Map<string, { id: string; at: number }>();

export const isValidSpaceId = (v: unknown): v is string => typeof v === "string" && SPACE_ID_RE.test(v);

export function noteActiveSpace(conv: string, refs: unknown, nowMs = Date.now()): void {
	if (!conv) return;
	let found = "";
	if (Array.isArray(refs)) {
		for (const raw of refs) {
			if (typeof raw !== "string") continue;
			const m = ACTIVE_SPACE_REF_RE.exec(raw.trim());
			if (m) {
				found = m[1]!;
				break;
			}
		}
	}
	if (!found) {
		activeSpaces.delete(conv);
		return;
	}
	activeSpaces.delete(conv);
	activeSpaces.set(conv, { id: found, at: nowMs });
	if (activeSpaces.size > ACTIVE_SPACE_MAX) activeSpaces.delete(activeSpaces.keys().next().value!);
}

export function extractSpaceLine(text: unknown): string | undefined {
	if (typeof text !== "string" || !text.includes("[space:")) return undefined;
	let fence = false;
	for (const line of text.split("\n")) {
		if (/^\s*```/.test(line)) {
			fence = !fence;
			continue;
		}
		if (fence) continue;
		const m = SPACE_LINE_RE.exec(line);
		if (m) return m[1]!;
	}
	return undefined;
}

export function spaceOfReply(conv: string, text: unknown, nowMs = Date.now()): string | undefined {
	const inline = extractSpaceLine(text);
	if (inline) return inline;
	const hit = activeSpaces.get(conv);
	if (!hit) return undefined;
	if (nowMs - hit.at > ACTIVE_SPACE_MS) {
		activeSpaces.delete(conv);
		return undefined;
	}
	return hit.id;
}
