# 파이프라인 매핑 · 제작 레시피 · QC 불합격 수정

## 1. 형식 × 캐릭터 → 스택 매핑

| 형식 | 캐릭터 | 1순위 스택 | 대안 | 선택 이유 |
|---|---|---|---|---|
| `character-story-mv` | `ai-keyframe-i2v` | `flow-studio` | `hybrid-flow-remotion` | 10종 스타일 + 턴어라운드 + Frames I2V 일관성 |
| `character-story-mv` | `hybrid-ai-code` | `hybrid-flow-remotion` | `hybrid-flow-reelforge` | AI 비주얼 + 가사·박자·자막 1프레임 정밀 합성 |
| `character-story-mv` | `3d-cg` | `code-blender` | `code-threejs` | CG·조명은 Blender EEVEE, 빠른 웹 3D·네온은 Three.js |
| `host-explainer` | `mascot-overlay` | `hybrid-flow-remotion` | `hybrid-flow-reelforge` | Flow `--transparent` 표정 PNG 3~5장 + 코드 립싱크·자료 |
| `host-explainer` | `svg-rig` | `code-motion-canvas` | `code-remotion` | 벡터 캐릭터·코드·다이어그램·나레이션 싱크 |
| `kinetic-infographic` | `none` | `reelforge` | `code-remotion` / `code-motion-canvas` | HTML 결정론 모션 + edge-tts + 1fps Strip QC |
| `kinetic-infographic` | `none` (수식·차트) | `code-python` | `code-motion-canvas` | Manim 수식 변환, matplotlib CSV 차트 |
| `live-motion-overlay` | `none` / `mascot-overlay` | `hybrid-flow-remotion` | `flow-studio` | 실사/AI 컷 위 Whisper 단어 자막·로워서드·콜아웃 |
| `illustrated-essay` | `ai-keyframe-i2v` / `none` | `flow-studio` | `hybrid-flow-reelforge` | 화풍 잠금 키프레임 + 은은한 카메라·감성 자막 |

## 2. Flow Studio 10종 스타일 (`--video-style`) & ReelForge

- **Flow Studio (`flow-studio`)**: Google Flow(Nano Banana 3 이미지 / Omni·Veo 영상) 실사·애니·투명 PNG(`--transparent`)·캐릭터/세계관 시트·멀티씬 `story`. 화면 내 한글 텍스트 금지(자막은 합본/코드에서).
  - 실사: `luxury_cf`(24fps), `k_drama_cinema`(24fps), `editorial_docu`(24fps), `vintage_analog`(16mm, 24fps), `cyber_neon`(24fps), `viral_shorts_pop`(30fps)
  - 애니·일러스트: `anime_feature`(24fps), `pixar_3d`(24fps), `webtoon_motion`(24fps), `clay_stopmotion`(15fps)
- **ReelForge (`reelforge`)**: 브리프·대본 → `edge-tts`·자막·HTML 모션그래픽 + 1fps Strip QC(13종 금지 심사). `scene_specs.json`에 `duration` 수동 입력 금지(오디오 자동 산출), 이미지는 `reelforge.ts images`로 공급. 미설치 시 `bun {repo}/features/reelforge/bin/onboard.ts`.

## 3. 실전 레시피 4종 (Shot IR · Pilot Gate · 국소 재렌더 통합)

모든 레시피는 풀 렌더 전에 **Shot IR 정적 린트(`plan lint`) → Audio-First 자동 타이밍(`plan derive-timing`) → 1샷 파일럿 선검증(`plan pilot`) → 풀 렌더 → 1fps 스트립 QC(`qc --strip-fps 1`) & `surgicalTargets` 국소 재렌더** 루프를 따라요. 상세 아키텍처는 `references/architecture-and-methods.md` 참조.

### A — Flow → Remotion (하이브리드 3-Plane: 마스코트·뮤비·가사/도표·자막)
1. `video.ts bible create`+`lock` (`--motion-preset`·`--audio-preset`·`--fx-preset` 포함). 샷 플랜(`plan.json`) 작성 시 AI 배경은 `ai-plate`/`hybrid-3plane`(텍스트·차트 금지)으로 분리하고 `video.ts plan lint plan.json --bible <slug> --json` 통과.
2. TTS/음원 확정 후 `video.ts sync <audio> --fps 30 --subtitles <srt|vtt|json> --out sync-map.json --json` → `video.ts plan derive-timing plan.json --sync sync-map.json --beat-snap --jcut 0.25 --out timed-plan.json --json`으로 정수 프레임 경계 자동 산출.
3. `video.ts plan pilot timed-plan.json --json`으로 대표 1샷을 먼저 렌더·검수(마스코트 `--transparent` 3~5장 + `energyCurveSmooth` 립싱크 + 자막 `keep-all`, 대비 `>= 4.5:1`)한 뒤 본편 `<Sequence>` 전체 렌더.
4. `video.ts mix`(보이스+BGM 덕킹+SFX 큐+`room_tone`) → `npx remotion render` → `video.ts fx finish --preset <fx>` → `video.ts qc <out.mp4> --platform <p> --bible <slug> --strip-fps 1 --json` → `qc-contact-sheet.jpg` 육안 점검 및 실패 시 `surgicalTargets` 구간·레이어만 국소 교체.

### B — Flow → ReelForge (HTML 모션 + AI 삽화 + Strip QC)
1. `reelforge.ts init <projectDir> --format 9:16` → 바이블 팔레트·비율·프리셋 반영(D1~D5 동결) → `reelforge.ts lint <projectDir>` + `video.ts plan lint plan.json --bible <slug> --json` 교차 검증.
2. `assets/images/runner/prompts.jsonl` 작성 → `reelforge.ts images <projectDir>`(내부 `flow.ts` 호출, 8바이트 PNG 시그니처 검증 통과분만 저장).
3. 자유 씬 2+ 시 `video.ts plan pilot` 기준 1씬 파일럿 통과 후 `reelforge.ts run <projectDir> --profile real` → `reelforge.ts strip-qc <projectDir>`(13종 금지 심사).
4. 필요 시 `video.ts sync`+`mix`(BGM 덕킹·SFX 보강) 및 `video.ts fx finish --preset <fx>` 적용 → 최종 `video.ts qc --strip-fps 1` (`surgicalTargets` 국소 수정, 2연속 동일 실패 시 Flywheel 규칙으로 바이블·레퍼런스 수리).

### C — Flow 순수 멀티씬 (`world` + `character` + `story`)
1. `flow.ts world create` + `character create` + `character generate-sheet` (`portrait`/`turnaround`) → 오너 확인 후 `character lock` → 바이블 `--flow-world`/`--flow-character`/`--flow-style` 및 품질 프리셋 연결.
2. `plan.json`에 연속 AI 샷별 `continuityAnchor`(`prev-last-frame`/`turnaround-sheet`/`first-last-frame`) 명시 후 `video.ts plan lint` → `plan pilot` 1씬 선검증 → `flow.ts story plan`/`audit`/`keyframes`/`approve`/`render`.
3. 씬 합본은 `story assemble --bgm <path> --subtitle-style <style>` 또는 고급 후반 시 `video.ts sync` + `plan derive-timing` + `sfx`/`mix` + `fx concat --jcut 0.3` + `fx finish --preset <fx>` 실행.
4. 합본 MP4에 `video.ts qc --strip-fps 1` + `qc-contact-sheet.jpg` 확인; 실패 구간은 `surgicalTargets` 기준 해당 씬만 `story render --scene N --force`로 국소 교체.

### D — 코드 단독 스택 5종 (`references/code-stacks/*.md`)
1. 바이블 해상도·FPS·팔레트·세이프존·모션 프리셋을 `theme.ts`/`config.py` 상수화하고, `plan.json`을 `video.ts plan lint`로 검증. 오디오가 있으면 `video.ts sync <audio> --fps 30 --out sync-map.json` → `video.ts plan derive-timing plan.json --sync sync-map.json --beat-snap --out timed-plan.json` 선행(Audio-First).
2. `video.ts plan pilot timed-plan.json --json`으로 파일럿 1샷 + 시작·중간·끝 3프레임 PNG를 `read_file`로 구도·한글 폰트·세이프존 사전 점검.
3. 결정적 렌더(`t = frame / fps`, 고정 seed, `sync-map.json`의 `beatsSec`/`onsetsSec`/`energyCurveSmooth` 바인딩; `requestAnimationFrame`·실시간 `Math.random()` 금지) → `frames/f_%04d.png`.
4. 4레이어 오디오 믹스(`video.ts mix --out master.m4a ...`) → 인코딩 → 후반 피니싱(`fx finish`) & 1fps 스트립 QC:
   ```bash
   ffmpeg -y -framerate 30 -i frames/f_%04d.png -i master.m4a \
     -c:v libx264 -pix_fmt yuv420p -crf 18 -c:a copy -shortest raw.mp4
   bun {repo}/features/video-direction/bin/video.ts fx finish raw.mp4 --out out.mp4 --preset clean_motion --crf 18 --json
   bun {repo}/features/video-direction/bin/video.ts qc out.mp4 --platform <p> --bible <slug> --strip-fps 1 --json
   ```
   결함 발생 시 `surgicalTargets`에 지목된 `startSec~endSec` 샷·오디오 레이어만 국소 재렌더하고, 2회 연속 동일 실패 시 `flywheelNote`에 따라 바이블·템플릿을 먼저 수정해요.

## 4. `video.ts qc` 판정 (`fail` / `warn`) & 수정

| 체크 ID | `fail` (배포 차단) | `warn` (보완 권장) | 수정 명령·조치 |
|---|---|---|---|
| `codec_pixel_format` | `pix_fmt !== "yuv420p"` 또는 비표준 코덱(`mpeg4` 등) | `hevc`·`av1`·`vp9` + `yuv420p` | `ffmpeg -y -i '<in>' -c:v libx264 -pix_fmt yuv420p -crf 18 -c:a copy '<dir>/<stem>-h264-yuv420p.mp4'` (비-AAC `-c:a aac -b:a 192k`, 무오디오 `-an`) |
| `aspect_resolution` | 플랫폼 비율 `>3%` 불일치(회전·SAR 반영) 또는 0 | 짧은 변 `< 720px` | 소스 재렌더 권장; 급할 땐 `scale=W:H:force_original_aspect_ratio=decrease,pad=...` + `libx264`/`yuv420p` |
| `audio_loudness` | `<-24` 또는 `>-8 LUFS`, 클리핑 `TP > 0.0 dBTP`, 완전 무음(`--silent-ok` 미지정) | `-16.5~-11.5 LUFS` 이탈, `TP > -1.0 dBTP`, 오디오 누락, `<0.5s` 초단편 | `ffmpeg -y -i '<in>' -c:v copy -af "loudnorm=I=-14:TP=-1.5:LRA=11" -ar 48000 -c:a aac -b:a 192k '<dir>/<stem>-loudnorm.mp4'` (무음은 오디오 합성 또는 `--silent-ok`, 발화 시 BGM `-18~-22 dB` 덕킹) |
| `black_frames` | 시작(`<=0.5s`) `>=0.4s` 또는 `>=1.0s` 블랙 | 짧은 블랙 | 시작 블랙은 `-ss <blackEnd+0.04>` 트림, 전체·중간 블랙은 재렌더·컷 편집 |
| `freeze_frames` | 시작(`<=0.5s`) `>=1.5s` 또는 `>=3.0s` 정지 | 기타 정지 구간 | 오프닝 0.3초 내 시각 이벤트·카메라 이동 추가 또는 컷 편집 |
| `av_sync_drift` | 오디오-비디오 길이 편차 과다(심각한 싱크 어긋남) | 경미한 스트림 길이 차이 | `video.ts mix --duration <videoSec>` 재마스터 또는 `ffmpeg -i v.mp4 -i a.m4a -c:v copy -c:a aac -shortest`로 길이 정렬 |
| `audio_dynamics` | 극단적 LRA 과압축/과편차 또는 장기 무음 공백(dead air) | LRA 권장 범위(`4~11 LU`) 이탈·짧은 무음 공백 | `video.ts mix --ambience room_tone --bgm-db -12 --duck-db -20 --lufs -14 --tp -1.5`로 룸톤·덕킹·컴프 재믹스 |
| `motion_pacing` | 오프닝 `1.5s` 정체 또는 장시간 정적 구간 지속 | 컷/움직임 변화 간격이 길어 템포 저하 | 오프닝 0.3s 훅 추가, 아이들 호흡/슬로우 줌(2~4%) 삽입, `fx concat`으로 3~5초 리듬 컷 재편집 |
| `platform_unset` | — (`--bible` 미존재·불일치는 즉시 오류) | `--platform`/`--bible` 모두 미지정 | `--platform youtube\|shorts\|reels\|square` 또는 `--bible <slug>` 지정 |
| `visual_artifacts` | — | 컨택트 시트·키프레임 일부 생성 실패 | `ffmpeg` 디코딩·폴더 권한 확인 후 재검수 |
| 세이프존 침범(육안) | `<stem>.qc/qc-contact-sheet.jpg` 빨강/주황 영역에 자막·얼굴 겹침 | — | 연두 안전선 안으로 이동 후 재렌더·재검수 |
| `surgicalTargets` / `flywheelNote` | `fail`/`warn` 구간의 `{ startSec, endSec, checkId, severity, action }` 자동 출력 | 실패 시 `flywheelNote` 1줄 동반(통과 시 생략) | 전체 재렌더 대신 지목된 구간·레이어만 국소 교체; 2연속 동일 실패 시 바이블·레퍼런스 규칙 수정 |
