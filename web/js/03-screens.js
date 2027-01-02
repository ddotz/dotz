/* ---------- screens: the one table of every screen ---------- */
// One row per screen, one line per row, data only (hub/screens-read.ts reads this text for hub/ui-surfaces.ts and site/demo-views.ts).
// tab: the bottom tab a screen belongs to; nav: its place in the tab bar (no nav: not a tab); sub: a settings sub-page (the 설정 tab
// stays lit, 뒤로 leads back toward 설정); up: the fixed screen 뒤로 goes to, only where that never depends on state; title and ic: the
// header title and the icon of the tab and palette row; html: its section is in web/index.html (without it 22-settings-pages.js adds one).
// palette: false keeps a screen out of the command palette's screen list (it is reached from another screen, never by name).
// relay: this screen draws the chosen relayed computer's own data (44-relay-views.js, 44-relay-settings.js); a settings sub-page without it opens 설정 instead while one is chosen (42-relay-chat.js relayRoute); under: the settings page 뒤로 falls back to when it was not opened from another screen.
// 채팅 is one tab: its 대화 | 터미널 toggle picks the "chat" or "activity" view, and the tab reopens the last one used; term: the 터미널 view (its header bar reads term).
// keyed: the address target names one of the screen's own items (a project, a provider, a card), never a conversation: go() leaves the open one alone.
// go() reads the 채팅 tab's views as the conversation views: the open conversation is their address.
// The order is the order of the views list (the palette lists screens in it); the four settings pages come last.
const SCREENS = {
  home: { tab: "home", nav: 1, title: TX("common.home"), ic: "home", html: true, relay: true },
  chat: { tab: "chat", nav: 2, title: TX("common.chat"), ic: "chat", html: true, relay: true },
  activity: { tab: "chat", title: TX("common.chat"), ic: "activity", html: true, palette: false, term: true },
  harness: { tab: "settings", sub: true, up: "settings", title: TX("common.system"), ic: "harness", html: true, chunk: "harness" },
  settings: { tab: "settings", nav: 5, title: TX("common.settings"), ic: "settings", html: true, relay: true, chunk: "settings-pages" },
  models: { tab: "settings", sub: true, title: TX("common.model"), ic: "model", html: true, chunk: "models" },
  accounts: { tab: "settings", sub: true, title: TX("common.accounts"), ic: "key", html: true, keyed: true },
  usage: { tab: "settings", sub: true, title: TX("common.usage"), ic: "usage", html: true, chunk: "settings-pages" },
  context: { tab: "settings", sub: true, title: TX("common.context"), ic: "context", html: true },
  discord: { tab: "settings", sub: true, title: TX("base.title.discord"), ic: "discord", html: true, under: "messengers", chunk: "discord" },
  jandi: { tab: "settings", sub: true, title: TX("base.title.jandi"), ic: "chat", html: true, under: "messengers", chunk: "settings-pages" },
  slack: { tab: "settings", sub: true, title: TX("base.title.slack"), ic: "chat", html: true, under: "messengers", chunk: "settings-pages" },
  telegram: { tab: "settings", sub: true, title: TX("base.title.telegram"), ic: "chat", html: true, under: "messengers", chunk: "settings-pages" },
  messengers: { tab: "settings", sub: true, title: TX("base.title.messengers"), ic: "chat", html: true, chunk: "settings-pages" },
  devices: { tab: "settings", sub: true, title: TX("base.title.devices"), ic: "key", html: true, chunk: "devices" },
  webaccess: { tab: "settings", sub: true, title: TX("base.title.webaccess"), ic: "open", html: true, chunk: "webaccess" },
  skills: { tab: "settings", sub: true, title: TX("settings.page.skills"), ic: "spark", html: true, chunk: "skills", keyed: true },
  plugins: { tab: "settings", sub: true, title: TX("settings.page.plugins"), ic: "apps", html: true, chunk: "plugins" },
  project: { tab: "projects", title: TX("common.project"), ic: "projects", html: true, palette: false, keyed: true },
  projects: { tab: "projects", title: TX("common.projects"), ic: "projects", html: true, relay: true },
  spaces: { tab: "spaces", nav: 3, title: TX("common.spaces"), ic: "spaces", html: true, chunk: "spaces" },
  space: { tab: "spaces", up: "spaces", title: TX("common.space"), ic: "spaces", html: true, palette: false, keyed: true, chunk: "spaces" },
  network: { tab: "spaces", up: "spaces", title: TX("common.network"), ic: "network", html: true, keyed: true, chunk: "network" },
  monitoring: { tab: "monitoring", nav: 4, title: TX("common.connections"), ic: "apps", html: true, relay: true, chunk: "monitoring" },
  notices: { up: "home", title: TX("common.alerts"), ic: "bell", html: true, relay: true },
  cardform: { tab: "home", up: "home", title: TX("base.title.cardform"), palette: false, keyed: true },
  notifications: { tab: "settings", sub: true, title: TX("settings.page.notifications"), ic: "bell", relay: true, chunk: "settings-pages" },
  display: { tab: "settings", sub: true, title: TX("settings.page.display"), ic: "settings", relay: true, chunk: "settings-pages" },
  update: { tab: "settings", sub: true, title: TX("settings.page.update"), ic: "download", relay: true, chunk: "settings-pages" },
  runtime: { tab: "settings", sub: true, title: TX("settings.page.runtime"), ic: "term", chunk: "settings-pages" },
  schedules: { tab: "settings", sub: true, title: TX("settings.page.schedules"), ic: "list", chunk: "settings-pages" },
  custom: { tab: "settings", sub: true, title: TX("settings.page.custom"), ic: "pencil", chunk: "settings-pages" },
};
// The lists the rest of the app reads, all made from the table (web/custom.js and the tests read them by these names).
const views = Object.keys(SCREENS);
const SUB = new Set(views.filter(id => SCREENS[id].sub));
const titles = Object.fromEntries(views.map(id => [id, SCREENS[id].title]));
const NAV = views.filter(id => SCREENS[id].nav).sort((a, b) => SCREENS[a].nav - SCREENS[b].nav).map(id => [id, SCREENS[id].title]);
const RELAY_VIEWS = new Set(views.filter(id => SCREENS[id].relay));
const VIEW_ICON = Object.fromEntries(views.filter(id => SCREENS[id].ic).map(id => [id, SCREENS[id].ic]));
// A screen's own functions, which a data row cannot hold: its owner file registers them with screenHooks(id, { ... }), one function per key.
// go() asks them in this order and tests no screen name itself:
// conv(tgt): the conversation an address target opens inside the screen (모니터링's monitoring/c:<target>), drawn in the chat view.
// aim(tgt): before current changes, the screen reads the target; it may return [name, tgt] to open another screen or target instead (a third element true: the phone's chat list).
// leave(): the screen being left, before current changes (채팅 keeps the reader's place in its pane).
// route(tgt): after current is set and before the address is built, the screen reads the target into its state.
// hash(tgt): the screen's address when it says more than its id (project/<key>); empty or missing: the id.
// beside(): a view shown beside this one (the project list beside a project from 1100px).
// title(): a header title that follows state (홈 names the bot).
// away(): every other screen's, on each move, before the new one's enter (시스템's node sheet closes).
// enter(tgt): once the view is shown, the screen draws itself and asks for its data.
// back(): the app bar's 뒤로 asks it first (04-state.js #back); true means it closed something on the screen itself.
// chain(hash): the routes from 홈 down to the screen when they follow its state (32-history-nav.js routeChain); without it the row's up is used.
const SCREEN_HOOKS = {};
function screenHooks(id, hooks) {
  if (!SCREENS[id]) throw new Error(`screenHooks: unknown screen ${id}`);
  const own = SCREEN_HOOKS[id] ||= {};
  for (const [k, f] of Object.entries(hooks)) {
    if (k in own) throw new Error(`screenHooks: ${id}.${k} is registered twice`);
    own[k] = f;
  }
}
if (typeof document !== "undefined" && $("#views")) {
  for (const [id, s] of Object.entries(SCREENS)) if (!s.html && !$(`#v-${id}`))
    $("#views").append(s.sub ? el("section", { class: "view", id: `v-${id}`, hidden: "" }, el("div", { id, class: "st-page" })) : el("section", { class: "view cu-page", id: `v-${id}`, hidden: true }));
}
