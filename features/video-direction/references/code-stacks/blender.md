# Blender (`code-blender`)

#### 특징 · 방식 · 버전 주의 · 비용
- **특징·방식**: 깔끔한 오프라인 3D CG(metaball 구름+AO, Bezier+bevel 튜브 비행운, Geometry Nodes 풀 산포, Sky Texture+Sun, Follow Path). `blender -b -P build_scene.py -a` → PNG 시퀀스 → `ffmpeg`. 엔진: **EEVEE**(빠름) / **Cycles**(path tracing).
- **버전 분기 필수**: `blender --version` 확인 + `bpy.app.version` 분기 — EEVEE 식별자는 **4.2~4.5** `'BLENDER_EEVEE_NEXT'`, **5.0+** `'BLENDER_EEVEE'`; **Grease Pencil**은 **4.3** 구조 변경.
- **렌더·비용**: EEVEE 프레임당 수 초, Cycles GPU 수십 초~수 분(25~50% 3프레임 테스트 먼저, 풀은 시야 근처만 고밀도). GPL 무료(렌더/GPU 비용).

#### 기본 프롬프트 템플릿
```text
Blender Python(bpy) 스크립트 하나로 10초짜리 3D 애니메이션 장면을 만들고 렌더해줘. 기존 .blend 없이 빈 장면에서 시작.
- 스타일: 장난감 같은 깔끔한 스타일라이즈드 CG. 구름은 metaball 여러 개를 뭉쳐 매끈하게, 흰색 + 약한 subsurface 느낌.
  풀은 Geometry Nodes로 언덕 표면에 촘촘히 산포(카메라 근처만 밀도 높게). 하늘은 Sky Texture, 해는 Sun light, 부드러운 그림자와 AO.
- 장면: {장면 설명}
- 움직임: 주인공은 Bezier curve를 Follow Path로 따라가고, 뒤에 bevel 준 흰 튜브 비행운이 남게(curve의 bevel_factor_end 애니메이션).
  카메라는 {예: 낮은 시점에서 천천히 옆으로 이동}. keyframe 보간은 기본 Bezier(ease in/out).
- 렌더: 엔진 EEVEE(빠른 버전) / Cycles(고품질 버전, samples 64 + denoise) 둘 다 스위치로. 1920x1080 30fps 300프레임.
  출력은 //render/f_#### PNG 시퀀스, 끝나면 ffmpeg로 out.mp4 (libx264, yuv420p).
- 사전 검수: 풀 렌더 전 50% 해상도로 시작·중간·끝 3프레임 PNG를 먼저 렌더해 구도·조명·프레임당 렌더 시간을 확인할 수 있게 해줘.
- 실행 명령: blender -b -P build_scene.py -a. Blender 버전에 따라 바뀌는 API(엔진 이름 등)는 버전을 확인해서 분기해줘.
```

### 스타일: 장난감 같은 스타일라이즈드 CG (EEVEE, 기본)
- **개요·기술**: EEVEE, metaball·subdivision, Sky Texture+Sun. 캐릭터 단편·브랜드 마스코트. 수고 높음·프레임당 수 초.
- **함정**: 반사·간접광 정확도 Cycles 미만(유리·금속 주역은 Cycles).
- **참고**: [Blender EEVEE 매뉴얼](https://docs.blender.org/manual/en/latest/render/eevee/index.html)
```text
- 렌더: 엔진 EEVEE(버전에 맞춰 분기), 그림자·AO 켜고 samples 32. 재질은 Principled BSDF roughness 0.5 이상으로 무광, 모서리는 bevel modifier로 둥글게.
```

### 스타일: 실사 시네마틱 (Cycles)
- **개요·기술**: Cycles path tracing, HDRI, DOF, OpenImageDenoise, Filmic/AgX. 건축·트레일러·실사 합성. 수고 높음·GPU 프레임당 수십 초~수 분.
- **함정**: 저해상도 3프레임으로 samples 결정+denoise, GPU(Metal/CUDA/OptiX) 미설정 시 CPU 폭주.
- **참고**: [Blender Cycles 매뉴얼](https://docs.blender.org/manual/en/latest/render/cycles/index.html), [Blender Studio 오픈 무비](https://studio.blender.org/films/)
```text
- 렌더: 엔진 Cycles, 장치는 GPU(macOS면 Metal) 자동 설정, samples 128 + OpenImageDenoise, 카메라 DOF f/2.8로 주인공에 초점.
- 조명은 HDRI 환경광 하나 + 키 라이트 하나. 먼저 25% 해상도로 3프레임 테스트 렌더해 프레임당 시간을 알려줘.
```

### 스타일: 실사 제품 렌더 (스튜디오 턴테이블)
- **개요·기술**: Cycles+cyclorama 곡면 배경, Area light 3점 조명, 턴테이블 회전, Principled BSDF. 제품·상세페이지 광고. 수고 중간(모델 보유 시)·Cycles 시간.
- **함정**: 외부 CAD 단위 불일치 → 실제 크기(m) 스케일 보정 먼저.
- **참고**: [Blender Cycles 매뉴얼](https://docs.blender.org/manual/en/latest/render/cycles/index.html)
```text
- 스타일: 스튜디오 제품 렌더. 흰 곡면 배경(바닥과 벽이 둥글게 이어진 plane), Area light 3개(키·필·림), {model} 실제 크기로 스케일.
- 움직임: 10초에 360도 턴테이블, 마지막 1초는 정면에서 멈춤. 엔진 Cycles samples 256 + denoise.
```

### 스타일: 2D 손그림 애니메이션 (Grease Pencil)
- **개요·기술**: 3D 공간 내 2D 스트로크. 손그림 단편·애니마틱·2D+3D 혼합. 수고 매우 높음.
- **함정**: 손그림 선 코드 생성 부적합(직접 작화/SVG 가져오기), 4.3+ API 변경 주의.
- **참고**: [Grease Pencil 매뉴얼](https://docs.blender.org/manual/en/latest/grease_pencil/index.html), [Blender Studio "Hero"](https://studio.blender.org/projects/hero/)
```text
- 스타일: Grease Pencil 2D 손그림. {svg 파일 또는 직접 그린 레이어}를 3D 공간에 깊이별로 배치하고 카메라를 천천히 앞으로 밀어 parallax.
- 버전 확인: 설치된 Blender 버전을 먼저 확인하고 4.3 이후 Grease Pencil API 기준으로 작성. 선 그리기 자체는 자동 생성하지 말고 가져오기로.
```

### 스타일: NPR 툰 셰이딩 (Shader to RGB, Freestyle)
- **개요·기술**: EEVEE 전용 `Shader to RGB`→`Color Ramp`(Constant) 계단 음영 + Freestyle 또는 Solidify(뒤집은 법선) 외곽선. 애니 캐릭터·만화풍 제품·게임. 수고 높음·EEVEE(+Freestyle 추가).
- **함정**: `Shader to RGB`는 Cycles 미지원, 복잡한 씬 Freestyle 느림.
- **참고**: [Shader to RGB 노드 매뉴얼](https://docs.blender.org/manual/en/latest/render/shader_nodes/color/shader_to_rgb.html), [Freestyle 매뉴얼](https://docs.blender.org/manual/en/latest/render/freestyle/index.html)
```text
- 스타일: 툰 셰이딩. 엔진은 반드시 EEVEE. 재질은 Diffuse BSDF → Shader to RGB → Color Ramp(Constant, 3단계) → Emission.
- 외곽선: Freestyle 켜고 실루엣·경계선만, 두께 2px 검정. 렌더가 너무 느리면 Solidify(뒤집은 법선) 외곽선으로 대체.
```

### 스타일: Geometry Nodes 모션그래픽
- **개요·기술**: 절차적 모델링·인스턴싱, Simulation Zone, Scene Time. 3D 로고·음악 시각화·추상 루프. 수고 높음·EEVEE 빠름.
- **함정**: 버전별 노드·소켓명 변동 → 설치 버전 이름 먼저 출력 확인.
- **참고**: [Geometry Nodes 매뉴얼](https://docs.blender.org/manual/en/latest/modeling/geometry_nodes/index.html)
```text
- 스타일: Geometry Nodes 모션그래픽. 20x20 격자에 큐브 인스턴스, 높이는 Scene Time + 중심 거리로 만든 sin 파도, 색은 높이에 따라 2색 그라데이션.
- 구현: 노드 트리를 bpy로 생성하되, 설치된 Blender 버전의 노드 이름·소켓 이름을 먼저 출력해 확인하고 작성. 엔진 EEVEE.
```

## 움직임 · 싱크 · 효과 퀄리티 포인트

- **물리 · 광학 3요소**: `scene.render.use_motion_blur = True`(`motion_blur_shutter = 0.5`), 카메라 DOF(`use_dof = True`, `aperture_fstop = 2.8`·focus object 바인딩), `AgX` 뷰 트랜스폼으로 CG 플랫함을 없애요.
- **컴포지터 마감**: Compositor 노드에서 `Glare`(`FOG_GLOW`, threshold 1.0~1.5)로 하이라이트 블룸을 주고, `Lens Distortion`(미세 dispersion `0.003~0.008`)으로 광학 질감을 보강해요.
- **Graph Editor 오버슈트**: 주요 오브젝트·카메라 키프레임은 Bezier 핸들 또는 `BACK` 보간·보조 키프레임으로 2~4f 안티시페이션과 4~8% 오버슈트·팔로우스루를 설계해요.
- **Audio-First 싱크 · 후반**: `video.ts sync`의 `beats`/`onsets` 프레임을 `bpy` 키프레임·타임라인 마커에 직접 스냅하고, PNG 시퀀스 인코딩 후 `video.ts mix` + `fx finish --preset cinema_warm|anime_pop` + `video.ts qc`로 마감해요.
