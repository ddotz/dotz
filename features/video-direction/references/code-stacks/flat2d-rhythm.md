# Flat 2D Graphic Motion Engine (`flat2d-rhythm`)

보편적 플랫 2D 그래픽 모션 엔진 — **설명(explainer) · 브리핑 · 스토리텔링(story) · 쇼츠 · 음악 MV(music)**를 단일 결정론 파이프라인으로 제작해요. 무음 스토리보드, 보이스오버 단독, 음악 비트 싱크 모두 지원해요.

> **렌더 예외 (`browser-aside-only`)**: Remotion 로컬 캡처(`remotion still`/`render`)는 headless Chromium 예외를 허용해요(`Google Chrome.app`·웹 탐색 금지).

## 1. CLI 워크플로

```bash
V="bun {repo}/features/video-direction/bin/video.ts"

$V engines setup rhythm-audio
$V sync track.wav --rhythm --fps 30 --out audio-sync.json
$V sprite plan drum --frames 6 --style flat-cel --json
$V sprite normalize raw-drum.png --cols 3 --rows 2 --size 512x512 --action drum --play-mode kick-snare --anchor-mode foot-band --chroma-bg auto --out ./sprite-pack
$V sprite add ./sprite-pack/manifest.json raw-idle.png --action idle --cols 2 --rows 2 --chroma-bg auto --scale-match median-height
$V flat2d init ./my-video --preset flat-cel --mode music --platform youtube --sprite ./sprite-pack/manifest.json --title "드럼 리듬"
$V flat2d lint ./my-video --json
$V flat2d qa ./my-video --json
```

- `--preset`: `flat-cel` (기본, 깔끔한 셀/리소그래프) | `doodle` (노트·마커·손그림 FX 버스트)
- `--mode`: `explainer` (기본) | `story` | `music` (`--sync`에 비트·킥이 있으면 기본 `music`)
- `--sprite <manifest.json>`: Track B 스프라이트 시트 연결(권장). 생략 시 기본값은 모든 씬 `characterPlacement: "none"`(깔끔한 타이포·무대 그래픽, 린트 0/0). 와이어프레임/테스트용으로 기본 SVG 리그를 켜려면 `--placeholder-svg`를 명시해요(`F2D-WARN-PLACEHOLDER-SVG` 경고 발생).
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
- `resolveSpriteActionFrame(frame, fps, bpm, sync, scene, manifest)`: v1 하위 호환(`bpmLoopIndex`) + v2 다중 액션 재생기.
  - `loop` (BPM/stepFps 순환) · `pingpong` (왕복 루프) · `onset-step` (온셋별 교대 진행) · `kick-snare` (`anticipation → hit → rebound → ready`, 연속 타격 좌우 교대 + 강박/다운비트 `accentFrames`) · `vocal` (발화 구간 제스처, 무음 시 `readyFrame`).
  - `scene.cues`의 `{ atSec, kind, action }`으로 원샷 액션(필·크래시·강조 제스처) 오버라이드 지원.
- `squashStretchTransform(pulse)` · `followThrough(frame, fps, delayFrames, fn)` · `snareDutchTiltDeg` · `whipPanProgress`

## 4. Track A / Track B 캐릭터 정규화 (다중 액션 v2 팩)

- **Track A (`svg-rig`)**: 별도 설치 없이 즉시 구동하는 자리표시 벡터 마스코트(몸통+머리+2~4f 지연 귀/스카프+12fps 포즈+`vocalEnvelope` 립싱크+Normal/Silhouette/ColorSwap). `--sprite` 미지정 시 기본 `characterPlacement: "none"`으로 비활성화되며, `--placeholder-svg`로 켜거나 수동 활성화하면 `F2D-WARN-PLACEHOLDER-SVG` 경고가 나와요(커스텀 SVG 리그로 교체해 `data-flat2d-placeholder="svg-rig"` 마커를 제거하면 경고 없음).
- **Track B (`sprite-sheet`, 본편 기본 권장)**:
  - `sprite plan <action>`: `idle`(4f 2×2), `drum`(6f 3×2 / 8f 4×2), `talk`/`explain`(6f 3×2), `walk`(8f 4×2), `dance`(6f/8f), `guitar`(6f 3×2), `custom`(`--poses "a|b|..."`) 프리셋의 균일 그리드·크로마 배경·포즈 프롬프트와 `flow.ts`/`sprite` 명령어를 생성해요.
  - `sprite normalize`: 순수 TypeScript(`node:zlib`)로 크로마 배경 제거(+가장자리 색 번짐 보정), `foot-band`(하단 30% 알파 가중 중심 정렬·좌우 경계 클램핑) 또는 `bbox-center` 정렬, `maxCols`(기본 8) 다중 행 아틀라스 패킹으로 GPU 텍스처 폭을 제한해 `sprite-sheet.png` + `manifest.json`(v1/v2)을 출력해요.
  - `sprite add`: 기존 팩(v1 자동 승격 → `actions.default`)에 새 액션을 오프셋 등록하고 `--scale-match median-height|same-scale|fit`으로 다른 해상도 시트 간 캐릭터 크기를 맞춰요(`--replace-action`으로 교체 시 미사용 프레임 자동 압축).

## 5. Constitution 정적 린트 (`flat2d lint`)

- `F2D-BAN-3D`: `three`, `@remotion/three`, `WebGL`, `perspective(`, `rotateX/Y`, `translateZ`, `blender` 차단
- `F2D-BAN-NONDET`: `Math.random`, `Date.now`, `performance.now`, `requestAnimationFrame`, CSS `transition:`/`@keyframes` 차단
- `F2D-BAN-HEX`: `tokens.ts` 외부 원시 Hex/`rgb()`/`rgba()` 리터럴 차단 (`ColorToken` 규율)
- `F2D-BAN-RMS`: `visualizeAudio` / raw `.rms` 직접 바인딩 차단
- `F2D-BAN-PPT`: `backdrop-filter`, `blur(>=12px)`, `Easing.linear` 차단
- `F2D-REQ-ANCHOR`: `L3Character`의 `50% 100%` 접지 앵커 필수
- `F2D-REQ-5LAYER`: `Composition.tsx` 내 5개 레이어 전체 합성 필수
- `F2D-WARN-PLACEHOLDER-SVG` (warn): `characterRenderer === "svg-rig"`이면서 `characterPlacement !== "none"` 씬이 있고 `L3Character.tsx`에 기본 자리표시 SVG 마커가 남아 있을 때 경고

## 6. `remotion still` Vision QA (`flat2d qa`)

각 씬에서 `start`, `mid`, `peak`(우선순위: `kickOnsetFrame` → `emphasisCueFrame` → `storyboard cue` → `vocalEnvelope` 피크) 프레임을 자동 추출해 컨택트 시트(`qa-contact-sheet.png`)와 5항목 스코어카드(`no_3d_no_ppt`, `silhouette_readability`, `ground_anchor`, `palette_discipline`, `beat_and_step_feel`)를 `qa-report.json`에 저장해요. ffmpeg가 없으면 순수 TS PNG 스티처로 폴백해요.
