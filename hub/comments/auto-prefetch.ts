import type { Comment, SourceConfig } from "./contract.ts";
import { resolveLinkMailFiles } from "./draft-run.ts";
import type { MailLink } from "./engine.ts";
import { extractEmails, withAsk } from "./no-mail.ts";
import { postTitleOf, templateText } from "./template.ts";
import { asksForFile } from "../draft-approval.ts";

export type PrefetchedMail = {
	matched: Awaited<ReturnType<typeof resolveLinkMailFiles>>;
	body?: string;
	writeNote?: string;
};

const clipText = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** Prefetch library file matching and mail body writing while comment reply generation runs, without mutating store or composing a draft. */
export function prefetchLinkedMail(
	c: Comment,
	src: SourceConfig,
	mail: MailLink | undefined,
	comments: () => Comment[],
): Promise<PrefetchedMail | undefined> | undefined {
	if (!src.autoMail || !mail || !src.mailApp) return undefined;
	const asked = withAsk(c, comments);
	if (!asksForFile(asked.text)) return undefined;
	const to = extractEmails(c.text)[0];
	if (!to) return undefined;
	const mailApp = src.mailApp;
	const fixed = templateText(src, asked, "mail");
	// Avoid speculative mail.write() LLM calls before comment run() confirms a draft will not skip.
	if (mail.write && !fixed) return undefined;
	return (async (): Promise<PrefetchedMail> => {
		const title = postTitleOf(c);
		const matched = await resolveLinkMailFiles(mail, mailApp, to, title, asked.text);
		let writeNote: string | undefined;
		const body = (await mail.write?.({ app: mailApp, to, author: c.author, text: asked.text, postTitle: title, ...(fixed ? { fixed } : {}), ...(matched ? { files: matched.files.map(f => f.name) } : {}) }).catch(e => {
			writeNote = `확인: 메일 본문을 쓰지 못해 기본 문구로 했어요 - ${e instanceof Error && e.message ? clipText(e.message, 160) : "알 수 없는 이유"}`;
			return undefined;
		}))?.trim();
		return { matched, body, writeNote };
	})().catch(() => undefined);
}

/** Pick the next wave of up to `limit` queued comments without placing two comments targeting the same email address in one wave (CM-9). */
export function nextAutoWave(eligible: readonly Comment[], start: number, limit: number, autoMail?: boolean): Comment[] {
	const wave: Comment[] = [];
	const emails = new Set<string>();
	for (let i = start; i < eligible.length && wave.length < limit; i++) {
		const next = eligible[i]!;
		const addr = autoMail ? extractEmails(next.text)[0]?.toLowerCase() : undefined;
		if (addr && emails.has(addr)) break;
		if (addr) emails.add(addr);
		wave.push(next);
	}
	return wave;
}
