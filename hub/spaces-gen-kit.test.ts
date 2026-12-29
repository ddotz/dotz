import { expect, test } from "bun:test";
import { SPACE_STUDIO_CSS, SPACE_STUDIO_JS, STUDIO_KIT_SPEC } from "./spaces-gen-kit.ts";
import { injectSpaceBridge } from "./spaces-serve.ts";
import { verifySpaceHtml } from "./spaces-verify.ts";

type DotzStudioApi = {
	svgBar: (items: Array<{ label: string; value: number; color?: string; accent?: boolean }>, opts?: Record<string, unknown>) => string;
	svgDonut: (slices: Array<{ label: string; value: number; color?: string }>, opts?: Record<string, unknown>) => string;
	svgSpark: (values: number[], opts?: Record<string, unknown>) => string;
	fmtKRW: (n: unknown) => string;
	fmtPct: (n: unknown, digits?: number) => string;
	bindSliders: (root: unknown, onChange?: (vals: Record<string, number>, key: string, el: unknown) => void) => {
		values: () => Record<string, number>;
		sync: () => Record<string, number>;
		set: (key: string, val: number) => Record<string, number>;
		destroy: () => void;
	};
};

function loadStudioRuntime(): DotzStudioApi {
	const win: Record<string, unknown> = {};
	const runner = new Function("window", "document", SPACE_STUDIO_JS);
	runner(win, {});
	return win.dotzStudio as DotzStudioApi;
}

test("SPACE_STUDIO_CSS provides studio primitives and complies with output-design constraints", () => {
	for (const selector of [".st-shell", ".st-hero", ".st-bento", ".st-slider-row", ".st-calc-card", ".st-metric-lg", ".st-kpi-strip", ".st-section-hd"]) {
		expect(SPACE_STUDIO_CSS).toContain(selector);
	}
	expect(SPACE_STUDIO_CSS).toContain("grid-template-columns:repeat(12,minmax(0,1fr))");
	expect(SPACE_STUDIO_CSS).toContain("tabular-nums");
	expect(SPACE_STUDIO_CSS).toContain("keep-all");
	expect(SPACE_STUDIO_CSS).toContain("prefers-reduced-motion");
	expect(SPACE_STUDIO_CSS).toContain("min-height:44px");
	expect(SPACE_STUDIO_CSS).toContain("min-height:46px");
	expect(SPACE_STUDIO_CSS).toContain(".st-kpi-item:last-child,.st-kpi-item:nth-last-child(2):nth-child(odd){border-bottom:0}");
	expect(SPACE_STUDIO_CSS).toContain("@media print{\n  .st-drawer-backdrop,.st-filter-bar{display:none!important}\n}");
	expect(SPACE_STUDIO_CSS).not.toContain("transition:all");
	expect(SPACE_STUDIO_CSS).not.toContain("ease-in");
	expect(SPACE_STUDIO_CSS).not.toContain("100vh");
	expect(SPACE_STUDIO_CSS).not.toMatch(/https?:\/\//i);
});

test("window.dotzStudio formatters and pure inline SVG helpers handle normal, XSS, and degenerate inputs safely", () => {
	const studio = loadStudioRuntime();
	expect(Object.isFrozen(studio)).toBe(true);

	expect(studio.fmtKRW(0)).toBe("0원");
	expect(studio.fmtKRW(45000)).toBe("45,000원");
	expect(studio.fmtKRW(1500000)).toBe("150만원");
	expect(studio.fmtKRW(125000000)).toBe("1억 2,500만원");
	expect(studio.fmtKRW(-250000)).toBe("-25만원");
	expect(studio.fmtKRW(Number.NaN)).toBe("0원");
	expect(studio.fmtKRW(Number.POSITIVE_INFINITY)).toBe("0원");

	expect(studio.fmtPct(12.34)).toBe("12.3%");
	expect(studio.fmtPct(12)).toBe("12%");
	expect(studio.fmtPct(-3.5)).toBe("-3.5%");
	expect(studio.fmtPct(12.345, 2)).toBe("12.35%");
	expect(studio.fmtPct(Number.NaN)).toBe("0%");

	const bar = studio.svgBar([
		{ label: "<script>x</script>", value: 120 },
		{ label: "B안", value: 80 },
	]);
	expect(bar).toContain("<svg");
	expect(bar).toContain("&lt;script&gt;x&lt;/script&gt;");
	expect(bar).not.toContain("<script>x</script>");
	expect(bar).not.toContain("NaN");
	expect(studio.svgBar([])).toContain("st-empty");

	const donut = studio.svgDonut([
		{ label: "주거", value: 1200000 },
		{ label: "식비", value: 600000 },
	], { format: studio.fmtKRW, centerLabel: "월 지출" });
	expect(donut).toContain("<svg");
	expect(donut).toContain("st-donut-legend");
	expect(donut).toContain("180만원");
	expect(donut).not.toContain("NaN");

	const emptyDonut = studio.svgDonut([{ label: "없음", value: 0 }]);
	expect(emptyDonut).toContain("<svg");
	expect(emptyDonut).not.toContain("NaN");

	const spark = studio.svgSpark([10, 14, 12, 19, 22]);
	expect(spark).toContain("<polyline");
	expect(spark).toContain("<circle");
	expect(spark).not.toContain("NaN");

	for (const edge of [[], [42], [5, 5, 5], [Number.NaN, 10]]) {
		const out = studio.svgSpark(edge);
		expect(out).toContain("<svg");
		expect(out).not.toContain("NaN");
		expect(out).not.toContain("Infinity");
	}
});

test("window.dotzStudio.bindSliders syncs formatted live outputs and dispatches onChange", () => {
	const studio = loadStudioRuntime();
	const outMap: Record<string, { textContent: string }> = {
		principal: { textContent: "" },
		rate: { textContent: "" },
	};
	const listeners: Record<string, Array<() => void>> = { principal: [], rate: [] };
	const makeInput = (key: string, value: string, fmt: string) => ({
		value,
		name: key,
		id: key,
		getAttribute: (name: string) => (name === "data-key" ? key : name === "data-fmt" ? fmt : null),
		addEventListener: (_ev: string, fn: () => void) => listeners[key]!.push(fn),
		removeEventListener: (_ev: string, fn: () => void) => {
			listeners[key] = listeners[key]!.filter(f => f !== fn);
		},
		closest: () => null,
	});
	const inputs = [makeInput("principal", "300000000", "krw"), makeInput("rate", "4.2", "pct")];
	const mockRoot = {
		querySelectorAll: () => inputs,
		querySelector: (sel: string) => {
			const m = /data-out="([^"]+)"/.exec(sel);
			return m ? (outMap[m[1]!] ?? null) : null;
		},
	};
	const changes: Array<{ key: string; vals: Record<string, number> }> = [];
	const handle = studio.bindSliders(mockRoot, (vals, key) => changes.push({ key, vals }));

	expect(outMap.principal?.textContent).toBe("3억원");
	expect(outMap.rate?.textContent).toBe("4.2%");
	expect(handle.values()).toEqual({ principal: 300000000, rate: 4.2 });

	inputs[0]!.value = "450000000";
	for (const fn of listeners.principal!) fn();
	expect(outMap.principal?.textContent).toBe("4억 5,000만원");
	expect(changes.length).toBe(1);
	expect(changes[0]).toEqual({ key: "principal", vals: { principal: 450000000, rate: 4.2 } });

	handle.set("rate", 3.5);
	expect(outMap.rate?.textContent).toBe("3.5%");
	expect(changes.length).toBe(2);

	handle.destroy();
	expect(listeners.principal!.length).toBe(0);
	expect(listeners.rate!.length).toBe(0);
});

test("studio HTML page injected by injectSpaceBridge passes verifySpaceHtml cleanly", () => {
	const raw = `<!doctype html>
<html lang="ko" data-dotz-kit="studio">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>대출 시뮬레이터</title></head>
<body>
<main class="dz-wrap">
  <div class="st-shell">
    <aside class="st-sidebar">
      <div class="st-slider-row"><div class="st-slider-hd"><span class="st-slider-lbl">대출 원금</span><span class="st-slider-val" data-out="loan"></span></div><input type="range" data-key="loan" data-fmt="krw" min="10000000" max="500000000" step="10000000" value="200000000"></div>
    </aside>
    <section class="st-stage">
      <div class="st-hero"><div class="st-hero-main"><h1 class="st-hero-title">월 상환액 비교</h1></div><div class="st-metric-lg" id="out">0원</div></div>
      <div class="st-bento"><div class="dz-card st-span-12" id="chart"></div></div>
    </section>
  </div>
</main>
<script>
(function(){
  var S=window.dotzSpace,ST=window.dotzStudio;
  if(!S||!ST)return;
  ST.bindSliders(document,function(v){
    document.getElementById("out").textContent=ST.fmtKRW(v.loan);
    document.getElementById("chart").innerHTML=ST.svgBar([{label:"원금",value:v.loan}]);
  });
})();
</script>
</body>
</html>`;
	const injected = injectSpaceBridge(raw, "loan-sim");
	expect(injected).toContain("<style data-dotz-kit-studio>");
	expect(injected).toContain("<script data-dotz-kit-studio>");
	expect(injected).toContain("window.dotzStudio=Object.freeze");
	const verified = verifySpaceHtml(injected);
	expect(verified.ok).toBe(true);
	expect(verified.errors).toEqual([]);
	expect(verified.warnings).toEqual([]);
});

test("STUDIO_KIT_SPEC exposes frozen public contract aligned with SPACE_STUDIO_CSS and runtime APIs", () => {
	expect(Object.isFrozen(STUDIO_KIT_SPEC)).toBe(true);
	expect(STUDIO_KIT_SPEC.htmlAttr).toBe('data-dotz-kit="studio"');
	for (const cls of STUDIO_KIT_SPEC.layoutClasses) {
		expect(SPACE_STUDIO_CSS).toContain(cls);
	}
	for (const fn of ["svgBar", "svgRange", "svgDonut", "svgSpark", "bindSliders", "openDrawer", "closeDrawer", "fmtKRW", "fmtPct"] as const) {
		expect(STUDIO_KIT_SPEC.jsApi[fn]).toContain(fn);
	}
	for (const act of ["create_ledger", "draft_mail", "schedule_reminder", "share_to_peer"] as const) {
		expect(STUDIO_KIT_SPEC.actionsApi[act]).toContain(act);
	}
});

test("window.dotzStudio.svgRange staggers close reference markers onto separate lanes to prevent overlap", () => {
	const win: Record<string, unknown> = {};
	const fn = new Function("window", "document", SPACE_STUDIO_JS);
	fn(win, {});
	const studio = win.dotzStudio as { svgRange: (items: unknown[], opts?: unknown) => string };
	const svg = studio.svgRange(
		[{ label: "단지 A", value: 129000 }, { label: "단지 B", value: 116500 }],
		{ max: 140000, markers: [{ value: 121000, label: "12.1억(수리)" }, { value: 125000, label: "12.5억(상한)" }] },
	);
	expect(svg).toContain("12.1억(수리)");
	expect(svg).toContain("12.5억(상한)");
	// Close markers must get distinct y positions (13 vs 30) so labels never collide
	expect(svg).toContain('y="13"');
	expect(svg).toContain('y="30"');
});
