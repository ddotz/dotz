# Python (`code-python`)

라이브러리 선택에 따라 페인터리·칠판 수식·차트·픽셀아트·제너러티브로 갈려요(Blender `bpy`는 `blender.md`).

#### 대표 페인터리 특징 · 주의 · 비용
- **특징**: 2~3단 posterize 음영(보라/회색 그림자), 매 프레임 seed가 바뀌는 종이 grain, 붓터치 풀잎·흰 꽃씨·안개, 외곽선 없는 레이어 parallax. `numpy`+`Pillow`/`pycairo`/`skia-python` → `ffmpeg`.
- **주의·비용**: 픽셀 `for`문 금지(`numpy` 벡터 연산 + noise 텍스처 재사용), 인코딩 시 `-pix_fmt yuv420p` 필수. 모두 무료 오픈소스.

#### 기본 프롬프트 템플릿
```text
Python으로 10초짜리 애니메이션 영상을 만들어줘.
- 스타일: 그림책/구아슈 느낌의 2D 페인터리. 외곽선 없음. 구름·언덕은 2~3단계 posterize 음영(밝은 면 크림색, 그림자 면 보라·회색).
  화면 전체에 종이 grain 질감(noise)을 곱하고, 매 프레임 noise seed를 조금씩 바꿔서 손그림처럼 살짝 지글거리게.
- 장면: {장면 설명. 예: 파란 하늘, 뭉게구름, 풀밭 언덕, 흙길, 풍차, 언덕을 달리는 캐릭터}
- 깊이: 하늘/먼 산/언덕/앞쪽 풀을 레이어로 나누고 서로 다른 속도로 옆으로 흘려서 parallax를 만들어.
- 움직임: {주인공 동작}. 궤적은 흐릿한 흰 분필선으로 남기고, 시작과 끝에 방사형 집중선.
- 구현: numpy + Pillow(또는 pycairo). render_frame(t) 함수가 PIL 이미지를 반환하게 하고, frames/f_0001.png ... 로 저장.
- 출력: 1080x1920(세로) 30fps 10초(300프레임). 마지막에 ffmpeg로 out.mp4 (libx264, yuv420p, crf 18) 생성.
- 사전 검수: 풀 렌더 전 시작·중간·끝 3프레임 PNG(예: 3·150·300번째)를 먼저 렌더해 구도·폰트·세이프존을 확인할 수 있게 해줘. uv 또는 venv 의존성 설치·실행 명령도 함께 적어줘.
```

### 스타일: 칠판 수식 설명 (Manim Community)
- **개요·기술**: 검은 배경에 수식·도형이 한 획씩 쓰이고 변환. `Scene.construct()` + `Create`/`Write`/`Transform`/`MathTex`/`Axes`·`NumberPlane`. `manim -pql` → `manim -qh --fps 30 -r 1080,1920`. 수고 중간·렌더 빠름(~1분).
- **함정**: `MathTex`는 LaTeX 설치 필요, 순수 검정 기본 배경은 템플릿 티가 남.
- **참고**: [Manim Community 예제 갤러리](https://docs.manim.community/en/stable/examples.html)
```text
- 스타일: Manim Community Edition으로 칠판 수식 설명. 배경 #1E1E2E, 수식은 MathTex, 강조할 항은 노랑(#F2C94C)으로 색칠.
- 구현: Scene.construct()에서 Write로 식을 쓰고 TransformMatchingTex로 다음 식으로 넘어가게. 한 동작당 run_time 1~1.5초, 사이에 wait(0.5).
- 렌더: manim -qh --fps 30 -r 1080,1920 main.py SceneName. LaTeX 설치 여부를 먼저 확인하는 명령도 적어줘.
```

### 스타일: 3Blue1Brown 원조 느낌 (ManimGL)
- **개요·기술**: 짙은 배경·파랑/갈색 그래프·3D 카메라 회전. 원조 `3b1b/manim`(OpenGL 실시간 미리보기). 3D 곡면·선형대수 적합. 수고 높음·렌더 빠름.
- **함정**: Community판과 패키지·API 호환 불가(혼용 시 깨짐), 문서 얇음 → 특별한 이유 없으면 Community판 권장.
- **참고**: [3b1b/manim (ManimGL)](https://github.com/3b1b/manim), [3Blue1Brown 채널](https://www.youtube.com/@3blue1brown)
```text
- 스타일: 3Blue1Brown 영상처럼 짙은 남색 배경, 파랑/갈색/노랑 계열 그래프, 3D 장면은 카메라를 천천히 돌려 보여주기.
- 구현: Manim Community가 아니라 ManimGL(3b1b/manim)을 쓴다는 걸 전제로, `from manimlib import *` API만 써줘. 두 판 API를 섞지 마.
- 렌더: manimgl main.py SceneName -w 로 파일 저장. 설치한 ManimGL 버전을 먼저 확인하고 그 버전 문법으로.
```

### 스타일: 나레이션이 붙은 설명 영상 (Manim + VoiceOver)
- **개요·기술**: 수식 화면+나레이션 동기화. `VoiceoverScene` + `with self.voiceover(text=...) as tracker:`(`run_time=tracker.duration`). gTTS/Azure/직접 녹음. 수고 중간·TTS 시간 추가.
- **함정**: TTS별 키·설치 상이, 대본 변경 시 전체 타이밍 변동 → 대본 선확정.
- **참고**: [manim-voiceover 문서](https://voiceover.manim.community/en/stable/), [GitHub](https://github.com/ManimCommunity/manim-voiceover)
```text
- 구현: Manim Community + manim-voiceover. class가 VoiceoverScene을 상속하고, 대본 문장마다
  `with self.voiceover(text="...") as tracker:` 블록 안에서 run_time=tracker.duration으로 애니메이션을 맞춰줘.
- 음성: {gTTS(무료, 기계음) / 녹음 파일 / 유료 TTS} 중 {선택}. 대본은 맨 위 리스트로 모아 쉽게 고칠 수 있게.
```

### 스타일: 데이터 차트 애니메이션 (matplotlib)
- **개요·기술**: 막대 순위 경주·선 그래프 추이. `FuncAnimation` + `FFMpegWriter`, 필요 시 `bar_chart_race`(유지보수 확인). CSV→영상 직행. 수고 낮음·수십 초~몇 분.
- **함정**: 기본 스타일이 딱딱함(폰트·색·여백 커스텀 필수), 한글 폰트 미지정 시 `□` 깨짐.
- **참고**: [matplotlib 애니메이션 갤러리](https://matplotlib.org/stable/gallery/animation/index.html), [bar_chart_race](https://github.com/dexplo/bar_chart_race)
```text
- 스타일: 깔끔한 인포그래픽 차트. 흰 배경, 축선·격자 최소화, 브랜드 색 2~3개, 큰 숫자 라벨, 한글 폰트(Pretendard 등) 지정.
- 구현: pandas로 {data.csv} 읽고 matplotlib FuncAnimation으로 프레임마다 값 보간(중간값을 선형 보간해 부드럽게).
- 렌더: FFMpegWriter(fps=30)로 1080x1920 mp4 저장. 마지막 2초는 최종 값에서 멈춰 보이게.
```

### 스타일: 그림책 페인터리 직접 그리기 (numpy·Pillow·pycairo·skia-python)
- **개요·기술**: 종이 질감·계단 음영·붓터치 그림책 애니. 벡터 AA는 `pycairo`/`skia-python`, 픽셀 질감은 `numpy` → PNG 시퀀스 → `ffmpeg`. 수고 높음·렌더 느림(수 분~수십 분).
- **함정**: 장면 코드량 큼, 파이썬 픽셀 for문 극도로 느림.
- **참고**: [pycairo 문서](https://pycairo.readthedocs.io/en/latest/), [skia-python](https://github.com/skia-python/skia-python)
```text
- 스타일: 위 기본 템플릿의 페인터리 그대로.
- 구현 추가: 도형은 pycairo(또는 skia-python)로 안티에일리어싱 있게 그리고, 질감은 미리 만든 1024x1024 noise 텍스처 몇 장을
  numpy로 곱해 재사용. 픽셀 단위 for문 금지, 전부 numpy 벡터 연산.
```

### 스타일: 픽셀아트·레트로 게임 (Pyxel, pygame)
- **개요·기술**: 16색 도트·8비트 게임풍. Pyxel(16색·녹화 지원) 또는 `pygame` 저해상도 Surface → 정수 배율 nearest-neighbor 확대. 수고 중간·렌더 빠름.
- **함정**: bilinear 확대 시 도트 뭉개짐(`NEAREST`·정수 배율·정수 픽셀 이동 필수).
- **참고**: [Pyxel](https://github.com/kitao/pyxel), [pygame 문서](https://www.pygame.org/docs/)
```text
- 스타일: 픽셀아트. 내부 해상도 180x320, 팔레트 16색 고정, 안티에일리어싱 없음, 움직임은 정수 픽셀 단위.
- 구현: pygame(또는 Pyxel)로 저해상도 화면에 그리고, 저장할 때 6배 nearest-neighbor로 1080x1920 확대(Image.NEAREST).
- 연출: 캐릭터 걷기는 4프레임 스프라이트 루프, 배경은 2~3단 parallax.
```

### 스타일: 제너러티브 아트·크리에이티브 코딩 (py5, vsketch)
- **개요·기술**: 수천 개 선·입자 flow field·플로터 라인 아트. `py5`(`setup()`/`draw()`/`save_frame()`), 선 위주는 `vsketch`. 뮤비 배경·추상 루프. 수고 중간·입자 수 비례.
- **함정**: `py5`는 Java(JDK) 필요, 실시간 `draw()` 대신 프레임 번호로 시간 계산.
- **참고**: [py5](https://py5coding.org/), [vsketch](https://github.com/abey79/vsketch)
```text
- 스타일: 제너러티브 아트. 어두운 배경 위 수천 개 입자가 Perlin noise flow field를 따라 흐르며 반투명 선을 남김. 팔레트 {색 3~4개}.
- 구현: py5 스케치, random seed 고정. 시간은 frame_count/30으로 계산하고 매 프레임 save_frame("frames/f_####.png").
- 루프: 마지막 프레임이 첫 프레임과 이어지게 noise를 원형 경로(cos, sin)로 샘플링.
```

## 움직임 · 싱크 · 효과 퀄리티 포인트

- **모션(Manim / Pillow·skia)**: Manim은 `rate_functions.ease_out_back`·`LaggedStart(lag_ratio=0.12)`로 스태거와 오버슈트(4~8%)를 주고, `numpy`/Pillow·`pycairo`·`skia-python`은 감쇠 스프링 수식(`x(t) = 1 - e^(-ζωt)cos(ω_d t)`)과 2~4f 안티시페이션을 적용해요.
- **서브프레임 모션블러 & 질감**: 빠른 이동 컷은 `render_frame(t + k/(fps*N))` 3~5 서브스텝 평균으로 모션블러를 합성하고, 정적 컷에도 미세 아이들 호흡(`1.5~2.5%`)·3레이어 패럴랙스(0.3x/0.7x/1.0x)·2~5% 필름 그레인 텍스처를 유지해요.
- **Audio-First 싱크**: 렌더 전 `video.ts sync <audio> --fps 30 --out sync-map.json`을 읽어 `beats`/`onsets` 프레임에 `Transform`·파티클 펄스를 스냅하고, `amplitudeCurve[frame]`로 파형·캐릭터 반응을 바인딩해요.
- **마감 파이프라인**: `video.ts mix`로 4레이어 오디오(`-14 LUFS`)를 마스터하고, `video.ts fx finish --preset clean_motion|vintage_16mm`으로 비네트·그레인·페이드를 통일한 뒤 `video.ts qc`를 통과시켜요.
