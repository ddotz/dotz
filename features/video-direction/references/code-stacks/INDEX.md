# 코드 영상 스택 5종 색인 (Python · Motion Canvas · Remotion · Three.js · Blender)

요청 문장에서 적합한 코드 스택·세부 스타일(총 34종)을 골라 **해당 스택 파일 1개만 로드**해요. 각 파일은 대표 특징·기본 프롬프트 틀 + 세부 스타일 조각("스타일:"/"구현:" 교체)으로 구성돼요(수고·시간은 10초 1080p 대략치).

## 스택별 상세 파일 (34개 스타일)

- `python.md` (`code-python`, 7종): Manim Community, ManimGL, Manim+VoiceOver, matplotlib 차트, 페인터리(numpy·Pillow·pycairo·skia), Pyxel/pygame 픽셀아트, py5/vsketch 제너러티브
- `motion-canvas.md` (`code-motion-canvas`, 7종): 만화풍 플랫 벡터, 코드 블록 diff, LaTeX 수식, 레이아웃 인포그래픽, 나레이션 싱크, 다이어그램·선 그리기, 셰이더 배경
- `remotion.md` (`code-remotion`, 7종): 웹 모션그래픽·타이포, TikTok 숏폼 자막, 데이터 템플릿 대량 생산, Lottie 합성, `@remotion/three` 3D 삽입, `@remotion/skia`, 오디오그램·파형
- `flat2d-rhythm.md` (`code-remotion` 프리셋, `flat-cel` | `doodle`): **보편적 플랫 2D 그래픽 모션 엔진** — 설명·브리핑·스토리·쇼츠·음악 MV 공통 (`flat2d init|lint|qa`, `sprite normalize`, `sync --rhythm`, 5-Layer Z-depth)
- `threejs.md` (`code-threejs`, 7종): 네온 bloom, 카툰 셀셰이딩, 로우폴리, 파티클·셰이더 아트, 실사 PBR 제품 뷰, 픽셀·하프톤 후처리, React Three Fiber
- `blender.md` (`code-blender`, 에셋 임포트·2.5D 투영 권장 + 절차적 3D): Image-to-3D GLB 조명·카메라, Flow 레이어 2.5D 카메라 투영, 외부 CAD/리그 제품 턴테이블 (**승인 에셋 권장 · 미명시 절차적 씬은 `VD-BLENDER-001` warn 안내**)

## 한눈에 비교 (5종 스택)

| 요소 | Python (페인터리) | Motion Canvas | Remotion | Three.js | Blender |
|---|---|---|---|---|---|
| 스타일 | 2D 페인터리·종이 질감 | 2D 플랫 벡터·만화풍 | HTML/CSS/SVG 웹 모션 (`three`/`skia` 결합) | 실시간 스타일라이즈드 3D | 오프라인 장난감/실사 CG |
| 하늘·배경 | 파랑 그라데이션 + 거친 grain | 단색 + 띠 그라데이션 | CSS 그라데이션·카드 UI·클립 합성 | gradient + 지평선 haze | gradient + 따뜻한 지평선 빛 |
| 구름·오브젝트 | 2~3단 posterize 음영(보라/회색) | 굵은 검정 외곽선 + 크림 단색 | SVG·Lottie·React·차트 카드 | 작은 구 수십 개 뭉침 | metaball 매끈한 덩어리 + AO |
| 풀/언덕·배치 | 붓터치 풀 + 흰 꽃씨 점 | 3톤 띠 언덕 + 점 꽃 | Flexbox/Grid + `<Sequence>` | instancing 풀 + 꽃 점 | 촘촘한 hair/Geometry Nodes 풀 |
| 외곽선 | 없음(질감 구분) | 굵은 검정 외곽선 | CSS border·SVG stroke | 없음(셀셰이딩 시 별도) | 없음(NPR 시 Freestyle/Solidify) |
| 궤적·효과 | 흰 분필선 호, 속도·집중선 | 점선 draw-on, 효과 글자, confetti | `TransitionSeries`, Lottie, Whisper 자막 | neon trail + bloom, sparkle | 굵은 흰 튜브 비행운, 빛 중심 |
| 깊이/카메라 | 2D 레이어 parallax | 평면 2D 레이어 | 2D 웹 (`@remotion/three` 3D) | 진짜 3D 원근·카메라 | 진짜 3D, 낮은 광각 카메라 |
| 움직임/easing | 필름 grain 지글거림 | 탄성(`easeOutElastic`)·overshoot | `useCurrentFrame`+`spring`/`interpolate` | 매끈한 이동 + 빛 | 묵직한 시네마 카메라 |
| 특징 포인트 | 종이 grain·포스터 음영 | 외곽선·easing·효과 글자 | 웹 UI·zod 대량 자동화 | bloom neon·구 구름 | metaball·튜브·털 풀 |

## 원하는 느낌 → 추천 스택·스타일 (24행)

`결정:` 카드 구성 시 아래 표에서 1순위를 맨 앞에 두고 `video.ts env`로 도구 설치 여부를 확인해요.

| 원하는 느낌 | 1순위 (스택 · 스타일) | 대안 | 이유 |
|---|---|---|---|
| 칠판/수식 설명 | Python · 칠판 수식 설명 (Manim Community) | Motion Canvas · LaTeX 수식 설명 | 수식 변형 최강 |
| 3b1b 같은 수학 영상 | Python · 3Blue1Brown 원조 느낌 (ManimGL) | Python · 칠판 수식 설명 | 원조 도구, 3D 회전 |
| 나레이션 붙은 강의 | Python · 나레이션이 붙은 설명 영상 | Motion Canvas · 나레이션 싱크 설명 영상 | 대본으로 음성·타이밍 자동 |
| 코드 튜토리얼 | Motion Canvas · 코드 블록 애니메이션 | Remotion · 웹 모션그래픽·타이포 | 코드 diff 기본 지원 |
| 구조도·흐름도 | Motion Canvas · 다이어그램·선 그리기 | Python · 칠판 수식 설명 | 선 draw-on·노드 연결 |
| 숏폼 자막 영상 | Remotion · 숏폼 자막 영상 (TikTok 스타일) | - | 공식 템플릿 + Whisper |
| 데이터 차트 | Python · 데이터 차트 애니메이션 (matplotlib) | Remotion · 데이터로 찍어내는 템플릿 영상 | CSV→영상 직행 |
| 같은 틀 대량 생산 | Remotion · 데이터로 찍어내는 템플릿 영상 | - | props 배치 렌더(라이선스 확인) |
| 인포그래픽 모션 | Motion Canvas · 레이아웃 기반 인포그래픽·슬라이드 | Remotion · 웹 모션그래픽·타이포 | 자동 배치·순차 등장 |
| 키네틱 타이포·제품 2D | Remotion · 웹 모션그래픽·타이포 | Remotion · Lottie 애니메이션 합성 | CSS·웹폰트·전환 활용 |
| 귀여운 만화풍 설명 | Motion Canvas · 만화풍 플랫 벡터 | Remotion · Lottie 애니메이션 합성 | 외곽선·튀는 easing·효과 글자 |
| 팟캐스트 클립 | Remotion · 오디오그램·팟캐스트 파형 | Remotion · 숏폼 자막 영상 | 공식 템플릿 |
| 로우폴리 3D | Three.js · 로우폴리 | Blender · 외부 GLB 임포트 | flatShading 초경량 |
| 카툰 셀셰이딩 3D | Three.js · 카툰 셀셰이딩 3D | Flow 에셋 + 2.5D 합성 (`hybrid-flow-remotion`) | 속도·안정성 우위 |
| 장난감 3D 캐릭터 | Flow 에셋 + 2.5D 합성 (`hybrid-flow-remotion`) | Three.js / Blender(Image-to-3D GLB 임포트 권장 · 절차적 씬 `warn`) | 승인 에셋 기반 권장(`VD-BLENDER-001`) |
| 실사 제품 렌더 (CAD/GLB 보유 시) | Blender · 외부 CAD/GLB 스튜디오 턴테이블 | Three.js · 실사 PBR 제품 뷰 | 승인된 GLB/CAD 메쉬 권장(`VD-BLENDER-001`) |
| 영화 같은 시네마틱 컷 | Flow 에셋 + 2.5D 카메라 투영 (`hybrid-flow-remotion`) | Blender · 2.5D 카메라 투영 / Flow 히어로 컷 | 레이어 투영으로 일관성 유지 |
| 3D 로고·추상 3D | Three.js · 파티클·셰이더 아트 | Remotion · 3D 삽입 / Blender(외부 SVG·메쉬 임포트) | 빠른 WebGL/임포트 기반 |
| 네온·에너지 효과 | Three.js · 스타일라이즈드 + 네온 bloom | Three.js · 파티클·셰이더 아트 | bloom 후처리 강점 |
| 2D 손그림 애니 | Flow 에셋 + 2.5D 합성 (`hybrid-flow-remotion`) | Python · 그림책 페인터리 직접 그리기 | Flow 일러스트+2.5D 패럴랙스 |
| 그림책·종이 질감 | Python · 그림책 페인터리 직접 그리기 | Flow 에셋 + 2.5D 합성 (`hybrid-flow-remotion`) | 픽셀 단위 질감 제어 |
| 픽셀아트 | Python · 픽셀아트·레트로 게임 (Pyxel, pygame) | Three.js · 레트로 픽셀·하프톤 후처리 | 2D Python / 3D Three.js |
| 파티클 아트 | Three.js · 파티클·셰이더 아트 | Python · 제너러티브 아트·크리에이티브 코딩 | GPU 수만 입자 |
| 제너러티브·추상 루프 | Python · 제너러티브 아트·크리에이티브 코딩 | Three.js · 파티클·셰이더 아트 | seed 고정 규칙 기반 |

## 고르는 법

- **설명·튜토리얼·나레이션 2D** → `motion-canvas.md` (외곽선·easing·코드 블록)
- **데이터 대량 템플릿·숏폼 자막** → `remotion.md` (React 배치 자동화, 기업 라이선스 확인)
- **수식·차트·그림책·픽셀·제너러티브** → `python.md` (Manim/matplotlib/Pillow·pycairo/Pyxel/py5)
- **빠른 3D·네온·웹 공유** → `threejs.md` (프레임 고정 렌더 직접 구현)
- **외부 GLB/CAD 제품·2.5D 카메라 투영·절차적 3D** → `blender.md` (**승인 에셋 소스 권장 · 미명시 절차적 `bpy` 씬은 `VD-BLENDER-001` warn + 3프레임 사전 검수**)
- 일반 캐릭터·에세이·스토리 영상은 3D 모델링 대신 `hybrid-flow-remotion`(Flow 에셋 + `video.ts compose` 2.5D 엔진)을 기본으로 써요.
