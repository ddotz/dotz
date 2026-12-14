import { flush } from "./runtime/test-clock.ts";
import type { AgentEvent, AgentProcess, SendMode, SpawnOpts } from "./runtime/types.ts";

export class FakeAgent implements AgentProcess {
	static nextPid = 7000;
	pid: number;
	readonly opts?: SpawnOpts;
	sent: { text: string; mode: SendMode }[] = [];
	aborts: (boolean | undefined)[] = [];
	kills: (boolean | undefined)[] = [];
	compacts = 0;
	awaiting = false;
	private queue: AgentEvent[] = [];
	private wake = Promise.withResolvers<void>();
	private exit = Promise.withResolvers<number>();
	private resolveOnKill: boolean;
	readonly exited = this.exit.promise;
	readonly events = this.stream();

	constructor(opts?: SpawnOpts, config?: { pid?: number; resolveOnKill?: boolean }) {
		this.opts = opts;
		this.pid = config?.pid ?? FakeAgent.nextPid++;
		this.resolveOnKill = config?.resolveOnKill ?? true;
	}

	private async *stream(): AsyncGenerator<AgentEvent> {
		for (;;) {
			while (this.queue.length) yield this.queue.shift()!;
			await this.wake.promise;
			this.wake = Promise.withResolvers<void>();
		}
	}

	async push(...events: AgentEvent[]): Promise<void> {
		this.queue.push(...events);
		this.wake.resolve();
		await flush();
	}

	async end(code = 0): Promise<void> {
		this.exit.resolve(code);
		await flush();
	}

	awaitingAsync: (() => boolean) | undefined = () => this.awaiting;
	send = (text: string, mode: SendMode): void => {
		this.sent.push({ text, mode });
	};
	abort = (clearQueue?: boolean): void => {
		this.aborts.push(clearQueue);
	};
	compact = (): void => {
		this.compacts++;
	};
	refreshUsage = (): void => {};
	refreshSession = (): void => {};
	watchSubagents = (): void => {};
	kill = (force?: boolean): void => {
		this.kills.push(force);
		if (this.resolveOnKill) this.exit.resolve(0);
	};
}

export async function waitFor<T>(what: string, probe: () => T | Promise<T>, ms = 10_000, intervalMs = 50): Promise<NonNullable<T>> {
	const end = Date.now() + ms;
	let last: T | undefined;
	do {
		last = await probe();
		if (last) return last as NonNullable<T>;
		await Bun.sleep(intervalMs);
	} while (Date.now() < end);
	throw new Error(`timed out after ${ms} ms waiting for ${what}; last state: ${JSON.stringify(last)?.slice(0, 400)}`);
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(message)), ms);
		}),
	]).finally(() => {
		if (timer !== undefined) clearTimeout(timer);
	});
}
