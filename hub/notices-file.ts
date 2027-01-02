import { paths } from "./config.ts";
import { openAndLoadNotices } from "./notices-db.ts";
import type { Notice } from "./notices-types.ts";

/** The notices in `paths.notices` as read on start; empty when the file is missing. An unreadable file is set aside under a `.corrupt` name and
 * reported (readJsonOrQuarantine), so the next save cannot overwrite the open cards it held. An entry stored before the claim word was
 * dropped reads the same as a new one (clean), and so does an older report (restored). */
export const readStoredNotices = (noticesJsonPath = paths.notices): Notice[] => openAndLoadNotices(noticesJsonPath);

export const loadNotices = (): Notice[] => readStoredNotices(paths.notices);
