import { expect, test } from "bun:test";
import { parseDecisions } from "./choices.ts";
import { type HubEvent, emit, onEmit } from "./events.ts";
import { deriveBasicSpec, deriveSpec } from "./message-spec-derive.ts";
import { resolveSpecFence } from "./message-spec-of.ts";
import { specOf } from "./message-spec-of.ts";
import { type SpecElement, specChildren, specOfElements, specPlain, validateSpec, webUrl } from "./message-spec.ts";
import { ownerText } from "./owner-text.ts";

const el = (type: string, props: Record<string, unknown>): SpecElement => ({ type, props });
const lead = el("Text", { text: "먼저 한 줄이에요." });
// One spec of each component, tried above an evidence line: words and basic markdown alone are conversation, which has no spec.
const EACH: Record<string, SpecElement[]> = {
	Text: [lead, el("Bullets", { ordered: false, items: [{ text: "하나" }, { text: "둘" }] })],
	Heading: [el("Heading", { text: "제목" })],
	Bullets: [el("Bullets", { ordered: true, items: [{ text: "가" }, { text: "나", sub: true }], head: "순서" })],
	Steps: [el("Steps", { items: ["열기", "누르기"], head: "방법" })],
	Schedule: [el("Schedule", { rows: [{ time: "09:30", text: "회의" }, { time: "14:00", text: "점검" }] })],
	Facts: [el("Facts", { rows: [{ key: "응답", from: "5,308ms", to: "36ms" }, { key: "상태", value: "정상" }] })],
	Section: [el("Section", { title: "빌드", rows: [{ key: "서버", count: "3회", value: "통과" }, { key: "웹", from: "9s", to: "3s" }] })],
	Table: [el("Table", { head: ["이름", "값"], rows: [["a", "1"], ["b", "2"]] })],
	Rows: [el("Rows", { title: "대화방", rows: [{ title: "가족", sub: "단체", meta: "20:58", badge: "2" }, { title: "Alex" }, { title: "자료", badge: "12.5px", url: "https://example.com/s" }] })],
	Sources: [el("Sources", { head: "출처", items: [{ href: "https://example.com/a", title: "예시" }, { href: "https://example.com/b" }] })],
	Quote: [el("Quote", { lines: ["인용 한 줄", "둘째 줄"] })],
	Meta: [el("Meta", { text: "작은 줄" })],
	Evidence: [el("Evidence", { items: ["파일 A", "로그 B"] })],
	Code: [el("Code", { code: "const a = 1;", lang: "ts" })],
	Rule: [lead, el("Rule", {})],
	Choice: [el("Choice", { question: "어느 쪽으로 할까요?", options: [{ n: 1, label: "이쪽", desc: "빠르게" }, { n: 2, label: "저쪽" }] })],
	Files: [el("Files", { items: [{ path: "/tmp/a.txt" }, { path: "docs/b.md" }] })],
};

test("deriveSpec reads back what specPlain wrote, for one spec of each component", () => {
	for (const [name, els] of Object.entries(EACH)) {
		const spec = specOfElements(name === "Evidence" ? els : [...els, el("Evidence", { items: ["로그"] })]);
		expect(validateSpec(spec).ok, name).toBe(true);
		expect(deriveSpec(specPlain(spec)), name).toEqual(spec);
	}
});

test("a card's head, its evidence lines and its options are one Choice, and its plain form is the card shape", () => {
	const choice = el("Choice", { question: "디스크 · 오래된 로그를 지울까요?", evidence: ["로그 12GB, 어제 9GB", "가장 큰 파일: hub.log"], options: [{ n: 1, label: "지워요", desc: "7일 넘은 로그만 지워요" }, { n: 2, label: "둬요", desc: "그대로 둬요" }] });
	const spec = specOfElements([choice, el("Evidence", { items: ["로그"] })]);
	expect(validateSpec(spec).ok).toBe(true);
	expect(specPlain(spec)).toBe("결정: 디스크 · 오래된 로그를 지울까요?\n로그 12GB, 어제 9GB\n가장 큰 파일: hub.log\n**1) 지워요**\n7일 넘은 로그만 지워요\n**2) 둬요**\n그대로 둬요\n\n근거: 로그");
	expect(deriveSpec(specPlain(spec))).toEqual(spec);
	expect(validateSpec(specOfElements([el("Choice", { ...choice.props, evidence: [] })])).ok).toBe(false);
	expect(validateSpec(specOfElements([el("Choice", { ...choice.props, evidence: ["두 줄\n이에요"] })])).ok).toBe(false);
});

test("the spec reads a card's title and evidence as the hub parser does, and leaves a paragraph the parsers read otherwise as text", () => {
	const opts = "**1) 지워요**\n7일 넘은 것만\n**2) 둬요**\n그대로", H = "결정: 디스크 · 지울까요?";
	const spec = (t: string) => specChildren(deriveSpec(t) ?? specOfElements([])).filter(e => e.type === "Choice").map(e => [e.props.question, e.props.evidence ?? [], (e.props.options as { label: string }[]).map(o => o.label)]);
	const hub = (t: string) => parseDecisions(t).blocks.map(b => [b.title, b.evidence ?? [], b.options.map(o => o.label)]);
	const plain = `${H}\n로그 12GB\n${opts}`;
	expect(spec(plain)).toEqual(hub(plain));
	for (const t of [`결정: 가?\n${H}\n로그 12GB\n${opts}`, `${H}\nDecision: pending since 08:00\n${opts}`, `${H}\n[file] /tmp/a.png\n${opts}`, `결정: 결정: 가?\n로그\n${opts}`, `결정: 가?**\n로그\n${opts}`]) {
		expect(spec(t)).toEqual([]);
		const s = deriveSpec(t);
		expect(s === null || specPlain(s) === t).toBe(true);
	}
});

test("a card without evidence lines is a Choice as before, whatever its head looks like", () => {
	const opts = "**1) 지금**\n**2) 내일**";
	const questions = (t: string) => specChildren(deriveSpec(t) ?? specOfElements([])).filter(e => e.type === "Choice").map(e => e.props.question);
	expect(questions(`결정: 결정: 배포 시점을 정할까요?\n${opts}`)).toEqual(["결정: 배포 시점을 정할까요?"]);
	expect(questions(`결정: [긴급] 배포 시점을 정할까요?\n${opts}`)).toEqual(["[긴급] 배포 시점을 정할까요?"]);
});

test("a whole answer comes out as its blocks in order", () => {
	const text = "결론부터 말할게요.\n\n1. 열기\n2. 누르기\n\n**빌드**\n- **서버:** 통과\n- **웹:** 9s → 3s\n\n| 이름 | 값 |\n|---|---|\n| a | 1 |\n\n```ts\nlet x;\n```\n\n---\n\n근거: 로그 · 파일";
	expect(specChildren(deriveSpec(text)!).map(e => e.type)).toEqual(["Text", "Steps", "Section", "Table", "Code", "Rule", "Evidence"]);
});

test("a row is a change only when both sides are short values; a sentence around an arrow stays a value", () => {
	const rows = (text: string) => specChildren(deriveSpec(text)!).flatMap(e => (e.props.rows as Record<string, unknown>[] | undefined) ?? []);
	const sentence = "폰에서 \"전체\" 큰 제목 줄을 없애 첫 메일이 78px쯤 올라왔어요. 좁은 창에서 제목이 잘리던 것(28 → 173px)도 같이 고쳤어요.";
	expect(rows(`고쳤어요.\n\n- **메일**: ${sentence}\n- **상태:** 정상`)[0]).toEqual({ key: "메일", value: sentence });
	expect(rows("빨라졌어요.\n\n- 응답 시간: 445.8 → 52.4ms\n- 통과: 7461 → 7498\n- 버전: 261110.1 → 261111.1")).toEqual([
		{ key: "응답 시간", from: "445.8", to: "52.4ms" }, { key: "통과", from: "7461", to: "7498" }, { key: "버전", from: "261110.1", to: "261111.1" },
	]);
});

test("Code keeps its language, 원문 and dotz-settings included", () => {
	const spec = deriveSpec("```원문\nraw\n```\n\n```dotz-settings\n{}\n```\n\n근거: 로그");
	expect(specChildren(spec!).map(e => e.props.lang)).toEqual(["원문", "dotz-settings", undefined]);
});

test("conversation stays plain, and nothing throws", () => {
	expect(deriveSpec("네, 알겠어요. 바로 할게요.")).toBeNull();
	expect(deriveSpec("첫 줄\n\n둘째 줄")).toBeNull();
	expect(deriveSpec("할 일이에요.\n\n- 사과 사기\n- 전화하기")).toBeNull();
	for (const bad of ["", "   ", "```", "|", "- ", "1.", "\0", "**", "> ", "[file]", "근거:", "결정:", undefined as unknown as string, 42 as unknown as string]) expect(() => deriveSpec(bad)).not.toThrow();
});

test("a draft approval is left exactly as it is", () => {
	const ref = "> 받는 사람: 김\n> 안녕하세요\n\n결정: 이 답글을 보낼까요? (draft-12ab)\n**1) 보내기**\n바로 보내요\n**2) 고치기**\n고쳐 달라고 해요\n**3) 보내지 않기**\n버려요";
	expect(deriveSpec(ref)).toBeNull();
	expect(deriveSpec("> 초안 줄\n\n결정: 보낼까요?\n**1) 보내기**\n바로\n**2) 고치기**\n고쳐요")).toBeNull();
	expect(deriveSpec("결정: 어느 쪽으로 할까요?\n**1) 이쪽**\n빠르게\n**2) 저쪽**\n천천히")).not.toBeNull();
});

test("a message over the limits is no spec", () => {
	expect(deriveSpec(Array.from({ length: 260 }, (_, i) => `- 항목 ${i}`).join("\n"))).toBeNull();
	expect(deriveSpec(`- 하나\n- ${"가".repeat(21_000)}`)).toBeNull();
});

const SPEC_JSON = JSON.stringify(specOfElements([el("Steps", { items: ["열기", "누르기"] })]));

test("a valid dotz-spec fence becomes its plain form", () => {
	expect(resolveSpecFence(`앞 문장\n\n\`\`\`dotz-spec\n${SPEC_JSON}\n\`\`\`\n\n뒤 문장`)).toBe("앞 문장\n\n1. 열기\n2. 누르기\n\n뒤 문장");
});

test("an unknown component or a bad spec keeps the readable strings, a non-JSON fence stays a code block", () => {
	const odd = JSON.stringify({ v: 1, root: "m", elements: { m: { type: "Message", props: {}, children: ["a"] }, a: { type: "Carousel", props: { title: "읽을 말", items: ["둘", "셋"] } } } });
	expect(resolveSpecFence(`\`\`\`dotz-spec\n${odd}\n\`\`\``)).toBe("읽을 말\n둘\n셋");
	const broken = "```dotz-spec\n{not json\n```";
	expect(resolveSpecFence(broken)).toBe(broken);
	expect(resolveSpecFence("```ts\nlet a;\n```")).toBe("```ts\nlet a;\n```");
	expect(resolveSpecFence("평범한 글")).toBe("평범한 글");
});

test("specOf resolves the fence first, and ownerText does it for emit and Discord", () => {
	const fenced = `\`\`\`dotz-spec\n${SPEC_JSON}\n\`\`\``;
	expect(specChildren(specOf(fenced)!).map(e => e.type)).toEqual(["Steps"]);
	expect(ownerText(`끝났어요.\n\n${fenced}`)).toBe("끝났어요.\n\n1. 열기\n2. 누르기");
});

test("emit stores the spec of an answer only, and leaves its text alone", () => {
	const seen: HubEvent[] = [];
	onEmit(e => void (e.source === "spec-test" && seen.push(e)));
	const body = "정리했어요.\n\n- **응답:** 5,308ms → 36ms\n- **상태:** 정상";
	const at = () => new Date().toISOString();
	emit("outbox", { ts: at(), kind: "out", source: "spec-test", text: `[done] ${body}` });
	emit("outbox", { ts: at(), kind: "out", source: "spec-test", text: "네, 했어요." });
	emit("outbox", { ts: at(), kind: "out", source: "spec-test", relay: true, text: body });
	emit("outbox", { ts: at(), kind: "out", source: "spec-test", update_key: "progress", text: body });
	emit("outbox", { ts: at(), kind: "lane_report", source: "spec-test", text: body });
	emit("outbox", { ts: at(), kind: "message", source: "spec-test", text: body });
	expect(seen.map(e => (e.spec ? specChildren(e.spec as ReturnType<typeof specOfElements>).map(c => c.type).join("+") : ""))).toEqual(["Status+Text+Facts", "", "", "", "Text+Facts", ""]);
	expect(seen[0]!.text).toBe(`[done] ${body}`);
});

// Owner 2026-11-09: a status mark must not show as plain text. The bot's contract allows [done] and ✅ alike, and the answers of that day began "✅ …" and "[ask] ✅ …".
test("a leading status mark, marker or emoji, is the Status in front on every answer path, and messengers keep the text as written", () => {
	const body = "정리했어요.\n\n- **응답:** 5,308ms → 36ms\n- **상태:** 정상";
	const at = () => new Date().toISOString();
	const sent: HubEvent[] = [
		{ ts: at(), kind: "out", source: "orchestrator", target: "main", text: `✅ ${body}` },
		{ ts: at(), kind: "out", source: "orchestrator", target: "ch:1", text: `[ask] ✅ ${body}` },
		{ ts: at(), kind: "lane_report", source: "lane:audit", lane: "audit", text: `❌ ${body}` },
		{ ts: at(), kind: "out", source: "orchestrator", target: "worklog", text: `확인됨 · ✅ ${body}` },
		{ ts: at(), kind: "out", source: "orchestrator", target: "main", text: "⏸️ 답을 기다려요." },
		{ ts: at(), kind: "out", source: "orchestrator", target: "main", text: "네, 했어요." },
	];
	for (const e of sent) emit("outbox", e);
	const head = (e: HubEvent) => (e.spec ? specChildren(e.spec as ReturnType<typeof specOfElements>).slice(0, 2).map(c => [c.type, c.props.tone ?? c.props.text]) : null);
	expect(sent.map(head)).toEqual([
		[["Status", "done"], ["Text", "정리했어요."]],
		[["Status", "ask"], ["Text", "정리했어요."]],
		[["Status", "fail"], ["Text", "정리했어요."]],
		[["Status", "done"], ["Text", "정리했어요."]],
		null,
		null,
	]);
	expect(specPlain(sent[0]!.spec as ReturnType<typeof specOfElements>)).toStartWith("[done] 정리했어요.\n\n- ");
	expect(validateSpec(specOfElements([el("Status", { tone: "later" })])).ok).toBe(false);
	expect(specChildren(specOf(`✅ ${body}`)!)[0]).toEqual(el("Text", { text: "✅ 정리했어요." }));
});

test("a meta line for the bot needs the bot's own name", () => {
	const text = "정리했어요.\n\n1. 열기\n2. 닫기\n\n- 봇이 몫: 정리\n- 오너 몫: 확인";
	const kinds = (bot: string) => specChildren(deriveSpec(text, bot)!).map(e => e.type);
	expect(kinds("봇이")).toEqual(["Text", "Steps", "Meta", "Bullets"]);
	expect(kinds("")).toEqual(["Text", "Steps", "Facts"]);
});

test("a numbered list under a question stays text for a surface: its buttons read that text", () => {
	const text = "두 가지가 있어요.\n\n어떻게 할까요?\n1) 그대로 두기\n2) 고치기";
	expect(deriveSpec(text)).not.toBeNull();
	expect(specOf(text)).toBeNull();
	expect(specOf("정리했어요.\n\n1. 열기\n2. 닫기")).not.toBeNull();
	expect(specOf("결정: 어느 쪽으로 할까요?\n**1) 이쪽**\n빠르게\n**2) 저쪽**\n천천히")).not.toBeNull();
});

test("a link with a control character in it is not a web link", () => {
	expect(webUrl("https://a.example/x")).toBe(true);
	expect(webUrl("https://a.example/\u001b]0;x\u0007")).toBe(false);
	expect(webUrl("https://a.example/\u009b1m")).toBe(false);
});

test("file:// markdown links keep rich specs valid while non-http schemes and bare file autolinks fail", () => {
	const withFile = "정리했어요.\n\n- **수정 파일:** [message-spec.ts](file:///tmp/work/hub/message-spec.ts#L22-L24)\n- **상태:** 통과";
	const spec = deriveSpec(withFile);
	expect(spec).not.toBeNull();
	expect(specChildren(spec!).map(e => e.type)).toEqual(["Text", "Facts"]);
	for (const bad of [
		"정리했어요.\n\n- **링크:** [x](javascript:alert(1))\n- **상태:** 실패",
		"정리했어요.\n\n- **링크:** [x](data:text/html,hi)\n- **상태:** 실패",
		"정리했어요.\n\n- **링크:** <file:///etc/passwd>\n- **상태:** 실패",
	]) {
		expect(deriveSpec(bad)).toBeNull();
	}
});

test("sections allow trailing italic notes in headings and full-width labels up to 48 chars", () => {
	const text = [
		"분류했어요.",
		"",
		"**그룹 1. 정형 자료 배포 — 18건** *(자동 처리 후보)*",
		"- **사이트 댓글 → 문서 발송 세트 (댓글+메일) · 5건**: 정형 문구와 파일 첨부 패턴이에요.",
		"- **사이트 댓글 → 파일 발송 세트 (댓글+메일) · 5건**: 기본 안내와 함께 보내는 패턴이에요.",
	].join("\n");
	const spec = deriveSpec(text);
	expect(spec).not.toBeNull();
	expect(specChildren(spec!).map(e => e.type)).toEqual(["Text", "Section"]);
	expect(specChildren(spec!)[1]!.props.title).toBe("그룹 1. 정형 자료 배포 — 18건 · (자동 처리 후보)");
});

test("a Choice block with bullet evidence stays a single Choice element and round-trips, while bullets without options stay Bullets", () => {
	const withBulletEvidence = [
		"정리했어요.",
		"",
		"결정: 병렬 위임 가드 · 적용 방식 선택",
		"현재 `cb8cfd81` 기준 변경(전 → 후):",
		"- 차단 기준: 2+ → 3+",
		"- 대상 파일: `hub/a.ts`",
		"**1) 3개 이상만 차단**",
		"2개 병렬은 허용해요.",
		"**2) 현행 유지**",
		"그대로 둬요.",
	].join("\n");
	const spec = deriveSpec(withBulletEvidence, "", "ask");
	expect(spec).not.toBeNull();
	const els = specChildren(spec!);
	expect(els.map(e => e.type)).toEqual(["Status", "Text", "Choice"]);
	expect(els[2]!.props).toEqual({
		question: "병렬 위임 가드 · 적용 방식 선택",
		evidence: ["현재 `cb8cfd81` 기준 변경(전 → 후):", "- 차단 기준: 2+ → 3+", "- 대상 파일: `hub/a.ts`"],
		options: [
			{ n: 1, label: "3개 이상만 차단", desc: "2개 병렬은 허용해요." },
			{ n: 2, label: "현행 유지", desc: "그대로 둬요." },
		],
	});
	expect(deriveSpec(specPlain(spec!).replace(/^\[ask\] /, ""), "", "ask")).toEqual(spec);

	const noOptions = "결정: 참고 사항\n- 항목 A\n- 항목 B";
	expect(specChildren(deriveSpec(noOptions) ?? specOfElements([])).some(e => e.type === "Choice")).toBe(false);
});

test("validators reject newline in Schedule text and partial/empty Facts or Section rows, and exempt Code.code from BAD_LINK", () => {
	expect(validateSpec(specOfElements([el("Schedule", { rows: [{ time: "10:00", text: "회의\n추가" }] })])).ok).toBe(false);
	expect(validateSpec(specOfElements([el("Schedule", { rows: [{ time: "10:00", text: "회의" }] })])).ok).toBe(true);
	expect(validateSpec(specOfElements([el("Facts", { rows: [{ key: "상태" }] })])).ok).toBe(false);
	expect(validateSpec(specOfElements([el("Facts", { rows: [{ key: "속도", from: "10ms" }] })])).ok).toBe(false);
	expect(validateSpec(specOfElements([el("Facts", { rows: [{ key: "속도", value: "10ms", from: "20ms", to: "10ms" }] })])).ok).toBe(false);
	expect(validateSpec(specOfElements([el("Facts", { rows: [{ key: "속도", from: "20ms", to: "10ms" }] })])).ok).toBe(true);
	expect(validateSpec(specOfElements([el("Section", { title: "요약", rows: [{ key: "항목" }] })])).ok).toBe(false);
	expect(validateSpec(specOfElements([el("Section", { title: "요약", rows: [{ key: "항목", to: "3" }] })])).ok).toBe(false);
	const codeWithAngles = deriveSpec("정리했어요.\n\n1. 빌드\n2. 확인\n\n```cpp\nstd::vector<std::string> v;\n// <mailto:test@example.com>\n```");
	expect(codeWithAngles).not.toBeNull();
	expect(specChildren(codeWithAngles!).map(e => e.type)).toEqual(["Text", "Steps", "Code"]);
});

test("block parser preserves quote order across paragraphs, parses 4-backtick and mid-line fences, handles table pipes/backticks/header-only, and keeps bullet lists intact", () => {
	const quotes = specChildren(deriveBasicSpec("> q1\nmid\n> q2"));
	expect(quotes).toEqual([el("Quote", { lines: ["q1"] }), el("Text", { text: "mid" }), el("Quote", { lines: ["q2"] })]);

	const fences = specChildren(deriveBasicSpec('````md\n```ts\nconst s = "```";\n```\n````\n\n```js\nconst a = "```";\n```'));
	expect(fences).toEqual([
		el("Code", { lang: "md", code: '```ts\nconst s = "```";\n```' }),
		el("Code", { lang: "js", code: 'const a = "```";' }),
	]);

	const tbl = specChildren(deriveSpec("표예요.\n\n| 식 | 설명 |\n| - | - |\n| `a | b` | x \\| y |")!);
	expect(tbl).toEqual([el("Text", { text: "표예요." }), el("Table", { head: ["식", "설명"], rows: [["`a | b`", "x | y"]] })]);

	const headerOnly = specChildren(deriveBasicSpec("| A | B |\n| - | - |"));
	expect(headerOnly).toEqual([el("Text", { text: "| A | B |\n| - | - |" })]);

	const listWithMeta = specChildren(deriveSpec("정리했어요.\n\n- 항목: A\n- 출처: 내부 로그\n- 근거: 실측")!);
	expect(listWithMeta).toEqual([
		el("Text", { text: "정리했어요." }),
		el("Facts", { rows: [{ key: "항목", value: "A" }, { key: "출처", value: "내부 로그" }, { key: "근거", value: "실측" }] }),
	]);
});
