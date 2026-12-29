import { classOfNotice, type NoticeClass } from "./notice-class.ts";
import { type KindItem, kindOf, NOTICE_KINDS, type NoticeKindName } from "./notice-kinds.ts";
import { items } from "./notices-store.ts";
import type { Notice } from "./notices-types.ts";

export function kindItemOf(n: Notice & { nk?: unknown }): { nk: NoticeKindName; cls: NoticeClass; item: KindItem } | undefined {
	const { cls } = classOfNotice(n);
	if (cls === "ask" || cls === "log") return undefined;
	const conv = n.open || "main";
	const nk = kindOf(n.nk) ?? guessedKind(n, cls, conv);
	if (!nk) return undefined;
	return { nk, cls, item: { name: n.title, conv, text: n.text, id: n.id, at: n.at, ...(n.key ? { key: n.key } : {}), ...(n.watch ? { watch: n.watch } : {}), ...(n.ref ? { ref: n.ref } : {}), folded: !!n.repeats?.length } };
}

export const noticeTags = (ids: unknown[]): string[] =>
	ids.flatMap(id => {
		const n = items.find(i => i.id === String(id)), k = n && kindItemOf(n);
		return k ? [NOTICE_KINDS[k.nk].tag(k.item)] : [];
	});

function guessedKind(n: Notice, cls: NoticeClass, conv: string): NoticeKindName | undefined {
	switch (cls) {
		case "result":
			return n.kind === "worklog" ? "worklog-done" : "session-done";
		case "alert":
			return n.kind === "worklog" ? "worklog-fail" : n.kind === "result" ? "session-fail" : "alert";
		case "news":
			return n.key === "self-update" ? "self-update" : conv.startsWith("mail:") ? "mail" : "watch";
		case "conv":
			return "answer";
		case "ask":
		case "log":
			return undefined;
		default: {
			const _exhaustive: never = cls;
			return _exhaustive;
		}
	}
}
