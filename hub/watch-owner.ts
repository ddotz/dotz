import { APP_FEATURES } from "./app-feature-flags.ts";
import { appBase, type IntegrationEntry, named } from "./integrations.ts";
import type { WatchOwner } from "./watch.ts";

export type WatchLike = { name: string; label?: string; command?: string; script?: string; owner?: WatchOwner; session?: { url: string }; approval_minutes?: number; state?: { paused?: string } };

const hostOf = (url: string): string => {
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return "";
	}
};

const siteOf = (e: IntegrationEntry, w: WatchLike): boolean => {
	const host = w.session ? hostOf(w.session.url) : "";
	return !!host && (APP_FEATURES[appBase(e.key)]?.sites ?? []).some(s => host === s || host.endsWith(`.${s}`));
};

const DERIVED: [string, RegExp][] = [
	["site", /comments?|댓글|features\/comments/i],
	["kakao", /kakao|카카오/i],
	["mail", /webmail|reply-drafts|(?<![\/\\\w])library|icloud|첨부\s*(?:파일\s*)?폴더|mail|메일/i],
	["instagram", /instagram|인스타|sns-ig/i],
	["youtube", /youtube|유튜브|sns-yt/i],
];

export function watchOwner(entries: readonly IntegrationEntry[], w: WatchLike): string | undefined {
	const live = entries.filter(e => !e.gone), claimed = w.owner?.app;
	if (claimed && live.some(e => e.key === claimed)) return claimed;
	const byName = live.find(e => named(e.watches ?? [], w.name) && !named(e.not?.watches ?? [], w.name));
	if (byName) return byName.key;
	const bySite = live.find(e => !e.created && siteOf(e, w) && !named(e.not?.watches ?? [], w.name));
	if (bySite || w.owner?.project || w.owner?.internal) return bySite?.key;
	const words = [w.name, w.label, w.command, w.script].filter(Boolean).join(" ");
	const app = DERIVED.find(([, re]) => re.test(words))?.[0];
	return app ? live.find(e => !e.created && appBase(e.key) === app && !named(e.not?.watches ?? [], w.name))?.key : undefined;
}
