# 파이프라인 매핑 · 제작 레시피 · QC 불합격 수정

## 1. 형식 × 캐릭터 → 스택 매핑 & `stacks` 능력 매트릭스

실제 제안 전에는 `video.ts stacks`로 로컬 `env` 준비 상태·적합도·패밀리 다양성·강점/한계·설치 예상 시간을 자동 비교해 2~3개 압축 후보를 뽑아요.

```bash
bun {repo}/features/video-direction/bin/video.ts stacks \
  --format kinetic-infographic --character-mode none --platform shorts --max 3 --json
```

- **출력 필드**: `recommended` (1순위 추천) · `alternatives` (대안) · `options[]` (`stack`, `ready`, `fitScore`, `visualCeiling`, `motionProfile`, `strengths`, `limitations`, `syncPrecision`, `turnaround`, `previewStrategy`, `upgradeTo?`, `setupCommand?`, `setupEstimate?`) · `decisionCardLines`.
- **룩북 연동**: `video.ts lookbook create ... --decision-card`는 내부에서 `probeVideoEnv`를 호출해 각 시안 프레임의 실제 준비 상태·강점·한계를 결정 카드에 자동 반영해요.

| 형식 | 캐릭터 | 1순위 스택 | 대안 | 선택 이유 |
|---|---|---|---|---|
| `character-story-mv` | `hybrid-ai-code` / `ai-keyframe-i2v` | `hybrid-flow-remotion` | `hybrid-flow-reelforge` / `flow-studio`(히어로 컷만) | Flow 배경·`--transparent`·`layers`·표정 시트 → 2.5D 결정론 합성(`video.ts compose`/Remotion); Veo/Omni는 확률적 모션·타이밍·표정 드리프트가 있어 짧은 히어로 컷만 선택 사용 |
| `character-story-mv` | `3d-cg` | `code-threejs` | `code-blender`(외부 GLB/2.5D 투영 전용) | 웹/실시간 3D는 Three.js, Blender는 승인된 GLB·CAD·2.5D 투영만(`VD-BLENDER-001`) |
| `host-explainer` | `mascot-overlay` | `hybrid-flow-remotion` | `hybrid-flow-reelforge` | Flow `--transparent` 표정 PNG 3~5장 + 2.5D 눈깜빡임·립싱크·자료 합성 |
| `host-explainer` | `svg-rig` | `code-motion-canvas` | `code-remotion` | 벡터 캐릭터·코드·다이어그램·나레이션 싱크 |
| `kinetic-infographic` | `none` | `reelforge` | `code-remotion` / `code-motion-canvas` | HTML 결정론 모션 + edge-tts + 1fps Strip QC |
| `kinetic-infographic` | `none` (수식·차트) | `code-python` | `code-motion-canvas` | Manim 수식 변환, matplotlib CSV 차트 |
| `live-motion-overlay` | `none` / `mascot-overlay` | `hybrid-flow-remotion` | `code-remotion` / `flow-studio`(B-roll 컷) | 실사/Flow 레이어 위 2.5D 모션·단어 자막·로워서드·콜아웃 |
| `illustrated-essay` | `hybrid-ai-code` / `none` | `hybrid-flow-remotion` | `hybrid-flow-reelforge` / `flow-studio`(히어로 컷만) | Flow `layers` 분리 삽화 + 2.5D Z-depth 패럴랙스 카메라·감성 자막 |

## 2. Flow Studio (이미지·레이어 에셋 팩토리 기본 · 영상은 선택형 히어로 컷) & ReelForge

- **Flow Studio 기본 역할 (에셋 팩토리)**: Google Flow(Nano Banana 3)로 검증된 이미지 에셋 — **클린 배경, `--transparent` 컷아웃, `flow.ts layers` 다중 레이어 분리, 캐릭터/표정 시트(`generate-sheet`)** — 를 공급하고 `video.ts compose` 2.5D 합성 엔진(또는 Remotion)에서 프레임 정확도로 조립해요.
- **Flow Studio 생성형 영상 (`flow-studio` Veo/Omni, 선택형 히어로·B-roll 컷 전용)**: 확률적 모션·타이밍·표정 드리프트가 발생할 수 있으므로 전체 본편 기본 스택이 아니라, 2.5D만으로 표현하기 어려운 3~6초 클라이맥스·B-roll 컷 보강에만 제한 사용해요. 화면 내 한글 텍스트 금지.
  - 10종 스타일(`--video-style`): 실사(`luxury_cf`, `k_drama_cinema`, `editorial_docu`, `vintage_analog`, `cyber_neon`, `viral_shorts_pop`) · 애니/일러스트(`anime_feature`, `pixar_3d`, `webtoon_motion`, `clay_stopmotion`).
- **Blender 제한 (`VD-BLENDER-001`)**: `code-blender`는 Image-to-3D GLB(`image-to-3d-glb`), 외부 CAD/리그(`external-asset`/`glb`/`fbx`/`usd`/`cad-mesh`), Flow 레이어 2.5D 카메라 투영(`25d-projection`)에만 사용해요. 빈 씬 `bpy` 프리미티브 조형은 린트 `fail`로 차단돼요.
- **ReelForge (`reelforge`)**: 브리프·대본 → `edge-tts`·자막·HTML 모션그래픽 + 1fps Strip QC(13종 금지 심사). `scene_specs.json`에 `duration` 수동 입력 금지(오디오 자동 산출), 이미지는 `reelforge.ts images`로 공급. 미설치 시 `bun {repo}/features/reelforge/bin/onboard.ts`.

## 3. 실전 레시피 4종 (Shot IR · Pilot Gate · 국소 재렌더 통합)

모든 레시피는 풀 렌더 전에 **Shot IR 정적 린트(`plan lint`) → Audio-First 자동 타이밍(`plan derive-timing`) → 1샷 파일럿 선검증(`plan pilot`) → 풀 렌더 → 1fps 스트립 QC(`qc --strip-fps 1`) & `surgicalTargets` 국소 재렌더** 루프를 따라요. 상세 아키텍처는 `references/architecture-and-methods.md` 참조.

### A — Flow 에셋 팩토리 → 2.5D 합성 엔진 / Remotion (1순위 기본 레시피)
1. `video.ts bible create`+`lock` (`--stack hybrid-flow-remotion --expression-range natural --character-detail "..."` + `--motion-preset`·`--audio-preset`·`--fx-preset`). Flow로 배경·`--transparent` 캐릭터 표정 3~5장·`flow.ts layers` 분리 레이어를 먼저 확보해요. 샷 플랜(`plan.json`)은 `VD-PLAN`/`VD-FLOW`/`VD-CHAR`/`VD-UNSLOP`/`VD-BLENDER-001` 전부 통과.
2. TTS/음원 확정 후 `video.ts sync <audio> --fps 30 --subtitles <srt|vtt|json> --out sync-map.json --json` → `video.ts plan derive-timing plan.json --sync sync-map.json --beat-snap --jcut 0.25 --lcut 0.2 --emit-sfx-cues sfx-cues.json --out timed-plan.json --json`으로 정수 프레임 경계와 전환 SFX 큐를 동시 산출.
3. `video.ts compose init scene25d.json --platform <p> [--from-layers layers.json]` → `video.ts compose lint scene25d.json --json` → `video.ts compose render scene25d.json --pilot --json`으로 3프레임 선검증(Z-depth 패럴랙스 + 눈깜빡임 2.8~4.5s + `energyCurveSmooth` 립싱크 + 콘택트 그림자·림라이트 접지 + 세이프존 한글 자막) 후 본편 렌더(필요 시 `compose export-remotion`으로 Remotion 병행, 클라이맥스만 Flow Veo/Omni 히어로 컷인 혼합).
4. `video.ts mix --cues sfx-cues.json`(보이스+BGM 덕킹+SFX 큐+`room_tone`) → `video.ts compose render scene25d.json --audio mix.m4a --out raw.mp4` → `video.ts fx finish --preset <fx> --scrim-bottom 0.4` → `video.ts qc <out.mp4> --platform <p> --bible <slug> --strip-fps 1 --json` → `commercialGate.ready` 확인 + `qc-contact-sheet.jpg` 육안 검수 + `video.ts qc compare` 개선 검증.

### B — Flow → ReelForge (HTML 모션 + AI 삽화 + Strip QC)
1. `reelforge.ts init <projectDir> --format 9:16` → 바이블 팔레트·비율·프리셋 반영(D1~D5 동결) → `reelforge.ts lint <projectDir>` + `video.ts plan lint plan.json --bible <slug> --json` 교차 검증.
2. `assets/images/runner/prompts.jsonl` 작성 → `reelforge.ts images <projectDir>`(내부 `flow.ts` 호출, 8바이트 PNG 시그니처 검증 통과분만 저장).
3. 자유 씬 2+ 시 `video.ts plan pilot` 기준 1씬 파일럿 통과 후 `reelforge.ts run <projectDir> --profile real` → `reelforge.ts strip-qc <projectDir>`(13종 금지 심사).
4. 필요 시 `video.ts sync`+`mix`(BGM 덕킹·SFX 보강) 및 `video.ts fx finish --preset <fx>` 적용 → 최종 `video.ts qc --strip-fps 1` (`surgicalTargets` 국소 수정, 2연속 동일 실패 시 Flywheel 규칙으로 바이블·레퍼런스 수리).

### C — Flow 선택형 히어로·B-roll 멀티씬 (`world` + `character` + `story`, 보조)
> 확률적 모션·타이밍·표정 드리프트가 있어 전체 본편 기본값은 레시피 A(2.5D 합성)를 우선하고, 짧은 히어로 연기·특수 B-roll 컷 보강에만 사용해요.
1. `flow.ts world create` + `character create` + `character generate-sheet` (`portrait`/`turnaround`) → 오너 확인 후 `character lock` → 바이블 `--flow-world`/`--flow-character`/`--flow-style` 및 품질 프리셋 연결.
2. `plan.json`에 연속 AI 샷별 `continuityAnchor`(`prev-last-frame`/`turnaround-sheet`/`first-last-frame`) 명시 후 `video.ts plan lint` → `plan pilot` 1씬 선검증 → `flow.ts story plan`/`audit`/`keyframes`/`approve`/`render`.
3. 씬 합본은 `story assemble --bgm <path> --subtitle-style <style>` 또는 고급 후반 시 `video.ts sync` + `plan derive-timing --lcut 0.2 --emit-sfx-cues cues.json` + `fx concat --plan timed-plan.json --jcut 0.25 --lcut 0.2 --emit-sfx-cues fx-cues.json` + `sfx`/`mix --cues fx-cues.json` + `fx finish --preset <fx> --ken-burns slow_in --scrim-bottom 0.4` 실행.
4. 합본 MP4에 `video.ts qc --strip-fps 1` + `qc-contact-sheet.jpg` 확인; 실패 구간은 `surgicalTargets` 기준 해당 씬만 `story render --scene N --force`로 국소 교체.

### D — 코드 단독 스택 5종 (`references/code-stacks/*.md`)
1. 바이블 해상도·FPS·팔레트·세이프존·모션 프리셋을 `theme.ts`/`config.py` 상수화하고, `plan.json`을 `video.ts plan lint`로 검증(3레이어 패럴랙스 깊이 + 표면 질감 그레인 + 비-컷 전환 <=35% 적용). 오디오가 있으면 `video.ts sync <audio> --fps 30 --out sync-map.json` → `video.ts plan derive-timing plan.json --sync sync-map.json --beat-snap --out timed-plan.json` 선행(Audio-First).
2. `video.ts plan pilot timed-plan.json --json`으로 파일럿 1샷 + 시작·중간·끝 3프레임 PNG를 `read_file`로 구도·한글 폰트·세이프존 사전 점검.
3. 결정적 렌더(`t = frame / fps`, 고정 seed, `sync-map.json`의 `beatsSec`/`onsetsSec`/`energyCurveSmooth` 바인딩; `requestAnimationFrame`·실시간 `Math.random()` 금지) → `frames/f_%04d.png`.
4. 4레이어 오디오 믹스(`video.ts mix --out master.m4a ...`) → 인코딩 → 후반 피니싱(`fx finish`) & 1fps 스트립 QC:
   ```bash
   ffmpeg -y -framerate 30 -i frames/f_%04d.png -i master.m4a \
     -c:v libx264 -pix_fmt yuv420p -crf 18 -c:a copy -shortest raw.mp4
   bun {repo}/features/video-direction/bin/video.ts fx finish raw.mp4 --out out.mp4 --preset clean_motion --crf 18 --json
   bun {repo}/features/video-direction/bin/video.ts qc out.mp4 --platform <p> --bible <slug> --strip-fps 1 --json
   ```
   결함 발생 시 `surgicalTargets`에 지목된 `startSec~endSec` 샷·오디오 레이어만 국소 재렌더하고, 2회 연속 동일 실패 시 `flywheelNote`에 따라 바이블·템플릿을 먼저 수정해요.

## 4. `video.ts qc` 5축 스코어카드 · 상용 게이트 (`commercialGate`) · `qc compare` · 불합격 수정

### 5축 품질 스코어카드 (`scorecard`, 0~100점 · 등급 `S/A/B/C/F`) & `commercialGate`

`video.ts qc`는 모든 정량 체크를 5개 축(각 20점, 총 100점)으로 환산해 `scorecard`와 등급(`S`>=92, `A`>=82, `B`>=70, `C`>=55, `F`<55; `fail` 체크 존재 시 `cappedByFail` C 상한)을 출력하고, **`commercialGate`**(`ready`: `score >= 85 && failCount === 0 && blockers.length === 0`, A등급+) 및 5항목 `visualChecklist`(캐릭터 일관성·on-model 자연 표정·해부학·림라이트/그림자 접지·한글 자막/세이프존)를 함께 판정해요.

| 축 (`axes.*`) | 만점 | 핵심 측정 신호 |
|---|---|---|
| `technical` | 20 | `codec_pixel_format`, `duration_fps`, `bitrate_quality`(bpp), `black_frames` |
| `audio` | 20 | `audio_loudness`(-14 LUFS/TP), `audio_dynamics`(LRA·무음 공백), `av_sync_drift` |
| `visual` | 20 | `visual_exposure_contrast`(YAVG·대비·채도), `shot_continuity`(컷 경계 색감/노출 연속성), `ai_slop_sheen`(과포화·인공 네온 광택), `letterbox_bars` |
| `pacing` | 20 | `freeze_frames`, `motion_pacing`, `pacing_rhythm`(장면 전환 밀도·정체 구간) |
| `platformReadiness` | 20 | `aspect_resolution`, `safezone_edge_activity`(상·하단 UI 영역 과밀), `platform_unset` |

### 전→후 정량 비교 (`video.ts qc compare`)

수정 전/후 QC JSON 리포트 또는 영상 파일을 직접 넣어 총점·등급·`commercialGate` 상태 변화(`unlocked`/`maintained-ready`/`regressed`/`still-blocked`)·5축 변화량·해소(`resolved`)·회귀(`regressed`) 항목을 비교해요.

```bash
bun {repo}/features/video-direction/bin/video.ts qc compare before-qc.json after-qc.json --json
bun {repo}/features/video-direction/bin/video.ts qc compare raw.mp4 final.mp4 --platform reels --json
```

### 체크별 `fail` / `warn` 판정 및 수정 조치

| 체크 ID | `fail` (배포 차단) | `warn` (보완 권장) | 수정 명령·조치 |
|---|---|---|---|
| `codec_pixel_format` | `pix_fmt !== "yuv420p"` 또는 비표준 코덱(`mpeg4` 등) | `hevc`·`av1`·`vp9` + `yuv420p` | `ffmpeg -y -i '<in>' -c:v libx264 -pix_fmt yuv420p -crf 18 -c:a copy '<dir>/<stem>-h264-yuv420p.mp4'` |
| `aspect_resolution` | 플랫폼 비율 `>3%` 불일치(회전·SAR 반영) 또는 0 | 짧은 변 `< 720px` | 소스 재렌더 권장; 급할 땐 `scale=W:H:force_original_aspect_ratio=decrease,pad=...` + `libx264`/`yuv420p` |
| `bitrate_quality` | 극저비트레이트(심각한 블록 노이즈) | 권장 bpp 미만 저비트레이트 | `-crf 18` 재인코딩 (`fx finish --crf 18`) |
| `audio_loudness` | `<-24` 또는 `>-8 LUFS`, 클리핑 `TP > 0.0 dBTP`, 완전 무음(`--silent-ok` 미지정) | `-16.5~-11.5 LUFS` 이탈, `TP > -1.0 dBTP`, 오디오 누락 | `video.ts mix --lufs -14 --tp -1.5` 또는 `loudnorm=I=-14:TP=-1.5:LRA=11` 재마스터 |
| `black_frames` | 시작(`<=0.5s`) `>=0.4s` 또는 `>=1.0s` 블랙 | 짧은 블랙 | 시작 블랙은 `-ss <blackEnd+0.04>` 트림, 전체·중간 블랙은 재렌더·컷 편집 |
| `freeze_frames` | 시작(`<=0.5s`) `>=1.5s` 또는 `>=3.0s` 정지 | 기타 정지 구간 | 오프닝 0.3초 내 시각 이벤트·`fx finish --ken-burns breathe` 추가 |
| `av_sync_drift` | 오디오-비디오 길이 편차 과다(심각한 싱크 어긋남) | 경미한 스트림 길이 차이 | `video.ts mix --duration <videoSec>` 재마스터 또는 `-shortest` 길이 정렬 |
| `audio_dynamics` | 극단적 LRA 과압축/과편차 또는 장기 무음 공백 | LRA 권장(`4~11 LU`) 이탈·짧은 무음 공백 | `video.ts mix --ambience room_tone --bgm-db -12 --duck-db -20 --lufs -14 --tp -1.5` |
| `motion_pacing` | 오프닝 `1.5s` 정체 또는 장시간 정적 구간 지속 | 컷/움직임 변화 간격이 길어 템포 저하 | 오프닝 0.3s 훅, `--ken-burns`/`--punch-at`, `fx concat`으로 리듬 컷 재편집 |
| `pacing_rhythm` | 숏폼 장시간 무전환 또는 극단적 초단위 컷 남발 | 평균 샷 간격 권장 범위 이탈 | `fx concat --transitions` 또는 `plan derive-timing --beat-snap`으로 리듬 완급 조정 |
| `letterbox_bars` | 과도한 의도치 않은 검은 테두리(`cropdetect`) | 경미한 레터박스/필러박스 여백 | `fx concat` 자동 정규화·`scale/crop`으로 프레임 꽉 채우기 |
| `visual_exposure_contrast` | 심각한 저노출/과노출·무대비 화면 | 어두운 톤·저대비·저채도 | `fx finish --preset anime_pop|clean_motion|cinema_warm` 톤·대비 보정 |
| `shot_continuity` | 컷 경계 `ΔYAVG>=85` 또는 `ΔSAT>=70` 급변 | `ΔYAVG>=45` 또는 `ΔSAT>=35` 색감/조명 튐 | `surgicalTargets` 경계 전후 클립에 공통 LUT·`fx finish` 색보정 통일 |
| `ai_slop_sheen` | — | 과포화(`SATAVG>=85`) + 하이라이트 클리핑(`YHIGH>=238`) 인공 광택 | 채도 하향·하이라이트 롤오프(`fx finish --preset clean_motion\|cinema_warm`) |
| `safezone_edge_activity` | — | 상·하단 플랫폼 UI 세이프존 외곽 고밀도 요소 | 자막·핵심 요소를 연두 안전선 안으로 이동, 필요 시 `--scrim-bottom` 보강 |
| `platform_unset` | — (`--bible` 미존재·불일치는 즉시 오류) | `--platform`/`--bible` 모두 미지정 | `--platform youtube\|shorts\|reels\|square` 또는 `--bible <slug>` 지정 |
| `visual_artifacts` | — | 컨택트 시트·키프레임 일부 생성 실패 | `ffmpeg` 디코딩·폴더 권한 확인 후 재검수 |
| `surgicalTargets` / `flywheelNote` | `fail`/`warn` 구간 `{ startSec, endSec, checkId, severity, action }` 자동 출력 | 실패 시 `flywheelNote` 1줄 동반 | 지목 구간·레이어만 국소 교체; 2연속 동일 실패 시 바이블·레퍼런스 규칙 수정 |

## 5. 3축 모션 아키텍처 (추가 구독 0원 원칙)

전체 본편은 외부 유료 API 구독 없이 **로컬 무료 엔진 + 기존 Google Flow** 3축으로 조합하고, `video.ts flf2v assemble` → `fx concat`으로 단일 타임라인에 통합해요.

| 축 | 역할 | 엔진 · 과금 | 핵심 CLI |
|---|---|---|---|
| **Axis 1 (2.5D 깊이·패럴랙스)** | 배경·레이어 Z-depth 패럴랙스, WebGL 셰이더·카메라 무빙, 자막·UI 오버레이 | 로컬 Depth Anything V2 Small + `video.ts compose` (0원) | `video.ts engines setup depth` → `video.ts compose render` |
| **Axis 2 (표정·립싱크 연기)** | 인물·동물 캐릭터 정지 PNG의 자연스러운 표정·눈·입술 립싱크 | 로컬 **FasterLivePortrait-MLX** + 선택 JoyVASA (Apple Silicon, 0원; 비-macOS는 `live-portrait-onnx` 폴백; `external-motion`은 기본 비활성) | `video.ts engines setup portrait-mlx --with-joyvasa` → `video.ts portrait animate --source <png> (--audio <wav> \| --driving <mp4>) --out <mp4>` |
| **Axis 3 (FLF2V 컷 브리지)** | Shot N 끝 프레임 === Shot N+1 시작 프레임 잠금으로 연속 컷 보간 | 기존 Google Flow `--start-frame`/`--end-frame` (0원) | `video.ts flf2v plan` → `flf2v render` → `flf2v verify` → `flf2v assemble` |

### 3축 + 씬 자가비평 실행 흐름
1. **엔진 점검·셋업**: `video.ts env --json` 또는 `video.ts engines status --json`으로 `depth`/`portrait-mlx` 준비 상태 확인(미설치 시 `engines setup <depth|portrait-mlx> [--with-joyvasa]`).
2. **Axis 2 표정·립싱크**: `video.ts portrait animate --source char.png --audio voice.wav --profile speed --retarget-eyes --retarget-lip --out cut-talk.mp4 --json`.
3. **Axis 3 FLF2V 컷 조립·검증**: `video.ts flf2v plan --keyframes kf1.png,kf2.png,kf3.png --out flf2v.json --json`(단일 카메라 무브 충돌 자동 경고) → `flf2v render flf2v.json` → `flf2v verify flf2v.json --max-mad 0.15`(첫/끝 프레임 픽셀 오차 검증) → `flf2v assemble segments.json --out final.mp4`.
4. **씬 단위 Vision 비평·비트 적중 검수**: `video.ts critique contact-sheet --inputs f1.png,f2.png,f3.png,f4.png --out sheet.png`로 2~9장 키프레임을 1장 시트로 묶어 `read_file` 1회로 검수하고, `video.ts critique beat-check --sync sync.json --video final.mp4 --tolerance-ms 120 --json`으로 비트 적중률·평균 오차·엇박 구간을 정량 확인해요.
