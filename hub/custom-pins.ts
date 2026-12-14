import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { log, TZ } from "./config.ts";
import { customDir, type CustomError, ID, isObj, msg, str } from "./custom-cards.ts";
import { addSchedule, listSchedules, patchSchedule, removeSchedule } from "./schedule.ts";

type PinProject = { name: string; path?: string; channel?: string; note?: string; computer?: string };
export type Routine = { id: string; name: string; prompt: string; target: string; schedule?: { every_minutes: number } | { at: string } };
export type Link = { name: string; url: string };
export type Pins = { projects: PinProject[]; hide_projects: string[]; routines: Routine[]; links: Link[] };

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const ROUTINE_TAG = /^\[routine:([a-z0-9-]+):([0-9a-f]{6})\] /;
const nonEmpty = (v: unknown, max: number) => str(v, 1, max);

function parseRoutine(v: unknown): Routine | string {
	if (!isObj(v)) return "루틴은 객체여야 해요";
	if (typeof v.id !== "string" || !ID.test(v.id)) return "id는 영문 소문자·숫자·하이픈 40자 이하여야 해요";
	const name = nonEmpty(v.name, 40);
	if (!name) return `루틴 ${v.id}: name은 1~40자여야 해요`;
	if (typeof v.prompt !== "string" || !v.prompt.trim() || v.prompt.length > 4000) return `루틴 ${v.id}: prompt는 1~4000자여야 해요`;
	const target = v.target === undefined ? "main" : v.target;
	if (typeof target !== "string" || !(target === "main" || /^lane:\S+$/.test(target))) return `루틴 ${v.id}: target은 main 또는 lane:<이름>이어야 해요`;
	const r: Routine = { id: v.id, name, prompt: v.prompt, target };
	if (v.schedule !== undefined) {
		const s = v.schedule;
		if (!isObj(s) || (s.every_minutes === undefined) === (s.at === undefined)) return `루틴 ${v.id}: schedule 에는 every_minutes나 at 중 하나만 써요`;
		if (s.at !== undefined) {
			if (typeof s.at !== "string" || !HHMM.test(s.at)) return `루틴 ${v.id}: at은 HH:MM이어야 해요`;
			r.schedule = { at: s.at };
		} else {
			if (typeof s.every_minutes !== "number" || !(s.every_minutes >= 5)) return `루틴 ${v.id}: every_minutes는 5 이상 숫자여야 해요`;
			r.schedule = { every_minutes: s.every_minutes };
		}
	}
	return r;
}

let syncedKey: string | undefined;
const pinsKey = (file: string) => {
	try {
		const st = statSync(file);
		return `${st.mtimeMs}:${st.size}`;
	} catch {
		return "none";
	}
};

function parsePins(): { pins: Pins; errors: CustomError[] } {
	const pins: Pins = { projects: [], hide_projects: [], routines: [], links: [] };
	const errors: CustomError[] = [];
	const bad = (error: string) => errors.push({ file: "pins.json", error });
	const file = join(customDir(), "pins.json");
	if (!existsSync(file)) return { pins, errors };
	let j: unknown;
	try {
		j = JSON.parse(readFileSync(file, "utf8"));
	} catch (e) {
		bad(`JSON을 읽을 수 없어요: ${msg(e)}`);
		return { pins, errors };
	}
	if (!isObj(j)) {
		bad("pins.json은 JSON 객체여야 해요");
		return { pins, errors };
	}
	const list = (k: string): unknown[] => {
		if (j[k] === undefined) return [];
		if (Array.isArray(j[k])) return j[k] as unknown[];
		bad(`${k}는 배열이어야 해요`);
		return [];
	};
	list("projects").forEach((p, i) => {
		const name = isObj(p) ? nonEmpty(p.name, 40) : undefined;
		if (!isObj(p) || !name) return bad(`projects[${i}]: name은 1~40자여야 해요`);
		const path = p.path === undefined ? undefined : nonEmpty(p.path, 300);
		if (p.path !== undefined && !path) return bad(`projects[${i}]: path는 글이어야 해요`);
		if (p.channel !== undefined && (typeof p.channel !== "string" || !/^\d+$/.test(p.channel))) return bad(`projects[${i}]: channel은 디스코드 채널 id 문자열이어야 해요`);
		if (p.note !== undefined && typeof p.note !== "string") return bad(`projects[${i}]: note는 글이어야 해요`);
		if (!path && p.channel === undefined) return bad(`projects[${i}]: path나 channel이 필요해요`);
		const computer = p.computer === undefined ? undefined : nonEmpty(p.computer, 40);
		if (p.computer !== undefined && !computer) return bad(`projects[${i}]: computer는 1~40자 글이어야 해요`);
		pins.projects.push({ name, ...(path ? { path } : {}), ...(p.channel !== undefined ? { channel: p.channel as string } : {}), ...(p.note ? { note: String(p.note) } : {}), ...(computer ? { computer } : {}) });
	});
	list("hide_projects").forEach((h, i) => (typeof h === "string" && h.trim() ? pins.hide_projects.push(h.trim()) : bad(`hide_projects[${i}]: 글이어야 해요`)));
	list("routines").forEach((r, i) => {
		const parsed = parseRoutine(r);
		if (typeof parsed === "string") return bad(`routines[${i}]: ${parsed}`);
		if (pins.routines.some(x => x.id === parsed.id)) return bad(`routines[${i}]: id ${parsed.id}가 겹쳐요`);
		pins.routines.push(parsed);
	});
	list("links").forEach((l, i) => {
		const name = isObj(l) ? nonEmpty(l.name, 40) : undefined;
		if (!isObj(l) || !name) return bad(`links[${i}]: name은 1~40자여야 해요`);
		if (typeof l.url !== "string" || !/^https?:\/\/\S+$/.test(l.url)) return bad(`links[${i}]: url은 http(s) 주소여야 해요`);
		pins.links.push({ name, url: l.url });
	});
	return { pins, errors };
}

export function readPins(opts: { sync?: boolean } = {}): { pins: Pins; errors: CustomError[] } {
	const key = pinsKey(join(customDir(), "pins.json"));
	const r = parsePins();
	if (opts.sync !== false && key !== syncedKey) {
		syncedKey = key;
		syncRoutines(r.pins.routines);
	}
	return r;
}

const hashOf = (r: Routine) => createHash("sha1").update(JSON.stringify(r)).digest("hex").slice(0, 6);

function tzOffsetMs(t: number): number {
	const p: Record<string, string> = {};
	for (const x of new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(t))) p[x.type] = x.value;
	return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000;
}

export function nextAt(hhmm: string, now = Date.now()): number {
	const [h, m] = hhmm.split(":").map(Number);
	const local = new Date(now + tzOffsetMs(now));
	for (let k = 0; k < 3; k++) {
		const wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + k, h, m);
		const utc = wall - tzOffsetMs(wall - tzOffsetMs(now));
		if (utc > now) return utc;
	}
	return now + 86_400_000;
}

function syncRoutines(routines: Routine[]): void {
	try {
		const wanted = new Map(routines.filter(r => r.schedule).map(r => [r.id, r]));
		const kept = new Set<string>();
		for (const s of listSchedules()) {
			if (!s.text.startsWith("[routine:")) continue;
			const m = ROUTINE_TAG.exec(s.text);
			const r = m ? wanted.get(m[1]) : undefined;
			if (m && r && m[2] === hashOf(r) && !kept.has(r.id)) {
				kept.add(r.id);
				if (!s.name) patchSchedule(s.id, { name: r.name.trim() || r.id, kind: "task" });
			} else removeSchedule(s.id);
		}
		for (const r of wanted.values()) {
			if (kept.has(r.id)) continue;
			const text = `[routine:${r.id}:${hashOf(r)}] ${r.name}\n${r.prompt}`, named = { name: r.name.trim() || r.id, kind: "task" };
			if ("at" in r.schedule!) addSchedule({ ...named, text, at: new Date(nextAt(r.schedule.at)).toISOString(), every_minutes: 1440 });
			else addSchedule({ ...named, text, at: new Date(Date.now() + r.schedule!.every_minutes * 60_000).toISOString(), every_minutes: r.schedule!.every_minutes });
		}
	} catch (e) {
		log(`custom: routine schedule sync failed: ${msg(e)}`);
	}
}

export function syncRoutineSchedules(): void {
	const key = pinsKey(join(customDir(), "pins.json"));
	syncedKey = key;
	syncRoutines(parsePins().pins.routines);
}
