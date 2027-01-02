# 디자인 형식 5종 · 캐릭터 5종+없음 · 세이프존 · 한글 자막 규격

## 1. 디자인 형식 5종 (`format`)

| ID | 이름 | 핵심 구성 | 적합 콘텐츠 | 기본 캐릭터 / 스택 |
|---|---|---|---|---|
| `character-story-mv` | 캐릭터 스토리·뮤비형 | 캐릭터 연기·리듬 씬 전환 중심 | 동요·뮤비, 캐릭터 단편, 스토리 쇼츠 | `ai-keyframe-i2v`·`hybrid-ai-code` / `flow-studio`·`hybrid-flow-remotion` |
| `host-explainer` | 호스트·설명형 | 한쪽 진행자/마스코트 + 본 영역 자료·도표·코드 | 강의, 지식 해설, 뉴스·리뷰 브리핑 | `mascot-overlay`·`svg-rig` / `hybrid-flow-remotion`·`hybrid-flow-reelforge` |
| `kinetic-infographic` | 키네틱 타이포·인포그래픽형 | 굵은 타이포, 숫자 카운트업, 도표·트랜지션 | 지식 쇼츠, 리포트, 수식·코드 설명, 기능 소개 | `none` / `reelforge`·`code-motion-canvas`·`code-remotion`·`code-python` |
| `live-motion-overlay` | 실사+모션 오버레이형 | 실사/AI 컷 위 로워서드·콜아웃·단어 자막 | 브이로그, 제품 리뷰, 인터뷰, 다큐·브랜드 필름 | `none`·`mascot-overlay` / `hybrid-flow-remotion`·`flow-studio` |
| `illustrated-essay` | 일러스트·에세이형 | 통일 화풍 삽화 + 패럴랙스·은은한 카메라·자막 | 오디오북, 에세이, 역사·인문, 동화 | `ai-keyframe-i2v`·`none` / `flow-studio`·`hybrid-flow-reelforge` |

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
