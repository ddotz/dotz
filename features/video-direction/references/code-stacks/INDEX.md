# 코드 기반 영상 스택 5종 색인 (Python · Motion Canvas · Remotion · Three.js · Blender)

같은 장면이라도 어떤 코드 스택으로 렌더하느냐에 따라 화면 질감, 카메라 깊이, 움직임의 탄성, 렌더 속도, 대량 자동화 적합도가 완전히 달라져요. 이 색인은 코드 단독 스택 5종을 한눈에 비교하고, 요청 문장에서 바로 적합한 스택·세부 스타일과 개별 레퍼런스 파일로 연결해 줘요.

## 스택별 상세 파일 (필요한 스택 1개만 로드)

- `python.md` (`code-python`) — 7개 스타일: Manim Community, ManimGL, Manim+VoiceOver, matplotlib 차트, 페인터리(numpy·Pillow·pycairo·skia), Pyxel/pygame 픽셀아트, py5/vsketch 제너러티브
- `motion-canvas.md` (`code-motion-canvas`) — 7개 스타일: 만화풍 플랫 벡터, 코드 블록 diff, LaTeX 수식, 레이아웃 인포그래픽, 나레이션 싱크, 다이어그램·선 그리기, 셰이더 배경
- `remotion.md` (`code-remotion`) — 7개 스타일: 웹 모션그래픽·타이포, TikTok 숏폼 자막, 데이터 템플릿 대량 생산, Lottie 합성, `@remotion/three` 3D 삽입, `@remotion/skia`, 오디오그램·파형
- `threejs.md` (`code-threejs`) — 7개 스타일: 네온 bloom, 카툰 셀셰이딩, 로우폴리, 파티클·셰이더 아트, 실사 PBR 제품 뷰, 픽셀·하프톤 후처리, React Three Fiber
- `blender.md` (`code-blender`) — 6개 스타일: EEVEE 장난감 CG, Cycles 실사 시네마틱, 스튜디오 제품 턴테이블, Grease Pencil 2D 손그림, NPR 툰 셰이딩, Geometry Nodes 모션그래픽

> **읽는 법**: 각 파일의 앞부분에 대표 화면 특징과 기본 프롬프트 틀이 있고, 이어서 세부 스타일별 조각이 나와요. 세부 스타일 조각은 기본 프롬프트 틀의 "스타일:"/"구현:" 줄에 덧붙이거나 교체해 사용해요. 수고·렌더 시간은 10초 1080p 기준 대략치예요.

## 한눈에 비교 (5종 스택)

| 요소 | Python (페인터리) | Motion Canvas | Remotion | Three.js | Blender |
|---|---|---|---|---|---|
| 렌더링 스타일 | 2D 페인터리(그림책/구아슈 느낌), 종이 질감 | 2D 플랫 벡터, 만화풍 | HTML/CSS/SVG 웹 모션그래픽 (`@remotion/three`·`skia` 결합 가능) | 실시간 3D, 스타일라이즈드 | 오프라인 3D 렌더, 장난감 같은 깔끔한 CG |
| 하늘·배경 | 위로 갈수록 진해지는 파랑 + 거친 grain | 평평한 파랑 단색 + 띠 형태 그라데이션 | CSS 그라데이션·카드 UI·영상/이미지 클립 합성 | 부드러운 gradient, 지평선 쪽 옅은 haze | 깨끗한 gradient, 지평선 쪽 따뜻한 빛 |
| 구름·오브젝트 | 2~3단계 posterize 음영, 그림자가 보라/회색 | 두꺼운 검은 외곽선 + 크림색 단색, 간단한 얼굴 표현 | SVG 일러스트·Lottie·React 컴포넌트·차트 카드 | 작은 구 덩어리를 수십 개 뭉친 형태, 부드러운 음영 | metaball처럼 매끈하게 녹아 붙은 덩어리, 부드러운 AO 음영 |
| 풀/언덕·배치 | 붓터치 풀잎 + 흰 점(꽃씨) 흩뿌림 | 3톤 띠로 나눈 언덕 + 점 패턴 꽃 | Flexbox/Grid 레이아웃·`<Sequence>` 정밀 배치 | instancing된 풀잎 + 작은 꽃 점들 | 촘촘한 풀 털(hair particle 느낌), 원근감 있는 밀도 |
| 선/외곽선 | 없음(질감으로 형태 구분) | 굵은 검정 외곽선이 모든 요소에 | CSS border·SVG stroke 자유 제어 | 없음(셀셰이딩 시 별도 외곽선) | 없음(NPR 시 Freestyle/Solidify) |
| 궤적·효과 | 흐릿한 흰 분필선 호, 속도선, 집중선 | 노랑·검정 점선 draw-on, 만화 효과 글자, confetti | SVG/CSS 전환(`TransitionSeries`), Lottie, Whisper 단어 자막 | 파랗게 빛나는 neon trail + bloom, sparkle 입자 | 굵은 흰 튜브(연기 비행운), 형태와 빛 중심 |
| 깊이/카메라 | 2D 레이어 parallax | 2D 레이어(평면적) | 2D 웹 레이어 (`@remotion/three`로 3D 삽입) | 진짜 3D 원근, 카메라 이동 | 진짜 3D 원근, 낮은 카메라, 넓은 화각 |
| 움직임/easing | 부드럽지만 질감이 지글거림(필름 grain) | 탄성 easing(`easeOutElastic`), 튀는 overshoot | `useCurrentFrame()` + `spring()`·`interpolate()` 결정적 구동 | 물리적으로 매끈한 이동 + 빛 효과 | 묵직하고 매끈한 카메라형 움직임 |
| 도구 특징이 드러나는 곳 | 종이 grain, 포스터 같은 음영 | 외곽선 + easing 그래프 + 효과 글자 | 깔끔한 웹 UI·타이포·zod 파라미터 대량 자동화 | bloom neon, 구 덩어리 구름 | metaball 구름, 튜브 비행운, 털 같은 풀 |

## 원하는 느낌 → 추천 스택·스타일

`결정:` 카드 구성 시 요청 문장을 아래 표의 "원하는 느낌"에 대어 보고 1순위를 맨 앞에 둬요(사전에 `video.ts env`로 해당 도구 설치 여부를 함께 확인해요).

| 원하는 느낌 | 1순위 (스택 · 스타일) | 대안 | 한 줄 이유 |
|---|---|---|---|
| 칠판/수식 설명 | Python · 칠판 수식 설명 (Manim Community) | Motion Canvas · LaTeX 수식 설명 | 수식 변형 애니메이션이 가장 다듬어져 있음 |
| 3b1b 같은 수학 영상 | Python · 3Blue1Brown 원조 느낌 (ManimGL) | Python · 칠판 수식 설명 | 원조 도구, 3D 카메라 회전 |
| 나레이션 붙은 강의 | Python · 나레이션이 붙은 설명 영상 | Motion Canvas · 나레이션 싱크 설명 영상 | 대본만으로 음성·타이밍 자동 |
| 코드 튜토리얼 | Motion Canvas · 코드 블록 애니메이션 | Remotion · 웹 모션그래픽·타이포 | 코드 diff 애니메이션이 기본 기능 |
| 구조도·흐름도 | Motion Canvas · 다이어그램·선 그리기 | Python · 칠판 수식 설명 | 선 draw-on과 노드 연결이 쉬움 |
| 숏폼 자막 영상 | Remotion · 숏폼 자막 영상 (TikTok 스타일) | - | 공식 템플릿 + Whisper 자막 |
| 데이터 차트 | Python · 데이터 차트 애니메이션 (matplotlib) | Remotion · 데이터로 찍어내는 템플릿 영상 | CSV를 바로 영상으로 |
| 같은 틀 영상 대량 생산 | Remotion · 데이터로 찍어내는 템플릿 영상 | - | props만 바꿔 여러 개 렌더 (회사 규모별 라이선스 확인) |
| 인포그래픽 모션그래픽 | Motion Canvas · 레이아웃 기반 인포그래픽·슬라이드 | Remotion · 웹 모션그래픽·타이포 | 자동 배치 + 순차 등장 |
| 키네틱 타이포·제품 소개 2D | Remotion · 웹 모션그래픽·타이포 | Remotion · Lottie 애니메이션 합성 | CSS·웹폰트·전환 효과 그대로 |
| 귀여운 만화풍 설명 | Motion Canvas · 만화풍 플랫 벡터 | Remotion · Lottie 애니메이션 합성 | 외곽선·튀는 easing·효과 글자 |
| 팟캐스트 클립 | Remotion · 오디오그램·팟캐스트 파형 | Remotion · 숏폼 자막 영상 | 공식 템플릿 |
| 로우폴리 3D | Three.js · 로우폴리 | Blender · 장난감 같은 스타일라이즈드 CG | flatShading으로 빠르고 가벼움 |
| 카툰 셀셰이딩 3D | Three.js · 카툰 셀셰이딩 3D | Blender · NPR 툰 셰이딩 | 빠른 결과는 Three.js, 선·음영 품질은 Blender |
| 장난감 같은 3D 캐릭터 | Blender · 장난감 같은 스타일라이즈드 CG | Three.js · 스타일라이즈드 + 네온 bloom | 매끈한 형태와 부드러운 그림자 |
| 실사 제품 렌더 | Blender · 실사 제품 렌더 (스튜디오 턴테이블) | Three.js · 실사 PBR 제품 뷰 | Cycles 품질, 웹 겸용이면 Three.js |
| 영화 같은 실사 컷 | Blender · 실사 시네마틱 (Cycles) | - | path tracing 빛 |
| 3D 로고 인트로·추상 3D | Blender · Geometry Nodes 모션그래픽 | Remotion · 3D 삽입 | 절차적 대량 인스턴스 |
| 빛나는 네온·에너지 효과 | Three.js · 스타일라이즈드 + 네온 bloom | Three.js · 파티클·셰이더 아트 | bloom 후처리가 강점 |
| 2D 손그림 애니메이션 | Blender · 2D 손그림 애니메이션 (Grease Pencil) | Python · 그림책 페인터리 직접 그리기 | 진짜 손그림은 사람이 그려야 함 |
| 그림책·종이 질감 | Python · 그림책 페인터리 직접 그리기 | Blender · NPR 툰 셰이딩 | 픽셀 단위 질감 제어 |
| 픽셀아트 | Python · 픽셀아트·레트로 게임 (Pyxel, pygame) | Three.js · 레트로 픽셀·하프톤 후처리 | 2D 도트는 Python, 3D를 도트로는 Three.js |
| 파티클 아트 | Three.js · 파티클·셰이더 아트 | Python · 제너러티브 아트·크리에이티브 코딩 | GPU로 수만 개 입자 |
| 제너러티브·추상 루프 | Python · 제너러티브 아트·크리에이티브 코딩 | Three.js · 파티클·셰이더 아트 | seed 고정 규칙 기반 그림 |

## 고르는 법

- **설명·튜토리얼, 나레이션에 맞춘 2D 애니메이션** → Motion Canvas (`motion-canvas.md`). 만화풍, 외곽선, easing 연출, 코드 블록이 가장 쉬워요.
- **같은 형식 영상을 데이터만 바꿔 대량 생산, 숏폼 자막** → Remotion (`remotion.md`). React 기반으로 자동화가 빨라요(회사 규모에 따라 라이선스 확인).
- **수학 시연, 데이터 차트, 그림책 질감, 픽셀아트, generative art** → Python (`python.md`). 목적에 따라 Manim, matplotlib, Pillow/pycairo, Pyxel/pygame, py5로 분기해요.
- **빛나는 효과와 3D를 빠르게, 웹과 함께 쓸 때** → Three.js (`threejs.md`). 영상 추출은 프레임 번호 고정 렌더로 직접 짜요.
- **영화 같은 빛과 재질, 제품 렌더, 고품질 3D 컷** → Blender (`blender.md`). 결과 품질이 가장 높지만 렌더 시간과 API 버전 차이를 감수해야 해요.
- 빠른 시안이 먼저면 2D(Motion Canvas/Remotion)로 타이밍을 잡고, 확정된 컷만 Three.js/Blender로 올리는 순서가 시간을 가장 아껴요.
