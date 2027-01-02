# 기술스택 매트릭스 (Flow · ReelForge · 하이브리드 · 코드 5종)

## 1. 디자인 형식 × 캐릭터 표현 → 최적 스택 매핑

| 디자인 형식 | 캐릭터 표현 | 1순위 추천 스택 | 대안 스택 | 선택 이유 |
|---|---|---|---|---|
| `character-story-mv` | `ai-keyframe-i2v` | `flow-studio` | `hybrid-flow-remotion` | 10종 상업 스타일 + 캐릭터 턴어라운드 + Frames I2V 멀티씬 일관성 |
| `character-story-mv` | `hybrid-ai-code` | `hybrid-flow-remotion` | `hybrid-flow-reelforge` | AI 배경/캐릭터에 가사·박자·도표·자막을 1프레임 정밀도로 합성 |
| `character-story-mv` | `3d-cg` | `code-blender` | `code-threejs` | 스타일라이즈드 CG·조명 품질은 Blender EEVEE, 빠른 웹 3D·네온은 Three.js |
| `host-explainer` | `mascot-overlay` | `hybrid-flow-remotion` | `hybrid-flow-reelforge` | Flow `--transparent` 표정 PNG 3~5장 + 코드 립싱크·자료·자막 동기화 |
| `host-explainer` | `svg-rig` | `code-motion-canvas` | `code-remotion` | 외곽선 벡터 캐릭터·코드 블록·다이어그램·나레이션 이벤트 싱크 |
| `kinetic-infographic` | `none` | `reelforge` | `code-remotion` / `code-motion-canvas` | HTML 결정론 모션 + edge-tts + 1fps Strip QC 일괄 파이프라인 |
| `kinetic-infographic` | `none` (수식·차트) | `code-python` | `code-motion-canvas` | Manim 수식 변환, matplotlib CSV 차트 애니메이션 최적화 |
| `live-motion-overlay` | `none` / `mascot-overlay` | `hybrid-flow-remotion` | `flow-studio` | 실사·실사 AI 컷 위에 Whisper 단어 자막·로워서드·콜아웃 합성 |
| `illustrated-essay` | `ai-keyframe-i2v` / `none` | `flow-studio` | `hybrid-flow-reelforge` | 세계관 화풍 잠금 키프레임 + 은은한 카메라워크·감성 자막 |

---

## 2. 통합 영상 도구 3종

### Flow Studio (`flow-studio`)
- **역할**: Google Flow(Nano Banana 3 이미지 / Omni·Veo 영상) 기반 실사·애니메이션·일러스트 생성, 객체 편집, 투명 PNG(`--transparent`), 캐릭터·세계관 설정시트, 멀티씬 `story` 파이프라인.
- **상업 스타일 10종 (`--video-style`)**:
  - 실사: `luxury_cf`(브랜드 CF, 24fps), `k_drama_cinema`(K-드라마, 24fps), `editorial_docu`(매거진 다큐, 24fps), `vintage_analog`(16mm 필름, 24fps), `cyber_neon`(네온 뮤비, 24fps), `viral_shorts_pop`(고리텐션 쇼츠, 30fps)
  - 애니메이션·일러스트: `anime_feature`(극장판 2D, 24fps), `pixar_3d`(3D CGI, 24fps), `webtoon_motion`(감성 인스타툰, 24fps), `clay_stopmotion`(클레이 스톱모션, 15fps)
- **주의**: 화면 내 한글 텍스트는 AI가 깨뜨리기 쉬우므로 `story` 기본값(화면 텍스트 금지)을 유지하고 자막·타이포는 합본 단계나 코드 스택에서 얹어요.

### ReelForge (`reelforge`)
- **역할**: 브리프·대본으로 나레이션(`edge-tts`), 동기화 자막, 풀블리드 HTML 모션그래픽을 결정론 파이프라인으로 제작하고 1fps Strip QC(13종 금지 심사)로 마감.
- **적합**: 정보·지식 쇼츠, 뉴스 요약, 제품 설명, 데이터·타이포 중심 영상.
- **주의**: `scene_specs.json`에 `duration` 수동 입력 금지(오디오에서 자동 산출), 생성 이미지는 `reelforge.ts images`로 공급.

### 하이브리드 (`hybrid-flow-remotion` · `hybrid-flow-reelforge`)
- **역할**: AI 비주얼(캐릭터·배경·삽화·투명 컷아웃)의 표현력과 코드 스택의 텍스트·가사·도표·박자·데이터 정밀도를 결합.
- **적합**: 동요/가사 뮤비, 마스코트 호스트 강의, 일러스트+자막 쇼츠, 브랜드 리포트.

---

## 3. 코드 기반 영상 스택 5종 선택 기준

### 1) Python (`code-python`)
- **세부 라이브러리와 강점**:
  - **Manim Community** (권장) / **ManimGL**: 칠판 수식 변환(`MathTex`, `TransformMatchingTex`), 물리·알고리즘 시연. `manim-voiceover`로 대본 길이 자동 동기화 가능.
  - **matplotlib (`FuncAnimation` + `FFMpegWriter`)**: CSV 데이터 기반 막대 경주·추이 차트.
  - **numpy + Pillow / pycairo / skia-python**: 종이 grain·2~3단계 포스터라이즈 음영·그림책 페인터리 직접 렌더.
  - **Pyxel / pygame**: 16색 팔레트·정수 배율(`NEAREST`) 레트로 픽셀아트 루프.
  - **py5 / vsketch**: 시드 고정 노이즈 기반 제너러티브·추상 아트 루프.
- **함정·확인법**: LaTeX·한글 폰트(Pretendard 등) 설치 여부를 먼저 확인하고, 픽셀 for문 대신 numpy 벡터 연산을 써요. ffmpeg 결합 시 `-pix_fmt yuv420p`를 반드시 지정하고 시작·중간·끝 3프레임 PNG를 먼저 확인해요.

### 2) Motion Canvas (`code-motion-canvas`)
- **강점**: TypeScript + JSX generator(`makeScene2D`) 기반 2D 플랫 벡터 모션. 굵은 외곽선, `easeOutElastic`/`easeOutBack` 탄성 이징, `Code` 컴포넌트 diff 애니메이션, `Line`/`Spline` draw-on 다이어그램, `Layout` 자동 배치, `waitUntil()` 나레이션 타임 이벤트.
- **적합**: 개발·코드 튜토리얼, 아키텍처·흐름도 설명, 만화풍 인포그래픽.
- **함정·확인법**: generator에서 `yield*` 누락 시 동작이 건너뛰어져요. 외곽선 두께·팔레트는 `theme.ts` 상수로 통일하고, 대량 자동 배치 렌더가 필요하면 Remotion을 선택해요.

### 3) Remotion (`code-remotion`)
- **강점**: React 컴포넌트 기반 프레임 결정적(`useCurrentFrame`) 영상 렌더. `spring()`/`interpolate()`, `@remotion/transitions`, `@remotion/captions`(Whisper 단어별 숏폼 자막), zod props 파라미터화 대량 생산, `@remotion/lottie`, `@remotion/three`, 오디오 파형(`visualizeAudio`).
- **적합**: 같은 포맷의 시리즈/데이터 영상 반복 생산, 박자·가사·자막 싱크, AI 컷아웃 마스코트 합성.
- **함정·확인법**: CSS `transition`·`setTimeout` 금지(모든 움직임은 `useCurrentFrame()` 기준), 웹폰트는 `delayRender`로 로드 완료 보장. 회사 규모(4인 이상 영리 조직 등)에 따라 상용 라이선스 조건을 사전 확인해요.

### 4) Three.js / React Three Fiber (`code-threejs`)
- **강점**: 실시간 WebGL 3D. `EffectComposer` + `UnrealBloomPass` 네온 빛번짐, `MeshToonMaterial` + `NearestFilter` 카툰 셀셰이딩, `flatShading` 로우폴리 디오라마, `Points` + `ShaderMaterial` 파티클 아트, glTF PBR 제품 뷰, R3F로 Remotion과 코드 공유.
- **적합**: 빠른 3D 인트로, 네온·에너지·파티클 연출, 웹과 동일한 3D 에셋 영상화.
- **함정·확인법**: `requestAnimationFrame`이나 `Math.random()` 실시간 호출 금지 — `t = frame / fps`와 시드 고정 노이즈로 결정적 PNG 시퀀스를 저장한 뒤 ffmpeg로 인코딩해요.

### 5) Blender (`code-blender`)
- **강점**: 오프라인 3D 렌더(`blender -b -P script.py -a`). **EEVEE**(장난감 같은 스타일라이즈드 CG, `Shader to RGB` 툰 셰이딩, Geometry Nodes 모션그래픽), **Cycles**(실사 시네마틱·스튜디오 제품 턴테이블), **Grease Pencil**(3D 공간 속 2D 손그림 패럴랙스).
- **적합**: 고품질 3D 마스코트 단편, 제품 광고, 영화 수준의 빛·그림자·재질.
- **함정·확인법**: `blender --version`을 먼저 확인해 버전별 `bpy` API(EEVEE 엔진 식별자, Grease Pencil 구조, 노드 소켓명)를 분기해요. 풀 렌더 전 25~50% 해상도로 3프레임 테스트 렌더해 프레임당 시간을 먼저 측정해요.
