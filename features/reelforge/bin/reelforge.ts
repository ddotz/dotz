#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { dispatchCli, parseCliArgs, type CliDeps } from "../lib/cli.ts";
import { buildExtraPath, createLiveExec, resolveDataDir, resolveRepoRoot } from "../lib/paths.ts";

function liveDeps(): CliDeps {
	const extraPath = buildExtraPath();
	return {
		dataDir: resolveDataDir(),
		repoRoot: resolveRepoRoot(import.meta.dir),
		env: { ...process.env, PATH: extraPath },
		exec: createLiveExec(extraPath),
		which: bin => !!Bun.which(bin, { PATH: extraPath }),
		exists: p => existsSync(p),
	};
}

if (import.meta.main) {
	const argv = process.argv.slice(2);
	const { flags } = parseCliArgs(argv);
	const asJson = flags.json === true || flags.json === "true";
	const out = await dispatchCli(argv, liveDeps());
	if (asJson) {
		console.log(JSON.stringify(out.json, null, 2));
	} else if (out.lines.length > 0) {
		console.log(out.lines.join("\n"));
	}
	process.exit(out.code);
}
