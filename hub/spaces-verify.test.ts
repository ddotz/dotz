import { expect, test } from "bun:test";
import { renderArchetypeSpace } from "./spaces-archetypes.ts";
import { verifySpaceHtml } from "./spaces-verify.ts";

test("verifySpaceHtml accepts clean SDK HTML with viewport", () => {
	const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div class="dz-wrap"></div><script>window.dotzSpace.bind(function(d){return d;});</script></body></html>`;
	const res = verifySpaceHtml(html, { items: [{ text: "실제 할 일" }] });
	expect(res.ok).toBe(true);
	expect(res.errors).toEqual([]);
	expect(res.warnings).toEqual([]);
	expect(res.checks).toEqual({
		scriptSyntax: true,
		usesSdk: true,
		noExternalNet: true,
		noPlaceholders: true,
		hasViewport: true,
	});
});

test("verifySpaceHtml rejects inline script syntax errors and ESM import in classic scripts", () => {
	const broken = verifySpaceHtml(`<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><script>const broken = (;</script></body></html>`);
	expect(broken.ok).toBe(false);
	expect(broken.checks.scriptSyntax).toBe(false);
	expect(broken.errors.length).toBeGreaterThan(0);

	const esmInClassic = verifySpaceHtml(`<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><script>import x from "./y.js"; window.dotzSpace.getState();</script></body></html>`);
	expect(esmInClassic.ok).toBe(false);
	expect(esmInClassic.checks.scriptSyntax).toBe(false);
});

test("verifySpaceHtml ignores application/json script blocks", () => {
	const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><script type="application/json">{"a":1}</script><script>window.dotzSpace.getState();</script></body></html>`;
	const res = verifySpaceHtml(html);
	expect(res.ok).toBe(true);
	expect(res.checks.scriptSyntax).toBe(true);
});

test("verifySpaceHtml rejects external script, link, fetch, img, /api/file, CSS url, XHR, and WebSocket", () => {
	const blockedSamples = [
		`<html><head><script src="https://cdn.example.com/app.js"></script></head><body></body></html>`,
		`<html><head><link rel="stylesheet" href="https://cdn.example.com/a.css"></head><body></body></html>`,
		`<html><body><script>fetch("https://api.example.com/x");</script></body></html>`,
		`<html><body><img src="https://cdn.example.com/p.png"></body></html>`,
		`<html><body><img src="/api/file?path=/tmp/a.png"></body></html>`,
		`<html><head><style>.hero{background:url(https://cdn.example.com/bg.png)}</style></head><body></body></html>`,
		`<html><body><script>var r = new XMLHttpRequest();</script></body></html>`,
		`<html><body><script>var ws = new WebSocket("wss://example.com");</script></body></html>`,
	];
	for (const sample of blockedSamples) {
		const res = verifySpaceHtml(sample);
		expect(res.ok).toBe(false);
		expect(res.checks.noExternalNet).toBe(false);
	}
});

test("verifySpaceHtml warns on placeholders, missing SDK, missing viewport, and deck/report structure", () => {
	const html = `<html><body><p>Lorem ipsum {{COMPANY_NAME}} [DATA NEEDED]</p></body></html>`;
	const res = verifySpaceHtml(html, { note: "TODO: 채워 넣기" });
	expect(res.ok).toBe(true);
	expect(res.checks.usesSdk).toBe(false);
	expect(res.checks.noPlaceholders).toBe(false);
	expect(res.checks.hasViewport).toBe(false);
	expect(res.warnings.length).toBe(3);

	const emptyDeck = verifySpaceHtml(
		`<!doctype html><html data-dotz-kit="deck"><head><meta name="viewport" content="width=device-width"></head><body><script>window.dotzSpace.getState();</script></body></html>`,
		{ slides: [] },
	);
	expect(emptyDeck.ok).toBe(true);
	expect(emptyDeck.warnings.some(w => w.includes("슬라이드"))).toBe(true);

	const emptyReport = verifySpaceHtml(
		`<!doctype html><html data-dotz-kit="editorial"><head><meta name="viewport" content="width=device-width"></head><body><script>window.dotzSpace.getState();</script></body></html>`,
		{ sections: [{ id: "s1", heading: "" }] },
	);
	expect(emptyReport.ok).toBe(true);
	expect(emptyReport.warnings.some(w => w.includes("리포트 섹션"))).toBe(true);
});

test("verifySpaceHtml warns on definitive lowest claims when compare state has uncollected/provisional evidence", () => {
	const customHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><div class="dz-wrap"></div><script>window.dotzSpace.bind(function(){});</script></body></html>`;
	const bad = verifySpaceHtml(customHtml, {
		provisional: true,
		uncollectedSources: [{ name: "OTA B", reason: "봇 차단" }],
		options: [{ id: "o1", name: "옵션 A", price: "350만원", note: "확정 최저가 보장" }],
	});
	expect(bad.ok).toBe(true);
	expect(bad.warnings.some(w => w.includes("확정 최저가/결론"))).toBe(true);
	expect(bad.warnings.some(w => w.includes("미수집 출처"))).toBe(true);

	const built = renderArchetypeSpace("compare", {
		title: "숙소 비교",
		data: {
			provisional: true,
			assumptions: ["2인 성인, 조식 포함"],
			uncollectedSources: ["OTA B (봇 차단)"],
			options: [{ id: "o1", name: "리조트 A", price: "350만원", tags: ["균형안"], verified: true, source: "공홈" }],
		},
	});
	const clean = verifySpaceHtml(built.html, built.state);
	expect(clean.ok).toBe(true);
	expect(clean.warnings).toEqual([]);

	const reportBad = verifySpaceHtml(customHtml, {
		provisional: true,
		uncollectedSources: ["경쟁사 Enterprise 비공개"],
		sections: [{ id: "s1", heading: "가격 분석", body: "확정 결론: 무조건 30% 인상" }],
	});
	expect(reportBad.warnings.some(w => w.includes("확정 최저가/결론"))).toBe(true);
	expect(reportBad.warnings.some(w => w.includes("미수집 출처"))).toBe(true);
});

test("verifySpaceHtml catches NaN/Infinity/undefined currency literals in visible HTML or state without flagging script code", () => {
	const scriptOnlyClean = `<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><div class="dz-wrap">총액 1,296만 원</div><script>window.dotzSpace.bind(function(v){ if (Number.isNaN(v) || v === Infinity || typeof v === "undefined") return 0; });</script></body></html>`;
	expect(verifySpaceHtml(scriptOnlyClean, { total: "1,296만 원" }).warnings).toEqual([]);

	const brokenHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><div class="dz-wrap">총비용: NaN원 / 환급: undefined원</div><script>window.dotzSpace.getState();</script></body></html>`;
	expect(verifySpaceHtml(brokenHtml).warnings.some(w => w.includes("NaN/Infinity/undefined"))).toBe(true);

	const brokenState = verifySpaceHtml(scriptOnlyClean, { options: [{ name: "월세", total: Number.NaN }] });
	expect(brokenState.warnings.some(w => w.includes("NaN/Infinity/undefined"))).toBe(true);
});
