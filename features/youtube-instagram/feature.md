---
name: 유튜브·인스타 채널 관리
what: 유튜브와 인스타 영상 올리기, 예약 게시, 댓글 답글, 채널 통계를 오너 승인을 받고 처리해요
trigger: 변화 감지
stage: watch
applies_to: orchestrator
setup: when asked to connect YouTube/Instagram (유튜브/인스타 연결), create a work channel (`dotz_channel create`), run `bun {repo}/features/youtube-instagram/bin/onboard.ts run --target ch:<id>` (`--youtube`/`--instagram`), and follow `{repo}/features/youtube-instagram/playbook.md`. Exit 3 = relay owner step once & rerun.
---
유튜브·인스타 연결·설정 요청이나 `sns-` 감시가 깨우면 옆 `playbook.md`를 읽고 따라요(설정 전엔 감시 없음이 정상). 오너 확인(1번) 전에는 올리기·답글·가져오기·공개 변경을 실행하지 않아요(`sns.ts approve <id>`).
