import { linkSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

// Zero-side-effect atomic file write helpers shared across hub, extension and features.
// Kept out of hub/config.ts so child entries and extensions never trigger data-dir or token creation on import.
let tmpSeq = 0;

/** Overwrites a file all-or-nothing via a sibling temp file + atomic rename. */
export function writeAtomic(file: string, text: string | Uint8Array, mode?: number): void {
	const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
	writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
	renameSync(tmp, file);
}

/**
 * Creates a file atomically only if it does not yet exist (crash-safe equivalent of flag "wx").
 * Writes to a sibling temp file first, then hard-links into place; returns false on EEXIST.
 */
export function writeAtomicExclusive(file: string, text: string | Uint8Array, mode?: number): boolean {
	const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
	writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
	try {
		linkSync(tmp, file);
		return true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return false;
		throw err;
	} finally {
		try {
			unlinkSync(tmp);
		} catch { /* temp cleanup after link or error */ }
	}
}
