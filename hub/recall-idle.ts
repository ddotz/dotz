// Context search, idle indexing (docs: recall-cli.ts refresh). Every 5 minutes the gateway starts `recall-cli.ts refresh` as a child at low
// priority and goes on; the gateway itself loads no ONNX runtime and opens no index. A run is skipped while one is still going, and
// while any session is busy unless the last run ended over an hour ago, so busy sessions cannot starve it. Clock, spawn and busy are injected.
import { setPriority } from "node:os";
import { join } from "node:path";
import { DATA_DIR, log } from "./config.ts";
import { bunBin } from "./recall-embed.ts";
import { trackTimer } from "./shutdown.ts";

const EVERY_MS = 5 * 60_000;
const FAST_EVERY_MS = 5 * 60_000;
const FAST_COOLDOWN_MS = 15_000;
const STARVED_MS = 3600_000;
const BUDGET_MS = 20_000;
const FAST_BUDGET_MS = 4_000;
const KILL_AFTER_MS = 15 * 60_000;
const FAST_KILL_AFTER_MS = 2 * 60_000;
const NICE = 15;
const CLI = join(import.meta.dir, "recall-cli.ts");

export interface Child { readonly pid: number; readonly exited: Promise<number> }
export interface IdleDeps {
	readonly busy: () => readonly string[];
	readonly spawn: (argv: string[], env: Record<string, string>, killAfterMs: number) => Child;
	readonly now: () => number;
	readonly log: (line: string) => void;
	readonly nice: (pid: number, level: number) => void;
	readonly argv: readonly string[];
	readonly fastArgv?: readonly string[];
	readonly fastEveryMs?: number;
	readonly fastCooldownMs?: number;
	readonly dataDir: string;
}
export type Tick = "started" | "fast" | "running" | "busy";
export type FastTick = "fast" | "running" | "cooldown";

function deriveFastArgv(argv: readonly string[]): string[] {
	const out = [...argv];
	const idx = out.indexOf("refresh");
	if (idx >= 0) out[idx] = "index";
	const bIdx = out.indexOf("--budget-ms");
	if (bIdx >= 0 && bIdx + 1 < out.length) out[bIdx + 1] = String(FAST_BUDGET_MS);
	return out;
}

export function createRecallIdle(deps: IdleDeps, startedAt: number = deps.now()): { tick(): Tick; triggerFastIndex(): FastTick } {
	let running = false;
	let lastEnd = startedAt;
	let lastFastEnd = startedAt;
	const fastEvery = deps.fastEveryMs ?? FAST_EVERY_MS;
	const fastCooldown = deps.fastCooldownMs ?? FAST_COOLDOWN_MS;

	function launch(argv: readonly string[], killMs: number, full: boolean): void {
		running = true;
		const label = full ? "refresh" : "fast index";
		const finish = (note?: string) => {
			running = false;
			const t = deps.now();
			lastFastEnd = t;
			if (full) lastEnd = t;
			if (note) deps.log(note);
		};
		try {
			const child = deps.spawn([...argv], { DOTZ_DIR: deps.dataDir }, killMs);
			try {
				deps.nice(child.pid, NICE);
			} catch (e) {
				deps.log(`recall indexing: could not lower priority: ${e}`);
			}
			void child.exited.then(code => finish(code === 0 ? undefined : `recall indexing: ${label} exited ${code}`), e => finish(`recall indexing: ${label} failed: ${e}`));
		} catch (e) {
			finish(`recall indexing: could not start ${label}: ${e}`);
		}
	}

	return {
		tick() {
			if (running) return "running";
			const now = deps.now();
			if (deps.busy().length > 0 && now - lastEnd <= STARVED_MS) {
				if (deps.fastArgv && now - lastFastEnd >= fastEvery) {
					launch(deps.fastArgv, FAST_KILL_AFTER_MS, false);
					return "fast";
				}
				return "busy";
			}
			launch(deps.argv, KILL_AFTER_MS, true);
			return "started";
		},
		triggerFastIndex() {
			if (running) return "running";
			if (deps.now() - lastFastEnd < fastCooldown) return "cooldown";
			launch(deps.fastArgv ?? deriveFastArgv(deps.argv), FAST_KILL_AFTER_MS, false);
			return "fast";
		},
	};
}

function realSpawn(argv: string[], env: Record<string, string>, killAfterMs: number): Child {
	const p = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { ...process.env, ...env }, timeout: killAfterMs });
	return { pid: p.pid, exited: p.exited };
}

let activeIdle: ReturnType<typeof createRecallIdle> | undefined;

export function triggerFastIndex(): FastTick | "stopped" {
	return activeIdle ? activeIdle.triggerFastIndex() : "stopped";
}

export function startRecallIndexing(opts: { busy: () => readonly string[] }): void {
	const idle = createRecallIdle({
		busy: opts.busy, spawn: realSpawn, now: Date.now, log, nice: setPriority, dataDir: DATA_DIR,
		argv: [bunBin(), CLI, "refresh", "--budget-ms", String(BUDGET_MS)],
		fastArgv: [bunBin(), CLI, "index", "--budget-ms", String(FAST_BUDGET_MS)],
	});
	activeIdle = idle;
	trackTimer("recall indexing", setTimeout(() => {
		idle.tick();
		trackTimer("recall indexing", setInterval(() => void idle.tick(), EVERY_MS));
	}, EVERY_MS));
}
