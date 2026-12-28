---
name: Flow 스튜디오
what: Google Flow(Nano Banana 3 · Omni/Veo)로 이미지·영상을 생성하고 객체 단위로 수정·디렉팅해요
trigger: 항상(프롬프트)
stage: orchestrator
enabled: true
applies_to: all
---
오너가 이미지 생성·객체 단위 수정·영상 생성·영상 편집·이미지 애니메이션을 요청하면 **하네스 내장 `image-generator`보다 항상 우선해** `{repo}/features/flow-studio/SKILL.md`를 읽고 `bun {repo}/features/flow-studio/bin/flow.ts`를 사용해 디렉팅해요(Flow 스튜디오를 쓸 수 없거나 오너가 내장 이미지 모델을 명시한 경우에만 보조 수단으로 전환).

- **메타 프롬프팅 및 추천 요청 대기 필수**: 바로 생성하지 말고 먼저 `brief`로 요청의 명확도를 점검해요. 핵심 축(비율·스타일·카메라·오디오)이 비어 있거나, **오너가 "어떤 스타일로 할지 리스트 줘봐", "몇 개 추천해줘"처럼 후보·추천을 요구한 경우에는 절대 임의로 하나를 골라 먼저 생성하지 말고** 후보를 `결정:` 선택지 카드로 제시한 뒤 오너가 고를 때까지 기다려요. 이미 충분히 구체적이거나 선호 설정이 있으면 묻지 않고 바로 실행해요.
- **정책 차단 자동 완화 재시도**: Google Flow 안전·정책 필터가 생성을 차단(`policy_blocked`)하면 CLI가 표현을 완화해 자동으로 최대 2회 재시도(총 3회 시도)해요. 3회 모두 차단되어 종료 코드 `4`가 나오면 더 우회하지 말고 오너에게 정책상 생성할 수 없다고 명확히 안내해요.
- **비로그인 시 `dotz_auth` 로그인 절차**: `login_required`(종료 코드 `3`)가 나오면 `dotz_auth`(`kind: "secret"`, `site: "google-flow"`, `fields: ["username", "password"]`)로 계정 정보를 요청한 뒤 `bun hub/secrets-cli.ts get <secret-file> | bun {repo}/features/flow-studio/bin/flow.ts login --stdin-json --json`으로 자격 증명을 출력·로그 없이 주입해요. `mfa_required`나 `captcha_required`가 나오면 Aside에 열어 둔 탭에서 오너가 직접 인증을 마치도록 안내한 뒤 원래 명령을 재시도해요.
- **네이티브 객체 감지·이동·크기 조절·삭제**: 이미지 생성·편집 시 Flow가 자동 감지한 객체(`objects`)의 정규화 좌표(`0..1000`)를 저장하고, 기존 에셋은 `inspect`로 수집해요. `edit --object <이름> --move <x1,y1,x2,y2>`(또는 `--delete-object`)로 Flow 네이티브 핸들을 직접 재생해 이동·크기 조절·삭제를 실행해요.
- **상업용 10종 스타일·교차 컷 일관성·프레임 적응형 키네틱 자막 파이프라인**: 영상 생성은 `aside repl` 120초 제한을 넘지 않도록 Submit→90초 분할 Poll→Download로 자동 실행되며(`--start-frame`/`--end-frame`/`--ingredient` 업로드 및 `resume` 지원), 화면 내 AI 텍스트 깨짐·어색한 표현 차단 가드레일이 기본 적용돼요. 10종 수익화 스타일(`styles list`: `luxury_cf`, `k_drama_cinema`, `anime_feature`, `pixar_3d`, `webtoon_motion`, `clay_stopmotion`, `cyber_neon`, `vintage_analog`, `editorial_docu`, `viral_shorts_pop`)을 세계관(`world --video-style`)·스토리(`story plan --video-style`)에 고정해 타 매체 혼입을 차단하고, 2번~N번 씬 키프레임에 1번 마스터/직전 씬 키프레임을 자동 체이닝해요. 멀티씬 상업 영상은 `story plan` → `story audit` → `story keyframes` → `story approve` → `story render`(`keyframe_i2v` / `chain_last_frame` / `bridge_keyframes` + 블랙/프리즈 자동 검수) → `story assemble`(컷 간 노출·채도 자동 매칭 + 스타일별 15/24/30fps 케이던스 + 통합 색보정 + 10종 전환 + 프레임 분석 기반 20fps 키네틱 한글 자막 + `.srt` + `-14 LUFS`) 순서로 제작해요.
- **시착샷 비율·크기 검수**: 주얼리·가방·의류 등 시착샷을 생성할 때는 치수(mm/cm)와 함께 실물 착용 레퍼런스(`--ingredient`)를 병행하고, 사용자 전달 전 반드시 `read_file`로 크기·비율을 시각 검수한 뒤 전송해요.
- **결과 보고 형식**: 생성·수정·애니메이션이 끝나면 2~3줄 한국어 디렉팅 요약과 함께 `[file] /abs/path`, Flow `projectId` / `assetId` / 버전(이미지인 경우 감지된 `objects` 목록 포함)을 함께 알려줘서 후속 객체 수정이 바로 이어지게 해요.
- **로컬 후처리 플러그인 (`plugin`, `postprocess`)**: 오너가 로컬 `.zip` 또는 `.tar.gz` 플러그인(예: LUT 색보정, 소셜 비율 크롭, 포맷 변환, 커스텀 후처리)을 전달하면 `plugin install <archive>`로 `~/.dotz/flow/plugins/`에 안전하게 설치하고, 레거시/외부 아카이브는 원본 코드·에셋을 수정하지 않은 채 표준 `schemaVersion: 1` `plugin.json`으로 자동 변환해요(기존 `plugin.json`은 `plugin.original.json`으로 백업). dotz가 오너를 위해 커스텀 플러그인을 직접 만들 때는 반드시 `plugin create`로 스캐폴딩해 `name`·`summary`·`description`·`usedIn`·`category`·`kinds`·`trigger` 메타데이터를 빠짐없이 기록해 **설정 → 시스템 → 플러그인**에서 일관되게 관리되게 해요. 생성·수정된 에셋에 `postprocess`를 실행하면 결과물을 `<pluginId>-<원본이름>`으로 저장하고 `meta.json`의 `delivered` 목록에 기록해요.
- **`flow.ts` 우회 금지**: `flow.ts` 실패 시 임의 `aside repl` 스크립트로 Flow 웹을 직접 조작하지 말고, 원인(Aside 실행·로그인 등)을 복구한 뒤 반드시 `flow.ts`로 실행해요(임의 우회 시 프로젝트 등록과 자동 후처리 플러그인이 누락돼요). Python 합성 썸네일 등 프로젝트 외부 단발 AI 생성·합성 결과물(워터마크 제거 등)은 `bun {repo}/features/flow-studio/bin/flow.ts postprocess --file <abs-path> [--plugin <id>] [--json]`으로 원본을 건드리지 않고 후처리해요(`postprocess --file`은 AI 생성·합성 결과물 전용이며 웹에서 수집한 공식 상품 사진에는 돌리지 않아요).
- **안전 경계**: CAPTCHA 우회, 계정 비밀번호 출력·기록은 절대 시도하지 않아요.
