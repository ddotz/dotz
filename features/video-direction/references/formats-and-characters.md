# 디자인 형식 5종 · 캐릭터 5종+없음 · 세이프존 · 한글 자막 규격

## 1. 디자인 형식 5종 (`format`)

| ID | 이름 | 핵심 구성 | 적합 콘텐츠 | 기본 캐릭터 / 스택 |
|---|---|---|---|---|
| `character-story-mv` | 캐릭터 스토리·뮤비형 | Flow 레이어·컷아웃 기반 2.5D 캐릭터 연기·리듬 씬 전환 중심 | 동요·뮤비, 캐릭터 단편, 스토리 쇼츠 | `hybrid-ai-code`·`mascot-overlay` / `hybrid-flow-remotion`(기본)·`flow-studio`(히어로 컷) |
| `host-explainer` | 호스트·설명형 | 한쪽 진행자/마스코트 + 본 영역 자료·도표·코드 | 강의, 지식 해설, 뉴스·리뷰 브리핑 | `mascot-overlay`·`svg-rig` / `hybrid-flow-remotion`·`hybrid-flow-reelforge` |
| `kinetic-infographic` | 키네틱 타이포·인포그래픽형 | 굵은 타이포, 숫자 카운트업, 도표·트랜지션 | 지식 쇼츠, 리포트, 수식·코드 설명, 기능 소개 | `none` / `reelforge`·`code-motion-canvas`·`code-remotion`·`code-python` |
| `live-motion-overlay` | 실사+모션 오버레이형 | 실사/Flow 레이어 위 2.5D 모션·로워서드·콜아웃·단어 자막 | 브이로그, 제품 리뷰, 인터뷰, 다큐·브랜드 필름 | `none`·`mascot-overlay` / `hybrid-flow-remotion`·`code-remotion` |
| `illustrated-essay` | 일러스트·에세이형 | Flow `layers` 통일 화풍 삽화 + 2.5D 패럴랙스 카메라·자막 | 오디오북, 에세이, 역사·인문, 동화 | `hybrid-ai-code`·`none` / `hybrid-flow-remotion`(기본)·`hybrid-flow-reelforge` |

## 2. 캐릭터 표현 5종 + 없음 (`characterMode`)

| ID | 이름 | 제작 방식 | 강점 | 주의점 |
|---|---|---|---|---|
| `mascot-overlay` | 2D PNG 컷아웃 | `flow.ts generate --kind image --transparent` 표정·포즈 3~5장 RGBA PNG → 코드 호흡·립싱크 | 최고 속도, 정체성 100% 고정, 자료 공존 | 과한 바운스 금지(미세 호흡·발화 반응), 조명·선 톤 통일 |
| `svg-rig` | SVG/벡터 리깅 | 머리·눈·입·팔 SVG 파츠를 Motion Canvas/Remotion/HTML로 이징 제어 | 무한 해상도, 극경량, 1프레임 박자 제어 | 플랫·만화풍 적합, 선 굵기·팔레트 상수 통일 |
| `ai-keyframe-i2v` | AI 키프레임+I2V | `flow.ts world`+`character` 턴어라운드 잠금 → `story keyframes` → `story render` | 풍부한 연기·표정·카메라워크 | 화면 내 텍스트 금지, 컷 간 노출·색온도·비율 드리프트 QC |
| `hybrid-ai-code` | AI 비주얼+코드 합성 | Flow 캐릭터·배경·컷아웃 + Remotion/ReelForge 가사·도표·자막·박자 합성 | AI 화풍 + 코드 텍스트·박자 정밀도 | 프롬프트 단계부터 자막·도표 여백 확보 |
| `3d-cg` | 3D 캐릭터 CG | Three.js/R3F(실시간 로우폴리·셀셰이딩) 또는 Blender EEVEE/Cycles | 360도 카메라, 일관 조명·질감, 자산 재사용 | 모델링·렌더 비용 큼 → 저해상도 3프레임 사전 검증 |
| `none` | 캐릭터 없음 | 타이포·도표·실사·풍경·오브젝트 중심 | 메시지 집중, 제작·수정 빠름 | 정적 슬라이드 금지(씬당 시각 이벤트 >=1) |

## 3. 플랫폼별 비율 · 해상도 · 세이프존 (`safeMargins`)

`video.ts qc`는 상·하(빨강), 좌·우(주황) 금지 영역과 이중 대비 내부 안전선(검정+연두)을 `qc-contact-sheet.jpg`·`qc-start/mid/end.jpg`에 오버레이해요.

| 플랫폼 | 비율 | 해상도 | `top` | `bottom` | `left` | `right` | UI 회피 메모 | 자막 행당 글자 |
|---|---|---|---|---|---|---|---|---|
| `youtube` | `16:9` | `1920x1080` | 5% | 12% | 5% | 5% | 플레이어 바·CC 자막 | 18~24자 (<=2줄) |
| `shorts` | `9:16` | `1080x1920` | 14% | 22% | 6% | 15% | 상단 헤더·우측 액션·하단 제목/오디오 | 10~14자 (<=2줄) |
| `reels` | `9:16` | `1080x1920` | 14% | 24% | 6% | 15% | 상단 헤더·우측 아이콘·하단 계정/캡션 | 10~14자 (<=2줄) |
| `square` | `1:1` | `1080x1080` | 8% | 14% | 8% | 8% | 사방 여백·하단 자막 밴드 | 14~18자 (<=2줄) |

- 9:16 핵심 텍스트·CTA·얼굴: **세로 14%~76%(릴스 74%), 가로 6%~85%** 내부 배치.
- 16:9 `host-explainer` 마스코트: 좌/우하단 18~24% 폭, 하단 12% 자막 밴드 위로 띄움.

## 4. 한글 자막 가독성 기준

- **줄바꿈**: CSS/HTML은 `word-break: keep-all; overflow-wrap: break-word;` 필수.
- **대비**: 본문 `>= 4.5:1`, 대형 헤드라인 `>= 3:1`. 밝고 복잡한 배경 위엔 stroke 또는 반투명 스크림(`rgba(0,0,0,0.55)`).
- **읽기 속도**: 초당 4~5음절(10~12자 이내).
- **강조**: 화면당 강조색 1종(`#FFE600` 등), 핵심 1~2어절만.
- **폰트**: 상업 무료 한글 폰트(Pretendard, Paperlogy, Gmarket Sans, Noto Sans KR) 명시(두부 `□` 방지).
- **`output-design` 경계**: `keep-all`·대비 기준은 공유하되, 웹 UI 모션 시간 제한(`300ms` 초과 금지·`scale(0)` 금지 등)은 영상 씬에 미적용.

## 5. 3-Tier 캐릭터 상용 돌파 전략 (스티커 느낌 극복 · 표정 연기 일관성)

2D 정지 컷아웃의 단순 바운스 한계를 넘기 위해 콘텐츠 난이도·예산에 맞춰 3개 Tier를 조합해요.

| Tier | 구성 | 적용 구간 | 상용 필수 체크포인트 |
|---|---|---|---|
| **Tier 1: 헤드 앵커 레이어드 리깅 (`layered-rig`)** | `flow.ts generate --transparent` 동일 헤드 앵커 표정 세트(눈·입·눈썹 분리 또는 프레임 정렬 스왑) + Remotion/Motion Canvas 합성 | 해설·강의·쇼츠 호스트·가사 뮤비 기본 샷 | `grounding.headAnchorLocked: true`, **자연 눈 깜빡임 2.8~4.5초 주기**, `energyCurveSmooth` 바이짐 립싱크, 배경 광원 맞춘 **림라이트·콘택트 그림자 접지**(외곽 흰 후광 금지) |
| **Tier 2: 감정/클라이맥스 AI 연기 컷인 (`ai-acting-cutin`)** | Flow I2V / FLF2V(`first-last-frame`) + 턴어라운드/7축 불변 토큰(`detailSpec`) 잠금 연기 컷을 Tier 1 사이에 혼합 | 후렴·감정 전환·행동 클라이맥스(<=6초/컷) | 6초 초과 시 `first-last-frame`/`prev-last-frame` 분할 앵커 필수(`VD-CHAR-002`), Tier 1과 **공통 색보정(`fx finish`/LUT)**으로 노출·채도 튐 차단(`shot_continuity`) |
| **Tier 3: 3D 리깅 CG (`3d-rig`)** | Three.js/R3F 또는 Blender EEVEE/Cycles 3점 조명·PBR 셰이더·블렌드셰이프 | 360도 카메라·장기 시리즈 마스코트·공간 연출 | 키/필/림 3점 조명 + 매트·거칠기 PBR 맵(플라스틱 광택 차단), 저해상도 3프레임 PNG 사전 검수 |

## 6. On-Model 표정 강도 규칙 (`expressionRange` & 7종 프리셋)

- **기본값 `natural`**: 바이블 `--expression-range subtle|natural|expressive` (기본 `natural`) + `--character-detail "<7축 요약>"`로 7축 불변 디테일(`proportions`·`hair`·`eyes`·`skinOrSurface`·`outfitDetails`·`signatureProps`·`lineworkOrRender`)을 고정해요.
- **On-Model 7종 프리셋 (`ON_MODEL_EXPRESSION_PRESETS`)**:
  - `neutral`(기본 무표정) · `warm_smile`(따뜻한 미소) · `gentle_laugh`(자연스러운 웃음) · `singing_open`(노래·발성 오픈) · `curious_focus`(호기심·집중) · `soft_surprise`(부드러운 놀람) · `eyes_closed_blink`(눈 감음·깜박임)
- **디자인 붕괴 금지 (`VD-CHAR-003`)**: 두상 실루엣·머리-몸 비율·눈 간격·헤어 볼륨·의상 카라는 100% 고정하고 **눈썹·눈꺼풀·입꼬리 변화만 허용**해요. `exaggerated screaming jaw`, `bulging eyes`, `caricature distortion`, `super deformed`, `chibi` 같은 과장 붕괴 지시는 자동 경고·차단해요.
