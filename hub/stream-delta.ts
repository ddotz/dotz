import { DATA_DIR } from "./config.ts";
import { broadcastEphemeral } from "./events.ts";
import { maskSecrets, secretFileValues } from "./public-scrub.ts";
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
	"xox", "xapp-", "aiza", "ya29.", "gocspx-", "1//0",
	"akia", "asia", "abia", "acca", "eyj", "-----begin",
	"https://hooks.slack.com/", "https://discord.com/api/webhooks/", "https://discordapp.com/api/webhooks/",
];
const ACTIVE_SECRET_TAIL_RE = /(?:^|[\s"'`(\[{,;:=])(?:sk-[\w-]*|gh[pousr]_[A-Za-z0-9]*|github_pat_\w*|gl(?:pat|ptt|dt|rt|ft|oas|cbt|imt|soat)-[\w-]*|xox[abposr]?-[\w-]*|xapp-[\w-]*|AIza[\w-]*|ya29\.[\w.-]*|GOCSPX-[\w-]*|1\/\/0[\w-]*|(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]*|eyJ[\w.-]*|-----BEGIN(?:\s+[A-Z0-9]+)*\s*(?:PRIVATE\s+KEY[\s\S]*)?|https:\/\/(?:hooks\.slack\.com\/services|(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks)\/[\w/]*|[MNO][\w-]{12,}\.[\w-]{4,}\.?[\w-]*)$/;
const ACTIVE_KV_TAIL_RE = /(?:^|[\s"'`(\[{,;])(?:(?:(?:Proxy-)?Authorization|Set-Cookie|Cookie)\s*[:=]\s*(?:(?:Bearer|Basic|Token|Bot|Digest)\s+)?|Bearer\s+|[\w-]*?(?:passw(?:or)?d|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|secret[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?)[\w.~+/=@!#$%^*-]*$/i;
const DELIM_RE = /[\s"'`)\]},;]/;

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

function partialPrefixStart(buf: string, exactSecrets: readonly string[]): number {
	const scanFrom = Math.max(0, buf.length - TAIL_WINDOW);
	const slice = buf.slice(scanFrom);
	let lastDelim = -1;
	for (let i = slice.length - 1; i >= 0; i--) {
		if (DELIM_RE.test(slice[i]!)) {
			lastDelim = i;
			break;
		}
	}
	const tokenStart = scanFrom + lastDelim + 1;
	const token = buf.slice(tokenStart);
	if (token) {
		const low = token.toLowerCase();
		for (const prefix of TOKEN_PREFIXES) {
			if (prefix.startsWith(low) && token.length < prefix.length) return tokenStart;
		}
		for (const secret of exactSecrets) {
			if (secret.startsWith(token)) return tokenStart;
		}
	}
	return buf.length;
}

function safeSecretCut(buf: string, exactSecrets: readonly string[]): number {
	if (!buf) return 0;
	const active = ACTIVE_SECRET_TAIL_RE.exec(buf);
	let cut = buf.length;
	if (active) {
		const idx = active.index + (active[0] && DELIM_RE.test(active[0][0]!) ? 1 : 0);
		cut = Math.min(cut, idx);
	}
	const kv = ACTIVE_KV_TAIL_RE.exec(buf);
	if (kv) {
		const idx = kv.index + (kv[0] && DELIM_RE.test(kv[0][0]!) ? 1 : 0);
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
	swallowSecretTail: boolean;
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
		if (!raw && !st.secretCarry) return;
		let input = raw;
		if (st.swallowSecretTail) {
			const delimIdx = input.search(DELIM_RE);
			if (delimIdx < 0) {
				if (final) st.swallowSecretTail = false;
				return;
			}
			st.swallowSecretTail = false;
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
				release = buf;
				st.swallowSecretTail = true;
			} else {
				release = buf.slice(0, cut);
				st.secretCarry = held;
			}
		}
		if (!release) return;
		let safe = maskSecrets(release, secrets).text;
		if (st.tail) {
			const combined = maskSecrets(st.tail + release, secrets).text;
			if (combined !== st.tail + safe) {
				safe = combined.startsWith(st.tail) ? combined.slice(st.tail.length) : maskSecrets(safe, secrets).text;
			}
		}
		if (!safe) return;
		st.tail = (st.tail + safe).slice(-TAIL_WINDOW);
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
			swallowSecretTail: false,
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
