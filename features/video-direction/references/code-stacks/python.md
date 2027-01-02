# Python (`code-python`)

Python은 언어이므로 결과 스타일은 **어떤 라이브러리를 쓰느냐**로 갈려요. 픽셀을 직접 그리는 페인터리 외에도 칠판 수식, 데이터 차트, 픽셀아트, 제너러티브 아트까지 전혀 다른 화면을 만들 수 있어요. Blender도 Python(`bpy`)으로 제어하지만, 그 경우 결과물은 `blender.md`를 따라요.

#### 대표 페인터리 스타일의 화면 특징
- **그림책/구아슈 같은 2D 페인터리**: 구름·언덕은 밝은 면과 보라·회색 그림자 면이 2~3단계로 딱 나뉘는 posterize 음영.
- 화면 전체에 **종이 grain/노이즈 질감**이 덮여 있고, 매 프레임 noise seed가 조금씩 변해 손그림 애니메이션처럼 지글거려요.
- 붓터치 풀잎, 흩뿌려진 흰 점, 지평선 안개로 원근을 만들고, 외곽선 없이 레이어 속도 차이(parallax)로 깊이를 내요.
- **구현 방식**: `numpy` + `Pillow` / `pycairo` / `skia-python`으로 프레임 이미지를 직접 그리고 noise를 곱한 뒤 `ffmpeg`로 결합해요.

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
다른 스타일을 원하면 아래 스타일별 조각으로 "스타일:"과 "구현:" 줄을 바꿔요.

#### 공통 주의할 점과 비용
- 순수 Python 픽셀 for문 연산은 매우 느려요. `numpy` 벡터 연산으로 짜고, noise 텍스처 같은 무거운 재료는 미리 생성해 재사용해요.
- 이미지 시퀀스를 결합할 때 `-pix_fmt yuv420p`를 빼면 모바일·SNS 플레이어에서 재생되지 않아요.
- 비용: 아래 라이브러리 모두 무료 오픈소스예요.

### 스타일: 칠판 수식 설명 (Manim Community)
- 모습: 검은 배경 위에 수식과 도형이 한 획씩 써지고, 식이 다른 식으로 스르륵 변하는 수학 강의 화면.
- 기술: Manim Community Edition. `Scene.construct()`에서 `Create`, `Write`, `Transform`, `MathTex`(LaTeX), `Axes`/`NumberPlane`. 렌더는 `manim -pql`(미리보기) → `manim -qh --fps 30 -r 1080,1920`.
- 맞는 곳: 수학·물리·알고리즘 설명, 증명 과정. 수고 중간, 렌더 빠름(10초 기준 보통 1분 안팎, 대략치).
- 함정: LaTeX가 시스템에 설치되어 있어야 `MathTex`가 동작해요. 기본 순수 검은 배경 그대로 두면 "Manim 기본 템플릿" 인상이 강해요.
- 참고: [Manim Community 예제 갤러리](https://docs.manim.community/en/stable/examples.html)
```text
- 스타일: Manim Community Edition으로 칠판 수식 설명. 배경 #1E1E2E, 수식은 MathTex, 강조할 항은 노랑(#F2C94C)으로 색칠.
- 구현: Scene.construct()에서 Write로 식을 쓰고 TransformMatchingTex로 다음 식으로 넘어가게. 한 동작당 run_time 1~1.5초, 사이에 wait(0.5).
- 렌더: manim -qh --fps 30 -r 1080,1920 main.py SceneName. LaTeX 설치 여부를 먼저 확인하는 명령도 적어줘.
```

### 스타일: 3Blue1Brown 원조 느낌 (ManimGL)
- 모습: 3Blue1Brown 채널처럼 짙은 배경에 파랑·갈색 계열 그래프, 부드러운 3D 카메라 회전이 섞인 수학 영상.
- 기술: 원조 버전 ManimGL(`3b1b/manim`, OpenGL 실시간 미리보기). 설치 패키지 이름과 API가 Community 판과 달라요.
- 맞는 곳: 3D 곡면·선형대수처럼 카메라를 돌려 보여줘야 하는 주제, 원조 3b1b 화면을 그대로 원할 때. 수고 높음, 렌더 빠름.
- 함정: Community 판 예제 코드와 섞으면 import부터 깨져요. 문서가 Community 판보다 얇아 코드 생성 시 틀린 API가 섞이기 쉬워요. 특별한 이유가 없으면 Community 판이 안전해요.
- 참고: [3b1b/manim (ManimGL)](https://github.com/3b1b/manim), [3Blue1Brown 채널](https://www.youtube.com/@3blue1brown)
```text
- 스타일: 3Blue1Brown 영상처럼 짙은 남색 배경, 파랑/갈색/노랑 계열 그래프, 3D 장면은 카메라를 천천히 돌려 보여주기.
- 구현: Manim Community가 아니라 ManimGL(3b1b/manim)을 쓴다는 걸 전제로, `from manimlib import *` API만 써줘. 두 판 API를 섞지 마.
- 렌더: manimgl main.py SceneName -w 로 파일 저장. 설치한 ManimGL 버전을 먼저 확인하고 그 버전 문법으로.
```

### 스타일: 나레이션이 붙은 설명 영상 (Manim + VoiceOver)
- 모습: 칠판 수식 화면에 목소리 설명이 깔리고, 말하는 단어에 맞춰 도형이 정확히 움직이는 강의 영상.
- 기술: Manim Community + `manim-voiceover` 플러그인. `VoiceoverScene`의 `with self.voiceover(text=...) as tracker:` 안에서 `run_time=tracker.duration`으로 말 길이에 애니메이션을 맞춰요. TTS 서비스(gTTS, Azure 등)나 직접 녹음을 붙일 수 있어요.
- 맞는 곳: 나레이션 있는 교육 영상을 대본만으로 만들 때. 수고 중간, 렌더는 TTS 생성 시간이 추가.
- 함정: TTS 서비스마다 API 키·설치가 달라요. 대본을 바꾸면 타이밍이 전부 바뀌므로 대본을 먼저 확정해요.
- 참고: [manim-voiceover 문서](https://voiceover.manim.community/en/stable/), [GitHub](https://github.com/ManimCommunity/manim-voiceover)
```text
- 구현: Manim Community + manim-voiceover. class가 VoiceoverScene을 상속하고, 대본 문장마다
  `with self.voiceover(text="...") as tracker:` 블록 안에서 run_time=tracker.duration으로 애니메이션을 맞춰줘.
- 음성: {gTTS(무료, 기계음) / 녹음 파일 / 유료 TTS} 중 {선택}. 대본은 맨 위 리스트로 모아 쉽게 고칠 수 있게.
```

### 스타일: 데이터 차트 애니메이션 (matplotlib)
- 모습: 막대가 순위를 바꾸며 경주하거나, 선 그래프가 시간에 따라 그려지는 뉴스·리포트용 차트 영상.
- 기술: matplotlib `animation.FuncAnimation` + `FFMpegWriter`로 mp4 저장. 막대 순위 경주는 `bar_chart_race` 같은 라이브러리 활용 가능(유지보수 상태 확인 필요).
- 맞는 곳: CSV 데이터를 그대로 영상으로, 통계·추이 설명. 수고 낮음, 렌더 수십 초~몇 분.
- 함정: 기본 matplotlib 모양은 논문 그림처럼 딱딱해요. 폰트·색·여백을 직접 다듬어야 영상다워요. 한글 폰트를 지정하지 않으면 글자가 네모로 깨져요.
- 참고: [matplotlib 애니메이션 갤러리](https://matplotlib.org/stable/gallery/animation/index.html), [bar_chart_race](https://github.com/dexplo/bar_chart_race)
```text
- 스타일: 깔끔한 인포그래픽 차트. 흰 배경, 축선·격자 최소화, 브랜드 색 2~3개, 큰 숫자 라벨, 한글 폰트(Pretendard 등) 지정.
- 구현: pandas로 {data.csv} 읽고 matplotlib FuncAnimation으로 프레임마다 값 보간(중간값을 선형 보간해 부드럽게).
- 렌더: FFMpegWriter(fps=30)로 1080x1920 mp4 저장. 마지막 2초는 최종 값에서 멈춰 보이게.
```

### 스타일: 그림책 페인터리 직접 그리기 (numpy·Pillow·pycairo·skia-python)
- 모습: 종이 질감, 계단식 음영, 붓터치가 살아 있는 그림책 애니메이션.
- 기술: 프레임마다 `numpy` 배열 또는 `pycairo`/`skia-python` 캔버스에 직접 그리고 noise로 질감을 곱한 뒤 PNG 시퀀스 → `ffmpeg`. 벡터 도형 안티에일리어싱이 필요하면 `pycairo`/`skia-python`, 픽셀 효과는 `numpy`.
- 맞는 곳: 감성 인트로, 동화풍 영상, 다른 도구로 흉내 내기 어려운 질감. 수고 높음, 렌더 느림(per-pixel noise면 수 분~수십 분).
- 함정: 모든 걸 코드로 짜야 해서 장면 구성 시간이 길어요. 파이썬 for문으로 픽셀을 돌리면 극도로 느려요.
- 참고: [pycairo 문서](https://pycairo.readthedocs.io/en/latest/), [skia-python](https://github.com/skia-python/skia-python)
```text
- 스타일: 위 기본 템플릿의 페인터리 그대로.
- 구현 추가: 도형은 pycairo(또는 skia-python)로 안티에일리어싱 있게 그리고, 질감은 미리 만든 1024x1024 noise 텍스처 몇 장을
  numpy로 곱해 재사용. 픽셀 단위 for문 금지, 전부 numpy 벡터 연산.
```

### 스타일: 픽셀아트·레트로 게임 (Pyxel, pygame)
- 모습: 16색 정도의 큰 도트, 8비트 게임 같은 캐릭터와 배경이 칸 단위로 움직이는 화면.
- 기술: Pyxel(16색 팔레트·저해상도 레트로 엔진, 화면 녹화 기능 지원) 또는 `pygame`으로 저해상도 Surface에 그린 뒤 nearest-neighbor로 확대해 저장.
- 맞는 곳: 게임풍 인트로, 레트로 감성 숏폼, 픽셀 캐릭터 루프. 수고 중간, 렌더 빠름.
- 함정: 확대할 때 bilinear 보간이 들어가면 도트가 뭉개져요. 정수 배율 + `NEAREST`로만 키워요. 움직임도 정수 픽셀 단위여야 레트로다워요.
- 참고: [Pyxel](https://github.com/kitao/pyxel), [pygame 문서](https://www.pygame.org/docs/)
```text
- 스타일: 픽셀아트. 내부 해상도 180x320, 팔레트 16색 고정, 안티에일리어싱 없음, 움직임은 정수 픽셀 단위.
- 구현: pygame(또는 Pyxel)로 저해상도 화면에 그리고, 저장할 때 6배 nearest-neighbor로 1080x1920 확대(Image.NEAREST).
- 연출: 캐릭터 걷기는 4프레임 스프라이트 루프, 배경은 2~3단 parallax.
```

### 스타일: 제너러티브 아트·크리에이티브 코딩 (py5, vsketch)
- 모습: 수천 개의 선·점·입자가 규칙과 noise로 흐르며 만드는 추상 무늬, 펜 플로터 그림 같은 라인 아트.
- 기술: `py5`(Processing을 Python에서 사용)로 `setup()`/`draw()` 스케치를 짜고 `save_frame()`으로 시퀀스 저장. 선 위주 그림은 `vsketch`.
- 맞는 곳: 뮤직비디오 배경, 추상 루프 영상, 아트 작품. 수고 중간, 렌더는 입자 수에 비례.
- 함정: `py5`는 Java(JDK)가 필요해요. `draw()`를 실시간 속도에 맡기면 영상 길이가 흔들리므로 프레임 번호로 시간을 계산해요.
- 참고: [py5](https://py5coding.org/), [vsketch](https://github.com/abey79/vsketch)
```text
- 스타일: 제너러티브 아트. 어두운 배경 위 수천 개 입자가 Perlin noise flow field를 따라 흐르며 반투명 선을 남김. 팔레트 {색 3~4개}.
- 구현: py5 스케치, random seed 고정. 시간은 frame_count/30으로 계산하고 매 프레임 save_frame("frames/f_####.png").
- 루프: 마지막 프레임이 첫 프레임과 이어지게 noise를 원형 경로(cos, sin)로 샘플링.
```
