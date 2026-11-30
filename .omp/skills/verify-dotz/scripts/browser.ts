import type { Run } from "./lib.ts";

const prelude = (run: Pick<Run, "port" | "loginCookie">): string => `
const ORIGIN = ${JSON.stringify(`http://localhost:${run.port}`)};
const COOKIE = ${JSON.stringify(run.loginCookie)};
const art = (name, data) => console.log('@@ART ' + name + ' ' + Buffer.from(data).toString('base64'));
const shot = async (p, name) => art(name, await p.screenshot());
const failNow = why => { console.log('@@FAIL ' + why); throw new Error(why); };
const textOf = p => p.evaluate(() => document.body.innerText);
const until = async (p, want, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if ((await textOf(p)).includes(want)) return; await sleep(250); }
  art('failed.aria.txt', (await snapshot(p)).tree);
  await shot(p, 'failed.png');
  failNow('timed out waiting for text: ' + want + ' (failed.aria.txt, failed.png)');
};
const heights = { 390: 844, 1280: 900 };
const login = async () => {
  const t = await openTab(ORIGIN + '/');
  await t.evaluate(c => { document.cookie = 'dotz_local=' + c + '; path=/; SameSite=Strict'; }, COOKIE);
  if (!(await t.evaluate(c => document.cookie.includes(c), COOKIE))) failNow('dotz_local cookie not set on localhost (an HttpOnly dotz_local cookie for localhost already exists in this browser profile)');
  const status = await t.evaluate(async () => (await fetch('/api/state')).status);
  if (status !== 200) failNow('owner login refused: /api/state answered ' + status);
  await closeTab(t);
};
const logout = async () => {
  const t = await openTab(ORIGIN + '/api/health');
  await t.evaluate(async () => {
    document.cookie = 'dotz_local=; Max-Age=0; path=/';
    await Promise.all((await navigator.serviceWorker.getRegistrations()).map(r => r.unregister()));
    await Promise.all((await caches.keys()).map(k => caches.delete(k)));
  });
  await closeTab(t);
};
const cold = async (hash, width, name, want) => {
  const t = await openTab('about:blank');
  await t.setViewportSize({ width, height: heights[width] });
  await t.goto(ORIGIN + '/' + hash);
  await until(t, want, 15000);
  await sleep(600);
  const s = await snapshot(t);
  art(name + '-' + width + '.aria.txt', s.tree);
  await shot(t, name + '-' + width + '.png');
  await closeTab(t);
};
`;

export const logoutScript = (run: Pick<Run, "port" | "loginCookie">): string => `${prelude(run)}
await logout();
`;

export const autoReplyScript =(run: Pick<Run, "port" | "loginCookie">): string => `${prelude(run)}
await login();
try {
  const p = await openTab('about:blank');
  await p.setViewportSize({ width: 390, height: heights[390] });
  await p.goto(ORIGIN + '/');
  await until(p, '답장 초안 확인', 15000);
  const s0 = await snapshot(p);
  art('home-before.aria.txt', s0.tree);
  await shot(p, 'home-before-390.png');
  await p.getByRole('button', { name: /답장 초안 확인/ }).click();
  await until(p, '보내지 않기', 10000);
  const s1 = await snapshot(p);
  art('replies-before.aria.txt', s1.tree);
  await shot(p, 'replies-before-390.png');
  await p.getByRole('button', { name: '보내기', exact: true }).click();
  await until(p, '되돌리기', 5000);
  const s2 = await snapshot(p);
  art('undo-window.aria.diff', s2.diff);
  await shot(p, 'undo-window-390.png');
  await until(p, '보냈어요', 45000);
  await sleep(600);
  const s3 = await snapshot(p);
  art('replies-after.aria.diff', s3.diff);
  await shot(p, 'replies-after-390.png');
  await closeTab(p);
} finally {
  await logout();
}
console.log('auto-reply browser step done');
`;

export const autoReplyColdScript = (run: Pick<Run, "port" | "loginCookie">, target: string): string => `${prelude(run)}
await login();
try {
  for (const w of [390, 1280]) {
    await cold('', w, 'cold-home', 'verify');
    await cold(${JSON.stringify(`#chat/${target}`)}, w, 'cold-mail-sent', '보낸 답장');
    await cold('#monitoring/replies', w, 'cold-replies', 'sender@example.invalid');
  }
} finally {
  await logout();
}
console.log('auto-reply cold step done');
`;

export const appShellScript = (run: Pick<Run, "port" | "loginCookie">): string => `${prelude(run)}
await login();
try {
  for (const w of [390, 1280]) await cold('', w, 'cold-home', 'verify');
  const p = await openTab('about:blank');
  await p.setViewportSize({ width: 390, height: heights[390] });
  await p.goto(ORIGIN + '/');
  await until(p, 'verify', 15000);
  const seen = [];
  const routes = [['채팅', '#chat/main', 'verify'], ['앱', '#monitoring', '앱'], ['설정', '#settings', '설정'], ['홈', '#home', '홈']];
  for (const [tab, hash, title] of routes) {
    await p.getByRole('navigation', { name: '메뉴' }).getByRole('button', { name: new RegExp('^' + tab) }).click();
    await sleep(800);
    const at = await p.evaluate(() => [location.hash, document.querySelector('h1')?.textContent?.trim() ?? '']);
    seen.push(tab + ' -> ' + at.join(' | '));
    if (at[0] !== hash || !at[1].startsWith(title)) failNow('tab ' + tab + ' opened ' + JSON.stringify(at) + ', expected ' + JSON.stringify([hash, title]));
  }
  art('nav.log', seen.join('\\n') + '\\n');
  await shot(p, 'nav-home-390.png');
  await closeTab(p);
} finally {
  await logout();
}
console.log('app-shell browser step done');
`;

const openMailAppSheet = `
const openSheet = async p => {
  await p.goto(ORIGIN + '/#monitoring');
  await until(p, '유튜브', 15000);
  await p.getByRole('button', { name: /^유튜브/ }).click();
  await until(p, '지켜볼 글 고르기', 10000);
  await p.getByRole('button', { name: '지켜볼 글 고르기' }).click();
  await until(p, '메일 앱', 10000);
};
const mailAppButton = p => p.evaluate(() => { const b = document.querySelector('#cm-pick [data-setting="mail-app"] button.sel'); return b ? { disabled: b.disabled, label: b.getAttribute('aria-label') } : null; });
`;

export const mailAppNoneScript = (run: Pick<Run, "port" | "loginCookie">): string => `${prelude(run)}${openMailAppSheet}
await login();
try {
  const p = await openTab('about:blank');
  await p.setViewportSize({ width: 390, height: heights[390] });
  await openSheet(p);
  const b = await mailAppButton(p);
  if (!b || !b.disabled) failNow('the 메일 앱 choice is not disabled while no mail app is connected: ' + JSON.stringify(b));
  const text = await textOf(p);
  if (!text.includes('연결된 메일 앱이 없어요')) failNow('the hint 연결된 메일 앱이 없어요 is not shown');
  art('sheet-none.aria.txt', (await snapshot(p)).tree);
  await shot(p, 'sheet-none-390.png');
  await closeTab(p);
} finally {
  await logout();
}
console.log('mail-app none step done');
`;

export const mailAppPickScript = (run: Pick<Run, "port" | "loginCookie">): string => `${prelude(run)}${openMailAppSheet}
await login();
try {
  const p = await openTab('about:blank');
  await p.setViewportSize({ width: 390, height: heights[390] });
  await openSheet(p);
  const b = await mailAppButton(p);
  if (!b || b.disabled) failNow('the 메일 앱 choice is disabled although a mail app is connected: ' + JSON.stringify(b));
  const s0 = await snapshot(p);
  art('sheet-before.aria.txt', s0.tree);
  await shot(p, 'sheet-before-390.png');
  await p.getByRole('button', { name: /^메일 앱:/ }).click();
  await until(p, '회사 메일', 5000);
  const s1 = await snapshot(p);
  art('menu-open.aria.diff', s1.diff);
  await shot(p, 'menu-open-390.png');
  await p.getByRole('option', { name: '회사 메일' }).click();
  for (let i = 0; i < 20; i++) { const x = await mailAppButton(p); if (x && x.label === '메일 앱: 회사 메일') break; await sleep(250); }
  const picked = await mailAppButton(p);
  if (!picked || picked.label !== '메일 앱: 회사 메일') failNow('after the pick the choice is ' + JSON.stringify(picked));
  await sleep(800);
  const s2 = await snapshot(p);
  art('sheet-after.aria.diff', s2.diff);
  await shot(p, 'sheet-after-390.png');
  await closeTab(p);
} finally {
  await logout();
}
console.log('mail-app pick step done');
`;

export const mailAppColdScript = (run: Pick<Run, "port" | "loginCookie">): string => `${prelude(run)}${openMailAppSheet}
await login();
try {
  for (const w of [390, 1280]) {
    const p = await openTab('about:blank');
    await p.setViewportSize({ width: w, height: heights[w] });
    await openSheet(p);
    const b = await mailAppButton(p);
    if (!b || b.disabled || b.label !== '메일 앱: 회사 메일') failNow('cold at ' + w + ': the choice is ' + JSON.stringify(b) + ', expected 메일 앱: 회사 메일');
    art('cold-sheet-' + w + '.aria.txt', (await snapshot(p)).tree);
    await shot(p, 'cold-sheet-' + w + '.png');
    await closeTab(p);
  }
} finally {
  await logout();
}
console.log('mail-app cold step done');
`;

const modelsPrelude = `
const KEYS = 'API 키 단계로 넘어가기';
const checked = p => p.evaluate(() => { const s = document.querySelector('[data-keys] [role="switch"]'); return s ? s.getAttribute('aria-checked') : null; });
const toKeys = p => p.evaluate(() => document.querySelector('[data-keys]').scrollIntoView({ block: 'center' }));
const openModels = async width => {
  const p = await openTab('about:blank');
  await p.setViewportSize({ width, height: heights[width] });
  await p.goto(ORIGIN + '/#models');
  await until(p, KEYS, 15000);
  await sleep(600);
  return p;
};
const tapSwitch = async p => {
  const s = p.getByRole('switch', { name: KEYS }).first();
  await s.scrollIntoViewIfNeeded();
  const b = await s.boundingBox();
  await p.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
};
`;

export const fallbackKeysOnScript = (run: Pick<Run, "port" | "loginCookie">): string => `${prelude(run)}${modelsPrelude}
await login();
try {
  const p = await openModels(390);
  if ((await checked(p)) !== 'false') failNow('the switch is not off before the drive');
  await toKeys(p);
  art('keys-before.aria.txt', (await snapshot(p)).tree);
  await shot(p, 'keys-before-390.png');
  await tapSwitch(p);
  await until(p, 'API 키 사용을 켤까요?', 5000);
  art('keys-confirm.aria.diff', (await snapshot(p)).diff);
  await shot(p, 'keys-confirm-390.png');
  await p.getByRole('button', { name: '취소', exact: true }).click();
  await sleep(800);
  if ((await checked(p)) !== 'false') failNow('취소 left the switch on');
  console.log('cancel: the switch stays off');
  await tapSwitch(p);
  await until(p, 'API 키 사용을 켤까요?', 5000);
  await p.getByRole('button', { name: '켜기', exact: true }).click();
  await until(p, 'API 키 사용을 켰어요', 5000);
  await sleep(400);
  if ((await checked(p)) !== 'true') failNow('켜기 did not turn the switch on');
  await toKeys(p);
  art('keys-on.aria.diff', (await snapshot(p)).diff);
  await shot(p, 'keys-on-390.png');
  await closeTab(p);
} finally {
  await logout();
}
console.log('fallback-keys on step done');
`;

export const fallbackKeysOffScript = (run: Pick<Run, "port" | "loginCookie">): string => `${prelude(run)}${modelsPrelude}
await login();
try {
  const p = await openModels(390);
  if ((await checked(p)) !== 'true') failNow('the switch is not on before turning it off');
  await tapSwitch(p);
  await until(p, 'API 키 사용을 껐어요', 5000);
  if (await p.evaluate(() => [...document.querySelectorAll('.dtitle')].some(n => n.textContent === 'API 키 사용을 켤까요?' && n.offsetParent))) failNow('turning off asked a question');
  await sleep(400);
  if ((await checked(p)) !== 'false') failNow('one tap did not turn the switch off');
  await toKeys(p);
  art('keys-off.aria.diff', (await snapshot(p)).diff);
  await shot(p, 'keys-off-390.png');
  await p.getByRole('button', { name: /^메인 어시스턴트/ }).first().click();
  await until(p, 'API 키 사용 안 함(설정)', 5000);
  await p.getByRole('button', { name: 'API 키 사용 안 함(설정)' }).click();
  await until(p, '이 스위치가 꺼져 있으면', 5000);
  art('tag-dialog.aria.diff', (await snapshot(p)).diff);
  await shot(p, 'tag-dialog-390.png');
  await p.keyboard.press('Escape');
  await sleep(600);
  await closeTab(p);
} finally {
  await logout();
}
console.log('fallback-keys off and tag step done');
`;

export const fallbackUndoScript = (run: Pick<Run, "port" | "loginCookie">): string => `${prelude(run)}${modelsPrelude}
await login();
try {
  const p = await openModels(390);
  await p.getByRole('button', { name: /^메인 어시스턴트/ }).first().click();
  await until(p, 'API 키 사용 안 함(설정)', 5000);
  const steps = () => p.evaluate(() => document.querySelectorAll('[data-target="orchestrator"] .fb-item[data-i]').length);
  const before = await steps();
  await p.evaluate(() => document.querySelector('[data-target="orchestrator"] .fb-item[data-i="0"]').scrollIntoView({ block: 'center' }));
  art('chain-before.aria.txt', (await snapshot(p)).tree);
  await shot(p, 'chain-before-390.png');
  await p.locator('[data-target="orchestrator"] .fb-item[data-i="0"] .fb-body').click();
  await until(p, '삭제', 5000);
  await p.getByRole('button', { name: '삭제', exact: true }).click();
  await until(p, '되돌리기', 5000);
  if (await p.evaluate(() => !!document.querySelector('dialog[open]'))) failNow('삭제 opened a dialog');
  const removed = await steps();
  if (removed !== before - 1) failNow('삭제 left ' + removed + ' steps of ' + before);
  art('delete-toast.aria.diff', (await snapshot(p)).diff);
  await shot(p, 'delete-toast-390.png');
  await p.getByRole('button', { name: '되돌리기', exact: true }).click();
  const end = Date.now() + 5000;
  while (Date.now() < end && (await steps()) !== before) await sleep(200);
  if ((await steps()) !== before) failNow('되돌리기 did not bring the step back');
  await sleep(400);
  art('undo-after.aria.diff', (await snapshot(p)).diff);
  await shot(p, 'undo-after-390.png');
  console.log('delete: ' + before + ' -> ' + removed + ' steps; undo: back to ' + (await steps()));
  await closeTab(p);
  for (const w of [390, 1280]) await cold('#models', w, 'cold-models', KEYS);
} finally {
  await logout();
}
console.log('fallback-keys undo step done');
`;

export const seenResultsScript = (run: Pick<Run, "port" | "loginCookie">, lane: string, at: string, last: string): string => `${prelude(run)}
const AT = ${JSON.stringify(at)}, KEY = ${JSON.stringify(`lane:${lane}`)};
const readState = async p => (await p.evaluate(async k => ((await (await fetch('/api/notices?limit=300')).json()).items.find(n => n.key === k) || {}).read, KEY));
const rowBox = p => p.evaluate(at => {
  const m = [...document.querySelectorAll('#tl [data-ts]')].find(x => x.dataset.ts === at), t = document.querySelector('#timeline');
  if (!m) return null;
  const r = m.getBoundingClientRect(), a = t.getBoundingClientRect();
  return { top: Math.round(r.top - a.top), bottom: Math.round(r.bottom - a.top), view: Math.round(a.height), shown: r.bottom > a.top && r.top < a.bottom };
}, AT);
await login();
try {
  const p = await openTab('about:blank');
  await p.setViewportSize({ width: 390, height: heights[390] });
  await p.goto(ORIGIN + '/#chat/' + KEY);
  await sleep(2500);
  const s0 = await snapshot(p);
  art('lane-open.aria.txt', s0.tree);
  await shot(p, 'lane-open-390.png');
  const laneRead = await readState(p);
  console.log('lane opened (' + KEY + '): notice read = ' + laneRead + ', the result row in this conversation = ' + JSON.stringify(await rowBox(p)));
  if (laneRead !== false) failNow('the result notice is not unread after opening its lane: ' + laneRead);
  await p.goto(ORIGIN + '/#chat/worklog');
  await until(p, ${JSON.stringify(last)}, 15000);
  await sleep(2500);
  const away = await rowBox(p);
  const awayRead = await readState(p);
  const s1 = await snapshot(p);
  art('worklog-away.aria.txt', s1.tree);
  await shot(p, 'worklog-away-390.png');
  console.log('작업내역 opened at the bottom: result row ' + JSON.stringify(away) + ', notice read = ' + awayRead);
  if (!away || away.shown) failNow('the result row is not scrolled away on opening 작업내역: ' + JSON.stringify(away));
  if (awayRead !== false) failNow('the result notice is not unread with its row off screen: ' + awayRead);
  await p.mouse.move(195, 420);
  let box = away;
  for (let i = 0; i < 40 && !(box && box.shown && box.top >= 0 && box.bottom <= box.view); i++) { await p.mouse.wheel(0, -250); await sleep(200); box = await rowBox(p); }
  console.log('after wheel scrolling: result row ' + JSON.stringify(box));
  if (!box || !box.shown) failNow('the result row never came into view by scrolling');
  let seenRead = await readState(p);
  for (let i = 0; i < 20 && seenRead !== true; i++) { await sleep(250); seenRead = await readState(p); }
  console.log('result row on screen: notice read = ' + seenRead);
  if (seenRead !== true) failNow('the result notice is still unread with its row on screen');
  const s2 = await snapshot(p);
  art('worklog-seen.aria.diff', s2.diff);
  await shot(p, 'worklog-seen-390.png');
  await closeTab(p);
  for (const w of [390, 1280]) await cold('#chat/worklog', w, 'cold-worklog', ${JSON.stringify(last)});
} finally {
  await logout();
}
console.log('seen-results browser step done');
`;

const fourTabPrelude = `
const lit = p => p.evaluate(() => { const b = document.querySelector('#nav .ni.on'); return b ? b.getAttribute('aria-label') : ''; });
const appRows = p => p.evaluate(() => [...document.querySelectorAll('#mon-side [data-k]')].map(n => n.dataset.k).filter(k => /^[ix]:/.test(k)));
const settle = async (p, want, ms) => {
  const end = Date.now() + ms;
  let at = '';
  while (Date.now() < end) { at = await p.evaluate(() => location.hash); if (want(at)) return at; await sleep(250); }
  await shot(p, 'failed.png');
  failNow('the address settled on ' + at + ' (failed.png)');
};
`;

export const fourTabAddressScript = (run: Pick<Run, "port" | "loginCookie">, app: string): string => `${prelude(run)}${fourTabPrelude}
await login();
try {
  const APP = ${JSON.stringify(app)};
  const cases = [
    ['#projects', h => h.startsWith('#chat'), '채팅'],
    ['#project/builtin:custom', h => h === '#custom', '설정'],
    ['#monitoring/replies', h => h === '#monitoring/replies', '앱'],
    ['#apps', h => h === '#monitoring', '앱'],
    ['#apps/' + APP, h => h === '#monitoring/x%3A' + APP, '앱'],
    ['#apps/no-such-app', h => h === '#monitoring/x%3Ano-such-app', '앱'],
  ];
  const seen = [];
  for (const w of [390, 1280]) {
    for (const [from, want, tab] of cases) {
      const p = await openTab('about:blank');
      await p.setViewportSize({ width: w, height: heights[w] });
      await p.goto(ORIGIN + '/' + from);
      const end = Date.now() + 15000;
      while (Date.now() < end && !(await lit(p))) await sleep(250);
      const at = await settle(p, want, 8000);
      await sleep(700);
      const tabNow = await lit(p);
      const pane = await p.evaluate(() => { const a = document.querySelector('#mon-app'); return a ? a.offsetWidth : 0; });
      seen.push(w + ' ' + from + ' -> ' + at + ' | ' + tabNow + (from.startsWith('#apps') ? ' | web app pane ' + pane + 'px' : ''));
      if (!tabNow.startsWith(tab)) failNow(from + ' at ' + w + ' lit ' + JSON.stringify(tabNow) + ', expected ' + tab);
      if (from === '#apps/no-such-app' && pane) failNow('an address naming no installed app opened a pane ' + pane + 'px wide');
      await shot(p, 'addr-' + from.replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '') + '-' + w + '.png');
      await closeTab(p);
    }
  }
  art('addresses.log', seen.join('\\n') + '\\n');
} finally {
  await logout();
}
console.log('four-tab address step done');
`;

export const fourTabAppsScript = (run: Pick<Run, "port" | "loginCookie">, app: string, label: string, page: string): string => `${prelude(run)}${fourTabPrelude}
await login();
try {
  const KEY = 'x:' + ${JSON.stringify(app)}, LABEL = ${JSON.stringify(label)}, PAGE = ${JSON.stringify(page)};
  const seen = [];
  const p = await openTab('about:blank');
  await p.setViewportSize({ width: 1280, height: heights[1280] });
  await p.goto(ORIGIN + '/#monitoring');
  await until(p, LABEL, 15000);
  await until(p, '승인 대기', 5000);
  const before = await appRows(p);
  seen.push('1280 apps before the pin: ' + before.join(', '));
  await shot(p, 'apps-list-1280.png');
  await p.locator('#mon-side').getByRole('button', { name: new RegExp(LABEL) }).click();
  await settle(p, h => h === '#monitoring/' + encodeURIComponent(KEY), 8000);
  const frameText = async () => p.evaluate(() => { const f = document.querySelector('#mon-app iframe'); return f && f.contentDocument && f.contentDocument.body ? f.contentDocument.body.innerText : ''; });
  const end = Date.now() + 10000;
  while (Date.now() < end && !(await frameText()).includes(PAGE)) await sleep(250);
  if (!(await frameText()).includes(PAGE)) failNow('the web app frame does not show its page: ' + JSON.stringify(await frameText()));
  const box = await p.evaluate(() => { const a = document.querySelector('#mon-app').getBoundingClientRect(), s = document.querySelector('#mon-side').getBoundingClientRect(); return [Math.round(s.right), Math.round(a.left), Math.round(a.width)]; });
  if (!(box[1] >= box[0] && box[2] > 300)) failNow('the web app pane is not to the right of the list: ' + JSON.stringify(box));
  seen.push('1280 web app open: ' + (await p.evaluate(() => location.hash)) + ', frame text ' + JSON.stringify(await frameText()) + ', list right ' + box[0] + ' pane left ' + box[1] + ' width ' + box[2]);
  await shot(p, 'apps-webapp-1280.png');
  await p.getByRole('button', { name: '앱 메뉴' }).click();
  await p.getByText('상단 고정', { exact: true }).click();
  await sleep(600);
  const pinned = await appRows(p);
  if (pinned[0] !== KEY) failNow('after 상단 고정 the first app is ' + pinned[0]);
  await closeTab(p);
  const r = await openTab('about:blank');
  await r.setViewportSize({ width: 1280, height: heights[1280] });
  await r.goto(ORIGIN + '/#monitoring');
  await until(r, LABEL, 15000);
  const reloaded = await appRows(r);
  if (reloaded[0] !== KEY) failNow('in a fresh tab the first app is ' + reloaded[0]);
  seen.push('1280 after 상단 고정: ' + pinned.join(', ') + '; in a fresh tab: ' + reloaded.join(', '));
  await shot(r, 'apps-pinned-1280.png');
  await r.locator('#mon-side').getByRole('button', { name: new RegExp(LABEL) }).click();
  await settle(r, h => h === '#monitoring/' + encodeURIComponent(KEY), 8000);
  await r.getByRole('button', { name: '앱 메뉴' }).click();
  await r.getByText('고정 해제', { exact: true }).click();
  await sleep(600);
  const unpinned = await appRows(r);
  if (unpinned.join() !== before.join()) failNow('after 고정 해제 the apps are ' + unpinned.join(', ') + ', expected ' + before.join(', '));
  seen.push('1280 after 고정 해제: ' + unpinned.join(', '));
  await closeTab(r);

  const q = await openTab('about:blank');
  await q.setViewportSize({ width: 390, height: heights[390] });
  await q.goto(ORIGIN + '/#monitoring');
  await until(q, '승인 대기', 15000);
  await until(q, '모니터링', 5000);
  const first = await q.evaluate(() => { const r = document.querySelector('#mon-side [data-k]'); return [r.dataset.k, r.innerText.replace(/\\s+/g, ' ').trim()]; });
  if (first[0] !== 'replies') failNow('the first row at 390 is ' + JSON.stringify(first));
  seen.push('390 first row: ' + first.join(' | '));
  await shot(q, 'apps-list-390.png');
  await q.locator('#mon-side').getByRole('button', { name: /승인 대기/ }).click();
  await settle(q, h => h === '#monitoring/replies', 8000);
  await until(q, '보낸 것', 5000);
  await shot(q, 'apps-queue-390.png');
  await q.goto(ORIGIN + '/#monitoring/' + encodeURIComponent(KEY));
  const end2 = Date.now() + 10000;
  const frame390 = () => q.evaluate(() => { const f = document.querySelector('#mon-app iframe'); return f && f.contentDocument && f.contentDocument.body ? [f.contentDocument.body.innerText, Math.round(f.getBoundingClientRect().width)] : ['', 0]; });
  while (Date.now() < end2 && !(await frame390())[0].includes(PAGE)) await sleep(250);
  const f390 = await frame390();
  if (!f390[0].includes(PAGE) || f390[1] < 300) failNow('at 390 the web app frame is ' + JSON.stringify(f390));
  seen.push('390 web app: frame text ' + JSON.stringify(f390[0]) + ', width ' + f390[1]);
  await shot(q, 'apps-webapp-390.png');
  await closeTab(q);
  art('apps.log', seen.join('\\n') + '\\n');
} finally {
  await logout();
}
console.log('four-tab apps step done');
`;

export const fourTabCreateScript = (run: Pick<Run, "port" | "loginCookie">, name: string): string => `${prelude(run)}${fourTabPrelude}
await login();
try {
  const NAME = ${JSON.stringify(name)};
  const seen = [];
  const p = await openTab('about:blank');
  await p.setViewportSize({ width: 390, height: heights[390] });
  await p.goto(ORIGIN + '/#chat/list');
  await until(p, '새 프로젝트', 15000);
  await shot(p, 'project-list-before-390.png');
  await p.getByRole('button', { name: /새 프로젝트/ }).click();
  await until(p, '만들기', 5000);
  await p.getByRole('button', { name: '만들기', exact: true }).click();
  await until(p, '이름을 적어 주세요', 5000);
  seen.push('390 empty name: the sheet says 이름을 적어 주세요 and stays open at ' + (await p.evaluate(() => location.hash)));
  await shot(p, 'project-sheet-empty-390.png');
  await p.getByPlaceholder('예: 가격 조사').fill(NAME);
  await p.getByPlaceholder('이 프로젝트에서 무엇을 할지 적어 주세요').fill('네 탭 검증용 프로젝트예요');
  await shot(p, 'project-sheet-filled-390.png');
  await p.getByRole('button', { name: '만들기', exact: true }).click();
  const at = await settle(p, h => /^#chat\\/ch(:|%3A)\\d+$/.test(h), 15000);
  await until(p, NAME, 5000);
  await sleep(600);
  seen.push('390 created: ' + at + ', title ' + JSON.stringify(await p.evaluate(() => document.querySelector('#title').textContent.trim())) + ', lit ' + (await lit(p)));
  art('project-created.aria.txt', (await snapshot(p)).tree);
  await shot(p, 'project-chat-390.png');
  await p.goto(ORIGIN + '/#chat/list');
  await until(p, NAME, 10000);
  await shot(p, 'project-list-after-390.png');
  await p.getByRole('button', { name: /새 프로젝트/ }).click();
  await until(p, '만들기', 5000);
  await p.getByPlaceholder('예: 가격 조사').fill(NAME);
  await p.getByRole('button', { name: '만들기', exact: true }).click();
  await until(p, '같은 이름의 프로젝트가 이미 있어요', 8000);
  const again = await p.evaluate(() => [location.hash, !!document.querySelector('[data-np="name"]'), document.querySelector('[data-np="name"]').value]);
  if (again[0] !== '#chat/list' || !again[1]) failNow('after the refused name the app is at ' + JSON.stringify(again));
  seen.push('390 same name again: the sheet says 같은 이름의 프로젝트가 이미 있어요, stays open with ' + JSON.stringify(again[2]) + ' at ' + again[0]);
  await shot(p, 'project-sheet-again-390.png');
  await closeTab(p);
  art('create.log', seen.join('\\n') + '\\n');
  console.log('@@KEY ' + decodeURIComponent(at.slice('#chat/'.length)));
} finally {
  await logout();
}
console.log('four-tab create step done');
`;

export const fourTabPanelScript = (run: Pick<Run, "port" | "loginCookie">, key: string, name: string): string => `${prelude(run)}${fourTabPrelude}
await login();
try {
  const KEY = ${JSON.stringify(key)}, NAME = ${JSON.stringify(name)}, DRAFT = '보내기 전 초안';
  const CHAT = '#chat/' + KEY, OPEN = h => decodeURIComponent(h) === '#project/' + KEY, SHUT = h => decodeURIComponent(h) === CHAT;
  const seen = [];
  const panel = p => p.evaluate(() => { const n = document.querySelector('#pv-panel'); return n ? Math.round(n.getBoundingClientRect().width) : 0; });
  const p = await openTab('about:blank');
  await p.setViewportSize({ width: 1280, height: heights[1280] });
  await p.goto(ORIGIN + '/' + CHAT);
  await until(p, NAME, 15000);
  await p.locator('#text').click();
  await p.locator('#text').fill(DRAFT);
  await sleep(400);
  const len0 = await p.evaluate(() => history.length);
  await shot(p, 'panel-closed-1280.png');
  await p.getByRole('button', { name: '현황', exact: true }).click();
  await settle(p, OPEN, 8000);
  await sleep(600);
  const open = [await panel(p), await p.evaluate(() => document.querySelector('#text').value), await p.evaluate(() => history.length)];
  if (!(open[0] > 200) || open[1] !== DRAFT) failNow('after 현황 at 1280 the panel is ' + open[0] + 'px wide and the composer holds ' + JSON.stringify(open[1]));
  if (open[2] !== len0) failNow('현황 at 1280 moved the history from ' + len0 + ' to ' + open[2] + ' entries');
  seen.push('1280 현황 open: ' + (await p.evaluate(() => location.hash)) + ', panel ' + open[0] + 'px, composer ' + JSON.stringify(open[1]) + ', history ' + len0 + ' -> ' + open[2]);
  art('panel-open.aria.txt', (await snapshot(p)).tree);
  await shot(p, 'panel-open-1280.png');
  await p.getByRole('button', { name: '현황', exact: true }).click();
  await settle(p, SHUT, 8000);
  await sleep(400);
  const shut = [await panel(p), await p.evaluate(() => document.querySelector('#text').value)];
  if (shut[0] || shut[1] !== DRAFT) failNow('after closing 현황 the panel is ' + shut[0] + 'px wide and the composer holds ' + JSON.stringify(shut[1]));
  seen.push('1280 현황 closed: panel 0px, composer ' + JSON.stringify(shut[1]));
  await closeTab(p);

  for (const w of [390, 1280]) {
    const c = await openTab('about:blank');
    await c.setViewportSize({ width: w, height: heights[w] });
    await c.goto(ORIGIN + '/#project/' + encodeURIComponent(KEY));
    await until(c, NAME, 15000);
    await settle(c, OPEN, 8000);
    await sleep(700);
    const cold = [await panel(c), await lit(c), await c.evaluate(() => current)];
    if (!(cold[0] > 200) || !cold[1].startsWith('채팅') || cold[2] !== 'chat') failNow('cold #project/' + KEY + ' at ' + w + ' gave ' + JSON.stringify(cold));
    seen.push(w + ' cold #project/' + KEY + ': screen ' + cold[2] + ', lit ' + cold[1] + ', panel ' + cold[0] + 'px');
    await shot(c, 'panel-cold-' + w + '.png');
    if (w === 390) {
      await c.getByRole('tab', { name: '현황', exact: true }).click();
      await sleep(400);
      await c.evaluate(() => history.back());
      await settle(c, SHUT, 8000);
      await sleep(500);
      const talk = [await panel(c), await c.evaluate(() => { const t = document.querySelector('#text'); return !!t && t.getBoundingClientRect().height > 0; })];
      if (talk[0] || !talk[1]) failNow('뒤로 from 현황 at 390 gave panel ' + talk[0] + 'px, composer shown ' + talk[1]);
      seen.push('390 뒤로 from 현황: ' + (await c.evaluate(() => location.hash)) + ', composer shown');
      await shot(c, 'panel-back-390.png');
      await c.getByRole('tab', { name: '현황', exact: true }).click();
      await settle(c, OPEN, 8000);
      seen.push('390 현황 tab: ' + (await c.evaluate(() => location.hash)));
    }
    await closeTab(c);
  }
  art('panel.log', seen.join('\\n') + '\\n');
} finally {
  await logout();
}
console.log('four-tab panel step done');
`;

export const fourTabDeleteScript = (run: Pick<Run, "port" | "loginCookie">, key: string, name: string): string => `${prelude(run)}${fourTabPrelude}
await login();
try {
  const KEY = ${JSON.stringify(key)}, NAME = ${JSON.stringify(name)};
  const seen = [];
  const p = await openTab('about:blank');
  await p.setViewportSize({ width: 1280, height: heights[1280] });
  await p.goto(ORIGIN + '/#chat/' + KEY);
  await until(p, NAME, 15000);
  await p.getByRole('button', { name: '프로젝트 메뉴' }).first().click();
  await p.getByText('프로젝트 삭제', { exact: true }).click();
  await until(p, NAME + ' 프로젝트를 삭제할까요?', 8000);
  await shot(p, 'project-delete-ask-1280.png');
  await p.locator('[data-k="delete"]').click();
  const at = await settle(p, h => h === '#chat/main', 15000);
  await sleep(800);
  const left = await p.evaluate(k => !!document.querySelector('#chat-convo .cv-row[data-t="' + k + '"]'), KEY);
  if (left) failNow('the deleted project still has a row in the chat list');
  seen.push('1280 삭제: ' + at + ', lit ' + (await lit(p)) + ', no row for ' + KEY);
  await shot(p, 'project-deleted-1280.png');
  await p.goto(ORIGIN + '/#project/' + encodeURIComponent(KEY));
  await sleep(2500);
  seen.push('1280 cold #project/' + KEY + ' after the delete: ' + (await p.evaluate(() => [location.hash, current].join(' | '))) + ', lit ' + (await lit(p)));
  await shot(p, 'project-gone-1280.png');
  await closeTab(p);
  art('delete.log', seen.join('\\n') + '\\n');
} finally {
  await logout();
}
console.log('four-tab delete step done');
`;
