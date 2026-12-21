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
	// Never restart the gateway from a shell via launchctl / pkill / dotz restart --force (POST /api/gateway/restart and plain `dotz restart` stay allowed).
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
];
