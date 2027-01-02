import { Reverter, type Chain, type Move } from "./fallback.ts";
import type { OrchError } from "./orch-error.ts";
import { newOrchState, type PromptSync } from "./orchestrator-parts.ts";
import type { ProviderErrorKind } from "./providers.ts";
import type { AgentProcess, RuntimeAdapter } from "./runtime/types.ts";

export const ROTATE_BYTES = 50e6;
export const MAX_RESTARTS = 3;
export const RESTART_WINDOW_MS = 10 * 60_000;
export const FALLBACK_GRACE_MS = 3000;
export const WATCHDOG_MS = 120_000;
/** How long a delivery waits for its turn: doubled per restart in a row that led to no turn (a busy machine starts a process slowly), up to 16 minutes. */
export const startWaitMs = (unstartedRestarts: number): number => WATCHDOG_MS * 2 ** Math.min(unstartedRestarts, 3);
export const PROBE_TEXT = "[dotz gateway] 연결 확인입니다. 아무 작업도 하지 말고 '-' 한 글자로만 답하세요.";
export const keepaliveErrorDropped = (kind: ProviderErrorKind | undefined): boolean => kind !== "rate" && kind !== "owner";
export const KEEPALIVE_FROM_MS = Number(process.env.DOTZ_KEEPALIVE_FROM_MS ?? 50 * 60_000);
export const KEEPALIVE_TO_MS = Number(process.env.DOTZ_KEEPALIVE_TO_MS ?? 58 * 60_000);
export const KEEPALIVE_MAX = 4;

export type TurnFacts = {
	tools: string[];
	toolCalls: number;
	toolErrors: number;
	workerSpawned: boolean;
	promptText?: string;
};

export type Saved = {
	sessionFile?: string;
	model?: string;
	runtime?: string;
	pausedUntil?: string;
	pausedKind?: "owner";
	pausedCause?: "auth" | "billing";
	pausedProvider?: string;
	pausedAuth?: number;
	activeModel?: string;
	apiSince?: string;
	promptSync?: PromptSync;
};

export type OrchOpts = {
	key: string;
	stateFile: string;
	source: string;
	keepalive: boolean;
	env?: Record<string, string>;
	scope?: () => string;
	seed?: (joined?: boolean) => string;
	light?: boolean;
	joinFirst?: boolean;
	skipOpen?: () => Set<string>;
	asks?: boolean;
	model?: () => string | undefined;
	restBlocked?: () => boolean;
};

export type OrchState = {
	orch: ReturnType<typeof newOrchState>;
	proc: AgentProcess | undefined;
	turnFailed: boolean;
	turn: TurnFacts;
	pendingUserText: string | undefined;
	pendingWorkerWake: boolean;
	adapter: RuntimeAdapter | undefined;
	stopping: boolean;
	rotating: boolean;
	restarting: boolean;
	pendingRestart: string;
	pendingModel: boolean;
	turnsSinceStart: number;
	joinNext: boolean;
	inBootstrap: boolean;
	bootstrapPrefix: string;
	bootstrapLater: string;
	deferBootstrap: boolean;
	pendingBootstrap: string;
	lastTurnEnd: number;
	keepalives: number;
	inKeepalive: boolean;
	held: { text: string; header: boolean }[];
	unstarted: { text: string; header: boolean }[];
	chained: boolean;
	errorHold: Timer | undefined;
	chain: Chain | undefined;
	capped: { move?: Move } | undefined;
	continueAfterSwitch: boolean;
	freshSwitch: { again: boolean } | undefined;
	usable: boolean | undefined;
	reverter: Reverter;
	pausedAuth: number | undefined;
	startedModel: string;
	spawnWorkers: string;
	retainNext: boolean;
	asksNext: boolean;
	replayAfterStart: boolean;
	spawnedAt: { at: number; how: "fresh" | "resumed" } | undefined;
	probeAfterStart: boolean;
	currentModel: string;
	watchdog: ReturnType<typeof setTimeout> | undefined;
	unstartedRestarts: number;
	rotateWhenIdle: boolean;
	ticker: Timer | undefined;
	turnHeader: () => string;
	resumeExtra: () => string;
	onNotice: (text: string) => void;
	onAlert: (text: string) => void;
	onError: (e: OrchError) => void;
	onRestarted: (stuckLead?: string) => { replayed: number; texts: string[] };
	onIdle: () => void;
	onPrompt: (text: string) => boolean | void;
	onAnswer: (text: string) => void;
	onText: (text: string) => void;
	onTurnEnd: (failed: boolean) => void;
	onWorkersSpawned: (workers: { id: string; description?: string }[]) => void;
	onWorkersDone: (ids: string[]) => void;
	onWorkersSteered: (ids: string[]) => void;
};

export function createOrchState(): OrchState {
	return {
		orch: newOrchState(),
		proc: undefined,
		turnFailed: false,
		turn: { tools: [], toolCalls: 0, toolErrors: 0, workerSpawned: false },
		pendingUserText: undefined,
		pendingWorkerWake: false,
		adapter: undefined,
		stopping: false,
		rotating: false,
		restarting: false,
		pendingRestart: "",
		pendingModel: false,
		turnsSinceStart: 0,
		joinNext: false,
		inBootstrap: false,
		bootstrapPrefix: "",
		bootstrapLater: "",
		deferBootstrap: false,
		pendingBootstrap: "",
		lastTurnEnd: Date.now(),
		keepalives: 0,
		inKeepalive: false,
		held: [],
		unstarted: [],
		chained: false,
		errorHold: undefined,
		chain: undefined,
		capped: undefined,
		continueAfterSwitch: false,
		freshSwitch: undefined,
		usable: undefined,
		reverter: new Reverter(),
		pausedAuth: undefined,
		startedModel: "",
		spawnWorkers: "",
		retainNext: false,
		asksNext: false,
		replayAfterStart: false,
		spawnedAt: undefined,
		probeAfterStart: false,
		currentModel: "",
		watchdog: undefined,
		unstartedRestarts: 0,
		rotateWhenIdle: false,
		ticker: undefined,
		turnHeader: () => "",
		resumeExtra: () => "",
		onNotice: () => {},
		onAlert: () => {},
		onError: () => {},
		onRestarted: () => ({ replayed: 0, texts: [] }),
		onIdle: () => {},
		onPrompt: () => {},
		onAnswer: () => {},
		onText: () => {},
		onTurnEnd: () => {},
		onWorkersSpawned: () => {},
		onWorkersDone: () => {},
		onWorkersSteered: () => {},
	};
}
