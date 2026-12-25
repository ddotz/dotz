import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { flowRoot } from "./store.ts";
import { stripMarkup } from "./subtitle-engine.ts";

export type VoiceProvider = "auto" | "elevenlabs" | "openai" | "macos_say";

export type VoiceProfile = {
	provider: VoiceProvider;
	voiceId: string;
	speed?: number;
	styleInstructions?: string;
};

export type WordTiming = {
	word: string;
	startSec: number;
	endSec: number;
};

export type SynthesizedVoiceResult = {
	ok: true;
	provider: Exclude<VoiceProvider, "auto">;
	audioPath: string;
	durationSec: number;
	wordTimings: WordTiming[];
} | {
	ok: false;
	error: string;
};

export type CommercialSfxKind = "whoosh" | "sub_boom" | "pop" | "riser";

export type TimedSfxEvent = {
	kind: CommercialSfxKind;
	path: string;
	atSec: number;
	volume?: number;
};

export type TimedVoiceTrack = {
	sceneNumber: number;
	audioPath: string;
	startSec: number;
	durationSec: number;
	wordTimings: WordTiming[];
};

function runAudioCmd(
	args: string[],
	timeoutMs = 45_000,
): { ok: boolean; stdout: string; stderr: string; exitCode: number | null } {
	const proc = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
	return {
		ok: proc.exitCode === 0,
		stdout: proc.stdout ? Buffer.from(proc.stdout).toString("utf8") : "",
		stderr: proc.stderr ? Buffer.from(proc.stderr).toString("utf8") : "",
		exitCode: proc.exitCode,
	};
}

export function probeAudioDuration(audioPath: string): number {
	const abs = resolve(audioPath);
	if (!existsSync(abs)) return 0;
	const res = runAudioCmd(
		["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", abs],
		15_000,
	);
	const val = Number(res.stdout.trim());
	return res.ok && Number.isFinite(val) && val > 0 ? Number(val.toFixed(3)) : 0;
}

export function detectSpeechIslands(audioPath: string, totalDurationSec: number): Array<{ start: number; end: number }> {
	const abs = resolve(audioPath);
	if (!existsSync(abs) || totalDurationSec <= 0) return [];
	const res = runAudioCmd(
		["ffmpeg", "-hide_banner", "-i", abs, "-af", "silencedetect=n=-34dB:d=0.11", "-f", "null", "-"],
		20_000,
	);
	const silences: Array<{ start: number; end: number }> = [];
	let pendingStart: number | null = null;
	for (const line of res.stderr.split(/\r?\n/)) {
		const sMatch = /silence_start:\s*([0-9.]+)/.exec(line);
		if (sMatch) {
			pendingStart = Number(sMatch[1]);
			continue;
		}
		const eMatch = /silence_end:\s*([0-9.]+)/.exec(line);
		if (eMatch && pendingStart !== null) {
			silences.push({ start: pendingStart, end: Number(eMatch[1]) });
			pendingStart = null;
		}
	}
	if (pendingStart !== null) {
		silences.push({ start: pendingStart, end: totalDurationSec });
	}

	const islands: Array<{ start: number; end: number }> = [];
	let cursor = 0;
	for (const s of silences) {
		if (s.start > cursor + 0.05) {
			islands.push({ start: cursor, end: Math.min(totalDurationSec, s.start) });
		}
		cursor = Math.max(cursor, s.end);
	}
	if (totalDurationSec > cursor + 0.05) {
		islands.push({ start: cursor, end: totalDurationSec });
	}
	return islands.length > 0 ? islands : [{ start: 0, end: totalDurationSec }];
}

export function alignWordsToAudio(text: string, audioPath: string, durationSec?: number): WordTiming[] {
	const clean = stripMarkup(text);
	const words = clean.split(/\s+/).filter(Boolean);
	if (words.length === 0) return [];
	const dur = durationSec && durationSec > 0 ? durationSec : probeAudioDuration(audioPath);
	if (dur <= 0) return [];

	const islands = detectSpeechIslands(audioPath, dur);
	const totalSpokenSec = islands.reduce((s, is) => s + Math.max(0.05, is.end - is.start), 0);
	const totalChars = words.reduce((s, w) => s + Math.max(1, w.length), 0);

	const mapSpokenOffsetToTime = (spokenPos: number): number => {
		let rem = Math.max(0, Math.min(totalSpokenSec, spokenPos));
		for (const is of islands) {
			const len = Math.max(0.05, is.end - is.start);
			if (rem <= len + 1e-6) return is.start + rem;
			rem -= len;
		}
		const last = islands[islands.length - 1]!;
		return last.end;
	};

	const timings: WordTiming[] = [];
	let charCursor = 0;
	for (const word of words) {
		const wLen = Math.max(1, word.length);
		const sSpoken = (charCursor / totalChars) * totalSpokenSec;
		const eSpoken = ((charCursor + wLen) / totalChars) * totalSpokenSec;
		const startSec = Number(mapSpokenOffsetToTime(sSpoken).toFixed(3));
		const endSec = Number(Math.max(startSec + 0.08, mapSpokenOffsetToTime(eSpoken)).toFixed(3));
		timings.push({ word, startSec, endSec });
		charCursor += wLen;
	}
	return timings;
}

function alignFromElevenLabsChars(
	text: string,
	alignment: { characters?: string[]; character_start_times_seconds?: number[]; character_end_times_seconds?: number[] },
): WordTiming[] {
	const chars = alignment.characters ?? [];
	const starts = alignment.character_start_times_seconds ?? [];
	const ends = alignment.character_end_times_seconds ?? [];
	if (chars.length === 0 || chars.length !== starts.length || chars.length !== ends.length) return [];
	const out: WordTiming[] = [];
	let curWord = "";
	let curStart = -1;
	let curEnd = -1;
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i]!;
		if (/\s/.test(ch)) {
			if (curWord) {
				out.push({ word: curWord, startSec: Number(curStart.toFixed(3)), endSec: Number(Math.max(curStart + 0.06, curEnd).toFixed(3)) });
				curWord = "";
				curStart = -1;
			}
			continue;
		}
		if (curStart < 0) curStart = starts[i]!;
		curEnd = ends[i]!;
		curWord += ch;
	}
	if (curWord && curStart >= 0) {
		out.push({ word: curWord, startSec: Number(curStart.toFixed(3)), endSec: Number(Math.max(curStart + 0.06, curEnd).toFixed(3)) });
	}
	if (out.length === 0 && text.trim()) return [];
	return out;
}

async function synthesizeElevenLabs(
	text: string,
	profile: VoiceProfile,
	outputWavPath: string,
	apiKey: string,
): Promise<SynthesizedVoiceResult> {
	const voiceId = profile.voiceId || "21m00Tcm4TlvDq8ikWAM";
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 30_000);
	try {
		const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps`, {
			method: "POST",
			headers: {
				"xi-api-key": apiKey,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				text,
				model_id: "eleven_multilingual_v2",
				voice_settings: { stability: 0.48, similarity_boost: 0.8, style: 0.35, use_speaker_boost: true },
			}),
			signal: controller.signal,
		});
		if (!res.ok) return { ok: false, error: `ElevenLabs HTTP ${res.status}` };
		const data = (await res.json()) as {
			audio_base64?: string;
			alignment?: { characters?: string[]; character_start_times_seconds?: number[]; character_end_times_seconds?: number[] };
		};
		if (!data.audio_base64) return { ok: false, error: "ElevenLabs returned empty audio" };
		const absOut = resolve(outputWavPath);
		mkdirSync(dirname(absOut), { recursive: true });
		const tmpMp3 = `${absOut}.${process.pid}.${Date.now()}.tmp.mp3`;
		const tmpWav = `${absOut}.${process.pid}.${Date.now()}.tmp.wav`;
		writeFileSync(tmpMp3, Buffer.from(data.audio_base64, "base64"));
		const conv = runAudioCmd(["ffmpeg", "-y", "-v", "error", "-i", tmpMp3, "-ar", "48000", "-ac", "2", tmpWav], 25_000);
		try {
			unlinkSync(tmpMp3);
		} catch (err) {
			void err;
		}
		if (!conv.ok || !existsSync(tmpWav)) return { ok: false, error: `ElevenLabs decode failed: ${conv.stderr}` };
		renameSync(tmpWav, absOut);
		const durationSec = probeAudioDuration(absOut);
		const nativeWords = data.alignment ? alignFromElevenLabsChars(text, data.alignment) : [];
		const wordTimings = nativeWords.length > 0 ? nativeWords : alignWordsToAudio(text, absOut, durationSec);
		return { ok: true, provider: "elevenlabs", audioPath: absOut, durationSec, wordTimings };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	} finally {
		clearTimeout(timer);
	}
}

async function synthesizeOpenAiTts(
	text: string,
	profile: VoiceProfile,
	outputWavPath: string,
	apiKey: string,
): Promise<SynthesizedVoiceResult> {
	const voice = profile.voiceId || "coral";
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 30_000);
	try {
		const res = await fetch("https://api.openai.com/v1/audio/speech", {
			method: "POST",
			headers: {
				authorization: `Bearer ${apiKey}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: "gpt-4o-mini-tts",
				voice,
				input: text,
				speed: Math.max(0.75, Math.min(1.3, profile.speed ?? 1.0)),
				...(profile.styleInstructions ? { instructions: profile.styleInstructions } : {}),
				response_format: "wav",
			}),
			signal: controller.signal,
		});
		if (!res.ok) return { ok: false, error: `OpenAI TTS HTTP ${res.status}` };
		const buf = new Uint8Array(await res.arrayBuffer());
		const absOut = resolve(outputWavPath);
		mkdirSync(dirname(absOut), { recursive: true });
		const tmpRaw = `${absOut}.${process.pid}.${Date.now()}.tmp.raw.wav`;
		const tmpWav = `${absOut}.${process.pid}.${Date.now()}.tmp.wav`;
		writeFileSync(tmpRaw, buf);
		const conv = runAudioCmd(["ffmpeg", "-y", "-v", "error", "-i", tmpRaw, "-ar", "48000", "-ac", "2", tmpWav], 20_000);
		try {
			unlinkSync(tmpRaw);
		} catch (err) {
			void err;
		}
		if (!conv.ok || !existsSync(tmpWav)) return { ok: false, error: `OpenAI TTS convert failed: ${conv.stderr}` };
		renameSync(tmpWav, absOut);
		const durationSec = probeAudioDuration(absOut);
		const wordTimings = alignWordsToAudio(text, absOut, durationSec);
		return { ok: true, provider: "openai", audioPath: absOut, durationSec, wordTimings };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	} finally {
		clearTimeout(timer);
	}
}

const MULTILINGUAL_MACOS_VOICES = new Set(["Eddy", "Flo", "Grandma", "Grandpa", "Reed", "Rocko", "Sandy", "Shelley"]);

function resolveMacOsVoice(rawVoice: string, text: string): string {
	const v = rawVoice.trim() || "Yuna";
	if (/[가-힣]/.test(text) && MULTILINGUAL_MACOS_VOICES.has(v)) {
		return `${v} (한국어(한국))`;
	}
	return v;
}

function runMacOsSayOnce(spoken: string, voice: string, rate: number, absOut: string): { ok: true; durationSec: number } | { ok: false; error: string } {
	const tmpAiff = `${absOut}.${process.pid}.${Date.now()}.tmp.aiff`;
	const tmpWav = `${absOut}.${process.pid}.${Date.now()}.tmp.wav`;
	const sayRes = runAudioCmd(["say", "-v", voice, "-r", String(rate), "-o", tmpAiff, spoken], 25_000);
	if (!sayRes.ok || !existsSync(tmpAiff)) {
		return { ok: false, error: `macOS say failed: ${sayRes.stderr.trim() || `exit ${sayRes.exitCode}`}` };
	}
	const conv = runAudioCmd(["ffmpeg", "-y", "-v", "error", "-i", tmpAiff, "-ar", "48000", "-ac", "2", tmpWav], 20_000);
	try {
		unlinkSync(tmpAiff);
	} catch (err) {
		void err;
	}
	if (!conv.ok || !existsSync(tmpWav)) {
		return { ok: false, error: `macOS say convert failed: ${conv.stderr}` };
	}
	renameSync(tmpWav, absOut);
	return { ok: true, durationSec: probeAudioDuration(absOut) };
}

function synthesizeMacOsSay(text: string, profile: VoiceProfile, outputWavPath: string): SynthesizedVoiceResult {
	const absOut = resolve(outputWavPath);
	mkdirSync(dirname(absOut), { recursive: true });
	const spoken = text.replace(/^\([^)]{1,24}\)\s*/, "").trim() || text;
	const rate = Math.round(185 * Math.max(0.75, Math.min(1.35, profile.speed ?? 1.0)));
	const primaryVoice = resolveMacOsVoice(profile.voiceId || "Yuna", spoken);
	let attempt = runMacOsSayOnce(spoken, primaryVoice, rate, absOut);
	if ((!attempt.ok || (attempt.durationSec < 0.25 && spoken.length >= 4)) && primaryVoice !== "Yuna") {
		attempt = runMacOsSayOnce(spoken, "Yuna", rate, absOut);
	}
	if (!attempt.ok) return attempt;
	const wordTimings = alignWordsToAudio(spoken, absOut, attempt.durationSec);
	return { ok: true, provider: "macos_say", audioPath: absOut, durationSec: attempt.durationSec, wordTimings };
}

export async function synthesizeSceneVoiceover(opts: {
	text: string;
	outputWavPath: string;
	profile?: VoiceProfile;
	env?: NodeJS.ProcessEnv;
}): Promise<SynthesizedVoiceResult> {
	const clean = stripMarkup(opts.text);
	if (!clean) return { ok: false, error: "Empty dialogue text" };
	const env = opts.env ?? process.env;
	const profile: VoiceProfile = opts.profile ?? { provider: "auto", voiceId: "" };
	const elKey = env.ELEVENLABS_API_KEY?.trim();
	const oaKey = env.OPENAI_API_KEY?.trim();

	const chosen: Exclude<VoiceProvider, "auto"> =
		profile.provider !== "auto"
			? profile.provider
			: elKey
				? "elevenlabs"
				: oaKey
					? "openai"
					: "macos_say";

	if (chosen === "elevenlabs") {
		if (!elKey) return { ok: false, error: "ELEVENLABS_API_KEY is not set" };
		return await synthesizeElevenLabs(clean, profile, opts.outputWavPath, elKey);
	}
	if (chosen === "openai") {
		if (!oaKey) return { ok: false, error: "OPENAI_API_KEY is not set" };
		return await synthesizeOpenAiTts(clean, profile, opts.outputWavPath, oaKey);
	}
	return synthesizeMacOsSay(clean, profile, opts.outputWavPath);
}

export function ensureCommercialSfxAsset(dataDir: string, kind: CommercialSfxKind): string {
	const dir = join(flowRoot(dataDir), "sfx");
	mkdirSync(dir, { recursive: true });
	const dest = join(dir, `sfx-${kind}.wav`);
	if (existsSync(dest)) return dest;

	const tmp = `${dest}.${process.pid}.${Date.now()}.tmp.wav`;
	let args: string[];
	if (kind === "whoosh") {
		args = [
			"ffmpeg",
			"-y",
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"anoisesrc=color=pink:r=48000:d=0.42:a=0.45",
			"-af",
			"highpass=f=220,lowpass=f=2800,afade=t=in:st=0:d=0.16:curve=qsin,afade=t=out:st=0.20:d=0.22:curve=qsin,aformat=channel_layouts=stereo",
			tmp,
		];
	} else if (kind === "sub_boom") {
		args = [
			"ffmpeg",
			"-y",
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"aevalsrc='0.7*sin(2*PI*(72*exp(-3.4*t)+32)*t)*exp(-4.2*t)':s=48000:d=0.65:c=stereo",
			"-af",
			"lowpass=f=180,afade=t=in:st=0:d=0.015,afade=t=out:st=0.35:d=0.30",
			tmp,
		];
	} else if (kind === "pop") {
		args = [
			"ffmpeg",
			"-y",
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"aevalsrc='0.45*sin(2*PI*(480+620*t/0.12)*t)*exp(-24*t)':s=48000:d=0.14:c=stereo",
			"-af",
			"highpass=f=260,lowpass=f=3200,afade=t=in:st=0:d=0.008",
			tmp,
		];
	} else {
		args = [
			"ffmpeg",
			"-y",
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"anoisesrc=color=pink:r=48000:d=0.85:a=0.32",
			"-af",
			"highpass=f=400,lowpass=f=4200,afade=t=in:st=0:d=0.72:curve=exp,afade=t=out:st=0.75:d=0.10,aformat=channel_layouts=stereo",
			tmp,
		];
	}

	const res = runAudioCmd(args, 20_000);
	if (!res.ok || !existsSync(tmp)) {
		try {
			if (existsSync(tmp)) unlinkSync(tmp);
		} catch (err) {
			void err;
		}
		throw new Error(`Failed to synthesize SFX ${kind}: ${res.stderr}`);
	}
	renameSync(tmp, dest);
	return dest;
}
