// The lane's identity-and-rules text, built once here: sent with the launch prompt and with a fresh session (rotation, handover), and
// written to the lane's dir at every spawn, where the extension in the lane's process re-reads it after a compaction
// (extension/index.ts laneSession). The extension cannot build it (it needs the gateway's config, catalog and limits), so the gateway hands it over.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, log, paths, writeAtomic } from "./config.ts";
import { featurePrompt } from "./featuredirs.ts";
import { lang, modeFile, msg, withReplyLine } from "./i18n.ts";
import { languageName } from "./language.ts";
import { identityText } from "./recall-contract.ts";
import { boundaryEntries, sessionRules, splitOwnerTiers } from "./recall-parts.ts";
import { loadProjectInfo } from "./projectinfo.ts";
import { dir, type Lane, laneWorkerModel } from "./lanestate.ts";
import { laneLimits } from "./lanelimits.ts";
import { renderLaneLessons } from "./lessons.ts";
import { isDotzClone } from "./commit-identity.ts";
import { HARNESS_NAMES, runningModelFor, runtimeForLane, runtimeForWorker } from "./runtime/index.ts";
import { worktreeNote } from "./lanetree.ts";

const LANE_CONTEXT_CAP = 700;
export const DOTZ_ENGINEERING_NOTE = [
	"dotz engineering (docs/engineering-standards.md):",
	"- Root cause over crutches: caches/timeouts/limits/caps are temporary; if needed, note root cause & removal trigger and delete once fixed.",
	"- Hot paths/scale: compute hardware limits first (bandwidth, CPU, cores, 16.6ms/8.3ms frames); keep only measured gains (memory, tokens, speed vs OmO).",
	"- Low-impact bugs: keep fixes simple.",
].join("\n");

function fitJoined(items: readonly string[], max: number): string {
	const out: string[] = [];
	let used = 0;
	for (const raw of items) {
		const s = raw.replace(/\s+/g, " ").trim();
		if (!s) continue;
		const add = s.length + (out.length ? 2 : 0);
		if (used + add > max) break;
		out.push(s);
		used += add;
	}
	return out.join("; ");
}

function projectOwnerContext(lane: Lane): string {
	const projectKey = lane.home?.startsWith("ch:") ? lane.home : lane.from?.startsWith("ch:") ? lane.from : undefined;
	if (!projectKey) return "";
	const blocks: string[] = [];
	let remaining = LANE_CONTEXT_CAP;
	const push = (line: string) => {
		if (!line) return;
		const cost = line.length + (blocks.length ? 1 : 0);
		if (cost <= remaining) {
			blocks.push(line);
			remaining -= cost;
		}
	};
	const info = loadProjectInfo()[projectKey];
	if (info) {
		const prefs = fitJoined(info.prefs.map(x => x.text).toReversed(), Math.min(260, Math.max(0, remaining - 22)));
		if (prefs) push(`Project preferences: ${prefs}`);
		const decided = fitJoined(info.decided.map(x => x.text).toReversed(), Math.min(240, Math.max(0, remaining - 20)));
		if (decided) push(`Project decisions: ${decided}`);
	}
	if (remaining > 40 && existsSync(paths.owner)) {
		const core = splitOwnerTiers(readFileSync(paths.owner, "utf8")).core;
		const invariants = fitJoined(core, Math.max(0, remaining - 20));
		if (invariants) push(`Owner invariants: ${invariants}`);
	}
	return blocks.join("\n").slice(0, LANE_CONTEXT_CAP);
}

export function footer(lane: Lane): string {
	const features = featurePrompt(DATA_DIR, "lanes", log);
	const rules = existsSync(paths.rules) ? sessionRules(readFileSync(paths.rules, "utf8")).slice(0, 12000) : "";
	const boundaries = existsSync(paths.boundaries) ? boundaryEntries(readFileSync(paths.boundaries, "utf8")) : "";
	const projectCtx = projectOwnerContext(lane);
	const repoDir = lane.worktree?.repo ?? lane.cwd;
	const scopedLessons = renderLaneLessons(DATA_DIR, repoDir);
	const dotzRules = repoDir && existsSync(repoDir) && isDotzClone(repoDir) ? DOTZ_ENGINEERING_NOTE : "";
	const rt = runtimeForLane(lane).id;
	const wRt = runtimeForWorker(lane).id;
	const rawWorker = laneWorkerModel(lane);
	const workerModel = rt === "agy" && wRt === "agy" && !/^(agy|google)\//.test(rawWorker) ? runningModelFor(rt, lane.model) : runningModelFor(wRt, rawWorker);
	return withReplyLine(msg().footer({ lane: lane.name, language: languageName(lang()), mode: modeFile(), workerModel, slots: lane.workerSlots ?? laneLimits(lane).workers, worktree: worktreeNote(lane.worktree), identity: identityText(DATA_DIR).trim(), rules, harness: HARNESS_NAMES[rt], agy: rt === "agy" })) + (projectCtx ? `\n\n${projectCtx}` : "") + (scopedLessons ? `\n\n${scopedLessons}` : "") + (dotzRules ? `\n\n${dotzRules}` : "") + (boundaries ? `\n\n${boundaries}` : "") + (features ? `\n\n${features}` : "");
}

/** Writes the footer into the lane's dir and returns the path (the extension gets it as DOTZ_LANE_CONTRACT). */
export function writeContract(lane: Lane): string {
	mkdirSync(dir(lane.name), { recursive: true });
	const file = join(dir(lane.name), "contract.md");
	writeAtomic(file, `${footer(lane).trim()}\n`);
	return file;
}
