// Pure message formatting for hub/discord.ts: text -> Discord payloads (chunking, plain/readable text, reply reference).
// Moved out of discord.ts unchanged; discord.ts re-exports the public functions. No module state, no imports from discord.ts.
import { isSnowflake } from "./threads.ts";
import { DECISION_HEAD } from "./choices.ts";
import { dropForLine } from "./forline.ts";
import { dropIdNote } from "./notice.ts";
import type { MessageSpec } from "./message-spec.ts";
import { specOf } from "./message-spec-of.ts";
import { escapeStrayTildes, renderDiscord } from "./spec-discord.ts";
import { replaceFileLinks } from "./spec-inline.ts";
import { claimWord, dropClaim, metaToSubtext, parseTone, plainChoice, TONE_EMOJI } from "./tone.ts";

const LIMIT = 1900;
const TARGET_REF = /(?<![\w<#])(?:ch|th):(\d{17,20})\b/g;
export const noEmoji = (s: string) => s.replace(/ ?[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}]+/gu, "");
// The body keeps the one emoji that carries a meaning of the gateway's own: the failure stripMarkers leaves behind.
const noModelEmoji = (s: string) => s.split(TONE_EMOJI.fail).map(noEmoji).join(TONE_EMOJI.fail);

export function safeCut(s: string, max: number): number {
	if (max >= s.length) return s.length;
	if (max <= 0) return 0;
	const c = s.charCodeAt(max - 1);
	return c >= 0xd800 && c <= 0xdbff ? max - 1 : max;
}

type FenceState = { open: string; close: string } | null;

function fenceStateOf(s: string): FenceState {
	let state: FenceState = null;
	for (const line of s.split("\n")) {
		const m = /^[ \t]*(`{3,})([^\n]*)$/.exec(line);
		if (!m) continue;
		if (!state) state = { open: `${m[1]!}${m[2]!.trim()}`, close: m[1]! };
		else if (!m[2]!.trim() && m[1]!.length >= state.close.length) state = null;
	}
	return state;
}

export function truncateSafe(text: string, limit: number): string {
	if (text.length <= limit) return text;
	let cut = safeCut(text, limit);
	const head = text.slice(0, cut);
	const open = fenceStateOf(head);
	if (!open) return head;
	const suffix = `\n${open.close}`;
	if (limit <= suffix.length) return head;
	cut = safeCut(text, limit - suffix.length);
	const trimmed = text.slice(0, cut);
	const stillOpen = fenceStateOf(trimmed);
	return stillOpen ? `${trimmed}\n${stillOpen.close}` : trimmed;
}

export function splitFenced(text: string, limit: number, minNl = Math.floor(limit / 2)): string[] {
	const out: string[] = [];
	let rest = text;
	while (rest.length > limit) {
		const leadFence = /^[ \t]*`{3,}[^\n]*\n/.exec(rest)?.[0].length ?? 0;
		const minCut = Math.max(minNl, leadFence + 1);
		const pickCut = (cap: number): number => {
			const nl = rest.lastIndexOf("\n", cap);
			if (nl >= minCut && nl > 0) return nl;
			const c = safeCut(rest, cap);
			if (c > 0) return c;
			const first = rest.charCodeAt(0);
			return first >= 0xd800 && first <= 0xdbff && rest.length >= 2 ? 2 : 1;
		};
		let cut = pickCut(limit);
		let open = fenceStateOf(rest.slice(0, cut));
		if (open) {
			const suffix = `\n${open.close}`;
			const innerCap = limit - suffix.length;
			if (innerCap > open.open.length + 1) {
				cut = pickCut(innerCap);
				open = fenceStateOf(rest.slice(0, cut));
			} else {
				open = null;
			}
		}
		if (open) {
			const headRaw = rest.slice(0, cut);
			const lastNl = headRaw.lastIndexOf("\n");
			const lastLine = lastNl < 0 ? headRaw : headRaw.slice(lastNl + 1);
			if (/^[ \t]*`{3,}[^\n]*$/.test(lastLine) && lastNl > 0) {
				out.push(headRaw.slice(0, lastNl));
				rest = rest.slice(lastNl + 1);
				continue;
			}
			out.push(`${headRaw}\n${open.close}`);
			rest = `${open.open}\n${rest.slice(cut).replace(/^\n/, "")}`;
		} else {
			out.push(rest.slice(0, cut));
			rest = rest.slice(cut).replace(/^\n/, "");
		}
	}
	out.push(rest);
	return out;
}

function split(text: string, limit = LIMIT): string[] {
	return splitFenced(text, limit, Math.min(200, Math.floor(limit / 2))).filter(s => s.trim());
}

// One answer is one message. Text within LIMIT goes out whole; longer text is cut only at paragraph boundaries (a blank
// line outside a ``` fence) into the fewest messages, paragraphs packed greedily and joined by a blank line. A line ending
// in ":" stays with the paragraph after it, and a single paragraph over LIMIT falls back to the line-based split().
export function chunks(text: string, limit = LIMIT): string[] {
	if (!text.trim()) return [];
	if (text.length <= limit) return [text];
	const blocks: string[] = [];
	let cur: string[] = [];
	let fence = false;
	for (const line of text.split("\n")) {
		if (/^\s*```/.test(line)) fence = !fence;
		// Keep a decision's question with its options, even when a long quoted draft immediately precedes it.
		if (!fence && DECISION_HEAD.test(line) && cur.length) {
			blocks.push(cur.join("\n"));
			cur = [];
		}
		if (!fence && !line.trim()) {
			if (cur.length) blocks.push(cur.join("\n"));
			cur = [];
		} else cur.push(line);
	}
	if (cur.length) blocks.push(cur.join("\n"));
	const paragraphs: string[] = [];
	for (const b of blocks) {
		if (paragraphs.length && /:\s*$/.test(paragraphs.at(-1)!)) paragraphs[paragraphs.length - 1] += `\n\n${b}`;
		else paragraphs.push(b);
	}
	const out: string[] = [];
	let acc = "";
	for (const p of paragraphs) {
		if (acc && acc.length + 2 + p.length <= limit) acc += `\n\n${p}`;
		else if (p.length > limit) {
			if (acc) out.push(acc);
			const parts = split(p, limit);
			acc = parts.pop() ?? "";
			out.push(...parts);
		} else {
			if (acc) out.push(acc);
			acc = p;
		}
	}
	if (acc) out.push(acc);
	return out;
}

// `embeds: []` appears only on PATCH (see edit()), so it is optional.
export type Body = { content: string; components?: unknown[]; embeds?: never[]; allowed_mentions?: { parse: never[]; replied_user?: boolean; users?: string[] }; message_reference?: { message_id: string; fail_if_not_exists: boolean } };
export const mentionsOff = { parse: [] as never[] };
export const reference = (replyTo?: string) => (replyTo && isSnowflake(replyTo) ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {});

// Plain message text: the explicit marker becomes the one status emoji, the model's own emoji are stripped (before the
// status emoji is added), choice blocks lose their quote prefixes and meta lines become subtext.
function plainParts(text: string, spec: (body: string) => MessageSpec | null = specOf): { emoji: string; body: string } {
	const { tone, text: parsed } = parseTone(dropForLine(text));
	const bare = tone ? parsed.trimStart() : parsed, claim = claimWord(bare);
	const plain = (s: string) => noModelEmoji(metaToSubtext(plainChoice(escapeStrayTildes(readable(s)))));
	const shaped = spec(dropClaim(bare));
	const body = shaped ? noModelEmoji(rowRefs(renderDiscord(shaped, plain))) : plain(dropClaim(bare));
	return { emoji: tone ? TONE_EMOJI[tone] : "", body: body.trimStart() + (claim ? `\n-# ${claim}` : "") };
}

// The internal ids a row of a spec can hold, treated as readable() treats a line of text; fences stay.
const rowRefs = (body: string): string => {
	let fence = false;
	return body.split("\n").map(line => {
		if (/^\s*```/.test(line)) fence = !fence;
		return fence || /^\s*```/.test(line) ? line : dropIdNote(line).replace(TARGET_REF, "<#$1>");
	}).join("\n");
};

// Discord-mobile layout the model cannot break, outside ``` fences: a "# heading" becomes a bold line, a "| table |"
// becomes "a · b" lines (separator rows dropped), and raw ch:<id> / th:<id> targets become channel links.
export function readable(text: string): string {
	let fence = false;
	const out: string[] = [];
	for (let line of text.split("\n")) {
		if (/^\s*```/.test(line)) {
			fence = !fence;
			out.push(line);
			continue;
		}
		if (fence) {
			out.push(line);
			continue;
		}
		line = replaceFileLinks(dropIdNote(line), label => `\`${label}\``);
		const h = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
		if (h && !line.startsWith("-# ")) {
			out.push(`**${h[1]!.replace(/\*\*/g, "")}**`);
			continue;
		}
		// Discord has no rule: a "---" line would show as three dashes, a blank line divides the same.
		if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
			out.push("");
			continue;
		}
		if (/^\s*\|.*\|\s*$/.test(line)) {
			if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
			out.push(line.trim().replace(/^\|\s*|\s*\|$/g, "").split(/\s*\|\s*/).filter(Boolean).join(" · "));
			continue;
		}
		out.push(line.replace(TARGET_REF, "<#$1>"));
	}
	return out.join("\n");
}

// What goes on the wire for one send: plain content only, split by chunks(); the status emoji leads the first message.
// Pure, so it is testable offline.
// `ping` is the owner's id for a late answer: the first part pings him, through the reply reference when it has one,
// else with a mention (the only parts that may notify anyone).
export function buildPayloads(text: string, replyTo?: string, limit = LIMIT, ping?: string, spec?: (body: string) => MessageSpec | null): Body[] {
	const { emoji, body } = plainParts(text, spec);
	const pieces = body.trim() ? chunks(body, limit) : emoji ? [""] : [];
	return pieces.map((piece, i) => {
		const lead = i === 0 && emoji ? (piece ? `${emoji} ${piece}` : emoji) : piece;
		const ref = i === 0 ? reference(replyTo) : {};
		if (i !== 0 || !ping) return { content: lead, allowed_mentions: mentionsOff, ...ref };
		if ("message_reference" in ref) return { content: lead, allowed_mentions: { parse: [], replied_user: true }, ...ref };
		return { content: `<@${ping}> ${lead}`, allowed_mentions: { parse: [], users: [ping] }, ...ref };
	});
}

// One message that is edited in place or posted as a progress note: never split, too long text is cut to fit.
export function buildSingle(text: string): Body {
	const { emoji, body } = plainParts(text);
	return { content: truncateSafe(emoji && body ? `${emoji} ${body}` : emoji || body, LIMIT) };
}
