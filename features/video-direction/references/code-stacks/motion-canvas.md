# Motion Canvas (`code-motion-canvas`)

#### 대표 특징 · 방식 · 주의 · 비용
- **특징·방식**: 2D 하이브리드 스테이지(Flow 일러스트 배경 패럴랙스 + 투명 2D 캐릭터 컷아웃 + 실시간 `chroma12` 벡터 건반·오선지 draw-on)와 플랫 벡터 만화 모션(`easeOutElastic`/`easeOutBack`, `squashStretch`, 통일 외곽선 `OUTLINE_WIDTH`, 점선 draw-on `end: 0→1`).
- **무인 결정론 렌더(기본)**: `video.ts mc init` + `video.ts sync --spectral` + `render-aside.ts` 조합으로 로컬 `Bun.serve` + `aside repl` 백그라운드 탭에서 `t = frame / fps` 결정론 프레임 캡처 후 `ffmpeg libx264 yuv420p`로 인코딩해요. 수동 에디터 RENDER 버튼 클릭·Playwright·`Google Chrome.app` 사용을 금지해요(`browser-aside-only`).
- **주의·비용**: 3D 미지원, Vite `makeScene2D` generator 작성 시 **`yield*` 누락 주의**(최다 실수). MIT 무료, 30초 1080p 기준 수십 초~1분대 렌더.

## 상용 무인 렌더 워크플로 (`mc init` + `sync --spectral` + Aside)

다른 곡·풀곡·포맷(YouTube 16:9 / Reels 9:16 / Shorts 9:16)으로 즉시 재사용하려면 `project.config.json` 한 파일만 교체해요.

```bash
# 1) 30fps 다대역(rms/bass/mid/high/onset/beatPhase) + 12반음 크로마(chroma12) 추출
bun features/video-direction/bin/video.ts sync <master.mp3> --fps 30 --spectral --out ./work/assets/sync-spectral.json

# 2) 상용 하이브리드 블루프린트 생성 (별칭: motion-canvas init)
bun features/video-direction/bin/video.ts mc init ./work \
  --preset comic-music --platform youtube --title "곡 제목" --audio assets/master.mp3 --json
# 세로 릴스/쇼츠는 --platform reels | shorts 만 바꿔 동일 에셋·싱크로 재생성

# 3) 사전 3프레임 파일럿 검수 (시작·중간·끝 PNG + 세이프존 디버그 옵션)
bun ./work/render-aside.ts --pilot --debug-safe-zone

# 4) 결정론 본편 무인 렌더 (Bun.serve → aside repl openTab → POST /frame/:idx → closeTab → ffmpeg libx264 yuv420p)
bun ./work/render-aside.ts --out ./work/out/final.mp4
```

- **생성 파일 구조**:
  - `project.config.json`: 곡 제목·부제·음원 경로·클립 구간(`clipStartSec`/`clipDurationSec`)·포맷(`youtube-16x9`|`reels-9x16`|`shorts-9x16`)·세이프존·배경/캐릭터 포즈 경로·섹션 타임라인·CTA 문구 단일 관리.
  - `theme.ts`: 통일 외곽선(`OUTLINE_WIDTH`), 팔레트 토큰, `easeOutElastic`·`easeOutBack`·`squashStretch`·`breathe` 결정론 커브.
  - `safe-zones.ts`: YouTube 16:9 · Reels 9:16 · Shorts 9:16 UI 가림 영역 상수 + 디버그 오버레이 렌더러.
  - `hybrid-stage.ts`: 배경 패럴랙스 + 투명 2D 캐릭터 조명·접지·포즈 탄성 스왑 + `chroma12` 2D 벡터 건반 + `end: 0→1` 5선 오선지·음표·빨간 플레이헤드.
  - `scene.html` + `render-aside.ts`: `window.__mcRenderFrame(idx)` 동기 프레임 렌더 + `aside repl` 백그라운드 탭 배치 캡처(`POST /frame/:idx`) + `finally { await closeTab(tab.id); }` 누수 차단.

## 2D 캐릭터 + 이미지 배경 통합 규칙 (스티커 붕 뜸 차단)

AI 컷아웃 PNG나 벡터 캐릭터를 Flow 일러스트 배경 위에 그대로 얹으면 즉시 초보 스티커 합성처럼 보여요. 아래 4가지를 필수 적용해요.

1. **외곽선 굵기 통일 (`OUTLINE_WIDTH`)**: 캐릭터·건반·오선지 카드·타이틀 배지의 선 두께를 `theme.ts` 단일 상수(`comic-music` 5px, `editorial-promo` 3px)로 통일해요. 배경과 캐릭터의 선 무게가 어긋나면 즉시 이질감이 생겨요.
2. **알파 프린지(흰 테두리) 제거**: 투명 PNG 추출 직후 경계 픽셀에 남은 흰색·회색 배경 오염(defringe/halo)을 어두운 외곽선 매팅 또는 1px 알파 침식으로 정리하고, `scene.html` 3프레임 파일럿 PNG를 `read_file`로 확대해 경계 흰 줄을 확인해요.
3. **접지 그림자 · 배경 조명색 틴트**: 캐릭터 발밑에 점프 높이에 반비례하는 타원형 **접지 그림자(contact shadow)**를 깔고, 배경의 주 조명색(`assets.lightTintHex`)으로 `source-atop` 저투명 틴트(10~18%)와 웜 림라이트를 입혀 공간에 자연스럽게 안착시켜요.
4. **섹션 전환 포즈 탄성 스왑**: 정지된 컷아웃 1장으로 30초를 버티지 말고, `idle`·`happy`·`singing`·`climax` 포즈를 섹션 경계·강한 온셋에서 `easeOutElastic` + `squashStretch`로 탄성 전환하고 유지 구간에도 `breathe()` 미세 호흡과 `beatPhase` 바운스를 유지해요.

## 음원·스코어 판매용 연출 패턴

- **2마디 오선지 draw-on + 빨간 플레이헤드**: 화면에 한 번에 2마디만 크게 노출하고, 도입부에서 오선지 5선이 `end: 0→1`로 그려진 뒤 비트에 맞춘 빨간 플레이헤드(`#E63946`)가 진행 위치를 선명하게 짚어요.
- **모바일 가독성 음표 크기**: 9:16 릴스/쇼츠에서 작은 오선지는 뭉개져 판독 불가예요. 오선 간격 최소 `18px` 이상, 음표 머리 가로 `22px` 이상, 크림 배경(`#FFFDF6`) 위 진한 잉크색(`#1E1B24`) 고대비(`>= 7:1`)를 유지해요.
- **실시간 `chroma12` 2D 벡터 건반**: `sync --spectral`의 30fps `chroma12[0..11]`과 `dominantPitchClass`를 2옥타브 벡터 건반에 직결해 눌린 건반이 4~6px 물리적으로 내려가고 포인트 색으로 발광하게 연출해요.
- **마스터링 음원 무훼손 원칙**: 음원·스코어 판매/홍보 영상에서는 원곡 마스터링의 다이내믹과 음색이 상품 자체예요. `audio.preserveMaster: true`를 지키고 **인위적 SFX(whoosh/pop/click) 덧씌우기나 과도한 재압축을 금지**해요.
- **16:9 · 9:16 세이프존 분리**:
  - `youtube-16x9` (1920x1080): 좌측 캐릭터 + 우측 2마디 오선지·건반 2단 배치(상 5% · 하 12% · 좌우 5% 여백).
  - `reels-9x16` (1080x1920): 상단 타이틀 배지 → 중앙 캐릭터 → 하단 오선지+건반 수직 스택(상 14% · 하 24% · 우측 15% UI 버튼 회피).
  - `shorts-9x16` (1080x1920): 상 14% · 하 22% · 우측 15% 가림 회피. 본 렌더 전 `--pilot --debug-safe-zone`으로 핵심 오선지·건반·CTA 침범 0건을 확인해요.

## 상용 아트 디렉션 자가비평 체크리스트 (초보 벡터 슬롭 차단)

`video.ts qc`는 **기술 위생(코덱·음압·블랙/프리즈·세이프존 외곽 활동)** 점수만 측정하며 `visualReviewStatus: "pending"`을 반환해요. 본편 전달 전 파일럿 3프레임과 `qc-contact-sheet.jpg`를 `read_file`로 직접 보고 아래 7항목을 통과시켜야 해요.

- [ ] **도형 슬롭 차단**: 단색 원·사각형만 나열한 빈 화면이 아니라 배경 일러스트·조명 깊이·시각 계층(전경/중경/배경)이 살아 있는가?
- [ ] **외곽선·팔레트 일관성**: 캐릭터·건반·오선지·배지가 `theme.ts` 외곽선 굵기와 3~4색 핵심 팔레트를 공유하는가?
- [ ] **알파 프린지·접지 합격**: 컷아웃 주변 흰 테두리 0건, 접지 그림자·림라이트·배경 색온도 틴트가 자연스러운가?
- [ ] **모바일 오선지·타이포 판독성**: 9:16 스마트폰 축소 화면에서도 오선지 음표·플레이헤드·한글 제목(`keep-all`)이 한눈에 읽히는가?
- [ ] **0프레임 정지 차단**: 인트로·간주·엔딩 어느 구간에도 정적 멈춤 없이 호흡·패럴랙스·건반/플레이헤드가 살아 움직이는가?
- [ ] **마스터링 음원 무훼손**: 원곡에 불필요한 합성 SFX가 섞이지 않았고, 컷 전환과 `chroma12` 건반 반응이 0~1프레임 내 동기화됐는가?
- [ ] **플랫폼 UI 가림 0건**: `--debug-safe-zone` 오버레이에서 빨강/주황 가림 영역 안으로 제목·오선지·건반·CTA가 침범하지 않았는가?

## 스타일별 변형 템플릿 (Motion Canvas `makeScene2D` 병행)

### 1. 하이브리드 만화풍 뮤직·스코어 (기본 · `comic-music`)
- **개요·기술**: `video.ts mc init --preset comic-music` + `sync --spectral` + `hybrid-stage.ts`. 동요·건반 연주·오선지 스코어·캐릭터 IP 뮤비.
- **함정**: 배경 대비가 너무 강해 오선지·타이포 가독성이 떨어짐 → 하단 그라데이션 scrim + 크림 카드(`#FFFDF6`) 분리.
```text
- 구조: video.ts mc init ./work --preset comic-music --platform youtube|reels|shorts 로 생성 후 project.config.json의 배경·캐릭터 포즈 4종·sync-spectral.json·마스터 음원 경로를 연결.
- 연출: 섹션 전환마다 포즈 탄성 스왑(easeOutElastic + squashStretch), chroma12로 2옥타브 벡터 건반 실시간 점등, 2마디 오선지 end 0→1 draw-on + 빨간 플레이헤드.
- 검수: render-aside.ts --pilot --debug-safe-zone 3프레임 육안 확인 후 본편 무인 렌더.
```

### 2. 에디토리얼 프로모 · 인포그래픽 (`editorial-promo`)
- **개요·기술**: 다크 네이비 팔레트 + 얇은 3px 외곽선 + `Layout` 자동 배치 카드·낮은 스태거(`sequence(0.06, ...)`). 신곡 티저·기능 소개·요약 숏폼.
- **함정**: `Layout` 내부 자식 좌표를 직접 tween 금지 → 크기·간격·opacity로 연출.

### 3. 코드 블록 diff 애니메이션
- **개요·기술**: Motion Canvas `Code` 컴포넌트 줄 추가·삭제 diff + Lezer 문법 색칠. 개발 강의·리팩터링 비교.
- **함정**: 세로 영상 12~15줄 초과 시 가독성 급락 → 12줄 이내 분할, 강조 줄 외 opacity `0.4`.

### 4. LaTeX 수식 · 다이어그램 draw-on
- **개요·기술**: `Latex` 수식 tween, `Line`/`Spline`/`Ray` `end: 0→1` draw-on + `getPointAtPercentage` 점 이동.
- **함정**: 노드 좌표 하드코딩 금지 → ref 위치 시그널에 선 끝점 바인딩. 복잡한 항 변형은 `python.md`(Manim) 우선.

### 5. 나레이션 싱크 · 셰이더 배경
- **개요·기술**: `video.ts sync <audio> --fps 30 --out sync-map.json`의 `onsetsSec`·`speechSegments`로 `waitUntil('cue_id')` 타이밍을 사전 계산(비주얼 0~1f 선행). GLSL fragment shader 배경 부착 전 패키지 버전 지원 여부를 선확인하고 미지원 시 2색 그라데이션으로 대체.
- **참고**: [motion-canvas/examples](https://github.com/motion-canvas/examples), [Motion Canvas 공식 문서](https://motioncanvas.io/docs/)
