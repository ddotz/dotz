export type SpaceVerifyResult = {
	ok: boolean;
	errors: string[];
	warnings: string[];
	checks: {
		scriptSyntax: boolean;
		usesSdk: boolean;
		noExternalNet: boolean;
		noPlaceholders: boolean;
		hasViewport: boolean;
	};
};

const SCRIPT_BLOCK_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const JSON_SCRIPT_RE = /\btype\s*=\s*(?:["']application\/json["']|application\/json\b)/i;
const MODULE_SCRIPT_RE = /\btype\s*=\s*(?:["']module["']|module\b)/i;
const SRC_ATTR_RE = /\bsrc\s*=/i;

const EXT_NET_PATTERNS: readonly RegExp[] = [
	/<script\b[^>]*\bsrc\s*=\s*["']https?:/i,
	/<link\b[^>]*\bhref\s*=\s*["']https?:/i,
	/<img\b[^>]*\bsrc\s*=\s*["']https?:/i,
	/<img\b[^>]*\bsrc\s*=\s*["']\/api\/file\b/i,
	/\bfetch\s*\(\s*["']https?:/i,
	/@import\s+(?:url\(\s*)?["']?https?:/i,
	/\burl\(\s*["']?https?:(?!\/\/cdn\.jsdelivr\.net\/gh\/sun-typeface\/SUIT\/)/i,
	/\bnew\s+XMLHttpRequest\b/,
	/\bnew\s+WebSocket\b/,
	/\bnew\s+EventSource\b/,
];

const SDK_RE = /\b(?:window\.)?dotzSpace\b/;
const VIEWPORT_OR_KIT_RE = /<meta\b[^>]*\bname\s*=\s*["']viewport["']|\bdz-wrap\b/i;

const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
	/\blorem\s+ipsum\b/i,
	/항목\s*1(?![0-9])/,
	/예시\s*일정/,
	/\bTODO\s*:/,
	/\{\{[A-Z0-9_\s-]{2,40}\}\}/,
	/\[DATA\s+NEEDED\]/i,
	/\[PLACEHOLDER\]/i,
	/\[TBD\]/i,
	/\[INSERT\s+[^\]]+\]/i,
];

const jsTranspiler = new Bun.Transpiler({ loader: "js" });

const BAD_CALC_RE =
	/(?:^|[\s:(>₩$€¥])(?:NaN|Infinity|-Infinity)(?=$|[\s,.)<%원만원억엔달러])|\b(?:undefined|null)\s*(?:원|만\s*원|억\s*원|천\s*원|%|달러|엔|유로|KRW|USD|JPY|EUR)\b/i;

const RAW_DEBUG_RE = /\bHTTP\s+(?:401|403|404|429|500|502|503)\b|재시도\s*금지\s*원칙|쿠키\s*재사용\s*금지/i;
const NARROW_PROSE_CARD_RE = /max-width\s*:\s*2[0-9]em\b/i;

function lintArchetypeStructure(html: string, state: Record<string, unknown> | undefined, warnings: string[]): void {
	const visibleHtml = html.replace(/<script\b[\s\S]*?<\/script>/gi, " ").replace(/<style\b[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
	if (RAW_DEBUG_RE.test(visibleHtml)) {
		warnings.push("내부 HTTP 오류·정책 로그를 화면에 직접 노출하지 말고 1줄 상태 칩·접힌 상세(.dz-status-strip)로 정리해 주세요");
	}
	if (NARROW_PROSE_CARD_RE.test(html)) {
		warnings.push("넓은 카드 안에 max-width: 20~29em을 쓰면 우측에 과도한 빈 여백이 생길 수 있어요");
	}
	let hasBadCalc = BAD_CALC_RE.test(visibleHtml);
	if (!hasBadCalc && state) {
		const walk = (v: unknown, depth = 0): boolean => {
			if (depth > 8 || v == null) return false;
			if (typeof v === "number") return !Number.isFinite(v);
			if (typeof v === "string") return BAD_CALC_RE.test(v);
			if (Array.isArray(v)) return v.some(x => walk(x, depth + 1));
			if (typeof v === "object") return Object.values(v as Record<string, unknown>).some(x => walk(x, depth + 1));
			return false;
		};
		hasBadCalc = walk(state);
	}
	if (hasBadCalc) {
		warnings.push("계산 결과에 NaN/Infinity/undefined 값이 포함되어 있어요");
	}
	if (!state) return;
	const isDeck = /<html\b[^>]*\bdata-dotz-kit\s*=\s*["']?deck\b/i.test(html) || Array.isArray(state.slides);
	if (isDeck && Array.isArray(state.slides)) {
		if (state.slides.length === 0) {
			warnings.push("슬라이드 덱에 슬라이드가 비어 있어요");
		} else {
			for (let i = 0; i < state.slides.length; i++) {
				const sl = state.slides[i];
				if (!sl || typeof sl !== "object") continue;
				const rec = sl as Record<string, unknown>;
				if (typeof rec.title !== "string" || !rec.title.trim()) {
					warnings.push(`슬라이드 ${i + 1}에 제목이 비어 있어요`);
					break;
				}
				if (Array.isArray(rec.bullets) && rec.bullets.length > 8) {
					warnings.push(`슬라이드 ${i + 1}의 항목이 8개를 넘어 가독성이 떨어질 수 있어요`);
					break;
				}
			}
		}
	}
	const isReport = /<html\b[^>]*\bdata-dotz-kit\s*=\s*["']?editorial\b/i.test(html) || Array.isArray(state.sections);
	if (isReport && Array.isArray(state.sections)) {
		if (state.sections.length === 0) {
			warnings.push("리포트에 본문 섹션이 비어 있어요");
		} else {
			for (let i = 0; i < state.sections.length; i++) {
				const sec = state.sections[i];
				if (!sec || typeof sec !== "object") continue;
				const rec = sec as Record<string, unknown>;
				if (typeof rec.heading !== "string" || !rec.heading.trim()) {
					warnings.push(`리포트 섹션 ${i + 1}에 제목(heading)이 비어 있어요`);
					break;
				}
			}
		}
	}
	const audit = state.evidenceAudit && typeof state.evidenceAudit === "object" && !Array.isArray(state.evidenceAudit)
		? (state.evidenceAudit as Record<string, unknown>)
		: undefined;
	const verdict = typeof audit?.verdictLevel === "string" ? audit.verdictLevel : undefined;
	const uncollected = Array.isArray(state.uncollectedSources) ? state.uncollectedSources : [];
	const provisional = state.provisional === true || state.verified === false || uncollected.length > 0 || (Boolean(verdict) && verdict !== "verified");
	if (provisional || uncollected.length > 0) {
		const serialized = JSON.stringify(state);
		if (provisional && /확정\s*(?:최저가|결론|최적안)|guaranteed\s+lowest/i.test(serialized)) {
			warnings.push("미수집 출처 또는 잠정 상태에서 확정 최저가/결론 표현이 포함되어 있어요");
		}
		if (uncollected.length > 0 && !/uncollectedSources|미수집|누락\s*출처|확인\s*불가|blocked_bot|login_required/i.test(html)) {
			warnings.push("미수집 출처가 존재하지만 화면에 누락 안내가 표시되지 않았어요");
		}
	}
}

export function verifySpaceHtml(html: string, state?: Record<string, unknown>): SpaceVerifyResult {
	const errors: string[] = [];
	const warnings: string[] = [];
	let scriptSyntax = true;
	let noExternalNet = true;

	for (const match of html.matchAll(SCRIPT_BLOCK_RE)) {
		const attrs = match[1] ?? "";
		const code = match[2] ?? "";
		if (JSON_SCRIPT_RE.test(attrs) || SRC_ATTR_RE.test(attrs)) continue;
		if (!code.trim()) continue;
		try {
			if (MODULE_SCRIPT_RE.test(attrs)) {
				jsTranspiler.transformSync(code);
			} else {
				new Function(code);
			}
		} catch (err) {
			scriptSyntax = false;
			const detail = err instanceof Error ? err.message : String(err);
			errors.push(`인라인 스크립트 문법 오류가 있어요: ${detail}`);
		}
	}

	if (EXT_NET_PATTERNS.some(re => re.test(html))) {
		noExternalNet = false;
		errors.push("외부 네트워크 주소(http/https) 또는 차단된 API 호출은 스페이스 보안 정책에서 허용되지 않아요 (외부 이미지는 dotz_space add_asset으로 저장 후 dotzSpace.loadImage로 표시해 주세요)");
	}

	const usesSdk = SDK_RE.test(html);
	if (!usesSdk) {
		warnings.push("window.dotzSpace SDK가 사용되지 않아 변경 내용이 저장되지 않을 수 있어요");
	}

	let serializedState = "";
	if (state) {
		try {
			serializedState = JSON.stringify(state);
		} catch (err) {
			void err;
		}
	}
	const combined = `${html}\n${serializedState}`;
	const noPlaceholders = !PLACEHOLDER_PATTERNS.some(re => re.test(combined));
	if (!noPlaceholders) {
		warnings.push("예시 또는 임시(placeholder) 문구가 남아 있어요");
	}

	const hasViewport = VIEWPORT_OR_KIT_RE.test(html);
	if (!hasViewport) {
		warnings.push("반응형 viewport 메타 태그나 기본 레이아웃(.dz-wrap)이 없어요");
	}

	lintArchetypeStructure(html, state, warnings);

	return {
		ok: errors.length === 0,
		errors,
		warnings,
		checks: {
			scriptSyntax,
			usesSdk,
			noExternalNet,
			noPlaceholders,
			hasViewport,
		},
	};
}
