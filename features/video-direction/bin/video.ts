#!/usr/bin/env bun
import { dispatchVideoCli, parseVideoArgs } from "../lib/cli.ts";
import { resolveDataDir, resolveRepoRoot } from "../lib/store.ts";

if (import.meta.main) {
	const argv = process.argv.slice(2);
	const { flags } = parseVideoArgs(argv);
	const asJson = flags.json === true || flags.json === "true";
	const out = await dispatchVideoCli(argv, {
		dataDir: resolveDataDir(),
		repoRoot: resolveRepoRoot(import.meta.dir),
	});
	if (asJson) {
		console.log(JSON.stringify(out.json, null, 2));
	} else if (out.lines.length > 0) {
		console.log(out.lines.join("\n"));
	}
	process.exit(out.code);
}
