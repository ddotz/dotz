# 스페이스 제작 · 품질 기준 (space)

`dotz_space`로 커스텀 HTML 스페이스를 만들거나 고칠 때 `SKILL.md` · `references.md`와 함께 따르는 전용 기준이에요.

## 0. 의도 정렬 · 도메인 로직 먼저 (UI보다 먼저)

1. **핵심 과업 1가지가 기본 첫 화면의 주인공**: 사용자가 실제로 반복할 핵심 행동(예: "적정 시세 대비 싼 신규 급매 발견 → 네고 판단")을 첫 화면의 기본 탭·기본 정렬로 세워요. 관련 없는 백과사전식 탭·통계를 첫 화면에 쌓지 마세요.
2. **컨트롤 다이어트 (Control Budget)**: 상단 탭은 **최대 3개**, 필터 칩은 **최대 5개**(모바일은 가로 1줄 스크롤 `overflow-x: auto; flex-wrap: nowrap`)로 제한해 390px 모바일 첫 화면에도 실제 콘텐츠 카드가 바로 보이게 해요. (`filter-bloat` 자동 적발)
3. **도메인 계산 투명화 & 중복 제거**: 적정 시세·급매·할인율·추천 점수 같은 판정 로직은 **산정 기준을 화면 안에 1줄로 명시하고 핵심 가정(수리비·세안고 감액 등)을 사용자가 바로 조정**할 수 있게 둬요. 동일 대상의 중복 항목(예: 같은 동·층·면적의 중복 중개사 매물)은 1개 카드로 병합해요.
4. **기존 스페이스 개선은 같은 `id`를 `update` + 과감한 감산**: 개선 요청 시 새 스페이스를 추가로 `create`하지 말고 기존 `id`를 `update`하되, 사용자의 재정의된 목적에 맞지 않는 옛 탭·필터·지표는 덧붙이지 말고 과감히 덜어내세요.

## 1. 상용 웹앱 비주얼 (dotz 테마 탈피)

스페이스는 dotz 앱의 하위 설정 화면이 아니라 **독립된 상용 미니 프로덕트**예요.
- **자체 브랜드 팔레트 선언 필수**: 기본 킷은 `@layer dotz-kit` 안에 들어 있으므로, 페이지 `<style>`의 `:root`와 다크 모드(`@media (prefers-color-scheme: dark)` + `:root[data-theme="dark"]`)에서 `--dz-bg`, `--dz-surface`, `--dz-surface-2`, `--dz-line`, `--dz-accent`, `--dz-accent-soft`, `--dz-radius`를 **고른 상용 레퍼런스의 브랜드 색과 표면 톤으로 반드시 재정의**하세요. (완전 자유 스타일링은 `<html data-dotz-nokit>`도 가능해요.)
- **dotz 크롬 복붙 금지**: dotz 기본 회색(`#f2f4f6`) + 파란색(`#2762d4`) + 1px 테두리 `.dz-seg`/`.dz-btn` 조합만 그대로 쓰지 말고, 상용 서비스처럼 화이트/웜 캔버스 + 미세한 입체감(`box-shadow: 0 2px 12px rgba(15,23,42,.06)`) + 도메인 헤더·필터·대형 타이포 위계를 디자인하세요.
- **시각 앵커 확보**: 부동산·쇼핑·여행·콘텐츠처럼 사진이 어울리는 도메인은 `dotz_space add_asset(url)` + `dotzSpace.loadImage(ref)`로 실제 이미지를 넣고, 데이터 중심 도메인은 첫 화면에 시그니처 시각화(예산 여력 바, 시세 추이, 비교 매트릭스)를 전면에 세우세요.

```css
/* 예시: 부동산(호갱노노·Zillow 톤) 자체 브랜드 스킨 오버라이드 */
:root {
  --dz-bg: #f8fafc; --dz-surface: #ffffff; --dz-surface-2: #f1f5f9;
  --dz-line: #e2e8f0; --dz-accent: #4f46e5; --dz-accent-soft: #eef2ff; --dz-radius: 14px;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) { --dz-bg: #0b1120; --dz-surface: #111827; --dz-surface-2: #1e293b; --dz-line: #1f2937; --dz-accent: #818cf8; --dz-accent-soft: rgba(129,140,248,.16); }
}
:root[data-theme="dark"] { --dz-bg: #0b1120; --dz-surface: #111827; --dz-surface-2: #1e293b; --dz-line: #1f2937; --dz-accent: #818cf8; --dz-accent-soft: rgba(129,140,248,.16); }
```

## 2. AI 슬롭 금지 (실제 실패 패턴)

1. **첫 화면(900px)은 핵심 데이터로 채워요**: 상단에 미수집/차단 경고 박스를 크게 띄우지 말고, 1줄 `.dz-status-strip` + 접힌 `<details class="dz-status-more">`로 처리해요. 내부 오류(`HTTP 429/404`, `재시도 금지 원칙`, `쿠키 재사용 금지`)는 그대로 노출하지 않고 "네이버 부동산 일시 제한 · 링크로 확인"처럼 사용자 언어로 써요. **초기 데이터 로드(기준선 적재)에서는 상단 알림 배너를 띄우지 말고**, 이후 신규 변동 알림도 반드시 닫기/모두 확인(`dismiss`) 버튼과 최대 3건 요약 접기를 포함해요.
2. **천편일률적인 구도를 복붙하지 않아요**: 무조건 "상단 KPI 4개 + 아래 2열 텍스트 벽 카드"로 만들지 말고, `references.md`에서 도메인 상용 레퍼런스 1~2개를 골라 그 정보 구조(마스터-디테일, 비교 매트릭스, 타임라인, 좌측 슬라이더 시뮬레이터 등)를 따르세요.
3. **카드 정보 예산을 지켜요**: 카드 1장에 핵심 지표 3~4개만 두고, 긴 설명·전체 이력·메모 입력폼은 클릭 시 열리는 상세 드로어·우측 패널·`<details>`로 분리해요.
4. **넓은 카드에 `max-width: 28em`으로 글만 좁히지 않아요**: `line-length` 경고를 피하려고 넓은 카드의 왼쪽 1/3에만 글을 몰아 두면 오른쪽이 텅 비어 어색해요(`card-void`). 대신 2열 그리드나 짧은 1줄 구조로 레이아웃 자체를 나눠요.
5. **수동 SVG 차트 겹침 금지**: 막대·도넛·추이 차트는 `window.dotzStudio` (`svgRange`, `svgBar`, `svgDonut`, `svgSpark`) 또는 `dotzSpace.renderChart`를 우선 써요. 직접 SVG를 그릴 때는 기준선 라벨 X좌표 충돌을 방지해요.
6. **그리드 행 높이를 맞춰요**: 다열 카드 그리드는 `.dz-grid-2` / `.dz-grid-3` / `.dz-grid-4` 또는 `grid-auto-rows: 1fr; align-items: stretch;`로 같은 행 카드 높이를 통일해요.

## 3. 구조 · 안정성 엔진 활용 (모델 편차 줄이기)

시각 디자인(색·그림자·타이포·헤더)은 상용 레퍼런스답게 직접 입히고, **레이아웃 정렬·드로어·차트 충돌 방지**는 자동 주입되는 구조 엔진을 활용해요.
- **상단 요약 & 섹션 헤더**: 큰 KPI 카드 4개 대신 1줄 `.st-kpi-strip`으로 첫 화면을 아끼고, 구역 제목은 `.st-section-hd`로 정리해요.
- **그리드 & 필터**: `.dz-grid-2..4`(자동 균일 높이), `.st-filter-bar`(1줄 필터+정렬), `.dz-status-strip` + `<details class="dz-status-more">`(1줄 출처 상태 바)
- **카드 & 슬라이드 드로어**: `.st-item-card`에는 핵심 3~4개 값만 넣고, 클릭 시 `window.dotzStudio.openDrawer({ title, subtitle, html, footer })`로 상세·`.st-kv-list`·메모 폼·원본 링크를 열어요.
- **충돌 없는 차트**: 기준선이 있는 비교 막대는 `window.dotzStudio.svgRange(items, { markers })`(가까운 기준선 라벨 자동 2단 분산), 일반 비교/비율/추세는 `svgBar`·`svgDonut`·`svgSpark` 또는 `dotzSpace.renderChart`를 써요.
- **외부 데이터 · 이미지 · 링크**: `refresh: { allowedHosts: [...] }` + `dotzSpace.fetchData(url)`, `dotz_space add_asset(url)` + `dotzSpace.loadImage(ref)`, `<a href="https://...">` / `dotzSpace.openUrl(url)`.

## 4. 완료 전 필수 루프 (시각 점검 + 육안 다듬기)

1. `dotz_space create` / `update` 저장 시 커스텀 HTML은 자동으로 시각 검증(`visual`)과 스크린샷(`shots`)이 실행되며, 결함이 있으면 도구 응답이 오류(`visualFixRequired: true`)로 돌아와요.
2. `svg-overlap`, `grid-align`, `card-density`, `card-void`, `raw-value`, `contrast`, `overflow-x` 위반을 모두 수정하고 다시 저장해요.
3. 첫 저장이 0위반으로 통과해도 `designReview.shots` 스크린샷을 직접 열어 **dotz 기본 화면이 아니라 고른 상용 서비스처럼 보이는지(브랜드 톤·표면 깊이·여백·밀도)** 눈으로 확인하고, 밋밋하면 `dotz_space update`로 1회 다듬은 뒤 사용자에게는 `[space:<id>]`만 안내해요.
