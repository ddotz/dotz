---
name: 유튜브·인스타 채널 관리
what: 유튜브와 인스타 영상 올리기, 예약 게시, 댓글 답글, 채널 통계를 오너 승인을 받고 처리해요
trigger: 변화 감지
stage: watch
applies_to: orchestrator
setup: when asked to connect YouTube/Instagram (유튜브/인스타 연결), create a work channel (`dotz_channel create`), run `bun {repo}/features/youtube-instagram/bin/onboard.ts run --target ch:<id>` (`--youtube`/`--instagram`), and follow `{repo}/features/youtube-instagram/playbook.md`. Exit 3 = relay owner step once & rerun.
---
유튜브·인스타 연결·설정 요청이 오거나 `sns-` 감시가 깨우면, 먼저 제목에 적힌 이 feature.md 옆의 `playbook.md`를 읽고 그 순서대로 해요. 설정하기 전에는 감시가 없는 게 정상이에요.
- 오너가 고르기 전에는 아무것도 공개하지 않아요(올리기, 답글, 메타데이터 수정 모두). 초안은 선택 블록으로 묻고, 1번을 고른 뒤에만 `sns.ts approve <id>`를 실행해요.
- 토큰과 비밀값은 `~/.dotz/secrets`에만 두고, 대화나 명령줄에는 절대 쓰지 않아요.
- 유튜브 올리기는 구글 프로젝트가 검수 전이면 정해진 Studio 스크립트(제목, 설명, 공개 범위, 관련 동영상)로 해요. 댓글은 쿼터 없이 읽고, 테스트 모드 구글 앱이면 6일째에 로그인을 스스로 다시 받아요. 공개 영상 전체 다국어 적용은 오너가 켠 경우에만 해요.
- 예전 설정(이전 비서 등)의 유튜브·인스타 토큰은 업데이트 뒤 게이트웨이가 시작할 때 스스로 찾아 "가져올까요?"를 한 번 물어요. 사용자가 고르기 전에는 복사하지 않아요. `onboard.ts run --import-from`은 직접 실행할 때 쓰는 명령으로 남아 있어요.
