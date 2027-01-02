# 파이프라인 매핑 · 실전 제작 레시피 · QC 불합격 수정 가이드

## 1. 디자인 형식 × 캐릭터 표현 → 최적 스택 매핑

| 디자인 형식 | 캐릭터 표현 | 1순위 추천 스택 | 대안 스택 | 선택 이유 |
|---|---|---|---|---|
| `character-story-mv` | `ai-keyframe-i2v` | `flow-studio` | `hybrid-flow-remotion` | 10종 상업 스타일 + 캐릭터 턴어라운드 + Frames I2V 멀티씬 일관성 |
| `character-story-mv` | `hybrid-ai-code` | `hybrid-flow-remotion` | `hybrid-flow-reelforge` | AI 배경·캐릭터에 가사·박자·도표·자막을 1프레임 정밀도로 합성 |
| `character-story-mv` | `3d-cg` | `code-blender` | `code-threejs` | 스타일라이즈드 CG·조명 품질은 Blender EEVEE, 빠른 웹 3D·네온은 Three.js |
| `host-explainer` | `mascot-overlay` | `hybrid-flow-remotion` | `hybrid-flow-reelforge` | Flow `--transparent` 표정 PNG 3~5장 + 코드 립싱크·자료·자막 동기화 |
| `host-explainer` | `svg-rig` | `code-motion-canvas` | `code-remotion` | 외곽선 벡터 캐릭터·코드 블록·다이어그램·나레이션 이벤트 싱크 |
| `kinetic-infographic` | `none` | `reelforge` | `code-remotion` / `code-motion-canvas` | HTML 결정론 모션 + edge-tts + 1fps Strip QC 일괄 파이프라인 |
| `kinetic-infographic` | `none` (수식·차트) | `code-python` | `code-motion-canvas` | Manim 수식 변환, matplotlib CSV 차트 애니메이션 최적화 |
| `live-motion-overlay` | `none` / `mascot-overlay` | `hybrid-flow-remotion` | `flow-studio` | 실사·실사 AI 컷 위에 Whisper 단어 자막·로워서드·콜아웃 합성 |
| `illustrated-essay` | `ai-keyframe-i2v` / `none` | `flow-studio` | `hybrid-flow-reelforge` | 세계관 화풍 잠금 키프레임 + 은은한 카메라워크·감성 자막 |

---

## 2. Flow Studio 10종 상업 스타일 (`--video-style`) & ReelForge 요약

### Flow Studio (`flow-studio`)
- **역할**: Google Flow(Nano Banana 3 이미지 / Omni·Veo 영상) 기반 실사·애니메이션·일러스트 생성, 객체 편집, 투명 PNG(`--transparent`), 캐릭터·세계관 설정시트, 멀티씬 `story` 파이프라인.
- **상업 스타일 10종**:
  - 실사: `luxury_cf`(럭셔리 CF, 24fps), `k_drama_cinema`(K-드라마, 24fps), `editorial_docu`(매거진 다큐, 24fps), `vintage_analog`(16mm 필름, 24fps), `cyber_neon`(네온 뮤비, 24fps), `viral_shorts_pop`(고리텐션 쇼츠, 30fps)
  - 애니메이션·일러스트: `anime_feature`(극장판 2D, 24fps), `pixar_3d`(3D CGI, 24fps), `webtoon_motion`(감성 인스타툰, 24fps), `clay_stopmotion`(클레이 스톱모션, 15fps)
- **주의**: 화면 내 한글 텍스트는 AI가 깨뜨리기 쉬우므로 `story` 기본값(화면 텍스트 금지)을 유지하고 자막·타이포는 합본 단계나 코드 스택에서 얹어요.

### ReelForge (`reelforge`)
- **역할**: 브리프·대본으로 나레이션(`edge-tts`), 동기화 자막, 풀블리드 HTML 모션그래픽을 결정론 파이프라인으로 제작하고 1fps Strip QC(13종 금지 심사)로 마감.
- **적합**: 지식 쇼츠, 뉴스 요약, 제품 설명, 데이터·타이포 중심 영상.
- **주의**: `scene_specs.json`에 `duration` 수동 입력 금지(오디오에서 자동 산출), 생성 이미지는 `reelforge.ts images`로 공급. `env`에서 미설치로 나오면 `bun {repo}/features/reelforge/bin/onboard.ts`로 설치 후 사용해요.

---

## 3. 실전 파이프라인 레시피 4종

### 레시피 A — Flow → Remotion (하이브리드: 마스코트·뮤비·가사/도표·자막 싱크)
1. **바이블 & 에셋 준비**:
   - `video.ts bible create` + `lock`으로 비율·팔레트·자막 스타일 고정.
   - 마스코트형이면 `flow.ts generate --kind image --transparent`로 기본·기쁨·놀람·설명·인사 표정 3~5장 투명 PNG 생성.
   - 배경·삽화 컷이면 자막·도표 여백(예: 하단 25% 또는 좌측 40%)을 영문 프롬프트에 명시하고 화면 내 텍스트 금지.
2. **오디오·타이밍 확정**: 나레이션 TTS 또는 음원(BPM·구간 타임스탬프·가사 JSON)을 먼저 확정해 `durationInFrames` 산출.
3. **Remotion 합성**: `<Sequence>`와 `useCurrentFrame()`만으로 마스코트 호흡·발화 반응, 가사 하이라이트, 도표·자막 구동(`word-break: keep-all`, 명도 대비 `>= 4.5:1`).
4. **렌더 & 실측 QC**: `npx remotion render` 출력 → `video.ts qc <out.mp4> --platform <p> --bible <slug> --json` → `qc-contact-sheet.png` 육안 점검.

### 레시피 B — Flow → ReelForge (HTML 모션그래픽 + AI 히어로 삽화 + 자동 Strip QC)
1. **초기화 & D1~D5 동결**: `reelforge.ts init <projectDir> --format 9:16` → 바이블의 팔레트·톤·비율을 `direction/`에 반영 → `reelforge.ts lint <projectDir>` 통과.
2. **AI 이미지 공급**: `assets/images/runner/prompts.jsonl` 작성 → `reelforge.ts images <projectDir>` 실행(내부적으로 `flow.ts` 호출, 유효 PNG만 `resultPath` 저장).
3. **컴파일·렌더·검수**: `reelforge.ts run <projectDir> --profile real` → `reelforge.ts strip-qc <projectDir>` → 최종본 `video.ts qc` 실측 검수.

### 레시피 C — Flow 순수 멀티씬 (`world` + `character` + `story`)
1. **세계관·캐릭터 잠금**: `flow.ts world create` + `character create` + `character generate-sheet` (`portrait`/`turnaround`) → 오너 확인 후 `character lock` → 바이블에 `--flow-world`/`--flow-character`/`--flow-style` 연결.
2. **기획 → QA → 키프레임 승인 → 렌더 → 합본**:
   - `flow.ts story plan` → `story audit` → `story keyframes` → 오너 승인(`story approve`).
   - `story render` → `story voiceover`(선택) → `story qc`(드리프트 씬만 `--scene N --force` 재렌더) → `story assemble --bgm <path> --subtitle-style <style>`.
3. **최종 마감 검수**: 합본 MP4에 `video.ts qc` 실행 후 `qc-contact-sheet.png` 확인.

### 레시피 D — 코드 단독 스택 (Python · Motion Canvas · Remotion · Three.js · Blender)
세부 스타일 34종과 프롬프트 조각은 `references/code-stacks/INDEX.md` 및 스택별 파일(`python.md`·`motion-canvas.md`·`remotion.md`·`threejs.md`·`blender.md`)을 참고해요.
1. **스펙 상수화**: 바이블의 해상도·FPS·팔레트·세이프존을 `theme.ts`/`config.py` 상수로 고정.
2. **결정적(Deterministic) 렌더**: `requestAnimationFrame`·실시간 `Math.random()` 금지 — `t = frame / fps`와 고정 시드로 `frames/f_%04d.png` 출력.
3. **3프레임 사전 확인**: 풀 렌더 전 시작·중간·끝 3프레임 PNG를 먼저 뽑아 `read_file`로 구도·한글 폰트·세이프존 점검.
4. **인코딩 & 실측 QC**:
   ```bash
   ffmpeg -y -framerate 30 -i frames/f_%04d.png -i audio.wav \
     -c:v libx264 -pix_fmt yuv420p -crf 18 -c:a aac -b:a 192k -shortest out.mp4
   bun {repo}/features/video-direction/bin/video.ts qc out.mp4 --platform <p> --bible <slug> --json
   ```

---

## 4. `video.ts qc` 판정 기준 (`fail` / `warn`) 및 불합격 수정 레시피

| 체크 ID | `fail` (배포 차단) | `warn` (확인·보완 권장) | 즉시 수정 명령·조치 |
|---|---|---|---|
| `codec_pixel_format` | `pix_fmt !== "yuv420p"` 또는 비표준 코덱(`mpeg4` 등) | `hevc`·`av1`·`vp9` + `yuv420p` (범용 호환은 `h264` 권장) | `ffmpeg -y -i '<in>' -c:v libx264 -pix_fmt yuv420p -crf 18 -c:a copy '<dir>/<stem>-h264-yuv420p.mp4'` (비-AAC 오디오는 `-c:a aac -b:a 192k`, 무오디오는 `-an`) |
| `aspect_resolution` | 플랫폼 비율 `>3%` 불일치 (회전 메타데이터·SAR 반영) 또는 해상도 0 | 짧은 변 `< 720px` | 가능하면 소스에서 목표 해상도로 재렌더; 급할 때는 `scale=W:H:force_original_aspect_ratio=decrease,pad=...` + `libx264`/`yuv420p` |
| `audio_loudness` | 통합 음압 `<-24` 또는 `>-8 LUFS`, 디지털 클리핑 `TP > 0.0 dBTP`, 또는 완전 무음 트랙(`--silent-ok` 미지정) | `-16.5 ~ -11.5 LUFS` 이탈, `TP > -1.0 dBTP`, 오디오 트랙 누락(`--silent-ok` 미지정), 또는 `<0.5s` 초단편(400ms 게이팅 창 미만) | `ffmpeg -y -i '<in>' -c:v copy -af "loudnorm=I=-14:TP=-1.5:LRA=11" -ar 48000 -c:a aac -b:a 192k '<dir>/<stem>-loudnorm.mp4'` (완전 무음 트랙·무오디오는 BGM/나레이션 합성 또는 `--silent-ok`, 발화 구간 BGM은 `-18 ~ -22 dB` 덕킹) |
| `black_frames` | 시작부(`<=0.5s`) `>=0.4s` 블랙 또는 `>=1.0s` 블랙 | 그 외 짧은 블랙 프레임 탐지 | 시작부 블랙(전체 블랙 제외)은 `-ss <blackEnd+0.04>` 트림, 전체·중간 블랙은 소스 재렌더·컷 편집 |
| `freeze_frames` | 시작부(`<=0.5s`) `>=1.5s` 정지(훅 부재) 또는 `>=3.0s` 정지 | 그 외 정지 구간 탐지 | 오프닝 0.3초 내 시각 이벤트·카메라 이동 추가 또는 정지 구간 컷 편집 |
| `platform_unset` | — (`--bible` 미존재·`--platform` 불일치는 즉시 오류) | `--platform`과 `--bible` 모두 미지정 | `--platform youtube\|shorts\|reels\|square` 또는 `--bible <slug>`를 지정해 재검수 |
| `visual_artifacts` | — | 컨택트 시트·키프레임 PNG 일부 생성 실패 | `ffmpeg` 디코딩 오류·출력 폴더 권한 확인 후 재검수 |
| 세이프존 침범 (육안) | `<stem>.qc/qc-contact-sheet.png`의 빨강/주황 금지 영역에 자막·얼굴 겹침 | — | 자막 Y위치·우측 여백을 이중 대비 연두 안전선 안으로 이동 후 재렌더·재검수 |
