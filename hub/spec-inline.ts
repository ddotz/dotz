// The inline markdown of a spec string (**b**, *i*, ~~s~~, `code`, [label](https://…), a bare https url) as tokens, for the renderers (hub/spec-*.ts).
// Only http(s) becomes a link; any other scheme stays literal text, which every renderer escapes. No imports: the tokens carry no surface syntax.
export type Inline = { t: "text" | "b" | "i" | "s" | "code" | "link"; text: string; href?: string };

// A strike is a deliberate pair: the opening ~~ starts the line or follows whitespace or an opening bracket, quote or mark and is followed by a non-space;
// the closing ~~ follows a non-space and ends the line or is followed by whitespace, punctuation or a closing mark. Any other ~~ (10~~20, A ~~ B) is text.
// web/js/02-basic-markdown.js inline() keeps the same rule on escaped html; change both together (hub/basic-markdown-strike.test.ts).
export const STRIKE =
	"(?<![^\\s(\\[{<\"'*\u201c\u2018\u300c\u300e\uff08\u3010])~~(?=\\S)(?<s>(?:(?!~~).)+?)(?<=\\S)~~(?![^\\s.,;:!?)\\]}>\"'*\u201d\u2019\u300d\u300f\uff09\u3011\u2026])";

const FILE_LINK = "\\[(?<flabel>`?[^\\]\\n]+?`?)\\]\\((?<fhref>file://(?:[^\\r\\n()<>]|\\([^\\r\\n()<>]*\\))+)\\)";

function fileLinkLabel(label: string, href: string): string {
	const clean = label.replace(/^`|`$/g, "");
	const frag = /#L(\d+)(?:-L?(\d+))?$/i.exec(href);
	if (!frag) return clean;
	const line = frag[2] ? `${frag[1]}-${frag[2]}` : frag[1]!;
	return clean.endsWith(`:${line}`) || clean.endsWith(`#L${line}`) ? clean : `${clean}:${line}`;
}

const FILE_LINK_RE = new RegExp("(`[^`\\n]+`)|" + FILE_LINK, "gi");
export const replaceFileLinks = (s: string, fmt: (label: string) => string = l => l): string =>
	s.includes("file://")
		? s.replace(FILE_LINK_RE, (m, code: string | undefined, flabel: string | undefined, fhref: string | undefined) => (code !== undefined ? m : fmt(fileLinkLabel(flabel!, fhref!))))
		: s;

const INLINE = new RegExp(
	[
		"`(?<code>[^`\\n]+)`",
		FILE_LINK,
		"\\[(?<label>[^\\]\\n]+)\\]\\((?<href>https?://(?:[^\\s()<>]|\\([^\\s()<>]*\\))+)\\)",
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

/** The string as tokens, in order, adjacent text joined. A link needs a parseable http(s) url; a bare url loses the punctuation that closes a sentence. */
export function inlineTokens(s: string): Inline[] {
	const out: Inline[] = [];
	const push = (t: Inline) => {
		const last = out.at(-1);
		if (t.t === "text" && last?.t === "text") last.text += t.text;
		else if (t.text) out.push(t);
	};
	let at = 0;
	for (const m of s.matchAll(INLINE)) {
		const g = m.groups!;
		let token: Inline | undefined;
		let raw = m[0];
		if (g.code !== undefined) token = { t: "code", text: g.code };
		else if (g.fhref !== undefined) token = { t: "code", text: fileLinkLabel(g.flabel!, g.fhref) };
		else if (g.href !== undefined && URL.canParse(g.href)) token = { t: "link", text: g.label!, href: g.href };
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
		if (!token) continue;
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
