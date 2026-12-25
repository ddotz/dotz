import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const HARNESS_ROOT = resolve(import.meta.dir, "../../../../harness");
export const PLUGIN_ROOT = process.env.PLUGIN_ROOT || resolve(dirname(Bun.main), "..");
export const PLUGIN_DATA = process.env.PLUGIN_DATA || join(homedir(), ".gemini", "antigravity", "plugin_data", "harness-foundation");
export const STATE_DIR = join(PLUGIN_DATA, "state");
export const PRINCIPLES_DIR = join(PLUGIN_ROOT, "skills", "principles", "references");

export function rulesDir(): string {
	const env = process.env.HARNESS_AGENT_HOME;
	if (env && env !== PLUGIN_DATA) return join(env, "harness");
	return existsSync(join(PLUGIN_DATA, "harness", "machine-rules.json")) ? join(PLUGIN_DATA, "harness") : HARNESS_ROOT;
}

export function initHarnessEnv(): void {
	process.env.HARNESS_AGENT_HOME ||= PLUGIN_DATA;
}
