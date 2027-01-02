# 영상 디렉팅 (video-direction)

영상·애니메이션 제작을 시작하기 전 **디자인 형식(5종) → 캐릭터 표현(5종+없음) → 기술스택(Flow·ReelForge·하이브리드·코드 5종)**을 한 흐름으로 정하고, 1프레임 시안 룩북과 시리즈 바이블로 일관성을 고정하는 디렉팅 워크플로예요.

CLI 진입점:
```bash
bun {repo}/features/video-direction/bin/video.ts <command> [options]
```

## Step 0 — 기존 시리즈 바이블 확인

새로 묻기 전에 먼저 등록된 채널·시리즈 바이블이 있는지 확인해요.

```bash
bun {repo}/features/video-direction/bin/video.ts bible list --json
bun {repo}/features/video-direction/bin/video.ts bible get <slug> --json
```

- 일치하는 바이블이 있으면 형식·캐릭터·스택을 다시 묻지 않고 즉시 `bible brief`로 에피소드 제작에 진입해요.
- 바이블이 없고 새 시리즈·포맷이거나 방향 추천을 요청받았으면 Step 1로 넘어가요.

## Step 1 — 형식·캐릭터·스택 추천 & 시안 룩북

요청 주제·플랫폼·길이·특성을 넣어 상위 2~3개 방향 조합을 뽑아요.

```bash
bun {repo}/features/video-direction/bin/video.ts recommend \
  --topic "어린이 동요 캐릭터 뮤비" \
  --platform youtube --duration 90 --character --music-sync --json
```

- **모호한 새 프로젝트·방향 추천 요청 시 대기 필수**:
  1. `recommend`가 만든 `결정:` 선택지 카드를 정리해요.
  2. 2~3개 후보의 1프레임 시안 룩북을 계획·생성해요(`lookbook render`는 내부적으로 `flow.ts generate --kind image`를 호출해요; 사전 점검은 `--dry-run`).
     ```bash
     bun {repo}/features/video-direction/bin/video.ts lookbook plan \
       --slug kids-song-v1 --topic "어린이 동요 캐릭터 뮤비" \
       --platform youtube --duration 90 --character --music-sync --json
     bun {repo}/features/video-direction/bin/video.ts lookbook render --slug kids-song-v1 --json
     ```
  3. 생성된 시안 이미지를 `[file]`로 첨부하고 `결정:` 카드와 함께 제시한 뒤 오너 선택을 기다려요. 임의로 하나를 골라 본편 제작을 먼저 돌리지 않아요.
- **이미 구체적으로 지정된 경우**: 형식·캐릭터·스택·스타일이 요청에 명확히 적혀 있으면 시안 대기 없이 기본안으로 Step 2~3을 바로 진행해요.

## Step 2 — 시리즈 바이블 저장·잠금

오너가 방향을 확정하면 채널/시리즈 바이블로 저장하고 잠가요.

```bash
bun {repo}/features/video-direction/bin/video.ts bible create kids-song \
  --name "동요 캐릭터 시리즈" \
  --platform youtube \
  --format character-story-mv \
  --character-mode hybrid-ai-code \
  --stack hybrid-flow-remotion \
  --flow-style anime_feature \
  --palette "warm cream, sky blue, coral" \
  --subtitle-style variety_pop \
  --lookbook-ref kids-song-v1 --json

bun {repo}/features/video-direction/bin/video.ts bible lock kids-song --json
```

- AI 캐릭터·세계관 일관성이 필요하면 `features/flow-studio/bin/flow.ts`의 `world create` / `character create` / `character generate-sheet` / `character lock`을 함께 고정하고 `--flow-character`, `--flow-world`로 바이블에 연결해요.

## Step 3 — 파이프라인 실행 · 워커 브리프 · QC

후속 에피소드나 워커 위임 시에는 바이블에서 압축 브리프를 뽑아 전달해요(워커는 기능 본문을 자동 수신하지 않으므로 이 `SKILL.md` 경로와 브리프를 함께 넣어요).

```bash
bun {repo}/features/video-direction/bin/video.ts bible brief kids-song \
  --episode "2화 별빛 기차 여행" --duration 90 --json
```

스택별 실행 라우팅:
- **`flow-studio`**: `{repo}/features/flow-studio/SKILL.md` (`world`·`character`·`story plan/audit/keyframes/approve/render/qc/assemble`)
- **`reelforge`**: `{repo}/features/reelforge/SKILL.md` (`init` → D1~D5 `lint` → `images` → `run` → `strip-qc`)
- **`hybrid-flow-remotion` / `hybrid-flow-reelforge`**: Flow로 캐릭터·배경·투명 PNG(`--transparent`) 생성 → Remotion 또는 ReelForge에서 가사·도표·자막·박자·모션 합성
- **`code-python` / `code-motion-canvas` / `code-remotion` / `code-threejs` / `code-blender`**: 프레임 번호 기반 결정적 렌더 → `ffmpeg` (`libx264`, `-pix_fmt yuv420p`)

완료 전 필수 QC:
1. **시각 검수**: 1fps Strip QC(`reelforge.ts strip-qc` 또는 `ffmpeg -i out.mp4 -vf "fps=1,scale=480:-1" strip/f%02d.png`) 또는 시작·중간·끝 3프레임 PNG를 `read_file`로 직접 열어 텍스트 깨짐·캐릭터 드리프트·플랫폼 세이프존 침범 여부를 확인해요.
2. **자막 가독성**: 한국어 `word-break: keep-all`, 대비 4.5:1 이상, 플랫폼별 행당 글자 수(16:9 18~24자, 9:16 10~14자) 준수.
3. **오디오 마감**: 최종 합본 `-14 LUFS`(`loudnorm=I=-14:TP=-1.5:LRA=11`), 나레이션 구간 BGM 덕킹.

## 온디맨드 레퍼런스 (필요할 때만 로드)

- `references/formats-and-characters.md` — 디자인 형식 5종, 캐릭터 표현 5종+없음, 플랫폼 비율·세이프존·한글 자막 규격
- `references/stack-matrix.md` — 형식×캐릭터→스택 매핑표, Flow 10종 스타일, ReelForge, 하이브리드, 코드 스택 5종 선택 기준·함정
- `references/hybrid-pipelines.md` — 실전 4종 파이프라인 레시피와 1fps Strip QC · 3프레임 검수 · `-14 LUFS` 오디오 마감 체크리스트
