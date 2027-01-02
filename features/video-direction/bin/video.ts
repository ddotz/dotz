#!/usr/bin/env bun
import { dispatchVideoCli } from "../lib/cli.ts";
import { resolveDataDir, resolveRepoRoot } from "../lib/store.ts";

if (import.meta.main) {
	const out = await dispatchVideoCli(process.argv.slice(2), {
		dataDir: resolveDataDir(),
		repoRoot: resolveRepoRoot(import.meta.dir),
	});
	if (out.asJson) {
		console.log(JSON.stringify(out.json, null, 2));
	} else if (out.lines.length > 0) {
		console.log(out.lines.join("\n"));
	}
	process.exit(out.code);
}
