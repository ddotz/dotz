import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import {
	buildRemotionDepthParallaxComponent,
	buildRemotionDepthShaderModule,
	buildWebglPreviewHtml,
} from "./compose-webgl-shader.ts";
import { evaluateCompose25dFrame } from "./compose25d-eval.ts";
import {
	createCompose25dTemplate,
	lintCompose25dSpec,
	loadCompose25dSpec,
	resolveCanvasSize,
	resolveSpecAssetPath,
	type Compose25dLintReport,
	type Compose25dRenderer,
	type Compose25dSpec,
} from "./compose25d-spec.ts";
import { buildCompose25dFrameSvg, type LoadedImageAsset } from "./compose25d-svg.ts";
import { resolveDepthPythonPath } from "./depth-map.ts";
import { buildExtraPath, readStreamBounded, runMediaCommand, writeAtomic, writeAtomicBuffer } from "./store.ts";
import type { SyncAnalysisResult } from "./sync.ts";

export { createCompose25dTemplate, evaluateCompose25dFrame, lintCompose25dSpec, loadCompose25dSpec };
export type { Compose25dLintReport, Compose25dRenderer, Compose25dSpec };

const DEPTH_RENDER_SCRIPT = join(import.meta.dir, "compose-depth-render.py");

export type RenderCompose25dOptions = {
	outPath: string;
	baseDir?: string;
	audioPath?: string;
	syncMapPath?: string;
	pilot?: boolean;
	crf?: number;
	renderer?: Compose25dRenderer;
	pythonPath?: string;
	dataDir?: string;
};

export type RenderCompose25dResult = {
	ok: true;
	pilot: boolean;
	rendererUsed: "depth-parallax" | "svg";
	outPath: string;
	pilotFrames?: string[];
	width: number;
	height: number;
	fps: number;
	durationSec: number;
	frameCount: number;
	renderMs: number;
	audioAttached: boolean;
	warnings?: string[];
	summaryLines: string[];
};

export type DepthRenderProbeResult = {
	available: boolean;
	pythonPath: string;
	mlx: boolean;
	reason?: string;
};

export type ExportRemotionResult = {
	ok: true;
	outDir: string;
	files: string[];
	summaryLines: string[];
};

function probePngDimensions(buf: Buffer): { width: number; height: number } | null {
	if (buf.length < 24) return null;
	if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
	return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function probeJpegDimensions(buf: Buffer): { width: number; height: number } | null {
	if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
	let offset = 2;
	while (offset + 9 < buf.length) {
		if (buf[offset] !== 0xff) break;
		const marker = buf[offset + 1]!;
		const segLen = buf.readUInt16BE(offset + 2);
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
			return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
		}
		if (segLen < 2) break;
		offset += 2 + segLen;
	}
	return null;
}

function mimeForExt(ext: string): string {
	const low = ext.toLowerCase();
	if (low === ".jpg" || low === ".jpeg") return "image/jpeg";
	if (low === ".webp") return "image/webp";
	if (low === ".svg") return "image/svg+xml";
	return "image/png";
}

function loadImageAssets(spec: Compose25dSpec, baseDir: string): Map<string, LoadedImageAsset> {
	const map = new Map<string, LoadedImageAsset>();
	const paths = new Set<string>();
	for (const p of spec.planes) paths.add(p.path);
	for (const ch of spec.characters ?? []) {
		for (const v of Object.values(ch.variants)) {
			if (v) paths.add(v);
		}
	}

	const { width: fallbackW, height: fallbackH } = resolveCanvasSize(spec);
	for (const raw of paths) {
		const absPath = resolveSpecAssetPath(raw, baseDir);
		const buf = readFileSync(absPath);
		const ext = extname(absPath).toLowerCase();
		const dims =
			ext === ".png"
				? probePngDimensions(buf)
				: ext === ".jpg" || ext === ".jpeg"
					? probeJpegDimensions(buf)
					: null;
		const dataUri = `data:${mimeForExt(ext)};base64,${buf.toString("base64")}`;
		map.set(raw, {
			absPath,
			dataUri,
			width: dims?.width ?? fallbackW,
			height: dims?.height ?? fallbackH,
		});
	}
	return map;
}

function pickFontConfig(fontFiles?: string[]): { fontFiles: string[]; loadSystemFonts: boolean; family: string } {
	const custom = (fontFiles ?? []).filter(p => existsSync(p));
	if (custom.length > 0) {
		return { fontFiles: custom, loadSystemFonts: false, family: "Paperlogy, Pretendard, AppleGothic, sans-serif" };
	}
	const fastKo = "/System/Library/Fonts/Supplemental/AppleGothic.ttf";
	if (existsSync(fastKo)) {
		return { fontFiles: [fastKo], loadSystemFonts: false, family: "AppleGothic, sans-serif" };
	}
	return { fontFiles: [], loadSystemFonts: true, family: "Apple SD Gothic Neo, sans-serif" };
}

function loadOptionalSyncMap(path: string | undefined, baseDir: string): Partial<SyncAnalysisResult> | null {
	if (!path) return null;
	const abs = resolveSpecAssetPath(path, baseDir);
	if (!existsSync(abs)) return null;
	return JSON.parse(readFileSync(abs, "utf8")) as Partial<SyncAnalysisResult>;
}

function preBlurAssetIfNeeded(
	ResvgCtor: typeof import("@resvg/resvg-js").Resvg,
	asset: LoadedImageAsset,
	blurPx: number,
): LoadedImageAsset {
	if (blurPx <= 0.05) return asset;
	const w = Math.max(1, asset.width);
	const h = Math.max(1, asset.height);
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><filter id="b" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="${blurPx.toFixed(2)}"/></filter></defs><image href="${asset.dataUri}" width="${w}" height="${h}" filter="url(#b)"/></svg>`;
	const png = new ResvgCtor(svg, { fitTo: { mode: "width", value: w } }).render().asPng();
	return {
		absPath: asset.absPath,
		dataUri: `data:image/png;base64,${Buffer.from(png).toString("base64")}`,
		width: w,
		height: h,
	};
}

function preBakePlaneDepthBlurs(
	spec: Compose25dSpec,
	assets: Map<string, LoadedImageAsset>,
	ResvgCtor: typeof import("@resvg/resvg-js").Resvg,
): Set<string> {
	const preBakedIds = new Set<string>();
	const focalZ = spec.camera?.focalZ ?? 1.0;
	const maxBlur = spec.camera?.depthBlurMaxPx ?? 4.5;
	for (const p of spec.planes) {
		const blurPx =
			p.blurPx !== undefined
				? Math.max(0, p.blurPx)
				: p.z > focalZ + 0.2
					? Math.min(maxBlur, Math.max(0, (p.z - focalZ - 0.2) * 2.2))
					: 0;
		if (blurPx <= 0.05) continue;
		const src = assets.get(p.path);
		if (!src) continue;
		assets.set(`plane:${p.id}`, preBlurAssetIfNeeded(ResvgCtor, src, blurPx));
		preBakedIds.add(p.id);
	}
	return preBakedIds;
}

export async function probeDepthRenderPython(opts: {
	dataDir?: string;
	pythonPath?: string;
	timeoutMs?: number;
} = {}): Promise<DepthRenderProbeResult> {
	const pythonPath = opts.pythonPath ? resolve(opts.pythonPath) : resolveDepthPythonPath(opts.dataDir);
	if (pythonPath.includes("/") && !existsSync(pythonPath)) {
		return {
			available: false,
			pythonPath,
			mlx: false,
			reason: `Python 실행 파일을 찾을 수 없어요: ${pythonPath}`,
		};
	}
	let res: Awaited<ReturnType<typeof runMediaCommand>>;
	try {
		res = await runMediaCommand([pythonPath, DEPTH_RENDER_SCRIPT, "--spec-json", "probe", "--probe"], {
			timeoutMs: opts.timeoutMs ?? 10_000,
		});
	} catch (err) {
		return {
			available: false,
			pythonPath,
			mlx: false,
			reason: err instanceof Error ? err.message : String(err),
		};
	}
	if (res.exitCode === 0) {
		try {
			const parsed = JSON.parse(res.stdout.trim()) as { ok?: boolean; mlx?: boolean };
			if (parsed.ok) {
				return { available: true, pythonPath, mlx: Boolean(parsed.mlx) };
			}
		} catch (err) {
			return {
				available: false,
				pythonPath,
				mlx: false,
				reason: `프로브 응답 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}
	return {
		available: false,
		pythonPath,
		mlx: false,
		reason: (res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`).slice(0, 240),
	};
}

function buildFfmpegRawArgs(opts: {
	width: number;
	height: number;
	fps: number;
	absOut: string;
	absAudio?: string;
	crf: number;
}): string[] {
	const args: string[] = [
		"ffmpeg",
		"-y",
		"-hide_banner",
		"-loglevel",
		"error",
		"-f",
		"rawvideo",
		"-pix_fmt",
		"rgba",
		"-s",
		`${opts.width}x${opts.height}`,
		"-r",
		String(opts.fps),
		"-i",
		"pipe:0",
	];
	if (opts.absAudio) {
		args.push("-i", opts.absAudio, "-c:a", "aac", "-b:a", "192k", "-shortest");
	}
	args.push(
		"-c:v",
		"libx264",
		"-pix_fmt",
		"yuv420p",
		"-crf",
		String(opts.crf),
		"-preset",
		"fast",
		"-movflags",
		"+faststart",
		opts.absOut,
	);
	return args;
}

async function renderCompose25dDepthParallax(params: {
	spec: Compose25dSpec;
	opts: RenderCompose25dOptions;
	baseDir: string;
	width: number;
	height: number;
	totalFrames: number;
	sync: Partial<SyncAnalysisResult> | null;
	pythonPath: string;
	mlx: boolean;
	startMs: number;
	warnings: string[];
}): Promise<RenderCompose25dResult> {
	const { spec, opts, baseDir, width, height, totalFrames, sync, pythonPath, mlx, startMs, warnings } = params;
	const absOut = resolve(opts.outPath);
	const pilotDir = opts.pilot ? (extname(absOut).toLowerCase() === ".mp4" ? dirname(absOut) : absOut) : "";
	const pilotTargets = opts.pilot
		? [
				{ frame: Math.min(totalFrames - 1, Math.round(totalFrames * 0.12)), outPath: join(pilotDir, "pilot-start.png") },
				{ frame: Math.min(totalFrames - 1, Math.round(totalFrames * 0.5)), outPath: join(pilotDir, "pilot-mid.png") },
				{ frame: Math.min(totalFrames - 1, Math.round(totalFrames * 0.88)), outPath: join(pilotDir, "pilot-end.png") },
			]
		: [];
	const frameIndices = opts.pilot ? pilotTargets.map(t => t.frame) : Array.from({ length: totalFrames }, (_, i) => i);

	const planeAssets = spec.planes.map(p => ({
		id: p.id,
		absPath: resolveSpecAssetPath(p.path, baseDir),
		absDepthMap: p.depthMap ? resolveSpecAssetPath(p.depthMap, baseDir) : undefined,
	}));
	const charAssets = new Set<string>();
	for (const ch of spec.characters ?? []) {
		for (const v of Object.values(ch.variants)) {
			if (v) charAssets.add(resolveSpecAssetPath(v, baseDir));
		}
	}

	const frames = frameIndices.map(frame => {
		const st = evaluateCompose25dFrame(spec, frame, sync);
		return {
			...st,
			planes: st.planes.map(p => ({
				...p,
				absPath: resolveSpecAssetPath(p.path, baseDir),
				absDepthMap: p.depthMap ? resolveSpecAssetPath(p.depthMap, baseDir) : undefined,
			})),
			characters: st.characters.map(c => ({
				...c,
				absVariantPath: resolveSpecAssetPath(c.variantPath, baseDir),
			})),
		};
	});

	const jobPath = join(
		tmpdir(),
		`dotz-depth-job-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`,
	);
	writeAtomic(
		jobPath,
		JSON.stringify({
			width,
			height,
			fps: spec.fps,
			atmosphere: spec.atmosphere ?? {},
			subtitles: spec.subtitles ?? {},
			planeAssets,
			characterAssets: [...charAssets],
			pilotTargets,
			frames,
		}),
	);

	try {
		if (opts.pilot) {
			mkdirSync(pilotDir, { recursive: true });
			const res = await runMediaCommand(
				[pythonPath, DEPTH_RENDER_SCRIPT, "--spec-json", jobPath, "--pilot-dir", pilotDir],
				{ timeoutMs: 120_000 },
			);
			if (res.exitCode !== 0) {
				throw new Error(`깊이 패럴랙스 파일럿 렌더 실패 (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`);
			}
			const pilotFrames = pilotTargets.map(t => t.outPath);
			const renderMs = Date.now() - startMs;
			return {
				ok: true,
				pilot: true,
				rendererUsed: "depth-parallax",
				outPath: pilotDir,
				pilotFrames,
				width,
				height,
				fps: spec.fps,
				durationSec: spec.durationSec,
				frameCount: pilotFrames.length,
				renderMs,
				audioAttached: false,
				warnings: warnings.length > 0 ? warnings : undefined,
				summaryLines: [
					`2.5D 깊이 패럴랙스 파일럿 3프레임 렌더 완료 (${width}x${height}, ${mlx ? "MLX" : "NumPy"}, ${renderMs}ms)`,
					...pilotFrames.map(f => `[file] ${f}`),
				],
			};
		}

		const extraPath = buildExtraPath();
		if (!Bun.which("ffmpeg", { PATH: extraPath })) {
			throw new Error("ffmpeg를 찾을 수 없어요 (brew install ffmpeg)");
		}
		mkdirSync(dirname(absOut), { recursive: true });
		const rawAudio = opts.audioPath ?? spec.audioPath;
		const absAudio = rawAudio ? resolveSpecAssetPath(rawAudio, baseDir) : undefined;
		if (absAudio && !existsSync(absAudio)) {
			throw new Error(`오디오 파일을 찾을 수 없어요: ${absAudio}`);
		}
		const crf = Math.max(12, Math.min(28, Math.round(opts.crf ?? 18)));
		const ffmpegArgs = buildFfmpegRawArgs({ width, height, fps: spec.fps, absOut, absAudio, crf });

		const pyProc = Bun.spawn([pythonPath, DEPTH_RENDER_SCRIPT, "--spec-json", jobPath], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, PATH: extraPath },
			timeout: 300_000,
			killSignal: "SIGTERM",
		});
		const ffProc = Bun.spawn(ffmpegArgs, {
			stdin: "pipe",
			stdout: "ignore",
			stderr: "pipe",
			env: { ...process.env, PATH: extraPath },
			timeout: 300_000,
			killSignal: "SIGTERM",
		});

		const pyStderrPromise = readStreamBounded(pyProc.stderr, 256 * 1024);
		const ffStderrPromise = readStreamBounded(ffProc.stderr, 256 * 1024);

		const reader = pyProc.stdout.getReader();
		let chunkCount = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value && value.byteLength > 0) {
					ffProc.stdin.write(value);
					chunkCount++;
					if (chunkCount % 16 === 0) {
						await ffProc.stdin.flush();
					}
				}
			}
			await ffProc.stdin.end();
		} catch (err) {
			pyProc.kill("SIGTERM");
			ffProc.kill("SIGTERM");
			throw err;
		} finally {
			reader.releaseLock();
		}

		const [pyExit, ffExit, pyErr, ffErr] = await Promise.all([
			pyProc.exited,
			ffProc.exited,
			pyStderrPromise,
			ffStderrPromise,
		]);
		if (pyExit !== 0) {
			throw new Error(`깊이 패럴랙스 렌더러 실패 (exit ${pyExit}): ${pyErr.trim() || "원인 미상"}`);
		}
		if (ffExit !== 0) {
			throw new Error(`ffmpeg 깊이 패럴랙스 인코딩 실패 (exit ${ffExit}): ${ffErr.trim() || "원인 미상"}`);
		}

		const renderMs = Date.now() - startMs;
		return {
			ok: true,
			pilot: false,
			rendererUsed: "depth-parallax",
			outPath: absOut,
			width,
			height,
			fps: spec.fps,
			durationSec: spec.durationSec,
			frameCount: totalFrames,
			renderMs,
			audioAttached: Boolean(absAudio),
			warnings: warnings.length > 0 ? warnings : undefined,
			summaryLines: [
				`2.5D 깊이 패럴랙스 렌더 완료: ${absOut} (${width}x${height} @ ${spec.fps}fps, ${totalFrames}프레임, ${mlx ? "MLX" : "NumPy"}, ${renderMs}ms${absAudio ? ", 오디오 합본" : ""})`,
				`[file] ${absOut}`,
			],
		};
	} finally {
		rmSync(jobPath, { force: true });
	}
}

export async function renderCompose25d(
	spec: Compose25dSpec,
	opts: RenderCompose25dOptions,
): Promise<RenderCompose25dResult> {
	const baseDir = opts.baseDir ?? process.cwd();
	const lint = lintCompose25dSpec(spec, { baseDir, checkFiles: true });
	if (!lint.ok) {
		throw new Error(`2.5D 씬 린트 실패:\n${lint.summaryLines.join("\n")}`);
	}

	const startMs = Date.now();
	const { width, height } = resolveCanvasSize(spec);
	const totalFrames = Math.max(2, Math.round(spec.durationSec * spec.fps));
	const sync = loadOptionalSyncMap(opts.syncMapPath ?? spec.syncMapPath, baseDir);
	const warnings: string[] = [];

	const requestedRenderer: Compose25dRenderer = opts.renderer ?? spec.renderer ?? "auto";
	const hasDepthPlane = spec.planes.some(p => Boolean(p.depthMap));
	const wantsDepthParallax = requestedRenderer === "depth-parallax" || (requestedRenderer === "auto" && hasDepthPlane);

	if (wantsDepthParallax) {
		const probe = await probeDepthRenderPython({ dataDir: opts.dataDir, pythonPath: opts.pythonPath });
		if (probe.available) {
			return renderCompose25dDepthParallax({
				spec,
				opts,
				baseDir,
				width,
				height,
				totalFrames,
				sync,
				pythonPath: probe.pythonPath,
				mlx: probe.mlx,
				startMs,
				warnings,
			});
		}
		if (requestedRenderer === "depth-parallax") {
			throw new Error(
				`depth-parallax 렌더러에 필요한 Python Pillow/NumPy 환경이 없어요 (${probe.reason ?? "미설치"}). ` +
					"`python3 -m pip install pillow numpy` 또는 `video.ts engines setup depth`를 실행하세요",
			);
		}
		warnings.push(
			`Python Pillow/NumPy 미설치(${probe.reason ?? "미확인"})로 SVG 2.5D 렌더러로 안전 폴백했어요`,
		);
	}

	const assets = loadImageAssets(spec, baseDir);
	const fontCfg = pickFontConfig(spec.subtitles?.fontFiles);
	const { Resvg } = await import("@resvg/resvg-js");
	const preBakedIds = preBakePlaneDepthBlurs(spec, assets, Resvg);

	const absOut = resolve(opts.outPath);

	if (opts.pilot) {
		const pilotDir = extname(absOut).toLowerCase() === ".mp4" ? dirname(absOut) : absOut;
		mkdirSync(pilotDir, { recursive: true });
		const targets = [
			{ name: "pilot-start.png", frame: Math.min(totalFrames - 1, Math.round(totalFrames * 0.12)) },
			{ name: "pilot-mid.png", frame: Math.min(totalFrames - 1, Math.round(totalFrames * 0.5)) },
			{ name: "pilot-end.png", frame: Math.min(totalFrames - 1, Math.round(totalFrames * 0.88)) },
		];
		const pilotFrames: string[] = [];
		for (const item of targets) {
			const state = evaluateCompose25dFrame(spec, item.frame, sync);
			const svg = buildCompose25dFrameSvg({ spec, state, assets, fontFamily: fontCfg.family, preBakedPlaneIds: preBakedIds });
			const png = new Resvg(svg, {
				fitTo: { mode: "width", value: width },
				font: { fontFiles: fontCfg.fontFiles, loadSystemFonts: fontCfg.loadSystemFonts },
			})
				.render()
				.asPng();
			const outFile = join(pilotDir, item.name);
			writeAtomicBuffer(outFile, png);
			pilotFrames.push(outFile);
		}
		const renderMs = Date.now() - startMs;
		return {
			ok: true,
			pilot: true,
			rendererUsed: "svg",
			outPath: pilotDir,
			pilotFrames,
			width,
			height,
			fps: spec.fps,
			durationSec: spec.durationSec,
			frameCount: pilotFrames.length,
			renderMs,
			audioAttached: false,
			warnings: warnings.length > 0 ? warnings : undefined,
			summaryLines: [
				`2.5D 파일럿 3프레임 렌더 완료 (${width}x${height}, ${renderMs}ms)`,
				...pilotFrames.map(f => `[file] ${f}`),
			],
		};
	}

	const extraPath = buildExtraPath();
	if (!Bun.which("ffmpeg", { PATH: extraPath })) {
		throw new Error("ffmpeg를 찾을 수 없어요 (brew install ffmpeg)");
	}

	mkdirSync(dirname(absOut), { recursive: true });
	const rawAudio = opts.audioPath ?? spec.audioPath;
	const absAudio = rawAudio ? resolveSpecAssetPath(rawAudio, baseDir) : undefined;
	if (absAudio && !existsSync(absAudio)) {
		throw new Error(`오디오 파일을 찾을 수 없어요: ${absAudio}`);
	}

	const crf = Math.max(12, Math.min(28, Math.round(opts.crf ?? 18)));
	const ffmpegArgs = buildFfmpegRawArgs({ width, height, fps: spec.fps, absOut, absAudio, crf });

	const proc = Bun.spawn(ffmpegArgs, {
		stdin: "pipe",
		stdout: "ignore",
		stderr: "pipe",
		env: { ...process.env, PATH: extraPath },
		timeout: 300_000,
		killSignal: "SIGTERM",
	});

	const stderrPromise = new Response(proc.stderr).text();
	const stdin = proc.stdin;

	try {
		for (let frame = 0; frame < totalFrames; frame++) {
			const state = evaluateCompose25dFrame(spec, frame, sync);
			const svg = buildCompose25dFrameSvg({ spec, state, assets, fontFamily: fontCfg.family, preBakedPlaneIds: preBakedIds });
			const rendered = new Resvg(svg, {
				fitTo: { mode: "width", value: width },
				font: { fontFiles: fontCfg.fontFiles, loadSystemFonts: fontCfg.loadSystemFonts },
			}).render();
			stdin.write(rendered.pixels);
			if (frame % 15 === 14) {
				await stdin.flush();
			}
		}
		await stdin.end();
	} catch (err) {
		proc.kill("SIGTERM");
		throw err;
	}

	const [exitCode, stderr] = await Promise.all([proc.exited, stderrPromise]);
	if (exitCode !== 0) {
		throw new Error(`ffmpeg 2.5D 인코딩 실패 (exit ${exitCode}): ${stderr.trim() || "원인 미상"}`);
	}

	const renderMs = Date.now() - startMs;
	return {
		ok: true,
		pilot: false,
		rendererUsed: "svg",
		outPath: absOut,
		width,
		height,
		fps: spec.fps,
		durationSec: spec.durationSec,
		frameCount: totalFrames,
		renderMs,
		audioAttached: Boolean(absAudio),
		warnings: warnings.length > 0 ? warnings : undefined,
		summaryLines: [
			`2.5D 렌더 완료: ${absOut} (${width}x${height} @ ${spec.fps}fps, ${totalFrames}프레임, ${renderMs}ms${absAudio ? ", 오디오 합본" : ""})`,
			`[file] ${absOut}`,
		],
	};
}

export function exportCompose25dRemotion(spec: Compose25dSpec, outDir: string): ExportRemotionResult {
	const absDir = resolve(outDir);
	mkdirSync(absDir, { recursive: true });
	const { width, height } = resolveCanvasSize(spec);
	const totalFrames = Math.max(2, Math.round(spec.durationSec * spec.fps));

	const specOut = join(absDir, "scene25d.json");
	const shaderOut = join(absDir, "depth-shader.ts");
	const planeCompOut = join(absDir, "DepthParallaxPlane.tsx");
	const compOut = join(absDir, "Composition25D.tsx");
	const previewOut = join(absDir, "preview-webgl2.html");

	writeAtomic(specOut, `${JSON.stringify(spec, null, 2)}\n`);
	writeAtomic(shaderOut, buildRemotionDepthShaderModule());
	writeAtomic(planeCompOut, buildRemotionDepthParallaxComponent());
	writeAtomic(previewOut, buildWebglPreviewHtml(spec));

	const tsx = [
		'import React from "react";',
		'import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";',
		'import { DepthParallaxPlane } from "./DepthParallaxPlane";',
		'import sceneSpec from "./scene25d.json";',
		"",
		"export const SCENE_25D_META = {",
		`\tid: "Scene25D",`,
		`\twidth: ${width},`,
		`\theight: ${height},`,
		`\tfps: ${spec.fps},`,
		`\tdurationInFrames: ${totalFrames},`,
		"} as const;",
		"",
		"export const Composition25D: React.FC = () => {",
		"\tconst frame = useCurrentFrame();",
		"\tconst { fps, durationInFrames } = useVideoConfig();",
		"\tconst t = frame / fps;",
		"\tconst normT = Math.min(1, Math.max(0, frame / Math.max(1, durationInFrames - 1)));",
		"\tconst eased = -(Math.cos(Math.PI * normT) - 1) / 2;",
		"\tconst cam = (sceneSpec.camera ?? {}) as Record<string, number | string | undefined>;",
		"\tconst focalZ = Number(cam.focalZ ?? 1.0);",
		"\tconst panX = Math.sin(normT * Math.PI) * Number(cam.panX ?? 34) - Number(cam.panX ?? 34) * 0.35;",
		"\tconst panY = -Math.sin(normT * Math.PI * 2) * Number(cam.panY ?? 10) * 0.5;",
		"\tconst zoom = Number(cam.zoomFrom ?? 1.0) + (Number(cam.zoomTo ?? 1.06) - Number(cam.zoomFrom ?? 1.0)) * eased;",
		"\tconst yawRad = (((Number(cam.yawDeg ?? 0) * (eased - 0.5) * 2) + (Number(cam.orbitDeg ?? 0) * (eased - 0.5))) * Math.PI) / 180;",
		"\tconst pitchRad = ((Number(cam.pitchDeg ?? 0) * (eased - 0.5) * 2) * Math.PI) / 180;",
		"\tconst rollRad = ((Number(cam.rollDeg ?? 0) * Math.sin(normT * Math.PI)) * Math.PI) / 180;",
		"\tconst planes = [...(sceneSpec.planes ?? [])].sort((a, b) => b.z - a.z);",
		"\tconst atmo = (sceneSpec.atmosphere ?? {}) as Record<string, number | string | undefined>;",
		"\treturn (",
		'\t\t<AbsoluteFill style={{ backgroundColor: String(atmo.backgroundColor ?? "#141824"), overflow: "hidden" }}>',
		"\t\t\t{planes.map((plane, idx) => {",
		"\t\t\t\tconst p = plane as Record<string, number | string | undefined>;",
		"\t\t\t\tconst z = Math.max(0.25, Number(p.z ?? 1.0));",
		"\t\t\t\tconst parallax = focalZ / z;",
		"\t\t\t\tconst offX = (panX / Math.max(1, SCENE_25D_META.width * 0.14)) * parallax;",
		"\t\t\t\tconst offY = (panY / Math.max(1, SCENE_25D_META.height * 0.14)) * parallax;",
		"\t\t\t\tconst sc = Number(p.scale ?? 1.08) * (1 + (zoom - 1) * parallax);",
		"\t\t\t\tconst isTop = idx === planes.length - 1;",
		"\t\t\t\treturn (",
		"\t\t\t\t\t<AbsoluteFill key={String(p.id)}>",
		"\t\t\t\t\t\t<DepthParallaxPlane",
		"\t\t\t\t\t\t\tcolorSrc={String(p.path)}",
		"\t\t\t\t\t\t\tdepthSrc={typeof p.depthMap === \"string\" ? p.depthMap : undefined}",
		"\t\t\t\t\t\t\twidth={SCENE_25D_META.width}",
		"\t\t\t\t\t\t\theight={SCENE_25D_META.height}",
		"\t\t\t\t\t\t\tcameraOffset={[offX, offY]}",
		"\t\t\t\t\t\t\tzoom={sc}",
		"\t\t\t\t\t\t\ttilt={[yawRad, pitchRad]}",
		"\t\t\t\t\t\t\trollRad={rollRad}",
		"\t\t\t\t\t\t\tdepthStrength={Number(p.depthStrength ?? (p.depthMap ? 0.06 : 0.03))}",
		"\t\t\t\t\t\t\tfocusDepth={Number(p.focusDepth ?? 0.65)}",
		"\t\t\t\t\t\t\tbokehStrength={Number(p.bokehStrength ?? 0.2)}",
		"\t\t\t\t\t\t\tvignette={isTop ? Number(atmo.vignette ?? 0.25) : 0}",
		"\t\t\t\t\t\t\tgrain={isTop ? Number(atmo.grain ?? 0.1) : 0}",
		"\t\t\t\t\t\t\ttimeSec={t}",
		"\t\t\t\t\t\t\topacity={Number(p.opacity ?? 1)}",
		"\t\t\t\t\t\t/>",
		"\t\t\t\t\t</AbsoluteFill>",
		"\t\t\t\t);",
		"\t\t\t})}",
		"\t\t</AbsoluteFill>",
		"\t);",
		"};",
		"",
	].join("\n");

	writeAtomic(compOut, tsx);
	return {
		ok: true,
		outDir: absDir,
		files: [specOut, shaderOut, planeCompOut, compOut, previewOut],
		summaryLines: [
			`Remotion WebGL2 2.5D 깊이 패럴랙스 스캐폴드 생성 완료: ${absDir}`,
			`[file] ${specOut}`,
			`[file] ${shaderOut}`,
			`[file] ${planeCompOut}`,
			`[file] ${compOut}`,
			`[file] ${previewOut}`,
		],
	};
}
