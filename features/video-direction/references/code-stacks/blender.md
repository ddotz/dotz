# Blender (`code-blender` — 에셋 임포트 · 2.5D 투영 권장 + 절차적 3D 가이드)

> **권장 가이드 (`VD-BLENDER-001` warn)**:
> 승인 에셋(`image-to-3d-glb`, `25d-projection`, `external-asset`) 기반 워크플로가 형상 일관성과 수정 효율 면에서 가장 안정적이에요.
> 다만 Opus 등 코드 3D 역량이 충분한 모델의 절차적 Blender 씬 제작은 차단하지 않고 `warn`으로 안내해요. 일반 캐릭터 스토리·에세이·호스트 영상은 `hybrid-flow-remotion`(Flow 에셋 + `video.ts compose` 2.5D 깊이 패럴랙스 엔진)을 우선 검토하고, 절차적 Blender 씬을 진행할 때는 아래 50% 3프레임 사전 검수 체크리스트를 반드시 따르세요.

## 1. 권장 에셋 워크플로 3종 & Shot IR 계약 (`VD-BLENDER-001`)

`plan.json`의 `code-blender` 샷에 `assetSource`와 `assetPath`를 명시하면 `VD-BLENDER-001` 경고 없이 통과해요.

| 워크플로 | `assetSource` 값 | 필수 `assetPath` 예시 | 용도 |
|---|---|---|---|
| **Image-to-3D GLB 임포트** | `image-to-3d-glb` / `glb` | `assets/hero.glb` (`.glb`/`.gltf`) | Flow 원화 → Image-to-3D 변환 메쉬를 불러와 3점 조명·카메라·턴테이블 렌더 |
| **Flow 레이어 2.5D 카메라 투영** | `25d-projection` | `assets/layers/background.png` (`.png`/`.webp`) | `flow.ts layers` + `--transparent` 레이어를 3D 깊이 평면에 투영해 시네마틱 2.5D 카메라 워크 |
| **외부 CAD · 데이터 메쉬 · 리그** | `external-asset` / `cad-mesh` / `external-rig` / `fbx` / `usd` | `assets/product.step`, `rig.fbx`, `scene.usdz` | 오너 제공 CAD 제품 턴테이블, 외부 리깅 캐릭터, 데이터 기반 메쉬 시각화 |

- **버전 분기 필수**: `blender --version` 확인 + `bpy.app.version` 분기 — EEVEE 식별자는 **4.2~4.5** `'BLENDER_EEVEE_NEXT'`, **5.0+** `'BLENDER_EEVEE'`.
- **사전 3프레임 검증**: 풀 렌더 전 50% 해상도로 시작·중간·끝 3프레임 PNG를 먼저 렌더해 `read_file`로 구도·조명·프레임당 시간을 확인해요.

## 2. 워크플로 A: Image-to-3D GLB 임포트 + 조명·카메라 (`image-to-3d-glb`)

- **개요**: Flow 원화에서 생성한 `.glb`/`.gltf` 메쉬를 `bpy.ops.import_scene.gltf(filepath=...)`로 불러와 바운딩 박스 기준 자동 스케일·센터링, 3점 조명(키·필·림) + HDRI, AgX 색관리, 카메라 궤도/푸시인만 수행해요.
- **금지**: 임포트 메쉬를 대체하는 프리미티브 캐릭터·소품 조형 금지.

```text
기존 승인된 GLB 에셋({assetPath})을 Blender Python(bpy)으로 임포트해 조명·카메라만 연출해줘. 빈 씬 프리미티브 모델링 금지.
- 임포트: bpy.ops.import_scene.gltf(filepath="{assetPath}") 후 바운딩 박스 중심 정렬, 실제 크기(m) 정규화.
- 조명·배경: 매트 사이클로라마 배경 + Area light 3점 조명(키·필·림) + 은은한 HDRI, AgX 뷰 트랜스폼.
- 카메라: 85mm 렌즈, DOF f/2.8 초점 고정, {카메라 무브: 예) 완만한 30도 아크 + 미세 푸시인}.
- 렌더: EEVEE(버전 분기) 또는 Cycles(macOS Metal GPU, samples 96 + OpenImageDenoise), 1920x1080 30fps, 50% 3프레임 사전 검수 후 PNG 시퀀스 → ffmpeg libx264 yuv420p.
```

## 3. 워크플로 B: Flow 레이어 2.5D 카메라 투영 (`25d-projection`)

- **개요**: `flow.ts layers`로 분리한 `background.png`와 `--transparent` 객체 PNG를 3D 공간의 Z-depth 평면(또는 UV Project 카메라 투영 프록시)에 배치하고, 3D 카메라·DOF·볼류메트릭 헤이즈·실시간 그림자 캐처로 깊은 패럴랙스를 연출해요.
- **언제 쓰나**: 내장 `video.ts compose` 2.5D 엔진보다 강한 원근 왜곡·카메라 틸트·3D 조명 반응이 꼭 필요할 때만 승격해요.

```text
Flow layers 출력({layersDir}: background.png + 투명 객체 PNG들)을 3D 공간의 Z-depth 평면에 배치해 2.5D 카메라 투영 샷을 렌더해줘.
- 배치: 각 PNG를 알파 투명(Principled BSDF Alpha 연결, Blend Mode) 이미지 플레인으로 임포트하고 Z 깊이별로 스케일을 원근 보정(카메라 화각 기준 0프레임 프레이밍 일치).
- 카메라·광학: 35~50mm 카메라, 미세 돌리·트럭 이동, DOF f/2.8로 주 피사체 평면에 초점 고정, 씬 끝 프레임까지 레이어 경계 빈틈 노출 금지.
- 렌더: EEVEE(버전 분기), 50% 3프레임 사전 검수 후 PNG 시퀀스 → ffmpeg libx264 yuv420p.
```

## 4. 워크플로 C: 외부 CAD · 제품 메쉬 · 리그 턴테이블 (`external-asset` / `cad-mesh` / `external-rig`)

- **개요**: 외부 `.fbx`/`.usd`/`.obj`/`.stl`/`.blend` 제품·건축·리깅 에셋의 단위(mm→m) 보정, PBR 재질 정돈, 스튜디오 턴테이블·컷 연출에 사용해요.
- **함정**: 외부 CAD 단위 불일치(1000배 확대/축소) → 임포트 직후 `dimensions` 확인 및 스케일 정규화 필수.

```text
외부 에셋({assetPath})을 임포트해 스튜디오 제품 턴테이블을 렌더해줘.
- 스케일: 실제 치수(m) 보정, 바닥 z=0 접지, 콘택트 섀도 확보.
- 조명: Area light 3점 조명 + 소프트 리플렉터, Cycles GPU(Metal) samples 128 + OpenImageDenoise + AgX.
- 움직임: 8~10초 완만한 턴테이블 또는 히어로 앵글 2컷, 시작·끝 1초 정지 홀드.
```

## 5. 절차적 Blender 씬 · 에셋+GeoNodes 하이브리드 필수 체크 (Opus 등 고성능 모델)

승인 에셋 없이 `bpy` 코드로 직접 씬·기하·재질을 생성하거나 Blender MCP로 작업할 때는 풀 렌더 전 아래 5항목을 반드시 점검해요.

- **에셋 + Geometry Nodes 하이브리드 우선**: 원시 버텍스를 수동 배치하기보다 **Poly Haven**(CC0 HDRI·PBR·모델), **Sketchfab**, **Image-to-3D**(Hyper3D Rodin·Hunyuan3D), **3D Builds**(`STL`/`3MF`/`STEP` → `cad-mesh`)와 **Geometry Nodes**(`bpy.data.node_groups.new` 포인트 분산·인스턴싱)를 결합해 기하·재질 밀도를 확보해요.
- **4각도 컨택트 시트 · 3프레임 사전 육안 검수**: 풀 렌더 전 50% 해상도로 시작·중간·끝 3프레임 또는 0°/90°/180°/270° 4각도 턴테이블 PNG를 렌더하고, `video.ts critique contact-sheet --inputs a.png,b.png,c.png,d.png --out sheet.png`로 1장 시트로 묶어 `read_file` 1회로 구도·실루엣·클리핑·접지·조명 결함을 확인해요(Blender MCP/공식 Blender Lab 커넥터 사용 시 `get_viewport_screenshot` 루프 활용).
- **버전별 EEVEE 분기**: `bpy.app.version` 기준으로 `4.2~4.5`는 `'BLENDER_EEVEE_NEXT'`, `5.0+`는 `'BLENDER_EEVEE'`를 자동 선택해 버전 오류를 방지해요.
- **AgX 색관리 고정**: `scene.view_settings.view_transform = 'AgX'`(미지원 구버전만 Filmic 폴백)과 노출·룩을 명시해 하이라이트 클리핑과 플랫한 색감을 막아요.
- **PBR 셰이더 · 라이팅 체크**: 기본 단색 재질 대신 Principled BSDF(`Roughness`, `Metallic`, 노이즈/범프 텍스처, 베벨 모디파이어) + 3점 Area 라이트/HDRI + 바닥 콘택트 섀도를 확인해요.

## 6. 움직임 · 싱크 · 마감 체크포인트

- **물리 · 광학 3요소**: `scene.render.use_motion_blur = True`(`motion_blur_shutter = 0.5`), 카메라 DOF(`use_dof = True`, `aperture_fstop = 2.8`), `AgX` 뷰 트랜스폼으로 CG 플랫함을 없애요.
- **Audio-First 싱크 · 후반**: `video.ts sync`의 `beatsSec`/`onsetsSec` 프레임을 `bpy` 키프레임에 스냅하고, PNG 시퀀스 인코딩 후 `video.ts mix` + `fx finish --preset cinema_warm|clean_motion` + `video.ts qc --strip-fps 1`으로 상용 게이트(>=85)를 검증해요.
