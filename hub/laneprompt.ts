import { type Lane, dir, persist, setStatus } from "./lanestate.ts";
import { settleRevert } from "./lanefailover.ts";
import { msg, lang } from "./i18n.ts";
import { languageName } from "./language.ts";
import { log } from "./config.ts";
import { handoffNote } from "./outlang.ts";
import { footer } from "./lanefooter.ts";
import { askerLines, askerNotes } from "./asker-notes.ts";
import { recover } from "./lanerun.ts";
import type { AgentProcess } from "./runtime/types.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const WATCHDOG_MS = 120_000;

function readBriefFallback(lane: Lane): string | undefined {
	const file = join(dir(lane.name), "brief.md");
	if (!existsSync(file)) return undefined;
	try {
		const brief = readFileSync(file, "utf8").trim();
		return brief ? brief + footer(lane) : undefined;
	} catch {
		// unreadable brief.md falls back to default revive text
		return undefined;
	}
}

function armWatchdog(lane: Lane, target: AgentProcess | undefined): void {
	clearTimeout(lane.watchdog);
	lane.watchdog = undefined;
	if (!target) return;
	lane.watchdog = setTimeout(() => {
		lane.watchdog = undefined;
		if (lane.proc !== target || lane.startingOn !== target) return;
		log(`lane ${lane.name} did not start a turn after a prompt; restarting it`);
		const reviveText = !lane.sessionFile ? (lane.prompted || readBriefFallback(lane)) : undefined;
		recover(lane, "프롬프트 뒤 턴이 시작되지 않았어요", true, false, reviveText);
	}, WATCHDOG_MS);
}

/** An extension command the owner approves in chat (the omp budget gate's /budget-ok): the process runs it itself and starts no turn. */
export const isCommand = (text: string): boolean => /^\/[a-z][\w-]*$/i.test(text.trim());

// why(protocol): omp hands a prompt that names a registered extension command to it before any turn starts, and a steer is no command (omp@18.22.0 docs/rpc.md "prompt payload")
function command(lane: Lane, text: string): void {
	lane.proc?.send(text, "prompt");
	if (lane.status === "starting" && lane.startingOn !== lane.proc) setStatus(lane, "idle");
}

// A paused lane (rate limit) keeps owner messages on disk instead of starting turns that fail at once; they go in with
// the resume note.
export function prompt(lane: Lane, text: string): void {
	if (isCommand(text)) return command(lane, text);
	lane.silent = undefined;
	// OmO refuses a prompt while a requested compaction runs, so a message sent then was lost (2026-10-21, the same hole
	// as the orchestrator's): it is held and goes in when the compaction ends (or with the resume note if it failed).
	if (lane.status === "rate-limited" || (lane.status !== "working" && lane.ctx.compaction.state === "compacting")) {
		(lane.held ??= []).push(text);
		persist(lane);
		return;
	}
	settleRevert(lane, false);
	// Every lane turn ends with the reply-language line too: lane progress notes drifted into English ("Now a throwaway
	// smoke script against a temp DOTZ_DIR.") because the language sat only in the launch footer. It names every kind of lane text
	// (report, progress note, todo item, tool intent): "answer the owner in Korean" read as covering replies only.
	const told = askerLines(askerNotes(to => to === `lane:${lane.name}`));
	const nudge = (lane.retainNext ? `\n${msg().retainNudge}` : "") + (lane.workerNext ? `\n${lane.workerNext}` : "") + (told ? `\n${told}` : "") + (/^\[owner via /.test(text) ? `\n${msg().ownerAnswerNudge}` : "");
	// A compaction finished and the extension's re-read of the footer (identity, rules) is not in this process: this prompt carries it once.
	const contract = lane.contractDue && !lane.contractQueued ? `\n${footer(lane).trim()}` : "";
	if (lane.contractDue && !lane.contractQueued) {
		lane.contractDue = undefined;
		persist(lane);
	}
	lane.retainNext = lane.workerNext = undefined;
	// Kept until a turn of the process it went to starts (laneevents.ts): a process that dies before that has not read it.
	const pending = lane.proc && lane.handoverTo !== lane.proc ? (lane.fresh ? lane.fresh.handover : lane.handoverNext) : undefined;
	const handover = pending ? `${pending}\n\n` : "";
	if (pending) lane.handoverTo = lane.proc;
	// The owner's next message while the turn is still starting joins its first model call: a queued steer is drained at the start of
	// the agent loop (orchestrator.ts), a second "prompt" would ask for a second turn.
	const joins = lane.status === "working" || (lane.startingOn === lane.proc && lane.proc !== undefined && /^\[owner via /.test(text));
	lane.proc?.send(`${handover}${text}${nudge}${contract}\n${msg().laneLanguage(languageName(lang()))}${handoffNote(`lane:${lane.name}`)}`, joins ? "steer" : "prompt");
	if (joins) return;
	lane.prompted = text;
	lane.startingOn = lane.proc;
	clearTimeout(lane.watchdog);
	lane.watchdog = undefined;
	const target = lane.proc;
	if (lane.bootstrapping && target) {
		lane.onBootstrapFlush = () => {
			if (lane.proc === target && lane.startingOn === target) armWatchdog(lane, target);
		};
	} else {
		lane.onBootstrapFlush = undefined;
		armWatchdog(lane, target);
	}
}
