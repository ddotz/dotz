import { DATA_DIR } from "./config.ts";
import { broadcastEphemeral } from "./events.ts";
import { maskSecrets, secretFileValues, secretMark } from "./public-scrub.ts";
import { isLater, isSilent } from "./tone.ts";

export type TextDeltaFrame = {
	kind: "text_delta";
	source: string;
	target: string;
	turn: number;
	seq: number;
	delta: string;
};

export type TextDeltaEndFrame = {
	kind: "text_delta_end";
	source: string;
	target: string;
	turn: number;
	reason: string;
};

export type StreamFrame = TextDeltaFrame | TextDeltaEndFrame;

export type StreamDeltaOpts = {
	emit?: (frame: StreamFrame) => void;
	flushMs?: number;
	flushChars?: number;
	secretValues?: () => readonly string[];
};

const DEFAULT_FLUSH_MS = 16;
const DEFAULT_FLUSH_CHARS = 24;
const LEAD_HOLD_MAX = 24;
const TAIL_WINDOW = 64;
const SECRET_CARRY_MAX = 256;
const SECRET_REFRESH_MS = 30_000;

const LEAD_STATUS_RE = /^\[(?:done|run|wait|ask|fail|warn|완료|진행|대기|결정|실패|경고)\][ \t]+/i;
const LEAD_STATUS_NL_RE = /^\[(?:done|run|wait|ask|fail|warn|완료|진행|대기|결정|실패|경고)\][ \t]*\r?\n/i;
const SUPPRESS_PREFIX_RE = /^(?:(?:`|\*\*)?\[later\]|<(?:resolves|project-info)\b|<!--|\[revise\b|Ask:[ \t])/i;
const HOLD_PREFIXES = [
	"[done]", "[run]", "[wait]", "[ask]", "[fail]", "[warn]",
	"[완료]", "[진행]", "[대기]", "[결정]", "[실패]", "[경고]",
	"[later]", "`[later]`", "**[later]**",
	"<resolves>", "<project-info>", "<!--", "[revise", "ask:",
];

const TOKEN_PREFIXES = [
	"sk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_",
	"glpat-", "glptt-", "gldt-", "glrt-", "glft-", "gloas-", "glcbt-", "glimt-", "glsoat-",
	"xoxb-", "xoxa-", "xoxp-", "xoxo-", "xoxs-", "xoxr-", "xapp-",
	"aiza", "ya29.", "gocspx-", "1//0",
	"akia", "asia", "abia", "acca", "eyj", "-----begin", "bearer ",
	"https://hooks.slack.com/", "https://discord.com/api/webhooks/", "https://discordapp.com/api/webhooks/",
];
const ACTIVE_SECRET_TAIL_RE = /(?:^|[\s"'`()[\]{},;:=/?&@<>])(?:sk-[\w-]*|gh[pousr]_[A-Za-z0-9]*|github_pat_\w*|gl(?:pat|ptt|dt|rt|ft|oas|cbt|imt|soat)-[\w-]*|xox[abposr]?(?:-[\w-]*)?|xapp-[\w-]*|AIza[\w-]*|ya29\.[\w.-]*|GOCSPX-[\w-]*|1\/\/0[\w-]*|(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]*|eyJ[\w.-]*|https:\/\/(?:hooks\.slack\.com\/services|(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks)\/[\w/]*|[MNO][\w-]{12,}\.[\w-]{4,}\.?[\w-]*)$/;
const ACTIVE_KV_TAIL_RE = /(?:^|[\s"'`()[\]{},;:=])(?:(?:(?:Proxy-)?Authorization|Set-Cookie|Cookie)\s*[:=]\s*(?:(?:Bearer|Basic|Token|Bot|Digest)\s+)?|Bearer\s+|[\w-]*?(?:passw(?:or)?d|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|secret[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?)[\w.~+/=@!#$%^*-]*$/i;
const HARD_DELIM_RE = /[\s"'`()[\]{},;:=/?&@<>]/;
const SOFT_DELIM_RE = /[\s"'`()[\]{},;=?&@<>]/;
const SWALLOW_DELIM_RE = /[\s"'`()[\]{},;<>]/;
const PEM_BEGIN_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END_RE = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/;

type LeadDecision = { action: "hold" } | { action: "suppress" } | { action: "release"; text: string };

function classifyLead(raw: string): LeadDecision {
	let work = raw.replace(/^[ \t]+/, "");
	if (!work) return raw.length < LEAD_HOLD_MAX ? { action: "hold" } : { action: "release", text: raw };
	for (;;) {
		const m = LEAD_STATUS_RE.exec(work) ?? LEAD_STATUS_NL_RE.exec(work);
		if (!m) break;
		work = work.slice(m[0].length);
		if (!work) return { action: "hold" };
	}
	if (SUPPRESS_PREFIX_RE.test(work)) return { action: "suppress" };
	const trimmed = work.trim();
	if (trimmed === "-" || /^ok?$/i.test(trimmed)) return work.length < LEAD_HOLD_MAX ? { action: "hold" } : { action: "release", text: work };
	if (work.length < LEAD_HOLD_MAX) {
		const low = work.toLowerCase();
		for (const p of HOLD_PREFIXES) {
			if (p.startsWith(low)) return { action: "hold" };
		}
		if (/^\[(?:done|run|wait|ask|fail|warn|완료|진행|대기|결정|실패|경고)\][ \t]*$/i.test(work)) return { action: "hold" };
	}
	return { action: "release", text: work };
}

function lastDelimPos(slice: string, re: RegExp): number {
	for (let i = slice.length - 1; i >= 0; i--) {
		if (re.test(slice[i]!)) return i;
	}
	return -1;
}

function openPemStart(buf: string): number {
	const idx = buf.lastIndexOf("-----BEGIN");
	if (idx < 0) return buf.length;
	const tail = buf.slice(idx);
	const beginMatch = PEM_BEGIN_RE.exec(tail);
	if (beginMatch) {
		const afterBegin = tail.slice(beginMatch.index + beginMatch[0].length);
		return PEM_END_RE.test(afterBegin) ? buf.length : idx;
	}
	if (!tail.includes("\n") && tail.length < 64 && /^-----BEGIN(?: [A-Z0-9-]+)* ?$/.test(tail)) return idx;
	return buf.length;
}

function partialPrefixStart(buf: string, exactSecrets: readonly string[]): number {
	let cut = buf.length;
	const scanFrom = Math.max(0, buf.length - TAIL_WINDOW);
	const slice = buf.slice(scanFrom);
	const softStart = scanFrom + lastDelimPos(slice, SOFT_DELIM_RE) + 1;
	const hardStart = scanFrom + lastDelimPos(slice, HARD_DELIM_RE) + 1;
	for (const start of softStart === hardStart ? [softStart] : [softStart, hardStart]) {
		const token = buf.slice(start);
		if (!token) continue;
		const low = token.toLowerCase();
		for (const prefix of TOKEN_PREFIXES) {
			if (prefix.startsWith(low) && token.length < prefix.length) {
				if (start < cut) cut = start;
				break;
			}
		}
	}
	for (const secret of exactSecrets) {
		if (secret.length < 2) continue;
		const from = Math.max(0, buf.length - (secret.length - 1));
		const firstChar = secret[0]!;
		let pos = buf.indexOf(firstChar, from);
		while (pos !== -1) {
			if (secret.startsWith(buf.slice(pos))) {
				if (pos < cut) cut = pos;
				break;
			}
			pos = buf.indexOf(firstChar, pos + 1);
		}
	}
	return cut;
}

function safeSecretCut(buf: string, exactSecrets: readonly string[]): number {
	if (!buf) return 0;
	let cut = openPemStart(buf);
	const active = ACTIVE_SECRET_TAIL_RE.exec(buf);
	if (active) {
		const idx = active.index + (active[0] && HARD_DELIM_RE.test(active[0][0]!) ? 1 : 0);
		cut = Math.min(cut, idx);
	}
	const kv = ACTIVE_KV_TAIL_RE.exec(buf);
	if (kv) {
		const idx = kv.index + (kv[0] && HARD_DELIM_RE.test(kv[0][0]!) ? 1 : 0);
		cut = Math.min(cut, idx);
	}
	cut = Math.min(cut, partialPrefixStart(buf, exactSecrets));
	return cut;
}

type StreamState = {
	target: string;
	turn: number;
	seq: number;
	pending: string;
	tail: string;
	timer: ReturnType<typeof setTimeout> | undefined;
	started: boolean;
	suppressed: boolean;
	leadBuf: string;
	leadResolved: boolean;
	secretCarry: string;
	swallowMode: "none" | "token" | "pem";
	swallowCarry: string;
};

let cachedSecretList: { at: number; values: string[] } | undefined;
function defaultSecretValues(): readonly string[] {
	const now = Date.now();
	if (cachedSecretList && now - cachedSecretList.at < SECRET_REFRESH_MS) return cachedSecretList.values;
	const values = secretFileValues(DATA_DIR);
	cachedSecretList = { at: now, values };
	return values;
}

export function createStreamDelta(opts: StreamDeltaOpts = {}) {
	const emit = opts.emit ?? broadcastEphemeral;
	const flushMs = opts.flushMs ?? DEFAULT_FLUSH_MS;
	const flushChars = opts.flushChars ?? DEFAULT_FLUSH_CHARS;
	const getSecrets = opts.secretValues ?? defaultSecretValues;
	const streams = new Map<string, StreamState>();
	const turns = new Map<string, number>();

	function nextTurn(source: string): number {
		const t = (turns.get(source) ?? 0) + 1;
		turns.set(source, t);
		return t;
	}

	function emitMasked(source: string, st: StreamState, raw: string, final: boolean): void {
		if (!raw && !st.secretCarry && st.swallowMode === "none") return;
		let input = raw;
		if (st.swallowMode === "pem") {
			const searchBuf = st.swallowCarry + input;
			const endMatch = PEM_END_RE.exec(searchBuf);
			if (!endMatch) {
				if (final) {
					st.swallowMode = "none";
					st.swallowCarry = "";
				} else {
					st.swallowCarry = searchBuf.slice(-TAIL_WINDOW);
				}
				return;
			}
			st.swallowMode = "none";
			st.swallowCarry = "";
			input = searchBuf.slice(endMatch.index + endMatch[0].length);
		} else if (st.swallowMode === "token") {
			const delimIdx = input.search(SWALLOW_DELIM_RE);
			if (delimIdx < 0) {
				if (final) st.swallowMode = "none";
				return;
			}
			st.swallowMode = "none";
			input = input.slice(delimIdx);
		}
		const buf = st.secretCarry + input;
		st.secretCarry = "";
		if (!buf) return;
		const secrets = getSecrets();
		let release: string;
		if (final) {
			release = buf;
		} else {
			const cut = safeSecretCut(buf, secrets);
			const held = buf.slice(cut);
			if (held.length > SECRET_CARRY_MAX) {
				if (PEM_BEGIN_RE.test(held)) {
					release = buf;
					st.swallowMode = "pem";
					st.swallowCarry = held.slice(-TAIL_WINDOW);
				} else {
					const jwtTail = /(?:^|[\s"'`()[\]{},;:=/?&@<>])(eyJ[\w.-]*)$/.exec(held);
					if (jwtTail) {
						const maskedHeld = maskSecrets(held, secrets);
						if (Object.keys(maskedHeld.hits).length > 0) {
							release = buf;
						} else {
							const jwtStart = cut + jwtTail.index + (jwtTail[0].length - jwtTail[1]!.length);
							release = `${buf.slice(0, jwtStart)}${secretMark("jwt")}`;
						}
						st.swallowMode = "token";
					} else {
						release = buf;
						st.swallowMode = "token";
					}
				}
			} else {
				release = buf.slice(0, cut);
				st.secretCarry = held;
			}
		}
		if (!release) return;
		let safe = maskSecrets(release, secrets).text;
		let nextTail = (st.tail + safe).slice(-TAIL_WINDOW);
		if (st.tail) {
			const combined = maskSecrets(st.tail + release, secrets).text;
			if (combined !== st.tail + safe) {
				let lcp = 0;
				const maxLcp = Math.min(st.tail.length, combined.length);
				while (lcp < maxLcp && st.tail.charCodeAt(lcp) === combined.charCodeAt(lcp)) lcp++;
				safe = combined.slice(lcp);
				nextTail = combined.slice(-TAIL_WINDOW);
			}
		}
		if (!safe) return;
		st.tail = nextTail;
		st.started = true;
		st.seq++;
		emit({ kind: "text_delta", source, target: st.target, turn: st.turn, seq: st.seq, delta: safe });
	}

	function flush(source: string, final = false): void {
		const st = streams.get(source);
		if (!st) return;
		if (st.timer) {
			clearTimeout(st.timer);
			st.timer = undefined;
		}
		const chunk = st.pending;
		st.pending = "";
		emitMasked(source, st, chunk, final);
	}

	function ensureState(source: string, target: string): StreamState {
		const existing = streams.get(source);
		if (existing) {
			if (existing.target !== target) {
				end(source, "retarget");
			} else {
				return existing;
			}
		}
		const st: StreamState = {
			target,
			turn: nextTurn(source),
			seq: 0,
			pending: "",
			tail: "",
			timer: undefined,
			started: false,
			suppressed: false,
			leadBuf: "",
			leadResolved: false,
			secretCarry: "",
			swallowMode: "none",
			swallowCarry: "",
		};
		streams.set(source, st);
		return st;
	}

	function push(source: string, target: string, delta: string): void {
		if (!delta || !target) return;
		const st = ensureState(source, target);
		if (st.suppressed) return;
		let ready = delta;
		if (!st.leadResolved) {
			st.leadBuf += delta;
			const dec = classifyLead(st.leadBuf);
			if (dec.action === "hold") return;
			if (dec.action === "suppress") {
				st.suppressed = true;
				st.leadBuf = "";
				return;
			}
			st.leadResolved = true;
			st.leadBuf = "";
			ready = dec.text;
		}
		if (!ready) return;
		st.pending += ready;
		if (st.pending.length >= flushChars) {
			flush(source, false);
		} else if (!st.timer) {
			st.timer = setTimeout(() => flush(source, false), flushMs);
			st.timer.unref?.();
		}
	}

	function end(source: string, reason = "turn_end"): void {
		const st = streams.get(source);
		if (!st) return;
		if (st.timer) {
			clearTimeout(st.timer);
			st.timer = undefined;
		}
		streams.delete(source);
		if (st.suppressed) return;
		if (!st.leadResolved) {
			const trimmed = st.leadBuf.trim();
			if (!trimmed || isSilent(trimmed) || isLater(trimmed) || /^ok$/i.test(trimmed)) return;
			return;
		}
		if (reason === "assistant" || reason === "turn_end") {
			const chunk = st.pending;
			st.pending = "";
			emitMasked(source, st, chunk, true);
		}
		if (st.started) {
			emit({ kind: "text_delta_end", source, target: st.target, turn: st.turn, reason });
		}
	}

	function clearAll(): void {
		for (const st of streams.values()) {
			if (st.timer) clearTimeout(st.timer);
		}
		streams.clear();
		turns.clear();
	}

	return { push, flush, end, clearAll };
}

export const streamDelta = createStreamDelta();
