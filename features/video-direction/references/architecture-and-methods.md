# AI 영상 아키텍처 · 제작 방법론 · 3계층 VLM Critic 매뉴얼

글로벌 멀티에이전트 영상 파이프라인(MovieAgent·ViMax·OTIO·VBench-2.0·VideoScore2)과 공냥(`gongnyang/reelforge`)의 결정론 영상 팩토리 방법론을 `video-direction` 전 스택에 통합 적용하기 위한 실전 매뉴얼이에요.

---

## 1. AI 영상 제작 5대 패러다임 & 8단계 표준 파이프라인

### 1.1 5대 핵심 패러다임

1. **선언적 IR 계약화**: 각본·감독·촬영·편집·비평 역할을 분업하고 단계 간 경계를 선언적 JSON Shot IR(OpenTimelineIO `RationalTime` 정수 프레임 개념 호환)로 고정해요.
2. **일관성·공간 제어 선행**: 텍스트 재해석 대신 턴어라운드 시트·멀티레퍼런스(R2V/Ingredients)·FLF2V·3D 카메라/물리 조건화로 샷 간 정체성과 궤적을 잠가요.
3. **네이티브 AV vs 후시 오디오·정렬 이원화**: 단일 패스 동기 오디오 모델(Veo 3/3.1·LTX-2·Seedance·Kling)과 비디오 전용 + 후시 Foley/TTS/Forced Alignment(Wan + MMAudio + WhisperX/MFA + `video.ts sync/sfx/mix`)를 목적별로 라우팅해요.
4. **하이브리드 3-Plane 레이어 분리**: 확률적 AI 플레이트(배경·인물)와 결정론 코드 오버레이(한글 타이포·차트·수치·UI·자막)를 알파 매트로 분리해 텍스트 깨짐을 차단해요.
5. **3계층 VLM Critic & 국소 재렌더(Surgical Re-render)**: 정량 신호 게이트 → 1fps 스트립 → 5축 VLM 루브릭으로 실패 구간·레이어만 특정해 국소 교체해요.

### 1.2 8단계 표준 파이프라인 (`video.ts` 통합)

| 단계 | 실행 CLI / 산출물 | 핵심 게이트 |
|---|---|---|
| **1. Beat Sheet** | 주제·플랫폼·톤·3초 훅·비트 초안 | 0~0.3초 첫 시각 이벤트, 0~3초 갈등/질문 티저 |
| **2. Shot IR & Lint** | `plan.json` → `video.ts plan lint <plan.json> --bible <slug> --json` | `VD-PLAN-001~007` + `VD-FLOW-001~004` + `VD-CHAR-001~003` + `VD-UNSLOP-001~003` |
| **3. D1~D5 Freeze & Bible** | `video.ts stacks` 비교 → `bible create --expression-range natural --character-detail ...` + `lock` | 스택 능력·한계 확정, 7축 캐릭터 디테일·on-model 표정·팔레트·프리셋 동결 |
| **4. Pilot Gate** | `video.ts plan pilot <plan.json> --json` → 1샷 렌더 → `qc --strip-fps 1` | 풀 렌더 전 대표 1샷으로 세이프존·화풍·모션·싱크 선검증 |
| **5. Audio-First Sync & Timing** | `video.ts sync <audio> --out sync-map.json` → `video.ts plan derive-timing <plan.json> --sync sync-map.json --beat-snap --jcut 0.25 --lcut 0.2 --emit-sfx-cues cues.json --out timed-plan.json` | 수동 `duration` 금지 — 정수 프레임 경계(`audioLeadInSec`/`audioLeadOutSec`)·전환 SFX 큐 자동 산출 |
| **6. Render / I2V / Code Plate** | 스택별 병렬 씬 렌더(컨텍스트 슬라이싱 + `motion curve` 물리 이징) | AI 플레이트 무텍스트, 코드 `t = frame / fps` 결정론 캡처 |
| **7. 4-Bus Mix & Finishing** | `video.ts sfx` + `mix`(-14 LUFS) + `fx concat --transitions/--plan --jcut --lcut --emit-sfx-cues` + `fx finish --ken-burns/--punch-at/--scrim-bottom` | Voice/SFX/BGM/Room tone 4-Bus, 20종 전환(하드컷 70%+), 피니싱 마감 |
| **8. 3계층 Critic & Surgical Re-render** | `video.ts qc <out.mp4> --platform <p> --bible <slug> --strip-fps 1 --json` + `video.ts qc compare <before> <after> --json` | 5축 `scorecard` + `shot_continuity`/`ai_slop_sheen` + `commercialGate`(>=85 A등급+), `surgicalTargets` 국소 교체 |

### 1.3 선언적 Shot IR 계약 (`plan.json`) & `VD-FLOW` · `VD-CHAR` · `VD-UNSLOP` 린트

- 최상위: `{ title?, platform?, mode: "audio-first"|"storyboard-first", fps?, directionFreeze?: { palette?, typography?, motionPreset?, audioPreset?, fxPreset?, forbidden? }, shots: ShotSpec[] }`
- `ShotSpec`: `id`, `beat`, `layerMode`(`"ai-plate"|"code-overlay"|"hybrid-3plane"|"3d-cg"`), `durationSec?`, 파생 필드(`startSec`/`endSec`/`startFrame`/`endFrame`/`durationFrames`/`audioLeadInSec`/`audioLeadOutSec`), `audioRef?`, `subtitleIndex?`, `subtitleText?`, `visualHook?`, `motionBeat?`, `shotScale?`(`ews|ws|ms|mcu|cu|ecu|insert|graphic`), `cameraMove?`, `layoutPattern?`, `energyLevel?`(`low|medium|high|peak`), `transitionIn?`, `transitionDurSec?`, `jcutSec?`, `lcutSec?`, `onScreenText?`, `dataChart?`, `continuityAnchor?`, `characterId?`, `expressionPreset?`, `expressionRange?`(`subtle|natural|expressive`), `visualPrompt?`, `actingTier?`(`layered-rig|ai-acting-cutin|3d-rig`), `grounding?`(`{ shadow?, rimLightMatch?, headAnchorLocked? }`), `sfxCues?`, `acceptanceRubric?`.
- OTIO `RationalTime` 원칙에 따라 샷 경계를 부동소수점이 아닌 정수 프레임 경계로 확정해 A/V 누적 드리프트를 차단해요.
- **자연스러움·흐름 (`VD-FLOW-001~004`)**: `VD-FLOW-001`(동일 `shotScale`/`layoutPattern` 3연속), `VD-FLOW-002`(`static` 2연속·반대 방향 3연속 핑퐁), `VD-FLOW-003`(12초+ 정적·메트로놈 `CV < 0.08`/`0.06`), `VD-FLOW-004`(자막 2줄·32자·초당 14자 초과).
- **캐릭터 일관성 (`VD-CHAR-001~003`)**:
  - `VD-CHAR-001`(`fail`): AI 캐릭터 샷에 `characterId`/바이블 `flowCharacter` 누락 차단.
  - `VD-CHAR-002`(`warn`): 6초 초과 AI 캐릭터 샷에 `first-last-frame`/`prev-last-frame` 분할 앵커 미지정 경고.
  - `VD-CHAR-003`(`warn`): 과장 표정 디자인 붕괴(`exaggerated screaming jaw`·`bulging eyes`·`chibi` 등) 또는 `layered-rig` 샷 `grounding`(헤드 앵커·그림자/림라이트) 누락 경고.
- **AI Unslop 규율 (`VD-UNSLOP-001~003`)**:
  - `VD-UNSLOP-001`(`warn`): `subtitleText`/제목/화면 텍스트의 AI 번역투·클리셰(`혁신적인`·`놀라운 여정`·`지금 바로 만나보세요`·`unlock the power`·`game-changer` 등) 탐지.
  - `VD-UNSLOP-002`(`warn`/`fail`): 화려한 비-컷 전환이 전체 경계 35% 초과(`warn`, 상업 편집은 70%+ 깔끔한 컷 유지) 또는 3연속 비-컷 전환(`fail` — transition soup 차단).
  - `VD-UNSLOP-003`(`warn`): `visualPrompt`의 AI 슬롭 버즈워드(`hyperrealistic`·`8k`·`masterpiece`·`unreal engine`·플라스틱 피부/네온 광택) 또는 광원·재질·렌즈 물리 근거 결여 탐지.

### 1.4 코드 단독 상용 아트디렉션 폴리시

코드 단독(`code-*`·`reelforge`)이 싸구려 PPT처럼 보이지 않도록 3요소를 기본 적용해요:
1. **3레이어 패럴랙스 깊이**: 원경(저대비 그라데이션·미세 노이즈) / 중경(주 오브젝트·도표·캐릭터 + 콘택트 섀도) / 전경(스태거 타이포·스캔/라이트 스윕) 속도차 분리.
2. **표면 질감(Surface Grain)**: 평면 단색 대신 종이·필름 그레인(`0.15~0.35`)·미세 비네팅·서브틀 하이라이트로 재질감 부여.
3. **피니싱 그레이드**: 전 씬 합본 후 `video.ts fx finish --preset <fx> --scrim-bottom`으로 톤·색온도·자막 가독성을 단일 패스 통일.

---

## 2. 공냥(`gongnyang/reelforge`) 핵심 방법론 & 전 스택 범용화

### 2.1 D1~D5 Direction Freeze & 5대 구조 규칙

| 원칙 | 내용 | 전 스택 적용 |
|---|---|---|
| **D1~D5 동결** | **D1 Concept**(주 시각 오브젝트·씬당 시각 이벤트 1+) → **D2 Arc**(`ramp`/`double-peak`/`cliff`/`steady-pulse` + BPM 강도 0~100) → **D3 Storyboard+Routing**(`handoffAnchor`·레퍼런스 배정) → **D4 Copy**(초당 4~5음절 예산) → **D5 Freeze & Lint** | `bible lock` + `directionFreeze` + `plan lint`(`VD-PLAN-007`) |
| **수동 `duration` 금지** | 초 단위 수동 추측 시 A/V 드리프트·자막 잘림 필연 발생 | `audio-first`에서 `sync` → `plan derive-timing`(또는 TTS 자동 산출) 강제(`VD-PLAN-001`) |
| **슬라이드 문법 금지** | 카드·패널·불릿 포인트 정적 화면 금지 | 2~4.5초(유튜브 <=8초)마다 `motionBeat`/`cameraMove` 배치(`VD-PLAN-003`) |
| **Pilot Gate** | 자유 씬 2+ 시 전체 렌더 전 1개 대표 샷 선검증 | `video.ts plan pilot`으로 1샷·4축 체크리스트 추출 → 통과 후 전개 |
| **컨텍스트 슬라이싱** | 병렬 워커에 전체 기획서 전달 금지(스타일 표류·토큰 낭비 차단) | 워커당 **해당 샷 + 인접 `continuityAnchor`/`handoffAnchor` + 배정 레퍼런스 1~2개 + 해당 대사 줄 + `bible brief`**만 전달 |

### 2.2 HyperFrames 가상 시계 결정론 캡처 (HTML/CSS/GSAP)

화면 녹화 대신 순수 함수 `f(t)`로 HTML/CSS/GSAP을 프레임 단위 캡처하는 구조:
- **가상 시계**: 스크립트 실행 전 `Date`/`performance.now`/`setTimeout`/`setInterval`/`requestAnimationFrame`/`Math.random`을 film time(`t = frame / fps`)으로 치환해 드롭 프레임·비결정 플리커 제거.
- **수동 Seek & 자원 게이트**: GSAP은 `gsap.ticker.lagSmoothing(0)` + `{ paused: true }` 타임라인을 `window.__timelines[id]`에 등록해 `tl.time(frame / fps)` 탐색(`data-start`/`data-duration` 활성 창). 프레임 0 전 `document.fonts.load()`(Remotion은 `delayRender`)로 한글 폰트 FOUT·두부(`□`) 차단 후 오프라인 헤드리스 Chromium CDP `beginFrame`으로 FFmpeg 파이핑.
- **스택 분기**: 상업 무료 Apache 2.0 HTML/GSAP·키리스 한글 TTS는 **ReelForge/HyperFrames**, React 데이터·대량 파라미터화·Whisper 자막은 **Remotion**.

### 2.3 1fps Strip QC 13종 금지 심사표 & Flywheel 수리 원칙

`video.ts qc --strip-fps 1` 또는 `reelforge.ts strip-qc`로 뽑은 1fps 스트립을 전 스택 공통 **13종 금지 항목**으로 심사해요:
1. 진입 후 동결 (post-entry freeze)
2. 균일 이징 (`linear`/`ease` 일괄)
3. 동시 등장 (스태거 없는 일괄 팝)
4. `ease-in` 진입 (가속 후 급정지)
5. 과도 바운스 (목적 없는 탄성 반복)
6. 과잉 컷 (인지 불가 초단위 컷 남발)
7. 읽기 속도 위반 (초당 4~5음절 초과)
8. `box-shadow`/`filter` 프레임 tween (플리커·성능 저하)
9. 다중 액센트 (강조색 2개+ 경합)
10. 긴 crossfade 남발 (0.5s+ 디졸브 과다)
11. 다크 캔버스 `drop-shadow` (암부 탁함)
12. 경쟁 모션 (동시 다중 주시 이동)
13. 훅 없는 오프닝 (0~3초 정적 로고·느린 페이드)

- **Flywheel 수리 원칙**: 실패 씬은 최대 2라운드 국소 재저작. **동일 결함이 2회 연속 발생하면 샷 패치를 멈추고 바이블·레퍼런스·프롬프트/템플릿 규칙을 먼저 수리**해 에셋 기준 품질을 누적 상승시켜요(`qc` 실패 시 `flywheelNote` 출력).

### 2.4 `prompts.jsonl` 이미지 공급 계약 (원자적 검증)

- 프로젝트 루트 탈출 차단(`resolveInsideProject`), 중복 `id` 거부, `width/height` 최근접 비율(`9:16`·`4:5`·`1:1`·`16:9`) 자동 매핑.
- **8바이트 PNG 매직 시그니처(`89 50 4E 47 0D 0A 1A 0A`) 검증**으로 손상·에러 HTML 유입 차단, 기존 유효 PNG skip(재개 가능), 임시 파일→`rename` 원자 복사, **`resultPath`만 작성·`finalPath` 덮어쓰기 금지**.

---

## 3. 일관성 · 카메라 · 오디오 모델 라우팅

### 3.1 시각 일관성 4대 앵커 (`continuityAnchor`)

- **`turnaround-sheet`**: 정면·측면·후면·표정 3~5종 캐릭터 시트 잠금(`flow.ts character lock`).
- **`world-bible` / R2V(Ingredients)**: 인물·소품·배경 다중 참조 슬롯(Veo 3.1 Ingredients, Runway Gen-4, Seedance 2.0) + StoryDiffusion(Consistent Self-Attention)·IC-LoRA로 화풍·배치 고정.
- **`prev-last-frame`**: 직전 샷 마지막 프레임 → 다음 샷 시작 프레임 연결로 컷 경계 조명·포즈 튐 차단.
- **`first-last-frame` (FLF2V)**: 시작·끝 키프레임 고정 후 중간 보간(Wan2.2-FLF2V·LTX-2 FLF·Kling Tail Frame·Seedance). 연속 AI 샷 누락 시 `VD-PLAN-005` 경고.

### 3.2 카메라 궤적 · 3D-to-Video · 물리 제어

- **카메라 포즈**: CameraCtrl·MotionCtrl(Plücker 임베딩)으로 dolly/orbit/pan 정밀 제어.
- **3D 캐시 & 리다이렉션**: GEN3C(깊이 3D 포인트 클라우드 캐시)로 다각도 배경 붕괴 방지, TrajectoryCrafter로 단안 영상 카메라 재렌더.
- **3D-to-Video 패스**: Blender/Three.js에서 depth·normal·canny 패스를 저비용 렌더 → ControlNet/V2V 스타일링으로 기하 일관성 확보.
- **물리 제어**: 충돌·낙하·직물·유체는 PhysCtrl·PhysChoreo·Physika 계열 물리 시뮬레이션·힘/재질 조건화 적용.

### 3.3 네이티브 오디오 vs 비디오 전용 + 후시 Foley/DSP

| 구분 | 대표 모델 | 선택 기준 | 마감 주의 |
|---|---|---|---|
| **Native Audio** | Veo 3/3.1(Omni), LTX-2/2.5(14B V+5B A), Seedance 1.5 Pro/2.0, Kling 2.6/3.0+ | 현장 물리 SFX, 자연 앰비언스, 단일 샷 캐릭터 대사·립싱크 | 최종 합본 시 4-Bus·`-14 LUFS` 정규화(`mix`/`qc`) 필수 |
| **Video-Only + Post** | Wan 2.1/2.2(FLF2V), Runway Gen-4 + MMAudio(Foley) + WhisperX/stable-ts/MFA + `video.ts sync/sfx/mix` | 강의·해설·뮤비·지식 쇼츠(정확한 대본·한글 자막·BPM 비트컷·BGM 덕킹·일관 보이스) | Audio-First 선확정 → `plan derive-timing` 자동 산출 |

- **분기 기준**: 음성/음악이 시간축 주도 → `audio-first`, 시각 동선·네이티브 AV 대사 주도 → `storyboard-first`, 롱폼 혼합 → 씬 단위 Storyboard-First + 발화 구간 Audio-First 2-Pass.

---

## 4. 하이브리드 3-Plane 레이어 아키텍처

AI 단독 생성 취약 4대 요소(**한글/영문 텍스트·수치/차트·로고/UI·정밀 립싱크**)를 레이어 분리로 해결해요:

```text
[Plane 3: Foreground Alpha Matte]  <- 투명 전경 (--transparent / @remotion/video-matting / RVM / SAM2Matting)
[Plane 2: Deterministic Overlay]   <- 코드 결정론 렌더 (Remotion/HTML/SVG/Manim: 타이포·차트·자막·UI)
[Plane 1: Clean AI Plate]          <- AI 배경 플레이트 (텍스트·차트·로고 금지 -> VD-PLAN-004 fail 강제)
```

- **매팅 선택**: Remotion 통합은 `@remotion/video-matting`(`modnet`/`ben2-base`), 인물 실시간은 RVM, 비인물·복잡 오브젝트는 SAM2Matting, 마스코트 정지 표정은 `flow.ts generate --kind image --transparent`.
- **재현성**: AI 플레이트는 1회 생성, 다국어 자막·수치 갱신·A/B 훅은 Plane 2 props 교체만으로 픽셀 드리프트 없이 재렌더해요.

---

## 5. 3계층 VLM Critic & Surgical Re-render 루브릭

| 계층 | 실행 수단 | 탐지 대상 |
|---|---|---|
| **Tier 1: 정량 게이트 · 5축 스코어카드 · 상용 게이트** | `video.ts qc <out.mp4> --platform <p> --bible <slug>` + `video.ts qc compare <before> <after>` | 5축 `scorecard`(`technical`/`audio`/`visual`/`pacing`/`platformReadiness`) + `shot_continuity`(컷 경계 `YAVG`/`SATAVG` 튐)·`ai_slop_sheen`(과포화·하이라이트 클리핑) + `commercialGate`(`ready`: >=85점·A등급+·fail 0·blockers 0 + 5항목 육안 체크리스트) |
| **Tier 2: 시각 스트립** | `video.ts qc ... --strip-fps 1` (최대 36타일 상한, 추가 ffmpeg spawn 0) + `qc-start/mid/end.jpg` | 세이프존, 13종 금지, 컷 리듬, 한글 `keep-all`, 색온도 튐 |
| **Tier 3: VLM 5축 루브릭** | VBench-2.0 / VideoScore2 CoT 평가 + Shot IR 대조 | 의심 샷 집중 판정 (아래 5축) |

### VLM 5축 루브릭
1. **일관성**: 얼굴·의상·소품·배경 팔레트가 바이블/앵커와 유지되는가?
2. **모션**: 13종 금지 위반 없이 0.3초 훅·2~4.5초 Pattern Interrupt·물리 이징이 살아 있는가?
3. **구도/물리**: 해부학(손/얼굴)·중력·접지·카메라 궤적이 자연스럽고 세이프존 내부인가?
4. **가독성**: 한글 `keep-all`, 행당 글자수, 대비 `>= 4.5:1`, AI 텍스트/차트 깨짐 0건인가?
5. **A/V 싱크**: 비주얼 `0~1f` 선행, J/L-cut, BGM 덕킹·룸톤 연속성이 유지되는가?

### `surgicalTargets` 국소 교체 라우팅
- **`audio_loudness` / `audio_dynamics` / `av_sync_drift`** → 비디오 `-c:v copy` 유지, 오디오만 `mix`/트림 재실행.
- **텍스트·차트·세이프존 결함** → AI 플레이트 유지, Plane 2 코드 오버레이만 재렌더.
- **`black_frames` / `freeze_frames` / 해부학·물리 결함** → `surgicalTargets`의 `startSec~endSec` 샷만 시드·앵커·모션 패치 후 인접 경계와 마스터 재검증.

---

## 6. 실패 모드 → 구조적 차단 매트릭스

| # | 실패 모드 | 근본 원인 | 구조적 차단 도구 · 규칙 |
|---|---|---|---|
| **1** | A/V 드리프트 · 자막 밀림 | `durationSec` 수동 추측 | `VD-PLAN-001` + `sync` + `plan derive-timing --beat-snap --jcut` |
| **2** | 초반 3초 이탈 · 오프닝 정지 | 로고 인트로·첫 샷 과장 | `VD-PLAN-002` + `qc` `black_frames`/`freeze_frames`/`motion_pacing` |
| **3** | 정적 슬라이드쇼화 | 카드·불릿 습관, 진입 후 동결 | `VD-PLAN-003` + D1~D5 + 13종 금지 + `qc --strip-fps 1` |
| **4** | AI 한글·숫자·차트 깨짐 | 확산 모델에 기호 렌더 위임 | `VD-PLAN-004`(`fail`) + 3-Plane 분리 + `code-overlay` |
| **5** | 샷 전환 시 인물·화풍 표류 | 샷 간 조건 단절·컨텍스트 오염 | `VD-PLAN-005` + 4대 앵커 + 컨텍스트 슬라이싱 |
| **6** | SFX 폭주 또는 무음 공백 | 초당 2+ SFX / 룸톤 누락 | `VD-PLAN-006` + `mix --ambience room_tone` + `qc` `audio_dynamics` |
| **7** | 전체 재렌더 폭증 · 결함 반복 | 모놀리식 렌더·임시 샷 패치 | `plan pilot` + `surgicalTargets` + `flywheelNote`(2연속 실패 시 바이블 수리) |
| **8** | 시리즈 규격·프리셋 충돌 | 플랜과 잠긴 바이블 불일치 | `VD-PLAN-007`(`fail`) + `bible lock` + `qc --bible <slug>` |
| **9** | 단조로운 화면·카메라·리듬·과밀 자막 | 스케일/레이아웃 반복, `static` 정체·핑퐁, 메트로놈 컷, 긴 자막 | `VD-FLOW-001~004` + `motion curve` + `fx finish --ken-burns/--scrim-bottom` + `qc compare` |
| **10** | AI 슬롭 · 캐릭터 표정 붕괴 · 컷 간 색감 튐 | 버즈워드·클리셰·전환 남발·과장 표정·컷 간 색온도 불일치 | `VD-CHAR-001~003` + `VD-UNSLOP-001~003` + `qc` `shot_continuity`/`ai_slop_sheen`/`commercialGate`(>=85) |

---

## 7. 2027-01 파이프라인 고도화 근거 (Opus 5.6 · 3D Builds · Grok Imagine 1.5 참고 · Vision 자가비평)

- **Opus 5.6 코드-투-비디오 & 3D Builds(`cad-mesh`)**: `code-*` 스택은 `references/code-stacks/style-packs.md`의 5종 `STYLE.md` 팩(순수 시간 함수 `t = frame / fps`, 검증 팔레트·타이포·이징)을 프로젝트 루트에 고정하고, 3D Builds로 산출한 STL/3MF/STEP 메쉬는 `cad-mesh` 승인 경로로 `code-blender`에 임포트해 빈 씬 `bpy` 조형을 대체해요.
- **Grok Imagine Video 1.5 Aurora (선택 참고, 구독 불필요)**: 네이티브 AV·립싱크·최대 15초 FLF2V·14장 멀티레퍼런스 벤치마크를 참고하되, dotz 기본 경로는 **추가 구독 0원**(로컬 `depth` + `portrait-mlx`/JoyVASA + 기존 Flow FLF2V)을 유지하고 외부 유료 API는 기본 비활성 `external-motion` 어댑터 슬롯으로만 격리해요.
- **단일 카메라 무브 가드 & 씬 단위 Vision/비트 검수**:
  1. `flf2v.ts`(`auditSingleCameraMove`): 단일 I2V/FLF2V 프롬프트에 다중·충돌 카메라 무브(`pan`+`orbit`+`zoom` 등) 혼재 시 얼굴·손 붕괴 위험을 사전 경고해요.
  2. `video.ts critique contact-sheet`: 2~9장 키프레임(Blender 4각 턴테이블·Manim `-ql`·Remotion 스틸·2.5D 파일럿)을 `ffmpeg` `tile` 1장 PNG로 합쳐 `read_file` 1회로 겹침·클리핑을 조기 차단해요.
  3. `video.ts critique beat-check`(`vvv check` 기법): `sync-map.json` 비트/온셋과 영상 시각 변화(`scdet`)를 ±120ms 기준으로 대조해 `hitRatio`·`meanOffsetMs`·`missedBeats`를 정량 판정해요.
