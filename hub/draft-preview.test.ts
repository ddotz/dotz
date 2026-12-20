import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachDraftPreviews } from "./draft-preview.ts";

const root = mkdtempSync(join(tmpdir(), "dotz-draft-preview-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let dir = "";
let n = 0;

beforeEach(() => {
	dir = join(root, `case-${n++}`);
	mkdirSync(dir, { recursive: true });
});

test("attaches preview block with 0 tokens when a .md/.txt draft [file] is attached without body text", () => {
	const draft = join(dir, "reply-draft.md");
	writeFileSync(draft, "# 안내 초안\n\n안녕하세요. 일정 변경 사항을 공유드립니다.\n확인 후 회신 부탁드립니다.\n");

	const input = `초안을 작성했어요.\n[file] ${draft}`;
	const out = attachDraftPreviews(input);
	expect(out).toContain("미리보기");
	expect(out).toContain("reply-draft.md");
	expect(out).toContain("> # 안내 초안");
	expect(out).toContain("> 안녕하세요. 일정 변경 사항을 공유드립니다.");
	expect(out).toContain(`[file] ${draft}`);
});

test("skips preview when the chat message already contains the draft body", () => {
	const draft = join(dir, "memo-draft.txt");
	const body = "안녕하세요. 내일 오전 10시 회의 안건을 정리해 공유드립니다. 참석 가능 여부 확인 부탁드립니다.";
	writeFileSync(draft, body);

	const input = `아래 내용으로 정리했어요.\n\n${body}\n\n[file] ${draft}`;
	expect(attachDraftPreviews(input)).toBe(input);
});

test("masks secrets and enforces length cap on large draft files", () => {
	const draft = join(dir, "long-draft.md");
	const secret = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz0123456789ABCDEF"].join("-");
	const bearer = ["Bearer", "secretTokenValue1234567890"].join(" ");
	const body = `요약: ${bearer}과 키 ${secret}\n` + "긴 본문 문장입니다. ".repeat(120);
	writeFileSync(draft, body);

	const out = attachDraftPreviews(`초안 첨부해요.\n[file] ${draft}`, { maxChars: 200 });
	expect(out).not.toContain(secret);
	expect(out).not.toContain("secretTokenValue1234567890");
	expect(out).toContain("미리보기");
	expect(out).toContain("…");
	expect(out.length).toBeLessThan(650);
});

test("ignores non-text attachments, secret paths, and send-approval cards", () => {
	const img = join(dir, "chart.png");
	writeFileSync(img, "not-a-text");
	const imgMsg = `차트예요.\n[file] ${img}`;
	expect(attachDraftPreviews(imgMsg)).toBe(imgMsg);

	const draft = join(dir, "attach-note.md");
	writeFileSync(draft, "별도 첨부 문서 본문입니다.");
	const cardMsg = `[ask] 메일 초안이에요.\n> 받는이: user@example.com\n> 제목: 안내\n> 첨부: attach-note.md (1KB)\n>\n> 본문입니다.\n\n결정: 보낼까요? (ref-1)\n**1) 보내기**\n보내요\n[file] ${draft}`;
	expect(attachDraftPreviews(cardMsg)).toBe(cardMsg);
});
