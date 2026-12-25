# dotz Network Zero-Knowledge Relay

Cloudflare Workers + Durable Objects 기반 종단간 암호화(E2E) 메일박스 릴레이예요.
서버는 암호화된 봉투 내용(복호화 키 없음)을 읽지 못하고, Ed25519 요청 서명만 검증한 뒤 최대 7일(계정당 최대 200건, 요청당 최대 256KB) 동안 보관해요.

## 직접 배포하기

1. Cloudflare 계정에 로그인해 주세요.
   ```bash
   bunx wrangler login
   ```
2. 이 폴더에서 배포해 주세요.
   ```bash
   cd extras/cf-net-relay
   bunx wrangler deploy
   ```
3. 배포 완료 후 출력된 `https://dotz-net-relay.<계정>.workers.dev` 주소를 dotz 네트워크 설정의 `relayUrl`에 등록하면 직접 HTTPS 연결이 불가능할 때 자동으로 폴백돼요.

## 엔드포인트

- `GET /health` — 상태 확인
- `POST /mailbox/:uid/push` — 서명된 암호화 봉투 적재
- `GET /mailbox/:uid/pull` — 본인 Ed25519 서명 검증 후 보관 중인 봉투 조회
- `POST /mailbox/:uid/ack` — 수신 완료한 봉투 ID 삭제
