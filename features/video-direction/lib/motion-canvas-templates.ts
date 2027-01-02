export function buildThemeTs(preset: "comic-music" | "editorial-promo"): string {
	const isComic = preset === "comic-music";
	const palette = isComic
		? {
			bgTop: "#FFF7E6",
			bgBottom: "#F5D9A6",
			ink: "#1E1B24",
			cream: "#FFFDF6",
			accent: "#F2B705",
			secondary: "#3B7DC4",
			playhead: "#E63946",
			rimLight: "#FFE099",
			lightTint: "#FFCE7A",
			scrim: "rgba(30, 27, 36, 0.42)",
			keyWhite: "#FFFDF9",
			keyBlack: "#24212D",
			keyActive: "#F2B705",
			keyActiveBlack: "#E86A33",
		}
		: {
			bgTop: "#121722",
			bgBottom: "#1E293B",
			ink: "#0F172A",
			cream: "#F8FAFC",
			accent: "#F59E0B",
			secondary: "#38BDF8",
			playhead: "#EF4444",
			rimLight: "#FDE68A",
			lightTint: "#60A5FA",
			scrim: "rgba(15, 23, 42, 0.54)",
			keyWhite: "#F8FAFC",
			keyBlack: "#1E293B",
			keyActive: "#38BDF8",
			keyActiveBlack: "#F59E0B",
		};
	const outlineWidth = isComic ? 5 : 3;

	return `export const PRESET = ${JSON.stringify(preset)} as const;

export const OUTLINE_WIDTH = ${outlineWidth};

export const PALETTE = ${JSON.stringify(palette, null, "\t")} as const;

export function clamp01(value: number): number {
	return Math.max(0, Math.min(1, value));
}

export function easeOutBack(t: number, overshoot = 1.70158): number {
	const x = clamp01(t);
	const c3 = overshoot + 1;
	return 1 + c3 * Math.pow(x - 1, 3) + overshoot * Math.pow(x - 1, 2);
}

export function easeOutElastic(t: number): number {
	const x = clamp01(t);
	if (x === 0 || x === 1) return x;
	const c4 = (2 * Math.PI) / 3;
	return Math.pow(2, -10 * x) * Math.sin((x * 10 - 0.75) * c4) + 1;
}

export function squashStretch(impact: number, amp = 0.16): { scaleX: number; scaleY: number } {
	const k = clamp01(impact) * amp;
	return {
		scaleX: 1 + k,
		scaleY: Math.max(0.72, 1 / (1 + k)),
	};
}

export function breathe(tSec: number, periodSec = 3.2, amp = 0.022): number {
	const phase = (2 * Math.PI * tSec) / Math.max(0.2, periodSec);
	return 1 + Math.sin(phase) * amp;
}
`;
}

export function buildSafeZonesTs(): string {
	return `export type SafeZoneFormatId = "youtube-16x9" | "reels-9x16" | "shorts-9x16";

export type SafeZoneSpec = {
	format: SafeZoneFormatId;
	label: string;
	width: number;
	height: number;
	top: number;
	bottom: number;
	left: number;
	right: number;
};

export type SafeZoneRect = {
	x: number;
	y: number;
	width: number;
	height: number;
	topPx: number;
	bottomPx: number;
	leftPx: number;
	rightPx: number;
};

export const SAFE_ZONES: Record<SafeZoneFormatId, SafeZoneSpec> = {
	"youtube-16x9": {
		format: "youtube-16x9",
		label: "YouTube 16:9",
		width: 1920,
		height: 1080,
		top: 0.05,
		bottom: 0.12,
		left: 0.05,
		right: 0.05,
	},
	"reels-9x16": {
		format: "reels-9x16",
		label: "Instagram Reels 9:16",
		width: 1080,
		height: 1920,
		top: 0.14,
		bottom: 0.24,
		left: 0.06,
		right: 0.15,
	},
	"shorts-9x16": {
		format: "shorts-9x16",
		label: "YouTube Shorts 9:16",
		width: 1080,
		height: 1920,
		top: 0.14,
		bottom: 0.22,
		left: 0.06,
		right: 0.15,
	},
};

export function getSafeZoneRect(format: SafeZoneFormatId, width: number, height: number): SafeZoneRect {
	const spec = SAFE_ZONES[format] ?? SAFE_ZONES["youtube-16x9"];
	const topPx = Math.round(height * spec.top);
	const bottomPx = Math.round(height * spec.bottom);
	const leftPx = Math.round(width * spec.left);
	const rightPx = Math.round(width * spec.right);
	return {
		x: leftPx,
		y: topPx,
		width: Math.max(1, width - leftPx - rightPx),
		height: Math.max(1, height - topPx - bottomPx),
		topPx,
		bottomPx,
		leftPx,
		rightPx,
	};
}

export function drawSafeZoneOverlay(
	ctx: CanvasRenderingContext2D,
	format: SafeZoneFormatId,
	width: number,
	height: number,
): void {
	const spec = SAFE_ZONES[format] ?? SAFE_ZONES["youtube-16x9"];
	const rect = getSafeZoneRect(format, width, height);
	ctx.save();
	ctx.fillStyle = "rgba(239, 68, 68, 0.26)";
	ctx.fillRect(0, 0, width, rect.topPx);
	ctx.fillRect(0, height - rect.bottomPx, width, rect.bottomPx);
	ctx.fillStyle = "rgba(249, 115, 22, 0.26)";
	ctx.fillRect(0, rect.topPx, rect.leftPx, rect.height);
	ctx.fillRect(width - rect.rightPx, rect.topPx, rect.rightPx, rect.height);
	ctx.strokeStyle = "#84CC16";
	ctx.lineWidth = Math.max(3, Math.round(height / 360));
	ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
	ctx.fillStyle = "#111827";
	ctx.fillRect(rect.x + 12, rect.y + 12, 300, 36);
	ctx.fillStyle = "#ECFCCB";
	ctx.font = "700 18px system-ui, sans-serif";
	ctx.fillText(\`SAFE ZONE · \${spec.label}\`, rect.x + 24, rect.y + 36);
	ctx.restore();
}
`;
}

export function buildSceneHtml(): string {
	return `<!doctype html>
<html lang="ko">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<title>Motion Canvas Hybrid Stage</title>
	<style>
		html, body { margin: 0; padding: 0; background: #000; overflow: hidden; }
		canvas { display: block; }
	</style>
</head>
<body>
	<canvas id="stage"></canvas>
	<script type="module">
		import { renderHybridStage } from "./hybrid-stage.ts";

		const params = new URLSearchParams(location.search);
		const debugSafeZone = params.get("debugSafeZone") === "1";
		const initialFrame = Number(params.get("frame") ?? "0") || 0;

		async function loadImage(src) {
			if (!src) return null;
			return new Promise((resolve) => {
				const img = new Image();
				img.onload = () => resolve(img);
				img.onerror = () => resolve(null);
				img.src = src;
			});
		}

		const cfgRes = await fetch("./project.config.json", { signal: AbortSignal.timeout(15000) });
		const cfg = await cfgRes.json();

		let spectralFrames = [];
		if (cfg.audio?.syncPath) {
			const syncRes = await fetch("./__sync.json", { signal: AbortSignal.timeout(15000) });
			if (syncRes.ok) {
				const syncData = await syncRes.json();
				if (Array.isArray(syncData.spectralFrames)) spectralFrames = syncData.spectralFrames;
			}
		}

		const poses = {};
		const poseEntries = Object.entries(cfg.assets?.characterPoses ?? {});
		for (const [key, rel] of poseEntries) {
			poses[key] = rel ? await loadImage(\`./__asset?p=\${encodeURIComponent(rel)}\`) : null;
		}
		const background = cfg.assets?.backgroundImage
			? await loadImage(\`./__asset?p=\${encodeURIComponent(cfg.assets.backgroundImage)}\`)
			: null;

		const canvas = document.getElementById("stage");
		canvas.width = cfg.width;
		canvas.height = cfg.height;
		const ctx = canvas.getContext("2d");

		const assets = { background, poses };
		window.__mcConfig = cfg;
		window.__mcRenderFrame = (frameIdx, forceDebug) => {
			renderHybridStage(ctx, cfg, assets, frameIdx, spectralFrames, {
				debugSafeZone: forceDebug ?? debugSafeZone,
			});
		};
		window.__mcCaptureBatch = async (indices, forceDebug) => {
			for (const idx of indices) {
				window.__mcRenderFrame(idx, forceDebug);
				const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
				const res = await fetch(\`/frame/\${idx}\`, { method: "POST", body: blob, signal: AbortSignal.timeout(15000) });
				if (!res.ok) throw new Error(\`frame \${idx} upload failed: \${res.status}\`);
			}
			return indices.length;
		};
		window.__mcRenderFrame(initialFrame, debugSafeZone);
		window.__mcReady = true;
	</script>
</body>
</html>
`;
}

export function buildRenderAsideTs(): string {
	return `import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";

const PROJECT_DIR = import.meta.dir;
const cfg = JSON.parse(readFileSync(join(PROJECT_DIR, "project.config.json"), "utf8")) as {
	width: number;
	height: number;
	fps: number;
	audio: { path: string; clipStartSec: number; clipDurationSec: number; syncPath: string; preserveMaster: boolean };
};

const args = process.argv.slice(2);
const isPilot = args.includes("--pilot");
const debugSafeZone = args.includes("--debug-safe-zone");
const outArgIdx = args.indexOf("--out");
const outPath = resolve(PROJECT_DIR, outArgIdx >= 0 && args[outArgIdx + 1] ? args[outArgIdx + 1]! : "out/render.mp4");
const framesDir = join(PROJECT_DIR, ".render-frames");
mkdirSync(framesDir, { recursive: true });
mkdirSync(dirname(outPath), { recursive: true });

const totalFrames = Math.max(1, Math.round(cfg.audio.clipDurationSec * cfg.fps));
const frameIndices = isPilot
	? [0, Math.floor(totalFrames / 2), Math.max(0, totalFrames - 1)]
	: Array.from({ length: totalFrames }, (_, i) => i);

const transpiler = new Bun.Transpiler({ loader: "ts" });
const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".ts": "application/javascript; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".webp": "image/webp",
};

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(req) {
		const url = new URL(req.url);
		if (req.method === "POST" && url.pathname.startsWith("/frame/")) {
			const idx = Number(url.pathname.slice("/frame/".length));
			if (!Number.isInteger(idx) || idx < 0) return new Response("bad index", { status: 400 });
			const bytes = new Uint8Array(await req.arrayBuffer());
			const fileName = isPilot
				? \`pilot-frame-\${String(idx).padStart(6, "0")}.png\`
				: \`frame-\${String(idx).padStart(6, "0")}.png\`;
			const target = join(framesDir, fileName);
			const tmpPath = \`\${target}.tmp\`;
			writeFileSync(tmpPath, bytes);
			renameSync(tmpPath, target);
			return new Response("ok");
		}
		if (url.pathname === "/__sync.json" && cfg.audio.syncPath) {
			const syncAbs = resolve(PROJECT_DIR, cfg.audio.syncPath);
			if (existsSync(syncAbs)) return new Response(Bun.file(syncAbs));
			return new Response("{}", { status: 404 });
		}
		if (url.pathname === "/__asset") {
			const rel = url.searchParams.get("p") ?? "";
			const assetAbs = resolve(PROJECT_DIR, rel);
			if (rel && existsSync(assetAbs)) return new Response(Bun.file(assetAbs));
			return new Response("not found", { status: 404 });
		}
		const relPath = url.pathname === "/" ? "scene.html" : url.pathname.replace(/^\\/+/, "");
		const filePath = resolve(PROJECT_DIR, relPath);
		if (!filePath.startsWith(PROJECT_DIR) || !existsSync(filePath)) {
			return new Response("not found", { status: 404 });
		}
		const ext = extname(filePath).toLowerCase();
		if (ext === ".ts") {
			const js = transpiler.transformSync(readFileSync(filePath, "utf8"));
			return new Response(js, { headers: { "content-type": MIME[".ts"]! } });
		}
		return new Response(Bun.file(filePath), {
			headers: { "content-type": MIME[ext] ?? "application/octet-stream" },
		});
	},
});

async function runAsideRepl(script: string): Promise<string> {
	const proc = Bun.spawn(["aside", "repl", "--eval", script], {
		stdout: "pipe",
		stderr: "pipe",
		timeout: 300_000,
		killSignal: "SIGTERM",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (exitCode !== 0) {
		throw new Error(\`aside repl failed (exit \${exitCode}): \${stderr.trim() || stdout.trim()}\`);
	}
	return stdout;
}

const sceneUrl = \`http://127.0.0.1:\${server.port}/scene.html?debugSafeZone=\${debugSafeZone ? "1" : "0"}\`;
const batchSize = 30;
const batches: number[][] = [];
for (let i = 0; i < frameIndices.length; i += batchSize) {
	batches.push(frameIndices.slice(i, i + batchSize));
}

const asideScript = \`
const tab = await openTab(\${JSON.stringify(sceneUrl)}, { active: false });
try {
	await evalInTab(tab.id, "new Promise((ok, err) => { const t0 = Date.now(); const tick = () => window.__mcReady ? ok(true) : (Date.now() - t0 > 30000 ? err(new Error('ready timeout')) : setTimeout(tick, 50)); tick(); })");
	const batches = \${JSON.stringify(batches)};
	for (const batch of batches) {
		await evalInTab(tab.id, "window.__mcCaptureBatch(" + JSON.stringify(batch) + ", " + \${JSON.stringify(debugSafeZone)} + ")");
	}
} finally {
	await closeTab(tab.id);
}
\`;

try {
	await runAsideRepl(asideScript);
	if (isPilot) {
		console.log(\`Pilot 3-frame PNGs saved in \${framesDir}\`);
	} else {
		const ffmpegArgs = [
			"ffmpeg",
			"-hide_banner",
			"-loglevel",
			"error",
			"-y",
			"-framerate",
			String(cfg.fps),
			"-i",
			join(framesDir, "frame-%06d.png"),
		];
		const audioAbs = cfg.audio.path ? resolve(PROJECT_DIR, cfg.audio.path) : "";
		if (audioAbs && existsSync(audioAbs)) {
			ffmpegArgs.push("-ss", String(cfg.audio.clipStartSec), "-t", String(cfg.audio.clipDurationSec), "-i", audioAbs);
		}
		ffmpegArgs.push(
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
			"-crf",
			"18",
			"-movflags",
			"+faststart",
		);
		if (audioAbs && existsSync(audioAbs)) {
			ffmpegArgs.push("-c:a", "aac", "-b:a", "192k", "-shortest");
		}
		ffmpegArgs.push(outPath);
		const ff = Bun.spawnSync(ffmpegArgs, { stdout: "pipe", stderr: "pipe", timeout: 180_000 });
		if (ff.exitCode !== 0) {
			throw new Error(\`ffmpeg encode failed: \${Buffer.from(ff.stderr).toString("utf8")}\`);
		}
		rmSync(framesDir, { recursive: true, force: true });
		console.log(\`Rendered \${totalFrames} frames -> \${outPath}\`);
	}
} finally {
	server.stop(true);
}
`;
}
