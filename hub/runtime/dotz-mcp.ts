// How a runtime that takes tools over MCP starts dotz's own server (extension/mcp-server.ts): the tools the dotz extension registers
// inside omp and OmO, for agy (session/new) and Claude Code (--mcp-config).
import { join } from "node:path";
import type { SpawnOpts } from "./types.ts";

const MCP_SERVER = join(import.meta.dir, "..", "..", "extension", "mcp-server.ts");

// What reaches the server: the role markers the hub gives the agent, never a fallback key's value (DOTZ_KEY_*), which would otherwise
// sit in the runtime's session record or on its command line.
export function dotzMcp(o: SpawnOpts): { command: string; args: string[]; env: Record<string, string> } {
	const env = Object.entries({ ...o.env, DOTZ_AGENT_CWD: o.cwd }).filter(([k]) => k.startsWith("DOTZ_") && !k.startsWith("DOTZ_KEY_"));
	return { command: process.execPath, args: [MCP_SERVER], env: Object.fromEntries(env) };
}
