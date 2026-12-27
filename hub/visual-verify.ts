import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getSpace, SpaceError, SPACES_DIR } from "./spaces.ts";
import { injectSpaceBridge } from "./spaces-serve.ts";

export type VisualViolation = {
	rule: string;
	label?: string;
	at?: string[];
	selector: string;
	value: string;
};

export type VisualVerifyResult = {
	ok: boolean;
	blocked?: boolean;
	reason?: string;
	score: number | null;
	violations: VisualViolation[];
	counts: Record<string, number>;
	notes?: string[];
	shots: string[];
};

const CHECK_SCRIPT = join(import.meta.dir, "..", "features", "output-design", "bin", "check.ts");
const DEFAULT_TIMEOUT_MS = 20_000;

function listShots(shotsDir?: string): string[] {
	if (!shotsDir || !existsSync(shotsDir)) return [];
	try {
		return readdirSync(shotsDir)
			.filter(f => f.endsWith(".png"))
			.sort()
			.map(f => join(shotsDir, f));
	} catch (err) {
		void err;
		return [];
	}
}

export async function verifyVisualUrl(
	url: string,
	opts?: { shotsDir?: string; timeoutMs?: number },
): Promise<VisualVerifyResult> {
	if (!existsSync(CHECK_SCRIPT)) {
		return {
			ok: true,
			blocked: true,
			reason: "output-design check script not found",
			score: null,
			violations: [],
			counts: {},
			shots: [],
		};
	}
	const args = ["bun", CHECK_SCRIPT, url, "--json"];
	if (opts?.shotsDir) args.push("--shots", opts.shotsDir);
	const timeoutMs = Math.max(1_000, Math.min(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS, 60_000));
	try {
		const proc = Bun.spawn(args, {
			stdout: "pipe",
			stderr: "pipe",
			timeout: timeoutMs,
			killSignal: "SIGKILL",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		const trimmed = stdout.trim();
		const shots = listShots(opts?.shotsDir);
		if (!trimmed) {
			return {
				ok: true,
				blocked: true,
				reason: stderr.trim() || `visual check exited ${exitCode}`,
				score: null,
				violations: [],
				counts: {},
				shots,
			};
		}
		const parsed = JSON.parse(trimmed) as {
			blocked?: boolean;
			why?: string;
			score?: number;
			violations?: VisualViolation[];
			counts?: Record<string, number>;
			notes?: string[];
		};
		if (parsed.blocked || exitCode === 3) {
			return {
				ok: true,
				blocked: true,
				reason: parsed.why || stderr.trim() || "visual check blocked",
				score: null,
				violations: [],
				counts: {},
				shots,
			};
		}
		const violations = Array.isArray(parsed.violations) ? parsed.violations : [];
		return {
			ok: exitCode === 0 && violations.length === 0,
			blocked: false,
			score: typeof parsed.score === "number" ? parsed.score : null,
			violations,
			counts: parsed.counts && typeof parsed.counts === "object" ? parsed.counts : {},
			...(Array.isArray(parsed.notes) ? { notes: parsed.notes } : {}),
			shots,
		};
	} catch (err) {
		return {
			ok: true,
			blocked: true,
			reason: err instanceof Error ? err.message : String(err),
			score: null,
			violations: [],
			counts: {},
			shots: listShots(opts?.shotsDir),
		};
	}
}

function injectPreviewStateBootstrap(html: string, id: string, state: unknown): string {
	const safeId = JSON.stringify(id).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
	const safeState = JSON.stringify(state).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
	const stub = `<script>(function(){var ID=${safeId},ST=${safeState};addEventListener("message",function(e){var d=e.data;if(!d||d.source!=="dotz-space"||d.id!==ID)return;if(d.kind==="get-state"&&d.reqId){window.postMessage({source:"dotz-space",id:ID,reqId:d.reqId,ok:true,state:ST},"*");}else if(d.kind==="ready"){window.postMessage({source:"dotz-space",id:ID,kind:"state",state:ST},"*");}});})();</script>`;
	const headOpen = /<head\b[^>]*>/i.exec(html);
	if (headOpen && headOpen.index !== undefined) {
		const at = headOpen.index + headOpen[0].length;
		return html.slice(0, at) + stub + html.slice(at);
	}
	return stub + html;
}

export async function verifySpaceVisual(
	dataDir: string,
	id: string,
	opts?: { theme?: string; shotsDir?: string; timeoutMs?: number },
): Promise<VisualVerifyResult> {
	const space = getSpace(dataDir, id);
	if (!space) throw new SpaceError("스페이스를 찾지 못했어요", 404);
	const bridged = injectSpaceBridge(space.html, space.meta.id, { theme: opts?.theme, initialState: space.state });
	const page = injectPreviewStateBootstrap(bridged, space.meta.id, space.state);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			return new Response(page, {
				headers: {
					"Content-Type": "text/html; charset=utf-8",
					"Cache-Control": "no-store",
				},
			});
		},
	});
	try {
		return await verifyVisualUrl(`http://127.0.0.1:${server.port}/`, {
			shotsDir: opts?.shotsDir,
			timeoutMs: opts?.timeoutMs,
		});
	} finally {
		server.stop(true);
	}
}

const isTestProcess = () =>
	process.env.NODE_ENV === "test" ||
	process.env.BUN_TEST === "1" ||
	process.argv.some(a => a === "test" || a.endsWith(".test.ts"));

export async function autoVerifyCustomSpaceVisual(
	dataDir: string,
	id: string,
	opts?: { isAgent?: boolean; explicitVisual?: boolean; timeoutMs?: number },
): Promise<VisualVerifyResult | undefined> {
	if (opts?.explicitVisual === false || process.env.DOTZ_SKIP_AUTO_VISUAL === "1") return undefined;
	if (opts?.explicitVisual !== true && (!opts?.isAgent || isTestProcess())) return undefined;
	const shotsDir = join(dataDir, SPACES_DIR, id, "verify-shots");
	try { rmSync(shotsDir, { recursive: true, force: true }); mkdirSync(shotsDir, { recursive: true }); } catch (err) { void err; }
	const res = await verifySpaceVisual(dataDir, id, { shotsDir, timeoutMs: opts?.timeoutMs ?? 15_000 });
	return { ...res, violations: res.violations.slice(0, 12) };
}
