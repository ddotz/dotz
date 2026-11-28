import type { Notice } from "./notices-types.ts";
import { items, markNoticesRead, readConversationNotices } from "./notices-store.ts";
import { markRead } from "./reads.ts";

export function readSources(list: readonly Notice[]): void {
	for (const i of list) {
		if (!i.at) continue;
		for (const conv of new Set([i.src ?? i.open, i.msg])) {
			if (!conv || conv.startsWith("mail:")) continue;
			const r = markRead({ target: conv, ts: i.at });
			if (r.ok && r.moved) readConversationNotices(conv, r.ts, "viewed");
		}
	}
}

export function readNoticesByOwner(sel: { ids?: unknown; all?: unknown }): { unread: number } {
	const unread = items.filter(i => !i.read);
	const r = markNoticesRead(sel);
	readSources(unread.filter(i => i.read));
	return r;
}
