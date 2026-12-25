// The one list of rules that code already enforces. A contract line that still spells one of them out costs every re-read
// for nothing: the guard refuses the case whether or not the line is there. hub/prompt-health.ts scans the contract lines
// against this list and proposes removing them. Each entry names the guard (repo path[:line]) that holds the rule.
//
// Add an entry only when a guard exists and a test covers it; drop it when the guard goes. hub/prompt-health.test.ts checks
// that every guard file still exists. `match` runs over one contract line, so keep it narrow: a line that also carries other
// rules must not match just because it mentions the topic.

export type EnforcedRule = { id: string; desc: string; match: RegExp; guard: string };

export const ENFORCED_RULES: EnforcedRule[] = [
	// "Do not stop because a usage limit is low": a brief or follow-up with such a stop line is refused unless it quotes the owner.
	{ id: "limit-stop", desc: "blocks briefs or follow-ups that tell agents to stop because a usage/quota limit is low", match: /(한도|사용량|할당량|quota|usage|limit)[^\n]{0,60}(멈추|중단|그만|\bstop|\bpause|\bhalt)|(멈추|중단|\bstop|\bpause|\bhalt)[^\n]{0,60}(한도|사용량|할당량|quota|usage limit|rate limit)/i, guard: "extension/guard-limit.ts:6" },
	// Expensive models and max effort only when the owner asked.
	{ id: "expensive-model", desc: "blocks Fable or max/xhigh effort unless the owner explicitly asked", match: /^(?![^\n]*(?:묻지\s*않고|without\s+asking|except\b|제외하고|빼고))[^\n]*(fable|xhigh|\bmax\b[^\n]{0,15}effort)[^\n]{0,80}(only|ask|요청|때만|물어)/i, guard: "extension/guard.ts:16" },
	{ id: "gateway-restart", desc: "blocks launchctl kickstart/stop/kill, pkill, and dotz restart --force on the gateway; POST /api/gateway/restart and plain dotz restart stay allowed", match: /launchctl\s+(kickstart|stop|kill|bootout|unload|remove)/i, guard: "hub/systemdeny.ts:12" },
	// A brief without a done-condition is refused.
	{ id: "brief-done-when", desc: "blocks worker briefs missing a Done when condition", match: /(brief|브리프)[^\n]{0,80}(without|has no|missing|없|빠)[^\n]{0,40}(done when|done-condition|완료 조건)|(must|always|반드시|꼭)[^\n]{0,30}(done when|완료 조건)/i, guard: "extension/guard-brief.ts:10" },
	// A session needs a reason and an expected duration of at least LANE_MIN_HOURS.
	{ id: "session-min-hours", desc: "blocks launching a lane shorter than 1 hour unless the owner asked", match: /(session|lane|세션|레인)[^\n]{0,60}(under|less than|shorter than|미만|안 되는)[^\n]{0,20}(1|one|한)[ -]?(hour|h\b|시간)/i, guard: "hub/lanegates.ts:15" },
	// The recommendation mark on an option line is stripped before anything shows or keys on it.
	{ id: "recommend-mark", desc: "strips recommendation marks or badges from option lines automatically", match: /(추천|recommend\w*)[^\n]{0,30}(표시|mark|badge)[^\n]{0,30}(금지|never|don't|do not|말|않)|(never|don't|do not|금지|말)[^\n]{0,30}(추천|recommend\w*)[^\n]{0,20}(표시|mark|badge)/i, guard: "hub/choices.ts:67" },
	// Telemetry of the agent runtime is switched off at start.
	{ id: "telemetry-off", desc: "turns agent runtime telemetry off at startup", match: /(telemetry|텔레메트리)[^\n]{0,40}(off|disable|끄|꺼)|(turn off|disable|끄)[^\n]{0,20}(telemetry|텔레메트리)/i, guard: "hub/update.ts:180" },
	// Per-project write guards (`forbid_write` / `allow_write`) are enforced before tool execution across all runtimes.
	{ id: "project-forbid-write", desc: "enforces per-project forbid_write and allow_write path guards before tool execution", match: /(forbid_write|allow_write)[^\n]{0,60}(금지|차단|쓰지|않|never|block|forbid|deny)|(금지|차단|쓰기\s*금지|읽기\s*전용\s*대상|never\s+write|block|forbid|deny)[^\n]{0,40}(forbid_write|allow_write)/i, guard: "hub/project-write-guard.ts:210" },
	{ id: "keepalive-no-tools", desc: "blocks all tool calls during [keepalive] turns until agent_end", match: /\[keepalive\][^\n]{0,60}(no\s+tools|도구[^\n]{0,20}없이|도구[^\n]{0,20}금지|never\s+call\s+tools)/i, guard: "extension/index.ts:78" },
	{ id: "settings-conv-block", desc: "blocks direct file edits and mutating shell commands in settings:* conversations", match: /settings:<app>[^\n]{0,120}(never\s+edit|직접\s*고치지|직접\s*수정[^\n]{0,20}금지)|dotz-settings[^\n]{0,80}(never\s+edit|직접\s*고치지)/i, guard: "extension/guard-dotz.ts:180" },
	{ id: "peer-handoff-no-bounce", desc: "blocks dotz_peer handoff bounce-back during incoming [peer handoff from ...] turns", match: /\[peer\s+handoff[^\]]*\][^\n]{0,80}(never\s+hand\s+it\s+back|다시\s*넘기지)/i, guard: "extension/index.ts:78" },
	{ id: "chrome-app-deny", desc: "blocks launching Google Chrome.app while allowing headless Chromium", match: /(?:never|don't|do\s+not|금지|안\s*해요)[^\n]{0,50}Chrome\.app|Chrome\.app[^\n]{0,50}(?:never|금지|실행[^\n]{0,15}안|차단)/i, guard: "hub/systemdeny.ts:14" },
	{ id: "secret-scan", desc: "blocks secrets and tokens in sends, lane briefs, and worker briefs and masks them before external delivery", match: /(?:secrets|비밀값)[^\n]{0,80}(?:never\s+in\s+a\s+prompt|메시지에\s*쓰지\s*않|never\s+paste[^\n]{0,30}secret)/i, guard: "hub/secret-scan.ts:158" },
	{ id: "net-session-isolation", desc: "restricts DOTZ_NET_SESSION=1 A2A sessions to scoped dotz_network and read-only dotz_space actions", match: /DOTZ_NET_SESSION[^\n]{0,80}(?:block|deny|only|차단|허용)|A2A[^\n]{0,60}(?:isolation|격리)[^\n]{0,40}(?:tool|도구)/i, guard: "hub/net-guard.ts:1" },
	{ id: "lane-gh-merge", desc: "blocks direct gh pr merge inside lanes so merges go through dotz_merge", match: /(?:never|don't|do\s+not|금지|차단)[^\n]{0,30}gh\s+pr\s+merge|gh\s+pr\s+merge[^\n]{0,60}(?:block|refuse|never|금지|차단|dotz_merge)/i, guard: "extension/guard-dotz.ts:31" },
];
