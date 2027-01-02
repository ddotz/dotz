# 영상 디렉팅 (video-direction)

- **범위**: 단발 AI 클립 1컷은 `flow-studio` 직행; 새 프로젝트·시리즈·코드/하이브리드·QC는 `video-direction`.
- **역할**: LLM이 형식·캐릭터·스택·크래프트를 디렉팅하고, `video.ts`가 `env`·`lookbook`·`bible`·`plan`·`sync`·`sfx`·`mix`·`fx`·`qc` 실행.
- **오프라인 렌더 예외 (`browser-aside-only`)**: `code-remotion`·`code-threejs` 로컬 오프라인 프레임 캡처만 headless Chromium 허용(웹 탐색·로그인·스크래핑·`Google Chrome.app` 금지).

CLI (`V`): `bun {repo}/features/video-direction/bin/video.ts <command> [options]`

## Step 0 — 바이블 · 환경 확인

```bash
$V bible list --json && $V env --json
```

- 일치 바이블 있으면 `bible brief`로 Step 3 직행. `env`의 `readyStacks` 우선, 미설치 스택은 설치 조건 병기.

## Step 1 — 디렉팅 · 후보 제안 · 시안 룩북

방향이 모호하거나 새 시리즈면 레퍼런스 확인 후 **2~3개 후보**를 `결정:` 카드로 제시해 오너 선택 대기(임의 본편 렌더 금지).

- **축**: 형식(5) × 캐릭터(5+없음) × 스택(9) × 세이프존. 화풍은 `references/code-stacks/INDEX.md` 참조.
- **AI/하이브리드(`flow-studio`, `hybrid-flow-*`)**: 영문 시각 묘사 JSON으로 룩북 생성 후 1~2장만 `--frame N` 렌더:
  ```bash
  $V lookbook create kids-song-v1 --topic "어린이 동요 뮤비" --platform youtube --frames-file frames.json --json
  $V lookbook render kids-song-v1 --frame 1 --json
  ```
- **코드·HTML 단독(`code-*`, `reelforge`)**: AI 시안 대신 스타일·렌더 시간·`env` 비교(`code-preview` 스킵).

## Step 2 — 시리즈 바이블 저장·잠금

```bash
$V bible create kids-song --name "동요 시리즈" --platform youtube --format character-story-mv \
  --character-mode hybrid-ai-code --stack hybrid-flow-remotion --flow-style anime_feature \
  --motion-preset snappy_pop --audio-preset shorts_punchy --fx-preset anime_pop \
  --palette "warm cream, sky blue, coral" --subtitle-style variety_pop --lookbook-ref kids-song-v1 --json
$V bible lock kids-song --json
```

- `code-*`는 `--code-style`, 품질 프리셋은 `--motion-preset`·`--audio-preset`·`--fx-preset` 잠금. AI 캐릭터는 `flow.ts world/character` 잠금 후 `--flow-world`·`--flow-character` 연결.

## Step 3 — Audio-First · Pilot Gate · 필수 QC

워커 위임 시 압축 브리프와 이 `SKILL.md` 경로 전달:
```bash
$V bible brief kids-song --episode "2화 별빛 기차" --duration 90 --json
```

- **표준 순서**: `plan lint` → `sync`+`plan derive-timing`(수동 duration 금지) → `plan pilot`(1샷 선검증) → 본편 렌더 → `sfx`/`mix`(-14 LUFS) → `fx finish`/`concat` → `qc --strip-fps 1`.
- **중복 질문 금지**: 잠긴 축은 하위 `flow.ts brief`·`reelforge`에서 재질문 금지.
- **라우팅**:
  - `flow-studio`: `{repo}/features/flow-studio/SKILL.md` (`world`·`character`·`story`)
  - `reelforge`: `{repo}/features/reelforge/SKILL.md` (`init`→`lint`→`images`→`run`→`strip-qc`)
  - `hybrid-flow-*`: Flow 에셋(화면 텍스트 금지, 마스코트 `--transparent`) → Remotion/ReelForge 3-Plane 합성
  - `code-*` 5종: `references/code-stacks/<stack>.md` 구현 후 **풀 렌더 전 시작·중간·끝 3프레임 PNG `read_file` 검수** → 인코딩(`libx264`, `yuv420p`)

**완료 전 필수 QC**:
1. `$V qc <out.mp4> --platform <p> --bible <slug> --strip-fps 1 --json`
2. `<stem>.qc/qc-contact-sheet.jpg`, `qc-start/mid/end.jpg`를 `read_file`로 세이프존·한글 `keep-all`·13종 금지·화풍 확인.
3. `fail`은 `surgicalTargets`·`fixHints`로 실패 구간만 국소 교체(2연속 실패 시 바이블·레퍼런스 수정) 후 통과본만 전달.

## CLI 플래그 요약

- `catalog --json` · `env --json`
- `plan lint <plan.json> [--bible <slug>] [--sync <sync.json>] [--json]` · `plan derive-timing <plan.json> --sync <sync.json> [--out <p>] [--fps 30] [--beat-snap] [--jcut 0.25] [--json]` · `plan pilot <plan.json> [--shot <id>] [--json]`
- `lookbook create <slug> --topic --platform (--frames-file <json|->|--frames-json) [--duration N] [--decision-card] [--overwrite]` · `get` · `render [--frame N] [--dry-run] [--force]`
- `bible create|update <slug> [--code-style] [--flow-world] [--flow-character] [--flow-style] [--motion-preset] [--audio-preset] [--fx-preset] [--palette] [--subtitle-style] [--notes] [--overwrite|--force]` · `get|list|brief` · `lock [--unlock]` · `delete [--force]`
- `sync <media> [--fps 30] [--out sync-map.json] [--subtitles <srt|vtt|json>] [--min-gap 0.18] [--json]`
- `sfx list [--json]` · `sfx synth <preset> --out <wav> [--duration N] [--pitch N] [--intensity 0..1] [--pan -1..1] [--seed N] [--json]`
- `mix --out <wav|m4a> [--voice] [--bgm] [--cues <json|->] [--ambience <p|room_tone>] [--duration N] [--fps 30] [--bgm-db -12] [--duck-db -20] [--voice-offset N] [--bgm-offset N] [--lufs -14] [--tp -1.5] [--json]`
- `fx presets [--json]` · `fx finish <in.mp4> --out <out.mp4> [--preset] [--grain|--vignette|--bloom|--chromatic 0..1] [--shake-at <t1,t2>] [--fade-in|--fade-out N] [--lut <cube>] [--crf 18] [--json]` · `fx concat <c1> <c2> [...] --out <out.mp4> [--transition] [--transition-dur 0.35] [--audio-fade 0.25] [--jcut N] [--crf 18] [--json]`
- `qc <video.mp4> [--platform] [--bible] [--out-dir] [--strip-fps N] [--silent-ok] [--no-strip]`

## 온디맨드 레퍼런스

- `references/architecture-and-methods.md` — 5대 패러다임·8단계 파이프라인, D1~D5·13종 금지·HyperFrames, 모델 라우팅·3-Plane·VLM Critic
- `references/craft-motion-audio-fx.md` — 모션 5종, Audio-First 싱크 스키마, SFX 13종·4레이어 믹스, 전환·피니싱 6종
- `references/formats-and-characters.md` — 형식 5종, 캐릭터 5종+없음, 세이프존, 한글 자막
- `references/code-stacks/INDEX.md` — 코드 5종·24행 매핑 (`python`·`motion-canvas`·`remotion`·`threejs`·`blender`)
- `references/pipelines.md` — 형식×캐릭터→스택 매핑, 레시피 4종, `qc` 판정·국소 수정
