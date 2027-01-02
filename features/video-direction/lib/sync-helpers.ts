export type TimeSegment = {
	startSec: number;
	endSec: number;
	startFrame: number;
	endFrame: number;
};

export type SubtitleCue = {
	index: number;
	startSec: number;
	endSec: number;
	startFrame: number;
	endFrame: number;
	text: string;
};

export type SuggestedSfxCue = {
	frame: number;
	timeSec: number;
	preset: string;
	reason: string;
	gainDb: number;
};

const STDOUT_CURVE_MAX = 180;

export function round3(n: number): number {
	return Math.round(n * 1000) / 1000;
}

export function timeToFrame(sec: number, fps: number): number {
	return Math.max(0, Math.round(sec * fps));
}

export function computeMaxEventSec(durationSec: number, fps: number): number {
	if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
	const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
	const margin = Math.max(0.05, 0.5 / safeFps);
	return Math.max(0, durationSec - margin);
}

export function conditionNoveltyForTempo(novelty: Float64Array, robustPeak: number): Float64Array {
	const n = novelty.length;
	const out = new Float64Array(n);
	if (n < 3 || !Number.isFinite(robustPeak) || robustPeak <= 1e-6) return out;
	const ref = robustPeak;
	const ceiling = ref * 1.6;
	const comp = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		const v = novelty[i]!;
		if (v <= 0) continue;
		comp[i] = v <= ref ? v : Math.min(ceiling, ref * (1 + 0.5 * Math.log1p((v - ref) / ref)));
	}
	const halfWin = 20;
	const prefix = new Float64Array(n + 1);
	for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i]! + comp[i]!;
	for (let i = 0; i < n; i++) {
		const lo = Math.max(0, i - halfWin);
		const hi = Math.min(n, i + halfWin + 1);
		const mean = (prefix[hi]! - prefix[lo]!) / (hi - lo);
		out[i] = Math.max(0, comp[i]! - mean);
	}
	return out;
}

function parseTimestamp(raw: string): number {
	const cleaned = raw.trim().replace(",", ".");
	const parts = cleaned.split(":").map(Number);
	if (parts.some(p => !Number.isFinite(p))) return Number.NaN;
	if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
	if (parts.length === 2) return parts[0]! * 60 + parts[1]!;
	if (parts.length === 1) return parts[0]!;
	return Number.NaN;
}

export function parseSubtitles(rawText: string, ext: string, fps: number): SubtitleCue[] {
	const lower = ext.toLowerCase();
	if (lower === ".json") {
		const parsed = JSON.parse(rawText) as unknown;
		const list = Array.isArray(parsed)
			? parsed
			: parsed && typeof parsed === "object"
				? ((parsed as Record<string, unknown>).cues ?? (parsed as Record<string, unknown>).segments)
				: null;
		if (!Array.isArray(list)) {
			throw new Error("자막 JSON은 배열이거나 { cues | segments } 형태여야 해요");
		}
		const cues: SubtitleCue[] = [];
		for (let i = 0; i < list.length; i++) {
			const item = list[i] as Record<string, unknown>;
			const start = Number(item.startSec ?? item.start ?? 0);
			const end = Number(item.endSec ?? item.end ?? start);
			const text = String(item.text ?? "").trim();
			if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || !text) continue;
			cues.push({
				index: cues.length + 1,
				startSec: round3(start),
				endSec: round3(end),
				startFrame: timeToFrame(start, fps),
				endFrame: timeToFrame(end, fps),
				text,
			});
		}
		return cues;
	}

	const normalized = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
	const blocks = normalized.split(/\n{2,}/);
	const cues: SubtitleCue[] = [];
	const rangeRe = /(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})/;

	for (const block of blocks) {
		const lines = block
			.split("\n")
			.map(l => l.trim())
			.filter(Boolean);
		if (lines.length === 0) continue;
		const tsIdx = lines.findIndex(l => rangeRe.test(l));
		if (tsIdx < 0) continue;
		const match = rangeRe.exec(lines[tsIdx]!);
		if (!match) continue;
		const start = parseTimestamp(match[1]!);
		const end = parseTimestamp(match[2]!);
		const text = lines
			.slice(tsIdx + 1)
			.join(" ")
			.replace(/<[^>]+>/g, "")
			.trim();
		if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || !text) continue;
		cues.push({
			index: cues.length + 1,
			startSec: round3(start),
			endSec: round3(end),
			startFrame: timeToFrame(start, fps),
			endFrame: timeToFrame(end, fps),
			text,
		});
	}
	return cues;
}

export function smoothEnergyCurve(curve: readonly number[], window = 3): number[] {
	const n = curve.length;
	if (n === 0) return [];
	const half = Math.max(0, Math.floor(window / 2));
	const out: number[] = new Array(n);
	for (let i = 0; i < n; i++) {
		const lo = Math.max(0, i - half);
		const hi = Math.min(n - 1, i + half);
		let sum = 0;
		for (let j = lo; j <= hi; j++) sum += curve[j]!;
		out[i] = round3(sum / (hi - lo + 1));
	}
	return out;
}

export function downsampleEnergyCurve(
	curve: readonly number[],
	durationSec: number,
	fps: number,
	maxSamples = STDOUT_CURVE_MAX,
): { curve: number[]; hz: number } {
	if (curve.length <= maxSamples) {
		return { curve: [...curve], hz: round3(fps) };
	}
	const out: number[] = new Array(maxSamples);
	const step = curve.length / maxSamples;
	for (let i = 0; i < maxSamples; i++) {
		const lo = Math.floor(i * step);
		const hi = Math.min(curve.length, Math.max(lo + 1, Math.floor((i + 1) * step)));
		let peak = 0;
		for (let j = lo; j < hi; j++) {
			if (curve[j]! > peak) peak = curve[j]!;
		}
		out[i] = round3(peak);
	}
	const hz = durationSec > 0 ? round3(maxSamples / durationSec) : round3(fps);
	return { curve: out, hz };
}

export function computeSuggestedShotBounds(
	durationSec: number,
	speechSegments: readonly TimeSegment[],
	silenceSegments: readonly TimeSegment[],
	onsetsSec: readonly number[],
	strengths: readonly number[],
): number[] {
	if (!Number.isFinite(durationSec) || durationSec <= 3.2) return [];
	const minCut = 2.0;
	const maxCut = 4.5;
	const targetCut = 3.2;
	const minTail = 1.2;

	const candidates: { timeSec: number; priority: number }[] = [];
	for (const s of silenceSegments) {
		if (s.endSec - s.startSec >= 0.2) {
			const mid = round3((s.startSec + s.endSec) / 2);
			if (mid > 0.5 && mid < durationSec - minTail) {
				candidates.push({ timeSec: mid, priority: 3 });
			}
		}
	}
	for (const seg of speechSegments) {
		if (seg.startSec > 0.5 && seg.startSec < durationSec - minTail) {
			candidates.push({ timeSec: seg.startSec, priority: 2.5 });
		}
	}
	for (let i = 0; i < onsetsSec.length; i++) {
		if ((strengths[i] ?? 0) >= 0.55) {
			const t = onsetsSec[i]!;
			if (t > 0.5 && t < durationSec - minTail) {
				candidates.push({ timeSec: t, priority: 2 });
			}
		}
	}

	const bounds: number[] = [];
	let cursor = 0;
	while (durationSec - cursor > maxCut) {
		const lo = cursor + minCut;
		const hi = Math.min(cursor + maxCut, durationSec - minTail);
		if (hi < lo) break;
		const ideal = cursor + targetCut;
		let bestTime: number | null = null;
		let bestScore = -Infinity;
		for (const c of candidates) {
			if (c.timeSec < lo || c.timeSec > hi) continue;
			const score = c.priority - Math.abs(c.timeSec - ideal) * 0.45;
			if (score > bestScore) {
				bestScore = score;
				bestTime = c.timeSec;
			}
		}
		const chosen = round3(bestTime ?? Math.min(ideal, hi));
		if (chosen <= cursor + 0.5 || durationSec - chosen < 0.8) break;
		bounds.push(chosen);
		cursor = chosen;
	}

	if (bounds.length === 0 && durationSec > 3.2) {
		const lo = minCut;
		const hi = durationSec - minTail;
		if (hi >= lo) {
			let bestPause: number | null = null;
			let bestDist = Infinity;
			for (const c of candidates) {
				if (c.priority < 3 || c.timeSec < lo || c.timeSec > hi) continue;
				const dist = Math.abs(c.timeSec - durationSec / 2);
				if (dist < bestDist) {
					bestDist = dist;
					bestPause = c.timeSec;
				}
			}
			if (bestPause !== null) bounds.push(round3(bestPause));
		}
	}

	return bounds;
}

function classifySubtitleCue(text: string): { preset: string; reason: string; gainDb: number } | null {
	if (/충격|폭락|폭등|경고|주의|금지|폭발|위험|결국|드디어/.test(text)) {
		return { preset: "impact", reason: `강조 키워드("${text.slice(0, 18)}")`, gainDb: -8 };
	}
	if (/[!?]|핵심|정답|비밀|포인트|꿀팁|중요/.test(text)) {
		return { preset: "ding_bright", reason: `핵심/감탄 자막("${text.slice(0, 18)}")`, gainDb: -10 };
	}
	if (/\d+\s*(%|원|달러|억|만|배|초|위|개|명)/.test(text)) {
		return { preset: "pop", reason: `수치 강조("${text.slice(0, 18)}")`, gainDb: -10 };
	}
	if (/하지만|반면|그런데|결론|요약|다음|첫째|둘째|셋째|1\.|2\.|3\./.test(text)) {
		return { preset: "whoosh", reason: `장면/논점 전환("${text.slice(0, 18)}")`, gainDb: -11 };
	}
	return null;
}

export function buildSuggestedCues(
	onsetsSec: readonly number[],
	strengths: readonly number[],
	speechSegments: readonly TimeSegment[],
	subtitleCues: readonly SubtitleCue[] | undefined,
	fps: number,
): SuggestedSfxCue[] {
	const raw: (SuggestedSfxCue & { priority: number })[] = [];

	if (subtitleCues) {
		for (let i = 0; i < subtitleCues.length; i++) {
			const cue = subtitleCues[i]!;
			const hit = classifySubtitleCue(cue.text);
			if (hit) {
				raw.push({
					timeSec: cue.startSec,
					frame: cue.startFrame,
					preset: hit.preset,
					reason: hit.reason,
					gainDb: hit.gainDb,
					priority: 3,
				});
			} else if (i === 0 || cue.startSec - subtitleCues[i - 1]!.endSec >= 0.8) {
				raw.push({
					timeSec: cue.startSec,
					frame: cue.startFrame,
					preset: "click_soft",
					reason: `자막 구간 진입(#${cue.index})`,
					gainDb: -14,
					priority: 1,
				});
			}
		}
	}

	for (let i = 0; i < speechSegments.length; i++) {
		const seg = speechSegments[i]!;
		const prevEnd = i > 0 ? speechSegments[i - 1]!.endSec : -2;
		if (seg.startSec - prevEnd >= 0.65) {
			raw.push({
				timeSec: seg.startSec,
				frame: seg.startFrame,
				preset: i === 0 ? "pop" : "swish",
				reason: i === 0 ? "오프닝 발화 진입" : "무음 후 발화 재개",
				gainDb: -12,
				priority: 2,
			});
		}
	}

	for (let i = 0; i < onsetsSec.length; i++) {
		const strength = strengths[i] ?? 0;
		if (strength < 0.62) continue;
		const t = onsetsSec[i]!;
		raw.push({
			timeSec: t,
			frame: timeToFrame(t, fps),
			preset: strength >= 0.85 ? "impact" : "whoosh",
			reason: strength >= 0.85 ? `강한 온셋 피크(${strength.toFixed(2)})` : `리듬 전환 온셋(${strength.toFixed(2)})`,
			gainDb: strength >= 0.85 ? -9 : -12,
			priority: strength >= 0.85 ? 2.5 : 1.5,
		});
	}

	raw.sort((a, b) => (a.timeSec !== b.timeSec ? a.timeSec - b.timeSec : b.priority - a.priority));

	const selected: (SuggestedSfxCue & { priority: number })[] = [];
	const minSpacingSec = 0.85;
	for (const item of raw) {
		const prev = selected[selected.length - 1];
		if (!prev || item.timeSec - prev.timeSec >= minSpacingSec) {
			selected.push(item);
		} else if (item.priority > prev.priority) {
			selected[selected.length - 1] = item;
		}
	}

	return selected.map(({ priority: _p, ...cue }) => cue);
}
