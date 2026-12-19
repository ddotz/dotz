// why(vendor): the page https://artificialanalysis.ai/leaderboards/models embeds one JSON record per model and effort in script strings with escaped quotes; code reads only numbers and an effort from the fixed list, and runs, writes or passes on nothing else of the untrusted page.
import type { Collected } from "./effort-learn.ts";
import type { Effort, ModelWeight, PriceClass } from "./model-effort.ts";

export const BOARD_URL = "https://artificialanalysis.ai/leaderboards/models";
const MAX_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const KIND: Record<string, Effort> = { max: "max", xhigh: "xhigh", high: "high", medium: "medium", low: "low", minimal: "minimal", "non-reasoning": "off" };

type Fetch = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;

/** The page as text, or undefined when it is not a 200 with a body of at most MAX_BYTES. */
export async function fetchCapped(url: string, fetchFn: Fetch = fetch as Fetch, maxBytes = MAX_BYTES): Promise<string | undefined> {
	const res = await fetchFn(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "text/html", "user-agent": "dotz-effort-learn" } });
	if (!res.ok || !res.body) return undefined;
	const reader = res.body.getReader(), parts: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > maxBytes) {
			await reader.cancel();
			return undefined;
		}
		parts.push(value);
	}
	return new TextDecoder().decode(Buffer.concat(parts));
}

const tokens = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const sameModel = (id: string[], name: string[]): boolean => {
	const want = id.length > 1 && /^\d{8}$/.test(id[id.length - 1]!) ? id.slice(0, -1) : id;
	const base = name.length > want.length && /^\d{3,4}$/.test(name[name.length - 1]!) ? name.slice(0, -1) : name;
	return want.length > 0 && base.length === want.length && base.every((t, i) => t === want[i]);
};

const RECORD_HEAD = /"name":"([^"]*)","shortName"/g;
const RECORD_NAME = /^(.*?)\s*\(([^()]*)\)$/;
const RECORD_LIMIT = 16_000;
const OPEN = 123, CLOSE = 125, QUOTE = 34, BACKSLASH = 92;

const objectStart = (text: string, head: number, floor: number): number | undefined => {
	let depth = 0;
	for (let i = head - 1; i >= floor; i--) {
		const c = text.charCodeAt(i);
		if (c === CLOSE) depth++;
		else if (c === OPEN && depth-- === 0) return i;
	}
	return undefined;
};

const objectEnd = (text: string, open: number, limit: number): number | undefined => {
	let depth = 0, inString = false;
	for (let i = open; i < limit; i++) {
		const c = text.charCodeAt(i);
		if (inString) {
			if (c === BACKSLASH) i++;
			else if (c === QUOTE) inString = false;
		} else if (c === QUOTE) inString = true;
		else if (c === OPEN) depth++;
		else if (c === CLOSE && --depth === 0) return i + 1;
	}
	return undefined;
};

const parseObject = (json: string): object | undefined => {
	try {
		const value: unknown = JSON.parse(json);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
	} catch (e) {
		if (e instanceof SyntaxError) return undefined;
		throw e;
	}
};
const own = (o: object, key: string): unknown => Object.getOwnPropertyDescriptor(o, key)?.value;
const num = (o: object, key: string): number | undefined => {
	const v = own(o, key);
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
};

const PRICE_CLASSES: readonly PriceClass[] = ["low", "medium", "high"];
const priceClassOf = (o: object): PriceClass | undefined => {
	const v = own(o, "priceClass");
	return typeof v === "string" ? PRICE_CLASSES.find(c => c === v.toLowerCase()) : undefined;
};

type BoardRow = { effort: Effort; score: number; cost: number; minutes?: number };
type BoardRecord = { effort: Effort; record: object };

function boardRecords(html: string, id: string): BoardRecord[] {
	const text = html.replace(/\\(["\\])/g, "$1");
	const heads = [...text.matchAll(RECORD_HEAD)];
	const want = tokens(id);
	const out: BoardRecord[] = [];
	heads.forEach((head, i) => {
		const name = RECORD_NAME.exec(head[1]!);
		const effort = name ? KIND[name[2]!.split(",")[0]!.trim().toLowerCase()] : undefined;
		if (!effort || !name || !sameModel(want, tokens(name[1]!))) return;
		const prev = heads[i - 1], next = heads[i + 1];
		const open = objectStart(text, head.index, Math.max(head.index - RECORD_LIMIT, prev ? prev.index + prev[0].length : 0));
		if (open === undefined) return;
		const end = objectEnd(text, open, Math.min(open + RECORD_LIMIT, next?.index ?? text.length));
		if (end === undefined || end <= head.index) return;
		const record = parseObject(text.slice(open, end));
		if (!record || own(record, "name") !== head[1]) return;
		out.push({ effort, record });
	});
	return out;
}

/** The rows of one model from the leaderboard page: one per effort record the page embeds for it. */
export function boardRows(html: string, id: string): BoardRow[] {
	const out: BoardRow[] = [];
	for (const { effort, record } of boardRecords(html, id)) {
		const [score, cost, seconds] = [num(record, "intelligenceIndex"), num(record, "intelligenceIndexCostPerTask"), num(record, "intelligenceIndexTimePerTask")];
		if (score !== undefined && cost !== undefined) out.push({ effort, score, cost, ...(seconds !== undefined ? { minutes: seconds / 60 } : {}) });
	}
	return out;
}

export function boardWeight(html: string, id: string): ModelWeight | undefined {
	let priceClass: PriceClass | undefined;
	let inputPer1m: number | undefined;
	let outputPer1m: number | undefined;
	for (const { record } of boardRecords(html, id)) {
		priceClass ??= priceClassOf(record);
		const inp = num(record, "price1mInputTokens");
		const out = num(record, "price1mOutputTokens");
		if (inputPer1m === undefined && inp !== undefined && inp >= 0) inputPer1m = inp;
		if (outputPer1m === undefined && out !== undefined && out >= 0) outputPer1m = out;
	}
	if (priceClass === undefined && inputPer1m === undefined && outputPer1m === undefined) return undefined;
	return { ...(priceClass ? { priceClass } : {}), ...(inputPer1m !== undefined ? { inputPer1m } : {}), ...(outputPer1m !== undefined ? { outputPer1m } : {}) };
}

/** The collector `learnTick` uses: nothing when the page cannot be read or has no rows for the model. */
export const collectFromBoard = (fetchPage: (url: string) => Promise<string | undefined> = url => fetchCapped(url)) => async (id: string): Promise<Collected | undefined> => {
	const html = await fetchPage(BOARD_URL);
	if (!html) return undefined;
	const rows = boardRows(html, id);
	if (!rows.length) return undefined;
	const weight = boardWeight(html, id);
	return { rows, sources: [{ url: BOARD_URL }], ...(weight ? { weight } : {}) };
};

/** Single-fetch batch collector: reads the leaderboard page once and extracts rows and weights for every requested model id present on it. */
export const collectAllFromBoard = (fetchPage: (url: string) => Promise<string | undefined> = url => fetchCapped(url)) => async (ids: readonly string[]): Promise<Map<string, Collected> | undefined> => {
	if (!ids.length) return new Map();
	const html = await fetchPage(BOARD_URL);
	if (!html) return undefined;
	const out = new Map<string, Collected>();
	for (const id of ids) {
		const rows = boardRows(html, id);
		if (!rows.length) continue;
		const weight = boardWeight(html, id);
		out.set(id, { rows, sources: [{ url: BOARD_URL }], ...(weight ? { weight } : {}) });
	}
	return out;
};
