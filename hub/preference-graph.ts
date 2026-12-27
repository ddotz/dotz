import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./atomic.ts";

export type PreferenceCategory = "compare_criteria" | "travel_style" | "decision_habit" | "communication_tone";

export type PreferenceItem = {
	id: string; category: PreferenceCategory; signal: string; weight: number; count: number;
	evidence?: string; pinned?: boolean; muted?: boolean; updatedAt: string;
};
export type PreferenceInput = {
	category: PreferenceCategory; signal: string; weight?: number; evidence?: string; pinned?: boolean; muted?: boolean;
};
export type PreferencePatch = { pinned?: boolean; muted?: boolean; signal?: string; weight?: number };
type SpaceMetaLike = { id: string; title: string; archetype?: string };

const PREF_FILE = "preferences.json", PREF_MAX = 200, SIGNAL_MAX = 160, EVIDENCE_MAX = 180;
const CATEGORIES = new Set<string>(["compare_criteria", "travel_style", "decision_habit", "communication_tone"]);
const CATEGORY_LABELS: Record<PreferenceCategory, string> = {
	compare_criteria: "비교 기준", travel_style: "여행·예산", decision_habit: "결정 습관", communication_tone: "소통 스타일",
};
const CATEGORY_HINTS: Record<PreferenceCategory, RegExp> = {
	compare_criteria: /비교|후보|옵션|견적|가격|성능|선택|compare|vs\b|option|quote|criteria/i,
	travel_style: /여행|일정|예산|숙소|호텔|항공|플래너|trip|travel|itinerary|budget|hotel|flight/i,
	decision_habit: /결정|선택|우선|기준|가성비|품질|점수|decide|pick|habit|priority/i,
	communication_tone: /메일|답장|메시지|말투|톤|보고|발표|mail|reply|tone|report|brief/i,
};
const NEG_POLITE_RE = /(?:존댓말|해요체|격식체|높임말|정중(?:하게|히)|공손(?:하게|히)|polite\s+tone|formal\s+tone)(?:은|는|이|가|을|를|로|으로)?\s*(?:말고|빼고|없이|대신|쓰지\s*마|하지\s*마|아니라|안\s*써|금지|지양)|(?:no|not|avoid|stop)\s+(?:polite|formal)\s+tone/i;
const NEG_CASUAL_RE = /(?:반말|편하게\s*(?:말하|말해|해)|말\s*놓|casual\s+tone)(?:은|는|이|가|을|를|로|으로)?\s*(?:말고|빼고|없이|대신|쓰지\s*마|하지\s*마|아니라|안\s*써|금지|지양)|(?:no|not|avoid|stop)\s+casual\s+tone/i;
const NEG_TABLE_RE = /(?:(?<![가-힣])표(?:는|은|을|를|로|으로)?(?![가-힣])|(?<![가-힣])(?:테이블|table)(?:는|은|을|를|로|으로)?)\s*(?:말고|없이|빼고|대신|쓰지\s*마|하지\s*마|아니라|안\s*써|금지|지양)|(?:no|not|avoid)\s+tables?/i;
const NEG_BULLET_RE = /(?:불릿|글머리표|bullet\s*points?|bullets?)(?:은|는|을|를|로|으로)?\s*(?:말고|없이|빼고|대신|쓰지\s*마|하지\s*마|아니라|안\s*써|금지|지양)|(?:no|not|avoid)\s+bullet/i;
const NEG_SHORT_RE = /(?:너무\s*)?짧게(?:만)?\s*(?:말고|쓰지\s*마|하지\s*마|아니라)|요약만\s*(?:말고|하지\s*마)/i;

function extractToneSignals(head: string, includeThreeLineShort = false): string[] {
	const signals: string[] = [];
	const push = (s: string) => { if (!signals.includes(s)) signals.push(s); };
	if (/결론\s*(?:부터|먼저|우선)|핵심\s*(?:부터|먼저|만)|두괄식|\btl;?dr\b|bottom\s*line\s*first|conclusion\s*first/i.test(head)) {
		push("결론부터 핵심 우선 답변 선호");
	}
	const rejectTable = NEG_TABLE_RE.test(head);
	const rejectBullet = NEG_BULLET_RE.test(head);
	const wantsBullet = !rejectBullet && /(?:불릿|글머리표|bullet\s*points?)/i.test(head);
	const wantsTable = !rejectTable && (
		/(?:(?<![가-힣])표|테이블)(?:로|으로)\s*(?:정리|보여|작성|써|해)|(?<![가-힣])표\s*선호|table\s+format/i.test(head)
		|| (/(?:(?<![가-힣])표(?:로|으로|는|은|을|를|가|에|도|만|와|과|형태|형식)?(?![가-힣])|테이블|table\s+format)/i.test(head) && /(?:정리|보여|작성|써|선호|위주|format|prefer)/i.test(head))
	);
	if (rejectTable && wantsBullet) {
		push("표 대신 짧은 불릿 정리 선호");
	} else if (rejectBullet && wantsTable) {
		push("불릿 대신 표 정리 선호");
	} else if (wantsBullet && !wantsTable) {
		push(includeThreeLineShort ? "짧은 불릿 정리 선호" : "표·불릿 구조화 정리 선호");
	} else if (wantsTable || (!rejectTable && !rejectBullet && /(?<![가-힣])(?:표|테이블|불릿|글머리표|목록)(?:로|으로)\s*(?:정리|보여|작성|써|해)|(?<![가-힣])(?:표|불릿)\s*선호|bullet\s*points?|table\s+format/i.test(head))) {
		push("표·불릿 구조화 정리 선호");
	}
	if (!NEG_POLITE_RE.test(head) && /(?:존댓말|해요체|격식체|정중(?:하게|히)|공손(?:하게|히)|높임말|polite\s+tone|formal\s+tone)/i.test(head)) {
		push("존댓말·해요체 톤 선호");
	}
	if (!NEG_CASUAL_RE.test(head) && /(?:반말|편하게\s*(?:말해|해줘|대해|써줘)|말\s*놔|말\s*놓아|casual\s+tone)/i.test(head)) {
		push("편한 반말 톤 선호");
	}
	if (/ai\s*(?:티|같|특유|slop)|\bslop\b|딱딱(?:한|하|해)\s*(?:표현|말투|문체|톤)|어색한\s*(?:표현|말투|문체)|기계적(?:인|으로)|번역투|자연스럽(?:게|고)(?:\s*(?:말|써|표현))?/i.test(head)) {
		push("AI 티·딱딱한 표현 지양, 자연스러운 문체 선호");
	}
	const shortRe = includeThreeLineShort
		? /(?:3줄|세\s*줄|(?:더\s*)?짧게|짧은\s*(?:답변|요약|보고)|간결(?:하게|히)|요약(?:해서|만)|너무\s*(?:길|장황)|장황(?:하|해|함|한)|길게\s*(?:쓰지|말하지)\s*마|\bconcise\b|\bbrief\b|keep\s+it\s+(?:short|brief|concise)|too\s+(?:long|verbose))/i
		: /(?:(?:더\s*)?짧게|간결(?:하게|히)|요약(?:해서|만)|너무\s*(?:길|장황)|장황(?:하|해|함|한)|길게\s*(?:쓰지|말하지)\s*마|keep\s+it\s+(?:short|brief|concise)|too\s+(?:long|verbose))/i;
	if (!NEG_SHORT_RE.test(head) && shortRe.test(head) && !signals.some(s => s.includes("짧은 불릿"))) {
		push("짧고 간결한 답변 선호");
	}
	if (/묻지\s*말고\s*(?:바로|그냥|진행|실행)|한\s*번에\s*(?:끝내|처리|해|완성)|원브리프|되묻지\s*마|질문\s*(?:줄여|하지\s*말고\s*바로)|just\s+do\s+it|one[- ]brief/i.test(head)) {
		push("원브리프 즉시 실행·완성 결과 선호");
	}
	return signals;
}

const prefFile = (dataDir: string): string => join(dataDir, PREF_FILE);
const isPlainRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isCategory = (v: unknown): v is PreferenceCategory => typeof v === "string" && CATEGORIES.has(v);
const clampWeight = (n: number): number => Number(Math.max(0.05, Math.min(1, Number.isFinite(n) ? n : 0.45)).toFixed(2));
const cleanText = (raw: string, limit: number): string => raw.replace(/\s+/g, " ").trim().slice(0, limit);
const normKey = (category: PreferenceCategory, signal: string): string => `${category}::${signal.toLowerCase().replace(/\s+/g, " ").trim()}`;

function sortPreferences(items: readonly PreferenceItem[]): PreferenceItem[] {
	return [...items].sort((a, b) => {
		const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
		if (pinDiff !== 0) return pinDiff;
		const muteDiff = (a.muted ? 1 : 0) - (b.muted ? 1 : 0);
		if (muteDiff !== 0) return muteDiff;
		if (b.weight !== a.weight) return b.weight - a.weight;
		if (b.count !== a.count) return b.count - a.count;
		return b.updatedAt.localeCompare(a.updatedAt);
	});
}

const prefCache = new Map<string, { sig: string; items: PreferenceItem[] }>();
const clonePreferences = (items: readonly PreferenceItem[]): PreferenceItem[] => items.map(it => ({ ...it }));

function savePreferences(dataDir: string, items: readonly PreferenceItem[]): PreferenceItem[] {
	const trimmed = sortPreferences(items).slice(0, PREF_MAX);
	mkdirSync(dataDir, { recursive: true });
	const file = prefFile(dataDir);
	writeAtomic(file, `${JSON.stringify(trimmed, null, 2)}\n`, 0o600);
	try {
		const st = statSync(file, { bigint: true });
		if (prefCache.size >= 32) prefCache.clear();
		prefCache.set(file, { sig: `${st.ino}|${st.mtimeNs}|${st.size}`, items: clonePreferences(trimmed) });
	} catch (err) {
		void err;
		prefCache.delete(file);
	}
	return trimmed;
}

function quarantineCorrupt(file: string): void {
	prefCache.delete(file);
	try {
		renameSync(file, `${file}.corrupt-${Date.now()}`);
	} catch (err) {
		void err;
	}
}

export function loadPreferences(dataDir: string): PreferenceItem[] {
	const file = prefFile(dataDir);
	let sig: string;
	try {
		const st = statSync(file, { bigint: true });
		sig = `${st.ino}|${st.mtimeNs}|${st.size}`;
	} catch (err) {
		void err;
		prefCache.delete(file);
		return [];
	}
	const hit = prefCache.get(file);
	if (hit && hit.sig === sig) return clonePreferences(hit.items);
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (!Array.isArray(raw)) {
			quarantineCorrupt(file);
			return [];
		}
		const out: PreferenceItem[] = [];
		for (const entry of raw) {
			if (!isPlainRecord(entry) || !isCategory(entry.category)) continue;
			const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : "";
			const signal = typeof entry.signal === "string" ? cleanText(entry.signal, SIGNAL_MAX) : "";
			if (!id || !signal) continue;
			out.push({
				id,
				category: entry.category,
				signal,
				weight: clampWeight(typeof entry.weight === "number" ? entry.weight : 0.45),
				count: typeof entry.count === "number" && Number.isFinite(entry.count) && entry.count >= 1 ? Math.floor(entry.count) : 1,
				...(typeof entry.evidence === "string" && entry.evidence.trim() ? { evidence: cleanText(entry.evidence, EVIDENCE_MAX) } : {}),
				...(entry.pinned === true ? { pinned: true } : {}),
				...(entry.muted === true ? { muted: true } : {}),
				updatedAt: typeof entry.updatedAt === "string" && entry.updatedAt.trim() ? entry.updatedAt : new Date().toISOString(),
			});
		}
		const sorted = sortPreferences(out).slice(0, PREF_MAX);
		if (prefCache.size >= 32) prefCache.clear();
		prefCache.set(file, { sig, items: clonePreferences(sorted) });
		return clonePreferences(sorted);
	} catch (err) {
		void err;
		quarantineCorrupt(file);
		return [];
	}
}

export function upsertPreference(dataDir: string, input: PreferenceInput): PreferenceItem {
	if (!isCategory(input.category)) throw new Error("유효하지 않은 선호 카테고리예요");
	const signal = cleanText(String(input.signal ?? ""), SIGNAL_MAX);
	if (!signal) throw new Error("선호 기준 내용이 비어 있어요");
	const evidence = typeof input.evidence === "string" && input.evidence.trim() ? cleanText(input.evidence, EVIDENCE_MAX) : undefined;
	const now = new Date().toISOString();
	const items = loadPreferences(dataDir);
	const key = normKey(input.category, signal);
	const idx = items.findIndex(it => normKey(it.category, it.signal) === key);

	let saved: PreferenceItem;
	if (idx >= 0) {
		const prev = items[idx]!;
		const baseWeight = input.weight !== undefined ? Math.max(prev.weight, clampWeight(input.weight)) : prev.weight;
		saved = {
			...prev,
			signal,
			count: prev.count + 1,
			weight: clampWeight(baseWeight + 0.15),
			...(evidence !== undefined ? { evidence } : prev.evidence ? { evidence: prev.evidence } : {}),
			...(input.pinned !== undefined ? (input.pinned ? { pinned: true } : {}) : prev.pinned ? { pinned: true } : {}),
			...(input.muted !== undefined ? (input.muted ? { muted: true } : {}) : prev.muted ? { muted: true } : {}),
			updatedAt: now,
		};
		if (input.pinned === false) delete saved.pinned;
		if (input.muted === false) delete saved.muted;
		items[idx] = saved;
	} else {
		saved = {
			id: `pref-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
			category: input.category,
			signal,
			weight: clampWeight(input.weight ?? 0.45),
			count: 1,
			...(evidence ? { evidence } : {}),
			...(input.pinned === true ? { pinned: true } : {}),
			...(input.muted === true ? { muted: true } : {}),
			updatedAt: now,
		};
		items.push(saved);
	}
	savePreferences(dataDir, items);
	return saved;
}

export function updatePreference(dataDir: string, id: string, patch: PreferencePatch): PreferenceItem | null {
	const items = loadPreferences(dataDir);
	const idx = items.findIndex(it => it.id === id);
	if (idx < 0) return null;
	const cur = { ...items[idx]! };
	if (typeof patch.pinned === "boolean") { if (patch.pinned) cur.pinned = true; else delete cur.pinned; }
	if (typeof patch.muted === "boolean") { if (patch.muted) cur.muted = true; else delete cur.muted; }
	if (typeof patch.signal === "string") { const cleaned = cleanText(patch.signal, SIGNAL_MAX); if (cleaned) cur.signal = cleaned; }
	if (typeof patch.weight === "number" && Number.isFinite(patch.weight)) cur.weight = clampWeight(patch.weight);
	cur.updatedAt = new Date().toISOString();
	items[idx] = cur;
	savePreferences(dataDir, items);
	return cur;
}

export function removePreference(dataDir: string, id: string): boolean {
	const items = loadPreferences(dataDir);
	const next = items.filter(it => it.id !== id);
	if (next.length === items.length) return false;
	savePreferences(dataDir, next);
	return true;
}

const NON_KRW_CURRENCY_RE = /(?:\$|€|£|¥|\b(?:usd|eur|gbp|jpy|cny|aud|cad|chf|hkd|sgd)\b|달러|(?:(?<![가-힣])|[만천백억])불(?![가-힣])|유로|파운드|엔(?:화)?|위안)/i;

function parseSubTenThousand(part: string): number {
	const s = part.trim();
	if (!s) return 0;
	let total = 0;
	let rest = s;
	const cheon = /(\d+(?:\.\d+)?)\s*천/.exec(rest);
	if (cheon) {
		total += Number(cheon[1]) * 1_000;
		rest = rest.slice(cheon.index + cheon[0].length);
	}
	const baek = /(\d+(?:\.\d+)?)\s*백/.exec(rest);
	if (baek) {
		total += Number(baek[1]) * 100;
		rest = rest.slice(baek.index + baek[0].length);
	}
	const sip = /(\d+(?:\.\d+)?)\s*십/.exec(rest);
	if (sip) {
		total += Number(sip[1]) * 10;
		rest = rest.slice(sip.index + sip[0].length);
	}
	const rem = /(\d+(?:\.\d+)?)/.exec(rest);
	if (rem) total += Number(rem[1]);
	return total;
}

export function parsePrefPrice(raw: unknown): number | null {
	if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
	if (typeof raw !== "string") return null;
	const s = raw.replace(/,/g, "").trim();
	if (!s || NON_KRW_CURRENCY_RE.test(s)) return null;
	const stripped = s.replace(/^(?:₩|krw)\s*/i, "").replace(/\s*(?:원|krw)$/i, "").trim();
	if (!/\d/.test(stripped)) return null;
	if (/[억만천백십]/.test(stripped)) {
		let total = 0;
		let rest = stripped;
		let sawEok = false;
		const eokIdx = rest.indexOf("억");
		if (eokIdx >= 0) {
			const val = parseSubTenThousand(rest.slice(0, eokIdx));
			if (val <= 0) return null;
			total += val * 100_000_000;
			rest = rest.slice(eokIdx + 1).trim();
			sawEok = true;
		}
		const manIdx = rest.indexOf("만");
		if (manIdx >= 0) {
			const val = parseSubTenThousand(rest.slice(0, manIdx));
			if (val > 0) total += val * 10_000;
			rest = rest.slice(manIdx + 1).trim();
		} else if (sawEok && rest && /[천백십]/.test(rest)) {
			const val = parseSubTenThousand(rest);
			if (val > 0) total += val * 10_000;
			rest = "";
		}
		if (rest) {
			const tail = parseSubTenThousand(rest);
			if (tail > 0) total += tail;
		}
		return total > 0 && Number.isFinite(total) ? total : null;
	}
	const m = /(\d+(?:\.\d+)?)/.exec(stripped);
	if (!m) return null;
	const n = Number(m[1]);
	return Number.isFinite(n) && n >= 0 ? n : null;
}

function budgetTierSignal(budget: number): string {
	if (budget < 500_000) return "알뜰 여행 예산대 (50만원 미만)";
	if (budget < 1_500_000) return "실속 여행 예산대 (50만~150만원)";
	if (budget < 3_000_000) return "여유 여행 예산대 (150만~300만원)";
	return "프리미엄 여행 예산대 (300만원 이상)";
}

export function recordSpacePreference(
	dataDir: string,
	meta: SpaceMetaLike,
	prevData: Record<string, unknown> | undefined,
	nextData: Record<string, unknown> | undefined,
): PreferenceItem[] {
	if (!isPlainRecord(nextData)) return [];
	const recorded: PreferenceItem[] = [];

	const isCompare = meta.archetype === "compare" || (!meta.archetype && Array.isArray(nextData.options));
	if (isCompare && Array.isArray(nextData.options)) {
		const prevOpts = Array.isArray(prevData?.options) ? prevData.options.filter(isPlainRecord) : [];
		const prevByKey = new Map<string, Record<string, unknown>>();
		for (const o of prevOpts) {
			const k = typeof o.id === "string" && o.id ? o.id : typeof o.name === "string" ? o.name : "";
			if (k) prevByKey.set(k, o);
		}
		const allOpts = nextData.options.filter(isPlainRecord);
		const priced = allOpts
			.map(o => ({ o, p: parsePrefPrice(o.price) }))
			.filter((x): x is { o: Record<string, unknown>; p: number } => x.p !== null);
		const scored = allOpts
			.map(o => ({ o, s: typeof o.score === "number" && Number.isFinite(o.score) ? o.score : null }))
			.filter((x): x is { o: Record<string, unknown>; s: number } => x.s !== null);

		for (const opt of allOpts) {
			if (opt.picked !== true) continue;
			const k = typeof opt.id === "string" && opt.id ? opt.id : typeof opt.name === "string" ? opt.name : "";
			const prevOpt = k ? prevByKey.get(k) : undefined;
			if (prevOpt?.picked === true) continue;

			const rawName = typeof opt.name === "string" && opt.name.trim() ? opt.name.trim() : "후보";
			const name = isSensitivePreferenceText(rawName) ? "후보" : rawName;
			const safeTitle = isSensitivePreferenceText(meta.title) ? meta.id : meta.title;
			const evidence = `${safeTitle} (${name})`;
			const pros = Array.isArray(opt.pros)
				? opt.pros
					.filter((x): x is string => typeof x === "string" && x.trim().length > 0 && !isSensitivePreferenceText(x))
					.map(x => x.trim())
				: [];

			let addedCompare = false;
			if (pros.length) {
				const signal = `선호 후보 기준: ${pros.slice(0, 2).join(", ")}`;
				if (!isSensitivePreferenceText(signal)) {
					recorded.push(upsertPreference(dataDir, {
						category: "compare_criteria",
						signal,
						evidence,
						weight: 0.55,
					}));
					addedCompare = true;
				}
			}

			const myPrice = parsePrefPrice(opt.price);
			const myScore = typeof opt.score === "number" && Number.isFinite(opt.score) ? opt.score : null;
			const minPrice = priced.length >= 2 ? Math.min(...priced.map(x => x.p)) : null;
			const maxPrice = priced.length >= 2 ? Math.max(...priced.map(x => x.p)) : null;
			const maxScore = scored.length >= 2 ? Math.max(...scored.map(x => x.s)) : null;
			const minScore = scored.length >= 2 ? Math.min(...scored.map(x => x.s)) : null;

			if (myPrice !== null && minPrice !== null && maxPrice !== null && minPrice < maxPrice && myPrice <= minPrice) {
				recorded.push(upsertPreference(dataDir, {
					category: addedCompare ? "decision_habit" : "compare_criteria",
					signal: "선호 후보 기준: 가성비·낮은 가격 우선",
					evidence,
					weight: 0.5,
				}));
				addedCompare = true;
			} else if (myScore !== null && maxScore !== null && minScore !== null && maxScore > minScore && myScore >= maxScore) {
				recorded.push(upsertPreference(dataDir, {
					category: addedCompare ? "decision_habit" : "compare_criteria",
					signal: "선호 후보 기준: 가격보다 높은 평가 점수 우선",
					evidence,
					weight: 0.5,
				}));
				addedCompare = true;
			}

			if (!addedCompare) {
				const rawNote = typeof opt.note === "string" && opt.note.trim() ? opt.note.trim().slice(0, 60) : "";
				const note = rawNote && !isSensitivePreferenceText(rawNote) ? rawNote : "";
				const rawPriceStr = typeof opt.price === "string" && opt.price.trim() ? opt.price.trim() : "";
				const priceStr = rawPriceStr && !isSensitivePreferenceText(rawPriceStr) ? rawPriceStr : "";
				const signal = note
					? `선호 후보 기준: ${note}`
					: priceStr
						? `선호 가격대: ${priceStr}`
						: !isSensitivePreferenceText(rawName)
							? `선호 선택: ${name}`
							: "";
				if (signal && !isSensitivePreferenceText(signal)) {
					recorded.push(upsertPreference(dataDir, {
						category: "compare_criteria",
						signal,
						evidence,
						weight: 0.45,
					}));
				}
			}
		}
	}

	const isPlanner = meta.archetype === "planner" || (!meta.archetype && Array.isArray(nextData.days));
	if (isPlanner && typeof nextData.budget === "number" && Number.isFinite(nextData.budget) && nextData.budget > 0) {
		const prevBudget = typeof prevData?.budget === "number" && Number.isFinite(prevData.budget) ? prevData.budget : undefined;
		if (prevBudget !== nextData.budget) {
			const daysCount = Array.isArray(nextData.days) && nextData.days.length ? nextData.days.length : 1;
			recorded.push(upsertPreference(dataDir, {
				category: "travel_style",
				signal: budgetTierSignal(nextData.budget),
				evidence: `${meta.title} (예산 ${Math.round(nextData.budget).toLocaleString("ko-KR")}원${daysCount > 1 ? `, ${daysCount}일` : ""})`,
				weight: 0.5,
			}));
		}
	}

	return recorded;
}

export function recordCommunicationTonePreference(
	dataDir: string,
	text: string,
	evidence?: string,
): PreferenceItem | null {
	const raw = String(text ?? "").trim();
	if (!raw || !dataDir) return null;
	const head = raw.slice(0, 400);
	const ev = typeof evidence === "string" && evidence.trim() ? cleanText(evidence, EVIDENCE_MAX) : cleanText(head, 80);
	let first: PreferenceItem | null = null;
	for (const signal of extractToneSignals(head, false)) {
		const saved = upsertPreference(dataDir, {
			category: "communication_tone",
			signal,
			weight: 0.6,
			evidence: ev,
		});
		if (!first) first = saved;
	}
	return first;
}

const NATURAL_QUESTION_RE = /[?？]|(?:어떨까|어때요?|추천\s*해\s*(?:줘|주)|알려\s*(?:줘|주)|뭐가\s*좋|어떤\s*게\s*좋|괜찮을까|(?:할까|을까|인가|일까|나요)요?\s*$|\b(?:should\s+i|what\s+do\s+you\s+think|can\s+you\s+recommend|could\s+you\s+suggest)\b)/i;
const NATURAL_FRAME_RE = /(?:앞으로|항상|늘|평소에|선호|좋아(?:해|함|요)?|위주로|우선|이하|안쪽으로|이내|말고|최우선|최고|빼고|지양|피해|중시|중요(?:하게|해)|\b(?:prefer|always|i\s+like|prioritize|rather\s+than|under\s+\$?\d)\b)/i;
const NATURAL_SENSITIVE_RE = /(?:password|passwd|패스워드|secret|token|api[_-]?key|sk-[a-z0-9]{10,}|비밀번호|계좌|주민|\bssn\b|카드번호|인증번호|보안코드|\botp\b|\b\d{6}-[1-4]\d{6}\b|\b(?:\d{4}[- ]?){3}\d{4}\b|@[\w.-]+\.[a-z]{2,}|\b01\d[- ]?\d{3,4}[- ]?\d{4}\b)/i;
export const isSensitivePreferenceText = (text: string): boolean => NATURAL_SENSITIVE_RE.test(String(text ?? ""));
const NATURAL_COMPARE_RULES: readonly [RegExp, PreferenceCategory, string][] = [
	[/(?:배터리\s*(?:오래|수명|시간|긴|길|성능)|long\s+battery|battery\s+life)/i, "compare_criteria", "배터리 수명·오래가는 배터리 우선"],
	[/(?:가벼운|가볍|무게\s*(?:가벼|적|낮)|휴대성|초경량|\blightweight\b|\bportable\b)/i, "compare_criteria", "가벼운 무게·휴대성 우선"],
	[/(?:조용(?:한|하|하고|히)|저소음|소음\s*(?:적|없|낮)|\bquiet\b|low\s+noise|\bsilent\b)/i, "compare_criteria", "저소음 제품 선호"],
	[/(?:전기세|전기요금|전력\s*(?:적|소모|효율)|에너지\s*효율|저전력|energy\s+efficien|low\s+power)/i, "compare_criteria", "전기세 절감·전력 효율 우선"],
	[/(?:내구성|튼튼|오래\s*쓸|a\/s|\bas\s*(?:잘|좋|편)|\bwarranty\b|\bdurable\b|\bdurability\b)/i, "compare_criteria", "내구성·A/S 지원 우선"],
	[/(?:가격(?:보다|보다는)\s*(?:품질|성능)|품질\s*(?:최우선|우선)|성능\s*(?:최우선|우선)|quality\s+over\s+price)/i, "decision_habit", "가격보다 품질·성능 우선"],
];

export function recordNaturalPreference(
	dataDir: string,
	text: string,
	evidence?: string,
	opts?: { skipTone?: boolean },
): PreferenceItem[] {
	const raw = String(text ?? "").trim();
	if (!dataDir || raw.length < 4 || raw.length > 500 || /^[\/!]/.test(raw)) return [];
	if (NATURAL_QUESTION_RE.test(raw) || !NATURAL_FRAME_RE.test(raw)) return [];

	const ev = typeof evidence === "string" && evidence.trim() ? cleanText(evidence, EVIDENCE_MAX) : cleanText(raw, 80);
	const found: Array<{ category: PreferenceCategory; signal: string }> = [];
	const seen = new Set<string>();
	const add = (category: PreferenceCategory, signal: string) => {
		const cleaned = cleanText(signal, SIGNAL_MAX);
		if (!cleaned) return;
		const key = normKey(category, cleaned);
		if (seen.has(key)) return;
		seen.add(key);
		found.push({ category, signal: cleaned });
	};

	if (!opts?.skipTone) {
		for (const signal of extractToneSignals(raw, true)) add("communication_tone", signal);
	}

	const hasStayCtx = /(?:호텔|숙소|에어비앤비|리조트|게스트하우스|펜션|\bhotels?\b|\bstays?\b|accommodation)/i.test(raw);
	const hasTravelCtx = hasStayCtx || /(?:여행|항공|비행기|일정|출장|직항|경유|\btrips?\b|\btravel\b|\bflights?\b)/i.test(raw);
	if (hasTravelCtx) {
		const priceM = /(?:(\d+(?:,\d{3})*(?:\.\d+)?\s*(?:만\s*원|만원|만(?![가-힣])|천원|원|달러|USD))|((?:\$|₩)\s*\d+(?:,\d{3})*(?:\.\d+)?))/i.exec(raw);
		if (priceM && /(?:이하|안쪽|이내|미만|까지|선|\bunder\b|\bbelow\b|\bmax\b|\bwithin\b)/i.test(raw)) {
			const priceStr = (priceM[1] ?? priceM[2] ?? "").replace(/\s+/g, "");
			if (priceStr) add("travel_style", `${hasStayCtx ? "숙소" : "여행"} 예산 ${priceStr} 이하 선호`);
		}
		if (/(?:역세권|역\s*근처|지하철\s*(?:역\s*)?근처|교통\s*편한|near\s+(?:the\s+)?station)/i.test(raw)) {
			add("travel_style", "역세권·교통 편리한 숙소 선호");
		}
		if (/(?:직항|direct\s+flights?|non[- ]?stop\s+flights?)/i.test(raw)) {
			add("travel_style", "직항 항공편 위주 선호");
		}
		if (/(?:가성비|알뜰|합리적|저렴|\bbudget\b|value\s+for\s+money)/i.test(raw)) {
			add("travel_style", "가성비 좋은 숙소·여행 선호");
		}
		if (/(?:여유롭|느긋|쉬엄쉬엄|빡빡하지\s*않|relaxed\s+pace)/i.test(raw)) {
			add("travel_style", "여유로운 여행 동선 선호");
		}
	}

	for (const [re, category, signal] of NATURAL_COMPARE_RULES) {
		if (re.test(raw)) add(category, signal);
	}
	if (!hasTravelCtx && /(?:가성비|가격\s*대비|가격대비|cost[- ]?effective|value\s+for\s+money|best\s+value)/i.test(raw)) {
		add("decision_habit", "가성비 우선 선택 선호");
	}

	if (!found.length && !NATURAL_SENSITIVE_RE.test(raw)) {
		const selfM = /(?:나는|저는|전|난)\s+([가-힣a-zA-Z0-9\s,·-]{3,42}?)\s*(?:을|를|이|가|걸|것을)?\s*(?:최우선으로\s*(?:봐|생각|여겨)|제일\s*중요|선호해|선호합니다|좋아해|좋아합니다)/.exec(raw)
			?? /^([가-힣a-zA-Z0-9\s,·-]{3,36}?)\s+(?:위주로|우선으로)\s+(?:골라|선택|잡아|진행|정리|해)\s*줘/.exec(raw);
		const phrase = selfM?.[1]?.replace(/\s+/g, " ").trim() ?? "";
		if (phrase.length >= 3) {
			const cat: PreferenceCategory = /(?:골라|선택|제품|비교|옵션)/.test(raw) ? "compare_criteria" : "decision_habit";
			add(cat, `선호 기준: ${phrase}`);
		}
	}

	return found.slice(0, 2).map(item => upsertPreference(dataDir, {
		category: item.category,
		signal: item.signal,
		weight: 0.55,
		evidence: ev,
	}));
}

function queryTokens(text: string): string[] {
	const raw = text.toLowerCase().match(/[a-z0-9가-힣]{2,}/g) ?? [];
	return [...new Set(raw)];
}

function relevanceScore(item: PreferenceItem, query: string, tokens: readonly string[]): number {
	let score = item.weight;
	if (query && CATEGORY_HINTS[item.category].test(query)) score += 0.35;
	if (tokens.length) {
		const hay = `${item.signal} ${item.evidence ?? ""}`.toLowerCase();
		let hits = 0;
		for (const t of tokens) {
			if (hay.includes(t)) hits++;
		}
		score += Math.min(0.6, hits * 0.25);
	}
	return score;
}

export function preferenceSummaryForContext(dataDir: string, query: string, maxChars = 400): string {
	const limit = Math.max(40, maxChars);
	const active = loadPreferences(dataDir).filter(it => !it.muted);
	if (!active.length) return "";
	const q = String(query ?? "").trim();
	const tokens = queryTokens(q);
	const ranked = [...active].sort((a, b) => {
		const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
		if (pinDiff !== 0) return pinDiff;
		const scoreDiff = relevanceScore(b, q, tokens) - relevanceScore(a, q, tokens);
		if (Math.abs(scoreDiff) > 0.001) return scoreDiff;
		if (b.count !== a.count) return b.count - a.count;
		return b.updatedAt.localeCompare(a.updatedAt);
	});

	const lines: string[] = [];
	let used = 0;
	for (const item of ranked) {
		const prefix = `- [${CATEGORY_LABELS[item.category]}] `;
		const suffix = item.pinned ? " (고정)" : "";
		const line = `${prefix}${item.signal}${suffix}`;
		const sep = lines.length ? 1 : 0;
		if (used + sep + line.length > limit) {
			if (!lines.length) {
				lines.push(`${line.slice(0, Math.max(1, limit - 1))}…`);
			}
			break;
		}
		lines.push(line);
		used += sep + line.length;
	}
	return lines.join("\n").slice(0, limit);
}
