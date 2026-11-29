// 보내지 않기 on a mail reply draft's card (hub/routes.ts, POST /api/notices/<id>/answer) drops the draft in the reply-drafts store at once, not only
// when the bot gets to it, so every count and list, here and on the other computer, sees it gone. Reply-drafts ids are R + 6 letters.
import { draftActionOf } from "./draft-approval.ts";
import type { Notice } from "./notices.ts";
import type { FlowDeps } from "../features/reply-drafts/lib/flow.ts";

// `note`: the free text the owner typed with it, learned as the reason the draft was not sent (flow.ts dropDraft); `flow` builds the learning's deps.
export async function dropAnsweredMailDraft(item: Notice | undefined, n: number, log: (line: string) => void = () => undefined, note?: string, flow?: () => FlowDeps): Promise<void> {
	const ref = item?.decision?.draft?.ref, opt = item?.decision?.options.find(o => o.n === n);
	const action = opt ? draftActionOf(opt.label) : undefined;
	if (!ref || !/^R[A-Z2-7]{6}$/.test(ref) || (action !== "drop" && action !== "skip")) return;
	try {
		const { dropDraft, realFlowDeps } = await import("../features/reply-drafts/lib/flow.ts");
		const r = dropDraft(ref, note?.trim() ? { reason: note, deps: (flow ?? realFlowDeps)() } : undefined);
		if (!r.ok) log(`draft ${ref}: ${opt!.label} not applied to the store: ${r.text}`);
		if (action === "skip") await closeAnsweredMail(ref, log);
	} catch (e) {
		log(`draft ${ref}: ${opt!.label} not applied to the store: ${(e as Error).message}`);
	}
}
async function closeAnsweredMail(ref: string, log: (line: string) => void): Promise<void> {
	const { getDraft } = await import("../features/reply-drafts/lib/store.ts");
	const { setMailNoReply } = await import("./mail.ts");
	const rec = getDraft(ref);
	if (rec?.kind === "mail" && !rec.compose && !setMailNoReply(rec.ref, true)) log(`draft ${ref}: 답장 안 함 not applied to mail ${rec.ref}: no such mail`);
}
