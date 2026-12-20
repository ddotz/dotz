// The one model call behind a KakaoTalk draft request (never per incoming message): read the room, write the reply in the owner's voice,
// lint it (design 3.6) and store it. A revise records what it teaches only after the new draft is stored. Split out of createKakaoWeb
// (hub/kakao/web.ts), which hands it its room and database helpers.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ruleOfFinding } from "../ban.ts";
import { CHANNELS, type Learned, learnedOf, leftOutNote, ownerLint, styleConditions } from "../reply-draft.ts";
import { reasonOf } from "../reply-reasons.ts";
import { judgeAsk, judgeStyle, styleFailure, styleWarnings, type Violation } from "../style-judge.ts";
import { writePrivate } from "./creds.ts";
import { type KakaoDb, messages, ownTextCounts, ownTexts, roomHead } from "./db.ts";
import { basisOf, buildDraftPrompt, chatLines, contextLines, type DraftModel, estimateTokens, matchLines, type ModelReply, ownPairs, ownSamples, ownTurns, parseDraftReply, registerOf, type StyleHint, sinceOwnLast, type VoiceSource } from "./draft.ts";
import { createDraft, readDrafts } from "./send.ts";
import type { KakaoConfig, KakaoPaths, Room } from "./types.ts";
import type { StoredAsk, WebDeps } from "./web.ts";

const NO_REPLY = "답할 내용이 없어서 초안을 만들지 않았어요";
const DRAFT_FAILED = "초안을 만들지 못했어요. 잠시 뒤에 다시 눌러 주세요";
const DRAFT_READ = 300;
const REGISTER_LINES = 80;
const VOICE_ROOMS = 8;
const readJsonText = (file: string): string | undefined => {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
};

export type MakeDraftCtx = {
	deps: WebDeps;
	paths: KakaoPaths;
	now: () => number;
	getDb: (config: KakaoConfig) => Promise<KakaoDb>;
	allRooms: (config: KakaoConfig, fresh?: boolean) => Promise<{ all: Room[] }>;
	eligible: (rooms: Room[], config: KakaoConfig) => Room[];
	setAsk: (chatId: string, ask: StoredAsk | undefined) => void;
	storedAsks: () => Record<string, unknown>;
};
/** `code`: the stored draft (absent when the call asked the owner a question instead). `learned`: what a revise teaches, absent when it taught nothing. */
export type Made = { ok: true; code?: string; learned?: Learned } | { ok: false; error: string };

/** What a KakaoTalk text fails before it is stored: empty, a blank left to fill, a phrase the room's profile forbids, or over 3000 characters. */
export function kakaoLint(text: string, style: StyleHint | undefined): string[] {
	return ownerLint({ to: "", body: text }, { kind: "chat", app: "kakao", from: "", text: "" }, style ?? { rules: [], corrections: [], forbidden: [], samples: [] });
}

export function voiceSourceFor(db: KakaoDb, config: KakaoConfig, all: Room[], chatId: string, ask?: DraftModel): VoiceSource {
	const me = config.userId ?? "";
	const excluded = new Set(config.exclude_chats ?? []);
	const recentRooms = all.filter(r => (r.kind === "direct" || r.kind === "group") && !excluded.has(r.chatId)).sort((a, b) => b.lastAt - a.lastAt).slice(0, VOICE_ROOMS).map(r => r.chatId);
	return { chatId, ownCounts: ids => ownTextCounts(db, ids, me), ownTexts: (id, limit) => ownTexts(db, id, me, limit), messages: (id, limit) => messages(db, id, limit, me), ...(ask ? { ask } : {}), recentRooms: async () => recentRooms };
}

// The one model call of a draft request (never per incoming message). Never rejects: every outcome is a kakao_draft event.
// With `choice` (the owner's pick of the room's open question) the call writes the reply for that pick instead of deciding again.
// With `revise` (a pending draft and the owner's change request) the call rewrites that draft; createDraft marks the old one stale only when the new one is stored.
export async function makeDraft(ctx: MakeDraftCtx, config: KakaoConfig, chatId: string, choice?: string, revise?: { code: string; draft: string; change: string }, intent?: string, opts: { known?: true; auto?: boolean } = {}): Promise<Made> {
const { deps, paths, now, getDb, allRooms, eligible, setAsk, storedAsks } = ctx;
const noted = (what: string, e: unknown) => deps.log?.(`kakao draft ${chatId}: ${what} (${(e instanceof Error ? e.message : String(e)).slice(0, 200)})`);
const summaryFile = (id: string) => join(paths.dataDir, "kakao", "summaries", `${id}.md`);
const done = (error?: string, made?: { code: string; learned?: Learned }): Made => {
	deps.broadcast({ kind: "kakao_draft", chatId, ...(error ? { error } : {}) });
	return error ? { ok: false, error } : made ? { ok: true, ...made } : { ok: true };
};
	try {
		const findRoom = (all: Room[]) => eligible(all, config).find(r => r.chatId === chatId);
		let all = (await allRooms(config, !revise)).all;
		let room = findRoom(all);
		if (!room && revise) {
			all = (await allRooms(config, true)).all;
			room = findRoom(all);
		}
		if (!room) return done("대화방을 찾지 못했어요");
		const db = await getDb(config);
		const compose = !!intent;
		const [recent, head] = await Promise.all([messages(db, chatId, DRAFT_READ, config.userId ?? ""), compose ? roomHead(db, chatId) : Promise.resolve("")]);
		const self = room.kind === "self";
		const window = compose ? recent : sinceOwnLast(recent, self);
		// A message of his own has no message to answer: its basis is the room's newest row (nothing older makes it stale).
		const basis = compose ? head || "0" : basisOf(window, self);
		if (!basis) return done(NO_REPLY);
		// Skip duplicate background auto-draft when a pending draft for the exact same basis already exists.
		if (opts.auto && !choice && !revise && !compose) {
			const existing = readDrafts(paths).find(d => d.chatId === chatId && d.status === "pending" && d.basisLogId === basis);
			if (existing) return done(undefined, { code: existing.code });
		}
		// The register from his own last lines of the room, started alongside any voice learning so both share db wait.
		const ownLinesP = ownTexts(db, chatId, config.userId ?? "", REGISTER_LINES);
		let style: StyleHint | undefined;
		const readStyle = (): StyleHint | undefined => {
			try {
				return deps.draftStyle?.(chatId);
			} catch (e) {
				noted("room style unreadable", e);
				return undefined;
			}
		};
		if (revise) style = readStyle();
		const hasVoice = Boolean(style && ((style.rules?.length ?? 0) > 0 || (style.standing?.length ?? 0) > 0 || (style.samples?.length ?? 0) > 0 || (style.corrections?.length ?? 0) > 0));
		if (deps.learnVoice && !(revise && hasVoice)) {
			try {
				await deps.learnVoice(voiceSourceFor(db, config, all, chatId, deps.voiceModel ?? deps.draftModel));
			} catch (e) {
				noted("voice learning failed", e);
			}
			style = readStyle();
		} else if (!revise) {
			style = readStyle();
		}
		const ownLines = await ownLinesP;
		const context = compose ? [] : contextLines(recent, window);
		const group = room.kind === "group" || room.kind === "open";
		// Direct rooms use (other -> own) pairs from before context; group rooms have interleaved multi-person threads where arbitrary
		// previous-speaker pairs mislead context, so group rooms show grouped ownTurns (preserving split-bubble rhythm) instead.
		const pairs = group ? [] : ownPairs(compose ? recent : recent.slice(0, recent.length - window.length - context.length));
		const samples = group ? ownTurns(recent) : ownSamples(recent);
		const chat = chatLines(window, compose);
		const { system, user, leftOut } = buildDraftPrompt({ lines: chat, ...(intent ? { match: (shown: number) => matchLines(recent, intent, shown) } : {}), context, group, summary: readJsonText(summaryFile(chatId)), pairs, samples, register: registerOf(ownLines), style, ...(choice ? { choice } : {}), ...(revise ? { revise: { draft: revise.draft, change: revise.change } } : {}), ...(intent ? { intent } : {}), ...(opts.known ? { known: true } : {}), ...(opts.auto !== undefined ? { auto: opts.auto } : {}) });
		const judgeModel = revise ? undefined : deps.judgeModel;
		const { standing, corrections } = judgeModel && style ? styleConditions(style, CHANNELS.kakao.correctionsBudget) : { standing: [], corrections: [] };
		const ask = judgeModel ? judgeAsk(async (s, u) => (await judgeModel(s, u, chatId)).text) : undefined;
		const asked = revise?.change ?? intent;
		const judged = async (body: string): Promise<Violation[]> => (ask && (standing.length || corrections.length) ? judgeStyle({ standing, corrections, received: chat.join("\n"), draft: body, tail: true, ...(asked ? { asked } : {}) }, ask) : []);
		// One retry with the findings when the model's text fails the lint (design 3.6); what still fails is a 확인 note on the draft.
		let reply = await deps.draftModel!(system, user, chatId);
		let parsed = parseDraftReply(reply.text);
		let notes = parsed?.action === "draft" ? kakaoLint(parsed.body, style) : [];
		let broken = parsed?.action === "draft" && !notes.length ? await judged(parsed.body) : [];
		let restyledFrom: typeof parsed;
		if (notes.length) {
			reply = await deps.draftModel!(system, `${user}\n\nYour last draft failed these checks; fix them: ${notes.join("; ")}`, chatId);
			parsed = parseDraftReply(reply.text) ?? parsed;
			notes = parsed?.action === "draft" ? kakaoLint(parsed.body, style) : [];
			broken = parsed?.action === "draft" && !notes.length ? await judged(parsed.body) : [];
		} else if (broken.length) {
			let again: ModelReply | undefined;
			try {
				again = await deps.draftModel!(system, `${user}\n\nYour last draft failed these checks; fix them: ${broken.map(styleFailure).join("; ")}`, chatId);
			} catch (e) {
				noted("style rewrite failed, the first draft stays", e);
			}
			const rewritten = again ? parseDraftReply(again.text) : undefined;
			if (again && rewritten?.action === "draft" && !kakaoLint(rewritten.body, style).length) {
				restyledFrom = parsed;
				reply = again;
				parsed = rewritten;
				broken = await judged(rewritten.body);
			}
		}
		notes = [...notes, ...styleWarnings(broken)];
		if (!parsed) return done(DRAFT_FAILED);
		if (intent && parsed.action === "ask" && !revise && !opts.known) {
			if (parsed.summary) writePrivate(summaryFile(chatId), `${parsed.summary}\n`);
			setAsk(chatId, { question: parsed.question!, choices: [], kind: parsed.mode === "task" ? "task" : "author", intent, basisLogId: basis, created: now() });
			return done();
		}
		if (intent && parsed.action !== "draft") return done(DRAFT_FAILED);
		if (parsed.action === "ask" && !choice && !revise && !intent) {
			if (parsed.summary) writePrivate(summaryFile(chatId), `${parsed.summary}\n`);
			setAsk(chatId, { question: parsed.question!, choices: parsed.choices!, basisLogId: basis, created: now() });
			return done();
		}
		if (parsed.action !== "draft" || !parsed.body) return done(parsed.action === "skip" ? NO_REPLY : DRAFT_FAILED);
		const reported = (reply.inputTokens ?? 0) > 0 || (reply.outputTokens ?? 0) > 0;
		let made: { code: string };
		const tokens = reported ? { in: reply.inputTokens ?? 0, out: reply.outputTokens ?? 0 } : { in: estimateTokens(system.length + user.length), out: estimateTokens(reply.text.length), estimated: true as const };
		try {
			const shown = notes.map(n => {
				const rule = ruleOfFinding(n);
				return `확인: ${rule === undefined ? n : reasonOf("wording_rule", { label: rule }).text}`;
			});
			if (leftOut) shown.push(leftOutNote(leftOut));
			made = await createDraft({ chatId, roomName: room.name, text: parsed.body, basisLogId: basis, tokens, ...(intent ? { intent } : {}), ...(revise ? { replaces: revise.code } : {}), ...(shown.length ? { notes: shown } : {}) }, { paths, runner: deps.runner, now });
		} catch (e) {
			return done(e instanceof Error ? e.message : DRAFT_FAILED);
		}
		const taught = revise ? learnedOf(restyledFrom ?? parsed, revise.change) : undefined;
		if (parsed.summary) writePrivate(summaryFile(chatId), `${parsed.summary}\n`);
		if (storedAsks()[chatId]) setAsk(chatId, undefined);
		return done(undefined, { code: made.code, ...(taught ? { learned: taught } : {}) });
	} catch (e) {
		noted("draft failed", e);
		return done(DRAFT_FAILED);
	}
}

