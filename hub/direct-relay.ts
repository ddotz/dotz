// Zero-token direct relay for main-owned lanes: verified/clean [done], [fail] and owner-facing [ask]
// reports go straight to main chat / 답변 필요 without waking the orchestrator, and a bounded context
// snapshot rides along on the owner's next main message once (hub/intake.ts).
import { join } from "node:path";
import { DATA_DIR, log, readJsonOrQuarantine, writeAtomic } from "./config.ts";
import { forLines, orchestratorOnlyAsk } from "./forline.ts";
import { headTail } from "./runtime/handover-files.ts";
import { MAIN } from "./session-key.ts";
import { parseTone } from "./tone.ts";

export type RelayMode = "direct" | "orchestrator";
export type DirectTone = "done" | "fail" | "ask";
export type DirectReport = {
	lane: string;
	title: string;
	tone: DirectTone;
	text: string;
	file: string;
	at: number;
	deliveredAt?: number;
};

export const DIRECT_FULL_WINDOW_MS = 60 * 60_000;
export const DIRECT_DELIVERED_TTL_MS = 30 * 60_000;
export const DIRECT_FULL_MAX = 5;
export const DIRECT_BODY_MAX = 1_500;
export const DIRECT_COMPACT_MAX = 5;
export const DIRECT_COMPACT_LINE_MAX = 140;
export const DIRECT_STORE_MAX = 20;

const RELAY_MODES: readonly RelayMode[] = ["direct", "orchestrator"];
export const parseRelayMode = (v: unknown): RelayMode | undefined => RELAY_MODES.find(m => m === v);

const GATEWAY_NOTICE = /^\[lane [a-z]+\]/;

export function canDirectRelay(opts: {
	relay?: RelayMode;
	from?: string;
	ownerOnly?: boolean;
	raw: string;
	text: string;
	claimState?: string;
	claimProblems?: readonly string[];
}): boolean {
	if (opts.relay === "orchestrator") return false;
	if ((opts.from ?? MAIN) !== MAIN) return false;
	if (opts.ownerOnly) return false;
	if (GATEWAY_NOTICE.test(opts.raw)) return false;
	if (forLines(opts.text) !== "") return false;
	const { tone, text: body } = parseTone(opts.text);
	if (orchestratorOnlyAsk(body)) return false;
	if (tone === "done") return !(opts.claimProblems && opts.claimProblems.length > 0);
	return tone === "fail" || tone === "ask";
}

function labelOf(item: Pick<DirectReport, "lane" | "title">): string {
	const title = item.title.trim();
	return title && title !== item.lane ? `${item.lane} (${title})` : item.lane;
}

function formatFull(item: DirectReport): string {
	const trimmed = item.text.trim();
	const body = trimmed.length > DIRECT_BODY_MAX ? headTail(trimmed, DIRECT_BODY_MAX, 0.65, `\n… (clipped; full: ${item.file}) …\n`) : trimmed;
	const head = `- lane ${labelOf(item)} status=${item.tone} (full: ${item.file})`;
	return body ? `${head}\n${body}` : head;
}

function formatCompact(item: DirectReport): string {
	const first = item.text.split("\n").map(l => l.trim()).find(Boolean) ?? "";
	const summary = first.length > DIRECT_COMPACT_LINE_MAX ? `${first.slice(0, DIRECT_COMPACT_LINE_MAX - 1)}…` : first;
	return `- lane ${labelOf(item)} status=${item.tone}: ${summary} (full: ${item.file})`;
}

const LEAD = "(Already shown directly to the owner in main chat — do not repeat verbatim; use as context if the owner refers to them.)";

export function createDirectRelayStore(file?: string) {
	const items: DirectReport[] = [];
	const load = () => {
		if (!file) return;
		const parsed = readJsonOrQuarantine<unknown>(file, () => [], { keepGood: false });
		if (!Array.isArray(parsed)) return;
		const now = Date.now();
		for (const x of parsed.slice(0, DIRECT_STORE_MAX)) {
			if (!x || typeof x !== "object" || typeof (x as DirectReport).lane !== "string" || typeof (x as DirectReport).text !== "string" || typeof (x as DirectReport).at !== "number") continue;
			const d = x as DirectReport;
			if (typeof d.deliveredAt === "number" && now - d.deliveredAt >= DIRECT_DELIVERED_TTL_MS) continue;
			items.push({ lane: d.lane, title: typeof d.title === "string" ? d.title : "", tone: d.tone, text: d.text, file: typeof d.file === "string" ? d.file : "", at: d.at });
		}
	};
	const save = () => {
		if (!file) return;
		try {
			writeAtomic(file, `${JSON.stringify(items)}\n`);
		} catch (e) {
			log(`direct-relay save failed: ${(e as Error).message}`);
		}
	};
	load();

	function pruneExpired(now: number): boolean {
		let removed = false;
		for (let i = items.length - 1; i >= 0; i--) {
			const d = items[i]!.deliveredAt;
			if (d !== undefined && now - d >= DIRECT_DELIVERED_TTL_MS) {
				items.splice(i, 1);
				removed = true;
			}
		}
		return removed;
	}

	function record(item: Omit<DirectReport, "at" | "deliveredAt"> & { at?: number }): void {
		const idx = items.findIndex(x => x.lane === item.lane);
		if (idx >= 0) items.splice(idx, 1);
		const entry: DirectReport = { ...item, at: item.at ?? Date.now() };
		items.unshift(entry);
		items.sort((a, b) => b.at - a.at);
		if (items.length > DIRECT_STORE_MAX) items.length = DIRECT_STORE_MAX;
		save();
	}

	function formatForPrompt(now = Date.now()): string {
		const pending = items.filter(x => x.deliveredAt === undefined);
		if (!pending.length) return "";
		const lines: string[] = [];
		let full = 0;
		let compact = 0;
		for (const item of pending) {
			const recent = now - item.at <= DIRECT_FULL_WINDOW_MS;
			if (recent && full < DIRECT_FULL_MAX) {
				lines.push(formatFull(item));
				full++;
			} else if (compact < DIRECT_COMPACT_MAX) {
				lines.push(formatCompact(item));
				compact++;
			}
			if (full >= DIRECT_FULL_MAX && compact >= DIRECT_COMPACT_MAX) break;
		}
		if (!lines.length) return "";
		return `<direct-lane-reports>\n${LEAD}\n${lines.join("\n\n")}\n</direct-lane-reports>`;
	}

	function consumeForPrompt(now = Date.now()): string {
		const pruned = pruneExpired(now);
		const out = formatForPrompt(now);
		let staged = false;
		if (out) {
			for (const item of items) {
				if (item.deliveredAt === undefined) {
					item.deliveredAt = now;
					staged = true;
				}
			}
		}
		if (pruned || staged) save();
		return out;
	}

	function ackDelivered(now = Date.now()): number {
		let removed = 0;
		for (let i = items.length - 1; i >= 0; i--) {
			const d = items[i]!.deliveredAt;
			if (d !== undefined && d <= now) {
				items.splice(i, 1);
				removed++;
			}
		}
		if (removed) save();
		return removed;
	}

	function requeueDelivered(): number {
		let restored = 0;
		for (const item of items) {
			if (item.deliveredAt !== undefined) {
				delete item.deliveredAt;
				restored++;
			}
		}
		if (restored) save();
		return restored;
	}

	const peek = (now = Date.now()): DirectReport[] => {
		if (pruneExpired(now)) save();
		return items.map(x => ({ ...x }));
	};
	const clear = (): void => {
		items.length = 0;
		save();
	};

	return { record, formatForPrompt, consumeForPrompt, ackDelivered, requeueDelivered, peek, clear };
}

export const directRelay = createDirectRelayStore(join(DATA_DIR, "direct-relay.json"));
