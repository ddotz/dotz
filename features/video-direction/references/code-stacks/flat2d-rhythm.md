# Flat 2D Graphic Motion Engine (`flat2d-rhythm`)

보편적 플랫 2D 그래픽 모션 엔진 — **설명(explainer) · 브리핑 · 스토리텔링(story) · 쇼츠 · 음악 MV(music)**를 **주제별 리서치 → 맞춤형 `design-system.json` → 스타일 락 → 합성 → 자동 검증/자가수정** 루프로 제작해요. 고정 테마 프리셋을 재사용하지 않고, 매 요청마다 주제·시청자·플랫폼에 맞는 실제 디자인/애니메이션 레퍼런스를 리서치해 팔레트·타이포·화풍·캐릭터 DNA를 새로 설계해요.

> **렌더 예외 (`browser-aside-only`)**: Remotion 로컬 캡처(`remotion still`/`render`)는 headless Chromium 예외를 허용해요(`Google Chrome.app`·웹 탐색 금지).

## 1. 영상 생성 하네스 5단계 (`design-system` → `init --brief` → `sprite-bind` → `harnessGate`)

```bash
V="bun {repo}/features/video-direction/bin/video.ts"

$V flat2d brief --topic "커피 추출 원리 3가지" --design-system ./my-video/design-system.json --out ./my-video/brief.json --json
$V flat2d init ./my-video --brief ./my-video/brief.json --design-system ./my-video/design-system.json
$V sprite plan talk --style doodle --brief ./my-video/brief.json --json
$V sprite normalize raw-talk.jpg --cols 3 --rows 2 --size 512x512 --action talk --play-mode vocal --anchor-mode foot-band --chroma-bg auto --out ./sprite-pack
$V sprite add ./sprite-pack/manifest.json raw-idle.webp --action idle --cols 2 --rows 2 --chroma-bg auto --scale-match median-height
$V flat2d sprite-bind ./my-video ./sprite-pack/manifest.json
$V flat2d asset plan ./my-video --json
$V flat2d asset add ./my-video raw-bg.jpg --kind bg --id s1-cafe --scene s1 --chroma-bg none --max-dim 1920
$V flat2d asset add ./my-video raw-prop.png --kind prop --id s2-drip --scene s2 --chroma-bg auto --max-dim 1024 --placement right --entrance pop --motion float --behind-character false
$V flat2d lint ./my-video --json
$V flat2d qa ./my-video --json
```

1. **주제별 레퍼런스 리서치 & 맞춤형 `design-system.json`**: `flat2d brief`를 `--design-system` 없이 부르면 고정 프리셋 대신 중립 스타터(`customNeeded: true`)와 `artDirectionResearchGuide`를 반환해요. 실제 스튜디오·매거진·필름 레퍼런스 2~3건을 조사해 `name`·`referenceNotes`·`palette`·`typography`·`craft`·`worldStyleLock`·`characterDirection`·`antiSlopNegatives`를 채워 `design-system.json`으로 저장해요.
2. **원스톱 초기화 (`flat2d init --brief`)**: `flat2d asset plan`보다 **반드시 먼저** 실행해요. `brief.json`·`design-system.json`을 프로젝트에 복사하고 `src/engine/tokens.ts`에 색·폰트·선·모티프·`worldStyleLock`을 베이크해요(`storyboard.json`에는 원시 hex를 넣지 않음).
3. **에셋·스프라이트 제작 & 사후 연결(`sprite-bind`)**: Flow 출력(`.jpg`/`.jpeg`/`.webp`/`.png`)은 수동 변환 없이 자동 디코드되며, `applyChromaKnockout`이 경계 스필(despill)·미세 알파(`a < 18`)·닫힌 구멍 배경색을 인플레이스 스칼라 연산으로 정리해요. 이미 초기화된 프로젝트의 씬·배경·소품을 보존하면서 스프라이트만 교체할 때는 `flat2d sprite-bind <projectDir> <manifest.json>`을 써요.
4. **린트 + QA `harnessGate` 루프**: `flat2d lint` 통과 후 `flat2d qa`의 `harnessGate.status`가 `pass`가 될 때까지 `polishHints`와 7항목 컨택트 시트 검수를 반영해요.
5. **렌더·마감**: Remotion H.264/`yuv420p` 렌더 후 `video.ts qc --strip-fps 1`로 최종 상용 게이트를 확인해요.

### 입력 유형별 자동 보정

| `inputKind` | 판별 조건 | 자동 보정 전략 |
|---|---|---|
| `vague-one-liner` | 짧은 한 줄 요청 | 질문 없이 상용 기본 3막·샷/전환 변화·자연스러운 도메인 카피로 설계 |
| `script-heavy` | 긴 원고(>=160자 또는 >=4문장) | 가중치 스코어링으로 모드 오분류 방지, PPT 불릿 대신 `split-compare`/`step-sequence`로 증류 |
| `audio-led` | 존재하는 `--audio <path>` 지정 | `music-stage` + `kick-snare`/`onset-step` 리듬 씬 구성 |
| `character-led` | `--character <desc>` 지정 | `full` → `silhouette-cut` → `closeup` 샷 스케일 변화 및 스토리 구도 중심 |

## 2. 맞춤형 디자인 시스템 (`Flat2dDesignSystem`) 스키마

| 필드 | 설명 |
|---|---|
| `name` | 자유 이름 (예: `"kyoto-kissaten-print"`, `"tokyo-late-night-vinyl"`) |
| `referenceNotes` | 리서치한 실제 스튜디오·매거진·작품·색감 레퍼런스 근거 배열 |
| `palette` | `{ bg, surface, surfaceAlt, ink, inkMuted, accent, accentAlt, highlight, hairline }` (+ 선택 `scenePalettes`) |
| `typography` | `{ displayFont, bodyFont, displayWeight, displayTracking, uppercaseDisplay? }` |
| `craft` | `{ strokeWidthPx, shadowOffsetPx, cornerRadiusPx, paperGrainOpacity, stageMotif }` (`none`·`halftone-dots`·`fine-grid`·`diagonal-grain`·`warm-vignette`·`ruled-editorial`) |
| `worldStyleLock` | 배경·소품·근경·캐릭터 공통 화풍 DNA |
| `characterDirection` | 캐릭터 비율·헤어·의상·실루엣·표정 디렉션 |
| `antiSlopNegatives` | 클립아트·코퍼레이트 멤피스·대두 마스코트 회피 가드 배열 |

- **고정 프리셋 배제**: `riso-editorial` 등 5종 시드는 내부 폴백/레퍼런스 예시로만 남아 있으며, 런타임 레이어(`L1~L5`)는 오직 `design-system` 데이터 토큰만 읽어요.
- **추가 액션 일관성**: `sprite add`용 Flow 생성 시 기존 0번(첫) 패널 불투명 배경 크롭본을 `--ingredient <panel0-opaque.png>`로 첨부해요.

## 3. 5-Layer 구조 · 성능 · 좌표 규율

| 레이어 | 파일 | 역할 |
|---|---|---|
| L1 | `L1StageParallax.tsx` | `inset: -10%` 오버스캔 · Flow `bgLayers` 2D 패럴랙스 · `flipPalette` 시 악센트 컬러 워시(`opacity: 0.14`, `multiply`) · 7종 무대 |
| L2 | `L2MidgroundType.tsx` | `hasBgLayers` 상단 소프트 스크림 · `music-stage` 동적 `cloneStack` 스케일(비절단)·미니 리듬 바 · 에디토리얼 2단 카드 `split-compare` |
| L3 | `L3Character.tsx` | 통일된 `host-right` + 좌우 4% 클램핑(잘림 0px) · 세로 `medium`/`closeup` 하단 자연 크롭 · `bottomShiftRatio` · 접지 고정(`50% 100%`) |
| L4 | `L4VirtualCamera.tsx` | 회전/휩 연동 오버스캔 · `speed-bars` 외곽(`top: 38~78%`, `left/right <= 5%`) · `L4ForegroundParallax` |
| L5 | `L5TactileOverlay.tsx` | `PAPER_GRAIN_OPACITY`·`STAGE_MOTIF` 데이터 기반 그레인/하프톤/비네트/사선/레지스트레이션 마크 · 7종 `transitionIn` |

- **`rhythm.ts` 캐시 성능**: `resolveSpriteActionFrame`은 `(scene, sync, clip)` 기반 `WeakMap`으로 히트 타임라인을 1회 계산하고, 투포인터 다운비트 매칭(`O(H+D)`)과 이진 탐색(`O(log H)`)으로 프레임당 할당·탐색 병목을 제거해요.
- **가로 `music-stage` 안전 구역**: 헤드라인을 상단 5~22% 구역에 고정하고 좌우 이퀄라이저를 외곽 하단에 배치해 `closeup`(0.9x)에서도 충돌 0px를 유지해요.
- **옵션**: `prop` 하드 그림자는 `hardShadow: true`일 때만 `filter: drop-shadow(...)`를 켜서 기본 Chromium 프레임 렌더 속도를 지켜요.

## 4. 린트 · `harnessGate` · 7항목 시각 QA

- **error**: `F2D-BAN-3D`, `F2D-BAN-NONDET`, `F2D-BAN-HEX`, `F2D-BAN-RMS`, `F2D-BAN-PPT`, `F2D-REQ-ANCHOR`(`50% 100%`), `F2D-REQ-5LAYER`.
- **warn**: `F2D-WARN-PLACEHOLDER-SVG`(기본 SVG 활성), `F2D-WARN-PPT-SLIDE`(`bullets` >=4개/>110자), `F2D-WARN-TOOL-JARGON`(시청자 카피 내부 식별자 유출), `F2D-WARN-LOW-CONTRAST`(WCAG 대비 `< 4.5`), `F2D-WARN-GENERIC-DESIGN`(스타터 방치·`worldStyleLock`/`characterDirection` 누락·클립아트/크로마그린 UI 오용).
- **`harnessGate`** (`qa-report.json`):
  - `fail-lint`: 린트 에러 또는 캡처 실패 존재 (`blockers` 출력).
  - `needs-polish`: `distinctLayouts < 2`, `distinctShotScales < 2`, 에셋 0건(스프라이트·배경·소품 모두 없음), PPT 벽·내부 용어 경고 존재 시 구체적 `polishHints` 출력.
  - `pass`: 블로커·폴리시 힌트 0건 → 최종 컨택트 시트 검수 및 렌더 진행.
- **7항목 스코어카드 & 실패 복구**: `no_3d_no_ppt` · `silhouette_readability` · `ground_anchor` · `palette_discipline` · `beat_and_step_feel` · `shot_and_transition_variety` · `asset_integration`을 `read_file`로 점검하고, 실패 항목만 국소 수정(`headline` 축약·`characterShot`/`placement` 조정·`brief.json` 스타일 락 재생성·레이아웃 전환) 후 2차 `flat2d qa`로 재검수해요.
