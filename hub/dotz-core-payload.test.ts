import { expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { harnessInstructions } from "./done-gate.ts";

const PAYLOAD = join(import.meta.dir, "..", "vendor", "dotz-core");
const RELATIVE_IMPORT_RE = /(?:from\s+|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/g;

function walkAdapters(dir = "adapters"): { files: string[]; symlinks: string[] } {
	const files: string[] = [];
	const symlinks: string[] = [];
	for (const entry of readdirSync(join(PAYLOAD, dir), { withFileTypes: true })) {
		const rel = `${dir}/${entry.name}`;
		if (entry.isSymbolicLink()) {
			symlinks.push(rel);
			continue;
		}
		if (entry.isDirectory()) {
			const nested = walkAdapters(rel);
			files.push(...nested.files);
			symlinks.push(...nested.symlinks);
		} else if (entry.isFile()) {
			files.push(rel);
		}
	}
	return { files, symlinks };
}

function resolvesInsidePayload(from: string, spec: string): boolean {
	const base = join(PAYLOAD, dirname(from), spec);
	const rel = relative(PAYLOAD, base);
	if (rel === ".." || rel.startsWith(`..${sep}`)) return false;
	return [base, `${base}.ts`, join(base, "index.ts")].some(p => existsSync(p) && lstatSync(p).isFile());
}

test("vendor/dotz-core has valid manifests, SHIPPED_FROM marker, no bundled skills or agents, and clean instructions", () => {
	expect(existsSync(join(PAYLOAD, "SHIPPED_FROM"))).toBe(true);
	expect(readFileSync(join(PAYLOAD, "SHIPPED_FROM"), "utf8").trim().length).toBeGreaterThan(0);

	const manifest = JSON.parse(readFileSync(join(PAYLOAD, ".claude-plugin", "plugin.json"), "utf8"));
	expect(manifest).toMatchObject({
		name: "dotz-core",
		hooks: "./adapters/claude/hooks.json",
	});
	expect(manifest.agents).toBeUndefined();

	for (const jsonRel of ["adapters/claude/hooks.json", "adapters/agy/plugin.json", "adapters/agy/hooks.json"]) {
		const parsed = JSON.parse(readFileSync(join(PAYLOAD, jsonRel), "utf8"));
		expect(typeof parsed).toBe("object");
		expect(parsed).not.toBeNull();
	}

	expect(existsSync(join(PAYLOAD, "skills"))).toBe(false);
	expect(existsSync(join(PAYLOAD, "agents"))).toBe(false);
	expect(existsSync(join(PAYLOAD, "adapters", "claude", "agents"))).toBe(false);

	const instructions = harnessInstructions(PAYLOAD);
	expect(instructions).toContain("# Autonomous Execution");
	expect(instructions).toContain("# Orchestrator rules");
	expect(instructions).not.toContain("alwaysApply");
	expect(instructions).not.toContain("skill://<name>");
});

test("vendor/dotz-core/adapters contains no symlinks and every relative import resolves inside the payload", () => {
	const { files, symlinks } = walkAdapters();
	expect(symlinks).toEqual([]);

	const tsFiles = files.filter(f => f.endsWith(".ts")).sort();
	expect(tsFiles.length).toBeGreaterThan(0);

	const broken: string[] = [];
	for (const file of tsFiles) {
		const text = readFileSync(join(PAYLOAD, file), "utf8");
		for (const match of text.matchAll(RELATIVE_IMPORT_RE)) {
			const spec = match[1]!;
			if (!resolvesInsidePayload(file, spec)) broken.push(`${file} -> ${spec}`);
		}
	}
	expect(broken).toEqual([]);
});
