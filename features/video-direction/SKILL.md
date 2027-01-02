# 영상 디렉팅 (video-direction)

- **범위**: 단발 AI 클립 1컷·이미지 애니메이션은 `flow-studio` 직행; 새 프로젝트·시리즈·코드/하이브리드·QC는 `video-direction`.
- **역할**: LLM이 형식·캐릭터·스택·크래프트를 디렉팅하고, `video.ts`가 `env`·`lookbook`·`bible`·`sync`·`sfx`·`mix`·`fx`·`qc` 실행.
- **오프라인 렌더 예외 (`browser-aside-only`)**: `code-remotion`·`code-threejs` 로컬 오프라인 프레임 캡처만 headless Chrome/Chromium 허용(웹 탐색·로그인·스크래핑·`Google Chrome.app` 금지 유지).

CLI (`V`): `bun {repo}/features/video-direction/bin/video.ts <command> [options]`

## Step 0 — 기존 바이블 · 환경 확인

```bash
$V bible list --json && $V env --json
```

- 일치 바이블이 있으면 `bible brief`로 바로 Step 3 진입. `env`의 `readyStacks` 우선, 미설치 스택은 설치 조건 함께 안내.

## Step 1 — 디렉팅 · 후보 제안 · 선택 시안 룩북

방향이 모호하거나 새 시리즈면 레퍼런스 확인 후 **2~3개 후보**를 `결정:` 카드로 제시하고 오너 선택 대기(임의 본편 렌더 금지). 구체 지정 시 바로 Step 2~3.

- **축**: 형식(5종) × 캐릭터(5종+없음) × 스택(9종·세부 스타일) × 세이프존. 화풍은 `references/code-stacks/INDEX.md` 매핑표로 판단.
- **AI/하이브리드(`flow-studio`, `hybrid-flow-*`)**: 순수 영문 시각 묘사 JSON으로 룩북 생성 후 1~2장만 `--frame N` 렌더:
  ```bash
  $V lookbook create kids-song-v1 --topic "어린이 동요 뮤비" --platform youtube --frames-file frames.json --json
  $V lookbook render kids-song-v1 --frame 1 --json
  ```
- **코드·HTML 단독(`code-*`, `reelforge`)**: AI 시안 대신 스타일·렌더 시간·`env`로 비교(`code-preview` 스킵).

## Step 2 — 시리즈 바이블 저장·잠금

```bash
$V bible create kids-song --name "동요 시리즈" --platform youtube --format character-story-mv \
  --character-mode hybrid-ai-code --stack hybrid-flow-remotion --flow-style anime_feature \
  --motion-preset bouncy --audio-preset energetic_shorts --fx-preset anime_pop \
  --palette "warm cream, sky blue, coral" --subtitle-style variety_pop --lookbook-ref kids-song-v1 --json
$V bible lock kids-song --json
```

- `code-*`는 `--code-style`, 품질 프리셋은 `--motion-preset`·`--audio-preset`·`--fx-preset` 함께 잠금. AI 캐릭터 고정은 `flow.ts world/character` 시트 잠금 후 `--flow-world`·`--flow-character` 연결.

## Step 3 — Audio-First 실행 · 필수 실측·육안 QC

후속 에피소드·워커 위임 시 압축 브리프와 이 `SKILL.md` 경로 전달:
```bash
$V bible brief kids-song --episode "2화 별빛 기차" --duration 90 --json
```

- **크래프트 순서**: `sync`(BPM·비트·온셋·발화 추출) → 모션/싱크 반영 렌더 → `sfx`/`mix`(4레이어·덕킹·`-14 LUFS`) → `fx finish`/`concat`(질감·그레이딩·J-cut) → `qc`. 세부 수치는 `references/craft-motion-audio-fx.md` 로드.
- **중복 질문 금지**: 잠긴 축(비율·스타일·캐릭터)은 하위 `flow.ts brief`·`reelforge` Step 0에서 재질문 금지.
- **라우팅**:
  - `flow-studio`: `{repo}/features/flow-studio/SKILL.md` (`world`·`character`·`story`)
  - `reelforge`: `{repo}/features/reelforge/SKILL.md` (`init`→`lint`→`images`→`run`→`strip-qc`)
  - `hybrid-flow-*`: Flow 에셋(화면 텍스트 금지, 마스코트 `--transparent`) → Remotion/ReelForge 합성
  - `code-*` 5종: `references/code-stacks/<stack>.md` 구현 직후 **풀 렌더 전 시작·중간·끝 3프레임 PNG `read_file` 검수** 후 인코딩(`libx264`, `-pix_fmt yuv420p`)

**완료 전 필수 QC** (`story qc`/`strip-qc` = 씬 드리프트·모션 문법, `video.ts qc` = 코덱·세이프존·블랙/프리즈·LUFS·싱크·다이내믹스·페이싱 게이트):
1. `$V qc <out.mp4> --platform <p> --bible <slug> --json`
2. `<stem>.qc/qc-contact-sheet.jpg`, `qc-start/mid/end.jpg`를 `read_file`로 열어 세이프존·한글 `keep-all`·화풍 드리프트 확인.
3. `fail`은 `fixHints`로 수정 후 재검수해 통과본만 전달.

## CLI 플래그 요약

- `catalog --json` · `env --json`
- `lookbook create <slug> --topic --platform (--frames-file <json|->|--frames-json) [--duration N] [--decision-card] [--overwrite]` · `get` · `render [--frame N] [--dry-run] [--force]`
- `bible create|update <slug> [--code-style] [--flow-world] [--flow-character] [--flow-style] [--motion-preset] [--audio-preset] [--fx-preset] [--palette] [--subtitle-style] [--notes] [--overwrite|--force]` · `get|list|brief` · `lock [--unlock]` · `delete [--force]`
- `sync <media> [--fps 30] [--out sync-map.json] [--subtitles <srt|vtt|json>] [--min-gap 0.18] [--json]`
- `sfx list [--json]` · `sfx synth <preset> --out <wav> [--duration N] [--pitch N] [--intensity 0..1] [--pan -1..1] [--seed N] [--json]`
- `mix --out <wav|m4a> [--voice] [--bgm] [--cues <json|->] [--ambience <p|room_tone>] [--duration N] [--fps 30] [--bgm-db -12] [--duck-db -20] [--voice-offset N] [--bgm-offset N] [--lufs -14] [--tp -1.5] [--json]`
- `fx presets [--json]` · `fx finish <in.mp4> --out <out.mp4> [--preset] [--grain|--vignette|--bloom|--chromatic 0..1] [--shake-at <sec,sec>] [--fade-in|--fade-out N] [--lut <cube>] [--crf 18] [--json]` · `fx concat <c1> <c2> [...] --out <out.mp4> [--transition] [--transition-dur 0.35] [--audio-fade 0.25] [--jcut N] [--crf 18] [--json]`
- `qc <video.mp4> [--platform] [--bible] [--out-dir] [--silent-ok] [--no-strip]`

## 온디맨드 레퍼런스

- `references/craft-motion-audio-fx.md` — 모션 5종, Audio-First 싱크, SFX 13종·4레이어 믹스, 전환·피니싱 6종
- `references/formats-and-characters.md` — 형식 5종, 캐릭터 5종+없음, 세이프존, 한글 자막
- `references/code-stacks/INDEX.md` — 코드 5종·24행 매핑 (`python`·`motion-canvas`·`remotion`·`threejs`·`blender`)
- `references/pipelines.md` — 형식×캐릭터→스택 매핑, 레시피 4종, `qc` 판정·수정
