# 코드 영상 `STYLE.md` 스타일 팩 5종 (Opus `lemo-opuscar` / `opus-video-skills` 반영)

`code-*` 스택(`code-remotion`, `code-motion-canvas`, `code-python`, `code-threejs`, `code-blender`)으로 영상을 제작할 때 프로젝트 루트에 `STYLE.md` 1개를 먼저 고정해 씬 간 색감·타이포·이징·카메라 드리프트를 차단해요.

## 공통 결정론 계약 (전 팩 필수)

- **순수 시간 함수**: 모든 상태는 `t = frame / fps` (또는 정수 `frame`)의 순수 함수로만 계산해요. `requestAnimationFrame`, `Date.now()`, `performance.now()`, 비시드 `Math.random()` 금지.
- **이징 & 물리**: `linear`/`ease` 일괄 적용 금지. `video.ts motion curve`의 `spring`, `anticipation`, `overshoot`, `breathe`, `stagger` 값을 사용해요.
- **깊이 3레이어**: 원경(배경·그레인) / 중경(주 오브젝트·콘택트 섀도) / 전경(타이포·스캔·하이라이트)을 분리하고, 다크 캔버스 탁한 `drop-shadow` 금지.
- **한글 타이포**: `word-break: keep-all`, 행당 16자 이내, 2줄 이하, 대비 `>= 4.5:1`, 프레임 0 전 폰트 로드 완료.

---

## 팩 1. Kinetic Editorial (에디토리얼 키네틱 타이포 · 매거진 해설)

- **적합 스택**: `code-remotion`, `code-motion-canvas`, `reelforge`
- **팔레트 (1 베이스 + 1 잉크 + 1 액센트)**:
  - Canvas `#F6F3EC` (웜 페이퍼) · Surface `#EAE4D7` · Ink `#151515` · Muted `#5C574F` · Accent `#D94626` (버밀리온 1색만)
- **타이포그래피**: 헤드라인 `Pretendard Black` / `Paperlogy 800` (자간 `-0.03em`, 행간 `1.08`), 본문 `Pretendard Medium` (자간 `-0.01em`, 행간 `1.38`), 수치 `Tabular-nums` 고정폭.
- **이징·모션**: 진입 `spring(stiffness=210, damping=20)` + 0.06s 스태거, 마스크 와이프 `cubic-bezier(0.22, 1, 0.36, 1)`, 퇴장 0.18s 빠른 슬라이드 아웃.
- **카메라 문법**: 2D 프레이밍 줌(1.00 → 1.04)과 룰-오브-서드 앵커 시프트, 미세 종이 그레인(`opacity 0.08`) 유지.

---

## 팩 2. Isometric 3D Tech Promo (아이소메트릭 제품·아키텍처 프로모)

- **적합 스택**: `code-threejs`, `code-blender`(외부 GLB/`cad-mesh` 임포트 전용), `code-remotion`(`@remotion/three`)
- **팔레트**:
  - Canvas `#0B1020` (딥 네이비) · Grid `#1E293B` · Primary `#F8FAFC` · Accent `#38BDF8` (시안) · Highlight `#F59E0B` (포인트 10% 이하)
- **타이포그래피**: 기하 산세리프 `Pretendard Bold` + 코드/스펙 `JetBrains Mono` (라벨 대문자 자간 `+0.08em`).
- **이징·모션**: 아이소메트릭 정사영(`35.264°` 피치, `45°` 요) 기반 부품 분해/조립 `overshoot(amount=0.12)`, 데이터 패킷 펄스 1.2s 주기.
- **카메라 문법**: 샷당 1개 주 무브만 허용(예: 천천히 `orbit 18°` 또는 `dolly-in 8%`), 키 라이트 45° + 쿨 림라이트 + 바닥 콘택트 AO.

---

## 팩 3. Illustrated Parallax (일러스트 2.5D 패럴랙스 · 감성 에세이/스토리)

- **적합 스택**: `hybrid-flow-remotion`(`video.ts compose`), `code-remotion`, `code-blender`(2.5D 카메라 투영)
- **팔레트**:
  - Warm Dusk `#1C1924` · Sky `#F4B886` · Midground `#4E5D73` · Cream Text `#FFF8EE` · Accent `#E86F51`
- **타이포그래피**: 내레이션 자막 `Pretendard SemiBold` + 하단 스크림(`--scrim-bottom 0.35`), 챕터 타이틀 세리프/명조 포인트.
- **이징·모션**: 3~5개 Z-depth 평면 차등 이동(원경 `0.2x`, 중경 `1.0x`, 전경 `1.6x`), 캐릭터 `breathe(period=3.4s, amplitude=0.02)` + 눈깜빡임(2.8~4.5s) + `energyCurveSmooth` 립싱크.
- **카메라 문법**: 느린 돌리 인/아웃 또는 수평 패럴랙스 드리프트, 샷 경계 `fade`/`dissolve`는 전체 경계 35% 이하로 절제.

---

## 팩 4. Data Storyboard (데이터 스토리보드 · 금융·리서치·지표 브리핑)

- **적합 스택**: `code-python`(matplotlib/Manim), `code-remotion`, `code-motion-canvas`
- **팔레트**:
  - Light 모드: Canvas `#FFFFFF` · Grid `#E5E7EB` · Ink `#111827` · Accent `#2563EB` · Alert `#DC2626`
  - Dark 모드: Canvas `#0F172A` · Grid `#1E293B` · Ink `#F1F5F9` · Accent `#22C55E` · Alert `#F97316`
- **타이포그래피**: 수치/축 라벨 `Tabular-nums` 필수, 핵심 숫자 1개만 화면 30%+ 비중으로 강조, 단위·출처 하단 1줄 고정.
- **이징·모션**: 숫자 카운트업 `ease-out-expo` + 비트 펀치(`±120ms` 내 스케일 `1.03`), 그래프 선 `stroke-dashoffset` 드로우-온.
- **카메라 문법**: 정적 앵커 위 주목 영역만 스포트라이트 줌(1.0 → 1.12) + 비강조 시리즈 `opacity 0.25` 디밍.

---

## 팩 5. Painted / Ink Motion (수채·먹선·그림책 질감 모션)

- **적합 스택**: `code-python`(Pillow/pycairo/skia 페인터리), `code-motion-canvas`, `hybrid-flow-remotion`
- **팔레트**:
  - Hanji `#F4EFE6` · Charcoal Ink `#1F2421` · Indigo `#2B4C7E` · Moss `#5B7A5A` · Vermilion Seal `#C84B31`
- **타이포그래피**: 제목 서예/명조 계열, 본문 `Pretendard Regular`, 여백 35%+ 확보해 여백의 미 유지.
- **이징·모션**: 12fps 또는 24fps 스텝 질감(2s on twos 느낌의 `Math.floor(frame / 2)` 보일링 라인), 붓획 드로우-온 + 종이 결 오버레이.
- **카메라 문법**: 느린 두루마리 횡스크롤 또는 천천히 열리는 구도, 급격한 디지털 글리치/네온 전환 금지.

---

## 팩 6. Flat 2D Limited Rhythm (보편적 플랫 2D 그래픽 모션 — 설명·브리핑·스토리·음악 MV)

- **적합 스택**: `code-remotion` (`video.ts flat2d init|lint|qa` + `sprite normalize` + `sync --rhythm`)
- **프리셋**: `flat-cel` (Warm Cream `#F6EFE2` + Cobalt `#2051B5` + Vermilion `#E34A2D` + Ink `#1E1D24`) · `doodle` (Sketch Cream `#FBF7EC` + Marker Blue `#2F66D0` + Red Pen `#DF473C` + Ink `#23222A`). 컴포넌트 내 원시 Hex 금지, `ColorToken`만 사용해요.
- **타이포그래피**: `Pretendard Black` Z-depth 헤드라인, `tabular-nums` 수치 카운터, 잉크 외곽선+하드 오프셋 그림자 콜아웃(글라스모피즘·PPT 슬라이드 배제).
- **이징·모션**: 캐릭터·그레인은 `stepFrame(..., 12)` 리미티드 스텝 + 2~4f follow-through, 카메라는 30/60fps 부드러운 2D 이동(킥/큐 줌 펀치·더치 틸트·휩 팬). 무음·보이스오버·음악 비트 모두 지원해요.
- **카메라 문법**: 설명 씬(`host-left`/`host-right`/`none` + 포커스 줌), 스토리 씬(실루엣 전환), 음악 씬(`center` + 1→2→4 클론 스택 + 팔레트 플립). 상세 규격은 `references/code-stacks/flat2d-rhythm.md` 참고.

---

## 씬 단위 Vision 자가비평 & 비트 적중 체크리스트

풀 렌더 전 각 씬(또는 파일럿 샷)에서 2~9장의 대표 프레임(Blender 0°/90°/180°/270° 턴테이블, Manim `-ql` 키프레임, Remotion 스틸, 2.5D 시작/중간/끝)을 컨택트 시트로 묶어 `read_file` 1회로 검수해요.

```bash
bun {repo}/features/video-direction/bin/video.ts critique contact-sheet \
  --inputs f0.png,f90.png,f180.png,f270.png --out scene01-sheet.png --json

bun {repo}/features/video-direction/bin/video.ts critique beat-check \
  --sync sync-map.json --video scene01.mp4 --tolerance-ms 120 --json
```

1. **겹침·클리핑**: 텍스트-오브젝트 충돌, 프레임 가장자리 잘림, 한글 두부(`□`) 여부.
2. **세이프존**: 쇼츠/릴스 상단 14% · 하단 22% · 우측 15% 여백 침범 여부.
3. **팔레트·대비**: `STYLE.md` 지정 1액센트 규칙 준수, 본문 대비 `>= 4.5:1`.
4. **비트 적중**: `critique beat-check` `hitRatio >= 0.65` (`tight >= 0.85`), `missedBeats` 구간 모션 키프레임 보정.
