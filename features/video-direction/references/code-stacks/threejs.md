# Three.js / React Three Fiber (`code-threejs`)

> **오프라인 렌더 전용 예외 (`browser-aside-only` 정합)**: 로컬 오프라인 WebGL 캔버스 프레임 캡처용 headless Chrome/Chromium(또는 Remotion/Vite 로컬 캡처)만 허용(웹 탐색·로그인·스크래핑·`Google Chrome.app` 금지 유지).

#### 특징 · 방식 · 주의 · 비용
- **특징·방식**: `Scene`+`PerspectiveCamera`+`WebGLRenderer`, `HemisphereLight`+`DirectionalLight`, `scene.fog`, 구 `InstancedMesh` 구름, 풀 `InstancedMesh`+vertex shader 바람, `TubeGeometry`+additive+`EffectComposer`/`UnrealBloomPass`.
- **영상 추출(내장 mp4 없음)**: (1) **결정적 렌더(권장)** `t = frame / 30` 고정 진행 → `canvas.toBlob()` PNG 시퀀스 → `ffmpeg` (2) 실시간 `captureStream(30)`+`MediaRecorder`(렉 시 프레임 드롭).
- **주의·비용**: `requestAnimationFrame` 녹화 금지(재현 불가). Blender Cycles급 간접광은 어렵지만 프레임당 수십 ms 초고속. MIT 무료.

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

### 스타일: 스타일라이즈드 + 네온 bloom (기본)
- **개요·기술**: `EffectComposer`+`UnrealBloomPass`, additive 재질, `scene.fog`. 빛·에너지·테크 인트로. 수고 중간·렌더 빠름.
- **함정**: 강한 bloom 시 전체 뿌옇게 뜸 → `threshold` 상향 또는 selective bloom.
- **참고**: [Unreal Bloom 공식 예제](https://threejs.org/examples/#webgl_postprocessing_unreal_bloom)
```text
- 효과: UnrealBloomPass threshold 0.8 이상으로 밝은 재질만 빛나게(selective bloom), 배경과 지형은 bloom을 받지 않게.
```

### 스타일: 카툰 셀셰이딩 3D
- **개요·기술**: `MeshToonMaterial`+`gradientMap`, 외곽선은 `OutlineEffect`/inverted hull(선택 강조 `OutlinePass`). 캐릭터·게임 홍보. 수고 중간·렌더 빠름.
- **함정**: `gradientMap`에 `NearestFilter` 미적용 시 경계 뭉개짐, 외곽선 두께 거리 의존.
- **참고**: [Toon 재질 공식 예제](https://threejs.org/examples/#webgl_materials_toon), [Outline 공식 예제](https://threejs.org/examples/#webgl_postprocessing_outline)
```text
- 스타일: 카툰 셀셰이딩. 모든 물체는 MeshToonMaterial + 3단계 gradientMap(NearestFilter), OutlineEffect로 검은 외곽선(두께 0.004 정도).
- 색은 채도 높은 단색, 그림자 색은 보라 계열. bloom 같은 후처리는 쓰지 마.
```

### 스타일: 로우폴리
- **개요·기술**: `flatShading: true`, 저폴리곤(`Icosahedron`/`Cone`)+꼭짓점 noise, 무료 모델 Poly Pizza. 디오라마·아이소메트릭·가벼운 3D 루프. 수고 낮음~중간·매우 빠름.
- **함정**: 단일 조명 시 밋밋함(방향광+반대 보조광), 외부 모델 라이선스(CC-BY 등) 확인.
- **참고**: [Three.js 문서](https://threejs.org/docs/), [Poly Pizza](https://poly.pizza/)
```text
- 스타일: 로우폴리 디오라마. 모든 재질 flatShading true, 파스텔 팔레트 5색, 나무는 Cone/Icosahedron(detail 0~1) 조합,
  지형은 PlaneGeometry 꼭짓점을 noise로 들어 올리기. 조명은 DirectionalLight + 반대쪽 약한 보조광, 카메라는 위에서 내려다보는 45도.
```

### 스타일: 파티클·셰이더 아트
- **개요·기술**: `Points`+`ShaderMaterial`, 풀스크린 fragment shader, 대량은 GPGPU/WebGPU compute. 뮤비·오프닝·브랜드 무드. 수고 높음(GLSL)·렌더 빠름.
- **함정**: 매 프레임 `Math.random()` 금지(흔들림) → seed 고정 noise+시간 함수만 사용.
- **참고**: [Points Waves 공식 예제](https://threejs.org/examples/#webgl_points_waves), [Three.js 예제 목록](https://threejs.org/examples/)
```text
- 스타일: 어두운 배경 위 파티클 아트. Points 5만 개를 ShaderMaterial로 그리고, 위치는 vertex shader에서 uTime과 noise로 계산.
- 모양 전환: {구 → 로고 형태}로 점들이 morph. 모든 움직임은 uTime=frame/30 기반, Math.random은 초기화 때 seed 고정으로만.
```

### 스타일: 실사 PBR 제품 뷰
- **개요·기술**: glTF+`MeshPhysicalMaterial`+HDR(`PMREMGenerator`)+접촉 그림자+ACESFilmic tone mapping. 웹 제품 페이지 공용 쇼케이스. 수고 중간·빠름(품질 천장은 Cycles 미만).
- **함정**: tone mapping·`SRGBColorSpace` 미설정 시 탁함, 접촉 그림자 누락 시 뜸.
- **참고**: [glTF 로더 공식 예제](https://threejs.org/examples/#webgl_loader_gltf)
```text
- 스타일: 실사 제품 뷰. {model.glb}를 HDR 스튜디오 환경맵(PMREMGenerator)으로 비추고 ACESFilmic tone mapping, 출력은 SRGBColorSpace.
- 바닥에 부드러운 접촉 그림자, 카메라는 제품 주위를 10초에 120도 천천히 회전.
```

### 스타일: 레트로 픽셀·하프톤 후처리
- **개요·기술**: `RenderPixelatedPass`(도트)·`HalftonePass`(망점) 후처리. 3D 픽셀·팝아트 모션. 수고 낮음.
- **함정**: 출력 해상도 약수 아닌 픽셀 크기 시 도트 불균일 → 정수 픽셀 크기 지정.
- **참고**: [Pixel 후처리 공식 예제](https://threejs.org/examples/#webgl_postprocessing_pixel), [Halftone 공식 예제](https://threejs.org/examples/#webgl_postprocessing_rgb_halftone)
```text
- 후처리: EffectComposer에 RenderPixelatedPass(pixelSize 6, 1080 기준 정수)를 걸어 3D를 픽셀아트처럼. 재질은 flatShading 단색, 팔레트 16색 이내.
```

### 스타일: React Three Fiber 조립형
- **개요·기술**: R3F+`drei`+`@react-three/postprocessing` 컴포넌트 조립. React/Remotion 공용 3D. 수고 중간.
- **함정**: `useFrame` clock 대신 외부 `frame` prop(`frame/30`) 또는 `useCurrentFrame()` 기준.
- **참고**: [React Three Fiber 문서](https://r3f.docs.pmnd.rs/getting-started/introduction), [drei](https://github.com/pmndrs/drei)
```text
- 구현: React Three Fiber + drei로 장면을 컴포넌트 단위(<Clouds/>, <Grass/>, <Hero/>)로 나눠줘. 후처리는 @react-three/postprocessing.
- 시간은 useFrame의 clock이 아니라 외부에서 넣는 frame prop(frame/30) 기준으로 계산하게 해서 결정적 렌더가 되게.
```

## 움직임 · 싱크 · 효과 퀄리티 포인트

- **포스트프로세싱 스택**: `EffectComposer`에 `UnrealBloomPass`(selective `threshold >= 0.8`), `BokehPass`(피사체 DOF), 미세 Chromatic Aberration·Vignette 셰이더를 조합하고 `ACESFilmicToneMapping`+`SRGBColorSpace`로 계조를 확보해요.
- **카메라 댐핑 · 접지감**: 카메라는 급가속 없는 베지어/지수 댐핑(`t = frame/fps` 결정적 적분)으로 2~4% 슬로우 푸시·오빗을 유지하고, 바닥 컨택트 섀도우로 오브젝트 부유감을 없애요.
- **Audio-First 싱크**: `video.ts sync <audio> --fps 30 --out sync-map.json`을 렌더 스크립트에 로드해 `beats`/`onsets`에서 bloom intensity·파티클 펄스·4~6f 감쇠 카메라 쉐이크를 트리거해요.
- **사운드 · 피니싱**: PNG 시퀀스 인코딩 후 `video.ts mix`(`whoosh_heavy`·`sub_drop`·`glitch` 등) + `video.ts fx finish --preset neon_cyber|cinema_warm`으로 그레인·블룸 톤을 통합해요.
