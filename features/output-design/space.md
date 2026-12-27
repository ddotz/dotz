# 스페이스 제작 · 품질 기준 (space)

`dotz_space`로 커스텀 HTML 스페이스를 만들거나 고칠 때 `SKILL.md` · `references.md`와 함께 따르는 전용 기준이에요.

## 1. AI 슬롭 금지 (실제 실패 패턴)

1. **첫 화면(900px)은 핵심 데이터로 채워요**: 상단에 미수집/차단 경고 박스를 크게 띄우지 말고, 1줄 `.dz-status-strip` + 접힌 `<details class="dz-status-more">`로 처리해요. 내부 오류(`HTTP 429/404`, `재시도 금지 원칙`, `쿠키 재사용 금지`)는 그대로 노출하지 않고 "네이버 부동산 일시 제한 · 링크로 확인"처럼 사용자 언어로 써요.
2. **천편일률적인 구도를 복붙하지 않아요**: 무조건 "상단 KPI 4개 + 아래 2열 텍스트 벽 카드"로 만들지 말고, `references.md`에서 도메인 상용 레퍼런스 1~2개를 골라 그 정보 구조(마스터-디테일, 비교 매트릭스, 타임라인, 좌측 슬라이더 시뮬레이터 등)를 따르세요.
3. **카드 정보 예산을 지켜요**: 카드 1장에 핵심 지표 3~4개만 두고, 긴 설명·전체 이력·메모 입력폼은 클릭 시 열리는 상세 드로어·모달·`<details>`로 분리해요.
4. **넓은 카드에 `max-width: 28em`으로 글만 좁히지 않아요**: `line-length` 경고를 피하려고 넓은 카드의 왼쪽 1/3에만 글을 몰아 두면 오른쪽이 텅 비어 어색해요. 대신 2열 그리드나 짧은 1줄 구조로 레이아웃 자체를 나눠요.
5. **수동 SVG 차트 겹침 금지**: 막대·도넛·추이 차트는 `window.dotzStudio` (`svgBar`, `svgDonut`, `svgSpark`) 또는 `dotzSpace.renderChart`를 우선 써요. 직접 SVG를 그릴 때는 기준선 라벨 X좌표 충돌을 방지해요.
6. **그리드 행 높이를 맞춰요**: 다열 카드 그리드는 `.dz-grid-2` / `.dz-grid-3` / `.dz-grid-4` 또는 `grid-auto-rows: 1fr; align-items: stretch;`로 같은 행 카드 높이를 통일해요.

## 2. 내장 킷 · 브리지 활용

- **자동 주입 킷**: 별도 선언 없이 Stitch v2 라이트/다크 토큰(`--dz-*`), `SUIT Variable` 폰트, `.dz-grid-2..4`, `.dz-status-strip`, Studio 킷(`.st-shell`, `.st-bento`, `.st-slider-row`, `window.dotzStudio`)이 자동 주입돼요. 완전히 독립된 커스텀 미감이 필요할 때만 `<html data-dotz-nokit>`을 써요.
- **외부 데이터 · 이미지 · 링크**:
  - 실시간 조회: `refresh: { allowedHosts: [...] }` 설정 후 `dotzSpace.fetchData(url)` (CORS 없이 게이트웨이 중계; `blocked: true`면 사용자 안내 + `openUrl` 제공)
  - 외부/로컬 이미지: `dotz_space add_asset(url)`로 저장 후 `dotzSpace.loadImage(ref)`로 표시
  - 외부 매물/원본 링크: 일반 `<a href="https://...">` 또는 `dotzSpace.openUrl(url)` 사용

## 3. 완료 전 필수 루프 (시각 점검 + 육안 확인)

1. `dotz_space create` / `update`로 저장하면 커스텀 HTML은 자동으로 시각 검증(`visual`)과 스크린샷(`shots`)이 실행돼요 (누락 시 `dotz_space verify` `visual: true` 호출).
2. `svg-overlap`, `grid-align`, `raw-value`, `contrast`, `overflow-x` 위반이 1건이라도 있으면 바로 수정해요.
3. 반환된 스크린샷(`shots`)을 직접 열어 **고른 상용 레퍼런스 수준의 여백·밀도·시각 위계인지 눈으로 확인**하고, 투박하면 1회 이상 다듬은 뒤 완료를 보고해요.
