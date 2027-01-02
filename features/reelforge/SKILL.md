---
name: reelforge
description: 브리프·대본으로 나레이션·자막·모션그래픽 영상을 결정론 HTML 파이프라인(ReelForge)으로 제작해요.
---

# ReelForge 모션 영상 제작

브리프 하나로 **풀블리드 모션그래픽 영상**(슬라이드 덱 금지)을 만드는 워크플로우예요. 모든 명령은 dotz 통합 CLI(`bun {repo}/features/reelforge/bin/reelforge.ts`)로 실행해요.

## 역할 경계와 예외 범위

- **사전 디렉팅·마감 검수 연계**: 새 영상 시리즈·포맷의 환경 확인(`env`)·디자인 형식·캐릭터·기술스택 선정, 시리즈 바이블 고정과 마감 실측 검수(`qc`)는 `{repo}/features/video-direction/SKILL.md`를 거쳐요.
- **`flow-studio` vs `reelforge`**: 실사·시네마틱 AI 클립과 객체 편집은 `flow-studio`, 타이포·데이터·나레이션·자막·씬별 편집 모션그래픽은 `reelforge`를 써요.
- **로컬 오프라인 렌더 전용 브라우저 예외**: `hyperframes`가 로컬 HTML 컴포지션을 오프라인으로 렌더·스냅샷할 때만 headless Chrome-for-Testing을 허용해요. 웹 탐색·로그인·스크래핑이나 `Google Chrome.app` 실행에는 절대 쓰지 않아요.
- **자산·업로드 경계**: 검색·스톡 자산은 로컬 자산이나 CC0 BGM, `hyperframes` 내장 SFX를 쓰고, 생성 이미지는 `reelforge.ts images`(`flow-studio` 어댑터)만 써요. 완성 영상의 SNS 업로드는 오너 승인 후 `features/youtube-instagram/feature.md`로 넘겨요.

## Step 0 — 브리프 & 초기화

부족한 제작 정보만 짧게 확인하고(비어 있으면 기본안을 제안해 D5 동결 시 확인) 프로젝트를 초기화해요.

- 대상·목표(`audience`/`goal`), 길이·비율(`9:16` | `16:9` | `1:1`), 톤(`tone`), 자산(`assets`), 제약(`constraints`)
- 초기화: `bun {repo}/features/reelforge/bin/reelforge.ts init <projectDir> --format 9:16`
- 상태 점검: `bun {repo}/features/reelforge/bin/reelforge.ts status --json`

## Step 1 — Direction Freeze (D1–D5)

`<projectDir>/direction/` 아래에 순서대로 작성한 뒤 동결해요.

1. **D1 Concept (`concept.md`)**: 카피보다 먼저 주 시각 오브젝트, 세계관 메타포, 씬당 시각 이벤트 1개를 정해요.
2. **D2 Arc (`arc.json`)**: 아크 프리셋(`ramp`, `double-peak`, `cliff`, `steady-pulse`)을 고르고 씬별 강도(`0–100`)를 BPM 그리드에 맞춰 배치해요.
3. **D3 Storyboard + Routing (`STORYBOARD.md`)**: `sceneId | duration | intent | intensity | refId | handoffAnchor` 표를 작성하고 갤러리·문법 라우팅(`ROUTING.md`)으로 씬당 `refId`(1–2개)를 배정해요.
4. **D4 Copy (`copy.md`)**: 읽기 속도 예산에 맞춰 화면 문구와 나레이션을 작성한 뒤 문체 브리지를 실행해요.
   - `bun {repo}/features/reelforge/bin/reelforge.ts voice-polish <projectDir>` (`publish-voice` 프로필이 있으면 `brief`/`check`를 적용하고, 없으면 자연스럽게 건너뛰어요)
5. **D5 Freeze & Lint**: 오너에게 아크와 스토리보드 요약을 확인받고(동결 후 재라우팅은 씬 전체 재저작 필요), 린트 게이트를 통과시켜요.
   - `bun {repo}/features/reelforge/bin/reelforge.ts lint <projectDir>` (`RF-DIR-001` 경고는 스케치 저작 씬 표시로 허용, 오류는 동결 차단)

## Step 2 — Pilot Gate & 씬 병렬 저작

1. **Pilot Gate (필수)**: 자유 씬이 2개 이상이면 먼저 1개 파일럿 씬을 저작·컴파일·렌더·스트립 검수한 뒤 `direction/pilot.json`에 기록해요.
2. **씬 병렬 저작**: 씬당 1개 작업자로 병렬 저작해요. 각 작업자에게는 해당 `STORYBOARD.md` 행, 인접 씬의 `refId`+`handoffAnchor`, 배정된 갤러리 프래그먼트(또는 문법 기법), 해당 `copy.md` 줄만 전달해요. 빈 캔버스 저작은 금지하고 배정된 레퍼런스를 변형해요. 작업자는 `scenes-src/*.html`만 수정하고 `scene_specs.json`이나 렌더 CLI를 직접 건드리지 않아요.

## Step 3 — 이미지 공급 & 컴파일 (Assemble)

- 생성 이미지가 있는 씬은 `reelforge.image-runner.v1` 계약(`assets/images/runner/prompts.jsonl`)을 통해 공급해요.
  - `bun {repo}/features/reelforge/bin/reelforge.ts images <projectDir> [--style <style>] [--resolution <res>]`
  - 내부적으로 `features/flow-studio/bin/flow.ts generate --kind image`를 호출해 유효한 PNG만 `resultPath`에 저장해요. 이미 유효한 `resultPath`가 있으면 재개 시 건너뛰며, `finalPath`는 절대 직접 덮어쓰지 않아요.
- 컴파일: `bun {repo}/features/reelforge/bin/reelforge.ts run <projectDir> --profile mock --until compile` (또는 실 TTS/이미지까지 `--profile real --until compile`)

## Step 4 — 직렬 렌더 (Render)

한 머신에서 한 번에 하나씩 직렬로 렌더해요.

- 전체 파이프라인 실행: `bun {repo}/features/reelforge/bin/reelforge.ts run <projectDir> --profile real`
- `.venv/bin`(`edge-tts`)이 `PATH` 맨 앞에 자동 주입돼요. `edge-tts`가 없는 환경에서는 `--profile mock`으로 컴파일·스모크 검증을 먼저 할 수 있어요.

## Step 5 — 1fps Strip QC & 국소 수리 (최대 2라운드)

1. 스트립 생성: `bun {repo}/features/reelforge/bin/reelforge.ts strip-qc <projectDir>` (또는 렌더 결과 `ffmpeg -i <mp4> -vf "fps=1,scale=480:-1" strip/f%02d.png`)
2. 13종 금지 심사: `strip-qc.md` 기준(진입 후 동결, 균일 이징, 동시 등장, ease-in 진입, 과도 바운스, 과잉 컷, 읽기 속도 위반, box-shadow/filter 프레임 tween, 다중 액센트, 긴 crossfade 남발, 다크 캔버스 drop-shadow, 경쟁 모션, 훅 없는 오프닝)과 핸드오프 연속성·`refId` 계약을 점검해요.
3. 실패 씬만 이유를 붙여 국소 재저작해요(씬당 최대 2라운드). 2회 연속 실패하면 씬 대신 갤러리 엔트리나 라우팅 데이터를 수리해요.

## Studio 편집 루프

- `bun {repo}/features/reelforge/bin/reelforge.ts studio <projectDir> --port <port>`
- 표현 필드(`headline`, `mood`, `subtitleMode`)·프래그먼트(`scenes-src/*.html`) 수정 후 재컴파일하고 해당 씬만 Strip QC를 다시 돌려요.

## 엄격한 금지 사항

- `scene_specs.json`에 씬별 `duration` 필드를 직접 넣지 않아요(타이밍은 오디오 메타데이터에서 자동 산출).
- `build/` 아래 생성 HTML을 직접 수정하지 않아요(원본은 `scenes-src/`).
- `assets/images/runner/results/`의 `resultPath`만 작성하고 `finalPath`를 직접 덮어쓰지 않아요.

## 온디맨드 레퍼런스 (해당 단계 직전에만 로드)

토큰 절약을 위해 상세 문법·갤러리·체크리스트는 `<dataDir>/reelforge/engine/skills/reelforge/references/`에서 필요한 단계에만 읽어요.

- **D1/D2, D4**: `references/design-direction.md` (프리셋 선택, 페이싱, 카피 예산)
- **D2/D3**: `references/gallery/ROUTING.md` (아크 문법 §0, 라우팅 표 §A–D)
- **D3 & 씬 저작**: `references/grammar/00-INDEX.md` (후보 조회; 씬 작업자는 배정된 기법 섹션만 로드)
- **Step 2/3**: `references/scene-authoring.md` (프래그먼트 계약, thin manifest, 한국어 TTS 전처리)
- **이미지/배치**: `references/codex-runner.md` (`reelforge.image-runner.v1` 계약 및 배치 규격)
- **Step 5**: `references/strip-qc.md` (13종 금지 심사 표 및 육안 체크리스트)
