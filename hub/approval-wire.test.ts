import { afterEach, expect, spyOn, test } from "bun:test";
import { webAnswer } from "./approval-wire.ts";
import { draftApprovalBlock } from "./draft-approval.ts";
import { ignoreNotice, listNotices } from "./notices.ts";
import { out } from "./outbound.ts";
import { buildPrompt } from "./reply-draft.ts";
import { replies } from "./reply-wire.ts";

afterEach(() => {
	for (const n of listNotices(500).items.filter(x => x.decision?.state === "open")) ignoreNotice(n.id);
});

test("webAnswer uses replies.knows(ref) instead of calling replies.list() on card click", async () => {
	const text = `[ask] 답장 초안\n${draftApprovalBlock({ to: "친구", toLabel: "대화방", body: "안녕하세요.", ref: "RHAND01", question: "이 답장 보낼까요?" })}`;
	await out("web", text);
	const card = listNotices(500).items.find(n => n.decision?.state === "open" && n.decision.draft?.ref === "RHAND01")!;
	expect(card).toBeDefined();
	const listSpy = spyOn(replies, "list");
	const knowsSpy = spyOn(replies, "knows").mockReturnValue(false);
	try {
		const delivered: string[] = [];
		const res = await webAnswer(card.id, { n: 1, label: "보내기" }, "me", async a => void delivered.push(a.action));
		expect(res.status).toBe(200);
		expect(knowsSpy).toHaveBeenCalledWith("RHAND01");
		expect(listSpy).not.toHaveBeenCalled();
	} finally {
		listSpy.mockRestore();
		knowsSpy.mockRestore();
	}
});

test("buildPrompt emits attachment instruction only once when item.files is set", () => {
	const { user } = buildPrompt(
		{ kind: "mail", app: "mail", from: "kim@example.com", subject: "자료 요청", text: "푸른숲 보내주세요", files: ["푸른숲.pdf"] },
		{ samples: [], rules: [], corrections: [], forbidden: [] },
	);
	const matches = user.match(/푸른숲\.pdf/g) ?? [];
	expect(matches).toHaveLength(1);
});
