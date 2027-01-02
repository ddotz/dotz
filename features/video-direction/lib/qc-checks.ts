import { basename, dirname, extname, join } from "node:path";
import { getPlatformSpec, type PlatformId } from "./catalog.ts";
import { shellQuote } from "./store.ts";

export type QcStatus = "pass" | "warn" | "fail";
export type QcCheck = { id: string; status: QcStatus; summary: string; detail?: string; fixHint?: string };
export type SurgicalTarget = {
	startSec: number;
	endSec: number;
	checkId: string;
	severity: "fail" | "warn";
	action: string;
};
export type BlackInterval = { start: number; end: number; duration: number };
export type FreezeInterval = { start: number; end: number; duration: number };
export type SilenceInterval = { start: number; end: number; duration: number };
export type LoudnormMetrics = { inputI: number | null; inputTp: number | null; inputLra: number | null; inputThresh?: number | null };

export type VideoProbeMeta = {
	codec: string;
	pixFmt: string;
	width: number;
	height: number;
	fps: number;
	durationSec: number;
	videoDurationSec?: number;
	audioDurationSec?: number;
	rotation?: number;
	hasAudio: boolean;
	audioCodec?: string;
	sampleRate?: number;
	channels?: number;
};

const MODERN_ALT_CODECS = new Set(["hevc", "av1", "vp9"]);

export function parseSilenceDetect(stderr: string, fallbackDurationSec?: number): SilenceInterval[] {
	const out: SilenceInterval[] = [];
	let openStart: number | null = null;
	for (const line of stderr.split(/\r?\n/)) {
		const startMatch = /silence_start:\s*([0-9.]+)/.exec(line);
		if (startMatch) {
			openStart = Number(startMatch[1]);
			continue;
		}
		const endMatch = /silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/.exec(line);
		if (endMatch) {
			const end = Number(endMatch[1]);
			const duration = Number(endMatch[2]);
			const start = openStart ?? Math.max(0, Number((end - duration).toFixed(3)));
			if (Number.isFinite(start) && Number.isFinite(end) && Number.isFinite(duration)) {
				out.push({ start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), duration: Number(duration.toFixed(3)) });
			}
			openStart = null;
		}
	}
	if (openStart !== null && Number.isFinite(openStart) && fallbackDurationSec && fallbackDurationSec > openStart) {
		out.push({
			start: Number(openStart.toFixed(3)),
			end: Number(fallbackDurationSec.toFixed(3)),
			duration: Number((fallbackDurationSec - openStart).toFixed(3)),
		});
	}
	return out;
}

function evaluateAudioCheck(
	qIn: string,
	outDir: string,
	stem: string,
	meta: VideoProbeMeta,
	loudness: LoudnormMetrics | null,
	silentOk: boolean,
): QcCheck {
	const loudOut = shellQuote(join(outDir, `${stem}-loudnorm.mp4`));
	const audioOut = shellQuote(join(outDir, `${stem}-audio.mp4`));
	const loudFix = `ffmpeg -y -i ${qIn} -c:v copy -af "loudnorm=I=-14:TP=-1.5:LRA=11" -ar 48000 -c:a aac -b:a 192k ${loudOut}`;

	if (!meta.hasAudio) {
		return {
			id: "audio_loudness",
			status: silentOk ? "pass" : "warn",
			summary: silentOk ? "오디오 트랙 없음 (--silent-ok 허용)" : "오디오 트랙이 없어요 (의도된 무음이면 --silent-ok 사용)",
			...(!silentOk
				? { fixHint: `ffmpeg -y -i ${qIn} -i <audio.wav> -map 0:V:0 -map 1:a:0 -c:v copy -ar 48000 -c:a aac -b:a 192k -shortest ${audioOut} (의도된 무음이면 --silent-ok 사용)` }
				: {}),
		};
	}
	if (!loudness) {
		return { id: "audio_loudness", status: "fail", summary: "오디오 음압 측정 결과를 읽지 못했어요", fixHint: loudFix };
	}
	if (loudness.inputI === null) {
		if (silentOk) return { id: "audio_loudness", status: "pass", summary: "완전 무음 오디오 트랙 (--silent-ok 허용)" };
		if (meta.durationSec < 0.5 && loudness.inputTp !== null && loudness.inputTp > -60) {
			return {
				id: "audio_loudness",
				status: "warn",
				summary: `영상이 짧아(<0.5s) EBU R128 400ms 게이팅 통합 음압을 측정할 수 없어요 (TP ${loudness.inputTp} dBTP)`,
			};
		}
		return {
			id: "audio_loudness",
			status: "fail",
			summary: "완전 무음 오디오 트랙이에요 (통합 음압 측정 불가)",
			fixHint: `BGM·나레이션 오디오를 합성하거나 의도된 무음이면 --silent-ok로 재검수하세요 (예: ffmpeg -y -i ${qIn} -i <audio.wav> -map 0:V:0 -map 1:a:0 -c:v copy -ar 48000 -c:a aac -b:a 192k -shortest ${audioOut})`,
		};
	}
	if (loudness.inputTp !== null && loudness.inputTp > 0.0) {
		return {
			id: "audio_loudness",
			status: "fail",
			summary: `오디오 디지털 클리핑 탐지 (${loudness.inputI} LUFS, TP ${loudness.inputTp} dBTP > 0.0 dBTP)`,
			fixHint: loudFix,
		};
	}
	if (loudness.inputI < -24 || loudness.inputI > -8) {
		return {
			id: "audio_loudness",
			status: "fail",
			summary: `통합 음압 범위 이탈 (${loudness.inputI} LUFS, TP ${loudness.inputTp ?? "N/A"} dBTP; 목표 -14 LUFS)`,
			fixHint: loudFix,
		};
	}
	if (loudness.inputI < -16.5 || loudness.inputI > -11.5 || (loudness.inputTp !== null && loudness.inputTp > -1.0)) {
		return {
			id: "audio_loudness",
			status: "warn",
			summary: `통합 음압 권장 범위 벗어남 (${loudness.inputI} LUFS, TP ${loudness.inputTp ?? "N/A"} dBTP; 목표 -14 LUFS / TP <= -1.0)`,
			fixHint: loudFix,
		};
	}
	return { id: "audio_loudness", status: "pass", summary: `오디오 음압 정상 (${loudness.inputI} LUFS, TP ${loudness.inputTp ?? "N/A"} dBTP)` };
}

function evaluateAvSyncDrift(meta: VideoProbeMeta, silentOk: boolean): QcCheck {
	if (!meta.hasAudio || silentOk) {
		return {
			id: "av_sync_drift",
			status: "pass",
			summary: !meta.hasAudio ? "무오디오 트랙 — A/V 싱크 드리프트 생략" : "무음 허용(--silent-ok) — A/V 싱크 드리프트 생략",
		};
	}
	const vDur = meta.videoDurationSec;
	const aDur = meta.audioDurationSec;
	if (!vDur || !aDur) {
		return { id: "av_sync_drift", status: "pass", summary: "A/V 스트림 길이 메타데이터 기준 정상" };
	}
	const drift = Number(Math.abs(vDur - aDur).toFixed(3));
	if (drift > 1.5) {
		return {
			id: "av_sync_drift",
			status: "fail",
			summary: `A/V 스트림 길이 불일치 심함 (${drift.toFixed(2)}s 차이; 비디오 ${vDur.toFixed(2)}s vs 오디오 ${aDur.toFixed(2)}s)`,
			fixHint: `video.ts mix --duration ${vDur.toFixed(2)} 또는 ffmpeg -shortest로 비디오·오디오 길이를 맞추세요`,
		};
	}
	if (drift > 0.5) {
		return {
			id: "av_sync_drift",
			status: "warn",
			summary: `A/V 스트림 길이 미세 드리프트 탐지 (${drift.toFixed(2)}s 차이; 비디오 ${vDur.toFixed(2)}s vs 오디오 ${aDur.toFixed(2)}s)`,
			fixHint: `비디오(${vDur.toFixed(2)}s)와 오디오(${aDur.toFixed(2)}s) 끝점 트림을 정렬하세요`,
		};
	}
	return { id: "av_sync_drift", status: "pass", summary: `A/V 싱크 드리프트 정상 (${drift.toFixed(2)}s)` };
}

function evaluateAudioDynamics(
	meta: VideoProbeMeta,
	loudness: LoudnormMetrics | null,
	silenceIntervals: readonly SilenceInterval[],
	silentOk: boolean,
): QcCheck {
	if (!meta.hasAudio || silentOk || !loudness || loudness.inputI === null) {
		return {
			id: "audio_dynamics",
			status: "pass",
			summary: !meta.hasAudio
				? "무오디오 트랙 — 오디오 다이나믹스 생략"
				: silentOk
					? "무음 허용(--silent-ok) — 오디오 다이나믹스 생략"
					: "오디오 음압 미측정 — 다이나믹스 생략",
		};
	}

	const issues: string[] = [];
	const dur = Math.max(meta.durationSec, 0.001);
	const totalSilence = silenceIntervals.reduce((acc, s) => acc + s.duration, 0);
	const silenceRatio = totalSilence / dur;
	const midDeadAir = silenceIntervals.find(
		s => s.duration >= 2.5 && ((s.start > 0.2 && s.end < dur - 0.2) || dur >= 3.5),
	);

	if (silenceRatio >= 0.25) {
		issues.push(`무음 공백 과다(${Math.round(silenceRatio * 100)}%, ${totalSilence.toFixed(1)}s/${dur.toFixed(1)}s)`);
	} else if (midDeadAir) {
		issues.push(`중간 무음 공백(${midDeadAir.start.toFixed(1)}s~${midDeadAir.end.toFixed(1)}s, ${midDeadAir.duration.toFixed(1)}s)`);
	}

	if (meta.durationSec >= 5.0 && loudness.inputLra !== null) {
		if (loudness.inputLra > 18) {
			issues.push(`LRA 과다(${loudness.inputLra} LU > 18 LU, 볼륨 편차 큼)`);
		} else if (loudness.inputLra < 1.0) {
			issues.push(`LRA 극단적 축소(${loudness.inputLra} LU < 1.0 LU, 과압축 또는 단조로움)`);
		}
	}

	if (issues.length > 0) {
		return {
			id: "audio_dynamics",
			status: "warn",
			summary: `오디오 다이나믹스 주의: ${issues.join(" · ")}`,
			fixHint: "video.ts mix --ambience room_tone --duck-db -20 --lufs -14로 룸톤·자동 덕킹·컴프레서를 적용하세요",
		};
	}
	return {
		id: "audio_dynamics",
		status: "pass",
		summary: `오디오 다이나믹스 정상 (LRA ${loudness.inputLra ?? "N/A"} LU · 무음 ${silenceIntervals.length}건)`,
	};
}

function evaluateMotionPacing(meta: VideoProbeMeta, freezeIntervals: readonly FreezeInterval[]): QcCheck {
	const dur = Math.max(meta.durationSec, 0.001);
	const openingStall = freezeIntervals.find(f => f.start < 1.5 && f.duration >= 1.0);
	const staticCuts = freezeIntervals.filter(f => f.duration >= 2.0);
	const staticDur = staticCuts.reduce((acc, f) => acc + f.duration, 0);
	const staticRatio = staticDur / dur;

	const reasons: string[] = [];
	if (openingStall) {
		reasons.push(`오프닝 정체(${openingStall.start.toFixed(2)}s~${openingStall.end.toFixed(2)}s, ${openingStall.duration.toFixed(2)}s)`);
	}
	if (staticCuts.length > 0 && staticRatio >= 0.25) {
		reasons.push(`2초+ 정적 컷 비중 과다(${Math.round(staticRatio * 100)}%, ${staticCuts.length}건)`);
	}

	if (reasons.length > 0) {
		return {
			id: "motion_pacing",
			status: "warn",
			summary: `모션 페이싱 주의: ${reasons.join(" · ")}`,
			fixHint: "정적 구간에 미세 카메라 줌·패럴랙스·마이크로 모션·컷 리듬(2~3초 주기 시각 이벤트)을 보강하세요",
		};
	}
	return { id: "motion_pacing", status: "pass", summary: "모션 페이싱 정상 (오프닝·정적 정체 없음)" };
}

export function evaluateQcChecks(
	videoPath: string,
	meta: VideoProbeMeta,
	platform: PlatformId | undefined,
	blackIntervals: readonly BlackInterval[],
	freezeIntervals: readonly FreezeInterval[],
	silenceIntervals: readonly SilenceInterval[],
	loudness: LoudnormMetrics | null,
	silentOk: boolean,
): QcCheck[] {
	const videoDir = dirname(videoPath);
	const stem = basename(videoPath, extname(videoPath));
	const qIn = shellQuote(videoPath);
	const audioArgs = meta.hasAudio ? (meta.audioCodec === "aac" ? "-c:a copy" : "-c:a aac -b:a 192k") : "-an";
	const checks: QcCheck[] = [];

	if (!platform) {
		checks.push({
			id: "platform_unset",
			status: "warn",
			summary: "플랫폼(--platform)과 바이블(--bible)이 미지정돼 비율·세이프존 기준 검사를 건너뛰었어요",
			fixHint: "--platform youtube|shorts|reels|square 또는 --bible <slug>를 지정해 재검수하세요",
		});
	}

	const h264Out = shellQuote(join(videoDir, `${stem}-h264-yuv420p.mp4`));
	const h264Fix = `ffmpeg -y -i ${qIn} -c:v libx264 -pix_fmt yuv420p -crf 18 ${audioArgs} ${h264Out}`;
	if (meta.pixFmt !== "yuv420p") {
		checks.push({
			id: "codec_pixel_format",
			status: "fail",
			summary: `픽셀 포맷이 ${meta.pixFmt}예요 (모바일·SNS 호환을 위해 yuv420p 필요)`,
			detail: `codec=${meta.codec}, pix_fmt=${meta.pixFmt}`,
			fixHint: h264Fix,
		});
	} else if (meta.codec === "h264") {
		checks.push({ id: "codec_pixel_format", status: "pass", summary: `코덱·픽셀 포맷 정상 (${meta.codec}, ${meta.pixFmt})` });
	} else if (MODERN_ALT_CODECS.has(meta.codec)) {
		checks.push({
			id: "codec_pixel_format",
			status: "warn",
			summary: `코덱 호환성 주의 (${meta.codec}, ${meta.pixFmt} — 범용 호환은 h264 권장)`,
			detail: `codec=${meta.codec}, pix_fmt=${meta.pixFmt}`,
			fixHint: h264Fix,
		});
	} else {
		checks.push({
			id: "codec_pixel_format",
			status: "fail",
			summary: `비표준 코덱이에요 (${meta.codec}, ${meta.pixFmt} — 범용 호환을 위해 h264 필요)`,
			detail: `codec=${meta.codec}, pix_fmt=${meta.pixFmt}`,
			fixHint: h264Fix,
		});
	}

	if (meta.width <= 0 || meta.height <= 0) {
		checks.push({ id: "aspect_resolution", status: "fail", summary: "비디오 해상도를 확인할 수 없어요" });
	} else if (platform) {
		const spec = getPlatformSpec(platform);
		const ratioDiff = Math.abs(meta.width / meta.height - spec.width / spec.height) / (spec.width / spec.height);
		if (ratioDiff > 0.03) {
			const fitOut = shellQuote(join(videoDir, `${stem}-${platform}.mp4`));
			checks.push({
				id: "aspect_resolution",
				status: "fail",
				summary: `비율 불일치 (${meta.width}x${meta.height}, 기대 ${spec.aspect} ${spec.width}x${spec.height})`,
				fixHint: `ffmpeg -y -i ${qIn} -vf "scale=${spec.width}:${spec.height}:force_original_aspect_ratio=decrease,pad=${spec.width}:${spec.height}:(ow-iw)/2:(oh-ih)/2:black" -c:v libx264 -pix_fmt yuv420p ${audioArgs} ${fitOut}`,
			});
		} else if (Math.min(meta.width, meta.height) < 720) {
			checks.push({
				id: "aspect_resolution",
				status: "warn",
				summary: `해상도가 낮아요 (${meta.width}x${meta.height}, 짧은 변 720px 이상 권장)`,
				fixHint: `${spec.width}x${spec.height} 해상도로 재렌더를 권장해요`,
			});
		} else {
			checks.push({
				id: "aspect_resolution",
				status: "pass",
				summary: `해상도·비율 정상 (${meta.width}x${meta.height}, ${spec.aspect}${meta.rotation ? `, rotation=${meta.rotation}` : ""})`,
			});
		}
	} else if (Math.min(meta.width, meta.height) < 720) {
		checks.push({ id: "aspect_resolution", status: "warn", summary: `해상도가 낮아요 (${meta.width}x${meta.height}, 짧은 변 720px 이상 권장)` });
	} else {
		checks.push({ id: "aspect_resolution", status: "pass", summary: `해상도 정상 (${meta.width}x${meta.height})` });
	}

	checks.push(
		meta.durationSec <= 0
			? { id: "duration_fps", status: "fail", summary: `영상 길이가 유효하지 않아요 (${meta.durationSec}s)` }
			: { id: "duration_fps", status: "pass", summary: `길이 ${meta.durationSec}초 · ${meta.fps}fps` },
	);

	checks.push(evaluateAudioCheck(qIn, videoDir, stem, meta, loudness, silentOk));

	const openingBlack = blackIntervals.find(b => b.start <= 0.5 && b.duration >= 0.4);
	const longBlack = blackIntervals.find(b => b.duration >= 1.0);
	if (openingBlack || longBlack) {
		const target = openingBlack ?? longBlack!;
		const canTrimOpening = Boolean(openingBlack && openingBlack.end + 0.04 < meta.durationSec - 0.1);
		const trimmedOut = shellQuote(join(videoDir, `${stem}-trimmed.mp4`));
		const trimFix = canTrimOpening
			? `ffmpeg -y -ss ${(openingBlack!.end + 0.04).toFixed(2)} -i ${qIn} -c:v libx264 -pix_fmt yuv420p ${audioArgs} ${trimmedOut}`
			: openingBlack
				? "영상 대부분이 블랙 구간이에요 — 소스 렌더 파이프라인을 점검한 뒤 재렌더하세요"
				: `블랙 구간(${target.start.toFixed(2)}s~${target.end.toFixed(2)}s, ${target.duration.toFixed(2)}s)을 재렌더 또는 컷 편집으로 제거하세요`;
		checks.push({
			id: "black_frames",
			status: "fail",
			summary: openingBlack
				? `시작부 블랙 프레임 탐지 (${openingBlack.start.toFixed(2)}s~${openingBlack.end.toFixed(2)}s, ${openingBlack.duration.toFixed(2)}s)`
				: `장시간 블랙 프레임 탐지 (${target.start.toFixed(2)}s~${target.end.toFixed(2)}s, ${target.duration.toFixed(2)}s)`,
			fixHint: trimFix,
		});
	} else if (blackIntervals.length > 0) {
		checks.push({
			id: "black_frames",
			status: "warn",
			summary: `짧은 블랙 프레임 ${blackIntervals.length}건 탐지 (최대 ${Math.max(...blackIntervals.map(b => b.duration)).toFixed(2)}s)`,
		});
	} else {
		checks.push({ id: "black_frames", status: "pass", summary: "블랙 프레임 없음" });
	}

	const severeFreezes = freezeIntervals.filter(f => f.duration >= 1.5);
	const openingFreeze = severeFreezes.find(f => f.start <= 0.5 && f.duration >= 1.5);
	const longFreeze = severeFreezes.find(f => f.duration >= 3.0);
	if (openingFreeze || longFreeze) {
		const target = openingFreeze ?? longFreeze!;
		checks.push({
			id: "freeze_frames",
			status: "fail",
			summary: openingFreeze
				? `시작부 정지 화면 탐지 (${openingFreeze.start.toFixed(2)}s~${openingFreeze.end.toFixed(2)}s, ${openingFreeze.duration.toFixed(2)}s)`
				: `장시간 정지 화면 탐지 (${target.start.toFixed(2)}s~${target.end.toFixed(2)}s, ${target.duration.toFixed(2)}s)`,
			fixHint: `정지 구간(${target.start.toFixed(2)}s~${target.end.toFixed(2)}s)에 모션 이벤트를 추가하거나 해당 구간을 컷 편집하세요`,
		});
	} else if (severeFreezes.length > 0) {
		checks.push({
			id: "freeze_frames",
			status: "warn",
			summary: `정지 구간 ${severeFreezes.length}건 탐지 (최대 ${Math.max(...severeFreezes.map(f => f.duration)).toFixed(2)}s)`,
		});
	} else {
		checks.push({ id: "freeze_frames", status: "pass", summary: "정지(프리즈) 프레임 없음" });
	}

	checks.push(evaluateAvSyncDrift(meta, silentOk));
	checks.push(evaluateAudioDynamics(meta, loudness, silenceIntervals, silentOk));
	checks.push(evaluateMotionPacing(meta, freezeIntervals));

	return checks;
}

export function buildSurgicalTargets(
	meta: VideoProbeMeta,
	checks: readonly QcCheck[],
	blackIntervals: readonly BlackInterval[],
	freezeIntervals: readonly FreezeInterval[],
	silenceIntervals: readonly SilenceInterval[],
	loudness: LoudnormMetrics | null,
): SurgicalTarget[] {
	const byId = new Map(checks.map(c => [c.id, c]));
	const targets: SurgicalTarget[] = [];
	const freezeKeys = new Set<string>();

	const blackCheck = byId.get("black_frames");
	if (blackCheck && blackCheck.status !== "pass") {
		const sev = blackCheck.status;
		for (const b of blackIntervals) {
			targets.push({
				startSec: b.start,
				endSec: b.end,
				checkId: "black_frames",
				severity: sev,
				action: b.start <= 0.5
					? "시작 블랙 구간만 트림하거나 오프닝 샷을 국소 재렌더하세요"
					: "블랙 프레임 발생 샷만 국소 재렌더하거나 컷 편집으로 교체하세요",
			});
		}
	}

	const freezeCheck = byId.get("freeze_frames");
	if (freezeCheck && freezeCheck.status !== "pass") {
		const sev = freezeCheck.status;
		for (const f of freezeIntervals) {
			if (f.duration < 1.5) continue;
			freezeKeys.add(`${f.start}:${f.end}`);
			targets.push({
				startSec: f.start,
				endSec: f.end,
				checkId: "freeze_frames",
				severity: sev,
				action: "정지 화면 구간 샷만 국소 교체하거나 카메라 이동·모션 이벤트를 보강하세요",
			});
		}
	}

	const pacingCheck = byId.get("motion_pacing");
	if (pacingCheck && pacingCheck.status !== "pass") {
		const sev = pacingCheck.status;
		for (const f of freezeIntervals) {
			if (!((f.start < 1.5 && f.duration >= 1.0) || f.duration >= 2.0)) continue;
			if (freezeKeys.has(`${f.start}:${f.end}`)) continue;
			targets.push({
				startSec: f.start,
				endSec: f.end,
				checkId: "motion_pacing",
				severity: sev,
				action: "정적 컷 구간에 슬로우 줌·패럴랙스·패턴 인터럽트를 추가하세요",
			});
		}
	}

	const dynCheck = byId.get("audio_dynamics");
	if (dynCheck && dynCheck.status !== "pass") {
		const sev = dynCheck.status;
		const longSilences = silenceIntervals.filter(s => s.duration >= 1.2);
		if (longSilences.length > 0) {
			for (const s of longSilences) {
				targets.push({
					startSec: s.start,
					endSec: s.end,
					checkId: "audio_dynamics",
					severity: sev,
					action: "무음 공백 구간에 room_tone·BGM을 채우거나 컷을 트림하세요",
				});
			}
		} else {
			targets.push({
				startSec: 0,
				endSec: meta.durationSec,
				checkId: "audio_dynamics",
				severity: sev,
				action: "비디오는 유지하고 오디오만 4-Bus 컴프레서·덕킹(-14 LUFS)으로 재믹스하세요",
			});
		}
	}

	const loudCheck = byId.get("audio_loudness");
	if (loudCheck && loudCheck.status !== "pass") {
		const sev = loudCheck.status;
		const isClipping = loudness?.inputTp !== null && loudness?.inputTp !== undefined && loudness.inputTp > 0;
		targets.push({
			startSec: 0,
			endSec: meta.durationSec,
			checkId: "audio_loudness",
			severity: sev,
			action: isClipping
				? "오디오 클리핑 제거를 위해 비디오는 유지하고 오디오만 -14 LUFS / TP -1.5 dBTP로 재마스터하세요"
				: "비디오는 유지하고 오디오 트랙만 -14 LUFS 기준으로 재마스터하세요",
		});
	}

	const syncCheck = byId.get("av_sync_drift");
	if (syncCheck && syncCheck.status !== "pass") {
		const sev = syncCheck.status;
		const vDur = meta.videoDurationSec ?? meta.durationSec;
		const aDur = meta.audioDurationSec ?? meta.durationSec;
		targets.push({
			startSec: Number(Math.min(vDur, aDur).toFixed(3)),
			endSec: Number(Math.max(vDur, aDur).toFixed(3)),
			checkId: "av_sync_drift",
			severity: sev,
			action: "A/V 드리프트 끝점 구간만 트림하거나 video.ts mix --duration으로 재정렬하세요",
		});
	}

	return targets.sort((a, b) => (a.startSec !== b.startSec ? a.startSec - b.startSec : a.endSec - b.endSec));
}
