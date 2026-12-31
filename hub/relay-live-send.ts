import { readFileSync } from "node:fs";
import { writeAtomic } from "./config.ts";
import { msg } from "./i18n.ts";
import { type Act, deltaOf, encodeLive, type Live, type LiveCard, type LivePlan, type LiveRun } from "./relay-live.ts";
import { encodeNotices, type RelayNotices } from "./relay-notices.ts";
import { encodeReply, type ReplyBody } from "./relay-reply.ts";
import { type Snapshot, snapshotChanged } from "./relay-snapshot.ts";

// The sending side of hub/relay-live.ts, used by the status sender (hub/relay-snapshot-send.ts) while a reader that knows the live line has a screen of this
// computer open. Every line is a message in the owner's room, so they are counted: a turn that starts or ends and a question go out at once, everything
// else at most once a minute, and all of them share one allowance (BURST at once, then one each REFILL_MS; a message of the owner adds the two lines of the turn
// it starts, and the answer to something he did is not counted: he paces those). What had to wait goes out in the next line, whole.

export const BURST = 6;
export const REFILL_MS = 90_000;
/** What nobody waits for (a project's row, a plan, a notice) goes out this long after the last line at the earliest. */
export const REST_GAP_MS = 60_000;
/** A reader who looks again hears that nothing changed when the last line is older than this, so a computer that went away is told from a quiet one. */
export const BEAT_MS = 9 * 60_000;
/** How long an answered request is named in the lines, so a line that got lost does not leave it open. */
const DONE_MS = 10 * 60_000;
const ACTS_KEPT = 200;

export type LiveNow = { runs: LiveRun[]; cards: LiveCard[]; plans: LivePlan[] };
type Saved = { acts: string[]; reader?: true };
export type ActStore = { load(): Saved; save(v: Saved): void };
/** The requests already taken and whether the reader knows the live line, in one small file: a restart neither takes a request twice nor forgets the reader. */
export function actFileStore(file: string): ActStore {
	return {
		load() {
			try {
				const v = JSON.parse(readFileSync(file, "utf8")) as { acts?: unknown; reader?: unknown };
				return { acts: (Array.isArray(v.acts) ? v.acts : []).filter((x): x is string => typeof x === "string"), ...(v.reader === true ? { reader: true as const } : {}) };
			} catch {
				return { acts: [] };   // no file yet, or one that cannot be read: nothing was taken
			}
		},
		save: v => writeAtomic(file, `${JSON.stringify(v)}\n`, 0o600),
	};
}

/** An allowance of lines: `take` spends one when there is one, `force` goes out even without one (what the owner himself asked for), so nothing else ever waits longer than one REFILL_MS. */
export function createAllowance(now: () => number) {
	let left = BURST, at = now();
	return {
		add(lines: number): void {
			left = Math.min(BURST, left + lines);
		},
		take(force = false): boolean {
			const t = now();
			left = Math.min(BURST, left + (t - at) / REFILL_MS);
			at = t;
			if (left < 1 && !force) return false;
			left = Math.max(0, left - 1);
			return true;
		},
	};
}

export type LiveSenderDeps = { live?: () => LiveNow | Promise<LiveNow>; notices?: () => Omit<RelayNotices, "v" | "at"> | Promise<Omit<RelayNotices, "v" | "at">>; act?: (act: Act) => Promise<ReplyBody | void>; /** Without it the taken requests are only remembered while this runs. */ acts?: ActStore; now: () => number; log: (m: string) => void };
export function createLiveSender(deps: LiveSenderDeps) {
	const saved = deps.acts?.load() ?? { acts: [] };
	const keep = (): boolean => {
		try {
			deps.acts?.save(saved);
			return true;
		} catch (e) {
			deps.log(`jandi: the requests already taken could not be written down (${(e as Error)?.message || "error"})`);
			return false;
		}
	};
	const allowance = createAllowance(deps.now);
	const done: Array<{ re: string; error?: string; at: number }> = [];
	let sent: { at: number; urgent: string; plans: string; snap?: Snapshot } = { at: 0, urgent: "", plans: "" };
	let looked = false;
	let told: { at: number; sig: string } | undefined;   // the notices as the reader was last sent them
	let last: "live" | "notices" = "notices";   // the kind of the last line: when both are due and only one may go, they take turns

	// What the owner waits for: a turn that starts, ends or is held, a question, how his request ended. What a turn is doing moves with every step and does not count.
	const urgentOf = (n: LiveNow) => JSON.stringify([n.runs.map(r => [r.c, r.kind, r.reason, r.since]), n.cards.map(c => [c.id, c.title, c.options.map(o => o.label)]), done.map(d => d.re)]);

	return {
		/** The reader knows the live line (it said so), so its screens are fed by it. */
		reader: (): boolean => saved.reader === true,
		looks(lacksNotices = false): void {
			looked = true;
			if (lacksNotices) told = undefined;
			if (saved.reader) return;
			saved.reader = true;
			keep();
		},
		allowance,

		/** One request of the owner, once: its id is kept before it is done, so a line read twice, or read again after a restart, does nothing. The lines that
		 *  answer it when it asked for something to see, none when the live line says how it ended; undefined when it was taken before. */
		async take(prefix: string, id: string, act: Act | undefined): Promise<string[] | undefined> {
			if (saved.acts.includes(id)) return undefined;
			saved.acts = [...saved.acts, id].slice(-ACTS_KEPT);
			if (!keep()) return undefined;   // done now, it could be done again after a restart
			let error: string | undefined, body: ReplyBody | void = undefined;
			try {
				if (!act || !deps.act) throw new Error(msg().relay.act_refused);
				body = await deps.act(act);
			} catch (e) {
				error = (e as Error)?.message || msg().relay.act_refused;
			}
			if (act?.action === "monitor" || act?.action === "command") return encodeReply(prefix, { v: 1, at: deps.now(), re: id, ...body, ...(error ? { error } : {}) });
			done.push({ re: id, ...(error ? { error } : {}), at: deps.now() });
			return [];
		},

		/** The notices when the reader has none, or they changed and the last ones are a minute old. `first`: asked before the live line, whose turn it is not. */
		async notices(prefix: string, first: boolean): Promise<{ text: string; sent: () => void } | undefined> {
			if (first && last === "notices") return undefined;
			const now = deps.now(), n = await deps.notices?.(), sig = JSON.stringify(n);
			if (!n || (told && (told.sig === sig || now - told.at < REST_GAP_MS)) || (told && !allowance.take())) return undefined;
			return { text: encodeNotices(prefix, { v: 1, at: now, ...n }), sent: () => void ((told = { at: now, sig }), (last = "notices")) };
		},

		/** The line due now, or undefined: `base` is what the reader holds, `snap` what this computer looks like. `full` when the change is too big for one
		 *  line, so the caller sends a new status line first. */
		async next(prefix: string, base: Snapshot, snap: Snapshot, forced: boolean): Promise<{ text: string; sent: () => void } | "full" | undefined> {
			const now = deps.now(), state = (await deps.live?.()) ?? { runs: [], cards: [], plans: [] };
			for (let i = done.length; i--; ) if (now - done[i]!.at > DONE_MS) done.splice(i, 1);
			const urgent = urgentOf(state), plans = JSON.stringify(state.plans), since = now - sent.at;
			const moved = plans !== sent.plans || snapshotChanged(sent.snap ?? base, snap);
			if (!forced && urgent === sent.urgent && !(moved && since >= REST_GAP_MS) && !(looked && since >= BEAT_MS)) return undefined;
			const d = deltaOf(base, snap);
			const line: Live = { v: 1, at: now, base: base.at, ...(d ? { d } : {}), ...state, done: done.slice(-8).map(({ re, error }) => ({ re, ...(error ? { error } : {}) })) };
			const text = encodeLive(prefix, line);
			if (!text) return d ? "full" : undefined;
			if (!forced && !allowance.take()) return undefined;
			return {
				text,
				sent: () => {
					sent = { at: now, urgent, plans, snap };
					looked = false;
					last = "live";
				},
			};
		},
	};
}
