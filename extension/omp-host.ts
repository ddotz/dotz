import { isSubagent } from "./guard-config.ts";
import { RECALL_TOOL } from "./recall-tool.ts";

type Handler<E = unknown, C = unknown> = (event: E, ctx: C, ...rest: unknown[]) => unknown;
type ToolDef = { name: string; defaultInactive?: boolean; loadMode?: "essential" };

// why(usage): 0 calls ever of merge/connect/escalate/ledger and 3 of auth (last 2026-10-24) across all OmO and omp session logs, against 15 of dotz_conv (2026-11-06, stays top-level); their schemas leave the always-sent tool list and the models reach them as `xd://<tool>` devices (the tool_call event still carries the tool's own name, so the guards keyed on it fire)
const RARE_TOOLS: ReadonlySet<string> = new Set(["dotz_merge", "dotz_auth", "dotz_connect", "dotz_escalate", "dotz_ledger"]);

const REFUSED = "dotz: this tool belongs to the session that started you, not to its subagents. Finish your task and say in your final answer what you needed it for.";

/** The part of omp's extension API the install functions of this extension use. */
export interface Host {
	on<E = unknown, C = unknown>(name: string, handler: Handler<E, C>, ...options: unknown[]): unknown;
	registerTool(tool: ToolDef): unknown;
	sendMessage(message: unknown, options?: unknown): unknown;
	getActiveTools?(): string[];
	setActiveTools?(names: string[]): unknown;
	setLabel?(label: string): unknown;
	setSessionName?(name: string): unknown;
	events?: { on(name: string, listener: (data: unknown) => void): unknown };
}

// why(platform): omp reruns an extension's factory in every task subagent and sets ctx.agent only for hooks and tools, so no install function can tell its agent while the factory runs (omp@18.22.0)
const gated = (pi: Host, allow: (ctx: unknown) => boolean, registerTool?: (tool: ToolDef) => unknown): Host =>
	Object.assign(Object.create(pi) as Host, {
		on: <E = unknown, C = unknown>(name: string, handler: Handler<E, C>, ...options: unknown[]) =>
			pi.on<E, C>(name, (event, ctx, ...rest) => (allow(ctx) ? handler(event, ctx, ...rest) : undefined), ...options),
		...(registerTool && { registerTool }),
	});

// why(platform): omp imports the extension again (`?mtime`, a fresh module graph) for an isolated task subagent, so a module-level counter would start at 0 there; the count lives on the process (omp@18.22.0)
const RUNS = Symbol.for("dotz.omp.factoryRuns");
const runs = globalThis as { [RUNS]?: number };

/** The hosts the install functions get on omp: the hooks of `main` answer the main agent, the hooks of `workers` a subagent. The first factory run of a process is the main agent's and registers its tools as usual; a later run is a subagent's, so a tool registered through `main` starts inactive there and its prompt and tool list never hold it (dotz_recall, the one tool a subagent keeps, is active at once). A main agent that is not the first run switches them on when its session starts. `gateway` collects the names of the tools left to the main agent. With `topLevel` (a session the gateway started: orchestrator, conversation, lane) the main agent's dotz_ tools are top-level tools as on OmO, not `xd://` devices, so the first call needs no `read xd://<tool>` and `write xd://<tool>` round. */
export function ompHosts(pi: Host, o: { topLevel?: boolean } = {}): { main: Host; workers: Host; gateway: Set<string> } {
	const gateway = new Set<string>();
	// why(platform): omp runs an extension's factory for the main agent first and once more for every task subagent, all in one process (omp@18.22.0)
	const first = (runs[RUNS] = (runs[RUNS] ?? 0) + 1) === 1;
	const main = gated(pi, ctx => !isSubagent(ctx), tool => {
		if (tool.name === RECALL_TOOL) return pi.registerTool(tool);
		gateway.add(tool.name);
		// why(vendor): with the default `tools.xdev` omp mounts an extension tool as an `xd://` device unless its `loadMode` is "essential" (omp@18.22.0 docs custom-tools.md "How tools are exposed to the model")
		const placed = o.topLevel && tool.name.startsWith("dotz_") && !RARE_TOOLS.has(tool.name) ? { ...tool, loadMode: "essential" as const } : tool;
		return pi.registerTool(first ? placed : { ...placed, defaultInactive: true });
	});
	if (!first) {
		main.on("session_start", async () => {
			const active = pi.getActiveTools?.();
			if (active) await pi.setActiveTools?.([...new Set([...active, ...gateway])]);
		});
	}
	return { main, workers: gated(pi, isSubagent), gateway };
}

/** The backstop for the tools a subagent never has active: a call to one that still gets through is refused. */
export function refuseInSubagents(pi: Host, gateway: ReadonlySet<string>): void {
	pi.on("tool_call", (event, ctx) => {
		const name = (event as { toolName?: unknown } | undefined)?.toolName;
		return isSubagent(ctx) && typeof name === "string" && gateway.has(name) ? { block: true, reason: REFUSED } : undefined;
	});
}
