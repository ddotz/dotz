# Flow 스튜디오 플레이북 (`flow.google.com`)

Google Flow(Nano Banana 3 이미지 생성·객체 편집 / Omni·Veo 영상 생성·편집)를 `aside repl`로 제어하는 CLI 도구입니다.

CLI 진입점:
```bash
bun {repo}/features/flow-studio/bin/flow.ts <command> [options]
```

## 1. 메타 프롬프팅 워크플로 (생성)

1. **요청 점검 (`brief`)**
   ```bash
   bun {repo}/features/flow-studio/bin/flow.ts brief --kind image --text "카페 사진 만들어줘" --json
   ```
   - `assessment.needsClarification === true`면 `assessment.cardMarkdown`을 `[ask]` 결정 카드로 한 번만 제시해요(최대 3개 축, 반복 질문 금지).
   - `assessment.needsClarification === false`면 질문 없이 바로 2단계로 진행해요.
   - 오너가 평소 선호를 말하면 `prefs set`으로 저장해 다음부터 묻지 않게 해요:
     ```bash
     bun {repo}/features/flow-studio/bin/flow.ts prefs set --aspect 16:9 --style photoreal --resolution 2K
     ```

2. **생성 실행 (`generate`)**
   ```bash
   bun {repo}/features/flow-studio/bin/flow.ts generate \
     --kind image \
     --text "노을빛이 들어오는 조용한 성수동 카페 테이블 위 라떼 아트" \
     --aspect 16:9 --style photoreal --resolution 2K --count 1 --json
   ```
   - 영상 예시:
     ```bash
     bun {repo}/features/flow-studio/bin/flow.ts generate \
       --kind video \
       --text "비 오는 서울 골목을 걷는 우산 쓴 사람" \
       --aspect 9:16 --camera slow_zoom --audio ambient_sfx --video-mode frames --json
     ```
   - 이미 완성된 영문 프롬프트를 그대로 보낼 때만 `--raw --prompt "..."`를 붙여요.

3. **결과 보고**
   - 2~3줄 한국어 디렉팅 요약(구도·스타일·조명 또는 카메라·오디오)
   - `[file] /abs/path/to/v1-image.png`
   - 후속 수정용 식별자: `projectId`, `assetId`, 버전(`v1`)

## 2. 반복 객체 단위 수정 (`edit`) 및 네이티브 객체 감지 (`inspect`)

이전 생성 결과를 프로젝트/에셋 ID로 이어서 수정해요. 좌표는 이미지 영역 기준 정규화 범위 `0..1000`입니다. 이미지 생성(`generate`)·편집(`edit`) 시 Flow가 자동 감지한 객체 목록(`objects: [{ name, bbox }]`)이 `meta.json`에 자동 저장돼요.

### 2-1. 기존 에셋 객체 목록 수집 (`inspect`)

```bash
bun {repo}/features/flow-studio/bin/flow.ts inspect \
  --project <projectId> \
  --asset <assetId> \
  --version <n> \
  --json
```

- Flow 이미지 편집 화면의 자동 감지 객체 버튼들을 읽어 `0..1000` 정규화 `bbox`로 저장하고 `{ ok, projectId, assetId, version, objects }`를 출력해요.

### 2-2. 네이티브 객체 이동·크기 조절·삭제 (`--object`, `--move`, `--delete-object`)

텍스트 프롬프트 없이도 Flow 네이티브 변형 오버레이(크기 조절 핸들·이동 드래그·삭제 버튼)를 직접 재생할 수 있어요. 필요하면 `--text`로 추가 수정 지시도 함께 줄 수 있어요.

```bash
# 네이티브 이동·크기 조절 (순수 변형: --text 생략 가능)
bun {repo}/features/flow-studio/bin/flow.ts edit \
  --project <projectId> \
  --object "Teapot" \
  --src "420,480,580,720" \
  --move "240,420,440,720" \
  --json

# 이동·크기 조절 + 추가 지시
bun {repo}/features/flow-studio/bin/flow.ts edit \
  --project <projectId> \
  --object "Teapot" \
  --move "240,420,440,720" \
  --text "주전자를 무광 도자기 질감으로 바꿔줘" \
  --json

# 네이티브 객체 삭제
bun {repo}/features/flow-studio/bin/flow.ts edit \
  --project <projectId> \
  --object "Teapot" \
  --delete-object \
  --json
```

- `--src`를 생략해도 저장된 `objects`에서 `--object` 이름과 일치하는 `bbox`를 자동으로 참조해요. Flow가 해당 객체를 감지하지 못한 경우에는 자동으로 영역 선택 + 프롬프트 편집으로 폴백해요.

### 2-3. 영역 지정 프롬프트 수정

```bash
bun {repo}/features/flow-studio/bin/flow.ts edit \
  --project <projectId> \
  --asset <assetId> \
  --text "테이블 위 머그컵만 투명 유리잔으로 바꾸고 나머지는 그대로 둬" \
  --region "cup:380,460,560,720" \
  --json
```

- 다각형 영역 지정: `--polygon "380,460;560,460;560,720;380,720"`
- `--asset`을 생략하면 해당 프로젝트의 최신 에셋을 자동으로 대상으로 잡아요.
- 영상 에셋도 같은 `edit` 명령으로 Flow 영상 편집 프롬프트를 실행할 수 있어요.

## 3. 이미지 → 영상 애니메이션 (`animate`)

```bash
bun {repo}/features/flow-studio/bin/flow.ts animate \
  --project <projectId> \
  --asset <assetId> \
  --text "카메라가 라떼 컵 쪽으로 천천히 줌인하며 김이 피어오름" \
  --json
```

## 4. 로컬 후처리 플러그인 (`plugin`, `postprocess`)

오너가 직접 제공한 로컬 `.zip` 또는 `.tar.gz`/`.tgz` 후처리 플러그인(예: LUT 색보정, 소셜 미디어 비율 크롭, 포맷 변환, 커스텀 후처리 스크립트)을 `~/.dotz/flow/plugins/`에 안전하게 설치하고, 생성·수정·애니메이션된 Flow 에셋에 실행할 수 있어요.

### 4-1. 플러그인 설치 및 관리 (`plugin`)

오너가 로컬 아카이브 파일을 넘겨주며 설치를 요청하면 `plugin install`로 압축 경로·심볼릭 링크·매니페스트 검증 후 설치해요.

```bash
# 로컬 .zip / .tar.gz / .tgz 플러그인 설치
bun {repo}/features/flow-studio/bin/flow.ts plugin install /path/to/color-grade.zip --json

# 설치된 플러그인 목록 조회
bun {repo}/features/flow-studio/bin/flow.ts plugin list --json

# 활성화 / 비활성화
bun {repo}/features/flow-studio/bin/flow.ts plugin enable color-grade --json
bun {repo}/features/flow-studio/bin/flow.ts plugin disable color-grade --json

# 플러그인 설정 조회 / 병합 갱신
bun {repo}/features/flow-studio/bin/flow.ts plugin config color-grade --json
bun {repo}/features/flow-studio/bin/flow.ts plugin config color-grade --set '{"lut":"warm-film","strength":0.8}' --json

# 플러그인 삭제
bun {repo}/features/flow-studio/bin/flow.ts plugin remove color-grade --json
```

### 4-2. 에셋 후처리 실행 (`postprocess`)

```bash
# 해당 에셋 종류(image/video)를 지원하는 모든 활성 플러그인 실행
bun {repo}/features/flow-studio/bin/flow.ts postprocess \
  --project <projectId> \
  --asset <assetId> \
  --version <n> \
  --json

# 특정 플러그인만 지정 실행
bun {repo}/features/flow-studio/bin/flow.ts postprocess \
  --project <projectId> \
  --plugin color-grade \
  --json
```

- 출력 파일은 프로젝트 폴더에 `<pluginId>-<원본이름>`으로 저장되며, `meta.json`의 `delivered` 배열에 기록되고 `[file] /abs/path`로 출력돼요.
- 설치·활성화된 플러그인이 없으면 오류 없이 안내 메시지를 출력하고 정상 종료해요.

### 4-3. 플러그인 매니페스트(`plugin.json`) 및 입출력 프로토콜

아카이브 루트 또는 단일 최상위 디렉터리 안에 `plugin.json`이 있어야 해요.

```json
{
  "id": "color-grade",
  "name": "Warm Film LUT",
  "version": "1.0.0",
  "description": "Applies a warm cinematic color grade",
  "kinds": ["image", "video"],
  "entry": "run.ts",
  "runtime": "bun",
  "autoDeliver": false,
  "config": { "strength": 0.8 }
}
```

- `id`: `/^[a-z0-9][a-z0-9_-]{0,47}$/`
- `kinds`: `"image"`, `"video"` 중 하나 이상
- `entry`: 플러그인 디렉터리 내부의 상대 경로 (`runtime`은 `"bun"` | `"sh"` | `"exec"`, 기본 `"bun"`)
- **stdin (JSON)**: `{ pluginId, sourcePath, outputPath, kind, projectId, assetId, version, aspect?, resolution?, config }`
- **stdout (마지막 JSON 줄)**: `{ "ok": true, "outputPath": "<대상 디렉터리 내 출력 경로>", "meta": { ... } }` 또는 실패 시 `{ "ok": false, "error": "사유" }`

## 5. 프로젝트 이력·선호 조회

```bash
bun {repo}/features/flow-studio/bin/flow.ts projects --json
bun {repo}/features/flow-studio/bin/flow.ts prefs get --json
```

## 6. 정책 차단 자동 재시도 (종료 코드 `4`)

- `generate`, `edit`, `animate` 실행 중 Google Flow 안전·정책 필터 거부(`policy_blocked`)가 감지되면 CLI가 프롬프트 표현을 단계적으로 완화해 **자동으로 2회 재시도(최초 시도 포함 총 3회)**합니다.
- 3회 시도 후에도 계속 차단되면 CLI는 `retriesExhausted: true`, `attempts` 목록과 함께 **종료 코드 `4`**로 종료합니다.
- 종료 코드 `4`가 나오면 임의로 필터 우회를 시도하지 말고, 오너에게 "Google Flow 안전 정책에 의해 생성이 차단되어 2회 표현 완화 재시도 후에도 생성할 수 없다"고 솔직하게 안내하고 안전한 방향으로 주제 조정을 제안하세요.

## 7. 비로그인 상태 로그인 (`dotz_auth` + `flow.ts login`) 및 CAPTCHA 안전 규칙

- Flow가 로그인을 요구(`login_required`, 종료 코드 `3`)하면 아래 절차로 로그인합니다:
  1. `dotz_auth`를 호출해 오너에게 Google Flow 계정 정보를 안전하게 요청합니다 (`kind: "secret"`, `site: "google-flow"`, `fields: ["username", "password"]`).
  2. 저장된 시크릿을 **절대 출력·에코·로그 기록하지 않고** 파이프로 `flow.ts login`에 전달합니다 (`aside repl --secret` 핸들로만 입력됨):
     ```bash
     bun hub/secrets-cli.ts get <secret-file> | bun {repo}/features/flow-studio/bin/flow.ts login --stdin-json --json
     ```
     (또는 `bun {repo}/features/flow-studio/bin/flow.ts login --secret-name <secret-file> --json`)
  3. `login`이 `mfa_required`(2단계 인증·휴대전화 승인·패스키) 또는 `captcha_required`로 종료 코드 `3`을 반환하면 CLI가 Aside 브라우저 탭을 닫지 않고 유지합니다. 오너에게 Aside 브라우저에서 추가 인증(또는 CAPTCHA)을 완료해 달라고 안내한 뒤, 완료되면 원래 `generate`/`edit`/`animate` 명령을 다시 실행하세요.
  4. `login`이 성공(`ok: true`)하면 바로 원래 명령을 재시도하세요.
- **절대 금지**:
  - CAPTCHA를 자동으로 풀거나 우회하려는 시도 금지 (`captcha_required` 시 즉시 멈추고 오너에게 위임).
  - 자격 증명(이메일·비밀번호)을 채팅, 콘솔, 파일, 명령 인자에 출력하거나 기록 금지.
  - 워터마크 제거 기능 사용 금지.
