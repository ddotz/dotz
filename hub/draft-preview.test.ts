import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATA_DIR } from "./config.ts";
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

test("refuses PRIVATE_DATA paths inside DATA_DIR and paths outside allowed roots", () => {
	const memDir = join(DATA_DIR, "memory");
	const acctDir = join(DATA_DIR, "accounts");
	mkdirSync(memDir, { recursive: true });
	mkdirSync(acctDir, { recursive: true });
	const memNote = join(memDir, "private-note.md");
	const acctTxt = join(acctDir, "profile.txt");
	writeFileSync(memNote, "민감한 개인 메모리 초안 내용입니다.");
	writeFileSync(acctTxt, "계정 관련 내부 텍스트 내용입니다.");

	const memMsg = `확인해 주세요.\n[file] ${memNote}`;
	const acctMsg = `확인해 주세요.\n[file] ${acctTxt}`;
	expect(attachDraftPreviews(memMsg)).toBe(memMsg);
	expect(attachDraftPreviews(acctMsg)).toBe(acctMsg);
	rmSync(memNote, { force: true });
	rmSync(acctTxt, { force: true });
});

test("inserts preview before the first real [file] line outside code fences without corrupting fences", () => {
	const draft = join(dir, "real-draft.md");
	writeFileSync(draft, "실제 첨부 초안 본문입니다. 일정 변경 안내드립니다.");

	const input = [
		"사용법 예시:",
		"```",
		"[file] /example/fake-inside-fence.md",
		"```",
		"```inline code```",
		"실제 파일입니다.",
		`[file] ${draft}`,
	].join("\n");

	const out = attachDraftPreviews(input);
	expect(out).toContain("**미리보기 · `real-draft.md`**");
	const fenceEnd = out.indexOf("```\n```inline code```");
	const previewAt = out.indexOf("**미리보기");
	const realFileAt = out.indexOf(`[file] ${draft}`);
	expect(fenceEnd).toBeGreaterThan(0);
	expect(previewAt).toBeGreaterThan(fenceEnd);
	expect(realFileAt).toBeGreaterThan(previewAt);
});
