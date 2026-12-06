import { sinceMidnight } from "../reply-route.ts";
import { connectionText } from "../watch-status.ts";
import type { SourceConfig } from "./contract.ts";
import type { Reply, Store } from "./store.ts";

export type CommentConnectionIssue = { since?: string; reason: "login" | "check"; hint: string };

/** Today's sent comment replies per integration owner key (from local midnight). */
export function sentTodayOf(store: Store, ownerOf: (src: SourceConfig) => string, now: number): Record<string, number> {
	const cfg = store.config();
	const out: Record<string, number> = {};
	if (!cfg.enabled) return out;
	for (const r of store.replies()) {
		if (r.state !== "sent" || !sinceMidnight(r.at, now)) continue;
		const src = cfg.sources[r.source];
		if (!src) continue;
		const app = ownerOf(src);
		out[app] = (out[app] ?? 0) + 1;
	}
	return out;
}

/** Per-app connection issues from watched comment sources (expired login on pending reply or collector cursor error). */
export function connectionIssuesOf(store: Store, ownerOf: (src: SourceConfig) => string, timeZone?: string): Record<string, CommentConnectionIssue> {
	const cfg = store.config();
	if (!cfg.enabled) return {};
	const drafts = store.drafts(), replies = store.replies(), cursors = store.cursors();
	const latestReplyByDraft = new Map<string, Reply>();
	const latestSentBySource = new Map<string, number>();
	for (const r of replies) {
		const prev = latestReplyByDraft.get(r.draft);
		if (!prev || r.at >= prev.at) latestReplyByDraft.set(r.draft, r);
		if (r.state === "sent" && r.at > (latestSentBySource.get(r.source) ?? -Infinity)) latestSentBySource.set(r.source, r.at);
	}
	const found = new Map<string, { since?: string; reason: "login" | "check" }[]>();
	const push = (app: string, issue: { since?: string; reason: "login" | "check" }) => {
		found.set(app, [...(found.get(app) ?? []), issue]);
	};
	for (const src of Object.values(cfg.sources)) {
		if (!src.watch.length) continue;
		const app = ownerOf(src);
		const latestSentAt = latestSentBySource.get(src.key) ?? -Infinity;
		for (const d of drafts) {
			if (d.status !== "pending" || d.source !== src.key) continue;
			const latest = latestReplyByDraft.get(d.code);
			if (latest?.state === "failed" && latest.at >= latestSentAt && (latest.code === "login_expired" || /로그인이 풀렸/.test(latest.reason ?? ""))) {
				const since = Number.isFinite(latest.at) ? new Date(latest.at).toISOString() : undefined;
				push(app, { ...(since ? { since } : {}), reason: "login" });
			}
		}
		const cur = cursors[src.key];
		const err = typeof cur?.error === "string" ? cur.error.trim() : "";
		if (err) {
			const reason = /login|auth|로그인|만료|401|403/i.test(err) ? "login" : "check";
			const since = typeof cur?.ranAt === "number" && Number.isFinite(cur.ranAt) ? new Date(cur.ranAt).toISOString() : undefined;
			push(app, { ...(since ? { since } : {}), reason });
		}
	}
	const out: Record<string, CommentConnectionIssue> = {};
	for (const [app, list] of found) {
		const since = list.map(x => x.since).filter((s): s is string => !!s).sort()[0];
		const reason: "login" | "check" = list.some(x => x.reason === "login") ? "login" : "check";
		const hint = connectionText({ state: "disconnected", ...(since ? { since } : {}), reason }, timeZone)!;
		out[app] = { ...(since ? { since } : {}), reason, hint };
	}
	return out;
}
