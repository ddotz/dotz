# Flat 2D Graphic Motion Engine (`flat2d-rhythm`)

보편적 플랫 2D 그래픽 모션 엔진 — **설명(explainer) · 브리핑 · 스토리텔링(story) · 쇼츠 · 음악 MV(music)**를 단일 결정론 파이프라인으로 제작해요. 무음 스토리보드, 보이스오버 단독, 음악 비트 싱크 모두 지원해요.

> **렌더 예외 (`browser-aside-only`)**: Remotion 로컬 캡처(`remotion still`/`render`)는 headless Chromium 예외를 허용해요(`Google Chrome.app`·웹 탐색 금지).

## 1. CLI 워크플로

```bash
V="bun {repo}/features/video-direction/bin/video.ts"

$V engines setup rhythm-audio
$V sync track.wav --rhythm --fps 30 --out audio-sync.json
$V sprite normalize raw-walk.png --cols 4 --rows 1 --size 256x256 --chroma-bg auto --out ./sprite-norm
$V flat2d init ./my-video --preset flat-cel --mode explainer --platform youtube --title "핵심 브리핑"
$V flat2d lint ./my-video --json
$V flat2d qa ./my-video --json
```

- `--preset`: `flat-cel` (기본, 깔끔한 셀/리소그래프) | `doodle` (노트·마커·손그림 FX 버스트)
- `--mode`: `explainer` (기본) | `story` | `music` (`--sync`에 비트·킥이 있으면 기본 `music`)
- 씬별로 `storyboard.json`의 `mode`, `stageVariant`, `characterPlacement`를 자유롭게 혼합할 수 있어요.
- 무음 프로젝트는 `--audio`/`--sync` 없이 `storyboard.json`의 `cues`(`pop | reveal | callout | flip | tilt`)만으로 구동해요.

## 2. 5-Layer 아키텍처

| 레이어 | 파일 | 역할 |
|---|---|---|
| L1 | `L1StageParallax.tsx` | `color-block`, `split-panel`, `editorial-grid`, `parallax-sky`, `stripes`, `checkerboard`, `parallax-city` |
| L2 | `L2MidgroundType.tsx` | Z-depth 헤드라인·수치 카운터·불릿 콜아웃·나레이션 리본 · 음악 씬 1→2→4 클론 스택 & 온셋 바 |
| L3 | `L3Character.tsx` | `placement: center | host-left | host-right | none`, 접지 고정(`transformOrigin: 50% 100%`), Track A(`svg-rig`) / Track B(`sprite-sheet`) |
| L4 | `L4VirtualCamera.tsx` | 30/60fps 부드러운 2D 카메라 (큐/킥 줌 펀치 · 스네어/틸트 큐 Dutch Tilt · 섹션 Whip Pan) |
| L5 | `L5TactileOverlay.tsx` | 사전 베이크 종이 그레인/하프톤 PNG 타일(`stepFrame` 12fps) · 1~2f 전환 플래시 · `doodle` FX 버스트 |

## 3. 타이밍 · 트리거 추상화 (`src/engine/rhythm.ts`)

- `stepFrame(frame, fps, 12)`: 캐릭터·그레인 12fps 리미티드 스텝
- `bpmLoopIndex(frame, fps, bpm, beatsPerCycle, frameCount)`: BPM 있을 때 박자 잠금, 없으면 12fps 스텝 폴백
- `unifiedAccentPulse(frame, fps, sync, sceneCues, sceneStartSec)`: 음악 킥 온셋 + 음성 강조 큐 + 스토리보드 `cues` 통합 Fast Attack + Exponential Decay 펄스
- `squashStretchTransform(pulse)` · `followThrough(frame, fps, delayFrames, fn)` · `snareDutchTiltDeg` · `whipPanProgress`

## 4. Track A / Track B 캐릭터 정규화

- **Track A (`svg-rig`)**: 별도 설치 없이 즉시 구동하는 벡터 마스코트(몸통+머리+2~4f 지연 귀/스카프+12fps 포즈+`vocalEnvelope` 립싱크+Normal/Silhouette/ColorSwap).
- **Track B (`sprite-sheet`)**: `sprite normalize`가 순수 TypeScript(`node:zlib`)로 다중 PNG 또는 그리드 시트의 배경을 자동 제거(`--chroma-bg auto|#hex`)하고, 동일 스케일 비율로 **알파 바운딩 박스 하단 중앙**을 `(frameWidth/2, frameHeight - padBottom)`에 고정해 `sprite-sheet.png` + `manifest.json`을 출력해요.

## 5. Constitution 정적 린트 (`flat2d lint`)

- `F2D-BAN-3D`: `three`, `@remotion/three`, `WebGL`, `perspective(`, `rotateX/Y`, `translateZ`, `blender` 차단
- `F2D-BAN-NONDET`: `Math.random`, `Date.now`, `performance.now`, `requestAnimationFrame`, CSS `transition:`/`@keyframes` 차단
- `F2D-BAN-HEX`: `tokens.ts` 외부 원시 Hex/`rgb()`/`rgba()` 리터럴 차단 (`ColorToken` 규율)
- `F2D-BAN-RMS`: `visualizeAudio` / raw `.rms` 직접 바인딩 차단
- `F2D-BAN-PPT`: `backdrop-filter`, `blur(>=12px)`, `Easing.linear` 차단
- `F2D-REQ-ANCHOR`: `L3Character`의 `50% 100%` 접지 앵커 필수
- `F2D-REQ-5LAYER`: `Composition.tsx` 내 5개 레이어 전체 합성 필수

## 6. `remotion still` Vision QA (`flat2d qa`)

각 씬에서 `start`, `mid`, `peak`(우선순위: `kickOnsetFrame` → `emphasisCueFrame` → `storyboard cue` → `vocalEnvelope` 피크) 프레임을 자동 추출해 컨택트 시트(`qa-contact-sheet.png`)와 5항목 스코어카드(`no_3d_no_ppt`, `silhouette_readability`, `ground_anchor`, `palette_discipline`, `beat_and_step_feel`)를 `qa-report.json`에 저장해요. ffmpeg가 없으면 순수 TS PNG 스티처로 폴백해요.
