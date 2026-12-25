const ALLOWED_NET_TOOLS = new Set(["dotz_network", "dotz_space"]);
const ALLOWED_NETWORK_ACTIONS = new Set(["reply", "ask_owner", "status", "threads"]);
const ALLOWED_SPACE_ACTIONS = new Set(["list", "get", "history", "archetypes"]);

function normalizeNetTool(toolName: string): string {
	const lower = String(toolName ?? "").trim().toLowerCase();
	return lower.replace(/^mcp_+dotz_+/, "");
}

function inputRecord(input: unknown): Record<string, unknown> {
	return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

function fieldOf(rec: Record<string, unknown>, key: string): string {
	const data = inputRecord(rec.data);
	const raw = rec[key] ?? data[key];
	return typeof raw === "string" ? raw.trim() : "";
}

function allowedSharedSpaces(env: NodeJS.ProcessEnv): Set<string> {
	const raw = String(env.DOTZ_NET_SHARED_SPACES ?? "").trim();
	if (!raw) return new Set();
	if (raw.startsWith("[")) {
		try {
			const parsed: unknown = JSON.parse(raw);
			if (Array.isArray(parsed)) {
				return new Set(parsed.filter((x): x is string => typeof x === "string").map(s => s.trim()).filter(Boolean));
			}
		} catch (err) {
			void err;
		}
	}
	return new Set(raw.split(/[\s,]+/).map(s => s.trim()).filter(Boolean));
}

export function netSessionBlock(toolName: string, input?: unknown, env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (env.DOTZ_NET_SESSION !== "1") return undefined;
	const normalized = normalizeNetTool(toolName);
	if (!normalized || !ALLOWED_NET_TOOLS.has(normalized)) {
		return `dotz-net-guard: external A2A session (DOTZ_NET_SESSION=1) allows only scoped dotz_network/dotz_space tools; blocked tool "${toolName}".`;
	}
	const rec = inputRecord(input);
	const action = fieldOf(rec, "action").toLowerCase();
	if (normalized === "dotz_network") {
		if (!action || !ALLOWED_NETWORK_ACTIONS.has(action)) {
			return `dotz-net-guard: external A2A session (DOTZ_NET_SESSION=1) allows only dotz_network actions (${[...ALLOWED_NETWORK_ACTIONS].join(", ")}); blocked action "${action || "(missing)"}".`;
		}
		const scopedThread = String(env.DOTZ_NET_THREAD ?? "").trim();
		if (scopedThread) {
			const threadId = fieldOf(rec, "threadId");
			const contactId = fieldOf(rec, "contactId");
			if ((action === "reply" || action === "ask_owner" || action === "threads") && threadId !== scopedThread) {
				return `dotz-net-guard: external A2A session (DOTZ_NET_SESSION=1) scopes dotz_network ${action} to thread "${scopedThread}"; blocked thread "${threadId || "(missing)"}".`;
			}
			if (threadId && threadId !== scopedThread) {
				return `dotz-net-guard: external A2A session (DOTZ_NET_SESSION=1) scopes dotz_network ${action} to thread "${scopedThread}"; blocked thread "${threadId}".`;
			}
			if (contactId && threadId !== scopedThread) {
				return `dotz-net-guard: external A2A session (DOTZ_NET_SESSION=1) blocks cross-contact dotz_network ${action} outside thread "${scopedThread}".`;
			}
		}
		return undefined;
	}
	if (!action || !ALLOWED_SPACE_ACTIONS.has(action)) {
		return `dotz-net-guard: external A2A session (DOTZ_NET_SESSION=1) blocks dotz_space mutations and context gathering; blocked action "${action || "(missing)"}".`;
	}
	if (action === "list" || action === "get" || action === "history") {
		const allowed = allowedSharedSpaces(env);
		const id = fieldOf(rec, "id");
		if (!id || !allowed.has(id)) {
			return `dotz-net-guard: external A2A session (DOTZ_NET_SESSION=1) restricts dotz_space ${action} to shared spaces in DOTZ_NET_SHARED_SPACES; blocked space "${id || "(missing)"}".`;
		}
	}
	return undefined;
}
