// Preloaded into 컴퓨터A of hub/test/relay-pair.ts after the shim: the agent of its sessions. Everything around it (the session, its turns, its cards, the
// stop) is the gateway's own; only the model is missing. It works on what it is sent until it is stopped or told END, has a plan of three tasks, and
// writes down each thing the gateway did to it in `<data dir>/agent.jsonl` for the test to read.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { adapters } from "../runtime/index.ts";
import { omp } from "../runtime/omp.ts";
import type { AgentEvent, AgentProcess, SpawnOpts } from "../runtime/types.ts";

const DATA = process.env.DOTZ_DIR!;
const PLAN = { phases: [{ name: "조사", tasks: [{ content: "자료 모으기", status: "completed" }, { content: "표로 정리하기", status: "in_progress" }, { content: "결과 보고하기", status: "pending" }] }] };

class PairAgent implements AgentProcess {
	pid = process.pid;
	private readonly queue: AgentEvent[] = [];
	private wake = Promise.withResolvers<void>();
	private readonly exit = Promise.withResolvers<number>();
	private busy = false;
	readonly exited = this.exit.promise;
	readonly events = this.stream();
	private readonly file: string;

	constructor(private readonly opts: SpawnOpts) {
		this.file = join(DATA, `agent-${opts.lane?.name ?? "main"}.jsonl`);
		writeFileSync(this.file, `${JSON.stringify({ type: "message", timestamp: new Date().toISOString(), message: { role: "toolResult", toolName: "todo", details: PLAN } })}\n`);
	}
	private async *stream(): AsyncGenerator<AgentEvent> {
		for (;;) {
			while (this.queue.length) yield this.queue.shift()!;
			await this.wake.promise;
			this.wake = Promise.withResolvers<void>();
		}
	}
	private push(...events: AgentEvent[]): void {
		this.queue.push(...events);
		this.wake.resolve();
	}
	private note(op: string, text = ""): void {
		appendFileSync(join(DATA, "agent.jsonl"), `${JSON.stringify({ lane: this.opts.lane?.name, op, text })}\n`);
	}
	private end(...events: AgentEvent[]): void {
		if (!this.busy) return;
		this.busy = false;
		this.push(...events, { type: "turn_end" });
	}
	send(text: string): void {
		this.note("send", text);
		if (!this.busy) this.push({ type: "turn_start" });
		this.busy = true;
		if (/\bEND\b/.test(text)) this.end({ type: "assistant", text: "다 했어요", stop: "stop" });
	}
	abort(): void {
		this.note("abort");
		this.end({ type: "assistant", text: "", stop: "aborted" });
	}
	compact(): void {}
	refreshUsage(): void {}
	refreshSession(): void {
		this.push({ type: "session", ref: this.file });
	}
	watchSubagents(): void {}
	kill(): void {
		this.exit.resolve(0);
	}
}

adapters.pair = {
	id: "omo",
	caps: { steer: "native", subagents: "none", contextNumbers: "none", compact: "none", sessionTranscript: true, promptCacheKeepalive: false },
	start: opts => new PairAgent(opts),
	classifyError: omp.classifyError,
	recentExchanges: () => "",
	detect: async () => ({ installed: true }),
};
