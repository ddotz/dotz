# Motion Canvas (`code-motion-canvas`)

#### 대표 특징 · 방식 · 주의 · 비용
- **특징·방식**: 플랫 벡터 + 굵은 검정 외곽선, 탄성 easing(`easeOutElastic`/`easeOutBack`), 점선 draw-on(`Line`/`Path` `lineDash`+`end` 0→1), 효과 글자(`Txt`)·confetti·말풍선. Vite TS + `makeScene2D` generator + `all()`/`sequence()`/`waitFor()`. 렌더는 에디터 RENDER → `ffmpeg` 또는 `@motion-canvas/ffmpeg` exporter.
- **주의·비용**: 브라우저 에디터 중심(headless CLI 배치는 `remotion.md`), 3D 미지원, **`yield*` 누락 주의**(최다 실수). 렌더 수십 초~몇 분, MIT 무료.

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

### 스타일: 만화풍 플랫 벡터 (기본)
- **개요·기술**: 기본 도형(`Rect`/`Circle`/`Path`) + `stroke`/`lineWidth`, `easeOutElastic`/`easeOutBack`, `Txt`. 가벼운 지식 설명·캐릭터 인포그래픽. 수고 중간·렌더 빠름.
- **함정**: 외곽선 굵기 불일치 → `theme.ts` 상수 통일.
- **참고**: [motion-canvas/examples](https://github.com/motion-canvas/examples), [aarthificial 채널](https://www.youtube.com/@aarthificial)
```text
- 스타일: 기본 템플릿 그대로. 외곽선 굵기와 팔레트는 theme.ts 상수로 빼고 모든 노드가 그걸 쓰게.
```

### 스타일: 코드 블록 애니메이션
- **개요·기술**: `Code` 컴포넌트로 줄 추가·삭제 diff 및 범위 강조, Lezer 문법 색칠. 개발 강의·리팩터링 비교. 수고 낮음~중간·렌더 빠름.
- **함정**: 세로 영상 15줄 초과 시 가독성 저하, 언어별 Lezer 패키지 별도 설치 필요.
- **참고**: [Motion Canvas Code 문서](https://motioncanvas.io/docs/code/)
```text
- 스타일: 어두운 에디터 테마 코드 블록(JetBrains Mono 28px 이상), 배경 #0F111A, 강조할 줄 외에는 opacity 0.4.
- 구현: Motion Canvas Code 컴포넌트로 {언어} 코드를 단계별로 바꿔가며(추가·삭제 diff 애니메이션) 각 단계마다 바뀐 줄을 selection으로 강조.
- 문법 색칠: 해당 언어 Lezer 파서 설치 명령까지 적어줘. 한 화면 코드는 12줄 이내로 쪼개.
```

### 스타일: LaTeX 수식 설명
- **개요·기술**: `Latex` 컴포넌트 수식 tween·색 강조. TS 기반 코드·다이어그램+수식 혼합 강의. 수고 중간.
- **함정**: 항 단위 복잡한 수식 변형은 Manim이 우위.
- **참고**: [Motion Canvas LaTeX 문서](https://motioncanvas.io/docs/latex/)
```text
- 스타일: 흰 배경 플랫 2D, 수식은 Latex 컴포넌트로 크게(높이 화면의 1/6 이상), 강조 항은 색으로 구분.
- 구현: 식 단계마다 tex 값을 바꿔 tween하고, 바뀐 부분 옆에 짧은 설명 Txt를 easeOutBack으로 띄워줘.
```

### 스타일: 레이아웃 기반 인포그래픽·슬라이드
- **개요·기술**: `Layout`(flexbox 자동 배치)·프레젠테이션 모드. 정보 요약 숏폼·발표·기능 소개. 수고 낮음~중간·렌더 빠름.
- **함정**: `Layout` 내부 요소 위치 직접 tween 금지(자동 배치 충돌) → 크기·간격·opacity로 연출.
- **참고**: [Motion Canvas Layouts 문서](https://motioncanvas.io/docs/layouts/)
```text
- 스타일: 플랫 인포그래픽. 둥근 모서리 카드(radius 24), 아이콘 + 큰 숫자 + 한 줄 설명, 팔레트 {색}.
- 구현: Layout(direction column, gap 40)으로 카드를 쌓고, 카드는 sequence(0.15, ...)로 opacity·scale을 차례로 등장시켜. 위치는 Layout에 맡겨.
```

### 스타일: 나레이션 싱크 설명 영상
- **개요·기술**: 오디오 + `waitUntil('이벤트이름')` 시간 이벤트 → 에디터 타임라인 드래그 동기화. 녹음 나레이션 튜토리얼. 수고 중간·렌더 빠름.
- **함정**: 타임라인 이벤트 위치는 수동 맞춤(완전 자동화 어려움) → 이벤트명-대본 매핑표 유지.
- **참고**: [Motion Canvas Time Events 문서](https://motioncanvas.io/docs/time-events/)
```text
- 구현: 프로젝트에 {narration.wav}를 오디오로 붙이고, 대본 문장마다 waitUntil('s1_intro') 같은 이벤트를 넣어줘.
  이벤트 이름과 대본 문장 대응표는 문서로 남기고, 에디터에서 이벤트를 음성에 맞추는 방법도 적어줘.
```

### 스타일: 다이어그램·선 그리기
- **개요·기술**: `Line`/`Spline`/`Ray` + `end` 0→1 draw-on + `getPointAtPercentage` 점 이동. 아키텍처·데이터 흐름·알고리즘. 수고 중간.
- **함정**: 노드 좌표 하드코딩 금지 → ref 위치 시그널에 선 끝점 바인딩.
- **참고**: [Motion Canvas Spline 문서](https://motioncanvas.io/docs/spline/)
```text
- 스타일: 플랫 다이어그램. 노드는 둥근 사각형 + 라벨, 연결선은 2px 회색, 활성 경로만 포인트 색.
- 구현: 노드는 ref로 만들고 Line/Spline 끝점을 노드 위치 시그널에 묶어줘. 연결선은 end 0→1로 그려지고, 데이터 점이 getPointAtPercentage로 경로를 따라 흐르게.
```

### 스타일: 셰이더 배경·효과
- **개요·기술**: 노드에 GLSL fragment shader 부착. 2D 설명 배경 고급화. 수고 높음(GLSL).
- **함정**: 셰이더 오류 시 빈 화면으로 실패 → 설치 버전의 shaders 지원 여부 선확인.
- **참고**: [Motion Canvas Shaders 문서](https://motioncanvas.io/docs/shaders/)
```text
- 연출 추가: 배경 Rect에 GLSL fragment shader로 천천히 흐르는 2색 노이즈 그라데이션을 붙여줘(시간은 씬 시간 기준).
- 먼저 package.json의 Motion Canvas 버전이 shaders 기능을 지원하는지 확인하고, 안 되면 Rect gradient로 대체.
```

## 움직임 · 싱크 · 효과 퀄리티 포인트

- **오버슈트 · 스태거**: 주요 등장은 `easeOutBack`/`easeOutElastic`(오버슈트 4~10%), 다중 카드·텍스트는 `sequence(0.06, ...)`·`all()` 조합으로 2~4f 스태거를 두고, 점프·팝 직전 `scale(0.94, 0.08)` 안티시페이션을 넣어요.
- **0프레임 정지 방지**: 설명 유지 구간에도 `loop()` 또는 씬 시간 시그널로 배경 드리프트·아이들 호흡(`1.5~2.5%`)을 유지하고, 연결선은 `Line`/`Spline` `end(0→1)` draw-on으로 시선을 유도해요.
- **Audio-First 싱크**: `video.ts sync <audio> --fps 30 --out sync-map.json`의 `onsets`·`speechSegments` 타임스탬프에 맞춰 `waitUntil('cue_id')` 이벤트를 배치하고 비주얼을 0~1f 선행해요.
- **사운드 · 피니싱**: 키 이벤트 시점을 `cues.json`으로 내보내 `video.ts sfx`/`mix`로 `pop`·`swish`·`click_soft` 4레이어 믹스 후 `video.ts fx finish --preset clean_motion|anime_pop`으로 질감 마감해요.
