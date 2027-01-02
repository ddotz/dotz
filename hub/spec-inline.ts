// The inline markdown of a spec string (**b**, *i*, ~~s~~, `code`, [label](https://…), a bare https url) as tokens, for the renderers (hub/spec-*.ts).
// Only http(s) becomes a link; any other scheme stays literal text, which every renderer escapes. No imports: the tokens carry no surface syntax.
export type Inline = { t: "text" | "b" | "i" | "s" | "code" | "link"; text: string; href?: string };

// A strike is a deliberate pair: the opening ~~ starts the line or follows whitespace or an opening bracket, quote or mark and is followed by a non-space;
// the closing ~~ follows a non-space and ends the line or is followed by whitespace, punctuation or a closing mark. Any other ~~ (10~~20, A ~~ B) is text.
// web/js/02-basic-markdown.js inline() keeps the same rule on escaped html; change both together (hub/basic-markdown-strike.test.ts).
export const STRIKE =
	"(?<![^\\s(\\[{<\"'*\u201c\u2018\u300c\u300e\uff08\u3010])~~(?=\\S)(?<s>(?:(?!~~).)+?)(?<=\\S)~~(?![^\\s.,;:!?)\\]}>\"'*\u201d\u2019\u300d\u300f\uff09\u3011\u2026])";

export interface ScannedMdLink {
	label: string;
	url: string;
	end: number;
}

export function scanMdLink(s: string, at: number, allowSpace: boolean | "file" = true): ScannedMdLink | null {
	if (s[at] !== "[") return null;
	const eol = s.indexOf("\n", at);
	const limit = eol < 0 ? s.length : eol;
	let j = at + 1;
	let depth = 1;
	while (j < limit) {
		const ch = s[j]!;
		if (ch === "\r") return null;
		if (ch === "`") {
			const bt = s.indexOf("`", j + 1);
			if (bt > j && bt < limit) {
				j = bt + 1;
				continue;
			}
		} else if (ch === "[") {
			if (++depth > 32) return null;
		} else if (ch === "]") {
			if (--depth === 0) break;
		}
		j++;
	}
	if (depth !== 0 || j + 1 >= limit || s[j + 1] !== "(") return null;
	const uStart = j + 2;
	const isFile = /^file:\/\//i.test(s.slice(uStart, uStart + 7));
	const spOk = allowSpace === "file" ? isFile : allowSpace;
	let k = uStart;
	let pDepth = 1;
	while (k < limit) {
		const ch = s[k]!;
		if (ch === "\r" || ch === "<" || ch === ">") return null;
		if (!spOk && (ch === " " || ch === "\t")) return null;
		if (ch === "(") {
			if (++pDepth > 32) return null;
		} else if (ch === ")") {
			if (--pDepth === 0) break;
		}
		k++;
	}
	if (pDepth !== 0) return null;
	return { label: s.slice(at + 1, j), url: s.slice(uStart, k), end: k + 1 };
}

export function stripMdLinks(s: string, images = true): string {
	if (!s.includes("](")) return s;
	let out = "";
	let last = 0;
	let nextSep = s.indexOf("](");
	for (let i = 0; i < s.length && nextSep >= 0; i++) {
		if (i >= nextSep) {
			nextSep = s.indexOf("](", i);
			if (nextSep < 0) break;
		}
		const isImg = images && s[i] === "!" && s[i + 1] === "[";
		if (!isImg && s[i] !== "[") continue;
		const m = scanMdLink(s, isImg ? i + 1 : i, true);
		if (!m) continue;
		out += s.slice(last, i) + m.label;
		last = m.end;
		i = m.end - 1;
	}
	return last ? out + s.slice(last) : s;
}

function fileLinkLabel(label: string, href: string): string {
	const clean = label.replace(/^`|`$/g, "");
	const frag = /#L(\d+)(?:-L?(\d+))?$/i.exec(href);
	if (!frag) return clean;
	const line = frag[2] ? `${frag[1]}-${frag[2]}` : frag[1]!;
	return clean.endsWith(`:${line}`) || clean.endsWith(`#L${line}`) ? clean : `${clean}:${line}`;
}

export function replaceFileLinks(s: string, fmt: (label: string) => string = l => l): string {
	if (!s.includes("file://") || !s.includes("](")) return s;
	let out = "";
	let last = 0;
	let nextSep = s.indexOf("](");
	for (let i = 0; i < s.length && nextSep >= 0; i++) {
		if (i >= nextSep) {
			nextSep = s.indexOf("](", i);
			if (nextSep < 0) break;
		}
		const ch = s[i]!;
		if (ch === "`") {
			const eol = s.indexOf("\n", i);
			const lim = eol < 0 ? s.length : eol;
			const bt = s.indexOf("`", i + 1);
			if (bt > i + 1 && bt < lim) i = bt;
			continue;
		}
		if (ch !== "[") continue;
		const m = scanMdLink(s, i, "file");
		if (!m || !m.label || !/^file:\/\/./i.test(m.url)) continue;
		out += s.slice(last, i) + fmt(fileLinkLabel(m.label, m.url));
		last = m.end;
		i = m.end - 1;
	}
	return last ? out + s.slice(last) : s;
}

const INLINE_MARK = new RegExp(
	[
		"`(?<code>[^`\\n]+)`",
		"\\*\\*(?=\\S)(?<b>.+?)(?<=\\S)\\*\\*",
		STRIKE,
		"\\*(?=[^\\s*])(?<i>.+?)(?<=[^\\s*])\\*",
		"(?<url>https?://[^\\s<>]+)",
	].join("|"),
	"gi",
);

function trimUrl(url: string): string {
	let s = url;
	while (s.length) {
		const last = s.at(-1)!;
		if (/[.,;:!?'"]/.test(last)) {
			s = s.slice(0, -1);
		} else if (last === ")" || last === "]") {
			const open = last === ")" ? "(" : "[";
			let bal = 0;
			for (const ch of s) {
				if (ch === open) bal++;
				else if (ch === last) bal--;
			}
			if (bal < 0) s = s.slice(0, -1);
			else break;
		} else break;
	}
	return s;
}

function nextMdLink(s: string, from: number, before: number): { index: number; end: number; token: Inline } | null {
	let nextSep = s.indexOf("](", from);
	for (let i = from; i < before && nextSep >= 0; i++) {
		if (i >= nextSep) {
			nextSep = s.indexOf("](", i);
			if (nextSep < 0) break;
		}
		if (s[i] !== "[") continue;
		const m = scanMdLink(s, i, "file");
		if (!m || !m.label) continue;
		if (/^file:\/\/./i.test(m.url)) {
			return { index: i, end: m.end, token: { t: "code", text: fileLinkLabel(m.label, m.url) } };
		}
		if (/^https?:\/\/\S+$/i.test(m.url) && URL.canParse(m.url)) {
			return { index: i, end: m.end, token: { t: "link", text: m.label.replace(/^`([^`]+)`$/, "$1"), href: m.url } };
		}
	}
	return null;
}

export function inlineTokens(s: string): Inline[] {
	const out: Inline[] = [];
	const push = (t: Inline) => {
		const last = out.at(-1);
		if (t.t === "text" && last?.t === "text") last.text += t.text;
		else if (t.text) out.push(t);
	};
	const re = new RegExp(INLINE_MARK.source, INLINE_MARK.flags);
	let at = 0;
	while (at < s.length) {
		re.lastIndex = at;
		const m = re.exec(s);
		const markAt = m ? m.index : s.length;
		const link = nextMdLink(s, at, markAt);
		if (link) {
			push({ t: "text", text: s.slice(at, link.index) });
			push(link.token);
			at = link.end;
			continue;
		}
		if (!m) break;
		const g = m.groups!;
		let token: Inline | undefined;
		let raw = m[0];
		if (g.code !== undefined) token = { t: "code", text: g.code };
		else if (g.b !== undefined) token = { t: "b", text: g.b };
		else if (g.s !== undefined) token = { t: "s", text: g.s };
		else if (g.i !== undefined) token = { t: "i", text: g.i };
		else if (g.url !== undefined) {
			const href = trimUrl(g.url);
			if (URL.canParse(href)) {
				raw = href;
				token = { t: "link", text: href, href };
			}
		}
		if (!token) {
			push({ t: "text", text: s.slice(at, m.index + 1) });
			at = m.index + 1;
			continue;
		}
		push({ t: "text", text: s.slice(at, m.index) });
		push(token);
		at = m.index + raw.length;
	}
	push({ t: "text", text: s.slice(at) });
	return out;
}

/** The string with its marks gone: formatting tokens as their text, a link as `label url` (the label alone when it is the url). */
export const inlinePlain = (s: string): string =>
	inlineTokens(s)
		.map(k => (k.t === "link" && k.text !== k.href ? `${k.text} ${k.href}` : k.text))
		.join("");
