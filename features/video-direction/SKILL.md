# 영상 디렉팅 (video-direction)

- **범위**: 단발 AI 이미지는 `flow-studio` 직행; 새 시리즈·2.5D 합성·코드/하이브리드·QC는 `video-direction`.
- **3축 파이프라인 (추가 구독 0원)**:
  1. **Axis 1**: Flow→`depth estimate`→`compose render --renderer depth-parallax`·`export-remotion`.
  2. **Axis 2**: `portrait animate`(FasterLivePortrait-MLX+JoyVASA).
  3. **Axis 3**: `flf2v plan|render|verify|assemble`.
- **Blender (`VD-BLENDER-001` warn)**: 승인 에셋 권장, 절차적 3D도 `warn` 허용(3프레임·4각도).
- **렌더 예외 (`browser-aside-only`)**: `compose` 무브라우저. `code-remotion`·`code-threejs` 로컬 캡처만 headless Chromium 허용(`Google Chrome.app` 금지).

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

- **순서**: `plan lint` → `sync`+`plan derive-timing --jcut --lcut --emit-sfx-cues` → `plan pilot` → 3축/`code-*`(`style-packs.md`+`critique contact-sheet`) → `sfx`/`mix`(-14 LUFS) → `fx concat`/`finish` → `critique beat-check`+`qc --strip-fps 1` & `qc compare`.
- **Flat 2D 하네스(`flat2d`)**: ① 주제별 리서치→맞춤형 `design-system.json`(고정 프리셋 금지) ② `flat2d brief --design-system`→`init --brief` ③ `sprite`(JPG/WebP·despill)+`sprite-bind`/`asset plan|add` ④ `lint`(대비>=4.5)+`qa` ⑤ 렌더·`qc`.
- **라우팅**: `hybrid-flow-remotion`(1순위: Flow 에셋→`depth`+`compose`/`portrait`/`flf2v`) · `flow-studio`(히어로/B-roll) · `reelforge` · `code-*` 5종(`references/code-stacks/<stack>.md`+`style-packs.md`, `libx264`/`yuv420p`). 잠긴 축 재질문 금지.

**완료 전 필수 QC (상용 게이트)**:
1. `$V qc <out.mp4> --platform <p> --bible <slug> --strip-fps 1 --json` → 5축 `scorecard`·`shot_continuity`·`ai_slop_sheen`·`commercialGate`(>=85 A+·fail 0).
2. `<stem>.qc/qc-contact-sheet.jpg`, `qc-start/mid/end.jpg`를 `read_file`로 `visualChecklist` 검수.
3. 수정 후 `$V qc compare <before> <after> --json` 확인. `fail`은 `surgicalTargets` 국소 교체(2연속 실패 시 바이블 수리).

## CLI 요약

- `catalog` · `env` · `engines status|setup <depth|portrait-mlx|rhythm-audio>` · `stacks [--format] [--platform] [--max N]`
- `plan lint|derive-timing|pilot <plan.json>` · `motion curve <kind>` · `depth probe|estimate`
- `compose init|lint|render|export-remotion <scene.json> [--renderer auto|depth-parallax|svg] [--pilot]`
- `flat2d brief|init|sprite-bind|lint|qa` · `flat2d asset plan|add <dir>` (`--design-system`·`--brief` 상속)
- `sprite plan|normalize|add` (다중 액션·크로마 제거·`foot-band` 정렬) · `mc init <dir> [--preset] [--platform]`
- `portrait backends|animate` · `flf2v plan|render|verify|assemble` · `critique contact-sheet|beat-check`
- `lookbook create|get|render <slug>` · `bible create|update|get|list|brief|lock|delete <slug>`
- `sync <media> [--spectral] [--rhythm] [--subtitles]` · `sfx list|synth` · `mix --out <p>` · `fx presets|finish|concat`
- `qc <video.mp4> [--strip-fps N]` · `qc compare <before> <after>`

## 온디맨드 레퍼런스

- `references/architecture-and-methods.md` — 5대 패러다임·8단계, 린트, D1~D5·13종 금지, 3-Plane·상용 게이트·2027 모델 라우팅
- `references/craft-motion-audio-fx.md` — 모션 5종·커브, 싱크, SFX 20종·4레이어 믹스, 전환 20종·피니싱 6종
- `references/formats-and-characters.md` — 형식 5종, 캐릭터 5종+없음, 3-Tier, On-Model 표정 7종, 세이프존·자막
- `references/code-stacks/INDEX.md` · `references/code-stacks/style-packs.md` — 코드 5종 매핑 + `STYLE.md` 스타일 팩 5종
- `references/pipelines.md` — `stacks` 매트릭스, 3축 파이프라인·2.5D 레시피, `qc` 5축·`commercialGate`·`qc compare`
