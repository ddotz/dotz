import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { VoiceProvider } from "./audio-studio.ts";
import {
	boolFlag,
	failBlockedOrError,
	finalizeGeneratedAssets,
	strFlag,
	type ReplResult,
} from "./cli-support.ts";
import {
	latestFlowJobForProject,
	listFlowJobs,
	loadFlowJob,
	pollFlowJobToCompletion,
	runChunkedGenerate,
} from "./repl-video.ts";
import { flowRoot, loadJsonFile } from "./store.ts";
import {
	attachCharacterRef,
	compileCharacterExpressionAssetPrompt,
	compileCharacterSheetPrompt,
	createCharacter,
	createWorld,
	deleteCharacter,
	deleteWorld,
	getCharacter,
	getWorld,
	isCharacterExpressionRange,
	isOnModelExpressionPresetId,
	listCharacters,
	listWorlds,
	lockCharacter,
	setWorldLocation,
	updateCharacter,
	updateWorld,
	type CharacterDetailSpec,
	type CharacterExpressionRange,
	type FlowRefSlot,
} from "./studio-bible.ts";
import type { VideoStylePreset } from "./video-styles.ts";

export function splitCsvFlag(flags: Record<string, string | boolean>, key: string): string[] {
	const raw = strFlag(flags, key);
	if (!raw) return [];
	return raw.split(",").map(s => s.trim()).filter(Boolean);
}

export function configuredFlowModel(dataDir: string, kind: "image" | "video"): string | undefined {
	const raw = loadJsonFile<Record<string, unknown>>(join(dataDir, "media-models.json"));
	if (!raw) return undefined;
	const key = kind === "video" ? "flowVideoModel" : "flowImageModel";
	return typeof raw[key] === "string" && raw[key].trim() ? raw[key].trim() : undefined;
}

export function failStudioCli(message: string, asJson: boolean): never {
	if (asJson) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
	else console.error(message);
	process.exit(1);
}

function parseJsonObjectFlag(raw: string | undefined, label: string): Record<string, string> | undefined {
	if (!raw) return undefined;
	const parsed = JSON.parse(raw) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`${label} must be a JSON object`);
	}
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
		if (typeof v === "string" && v.trim()) out[k] = v.trim();
	}
	return out;
}

function parseDetailSpecFlags(flags: Record<string, string | boolean>): CharacterDetailSpec | undefined {
	const fromJson = parseJsonObjectFlag(strFlag(flags, "detail-json"), "--detail-json");
	const spec: CharacterDetailSpec = {
		...(fromJson?.proportions ? { proportions: fromJson.proportions } : {}),
		...(fromJson?.hair ? { hair: fromJson.hair } : {}),
		...(fromJson?.eyes ? { eyes: fromJson.eyes } : {}),
		...(fromJson?.skinOrSurface ? { skinOrSurface: fromJson.skinOrSurface } : {}),
		...(fromJson?.outfitDetails ? { outfitDetails: fromJson.outfitDetails } : {}),
		...(fromJson?.signatureProps ? { signatureProps: fromJson.signatureProps } : {}),
		...(fromJson?.lineworkOrRender ? { lineworkOrRender: fromJson.lineworkOrRender } : {}),
		...(strFlag(flags, "proportions") ? { proportions: strFlag(flags, "proportions") } : {}),
		...(strFlag(flags, "hair") ? { hair: strFlag(flags, "hair") } : {}),
		...(strFlag(flags, "eyes") ? { eyes: strFlag(flags, "eyes") } : {}),
		...(strFlag(flags, "skin") ? { skinOrSurface: strFlag(flags, "skin") } : {}),
		...(strFlag(flags, "outfit-details") ? { outfitDetails: strFlag(flags, "outfit-details") } : {}),
		...(strFlag(flags, "props") ? { signatureProps: strFlag(flags, "props") } : {}),
		...(strFlag(flags, "linework") ? { lineworkOrRender: strFlag(flags, "linework") } : {}),
	};
	return Object.keys(spec).length > 0 ? spec : undefined;
}

export function handleResume(flags: Record<string, string | boolean>, dataDir: string): void {
	const asJson = boolFlag(flags, "json");
	const jobId = strFlag(flags, "job");
	const projectId = strFlag(flags, "project");
	if (boolFlag(flags, "list") || (!jobId && !projectId)) {
		const jobs = listFlowJobs(dataDir);
		if (asJson) return console.log(JSON.stringify({ ok: true, jobs }, null, 2));
		if (jobs.length === 0) return console.log("저장된 Flow 작업 이력이 없습니다.");
		for (const j of jobs) {
			console.log(`${j.jobId} | ${j.kind} | ${j.status} | ${j.projectId} | ${j.title}`);
		}
		return;
	}
	const job = jobId ? loadFlowJob(dataDir, jobId) : projectId ? latestFlowJobForProject(dataDir, projectId) : null;
	if (!job) failStudioCli(`Flow job not found: ${jobId ?? projectId}`, asJson);
	const totalTimeoutMs = Number(strFlag(flags, "timeout") ?? (job.kind === "video" ? 360_000 : 150_000)) || 360_000;
	const polled = pollFlowJobToCompletion({ dataDir, job, totalTimeoutMs });
	if (!polled.result.ok || !polled.result.assetId || !polled.result.editUrl) {
		const isPolicy = polled.result.reason === "policy_blocked";
		failBlockedOrError(polled.result as ReplResult, isPolicy ? 4 : polled.exitCode || 1, asJson);
	}
	const outcomes = finalizeGeneratedAssets({
		dataDir,
		result: { ...polled.result, projectId: polled.result.projectId ?? job.projectId, projectUrl: polled.result.projectUrl ?? job.projectUrl },
		kind: job.kind,
		stagingPath: job.outputPath,
		title: job.title,
		prompt: job.prompt,
		koSummary: job.koSummary,
		aspect: job.aspect,
		resolution: job.resolution,
	});
	for (const item of outcomes) console.log(`[file] ${item.deliveredPath}`);
	const primary = outcomes[0]!;
	console.log(
		JSON.stringify(
			{
				ok: true,
				resumed: true,
				jobId: job.jobId,
				projectId: job.projectId,
				projectUrl: job.projectUrl,
				deliveredPath: primary.deliveredPath,
				...(primary.postprocess ? { postprocess: primary.postprocess } : {}),
				asset: primary.asset,
				...(outcomes.length > 1 ? { assets: outcomes } : {}),
			},
			null,
			2,
		),
	);
}

export function handleCharacter(positionals: string[], flags: Record<string, string | boolean>, dataDir: string): void {
	const sub = positionals[0] ?? "list";
	const asJson = boolFlag(flags, "json");
	try {
		if (sub === "list") {
			const characters = listCharacters(dataDir);
			if (asJson) return console.log(JSON.stringify({ ok: true, characters }, null, 2));
			if (characters.length === 0) return console.log("등록된 캐릭터 설정시트가 없습니다.");
			for (const c of characters) {
				const refCount = [c.refs.heroPortrait, c.refs.turnaround, c.refs.expressions].filter(Boolean).length;
				console.log(`${c.id} | ${c.name} | ${c.locked ? "locked" : "draft"} | refs:${refCount}${c.worldId ? ` | world:${c.worldId}` : ""}`);
			}
			return;
		}
		if (sub === "create") {
			const id = positionals[1] ?? strFlag(flags, "id") ?? "";
			const vpProvider = strFlag(flags, "voice-provider") as VoiceProvider | undefined;
			const vpId = strFlag(flags, "voice-id");
			const vpSpeed = strFlag(flags, "voice-speed");
			const vpStyle = strFlag(flags, "voice-style");
			const voiceProfile =
				vpProvider || vpId || vpSpeed || vpStyle
					? {
						provider: vpProvider ?? "auto",
						voiceId: vpId ?? "",
						...(vpSpeed ? { speed: Number(vpSpeed) } : {}),
						...(vpStyle ? { styleInstructions: vpStyle } : {}),
					}
					: undefined;
			const detailSpec = parseDetailSpecFlags(flags);
			const rawRange = strFlag(flags, "expression-range");
			const expressionRange: CharacterExpressionRange | undefined = isCharacterExpressionRange(rawRange) ? rawRange : undefined;
			const sheet = createCharacter(dataDir, {
				id,
				name: strFlag(flags, "name") ?? "",
				role: strFlag(flags, "role"),
				summary: strFlag(flags, "summary"),
				visualLock: strFlag(flags, "visual-lock") ?? strFlag(flags, "visual") ?? "",
				...(detailSpec ? { detailSpec } : {}),
				...(expressionRange ? { expressionRange } : {}),
				defaultOutfit: strFlag(flags, "outfit") ?? strFlag(flags, "default-outfit"),
				outfits: parseJsonObjectFlag(strFlag(flags, "outfits-json"), "--outfits-json"),
				voiceAndTone: strFlag(flags, "voice") ?? strFlag(flags, "voice-and-tone"),
				...(voiceProfile ? { voiceProfile } : {}),
				rules: splitCsvFlag(flags, "rules"),
				avoid: splitCsvFlag(flags, "avoid"),
				worldId: strFlag(flags, "world"),
				refs: {
					...(strFlag(flags, "portrait") ? { heroPortrait: strFlag(flags, "portrait") } : {}),
					...(strFlag(flags, "turnaround") ? { turnaround: strFlag(flags, "turnaround") } : {}),
					...(strFlag(flags, "expressions") ? { expressions: strFlag(flags, "expressions") } : {}),
				},
				overwrite: boolFlag(flags, "overwrite"),
			});
			console.log(JSON.stringify({ ok: true, character: sheet }, null, 2));
			return;
		}
		const id = positionals[1] ?? strFlag(flags, "id");
		if (!id) failStudioCli(`character ${sub} requires <id>`, asJson);
		if (sub === "get") {
			const character = getCharacter(dataDir, id);
			if (!character) failStudioCli(`Character not found: ${id}`, asJson);
			console.log(JSON.stringify({ ok: true, character }, null, 2));
			return;
		}
		if (sub === "update") {
			const outfitsPatch = parseJsonObjectFlag(strFlag(flags, "outfits-json"), "--outfits-json");
			const outfitKey = strFlag(flags, "outfit-key");
			const outfitDesc = strFlag(flags, "outfit-desc");
			const mergedOutfits = {
				...(outfitsPatch ?? {}),
				...(outfitKey && outfitDesc ? { [outfitKey]: outfitDesc } : {}),
			};
			const refsPatch: Record<string, string> = {};
			if (strFlag(flags, "portrait")) refsPatch.heroPortrait = resolve(strFlag(flags, "portrait")!);
			if (strFlag(flags, "turnaround")) refsPatch.turnaround = resolve(strFlag(flags, "turnaround")!);
			if (strFlag(flags, "expressions")) refsPatch.expressions = resolve(strFlag(flags, "expressions")!);
			const rules = splitCsvFlag(flags, "rules");
			const avoid = splitCsvFlag(flags, "avoid");
			const vpProvider = strFlag(flags, "voice-provider") as VoiceProvider | undefined;
			const vpId = strFlag(flags, "voice-id");
			const vpSpeed = strFlag(flags, "voice-speed");
			const vpStyle = strFlag(flags, "voice-style");
			const hasVoiceProfilePatch = Boolean(vpProvider || vpId || vpSpeed || vpStyle);
			const existingChar = hasVoiceProfilePatch ? getCharacter(dataDir, id) : null;
			const detailSpecPatch = parseDetailSpecFlags(flags);
			const rawRangePatch = strFlag(flags, "expression-range");
			const expressionRangePatch: CharacterExpressionRange | undefined = isCharacterExpressionRange(rawRangePatch) ? rawRangePatch : undefined;
			const character = updateCharacter(dataDir, id, {
				...(strFlag(flags, "name") ? { name: strFlag(flags, "name") } : {}),
				...(strFlag(flags, "role") ? { role: strFlag(flags, "role") } : {}),
				...(strFlag(flags, "summary") ? { summary: strFlag(flags, "summary") } : {}),
				...(strFlag(flags, "visual-lock") ? { visualLock: strFlag(flags, "visual-lock") } : {}),
				...(detailSpecPatch ? { detailSpec: detailSpecPatch } : {}),
				...(expressionRangePatch ? { expressionRange: expressionRangePatch } : {}),
				...(strFlag(flags, "outfit") ? { defaultOutfit: strFlag(flags, "outfit") } : {}),
				...(Object.keys(mergedOutfits).length ? { outfits: mergedOutfits } : {}),
				...(strFlag(flags, "voice") ? { voiceAndTone: strFlag(flags, "voice") } : {}),
				...(hasVoiceProfilePatch
					? {
						voiceProfile: {
							provider: vpProvider ?? existingChar?.voiceProfile?.provider ?? "auto",
							voiceId: vpId ?? existingChar?.voiceProfile?.voiceId ?? "",
							...(vpSpeed ? { speed: Number(vpSpeed) } : existingChar?.voiceProfile?.speed ? { speed: existingChar.voiceProfile.speed } : {}),
							...(vpStyle ? { styleInstructions: vpStyle } : existingChar?.voiceProfile?.styleInstructions ? { styleInstructions: existingChar.voiceProfile.styleInstructions } : {}),
						},
					}
					: {}),
				...(rules.length ? { rules } : {}),
				...(avoid.length ? { avoid } : {}),
				...(strFlag(flags, "world") ? { worldId: strFlag(flags, "world") } : {}),
				...(Object.keys(refsPatch).length ? { refs: refsPatch } : {}),
			});
			console.log(JSON.stringify({ ok: true, character }, null, 2));
			return;
		}
		if (sub === "lock") {
			const character = lockCharacter(dataDir, id, !boolFlag(flags, "unlock"));
			console.log(JSON.stringify({ ok: true, character }, null, 2));
			return;
		}
		if (sub === "delete") {
			if (!deleteCharacter(dataDir, id)) failStudioCli(`Character not found: ${id}`, asJson);
			console.log(JSON.stringify({ ok: true, deleted: true, id }, null, 2));
			return;
		}
		if (sub === "generate-sheet") {
			const char = getCharacter(dataDir, id);
			if (!char) failStudioCli(`Character not found: ${id}`, asJson);
			const world = char.worldId ? getWorld(dataDir, char.worldId) : null;
			const variantRaw = strFlag(flags, "variant") ?? "turnaround";
			const variant: "turnaround" | "portrait" | "expressions" =
				variantRaw === "portrait" || variantRaw === "expressions" ? variantRaw : "turnaround";
			const exprPresetRaw = strFlag(flags, "expression-preset");
			const rawExprRange = strFlag(flags, "expression-range");
			const expressionRange = isCharacterExpressionRange(rawExprRange) ? rawExprRange : undefined;
			const compiled =
				variant === "expressions" && isOnModelExpressionPresetId(exprPresetRaw)
					? compileCharacterExpressionAssetPrompt(char, world, exprPresetRaw, {
						outfitKey: strFlag(flags, "outfit"),
						expressionRange,
						transparent: boolFlag(flags, "transparent"),
					})
					: compileCharacterSheetPrompt(char, world, variant, strFlag(flags, "outfit"), { expressionRange });
			const stagingPath = join(flowRoot(dataDir), "inbox", `char-${char.id}-${variant}-${Date.now()}.png`);
			const rawRefList =
				variant === "portrait"
					? []
					: variant === "turnaround"
						? [char.refs.heroPortrait]
						: [char.refs.heroPortrait, char.refs.turnaround];
			const ingredients = rawRefList.filter((p): p is string => Boolean(p && existsSync(p)));
			const model = strFlag(flags, "model") ?? configuredFlowModel(dataDir, "image");
			const run = runChunkedGenerate({
				dataDir,
				kind: "image",
				initialPrompt: compiled.prompt,
				koSummary: compiled.koSummary,
				projectTitle: `${char.name} ${variant} 시트`,
				aspect: compiled.aspect,
				resolution: "2K",
				model,
				count: 1,
				ingredients,
				exportResolution: strFlag(flags, "export-resolution") ?? "2K",
				allowPaidExport: boolFlag(flags, "allow-paid-export"),
				outputPath: stagingPath,
				totalTimeoutMs: Number(strFlag(flags, "timeout") ?? 180_000) || 180_000,
			});
			if (!run.result.ok || !run.result.projectId || !run.result.assetId || !run.result.editUrl) {
				failBlockedOrError(run.result as ReplResult, run.result.reason === "policy_blocked" ? 4 : run.exitCode || 1, asJson);
			}
			const outcomes = finalizeGeneratedAssets({
				dataDir,
				result: run.result,
				kind: "image",
				stagingPath,
				title: `${char.name} ${variant} 시트`,
				prompt: run.finalPrompt,
				koSummary: compiled.koSummary,
				aspect: compiled.aspect,
				resolution: "2K",
			});
			const primary = outcomes[0]!;
			const slot: FlowRefSlot = variant === "portrait" ? "heroPortrait" : variant === "expressions" ? "expressions" : "turnaround";
			const updated = attachCharacterRef(dataDir, char.id, slot, primary.deliveredPath, {
				projectId: run.result.projectId,
				assetId: primary.asset.assetId,
				editUrl: primary.asset.editUrl,
				localPath: primary.asset.localPath,
				deliveredPath: primary.deliveredPath,
			});
			console.log(`[file] ${primary.deliveredPath}`);
			console.log(JSON.stringify({ ok: true, slot, deliveredPath: primary.deliveredPath, asset: primary.asset, character: updated }, null, 2));
			return;
		}
		failStudioCli(`Unknown character subcommand: ${sub}`, asJson);
	} catch (err) {
		failStudioCli(err instanceof Error ? err.message : String(err), asJson);
	}
}

export function handleWorld(positionals: string[], flags: Record<string, string | boolean>, dataDir: string): void {
	const sub = positionals[0] ?? "list";
	const asJson = boolFlag(flags, "json");
	try {
		if (sub === "list") {
			const worlds = listWorlds(dataDir);
			if (asJson) return console.log(JSON.stringify({ ok: true, worlds }, null, 2));
			if (worlds.length === 0) return console.log("등록된 세계관 설정시트가 없습니다.");
			for (const w of worlds) {
				console.log(`${w.id} | ${w.name} | chars:${w.characterIds.length} | locs:${Object.keys(w.locations).length}`);
			}
			return;
		}
		if (sub === "create") {
			const id = positionals[1] ?? strFlag(flags, "id") ?? "";
			const world = createWorld(dataDir, {
				id,
				name: strFlag(flags, "name") ?? "",
				summary: strFlag(flags, "summary"),
				stylePreset: strFlag(flags, "video-style") as VideoStylePreset | undefined,
				styleGuide: strFlag(flags, "style-guide") ?? strFlag(flags, "style") ?? "",
				palette: strFlag(flags, "palette"),
				lighting: strFlag(flags, "lighting"),
				rules: splitCsvFlag(flags, "rules"),
				avoid: splitCsvFlag(flags, "avoid"),
				characterIds: splitCsvFlag(flags, "characters"),
				styleBoardPath: strFlag(flags, "style-board"),
				overwrite: boolFlag(flags, "overwrite"),
			});
			console.log(JSON.stringify({ ok: true, world }, null, 2));
			return;
		}
		const id = positionals[1] ?? strFlag(flags, "id");
		if (!id) failStudioCli(`world ${sub} requires <id>`, asJson);
		if (sub === "get") {
			const world = getWorld(dataDir, id);
			if (!world) failStudioCli(`World not found: ${id}`, asJson);
			console.log(JSON.stringify({ ok: true, world }, null, 2));
			return;
		}
		if (sub === "update") {
			const rules = splitCsvFlag(flags, "rules");
			const avoid = splitCsvFlag(flags, "avoid");
			const characterIds = splitCsvFlag(flags, "characters");
			const world = updateWorld(dataDir, id, {
				...(strFlag(flags, "name") ? { name: strFlag(flags, "name") } : {}),
				...(strFlag(flags, "summary") ? { summary: strFlag(flags, "summary") } : {}),
				...(strFlag(flags, "video-style") ? { stylePreset: strFlag(flags, "video-style") as VideoStylePreset } : {}),
				...(strFlag(flags, "style-guide") ? { styleGuide: strFlag(flags, "style-guide") } : {}),
				...(strFlag(flags, "palette") ? { palette: strFlag(flags, "palette") } : {}),
				...(strFlag(flags, "lighting") ? { lighting: strFlag(flags, "lighting") } : {}),
				...(rules.length ? { rules } : {}),
				...(avoid.length ? { avoid } : {}),
				...(characterIds.length ? { characterIds } : {}),
				...(strFlag(flags, "style-board") ? { refs: { styleBoard: resolve(strFlag(flags, "style-board")!) } } : {}),
			});
			console.log(JSON.stringify({ ok: true, world }, null, 2));
			return;
		}
		if (sub === "set-location") {
			const locKey = strFlag(flags, "key") ?? positionals[2] ?? "";
			const desc = strFlag(flags, "description") ?? strFlag(flags, "desc") ?? "";
			if (!locKey || !desc) failStudioCli("world set-location requires --key <slug> and --description <text>", asJson);
			const world = setWorldLocation(dataDir, id, locKey, {
				name: strFlag(flags, "name"),
				description: desc,
				refPath: strFlag(flags, "ref"),
			});
			console.log(JSON.stringify({ ok: true, world }, null, 2));
			return;
		}
		if (sub === "delete") {
			if (!deleteWorld(dataDir, id)) failStudioCli(`World not found: ${id}`, asJson);
			console.log(JSON.stringify({ ok: true, deleted: true, id }, null, 2));
			return;
		}
		failStudioCli(`Unknown world subcommand: ${sub}`, asJson);
	} catch (err) {
		failStudioCli(err instanceof Error ? err.message : String(err), asJson);
	}
}
