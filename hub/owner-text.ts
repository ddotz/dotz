// The one rule of what reaches the owner's screen: a model's text passes ownerText before it is stored (events.ts emit) and before it leaves for
// Discord (discord.ts send, edit, progress), whoever wrote it, so a new path cannot skip it (hub/owner-text-paths.test.ts fails on one that tries). The other
// messengers read the stored event (messenger.ts), and a stored old message passes it on the way to the page (shownEvent), so the page only ever reads canonical
// blocks. The card comes from one grammar: the parser in hub/choices.ts, mirrored by web/js/10-decision-card.js and held to it by hub/owner-text.test.ts.
// No model call. This runs on every message: a text without "결정" or a question leaves at normalizeAsk's first regex.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeAsk, normalizeHeaded } from "./ask-normalize.ts";
import { cardBlock, D_OPT, DECISION_HEAD } from "./choices.ts";
import { DATA_DIR, log } from "./config.ts";
import { canonicalDraft } from "./draft-approval.ts";
import { resolveSpecFence } from "./message-spec-of.ts";
import { splitTone, stripLater, TONE_EMOJI } from "./tone.ts";

const FENCE = /^\s*```/;
const QUESTION = /[?？]|까요|나요|주세요/;

// Every "결정:" line that no card can come from: fewer than 2 options before the next head, outside fences.
export function brokenHeads(text: string): string[] {
	const broken: string[] = [];
	let fence = false, head: string | undefined, options = 0;
	const close = () => {
		if (head !== undefined && options < 2) broken.push(head);
	};
	for (const line of text.split("\n")) {
		if (FENCE.test(line)) fence = !fence;
		else if (fence) continue;
		else if (DECISION_HEAD.test(line)) {
			close();
			head = line.trim();
			options = 0;
		} else if (D_OPT.test(line)) options++;
	}
	close();
	return broken;
}

const FENCE_OPEN = /^[ \t]{0,3}(`{3,})([^\r\n`]*)\r?$/;
const FENCE_CLOSE = /^[ \t]{0,3}(`{3,})[ \t]*\r?$/;
const stepFence = (fence: number, line: string): number => {
	if (fence) {
		const c = FENCE_CLOSE.exec(line);
		return c && c[1]!.length >= fence ? 0 : fence;
	}
	const o = FENCE_OPEN.exec(line);
	return o ? o[1]!.length : 0;
};

// A question that cannot be a card reads as a question; a statement keeps its words. Either way the owner reads it and can answer in the chat.
function plainHead(text: string, heads: string[]): string {
	let fence = 0;
	return text.split("\n").map(line => {
		const next = stepFence(fence, line);
		if (fence || next) { fence = next; return line; }
		return heads.includes(line.trim()) && QUESTION.test(line) ? line.replace(DECISION_HEAD, "$1") : line;
	}).join("\n");
}

// The model's card markers (hub/reply-chat.ts cardMarkers: [send <ref>], [drop <ref>], [revise <ref>] <change>, [handled <ref>] <why>) are for code: a line that no open
// card took (a closed card, a ref the model made up) is dropped. A marker inside a sentence is no marker and stays.
const MARKER_LINE = /^[ \t]*\[(?:send|drop|revise|handled)\s/;
function filterMarkerLines(text: string): { text: string; hit: string[] } {
	if (!/\[(?:send|drop|revise|handled)\s/.test(text)) return { text, hit: [] };
	let fence = 0;
	const hit: string[] = [], out: string[] = [];
	for (const line of text.split("\n")) {
		const next = stepFence(fence, line);
		if (fence || next) { fence = next; out.push(line); continue; }
		if (MARKER_LINE.test(line)) { hit.push(line); continue; }
		out.push(line);
	}
	return hit.length ? { text: out.join("\n").replace(/\s+$/, ""), hit } : { text, hit };
}
export const stripMarkerLines = (text: string): string => filterMarkerLines(text).text;
function dropMarkerLines(text: string): string {
	const r = filterMarkerLines(text);
	if (!r.hit.length) return text;
	log(`card marker not shown: ${r.hit.map(l => l.trim().slice(0, 120)).join(" | ")}`);
	return r.text;
}

// Only line 1's status marker is the message's tone; one opening a later line (a card, then "[done] PR을 반영했어요") reaches the owner as its emoji,
// not as "[done]". In front of a "결정:" line it goes: that line is a card, and a card has no mark.
function laterTones(text: string): string {
	if (!text.includes("[")) return text;
	let fence = false;
	return text.split("\n").map((line, i) => {
		if (FENCE.test(line)) fence = !fence;
		const lead = line.length - line.trimStart().length;
		const { tone, rest } = fence || i === 0 ? {} : splitTone(line.slice(lead));
		if (!tone) return line;
		return line.slice(0, lead) + (DECISION_HEAD.test(rest!) ? rest : `${TONE_EMOJI[tone]} ${rest}`);
	}).join("\n");
}

// A bold "**결정: ...까요?**" line with no option under it is a yes/no question the model meant as a card (orchestrator 2026-11-12): it gets 예 / 아니요.
const BOLD_HEAD = /^\s*\*\*\s*(?:결정|decision(?: needed)?)\s*[:：][^*\n]+\*\*\s*$/i;
// An option of its block, as the model writes it: after a context line, as a list item ("- **1) 이름**: 설명"); normalizeAsk reshapes it later.
const LISTED_OPT = /^\s*(?:[-*+][ \t]+)?(?:\*\*)?\s*\d{1,2}\)\s*\S/;
const DO_QUESTION = /^([^,?？]+?)할까요\s*[?？]?$/;
const NOT_ONE_ACTION = /어떻게|무엇|뭘|뭐|어디|언제|누구|어느|몇|왜|얼마|어떤|할까요|(?:^|\s)안\s*$|야\s*$/;
const PLAIN_YES_NO = ["물은 대로 하라고 답해요.", "하지 말라고 답해요."] as const;
function yesNoCards(text: string): string {
	if (!text.includes("**")) return text;
	const lines = text.split("\n");
	let fence = false;
	return lines.map((line, i) => {
		if (FENCE.test(line)) fence = !fence;
		if (fence || !BOLD_HEAD.test(line) || !QUESTION.test(line)) return line;
		const after = lines.slice(i + 1), end = after.findIndex(l => DECISION_HEAD.test(l) || FENCE.test(l));
		if ((end < 0 ? after : after.slice(0, end)).some(l => LISTED_OPT.test(l))) return line;
		const question = DECISION_HEAD.exec(line)![1]!;
		const act = DO_QUESTION.exec(question.split(" · ").at(-1)!.trim())?.[1];
		const [yes, no] = act && !NOT_ONE_ACTION.test(act) ? [`${act}해요.`, `${act}하지 않아요.`] : PLAIN_YES_NO;
		return cardBlock({ subject: "", question, options: [{ name: "예", result: yes }, { name: "아니요", result: no }] });
	}).join("\n");
}

/** What may reach the owner. onBroken gets each "결정:" line no card came from; only the store passes it, so one message counts once. `gateway`: text the gateway wrote, where only a "결정:" block is one. */
export function ownerText(text: string, onBroken?: (head: string) => void, gateway = false): string {
	text = resolveSpecFence(stripLater(dropMarkerLines(text)));
	if (!text.includes("결정") && !/decision|\[ask\]|[?？]|까요|주세요/i.test(text)) return laterTones(text);
	text = yesNoCards(text);
	const out = canonicalDraft(gateway ? normalizeHeaded(text) : normalizeAsk(text));
	const heads = brokenHeads(out);
	if (heads.length && onBroken) for (const head of heads) onBroken(head);
	return laterTones(heads.length ? plainHead(out, heads) : out);
}

const SHAPED = new Set(["out", "lane_report", "result"]);
/** The event kinds whose text is drawn as a message of the assistant. Any new kind that holds model text belongs here (hub/owner-text-paths.test.ts). */
export const ownerKind = (kind: string): boolean => SHAPED.has(kind);

// A bug, not a style issue: the owner got text where he should have had buttons. One line per case in the gateway log and in ask-broken.jsonl, so it can be counted.
let broken = 0;
export const brokenCount = (): number => broken;
export function noteBroken(source: string, head: string): void {
	broken++;
	log(`BUG decision without a card from ${source}: ${head.slice(0, 120)}`);
	try {
		appendFileSync(join(DATA_DIR, "ask-broken.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), source, head })}\n`);
	} catch (e) {
		log(`ask-broken.jsonl not written: ${e}`);
	}
}

/** A stored event as the page reads it: a message from before the rule gets its card now. The store stays as it was; nothing is counted for old text. */
export function shownEvent<E extends { kind: string; source?: unknown; text?: unknown }>(e: E): E {
	if (!ownerKind(e.kind) || typeof e.text !== "string") return e;
	const text = ownerText(e.text, undefined, e.source === "gateway");
	return text === e.text ? e : { ...e, text };
}
