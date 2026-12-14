export class TransientError extends Error {
	readonly retryAfterMs?: number;
	constructor(message = "temporary network or server failure", retryAfterMs?: number) {
		super(message);
		this.name = "TransientError";
		if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) this.retryAfterMs = retryAfterMs;
	}
}

export function zonedParts(d: Date, tz: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
	const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(d);
	const p = Object.fromEntries(parts.map(x => [x.type, Number(x.value)]));
	return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second };
}

const pad = (n: number) => String(n).padStart(2, "0");

export function zonedDay(d: Date, tz: string): string {
	const p = zonedParts(d, tz);
	return `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
}

export function zonedToDate(y: number, mo: number, d: number, h: number, mi: number, tz: string): Date {
	const wall = Date.UTC(y, mo - 1, d, h, mi);
	let guess = wall;
	for (let i = 0; i < 2; i++) {
		const p = zonedParts(new Date(guess), tz);
		guess += wall - Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
	}
	return new Date(guess);
}
