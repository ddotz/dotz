# Three.js / React Three Fiber (`code-threejs`)

> **오프라인 렌더 전용 예외 (`browser-aside-only` 정합)**: 로컬 오프라인 WebGL 캔버스 프레임 캡처 용도에 한해 headless Chrome/Chromium 스크립트(또는 Remotion/Vite 로컬 캡처)를 허용해요. 웹 탐색·로그인·스크래핑 및 `Google Chrome.app` 사용 금지는 그대로 유지해요.

#### 대표 스타일의 화면 특징
- **브라우저 실시간 3D**: 구름은 작은 구(또는 soft sprite)를 수십 개 뭉친 알갱이 덩어리, 풀은 대량 `InstancedMesh`, 하늘은 gradient + `scene.fog` haze.
- 가장 큰 특징은 **빛나는 후처리(bloom)**: 파란 neon trail + `UnrealBloomPass` 빛번짐, 빛 아크, 원형 링, sparkle 입자.

#### 만드는 방식
- `Scene` + `PerspectiveCamera` + `WebGLRenderer`, 조명은 `HemisphereLight` + `DirectionalLight`, 지평선 haze는 `scene.fog`.
- 구름은 구 `InstancedMesh`/`Group`, 풀은 풀잎 `InstancedMesh` + vertex shader 바람 흔들기, 빛 궤적은 `TubeGeometry` + additive blending + `EffectComposer`/`UnrealBloomPass`.
- **영상 추출 (mp4 export 내장 없음)**:
  1. **결정적(deterministic) 렌더(권장)**: `requestAnimationFrame` 대신 `t = frame / 30`으로 프레임을 직접 진행하고 매 프레임 `renderer.render()` 후 `canvas.toBlob()` PNG 저장 → `ffmpeg`로 mp4 인코딩.
  2. **실시간 녹화**: `canvas.captureStream(30)` + `MediaRecorder`(webm → mp4). 간단하지만 렉이 있으면 프레임이 빠져요.

#### 기본 프롬프트 템플릿
```text
Three.js로 10초짜리 3D 애니메이션을 만들고 mp4로 렌더해줘. 패키지 매니저는 프로젝트 환경에 맞게(예: bun 또는 npm).
- 스타일: 스타일라이즈드 실시간 3D. 하늘 gradient + scene.fog로 지평선 haze. 조명은 HemisphereLight + DirectionalLight.
  구름은 구 수십 개를 뭉친 덩어리(InstancedMesh), 풀은 풀잎 InstancedMesh 수만 개를 vertex shader로 바람에 흔들기.
- 장면: {장면 설명}
- 효과: 주인공 궤적은 TubeGeometry + additive 재질의 파란 neon trail, EffectComposer + UnrealBloomPass로 빛번짐. sparkle 입자와 빛나는 링 한두 개.
- 카메라: {예: 낮은 시점에서 천천히 옆으로 흐르며 살짝 위로}. easing은 부드럽게(easeInOutCubic).
- 렌더: requestAnimationFrame을 쓰지 말고 frame 0~299를 직접 돌리며 t=frame/30으로 장면을 갱신, 매 프레임 PNG로 저장해줘
  (로컬 오프라인 캡처 전용 Vite 프레임 업로드 엔드포인트 또는 headless 브라우저 스크립트 중 하나). 그 다음 ffmpeg로 out.mp4 (libx264, yuv420p).
- 출력: 1920x1080 30fps 10초. 미리보기용 index.html과 렌더 스크립트를 분리해줘.
- 사전 검수: 풀 렌더 전 시작·중간·끝 3프레임 PNG를 먼저 저장해 구도·조명·세이프존을 확인할 수 있게 해줘.
```

#### 공통 주의할 점과 비용
- `requestAnimationFrame` 기준으로 녹화하면 PC 속도에 따라 영상 길이와 움직임이 달라져요. 프레임 번호 기반 시간으로 고정해야 재현돼요.
- 실시간 엔진이라 Blender Cycles 수준의 간접광·그림자는 어렵지만 렌더 속도가 매우 빨라요(프레임당 수십 ms + PNG 저장).
- 비용: 무료(MIT)예요.

### 스타일: 스타일라이즈드 + 네온 bloom (기본)
- 모습: 부드러운 색의 3D 풍경 위로 빛나는 궤적과 입자가 번져 보이는 게임 트레일러 같은 화면.
- 기술: `EffectComposer` + `UnrealBloomPass`, additive blending 재질, `scene.fog`.
- 맞는 곳: 빛·에너지 표현, 테크 브랜드 인트로. 수고 중간, 렌더 빠름.
- 함정: bloom을 세게 걸면 화면 전체가 뿌옇게 떠요. `threshold` 조절 또는 selective bloom으로 밝은 재질만 빛나게 제한해요.
- 참고: [Unreal Bloom 공식 예제](https://threejs.org/examples/#webgl_postprocessing_unreal_bloom)
```text
- 효과: UnrealBloomPass threshold 0.8 이상으로 밝은 재질만 빛나게(selective bloom), 배경과 지형은 bloom을 받지 않게.
```

### 스타일: 카툰 셀셰이딩 3D
- 모습: 3D인데 음영이 2~3단계로 딱 끊기고 검은 외곽선이 있어서 애니메이션·만화처럼 보이는 화면.
- 기술: `MeshToonMaterial` + `gradientMap`(계단 음영), 외곽선은 `OutlineEffect` 또는 inverted hull. 선택 강조 외곽선은 `OutlinePass`.
- 맞는 곳: 캐릭터 애니메이션, 게임풍 홍보, 귀여운 3D 설명. 수고 중간, 렌더 빠름.
- 함정: `gradientMap` 텍스처에 `NearestFilter`를 걸지 않으면 음영 경계가 뭉개져요. 외곽선 두께는 카메라 거리에 따라 달라지므로 장면 크기를 맞춰요.
- 참고: [Toon 재질 공식 예제](https://threejs.org/examples/#webgl_materials_toon), [Outline 공식 예제](https://threejs.org/examples/#webgl_postprocessing_outline)
```text
- 스타일: 카툰 셀셰이딩. 모든 물체는 MeshToonMaterial + 3단계 gradientMap(NearestFilter), OutlineEffect로 검은 외곽선(두께 0.004 정도).
- 색은 채도 높은 단색, 그림자 색은 보라 계열. bloom 같은 후처리는 쓰지 마.
```

### 스타일: 로우폴리
- 모습: 면이 각지게 보이는 단순한 다면체 나무·산·동물이 파스텔 색으로 놓인 디오라마 같은 화면.
- 기술: `flatShading: true` 재질, 꼭짓점 수 적은 geometry(`Icosahedron`, `Cone` 등), 꼭짓점에 noise 변위. 에셋은 Poly Pizza 같은 무료 로우폴리 모델 활용.
- 맞는 곳: 게임풍 세계관 소개, 아이소메트릭 인포그래픽, 가벼운 3D 루프. 수고 낮음~중간, 렌더 매우 빠름.
- 함정: 조명 하나만 쓰면 면이 다 비슷한 밝기라 밋밋해요. 방향광 + 반대쪽 약한 보조광으로 면 대비를 만들어요. 외부 모델은 라이선스(CC-BY 표기 등)를 확인해요.
- 참고: [Three.js 문서](https://threejs.org/docs/), [Poly Pizza](https://poly.pizza/)
```text
- 스타일: 로우폴리 디오라마. 모든 재질 flatShading true, 파스텔 팔레트 5색, 나무는 Cone/Icosahedron(detail 0~1) 조합,
  지형은 PlaneGeometry 꼭짓점을 noise로 들어 올리기. 조명은 DirectionalLight + 반대쪽 약한 보조광, 카메라는 위에서 내려다보는 45도.
```

### 스타일: 파티클·셰이더 아트
- 모습: 수만 개의 빛 점이 파도치거나 모양을 바꾸고, 화면 전체가 수식으로 만든 색 무늬로 일렁이는 추상 영상.
- 기술: `Points` + 커스텀 `ShaderMaterial`, 풀스크린 fragment shader, 대량 입자는 GPGPU/WebGPU compute.
- 맞는 곳: 뮤직비디오, 이벤트 오프닝, 브랜드 무드 영상. 수고 높음(GLSL), 렌더 빠름.
- 함정: 입자 움직임에 `Math.random()`을 매 프레임 쓰면 결과가 흔들려요. seed 고정 noise와 시간 함수만 사용해요.
- 참고: [Points Waves 공식 예제](https://threejs.org/examples/#webgl_points_waves), [Three.js 예제 목록](https://threejs.org/examples/)
```text
- 스타일: 어두운 배경 위 파티클 아트. Points 5만 개를 ShaderMaterial로 그리고, 위치는 vertex shader에서 uTime과 noise로 계산.
- 모양 전환: {구 → 로고 형태}로 점들이 morph. 모든 움직임은 uTime=frame/30 기반, Math.random은 초기화 때 seed 고정으로만.
```

### 스타일: 실사 PBR 제품 뷰
- 모습: 금속·유리 재질이 주변 빛을 자연스럽게 반사하며 천천히 회전하는 제품 쇼케이스 화면.
- 기술: glTF 모델 + `MeshPhysicalMaterial`, HDR 환경맵(`PMREMGenerator`), 접촉 그림자, ACESFilmic tone mapping.
- 맞는 곳: 웹 제품 상세 페이지와 같은 소스로 홍보 영상도 뽑을 때. 수고 중간, 렌더 빠름. 품질 천장은 Blender Cycles보다 낮아요.
- 함정: tone mapping과 출력 색공간(`SRGBColorSpace`)을 안 맞추면 색이 탁해요. 바닥 접촉 그림자가 없으면 제품이 떠 보여요.
- 참고: [glTF 로더 공식 예제](https://threejs.org/examples/#webgl_loader_gltf)
```text
- 스타일: 실사 제품 뷰. {model.glb}를 HDR 스튜디오 환경맵(PMREMGenerator)으로 비추고 ACESFilmic tone mapping, 출력은 SRGBColorSpace.
- 바닥에 부드러운 접촉 그림자, 카메라는 제품 주위를 10초에 120도 천천히 회전.
```

### 스타일: 레트로 픽셀·하프톤 후처리
- 모습: 3D 장면이 굵은 도트나 인쇄물 망점처럼 보이는, 레트로 게임·팝아트 느낌의 화면.
- 기술: 후처리 pass로 화면 전체 변환. 픽셀화는 `RenderPixelatedPass`, 망점은 `HalftonePass`.
- 맞는 곳: 3D로 픽셀아트 느낌을 내고 싶을 때, 팝아트 포스터 모션. 수고 낮음.
- 함정: 픽셀 크기가 출력 해상도와 안 맞으면 도트 크기가 들쭉날쭉해요. 최종 해상도 기준으로 정수 픽셀 크기를 정해요.
- 참고: [Pixel 후처리 공식 예제](https://threejs.org/examples/#webgl_postprocessing_pixel), [Halftone 공식 예제](https://threejs.org/examples/#webgl_postprocessing_rgb_halftone)
```text
- 후처리: EffectComposer에 RenderPixelatedPass(pixelSize 6, 1080 기준 정수)를 걸어 3D를 픽셀아트처럼. 재질은 flatShading 단색, 팔레트 16색 이내.
```

### 스타일: React Three Fiber 조립형
- 모습: 모양 자체는 위 스타일들과 같고, React 컴포넌트로 3D 장면을 조립해 Remotion이나 웹사이트와 한 코드베이스로 써요.
- 기술: React Three Fiber(R3F) + `drei`(카메라·환경맵·텍스트 도우미) + `@react-three/postprocessing`.
- 맞는 곳: 이미 React 프로젝트가 있거나 Remotion 템플릿 안에 3D를 넣을 때. 수고 중간.
- 함정: `useFrame`은 실시간 기준이라 영상 렌더에서는 외부 `frame` prop(`frame / 30`)이나 Remotion `useCurrentFrame()` 기준으로 계산해야 해요.
- 참고: [React Three Fiber 문서](https://r3f.docs.pmnd.rs/getting-started/introduction), [drei](https://github.com/pmndrs/drei)
```text
- 구현: React Three Fiber + drei로 장면을 컴포넌트 단위(<Clouds/>, <Grass/>, <Hero/>)로 나눠줘. 후처리는 @react-three/postprocessing.
- 시간은 useFrame의 clock이 아니라 외부에서 넣는 frame prop(frame/30) 기준으로 계산하게 해서 결정적 렌더가 되게.
```
