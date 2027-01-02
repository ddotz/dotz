export function buildSpriteActionRhythmBlock(): string {
	return `type HitEvent = { t: number; accent: boolean; altIndex: number };

function clampFrame(idx: number, count: number): number {
	return count <= 0 ? 0 : Math.max(0, Math.min(count - 1, Math.floor(idx)));
}

function dedupeHits(rawTimes: readonly number[], downbeats: readonly number[], hasAccent: boolean): HitEvent[] {
	const sorted = [...rawTimes].filter(t => Number.isFinite(t) && t >= 0).sort((a, b) => a - b);
	const merged: number[] = [];
	for (const t of sorted) {
		if (merged.length === 0 || t - merged[merged.length - 1]! >= 0.06) merged.push(t);
	}
	let altCount = 0;
	return merged.map(t => {
		const isDownbeat = hasAccent && downbeats.some(d => Math.abs(d - t) <= 0.06);
		const ev: HitEvent = { t, accent: isDownbeat, altIndex: altCount };
		if (!isDownbeat) altCount++;
		return ev;
	});
}

function virtualBeats(bpm: number | null | undefined, startSec: number, endSec: number): number[] {
	if (!bpm || bpm <= 0 || endSec <= startSec) return [];
	const step = 60 / bpm;
	const out: number[] = [];
	for (let t = Math.max(0, Math.floor(startSec / step) * step); t <= endSec + step; t += step) out.push(t);
	return out;
}

function collectHitEvents(
	clip: SpriteActionClip,
	playMode: string,
	sync: RhythmSyncData | null | undefined,
	scene: StoryboardScene,
	bpm: number | null | undefined,
): HitEvent[] {
	const cueTimes = scene.cues.filter(c => !c.action).map(c => scene.startSec + c.atSec);
	const hasAccent = Boolean(clip.accentFrames && clip.accentFrames.length > 0);
	const downbeats = sync?.downbeatsSec ?? [];
	const trig = clip.trigger ?? (playMode === "kick-snare" ? "beat" : "onset");
	let times: number[] = [];
	if (playMode === "kick-snare") {
		if (sync) times = [...sync.kickOnsetsSec, ...sync.snareOnsetsSec, ...sync.beatsSec];
		if (times.length === 0) times = virtualBeats(bpm, scene.startSec, scene.endSec);
		times = [...times, ...cueTimes];
	} else if (trig === "kick") times = sync?.kickOnsetsSec ?? [];
	else if (trig === "snare") times = sync?.snareOnsetsSec ?? [];
	else if (trig === "beat") times = sync?.beatsSec.length ? sync.beatsSec : virtualBeats(bpm, scene.startSec, scene.endSec);
	else if (trig === "cue") times = cueTimes;
	else times = [...(sync?.kickOnsetsSec ?? []), ...(sync?.snareOnsetsSec ?? []), ...(sync?.emphasisCuesSec ?? []), ...cueTimes];
	if (times.length === 0) times = virtualBeats(bpm, scene.startSec, scene.endSec);
	return dedupeHits(times, downbeats, hasAccent);
}

function resolveHitEnvelope(
	now: number,
	hits: readonly HitEvent[],
	clip: SpriteActionClip,
	clipFrames: readonly number[],
	ready: number,
	frameCount: number,
	actionName: string,
): ResolvedSpriteFrame {
	if (hits.length === 0) return { frameIndex: clampFrame(ready, frameCount), actionName, phase: "ready", hitPulse: 0 };
	const antSec = clip.anticipationSec ?? 0.08;
	const holdSec = clip.holdSec ?? 0.12;
	const rebSec = clip.reboundSec ?? 0.07;
	const pairs = clip.alternatingPairs ?? [];
	const accents = clip.accentFrames ?? [];
	const pickPair = (altIdx: number) => (pairs.length > 0 ? pairs[altIdx % pairs.length]! : null);
	const pickSeq = (altIdx: number) => clipFrames[altIdx % clipFrames.length]!;
	const pickAccent = (idx: number) => accents[idx % accents.length]!;

	let prevIdx = -1;
	for (let i = 0; i < hits.length; i++) if (hits[i]!.t <= now) prevIdx = i;
	const prev = prevIdx >= 0 ? hits[prevIdx]! : null;
	const next = prevIdx + 1 < hits.length ? hits[prevIdx + 1]! : null;

	if (prev) {
		const dt = now - prev.t;
		const effHold = prev.accent ? holdSec * 1.35 : holdSec;
		if (dt <= effHold) {
			const hitPulse = Math.exp(-dt / Math.max(0.05, effHold * 0.75));
			const frameIndex = prev.accent && accents.length > 0 ? pickAccent(prevIdx) : (pickPair(prev.altIndex)?.hit ?? pickSeq(prev.altIndex));
			return { frameIndex: clampFrame(frameIndex, frameCount), actionName, phase: prev.accent && accents.length > 0 ? "accent" : "hit", hitPulse };
		}
		if (next) {
			const gap = Math.max(0.08, next.t - prev.t);
			const effAnt = Math.min(antSec, gap * 0.35);
			if (next.t - now <= effAnt && !next.accent) {
				const antFrame = pickPair(next.altIndex)?.anticipation;
				if (antFrame !== undefined) return { frameIndex: clampFrame(antFrame, frameCount), actionName, phase: "anticipation", hitPulse: 0 };
			}
		}
		if (dt <= effHold + rebSec) {
			const rebFrame = prev.accent ? ready : (pickPair(prev.altIndex)?.rebound ?? ready);
			return { frameIndex: clampFrame(rebFrame, frameCount), actionName, phase: "rebound", hitPulse: 0 };
		}
	} else if (next) {
		const effAnt = Math.min(antSec, 0.14);
		if (next.t - now <= effAnt && !next.accent) {
			const antFrame = pickPair(next.altIndex)?.anticipation;
			if (antFrame !== undefined) return { frameIndex: clampFrame(antFrame, frameCount), actionName, phase: "anticipation", hitPulse: 0 };
		}
	}
	return { frameIndex: clampFrame(ready, frameCount), actionName, phase: "ready", hitPulse: 0 };
}

export function resolveSpriteActionFrame(
	frame: number,
	fps: number,
	bpm: number | null | undefined,
	sync: RhythmSyncData | null | undefined,
	scene: StoryboardScene,
	manifest: SpriteManifest,
): ResolvedSpriteFrame {
	const safeCount = Math.max(1, manifest.frameCount);
	const actions = manifest.actions;
	if (!actions || Object.keys(actions).length === 0) {
		return { frameIndex: bpmLoopIndex(frame, fps, bpm, scene.characterBeatsPerCycle ?? 2, safeCount), actionName: "default", phase: "loop", hitPulse: 0 };
	}
	const now = Math.max(0, frame) / Math.max(1, fps);
	const defaultKey = manifest.defaultAction && actions[manifest.defaultAction] ? manifest.defaultAction : Object.keys(actions)[0]!;
	const cueOverride = [...scene.cues].reverse().find(c => {
		if (!c.action || !actions[c.action]) return false;
		const dt = now - (scene.startSec + c.atSec);
		const clip = actions[c.action]!;
		const win = (clip.anticipationSec ?? 0.08) + (clip.holdSec ?? 0.16) + (clip.reboundSec ?? 0.12) + 0.18;
		return dt >= 0 && dt <= win;
	});
	const activeKey = cueOverride?.action ?? (scene.characterAction && actions[scene.characterAction] ? scene.characterAction : defaultKey);
	const clip = actions[activeKey]!;
	const clipFrames = clip.frames.length > 0 ? clip.frames : [0];
	const ready = clip.readyFrame ?? clipFrames[0]!;
	const playMode = cueOverride ? clip.playMode : (scene.characterPlayMode ?? clip.playMode ?? "loop");
	const beatsPerCycle = scene.characterBeatsPerCycle ?? clip.beatsPerCycle ?? 2;

	if (cueOverride && clip.accentFrames && clip.accentFrames.length > 0) {
		const dt = now - (scene.startSec + cueOverride.atSec);
		return { frameIndex: clampFrame(clip.accentFrames[0]!, safeCount), actionName: activeKey, phase: "accent", hitPulse: Math.exp(-dt / 0.16) };
	}
	if (playMode === "loop") {
		const pos = bpm && bpm > 0 && beatsPerCycle > 0 ? bpmLoopIndex(frame, fps, bpm, beatsPerCycle, clipFrames.length) : stepFrame(frame, fps, clip.stepFps ?? 12) % clipFrames.length;
		return { frameIndex: clampFrame(clipFrames[pos]!, safeCount), actionName: activeKey, phase: "loop", hitPulse: 0 };
	}
	if (playMode === "pingpong") {
		const n = clipFrames.length;
		const span = n <= 1 ? 1 : n * 2 - 2;
		const raw = bpm && bpm > 0 && beatsPerCycle > 0 ? bpmLoopIndex(frame, fps, bpm, beatsPerCycle, span) : stepFrame(frame, fps, clip.stepFps ?? 12) % span;
		const pos = raw < n ? raw : span - raw;
		return { frameIndex: clampFrame(clipFrames[pos]!, safeCount), actionName: activeKey, phase: "loop", hitPulse: 0 };
	}
	if (playMode === "vocal") {
		const env = sampleVocalEnvelope(frame, sync);
		const segActive = Boolean(sync?.speechSegments?.some(s => now >= s.startSec && now <= s.endSec));
		const speaking = env > 0.14 || segActive || (Boolean(scene.narration) && (!sync || sync.vocalEnvelope.length === 0));
		if (!speaking) return { frameIndex: clampFrame(ready, safeCount), actionName: activeKey, phase: "ready", hitPulse: 0 };
		if (env > 0.65 && clip.accentFrames && clip.accentFrames.length > 0) {
			const idx = stepFrame(frame, fps, clip.stepFps ?? 8) % clip.accentFrames.length;
			return { frameIndex: clampFrame(clip.accentFrames[idx]!, safeCount), actionName: activeKey, phase: "accent", hitPulse: Math.min(1, env) };
		}
		const gestures = clipFrames.length > 1 ? clipFrames.filter(f => f !== ready) : clipFrames;
		const pool = gestures.length > 0 ? gestures : clipFrames;
		const idx = stepFrame(frame, fps, clip.stepFps ?? 8) % pool.length;
		return { frameIndex: clampFrame(pool[idx]!, safeCount), actionName: activeKey, phase: "loop", hitPulse: env * 0.45 };
	}
	const hits = collectHitEvents(clip, playMode, sync, scene, bpm);
	return resolveHitEnvelope(now, hits, clip, clipFrames, ready, safeCount, activeKey);
}`;
}
