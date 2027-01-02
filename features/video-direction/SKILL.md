# 영상 디렉팅 (video-direction)

- **범위**: 단발 AI 클립 1컷·기존 이미지 애니메이션은 `flow-studio` 직행; 새 프로젝트·시리즈·코드/하이브리드·마감 QC는 `video-direction` 사용.
- **역할**: LLM이 레퍼런스로 형식·캐릭터·스택을 디렉팅하고, `video.ts` CLI가 `env`·`lookbook`·`bible`·`qc`를 처리해요.
- **오프라인 렌더 예외 (`browser-aside-only` 정합)**: `code-remotion`·`code-threejs`의 로컬 오프라인 프레임 캡처에 한해 headless Chrome/Chromium 허용(웹 탐색·로그인·스크래핑·`Google Chrome.app` 금지 유지).

CLI: `bun {repo}/features/video-direction/bin/video.ts <command> [options]`

## Step 0 — 기존 바이블 · 환경 확인

```bash
bun {repo}/features/video-direction/bin/video.ts bible list --json
bun {repo}/features/video-direction/bin/video.ts env --json
```

- 일치 바이블이 있으면 `bible brief`로 바로 Step 3 진입. `env`의 `readyStacks` 우선, 미설치 스택은 설치 조건 함께 안내.

## Step 1 — 디렉팅 · 후보 제안 · 선택 시안 룩북

방향이 모호하거나 새 시리즈면 레퍼런스 확인 후 **2~3개 후보**를 `결정:` 카드로 제시하고 오너 선택 대기(임의 본편 렌더 금지). 구체 지정 시 바로 Step 2~3.

- **축**: 형식(5종) × 캐릭터(5종+없음) × 스택(9종·세부 스타일) × 세이프존.
- **화풍 판단**: 스택 이름만으로 단정하지 말고 `references/code-stacks/INDEX.md` 매핑표로 판단.
- **AI/하이브리드 후보(`flow-studio`, `hybrid-flow-*`)**: 순수 영문 시각 묘사 프롬프트(기술 용어·한글 금지)를 JSON 파일/stdin `-`로 룩북 생성 후 1~2장만 `--frame N` 렌더:
  ```bash
  bun {repo}/features/video-direction/bin/video.ts lookbook create kids-song-v1 \
    --topic "어린이 동요 뮤비" --platform youtube --frames-file frames.json --json
  bun {repo}/features/video-direction/bin/video.ts lookbook render kids-song-v1 --frame 1 --json
  ```
- **코드·HTML 단독(`code-*`, `reelforge`)**: AI 가짜 시안 대신 스타일 설명·예상 렌더 시간·`env` 준비 여부로 비교(`lookbook` 자동 `code-preview` 스킵).

## Step 2 — 시리즈 바이블 저장·잠금

```bash
bun {repo}/features/video-direction/bin/video.ts bible create kids-song \
  --name "동요 시리즈" --platform youtube --format character-story-mv \
  --character-mode hybrid-ai-code --stack hybrid-flow-remotion --flow-style anime_feature \
  --palette "warm cream, sky blue, coral" --subtitle-style variety_pop --lookbook-ref kids-song-v1 --json
bun {repo}/features/video-direction/bin/video.ts bible lock kids-song --json
```

- `code-*`는 `--code-style <스타일>` 함께 잠금. AI 캐릭터 고정은 `flow.ts world/character` 시트 잠금 후 `--flow-world`·`--flow-character` 연결.

## Step 3 — 파이프라인 실행 · 필수 실측·육안 QC

후속 에피소드·워커 위임 시 압축 브리프와 이 `SKILL.md` 경로 전달:
```bash
bun {repo}/features/video-direction/bin/video.ts bible brief kids-song --episode "2화 별빛 기차" --duration 90 --json
```

- **중복 질문 금지**: 잠긴 축(비율·스타일·캐릭터)은 하위 `flow.ts brief`·`reelforge` Step 0에서 재질문 금지.
- **라우팅**:
  - `flow-studio`: `{repo}/features/flow-studio/SKILL.md` (`world`·`character`·`story`)
  - `reelforge`: `{repo}/features/reelforge/SKILL.md` (`init`→`lint`→`images`→`run`→`strip-qc`)
  - `hybrid-flow-*`: Flow 에셋(화면 텍스트 금지, 마스코트 `--transparent`) → Remotion/ReelForge 합성
  - `code-*` 5종: `references/code-stacks/<stack>.md` 구현 직후 **풀 렌더 전 시작·중간·끝 3프레임 PNG 사전 렌더·`read_file` 검수** 후 인코딩(`libx264`, `-pix_fmt yuv420p`)

**완료 전 필수 QC** (`story qc`/`strip-qc` = 씬 드리프트·모션 문법, `video.ts qc` = 최종 MP4 코덱·세이프존·블랙/프리즈·LUFS 게이트):
1. `bun {repo}/features/video-direction/bin/video.ts qc <out.mp4> --platform <p> --bible <slug> --json`
2. `<stem>.qc/qc-contact-sheet.jpg`, `qc-start/mid/end.jpg`를 `read_file`로 열어 이중 대비 세이프존·한글 `keep-all`·화풍 드리프트 확인.
3. `fail`은 `fixHints`로 수정 후 재검수해 통과본만 전달.

## CLI 플래그 요약

- `catalog --json` · `env --json`
- `lookbook create <slug> --topic --platform (--frames-file <json|->|--frames-json) [--duration N] [--decision-card] [--overwrite]` · `get` · `render [--frame N] [--dry-run] [--force]`
- `bible create|update <slug> [--code-style] [--flow-world] [--flow-character] [--flow-style] [--palette] [--subtitle-style] [--notes] [--overwrite|--force]` · `get|list|brief` · `lock [--unlock]` · `delete [--force]`
- `qc <video.mp4> [--platform] [--bible] [--out-dir] [--silent-ok] [--no-strip]`

## 온디맨드 레퍼런스

- `references/formats-and-characters.md` — 형식 5종, 캐릭터 5종+없음, 세이프존, 한글 자막 규격
- `references/code-stacks/INDEX.md` — 코드 5종 비교·24행 매핑·고르는 법 (`python.md`·`motion-canvas.md`·`remotion.md`·`threejs.md`·`blender.md`)
- `references/pipelines.md` — 형식×캐릭터→스택 매핑, 제작 레시피 4종, `qc` `fail`/`warn` 판정·수정
