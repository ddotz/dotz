import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { evaluateCompose25dFrame } from "./compose25d-eval.ts";
import {
	createCompose25dTemplate,
	lintCompose25dSpec,
	loadCompose25dSpec,
	resolveCanvasSize,
	resolveSpecAssetPath,
	type Compose25dLintReport,
	type Compose25dSpec,
} from "./compose25d-spec.ts";
import { buildCompose25dFrameSvg, type LoadedImageAsset } from "./compose25d-svg.ts";
import { buildExtraPath, writeAtomic, writeAtomicBuffer } from "./store.ts";
import type { SyncAnalysisResult } from "./sync.ts";

export { createCompose25dTemplate, evaluateCompose25dFrame, lintCompose25dSpec, loadCompose25dSpec };
export type { Compose25dLintReport, Compose25dSpec };

export type RenderCompose25dOptions = {
	outPath: string;
	baseDir?: string;
	audioPath?: string;
	syncMapPath?: string;
	pilot?: boolean;
	crf?: number;
};

export type RenderCompose25dResult = {
	ok: true;
	pilot: boolean;
	outPath: string;
	pilotFrames?: string[];
	width: number;
	height: number;
	fps: number;
	durationSec: number;
	frameCount: number;
	renderMs: number;
	audioAttached: boolean;
	summaryLines: string[];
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
			outPath: pilotDir,
			pilotFrames,
			width,
			height,
			fps: spec.fps,
			durationSec: spec.durationSec,
			frameCount: pilotFrames.length,
			renderMs,
			audioAttached: false,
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
	const ffmpegArgs: string[] = [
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
		`${width}x${height}`,
		"-r",
		String(spec.fps),
		"-i",
		"pipe:0",
	];
	if (absAudio) {
		ffmpegArgs.push("-i", absAudio, "-c:a", "aac", "-b:a", "192k", "-shortest");
	}
	ffmpegArgs.push(
		"-c:v",
		"libx264",
		"-pix_fmt",
		"yuv420p",
		"-crf",
		String(crf),
		"-preset",
		"fast",
		"-movflags",
		"+faststart",
		absOut,
	);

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
		outPath: absOut,
		width,
		height,
		fps: spec.fps,
		durationSec: spec.durationSec,
		frameCount: totalFrames,
		renderMs,
		audioAttached: Boolean(absAudio),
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
	const compOut = join(absDir, "Composition25D.tsx");

	writeAtomic(specOut, `${JSON.stringify(spec, null, 2)}\n`);
	const tsx = [
		'import React from "react";',
		'import { AbsoluteFill, Img, useCurrentFrame, useVideoConfig } from "remotion";',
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
		"\tconst cam = sceneSpec.camera ?? {};",
		"\tconst focalZ = cam.focalZ ?? 1.0;",
		"\tconst panX = Math.sin(normT * Math.PI) * (cam.panX ?? 34) - (cam.panX ?? 34) * 0.35;",
		"\tconst zoom = (cam.zoomFrom ?? 1.0) + ((cam.zoomTo ?? 1.06) - (cam.zoomFrom ?? 1.0)) * normT;",
		"\tconst planes = [...(sceneSpec.planes ?? [])].sort((a, b) => b.z - a.z);",
		"\treturn (",
		'\t\t<AbsoluteFill style={{ backgroundColor: sceneSpec.atmosphere?.backgroundColor ?? "#141824", overflow: "hidden" }}>',
		"\t\t\t{planes.map(plane => {",
		"\t\t\t\tconst parallax = focalZ / Math.max(0.25, plane.z);",
		"\t\t\t\tconst tx = panX * parallax;",
		"\t\t\t\tconst sc = (plane.scale ?? 1.08) * (1 + (zoom - 1) * parallax);",
		"\t\t\t\treturn (",
		'\t\t\t\t\t<AbsoluteFill key={plane.id} style={{ transform: `translate3d(${tx.toFixed(2)}px, 0px, 0px) scale(${sc.toFixed(4)})`, opacity: plane.opacity ?? 1 }}>',
		'\t\t\t\t\t\t<Img src={plane.path} style={{ width: "100%", height: "100%", objectFit: "cover" }} />',
		"\t\t\t\t\t</AbsoluteFill>",
		"\t\t\t\t);",
		"\t\t\t})}",
		'\t\t\t{/* t={t.toFixed(3)}s — extend with character rigs & subtitles from scene25d.json */}',
		"\t\t</AbsoluteFill>",
		"\t);",
		"};",
		"",
	].join("\n");

	writeAtomic(compOut, tsx);
	return {
		ok: true,
		outDir: absDir,
		files: [specOut, compOut],
		summaryLines: [
			`Remotion 2.5D 스캐폴드 생성 완료: ${absDir}`,
			`[file] ${specOut}`,
			`[file] ${compOut}`,
		],
	};
}
