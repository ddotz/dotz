import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectWriteBlock } from "./project-write-guard.ts";
import { denyReason } from "./runtime/claude-deny-hook.ts";
import { agyDenyReason } from "./runtime/agy-deny-hook.ts";
import { ENFORCED_RULES } from "./enforced-rules.ts";

const root = mkdtempSync(join(tmpdir(), "dotz-project-write-guard-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let dataDir = "";
let n = 0;

beforeEach(() => {
	dataDir = join(root, `case-${n++}`);
	mkdirSync(dataDir, { recursive: true });
});

test("blocks shell write to forbidden Google Sheet ID and URL while allowing reads", () => {
	writeFileSync(
		join(dataDir, "project-info.json"),
		JSON.stringify({
			"ch:701": {
				decided: [],
				next: [],
				blocked: [],
				results: [],
				files: [],
				prefs: [],
				forbid_write: [
					"1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
					"https://docs.example.com/prod-sheet",
				],
				updated: "2026-12-20T00:00:00Z",
			},
		}),
	);

	// Write attempt to forbidden sheet ID -> blocked
	const sheetWrite = projectWriteBlock({
		tool: "bash",
		input: { command: "gog sheets update 1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 A1:B2 --values '[[1,2]]'" },
		cwd: dataDir,
		dataDir,
		conv: "ch:701",
	});
	expect(sheetWrite).toContain("forbid_write");
	expect(sheetWrite).toContain("1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789");

	// Read-only attempt on forbidden sheet ID -> allowed
	const sheetRead = projectWriteBlock({
		tool: "bash",
		input: { command: "gog sheets get 1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 A1:B2" },
		cwd: dataDir,
		dataDir,
		conv: "ch:701",
	});
	expect(sheetRead).toBeUndefined();

	// HTTP POST to forbidden URL -> blocked
	const urlWrite = projectWriteBlock({
		tool: "bash",
		input: { command: "curl -s --max-time 10 -X POST -d '{\"a\":1}' https://docs.example.com/prod-sheet/rows" },
		cwd: dataDir,
		dataDir,
		conv: "ch:701",
	});
	expect(urlWrite).toContain("https://docs.example.com/prod-sheet");

	// HTTP GET to forbidden URL -> allowed
	const urlRead = projectWriteBlock({
		tool: "bash",
		input: { command: "curl -s --max-time 10 https://docs.example.com/prod-sheet/rows" },
		cwd: dataDir,
		dataDir,
		conv: "ch:701",
	});
	expect(urlRead).toBeUndefined();
});

test("enforces forbid_write path patterns with allow_write exceptions across file and shell tools", () => {
	const projDir = join(dataDir, "workspace");
	mkdirSync(join(projDir, "prod", "drafts"), { recursive: true });
	writeFileSync(
		join(dataDir, "projects.json"),
		JSON.stringify({
			projects: {
				"ch:702": {
					forbid_write: [`${projDir}/prod/**`, `${projDir}/live.csv`],
					allow_write: [`${projDir}/prod/drafts/**`],
					updated: "2026-12-20T00:00:00Z",
				},
			},
		}),
	);

	// Direct file edit to forbidden path -> blocked
	const editBlocked = projectWriteBlock({
		tool: "edit",
		input: { path: join(projDir, "prod", "master.md") },
		cwd: projDir,
		dataDir,
		conv: "ch:702",
	});
	expect(editBlocked).toContain("forbid_write");

	// Direct file write to allowed exception path -> allowed
	const writeAllowed = projectWriteBlock({
		tool: "write",
		input: { path: join(projDir, "prod", "drafts", "v1.md") },
		cwd: projDir,
		dataDir,
		conv: "ch:702",
	});
	expect(writeAllowed).toBeUndefined();

	// Shell redirect to forbidden file -> blocked
	const shellBlocked = projectWriteBlock({
		tool: "bash",
		input: { command: `echo "row" >> ${join(projDir, "live.csv")}` },
		cwd: projDir,
		dataDir,
		conv: "ch:702",
	});
	expect(shellBlocked).toContain("live.csv");
});

test("reads guards from channels.json and integrates with claude-deny-hook, agy-deny-hook, and extension guard-dotz", async () => {
	const projDir = join(dataDir, "ch-work");
	mkdirSync(projDir, { recursive: true });
	writeFileSync(
		join(dataDir, "channels.json"),
		JSON.stringify({
			work: { "703": "ops-channel" },
			guards: {
				"ch:703": {
					forbid_write: ["SHEET_PROD_999", `${projDir}/locked.md`],
					allow_write: [`${projDir}/draft.md`],
				},
			},
		}),
	);

	const prevConv = process.env.DOTZ_CONV;
	const prevDir = process.env.DOTZ_DIR;
	process.env.DOTZ_CONV = "ch:703";
	process.env.DOTZ_DIR = dataDir;
	try {
		// Claude Code hook (shell)
		expect(denyReason("bun sheet-cli.ts update SHEET_PROD_999", dataDir, projDir)).toContain("SHEET_PROD_999");

		// agy hook (shell + file edit)
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "bun sheet-cli.ts write SHEET_PROD_999" } }, projDir, dataDir)).toContain("SHEET_PROD_999");
		expect(await agyDenyReason({ name: "write_file", args: { Path: join(projDir, "locked.md") } }, projDir, dataDir)).toContain("locked.md");
		expect(await agyDenyReason({ name: "write_file", args: { Path: join(projDir, "draft.md") } }, projDir, dataDir)).toBeUndefined();

		expect(projectWriteBlock({ tool: "bash", input: { command: "bun sheet-cli.ts append SHEET_PROD_999" }, cwd: projDir, dataDir })).toContain("SHEET_PROD_999");
		expect(projectWriteBlock({ tool: "write", input: { path: join(projDir, "locked.md") }, cwd: projDir, dataDir })).toContain("locked.md");
		expect(projectWriteBlock({ tool: "write", input: { path: join(projDir, "draft.md") }, cwd: projDir, dataDir })).toBeUndefined();
	} finally {
		if (prevConv === undefined) delete process.env.DOTZ_CONV;
		else process.env.DOTZ_CONV = prevConv;
		if (prevDir === undefined) delete process.env.DOTZ_DIR;
		else process.env.DOTZ_DIR = prevDir;
	}
});

test("enforced-rules registers project-forbid-write guard", () => {
	const rule = ENFORCED_RULES.find(r => r.id === "project-forbid-write");
	expect(rule).toBeDefined();
	expect(rule!.guard).toContain("hub/project-write-guard.ts");
	expect(rule!.match.test("- forbid_write 대상에는 절대 쓰지 않아요")).toBe(true);
});
