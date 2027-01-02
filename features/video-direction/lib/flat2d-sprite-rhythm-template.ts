export function buildSpriteActionRhythmBlock(): string {
	return `type HitEvent = { t: number; accent: boolean; altIndex: number };

const NULL_CACHE_KEY = {};
const HIT_EVENT_CACHE = new WeakMap<object, WeakMap<object, WeakMap<object, Map<string, HitEvent[]>>>>();

function clampFrame(idx: number, count: number): number {
	return count <= 0 ? 0 : Math.max(0, Math.min(count - 1, Math.floor(idx)));
}

function dedupeHits(rawTimes: readonly number[], downbeats: readonly number[], hasAccent: boolean): HitEvent[] {
	const sorted = [...rawTimes].filter(t => Number.isFinite(t) && t >= 0).sort((a, b) => a - b);
	const merged: number[] = [];
	for (let i = 0; i < sorted.length; i++) {
		const t = sorted[i]!;
		if (merged.length === 0 || t - merged[merged.length - 1]! >= 0.06) merged.push(t);
	}
	const sortedDownbeats = hasAccent && downbeats.length > 0 ? [...downbeats].sort((a, b) => a - b) : [];
	let dbIdx = 0;
	let altCount = 0;
	const out: HitEvent[] = new Array(merged.length);
	for (let i = 0; i < merged.length; i++) {
		const t = merged[i]!;
		let isDownbeat = false;
		if (sortedDownbeats.length > 0) {
			while (dbIdx < sortedDownbeats.length && sortedDownbeats[dbIdx]! < t - 0.06) dbIdx++;
			if (dbIdx < sortedDownbeats.length && Math.abs(sortedDownbeats[dbIdx]! - t) <= 0.06) isDownbeat = true;
		}
		out[i] = { t, accent: isDownbeat, altIndex: altCount };
		if (!isDownbeat) altCount++;
	}
	return out;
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
	const syncKey = sync ?? NULL_CACHE_KEY;
	let bySync = HIT_EVENT_CACHE.get(scene);
	if (!bySync) {
		bySync = new WeakMap();
		HIT_EVENT_CACHE.set(scene, bySync);
	}
	let byClip = bySync.get(syncKey);
	if (!byClip) {
		byClip = new WeakMap();
		bySync.set(syncKey, byClip);
	}
	let bySig = byClip.get(clip);
	if (!bySig) {
		bySig = new Map();
		byClip.set(clip, bySig);
	}
	const cueTimes: number[] = [];
	for (let i = 0; i < scene.cues.length; i++) {
		const c = scene.cues[i]!;
		if (!c.action) cueTimes.push(scene.startSec + c.atSec);
	}
	const sig = \`\${playMode}|\${bpm ?? ""}|\${clip.trigger ?? ""}|\${clip.accentFrames?.length ?? 0}|\${scene.startSec}|\${scene.endSec}|\${cueTimes.join(",")}\`;
	const cached = bySig.get(sig);
	if (cached) return cached;

	const hasAccent = Boolean(clip.accentFrames && clip.accentFrames.length > 0);
	const downbeats = sync?.downbeatsSec ?? [];
	const trig = clip.trigger ?? (playMode === "kick-snare" ? "beat" : "onset");
	let times: number[] = [];
	if (playMode === "kick-snare") {
		if (sync) times = [...sync.kickOnsetsSec, ...sync.snareOnsetsSec, ...sync.beatsSec];
		if (times.length === 0) times = virtualBeats(bpm, scene.startSec, scene.endSec);
		if (cueTimes.length > 0) times.push(...cueTimes);
	} else if (trig === "kick") times = sync?.kickOnsetsSec ?? [];
	else if (trig === "snare") times = sync?.snareOnsetsSec ?? [];
	else if (trig === "beat") times = sync?.beatsSec.length ? sync.beatsSec : virtualBeats(bpm, scene.startSec, scene.endSec);
	else if (trig === "cue") times = cueTimes;
	else times = [...(sync?.kickOnsetsSec ?? []), ...(sync?.snareOnsetsSec ?? []), ...(sync?.emphasisCuesSec ?? []), ...cueTimes];
	if (times.length === 0) times = virtualBeats(bpm, scene.startSec, scene.endSec);
	const result = dedupeHits(times, downbeats, hasAccent);
	bySig.set(sig, result);
	return result;
}

function findLastHitIndexAtOrBefore(hits: readonly HitEvent[], now: number): number {
	let lo = 0;
	let hi = hits.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		if (hits[mid]!.t <= now) {
			ans = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return ans;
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

	const prevIdx = findLastHitIndexAtOrBefore(hits, now);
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
	if (!actions) {
		return { frameIndex: bpmLoopIndex(frame, fps, bpm, scene.characterBeatsPerCycle ?? 2, safeCount), actionName: "default", phase: "loop", hitPulse: 0 };
	}
	const actionKeys = Object.keys(actions);
	if (actionKeys.length === 0) {
		return { frameIndex: bpmLoopIndex(frame, fps, bpm, scene.characterBeatsPerCycle ?? 2, safeCount), actionName: "default", phase: "loop", hitPulse: 0 };
	}
	const now = Math.max(0, frame) / Math.max(1, fps);
	const defaultKey = manifest.defaultAction && actions[manifest.defaultAction] ? manifest.defaultAction : actionKeys[0]!;
	let cueOverride: (typeof scene.cues)[number] | undefined;
	for (let i = scene.cues.length - 1; i >= 0; i--) {
		const c = scene.cues[i]!;
		if (!c.action || !actions[c.action]) continue;
		const dt = now - (scene.startSec + c.atSec);
		const clip = actions[c.action]!;
		const win = (clip.anticipationSec ?? 0.08) + (clip.holdSec ?? 0.16) + (clip.reboundSec ?? 0.12) + 0.18;
		if (dt >= 0 && dt <= win) {
			cueOverride = c;
			break;
		}
	}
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
