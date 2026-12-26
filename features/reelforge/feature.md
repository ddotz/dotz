---
name: 모션 영상 제작
what: 브리프 하나로 나레이션·자막·모션그래픽 영상(쇼츠·롱폼)을 결정론 HTML 파이프라인으로 만들어요
trigger: 항상(프롬프트)
stage: orchestrator
enabled: false
applies_to: orchestrator
setup: 모션 영상 제작(ReelForge) 켜기: `bun {repo}/features/reelforge/bin/onboard.ts` (exit 3 = 오너 단계 안내 후 재실행).
---
브리프나 대본으로 나레이션·자막·타이포·데이터 중심 모션그래픽 영상(9:16 쇼츠, 16:9 롱폼, 1:1 정방형)을 결정론 HTML 파이프라인(`gongnyang/reelforge`)으로 만들 때 `{repo}/features/reelforge/SKILL.md`를 읽고 `bun {repo}/features/reelforge/bin/reelforge.ts`로 진행해요.

- **역할 구분 (`flow-studio` vs `reelforge`)**: 실사·시네마틱 AI 영상 클립이나 객체 단위 이미지 편집은 `flow-studio`가 맡고, 타이포그래피·데이터 차트·나레이션 TTS·동기화 자막·씬별 편집이 핵심인 모션그래픽 영상은 `reelforge`가 맡아요. ReelForge 씬 안에서 생성 이미지가 필요하면 `reelforge.ts images`가 `flow-studio`를 호출해 공급해요.
- **오프라인 렌더 전용 브라우저 예외 범위**: `hyperframes`의 **로컬 오프라인 영상 렌더 및 스냅샷 용도에 한해** headless Chrome-for-Testing 실행을 예외 허용해요. 웹 탐색·로그인·스크래핑 및 `Google Chrome.app` 실행 금지 원칙은 그대로 유지하며, 모든 웹 브라우저 작업은 Aside 백그라운드로만 해요.
- **설치·격리 원칙**: 엔진과 의존성(`hyperframes`, Chromium, `edge-tts` venv)은 dotz 저장소에 넣지 않고 `<dataDir>/reelforge/`에 격리 설치해요. 처음 켜거나 재설치할 때는 `bun {repo}/features/reelforge/bin/onboard.ts`를 실행해요.
- **SNS 업로드 선택 연계**: 완성된 영상을 유튜브·인스타그램에 올릴 때는 `{repo}/features/youtube-instagram/feature.md` 절차에 따라 오너 승인 후 진행해요.
