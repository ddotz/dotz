import { capReplTimeout, replCatchFinallySource, sharedHelpersSource } from "./repl-helpers.ts";

function wrapRepl(body: string): string {
	return `await (async () => {\n${body.trim()}\n})();`;
}

export function buildLoginScript(opts: {
	emailSecretName?: string;
	passwordSecretName?: string;
	targetUrl?: string;
	timeoutMs?: number;
}): string {
	const timeoutMs = capReplTimeout(opts.timeoutMs, 45_000);
	const cfg = JSON.stringify({
		emailSecretName: opts.emailSecretName ?? "email",
		passwordSecretName: opts.passwordSecretName ?? "pw",
		targetUrl: opts.targetUrl ?? "https://flow.google.com/",
		timeoutMs,
	});

	return wrapRepl(`
const CFG = ${cfg};
${sharedHelpersSource()}

const detectLoginChallenge = async (p) => {
  const url = p.url();
  const gate = await detectFlowGate(p);
  if (gate.blocked && gate.reason === "captcha_required") {
    return { reason: "captcha_required", message: "CAPTCHA verification required" };
  }
  const info = await p.evaluate(() => {
    const txt = (document.body && document.body.innerText) || "";
    if (/captcha|로봇이 아닙니다|verify you are human|문자 입력|type the text/i.test(txt)) {
      return { reason: "captcha_required", message: "CAPTCHA challenge displayed" };
    }
    if (/wrong password|비밀번호가 잘못|couldn'?t find your google account|google 계정을 찾을 수 없|올바른 이메일|enter a valid email/i.test(txt)) {
      return { reason: "invalid_credentials", message: "Google rejected the email or password" };
    }
    if (/2단계|2-step|verify it'?s you|본인 확인|휴대전화|passkey|패스키|인증 코드|get a verification code|check your phone/i.test(txt)) {
      return { reason: "mfa_required", message: "2FA, phone prompt, or passkey verification required" };
    }
    return { reason: "", message: "" };
  }).catch(() => ({ reason: "", message: "" }));
  if (info.reason) return info;
  if (/\\/challenge\\/(?:dp|totp|ipp|selection|pk|sk|az|bc)/i.test(url)) {
    return { reason: "mfa_required", message: "Google multi-factor challenge at " + url };
  }
  return { reason: "", message: "" };
};

const isOnFlowSignedIn = async (p) => {
  const url = p.url();
  if (!/^https:\\/\\/(?:flow\\.google\\.com|labs\\.google)/i.test(url)) return false;
  if (/accounts\\.google\\.com|\\/ServiceLogin|\\/signin/i.test(url)) return false;
  const gate = await detectFlowGate(p);
  if (gate.blocked) return false;
  const hasSignInCta = await p.getByRole("button", { name: /^로그인$|^Sign in$|Continue with Google|Google로 계속/i }).first().isVisible().catch(() => false);
  const hasAppUi =
    (await p.getByRole("button", { name: /새 프로젝트|New project/i }).first().isVisible().catch(() => false)) ||
    (await p.getByRole("tab", { name: /프로젝트|Projects|빠른 흐름|Quick Flow/i }).first().isVisible().catch(() => false));
  return hasAppUi || !hasSignInCta;
};

let tab;
let keepTabOpen = false;
try {
  tab = await openTab(CFG.targetUrl);
  await sleep(2000);

  if (await isOnFlowSignedIn(tab)) {
    emitResult({ ok: true, alreadySignedIn: true, url: tab.url() });
    return;
  }

  if (!/accounts\\.google\\.com/i.test(tab.url())) {
    const signInBtn = tab.locator('a:has-text("Sign in"), a:has-text("로그인"), button:has-text("Sign in"), button:has-text("로그인"), button:has-text("Continue with Google"), button:has-text("Google로 계속")').first();
    if (await clickIfVisible(signInBtn, 4000)) {
      await tab.waitForURL(/accounts\\.google\\.com|flow\\.google\\.com/i, { timeout: 12000 }).catch(() => false);
      await sleep(1500);
    }
  }

  if (await isOnFlowSignedIn(tab)) {
    emitResult({ ok: true, alreadySignedIn: true, url: tab.url() });
    return;
  }

  let ch = await detectLoginChallenge(tab);
  if (ch.reason) {
    if (ch.reason === "captcha_required" || ch.reason === "mfa_required") keepTabOpen = true;
    emitResult({ ok: false, reason: ch.reason, message: ch.message, url: tab.url() });
    return;
  }

  const emailInput = tab.locator('input[type="email"], input[name="identifier"]').first();
  if (await emailInput.isVisible().catch(() => false)) {
    await emailInput.click();
    await emailInput.fill(secret(CFG.emailSecretName));
    await sleep(300);
    const nextEmail = tab.locator('#identifierNext button, button:has-text("다음"), button:has-text("Next")').first();
    await nextEmail.click();
    await sleep(2500);
  }

  ch = await detectLoginChallenge(tab);
  if (ch.reason) {
    if (ch.reason === "captcha_required" || ch.reason === "mfa_required") keepTabOpen = true;
    emitResult({ ok: false, reason: ch.reason, message: ch.message, url: tab.url() });
    return;
  }

  const pwInput = tab.locator('input[type="password"], input[name="Passwd"]').first();
  await pwInput.waitFor({ state: "visible", timeout: 10000 }).catch(() => false);
  ch = await detectLoginChallenge(tab);
  if (ch.reason) {
    if (ch.reason === "captcha_required" || ch.reason === "mfa_required") keepTabOpen = true;
    emitResult({ ok: false, reason: ch.reason, message: ch.message, url: tab.url() });
    return;
  }

  if (await pwInput.isVisible().catch(() => false)) {
    await pwInput.click();
    await pwInput.fill(secret(CFG.passwordSecretName));
    await sleep(300);
    const nextPw = tab.locator('#passwordNext button, button:has-text("다음"), button:has-text("Next")').first();
    await nextPw.click();
  }

  const deadline = Math.min(Date.now() + 20000, Date.now() + CFG.timeoutMs);
  while (Date.now() < deadline) {
    await sleep(1500);
    ch = await detectLoginChallenge(tab);
    if (ch.reason) {
      if (ch.reason === "captcha_required" || ch.reason === "mfa_required") keepTabOpen = true;
      emitResult({ ok: false, reason: ch.reason, message: ch.message, url: tab.url() });
      return;
    }
    if (await isOnFlowSignedIn(tab)) {
      emitResult({ ok: true, signedIn: true, url: tab.url() });
      return;
    }
  }

  keepTabOpen = true;
  emitResult({ ok: false, reason: "mfa_required", message: "Sign-in did not complete within timeout; check Aside browser for additional verification", url: tab.url() });
${replCatchFinallySource("keepTabOpen")}
`);
}
