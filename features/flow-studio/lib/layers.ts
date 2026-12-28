import { copyFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { extractTransparentPng, inspectPngAlpha } from "./alpha.ts";
import { runAsideRepl } from "./cli-support.ts";
import { compileTransformPrompt } from "./meta-prompt.ts";
import { buildEditScript, buildInspectObjectsScript } from "./repl-scripts.ts";
import { runWithPolicyRetry } from "./retry.ts";
import {
	getProject,
	listProjects,
	projectDir,
	resolveAssetHistoryIndex,
	updateAssetObjects,
	writeAtomic,
	type FlowAsset,
	type FlowDetectedObject,
	type FlowProject,
} from "./store.ts";

export type LayerRole = "background" | "object";

export type FlowLayerEntry = {
	id: string;
	role: LayerRole;
	name: string;
	bbox: [number, number, number, number];
	path: string;
	rgbaVerified: boolean;
	transparentRatio: number;
};

export type FlowLayersManifest = {
	projectId: string;
	assetId: string;
	version: number;
	sourcePath: string;
	outDir: string;
	createdAt: string;
	layers: FlowLayerEntry[];
};

export type BuildLayersOptions = {
	dataDir: string;
	projectId?: string;
	assetId?: string;
	version?: number;
	objects?: string[];
	outDir?: string;
	timeoutMs?: number;
	exportResolution?: string;
	allowPaidExport?: boolean;
};

export type BuildLayersDeps = {
	inspectObjects?: (opts: {
		project: FlowProject;
		asset: FlowAsset;
		timeoutMs: number;
	}) => { ok: true; objects: FlowDetectedObject[] } | { ok: false; reason: string; message?: string; exitCode?: number };
	extractObjectLayer?: (opts: {
		project: FlowProject;
		asset: FlowAsset;
		object: FlowDetectedObject;
		outputPath: string;
		timeoutMs: number;
		exportResolution?: string;
		allowPaidExport?: boolean;
	}) => { ok: true; filePath: string } | { ok: false; reason: string; message?: string; exitCode?: number };
	deleteObjectFromAsset?: (opts: {
		project: FlowProject;
		asset: FlowAsset;
		editUrl: string;
		object: FlowDetectedObject;
		outputPath: string;
		historyIndex?: number;
		timeoutMs: number;
		exportResolution?: string;
		allowPaidExport?: boolean;
	}) => { ok: true; filePath: string; editUrl: string } | { ok: false; reason: string; message?: string; exitCode?: number };
	alphaEngine?: "auto" | "magick" | "pure";
};

export type BuildLayersResult =
	| { ok: true; manifestPath: string; manifest: FlowLayersManifest }
	| { ok: false; reason: string; message: string; exitCode: number };

function slugifyLayerName(raw: string, fallbackIdx: number): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9가-힣_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	return cleaned || `object-${fallbackIdx + 1}`;
}

function copyAtomic(sourcePath: string, targetPath: string): void {
	if (resolve(sourcePath) === resolve(targetPath)) return;
	mkdirSync(dirname(targetPath), { recursive: true });
	const tmp = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	copyFileSync(sourcePath, tmp);
	renameSync(tmp, targetPath);
}

function writeBackgroundPngAtomic(sourcePath: string, targetPath: string): void {
	if (inspectPngAlpha(sourcePath).isPng) {
		copyAtomic(sourcePath, targetPath);
		return;
	}
	mkdirSync(dirname(targetPath), { recursive: true });
	const tmp = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp.png`;
	const conv = Bun.spawnSync(["magick", sourcePath, `PNG24:${tmp}`], {
		stdout: "pipe",
		stderr: "pipe",
		timeout: 30_000,
	});
	if (conv.exitCode === 0 && existsSync(tmp)) {
		renameSync(tmp, targetPath);
		return;
	}
	if (existsSync(tmp)) {
		try {
			unlinkSync(tmp);
		} catch (err) {
			void err;
		}
	}
	copyAtomic(sourcePath, targetPath);
}

function resolveTargetAsset(
	dataDir: string,
	projectId?: string,
	assetId?: string,
	version?: number,
	requestedObjects?: string[],
): { project: FlowProject; asset: FlowAsset } | null {
	let project: FlowProject | null = null;
	if (projectId) {
		project = getProject(dataDir, projectId);
	} else if (assetId) {
		project = listProjects(dataDir).find(p => p.assets.some(a => a.assetId === assetId)) ?? null;
	}
	if (!project) return null;
	if (version !== undefined) {
		const exact = project.assets.find(a => a.version === version && (!assetId || a.assetId === assetId));
		return exact ? { project, asset: exact } : null;
	}
	const pool = assetId ? project.assets.filter(a => a.assetId === assetId) : project.assets;
	if (pool.length === 0) return null;
	const wants = (requestedObjects ?? []).map(s => s.trim().toLowerCase()).filter(Boolean);
	if (wants.length > 0) {
		let best: FlowAsset | null = null;
		let bestHits = -1;
		for (const candidate of pool) {
			const names = new Set((candidate.objects ?? []).map(o => o.name.toLowerCase()));
			const hits = wants.filter(w => names.has(w)).length;
			if (hits > bestHits) {
				bestHits = hits;
				best = candidate;
			}
		}
		if (best && bestHits > 0) return { project, asset: best };
	}
	const latest = pool[pool.length - 1]!;
	if (pool.length > 1) {
		const sameAsset = pool.filter(a => a.assetId === latest.assetId);
		if (sameAsset.length > 1 && /remove background|extract object/i.test(latest.prompt)) {
			return { project, asset: sameAsset[0]! };
		}
	}
	return { project, asset: latest };
}

function defaultInspectObjects(opts: {
	project: FlowProject;
	asset: FlowAsset;
	timeoutMs: number;
}): { ok: true; objects: FlowDetectedObject[] } | { ok: false; reason: string; message?: string; exitCode?: number } {
	const replTimeoutMs = Math.min(Math.max(opts.timeoutMs - 15_000, 15_000), 105_000);
	const script = buildInspectObjectsScript({
		editUrl: opts.asset.editUrl,
		aspect: opts.asset.aspect,
		timeoutMs: replTimeoutMs,
	});
	const { result, exitCode } = runAsideRepl("Flow Studio layers inspect", script, opts.timeoutMs);
	if (!result.ok) {
		return { ok: false, reason: result.reason ?? "inspect_failed", message: result.message, exitCode: exitCode || 1 };
	}
	return { ok: true, objects: Array.isArray(result.objects) ? result.objects : [] };
}

function defaultExtractObjectLayer(opts: {
	project: FlowProject;
	asset: FlowAsset;
	object: FlowDetectedObject;
	outputPath: string;
	timeoutMs: number;
	exportResolution?: string;
	allowPaidExport?: boolean;
}): { ok: true; filePath: string } | { ok: false; reason: string; message?: string; exitCode?: number } {
	const replTimeoutMs = Math.min(Math.max(opts.timeoutMs - 15_000, 15_000), 105_000);
	const retryOut = runWithPolicyRetry({
		initialPrompt: `Extract object "${opts.object.name}" cleanly using Flow native NB3`,
		kind: "image",
		maxPolicyRetries: 2,
		runAttempt: (attemptPrompt) => {
			const script = buildEditScript({
				editUrl: opts.asset.editUrl,
				kind: "image",
				prompt: attemptPrompt,
				aspect: opts.asset.aspect,
				objectAction: "remove_bg",
				objectName: opts.object.name,
				historyIndex: resolveAssetHistoryIndex(opts.project, opts.asset),
				transform: {
					objectName: opts.object.name,
					srcBbox: opts.object.bbox,
					dstBbox: opts.object.bbox,
				},
				exportResolution: opts.exportResolution,
				allowPaidExport: opts.allowPaidExport,
				outputPath: opts.outputPath,
				timeoutMs: replTimeoutMs,
			});
			return runAsideRepl(`Flow Studio layers extract ${opts.object.name}`, script, opts.timeoutMs);
		},
	});
	const { result, exitCode } = retryOut;
	if (!result.ok) {
		return {
			ok: false,
			reason: result.reason ?? "extract_failed",
			message: result.message,
			exitCode: result.reason === "policy_blocked" ? 4 : exitCode || 1,
		};
	}
	const filePath = result.downloadedPath && existsSync(result.downloadedPath) ? result.downloadedPath : opts.outputPath;
	if (!existsSync(filePath)) {
		return { ok: false, reason: "missing_output", message: `Extracted layer file missing for ${opts.object.name}`, exitCode: 1 };
	}
	return { ok: true, filePath };
}

function defaultDeleteObjectFromAsset(opts: {
	project: FlowProject;
	asset: FlowAsset;
	editUrl: string;
	object: FlowDetectedObject;
	outputPath: string;
	historyIndex?: number;
	timeoutMs: number;
	exportResolution?: string;
	allowPaidExport?: boolean;
}): { ok: true; filePath: string; editUrl: string } | { ok: false; reason: string; message?: string; exitCode?: number } {
	const replTimeoutMs = Math.min(Math.max(opts.timeoutMs - 15_000, 15_000), 105_000);
	const compiled = compileTransformPrompt({
		action: "delete",
		objectName: opts.object.name,
		transform: {
			objectName: opts.object.name,
			srcBbox: opts.object.bbox,
			dstBbox: opts.object.bbox,
		},
		originalPrompt: opts.asset.prompt,
	});
	const retryOut = runWithPolicyRetry({
		initialPrompt: compiled.prompt,
		kind: "image",
		maxPolicyRetries: 2,
		runAttempt: (attemptPrompt) => {
			const script = buildEditScript({
				editUrl: opts.editUrl,
				kind: "image",
				prompt: attemptPrompt,
				aspect: opts.asset.aspect,
				objectAction: "delete",
				objectName: opts.object.name,
				historyIndex: opts.historyIndex,
				transform: {
					objectName: opts.object.name,
					srcBbox: opts.object.bbox,
					dstBbox: opts.object.bbox,
				},
				exportResolution: opts.exportResolution,
				allowPaidExport: opts.allowPaidExport,
				outputPath: opts.outputPath,
				timeoutMs: replTimeoutMs,
			});
			return runAsideRepl(`Flow Studio layers delete ${opts.object.name}`, script, opts.timeoutMs);
		},
	});
	const { result, exitCode } = retryOut;
	if (!result.ok) {
		return {
			ok: false,
			reason: result.reason ?? "delete_failed",
			message: result.message,
			exitCode: result.reason === "policy_blocked" ? 4 : exitCode || 1,
		};
	}
	const filePath = result.downloadedPath && existsSync(result.downloadedPath) ? result.downloadedPath : opts.outputPath;
	if (!existsSync(filePath)) {
		return { ok: false, reason: "missing_output", message: `Inpainted background file missing after deleting ${opts.object.name}`, exitCode: 1 };
	}
	return { ok: true, filePath, editUrl: result.editUrl || opts.editUrl };
}

function selectTargetObjects(
	detected: FlowDetectedObject[],
	requestedNames?: string[],
): FlowDetectedObject[] {
	if (!requestedNames || requestedNames.length === 0) return detected;
	const chosen: FlowDetectedObject[] = [];
	const used = new Set<string>();
	for (const raw of requestedNames) {
		const clean = raw.trim();
		if (!clean) continue;
		const key = clean.toLowerCase();
		if (used.has(key)) continue;
		used.add(key);
		const found = detected.find(o => o.name.toLowerCase() === key);
		chosen.push(found ?? { name: clean, bbox: [0, 0, 1000, 1000] });
	}
	return chosen;
}

export function runLayersPipeline(opts: BuildLayersOptions, deps?: BuildLayersDeps): BuildLayersResult {
	const resolved = resolveTargetAsset(opts.dataDir, opts.projectId, opts.assetId, opts.version, opts.objects);
	if (!resolved) {
		return {
			ok: false,
			reason: "not_found",
			message: `Project or asset not found: ${opts.projectId ?? opts.assetId ?? "(missing --project)"}`,
			exitCode: 1,
		};
	}
	const { project, asset } = resolved;
	if (asset.kind !== "image") {
		return {
			ok: false,
			reason: "unsupported_kind",
			message: `layers only supports image assets (got ${asset.kind})`,
			exitCode: 1,
		};
	}

	const timeoutMs = opts.timeoutMs ?? 240_000;
	const outDir = opts.outDir
		? resolve(opts.outDir)
		: join(projectDir(opts.dataDir, project.projectId), `layers-v${asset.version}-${asset.assetId}`);
	mkdirSync(outDir, { recursive: true });
	const rawDir = join(outDir, ".raw");
	mkdirSync(rawDir, { recursive: true });

	const inspectFn = deps?.inspectObjects ?? defaultInspectObjects;
	const extractFn = deps?.extractObjectLayer ?? defaultExtractObjectLayer;
	const deleteFn = deps?.deleteObjectFromAsset ?? defaultDeleteObjectFromAsset;

	let detected = Array.isArray(asset.objects) ? asset.objects : [];
	if (detected.length === 0) {
		const inspected = inspectFn({ project, asset, timeoutMs: Math.min(timeoutMs, 90_000) });
		if (!inspected.ok) {
			return {
				ok: false,
				reason: inspected.reason,
				message: inspected.message ?? "Failed to inspect objects for layer separation",
				exitCode: inspected.exitCode ?? 1,
			};
		}
		detected = inspected.objects;
		if (detected.length > 0) {
			updateAssetObjects(opts.dataDir, project.projectId, { version: asset.version, assetId: asset.assetId }, detected);
		}
	}

	const targets = selectTargetObjects(detected, opts.objects);
	if (targets.length === 0) {
		return {
			ok: false,
			reason: "no_objects",
			message: "No target objects detected or specified for layer separation",
			exitCode: 1,
		};
	}

	const objectLayers: FlowLayerEntry[] = [];
	for (let i = 0; i < targets.length; i++) {
		const obj = targets[i]!;
		const slug = slugifyLayerName(obj.name, i);
		const layerId = `layer-${String(i + 1).padStart(2, "0")}-${slug}`;
		const rawPath = join(rawDir, `${layerId}-raw.png`);
		const extracted = extractFn({
			project,
			asset,
			object: obj,
			outputPath: rawPath,
			timeoutMs,
			exportResolution: opts.exportResolution,
			allowPaidExport: opts.allowPaidExport,
		});
		if (!extracted.ok) {
			return {
				ok: false,
				reason: extracted.reason,
				message: extracted.message ?? `Failed to extract object layer: ${obj.name}`,
				exitCode: extracted.exitCode ?? 1,
			};
		}

		const finalLayerPath = join(outDir, `${layerId}.png`);
		const alphaOut = extractTransparentPng(extracted.filePath, finalLayerPath, {
			engine: deps?.alphaEngine ?? "auto",
		});
		objectLayers.push({
			id: layerId,
			role: "object",
			name: obj.name,
			bbox: [...obj.bbox] as [number, number, number, number],
			path: finalLayerPath,
			rgbaVerified: alphaOut.alpha.rgbaVerified,
			transparentRatio: alphaOut.alpha.transparentRatio,
		});
	}

	let curEditUrl = asset.editUrl;
	let latestBgFile = "";
	for (let i = 0; i < targets.length; i++) {
		const obj = targets[i]!;
		const bgStepPath = join(rawDir, `bg-step-${i + 1}.png`);
		const deleted = deleteFn({
			project,
			asset,
			editUrl: curEditUrl,
			object: obj,
			outputPath: bgStepPath,
			historyIndex: i === 0 ? resolveAssetHistoryIndex(project, asset) : undefined,
			timeoutMs,
			exportResolution: opts.exportResolution,
			allowPaidExport: opts.allowPaidExport,
		});
		if (!deleted.ok) {
			return {
				ok: false,
				reason: deleted.reason,
				message: deleted.message ?? `Failed to inpaint background after removing ${obj.name}`,
				exitCode: deleted.exitCode ?? 1,
			};
		}
		curEditUrl = deleted.editUrl;
		latestBgFile = deleted.filePath;
	}

	const bgFinalPath = join(outDir, "background.png");
	writeBackgroundPngAtomic(latestBgFile, bgFinalPath);
	const bgAlpha = inspectPngAlpha(bgFinalPath);

	for (const tmpName of [
		...targets.map((obj, i) => join(rawDir, `layer-${String(i + 1).padStart(2, "0")}-${slugifyLayerName(obj.name, i)}-raw.png`)),
		...targets.map((_, i) => join(rawDir, `bg-step-${i + 1}.png`)),
	]) {
		if (existsSync(tmpName)) {
			try {
				unlinkSync(tmpName);
			} catch (err) {
				void err;
			}
		}
	}

	const layers: FlowLayerEntry[] = [
		{
			id: "background",
			role: "background",
			name: "background",
			bbox: [0, 0, 1000, 1000],
			path: bgFinalPath,
			rgbaVerified: bgAlpha.rgbaVerified,
			transparentRatio: bgAlpha.transparentRatio,
		},
		...objectLayers,
	];

	const manifest: FlowLayersManifest = {
		projectId: project.projectId,
		assetId: asset.assetId,
		version: asset.version,
		sourcePath: asset.localPath,
		outDir,
		createdAt: new Date().toISOString(),
		layers,
	};
	const manifestPath = join(outDir, "layers.json");
	writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	return { ok: true, manifestPath, manifest };
}
