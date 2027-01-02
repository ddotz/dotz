import { restartStaleLanes } from "./laneops.ts";
import { lanes, hooks } from "./lanestate.ts";
import { settleChain, settleRevert } from "./lanefailover.ts";
import { trackTimer } from "./shutdown.ts";

export { lanes, setOwnerNoteHandlers, ownerNotes, setReportHandler, setProgressHandler, setNoticeHandler, setIdleHandler, setVerifiedHandler, setOpenCardCheck, laneWorkerModel, isTempLane, laneRunning, laneLive, parseRelayMode } from "./lanestate.ts";
export type { LaneStatus, Lane, OwnerNoteHandlers, RelayMode } from "./lanestate.ts";
export { LANE_MIN_HOURS, laneJustification, checkBrief, isExpensive, DEFAULT_EST, BUDGET_MARGIN, BUDGET_WINDOW_HOURS, estimateOf, budgetVerdict, budgetLine, titleProblem } from "./lanegates.ts";
export type { BudgetOutcome } from "./lanegates.ts";
export { approvesBudget } from "./lanereport.ts";
export { RECOVERY_MAX, RECOVERY_WINDOW_MS, sessionRuntime, LaneRuntimeMismatch, runtimeMismatch } from "./lanerun.ts";
export { launch, startQueuedLanes, startLaneQueue, parkLane, laneClosed, sendToLane, verifyLane, claimPrefix, stopLane, abortLane, resumeByName, restartLane, setLaneModel, setLaneMode, setLaneWorkerModel, compactLane, refreshLaneStats, rotateLane, handoverLane, restoreLanes, laneBusy, laneWatching, laneWorkers, laneJobs, shutdownLanes, applyChainChange } from "./laneops.ts";
export type { LaneDelivery } from "./laneops.ts";
export { laneSlotsNow, workerSlotsNow, laneCapacity } from "./lanelimits.ts";
export { liveLanes, laneModels, laneSummary, laneList, turnHeader } from "./laneviews.ts";

const PROGRESS_EVERY_MS = Number(process.env.DOTZ_PROGRESS_MS ?? 5 * 60_000);

const progressTimer = setInterval(() => {
	restartStaleLanes();
	for (const lane of lanes.values()) {
		settleChain(lane);
		settleRevert(lane, true);
		if (lane.status !== "working" || !lane.lastText || lane.lastText === lane.progressText) continue;
		if (Date.now() - (lane.progressAt ?? Date.now()) < PROGRESS_EVERY_MS) continue;
		lane.progressAt = Date.now();
		lane.progressText = lane.lastText;
		hooks.progress(lane, lane.lastText);
	}
}, 60_000);
progressTimer.unref?.();
trackTimer("lanes:progress", progressTimer);

