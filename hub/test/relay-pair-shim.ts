// Preloaded into each gateway of hub/test/relay-pair.ts: JANDI's address leads to the fake room, any other host off this computer is refused, and timers of
// one second to three minutes run RELAY_PAIR_SPEED times faster, so a poll or a tick comes within a test's time (a longer one is upkeep, like the search
// index that would download its models here). The clock is untouched.
const JANDI = process.env.RELAY_PAIR_JANDI!, SPEED = Number(process.env.RELAY_PAIR_SPEED) || 1;

const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
	(input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
		if (url.hostname === "i1.jandi.com") return realFetch(JANDI + url.href.slice(url.origin.length + 1), init);
		if (url.protocol.startsWith("http") && !["127.0.0.1", "localhost"].includes(url.hostname)) return Promise.reject(new TypeError(`no network in this test: ${url.hostname}`));
		return realFetch(input as string, init);
	},
	{ preconnect: realFetch.preconnect },
) as typeof fetch;

const faster = (ms: unknown) => (typeof ms === "number" && ms >= 1000 && ms <= 180_000 ? ms / SPEED : ms);
const realTimeout = globalThis.setTimeout, realInterval = globalThis.setInterval;
globalThis.setTimeout = Object.assign((f: () => void, ms?: number, ...a: unknown[]) => realTimeout(f, faster(ms) as number, ...(a as [])), realTimeout) as typeof setTimeout;
globalThis.setInterval = ((f: () => void, ms?: number, ...a: unknown[]) => realInterval(f, faster(ms) as number, ...(a as []))) as typeof setInterval;

// A test killed before it could stop its gateways leaves none behind.
const parent = process.ppid;
realInterval(() => process.ppid === parent || process.exit(0), 1000).unref();
