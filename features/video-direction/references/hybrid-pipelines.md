# 실전 파이프라인 레시피 4종 · 시각/오디오 QC 기준

## 레시피 1 — Flow → Remotion (하이브리드: 마스코트·뮤비·가사/도표·자막 싱크)

가장 활용도가 높은 하이브리드 레시피예요. AI 비주얼의 매력과 코드의 정밀한 타이포·박자·데이터 제어를 결합해요.

1. **바이블 & 에셋 준비**:
   - `video.ts bible create` + `lock`으로 비율·팔레트·자막 스타일 고정.
   - 마스코트형이면 `flow.ts generate --kind image --transparent`로 기본·기쁨·놀람·설명·인사 표정 3~5장 투명 PNG 생성.
   - 배경·삽화 컷이면 자막/도표가 들어갈 여백(예: 하단 25% 또는 좌측 40%)을 프롬프트에 명시하고 화면 내 텍스트 금지.
2. **오디오·타이밍 추출**:
   - 나레이션 TTS 또는 음원(BPM·구간 타임스탬프·가사 JSON)을 먼저 확정해 프레임 수를 계산해요.
3. **Remotion 합성**:
   - `<Sequence>`로 구간을 나누고 `useCurrentFrame()`만으로 마스코트 호흡·발화 반응, 가사 하이라이트, 도표·슬라이드 등장, 자막을 구동해요.
   - 세이프존 가이드와 한국어 `word-break: keep-all`, 명도 대비 4.5:1 이상을 적용해요.
4. **렌더 & QC**:
   - `remotion render`로 `yuv420p` H.264 MP4 출력 → 1fps 스트립 추출 → 3프레임·세이프존 검수 → `-14 LUFS` 오디오 마감.

---

## 레시피 2 — Flow → ReelForge (HTML 모션그래픽 + AI 히어로 이미지 + 자동 Strip QC)

지식 쇼츠, 뉴스 요약, 일러스트 에세이처럼 나레이션·자막·모션그래픽 중심이면서 핵심 씬에 고품질 삽화가 필요할 때 써요.

1. **초기화 & D1~D5 Direction Freeze**:
   - `reelforge.ts init <projectDir> --format 9:16`
   - 바이블의 팔레트·톤·비율을 `direction/concept.md`, `arc.json`, `STORYBOARD.md`, `copy.md`에 반영하고 `reelforge.ts lint <projectDir>` 통과.
2. **AI 이미지 공급**:
   - `assets/images/runner/prompts.jsonl`을 작성하고 `reelforge.ts images <projectDir>` 실행(내부적으로 `flow.ts generate --kind image` 호출, 유효 PNG만 `resultPath`에 저장).
3. **컴파일·렌더·Strip QC**:
   - `reelforge.ts run <projectDir> --profile real`
   - `reelforge.ts strip-qc <projectDir>`로 1fps 컨택트 시트를 뽑아 13종 금지 항목을 점검하고, 실패 씬만 최대 2라운드 국소 수리해요.

---

## 레시피 3 — Flow 순수 멀티씬 (`world` + `character` + `story`)

캐릭터 연기, 감정선, 카메라 무빙이 주인공인 스토리 단편·광고·애니메이션에 써요.

1. **세계관·캐릭터 설정시트 잠금**:
   - `flow.ts world create <worldId> --video-style <preset> ...`
   - `flow.ts character create <charId> --world <worldId> ...`
   - `flow.ts character generate-sheet <charId> --variant portrait` / `turnaround` → 오너 확인 후 `character lock`.
   - `video.ts bible update <slug> --flow-world <worldId> --flow-character <charId> --flow-style <preset>`로 바이블에 연결.
2. **기획 → QA → 키프레임 승인 → 렌더 → 합본**:
   - `flow.ts story plan` → `story audit`(사전 QA 게이트) → `story keyframes` → 오너 검토 후 `story approve`.
   - `story render` → `story voiceover`(선택) → `story qc`(2x2 컨택트 시트 검수, 드리프트 씬만 `--scene N --force` 재렌더).
   - `story assemble --bgm <path> --subtitle-style <style>` (컷 노출 보정 + 20fps 프레임 적응형 키네틱 자막 + `-14 LUFS`).

---

## 레시피 4 — 코드 단독 스택 (Python · Motion Canvas · Remotion · Three.js · Blender)

수식·알고리즘·CSV 차트·코드 튜토리얼·3D CG처럼 절차적 정확성이 핵심일 때 써요.

1. **스펙 고정**: 바이블에서 해상도(`1920x1080` / `1080x1920` / `1080x1080`), FPS(24 또는 30), 팔레트, 세이프존을 상수 파일(`theme.ts` / `config.py`)로 분리해요.
2. **결정적(Deterministic) 프레임 렌더**: 실시간 시계(`requestAnimationFrame`, `Math.random()`) 대신 `t = frame / fps`와 고정 시드로 PNG 시퀀스(`frames/f_%04d.png`)를 출력해요.
3. **3프레임 사전 확인**: 전체 렌더 전 시작·중간·끝(예: 1%, 50%, 99%) 3프레임만 먼저 렌더해 `read_file`로 구도·폰트·세이프존을 검증해요.
4. **인코딩**:
   ```bash
   ffmpeg -y -framerate 30 -i frames/f_%04d.png -i audio.wav \
     -c:v libx264 -pix_fmt yuv420p -crf 18 -c:a aac -b:a 192k -shortest out.mp4
   ```

---

## 공통 시각 · 오디오 QC 체크리스트

### 1. 시각 QC (전달 전 필수)
- **1fps Strip 추출**:
  ```bash
  ffmpeg -y -i out.mp4 -vf "fps=1,scale=480:-1" strip/f%02d.png
  ```
- **3프레임 육안 점검**: 최소 시작(0~1초 훅)·중간(핵심 전개)·끝(마무리/CTA) PNG를 `read_file`로 직접 열어 확인해요.
- **불합격 조건(즉시 수정)**:
  - 깨진 한글/AI 괴문자, 두부(`□`) 폰트 폴백, 어절 중간 끊김
  - 9:16 우측 버튼(15%) 또는 하단 캡션(22~24%) 영역에 자막·핵심 요소 겹침
  - 컷 간 급격한 화풍·캐릭터 얼굴·노출 드리프트
  - 첫 1.5초 정지 화면(훅 부재) 또는 블랙/프리즈 프레임
  - `yuv420p` 미적용(일부 모바일·SNS 재생 불가)

### 2. 오디오 마감 기준 (`-14 LUFS`)
- **목표 음압**: 통합 라우드니스 `-14 LUFS`, 트루 피크 `-1.5 dBTP`, 다이나믹 레인지 `LRA 11`:
  ```bash
  ffmpeg -y -i mixed.mp4 -c:v copy \
    -af "loudnorm=I=-14:TP=-1.5:LRA=11" -c:a aac -b:a 192k final.mp4
  ```
- **믹싱 밸런스**: 나레이션/보컬이 명료하게 앞단에 서고, 발화 구간 BGM은 `-18 ~ -22 dB` 덕킹해요. 전환 효과음(SFX)은 과도한 클리핑 없이 피크 `-6 dB` 이하로 억제해요.
