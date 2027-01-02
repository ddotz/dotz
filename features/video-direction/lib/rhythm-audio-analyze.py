#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import librosa
import numpy as np
import soundfile as sf
import torch
from demucs.apply import apply_model
from demucs.pretrained import get_model


def round3(val: float) -> float:
    return round(float(val), 3)


def time_to_frame(sec: float, fps: float, total_frames: int) -> int:
    if total_frames <= 1:
        return 0
    return max(0, min(total_frames - 1, int(round(sec * fps))))


def read_audio_stereo(input_path: Path) -> tuple[np.ndarray, int]:
    try:
        data, sr = sf.read(str(input_path), dtype="float32", always_2d=True)
        return data, int(sr)
    except Exception as first_err:
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            raise RuntimeError(f"audio decode failed and ffmpeg missing: {first_err}") from first_err
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            tmp_path = Path(tmp.name)
        try:
            proc = subprocess.run(
                [
                    ffmpeg,
                    "-nostdin",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-i",
                    str(input_path),
                    "-vn",
                    "-ac",
                    "2",
                    "-ar",
                    "44100",
                    "-c:a",
                    "pcm_f32le",
                    str(tmp_path),
                ],
                capture_output=True,
                text=True,
                timeout=120,
                check=False,
            )
            if proc.returncode != 0:
                raise RuntimeError(f"ffmpeg decode failed ({proc.returncode}): {proc.stderr.strip()}")
            data, sr = sf.read(str(tmp_path), dtype="float32", always_2d=True)
            return data, int(sr)
        finally:
            tmp_path.unlink(missing_ok=True)


def to_stereo_channels(data: np.ndarray) -> np.ndarray:
    if data.shape[1] == 1:
        return np.repeat(data, 2, axis=1)
    if data.shape[1] > 2:
        return data[:, :2]
    return data


def resample_multichannel(data: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    if src_sr == dst_sr:
        return data
    channels = [
        librosa.resample(data[:, ch], orig_sr=src_sr, target_sr=dst_sr)
        for ch in range(data.shape[1])
    ]
    return np.stack(channels, axis=1).astype(np.float32, copy=False)


def resolve_device(requested: str) -> str:
    if requested == "cpu":
        return "cpu"
    mps_ok = bool(getattr(torch.backends, "mps", None) and torch.backends.mps.is_available())
    if requested == "mps":
        return "mps" if mps_ok else "cpu"
    return "mps" if mps_ok else "cpu"


def separate_stems(
    stereo: np.ndarray,
    sr: int,
    model_name: str,
    requested_device: str,
    warnings: list[str],
) -> tuple[dict[str, np.ndarray], int]:
    model = get_model(model_name)
    model.eval()
    target_sr = int(model.samplerate)
    audio = resample_multichannel(to_stereo_channels(stereo), sr, target_sr)
    wav_tensor = torch.from_numpy(audio.T.copy()).float()
    ref_mean = wav_tensor.mean()
    ref_std = wav_tensor.std().clamp(min=1e-6)
    norm_wav = (wav_tensor - ref_mean) / ref_std

    device = resolve_device(requested_device)
    if requested_device == "mps" and device != "mps":
        warnings.append("mps unavailable; fell back to cpu")

    def run_on(dev: str) -> torch.Tensor:
        model.to(dev)
        with torch.no_grad():
            return apply_model(model, norm_wav.unsqueeze(0).to(dev), device=dev, progress=False)

    try:
        out = run_on(device)
    except Exception as exc:
        if device != "cpu":
            warnings.append(f"demucs {device} failed ({exc}); fell back to cpu")
            out = run_on("cpu")
        else:
            raise

    out_np = out.squeeze(0).cpu().numpy()
    mean_np = float(ref_mean.item())
    std_np = float(ref_std.item())
    stems: dict[str, np.ndarray] = {}
    for idx, name in enumerate(model.sources):
        stem = out_np[idx] * std_np + mean_np
        stems[str(name)] = np.clip(stem.T, -1.0, 1.0).astype(np.float32, copy=False)
    return stems, target_sr


def fft_bandpass(y: np.ndarray, sr: int, low_hz: float, high_hz: float) -> np.ndarray:
    n = len(y)
    if n == 0:
        return y
    freqs = np.fft.rfftfreq(n, d=1.0 / sr)
    spec = np.fft.rfft(y)
    mask = (freqs >= low_hz) & (freqs <= high_hz)
    spec[~mask] = 0.0
    return np.fft.irfft(spec, n=n).astype(np.float32, copy=False)


def detect_band_onsets(
    y_band: np.ndarray,
    sr: int,
    hop_length: int,
    min_gap_sec: float,
    duration_sec: float,
    min_rms: float = 0.004,
) -> tuple[list[float], np.ndarray]:
    if len(y_band) == 0 or float(np.sqrt(np.mean(y_band * y_band))) < min_rms:
        return [], np.zeros(1, dtype=np.float32)
    onset_env = librosa.onset.onset_strength(y=y_band, sr=sr, hop_length=hop_length)
    peak_env = float(np.max(onset_env)) if len(onset_env) > 0 else 0.0
    if peak_env < 1e-4:
        return [], onset_env
    norm_env = (onset_env / peak_env).astype(np.float32, copy=False)
    wait_frames = max(1, int(round((min_gap_sec * sr) / hop_length)))
    pre_avg = max(1, int(round((0.12 * sr) / hop_length)))
    post_avg = max(1, int(round((0.06 * sr) / hop_length)))
    detected = librosa.onset.onset_detect(
        onset_envelope=norm_env,
        sr=sr,
        hop_length=hop_length,
        units="frames",
        backtrack=False,
        normalize=False,
        wait=wait_frames,
        pre_max=max(1, wait_frames // 2),
        post_max=max(1, wait_frames // 2),
        pre_avg=pre_avg,
        post_avg=post_avg,
        delta=0.14,
    )
    times = [
        round3(t)
        for t in librosa.frames_to_time(detected, sr=sr, hop_length=hop_length)
        if 0.0 <= t < duration_sec
    ]
    return times, onset_env


def align_downbeats(
    beats_sec: list[float],
    kick_sec: list[float],
    snare_sec: list[float],
    tol_sec: float = 0.09,
) -> list[float]:
    if not beats_sec:
        return []
    if len(beats_sec) < 4:
        return [beats_sec[0]]

    def proximity_score(t: float, events: list[float]) -> float:
        best = 0.0
        for ev in events:
            d = abs(ev - t)
            if d <= tol_sec:
                s = 1.0 - (d / tol_sec)
                if s > best:
                    best = s
        return best

    best_phase = 0
    best_tuple = (-1.0, -1.0, 0)
    for phase in range(4):
        kick_sum = 0.0
        snare_sum = 0.0
        count = 0
        for idx in range(phase, len(beats_sec), 4):
            t = beats_sec[idx]
            kick_sum += proximity_score(t, kick_sec)
            snare_sum += proximity_score(t, snare_sec)
            count += 1
        if count == 0:
            continue
        score_tuple = (kick_sum / count, -(snare_sum / count), -phase)
        if score_tuple > best_tuple:
            best_tuple = score_tuple
            best_phase = phase

    return [beats_sec[idx] for idx in range(best_phase, len(beats_sec), 4)]


def filter_tonal_snare_candidates(
    snare_sec: list[float],
    high_band: np.ndarray,
    mid_band: np.ndarray,
    sr: int,
) -> list[float]:
    kept: list[float] = []
    half_win = max(1, int(round(0.03 * sr)))
    for t in snare_sec:
        center = int(round(t * sr))
        lo = max(0, center - half_win)
        hi = min(len(high_band), center + half_win)
        if hi <= lo:
            continue
        h_rms = float(np.sqrt(np.mean(high_band[lo:hi] ** 2)))
        m_rms = float(np.sqrt(np.mean(mid_band[lo:hi] ** 2)))
        if h_rms >= 0.006 and h_rms / max(m_rms, 1e-6) >= 0.2:
            kept.append(t)
    return kept


def dedupe_snare_against_kick(
    snare_sec: list[float],
    kick_sec: list[float],
    high_band: np.ndarray,
    sub_band: np.ndarray,
    sr: int,
    tol_sec: float = 0.045,
) -> list[float]:
    kept: list[float] = []
    half_win = max(1, int(round(0.03 * sr)))
    for t in snare_sec:
        near_kick = any(abs(t - k) <= tol_sec for k in kick_sec)
        if not near_kick:
            kept.append(t)
            continue
        center = int(round(t * sr))
        lo = max(0, center - half_win)
        hi = min(len(high_band), center + half_win)
        if hi <= lo:
            continue
        h_rms = float(np.sqrt(np.mean(high_band[lo:hi] ** 2)))
        s_rms = float(np.sqrt(np.mean(sub_band[lo:hi] ** 2)))
        if h_rms > 0.012 and h_rms / max(s_rms, 1e-6) >= 0.1:
            kept.append(t)
    return kept


def frame_rms_envelope(
    y: np.ndarray,
    sr: int,
    fps: float,
    total_frames: int,
    noise_gate: float = 0.08,
) -> list[float]:
    raw = np.zeros(total_frames, dtype=np.float64)
    n = len(y)
    for f in range(total_frames):
        lo = int(math.floor((f / fps) * sr))
        hi = int(math.ceil(((f + 1) / fps) * sr))
        lo = max(0, min(n, lo))
        hi = max(lo + 1 if lo < n else lo, min(n, hi))
        if hi > lo:
            seg = y[lo:hi]
            raw[f] = float(np.sqrt(np.mean(seg * seg)))
    peak = float(np.max(raw))
    if peak < 1e-4:
        return [0.0] * total_frames
    norm = raw / peak
    kernel = np.array([1.0, 2.0, 3.0, 2.0, 1.0], dtype=np.float64) / 9.0
    smoothed = np.convolve(norm, kernel, mode="same")
    out: list[float] = []
    for val in smoothed:
        v = float(min(1.0, max(0.0, val)))
        out.append(0.0 if v < noise_gate else round3(v))
    return out


def frame_spectral_centroids(y: np.ndarray, sr: int, fps: float, total_frames: int) -> list[float]:
    n = len(y)
    win = 1024
    half = win // 2
    hann = np.hanning(win)
    freqs = np.fft.rfftfreq(win, d=1.0 / sr)
    band = (freqs >= 300.0) & (freqs <= 3400.0)
    band_freqs = freqs[band]
    out: list[float] = []
    for f in range(total_frames):
        center = int(round((f / fps) * sr))
        lo = center - half
        hi = lo + win
        buf = np.zeros(win, dtype=np.float32)
        src_lo = max(0, lo)
        src_hi = min(n, hi)
        if src_hi > src_lo:
            buf[src_lo - lo : src_hi - lo] = y[src_lo:src_hi]
        mag = np.abs(np.fft.rfft(buf * hann))[band]
        denom = float(np.sum(mag))
        out.append(float(np.sum(mag * band_freqs) / denom) if denom > 1e-6 else 1000.0)
    return out


def mouth_for_frame(env: float, centroid_hz: float) -> str:
    if env <= 0.0:
        return "X"
    if env < 0.25:
        return "A"
    if env < 0.50:
        return "E" if centroid_hz < 1100.0 else "C"
    if env < 0.78:
        if centroid_hz < 1000.0:
            return "F"
        if centroid_hz > 1800.0:
            return "C"
        return "E"
    return "F" if centroid_hz < 950.0 else "D"


def build_envelope_lip_sync_cues(
    vocal_env: list[float],
    centroids: list[float],
    fps: float,
    duration_sec: float,
    total_frames: int,
) -> list[dict[str, Any]]:
    if total_frames <= 0:
        return []
    cues: list[dict[str, Any]] = []
    cur_mouth = mouth_for_frame(vocal_env[0], centroids[0] if centroids else 1000.0)
    cur_start = 0
    for f in range(1, total_frames):
        m = mouth_for_frame(vocal_env[f], centroids[f] if f < len(centroids) else 1000.0)
        if m != cur_mouth:
            start_sec = round3(cur_start / fps)
            end_sec = round3(min(duration_sec, f / fps))
            cues.append(
                {
                    "startSec": start_sec,
                    "endSec": end_sec,
                    "startFrame": cur_start,
                    "endFrame": f,
                    "mouth": cur_mouth,
                }
            )
            cur_mouth = m
            cur_start = f
    cues.append(
        {
            "startSec": round3(cur_start / fps),
            "endSec": round3(duration_sec),
            "startFrame": cur_start,
            "endFrame": total_frames,
            "mouth": cur_mouth,
        }
    )
    return cues


def run_rhubarb_cues(
    vocals_path: Path,
    fps: float,
    duration_sec: float,
    total_frames: int,
    warnings: list[str],
) -> list[dict[str, Any]] | None:
    rhubarb = shutil.which("rhubarb")
    if not rhubarb:
        return None
    try:
        proc = subprocess.run(
            [rhubarb, "-f", "json", str(vocals_path)],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        if proc.returncode != 0:
            warnings.append(f"rhubarb exited {proc.returncode}; used envelope lip-sync fallback")
            return None
        parsed = json.loads(proc.stdout)
        raw_cues = parsed.get("mouthCues", [])
        if not isinstance(raw_cues, list) or not raw_cues:
            return None
        valid_mouths = {"X", "A", "B", "C", "D", "E", "F", "G", "H"}
        cues: list[dict[str, Any]] = []
        for item in raw_cues:
            m = str(item.get("value", "X"))
            if m not in valid_mouths:
                m = "X"
            s = max(0.0, min(duration_sec, float(item.get("start", 0.0))))
            e = max(s, min(duration_sec, float(item.get("end", s))))
            cues.append(
                {
                    "startSec": round3(s),
                    "endSec": round3(e),
                    "startFrame": time_to_frame(s, fps, total_frames),
                    "endFrame": max(time_to_frame(s, fps, total_frames), min(total_frames, int(round(e * fps)))),
                    "mouth": m,
                }
            )
        return cues if cues else None
    except Exception as exc:
        warnings.append(f"rhubarb failed ({exc}); used envelope lip-sync fallback")
        return None


def segment_sections(
    y_mix: np.ndarray,
    sr: int,
    downbeats_sec: list[float],
    duration_sec: float,
    fps: float,
    total_frames: int,
) -> list[dict[str, Any]]:
    edges = [0.0]
    for db in downbeats_sec:
        if 0.6 <= db <= duration_sec - 0.6 and db - edges[-1] >= 0.9:
            edges.append(db)
    if duration_sec - edges[-1] < 0.6 and len(edges) > 1:
        edges[-1] = duration_sec
    elif edges[-1] < duration_sec:
        edges.append(duration_sec)

    if len(edges) == 2 and duration_sec >= 4.0:
        step = duration_sec / 2.0
        edges = [0.0, round3(step), duration_sec]

    bar_energies: list[float] = []
    bar_chromas: list[np.ndarray] = []
    for i in range(len(edges) - 1):
        lo = max(0, int(round(edges[i] * sr)))
        hi = min(len(y_mix), max(lo + 1, int(round(edges[i + 1] * sr))))
        seg = y_mix[lo:hi]
        rms = float(np.sqrt(np.mean(seg * seg))) if len(seg) > 0 else 0.0
        bar_energies.append(rms)
        if len(seg) >= 2048 and rms > 1e-4:
            ch = librosa.feature.chroma_stft(y=seg, sr=sr, n_fft=2048)
            vec = np.mean(ch, axis=1)
            norm = float(np.linalg.norm(vec))
            bar_chromas.append(vec / norm if norm > 1e-6 else np.zeros(12, dtype=np.float32))
        else:
            bar_chromas.append(np.zeros(12, dtype=np.float32))

    max_e = max(bar_energies) if bar_energies else 1.0
    norm_e = [e / max_e if max_e > 1e-6 else 0.0 for e in bar_energies]

    groups: list[tuple[int, int]] = []
    start_idx = 0
    for i in range(1, len(norm_e)):
        e_diff = abs(norm_e[i] - norm_e[i - 1])
        c_prev = bar_chromas[i - 1]
        c_cur = bar_chromas[i]
        c_dist = 0.0
        if float(np.linalg.norm(c_prev)) > 1e-4 and float(np.linalg.norm(c_cur)) > 1e-4:
            c_dist = 1.0 - float(np.dot(c_prev, c_cur))
        span = edges[i] - edges[start_idx]
        if span >= 1.5 and (e_diff >= 0.24 or c_dist >= 0.35):
            groups.append((start_idx, i))
            start_idx = i
    groups.append((start_idx, len(norm_e)))

    raw_sections: list[dict[str, Any]] = []
    for idx, (b0, b1) in enumerate(groups):
        s_sec = 0.0 if idx == 0 else round3(edges[b0])
        e_sec = round3(duration_sec) if idx == len(groups) - 1 else round3(edges[b1])
        s_frame = 0 if idx == 0 else time_to_frame(s_sec, fps, total_frames)
        e_frame = total_frames if idx == len(groups) - 1 else max(s_frame + 1, min(total_frames, int(round(e_sec * fps))))
        mean_e = float(np.mean(norm_e[b0:b1])) if b1 > b0 else 0.0
        raw_sections.append(
            {
                "id": f"sec-{idx + 1}",
                "startSec": s_sec,
                "endSec": e_sec,
                "startFrame": s_frame,
                "endFrame": e_frame,
                "energy": round3(min(1.0, max(0.0, mean_e))),
            }
        )

    drop_idx = max(range(len(raw_sections)), key=lambda k: raw_sections[k]["energy"])
    palette_map = {
        "intro": 0,
        "verse": 1,
        "pre": 2,
        "drop": 3,
        "bridge": 2,
        "outro": 0,
    }
    n_sec = len(raw_sections)
    for idx, sec in enumerate(raw_sections):
        if n_sec == 1:
            label = "drop" if sec["energy"] >= 0.5 else "verse"
        elif idx == drop_idx:
            label = "drop"
        elif idx == 0 and sec["energy"] < raw_sections[drop_idx]["energy"] * 0.9:
            label = "intro"
        elif idx == n_sec - 1 and n_sec >= 3:
            label = "outro"
        elif idx == drop_idx - 1 and n_sec >= 3:
            label = "pre"
        else:
            label = "verse" if idx % 2 == 1 else "bridge"
        sec["label"] = label
        sec["paletteIndex"] = palette_map[label]

    return raw_sections


def detect_speech_segments(
    vocal_env: list[float],
    fps: float,
    duration_sec: float,
) -> list[dict[str, Any]]:
    n = len(vocal_env)
    if n == 0 or duration_sec <= 0.0:
        return []
    active = [1 if v >= 0.12 else 0 for v in vocal_env]
    bridge_frames = max(1, int(round(0.25 * fps)))
    gap_start = -1
    for i in range(n):
        if active[i] == 0:
            if gap_start < 0:
                gap_start = i
        elif gap_start >= 0:
            if i - gap_start <= bridge_frames and gap_start > 0:
                for j in range(gap_start, i):
                    active[j] = 1
            gap_start = -1
    segments: list[dict[str, Any]] = []
    seg_start = -1
    for i in range(n + 1):
        on = i < n and active[i] == 1
        if on and seg_start < 0:
            seg_start = i
        elif not on and seg_start >= 0:
            s_sec = round3(seg_start / fps)
            e_sec = round3(min(duration_sec, i / fps))
            if e_sec - s_sec >= 0.15:
                s_frame = time_to_frame(s_sec, fps, n)
                segments.append(
                    {
                        "startSec": s_sec,
                        "endSec": e_sec,
                        "startFrame": s_frame,
                        "endFrame": max(s_frame + 1, min(n, i)),
                    }
                )
            seg_start = -1
    return segments


def build_emphasis_cues(
    speech_segments: list[dict[str, Any]],
    vocal_env: list[float],
    downbeats_sec: list[float],
    kick_sec: list[float],
    audio_kind: str,
    fps: float,
    duration_sec: float,
    total_frames: int,
) -> tuple[list[float], list[int]]:
    raw: list[tuple[float, float]] = []
    for seg in speech_segments:
        if seg["startSec"] < duration_sec:
            raw.append((float(seg["startSec"]), 3.0))
    n = len(vocal_env)
    rise = [0.0] * n
    max_rise = 0.0
    for i in range(1, n):
        d = max(0.0, vocal_env[i] - vocal_env[i - 1])
        rise[i] = d
        if d > max_rise:
            max_rise = d
    if max_rise > 0.03:
        peak_win = max(3, int(round(0.25 * fps)))
        floor = max(0.05, max_rise * 0.35)
        for i in range(1, n - 1):
            v = rise[i]
            if v < floor or v < rise[i - 1] or v < rise[i + 1]:
                continue
            look_ahead = min(n - 1, i + 2)
            if vocal_env[look_ahead] < 0.32:
                continue
            lo = max(0, i - peak_win)
            hi = min(n, i + peak_win + 1)
            mean = sum(rise[lo:hi]) / max(1, hi - lo)
            if v > mean * 1.4:
                t = round3(i / fps)
                if t < duration_sec:
                    raw.append((t, 2.0))
    if audio_kind in ("music", "hybrid"):
        prio = 2.5 if audio_kind == "music" else 1.0
        for t in downbeats_sec:
            if t < duration_sec:
                raw.append((float(t), prio))
        if not downbeats_sec:
            for t in kick_sec:
                if t < duration_sec:
                    raw.append((float(t), 1.5))
    raw.sort(key=lambda item: (item[0], -item[1]))
    picked: list[tuple[float, float]] = []
    for t, prio in raw:
        if not picked or t - picked[-1][0] >= 0.35:
            picked.append((t, prio))
        elif prio > picked[-1][1]:
            picked[-1] = (t, prio)
    cues_sec = [round3(t) for t, _ in picked]
    cues_frames = [time_to_frame(t, fps, total_frames) for t in cues_sec]
    return cues_sec, cues_frames


def classify_audio_kind(
    kick_count: int,
    snare_sec: list[float],
    vocal_env: list[float],
    bpm: float | None,
    speech_segments: list[dict[str, Any]],
    fps: float,
    duration_sec: float,
) -> str:
    has_drums = (kick_count + len(snare_sec)) >= 2 and (bpm is not None or kick_count >= 3 or len(snare_sec) >= 3)
    snare_mask = [False] * len(vocal_env)
    pad = max(2, int(round(0.14 * fps)))
    for t in snare_sec:
        c = int(round(t * fps))
        for j in range(max(0, c - pad), min(len(vocal_env), c + pad + 1)):
            snare_mask[j] = True
    non_snare_sec = sum(1 for i, v in enumerate(vocal_env) if not snare_mask[i] and v >= 0.14) / max(fps, 1e-6)
    has_speech = len(speech_segments) > 0 and non_snare_sec >= min(0.45, duration_sec * 0.15)
    if has_drums and has_speech:
        return "hybrid"
    if has_speech:
        return "speech"
    if has_drums:
        return "music"
    return "speech" if speech_segments else "music"


def write_json_atomic(out_path: Path, payload: dict[str, Any]) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_suffix(out_path.suffix + f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, out_path)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Analyze rhythm audio with Demucs and librosa")
    parser.add_argument("--input", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--fps", type=float, default=30.0)
    parser.add_argument("--stems-dir", default=None)
    parser.add_argument("--device", choices=["auto", "mps", "cpu"], default="auto")
    parser.add_argument("--model", default="htdemucs")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    input_path = Path(args.input).resolve()
    out_path = Path(args.out).resolve()
    fps = float(args.fps)
    if not input_path.exists():
        print(f"error: input not found: {input_path}", file=sys.stderr)
        return 1
    if not math.isfinite(fps) or fps <= 0 or fps > 240:
        print(f"error: invalid fps: {fps}", file=sys.stderr)
        return 1

    warnings: list[str] = []
    stereo, src_sr = read_audio_stereo(input_path)
    stems, sr = separate_stems(stereo, src_sr, args.model, args.device, warnings)

    drums = stems.get("drums", np.zeros((1, 2), dtype=np.float32))
    bass = stems.get("bass", np.zeros((1, 2), dtype=np.float32))
    vocals = stems.get("vocals", np.zeros((1, 2), dtype=np.float32))
    other = stems.get("other", np.zeros((1, 2), dtype=np.float32))

    drums_mono = np.mean(drums, axis=1).astype(np.float32, copy=False)
    bass_mono = np.mean(bass, axis=1).astype(np.float32, copy=False)
    vocals_mono = np.mean(vocals, axis=1).astype(np.float32, copy=False)
    mix_mono = np.mean(resample_multichannel(to_stereo_channels(stereo), src_sr, sr), axis=1).astype(np.float32, copy=False)

    duration_sec = len(mix_mono) / sr
    total_frames = max(1, int(math.ceil(duration_sec * fps)))
    hop_length = 256

    drums_rms = float(np.sqrt(np.mean(drums_mono * drums_mono))) if len(drums_mono) > 0 else 0.0
    bass_rms = float(np.sqrt(np.mean(bass_mono * bass_mono))) if len(bass_mono) > 0 else 0.0
    vocals_rms = float(np.sqrt(np.mean(vocals_mono * vocals_mono))) if len(vocals_mono) > 0 else 0.0

    kick_band = fft_bandpass(drums_mono, sr, 20.0, 140.0)
    snare_band = fft_bandpass(drums_mono, sr, 180.0, 4500.0)
    high_band = fft_bandpass(drums_mono, sr, 1000.0, 4500.0)
    mid_vox_band = fft_bandpass(drums_mono, sr, 200.0, 1200.0)

    kick_sec, _ = detect_band_onsets(kick_band, sr, hop_length, 0.12, duration_sec)
    raw_snare_sec, _ = detect_band_onsets(snare_band, sr, hop_length, 0.12, duration_sec)
    raw_snare_sec = filter_tonal_snare_candidates(raw_snare_sec, high_band, mid_vox_band, sr)
    snare_sec = dedupe_snare_against_kick(raw_snare_sec, kick_sec, high_band, kick_band, sr)

    if not kick_sec and drums_rms < 0.006:
        mix_sub = fft_bandpass(mix_mono, sr, 20.0, 140.0)
        sub_rms = float(np.sqrt(np.mean(mix_sub * mix_sub))) if len(mix_sub) > 0 else 0.0
        mix_rms = float(np.sqrt(np.mean(mix_mono * mix_mono))) if len(mix_mono) > 0 else 0.0
        if sub_rms >= 0.015 and sub_rms / max(mix_rms, 1e-6) >= 0.25:
            kick_sec, _ = detect_band_onsets(mix_sub, sr, hop_length, 0.12, duration_sec)
            if kick_sec:
                warnings.append("drums stem silent; used mix sub-bass fallback for kicks")
    if not snare_sec and drums_rms < 0.006:
        mix_high = fft_bandpass(mix_mono, sr, 1200.0, 4500.0)
        mix_vox = fft_bandpass(mix_mono, sr, 300.0, 1200.0)
        high_rms = float(np.sqrt(np.mean(mix_high * mix_high))) if len(mix_high) > 0 else 0.0
        vox_rms = float(np.sqrt(np.mean(mix_vox * mix_vox))) if len(mix_vox) > 0 else 0.0
        if high_rms >= 0.008 and high_rms / max(vox_rms, 1e-6) >= 0.28:
            mix_snare = fft_bandpass(mix_mono, sr, 180.0, 4500.0)
            mix_sub = fft_bandpass(mix_mono, sr, 20.0, 140.0)
            raw_mix_snare, _ = detect_band_onsets(mix_snare, sr, hop_length, 0.12, duration_sec)
            snare_sec = dedupe_snare_against_kick(raw_mix_snare, kick_sec, mix_high, mix_sub, sr)

    bpm: float | None = None
    beats_sec: list[float] = []
    if len(kick_sec) + len(snare_sec) >= 2 or drums_rms >= 0.008:
        beat_source = drums_mono + 0.5 * bass_mono
        if drums_rms < 0.006 and bass_rms < 0.006:
            beat_source = mix_mono
        tempo_val, beat_frames_lib = librosa.beat.beat_track(
            y=beat_source,
            sr=sr,
            hop_length=hop_length,
            start_bpm=120.0,
            units="frames",
        )
        raw_bpm = float(np.atleast_1d(tempo_val)[0]) if np.size(tempo_val) > 0 else 0.0
        if raw_bpm >= 40.0 and raw_bpm <= 240.0:
            doubled = False
            if raw_bpm < 78.0 and len(kick_sec) >= 4:
                diffs = [kick_sec[i + 1] - kick_sec[i] for i in range(len(kick_sec) - 1) if 0.25 <= kick_sec[i + 1] - kick_sec[i] <= 1.2]
                if diffs:
                    med_period = float(np.median(diffs))
                    kick_bpm = 60.0 / med_period
                    if abs(kick_bpm - raw_bpm * 2.0) <= 18.0:
                        raw_bpm = kick_bpm
                        doubled = True
            bpm = round(raw_bpm, 1)
            raw_beats = [
                float(t)
                for t in librosa.frames_to_time(beat_frames_lib, sr=sr, hop_length=hop_length)
                if 0.0 <= t < duration_sec
            ]
            if doubled and raw_beats:
                period = 60.0 / raw_bpm
                phase = raw_beats[0] % period
                beats_sec = []
                cur = phase
                while cur < duration_sec:
                    beats_sec.append(round3(cur))
                    cur += period
            else:
                beats_sec = [round3(t) for t in raw_beats]

    downbeats_sec = align_downbeats(beats_sec, kick_sec, snare_sec)
    sections = segment_sections(mix_mono, sr, downbeats_sec, duration_sec, fps, total_frames)

    vocal_source = vocals_mono
    if vocals_rms < 0.003:
        mix_vox = fft_bandpass(mix_mono, sr, 300.0, 3400.0)
        if float(np.sqrt(np.mean(mix_vox * mix_vox))) >= 0.003:
            vocal_source = mix_vox
            warnings.append("vocals stem silent; used mix 300-3400Hz fallback for vocalEnvelope")

    vocal_envelope = frame_rms_envelope(vocal_source, sr, fps, total_frames)
    centroids = frame_spectral_centroids(vocal_source, sr, fps, total_frames)
    speech_segments_raw = detect_speech_segments(vocal_envelope, fps, duration_sec)
    audio_kind = classify_audio_kind(
        len(kick_sec),
        snare_sec,
        vocal_envelope,
        bpm,
        speech_segments_raw,
        fps,
        duration_sec,
    )
    speech_segments = [] if audio_kind == "music" else speech_segments_raw
    if audio_kind == "speech":
        bpm = None
        beats_sec = []
        downbeats_sec = []
    emphasis_cues_sec, emphasis_cues_frames = build_emphasis_cues(
        speech_segments,
        vocal_envelope,
        downbeats_sec,
        kick_sec,
        audio_kind,
        fps,
        duration_sec,
        total_frames,
    )

    stems_meta: dict[str, str] | None = None
    lip_sync_cues: list[dict[str, Any]] | None = None

    if args.stems_dir:
        sdir = Path(args.stems_dir).resolve()
        sdir.mkdir(parents=True, exist_ok=True)
        drums_path = sdir / "drums.wav"
        bass_path = sdir / "bass.wav"
        vocals_path = sdir / "vocals.wav"
        other_path = sdir / "other.wav"
        sf.write(str(drums_path), drums, sr)
        sf.write(str(bass_path), bass, sr)
        sf.write(str(vocals_path), vocals, sr)
        sf.write(str(other_path), other, sr)
        stems_meta = {
            "dir": str(sdir),
            "drums": str(drums_path),
            "bass": str(bass_path),
            "vocals": str(vocals_path),
            "other": str(other_path),
        }
        lip_sync_cues = run_rhubarb_cues(vocals_path, fps, duration_sec, total_frames, warnings)
    elif shutil.which("rhubarb"):
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            tmp_vox = Path(tmp.name)
        try:
            sf.write(str(tmp_vox), vocal_source, sr)
            lip_sync_cues = run_rhubarb_cues(tmp_vox, fps, duration_sec, total_frames, warnings)
        finally:
            tmp_vox.unlink(missing_ok=True)

    if lip_sync_cues is None:
        lip_sync_cues = build_envelope_lip_sync_cues(vocal_envelope, centroids, fps, duration_sec, total_frames)

    payload: dict[str, Any] = {
        "version": 1,
        "backend": "demucs-librosa",
        "audioKind": audio_kind,
        "fps": round3(fps),
        "durationSec": round3(duration_sec),
        "totalFrames": total_frames,
        "bpm": bpm,
        "beatsSec": beats_sec,
        "beatFrames": [time_to_frame(t, fps, total_frames) for t in beats_sec],
        "downbeatsSec": downbeats_sec,
        "downbeatFrames": [time_to_frame(t, fps, total_frames) for t in downbeats_sec],
        "kickOnsetsSec": kick_sec,
        "kickOnsetFrames": [time_to_frame(t, fps, total_frames) for t in kick_sec],
        "snareOnsetsSec": snare_sec,
        "snareOnsetFrames": [time_to_frame(t, fps, total_frames) for t in snare_sec],
        "speechSegments": speech_segments,
        "emphasisCuesSec": emphasis_cues_sec,
        "emphasisCuesFrames": emphasis_cues_frames,
        "sections": sections,
        "vocalEnvelope": vocal_envelope,
        "lipSyncCues": lip_sync_cues,
    }
    if stems_meta is not None:
        payload["stems"] = stems_meta
    if warnings:
        payload["warnings"] = warnings

    write_json_atomic(out_path, payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
