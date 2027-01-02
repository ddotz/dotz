// Small helpers shared by the HTTP route modules. Split out of main.ts.


// Ends the TCP connection of a stream request. Bun has no close call per request, and the socket of a client that stopped reading stays open
// after its stream errors or ends (measured); server.timeout(req, 1) is the one call that closes it. hub/main.ts registers it per stream request.
const hangUps = new WeakMap<AbortSignal, () => void>();
export const onHangUp = (signal: AbortSignal, end: () => void): void => void hangUps.set(signal, end);
export const hangUp = (signal: AbortSignal | undefined): void => signal && hangUps.get(signal)?.();

export const json = (data: unknown, status = 200, headers?: HeadersInit) => Response.json(data, headers ? { status, headers } : { status });
// A browser request from another site (Origin host differs from Host); no Origin header means a non-browser client.
export const sameOrigin = (req: Request): boolean => {
	const origin = req.headers.get("origin");
	if (!origin) return true;
	try {
		return new URL(origin).host === req.headers.get("host");
	} catch {
		return false;
	}
};
export const sameUrlOrigin = (a: string, b: string): boolean => {
	try {
		return new URL(a).origin === new URL(b).origin;
	} catch {
		return false;
	}
};
/** A request body that is not JSON: the route answers 400 with this message (hub/routes.ts). */
export class BodyError extends Error {}
// An empty body (or one already read) is no fields; a body that is there but not JSON throws BodyError.
export const body = async (req: Request) => {
	const text = await req.text().catch(() => "");
	if (!text.trim()) return {};
	try {
		return (JSON.parse(text) ?? {}) as Record<string, any>;
	} catch {
		throw new BodyError("요청 내용을 읽지 못했어요. JSON 형식으로 보내 주세요");
	}
};
// Terminal sessions attached through POST /api/attach: one instance, read by /api/state and the harness graph.
export const terminals = new Map<string, { cwd?: string; at: string }>();

export function createStateCache<T>(ttlMs: number, maxEntries = 8) {
	let epoch = 0;
	const entries = new Map<string, { at: number; epoch: number; value: T }>();
	return {
		get(key: string, build: () => T, bypass = false): T {
			if (bypass || ttlMs <= 0) return build();
			const now = Date.now();
			const hit = entries.get(key);
			if (hit && hit.epoch === epoch && now - hit.at < ttlMs) return hit.value;
			const value = build();
			entries.delete(key);
			if (entries.size >= maxEntries) entries.delete(entries.keys().next().value!);
			entries.set(key, { at: now, epoch, value });
			return value;
		},
		invalidate(): void {
			epoch++;
			entries.clear();
		},
	};
}
