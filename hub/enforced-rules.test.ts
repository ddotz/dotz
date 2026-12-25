import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ENFORCED_RULES } from "./enforced-rules.ts";

const REPO = join(import.meta.dir, "..");

const SAMPLES: Record<string, string> = {
	"limit-stop": "Do not stop when usage limit is low.",
	"expensive-model": "Use Fable only when the owner explicitly asks.",
	"gateway-restart": "Never run launchctl kickstart on the gateway.",
	"brief-done-when": "Every brief must include Done when criteria.",
	"session-min-hours": "Never launch a session under 1 hour.",
	"recommend-mark": "Never put a recommended mark on an option.",
	"telemetry-off": "Turn off telemetry at start.",
	"project-forbid-write": "Never write to forbid_write targets.",
	"keepalive-no-tools": "[keepalive]: reply ok; no tools allowed.",
	"settings-conv-block": "settings:<app>: never edit files directly.",
	"peer-handoff-no-bounce": "[peer handoff from mac]: never hand it back.",
	"chrome-app-deny": "Never launch Chrome.app during tests.",
	"secret-scan": "Secrets: never in a prompt or report.",
	"net-session-isolation": "DOTZ_NET_SESSION=1 only allows scoped network reads.",
	"lane-gh-merge": "Never run gh pr merge inside a lane.",
};

test("every enforced rule has a unique id, existing guard file/line, and matches its sample", () => {
	expect(new Set(ENFORCED_RULES.map(r => r.id)).size).toBe(ENFORCED_RULES.length);
	for (const rule of ENFORCED_RULES) {
		const [path, line] = rule.guard.split(":");
		expect(existsSync(join(REPO, path!))).toBe(true);
		if (line) expect(readFileSync(join(REPO, path!), "utf8").split("\n").length).toBeGreaterThanOrEqual(Number(line));
		expect(rule.match.test(SAMPLES[rule.id] ?? "")).toBe(true);
	}
});

test("shipped MODE.md and MODE.ko.md do not duplicate enforced rules", () => {
	for (const file of ["MODE.md", "MODE.ko.md"]) {
		const lines = readFileSync(join(REPO, file), "utf8").split("\n");
		const hits = ENFORCED_RULES.flatMap(r => lines.filter(l => r.match.test(l)).map(l => `${file} ${r.id}: ${l}`));
		expect(hits).toEqual([]);
	}
});
