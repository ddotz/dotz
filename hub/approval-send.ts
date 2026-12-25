// The gateway sends an approved draft itself (owner 2026-10-31, from a user's log of 2026-10-31: 28 comment replies + mails, and after each
// 보내기 the next card came only after a whole model turn sent, re-checked and wrote it, 1-2 minutes per item). When the owner picks
// 1) 보내기 (or 답글만 / 메일만 보내기) on a card whose ref is a draft the gateway knows, the pick is recorded in the inbox as usual (the CLIs' own
// approval check, hub/draft-approval.ts draftVerdict, reads it there), no model turn starts, the queue shows the next card at once, and the
// send runs here in the background through the same CLI the bot would run (its gate and its claim, hub/draft-claim.ts, still guard every
// send). Sends to one place (a comment site, a mail account) go one at a time in the order approved; different places run side by side.
// A failure stops nothing else; it is reported once.
//
// Restarts (owner rule: a restart never sends twice, a failure is always seen): the queued and sending jobs are kept in one small file (`store`) on every
// state change. On boot a job still `queued` is queued again (the owner's pick is in the inbox and the CLI's gate checks it). A job that was `sending` is never run
// again by itself: `look` tells whether its draft is sent (then it is marked sent), its sender still runs (it is checked again later), or neither (it ends failed
// with a text that says the mail may have gone out; only the owner's 다시 보내기 sends it again). A comment nobody can say went up ends `unsure` (hub/comments/recover.ts).
//
// Cancel window: unless the window is 0 (web.send_undo_sec), an approved send waits that long as `undo` before it is queued. The job is kept (approved at, window) in the same
// file; `cancel` inside the window never runs the send, `revoke` writes the owner's cancel into the inbox (the CLIs' own gate then refuses the old 보내기) and the card is
// back to waiting for approval. A restart inside the window never sends by itself: the job comes back as `back` (told once, on the card) and waits for a new 보내기.
// A CLI run by hand cannot cut the window short either (qa-clean-7 N13), nor send while this gateway is down across its end (qa-clean-8 N14): `enqueue`
// hands its caller the window's end before anything is queued, his pick carries it (`until`), and the CLIs' gate (hub/draft-approval.ts draftVerdict)
// answers `waiting` for such a pick until `mark` seals `go`, which this sender does right before each run it starts, never by the clock alone.
//
// One go, one run (qa-clean-7 N13, qa-clean-8 N15): a run that ends failed or unsure seals `spent`, so no CLI can send on it again; each later run here
// (the owner's 다시 보내기, code's own retry) seals a new `go`; and the mail CLI keeps the `go` its run went under beside its claim, so a run killed
// mid-send leaves no `go` a takeover (`--retry`) can use again (features/reply-drafts/lib/flow.ts). The marks are sealed inbox lines, not state of this
// process, because the CLIs that must honour them run in other processes and read only the inbox.
//
// Refs the gateway does not know (a card the bot wrote by hand, a 직접 입력 pick) still go to the bot as before.
//
// How a send ended (the reply unification design, 1.5 and 1.11): `sent`, `failed` (surely not sent, with a reason code) or `unsure` (may have
// gone out). A CLI says it with one `DOTZ_SEND {...}` stdout line, printed right after the transport answered; without one, exit 0 is sent and any
// other exit may have gone out. The last stderr line is never shown: the owner reads the reason's plain text (hub/reply-reasons.ts). Every send
// that is not finished stays in the file, `failed` and `unsure` too, so a restart forgets none and a second approval of an unsure one sends
// nothing. Code retries a `failed` send by itself only as its reason's policy allows (section 2.4); it never sends an `unsure` one again:
// only the owner's `force` (다시 보내기 after 확인 필요) does.
//
// The one approval gate (owner rule 2026-11-16: what goes out is exactly the version he saw when he pressed 보내기): every job carries the
// `approvalHash` of the draft as his act read it, and immediately before any run (the first, code's own retry, his 다시 보내기, a force) the draft
// is read again; a different version ends `failed` with `changed`, nothing sent and no retry by code, and his pick is taken back (`revoke`), so no
// CLI run can send on it either. Only the deterministic `subject_re` repair (prepending 'Re:') recomputes the hash and auto-retries; any other repair that changes the version ends `changed`.
import { join } from "node:path";
import { approvalHash, draftActionOf } from "./draft-approval.ts";
import { isReasonCode, partialReason, policyOf, reasonOf, SLOW_RETRY } from "./reply-reasons.ts";
import type { Reason, ReasonCode, ReplyAdapter, SendOutcome } from "./reply-types.ts";
import { runLimited } from "./run-limited.ts";

export type SendKind = "comment" | "mail" | "kakao";
/** What the gateway knows of a ref: which CLI sends it, and the place it goes to (sends to one place stay in order). */
export type SendTarget = { kind: SendKind; lane: string };
export type SendAction = "send" | "send-main" | "send-main-as-is" | "send-mail" | "send-mail-as-is" | "send-as-is";
export type SendJob = { ref: string; conv: string; action: SendAction; title: string; retry?: true; force?: true; hash?: string; by?: "owner" | "auto"; wantFiles?: string[] };
/** What is known of a job that was sending when the gateway stopped. */
export type SendLook = { state: "sent" } | { state: "alive" } | { state: "failed" | "unsure"; text: string };
type Hold = { approvedAt: number; wait: number };
/** Code's own next attempt of a failed send: which one, of how many, and when. */
const PROVE_EVERY_MS = 10 * 60_000;
/** `slow`: the place blocked the reply (or one before it in its line) without posting it; the approval is kept and the reply waits its turn in the line, shown as approved, not as failed. */
export type AutoRetry = { attempt: number; max: number; nextAt: number; slow?: true };
/** `detail`: what the place itself answered to the last try (hub/reply-types.ts SendOutcome), kept with the job, never shown on a card */
type Ended = { reason?: Reason; safeToAuto?: boolean; auto?: AutoRetry; attempts?: number; detail?: string; cause?: "cancel" | "restart" };
type Kept = SendJob & { state: "queued" | "sending" | "undo" | "failed" | "unsure" } & Partial<Hold> & Ended;
type LaneJob = SendJob & { kind: SendKind; parked?: Kept };
/** `undo`: approved, inside the cancel window (`until`); `back`: not sent, the draft waits for approval again (cancelled, or the gateway restarted in the window).
 * `failed` is surely not sent, `unsure` may have gone out; both carry `reason`, and `text` is its plain Korean for today's readers. */
export type SendResult = { ref: string; conv: string; title: string; action?: SendAction; state: "undo" | "queued" | "sending" | "sent" | "failed" | "unsure" | "back"; text: string; at: number; until?: number } & Ended;
export const UNDONE = "보내기를 취소했어요. 보내려면 다시 보내기를 눌러 주세요";
export const RETURNED_ON_RESTART = "게이트웨이가 다시 시작돼서 보내지 않았어요. 보내려면 다시 보내기를 눌러 주세요";

const ROOT = join(import.meta.dir, "..");

/** The send action a picked label asks the gateway for, or undefined when the bot has to read it (고치기, 보내지 않기, 직접 입력). */
export function sendActionOf(label: string): SendAction | undefined {
	const a = draftActionOf(label);
	return a === "send" || a === "send-main" || a === "send-main-as-is" || a === "send-mail" || a === "send-mail-as-is" || a === "send-as-is" ? a : undefined;
}

/** The one fingerprint (hub/draft-approval.ts approvalHash), for the gateway's modules that read it with the queue. */
export { approvalHash };

/** The ref in a decision question's trailing "(<ref>)". */
export const refOfQuestion = (q: string): string | undefined => /\(([A-Za-z0-9][A-Za-z0-9_.:-]{1,63})\)\s*$/.exec(q)?.[1];

const NO_LEARN = "--no-learn";

/** The command that sends draft `ref` (a comment reply draft, a mail draft of features/reply-drafts), or undefined. It always carries `--no-learn`: what the owner's edit teaches is learned by this process once the send went out (SenderDeps.learn), never by the CLI. */
export function sendArgv(kind: SendKind, ref: string, action: SendAction, bun = process.execPath, retry = false): string[] | undefined {
	if (kind === "comment") return [bun, join(ROOT, "features/comments/bin/comments.ts"), "send", ref, ...(action === "send-main" ? ["--only", "reply"] : action === "send-main-as-is" ? ["--only", "reply", "--as-is"] : action === "send-mail" ? ["--only", "mail"] : action === "send-mail-as-is" ? ["--only", "mail", "--as-is"] : action === "send-as-is" ? ["--as-is"] : []), ...(retry ? ["--retry"] : []), NO_LEARN];
	return action === "send" || action === "send-as-is" ? [bun, join(ROOT, "features/reply-drafts/bin/draft.ts"), "send", ref, ...(retry ? ["--retry"] : []), NO_LEARN] : undefined;
}

export type SenderDeps = {
	/** An in-process sender for `job` (used before the CLI; a kind with no CLI, KakaoTalk, needs one). */
	runJob?: (job: SendJob & { kind: SendKind }) => ReturnType<NonNullable<ReplyAdapter["run"]>> | undefined;
	/** An approved send turned out sent: its run went out (or the reply of its card did, `partial`), a boot or a later check found it sent, the owner's 나갔어요 or a proof settled it. What the owner's edit of it teaches is learned here, after the sent state is stored; the job's ref and action say which draft and part, so a sent draft that no longer has a send target is learned too. A kind sent by its CLI (sendArgv, `--no-learn`) learns only through here. It may be called more than once for one draft (the draft's store mark lets one learner run); it must not throw or wait. */
	learn?: (job: SendJob) => void;
	/** An approved send ended sent, however that was found (its run, a boot's look, a proof, the owner's 나갔어요): the mail a reply draft answers is 답장함 from here (hub/reply-wire.ts), not only when its CLI sent it at once. */
	sent?: (job: SendJob) => void;
	/** The approvalHash of draft `ref` as its store holds it now (undefined: no store knows it). Absent: no approval gate (tests of the queue alone). */
	fingerprint?: (ref: string) => Promise<string | undefined>;
	wantedFiles?: (ref: string) => string[];
	hashWithWanted?: (ref: string, approvedHash: string, wantNames: readonly string[]) => Promise<string | undefined>;
	/** Code repair before an automatic retry whose policy asks for one (a background re-login). Absent: such a reason is never retried by code. */
	repair?: (job: SendJob, code: ReasonCode) => Promise<"fixed" | "needs_owner" | "failed">;
	/** Proof read back for an unsure send: it can say "sent", never "not sent". */
	prove?: (job: SendJob) => Promise<"sent" | "unknown">;
	/** Which store knows `ref` (undefined = the gateway cannot send it). */
	kind: (ref: string, action?: SendAction) => SendTarget | undefined;
	/** `timedOut`: the command was killed at its limit, so it may have sent before that (the job ends `unsure`, never `failed`). */
	run: (argv: string[]) => Promise<{ code: number; out: string; timedOut?: boolean }>;
	/** The state of one job changed (marks the card; a failure is reported once by the caller). */
	report: (r: SendResult) => void;
	log: (line: string) => void;
	now?: () => number;
	/** Where the queued and sending jobs are kept between runs (a JSON array); without it a restart forgets them. */
	store?: { load: () => unknown[]; save: (body: string) => void };
	/** Judges a job that was sending when the gateway stopped (default: unsure, it may have gone out). */
	look?: (j: SendJob) => SendLook;
	/** The cancel window in ms, read when a send is approved (0 or absent = off: the send starts at once). */
	undoMs?: () => number;
	/** Calls `fn` after `ms` (default: a timer that does not keep the process alive). */
	after?: (ms: number, fn: () => void) => void;
	/** A job is not going out (cancelled or restarted in the window, or refused `changed`): take back the owner's 보내기 so nothing can send it until he approves again. */
	revoke?: (j: SendJob, why: "cancel" | "restart" | "changed") => void;
	/** Seals a mark on the job's pick for the CLIs' gate: `go` right before each run, `spent` once a run ended failed or unsure. */
	mark?: (j: SendJob, mark: "spent" | "go") => void;
};

const timerAfter = (ms: number, fn: () => void): void => void (setTimeout(fn, ms) as { unref?: () => void }).unref?.();

export const MAY_HAVE_GONE_OUT = "게이트웨이가 멈추면서 보내던 중이었어요. 이미 나갔을 수 있으니 보낸 것을 확인한 뒤, 안 나갔을 때만 다시 보내기를 눌러 주세요";

// Killing a send in the middle is worse than waiting (it may have gone out already): this only catches a sender that hangs for good.
export const SEND_CLI_MS = 5 * 60_000;

const KEEP = 200;

export function createApprovalSender(deps: SenderDeps) {
	const now = deps.now ?? Date.now;
	// One queue per place; a place's runner exists while it has work.
	const lanes = new Map<string, { jobs: LaneJob[]; run: Promise<void> }>();
	const results = new Map<string, SendResult>();
	// The jobs that are queued or sending now: what the file keeps. `saved` is the file's body, so a change that leaves it as it is writes nothing.
	const kept = new Map<string, Kept>();
	let saved = "[]";
	const persist = () => {
		if (!deps.store) return;
		const body = JSON.stringify([...kept.values()]);
		if (body === saved) return;
		try {
			deps.store.save(body);
			saved = body;
		} catch (e) {
			deps.log(`approved sends: the job file was not written: ${(e as Error).message}`);
		}
	};
	// Jobs left sending by an earlier run whose sender may still be running: checked again by `recheck`.
	const orphans = new Map<string, SendJob>();
	const set = (j: SendJob, state: SendResult["state"], text = "", hold?: Hold, ended: Ended = {}, quiet = false) => {
		endMarks(deps, j, state, kept.get(j.ref)?.state);
		if (shouldKeep(state, ended)) kept.set(j.ref, toKept(j, state as Kept["state"], hold, ended));
		else kept.delete(j.ref);
		persist();
		const r: SendResult = { ref: j.ref, conv: j.conv, title: j.title, action: j.action, state, text, at: now(), ...(hold ? { until: hold.approvedAt + hold.wait } : {}), ...ended };
		results.delete(j.ref);
		results.set(j.ref, r);
		if (results.size > KEEP) for (const [ref] of results) if (!kept.has(ref)) { results.delete(ref); break; }
		if (!quiet) tell(deps, r);
	};
	const attempts = (ref: string): number => kept.get(ref)?.attempts ?? 0;

	/** Can the gateway send this pick itself? */
	const can = (ref: string, action: SendAction | undefined): boolean => {
		const t = action ? deps.kind(ref, action) : undefined;
		return !!t && (!!sendArgv(t.kind, ref, action!) || (!!deps.runJob && t.kind === "kakao"));
	};

	// Approved sends inside the cancel window, by draft ref.
	const pending = new Map<string, { j: SendJob; t: SendTarget; until: number }>();

	/** Queues one approved send (after the cancel window, unless `hold` is false or it is a 다시 보내기), first handing `approved` its start (the window's end, or now); false when the gateway cannot send it; a draft already in the window, queued, sending or sent sends nothing more. */
	function enqueue(j: SendJob, o: { hold?: false } = {}, approved?: (until: number) => void): boolean {
		if (!can(j.ref, j.action)) return false;
		const t = deps.kind(j.ref, j.action)!;
		// The file, not memory, says what is unfinished: an unsure send survives a restart and only the owner's force sends it again.
		const st = kept.get(j.ref)?.state ?? results.get(j.ref)?.state;
		if (st === "undo" || st === "queued" || st === "sending" || st === "sent" || (st === "unsure" && !j.force)) {
			deps.log(`approved send ${j.ref} in ${j.conv} is already ${st}; the second approval sends nothing`);
			return true;
		}
		autoAt.delete(j.ref);
		const wantFiles = j.wantFiles?.length ? j.wantFiles : deps.wantedFiles?.(j.ref);
		const job: SendJob = wantFiles?.length ? { ...j, wantFiles } : j;
		const wait = o.hold === false || job.retry || job.force ? 0 : Math.max(0, deps.undoMs?.() ?? 0);
		const approvedAt = now();
		approved?.(approvedAt + wait);
		if (wait > 0) {
			pending.set(job.ref, { j: job, t, until: approvedAt + wait });
			set(job, "undo", "", { approvedAt, wait });
			(deps.after ?? timerAfter)(wait, tick);
			return true;
		}
		start(job, t);
		return true;
	}

	/** The jobs whose window is over start now, in the order they were approved. */
	function tick(): void {
		for (const [ref, p] of [...pending]) {
			if (now() < p.until) continue;
			pending.delete(ref);
			start(p.j, p.t);
		}
	}

	/** A job in the window will not be sent: the owner's pick is taken back, then the card waits for approval again. */
	function back(j: SendJob, why: "cancel" | "restart"): void {
		takeBack(deps, j, why);
		set(j, "back", why === "cancel" ? UNDONE : RETURNED_ON_RESTART, undefined, { cause: why });
	}
	/** The gate refused `j` before it ran: nothing sent, no retry by code; a `changed` one also loses the pick it was approved with. */
	function refuse(j: SendJob, code: ReasonCode, tries: number | undefined): void {
		const reason = reasonOf(code);
		deps.log(`approved send ${j.ref} in ${j.conv}: not sent, ${code}`);
		if (code === "changed") takeBack(deps, j, "changed");
		set(j, "failed", reason.text, undefined, { reason, safeToAuto: false, attempts: tries });
	}

	function start(j: SendJob, t: SendTarget, ended: Ended = {}): void {
		set(j, "queued", "", undefined, { attempts: ended.attempts ?? attempts(j.ref) });
		enlane(j, t);
	}
	function enlane(j: SendJob, t: SendTarget): void {
		const job: LaneJob = { ...j, kind: t.kind };
		const lane = lanes.get(t.lane);
		if (lane) {
			lane.jobs.push(job);
			if ((restUntil.get(t.lane) ?? 0) > now()) park(job, t.lane);
			if (offSite(job)) wake.get(t.lane)?.();
			return;
		}
		const l = { jobs: [job], run: Promise.resolve() };
		lanes.set(t.lane, l);
		l.run = drain(t.lane, l.jobs);
	}

	const restUntil = new Map<string, number>();
	const RATE_REST_MS = policyOf("rate_limited").auto?.waits[0] ?? 60_000;
	const wake = new Map<string, () => void>();
	function park(w: LaneJob, key: string): void {
		if (w.kind !== "comment" || isMailOnly(w.action) || w.force || w.parked) return;
		const reason = reasonOf("rate_limited");
		set(w, "failed", reason.text, undefined, { reason, safeToAuto: true, auto: { attempt: kept.get(w.ref)?.auto?.attempt ?? 0, max: SLOW_RETRY.max, nextAt: restUntil.get(key) ?? now(), slow: true }, attempts: attempts(w.ref) });
		w.parked = kept.get(w.ref);
	}
	// The lane is dropped in the same tick its last job is taken, so a job queued later always starts a new runner.
	async function drainJobs(key: string, jobs: LaneJob[]): Promise<void> {
		let streak = 0;
		for (let j = jobs.shift(); j; j = jobs.shift() ?? (lanes.delete(key), undefined)) {
			const rest = (restUntil.get(key) ?? 0) - now();
			if (rest > 0 && !offSite(j)) {
				const free = jobs.findIndex(offSite);
				jobs.unshift(...(free < 0 ? [] : jobs.splice(free, 1)), j);
				if (free < 0) {
					for (const w of jobs) park(w, key);
					await new Promise<void>(go => (wake.set(key, go), (deps.after ?? timerAfter)(rest, go)));
				}
				continue;
			}
			if (j.parked && kept.get(j.ref) !== j.parked) continue;
			if (deps.fingerprint) {
				const checked = await checkBeforeRun(deps, j);
				j = checked.job;
				if (j.parked && kept.get(j.ref) !== j.parked) continue;
				if (checked.refusal) { refuse(j, checked.refusal, attempts(j.ref)); continue; }
			}
			const tries = attempts(j.ref) + 1;
			const auto = kept.get(j.ref)?.auto;
			set(j, "sending", "", undefined, { attempts: tries, ...(auto ? { auto } : {}) });
			gateMark(deps, j, "go");
			let o: SendOutcome | MailLeft;
			try {
				o = await runOne(deps, j);
			} catch (e) {
				// The sender itself broke: nobody can say the send did not leave.
				deps.log(`approved send ${j.ref} in ${j.conv} threw: ${(e as Error).stack ?? (e as Error).message}`);
				o = { sent: "maybe", code: "unknown" };
			}
			const done = Math.max(j.retry ? 0 : (auto?.attempt ?? 0), streak);
			const slow = blocked(j, o) ? { done, nextAt: now() + (SLOW_RETRY.waits[done] ?? RATE_REST_MS) } : undefined;
			ended(j, o, tries, slow);
			if (slow) {
				streak++;
				restUntil.set(key, slow.nextAt);
				const k = kept.get(j.ref);
				const { retry: _r, parked: _p, ...again } = j;
				if (k?.safeToAuto) jobs.push({ ...again, by: "auto", parked: k });
			} else {
				if (!offSite(j) && (o.sent === "yes" || o.sent === "partial")) streak = 0;
				if (o.sent === "no" && o.code === "rate_limited") restUntil.set(key, now() + RATE_REST_MS);
				else if (auto?.slow) restUntil.set(key, now() + RATE_REST_MS);
			}
			if (o.sent === "yes" || o.sent === "partial") learnFrom(deps, j);
		}
	}
	const drain = (key: string, jobs: LaneJob[]): Promise<void> =>
		drainJobs(key, jobs)
			.catch(e => deps.log(`approved sends in ${key}: the queue stopped: ${(e as Error).stack ?? (e as Error).message}`))
			.finally(() => lanes.get(key)?.jobs === jobs && lanes.delete(key));

	function ended(j: SendJob, o: SendOutcome | MailLeft, tries: number, slow?: SlowTurn): void {
		const e = endOf({ j, o, tries, prior: kept.get(j.ref)?.auto?.attempt ?? 0, canRepair: !!deps.repair, at: now(), slow });
		const nextJob = nextJobAfter(deps, j, o, e.ended.reason?.code);
		set(nextJob, e.state, e.text, undefined, e.ended);
		if (e.ended.auto && !slow) schedule(nextJob, e.ended.auto);
	}
	const autoAt = new Map<string, number>();
	const provedAt = new Map<string, number>();
	function schedule(j: SendJob, next: AutoRetry): void {
		autoAt.set(j.ref, next.nextAt);
		(deps.after ?? timerAfter)(Math.max(0, next.nextAt - now()), () => void retryNow(j, next));
	}
	async function retryNow(j: SendJob, next: AutoRetry): Promise<void> {
		const k = kept.get(j.ref);
		if (autoAt.get(j.ref) !== next.nextAt || k?.state !== "failed" || !k.reason) return;
		autoAt.delete(j.ref);
		const stillFailed = (): boolean => kept.get(j.ref) === k;
		const t = deps.kind(j.ref, j.action);
		if (!t) return set(j, "failed", k.reason.text, undefined, { reason: k.reason, safeToAuto: false, attempts: k.attempts });
		const rep = policyOf(k.reason.code).auto?.repair ? await repairFirst(deps, j, k.reason.code, stillFailed) : { ok: true as const };
		if (!rep.ok) {
			if (rep.stop === "stale") return;
			if (rep.stop === "unfixed") return set(j, "failed", k.reason.text, undefined, { reason: k.reason, safeToAuto: false, attempts: k.attempts });
			return refuse(j, rep.stop, k.attempts);
		}
		const { retry: _r, force: _f, ...rest } = j;
		const plain: SendJob = { ...rest, ...(rep.hash ? { hash: rep.hash } : {}), by: "auto" };
		set(plain, "queued", "", undefined, { attempts: k.attempts, auto: next });
		enlane(plain, t);
	}

	const look = (j: SendJob): SendLook => deps.look?.(j) ?? { state: "unsure", text: MAY_HAVE_GONE_OUT };
	function settleLeft(j: SendJob): void {
		const l = look(j);
		if (l.state === "alive") {
			orphans.set(j.ref, j);
			set(j, "sending", "", undefined, { attempts: attempts(j.ref) });
		} else {
			orphans.delete(j.ref);
			if (l.state === "sent") set(j, "sent"), learnFrom(deps, j);
			else {
				const reason: Reason = { code: l.state === "unsure" ? "interrupted" : "tool_before_send", text: l.text };
				set(j, l.state, l.text, undefined, { reason, attempts: attempts(j.ref), ...(l.state === "failed" ? { safeToAuto: false } : {}) });
			}
		}
	}
	let recovered = false;

	return {
		can,
		enqueue: (j: SendJob, approved?: (until: number) => void) => enqueue(j, {}, approved),
		/** Once, on boot: takes up the jobs the file kept (see the top of this file). */
		recover: (again = false) => {
			if ((recovered && !again) || !deps.store) return;
			recovered = true;
			const left = loadKept(deps.store, deps.log);
			if (!left) return;
			// All of them stay in the file until each is settled, so a stop in the middle of this loop loses none.
			for (const k of left) kept.set(k.ref, k);
			saved = JSON.stringify(left);
			persist();
			for (const { state, approvedAt: _a, wait: _w, reason, safeToAuto, auto, attempts: tries, detail, ...j } of left) {
				// A failed or unsure send is shown again as it was; a failed one's automatic attempt keeps its schedule.
				if ((state === "failed" || state === "unsure") && reason && isReasonCode(reason.code)) {
					set(j, state, reason.text, undefined, { reason, attempts: tries ?? 0, ...(detail ? { detail } : {}), ...(state === "failed" ? { safeToAuto: safeToAuto === true, ...(auto ? { auto } : {}) } : {}) }, true);
					if (state === "failed" && safeToAuto && auto) schedule(j, auto);
				} else if (state === "failed" || state === "unsure") kept.delete(j.ref);
				else if (state === "undo") back(j, "restart");
				else if (state === "sending") settleLeft(j);
				else if (look(j).state === "sent") set(j, "sent"), learnFrom(deps, j);
				else {
					// Queued again as a fresh job: its own kept row must not read as a second approval.
					kept.delete(j.ref);
					if (!enqueue(j, { hold: false })) {
						const reason = reasonOf("gone");
						set(j, "failed", reason.text, undefined, { reason, safeToAuto: false, attempts: tries ?? 0 });
					}
				}
			}
		},
		/** Checks again the jobs a boot found still running. */
		recheck: () => {
			tick();
			for (const j of [...orphans.values()]) settleLeft(j);
			// An unsure send proved by reading the channel back is sent; proof never says "not sent".
			if (deps.prove) for (const k of [...kept.values()].filter(x => x.state === "unsure" && now() - (provedAt.get(x.ref) ?? -Infinity) >= PROVE_EVERY_MS)) {
				provedAt.set(k.ref, now());
				const j: SendJob = { ref: k.ref, conv: k.conv, action: k.action, title: k.title };
				void deps.prove(j).then(
					p => void (p === "sent" && kept.get(k.ref)?.state === "unsure" && (set(j, "sent"), learnFrom(deps, j))),
					e => deps.log(`approved send ${k.ref}: read-back failed: ${(e as Error).message}`),
				);
			}
		},
		/** The owner's cancel: "cancelled" while the job is inside its window (the send function is never called), "late" once it started or went out, "none" for a draft this sender does not hold. */
		cancel: (ref: string): "cancelled" | "late" | "none" => {
			tick();
			const p = pending.get(ref);
			if (!p) {
				const st = results.get(ref)?.state;
				return st === "queued" || st === "sending" || st === "sent" ? "late" : "none";
			}
			pending.delete(ref);
			back(p.j, "cancel");
			return "cancelled";
		},
		/** An unsure job got its answer (proof read back, the owner's pick, its old sender finished). */
		settle: (j: SendJob, state: "sent" | "failed", text = "") => (state === "sent" ? (set(j, "sent"), learnFrom(deps, j)) : set(j, "failed", text, undefined, { reason: { code: "tool_before_send", text }, safeToAuto: false, attempts: attempts(j.ref) })),
		forget: (ref: string): boolean => {
			const st = kept.get(ref)?.state ?? results.get(ref)?.state;
			if (st !== "failed" && st !== "unsure") return false;
			autoAt.delete(ref);
			kept.delete(ref);
			results.delete(ref);
			persist();
			return true;
		},
		/** The latest state of each recent job (in `conv`, or everywhere), oldest first. */
		results: (conv?: string) => [...results.values()].filter(r => conv === undefined || r.conv === conv),
		/** Resolves when every queued send is done (tests, shutdown). */
		idle: async () => {
			while (lanes.size) await Promise.all([...lanes.values()].map(l => l.run));
		},
	};
}

const shouldKeep = (state: SendResult["state"], ended: Ended): boolean =>
	state === "queued" || state === "sending" || state === "undo" || ((state === "failed" || state === "unsure") && ended.reason?.code !== "gone");

const toKept = (j: SendJob, state: Kept["state"], hold: Hold | undefined, ended: Ended): Kept => ({
	ref: j.ref, conv: j.conv, action: j.action, title: j.title,
	...(j.retry ? { retry: true as const } : {}), ...(j.force ? { force: true as const } : {}),
	...(j.hash ? { hash: j.hash } : {}), ...(j.by ? { by: j.by } : {}),
	...(j.wantFiles?.length ? { wantFiles: j.wantFiles } : {}),
	state, ...(hold ?? {}), ...ended,
});

function nextJobAfter(deps: Pick<SenderDeps, "wantedFiles">, j: SendJob, o: SendOutcome | MailLeft, code: ReasonCode | undefined): SendJob {
	const wantFiles = j.wantFiles?.length ? j.wantFiles : code === "file_pending" ? deps.wantedFiles?.(j.ref) : undefined;
	return {
		...j,
		...(o.sent === "partial" && "mail" in o ? { action: j.action === "send-as-is" ? "send-mail-as-is" : "send-mail" } : {}),
		...(wantFiles?.length ? { wantFiles } : {}),
	};
}

async function advanceWantedHash(deps: Pick<SenderDeps, "hashWithWanted" | "log">, ref: string, hash: string | undefined, wantFiles: readonly string[] | undefined): Promise<string | undefined> {
	if (!hash || !wantFiles?.length || !deps.hashWithWanted) return undefined;
	try {
		return await deps.hashWithWanted(ref, hash, wantFiles);
	} catch (e) {
		deps.log(`approved send ${ref}: wanted-file hash check failed: ${(e as Error).message}`);
		return undefined;
	}
}

async function checkBeforeRun(deps: Pick<SenderDeps, "fingerprint" | "hashWithWanted" | "log">, j: LaneJob): Promise<{ job: LaneJob; refusal?: ReasonCode }> {
	if (!deps.fingerprint) return { job: j };
	const refusal = await unapproved(deps, j);
	if (refusal !== "changed") return { job: j, refusal };
	const advanced = await advanceWantedHash(deps, j.ref, j.hash, j.wantFiles);
	return advanced ? { job: { ...j, hash: advanced } } : { job: j, refusal };
}

const isMailOnly = (a: SendAction): boolean => a === "send-mail" || a === "send-mail-as-is";
const offSite = (w: LaneJob): boolean => w.kind === "comment" && isMailOnly(w.action);
const blocked = (j: LaneJob, o: SendOutcome | MailLeft): boolean => j.kind === "comment" && !isMailOnly(j.action) && !j.force && o.sent === "no" && (o.code === "rate_limited" || (o.code === "rejected" && !o.vars?.said));
async function runOne(deps: Pick<SenderDeps, "runJob" | "run" | "log">, j: SendJob & { kind: SendKind }): Promise<SendOutcome | MailLeft> {
	const inProcess = deps.runJob?.(j);
	if (inProcess) return inProcess;
	const argv = sendArgv(j.kind, j.ref, j.action, process.execPath, j.force === true);
	if (!argv) return { sent: "no", code: "not_supported" };
	const r = await deps.run(argv);
	const o = outcomeOf(r);
	deps.log(`approved send ${j.ref} in ${j.conv}: exit ${r.code}, ${o.sent}${"code" in o ? ` ${o.code}` : ""}${r.code !== 0 ? ` (${lastLine(r.out).slice(0, 200)})` : ""}${"detail" in o && o.detail ? `; it said: ${o.detail}` : ""}`);
	return o;
}
type SlowTurn = { done: number; nextAt: number };
function endOf(a: { j: SendJob; o: SendOutcome | MailLeft; tries: number; prior: number; canRepair: boolean; at: number; slow?: SlowTurn }): { state: "sent" | "unsure" | "failed"; text: string; ended: Ended } {
	const { j, o, tries, slow } = a;
	if (o.sent === "yes") return { state: "sent", text: o.cleanup ? SENT_CLEANUP_TEXT : "", ended: {} };
	const reason = o.sent === "partial" ? ("mail" in o ? { code: o.code, text: `답글은 올렸고 메일은 못 보냈어요: ${o.mail}` } : partialReason(o)) : reasonOf(o.code, o.sent === "no" ? o.vars : {});
	const said = "detail" in o && o.detail ? { detail: o.detail } : {};
	if (o.sent === "maybe" || (o.sent === "partial" && o.rest === "maybe")) return { state: "unsure", text: reason.text, ended: { reason, attempts: tries, ...said } };
	const p = slow ? SLOW_RETRY : policyOf(reason.code).auto;
	const auto = p && (!p.repair || a.canRepair) && !j.force ? p : undefined;
	const done = slow ? slow.done : j.retry || j.force ? 0 : a.prior;
	if (!auto || done >= auto.max) return { state: "failed", text: reason.text, ended: { reason, safeToAuto: false, attempts: tries, ...said } };
	const next: AutoRetry = slow ? { attempt: done + 1, max: auto.max, nextAt: slow.nextAt, slow: true } : { attempt: done + 1, max: auto.max, nextAt: a.at + (auto.waits[done] ?? auto.waits.at(-1) ?? 0) };
	return { state: "failed", text: reason.text, ended: { reason, safeToAuto: true, auto: next, attempts: tries, ...said } };
}
type RepairResult = { ok: true; hash?: string } | { ok: false; stop: ReasonCode | "stale" | "unfixed" };
async function repairFirst(deps: Pick<SenderDeps, "repair" | "fingerprint" | "log">, j: SendJob, code: ReasonCode, stillFailed: () => boolean): Promise<RepairResult> {
	const refusal = await unapproved(deps, j);
	if (!stillFailed()) return { ok: false, stop: "stale" };
	if (refusal) return { ok: false, stop: refusal };
	let fixed: "fixed" | "needs_owner" | "failed";
	try {
		fixed = (await deps.repair?.(j, code)) ?? "failed";
	} catch (e) {
		deps.log(`approved send ${j.ref}: repair for ${code} threw: ${(e as Error).message}`);
		fixed = "failed";
	}
	if (!stillFailed()) return { ok: false, stop: "stale" };
	if (fixed !== "fixed") return { ok: false, stop: "unfixed" };
	if (code === "subject_re" && deps.fingerprint) {
		const hash = await current(deps, j.ref);
		if (!stillFailed()) return { ok: false, stop: "stale" };
		if (hash === null) return { ok: false, stop: "tool_before_send" };
		if (hash === undefined) return { ok: false, stop: "gone" };
		return { ok: true, hash };
	}
	const after = await unapproved(deps, j);
	if (!stillFailed()) return { ok: false, stop: "stale" };
	return after ? { ok: false, stop: after } : { ok: true };
}
function loadKept(store: NonNullable<SenderDeps["store"]>, log: SenderDeps["log"]): Kept[] | undefined {
	try {
		return store.load().filter((x): x is Kept => !!x && typeof x === "object" && typeof (x as Kept).ref === "string" && typeof (x as Kept).conv === "string" && typeof (x as Kept).title === "string" && ["send", "send-main", "send-main-as-is", "send-mail", "send-mail-as-is", "send-as-is"].includes((x as Kept).action) && ["queued", "sending", "undo", "failed", "unsure"].includes((x as Kept).state));
	} catch (e) {
		log(`approved sends: the job file is unreadable: ${(e as Error).message}`);
		return undefined;
	}
}
function tell(deps: Pick<SenderDeps, "report" | "log">, r: SendResult): void {
	try {
		deps.report(r);
	} catch (e) {
		deps.log(`approved send ${r.ref} in ${r.conv}: the ${r.state} report was not written: ${(e as Error).message}`);
	}
}
// The owner's 보내기 of a job that will not go out is taken back in the inbox, so no CLI can send on it either.
function takeBack(deps: Pick<SenderDeps, "revoke" | "log">, j: SendJob, why: "cancel" | "restart" | "changed"): void {
	try {
		deps.revoke?.(j, why);
	} catch (e) {
		deps.log(`approved send ${j.ref}: the cancel was not written to the inbox: ${(e as Error).message}`);
	}
}
// A job that ends failed or unsure spends its pick once: one shown again in that state (a boot, a settle) was marked when it first ended there.
const spentAlready = (was: string | undefined): boolean => was === "failed" || was === "unsure";
// Every run of this sender is marked `go` right before it starts (the CLI gate counts a held pick only from then on, so a gateway that is down
// lets no CLI send on it); a run that ends failed or unsure marks it `spent`.
function gateMark(deps: Pick<SenderDeps, "mark" | "log">, j: SendJob, mark: "spent" | "go"): void {
	try {
		deps.mark?.(j, mark);
	} catch (e) {
		deps.log(`approved send ${j.ref}: the ${mark} mark was not written to the inbox: ${(e as Error).message}`);
	}
}
// What a job's end tells outside the queue: a failed or unsure one spends its gate mark (once), a sent one is passed on to `sent`.
function endMarks(deps: Pick<SenderDeps, "mark" | "sent" | "log">, j: SendJob, state: SendResult["state"], before: SendResult["state"] | undefined): void {
	if ((state === "failed" || state === "unsure") && !spentAlready(before)) gateMark(deps, j, "spent");
	if (state !== "sent") return;
	try {
		deps.sent?.(j);
	} catch (e) {
		deps.log(`approved send ${j.ref}: its sent mark was not passed on: ${(e as Error).message}`);
	}
}
function learnFrom(deps: Pick<SenderDeps, "learn" | "log">, j: SendJob): void {
	try {
		deps.learn?.(j);
	} catch (e) {
		deps.log(`approved send ${j.ref}: what its edit teaches was not started: ${(e as Error).message}`);
	}
}
// The draft's fingerprint as its store holds it now; undefined when no store knows it (or there is no gate), null when it could not be read.
async function current(deps: Pick<SenderDeps, "fingerprint" | "log">, ref: string): Promise<string | undefined | null> {
	try {
		return await deps.fingerprint?.(ref);
	} catch (e) {
		deps.log(`approved send ${ref}: its draft could not be read: ${(e as Error).message}`);
		return null;
	}
}
/** Why `j` must not run now (the one gate, see the top of this file), or undefined when it carries the version the store holds. */
async function unapproved(deps: Pick<SenderDeps, "fingerprint" | "log">, j: SendJob): Promise<ReasonCode | undefined> {
	if (!deps.fingerprint) return undefined;
	const now = await current(deps, j.ref);
	if (now === null) return "tool_before_send";
	if (now === undefined) return "gone";
	return now === j.hash ? undefined : "changed";
}

const lastLine = (out: string): string => out.trim().split("\n").filter(Boolean).slice(-1)[0] ?? "";
// A CLI's `detail` is another process's text: bounded here, whatever it printed.
const DETAIL_MAX = 300;
const OUT_TAIL = 4000;
const SENT = new Set(["yes", "no", "maybe"]);
/** The exit code of a send command (a plugin's send or act included) that sent the mail and then failed its own cleanup: sent, never run again. */
const CLEANUP_EXIT = 5;
export const SENT_CLEANUP_TEXT = "보냈어요. 다만 보낸 뒤 정리가 끝나지 않았어요. 정리만 직접 확인해 주세요";

/** A comment reply that went up while its mail did not: `mail` is the mail's own reason, as the CLI printed it. */
export type MailLeft = Extract<SendOutcome, { sent: "partial" }> & { mail: string };
type SendLine = { sent?: unknown; code?: unknown; vars?: unknown; detail?: unknown; part?: unknown };

function sendLines(out: string): SendLine[] {
	const said: SendLine[] = [];
	for (const l of out.split("\n").filter(x => x.startsWith("DOTZ_SEND "))) {
		let v: SendLine | null;
		try {
			v = JSON.parse(l.slice("DOTZ_SEND ".length)) as SendLine | null;
		} catch {
			v = null;
		}
		if (v && typeof v === "object") said.push(v);
	}
	return said;
}
const detailOf = (said: SendLine): string | undefined => (typeof said.detail === "string" && said.detail.trim() ? said.detail.trim().slice(0, DETAIL_MAX) : undefined);

/** How a CLI send ended (design 1.11): timed out is unsure; the `DOTZ_SEND` lines decide (the last one, but a reply line "yes" followed by a mail line that is not "yes" is a reply posted and a mail left, with the mail's reason; a "yes" wins over a non-zero exit); without one, exit 0 is sent, exit 5 is sent with its cleanup left (`cleanup`), and anything else may have gone out. */
export function outcomeOf(r: { code: number; out: string; timedOut?: boolean }): SendOutcome | MailLeft {
	if (r.timedOut) return { sent: "maybe", code: "timeout" };
	const lines = sendLines(r.out).filter(x => SENT.has(String(x.sent)));
	const mail = lines.find(x => x.part === "mail" && x.sent !== "yes");
	if (mail && lines.some(x => x.part === "reply" && x.sent === "yes")) {
		const code = isReasonCode(mail.code) ? mail.code : "unknown";
		const why = detailOf(mail) ?? reasonOf(code).text;
		return { sent: "partial", done: 1, total: 2, code, rest: mail.sent === "maybe" || code === "unknown" ? "maybe" : "no", mail: why };
	}
	const replyMaybe = lines.find(x => x.part === "reply" && x.sent === "maybe");
	if (replyMaybe) {
		const detail = detailOf(replyMaybe);
		return { sent: "maybe", code: isReasonCode(replyMaybe.code) ? replyMaybe.code : "unknown", ...(detail ? { detail } : {}) };
	}
	const said = lines.find(x => x.part === "reply" && x.sent === "no") ?? lines.at(-1);
	if (said) {
		if (said.sent === "yes") return { sent: "yes" };
		const code = isReasonCode(said.code) ? said.code : "unknown";
		const detail = detailOf(said);
		if (said.sent === "maybe" || code === "unknown") return { sent: "maybe", code, ...(detail ? { detail } : {}) };
		const vars = said.vars && typeof said.vars === "object" ? (said.vars as Record<string, string | number>) : undefined;
		return { sent: "no", code, ...(vars ? { vars } : {}), ...(detail ? { detail } : {}) };
	}
	if (r.code === CLEANUP_EXIT) return { sent: "yes", cleanup: true };
	return r.code === 0 ? { sent: "yes" } : { sent: "maybe", code: "unknown" };
}

/** Runs one CLI with the gateway's environment; stdout and stderr together, bounded. */
export async function runCli(argv: string[]): Promise<{ code: number; out: string; timedOut?: boolean }> {
	// `env` is passed on purpose: without it Bun hands the child the environment the process started with, not process.env as it is now
	// (the data folder a test or the gateway set at run time would be lost, and the CLI would read another install's drafts).
	const r = await runLimited(argv, SEND_CLI_MS, { env: { ...process.env, DOTZ_GATEWAY_SEND: "1" } });
	const full = `${r.stdout}\n${r.timedOut ? "timed out" : r.stderr}`;
	const tail = full.slice(-OUT_TAIL);
	const cut = full.split("\n").filter(l => l.startsWith("DOTZ_SEND ") && l.length <= OUT_TAIL && !tail.includes(l));
	return { code: r.code, out: cut.length ? `${cut.join("\n")}\n${tail}` : tail, ...(r.timedOut ? { timedOut: true } : {}) };
}
