import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { withFileWords } from "../../../hub/auto-attach.ts";
import { withLock } from "../../../hub/file-lock.ts";
import { addressesOf, gmailKey, untag } from "../../../hub/reply-draft.ts";
import type { EditFiles, EditRecipients, ReasonCode } from "../../../hub/reply-types.ts";
import { checkText } from "./check-draft.ts";
import { libraryFile } from "./library.ts";
import { lintCode, ownerWarning } from "./lint-findings.ts";
import { parseRecipients, recipientList, recipientText, replyRecipients, uniqAddresses, type Recipients, type ReplyMode } from "./recipients.ts";
import { canAttach } from "./senders.ts";
import { addStagedBytes, addStagedFile, cloudPlaceholder, type Download, EMPTY_FILE, removeStagedFile, requestDownload, STAGED_MAX, STAGED_TOTAL_MAX, stagedFiles, TOTAL_LIMIT } from "./staged.ts";
import { claimFile, getDraft, patchDraft, type DraftRec } from "./store.ts";
import { LINT_REFUSED } from "../../../hub/draft-approval.ts";

const FILE_WORD = "파일|첨부|attach|file";
const fileWord = withFileWords(({ document }) => new RegExp(`${FILE_WORD}${document}`, "i"));
const CANNOT = /못|없|불가|can'?not|can'?t|unable|not able|no access|don'?t have|do not have/i;
export const claimsNoFile = (q: string): boolean => fileWord().test(q) && CANNOT.test(q);
export const withoutNoFileClaims = (rec: DraftRec): string[] => {
	const all = rec.questions ?? [];
	return stagedFiles(rec.id).length ? all.filter(q => !claimsNoFile(q)) : all;
};

export type BundleCtx = {
	attachFolders: (rec: DraftRec) => Promise<string[]>;
	withRecipient: (rec: DraftRec) => DraftRec;
	stripControl: (text: string) => string;
	ownAddresses?: () => string[];
	origMail?: (ref: string) => { to?: string; cc?: string } | undefined;
	resolveUpload?: (u: { path: string; name?: string; original?: string }) => { path: string; name: string } | undefined;
	download?: Download;
};

export type MailBundleInput = {
	text?: string;
	subject?: string;
	recipients?: EditRecipients & { account?: string };
	files?: EditFiles;
	account?: string;
};

export type BundleResult = { ok: true } | { ok: false; code: ReasonCode | "bad_request"; status?: number; text: string; lint?: string[] };

const senderOf = (rec: DraftRec): string => addressesOf(rec.item.from)[0] ?? recipientList(rec.to)[0] ?? rec.to;
const canonSelf = (list: readonly string[]): string[] => [...new Set(list.flatMap(addressesOf).map(untag))].sort();
const sameSelf = (a: readonly string[], b: readonly string[]): boolean => {
	const x = canonSelf(a), y = canonSelf(b);
	return x.length === y.length && x.every((v, i) => v === y[i]);
};

function validateRecipients(rec: DraftRec, input: EditRecipients, ctx: BundleCtx): { ok: true; to: string; cc: string[]; mode?: ReplyMode; clearOwnerRecipients?: true; ownerRecipients?: true; ownerCc?: true; clearOwnerCc?: true; self?: string[] } | Exclude<BundleResult, { ok: true }> {
	const mail = !rec.compose ? ctx.origMail?.(rec.ref) : undefined;
	const reply = !rec.compose && !!mail;
	const registered = ctx.ownAddresses?.() ?? [];
	const own = registered.length ? registered : addressesOf((rec.item.to ?? []).join(", "));
	let next: Recipients = { to: recipientList(rec.to), cc: uniqAddresses(rec.cc ?? []) };
	let mode: ReplyMode | undefined = rec.mode ?? (reply ? "reply" : undefined);
	if (input.mode !== undefined) {
		if (input.mode !== "reply" && input.mode !== "all") return { ok: false, code: "bad_request", status: 400, text: 'mode는 "reply" 또는 "all"이에요' };
		if (rec.compose) return { ok: false, code: "bad_request", status: 400, text: "새 메일 초안에는 답장·전체 답장이 없어요" };
		if (!reply) return { ok: false, code: "original_gone", status: 409, text: "원래 메일을 찾지 못해서 전체 답장을 고를 수 없어요" };
		next = replyRecipients({ sender: senderOf(rec), replyTo: rec.item.replyTo, to: mail!.to, cc: mail!.cc, self: own })[input.mode];
		mode = input.mode;
	}
	const baselineTo = recipientText(next.to);
	for (const row of ["to", "cc"] as const) {
		if (input[row] === undefined) continue;
		const parsed = parseRecipients(input[row], own);
		if (!parsed.ok) return { ok: false, code: "recipient_invalid", status: 400, text: parsed.error };
		next = { ...next, [row]: parsed.list };
	}
	if (!next.to.length) return { ok: false, code: "recipient_missing", status: 400, text: "받는 사람을 한 명 이상 남겨 주세요" };
	const to = recipientText(next.to);
	const allowed = new Set([rec.item.from, rec.item.replyTo ?? "", ...(rec.item.cc ?? []), ...(rec.item.to ?? [])].flatMap(addressesOf).map(gmailKey));
	const mine = input.to !== undefined && to !== (input.mode !== undefined ? baselineTo : rec.to);
	const clearOwnerRecipients = input.mode !== undefined && !mine && Boolean(rec.ownerRecipients) ? true : undefined;
	const ownerCc = input.cc !== undefined && next.cc.some(a => !allowed.has(gmailKey(a))) ? true : undefined;
	const clearOwnerCc = (input.cc !== undefined || input.mode !== undefined) && !ownerCc && Boolean(rec.ownerCc) ? true : undefined;
	const self = registered.length && !sameSelf(registered, rec.item.self ?? []) ? registered : undefined;
	return { ok: true, to, cc: next.cc, ...(mode ? { mode } : {}), ...(mine ? { ownerRecipients: true as const } : {}), ...(clearOwnerRecipients ? { clearOwnerRecipients } : {}), ...(ownerCc ? { ownerCc: true as const } : {}), ...(clearOwnerCc ? { clearOwnerCc } : {}), ...(self ? { self } : {}) };
}

type FilePlan = {
	removeIdx: number[];
	libraryPaths: string[];
	uploads: { name: string; path: string }[];
};

function validateFiles(rec: DraftRec, input: EditFiles, ctx: BundleCtx, roots?: string[]): { ok: true; plan: FilePlan } | Exclude<BundleResult, { ok: true }> {
	const remove = input.remove ?? [];
	const library = input.library ?? [];
	const uploadsIn = input.uploads ?? [];
	if ((library.length || uploadsIn.length) && !canAttach(rec.source)) return { ok: false, code: "cannot_attach", status: 409, text: "이 메일은 파일을 붙여 보낼 수 없어요" };
	const current = stagedFiles(rec.id);
	const removeSet = new Set<number>();
	for (const r of remove) {
		let idx = Number.isInteger(r.at) ? r.at! : -1;
		const at = idx >= 0 ? current[idx] : undefined;
		if (!at || at.name !== r.name || (typeof r.size === "number" && at.size !== r.size) || removeSet.has(idx)) {
			idx = current.findIndex((f, i) => !removeSet.has(i) && f.name === r.name && (typeof r.size !== "number" || f.size === r.size));
		}
		if (idx < 0) return { ok: false, code: "changed", status: 409, text: "첨부 파일이 바뀌었어요. 목록을 다시 불러왔어요" };
		removeSet.add(idx);
	}
	const libraryPaths: string[] = [];
	if (library.length) {
		const dirs = roots ?? [];
		for (const rel of library) {
			const f = dirs.length ? libraryFile(dirs, rel) : undefined;
			if (!f) return { ok: false, code: "attach_missing", status: 404, text: "첨부 파일 폴더에서 그 파일을 찾지 못했어요" };
			if (!existsSync(f.path)) {
				if (existsSync(cloudPlaceholder(f.path))) (ctx.download ?? requestDownload)(f.path);
				return { ok: false, code: "attach_missing", status: 404, text: `파일을 아직 내려받지 못했어요: ${basename(f.path)}` };
			}
			const size = statSync(f.path).size;
			if (!size) return { ok: false, code: "attach_missing", status: 400, text: `${EMPTY_FILE}: ${basename(f.path)}` };
			libraryPaths.push(f.path);
		}
	}
	const uploads: { name: string; path: string }[] = [];
	for (const u of uploadsIn) {
		const up = ctx.resolveUpload?.(u);
		if (!up || !existsSync(up.path)) return { ok: false, code: "attach_missing", status: 404, text: "올린 파일을 찾지 못했어요" };
		if (!statSync(up.path).size) return { ok: false, code: "attach_missing", status: 400, text: `${EMPTY_FILE}: ${up.name}` };
		uploads.push(up);
	}
	const kept = current.filter((_, i) => !removeSet.has(i));
	const totalCount = kept.length + libraryPaths.length + uploads.length;
	if (totalCount > STAGED_MAX) return { ok: false, code: "bad_request", status: 400, text: `첨부파일은 ${STAGED_MAX}개까지 붙일 수 있어요` };
	const totalBytes = kept.reduce((s, f) => s + f.size, 0) + libraryPaths.reduce((s, p) => s + statSync(p).size, 0) + uploads.reduce((s, u) => s + statSync(u.path).size, 0);
	if (totalBytes > STAGED_TOTAL_MAX) return { ok: false, code: "bad_request", status: 400, text: TOTAL_LIMIT };
	return { ok: true, plan: { removeIdx: [...removeSet].sort((a, b) => b - a), libraryPaths, uploads } };
}

function commitFiles(id: string, plan: FilePlan): { ok: true } | { ok: false; error: string } {
	if (!plan.removeIdx.length && !plan.libraryPaths.length && !plan.uploads.length) return { ok: true };
	const snap = stagedFiles(id).map(f => ({ name: f.name, bytes: readFileSync(f.path) }));
	try {
		for (const idx of plan.removeIdx) removeStagedFile(id, idx);
		for (const p of plan.libraryPaths) addStagedFile(id, p);
		for (const u of plan.uploads) addStagedBytes(id, u.name, readFileSync(u.path));
		return { ok: true };
	} catch (e) {
		for (let n = stagedFiles(id).length; n > 0; n--) removeStagedFile(id, n - 1);
		for (const f of snap) addStagedBytes(id, f.name, f.bytes);
		return { ok: false, error: (e as Error).message };
	}
}

export async function editDraftBundle(id: string, input: MailBundleInput, ctx: BundleCtx): Promise<BundleResult> {
	const initial = getDraft(id);
	if (!initial) return { ok: false, code: "gone", status: 404, text: `초안 ${id}을(를) 찾지 못했어요` };
	if (initial.status !== "pending") return { ok: false, code: "not_pending", status: 409, text: `초안 ${id}은(는) 이미 ${initial.status} 상태라 고칠 수 없어요` };
	const roots = input.files?.library?.length ? await ctx.attachFolders(initial) : undefined;
	return withLock(`${claimFile(id)}.edit`, "초안 묶음 편집", (): BundleResult => {
		const d = getDraft(id);
		if (!d) return { ok: false, code: "gone", status: 404, text: `초안 ${id}을(를) 찾지 못했어요` };
		if (d.status !== "pending") return { ok: false, code: "not_pending", status: 409, text: `초안 ${id}은(는) 이미 ${d.status} 상태라 고칠 수 없어요` };
		const accountRaw = input.account ?? input.recipients?.account;
		let nextAccount: string | undefined;
		if (accountRaw !== undefined) {
			const trimmed = accountRaw.trim();
			if (trimmed) {
				const [addr] = addressesOf(trimmed);
				if (!addr) return { ok: false, code: "bad_request", status: 400, text: `'${trimmed}'은(는) 메일 주소가 아니에요` };
				nextAccount = addr;
			} else nextAccount = "";
		}
		const rcpt = input.recipients ? validateRecipients(d, input.recipients, ctx) : undefined;
		if (rcpt && !rcpt.ok) return rcpt;
		const files = input.files ? validateFiles(d, input.files, ctx, roots) : undefined;
		if (files && !files.ok) return files;
		const body = input.text === undefined ? d.body : ctx.stripControl(input.text).replace(/\r\n?/g, "\n").trim();
		const subj = input.subject === undefined ? d.subject : ctx.stripControl(input.subject).replace(/\s+/g, " ").trim();
		const bodyChanged = input.text !== undefined && body !== d.body;
		const subjChanged = input.subject !== undefined && subj !== d.subject;
		const accountPatch = nextAccount === undefined ? undefined : nextAccount || undefined;
		const proposed: DraftRec = {
			...ctx.withRecipient(d),
			body,
			subject: subj,
			...(subjChanged ? { subjectEdited: true as const } : {}),
			...(bodyChanged || subjChanged ? { editedFrom: d.editedFrom ?? d.body } : {}),
			...(nextAccount !== undefined ? { account: accountPatch } : {}),
			...(rcpt ? { to: rcpt.to, cc: rcpt.cc, ...(rcpt.mode ? { mode: rcpt.mode } : {}), ...(rcpt.ownerRecipients ? { ownerRecipients: true as const } : rcpt.clearOwnerRecipients ? { ownerRecipients: undefined } : {}), ...(rcpt.ownerCc ? { ownerCc: true as const } : rcpt.clearOwnerCc ? { ownerCc: undefined } : {}), ...(rcpt.self ? { item: { ...d.item, self: rcpt.self } } : {}) } : {}),
		};
		const textOrMetaChanged = bodyChanged || subjChanged || Boolean(rcpt) || nextAccount !== undefined;
		const check = textOrMetaChanged ? checkText(proposed, []) : undefined;
		if (check?.refuse.length) {
			const lint = check.refuse.map(ownerWarning);
			return { ok: false, code: lintCode(check.refuse[0]!).code as ReasonCode, status: 422, text: `${LINT_REFUSED} ${lint.join(" · ")}`, lint };
		}
		const filesChanged = Boolean(files && (files.plan.removeIdx.length || files.plan.libraryPaths.length || files.plan.uploads.length));
		const filesAdded = Boolean(files && (files.plan.libraryPaths.length || files.plan.uploads.length));
		if (files) {
			const committed = commitFiles(id, files.plan);
			if (!committed.ok) return { ok: false, code: "bad_request", status: 400, text: committed.error };
		}
		const cleanedQuestions = !bodyChanged && filesAdded ? withoutNoFileClaims(d) : undefined;
		const dropNoFileQs = cleanedQuestions !== undefined && cleanedQuestions.length !== (d.questions ?? []).length;
		const patch: Parameters<typeof patchDraft>[1] = {
			...(subjChanged ? { subject: subj, subjectEdited: true as const } : {}),
			...(bodyChanged ? { body, questions: [], ...(d.editedFrom === undefined ? { editedFrom: d.body } : {}) } : {}),
			...(nextAccount !== undefined ? { account: accountPatch } : {}),
			...(rcpt ? { to: rcpt.to, cc: rcpt.cc, ...(rcpt.mode ? { mode: rcpt.mode } : {}), ...(rcpt.ownerRecipients ? { ownerRecipients: true as const } : rcpt.clearOwnerRecipients ? { ownerRecipients: undefined } : {}), ...(rcpt.ownerCc ? { ownerCc: true as const } : rcpt.clearOwnerCc ? { ownerCc: undefined } : {}), ...(rcpt.self ? { item: { ...d.item, self: rcpt.self } } : {}) } : {}),
			...(check && (bodyChanged || subjChanged || rcpt) ? { check } : {}),
			...(filesChanged && d.fileChangeMissed ? { fileChangeMissed: undefined } : {}),
			...(filesChanged && d.fileChangeWhy ? { fileChangeWhy: undefined } : {}),
			...(filesAdded && d.libraryMiss && stagedFiles(id).length ? { libraryMiss: undefined } : {}),
			...(dropNoFileQs ? { questions: cleanedQuestions } : {}),
		};
		if (Object.keys(patch).length) patchDraft(id, patch);
		return { ok: true };
	});
}
