import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelCall } from "../../../hub/reply-draft.ts";
import { appendSealed } from "../../../hub/approval-seal.ts";
import { addRecord, scopeOfKey, type LedgerKind, type LedgerRecord } from "../lib/ledger.ts";
import type { ToneKey } from "../lib/tone-key.ts";
import { getDraft } from "../lib/store.ts";
import { mailHash } from "../lib/view.ts";
import { approvalHash } from "../../../hub/draft-approval.ts";
import { commentAdapter } from "../../../hub/comments/reply-adapter.ts";
import type { Engine } from "../../../hub/comments/engine.ts";

export type TestEnv = { dir: string; cleanup: () => void };

// A temp data dir per test file: the feature reads DOTZ_DIR on every call, so nothing touches the machine's real data.
export function setupEnv(): TestEnv {
	const dir = mkdtempSync(join(tmpdir(), "rd-"));
	const before = process.env.DOTZ_DIR;
	process.env.DOTZ_DIR = dir;
	return {
		dir,
		cleanup: () => {
			rmSync(dir, { recursive: true, force: true });
			if (before === undefined) delete process.env.DOTZ_DIR;
			else process.env.DOTZ_DIR = before;
		},
	};
}

export function enable(env: TestEnv, extra: object = {}): void {
	mkdirSync(join(env.dir, "custom", "reply-drafts"), { recursive: true });
	writeFileSync(join(env.dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true, ...extra }));
}

// Seeds rule lines of one scope through the ledger, one record each in the order given. Each record is a second newer than the one before, from a fixed past start,
// so a line the code under test writes later is the newer one; `by` names the author ("test" unless a test pins another).
let seeded = 0;
export function seedRules(key: ToneKey | "install", lines: Partial<Record<LedgerKind, string[]>>, by = "test"): LedgerRecord[] {
	return Object.entries(lines).flatMap(([kind, texts]) => texts.map(text => addRecord({ text, kind: kind as LedgerKind, scope: scopeOfKey(key), by, at: new Date(Date.UTC(2020, 0, 1) + ++seeded * 1000) }).record));
}

export const j = (o: object) => `\`\`\`json\n${JSON.stringify(o)}\n\`\`\``;

export function fakeModel(outs: string[]) {
	const calls: { system: string; user: string }[] = [];
	const call: ModelCall = async (system, user) => {
		calls.push({ system, user });
		return outs[Math.min(calls.length - 1, outs.length - 1)]!;
	};
	return { call, calls };
}

// What the gateway's web send writes to inbox.jsonl for a decision answer (hub/notices.ts answerDecision), a bit in the future of any draft. A
// 보내기 names the version the draft has when it is picked (hub/reply-actions.ts records its approvalHash), so a later change voids it.
// `hash`: the version named; by default a stored mail draft's own (a comment reply's comes from commentHash).
export function pick(env: TestEnv, id: string, n: 1 | 2 | 3 | 4, note?: string, source = "web", hash?: string): void {
	const label = ["보내기", "고치기", "보내지 않기", "이대로 보내기"][n - 1]!;
	const text = `${n}) ${label}${note ? ` - ${note}` : ""}`;
	const rec = getDraft(id), named = hash ?? (rec ? mailHash(rec) : undefined);
	appendSealed(join(env.dir, "inbox.jsonl"), { ts: new Date(Date.now() + 5000).toISOString(), kind: "message", source, text, picks: [{ q: `이 답장 보낼까요? (${id})`, n, label, ...(named ? { hash: named } : {}) }] });
}
/** The approvalHash of comment reply `code` as its card shows it now (the reply, and the mail riding on it). */
export const commentHash = async (engine: Engine, code: string): Promise<string | undefined> => ((v => v && approvalHash(v))(await commentAdapter(engine).get(code)));

export const mailFixture = { key: "m-1", target: "main", thread: "t1", source: "zele", id: "msg-1", subject: "회의 일정 문의", from: "Kim <kim@example.com>", to: "me@example.net", body: "다음 주 회의 일정을 알려 주실 수 있을까요?" };
export const goodReply = { action: "draft", reason: "asks a question", to: "kim@example.com", subject: "Re: 회의 일정 문의", body: "확인해 보고 말씀드릴게요.", questions: [] };
