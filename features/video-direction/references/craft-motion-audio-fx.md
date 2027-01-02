# 움직임 · 싱크 · 사운드 · 영상 효과 크래프트 가이드

상용 수준 영상의 핵심은 **Audio-First(오디오·타이밍 선확정)** → **물리감 있는 모션** → **4레이어 사운드 믹스** → **절제된 전환·후반 피니싱**이에요. 바이블 잠금 시 `--motion-preset`·`--audio-preset`·`--fx-preset`으로 기본값을 고정하고, 실제 작업은 `video.ts sync`·`sfx`·`mix`·`fx`로 실행해요.

## 1. 움직임 (Motion Craft)

### 5종 모션 프리셋 (`--motion-preset`, `catalog.ts` 기준)

| 프리셋 | Spring (`mass / stiffness / damping`) | `cubic-bezier` | Overshoot | 컷 리듬 | Stagger | 적합 장르 |
|---|---|---|---|---|---|---|
| `snappy_pop` | `0.8 / 280 / 22` | `(0.34, 1.4, 0.64, 1)` | 4~10% | `1.8~2.5s` | 2~3f | 마스코트·UI·인포그래픽·팝 |
| `smooth_editorial` | `1.0 / 170 / 24` | `(0.25, 0.8, 0.25, 1)` | 0~2% | `3.0~4.5s` | 3~5f | 강의·뉴스·다큐·리포트 |
| `energetic_shorts` | `0.7 / 340 / 20` | `(0.18, 1.15, 0.32, 1)` | 4~8% | `1.2~2.0s` | 1~3f | 쇼츠·릴스·비트 컷·키네틱 |
| `cinematic_drift` | `1.4 / 110 / 22` | `(0.16, 1, 0.3, 1)` | 0% | `3.5~6.0s` | 4~6f | 시네마틱·에세이·브랜드 필름 |
| `minimal_clean` | `1.0 / 200 / 26` | `(0.22, 1, 0.36, 1)` | 0% | `3.0~5.0s` | 3~4f | 절제된 미니멀·여백 중심 |

### 물리 · 페이싱 4원칙 & 3초 훅 / Pattern Interrupt

1. **안티시페이션 → 오버슈트 → 팔로우스루 → 세틀링**: 주동작 직전 **2~4f** 역방향 예비동작(예: 0.94 축소 후 팝), 도착 지점 **4~8%** 오버슈트(`snappy_pop` 4~10%), 보조 요소(배지·그림자·귀/머리카락) **2~4f** 지연 추적 후 정착시켜 기계적 `linear`/`ease-in` 진입을 피해요.
2. **0프레임 정지 금지(Dead-still 금지)**: 설명·정지 컷에도 아이들 호흡(`scale 1.0 → 1.015~1.025`, 3~4초 사인 주기), 미세 부유(`±4~8px`), 배경 드리프트(`0.2~0.5%/s`)를 유지해 `motion_pacing`/`freeze_frames` 실패를 차단해요.
3. **3레이어 패럴랙스**: 원경(하늘·산 **0.3x**) / 중경(건물·언덕·카드 **0.7x**) / 전경·주역(**1.0x**)으로 속도를 분리해 2D에서도 입체감을 만들어요.
4. **3초 훅 & 2~4초 Pattern Interrupt**:
   - **3초 훅(`VD-PLAN-002`)**: **0~0.3초** 내 첫 시각 이벤트+사운드 훅, **3.0초 이내** 첫 샷에서 갈등·질문·결과 티저를 제시해요(정적 로고 인트로 금지).
   - **Pattern Interrupt(`VD-PLAN-003`)**: 쇼츠·릴스 **1.5~4.5초**(유튜브 **3~8초**) 주기로 **5종 변화**(샷 크기 전환·구도/앵글 이동·정보 상태 변경·B-roll/오버레이 삽입·카메라 줌/패닝) 중 최소 1개를 배치해요. 전체 13종 금지 심사표는 `references/architecture-and-methods.md` 참조.

### 키네틱 타이포 & 카메라 워크

- **키네틱 타이포**: 문장 일괄 페이드 대신 단어·어절 단위 팝(`stagger 2~4f`), 하단 클립 마스크 리빌(`10~14f`), 숫자 카운트업 롤링(`easeOutQuart`), 핵심 1~2어절만 강조색+스케일(`+8~12%`). 한글 `word-break: keep-all` 필수.
- **카메라 워크**: 정적 컷엔 **2~4% 슬로우 줌/푸시** 또는 미세 패닝(서브픽셀 보간), 임팩트 순간엔 **4~6f 감쇠 마이크로 쉐이크**(진폭 4~10px → 0, `fx finish --shake-at <sec,sec>` 지원).

## 2. 싱크 (Audio-Visual Sync)

### Audio-First 워크플로우

영상 렌더 전에 TTS·나레이션·BGM을 먼저 확정하고 `video.ts sync`로 타이밍 맵을 뽑아 코드·편집 타임라인에 바인딩해요.

```bash
bun {repo}/features/video-direction/bin/video.ts sync voice-or-bgm.wav \
  --fps 30 --subtitles captions.srt --min-gap 0.18 --out sync-map.json --json
```

- **`sync-map.json` 실제 출력 스키마 (`lib/sync.ts` 계약)**:
  - `durationSec`, `fps`, `bpm`
  - `beatsSec`, `beatFrames` (박자 초·정수 프레임)
  - `onsetsSec`, `onsetFrames` (어택 초·정수 프레임)
  - `speechSegments`, `silenceSegments` (`{ startSec, endSec, startFrame, endFrame }[]`)
  - `energyCurve`, `energyCurveHz` (0..1 정규화 진폭 커브 및 샘플링 Hz; `--out` 파일은 `fps` 풀 해상도, stdout은 컴팩트 다운샘플)
  - `energyCurveSmooth` (3프레임 이동평균 스무딩 커브 — 립싱크·파형 튕김 방지 직결용)
  - `subtitleCues` (SRT/VTT/JSON 자막 제공 시 `{ index, startSec, endSec, startFrame, endFrame, text }[]`)
  - `suggestedCues` (자동 추천 SFX 큐 `{ frame, timeSec, preset, reason, gainDb }[]`)
  - `suggestedShotBoundsSec` (발화 휴지·강한 온셋 기반 2.0~4.5초 리듬 추천 샷 분할 시점 배열)
- **자동 샷 타이밍 파생**: `video.ts plan derive-timing <plan.json> --sync sync-map.json --beat-snap --jcut 0.25 --out timed-plan.json`으로 수동 `durationSec` 없이 정수 프레임 경계를 생성해요.

### 심리음향 · 편집 싱크 4규칙

1. **심리음향 선행 오프셋**: 비주얼 이벤트(컷·팝·플래시)를 오디오 트랜지언트보다 **0~1프레임(0~33ms) 선행**시키면 체감 싱크가 가장 또렷해요(비주얼이 늦으면 즉각 어긋나 보임).
2. **J-cut / L-cut**: 다음 씬 대사·사운드를 **0.2~0.45초 선행**(J-cut: `plan derive-timing --jcut 0.25`, `fx concat --jcut 0.3`, `mix --voice-offset`), 이전 씬 오디오를 **0.3~0.7초 연장**(L-cut)해 컷 경계의 딱딱함을 없애요.
3. **립싱크 · 파형 연동**: `sync-map.json`의 `energyCurveSmooth[frame]`(이미 3프레임 이동평균 적용)을 마스코트 입 모양(닫힘/반열림/열림)이나 오디오그램 막대 높이에 직결하고, 원시 피크가 필요할 때만 `energyCurve[frame]`을 참조해요.
4. **자막-음성 싱크**: `subtitleCues`를 기준으로 발화 시작 `-1~0f`에 등장하고 문장 끝 `+3~5f` 유지 후 교체해요(초당 4~5음절, 2줄 이내).

## 3. 사운드 디자인 (SFX & 4-Layer Mix)

### 4레이어 타깃 밸런스 & 오디오 프리셋 (`--audio-preset`)

| 레이어 | 타깃 레벨 | 핵심 처리 |
|---|---|---|
| **Voice** (나레이션·보컬) | **0 dB 기준** (`-14 LUFS` 주도) | 하이패스 80Hz + 3:1 컴프레서 + 디에싱 |
| **SFX** (효과음) | **-6 ~ -12 dB** | 이벤트별 팬닝(`-0.4..+0.4`)·피치 변주 |
| **BGM** (배경음악) | 발화 시 **-18 ~ -22 dB** / 비발화 **-10 ~ -14 dB** | 보이스 기준 자동 사이드체인 덕킹 |
| **Room tone** (공간음) | **-28 ~ -34 dB** | 무음 공백(dead air) 봉합, 연속성 유지 |

- **최종 마스터 목표**: **`-14 LUFS` / `-1.5 dBTP`** (`LRA 4~11 LU`).
- **5종 프리셋 선택 (`catalog.ts` 기준)**: `podcast_crisp`(음성 중심·깊은 덕킹 `-24dB`·룸톤) · `shorts_punchy`(타이트 보이스·리듬 BGM `-11dB`·SFX 포인트) · `cinematic_score`(풍성한 BGM `-10dB`·임팩트/라이저·룸톤) · `lofi_essay`(따뜻한 BGM `-14dB`·절제된 클릭·룸톤) · `minimal_voice`(나레이션 단독·룸톤 공백 방지).

### 13종 프로시저럴 SFX 매핑 (`video.ts sfx`)

| 연출 이벤트 | 프리셋 (`sfx synth`) | 권장 레벨 | 활용 메모 |
|---|---|---|---|
| 표준 컷·슬라이드·화면 전환 | `whoosh` | `-9 dB` | 속도감 있는 씬·레이어 이동 |
| 대형 3D 카메라·강한 휩팬 | `whoosh_heavy` | `-8 dB` | 묵직한 저역 전환 |
| 빠른 카드·자막·UI 스윕 | `swish` | `-11 dB` | 짧고 가벼운 등장 |
| 키워드·아이콘·배지 등장 | `pop` | `-10 dB` | 스태거 시 `--pitch 0.92~1.12` 변주 |
| 숫자 롤링·스텝·타임라인 | `tick` | `-12 dB` | 연속 틱은 3~5회 이내 절제 |
| 코드 줄 하이라이트·버튼 | `click_soft` | `-12 dB` | 보이스 간섭 적은 부드러운 클릭 |
| 요약·정답·부드러운 강조 | `chime` | `-10 dB` | 긍정 포인트·챕터 전환 |
| 핵심 수치·체크·알림 | `ding_bright` | `-9 dB` | 짧은 하이라이트 1회 |
| 타이틀 착지·강조 펀치 | `impact` | `-7 dB` | 쉐이크 4~6f와 동시 배치 |
| 묵직한 전환·엔딩 펀치 | `sub_drop` | `-7 dB` | `riser` 직후 저역 드롭 |
| 클라이맥스·전환 빌드업 | `riser` | `-9 dB` | 임팩트 0.4~1.2초 전 선행 |
| 디지털·코드·사이버 전환 | `glitch` | `-10 dB` | 테크·네온 스타일 컷 |
| 발화 사이 무음 공백 메우기 | `room_tone` | `-30 dB` | `mix --ambience room_tone` 자동 생성 |

- **과잉 SFX 방지**: **초당 2개 이하**(`sync --min-gap 0.18` 이상), 발화 자음 대역(2~5kHz) 마스킹을 피하려 발화 중 고역 SFX는 `-10 dB` 이하로 낮추고, 동일 SFX 3회 연속 사용 시 `--pitch`·`--seed`를 변주해요.

### SFX 생성 & 4레이어 원샷 믹스 명령

```bash
# 개별 SFX 목록·합성
bun {repo}/features/video-direction/bin/video.ts sfx list --json
bun {repo}/features/video-direction/bin/video.ts sfx synth pop --out pop.wav \
  --duration 0.18 --pitch 1.05 --intensity 0.7 --pan -0.2 --seed 7 --json

# 4레이어 마스터 믹스 (보이스 HPF/컴프 + BGM 덕킹 + 큐시트 + 룸톤 + -14 LUFS)
bun {repo}/features/video-direction/bin/video.ts mix --out master-mix.m4a \
  --voice voice.wav --bgm bgm.mp3 --cues cues.json --ambience room_tone \
  --fps 30 --bgm-db -12 --duck-db -20 --voice-offset 0.25 --bgm-offset 0 \
  --lufs -14 --tp -1.5 --json
```

큐시트(`cues.json`, 또는 `sync-map.json`의 `suggestedCues` 편집본) 스키마 예시:
```json
[
  { "time": 0.20, "preset": "whoosh", "db": -9, "pan": -0.2, "duration": 0.35, "pitch": 1.0, "intensity": 0.7 },
  { "time": 1.45, "preset": "pop", "db": -10, "pan": 0.15, "pitch": 1.08 },
  { "time": 3.80, "preset": "riser", "db": -9, "duration": 0.7 },
  { "time": 4.50, "preset": "impact", "db": -7, "intensity": 0.85 }
]
```

## 4. 영상 효과 (VFX, Transitions & Finishing)

### 전환 비율 & 선택 원칙

- **하드컷 70%+ / 디자인 전환 30% 이하**: 컷 자체의 리듬(모션 매치컷·비트 컷·J-cut)이 기본이에요. 무분별한 화려한 전환을 매 컷에 넣지 않아요.
- **의도별 `fx concat --transition` 선택**: 기본 직결 `cut` · 시간/장면 여운 `fade`/`dissolve` · 방향성 흐름 `wipeleft`/`wiperight`/`slideleft`/`slideright`/`smoothleft`/`smoothright` · 에너지 집중 `zoomin`/`circleopen` (`--transition-dur 0.25~0.45`).

### 깊이감 · 질감 4요소 (디지털 플랫함 제거)

1. **레이어 분리 비네트/그라데이션**: 외곽 10~20%를 은은히 눌러 중앙 주역·자막에 시선 집중(`--vignette 0.15~0.35`).
2. **컨택트 섀도우**: 카드·마스코트·3D 오브젝트 접지면에 부드러운 그림자로 공중 부양감 제거.
3. **선택적 하이라이트 블룸**: 밝은 포인트만 은은히 글로우(`--bloom 0.1~0.35`, 전체 뿌옇게 뜸 금지).
4. **미세 필름 그레인**: **2~5% 수준**(`--grain 0.08~0.22`)으로 8비트 밴딩과 차가운 디지털 플랫함 제거.

### 6종 피니싱 프리셋 (`--fx-preset`) & 실행 명령

| 프리셋 | 톤 · 질감 특징 | 적합 스타일 · 형식 |
|---|---|---|
| `clean_motion` | 선명한 대비, 극미세 비네트·그레인, 색 왜곡 없음 | 모션그래픽·인포그래픽·코드·Remotion |
| `cinema_warm` | 따뜻한 하이라이트, 필름 S커브, 부드러운 블룸·그레인 | 실사·드라마·에세이·Blender Cycles |
| `anime_pop` | 높은 채도·화사한 하이라이트 블룸, 깔끔한 암부 | 애니·웹툰·마스코트·동요 뮤비 |
| `neon_cyber` | 쿨 섀도우, 강한 선택 블룸 + 미세 색수차(`chromatic`) | 테크·네온 3D·사이버·게임 |
| `vintage_16mm` | 따뜻한 퇴색 톤, 가시적 필름 그레인·비네트·소프트 글로우 | 레트로·아날로그·감성 에세이 |
| `editorial_clean` | 뉴트럴 화이트 밸런스, 정돈된 콘트라스트, 저그레인 | 다큐·강의·뉴스·비즈니스 리포트 |

```bash
# 프리셋 조회 · 멀티클립 전환/J-cut 합본 · 최종 피니싱
bun {repo}/features/video-direction/bin/video.ts fx presets --json
bun {repo}/features/video-direction/bin/video.ts fx concat clip1.mp4 clip2.mp4 \
  --out joined.mp4 --transition smoothleft --transition-dur 0.35 \
  --audio-fade 0.25 --jcut 0.3 --crf 18 --json
bun {repo}/features/video-direction/bin/video.ts fx finish joined.mp4 \
  --out final.mp4 --preset cinema_warm --grain 0.15 --vignette 0.22 \
  --bloom 0.18 --chromatic 0.05 --shake-at 4.5,9.2 --fade-in 0.2 --fade-out 0.4 --crf 18 --json
```
