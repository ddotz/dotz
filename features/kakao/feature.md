---
name: 카톡 연동
what: 새 카톡이 오면 사용자 말투로 답장 초안을 만들고, 사용자가 승인한 것만 카카오톡 앱 화면 자동화로 보내요.
trigger: 변화 감지
stage: watch
enabled: false
applies_to: orchestrator
setup: when asked to connect KakaoTalk (카톡 연결/켜기), run `bun {repo}/hub/kakao/cli.ts setup --to <the asking target>` once and reply in one line that it started. It detaches, handles deps/permissions/login/read/watch/card, updates one progress message, asks owner-only steps directly, and resumes on rerun.
deny:
  - (^|[\s;&|(])kmsg\s+(send|send-image|auth|mcp-server)\b | KakaoTalk replies go out only from a draft card, sent by the gateway when the owner picks 보내기
  - (^|[\s;&|(])kakaocli\s+(send|login|harvest)\b | KakaoTalk sends and logins go only through hub/kakao/cli.ts
  - (>|\btee\b|\bcp\b|\bmv\b|\bsed\s+-i).*\binbox\.jsonl | inbox.jsonl is the gateway's record of the owner's messages (it holds the send approvals); only the gateway writes it
  - (^|[\s;&|(])security\s+find-generic-password\b.*dotz\.kakao | the KakaoTalk credentials stay in the Keychain; hub/kakao reads them itself
---
Only the rooms the owner chose (모니터링 > 앱 > 카카오톡, config `watch_chats`) are watched, and a chosen room whose 자동 초안 is on (config `auto_draft_chats`) is drafted by the gateway itself: the watch asks it (`POST /api/kakao/chat/<id>/draft` with `{ "auto": true }`) and the card appears in 답장 대기, so you are not woken for it. With none on the watch is silent and reads nothing. For every other chosen room the owner makes drafts from the web button (the web gateway does that model call itself; you are not involved). A room that is not chosen never wakes you, and `read` / `draft` / `send` refuse it. Messages older than 30 minutes never wake you. Only an older gateway without that route wakes you with lines `kakao chat=<id> new=<n> from=<logId> to=<logId> at=<time>` (ids only). For each such room:
1. Read the context on demand: `bun {repo}/hub/kakao/cli.ts read --chat <id> --limit 20` (recent messages, the owner's own replies marked as 나).
2. Get the reply text in this room's own tone with the `draft` verb (`features/reply-drafts/feature.md`; the exit codes and the choice block of exit 4 are in `features/reply-drafts/playbook.md`), the recent messages from step 1 on stdin. Every room has its own tone profile (`custom/reply-drafts/tone/kakao/<id>.md`); while it is empty the command first learns it from the user's own messages in that room.
3. `bun {repo}/hub/kakao/cli.ts draft --chat <id>` with that reply on stdin. It prints the approval block; post it unchanged as an `[ask]` (it is the shared draft-approval block, `hub/draft-approval.ts`; on the web it opens the bottom sheet with the draft).
4. The owner's 보내기 on the card sends it through the gateway's one queue (lease, newer-message check, undo window, retries); never run a send command yourself (`cli.ts send` is refused in agent sessions). 고치기 and a change typed in chat are run by the gateway, which records the change once; from a turn, ask for a change only with one line `[revise <code>] <what to change>`. 보내지 않기 = nothing to do; 답장 안 함 = nothing to do either (on a draft the gateway knows it already dropped it and closed the room as 답장 안 함).
Room list (the owner asks for their chats): `bun {repo}/hub/kakao/cli.ts rooms --limit 30` prints a 목록 block with the room names set in KakaoTalk; post it unchanged. `--plain` gives chat ids for read / draft, `--all` adds channels (open chat rooms are listed like the others unless the owner turned 오픈채팅방 보기 off).
Files to the owner's own 나와의 채팅 ("카톡 나에게 보내기"): `bun {repo}/hub/kakao/cli.ts send-file --self --file <path> [--file <path>...]` (up to 10 files, 300MB each). It needs no draft approval because it can only reach the one self-chat room of the database (type 5), and it refuses on any doubt about the window (another chat window open, a room of the same name). KakaoTalk stays in the background: when its send dialog does not open there, the command fails and says why. The clipboard is put back (the output says so when it could not be), and each file is confirmed from the database before the next. Files to anyone else are never sent.
Login drops: `bun {repo}/hub/kakao/cli.ts login` once; a device confirmation is asked from the owner by the CLI itself. Turning it off: `bun {repo}/hub/kakao/cli.ts off`.
Never send through any Kakao API, HTTP endpoint or protocol: the app's UI automation is the only way out. (Reading is separate: the web chat view shows photos and videos by the gateway's own read-only GET of the media URLs already stored in the KakaoTalk database, `hub/kakao/media.ts`; you never do that.)
