# 영상 디렉팅 (video-direction)

- **범위**: 단발 AI 1컷은 `flow-studio` 직행; 새 프로젝트·시리즈·코드/하이브리드·QC는 `video-direction`.
- **역할**: LLM이 형식·캐릭터·스택·크래프트 디렉팅, `video.ts`가 `env`·`stacks`·`lookbook`·`bible`·`plan`·`motion`·`sync`·`sfx`·`mix`·`fx`·`qc` 실행.
- **오프라인 렌더 예외 (`browser-aside-only`)**: `code-remotion`·`code-threejs` 로컬 프레임 캡처만 headless Chromium 허용(웹 탐색·로그인·`Google Chrome.app` 금지).

CLI (`V`): `bun {repo}/features/video-direction/bin/video.ts <command> [options]`

## Step 0 — 바이블 · 환경 확인

```bash
$V bible list --json && $V env --json
```

- 일치 바이블 있으면 `bible brief`로 Step 3 직행. `env`의 `readyStacks` 우선, 미설치 스택은 설치 조건 병기.

## Step 1 — 디렉팅 · 스택 비교 · 시안 룩북

방향이 모호하거나 새 시리즈면 `$V stacks`로 **2~3개 압축 후보**(준비 상태·강점/한계·설치 조건)를 `결정:` 카드로 제시해 오너 선택 대기(임의 본편 렌더 금지).

```bash
$V stacks --format kinetic-infographic --platform shorts --max 3 --json
```

- **축**: 형식(5) × 캐릭터(5+없음) × 스택(9) × 세이프존. 화풍은 `references/code-stacks/INDEX.md` 참조.
- **AI/하이브리드**: 영문 시각 묘사 JSON으로 룩북 생성(`--decision-card`로 `env` 반영) 후 1~2장만 `--frame N` 렌더:
  ```bash
  $V lookbook create kids-v1 --topic "어린이 동요" --platform youtube --frames-file frames.json --decision-card --json
  $V lookbook render kids-v1 --frame 1 --json
  ```
- **코드·HTML 단독(`code-*`, `reelforge`)**: AI 시안 대신 `$V stacks` 비교·렌더 시간 확인(`code-preview` 스킵).

## Step 2 — 시리즈 바이블 저장·잠금

```bash
$V bible create kids-song --name "동요" --platform youtube --format character-story-mv \
  --character-mode hybrid-ai-code --stack hybrid-flow-remotion --flow-style anime_feature \
  --expression-range natural --motion-preset snappy_pop --audio-preset shorts_punchy --fx-preset anime_pop \
  --palette "warm cream, sky blue, coral" --subtitle-style variety_pop --lookbook-ref kids-v1 --json
$V bible lock kids-song --json
```

- `code-*`는 `--code-style`, 프리셋은 `--motion-preset`·`--audio-preset`·`--fx-preset`, 캐릭터는 `--expression-range`(기본 `natural`)·`--character-detail` 잠금. AI 캐릭터는 `flow.ts world/character` 잠금 후 `--flow-world`·`--flow-character` 연결.

## Step 3 — Audio-First · Pilot Gate · 필수 QC

워커 위임 시 압축 브리프와 이 `SKILL.md` 경로 전달:
```bash
$V bible brief kids-song --episode "2화 별빛 기차" --duration 90 --json
```

- **표준 순서**: `plan lint`(`VD-PLAN`/`VD-FLOW`/`VD-CHAR`/`VD-UNSLOP`) → `sync`+`plan derive-timing --jcut --lcut --emit-sfx-cues` → `plan pilot` → 렌더(`motion curve`·3-Tier) → `sfx`/`mix`(-14 LUFS) → `fx concat`/`finish` → `qc --strip-fps 1` & `qc compare`.
- **중복 질문 금지**: 잠긴 축은 하위 `flow.ts brief`·`reelforge`에서 재질문 금지.
- **라우팅**: `flow-studio`(`world`·`character`·`story`) · `reelforge`(`init`→`lint`→`images`→`run`→`strip-qc`) · `hybrid-flow-*`(무텍스트+`--transparent` → 3-Plane/3-Tier) · `code-*` 5종(`references/code-stacks/<stack>.md`, **3프레임 PNG `read_file` 검수** → `libx264`/`yuv420p`).

**완료 전 필수 QC (상용 게이트)**:
1. `$V qc <out.mp4> --platform <p> --bible <slug> --strip-fps 1 --json` → 5축 `scorecard`·`shot_continuity`·`ai_slop_sheen`·`commercialGate`(>=85 A등급+·fail 0) 실측.
2. `<stem>.qc/qc-contact-sheet.jpg`, `qc-start/mid/end.jpg`를 `read_file`로 `visualChecklist`(캐릭터·on-model 표정·해부학·림라이트/그림자·한글 `keep-all`/세이프존) 검수.
3. 수정 후 `$V qc compare <before> <after> --json`으로 `commercialGate` 개선·회귀 0건 확인. `fail`은 `surgicalTargets` 국소 교체(2연속 실패 시 바이블 수리).

## CLI 요약

- `catalog` · `env` · `stacks [--format] [--character-mode] [--platform] [--max N] [--include-setup]`
- `plan lint <plan.json> [--bible] [--sync]` · `plan derive-timing <plan.json> --sync <sync.json> [--out] [--fps 30] [--beat-snap] [--jcut] [--lcut] [--emit-sfx-cues]` · `plan pilot <plan.json> [--shot]`
- `motion curve <spring|anticipation|overshoot|breathe|stagger> [--fps] [--duration] [--out] [...]`
- `lookbook create|get|render <slug> [--frames-file|--frames-json] [--decision-card] [--frame N] [--dry-run] [--force]`
- `bible create|update|get|list|brief|lock|delete <slug> [--expression-range] [--character-detail] [...]`
- `sync <media> [--fps] [--out] [--subtitles]` · `sfx list|synth <preset> --out <wav>` · `mix --out <wav|m4a> [--voice] [--bgm] [--cues] [--ambience] [--lufs -14]`
- `fx presets` · `fx finish <in.mp4> --out <out.mp4> [--preset] [--ken-burns] [--punch-at] [--scrim-bottom] [--letterbox] [--crf 18]`
- `fx concat <c1> <c2> [...] --out <out.mp4> [--transition|--transitions] [--plan] [--jcut] [--lcut] [--emit-sfx-cues]`
- `qc <video.mp4> [--platform] [--bible] [--strip-fps N] [--silent-ok]` · `qc compare <before> <after> [--platform] [--bible]`

## 온디맨드 레퍼런스

- `references/architecture-and-methods.md` — 5대 패러다임·8단계, `VD-PLAN`/`VD-FLOW`/`VD-CHAR`/`VD-UNSLOP`, D1~D5·13종 금지, 3-Plane·상용 게이트
- `references/craft-motion-audio-fx.md` — 모션 5종·물리 커브, 싱크, SFX 20종·4레이어 믹스, 전환 20종·피니싱 6종
- `references/formats-and-characters.md` — 형식 5종, 캐릭터 5종+없음, 3-Tier, On-Model 표정 7종, 세이프존·자막
- `references/code-stacks/INDEX.md` — 코드 5종·24행 매핑 (`python`·`motion-canvas`·`remotion`·`threejs`·`blender`)
- `references/pipelines.md` — `stacks` 매트릭스, 레시피 4종, `qc` 5축·`shot_continuity`·`commercialGate`·`qc compare`
