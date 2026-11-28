import { paths, readJsonOrQuarantine } from "./config.ts";
import { dropClaim } from "./tone.ts";
import { restored } from "./notices-schedule.ts";
import type { Notice } from "./notices-types.ts";

/** The notices in `paths.notices` as read on start; empty when the file is missing. An unreadable file is set aside under a `.corrupt` name and
 * reported (readJsonOrQuarantine), so the next save cannot overwrite the open cards it held. An entry stored before the claim word was
 * dropped reads the same as a new one (clean), and so does an older report (restored). */
export const loadNotices = (): Notice[] => {
	const parsed = readJsonOrQuarantine<unknown>(paths.notices, () => [], { keepGood: false });
	return Array.isArray(parsed) ? parsed.filter((n): n is Notice => typeof n?.id === "string" && typeof n.text === "string").map(n => ({ ...n, text: restored({ ...n, text: dropClaim(n.text) }) })) : [];
};
