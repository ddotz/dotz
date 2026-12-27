# 스페이스 제작 · 품질 기준 (space)

`dotz_space`로 커스텀 HTML 스페이스를 만들거나 고칠 때 `SKILL.md` · `references.md`와 함께 따르는 전용 기준이에요.

## 1. AI 슬롭 금지 (실제 실패 패턴)

1. **첫 화면(900px)은 핵심 데이터로 채워요**: 상단에 미수집/차단 경고 박스를 크게 띄우지 말고, 1줄 `.dz-status-strip` + 접힌 `<details class="dz-status-more">`로 처리해요. 내부 오류(`HTTP 429/404`, `재시도 금지 원칙`, `쿠키 재사용 금지`)는 그대로 노출하지 않고 "네이버 부동산 일시 제한 · 링크로 확인"처럼 사용자 언어로 써요.
2. **천편일률적인 구도를 복붙하지 않아요**: 무조건 "상단 KPI 4개 + 아래 2열 텍스트 벽 카드"로 만들지 말고, `references.md`에서 도메인 상용 레퍼런스 1~2개를 골라 그 정보 구조(마스터-디테일, 비교 매트릭스, 타임라인, 좌측 슬라이더 시뮬레이터 등)를 따르세요.
3. **카드 정보 예산을 지켜요**: 카드 1장에 핵심 지표 3~4개만 두고, 긴 설명·전체 이력·메모 입력폼은 클릭 시 열리는 상세 드로어·모달·`<details>`로 분리해요.
4. **넓은 카드에 `max-width: 28em`으로 글만 좁히지 않아요**: `line-length` 경고를 피하려고 넓은 카드의 왼쪽 1/3에만 글을 몰아 두면 오른쪽이 텅 비어 어색해요. 대신 2열 그리드나 짧은 1줄 구조로 레이아웃 자체를 나눠요.
5. **수동 SVG 차트 겹침 금지**: 막대·도넛·추이 차트는 `window.dotzStudio` (`svgBar`, `svgDonut`, `svgSpark`) 또는 `dotzSpace.renderChart`를 우선 써요. 직접 SVG를 그릴 때는 기준선 라벨 X좌표 충돌을 방지해요.
6. **그리드 행 높이를 맞춰요**: 다열 카드 그리드는 `.dz-grid-2` / `.dz-grid-3` / `.dz-grid-4` 또는 `grid-auto-rows: 1fr; align-items: stretch;`로 같은 행 카드 높이를 통일해요.

## 2. 내장 킷 · 브리지 활용 (모델 편차 줄이기)

직접 CSS·모달·차트를 새로 짜지 말고 자동 주입되는 상용 프리미티브를 조합해요.
- **상단 요약 & 섹션 헤더**: 큰 KPI 카드 4개 대신 1줄 `.st-kpi-strip`(`.st-kpi-item`/`.st-kpi-label`/`.st-kpi-val`/`.st-kpi-sub`)으로 첫 화면을 아끼고, 구역 제목은 `.st-section-hd`로 정리해요.
- **그리드 & 필터**: `.dz-grid-2..4`(자동 균일 높이), `.st-filter-bar`(1줄 필터+정렬), `.dz-status-strip` + `<details class="dz-status-more">`(1줄 출처 상태 바)
- **카드 & 슬라이드 드로어**: `.st-item-card`에는 핵심 3~4개 값만 넣고, 클릭 시 `window.dotzStudio.openDrawer({ title, subtitle, html, footer })`로 상세·`.st-kv-list`·메모 폼·원본 링크를 열어요.
- **충돌 없는 차트**: 기준선이 있는 비교 막대는 `window.dotzStudio.svgRange(items, { markers })`(가까운 기준선 라벨 자동 2단 분산), 일반 비교/비율/추세는 `svgBar`·`svgDonut`·`svgSpark` 또는 `dotzSpace.renderChart`를 써요.
- **외부 데이터 · 이미지 · 링크**: `refresh: { allowedHosts: [...] }` + `dotzSpace.fetchData(url)`, `dotz_space add_asset(url)` + `dotzSpace.loadImage(ref)`, `<a href="https://...">` / `dotzSpace.openUrl(url)`.

### 권장 기본 골격 (마스터 카드 + 슬라이드 상세)
```html
<main class="dz-wrap">
  <div class="dz-status-strip"><!-- 1줄 출처 상태 + <details class="dz-status-more"> --></div>
  <div class="st-kpi-strip"><!-- 핵심 수치 3~4개를 1줄 스트립으로 --></div>
  <div class="st-filter-bar"><!-- 1줄 필터 칩 + 정렬 셀렉트 --></div>
  <section class="dz-card" id="chart-box"><!-- dotzStudio.svgRange / svgSpark --></section>
  <div class="st-section-hd"><h2 class="st-section-title">핵심 목록</h2><span class="st-section-meta">4건</span></div>
  <section class="dz-grid-2" id="card-grid">
    <!-- 각 항목은 .st-item-card (제목·대표가·칩 3개·하단 요약 1줄만; 클릭 시 dotzStudio.openDrawer) -->
  </section>
</main>
```

## 3. 완료 전 필수 루프 (시각 점검 + 육안 다듬기)

1. `dotz_space create` / `update` 저장 시 커스텀 HTML은 자동으로 시각 검증(`visual`)과 스크린샷(`shots`)이 실행되며, 결함이 있으면 도구 응답이 오류(`visualFixRequired: true`)로 돌아와요.
2. `svg-overlap`, `grid-align`, `card-density`, `card-void`, `raw-value`, `contrast`, `overflow-x` 위반을 모두 수정하고 다시 저장해요.
3. 첫 저장이 0위반으로 통과해도 `designReview.shots` 스크린샷을 직접 열어 **고른 상용 레퍼런스 수준의 여백·밀도·시각 위계인지 눈으로 확인**하고, 투박하면 `dotz_space update`로 1회 다듬은 뒤 완료를 보고해요.
