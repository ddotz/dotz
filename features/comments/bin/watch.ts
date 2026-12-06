import { commentAsk } from "../../../hub/comments/ask.ts";
import { realEngine } from "../../../hub/comments/real.ts";
import { noticeBlock } from "../../../hub/comments/news.ts";
import { createHub } from "../../../hub/kakao/hub.ts";
import { dataDir } from "../../reply-drafts/lib/settings.ts";

// The hub kills the watch at 600 s. After RUN_BUDGET_MS no source is read and no draft is started (the queue keeps the rest for the next
// run); every read, post and model call has its own timeout, so a run ends well before the kill. HARD_STOP_MS is the last guard.
const RUN_BUDGET_MS = 240_000;
const HARD_STOP_MS = 480_000;
// Reading a source's past replies (engine.refreshPast, at most one source per run) gets until this long after the start, and begins only while the run is under its budget.
const HISTORY_MS = 400_000;

const owedMails: string[] = [];
type ThreadRef = { source: string; thread: string };
export async function run(
	dir = dataDir(),
	engine = realEngine(dir, { mailOwed: id => void owedMails.push(id) }),
	notify: (threads: ThreadRef[], mails: string[], sent: string[], settled: string[], draftThreads: ThreadRef[]) => Promise<void> = async (t, mails, sent, settled, draftThreads) =>
		void (await createHub(dir).post("/api/comments/changed", { threads: t, mails, sent, settled, draftThreads })).status,
	deadline = Date.now() + RUN_BUDGET_MS,
): Promise<string[]> {
	const r = await engine.collect({ deadline });
	const settledRows = r.settled ?? [];
	const touched = [...new Map([...r.added, ...r.drafted.map(d => ({ source: d.source, thread: d.thread })), ...settledRows.map(s => ({ source: s.source, thread: s.thread }))].map(x => [`${x.source}/${x.thread}`, { source: x.source, thread: x.thread }])).values()];
	const draftThreads = [...new Map(settledRows.map(s => [`${s.source}/${s.thread}`, { source: s.source, thread: s.thread }])).values()];
	const settled = settledRows.map(s => s.code);
	const mails = owedMails.splice(0);
	const sent = r.sent.map(s => s.draft);
	if (touched.length || mails.length || sent.length || settled.length || draftThreads.length)
		await notify(touched, mails, sent, settled, draftThreads).catch(e => console.error(`comments: telling the gateway failed: ${e instanceof Error ? e.message : String(e)}`));
	// A failure here costs nothing: the pair file keeps what it has and a failed read waits a day (`~tried`).
	await engine.refreshPast({ deadline: deadline - RUN_BUDGET_MS + HISTORY_MS, read: Date.now() < deadline }).catch(() => {});
	const cfg = engine.store.config();
	const sentIds = new Set(sent);
	const cards = r.drafted
		.filter(d => !sentIds.has(d.code))
		.flatMap(d => {
			const c = engine.store.comments().find(x => x.id === d.commentId);
			const src = cfg.sources[d.source];
			return c && src ? [commentAsk(src, c, d, undefined, engine.mailView(d))] : [];
		});
	return [...r.notices.map(noticeBlock), ...cards];
}

// Explicit exits: a draft's model call leaves a warm `omo --mode rpc` process (hub/model-runner.ts, idle-killed after 10 min) whose pipes
// keep Bun alive after the work is done, which made the hub kill a finished run at 600 s. Drafts are stored before they are printed.
if (import.meta.main) {
	setTimeout(() => {
		console.log("DOTZ_FAIL comments");
		console.log(`run took longer than ${HARD_STOP_MS / 1000}s`);
		process.exit(1);
	}, HARD_STOP_MS).unref();
	try {
		const engine = realEngine(dataDir(), { mailOwed: id => void owedMails.push(id) });
		const lines = await run(dataDir(), engine);
		if (lines.length) console.log(lines.join("\n\n"));
		await engine.idle();
		process.exit(0);
	} catch (e) {
		console.log("DOTZ_FAIL comments");
		console.log((e as Error).message.slice(0, 200));
		process.exit(1);
	}
}
