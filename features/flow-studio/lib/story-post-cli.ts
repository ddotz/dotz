import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	ensureCommercialSfxAsset,
	synthesizeSceneVoiceover,
	type TimedSfxEvent,
	type TimedVoiceTrack,
	type VoiceProfile,
	type VoiceProvider,
} from "./audio-studio.ts";
import { boolFlag, strFlag } from "./cli-support.ts";
import type { FrameDirectedCue } from "./frame-analyzer.ts";
import { storyWorkspaceDir, updateStoryScene, type FlowStory, type FlowStoryScene } from "./storyboard.ts";
import { getCharacter } from "./studio-bible.ts";
import { failStudioCli } from "./studio-cli.ts";
import type { ComputedClipTiming } from "./video-assemble.ts";
import { runSceneVisualQc, runStoryVisualContinuityQc } from "./visual-qc.ts";

function parseNumberList(raw: string | undefined): number[] {
	if (!raw) return [];
	return raw
		.split(",")
		.map(s => Number(s.trim()))
		.filter(n => Number.isFinite(n) && n > 0)
		.map(n => Math.round(n));
}

function resolveSceneVoiceProfile(
	dataDir: string,
	story: FlowStory,
	scene: FlowStoryScene,
	flags: Record<string, string | boolean>,
): VoiceProfile {
	const primaryCharId = scene.characterIds[0] ?? story.characterIds[0];
	const char = primaryCharId ? getCharacter(dataDir, primaryCharId) : null;
	const base = char?.voiceProfile;
	const providerFlag = strFlag(flags, "voice-provider") as VoiceProvider | undefined;
	const voiceIdFlag = strFlag(flags, "voice-id");
	const speedFlag = strFlag(flags, "voice-speed");
	return {
		provider: providerFlag ?? base?.provider ?? "auto",
		voiceId: voiceIdFlag ?? base?.voiceId ?? "",
		...(speedFlag ? { speed: Number(speedFlag) } : base?.speed ? { speed: base.speed } : {}),
		...(base?.styleInstructions ? { styleInstructions: base.styleInstructions } : char?.voiceAndTone ? { styleInstructions: char.voiceAndTone } : {}),
	};
}

export async function runStoryVoiceover(
	story: FlowStory,
	flags: Record<string, string | boolean>,
	dataDir: string,
	asJson: boolean,
): Promise<FlowStory> {
	const wantedNums = new Set(parseNumberList(strFlag(flags, "scene") ?? strFlag(flags, "scenes")));
	const force = boolFlag(flags, "force");
	const targets = story.scenes.filter(
		s => Boolean(s.dialogue?.trim()) && (wantedNums.size === 0 || wantedNums.has(s.sceneNumber)) && (force || !s.voiceover || !existsSync(s.voiceover.audioPath)),
	);
	let current = story;
	const synthesized: Array<{ sceneNumber: number; provider: string; audioPath: string; durationSec: number; words: number }> = [];

	for (const scene of targets) {
		const profile = resolveSceneVoiceProfile(dataDir, current, scene, flags);
		const outWav = join(storyWorkspaceDir(dataDir, current.id), "voice", `s${scene.sceneNumber}-vo.wav`);
		const res = await synthesizeSceneVoiceover({
			text: scene.dialogue!,
			outputWavPath: outWav,
			profile,
		});
		if (!res.ok) failStudioCli(`Scene #${scene.sceneNumber} voiceover failed: ${res.error}`, asJson);
		current = updateStoryScene(dataDir, current.id, scene.sceneNumber, {
			voiceover: {
				provider: res.provider,
				audioPath: res.audioPath,
				durationSec: res.durationSec,
				wordTimings: res.wordTimings,
				updatedAt: new Date().toISOString(),
			},
		});
		synthesized.push({
			sceneNumber: scene.sceneNumber,
			provider: res.provider,
			audioPath: res.audioPath,
			durationSec: res.durationSec,
			words: res.wordTimings.length,
		});
	}
	if (!boolFlag(flags, "quiet")) {
		console.log(JSON.stringify({ ok: true, storyId: current.id, synthesized, story: current }, null, 2));
	}
	return current;
}

export function runStoryQc(
	story: FlowStory,
	flags: Record<string, string | boolean>,
	dataDir: string,
): void {
	const wantedNums = new Set(parseNumberList(strFlag(flags, "scene") ?? strFlag(flags, "scenes")));
	const targets = story.scenes.filter(s => (wantedNums.size === 0 || wantedNums.has(s.sceneNumber)) && (s.clip?.deliveredPath || s.clip?.localPath));
	const qcDir = join(storyWorkspaceDir(dataDir, story.id), "qc");
	let current = story;
	const reports: Array<{
		sceneNumber: number;
		passed: boolean;
		consistencyScore: number;
		keyframeMatchScore: number | null;
		slopSheenRisk: string;
		contactSheetPath?: string;
		warnings: string[];
	}> = [];
	const sceneClipsForContinuity: Array<{ sceneNumber: number; clipPath: string }> = [];

	for (const scene of targets) {
		const clipPath = scene.clip?.deliveredPath ?? scene.clip?.localPath ?? "";
		if (!clipPath || !existsSync(clipPath)) continue;
		sceneClipsForContinuity.push({ sceneNumber: scene.sceneNumber, clipPath });
		const charId = scene.characterIds[0] ?? story.characterIds[0];
		const char = charId ? getCharacter(dataDir, charId) : null;
		const qc = runSceneVisualQc({
			clipPath,
			qcDir,
			sceneNumber: scene.sceneNumber,
			keyframePath: scene.keyframe?.deliveredPath ?? scene.keyframe?.localPath,
			characterRefPath: char?.refs.heroPortrait ?? char?.refs.turnaround,
		});
		current = updateStoryScene(dataDir, current.id, scene.sceneNumber, {
			clip: {
				...(scene.clip ?? { status: "done", updatedAt: new Date().toISOString() }),
				quality: {
					passed: qc.passed,
					durationSec: qc.durationSec,
					blackSec: qc.blackSec,
					frozenSec: qc.frozenSec,
					consistencyScore: qc.consistencyScore,
					keyframeMatchScore: qc.keyframeMatchScore,
					internalStabilityScore: qc.internalStabilityScore,
					...(qc.contactSheetPath ? { contactSheetPath: qc.contactSheetPath } : {}),
					warnings: qc.warnings,
				},
				updatedAt: new Date().toISOString(),
			},
		});
		if (qc.contactSheetPath) console.log(`[file] ${qc.contactSheetPath}`);
		reports.push({
			sceneNumber: scene.sceneNumber,
			passed: qc.passed,
			consistencyScore: qc.consistencyScore,
			keyframeMatchScore: qc.keyframeMatchScore,
			slopSheenRisk: qc.slopSheenRisk,
			...(qc.contactSheetPath ? { contactSheetPath: qc.contactSheetPath } : {}),
			warnings: qc.warnings,
		});
	}
	const continuity = runStoryVisualContinuityQc({
		storySlug: current.id,
		scenes: sceneClipsForContinuity,
	});
	const failedScenes = [...new Set([...reports.filter(r => !r.passed).map(r => r.sceneNumber), ...continuity.driftedScenes])].sort((a, b) => a - b);
	console.log(
		JSON.stringify(
			{
				ok: true,
				storyId: current.id,
				allPassed: failedScenes.length === 0 && continuity.passed,
				failedScenes,
				continuityScore: continuity.continuityScore,
				slopSheenRisk: continuity.slopSheenRisk,
				driftedScenes: continuity.driftedScenes,
				rerenderCommands: continuity.rerenderCommands,
				continuity,
				reports,
			},
			null,
			2,
		),
	);
}

export function collectStoryVoiceTracks(
	readyScenes: Array<{ scene: FlowStoryScene }>,
	timings: ComputedClipTiming[],
): TimedVoiceTrack[] {
	const tracks: TimedVoiceTrack[] = [];
	for (let i = 0; i < readyScenes.length; i++) {
		const scene = readyScenes[i]!.scene;
		const vo = scene.voiceover;
		if (!vo || !existsSync(vo.audioPath) || vo.durationSec <= 0) continue;
		const startSec = Number((timings[i]!.startSec + 0.12).toFixed(3));
		tracks.push({
			sceneNumber: scene.sceneNumber,
			audioPath: vo.audioPath,
			startSec,
			durationSec: vo.durationSec,
			wordTimings: vo.wordTimings.map(wt => ({
				word: wt.word,
				startSec: Number((startSec + wt.startSec).toFixed(3)),
				endSec: Number((startSec + wt.endSec).toFixed(3)),
			})),
		});
	}
	return tracks;
}

export function buildAutoSfxEvents(
	dataDir: string,
	readyScenes: Array<{ scene: FlowStoryScene }>,
	timings: ComputedClipTiming[],
	directedCues: FrameDirectedCue[],
): TimedSfxEvent[] {
	const events: TimedSfxEvent[] = [];
	for (let i = 1; i < readyScenes.length; i++) {
		const tr = readyScenes[i]!.scene.transition;
		const atSec = Math.max(0, Number((timings[i]!.startSec - 0.12).toFixed(3)));
		if (tr === "whip_blur" || tr === "smooth_left" || tr === "slide_left" || tr === "wipe_left") {
			events.push({ kind: "whoosh", path: ensureCommercialSfxAsset(dataDir, "whoosh"), atSec, volume: 0.42 });
		} else if (tr === "dip_black" || tr === "dip_white") {
			events.push({ kind: "sub_boom", path: ensureCommercialSfxAsset(dataDir, "sub_boom"), atSec, volume: 0.36 });
		}
	}
	for (const cue of directedCues) {
		if (cue.motionPreset === "impact_punch") {
			events.push({ kind: "sub_boom", path: ensureCommercialSfxAsset(dataDir, "sub_boom"), atSec: cue.globalStartSec, volume: 0.28 });
		} else if (cue.motionPreset === "spring_pop" && cue.intensity === "emphasis") {
			events.push({ kind: "pop", path: ensureCommercialSfxAsset(dataDir, "pop"), atSec: cue.globalStartSec, volume: 0.26 });
		}
	}
	return events.slice(0, 14);
}
