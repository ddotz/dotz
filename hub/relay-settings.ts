import { NOTICE_CLASSES, type NoticeClass } from "./notice-class.ts";
import { cleanText, MAX_SNAPSHOT_CHARS, splitChatTag } from "./relay-snapshot.ts";

// The settings of a computer reached only through the messenger room, read and changed on the app's own 설정 screen (web/js/44-relay-settings.js).
// The reader asks with the owner's line `<keyword> #dotz-settings.v1 {"id":"…","op":"get"}` or a change, `{"id":"…","op":"set","key":"…","value":{…}}`; the
// sender answers each with `<reply_prefix> #dotz-settings.v1 <json>` where its snapshot goes, `re` naming the request, so a change counts as made only when
// its own answer says so. This file is the one list of what may cross the room, checked by both ends: a key or field that is not here is refused by the
// computer it is for. Logins, keys, accounts, budgets, messengers, web access, devices and screen sharing are left out on purpose.

export const SETTINGS_MARK = "#dotz-settings.v1";
export const MODEL_TARGETS = ["orchestrator", "lanes", "workers"] as const;
type ModelTarget = (typeof MODEL_TARGETS)[number];
const MEDIA_FIELDS = ["provider", "flowImageModel", "flowVideoModel", "gptImageModel"] as const;
type MediaField = (typeof MEDIA_FIELDS)[number];
const UPDATE_FIELDS = ["auto_check", "auto_apply"] as const;
type UpdateField = (typeof UPDATE_FIELDS)[number];

export type SettingsSet =
	| { op: "set"; key: "model"; value: { target: ModelTarget; model?: string; thinking?: string; force?: true } }
	| { op: "set"; key: "media"; value: Partial<Record<MediaField, string>> }
	| { op: "set"; key: "notify"; value: Partial<Record<NoticeClass, boolean>> }
	| { op: "set"; key: "update"; value: Partial<Record<UpdateField, boolean>> };
export type SettingsAsk = { op: "get" } | SettingsSet;

const isId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}$/.test(v);
// A model selector or a level: no spaces, no address.
const isWord = (v: unknown): v is string => typeof v === "string" && /^[\w.:/@+-]{1,120}$/.test(v) && !v.includes("://");
const isOn = (v: unknown): v is boolean => typeof v === "boolean";
const dict = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** `v` when it has at least one field, only the listed ones, each passing `ok`. */
function only<K extends string, V>(v: unknown, fields: readonly K[], ok: (x: unknown) => x is V): Partial<Record<K, V>> | undefined {
	const entries = Object.entries(dict(v) ?? {});
	return entries.length && entries.every(([k, x]) => (fields as readonly string[]).includes(k) && ok(x)) ? (Object.fromEntries(entries) as Partial<Record<K, V>>) : undefined;
}

/** A request as the web app or the room carries it, or undefined for anything that is not on the list. */
export function toSettingsAsk(raw: unknown): SettingsAsk | undefined {
	const o = dict(raw);
	if (o?.op === "get") return { op: "get" };
	if (o?.op !== "set") return undefined;
	switch (o.key) {
		case "model": {
			const { target, force, ...change } = dict(o.value) ?? {};
			const value = only(change, ["model", "thinking"], isWord);
			if (!value || !(MODEL_TARGETS as readonly unknown[]).includes(target) || (force !== undefined && force !== true)) return undefined;
			return { op: "set", key: "model", value: { target: target as ModelTarget, ...value, ...(force ? { force } : {}) } };
		}
		case "media": {
			const value = only(o.value, MEDIA_FIELDS, isWord);
			return value && { op: "set", key: "media", value };
		}
		case "notify": {
			const value = only(o.value, NOTICE_CLASSES, isOn);
			return value && { op: "set", key: "notify", value };
		}
		case "update": {
			const value = only(o.value, UPDATE_FIELDS, isOn);
			return value && { op: "set", key: "update", value };
		}
		default:
			return undefined;
	}
}

/** What the reader posts behind `<keyword> `. */
export const settingsAskText = (id: string, ask: SettingsAsk): string => `${SETTINGS_MARK} ${JSON.stringify({ id, ...ask })}`;
/** A line's text (behind the keyword or the reply prefix) is a settings request or answer: never a chat line, whatever tag stands before it. */
export const isSettingsText = (text: string): boolean => splitChatTag(text).text.trimStart().startsWith(SETTINGS_MARK);
const jsonBehindMark = (text: string): unknown => {
	const t = text.trim();
	if (!t.startsWith(SETTINGS_MARK)) return undefined;
	try {
		return JSON.parse(t.slice(SETTINGS_MARK.length));
	} catch {
		return undefined;
	}
};
/** The request in an owner's line: its id, and `ask` unless it asks for something that is not on the list (which is answered as refused). */
export function parseSettingsLine(text: string): { id: string; ask?: SettingsAsk } | undefined {
	const o = dict(jsonBehindMark(text));
	if (!o || !isId(o.id)) return undefined;
	const ask = toSettingsAsk(o);
	return { id: o.id, ...(ask ? { ask } : {}) };
}

type Named = { id: string; name: string };
/** One model the pickers offer: its selector, name, group header, the index of its levels in `levels`, and 1 when it is folded under 이전 모델. */
export type ModelRow = [id: string, name: string, group: string, levels: number, older: 0 | 1];
export type SettingsValues = {
	/** The dotz version that runs there. */
	version?: string;
	models: Record<ModelTarget, { model: string; thinking: string }>;
	choices: ModelRow[];
	levels: string[][];
	media: { config: Record<MediaField, string>; providers: Named[]; flowImageModels: Named[]; flowVideoModels: Named[]; gptImageModels: Named[] };
	notify: Record<NoticeClass, boolean>;
	update: Record<UpdateField, boolean>;
};
export type SettingsAnswer = SettingsValues & {
	v: 1;
	at: number;
	/** The request this answers. */
	re: string;
	/** Why the change this answers was not made. */
	error?: string;
	/** It was not made because it would write a context of this many tokens again: the same change with `force` makes it. */
	force?: number;
	/** Some models were left out to stay under MAX_SNAPSHOT_CHARS. */
	cut?: true;
};

const word = (v: unknown): string => (isWord(v) ? v : "");
const names = (v: unknown): Named[] => (Array.isArray(v) ? v : []).map(x => ({ id: word(dict(x)?.id), name: cleanText(dict(x)?.name, 60) })).filter(x => x.id && x.name).slice(0, 12);
const pick = <K extends string, V>(fields: readonly K[], f: (k: K) => V) => Object.fromEntries(fields.map(k => [k, f(k)])) as Record<K, V>;

/** Any input shaped like an answer, made safe: only the listed settings are copied, every shown string is cleaned, lists are cut. */
export function normalizeSettings(raw: unknown): SettingsAnswer | undefined {
	const o = dict(raw);
	if (!o || o.v !== 1 || typeof o.at !== "number" || !Number.isFinite(o.at) || !isId(o.re)) return undefined;
	const models = dict(o.models), media = dict(o.media), config = dict(media?.config), notify = dict(o.notify), update = dict(o.update);
	const levels = (Array.isArray(o.levels) ? o.levels : []).slice(0, 20).map(l => (Array.isArray(l) ? l.filter(isWord).slice(0, 10) : []));
	const choices = (Array.isArray(o.choices) ? o.choices : [])
		.filter((c): c is unknown[] => Array.isArray(c) && isWord(c[0]))
		.map((c): ModelRow => [c[0] as string, cleanText(c[1], 60) || (c[0] as string), cleanText(c[2], 40), typeof c[3] === "number" && levels[c[3]] ? c[3] : 0, c[4] === 1 ? 1 : 0])
		.slice(0, 80);
	const version = cleanText(o.version, 40), error = cleanText(o.error, 200);
	return {
		v: 1,
		at: o.at,
		re: o.re,
		...(error ? { error } : {}),
		...(typeof o.force === "number" && o.force > 0 ? { force: Math.floor(o.force) } : {}),
		...(version ? { version } : {}),
		models: pick(MODEL_TARGETS, k => ({ model: word(dict(models?.[k])?.model), thinking: word(dict(models?.[k])?.thinking) })),
		choices,
		levels,
		media: { config: pick(MEDIA_FIELDS, k => word(config?.[k])), providers: names(media?.providers), flowImageModels: names(media?.flowImageModels), flowVideoModels: names(media?.flowVideoModels), gptImageModels: names(media?.gptImageModels) },
		notify: pick(NOTICE_CLASSES, k => notify?.[k] === true),
		update: pick(UPDATE_FIELDS, k => update?.[k] === true),
		...(o.cut === true ? { cut: true as const } : {}),
	};
}

/** The answer to post: cleaned, then models leave the pickers until it fits MAX_SNAPSHOT_CHARS (the folded older ones first, never one in use). */
export function encodeSettings(prefix: string, raw: unknown): string | undefined {
	const s = normalizeSettings(raw);
	if (!s) return undefined;
	const body = () => `${prefix} ${SETTINGS_MARK} ${JSON.stringify(s)}`;
	const used = new Set(MODEL_TARGETS.map(k => s.models[k].model));
	while (body().length > MAX_SNAPSHOT_CHARS) {
		let i = s.choices.findLastIndex(c => c[4] === 1 && !used.has(c[0]));
		if (i < 0) i = s.choices.findLastIndex(c => !used.has(c[0]));
		if (i < 0) return undefined;
		s.choices.splice(i, 1);
		s.cut = true;
	}
	return body();
}

/** The answer in a reply's text, checked and cleaned again; undefined when it is not one or does not parse. */
export const decodeSettings = (text: string): SettingsAnswer | undefined => normalizeSettings(jsonBehindMark(text));
