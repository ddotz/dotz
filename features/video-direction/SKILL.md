# 영상 디렉팅 (video-direction)

- **범위**: 단발 AI 이미지는 `flow-studio` 직행; 새 시리즈·2.5D 합성·코드/하이브리드·QC는 `video-direction`.
- **3축 파이프라인 (추가 구독 0원)**:
  1. **Axis 1 (깊이맵 + 2.5D/WebGL2)**: Flow 에셋 → `depth estimate`(Depth Anything V2/layered) → `compose render --renderer depth-parallax`(무브라우저 깊이 릴리프) · `compose export-remotion`(WebGL2 GLSL).
  2. **Axis 2 (로컬 표정·립싱크)**: `portrait animate`(로컬 FasterLivePortrait-MLX + JoyVASA, `engines setup portrait-mlx`).
  3. **Axis 3 (Flow FLF2V 컷 잠금)**: `flf2v plan|render|verify|assemble`(시작·끝 키프레임 체인·단일 카메라 무브 가드·연속성 검증).
- **Blender 완화 (`VD-BLENDER-001` warn)**: 승인 에셋(GLB/CAD/2.5D 투영/Poly Haven/GeoNodes)을 권장하되 절차적 3D도 차단 없이 `warn` 허용(50% 3프레임·4각도 컨택트 시트 검수 필수).
- **렌더 예외 (`browser-aside-only`)**: `compose` 2.5D는 무브라우저. `code-remotion`·`code-threejs` 로컬 캡처만 headless Chromium 예외 허용(`Google Chrome.app`·웹 탐색 금지).

CLI (`V`): `bun {repo}/features/video-direction/bin/video.ts <command> [options]`

## Step 0 — 바이블 · 환경 확인

```bash
$V bible list --json && $V env --json
```

일치 바이블 있으면 `bible brief`로 Step 3 직행. `env`의 `readyStacks` 우선, 미설치 스택은 설치 조건 병기.

## Step 1 — 디렉팅 · 스택 비교 · 시안 룩북

방향이 모호하거나 새 시리즈면 `$V stacks`로 **2~3개 압축 후보**를 `결정:` 카드로 제시해 오너 선택 대기(임의 본편 렌더 금지).

```bash
$V stacks --format character-story-mv --platform shorts --max 3 --json
```

- **축**: 형식(5) × 캐릭터(5+없음) × 스택(9) × 세이프존 (`references/code-stacks/INDEX.md`).
- **AI/하이브리드**: 영문 묘사 JSON으로 룩북(`--decision-card`) 후 1~2장만 `--frame N` 렌더:
  ```bash
  $V lookbook create kids-v1 --topic "어린이 동요" --platform youtube --frames-file frames.json --decision-card --json
  $V lookbook render kids-v1 --frame 1 --json
  ```
- **코드·HTML 단독(`code-*`, `reelforge`)**: `$V stacks` 비교·렌더 시간 확인(`code-preview` 스킵).

## Step 2 — 시리즈 바이블 저장·잠금

```bash
$V bible create kids-song --name "동요" --platform youtube --format character-story-mv \
  --character-mode hybrid-ai-code --stack hybrid-flow-remotion --flow-style anime_feature \
  --expression-range natural --motion-preset snappy_pop --audio-preset shorts_punchy --fx-preset anime_pop \
  --palette "warm cream, sky blue, coral" --subtitle-style variety_pop --lookbook-ref kids-v1 --json
$V bible lock kids-song --json
```

`code-*`는 `--code-style`, 캐릭터는 `--expression-range`(기본 `natural`)·`--character-detail` 잠금. AI 캐릭터는 `flow.ts world/character` 잠금 후 `--flow-world`·`--flow-character` 연결.

## Step 3 — Audio-First · Pilot Gate · 2.5D 합성 · 필수 QC

워커 위임: `$V bible brief kids-song --episode "2화" --duration 90 --json` + 이 `SKILL.md` 경로 전달.

- **순서**: `plan lint`(`VD-PLAN`/`VD-FLOW`/`VD-CHAR`/`VD-UNSLOP`/`VD-BLENDER-001 warn`) → `sync`+`plan derive-timing --jcut --lcut --emit-sfx-cues` → `plan pilot` → 3축(`depth`+`compose`/`portrait`/`flf2v`) 또는 `code-*`(`style-packs.md`+`critique contact-sheet`) → `sfx`/`mix`(-14 LUFS) → `fx concat`/`finish` → `critique beat-check` + `qc --strip-fps 1` & `qc compare`.
- **라우팅**: `hybrid-flow-remotion`(1순위: Flow 에셋 → `$V depth`+`compose`/`portrait`/`flf2v`) · `flow-studio`(히어로/B-roll) · `reelforge`(`init`→`lint`→`images`→`run`→`strip-qc`) · `code-*` 5종(`references/code-stacks/<stack>.md`+`style-packs.md`, `$V critique contact-sheet` `read_file` 검수 → `libx264`/`yuv420p`). 잠긴 축 재질문 금지.

**완료 전 필수 QC (상용 게이트)**:
1. `$V qc <out.mp4> --platform <p> --bible <slug> --strip-fps 1 --json` → 5축 `scorecard`·`shot_continuity`·`ai_slop_sheen`·`commercialGate`(>=85 A등급+·fail 0).
2. `<stem>.qc/qc-contact-sheet.jpg`, `qc-start/mid/end.jpg`를 `read_file`로 `visualChecklist` 검수.
3. 수정 후 `$V qc compare <before> <after> --json` 개선·회귀 0건 확인. `fail`은 `surgicalTargets` 국소 교체(2연속 실패 시 바이블 수리).

## CLI 요약

- `catalog` · `env` · `engines status|setup <depth|portrait-mlx>` · `stacks [--format] [--platform] [--max N]`
- `plan lint|derive-timing|pilot <plan.json>` · `motion curve <kind>` · `depth probe|estimate`
- `compose init|lint|render|export-remotion <scene.json> [--renderer auto|depth-parallax|svg] [--pilot]`
- `mc init <dir> [--preset comic-music|editorial-promo] [--platform youtube|reels|shorts]` (Aside 무인 하이브리드 2D)
- `portrait backends|animate` · `flf2v plan|render|verify|assemble` · `critique contact-sheet|beat-check`
- `lookbook create|get|render <slug>` · `bible create|update|get|list|brief|lock|delete <slug>`
- `sync <media> [--spectral] [--subtitles]` · `sfx list|synth` · `mix --out <wav|m4a>` · `fx presets|finish|concat`
- `qc <video.mp4> [--strip-fps N]` · `qc compare <before> <after>`

## 온디맨드 레퍼런스

- `references/architecture-and-methods.md` — 5대 패러다임·8단계, 린트, D1~D5·13종 금지, 3-Plane·상용 게이트·2027 모델 라우팅
- `references/craft-motion-audio-fx.md` — 모션 5종·커브, 싱크, SFX 20종·4레이어 믹스, 전환 20종·피니싱 6종
- `references/formats-and-characters.md` — 형식 5종, 캐릭터 5종+없음, 3-Tier, On-Model 표정 7종, 세이프존·자막
- `references/code-stacks/INDEX.md` · `references/code-stacks/style-packs.md` — 코드 5종 매핑 + `STYLE.md` 스타일 팩 5종
- `references/pipelines.md` — `stacks` 매트릭스, 3축 파이프라인·2.5D 레시피, `qc` 5축·`commercialGate`·`qc compare`
