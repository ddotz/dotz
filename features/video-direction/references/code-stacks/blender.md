# Blender (`code-blender`)

#### 대표 스타일의 화면 특징
- **오프라인 3D 렌더의 깔끔한 장난감 CG**: 구름은 metaball처럼 서로 녹아 붙은 매끈한 덩어리 + 부드러운 AO 그림자, 궤적은 굵은 흰 튜브(Curve + bevel), 풀은 촘촘한 hair particle/Geometry Nodes 산포로 멀수록 밀도가 자연스럽게 줄어들어요.
- 효과 글자나 과한 bloom 없이 형태·재질·빛·낮은 광각 카메라로 승부해요.

#### 만드는 방식
- `bpy` 스크립트로 빈 장면에서 생성해요: 지형(plane + subdivision + displace), 풀(Geometry Nodes `Distribute Points on Faces` + `Instance on Points`), 구름(metaball), 비행운(Bezier curve + bevel depth), 이동(Follow Path constraint).
- 하늘은 World의 Sky Texture, 해는 Sun light. 엔진은 **EEVEE**(빠름) 또는 **Cycles**(path tracing, 느리지만 사실적).
- 렌더: `blender -b -P build_scene.py -a` (headless CLI). 중간 중단에 대비해 PNG 시퀀스로 뽑고 `ffmpeg`로 결합하는 쪽이 안전해요.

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

#### 공통 주의할 점 (버전 분기 필수)과 비용
- **`bpy` API는 버전마다 바뀌어요**:
  - EEVEE 엔진 식별자: **Blender 4.2~4.5**는 `'BLENDER_EEVEE_NEXT'`, **Blender 5.0+**는 `'BLENDER_EEVEE'`. 스크립트 작성 전 반드시 `blender --version`을 확인하고 `bpy.app.version`으로 분기해요.
  - **Grease Pencil**도 Blender 4.3에서 새 구조로 바뀌어 구버전 스크립트가 깨져요.
- 렌더 시간이 가장 길어요: EEVEE는 1080p 프레임당 수 초, Cycles는 GPU라도 프레임당 수십 초~수 분(300프레임이면 몇 시간 가능). 먼저 해상도 25~50%, 3프레임 테스트 렌더로 프레임당 시간을 확인해요.
- 풀 산포 개수를 과하게 잡으면 메모리가 터지므로 카메라 시야 근처만 밀도를 높여요.
- 비용: 무료(GPL)예요. 사실상 렌더 시간과 GPU 비용이에요.

### 스타일: 장난감 같은 스타일라이즈드 CG (EEVEE, 기본)
- 모습: 매끈한 덩어리, 부드러운 그림자, 밝은 색의 단편 애니 같은 깔끔한 3D.
- 기술: EEVEE, metaball·subdivision, Sky Texture + Sun.
- 맞는 곳: 캐릭터 단편, 브랜드 마스코트 영상. 수고 높음, 렌더 프레임당 수 초.
- 함정: EEVEE는 반사·간접광이 Cycles보다 부정확해요. 유리·금속이 주인공이면 Cycles를 써요.
- 참고: [Blender EEVEE 매뉴얼](https://docs.blender.org/manual/en/latest/render/eevee/index.html)
```text
- 렌더: 엔진 EEVEE(버전에 맞춰 분기), 그림자·AO 켜고 samples 32. 재질은 Principled BSDF roughness 0.5 이상으로 무광, 모서리는 bevel modifier로 둥글게.
```

### 스타일: 실사 시네마틱 (Cycles)
- 모습: 실제 카메라로 찍은 것 같은 빛, 반사, 그림자, 피사계 심도가 있는 영화 같은 컷.
- 기술: Cycles(path tracing), HDRI 환경광, 카메라 DOF, OpenImageDenoise, Filmic/AgX 색 관리.
- 맞는 곳: 건축·인테리어, 시네마틱 트레일러, 실사 합성. 수고 높음, 렌더 프레임당 수십 초~수 분(GPU 기준, 대략치).
- 함정: samples가 낮으면 노이즈, 높으면 시간이 폭증해요. 저해상도 3프레임으로 samples를 정하고 denoise를 켜요. GPU(Metal/CUDA/OptiX) 설정을 빼먹으면 CPU로 돌아 몇 배 느려요.
- 참고: [Blender Cycles 매뉴얼](https://docs.blender.org/manual/en/latest/render/cycles/index.html), [Blender Studio 오픈 무비](https://studio.blender.org/films/)
```text
- 렌더: 엔진 Cycles, 장치는 GPU(macOS면 Metal) 자동 설정, samples 128 + OpenImageDenoise, 카메라 DOF f/2.8로 주인공에 초점.
- 조명은 HDRI 환경광 하나 + 키 라이트 하나. 먼저 25% 해상도로 3프레임 테스트 렌더해 프레임당 시간을 알려줘.
```

### 스타일: 실사 제품 렌더 (스튜디오 턴테이블)
- 모습: 무한 곡면 배경 위에서 제품이 천천히 돌고, 부드러운 박스 조명이 표면을 훑는 광고 컷.
- 기술: Cycles + 곡면 배경(cyclorama), Area light 3점 조명, 턴테이블 회전 keyframe, Principled BSDF(금속·유리·코팅).
- 맞는 곳: 제품 광고, 쇼핑몰 상세 영상, 크라우드펀딩 페이지. 수고 중간(모델이 있으면), 렌더는 Cycles 기준.
- 함정: CAD 등 외부 모델의 크기 단위가 다르면 조명이 엉뚱하게 보여요. 실제 크기(m)로 스케일을 맞추고 시작해요.
- 참고: [Blender Cycles 매뉴얼](https://docs.blender.org/manual/en/latest/render/cycles/index.html)
```text
- 스타일: 스튜디오 제품 렌더. 흰 곡면 배경(바닥과 벽이 둥글게 이어진 plane), Area light 3개(키·필·림), {model} 실제 크기로 스케일.
- 움직임: 10초에 360도 턴테이블, 마지막 1초는 정면에서 멈춤. 엔진 Cycles samples 256 + denoise.
```

### 스타일: 2D 손그림 애니메이션 (Grease Pencil)
- 모습: 손으로 그린 선과 색의 2D 애니메이션인데, 카메라가 3D 공간 안을 움직여 깊이감이 있는 화면.
- 기술: Grease Pencil(3D 공간에 그리는 2D 스트로크).
- 맞는 곳: 손그림 단편, 스토리보드 애니마틱, 2D+3D 혼합 연출. 수고 매우 높음(직접 작화 비중 큼).
- 함정: 손그림 선 자체를 코드로 생성하기는 어려워요. 장면 세팅·카메라·레이어 구성은 스크립트로 돕되 선은 직접 그리거나 SVG를 가져와요. Blender 4.3 이후 Grease Pencil API 변경에 주의해요.
- 참고: [Grease Pencil 매뉴얼](https://docs.blender.org/manual/en/latest/grease_pencil/index.html), [Blender Studio "Hero"](https://studio.blender.org/projects/hero/)
```text
- 스타일: Grease Pencil 2D 손그림. {svg 파일 또는 직접 그린 레이어}를 3D 공간에 깊이별로 배치하고 카메라를 천천히 앞으로 밀어 parallax.
- 버전 확인: 설치된 Blender 버전을 먼저 확인하고 4.3 이후 Grease Pencil API 기준으로 작성. 선 그리기 자체는 자동 생성하지 말고 가져오기로.
```

### 스타일: NPR 툰 셰이딩 (Shader to RGB, Freestyle)
- 모습: 3D 모델이 애니메이션 셀화처럼 2~3단계 음영과 검은 외곽선으로 그려진 화면. Three.js 셀셰이딩보다 선과 음영을 세밀하게 제어할 수 있어요.
- 기술: EEVEE 전용 `Shader to RGB` → `Color Ramp`(Constant) 계단 음영, 외곽선은 Freestyle 또는 Solidify(뒤집은 법선).
- 맞는 곳: 애니풍 캐릭터, 만화풍 제품 설명, 게임 시네마틱. 수고 높음, 렌더 EEVEE 수준(Freestyle은 추가 시간).
- 함정: `Shader to RGB`는 Cycles에서 동작하지 않아요. Freestyle 선은 복잡한 장면에서 렌더를 크게 늦춰요.
- 참고: [Shader to RGB 노드 매뉴얼](https://docs.blender.org/manual/en/latest/render/shader_nodes/color/shader_to_rgb.html), [Freestyle 매뉴얼](https://docs.blender.org/manual/en/latest/render/freestyle/index.html)
```text
- 스타일: 툰 셰이딩. 엔진은 반드시 EEVEE. 재질은 Diffuse BSDF → Shader to RGB → Color Ramp(Constant, 3단계) → Emission.
- 외곽선: Freestyle 켜고 실루엣·경계선만, 두께 2px 검정. 렌더가 너무 느리면 Solidify(뒤집은 법선) 외곽선으로 대체.
```

### 스타일: Geometry Nodes 모션그래픽
- 모습: 수백 개의 큐브·구가 파도처럼 솟고, 글자가 조각으로 흩어졌다 모이는 추상 3D 모션그래픽.
- 기술: Geometry Nodes(절차적 모델링·인스턴싱), Simulation Zone(프레임 간 상태 누적), Scene Time 노드.
- 맞는 곳: 브랜드 로고 인트로, 음악 시각화, 추상 루프. 수고 높음(노드 설계), 렌더 EEVEE면 빠름.
- 함정: 노드 트리를 `bpy` 코드로 만드는 건 장황하고 버전마다 노드·소켓 이름이 바뀌어요. 설치 버전 기준으로 노드/소켓 이름을 먼저 확인해요.
- 참고: [Geometry Nodes 매뉴얼](https://docs.blender.org/manual/en/latest/modeling/geometry_nodes/index.html)
```text
- 스타일: Geometry Nodes 모션그래픽. 20x20 격자에 큐브 인스턴스, 높이는 Scene Time + 중심 거리로 만든 sin 파도, 색은 높이에 따라 2색 그라데이션.
- 구현: 노드 트리를 bpy로 생성하되, 설치된 Blender 버전의 노드 이름·소켓 이름을 먼저 출력해 확인하고 작성. 엔진 EEVEE.
```
