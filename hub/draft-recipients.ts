// The 받는 사람·참조 of a mail reply draft, edited from its cards (web/js/10-decision-card.js draftToNode):
//   GET  /api/drafts/<ref>/recipients   { to: [..], cc: [..], mode, editable, reply } - `reply` = the draft answers a mail, so 전체 답장 exists
//   POST /api/drafts/<ref>/recipients   one of { mode: "reply" | "all" } (recomputed from the original mail),
//                                       { to: [addresses] }, { cc: [addresses] } (the owner's own edit); a change is one request
// Only a pending mail draft of reply-drafts can change, never while a send of it (or of the comment reply that carries it) waits, runs or may
// have gone out, and nothing is sent from here (the owner's 보내기 does that). The original mail's
// headers come from the mail record; the owner's own addresses from hub/mail-state.ts (the config aliases and each source's account).
import { addressesOf, gmailKey, untag } from "./reply-draft.ts";
import { claimFile, getDraft, patchDraft } from "../features/reply-drafts/lib/store.ts";
import { sendAccountOf } from "./reply-mail.ts";
import { type Recipients, replyRecipients, recipientList, recipientText, parseRecipients, uniqAddresses, type ReplyMode } from "../features/reply-drafts/lib/recipients.ts";
import { mailByKey } from "./mail.ts";

import { ownAddresses } from "./mail-state.ts";
import { broadcast } from "./events.ts";
import { withLock } from "./file-lock.ts";
import { updateDraftRecipients } from "./notices.ts";
import { linkedComment } from "./comments/linked.ts";
import { claimHolder } from "./draft-claim.ts";
import { useReplies } from "./reply-actions.ts";
import { reasonOf } from "./reply-reasons.ts";
import type { ReasonCode } from "./reply-types.ts";
import { json } from "./routes-util.ts";

/** Why draft `id` cannot be edited now (in-flight/unsure send or live revise), or undefined when free to edit. */
export function draftEditBlock(id: string): { code: ReasonCode; error: string } | undefined {
	const replies = useReplies();
	const linked = linkedComment(id);
	const holdCode = replies?.held(id) ?? (linked ? replies?.held(linked) : undefined);
	if (holdCode) return { code: holdCode, error: reasonOf(holdCode).text };
	const revising = replies?.revising(id) || (linked !== undefined && replies?.revising(linked)) || claimHolder(`${claimFile(id)}.revise`) === "live";
	return revising ? { code: "revising", error: reasonOf("revising").text } : undefined;
}

/** 409 while a send of mail draft `id`, or of the comment reply carrying it, holds it: the version the owner approved must not change under it. */
export function sendHold(id: string): Response | undefined {
	const replies = useReplies();
	const linked = linkedComment(id);
	const code = replies?.held(id) ?? (linked ? replies?.held(linked) : undefined);
	return code ? json({ ok: false, code, error: reasonOf(code).text }, 409) : undefined;
}

/** Emits SSE `{ kind: "reply", ref }` (and hydrated item if the reply gateway is active) for a draft and any comment carrying it. */
export function emitDraftReply(id: string): void {
	const replies = useReplies();
	const linked = linkedComment(id);
	const refs = linked ? [id, linked] : [id];
	for (const ref of refs) {
		broadcast({ ts: new Date().toISOString(), kind: "reply", ref });
		if (replies?.view) {
			void replies.view(ref).then(
				item => item && broadcast({ ts: new Date().toISOString(), kind: "reply", ref, item }),
				() => undefined,
			);
		}
	}
}

const canonSelf = (list: readonly string[]): string[] => [...new Set(list.flatMap(addressesOf).map(untag))].sort();
const sameSelf = (a: readonly string[], b: readonly string[]): boolean => {
	const x = canonSelf(a), y = canonSelf(b);
	return x.length === y.length && x.every((v, i) => v === y[i]);
};

const editable = (rec: { kind: string; status: string } | undefined) => !!rec && rec.kind === "mail" && rec.status === "pending";

function senderOf(rec: { to: string; item: { from: string } }): string {
	return addressesOf(rec.item.from)[0] ?? recipientList(rec.to)[0] ?? rec.to;
}

export async function draftRecipientsRoute(req: Request, ref: string, isAgent = false): Promise<Response> {
	if (req.method === "POST" && isAgent) return json({ ok: false, code: "owner_only", error: reasonOf("owner_only").text }, 403);
	const initial = getDraft(ref);
	const mailFor = (rec: typeof initial) => (rec && rec.kind === "mail" && !rec.compose ? mailByKey(rec.ref) : undefined);
	// 전체 답장 needs the original mail's headers; a new mail has no answer to answer, and a record that fell away leaves the reply alone.
	const viewOf = (rec: typeof initial) => {
		const reply = !!rec && rec.kind === "mail" && !rec.compose && !!mailFor(rec);
		const sendsFrom = rec ? sendAccountOf(rec) : {};
		return {
			to: rec ? recipientList(rec.to) : [],
			cc: rec?.cc ?? [],
			mode: rec?.mode ?? "reply",
			editable: editable(rec),
			reply,
			...(sendsFrom.account ? { account: sendsFrom.account } : {}),
			...(sendsFrom.held ? { accountHeld: true as const } : {}),
			...(rec?.accounts?.length ? { accounts: rec.accounts } : {}),
		};
	};
	if (req.method === "GET") return json(viewOf(initial));
	if (!initial) return json({ error: "이 초안을 찾지 못했어요" }, 404);
	if (!editable(initial)) return json({ error: "이 초안은 이미 처리돼서 받는 사람을 바꿀 수 없어요" }, 409);

	try {
		const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
		const out = withLock(`${claimFile(initial.id)}.edit`, "초안 받는 사람 편집", () => {
			const rec = getDraft(initial.id);
			if (!rec) return json({ error: "이 초안을 찾지 못했어요" }, 404);
			if (!editable(rec)) return json({ error: "이 초안은 이미 처리돼서 받는 사람을 바꿀 수 없어요" }, 409);
			const hold = sendHold(rec.id);
			if (hold) return hold;
			const block = draftEditBlock(rec.id);
			if (block) return json({ ok: false, code: block.code, error: block.error }, 409);
			const mail = mailFor(rec);
			const reply = !!rec && rec.kind === "mail" && !rec.compose && !!mail;
			// The owner's own addresses as the sources registered them; an install that registered none falls back to the mail's 받는 사람
			// (a received mail is addressed to its owner), which keeps an answer from going to oneself.
			const registered = [...ownAddresses()];
			const own = registered.length ? registered : addressesOf((rec.item.to ?? []).join(", "));
			let next: Recipients = { to: recipientList(rec.to), cc: uniqAddresses(rec.cc ?? []) };
			let mode: ReplyMode | undefined = rec.mode ?? (reply ? "reply" : undefined);
			if (b.mode !== undefined) {
				if (b.mode !== "reply" && b.mode !== "all") return json({ error: 'mode는 "reply" 또는 "all"이에요' }, 400);
				if (!rec.compose && !reply) return json({ error: "원래 메일을 찾지 못해서 전체 답장을 고를 수 없어요" }, 409);
				if (rec.compose) return json({ error: "새 메일 초안에는 답장·전체 답장이 없어요" }, 400);
				next = replyRecipients({ sender: senderOf(rec), replyTo: rec.item.replyTo, to: mail!.to, cc: mail!.cc, self: own })[b.mode];
				mode = b.mode;
			}
			let nextAccount: string | undefined;
			if (b.account !== undefined) {
				if (typeof b.account !== "string") return json({ error: "보낼 계정 주소가 올바르지 않아요" }, 400);
				const trimmed = b.account.trim();
				if (trimmed) {
					const [addr] = addressesOf(trimmed);
					if (!addr) return json({ error: `'${trimmed}'은(는) 메일 주소가 아니에요` }, 400);
					nextAccount = addr;
				} else nextAccount = "";
			}
			const baselineTo = recipientText(next.to);
			for (const row of ["to", "cc"] as const) {
				if (b[row] === undefined) continue;
				const parsed = parseRecipients(b[row], own);
				if (!parsed.ok) return json({ error: parsed.error }, 400);
				next = { ...next, [row]: parsed.list };
			}
			if (!next.to.length) return json({ error: "받는 사람을 한 명 이상 남겨 주세요" }, 400);
			const to = recipientText(next.to);
			const allowed = new Set([rec.item.from, rec.item.replyTo ?? "", ...(rec.item.cc ?? []), ...(rec.item.to ?? [])].flatMap(addressesOf).map(gmailKey));
			const mine = b.to !== undefined && to !== (b.mode !== undefined ? baselineTo : rec.to);
			const clearOwner = b.mode !== undefined && !mine && Boolean(rec.ownerRecipients);
			const mineCc = b.cc !== undefined && next.cc.some(a => !allowed.has(gmailKey(a)));
			const clearOwnerCc = (b.cc !== undefined || b.mode !== undefined) && !mineCc && Boolean(rec.ownerCc);
			const self = registered.length && !sameSelf(registered, rec.item.self ?? []) ? { item: { ...rec.item, self: registered } } : {};
			const accountPatch = nextAccount === undefined ? undefined : nextAccount || undefined;
			const accountChanged = nextAccount !== undefined && accountPatch !== rec.account;
			if (to === rec.to && next.cc.join(",") === (rec.cc ?? []).join(",") && mode === rec.mode && !clearOwner && !mineCc && !clearOwnerCc && !Object.keys(self).length && !accountChanged) return json({ ok: true, ...viewOf(rec) });
			// A 받는 사람 the owner wrote waives the 받는 사람 check (ownerRecipients); a typed off-thread 참조 waives only 참조 checks (ownerCc) so 받는 사람 checks stay active.
			patchDraft(rec.id, { to, cc: next.cc, ...(mode ? { mode } : {}), ...(mine ? { ownerRecipients: true as const } : clearOwner ? { ownerRecipients: undefined } : {}), ...(mineCc ? { ownerCc: true as const } : clearOwnerCc ? { ownerCc: undefined } : {}), ...(accountChanged ? { account: accountPatch } : {}), ...self });
			updateDraftRecipients(rec.id, { to, cc: next.cc, ...(mode ? { mode } : {}) });
			return { changed: rec.id, res: json({ ok: true, ...viewOf(getDraft(rec.id)) }) };
		});
		if (out instanceof Response) return out;
		emitDraftReply(out.changed);
		return out.res;
	} catch (error) {
		return json({ error: (error as Error).message }, 400);
	}
}
