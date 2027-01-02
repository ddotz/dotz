# 영상 디렉팅 (video-direction)

- **진입 범위**: 단발 AI 클립 1컷·기존 이미지 애니메이션은 `flow-studio` 직행, 새 프로젝트·시리즈·코드/하이브리드·마감 QC는 `video-direction`을 써요.
- **역할**: LLM이 레퍼런스로 형식·캐릭터·스택을 직접 디렉팅하고, `video.ts` CLI가 `env`·`lookbook`·`bible`·`qc`를 맡아요.
- **오프라인 렌더 예외 (`browser-aside-only` 정합)**: `code-remotion`·`code-threejs`의 로컬 오프라인 프레임 캡처 용도에 한해 headless Chrome/Chromium을 허용해요(웹 탐색·로그인·스크래핑 및 `Google Chrome.app` 금지 유지).

CLI: `bun {repo}/features/video-direction/bin/video.ts <command> [options]`

## Step 0 — 기존 바이블 & 환경 확인 (`bible list`, `env`)

```bash
bun {repo}/features/video-direction/bin/video.ts bible list --json
bun {repo}/features/video-direction/bin/video.ts env --json
```

- 일치하는 바이블이 있으면 바로 `bible brief`로 Step 3에 진입해요.
- `env`의 `readyStacks`를 우선 고려하고, 설치가 필요한 스택은 조건을 함께 안내해요.

## Step 1 — 디렉팅 판단 · 후보 제안 · 선택적 시안 룩북

방향이 모호하거나 새 시리즈면 레퍼런스를 읽고 **2~3개 방향 후보**를 `결정:` 카드로 제시한 뒤 오너 선택을 기다려요(임의 본편 렌더 금지). 이미 구체적으로 지정된 경우 바로 Step 2~3으로 가요.

- **구성 축**: 디자인 형식(5종) × 캐릭터 표현(5종+없음) × 기술스택(9종·세부 스타일) × 세이프존.
- **스택 이름만 보고 화풍을 단정하지 않아요**: 같은 Python·Three.js·Blender라도 라이브러리에 따라 수식·차트·페인터리·픽셀·셀셰이딩·실사 CG로 갈리므로 `references/code-stacks/INDEX.md` 매핑표로 판단해요.
- **AI/하이브리드 후보(`flow-studio`, `hybrid-flow-*`)**: 순수 영문 시각 묘사 프롬프트(기술 용어·한글 금지)를 JSON 파일(또는 stdin `-`)로 넘겨 룩북을 만들고 1~2장만 `--frame N`으로 선택 렌더해요.
  ```bash
  bun {repo}/features/video-direction/bin/video.ts lookbook create kids-song-v1 \
    --topic "어린이 동요 뮤비" --platform youtube --frames-file frames.json --json
  bun {repo}/features/video-direction/bin/video.ts lookbook render kids-song-v1 --frame 1 --json
  ```
- **코드·HTML 단독 후보(`code-*`, `reelforge`)**: Step 1에서는 AI 가짜 시안 없이 **스타일 설명·예상 렌더 시간·`env` 준비 여부**로 비교해요(`lookbook`에서는 자동 `code-preview` 스킵).

## Step 2 — 시리즈 바이블 저장·잠금 (`bible`)

```bash
bun {repo}/features/video-direction/bin/video.ts bible create kids-song \
  --name "동요 시리즈" --platform youtube --format character-story-mv \
  --character-mode hybrid-ai-code --stack hybrid-flow-remotion --flow-style anime_feature \
  --palette "warm cream, sky blue, coral" --subtitle-style variety_pop --lookbook-ref kids-song-v1 --json
bun {repo}/features/video-direction/bin/video.ts bible lock kids-song --json
```

- `code-*` 스택은 `--code-style <스타일>`을 함께 잠가 브리프에 스타일·레퍼런스 경로가 자동 포함되게 해요. AI 캐릭터 고정은 `flow.ts world/character` 시트 잠금 후 `--flow-world`, `--flow-character`로 연결해요.

## Step 3 — 파이프라인 실행 · 필수 실측 QC (`qc`) · 육안 검수

후속 에피소드·워커 위임 시 압축 브리프와 이 `SKILL.md` 경로를 전달해요:
```bash
bun {repo}/features/video-direction/bin/video.ts bible brief kids-song --episode "2화 별빛 기차" --duration 90 --json
```

- **중복 질문 금지**: 바이블에 잠긴 축(비율·스타일·캐릭터)은 하위 `flow.ts brief`·`reelforge` Step 0에서 재질문하지 않아요.
- **라우팅**:
  - `flow-studio`: `{repo}/features/flow-studio/SKILL.md` (`world`·`character`·`story`)
  - `reelforge`: `{repo}/features/reelforge/SKILL.md` (`init` → `lint` → `images` → `run` → `strip-qc`)
  - `hybrid-flow-*`: Flow 에셋(화면 텍스트 금지, 마스코트 `--transparent`) → Remotion/ReelForge 합성
  - `code-*` 5종: `references/code-stacks/<stack>.md`대로 구현 직후 **풀 렌더 전 시작·중간·끝 3프레임 PNG를 사전 렌더·`read_file` 검수**한 뒤 전체 인코딩(`libx264`, `-pix_fmt yuv420p`)해요.

**완료 전 필수 QC** (`story qc`/`strip-qc` = 제작 중 씬 드리프트·모션 문법 검수, `video.ts qc` = 최종 합본 MP4 배포 전 코덱·세이프존·블랙/프리즈·LUFS 게이트):
1. `bun {repo}/features/video-direction/bin/video.ts qc <out.mp4> --platform <p> --bible <slug> --json`
2. `<stem>.qc/qc-contact-sheet.png`와 `qc-start/mid/end.png`를 `read_file`로 열어 이중 대비 세이프존·한글 `keep-all`·화풍 드리프트를 확인해요.
3. `fail`은 `fixHints`로 수정 후 재검수해 통과본만 전달해요.

## 주요 CLI 플래그 요약

- `catalog --json` · `env --json`
- `lookbook create <slug> --topic --platform (--frames-file <json|->|--frames-json) [--duration N] [--decision-card] [--overwrite]` · `get` · `render [--frame N] [--dry-run] [--force]`
- `bible create|update <slug> [--code-style] [--flow-world] [--flow-character] [--flow-style] [--palette] [--subtitle-style] [--notes] [--overwrite|--force]` · `get|list|brief` · `lock [--unlock]` · `delete [--force]`
- `qc <video.mp4> [--platform] [--bible] [--out-dir] [--silent-ok] [--no-strip]`

## 온디맨드 레퍼런스

- `references/formats-and-characters.md` — 형식 5종, 캐릭터 5종+없음, 세이프존, 한글 자막 규격
- `references/code-stacks/INDEX.md` — 코드 5종 비교표·24행 매핑표·고르는 법 (`python.md`·`motion-canvas.md`·`remotion.md`·`threejs.md`·`blender.md`)
- `references/pipelines.md` — 형식×캐릭터→스택 매핑, 제작 레시피 4종, `qc` `fail`/`warn` 판정·수정 기준
