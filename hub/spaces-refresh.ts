import { join } from "node:path";
import { writeAtomic } from "./atomic.ts";
import {
	getSpace,
	invalidateSpaceIndex,
	SPACES_DIR,
	watchSpacesFor,
	type SpaceMeta,
	type SpaceState,
	type SpaceSummary,
} from "./spaces.ts";

const SSE_STATE_MAX_BYTES = 16 * 1024;

export function matchingSpacesForWatch(dataDir: string, watchName: string): SpaceSummary[] {
	return watchSpacesFor(dataDir, watchName);
}

export function markSpaceRefreshed(dataDir: string, id: string, at = new Date().toISOString()): SpaceMeta | undefined {
	const space = getSpace(dataDir, id);
	if (!space) return undefined;
	const nextMeta: SpaceMeta = {
		...space.meta,
		updatedAt: at,
		refresh: {
			...(space.meta.refresh ?? {}),
			lastAt: at,
		},
	};
	writeAtomic(join(dataDir, SPACES_DIR, id, "space.json"), JSON.stringify(nextMeta, null, 2));
	invalidateSpaceIndex(dataDir);
	return nextMeta;
}

export function broadcastSpaceChanged(
	broadcast: (ev: unknown) => void,
	id: string,
	op: "created" | "updated" | "deleted" | "rollback" | "refreshed",
): void {
	broadcast({ kind: "space_changed", id, op, ts: new Date().toISOString() });
}

export function broadcastSpaceState(broadcast: (ev: unknown) => void, id: string, state: SpaceState): void {
	const ts = new Date().toISOString();
	let bytes = 0;
	try {
		bytes = Buffer.byteLength(JSON.stringify(state), "utf8");
	} catch (err) {
		void err;
		bytes = SSE_STATE_MAX_BYTES + 1;
	}
	if (bytes <= SSE_STATE_MAX_BYTES) {
		broadcast({ kind: "space_state", id, state, rev: state.rev, ts });
		return;
	}
	broadcast({
		kind: "space_state_rev",
		id,
		rev: state.rev,
		updatedAt: state.updatedAt,
		updatedBy: state.updatedBy,
		bytes,
		ts,
	});
}

export function notifySpacesForWatch(
	dataDir: string,
	watchName: string,
	broadcast: (ev: unknown) => void,
	at = new Date().toISOString(),
): string[] {
	const matched = matchingSpacesForWatch(dataDir, watchName);
	if (!matched.length) return [];
	const refreshed: string[] = [];
	for (const space of matched) {
		if (markSpaceRefreshed(dataDir, space.id, at)) {
			broadcastSpaceChanged(broadcast, space.id, "refreshed");
			refreshed.push(space.id);
		}
	}
	return refreshed;
}
