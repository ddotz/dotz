import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHECK = join(import.meta.dir, "..", "bin", "check.ts");

async function runCheck(html: string) {
	const dir = mkdtempSync(join(tmpdir(), "output-design-wrap-"));
	try {
		const file = join(dir, "case.html");
		writeFileSync(file, html);
		const p = Bun.spawn(["bun", CHECK, file, "--json"], { stdout: "pipe", stderr: "pipe" });
		const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
		return { code, data: JSON.parse(out) as { score: number; violations: Array<{ rule: string; selector: string; value: string; at: string[] }> } };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function page(css: string, body: string): string {
	return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#121316" media="(prefers-color-scheme: dark)">
<title>줄바꿈 검증</title>
<style>
:root { --bg: #ffffff; --fg: #1b1d21; --muted: #565b63; }
@media (prefers-color-scheme: dark) { :root { --bg: #121316; --fg: #f1f2f4; --muted: #a6abb3; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100dvh; padding: 24px 16px; background: var(--bg); color: var(--fg); font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", sans-serif; }
${css}
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

test("한글 어절 중간 끊김과 1글자 외톨이 줄을 모두 적발해요", async () => {
	const html = page(
		`.hero { max-width: 680px; padding: 32px 64px; }
h1 { margin: 0 0 14px; font-size: clamp(32px, 4.4vw, 56px); line-height: 1.15; font-weight: 700; word-break: normal; }
.lead { margin: 0; font-size: 18px; line-height: 1.6; max-width: 52ch; word-break: normal; }`,
		`<section class="hero">
<h1 id="title">햇살과 찻잔이 머무는 오전</h1>
<p class="lead" id="lead">원목 테이블 배경에서 주전자와 머그컵을 네이티브 RGBA 레이어로 분리해 깊이감 있는 패럴랙스 장면을 구성했습니다.</p>
</section>`,
	);
	const { code, data } = await runCheck(html);
	expect(code).toBe(1);
	const cjk = data.violations.filter((v) => v.rule === "line-break-cjk");
	const orphan = data.violations.filter((v) => v.rule === "line-orphan");
	expect(cjk.length).toBeGreaterThan(0);
	expect(orphan.length).toBeGreaterThan(0);
	expect(cjk.some((v) => v.selector.includes("#title") && v.value.includes("오/전"))).toBe(true);
	expect(cjk.some((v) => v.selector.includes("#lead") && v.value.includes("깊/이감"))).toBe(true);
	expect(orphan.some((v) => v.selector.includes("#title") && v.value.includes('"전"'))).toBe(true);
}, 120_000);

test("keep-all만 주고 text-wrap balance가 없을 때 2글자 외톨이 제목을 line-orphan으로 잡아요", async () => {
	const html = page(
		`.hero { max-width: 680px; padding: 32px 64px; }
h1 { margin: 0; font-size: clamp(32px, 4.4vw, 56px); line-height: 1.15; font-weight: 700; word-break: keep-all; overflow-wrap: break-word; text-wrap: wrap; }`,
		`<section class="hero"><h1 id="orphan-title">햇살과 찻잔이 머무는 오전</h1></section>`,
	);
	const { code, data } = await runCheck(html);
	expect(code).toBe(1);
	expect(data.violations.filter((v) => v.rule === "line-break-cjk")).toEqual([]);
	const orphan = data.violations.filter((v) => v.rule === "line-orphan");
	expect(orphan.some((v) => v.selector.includes("#orphan-title") && v.value.includes('"오전"'))).toBe(true);
}, 120_000);

test("keep-all과 text-wrap balance/pretty를 적용하면 0건 위반으로 통과해요", async () => {
	const html = page(
		`.hero { max-width: 640px; padding: 32px 24px; }
h1 { margin: 0 0 14px; font-size: clamp(28px, 4vw, 44px); line-height: 1.2; font-weight: 700; word-break: keep-all; overflow-wrap: break-word; text-wrap: balance; }
.lead { margin: 0 0 20px; font-size: 17px; line-height: 1.6; max-width: 34em; word-break: keep-all; overflow-wrap: break-word; text-wrap: pretty; }
.cta { display: inline-flex; align-items: center; min-height: 44px; padding: 0 20px; border-radius: 8px; background: #1d5fd1; color: #ffffff; text-decoration: none; font-weight: 600; word-break: keep-all; }`,
		`<section class="hero">
<h1 id="title">햇살과 찻잔이 머무는 오전</h1>
<p class="lead" id="lead">원목 테이블 배경에서 주전자와 머그컵을 네이티브 RGBA 레이어로 분리해 깊이감 있는 패럴랙스 장면을 구성했습니다.</p>
<a class="cta" href="#details">레이어 구성 보기</a>
</section>`,
	);
	const { code, data } = await runCheck(html);
	expect({ code, violations: data.violations }).toEqual({ code: 0, violations: [] });
	expect(data.score).toBe(100);
}, 120_000);

test("긴 4줄 한글 본문, 영문 문단, code, 1줄 제목/버튼, 좁은 박스의 초장문 토큰에서는 오탐이 없어요", async () => {
	const html = page(
		`.wrap { max-width: 340px; }
h1 { margin: 0 0 12px; font-size: 24px; line-height: 1.3; word-break: keep-all; }
p { margin: 0 0 14px; word-break: keep-all; overflow-wrap: break-word; }
.long-body { width: 280px; }
.en-body { width: 300px; }
.narrow-token { width: 150px; }
.clamp { width: 140px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
pre, code { font-family: ui-monospace, monospace; font-size: 14px; white-space: pre-wrap; word-break: break-all; width: 180px; display: block; }
button { min-height: 44px; padding: 0 16px; border: 1px solid var(--muted); background: transparent; color: var(--fg); border-radius: 8px; font: inherit; }`,
		`<div class="wrap">
<h1 id="single-h1">짧은 제목</h1>
<p class="long-body" id="long-ko">아침 햇살이 창가를 지나 나무 탁자 위로 천천히 내려앉으면 찻주전자에서 올라오는 따뜻한 김이 공기를 부드럽게 채워 주며 차분한 하루의 시작을 알리게 됩니다. 이어서 준비한 잔에 맑은 차를 따르고 잠시 숨을 고르는 여유를 즐기면 마음이 편안해지고 집중력이 또렷해집니다.</p>
<p class="en-body" id="en-para">Responsive typography keeps readable line lengths across desktop and mobile screens without breaking natural phrases across narrow cards.</p>
<p class="narrow-token" id="super-long">대한민국헌법제일조일항은민주공화국입니다</p>
<p class="clamp" id="clamped">한줄말줄임표로처리된아주긴한국어문장입니다</p>
<code id="code-block">한글어절중간에줄바꿈이생겨도코드블록은제외해야합니다</code>
<button type="button" id="single-btn">지금 시작하기</button>
</div>`,
	);
	const { code, data } = await runCheck(html);
	const wrapViolations = data.violations.filter((v) => v.rule === "line-break-cjk" || v.rule === "line-orphan");
	expect(wrapViolations).toEqual([]);
	expect(code).toBe(0);
}, 120_000);
