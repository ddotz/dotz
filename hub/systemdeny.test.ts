import { describe, expect, test } from "bun:test";
import { systemDeny } from "./systemdeny.ts";

describe("systemDeny: the dotz command", () => {
	test("the forced restart is refused in every spelling an agent's shell could use", () => {
		for (const cmd of [
			"dotz restart --force",
			"dotz restart --wait 5 --force",
			"/Users/x/.dotz/bin/dotz restart --force",
			"bun onboard/dotz-ctl-cli.ts restart --force",
			"cd wt && DOTZ_DIR=/d dotz restart --force",
		]) expect(systemDeny(cmd)).toBeDefined();
	});

	test("plain restart, status and the other forms stay allowed: they never cut running work", () => {
		for (const cmd of ["dotz restart", "dotz restart --wait 5", "dotz status", "dotz last", "dotz --print", "dotz restart && echo --force", "echo --force; dotz status"]) expect(systemDeny(cmd)).toBeUndefined();
	});

	test("the older kills are still refused", () => {
		expect(systemDeny("launchctl kickstart -k gui/501/dev.dotz.gateway")).toBeDefined();
		expect(systemDeny("pkill -f hub/main")).toBeDefined();
	});

	test("launching Google Chrome.app is refused while headless Chromium and Aside stay allowed", () => {
		for (const cmd of [
			'open -a "Google Chrome" https://example.com',
			'open -g -a "Google Chrome.app"',
			"open /Applications/Google\\ Chrome.app",
			'"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --remote-debugging-port=9222',
			`osascript -e 'tell application "Google Chrome" to activate'`,
		]) expect(systemDeny(cmd)).toContain("Google Chrome.app");

		for (const cmd of [
			"chromium --headless --dump-dom https://example.com",
			"/opt/cache/ms-playwright/chromium-1148/chrome-mac/Chromium.app/Contents/MacOS/Chromium --headless",
			"open -g -j -a Aside",
			'grep "Google Chrome" hub/systemdeny.ts',
		]) expect(systemDeny(cmd)).toBeUndefined();
	});
});
