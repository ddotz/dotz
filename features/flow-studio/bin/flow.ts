#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	boolFlag,
	detectDownloadExt,
	failBlockedOrError,
	finalizeGeneratedAssets,
	moveToFinalPath,
	normalizeTransparentDelivery,
	parseArgv,
	parseBboxFlag,
	parseKind,
	parsePluginCreateFlags,
	parseRegionFlags,
	readLoginCredentials,
	resolveDataDir,
	resolveProjectAndAsset,
	runAsideRepl,
	runStandalonePostprocess,
	strFlag,
	type AlphaSummary,
	type ReplResult,
} from "../lib/cli-support.ts";
import { runLayersPipeline } from "../lib/layers.ts";
import {
	assessBrief,
	compileImagePrompt,
	compileObjectEditPrompt,
	compileTransformPrompt,
	compileVideoPrompt,
	loadPrefs,
	savePrefs,
	type AspectRatio,
	type AudioMode,
	type CameraMove,
	type FlowObjectAction,
	type FlowPrefs,
	type FlowTransform,
	type ImageStyle,
} from "../lib/meta-prompt.ts";
import {
	buildAnimateScript,
	buildEditScript,
	buildGenerateScript,
	buildInspectObjectsScript,
	buildLoginScript,
	deriveFlowProjectTitle,
} from "../lib/repl-scripts.ts";
import {
	configurePlugin,
	createLocalPlugin,
	getPlugin,
	installPluginArchive,
	listPlugins,
	removePlugin,
	runAutoPostprocessPlugins,
	runPostprocessPlugin,
	setPluginEnabled,
	type PostprocessPluginResult,
} from "../lib/plugins.ts";
import { runWithPolicyRetry } from "../lib/retry.ts";
import {
	deliveredAssetPath,
	flowRoot,
	getProject,
	loadJsonFile,
	listProjects,
	nextAssetPath,
	recordAsset,
	recordDeliveredVariant,
	updateAssetObjects,
	type FlowAsset,
	type FlowDeliveredVariant,
} from "../lib/store.ts";

function handleLogin(flags: Record<string, string | boolean>, dataDir: string): void {
	const asJson = boolFlag(flags, "json");
	const timeoutMs = Number(strFlag(flags, "timeout") ?? 120_000) || 120_000;
	const creds = readLoginCredentials(flags, dataDir);
	const script = buildLoginScript({
		emailSecretName: "email",
		passwordSecretName: "pw",
		targetUrl: strFlag(flags, "url") ?? "https://flow.google.com/",
		timeoutMs: Math.min(Math.max(timeoutMs - 15_000, 15_000), 105_000),
	});
	const { result, exitCode } = runAsideRepl("Flow Studio login", script, timeoutMs, {
		args: ["--secret", "email=env:FLOW_LOGIN_EMAIL", "--secret", "pw=env:FLOW_LOGIN_PW"],
		env: {
			FLOW_LOGIN_EMAIL: creds.email,
			FLOW_LOGIN_PW: creds.password,
		},
	});
	if (!result.ok) {
		failBlockedOrError(result, exitCode || 3, asJson);
	}
	const payload = {
		ok: true,
		...(result.alreadySignedIn ? { alreadySignedIn: true } : { signedIn: true }),
		url: result.url ?? "https://flow.google.com/",
	};
	if (asJson) {
		console.log(JSON.stringify(payload, null, 2));
		return;
	}
	console.log(
		result.alreadySignedIn
			? `이미 Google Flow에 로그인되어 있습니다 (${payload.url}).`
			: `Google Flow 로그인을 완료했습니다 (${payload.url}).`,
	);
}

function handleBrief(flags: Record<string, string | boolean>, dataDir: string): void {
	const kind = parseKind(strFlag(flags, "kind"));
	const text = strFlag(flags, "text") ?? strFlag(flags, "prompt") ?? "";
	if (!text) {
		console.error("brief requires --text <description>");
		process.exit(1);
	}
	const prefs = loadPrefs(dataDir);
	const assessment = assessBrief({ kind, text, prefs });
	const compiled =
		kind === "video"
			? compileVideoPrompt({
				subject: text,
				aspect: (strFlag(flags, "aspect") as "16:9" | "9:16" | undefined) ?? (assessment.inferred.aspect === "9:16" ? "9:16" : "16:9"),
				camera: (strFlag(flags, "camera") as CameraMove | undefined) ?? assessment.inferred.camera,
				audio: (strFlag(flags, "audio") as AudioMode | undefined) ?? assessment.inferred.audio,
				mood: strFlag(flags, "mood") ?? assessment.inferred.mood,
				dialogue: strFlag(flags, "dialogue"),
				durationSec: strFlag(flags, "duration") ? Number(strFlag(flags, "duration")) : undefined,
			})
			: compileImagePrompt({
				subject: text,
				aspect: (strFlag(flags, "aspect") as AspectRatio | undefined) ?? assessment.inferred.aspect,
				style: (strFlag(flags, "style") as ImageStyle | undefined) ?? assessment.inferred.style,
				lighting: strFlag(flags, "lighting"),
				mood: strFlag(flags, "mood") ?? assessment.inferred.mood,
				framing: strFlag(flags, "framing"),
				resolution: (strFlag(flags, "resolution") as "1K" | "2K" | undefined) ?? assessment.inferred.resolution,
				transparent: boolFlag(flags, "transparent"),
			});

	if (boolFlag(flags, "json")) {
		console.log(JSON.stringify({ assessment, compiled }, null, 2));
		return;
	}
	if (assessment.needsClarification) {
		console.log(assessment.cardMarkdown);
		return;
	}
	console.log(`${compiled.koSummary}\n\n${compiled.prompt}`);
}

function handleProjects(flags: Record<string, string | boolean>, dataDir: string): void {
	const projects = listProjects(dataDir);
	if (boolFlag(flags, "json")) return console.log(JSON.stringify({ projects }, null, 2));
	if (projects.length === 0) return console.log("저장된 Flow 프로젝트가 없습니다.");
	for (const p of projects) {
		const latest = p.assets[p.assets.length - 1];
		const tail = latest ? `v${latest.version} (${latest.kind}) ${latest.assetId} -> ${latest.localPath}` : "no assets";
		console.log(`${p.projectId} | ${p.title} | ${tail}`);
	}
}

function handlePrefs(positionals: string[], flags: Record<string, string | boolean>, dataDir: string): void {
	const sub = positionals[0] ?? "get";
	if (sub === "set") {
		const patch: Partial<FlowPrefs> = {};
		const aspect = strFlag(flags, "aspect");
		if (aspect) {
			if (strFlag(flags, "kind") === "video") {
				patch.defaultVideoAspect = aspect === "9:16" ? "9:16" : "16:9";
			} else {
				patch.defaultImageAspect = aspect as AspectRatio;
			}
		}
		const style = strFlag(flags, "style");
		if (style) patch.defaultStyle = style as ImageStyle;
		const resolution = strFlag(flags, "resolution");
		if (resolution === "1K" || resolution === "2K") patch.defaultResolution = resolution;
		const camera = strFlag(flags, "camera");
		if (camera) patch.defaultCamera = camera as CameraMove;
		const audio = strFlag(flags, "audio");
		if (audio) patch.defaultAudio = audio as AudioMode;
		const count = strFlag(flags, "count");
		if (count && Number.isFinite(Number(count))) patch.defaultCount = Math.max(1, Math.min(4, Number(count)));
		const updated = savePrefs(dataDir, patch);
		console.log(JSON.stringify(updated, null, 2));
		return;
	}
	console.log(JSON.stringify(loadPrefs(dataDir), null, 2));
}

function configuredFlowModel(dataDir: string, kind: "image" | "video"): string | undefined {
	const raw = loadJsonFile<Record<string, unknown>>(join(dataDir, "media-models.json"));
	if (!raw) return undefined;
	const key = kind === "video" ? "flowVideoModel" : "flowImageModel";
	return typeof raw[key] === "string" && raw[key].trim() ? raw[key].trim() : undefined;
}

function handleGenerate(flags: Record<string, string | boolean>, dataDir: string): void {
	const kind = parseKind(strFlag(flags, "kind"));
	const text = strFlag(flags, "prompt") ?? strFlag(flags, "text") ?? "";
	if (!text) {
		console.error("generate requires --text or --prompt");
		process.exit(1);
	}
	const prefs = loadPrefs(dataDir);
	const asJson = boolFlag(flags, "json");
	const raw = boolFlag(flags, "raw");
	const transparent = kind === "image" && boolFlag(flags, "transparent");
	const projectIdFlag = strFlag(flags, "project");
	const existing = projectIdFlag ? getProject(dataDir, projectIdFlag) : null;

	let finalPrompt = text;
	let koSummary = text;
	let aspect: string =
		strFlag(flags, "aspect") ??
		(kind === "video" ? prefs.defaultVideoAspect ?? "16:9" : prefs.defaultImageAspect ?? "16:9");
	let resolution = strFlag(flags, "resolution") ?? (kind === "image" ? prefs.defaultResolution ?? "2K" : "720p");

	if (!raw) {
		if (kind === "video") {
			const compiled = compileVideoPrompt({
				subject: text,
				aspect: aspect === "9:16" ? "9:16" : "16:9",
				camera: (strFlag(flags, "camera") as CameraMove | undefined) ?? prefs.defaultCamera,
				audio: (strFlag(flags, "audio") as AudioMode | undefined) ?? prefs.defaultAudio,
				mood: strFlag(flags, "mood"),
				dialogue: strFlag(flags, "dialogue"),
				durationSec: strFlag(flags, "duration") ? Number(strFlag(flags, "duration")) : undefined,
			});
			finalPrompt = compiled.prompt;
			koSummary = compiled.koSummary;
			aspect = compiled.aspect;
		} else {
			const compiled = compileImagePrompt({
				subject: text,
				aspect: aspect as AspectRatio,
				style: (strFlag(flags, "style") as ImageStyle | undefined) ?? prefs.defaultStyle,
				lighting: strFlag(flags, "lighting"),
				mood: strFlag(flags, "mood"),
				framing: strFlag(flags, "framing"),
				resolution: resolution === "1K" ? "1K" : "2K",
				transparent,
			});
			finalPrompt = compiled.prompt;
			koSummary = compiled.koSummary;
			aspect = compiled.aspect;
			resolution = compiled.resolution;
		}
	}

	const count = Number(strFlag(flags, "count") ?? prefs.defaultCount ?? 1) || 1;
	const videoMode = strFlag(flags, "video-mode") === "ingredients" ? "ingredients" : "frames";
	const timeoutMs = Number(strFlag(flags, "timeout") ?? 240_000) || 240_000;
	const ext = kind === "video" ? "mp4" : "png";
	const stagingPath = join(flowRoot(dataDir), "inbox", `gen-${Date.now()}.${ext}`);
	const projectUrl = existing?.projectUrl ?? (projectIdFlag ? `https://flow.google.com/project/${projectIdFlag}` : undefined);
	const replTimeoutMs = Math.min(Math.max(timeoutMs - 15_000, 15_000), 105_000);

	const model = strFlag(flags, "model") ?? configuredFlowModel(dataDir, kind);
	const projectTitle = deriveFlowProjectTitle({ explicit: strFlag(flags, "title"), text, prompt: finalPrompt, kind });
	const retryOut = runWithPolicyRetry({
		initialPrompt: finalPrompt,
		kind,
		maxPolicyRetries: 2,
		runAttempt: (attemptPrompt) => {
			const script = buildGenerateScript({
				kind,
				prompt: attemptPrompt,
				projectUrl,
				projectTitle,
				aspect,
				resolution,
				model,
				thinking: strFlag(flags, "thinking"),
				count,
				videoMode,
				exportResolution: strFlag(flags, "export-resolution"),
				allowPaidExport: boolFlag(flags, "allow-paid-export"),
				outputPath: stagingPath,
				timeoutMs: replTimeoutMs,
			});
			return runAsideRepl("Flow Studio generate", script, timeoutMs);
		},
	});
	const { result, exitCode } = retryOut;
	if (!result.ok || !result.projectId || !result.assetId || !result.editUrl) {
		const isPolicyBlocked = result.reason === "policy_blocked";
		const payload: ReplResult = isPolicyBlocked
			? { ...result, retriesExhausted: true, attempts: retryOut.attempts }
			: result;
		failBlockedOrError(payload, isPolicyBlocked ? 4 : exitCode || 1, asJson);
	}

	const outcomes = finalizeGeneratedAssets({
		dataDir,
		result,
		kind,
		stagingPath,
		title: projectTitle,
		prompt: retryOut.finalPrompt,
		koSummary,
		aspect,
		resolution,
		transparent,
	});
	for (const item of outcomes) console.log(`[file] ${item.deliveredPath}`);
	const primary = outcomes[0]!;
	const projectUrlFinal = result.projectUrl ?? `https://flow.google.com/project/${result.projectId}`;
	console.log(JSON.stringify({ ok: true, projectId: result.projectId, projectUrl: projectUrlFinal, deliveredPath: primary.deliveredPath, ...(primary.alpha ? { alpha: primary.alpha } : {}), ...(primary.postprocess ? { postprocess: primary.postprocess } : {}), asset: primary.asset, ...(outcomes.length > 1 ? { assets: outcomes } : {}) }, null, 2));
}

function handleEdit(flags: Record<string, string | boolean>, dataDir: string): void {
	const instruction = strFlag(flags, "text") ?? strFlag(flags, "prompt") ?? "";
	const objectName = strFlag(flags, "object");
	const extractObject = strFlag(flags, "extract-object");
	const removeBg = boolFlag(flags, "remove-bg");
	const rawMove = strFlag(flags, "move");
	const rawSrc = strFlag(flags, "src");
	const moveBbox = parseBboxFlag(rawMove);
	const explicitSrcBbox = parseBboxFlag(rawSrc);
	const deleteObject = boolFlag(flags, "delete-object");

	if (rawMove && !moveBbox) {
		console.error("edit --move must be 4 numbers: x1,y1,x2,y2");
		process.exit(1);
	}
	if (rawSrc && !explicitSrcBbox) {
		console.error("edit --src must be 4 numbers: x1,y1,x2,y2");
		process.exit(1);
	}
	const modeCount = [removeBg, Boolean(extractObject), deleteObject, Boolean(moveBbox)].filter(Boolean).length;
	if (modeCount > 1) {
		console.error("edit accepts only one of --remove-bg, --extract-object, --delete-object, or --move");
		process.exit(1);
	}
	if (!instruction && modeCount === 0) {
		console.error("edit requires --text, --move, --delete-object, --remove-bg, or --extract-object");
		process.exit(1);
	}

	const { project, asset: parent } = resolveProjectAndAsset(
		dataDir,
		strFlag(flags, "project"),
		strFlag(flags, "asset"),
		strFlag(flags, "version"),
	);
	const region = parseRegionFlags(flags);
	const raw = boolFlag(flags, "raw");
	const targetObjName = extractObject ?? objectName;
	const matchedStoredObj = targetObjName
		? parent.objects?.find(o => o.name.toLowerCase() === targetObjName.toLowerCase())
		: undefined;
	const srcBbox = explicitSrcBbox ?? matchedStoredObj?.bbox ?? region?.bbox;

	let objectAction: FlowObjectAction = "edit";
	let transform: FlowTransform | undefined;
	let compiled: { prompt: string; koSummary: string };

	if (removeBg) {
		objectAction = "remove_bg";
		compiled = { prompt: instruction || "Remove background via Flow native NB3", koSummary: "배경 삭제 (Flow NB3)" };
	} else if (extractObject) {
		objectAction = "extract_object";
		transform = { objectName: extractObject, ...(srcBbox ? { srcBbox } : {}), dstBbox: srcBbox ?? [0, 0, 1000, 1000] };
		compiled = { prompt: instruction || `Extract object "${extractObject}" via Flow native NB3`, koSummary: `객체 추출: ${extractObject} (Flow NB3)` };
	} else if (deleteObject) {
		objectAction = "delete";
		if (objectName || srcBbox) {
			transform = { ...(objectName ? { objectName } : {}), ...(srcBbox ? { srcBbox } : {}), dstBbox: srcBbox ?? [0, 0, 0, 0] };
		}
		compiled = raw && instruction
			? { prompt: instruction, koSummary: instruction }
			: compileTransformPrompt({ action: "delete", transform, objectName, instruction: instruction || undefined, originalPrompt: parent.prompt });
	} else if (moveBbox) {
		objectAction = "move_resize";
		const metrics = srcBbox
			? {
				scale: Math.round(((Math.max(1, moveBbox[2] - moveBbox[0]) / Math.max(1, srcBbox[2] - srcBbox[0]) + Math.max(1, moveBbox[3] - moveBbox[1]) / Math.max(1, srcBbox[3] - srcBbox[1])) / 2) * 100) / 100,
				dx: Math.round((moveBbox[0] + moveBbox[2]) / 2 - (srcBbox[0] + srcBbox[2]) / 2),
				dy: Math.round((moveBbox[1] + moveBbox[3]) / 2 - (srcBbox[1] + srcBbox[3]) / 2),
			}
			: {};
		transform = { ...(objectName ? { objectName } : {}), ...(srcBbox ? { srcBbox } : {}), dstBbox: moveBbox, ...metrics };
		compiled = raw && instruction
			? { prompt: instruction, koSummary: instruction }
			: compileTransformPrompt({ action: "move_resize", transform, objectName, instruction: instruction || undefined, originalPrompt: parent.prompt });
	} else {
		const effectiveRegions = region ? [region] : objectName ? [{ label: objectName, ...(srcBbox ? { bbox: srcBbox } : {}) }] : undefined;
		compiled = raw ? { prompt: instruction, koSummary: instruction } : compileObjectEditPrompt({ instruction, regions: effectiveRegions, originalPrompt: parent.prompt, preserveRest: true });
	}

	const nextVersion = project.assets.reduce((m, a) => Math.max(m, a.version), 0) + 1;
	const outputPath = nextAssetPath(dataDir, project.projectId, parent.kind, nextVersion);
	const timeoutMs = Number(strFlag(flags, "timeout") ?? 240_000) || 240_000;
	const replTimeoutMs = Math.min(Math.max(timeoutMs - 15_000, 15_000), 105_000);
	const asJson = boolFlag(flags, "json");
	const effectiveRegion = region ?? (modeCount === 0 && srcBbox ? { ...(objectName ? { label: objectName } : {}), bbox: srcBbox } : undefined);

	const retryOut = runWithPolicyRetry({
		initialPrompt: compiled.prompt,
		kind: parent.kind,
		maxPolicyRetries: 2,
		runAttempt: (attemptPrompt) => {
			const script = buildEditScript({
				editUrl: parent.editUrl,
				kind: parent.kind,
				prompt: attemptPrompt,
				region: effectiveRegion,
				aspect: parent.aspect,
				transform,
				objectAction,
				objectName: targetObjName,
				historyIndex: strFlag(flags, "version") ? Math.max(0, parent.version - 1) : undefined,
				hasUserInstruction: Boolean(instruction),
				exportResolution: strFlag(flags, "export-resolution"),
				allowPaidExport: boolFlag(flags, "allow-paid-export"),
				outputPath,
				timeoutMs: replTimeoutMs,
			});
			return runAsideRepl("Flow Studio edit", script, timeoutMs);
		},
	});
	const { result, exitCode } = retryOut;
	if (!result.ok || !result.assetId || !result.editUrl) {
		const isPolicyBlocked = result.reason === "policy_blocked";
		const payload: ReplResult = isPolicyBlocked ? { ...result, retriesExhausted: true, attempts: retryOut.attempts } : result;
		failBlockedOrError(payload, isPolicyBlocked ? 4 : exitCode || 1, asJson);
	}

	const realExt = detectDownloadExt(result, parent.kind);
	const finalPath = nextAssetPath(dataDir, project.projectId, parent.kind, nextVersion, realExt);
	const sourceFile = result.downloadedPath && existsSync(result.downloadedPath) ? result.downloadedPath : outputPath;
	const localPath = moveToFinalPath(sourceFile, finalPath);
	const detectedObjects = Array.isArray(result.objects) && result.objects.length > 0 ? result.objects : undefined;

	let recorded = recordAsset(
		dataDir,
		{ projectId: project.projectId, projectUrl: project.projectUrl, title: project.title },
		{
			assetId: result.assetId,
			kind: parent.kind,
			version: nextVersion,
			parentAssetId: parent.assetId,
			prompt: retryOut.finalPrompt,
			koSummary: compiled.koSummary,
			editUrl: result.editUrl,
			localPath,
			aspect: parent.aspect,
			resolution: parent.resolution,
			...(detectedObjects ? { objects: detectedObjects } : {}),
		},
	);
	let alpha: AlphaSummary | undefined;
	let baseDeliveredPath = recorded.localPath;
	if ((removeBg || Boolean(extractObject)) && parent.kind === "image") {
		const norm = normalizeTransparentDelivery(dataDir, project.projectId, recorded);
		recorded = norm.asset;
		baseDeliveredPath = norm.deliveredPath;
		alpha = norm.alpha;
	}
	const post = runAutoPostprocessPlugins(
		dataDir,
		project.projectId,
		baseDeliveredPath !== recorded.localPath ? { ...recorded, localPath: baseDeliveredPath } : recorded,
	);
	const finalAsset = getProject(dataDir, project.projectId)?.assets.find(a => a.version === recorded.version) ?? post.asset;
	const deliveredPath = post.results.length > 0 ? post.deliveredPath : baseDeliveredPath;
	console.log(`[file] ${deliveredPath}`);
	console.log(JSON.stringify({ ok: true, projectId: project.projectId, parentAssetId: parent.assetId, deliveredPath, ...(alpha ? { alpha } : {}), ...(post.results.length ? { postprocess: post.results } : {}), ...(result.transformApplied !== undefined ? { transformApplied: result.transformApplied } : {}), asset: finalAsset }, null, 2));
}

function failPluginCli(message: string, asJson: boolean): never {
	if (asJson) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
	else console.error(message);
	process.exit(1);
}

function handlePlugin(positionals: string[], flags: Record<string, string | boolean>, dataDir: string): void {
	const sub = positionals[0] ?? "list";
	const asJson = boolFlag(flags, "json");
	try {
		if (sub === "list") {
			const plugins = listPlugins(dataDir);
			if (asJson) return console.log(JSON.stringify({ ok: true, plugins }, null, 2));
			if (plugins.length === 0) return console.log("설치된 후처리 플러그인이 없습니다.");
			for (const p of plugins) {
				console.log(`${p.id} | ${p.name} v${p.version} | ${p.kinds.join(",")} | ${p.enabled ? "enabled" : "disabled"}`);
			}
			return;
		}
		if (sub === "create") {
			const plugin = createLocalPlugin(dataDir, parsePluginCreateFlags(flags));
			if (asJson) console.log(JSON.stringify({ ok: true, plugin }, null, 2));
			else console.log(`플러그인 생성 완료: ${plugin.id} (${plugin.name} v${plugin.version}) -> ${plugin.installDir}`);
			return;
		}
		if (sub === "install") {
			const archivePath = positionals[1] ?? strFlag(flags, "archive");
			if (!archivePath) failPluginCli("plugin install requires <archive-path>", asJson);
			const plugin = installPluginArchive(dataDir, archivePath);
			if (asJson) console.log(JSON.stringify({ ok: true, plugin }, null, 2));
			else console.log(`플러그인 설치 완료: ${plugin.id} (${plugin.name} v${plugin.version}) [${plugin.kinds.join(", ")}]`);
			return;
		}
		const id = positionals[1] ?? strFlag(flags, "id");
		if (!id) failPluginCli(`plugin ${sub} requires <id>`, asJson);
		if (sub === "enable" || sub === "disable") {
			const plugin = setPluginEnabled(dataDir, id, sub === "enable");
			if (asJson) console.log(JSON.stringify({ ok: true, plugin }, null, 2));
			else console.log(`플러그인 ${plugin.id}: ${plugin.enabled ? "활성화됨" : "비활성화됨"}`);
			return;
		}
		if (sub === "config") {
			const rawSet = strFlag(flags, "set");
			if (!rawSet) {
				const plugin = getPlugin(dataDir, id);
				if (!plugin) failPluginCli(`Plugin not found: ${id}`, asJson);
				console.log(JSON.stringify(asJson ? { ok: true, plugin } : (plugin.config ?? {}), null, 2));
				return;
			}
			const parsed = JSON.parse(rawSet) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				failPluginCli("plugin config --set must be a JSON object", asJson);
			}
			const plugin = configurePlugin(dataDir, id, parsed as Record<string, unknown>);
			console.log(JSON.stringify(asJson ? { ok: true, plugin } : (plugin.config ?? {}), null, 2));
			return;
		}
		if (sub === "remove") {
			if (!removePlugin(dataDir, id)) failPluginCli(`Plugin not found: ${id}`, asJson);
			if (asJson) console.log(JSON.stringify({ ok: true, removed: true, id }, null, 2));
			else console.log(`플러그인을 삭제했습니다: ${id}`);
			return;
		}
		failPluginCli(`Unknown plugin subcommand: ${sub} (expected create | install | list | enable | disable | config | remove)`, asJson);
	} catch (err) {
		failPluginCli(err instanceof Error ? err.message : String(err), asJson);
	}
}

function handlePostprocess(flags: Record<string, string | boolean>, dataDir: string): void {
	const asJson = boolFlag(flags, "json");
	const fileFlag = strFlag(flags, "file");
	if (fileFlag) {
		const out = runStandalonePostprocess({ dataDir, filePath: fileFlag, pluginId: strFlag(flags, "plugin"), kind: strFlag(flags, "kind"), outputPath: strFlag(flags, "output") });
		if (!out.ok) {
			if (asJson) console.log(JSON.stringify(out, null, 2));
			else console.error(out.error);
			process.exit(1);
		}
		console.log(asJson ? JSON.stringify(out, null, 2) : `[file] ${out.deliveredPath}`);
		return;
	}
	const { project, asset } = resolveProjectAndAsset(
		dataDir,
		strFlag(flags, "project"),
		strFlag(flags, "asset"),
		strFlag(flags, "version"),
	);
	const pluginFlag = strFlag(flags, "plugin");
	const targets = pluginFlag
		? [getPlugin(dataDir, pluginFlag) ?? failPluginCli(`플러그인을 찾을 수 없습니다: ${pluginFlag}`, asJson)]
		: listPlugins(dataDir).filter(p => p.enabled && p.kinds.includes(asset.kind));
	if (targets.length === 0) {
		const message = "적용할 활성 후처리 플러그인이 없습니다.";
		if (asJson) {
			console.log(JSON.stringify({ ok: true, projectId: project.projectId, assetId: asset.assetId, version: asset.version, kind: asset.kind, results: [], message }, null, 2));
		} else {
			console.log(`${message} \`flow.ts plugin install <archive>\`로 로컬 플러그인을 설치하세요.`);
		}
		return;
	}
	const results: PostprocessPluginResult[] = [];
	let latestRecorded: FlowAsset | null = null;
	for (const plugin of targets) {
		const outputPath = deliveredAssetPath(dataDir, project.projectId, plugin.id, asset.localPath);
		const res = runPostprocessPlugin({
			dataDir,
			pluginId: plugin.id,
			sourcePath: asset.localPath,
			outputPath,
			kind: asset.kind,
			projectId: project.projectId,
			assetId: asset.assetId,
			version: asset.version,
			aspect: asset.aspect,
			resolution: asset.resolution,
			allowDisabled: Boolean(pluginFlag),
		});
		results.push(res);
		if (!res.ok) continue;
		const variant: FlowDeliveredVariant = {
			pluginId: plugin.id,
			localPath: res.localPath,
			...(res.meta ? { meta: res.meta } : {}),
			createdAt: new Date().toISOString(),
		};
		latestRecorded = recordDeliveredVariant(dataDir, project.projectId, { version: asset.version, assetId: asset.assetId }, variant);
		console.log(`[file] ${res.localPath}`);
	}
	const failures = results.filter((r): r is { ok: false; pluginId: string; error: string } => !r.ok);
	const summary = { ok: failures.length === 0, projectId: project.projectId, assetId: asset.assetId, version: asset.version, kind: asset.kind, results, ...(latestRecorded ? { asset: latestRecorded } : {}) };
	if (failures.length > 0) {
		if (asJson) console.log(JSON.stringify(summary, null, 2));
		else console.error(`후처리 플러그인 실행에 실패했습니다: ${failures.map(r => `${r.pluginId}: ${r.error}`).join("; ")}`);
		process.exit(1);
	}
	console.log(JSON.stringify(summary, null, 2));
}

function handleInspect(flags: Record<string, string | boolean>, dataDir: string): void {
	const { project, asset } = resolveProjectAndAsset(
		dataDir,
		strFlag(flags, "project"),
		strFlag(flags, "asset"),
		strFlag(flags, "version"),
	);
	const timeoutMs = Number(strFlag(flags, "timeout") ?? 90_000) || 90_000;
	const replTimeoutMs = Math.min(Math.max(timeoutMs - 15_000, 15_000), 105_000);
	const asJson = boolFlag(flags, "json");

	const script = buildInspectObjectsScript({
		editUrl: asset.editUrl,
		aspect: asset.aspect,
		timeoutMs: replTimeoutMs,
	});
	const { result, exitCode } = runAsideRepl("Flow Studio inspect", script, timeoutMs);
	if (!result.ok) {
		failBlockedOrError(result, exitCode || 1, asJson);
	}
	const objects = Array.isArray(result.objects) ? result.objects : [];
	updateAssetObjects(dataDir, project.projectId, { version: asset.version, assetId: asset.assetId }, objects);
	console.log(JSON.stringify({ ok: true, projectId: project.projectId, assetId: asset.assetId, version: asset.version, objects }, null, 2));
}

function handleAnimate(flags: Record<string, string | boolean>, dataDir: string): void {
	const { project, asset: parent } = resolveProjectAndAsset(
		dataDir,
		strFlag(flags, "project"),
		strFlag(flags, "asset"),
		strFlag(flags, "version"),
	);
	const text = strFlag(flags, "text") ?? strFlag(flags, "prompt");
	const nextVersion = project.assets.reduce((m, a) => Math.max(m, a.version), 0) + 1;
	const outputPath = nextAssetPath(dataDir, project.projectId, "video", nextVersion);
	const timeoutMs = Number(strFlag(flags, "timeout") ?? 240_000) || 240_000;
	const replTimeoutMs = Math.min(Math.max(timeoutMs - 15_000, 15_000), 105_000);
	const asJson = boolFlag(flags, "json");
	const initialPrompt = text ?? "Gentle natural cinematic motion in the scene";

	const retryOut = runWithPolicyRetry({
		initialPrompt,
		kind: "video",
		maxPolicyRetries: 2,
		runAttempt: (attemptPrompt, attemptIndex) => {
			const script = buildAnimateScript({
				editUrl: parent.editUrl,
				prompt: attemptIndex === 0 && !text ? undefined : attemptPrompt,
				exportResolution: strFlag(flags, "export-resolution"),
				allowPaidExport: boolFlag(flags, "allow-paid-export"),
				outputPath,
				timeoutMs: replTimeoutMs,
			});
			return runAsideRepl("Flow Studio animate", script, timeoutMs);
		},
	});
	const { result, exitCode } = retryOut;
	if (!result.ok || !result.assetId || !result.editUrl) {
		const isPolicyBlocked = result.reason === "policy_blocked";
		const payload: ReplResult = isPolicyBlocked
			? { ...result, retriesExhausted: true, attempts: retryOut.attempts }
			: result;
		failBlockedOrError(payload, isPolicyBlocked ? 4 : exitCode || 1, asJson);
	}

	const realExt = detectDownloadExt(result, "video");
	const finalPath = nextAssetPath(dataDir, project.projectId, "video", nextVersion, realExt);
	const sourceFile = result.downloadedPath && existsSync(result.downloadedPath) ? result.downloadedPath : outputPath;
	const localPath = moveToFinalPath(sourceFile, finalPath);

	const recorded = recordAsset(
		dataDir,
		{ projectId: project.projectId, projectUrl: project.projectUrl, title: project.title },
		{
			assetId: result.assetId,
			kind: "video",
			version: nextVersion,
			parentAssetId: parent.assetId,
			prompt: text || retryOut.attempts.length > 1 ? retryOut.finalPrompt : `Animate image asset ${parent.assetId}`,
			koSummary: text ? `이미지(${parent.assetId}) 애니메이션: ${text}` : `이미지(${parent.assetId}) 영상 애니메이션 생성`,
			editUrl: result.editUrl,
			localPath,
			aspect: parent.aspect,
		},
	);

	const post = runAutoPostprocessPlugins(dataDir, project.projectId, recorded);
	console.log(`[file] ${post.deliveredPath}`);
	console.log(JSON.stringify({ ok: true, projectId: project.projectId, parentAssetId: parent.assetId, deliveredPath: post.deliveredPath, ...(post.results.length ? { postprocess: post.results } : {}), asset: post.asset }, null, 2));
}

function handleLayers(flags: Record<string, string | boolean>, dataDir: string): void {
	const asJson = boolFlag(flags, "json");
	const rawObjects = strFlag(flags, "objects");
	const objects = rawObjects ? rawObjects.split(",").map(s => s.trim()).filter(Boolean) : undefined;
	const versionFlag = strFlag(flags, "version");
	const version = versionFlag && Number.isFinite(Number(versionFlag)) ? Number(versionFlag) : undefined;
	const out = runLayersPipeline({
		dataDir,
		projectId: strFlag(flags, "project"),
		assetId: strFlag(flags, "asset"),
		version,
		objects,
		outDir: strFlag(flags, "out-dir"),
		timeoutMs: Number(strFlag(flags, "timeout") ?? 240_000) || 240_000,
		exportResolution: strFlag(flags, "export-resolution"),
		allowPaidExport: boolFlag(flags, "allow-paid-export"),
	});
	if (!out.ok) {
		failBlockedOrError({ ok: false, reason: out.reason, message: out.message }, out.exitCode, asJson);
	}
	for (const layer of out.manifest.layers) console.log(`[file] ${layer.path}`);
	console.log(JSON.stringify({ ok: true, manifestPath: out.manifestPath, ...out.manifest }, null, 2));
}

function printUsage(): void {
	console.log(
		[
			"Usage: bun features/flow-studio/bin/flow.ts <command> [options]",
			"",
			"Commands:",
			"  brief      Assess request clarity and build decision card or compiled prompt",
			"  generate   Generate an image (--transparent for verified RGBA PNG) or video in Google Flow",
			"  edit       Edit an existing Flow image (prompt, --object/--move/--delete-object, --remove-bg, --extract-object) or video",
			"  inspect    Collect Flow auto-detected object bboxes for an existing image asset",
			"  layers     Separate an image into transparent object layers + inpainted background with layers.json",
			"  animate      Animate an existing Flow image into a video",
			"  plugin       Manage local post-processing plugins (create | install | list | enable | disable | config | remove)",
			"  postprocess  Run installed post-processing plugin(s) on a Flow asset or standalone --file <path>",
			"  login        Sign into Google Flow via aside repl --secret (--stdin-json or --secret-name)",
			"  projects     List tracked Flow projects and latest assets",
			"  prefs        Get or set default creative preferences (prefs get | prefs set ...)",
		].join("\n"),
	);
}

const { command, positionals, flags } = parseArgv(process.argv.slice(2));
const dataDir = resolveDataDir(flags);

async function main(): Promise<void> {
	if (!command || boolFlag(flags, "help") || boolFlag(flags, "h")) {
		printUsage();
		return;
	}
	const handlers: Record<string, () => void> = {
		brief: () => handleBrief(flags, dataDir),
		projects: () => handleProjects(flags, dataDir),
		prefs: () => handlePrefs(positionals, flags, dataDir),
		login: () => handleLogin(flags, dataDir),
		generate: () => handleGenerate(flags, dataDir),
		edit: () => handleEdit(flags, dataDir),
		inspect: () => handleInspect(flags, dataDir),
		layers: () => handleLayers(flags, dataDir),
		animate: () => handleAnimate(flags, dataDir),
		plugin: () => handlePlugin(positionals, flags, dataDir),
		postprocess: () => handlePostprocess(flags, dataDir),
	};
	const run = handlers[command];
	if (!run) {
		console.error(`Unknown command: ${command}`);
		printUsage();
		process.exit(1);
	}
	run();
}

await main();
