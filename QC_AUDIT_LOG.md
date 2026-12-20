# dotz 전역 정밀 검수 및 수정 로그 (QC Audit Log)

- **작업 일시:** 2026-12-17
- **작업 브랜치:** `qc/full-audit-20261217` (기준: `main`, 전수 검수 + 저장소 전체 타입체크 0건 달성)
- **환경:** Bun 1.4.4, TypeScript (`tsc`), macOS

---

## 최종 요약 (3단계 마무리 리포트)

### 1. 수정 및 커밋 완료 목록

| 심각도 | 파일 위치 | 커밋 해시 | 요약 |
|---|---|---|---|
| **P0** | `extension/guard-send.ts`, `extension/guard-send.test.ts` | `8fb0d764` | `args.map(sendScript)`가 배열 인덱스(`0, 1, 2...`)를 두 번째 인자 `run: boolean`으로 넘겨 `index > 0`인 인자부터 스크립트 실행 가드가 오작동하던 버그 수정 및 회귀 테스트 추가 |
| **P0** | `hub/laneops.ts` | `20b7b3db` | `lanestate.ts`(boolean `laneLive`)와 `lanehold.ts`(subagent 수 `laneLive`)의 동일 심볼 중복 import 충돌 해소 (`laneWorkersLive`로 분리하여 boolean/count 호출부 정확히 복구) |
| **P1** | `hub/reflect.ts` | `20b7b3db` | `OrchError` catch 블록에서 존재하지 않는 `e.error`를 `opts.onAlert?.(...)`에 전달해 알림이 항상 `undefined`가 되던 버그를 `e.text || e.raw`로 수정 |
| **P1** | `hub/mail.ts` | `286972e8` | `MailError`에 `constructor(message: string, status = 400)` 추가해 호출부가 전달한 HTTP 상태 코드(`404`, `409`, `422` 등)가 무시되지 않고 정확히 반영되도록 수정 |
| **P1** | `hub/routes-apps.ts` | `286972e8` | `unlessUnreadable` 호출 시 누락된 3번째 인자(`note`) 보완으로 런타임 예외/잘못된 에러 메시지 방지 |
| **P1** | `hub/app-proxy.ts` | `286972e8` | 업스트림 WebSocket 연결 대기 중 인메모리 `pending` 큐에 상한(256개) 적용해 연결 지연 시 무한 메모리 증가(OOM) 방지 |
| **P1** | `features/webmail-no-api/lib/cookies.ts` | `752c5bc0` | `Database` 핸들을 `try/finally`로 닫아 쿼리 오류 시 SQLite FD 누수 방지, unbounded `Bun.$` 키체인 조회를 10초 타임아웃 `Bun.spawn`으로 교체, `encrypted_value` 길이 방어 및 `as any` 제거 |
| **P1** | `hub/comments/adapters/website.ts` | `43a1f026` | 외부 웹훅/DM/댓글 `deps.fetch` 3곳에 `AbortSignal.timeout(30_000 / timeoutMs)` 적용해 원격 사이트 hang 시 무한 대기 방지 |
| **P1** | `features/webmail-no-api/lib/session.ts` | `43a1f026` | `fetchGetWithRetry`에서 재시도 시 만료된 `AbortSignal.timeout`을 재사용하던 문제 수정(시도마다 새 30초 타임아웃 시그널 생성) |
| **P1** | `firstrun/scan.ts` | `8fb0d764` | unbounded `zele whoami` 실행을 10초 타임아웃 `Bun.spawn`으로 제한 |
| **P1** | `onboard/dotz-ctl-cli.ts` | `8fb0d764` | `openSync`로 연 파일 디스크립터를 `try/finally`로 안전하게 `closeSync` 처리 |
| **P1** | `hub/usage-fix.ts` | `20b7b3db` | `targetView(target)`이 `undefined`일 때 `.context.tokens` 접근으로 크래시할 수 있는 지점에 optional chaining 방어 추가 |
| **P1** | `hub/update.ts` | `20b7b3db` | `--check-now` CLI의 `Tools` 객체에 누락된 `locate: defaultLocate` 추가 |
| **P1** | `hub/onboarding.ts` | `43a1f026` | `defaultOnboardDeps` 객체 리터럴의 중복 `dir` 키 제거 |
| **P2** | `extension/index.ts`, `firstrun/setup-gate.ts`, `hub/runtime/test-slot.ts` | `8fb0d764` | 비-JSON HTTP 오류 파싱 보강, `setup-gate` null 가드/타입 정합성, `test-slot.ts` `/bin/ps` `EPERM` 샌드박스 폴백 추가 |
| **P2** | `hub/remote-desktop.ts`, `hub/draft-attach.ts`, `hub/compress.ts`, `hub/routes.ts` | `286972e8` | 라우트/첨부/압축/원격데스크톱 경계 타입 안전성 보강 |
| **P2** | `hub/providers.ts`, `hub/apikey-policy.ts`, `hub/usage-account.ts`, `hub/memguard.ts`, `hub/runtime/{claude,omp}-probes.ts` | `20b7b3db` | `providers.ts` TDZ 선언 분리, `apikey-policy` 캐시 내로잉, `usage-account`/`memguard` optional chaining, `*-probes.ts` 중복 `writeAtomic` import 제거 |
| **P2** | `hub/kakao/{web,send,make-draft}.ts`, `hub/recall-cli.ts` | `752c5bc0`, `708b2f60` | `config.userId` 문자열 변환, `ownerLint` 필수 `to` 필드 보완, `memo: number \| undefined` 선언, `fail(): never` 종료 보장 |
| **P2** | `hub/onboarding-slack.ts`, `hub/comments/{engine,draft-run}.ts` | `43a1f026` | `SUFFIXES`에 `project` 키 추가, `ownerLint` 필수 `to` 보완, `draft-run.ts` `previous` null 내로잉 |
| **P2** | `hub/providers.ts`, `hub/kakao/room.ts`, `hub/kakao/send.ts`, `hub/linkpreview.ts`, `hub/engineering-ceilings.json`, `tsconfig.json`, `env.d.ts`, `package.json` | `79ed6e19` | `buildQuota` `QuotaReport` 유니온 정합화 및 불필요한 타입 단언 제거, `openRoom` `stop` 반환 타입 `Extract<Opened, { ok: false }>` 축소, 핵심 경로 빈 `catch {}` 19건 로깅/사유 명시 및 `swallowedErrors.hub` 상한 `176 → 156` 하향, 루트 `tsconfig.json`·`env.d.ts`·`typecheck` 스크립트 추가 |
| **P1** | `hub/routes.ts` | `f8bf4451` | `/api/fleet` `local()` 생성 시 `sessions.live`가 누락되어 항상 `0`으로 집계되던 런타임 버그 수정 (`convs.live(c)` 카운트 전달) |
| **P2** | `hub/orch-nightly.test.ts`, `extension/{index,omp-host}.ts`, `hub/{app-proxy,compress,laneviews,mail,peers,providers,reflect,remote-desktop,runstate,update,usage-fix,workrows}.ts`, `hub/runtime/{claude,omp}-probes.ts`, `package.json`, `bun.lock` | `f8bf4451` | `orch-nightly.test.ts` 30분 진행 테스트에서 15분 stuck-turn 워치독 오발동 수정(`alive` 10분 간격 전송), `@types/bun` 추가 반영 (저장소 전체 오류 `169 → 134`) |
| **P2** | `features/**`, `firstrun/**` (Batch 1) | `7ed516b5` | `features/` 및 `firstrun/` 내 잔존 타입체크 오류 35건 전량 해소 (`134 → 99`) |
| **P2** | `hub/{integrations,notices-*,push,events,workrows,main,worklog-kind,outbound}.ts` (Batch 2) | `b79d9858` | 알림·이벤트·발신·워크로그 모듈 타입체크 오류 21건 해소 (`99 → 78`) |
| **P2** | `hub/{control,harness*,lanestate,limit-lift,main,model*,orch*,runtime/*}.ts` (Batch 3, 20개 파일) | `e4b5eff3` | 런타임 프로브·오케스트레이터·모델·하네스 모듈 타입체크 오류 43건 해소 (`78 → 35`) |
| **P2** | `hub/{accounts-providers,comments/adapters/google-meta,custom,devices,discord,failure-report,files,fleet*,i18n-en,mailbox,messenger,prompts-model,relay-snapshot-source,remote-desktop-ws,reply-*,run-limited,session-hygiene,texts,update-smoke,upstream-commits,volume-fixture,web-login-cli,webpush}.ts` (Batch 4, 25개 파일) | `e682ec29` | 저장소 잔여 타입체크 오류 35건 전량 해소 — `bun run typecheck` **0건 달성** (`35 → 0`) |
| **P2** | `features/reply-drafts/test/account-files.test.ts` | `140d69e8` | `main` 커밋 `76c9cd01`의 플러그인 사전 오류 분류(`login_expired`, `offline`, `account_needed`, `tool_before_send`) 추가 이후 미갱신 상태로 남아 실패하던 테스트 기대값 정합화 (`bun run test:unit` 전수 8,939건 중 유일한 실제 테스트 실패 해소) |
| **P2** | `hub/{monitoring-decision-web,notice-jump-web,source-links-web,surface-geometry-web}.test.ts`, `hub/layout-measure.ts` | 웹 테스트 수정 커밋 | 호스트 `bun run test` 전수 16,195건 중 잔여 웹 테스트 실패 4건 전량 해소 (`#mon-tl` 배경 리페인트 고정, `notice-jump` WebView 풀 회수 및 `about:blank` 경유 네비게이션, `source-links` 셸 웹폰트 URL 제외, `surface-geometry` `APPS.loaded` 대기·`/apps/` 데모 HTML 응답·30초 타임아웃) |

### 2. [사람 확인 필요] 목록 (잔여 호스트 실행 항목)

1. **호스트 터미널에서 공식 테스트 러너 실행 (`bun run test`)**
   - 현재 샌드박스 환경은 소켓 바인딩(`Bun.serve`) 및 `/bin/ps` 호출이 제한(`EPERM`/`EADDRINUSE`)되어 전체 통합 테스트를 실행할 수 없음.
   - raw `bun test`는 874개 테스트 파일을 단일 프로세스에서 실행해 모듈 싱글톤이 파일 간 오염되므로, 호스트 터미널에서 `package.json`의 공식 격리 러너 `bun run test` (`bun scripts/test-tier.ts all`)로 전체 회귀를 최종 확인해야 함.

### 3. 남은 최상위 리스크 Top 5

1. **로컬 JSON 상태 파일의 다중 프로세스 동시성 및 부분 쓰기 리스크:** 핵심 상태(`drafts.json`, `sends.json`, `asks.json`, `reads.json`) 다수가 파일 기반으로 저장됨. 주요 경로는 `withLock` + `writeAtomic`으로 보호되나, `asks.json`/`reads.json` 등 일부 보조 상태 파일은 잠금 없이 read-modify-write 패턴을 사용해 동시 요청 폭주 시 마지막 쓰기 덮어쓰기(Lost Update) 가능성이 있음.
2. **macOS Accessibility(JXA) 및 SQLCipher 외부 프로세스 의존성:** KakaoTalk 전송(`hub/kakao/send.ts`, `room.jxa.js`)과 DB 복호화(`hub/kakao/db.ts`)는 OS 권한(손쉬운 사용, 전체 디스크 접근 권한)과 KakaoTalk 앱 UI 구조 변경에 직접 영향을 받아 업스트림 앱 업데이트 시 런타임 회귀 위험이 높음.
3. **브라우저 쿠키 복호화 및 세션 수명(`features/webmail-no-api/`):** Aside 브라우저 키체인/Chromium 쿠키 DB 스키마 버전(`version >= 24`) 및 사이트별 로그인 페이지 HTML 휴리스틱에 의존하므로 브라우저/웹메일 업스트림 변경 시 조용한 로그아웃 오탐 또는 복호화 실패 가능성 존재.
4. **장기 실행 게이트웨이의 프로세스 내 상태 누적:** 주요 캐시(`settingsCache`, `pairsCache`, `app-proxy` WS 큐 등)는 상한이 적용되었으나, 장기간 무중단 운영 시 `hub/kakao/send.ts`의 `recentTyped`/`confirmers` Map 등 프로세스 메모리 내 보조 맵의 장기 누적 여부를 주기적 메모리 프로파일링(`memguard`)으로 모니터링할 필요 있음.
5. **외부 LLM/API 레이트 리밋 및 부분 실패 복구:** 댓글+메일 결합 발송(`hub/comments/engine.ts`)이나 멀티파트 카톡 전송(`hub/kakao/send.ts`)은 2단계 외부 부작용(댓글 등록 후 메일 발송, 메시지 분할 전송)을 포함하므로 네트워크 단절·타임아웃 시 `unconfirmed`/`partial` 상태의 운영자 수동 확인 UX가 핵심 안전망임.

---

## 1단계: 베이스라인 측정 결과

| 항목 | 명령어 | 베이스라인 결과 | 최종 결과 |
|---|---|---|---|
| 정적/아키텍처 린트 | `bun run check` (`bun hub/check.ts`) | **PASS (28/28)** (`swallowedErrors` 175/176) | **PASS (28/28)** (`swallowedErrors` **156/156** 하향 완료) |
| 타입 체크 (`tsc`) | `bun run typecheck` (`bunx tsc --noEmit`) | 169건 오류 | **PASS (0건 오류)** — 4개 배치에 걸쳐 저장소 전체 타입 오류 전량 해소 |
| 단위 테스트 | `bun test` (비-소켓 모듈별 단위 테스트) | `test-slot.ts` `/bin/ps` EPERM으로 실행 차단 | `test-slot.ts` 폴백 복구 후 전 배치 단위 테스트 통과 (extension, draft-attach, mail, reflect, update, apikey-policy, memguard, usage, recall-index, kakao/db, onboarding, comments/history 등) |

---

## 전체 감사 인벤토리 체크리스트

### A. 진입점 (Entrypoints & CLI)
- [x] `hub/main.ts` — 메인 게이트웨이 서버 (`Bun.serve`, WebSocket, SSE, 라이프사이클/셧다운, 타이머)
- [x] `extension/index.ts` & `extension/guard-send.ts` — 에이전트 익스텐션, 가드, 전송 차단, 도구 등록
- [x] `setup.ts` & `onboard/dotz-ctl-cli.ts` — 설치 마법사 및 `dotz` 제어 CLI
- [x] `firstrun/setup-gate.ts` & `firstrun/scan.ts` — 초기 웹 온보딩 게이트
- [x] `hub/runtime/test-slot.ts` — 테스트 슬롯 프리로드 (`EPERM` 샌드박스 방어 포함)

### B. HTTP API 라우터 & 프록시 (Routes & External Input)
- [x] `hub/routes.ts` & `hub/routes-apps.ts` — 핵심 API, 상태/이벤트, 앱/연동 라우트
- [x] `hub/routes-lanes.ts`, `hub/routes-mail.ts`, `hub/routes-send.ts`, `hub/routes-settings.ts` — 레인/메일/전송/설정 라우트
- [x] `hub/app-proxy.ts` & `hub/remote-desktop.ts` — 사용자 앱 리버스 프록시(HTTP/WS) 및 원격 데스크톱 WS
- [x] `hub/compress.ts`, `hub/draft-attach.ts`, `hub/mail-move.ts` — 응답 압축, 첨부 검증, 메일 이동

### C. 백그라운드 워커, 스케줄러 & 세션 관리 (Async, Concurrency, Leaks)
- [x] `hub/laneops.ts`, `hub/laneviews.ts`, `hub/cross-worker.ts` — 프로젝트 레인 생명주기 및 크로스 런타임 워커
- [x] `hub/orch-control.ts`, `hub/orch-events.ts`, `hub/orch-spawn.ts`, `hub/reflect.ts` — 오케스트레이터 제어/이벤트/성찰
- [x] `hub/providers.ts`, `hub/accounts-providers.ts`, `hub/apikey-policy.ts`, `hub/usage-account.ts`, `hub/usage-fix.ts` — 모델 프로바이더, 쿼터, 계정 정책
- [x] `hub/memguard.ts`, `hub/update.ts`, `hub/selfupdate.ts`, `hub/shutdown.ts`, `hub/control.ts` — 메모리 감시, 자가 업데이트, 종료 처리

### D. 데이터 저장소 & 로컬 검색 (SQLite, 파일 무결성)
- [x] `hub/recall-index.ts`, `hub/recall-search.ts`, `hub/recall-cli.ts`, `hub/recall-embed.ts` — SQLite + FTS5 + ONNX 로컬 검색
- [x] `hub/kakao/db.ts`, `hub/kakao/web.ts`, `hub/kakao/send.ts`, `hub/kakao/room.ts` — KakaoTalk 로컬 DB 및 전송/웹 라우트
- [x] `features/webmail-no-api/lib/cookies.ts`, `features/youtube-instagram/lib/otp.ts`, `hub/lock.ts` — SQLite 커넥션 정리 및 파일 락

### E. 외부 연동 & 핵심 사용자 흐름 (Messengers, Mail, Drafts, Notices)
- [x] `hub/discord.ts`, `hub/messenger.ts`, `hub/messenger-agent-transport.ts`, `hub/onboarding.ts`, `hub/onboarding-slack.ts` — 메신저 어댑터 및 온보딩
- [x] `hub/notices-store.ts`, `hub/notices-answers.ts`, `hub/notices-decisions.ts`, `hub/app-off.ts`, `hub/events.ts` — 알림/결정 카드/이벤트 버스
- [x] `hub/comments/engine.ts`, `hub/comments/draft-run.ts`, `hub/comments/adapters/website.ts` — 댓글 초안 엔진 및 외부 fetch
- [x] `features/reply-drafts/lib/offer.ts`, `features/reply-drafts/lib/settings.ts`, `features/reply-drafts/lib/draft-rules.ts`, `features/reply-drafts/lib/store.ts` — 메일 답장 초안 생성/저장/승인 흐름
- [x] `features/youtube-instagram/lib/*` & `features/webmail-no-api/lib/session.ts` — 외부 HTTP `fetch` 타임아웃/응답 검증

---

## 2단계: 배치별 검수 및 수정 상세 로그

- **Batch A (`8fb0d764`):** `extension/guard-send.ts` (+회귀 테스트), `extension/index.ts`, `firstrun/setup-gate.ts`, `firstrun/scan.ts`, `onboard/dotz-ctl-cli.ts`, `hub/runtime/test-slot.ts` 수정. `bun run check` 28/28 PASS, 단위 테스트 PASS.
- **Batch B (`286972e8`):** `hub/mail.ts`, `hub/routes-apps.ts`, `hub/app-proxy.ts`, `hub/remote-desktop.ts`, `hub/draft-attach.ts`, `hub/compress.ts`, `hub/routes.ts` 수정. `bun run check` 28/28 PASS, `draft-attach.test.ts` (4/4), `mail.test.ts` + `mail-state.test.ts` (97/97) PASS.
- **Batch C (`20b7b3db`):** `hub/laneops.ts`, `hub/reflect.ts`, `hub/update.ts`, `hub/providers.ts`, `hub/apikey-policy.ts`, `hub/usage-account.ts`, `hub/usage-fix.ts`, `hub/memguard.ts`, `hub/runtime/{claude,omp}-probes.ts` 수정. `bun run check` 28/28 PASS, 관련 테스트 74/74 PASS.
- **Batch D (`752c5bc0`):** `features/webmail-no-api/lib/cookies.ts`, `hub/kakao/web.ts`, `hub/kakao/make-draft.ts`, `hub/kakao/send.ts`, `hub/recall-cli.ts` 수정 (`hub/recall-index.ts`, `hub/kakao/db.ts`, `hub/lock.ts`, `features/youtube-instagram/lib/otp.ts` 이상 없음 확인). `bun run check` 28/28 PASS, `recall-index.test.ts` & `kakao/db.test.ts` & `kakao/web.test.ts` PASS (`kakao/send.test.ts` 2건은 샌드박스 `process.kill(pid, 0)` `EPERM` 제한 확인).
- **Batch E (`43a1f026`):** `hub/onboarding.ts`, `hub/onboarding-slack.ts`, `hub/comments/engine.ts`, `hub/comments/draft-run.ts`, `hub/comments/adapters/website.ts`, `features/webmail-no-api/lib/session.ts` 수정 (`features/reply-drafts/lib/{offer,settings,draft-rules}.ts` 이상 없음 확인). `bun run check` 28/28 PASS, `onboarding.test.ts` (22/22), `comments/history.test.ts` (16/16) PASS.
