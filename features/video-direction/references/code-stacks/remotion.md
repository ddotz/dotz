# Remotion (`code-remotion`)

React 기반 **템플릿 대량 생성·데이터 바인딩·숏폼 자막 자동화** 최강 스택.

> **오프라인 렌더 전용 예외 (`browser-aside-only` 정합)**: `npx remotion render`의 로컬 오프라인 프레임 캡처용 headless Chrome/Chromium만 허용(웹 탐색·로그인·스크래핑·`Google Chrome.app` 금지 유지).

#### 방식 · 주의 · 라이선스
- **방식**: HTML/CSS/SVG 웹 모션(`@remotion/three`·`skia`·Lottie 결합 가능). `useCurrentFrame()` 결정적 렌더, `<Composition>`·`<Sequence>`·`spring()`·`interpolate()`, `npx remotion render <entry> <id> <out>` (대량은 `@remotion/lambda`).
- **주의**: CSS `transition`/`setTimeout`/자체 재생 금지(`useCurrentFrame()` 전용). headless 캡처로 CPU 사용 큼(10초 기준 수십 초~몇 분).
- **라이선스**: 개인·3인 이하·비영리 무료(상업 포함). 그 이상은 Company License(2026-11-29 공식 pricing: Automators 렌더당 $0.01·월 최소 $100, Creators 사용자당 월 $25 — 도입 전 최신 공식 License FAQ 확인).

#### 기본 프롬프트 템플릿
```text
Remotion(React + TypeScript)으로 10초짜리 템플릿 영상을 만들어줘. 패키지 매니저는 프로젝트 환경에 맞게(예: bun 또는 npm).
- 스타일: {예: 플랫 2D 모션 그래픽, 굵은 산세리프 타이포, 카드 UI, 팔레트 ...}
- 장면 구성: Sequence로 {0~3초: 제목 등장, 3~7초: 본문/차트, 7~10초: 마무리} 처럼 나눠줘.
- 움직임: 등장은 spring()(damping 12 정도), 나머지는 interpolate() + Easing.inOut(Easing.cubic). 모든 애니메이션은 useCurrentFrame() 기준.
- 템플릿화: 바뀌는 값(제목, 숫자, 색, 이미지 URL)은 전부 zod 스키마가 있는 props로 빼고, defaultProps 예시를 넣어줘.
- 출력: Composition 1080x1920 30fps durationInFrames=300. 렌더 명령(npx remotion render ... out.mp4)과
  props JSON 파일을 바꿔가며 여러 개 렌더하는 스크립트도 같이.
- 사전 검수: 풀 렌더 전 `npx remotion still`로 시작·중간·끝 3프레임 PNG를 먼저 뽑아 구도·폰트·세이프존을 확인할 수 있게 해줘.
```

### 스타일: 웹 모션그래픽·타이포 (기본)
- **개요·기술**: `spring()`/`interpolate()`/`<Sequence>` + `@remotion/transitions` `TransitionSeries`(fade/slide/wipe). 제품·앱 소개·공지. 수고 낮음~중간·수십 초~몇 분.
- **함정**: 웹폰트 로드 전 캡처 시 폴백 → `@remotion/google-fonts` 또는 `delayRender` 대기.
- **참고**: [Remotion Transitions 문서](https://www.remotion.dev/docs/transitions), [Remotion Showcase](https://www.remotion.dev/showcase)
```text
- 스타일: 굵은 산세리프 키네틱 타이포. 단어가 spring으로 아래에서 튀어 오르고, 장면 사이는 TransitionSeries의 slide 전환.
- 폰트는 @remotion/google-fonts로 로드해서 렌더 전에 확실히 적용되게.
```

### 스타일: 숏폼 자막 영상 (TikTok 스타일)
- **개요·기술**: 2~4단어 하이라이트 자막. `@remotion/captions`(`createTikTokStyleCaptions`) + Whisper 타임스탬프 + 공식 `template-tiktok`. 수고 낮음·영상 길이+STT 시간.
- **함정**: 한국어 STT는 Whisper 모델 크기 의존 → 자막 JSON 저장 후 사람 검수 단계 추가.
- **참고**: [Remotion Captions 문서](https://www.remotion.dev/docs/captions/), [template-tiktok](https://github.com/remotion-dev/template-tiktok)
```text
- 스타일: 세로 1080x1920 숏폼 자막. 화면 가운데 아래쪽에 굵은 흰 글자 + 검은 테두리, 한 번에 2~4단어, 지금 단어는 노랑으로.
- 구현: remotion-dev/template-tiktok 구조를 따라 Whisper로 {input.mp4} 음성에서 단어별 타임스탬프를 만들고 createTikTokStyleCaptions로 묶어줘.
- 한국어 인식이므로 Whisper 모델은 medium 이상, 생성된 자막 JSON을 사람이 고칠 수 있게 파일로 남겨.
```

### 스타일: 데이터로 찍어내는 템플릿 영상
- **개요·기술**: zod props + `calculateMetadata` 동적 길이 + parameterized rendering(대량 `@remotion/lambda`). 연말 결산·주간 리포트·개인화 마케팅. 수고 중간·개수 비례.
- **함정**: 기업 라이선스 확인, 긴 텍스트 넘침 방지(`fitText` 등).
- **참고**: [Parameterized rendering 문서](https://www.remotion.dev/docs/parameterized-rendering), [GitHub Unwrapped](https://github.com/remotion-dev/github-unwrapped)
```text
- 템플릿화: 바뀌는 값은 zod 스키마 props로, 길이가 데이터에 따라 달라지면 calculateMetadata로 durationInFrames 계산.
- 텍스트가 길면 글자 크기를 자동으로 줄이는 처리(fitText 등)를 넣고, data/*.json을 돌며 하나씩 렌더하는 스크립트까지.
```

### 스타일: Lottie 애니메이션 합성
- **개요·기술**: `@remotion/lottie` `<Lottie>`로 AE 기반 아이콘·캐릭터 JSON 프레임 동기화. 수고 낮음.
- **함정**: AE 표현식·일부 효과 미지원, 외부 에셋 라이선스 확인.
- **참고**: [Remotion Lottie 문서](https://www.remotion.dev/docs/lottie/)
```text
- 구현 추가: @remotion/lottie로 {assets/xxx.json} Lottie를 넣고, 재생 속도·시작 프레임을 Sequence로 맞춰줘.
  Lottie JSON은 delayRender 패턴으로 로드가 끝난 뒤 렌더되게.
```

### 스타일: 3D 삽입 (`@remotion/three`)
- **개요·기술**: `<ThreeCanvas>`로 R3F 장면 삽입, `useCurrentFrame()` 제어. 3D 로고·목업 대량 템플릿. 수고 중간~높음·느린 편.
- **함정**: R3F `useFrame` 금지(결과 틀어짐), headless WebGL 느리면 `--gl` 조정.
- **참고**: [Remotion Three 문서](https://www.remotion.dev/docs/three)
```text
- 구현 추가: @remotion/three의 ThreeCanvas 안에 {3D 모델 .glb}를 넣고 회전·카메라 이동은 useCurrentFrame() 기반 interpolate로만.
  useFrame이나 자체 애니메이션 루프는 쓰지 마. 렌더 명령에 필요한 --gl 옵션도 같이 알려줘.
```

### 스타일: Skia 벡터 그래픽 (`@remotion/skia`)
- **개요·기술**: React Native Skia 기반 블러·그라데이션·셰이더 2D 그래픽. 수고 높음.
- **함정**: 설정 복잡·예제 적음(CSS/SVG로 충분하면 미사용).
- **참고**: [Remotion Skia 문서](https://www.remotion.dev/docs/skia)
```text
- 구현 추가: @remotion/skia로 {배경/효과}를 그리고, 셰이더 uniform의 시간 값은 useCurrentFrame()/fps로 넣어줘. 설정 단계를 순서대로 적어줘.
```

### 스타일: 오디오그램·팟캐스트 파형
- **개요·기술**: 공식 `template-audiogram` + `@remotion/media-utils` `visualizeAudio`. 팟캐스트·음악 클립. 수고 낮음.
- **함정**: 파형 떨림 과다 → 몇 프레임 이동평균으로 스무딩.
- **참고**: [template-audiogram](https://github.com/remotion-dev/template-audiogram)
```text
- 스타일: 정사각 1080x1080 오디오그램. 위쪽 커버 이미지, 가운데 파형 막대 32개, 아래 자막.
- 구현: remotion-dev/template-audiogram 구조로 {audio.mp3} 분석, 막대 값은 3프레임 이동평균으로 부드럽게.
```

## 움직임 · 싱크 · 효과 퀄리티 포인트

- **스프링 · 타이포**: `spring({ fps, frame, config })`를 바이블 모션 프리셋(`snappy` `0.8/280/24`, `bouncy` `1.0/240/13`, `kinetic` `0.7/340/20`)에 매핑하고, 텍스트는 단어별 2~4f 스태거·오버플로우 클립 마스크 리빌·슬로우 줌(`1.0 → 1.03`)을 적용해요.
- **전환 절제**: `@remotion/transitions` `TransitionSeries`는 30% 이하 핵심 장면 전환에만 쓰고 나머지 70%+는 비트 맞춤 하드컷 + J-cut으로 리듬감을 유지해요.
- **Audio-First 싱크**: `video.ts sync <audio> --fps 30 --out sync-map.json`을 `inputProps`로 주입해 `beats`/`onsets` 프레임에 컷·키워드를 맞추고, `amplitudeCurve[frame]`(3f 이동평균)으로 마스코트 립싱크·파형을 구동해요.
- **사운드 · 피니싱**: `video.ts mix`(보이스 덕킹+`pop`/`whoosh` 큐+`room_tone`) 결과를 `<Audio>`로 붙이거나 렌더 후 먹싱하고, `video.ts fx finish --preset clean_motion|editorial_clean` 후 `video.ts qc`로 마감해요.
