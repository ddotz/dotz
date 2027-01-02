# Remotion (`code-remotion`)

React 컴포넌트 기반이라 **템플릿 영상 대량 생성·데이터 바인딩·숏폼 자막 자동화**에 가장 강해요.

> **오프라인 렌더 전용 예외 (`browser-aside-only` 정합)**: `npx remotion render`가 로컬 오프라인 영상 프레임 캡처를 위해 내부적으로 headless Chrome/Chromium을 구동하는 용도에 한해 허용돼요. 웹 탐색·로그인·스크래핑 및 `Google Chrome.app` 사용 금지는 그대로 유지해요.

#### 예상되는 모습과 만드는 방식
- 기본은 HTML/CSS/SVG로 그리는 2D라 결과물이 **웹페이지처럼 깔끔한 모션 그래픽**(타이포, 카드, 차트, 이미지·영상 클립 합성)이 돼요. 웹 기술을 다 쓸 수 있어 Three.js(`@remotion/three`)나 Lottie도 넣을 수 있어요.
- `useCurrentFrame()`으로 현재 프레임 번호를 받아 그 프레임의 모습을 결정적으로 렌더해요. `<Composition id durationInFrames fps width height>`로 스펙을 등록하고 `<Sequence>`로 장면을 배치하며, `spring()`·`interpolate()`로 움직임을 제어해요.
- 렌더: `npx remotion render <entry-point> <composition-id> <output>`. props JSON을 바꿔 같은 템플릿을 여러 번 렌더하거나 `@remotion/lambda` 클라우드 렌더를 써요.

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

#### 공통 주의할 점과 라이선스·비용
- `useCurrentFrame()` 기준으로만 움직여야 해요. CSS `transition`, `setTimeout`, 자체 재생 애니메이션을 쓰면 렌더 결과가 깨지거나 매번 달라져요.
- 로컬 headless 브라우저로 프레임을 캡처하므로 CPU를 꽤 써요(10초 기준 수십 초~몇 분, 대략치).
- **라이선스**: 개인, 3명 이하 조직, 비영리는 무료(상업 이용 포함). 그보다 큰 기업은 Company License가 필요해요(2026-11-29 공식 pricing 기준: 자동화 용도 Remotion for Automators는 렌더당 $0.01·월 최소 $100, 크리에이터 용도 Remotion for Creators는 사용자당 월 $25 — 도입 전 최신 공식 License FAQ 확인 권장).

### 스타일: 웹 모션그래픽·타이포 (기본)
- 모습: 큰 글자가 튀어 오르고 카드가 미끄러져 들어오는, 앱 광고나 제품 소개 같은 깔끔한 2D 영상.
- 기술: `spring()`, `interpolate()`, `<Sequence>`, 장면 전환은 `@remotion/transitions`의 `TransitionSeries`(fade, slide, wipe 등). CSS·SVG·웹폰트 그대로 사용.
- 맞는 곳: 제품 소개, 앱 런칭, 공지 영상. 수고 낮음~중간, 렌더 수십 초~몇 분.
- 함정: 웹폰트가 로드되기 전에 프레임이 찍히면 기본 폰트로 폴백돼요. `@remotion/google-fonts`나 `delayRender`로 로드를 기다려요.
- 참고: [Remotion Transitions 문서](https://www.remotion.dev/docs/transitions), [Remotion Showcase](https://www.remotion.dev/showcase)
```text
- 스타일: 굵은 산세리프 키네틱 타이포. 단어가 spring으로 아래에서 튀어 오르고, 장면 사이는 TransitionSeries의 slide 전환.
- 폰트는 @remotion/google-fonts로 로드해서 렌더 전에 확실히 적용되게.
```

### 스타일: 숏폼 자막 영상 (TikTok 스타일)
- 모습: 세로 영상 가운데 아래에 큰 글자 자막이 2~4단어씩 나오고, 지금 말하는 단어만 색이 바뀌는 릴스·쇼츠 화면.
- 기술: `@remotion/captions`(`createTikTokStyleCaptions()`), Whisper로 음성 → 단어별 타임스탬프 생성. 공식 `template-tiktok`이 전체 흐름을 제공.
- 맞는 곳: 말하는 영상에 자막 입히기, 팟캐스트 클립, 숏폼 대량 제작. 수고 낮음(템플릿 사용 시), 렌더는 영상 길이 + 음성 인식 시간.
- 함정: 한국어 음성 인식은 Whisper 모델 크기에 따라 정확도가 크게 달라요. 자막 JSON을 먼저 파일로 저장해 사람이 한 번 검수하는 단계를 넣어요.
- 참고: [Remotion Captions 문서](https://www.remotion.dev/docs/captions/), [template-tiktok](https://github.com/remotion-dev/template-tiktok)
```text
- 스타일: 세로 1080x1920 숏폼 자막. 화면 가운데 아래쪽에 굵은 흰 글자 + 검은 테두리, 한 번에 2~4단어, 지금 단어는 노랑으로.
- 구현: remotion-dev/template-tiktok 구조를 따라 Whisper로 {input.mp4} 음성에서 단어별 타임스탬프를 만들고 createTikTokStyleCaptions로 묶어줘.
- 한국어 인식이므로 Whisper 모델은 medium 이상, 생성된 자막 JSON을 사람이 고칠 수 있게 파일로 남겨.
```

### 스타일: 데이터로 찍어내는 템플릿 영상
- 모습: 같은 틀에 이름·숫자·사진만 바뀐 영상 수백 개. 연말 결산, 개인화 축하 영상, 주간 리포트.
- 기술: zod 스키마 props + `calculateMetadata`로 데이터에 따라 길이까지 동적 산출하는 parameterized rendering, 대량이면 `@remotion/lambda`.
- 맞는 곳: 개인화 마케팅, 리포트 자동화, prompt-to-video 서비스. 수고 중간(틀 하나), 렌더는 개수에 비례.
- 함정: 회사 규모에 따라 유료 라이선스 확인이 필요해요. 긴 텍스트가 들어오면 레이아웃이 터지므로 글자 수 제한·자동 축소(`fitText` 등)를 넣어요.
- 참고: [Parameterized rendering 문서](https://www.remotion.dev/docs/parameterized-rendering), [GitHub Unwrapped](https://github.com/remotion-dev/github-unwrapped)
```text
- 템플릿화: 바뀌는 값은 zod 스키마 props로, 길이가 데이터에 따라 달라지면 calculateMetadata로 durationInFrames 계산.
- 텍스트가 길면 글자 크기를 자동으로 줄이는 처리(fitText 등)를 넣고, data/*.json을 돌며 하나씩 렌더하는 스크립트까지.
```

### 스타일: Lottie 애니메이션 합성
- 모습: 디자이너가 After Effects로 만든 매끈한 아이콘·캐릭터 애니메이션이 영상 안에서 재생되는 화면.
- 기술: `@remotion/lottie`의 `<Lottie>` 컴포넌트로 Lottie JSON을 프레임에 맞춰 재생.
- 맞는 곳: 아이콘 애니메이션이 많은 앱 소개, 귀여운 캐릭터가 필요한데 직접 그리기 어려울 때. 수고 낮음.
- 함정: Lottie 파일의 표현식·일부 효과는 지원이 안 될 수 있어요. 외부 에셋은 라이선스를 확인해요.
- 참고: [Remotion Lottie 문서](https://www.remotion.dev/docs/lottie/)
```text
- 구현 추가: @remotion/lottie로 {assets/xxx.json} Lottie를 넣고, 재생 속도·시작 프레임을 Sequence로 맞춰줘.
  Lottie JSON은 delayRender 패턴으로 로드가 끝난 뒤 렌더되게.
```

### 스타일: 3D 삽입 (`@remotion/three`)
- 모습: 2D 타이포 영상 안에 회전하는 3D 제품·로고가 섞인 화면.
- 기술: `@remotion/three`의 `<ThreeCanvas>`로 React Three Fiber 장면을 넣고, 움직임은 `useCurrentFrame()` 기준.
- 맞는 곳: 3D 로고 인트로, 3D 목업이 들어간 제품 영상을 템플릿으로 대량 생산할 때. 수고 중간~높음, 렌더 느린 편(GPU 설정 영향).
- 함정: R3F의 `useFrame`으로 움직이면 렌더 결과가 틀어져요. headless 렌더에서 WebGL이 느리면 `--gl` 옵션 조정이 필요할 수 있어요.
- 참고: [Remotion Three 문서](https://www.remotion.dev/docs/three)
```text
- 구현 추가: @remotion/three의 ThreeCanvas 안에 {3D 모델 .glb}를 넣고 회전·카메라 이동은 useCurrentFrame() 기반 interpolate로만.
  useFrame이나 자체 애니메이션 루프는 쓰지 마. 렌더 명령에 필요한 --gl 옵션도 같이 알려줘.
```

### 스타일: Skia 벡터 그래픽 (`@remotion/skia`)
- 모습: 블러, 그라데이션, 셰이더 효과가 들어간 고품질 2D 그래픽. CSS로는 힘든 효과를 내요.
- 기술: `@remotion/skia`로 React Native Skia를 Remotion 안에서 사용.
- 맞는 곳: 2D인데 셰이더·이미지 필터를 많이 쓰는 모션 그래픽. 수고 높음.
- 함정: 설정이 일반 템플릿보다 복잡하고 예제가 적어요. CSS·SVG로 충분하면 쓰지 않아요.
- 참고: [Remotion Skia 문서](https://www.remotion.dev/docs/skia)
```text
- 구현 추가: @remotion/skia로 {배경/효과}를 그리고, 셰이더 uniform의 시간 값은 useCurrentFrame()/fps로 넣어줘. 설정 단계를 순서대로 적어줘.
```

### 스타일: 오디오그램·팟캐스트 파형
- 모습: 음성에 맞춰 움직이는 파형 막대, 커버 이미지, 자막이 있는 팟캐스트 홍보 클립.
- 기술: 공식 `template-audiogram`, `@remotion/media-utils`의 오디오 분석(`visualizeAudio` 등).
- 맞는 곳: 팟캐스트·라디오 클립, 음악 홍보. 수고 낮음(템플릿).
- 함정: 파형이 너무 민감하면 화면이 정신없어요. 값을 몇 프레임 이동평균 내 부드럽게 만들어요.
- 참고: [template-audiogram](https://github.com/remotion-dev/template-audiogram)
```text
- 스타일: 정사각 1080x1080 오디오그램. 위쪽 커버 이미지, 가운데 파형 막대 32개, 아래 자막.
- 구현: remotion-dev/template-audiogram 구조로 {audio.mp3} 분석, 막대 값은 3프레임 이동평균으로 부드럽게.
```
