import { basename, dirname, extname, join } from "node:path";
import { getPlatformSpec, type PlatformId } from "./catalog.ts";
import {
	buildSurgicalTargets,
	COMMERCIAL_VISUAL_CHECKLIST,
	compareQcReports,
	computeQualityScorecard,
	evaluateCommercialGate,
	NON_CHARACTER_VISUAL_CHECKLIST,
	resolveVisualChecklist,
	type CommercialGate,
	type QcCheckChange,
	type QcComparisonReport,
	type QcReportComparable,
	type QualityGrade,
	type QualityScorecard,
	type ScorecardAxis,
	type ScorecardAxisId,
	type VisualChecklistContext,
	type VisualChecklistProfile,
} from "./qc-scorecard.ts";
import {
	computePacingRhythm,
	computeShotContinuity,
	parseCropDetect,
	parseSafeZoneEdgeActivity,
	parseSceneChanges,
	parseSignalStats,
	parseSignalStatsFrames,
	parseSilenceDetect,
	selectEffectiveSceneChanges,
	type BlackInterval,
	type CropDetectSummary,
	type FreezeInterval,
	type LoudnormMetrics,
	type PacingRhythmSummary,
	type QcCheck,
	type QcStatus,
	type QcVisualSignals,
	type SafeZoneEdgeSummary,
	type SceneChangeEvent,
	type ShotContinuityJump,
	type ShotContinuitySummary,
	type SignalFrameSample,
	type SignalStatsSummary,
	type SilenceInterval,
	type SurgicalTarget,
	type VideoProbeMeta,
} from "./qc-signals.ts";
import { shellQuote } from "./store.ts";

export {
	buildSurgicalTargets,
	COMMERCIAL_VISUAL_CHECKLIST,
	compareQcReports,
	computePacingRhythm,
	computeQualityScorecard,
	computeShotContinuity,
	evaluateCommercialGate,
	NON_CHARACTER_VISUAL_CHECKLIST,
	parseCropDetect,
	parseSafeZoneEdgeActivity,
	parseSceneChanges,
	parseSignalStats,
	parseSignalStatsFrames,
	parseSilenceDetect,
	resolveVisualChecklist,
	selectEffectiveSceneChanges,
};
export type {
	BlackInterval,
	CommercialGate,
	CropDetectSummary,
	FreezeInterval,
	LoudnormMetrics,
	PacingRhythmSummary,
	QcCheck,
	QcCheckChange,
	QcComparisonReport,
	QcReportComparable,
	QcStatus,
	QcVisualSignals,
	QualityGrade,
	QualityScorecard,
	SafeZoneEdgeSummary,
	SceneChangeEvent,
	ScorecardAxis,
	ScorecardAxisId,
	ShotContinuityJump,
	ShotContinuitySummary,
	SignalFrameSample,
	SignalStatsSummary,
	SilenceInterval,
	SurgicalTarget,
	VideoProbeMeta,
	VisualChecklistContext,
	VisualChecklistProfile,
};

const MODERN_ALT_CODECS = new Set(["hevc", "av1", "vp9"]);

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

function evaluateLetterboxBars(cropSummary: CropDetectSummary | null | undefined): QcCheck {
	if (!cropSummary || cropSummary.sampleCount === 0) {
		return { id: "letterbox_bars", status: "pass", summary: "레터박스/필러박스 분석 생략 (샘플 없음)" };
	}
	const pct = Math.round(cropSummary.maxBarRatio * 100);
	const kind = cropSummary.horizontalBarRatio >= cropSummary.verticalBarRatio ? "상하 레터박스" : "좌우 필러박스";
	if (cropSummary.sustainedRatio >= 0.5 && cropSummary.maxBarRatio >= 0.18) {
		return {
			id: "letterbox_bars",
			status: "fail",
			summary: `의도치 않은 ${kind} 심각 (${pct}% 검은 여백, 유효영역 ${cropSummary.medianCropW}x${cropSummary.medianCropH}/${cropSummary.frameWidth}x${cropSummary.frameHeight})`,
			fixHint: "목표 플랫폼 비율에 맞춰 캔버스를 풀블리드로 채우거나 crop+scale로 검은 여백을 제거하세요",
		};
	}
	if (cropSummary.sustainedRatio >= 0.5 && cropSummary.maxBarRatio >= 0.06) {
		return {
			id: "letterbox_bars",
			status: "warn",
			summary: `지속적인 ${kind} 탐지 (${pct}% 검은 여백, 유효영역 ${cropSummary.medianCropW}x${cropSummary.medianCropH})`,
			fixHint: "의도된 시네마스코프가 아니라면 플랫폼 종횡비에 맞춰 풀프레임으로 재렌더하세요",
		};
	}
	return { id: "letterbox_bars", status: "pass", summary: `레터박스/필러박스 없음 (여백 ${pct}%)` };
}

function evaluateExposureContrast(signalStats: SignalStatsSummary | null | undefined): QcCheck {
	if (!signalStats || signalStats.sampleCount === 0) {
		return { id: "visual_exposure_contrast", status: "pass", summary: "노출·대비 신호 분석 생략 (샘플 없음)" };
	}
	const failReasons: string[] = [];
	const warnReasons: string[] = [];

	if (signalStats.meanYavg < 12) {
		failReasons.push(`극단적 암부 뭉개짐(YAVG ${signalStats.meanYavg} < 12)`);
	} else if (signalStats.meanYavg < 16 || signalStats.darkFrameRatio >= 0.5) {
		warnReasons.push(`암부 뭉개짐 주의(YAVG ${signalStats.meanYavg}, 암부 프레임 ${Math.round(signalStats.darkFrameRatio * 100)}%)`);
	}

	if (signalStats.meanYavg > 248) {
		failReasons.push(`극단적 과노출·백화(YAVG ${signalStats.meanYavg} > 248)`);
	} else if (signalStats.meanYavg > 242 || signalStats.brightFrameRatio >= 0.5) {
		warnReasons.push(`과노출 주의(YAVG ${signalStats.meanYavg}, 과노출 프레임 ${Math.round(signalStats.brightFrameRatio * 100)}%)`);
	}

	if (signalStats.meanContrast < 30 && signalStats.flatContrastRatio >= 0.5) {
		warnReasons.push(`평탄 대비(YHIGH-YLOW 평균 ${signalStats.meanContrast} < 30)`);
	}
	if (signalStats.lowSatRatio >= 0.6 && signalStats.meanSatavg < 3.0) {
		warnReasons.push(`채도 붕괴/무채색 주의(SATAVG ${signalStats.meanSatavg} < 3.0)`);
	}

	if (failReasons.length > 0) {
		return {
			id: "visual_exposure_contrast",
			status: "fail",
			summary: `시각 노출 결함: ${failReasons.join(" · ")}`,
			fixHint: "렌더 조명·감마·컬러그레이딩 노출을 보정한 뒤 video.ts fx finish로 톤을 재조정하세요",
		};
	}
	if (warnReasons.length > 0) {
		return {
			id: "visual_exposure_contrast",
			status: "warn",
			summary: `노출·대비 주의: ${warnReasons.join(" · ")}`,
			fixHint: "video.ts fx finish 또는 색보정 필터로 명암비(YHIGH-YLOW >= 30)와 채도를 확보하세요",
		};
	}
	return {
		id: "visual_exposure_contrast",
		status: "pass",
		summary: `노출·대비 정상 (YAVG ${signalStats.meanYavg} · 대비 ${signalStats.meanContrast} · SAT ${signalStats.meanSatavg})`,
	};
}

function evaluateBitrateQuality(meta: VideoProbeMeta): QcCheck {
	const bpp = meta.bitsPerPixel;
	if (bpp === undefined || !Number.isFinite(bpp) || bpp <= 0) {
		return { id: "bitrate_quality", status: "pass", summary: "비트레이트 메타데이터 없음 — bpp 검사 생략" };
	}
	const modern = MODERN_ALT_CODECS.has(meta.codec);
	const failTh = modern ? 0.008 : 0.012;
	const warnTh = modern ? 0.02 : 0.035;
	const kbps = meta.videoBitrateBps
		? Math.round(meta.videoBitrateBps / 1000)
		: meta.formatBitrateBps
			? Math.round(meta.formatBitrateBps / 1000)
			: 0;
	if (bpp < failTh) {
		return {
			id: "bitrate_quality",
			status: "fail",
			summary: `비트레이트 극단적 부족 (bpp ${bpp.toFixed(4)} < ${failTh}, ${kbps}kbps — 심한 블록 노이즈 위험)`,
			fixHint: "libx264 -crf 18 -preset medium 이상으로 재인코딩해 비트레이트 품질을 확보하세요",
		};
	}
	if (bpp < warnTh) {
		return {
			id: "bitrate_quality",
			status: "warn",
			summary: `비트레이트 낮음 (bpp ${bpp.toFixed(4)} < ${warnTh}, ${kbps}kbps — 움직임 구간 블록 노이즈 주의)`,
			fixHint: "움직임이 많은 씬이라면 CRF 값을 낮추거나(18~20) 목표 비트레이트를 높이세요",
		};
	}
	return {
		id: "bitrate_quality",
		status: "pass",
		summary: `비트레이트 품질 정상 (bpp ${bpp.toFixed(4)}${kbps > 0 ? `, ${kbps}kbps` : ""})`,
	};
}

function evaluatePacingRhythm(rhythm: PacingRhythmSummary, durationSec: number): QcCheck {
	const rangeLabel = `${rhythm.targetMinSec}~${rhythm.targetMaxSec}s`;
	if (rhythm.cutCount === 0) {
		if (durationSec > rhythm.targetMaxSec * 1.4) {
			return {
				id: "pacing_rhythm",
				status: "warn",
				summary: `장시간 컷 전환 없음 (${durationSec.toFixed(1)}s 동안 0컷; 목표 리듬 ${rangeLabel})`,
				fixHint: `플랫폼 목표 리듬(${rangeLabel})에 맞춰 시각 전환·컷 인터럽트를 배치하세요`,
			};
		}
		return {
			id: "pacing_rhythm",
			status: "pass",
			summary: `컷 리듬 정상 (단일 숏 ${durationSec.toFixed(1)}s, 목표 ${rangeLabel})`,
		};
	}

	const issues: string[] = [];
	if (rhythm.monotonous && rhythm.cv !== undefined) {
		issues.push(`단조로운 동일 간격 메트로놈 리듬(CV ${rhythm.cv} < 0.05, ${rhythm.intervalsSec.length}구간)`);
	}
	if (rhythm.meanIntervalSec !== undefined) {
		if (rhythm.meanIntervalSec < rhythm.targetMinSec * 0.55) {
			issues.push(`평균 컷 간격 과속(${rhythm.meanIntervalSec}s < 목표 ${rangeLabel})`);
		} else if (rhythm.meanIntervalSec > rhythm.targetMaxSec * 1.25) {
			issues.push(`평균 컷 간격 느림(${rhythm.meanIntervalSec}s > 목표 ${rangeLabel})`);
		}
	}

	const darkNote = rhythm.darkFallbackApplied && rhythm.thresholdUsed !== undefined
		? ` · 다크 씬 보정 t=${rhythm.thresholdUsed}`
		: "";
	if (issues.length > 0) {
		return {
			id: "pacing_rhythm",
			status: "warn",
			summary: `페이싱 리듬 주의: ${issues.join(" · ")}${darkNote}`,
			fixHint: `플랫폼 목표(${rangeLabel}) 안에서 짧은 훅 컷과 긴 호흡 컷을 섞어 완급을 주세요`,
		};
	}
	return {
		id: "pacing_rhythm",
		status: "pass",
		summary: `페이싱 리듬 정상 (${rhythm.cutCount}컷 · 평균 ${rhythm.meanIntervalSec ?? durationSec}s · 목표 ${rangeLabel}${darkNote})`,
	};
}

function evaluateShotContinuity(continuity: ShotContinuitySummary | null | undefined): QcCheck {
	if (!continuity || continuity.cutCount === 0 || continuity.evaluatedCuts === 0) {
		return {
			id: "shot_continuity",
			status: "pass",
			summary: "컷 간 색감/노출 연속성 정상 (단일 숏 또는 급변 없음)",
		};
	}
	const failJumps = continuity.jumps.filter(j => j.severity === "fail");
	const warnJumps = continuity.jumps.filter(j => j.severity === "warn");
	if (failJumps.length > 0) {
		const worst = failJumps[0]!;
		return {
			id: "shot_continuity",
			status: "fail",
			summary: `컷 경계 노출/색감 급변 심각 (${failJumps.length}건; ${worst.cutTimeSec}s에서 ΔYAVG ${worst.deltaYavg}, ΔSAT ${worst.deltaSatavg})`,
			fixHint: "컷 경계 전후 클립에 공통 LUT·피니싱 프리셋(video.ts fx finish)을 적용해 휘도·채도를 맞추세요",
		};
	}
	if (warnJumps.length > 0) {
		const worst = warnJumps[0]!;
		return {
			id: "shot_continuity",
			status: "warn",
			summary: `컷 경계 색감/조명 튐 주의 (${warnJumps.length}건; ${worst.cutTimeSec}s에서 ΔYAVG ${worst.deltaYavg}, ΔSAT ${worst.deltaSatavg})`,
			fixHint: "인접 컷 간 노출·채도 차이를 공통 색보정(fx finish)으로 정돈하세요",
		};
	}
	return {
		id: "shot_continuity",
		status: "pass",
		summary: `컷 간 색감/노출 연속성 정상 (${continuity.evaluatedCuts}경계 · 최대 ΔYAVG ${continuity.maxDeltaYavg} · ΔSAT ${continuity.maxDeltaSatavg})`,
	};
}

function evaluateAiSlopSheen(signalStats: SignalStatsSummary | null | undefined): QcCheck {
	if (!signalStats || signalStats.sampleCount === 0) {
		return { id: "ai_slop_sheen", status: "pass", summary: "AI 광택/과포화 분석 생략 (샘플 없음)" };
	}
	const clipRatio = signalStats.highSatClipRatio ?? 0;
	const meanYhigh = signalStats.meanYhigh ?? 0;
	if (clipRatio >= 0.35 || (signalStats.meanSatavg >= 85 && meanYhigh >= 238)) {
		return {
			id: "ai_slop_sheen",
			status: "warn",
			summary: `과포화·인공 네온 광택(AI sheen) 위험 (SATAVG ${signalStats.meanSatavg} · YHIGH ${meanYhigh} · 과포화 클립 ${Math.round(clipRatio * 100)}%)`,
			fixHint: "과포화·하이라이트 클리핑을 완화하도록 채도를 낮추고 video.ts fx finish --preset clean_motion 또는 cinema_warm으로 톤을 정돈하세요",
		};
	}
	return {
		id: "ai_slop_sheen",
		status: "pass",
		summary: `AI 광택/과포화 이상 없음 (SATAVG ${signalStats.meanSatavg} · 과포화 클립 ${Math.round(clipRatio * 100)}%)`,
	};
}

function evaluateSafeZoneEdge(platform: PlatformId | undefined, safeZoneEdge: SafeZoneEdgeSummary | null | undefined): QcCheck {
	if (!platform || !safeZoneEdge) {
		return {
			id: "safezone_edge_activity",
			status: "pass",
			summary: !platform ? "플랫폼 미지정 — 세이프존 엣지 검사 생략" : "세이프존 엣지 활성도 샘플 없음 — 생략",
		};
	}
	if (safeZoneEdge.hotZones.length > 0) {
		return {
			id: "safezone_edge_activity",
			status: "warn",
			summary: `${platform} 위험 구역(오버레이) 엣지 활성도 높음: ${safeZoneEdge.hotZones.join(", ")} (컨택트 시트 육안 확인 권장)`,
			fixHint: `${getPlatformSpec(platform).safeZoneKo} 안쪽으로 자막·핵심 UI를 이동하세요`,
		};
	}
	return {
		id: "safezone_edge_activity",
		status: "pass",
		summary: `${platform} 세이프존 외곽 활성도 안정 (상 ${safeZoneEdge.topMean ?? "-"} · 하 ${safeZoneEdge.bottomMean ?? "-"} · 우 ${safeZoneEdge.rightMean ?? "-"})`,
	};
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
	signals: QcVisualSignals = {},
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
	checks.push(evaluateLetterboxBars(signals.cropSummary));
	checks.push(evaluateExposureContrast(signals.signalStats));
	const shotContinuity =
		signals.shotContinuity !== undefined
			? signals.shotContinuity
			: signals.signalFrames
				? computeShotContinuity(signals.signalFrames, signals.sceneChanges ?? [])
				: null;
	checks.push(evaluateShotContinuity(shotContinuity));
	checks.push(evaluateAiSlopSheen(signals.signalStats));
	checks.push(evaluateBitrateQuality(meta));
	const pacingRhythm = computePacingRhythm(meta, platform, signals.sceneChanges ?? [], {
		thresholdUsed: signals.sceneChangeThresholdUsed,
		darkFallbackApplied: signals.darkSceneFallbackApplied,
	});
	checks.push(evaluatePacingRhythm(pacingRhythm, meta.durationSec));
	checks.push(evaluateSafeZoneEdge(platform, signals.safeZoneEdge));

	return checks;
}
