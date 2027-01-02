# Motion Canvas (`code-motion-canvas`)

#### 대표 스타일의 화면 특징
- **플랫 벡터 + 굵은 검은 외곽선**: 단색 면에 균일한 외곽선, 3톤 띠 언덕, 점 패턴 장식.
- 탄성 easing(`easeOutElastic`, `easeOutBack`)으로 목표를 살짝 지나쳤다 돌아오는 overshoot가 또렷해요.
- 노랑·검정 점선이 그려지며 따라오는 **draw-on stroke**, 색종이(confetti), "WHOOSH!"/"ZOOM!" 만화 효과 글자, 말풍선 같은 "편집된 설명 영상" 연출이 강점이에요.
- 깊이감은 평면 2D 레이어이지만 타이밍과 easing이 가장 명확해요.

#### 만드는 방식
- TypeScript 프로젝트(Vite 기반). 씬은 `makeScene2D(function* (view) { ... })` generator로 쓰고, `view.add(<Circle ref={circle} .../>)`로 JSX 노드를 추가한 뒤 `yield* circle().position.x(300, 1, easeOutElastic)`처럼 시그널을 시간·easing과 함께 tween해요. 여러 동작은 `all()`, `sequence()`, `waitFor()`로 묶어요.
- 점선 draw-on은 `Line`/`Path`의 `lineDash`와 `end`(0→1) 애니메이션, 효과 글자는 `Txt`를 scale 0→1 + 회전 흔들기.
- 렌더: 브라우저 에디터의 RENDER 버튼으로 이미지 시퀀스를 뽑아 `ffmpeg`로 붙이거나, `@motion-canvas/ffmpeg` 플러그인을 `vite.config`에 추가해 Video(FFmpeg) exporter로 mp4를 바로 뽑아요.

#### 기본 프롬프트 템플릿
```text
Motion Canvas(TypeScript)로 10초짜리 애니메이션을 만들어줘.
- 스타일: 플랫 벡터, 모든 도형에 굵은 검정 외곽선(lineWidth 6 정도), 단색 면. 팔레트는 하늘 #3B7DC4, 구름 크림 #FFF4DC, 풀 3톤 초록, 포인트 노랑 #F2C94C.
- 장면: {장면 설명}
- 움직임: 주요 등장은 easeOutElastic 또는 easeOutBack으로 overshoot 있게. 주인공 궤적은 노랑·검정 점선이 end 0→1로 그려지며 따라가게(draw-on stroke).
- 연출: 포인트마다 만화 효과 글자(예: "WHOOSH!") 를 scale 0→1.2→1로 튀어나오게, confetti(삼각형·원) 터짐, 말풍선 한 번.
  좌상단에 지금 쓰는 easing 곡선을 그린 작은 카드와 진행 점(선택).
- 구조: makeScene2D generator 하나, 동작은 all()/sequence()/waitFor()로 시간표처럼 정리. 시간 상수는 맨 위에 모아줘.
- 출력: 1080x1920(세로) 30fps 10초. @motion-canvas/ffmpeg exporter 설정까지 넣고, 에디터에서 렌더하는 순서와 이미지 시퀀스를 ffmpeg로 mp4 만드는 대체 명령도 같이 적어줘.
- 사전 검수: 풀 렌더 전 시작·중간·끝 3프레임 PNG를 먼저 출력해 구도·폰트·세이프존을 확인할 수 있게 해줘.
```

#### 공통 주의할 점과 비용
- 렌더가 브라우저 에디터 중심이에요. 완전한 headless CLI 배치 렌더가 필요하면 Remotion(`remotion.md`)이 나아요.
- 3D나 사실적 조명은 지원하지 않으며, 깊이감은 2D 레이어 속도 차이로 흉내 내요.
- generator 안에서 `yield*`를 빼먹으면 애니메이션이 순식간에 끝나거나 아예 돌지 않아요(코드 생성 시 가장 자주 발생하는 실수).
- 렌더 시간: 2D라 빠른 편이에요(10초 기준 보통 수십 초~몇 분).
- 비용: 무료 오픈소스(MIT)예요.

### 스타일: 만화풍 플랫 벡터 (기본)
- 모습: 굵은 외곽선, 단색 면, 튀는 easing, 효과 글자와 confetti가 있는 귀엽고 경쾌한 만화 화면.
- 기술: 기본 도형(`Rect`, `Circle`, `Path`) + `stroke`/`lineWidth`, `easeOutElastic`/`easeOutBack`, `Txt`. 위 기본 템플릿이 곧 이 스타일이에요.
- 맞는 곳: 가벼운 지식 설명, 캐릭터가 나오는 인포그래픽. 수고 중간, 렌더 빠름.
- 함정: 요소마다 외곽선 굵기가 다르면 어색해요. 굵기·팔레트를 상수로 한곳에 둬요.
- 참고: [motion-canvas/examples](https://github.com/motion-canvas/examples), [aarthificial 채널](https://www.youtube.com/@aarthificial)
```text
- 스타일: 기본 템플릿 그대로. 외곽선 굵기와 팔레트는 theme.ts 상수로 빼고 모든 노드가 그걸 쓰게.
```

### 스타일: 코드 블록 애니메이션
- 모습: 에디터처럼 생긴 코드 블록에서 줄이 추가·삭제되며 부드럽게 바뀌고, 지금 설명하는 부분만 밝게 강조되는 개발 튜토리얼 화면.
- 기술: `Code` 컴포넌트. 코드 변경을 diff처럼 애니메이션하고, 범위 선택으로 특정 줄·단어를 강조해요. 문법 색칠은 Lezer 파서 기반이에요.
- 맞는 곳: 개발 강의, 리팩터링 전후 비교, 라이브러리 소개. 수고 낮음~중간, 렌더 빠름.
- 함정: 한 화면에 코드가 15줄을 넘으면 세로 영상에선 글자가 너무 작아요. 언어별 문법 색칠은 해당 Lezer 언어 패키지를 따로 설치해야 해요.
- 참고: [Motion Canvas Code 문서](https://motioncanvas.io/docs/code/)
```text
- 스타일: 어두운 에디터 테마 코드 블록(JetBrains Mono 28px 이상), 배경 #0F111A, 강조할 줄 외에는 opacity 0.4.
- 구현: Motion Canvas Code 컴포넌트로 {언어} 코드를 단계별로 바꿔가며(추가·삭제 diff 애니메이션) 각 단계마다 바뀐 줄을 selection으로 강조.
- 문법 색칠: 해당 언어 Lezer 파서 설치 명령까지 적어줘. 한 화면 코드는 12줄 이내로 쪼개.
```

### 스타일: LaTeX 수식 설명
- 모습: 깔끔한 2D 화면에 수식이 등장하고, 식의 일부가 다른 식으로 바뀌며 설명이 이어지는 강의 화면.
- 기술: `Latex` 컴포넌트. 수식 tween과 위치·색 애니메이션.
- 맞는 곳: 수식이 있는 설명 영상을 TypeScript로 만들고 싶을 때, 코드 블록·다이어그램과 수식을 한 화면에 섞을 때. 수고 중간.
- 함정: 항 단위로 이어지는 복잡한 수식 변형은 Manim이 더 다듬어져 있어요. 수식 중심이면 Manim과 비교해 골라요.
- 참고: [Motion Canvas LaTeX 문서](https://motioncanvas.io/docs/latex/)
```text
- 스타일: 흰 배경 플랫 2D, 수식은 Latex 컴포넌트로 크게(높이 화면의 1/6 이상), 강조 항은 색으로 구분.
- 구현: 식 단계마다 tex 값을 바꿔 tween하고, 바뀐 부분 옆에 짧은 설명 Txt를 easeOutBack으로 띄워줘.
```

### 스타일: 레이아웃 기반 인포그래픽·슬라이드
- 모습: 카드, 아이콘, 숫자가 정돈된 격자로 자리 잡으며 차례로 나타나는 발표 자료 같은 모션 그래픽.
- 기술: `Layout`(flexbox 방식 자동 배치), 프레젠테이션 모드도 지원.
- 맞는 곳: 정보 요약 숏폼, 발표 영상, 기능 소개. 수고 낮음~중간, 렌더 빠름.
- 함정: `Layout` 안 요소의 위치를 직접 tween하면 자동 배치와 충돌해요. 크기·간격·opacity를 바꾸는 방식으로 움직여요.
- 참고: [Motion Canvas Layouts 문서](https://motioncanvas.io/docs/layouts/)
```text
- 스타일: 플랫 인포그래픽. 둥근 모서리 카드(radius 24), 아이콘 + 큰 숫자 + 한 줄 설명, 팔레트 {색}.
- 구현: Layout(direction column, gap 40)으로 카드를 쌓고, 카드는 sequence(0.15, ...)로 opacity·scale을 차례로 등장시켜. 위치는 Layout에 맡겨.
```

### 스타일: 나레이션 싱크 설명 영상
- 모습: 목소리가 "여기를 보세요"라고 말하는 순간 해당 요소가 정확히 움직이는, 편집된 유튜브 설명 영상.
- 기술: 씬에 오디오를 붙이고 `waitUntil('이벤트이름')`으로 시간 이벤트를 만든 뒤, 에디터 타임라인에서 이벤트를 드래그해 음성에 맞춰요.
- 맞는 곳: 녹음해 둔 나레이션이 있는 튜토리얼·해설. 수고 중간, 렌더 빠름.
- 함정: 이벤트 위치는 에디터에서 손으로 맞추는 부분이라 완전 자동화는 어려워요. 이벤트 이름은 대본 문장과 짝지어 둬요.
- 참고: [Motion Canvas Time Events 문서](https://motioncanvas.io/docs/time-events/)
```text
- 구현: 프로젝트에 {narration.wav}를 오디오로 붙이고, 대본 문장마다 waitUntil('s1_intro') 같은 이벤트를 넣어줘.
  이벤트 이름과 대본 문장 대응표는 문서로 남기고, 에디터에서 이벤트를 음성에 맞추는 방법도 적어줘.
```

### 스타일: 다이어그램·선 그리기
- 모습: 노드와 화살표가 선을 따라 그려지며 연결되고, 곡선 경로 위로 점이 흐르는 구조도·흐름도 애니메이션.
- 기술: `Line`(points), `Spline`(곡선), `Ray`/화살표, `end` 0→1 draw-on, `getPointAtPercentage`로 경로 위 이동.
- 맞는 곳: 시스템 아키텍처, 데이터 흐름, 알고리즘 단계 설명. 수고 중간.
- 함정: 노드 위치를 숫자로 하드코딩하면 수정이 어려워요. 노드는 ref로 잡고 선 끝점을 노드 위치 시그널에 연결해요.
- 참고: [Motion Canvas Spline 문서](https://motioncanvas.io/docs/spline/)
```text
- 스타일: 플랫 다이어그램. 노드는 둥근 사각형 + 라벨, 연결선은 2px 회색, 활성 경로만 포인트 색.
- 구현: 노드는 ref로 만들고 Line/Spline 끝점을 노드 위치 시그널에 묶어줘. 연결선은 end 0→1로 그려지고, 데이터 점이 getPointAtPercentage로 경로를 따라 흐르게.
```

### 스타일: 셰이더 배경·효과
- 모습: 플랫 2D 그림 뒤로 일렁이는 그라데이션, 노이즈 질감, 빛 왜곡 같은 GPU 효과가 깔린 화면.
- 기술: 노드에 GLSL fragment shader를 붙이는 shaders 기능.
- 맞는 곳: 2D 설명 영상에 고급스러운 배경을 더할 때. 수고 높음(GLSL 필요).
- 함정: 셰이더 오류는 화면이 비는 식으로 나타나 디버깅이 어려워요. 설치된 Motion Canvas 버전이 shaders 기능을 지원하는지 먼저 확인해요.
- 참고: [Motion Canvas Shaders 문서](https://motioncanvas.io/docs/shaders/)
```text
- 연출 추가: 배경 Rect에 GLSL fragment shader로 천천히 흐르는 2색 노이즈 그라데이션을 붙여줘(시간은 씬 시간 기준).
- 먼저 package.json의 Motion Canvas 버전이 shaders 기능을 지원하는지 확인하고, 안 되면 Rect gradient로 대체.
```
