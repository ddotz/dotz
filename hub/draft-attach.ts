// The files of a mail reply draft, edited from the send sheet and the mail's draft card (web/js/10-decision-card.js draftFilesNode):
//   GET    /api/drafts/<ref>/files         { files: [{name, size}], canAttach, library, editable }
//   POST   /api/drafts/<ref>/files         one of { upload: {path, name} } (a file /api/upload stored), { library: "<path inside the 첨부 파일 폴더>" },
//                                          { name, data: "<base64>" } (a file picked on another computer, sent to the computer that owns the draft),
//                                          { remove: <n> } (take the n-th file off the draft)
//   GET    /api/drafts/<ref>/library[?q=] the files of the 첨부 파일 폴더, best match for the mail first
//   GET    /api/drafts/<ref>/original     what this draft answers (the sheet's 원문 보기); 404 when it is gone. A mail: { kind: "mail", key, from, to?, date, subject?, text, html, attachments }.
//                                          A comment (YouTube, Instagram, site): { kind: "comment", key, author, date?, text, post: { title?, link?, thumb?, kind }, parent? } (hub/comments/original.ts)
// Only a pending mail draft of reply-drafts can change, never while its send holds it (draft-recipients.ts sendHold); nothing is sent from here (the owner's 보내기 does that).
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { expand, paths } from "./config.ts";
import { sentFiles, tailEvents } from "./events.ts";
import { attachFolders, dataDir, draftAttachIssues, webmailSite, withoutNoFileClaims } from "../features/reply-drafts/lib/flow.ts";
// The gateway posts a mail draft's card with the text the CLI prints, and checks a card against the recipient it shows (reply-wire.ts); one hub file holds the edge to flow.ts.
export { askText, withRecipient } from "../features/reply-drafts/lib/flow.ts";
import { libraryFile, listLibraries, rankLibrary } from "../features/reply-drafts/lib/library.ts";
import { canAttach } from "../features/reply-drafts/lib/senders.ts";
import { addStagedBytes, addStagedFile, cloudFile, cloudPlaceholder, EMPTY_FILE, fileDigest, removeStagedFile, resumeWantedFiles, retryWanted, STAGED_MAX, STAGED_TOTAL_MAX, stagedFiles, stagedName, stageFiles, type StageOpts, TOTAL_LIMIT } from "../features/reply-drafts/lib/staged.ts";
export { stagedName };
import { claimFile, getDraft, getDraftView, patchDraft, type DraftRec } from "../features/reply-drafts/lib/store.ts";
import { type DraftApproval, type DraftFileIn, fileSizeText, parseDraftApproval } from "./draft-approval.ts";
import { withLock } from "./file-lock.ts";
import { loadPlugins, pluginsLoaded } from "./plugins.ts";
import { syncDraftFiles } from "./notices.ts";
import { fileLinePaths, messageFiles, resolveAllowed, secretPath } from "./files.ts";
import { commentDraftOf, commentOriginalOf } from "./comments/gateway.ts";
import type { CommentOriginal } from "./comments/original.ts";
import { attachmentList, mailByKey } from "./mail.ts";
import { hasInlineCue, isZeleHydratable } from "./zele-body.ts";
import { draftEditBlock, emitDraftReply, sendHold } from "./draft-recipients.ts";
import { reasonOf } from "./reply-reasons.ts";
import { json } from "./routes-util.ts";

const ensurePlugins = async (source: string): Promise<void> => {
	if (source !== "zele" && !webmailSite(source) && !pluginsLoaded()) await loadPlugins(dataDir());
};

const LIBRARY_LIST_MAX = 100;

// A send approval dotz did not make (a block a session wrote, sent by its own tool with the file, e.g. acme-mail-act.ts --att-file): its
// `> 첨부:` files are the ones the asking message (a post, or a session's report) names in its [file] lines, matched by file name. Each has to be a file GET /api/file
// serves for that message (resolveAllowed with the sent [file] lines), so nothing else is reachable. undefined unless every file is found.
/** A file name as a card's `> 첨부:` line and a `[file]` path are compared: a card line holds a run of blanks as one space (draft-approval.ts fileLine), and macOS hands names out decomposed. */
export const cardFileName = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim();
export function askedFiles(ref: string): { name: string; size: string; path: string }[] | undefined {
	const tag = `(${ref})`;
	const events = [...tailEvents(paths.inbox), ...tailEvents(paths.outbox)];
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i]!;
		if ((e.kind !== "out" && e.kind !== "lane_report") || typeof e.text !== "string" || !e.text.includes(tag) || !e.text.includes("[file]")) continue;
		const draft = parseDraftApproval(e.text);
		if (draft?.ref !== ref) continue;
		const names = (draft.attachments ?? []).map(a => a.name);
		const lines = namedLines(names, e.text);
		if (!lines) return undefined;
		const out: { name: string; size: string; path: string }[] = [];
		for (const [i, p] of lines.entries()) {
			try {
				const real = resolveAllowed(p, [], sentFiles());
				out.push({ name: names[i]!, size: fileSizeText(statSync(real).size), path: real });
			} catch {
				return undefined;
			}
		}
		return out.length ? out : undefined;
	}
	return undefined;
}
function namedLines(names: string[], text: string): string[] | undefined {
	const lines = fileLinePaths(text);
	const out: string[] = [];
	for (const name of names) {
		const at = lines.findIndex(l => cardFileName(basename(l)) === cardFileName(name));
		if (at < 0) return undefined;
		out.push(lines.splice(at, 1)[0]!);
	}
	return out;
}
/** Throws for a `> 첨부:` name with no `[file]` line in the post and for a path that cannot go on a mail. A file iCloud keeps away counts as here: it is attached as it downloads. */
export function cardFilePaths(d: Pick<DraftApproval, "attachments">, text: string): string[] {
	const names = (d.attachments ?? []).map(a => a.name);
	const lines = namedLines(names, text);
	if (!lines) throw new Error(`첨부 파일의 [file] 줄이 없어요: ${names.join(", ")}`);
	if (lines.length > STAGED_MAX) throw new Error(`첨부파일은 ${STAGED_MAX}개까지 붙일 수 있어요`);
	let total = 0;
	return lines.map(line => {
		const p = cloudFile(expand(line));
		const here = isAbsolute(p) && existsSync(p);
		if (here ? !statSync(p).isFile() : !isAbsolute(p) || !existsSync(cloudPlaceholder(p))) throw new Error(`첨부파일을 찾지 못했어요: ${line}`);
		if (secretPath(p)) throw new Error(`붙일 수 없는 파일이에요: ${line}`);
		const size = here ? statSync(p).size : 1;
		if (!size) throw new Error(`${EMPTY_FILE}: ${line}`);
		if ((total += size) > STAGED_TOTAL_MAX) throw new Error(TOTAL_LIMIT);
		return p;
	});
}
export async function stageCardFiles(rec: DraftRec, files: string[], opts: StageOpts = {}): Promise<DraftRec> {
	const key = (name: string, path: string) => `${name}\n${fileDigest(path)}`;
	const names = new Set(files.map(p => stagedName(basename(p))));
	const existing = files.filter(p => existsSync(p));
	const existingNames = new Set(existing.map(p => stagedName(basename(p))));
	const named = new Set(existing.map(p => key(stagedName(basename(p)), p)));
	let removedAny = false;
	for (const [i, f] of [...stagedFiles(rec.id).entries()].reverse()) {
		if (!names.has(f.name) || (existingNames.has(f.name) && !named.has(key(f.name, f.path)))) {
			removeStagedFile(rec.id, i);
			removedAny = true;
		}
	}
	const held = new Set(stagedFiles(rec.id).map(f => key(f.name, f.path)));
	const want = (rec.wantFiles ?? []).filter(w => names.has(stagedName(w.name)));
	const wantChanged = want.length !== (rec.wantFiles ?? []).length;
	const add = files.filter(p => (existsSync(p) ? !held.has(key(stagedName(basename(p)), p)) : !want.some(w => w.path === p)));
	if (!add.length) {
		const clearPatch: Parameters<typeof patchDraft>[1] = {
			...(wantChanged ? { wantFiles: want.length ? want : undefined } : {}),
			...((removedAny || wantChanged) && rec.fileChangeMissed ? { fileChangeMissed: undefined } : {}),
			...((removedAny || wantChanged) && rec.fileChangeWhy ? { fileChangeWhy: undefined } : {}),
		};
		if (Object.keys(clearPatch).length) patchDraft(rec.id, clearPatch);
		return getDraft(rec.id) ?? rec;
	}
	const stage: StageOpts = { tries: 3, changed: syncCardFiles, ...opts };
	await stageFiles(rec.id, add, want, stage);
	const hasStaged = stagedFiles(rec.id).length > 0;
	const cleaned = hasStaged ? withoutNoFileClaims(rec) : rec.questions;
	const addPatch: Parameters<typeof patchDraft>[1] = {
		...(want.length || wantChanged ? { wantFiles: want.length ? want : undefined } : {}),
		...(rec.fileChangeMissed ? { fileChangeMissed: undefined } : {}),
		...(rec.fileChangeWhy ? { fileChangeWhy: undefined } : {}),
		...(hasStaged && rec.libraryMiss ? { libraryMiss: undefined } : {}),
		...(hasStaged && cleaned.length !== (rec.questions ?? []).length ? { questions: cleaned } : {}),
	};
	if (Object.keys(addPatch).length) patchDraft(rec.id, addPatch);
	if (want.length) retryWanted(rec.id, stage);
	return getDraft(rec.id) ?? rec;
}
export function pendingDraftFiles(id: string): DraftFileIn[] | undefined {
	const rec = getDraftView(id);
	return rec && rec.kind === "mail" && rec.status === "pending" && canAttach(rec.source) ? stagedFiles(rec.id).map(f => ({ name: f.name, size: f.size })) : undefined;
}
export function pendingDraftIssues(id: string): string[] | undefined {
	const rec = getDraftView(id);
	return rec && rec.kind === "mail" && rec.status === "pending" && canAttach(rec.source) ? draftAttachIssues(rec) : undefined;
}
export const syncCardFiles = (): number => {
	resumeWantedFiles({ changed: syncCardFiles });
	return syncDraftFiles(pendingDraftFiles, pendingDraftIssues);
};
export const isDotzDraft = (ref: string): boolean => !!getDraftView(ref);
export const askedFile = (ref: string, n: number): { path: string; name: string } | undefined => (getDraftView(ref) ? undefined : askedFiles(ref)?.[n]);

async function view(rec: DraftRec | undefined, ref: string) {
	const editable = !!rec && rec.kind === "mail" && rec.status === "pending";
	if (rec) await ensurePlugins(rec.source);
	const asked = rec ? undefined : askedFiles(ref);
	const mailOrig = rec?.kind === "mail" ? mailOriginalOf(rec) : undefined;
	return {
		files: asked ? asked.map(f => ({ name: f.name, size: f.size })) : stagedFiles(rec?.id ?? ref).map(f => ({ name: f.name, size: fileSizeText(f.size), bytes: f.size })),
		canAttach: !!rec && canAttach(rec.source),
		library: editable && (await attachFolders(rec)).length > 0,
		editable,
		// Where the draft's words and its files disagree now (the card's 첨부 확인 line), so the sheet follows a file added or taken off.
		attachIssues: rec ? draftAttachIssues(rec) : [],
		// false: dotz holds no record of this draft (a block written by hand, another tool sends it), so the files it names are not
		// files dotz has staged and nothing here can say they go out.
		// A block a session wrote counts as tracked when every file it names is a [file] line of the asking message (askedFiles).
		tracked: !!rec || !!asked,
		// false: nothing behind this card to open as 원문 (a block a session wrote), so the sheet offers no such tab. A comment draft whose comment is gone keeps it: the tab says so.
		original: original(rec, ref).ok || !!commentDraftOf(ref),
		...(mailOrig?.hasInlineImages ? { originalHasInline: true } : {}),
	};
}

const GONE = () => json({ error: "원문을 찾을 수 없어요" }, 404);

// A comment draft of reply-drafts (the older watch path) keeps only the comment's author, text and a context line (`YouTube video "<title>" (<id>)`).
function commentOfRec(rec: DraftRec): CommentOriginal {
	const ctx = rec.item.context ?? "";
	const title = /"([^"]+)"/.exec(ctx)?.[1];
	return { kind: "comment", key: rec.ref, author: rec.item.from, text: rec.item.text, post: { ...(title ? { title } : {}), kind: rec.app } };
}

// What a reply draft answers. A mail: what the gateway recorded of it (sender, date, files, whether an HTML body is kept) and the text the draft was written from;
// `html` true = GET /api/mail/<key>/body has the sanitized HTML. A new-mail draft (compose) answers nothing, and a mail that fell out of the record has nothing to show.
// A comment: the comment engine's draft (not in reply-drafts' store) reads its stored comment, post and thread parent.
function original(rec: DraftRec | undefined, ref: string): Response {
	if (!rec) {
		const c = commentOriginalOf(ref);
		return c ? json(c) : GONE();
	}
	if (rec.kind === "comment") return rec.item.text.trim() ? json(commentOfRec(rec)) : GONE();
	const mail = mailOriginalOf(rec);
	return mail ? json(mail) : GONE();
}

// The mail a mail reply draft answers (the sheet's 原文 and the 빠른 처리 list, hub/approval-wire.ts); undefined for a new mail or a mail that fell out of the record.
export function mailOriginalOf(rec: DraftRec) {
	if (rec.kind !== "mail" || rec.compose) return undefined;
	const mail = mailByKey(rec.ref);
	if (!mail && !rec.item.text.trim()) return undefined;
	const attachments = mail ? attachmentList(mail) : [];
	const hasInlineImages = attachments.some(a => a.inline) || hasInlineCue(rec.item.text);
	const hydratable = Boolean(mail && isZeleHydratable(mail));
	return { kind: "mail" as const, key: rec.ref, from: mail?.from ?? rec.item.from, ...(mail?.to ? { to: mail.to } : {}), ...(mail?.cc ? { cc: mail.cc } : {}), date: mail?.at ?? rec.created, ...(mail?.subject || rec.item.subject ? { subject: mail?.subject ?? rec.item.subject } : {}), text: rec.item.text, html: !!mail?.html, ...(hasInlineImages ? { hasInlineImages: true } : {}), ...(hydratable ? { hydratable: true } : {}), attachments };
}

export async function draftAttachRoute(req: Request, url: URL, ref: string, tail: string, isAgent = false): Promise<Response> {
	if (tail === "files" && req.method === "POST" && isAgent) return json({ ok: false, code: "owner_only", error: reasonOf("owner_only").text }, 403);
	const rec = getDraft(ref);
	const editable = !!rec && rec.kind === "mail" && rec.status === "pending";
	try {
		if (tail === "original" && req.method === "GET") return original(rec, ref);
		if (tail === "files" && req.method === "GET") return json(await view(rec, ref));
		if (!rec || !editable) return json({ error: "이 초안은 파일을 바꿀 수 없어요" }, rec ? 409 : 404);
		if (tail === "library" && req.method === "GET") {
			const roots = await attachFolders(rec);
			if (!roots.length) return json({ error: "첨부 파일 폴더가 정해져 있지 않아요" }, 409);
			const q = (url.searchParams.get("q") ?? "").normalize("NFC").trim().toLowerCase();
			const ranked = rankLibrary(listLibraries(roots), { subject: rec.item.subject ?? "", text: rec.item.text }).filter(r => !q || r.file.rel.normalize("NFC").toLowerCase().includes(q));
			return json({ items: ranked.slice(0, LIBRARY_LIST_MAX).map(r => ({ rel: r.file.rel, name: basename(r.file.rel), size: fileSizeText(r.file.size), match: r.score > 0 })) });
		}
		if (tail === "files" && req.method === "POST") {
			await ensurePlugins(rec.source);
			const b = (await req.json().catch(() => ({}))) as Record<string, any>;
			const roots = typeof b.library === "string" ? await attachFolders(rec) : undefined;
			const result = withLock(`${claimFile(rec.id)}.edit`, "초안 파일 편집", () => {
				const cur = getDraft(rec.id);
				if (!cur || cur.kind !== "mail" || cur.status !== "pending") return { status: cur ? 409 : 404, error: "이 초안은 파일을 바꿀 수 없어요" } as const;
				const hold = sendHold(cur.id);
				if (hold) return { response: hold } as const;
				const block = draftEditBlock(cur.id);
				if (block) return { status: 409, code: block.code, error: block.error } as const;
				if (!Number.isInteger(b.remove) && !canAttach(cur.source)) return { status: 409, error: "이 메일은 파일을 붙여 보낼 수 없어요" } as const;
				let added = false;
				if (Number.isInteger(b.remove)) {
					const marked = typeof b.name === "string" ? stagedFiles(cur.id)[b.remove] : undefined;
					if (typeof b.name === "string" && (marked?.name !== b.name || (typeof b.size === "number" && marked?.size !== b.size))) return { conflict: true, cur } as const;
					if (!removeStagedFile(cur.id, b.remove)) return { status: 404, error: "그런 첨부파일이 없어요" } as const;
				} else if (typeof b.library === "string") {
					const f = roots?.length ? libraryFile(roots, b.library) : undefined;
					if (!f) return { status: 404, error: "첨부 파일 폴더에서 그 파일을 찾지 못했어요" } as const;
					addStagedFile(cur.id, f.path);
					added = true;
				} else if (b.upload && typeof b.upload === "object") {
					const up = messageFiles([b.upload])[0];
					if (!up) return { status: 404, error: "올린 파일을 찾지 못했어요" } as const;
					addStagedBytes(cur.id, up.original ?? up.name, readFileSync(up.path));
					added = true;
				} else if (typeof b.name === "string" && typeof b.data === "string") {
					addStagedBytes(cur.id, b.name, Buffer.from(b.data, "base64"));
					added = true;
				} else return { status: 400, error: "upload, library, or name and data required" } as const;
				const cleaned = added ? withoutNoFileClaims(cur) : cur.questions;
				const patch: Parameters<typeof patchDraft>[1] = {
					...(cur.fileChangeMissed ? { fileChangeMissed: undefined } : {}),
					...(cur.fileChangeWhy ? { fileChangeWhy: undefined } : {}),
					...(added && cur.libraryMiss && stagedFiles(cur.id).length ? { libraryMiss: undefined } : {}),
					...(added && cleaned.length !== (cur.questions ?? []).length ? { questions: cleaned } : {}),
				};
				if (Object.keys(patch).length) patchDraft(cur.id, patch);
				return { ok: true, cur: getDraft(cur.id) ?? cur } as const;
			});
			if ("response" in result && result.response) return result.response;
			if ("conflict" in result) return json({ error: "첨부 파일이 바뀌었어요. 목록을 다시 불러왔어요", code: "changed", ...(await view(result.cur, ref)) }, 409);
			if ("error" in result) return json({ ...(result.code ? { ok: false, code: result.code } : {}), error: result.error }, result.status);
			syncCardFiles();
			emitDraftReply(result.cur.id);
			return json({ ok: true, ...(await view(result.cur, ref)) });
		}
		return json({ error: "not found" }, 404);
	} catch (error) {
		return json({ error: (error as Error).message }, 400);
	}
}
