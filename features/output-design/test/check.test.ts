import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { RULES } from "../bin/check.ts";

const FEATURE = join(import.meta.dir, "..");
const CHECK = join(FEATURE, "bin", "check.ts");
const FIX = join(import.meta.dir, "fixtures");

async function run(...args: string[]) {
	const p = Bun.spawn(["bun", CHECK, ...args], { stdout: "pipe", stderr: "pipe" });
	const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
	return { out, code };
}

test("좋은 예는 위반 없이 0으로 끝나요", async () => {
	const r = await run(join(FIX, "good.html"), "--json");
	const j = JSON.parse(r.out);
	expect({ code: r.code, violations: j.violations }).toEqual({ code: 0, violations: [] });
	expect(j.score).toBe(100);
	expect(j.ran).toEqual(["390 라이트", "390 다크", "1280 라이트", "1280 다크"]);
	expect(j.notes.join(" ")).toContain("바꿔 끼워");
}, 120_000);

test("나쁜 예는 심어 둔 규칙을 모두 짚고 1로 끝나요", async () => {
	const r = await run(join(FIX, "bad.html"), "--json");
	const j = JSON.parse(r.out);
	expect(r.code).toBe(1);
	const found = new Set<string>(j.violations.map((v: { rule: string }) => v.rule));
	const missing = Object.keys(RULES).filter(k => !found.has(k));
	expect(missing).toEqual([]);
	expect(j.score).toBeLessThan(70);
}, 120_000);

test("나쁜 예 위반은 규칙, 경로, 잰 값을 한 줄로 보여 줘요", async () => {
	const r = await run(join(FIX, "bad.html"));
	const lines = r.out.split("\n").filter(l => l.startsWith("["));
	expect(lines.length).toBeGreaterThan(10);
	for (const l of lines) expect(l).toMatch(/^\[[a-z-]+\] .+ \| .+ \| .+/);
	expect(r.out).toMatch(/점수 \d+\/100/);
}, 120_000);

test("열리지 않는 주소와 없는 파일은 3으로 막혀요", async () => {
	expect((await run("http://127.0.0.1:1/")).code).toBe(3);
	expect((await run(join(FIX, "없음.html"))).code).toBe(3);
	expect((await run()).code).toBe(2);
}, 120_000);

function solidPngDataUri(r: number, g: number, b: number): string {
	const crc = (buf: Uint8Array) => {
		let c = 0xffffffff;
		for (const x of buf) {
			c ^= x;
			for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (t: string, d: Uint8Array) => {
		const o = new Uint8Array(12 + d.length);
		const dv = new DataView(o.buffer);
		dv.setUint32(0, d.length);
		o.set([t.charCodeAt(0), t.charCodeAt(1), t.charCodeAt(2), t.charCodeAt(3)], 4);
		o.set(d, 8);
		dv.setUint32(8 + d.length, crc(o.subarray(4, 8 + d.length)));
		return o;
	};
	const ihdr = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
	const idat = new Uint8Array(deflateSync(new Uint8Array([0, r, g, b])));
	const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))];
	const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
	let at = 0;
	for (const p of parts) { out.set(p, at); at += p.length; }
	return "data:image/png;base64," + Buffer.from(out).toString("base64");
}

test("배경 이미지와 img 위 저대비 글자는 픽셀 대비로 contrast 위반을 잡아요", async () => {
	const dir = mkdtempSync(join(tmpdir(), "output-design-px-"));
	try {
		const lightPng = solidPngDataUri(240, 242, 245);
		const darkPng = solidPngDataUri(18, 22, 30);
		const html = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>픽셀 대비</title>
<style>
body { margin: 0; padding: 16px; background: #ffffff; color: #111111; font: 16px/1.5 system-ui, sans-serif; }
.box { position: relative; padding: 16px; margin-bottom: 12px; overflow: hidden; }
.box > img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.box > p { position: relative; margin: 0; }
#grad-low { background-image: linear-gradient(90deg, #f3f4f6, #ffffff); color: #bbbbbb; }
#bgimg-low { background-image: url("${lightPng}"); background-size: cover; color: #c0c0c0; }
#img-low { color: #c4c4c4; }
#img-ok { color: #ffffff; }
#grad-ok { background-image: linear-gradient(135deg, #111827, #1f2937); color: #ffffff; }
</style>
</head>
<body>
	<div class="box" id="grad-low">그라데이션 위 저대비 본문</div>
	<div class="box" id="bgimg-low">배경 이미지 위 저대비 본문</div>
	<div class="box"><img src="${lightPng}" alt=""><p id="img-low">사진 위 저대비 본문</p></div>
	<div class="box"><img src="${darkPng}" alt=""><p id="img-ok">어두운 사진 위 고대비 본문</p></div>
	<div class="box" id="grad-ok">어두운 그라데이션 위 고대비 본문</div>
</body>
</html>`;
		const file = join(dir, "pixel-contrast.html");
		writeFileSync(file, html);
		const r = await run(file, "--json");
		const j = JSON.parse(r.out);
		expect(r.code).toBe(1);
		const contrastSels = j.violations
			.filter((v: { rule: string }) => v.rule === "contrast")
			.map((v: { selector: string }) => v.selector);
		expect(contrastSels.some((s: string) => s.includes("#grad-low"))).toBe(true);
		expect(contrastSels.some((s: string) => s.includes("#bgimg-low"))).toBe(true);
		expect(contrastSels.some((s: string) => s.includes("#img-low"))).toBe(true);
		expect(contrastSels.some((s: string) => s.includes("#img-ok"))).toBe(false);
		expect(contrastSels.some((s: string) => s.includes("#grad-ok"))).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 120_000);
