// The web app's script and styles live as modules in web/js/*.js and web/css/*.css (one topic per file, run in file-name
// order) and are served as one /app.js and one /app.css: one classic script keeps the single global scope and the function
// hoisting the code was written for (a module may call a function another module declares), and the page loads two files.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { compressResponse } from "./compress.ts";
import { publishedWeb } from "./web-committed.ts";
import { catalogRevision, diskReader, fillPage, fillScript, injectedConsts, loadCatalog, mapReader, ownerStamp, resolveView, setWebView, webText, type Catalog, type Reader, type View } from "./web-i18n.ts";

const WEB_DIR = process.env.DOTZ_WEB_DIR ?? join(import.meta.dir, "..", "web");
// The committed web/ (hub/web-committed.ts), or undefined to read the working tree.
const committed = () => publishedWeb(join(WEB_DIR, ".."));
/** Text of one web/ file from the committed tree, undefined when the disk is the source. */
export const committedText = (rel: string): string | undefined => committed()?.files.get(rel);
committed();   // read at start: the web app this process serves is the one it started with (hub/web-committed.ts)
type Kind = "js" | "css";
export const APP_CHUNKS: Readonly<Record<string, { js: readonly string[]; css: readonly string[]; deps?: readonly string[] }>> = {
	harness: { js: ["27-harness.js", "28-harness-project.js", "29-harness-features.js"], css: [] },
	chart: { js: ["02-chart.js"], css: [] },
	relay: { js: ["44-relay-commands.js", "44-relay-live.js", "44-relay-monitors.js", "44-relay-notices.js", "44-relay-settings.js", "44-relay-views.js"], css: ["11-relay-views.css"], deps: ["monitoring"] },
	kakao: { js: ["30-kakao-render.js", "30-kakao.js", "30-kakao-views.js"], css: [], deps: ["monitoring"] },
	"mailboxes-set": { js: ["30-mailboxes-set.js"], css: [], deps: ["mail-views"] },
	"mail-sent": { js: ["30-mail-sent.js"], css: [], deps: ["mail-views"] },
	devices: { js: ["25-settings-devices.js"], css: [] },
	discord: { js: ["25-settings-discord.js"], css: [], deps: ["settings-pages"] },
	webaccess: { js: ["25-settings-web-access.js"], css: [], deps: ["settings-pages"] },
	skills: { js: ["25-settings-skills.js"], css: [], deps: ["settings-pages"] },
	plugins: { js: ["25-settings-plugins.js"], css: [], deps: ["settings-pages"] },
	"project-structure": { js: ["19-project-structure.js"], css: [] },
	"new-project": { js: ["31-new-project.js"], css: [] },
	spaces: { js: ["30-spaces.js", "30-spaces-side.js", "30-spaces-share.js"], css: ["27-spaces.css"], deps: ["canvas"] },
	network: { js: ["30-network.js", "30-network-views.js"], css: ["28-network.css"] },
	visual: { js: ["30-lightbox-pro.js", "30-report-viewer.js", "30-deck-viewer.js"], css: ["27-visual.css"], deps: ["canvas"] },
	"flow-director": { js: ["30-flow-director-obj.js", "30-flow-director.js"], css: ["20-flow-director.css"], deps: ["canvas"] },
	orders: { js: ["30-order-card.js"], css: ["27-order-card.css"] },
	models: { js: ["22-settings.js"], css: [], deps: ["settings-pages"] },
	accounts: { js: ["25-settings-accounts.js"], css: [] },
	intro: { js: ["42-intro.js"], css: [] },
	monitoring: { js: ["30-monitoring-comments.js", "30-monitoring-comments-dm.js", "30-monitoring-feed.js", "30-monitoring-list.js", "30-connections-v2.js", "30-apps.js", "30-monitor-chat.js", "32-app-settings.js"], css: [], deps: ["mail-views"] },
	"mail-views": { js: ["30-mail-box.js", "30-mailboxes.js", "30-mail-thread.js", "30-monitoring-mail.js"], css: [] },
	"shell-remote": { js: ["36-shell.js", "37-remote-desktop.js"], css: [] },
	panes: { js: ["43-panes-drag.js", "43-panes-keys.js", "43-panes-layouts.js", "43-panes-mirror.js", "43-panes-motion.js", "43-panes-view.js", "43-panes.js"], css: [] },
	triage: { js: ["30-triage.js"], css: [] },
	canvas: { js: ["30-canvas.js"], css: [], deps: ["panes"] },
	"chat-review": { js: ["31-chat-review.js"], css: [] },
	"settings-pages": { js: ["22-settings-v2.js", "22-settings-pages.js", "25-settings-messengers.js", "25-settings-onboarding.js", "26-settings-runtime.js", "37-api-budget.js"], css: [] },
};
const LAZY_FILES: Readonly<Record<Kind, ReadonlySet<string>>> = {
	js: new Set(Object.values(APP_CHUNKS).flatMap(c => c.js)),
	css: new Set(Object.values(APP_CHUNKS).flatMap(c => c.css)),
};
const CHUNK_I18N_PREFIX: Readonly<Record<string, string | readonly string[]>> = {
	network: "network.",
	spaces: "spaces.",
	harness: "system.",
	orders: "order.",
	visual: "visual.",
	relay: "relay.",
	kakao: "apps.kk.",
	"mailboxes-set": "mail.",
	"mail-sent": "mail.sent.",
	devices: "connect.dev.",
	discord: "connect.dc.",
	webaccess: "connect.wa.",
	skills: "settings.skills.",
	plugins: "settings.plugins.",
	"project-structure": "project.structure.",
	"new-project": "conv.np.",
	"flow-director": "chat.fd.",
	models: "settings.fb.",
	accounts: "connect.acc.",
	intro: "misc.intro.",
	monitoring: ["mon.", "apps.", "appset.", "connect.", "conv."],
	"mail-views": ["mail.", "mon."],
	"shell-remote": ["misc.sh.", "misc.dsk.", "settings."],
	panes: ["chat.", "base.", "misc."],
	triage: ["reply.", "decision.", "mon.", "mail."],
	canvas: ["visual.", "chat.", "misc."],
	"chat-review": ["reply.", "decision.", "chat.", "mail.", "home."],
	"settings-pages": ["settings.", "connect.", "custom.", "base.", "misc."],
};
const chunkPrefixes = (v: string | readonly string[]): readonly string[] => (typeof v === "string" ? [v] : v);
const ALL_LAZY_PREFIXES = [...new Set(Object.values(CHUNK_I18N_PREFIX).flatMap(chunkPrefixes))].sort((a, b) => b.length - a.length);
const LAZY_PREFIX_RE = new RegExp(`(?:${ALL_LAZY_PREFIXES.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})[A-Za-z0-9_.-]*`, "g");
const SIMPLE_I18N_KEY_RE = /^[A-Za-z0-9_.-]+$/;
let lazyI18nHit: { key: string; byChunk: Record<string, Set<string>>; allLazy: Set<string> } | undefined;
function scanI18nHits(text: string, cands: ReadonlySet<string>, fallback: readonly string[]): Set<string> {
	const hits = new Set<string>();
	LAZY_PREFIX_RE.lastIndex = 0;
	for (let m = LAZY_PREFIX_RE.exec(text); m; m = LAZY_PREFIX_RE.exec(text)) {
		const tok = m[0];
		if (cands.has(tok)) hits.add(tok);
		let dot = tok.lastIndexOf(".");
		while (dot > 0) {
			const sub = tok.slice(0, dot);
			if (cands.has(sub)) hits.add(sub);
			dot = tok.lastIndexOf(".", dot - 1);
		}
	}
	for (const k of fallback) if (text.includes(k)) hits.add(k);
	return hits;
}
function lazyI18nMap(catalog: Catalog, jsFilesKey?: string): { byChunk: Record<string, Set<string>>; allLazy: Set<string> } {
	const avail = moduleFiles("js");
	const key = `${jsFilesKey ?? filesKey("js")}#${Object.keys(catalog).length}`;
	if (lazyI18nHit && lazyI18nHit.key === key) return lazyI18nHit;
	const availSet = new Set(avail);
	const readWebText = (rel: string) => {
		const hit = committedText(rel);
		if (hit !== undefined) return hit;
		try { return readFileSync(join(WEB_DIR, rel), "utf8"); } catch (err) { void err; return ""; }
	};
	const prefixes = Object.entries(CHUNK_I18N_PREFIX);
	const cands = new Set<string>();
	const fallback: string[] = [];
	const keysByChunk: Record<string, string[]> = {};
	for (const [chunk] of prefixes) keysByChunk[chunk] = [];
	for (const k of Object.keys(catalog)) {
		for (const [chunk, rawPrefix] of prefixes) {
			if (!chunkPrefixes(rawPrefix).some(p => k.startsWith(p))) continue;
			keysByChunk[chunk]!.push(k);
			if (SIMPLE_I18N_KEY_RE.test(k)) cands.add(k);
			else fallback.push(k);
		}
	}
	const coreText = `${joined("js", coreFiles("js"))}\n${readWebText("index.html")}\n${readWebText("custom.js")}`;
	const coreHits = scanI18nHits(coreText, cands, fallback);
	const chunkHits = new Map<string, Set<string>>();
	const chunkCount = new Map<string, number>();
	for (const name of Object.keys(APP_CHUNKS)) {
		const files = APP_CHUNKS[name]!.js.filter(f => availSet.has(f));
		if (!files.length) continue;
		const hits = scanI18nHits(joined("js", files), cands, fallback);
		chunkHits.set(name, hits);
		for (const k of hits) chunkCount.set(k, (chunkCount.get(k) ?? 0) + 1);
	}
	const byChunk: Record<string, Set<string>> = {};
	const allLazy = new Set<string>();
	for (const [chunk] of prefixes) {
		const ownHits = chunkHits.get(chunk);
		const set = new Set<string>();
		if (ownHits && ownHits.size) {
			for (const k of keysByChunk[chunk]!) {
				if (!coreHits.has(k) && ownHits.has(k) && chunkCount.get(k) === 1) {
					set.add(k);
					allLazy.add(k);
				}
			}
		}
		byChunk[chunk] = set;
	}
	lazyI18nHit = { key, byChunk, allLazy };
	return lazyI18nHit;
}
export function coreI18nView(view: View): View {
	const { allLazy } = lazyI18nMap(view.catalog);
	return { lang: view.lang, catalog: Object.fromEntries(Object.entries(view.catalog).filter(([k]) => !allLazy.has(k))) };
}
const CHUNK_META_JSON = JSON.stringify(Object.fromEntries(Object.entries(APP_CHUNKS).map(([k, c]) => [k, c.deps?.length ? { css: c.css.length > 0, deps: c.deps } : { css: c.css.length > 0 }])));
const jsMinifier = new Bun.Transpiler({ loader: "js", minifyWhitespace: true });
const minifyJs = (src: string, keepStrict: boolean): string => `${keepStrict ? '"use strict";\n' : ""}${jsMinifier.transformSync(src)}`;
const minifyCss = (src: string): string => {
	const out = src
		.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\//g, m => (m.startsWith("/*") ? "" : m))
		.replace(/[ \t]+/g, " ")
		.replace(/\s*\n\s*/g, "\n")
		.trim();
	return out && src.endsWith("\n") ? `${out}\n` : out;
};
const cache: Partial<Record<Kind, { key: string; text: string; etag: string }>> = {};
const chunkCache = new Map<string, { key: string; text: string; etag: string }>();

export const moduleFiles = (kind: Kind): string[] => {
	const snap = committed();
	if (snap) return [...snap.files.keys()].filter(p => p.startsWith(`${kind}/`)).map(p => p.slice(kind.length + 1)).sort();
	return readdirSync(join(WEB_DIR, kind)).filter(f => f.endsWith(`.${kind}`)).sort();
};
const filesKey = (kind: Kind): string => {
	const snap = committed();
	if (snap) return snap.tree;
	return moduleFiles(kind).map(f => { const st = statSync(join(WEB_DIR, kind, f)); return `${f}:${st.size}:${st.mtimeMs}`; }).join("|");
};
// The language the page is served in (routes.ts calls setAppLang once at boot; never called: ko, the text the sources always had).
let appLang = "ko";
export const setAppLang = (code: string): void => {
	appLang = code.trim() || "ko";
};
let viewHit: { key: string; view: View; consts: string; coreConsts: string } | undefined;
/** The catalog the page carries and a key that changes with it (committed tree or file stamps, language, provider revision). */
function i18nView(): { key: string; view: View; consts: string; coreConsts: string } {
	const snap = committed();
	let stamp = snap ? snap.tree : "";
	let reader: Reader;
	if (snap) reader = mapReader(snap.files);
	else {
		reader = diskReader(WEB_DIR);
		for (const lang of ["ko", "en"]) for (const a of reader.areas(lang)) { const st = statSync(join(WEB_DIR, "i18n", lang, `${a}.json`)); stamp += `${lang}/${a}:${st.size}:${st.mtimeMs}|`; }
	}
	const key = `${appLang}#${catalogRevision()}#${ownerStamp()}#${stamp}`;
	if (viewHit && viewHit.key === key) return viewHit;
	const view = resolveView(appLang, reader);
	viewHit = { key, view, consts: injectedConsts(view), coreConsts: injectedConsts(coreI18nView(view)) };
	return viewHit;
}
setWebView(() => i18nView().view);
/** The ko and en lists the page is drawn from (the generator's sources). */
export function webSources(): { ko: Catalog; en: Catalog } {
	const snap = committed();
	const reader = snap ? mapReader(snap.files) : diskReader(WEB_DIR);
	return { ko: loadCatalog("ko", reader), en: loadCatalog("en", reader) };
}
/** Manifest fields that follow the app language. */
export const manifestI18n = (name: string): { lang: string; description: string } => ({ lang: i18nView().view.lang, description: webText("shell.manifest.description", { name }) });
/** sw.js with its notification texts in the app language. */
let swMemo: { key: string; raw: string; out: string } | undefined;
export const swScript = (js: string): string => {
	const v = i18nView();
	if (swMemo && swMemo.key === v.key && swMemo.raw === js) return swMemo.out;
	const out = fillScript(js, v.view.catalog);
	swMemo = { key: v.key, raw: js, out };
	return out;
};
let swFileMemo: { file: string; sig: string; i18nKey: string; out: string } | undefined;
/** Cached sw.js served by routes.ts, re-read only when the file stamp or i18n view changes. */
export function swAsset(file: string): string {
	const v = i18nView();
	const snap = committed();
	if (snap) {
		if (swFileMemo && swFileMemo.file === file && swFileMemo.sig === snap.tree && swFileMemo.i18nKey === v.key) return swFileMemo.out;
		const out = swScript(snap.files.get(file) ?? readFileSync(join(WEB_DIR, file), "utf8"));
		swFileMemo = { file, sig: snap.tree, i18nKey: v.key, out };
		return out;
	}
	const full = join(WEB_DIR, file);
	const st = statSync(full);
	const sig = `${st.size}:${st.mtimeMs}`;
	if (swFileMemo && swFileMemo.file === file && swFileMemo.sig === sig && swFileMemo.i18nKey === v.key) return swFileMemo.out;
	const out = swScript(readFileSync(full, "utf8"));
	swFileMemo = { file, sig, i18nKey: v.key, out };
	return out;
}
const readModule = (kind: Kind, f: string): string => committedText(`${kind}/${f}`) ?? readFileSync(join(WEB_DIR, kind, f), "utf8");
const joined = (kind: Kind, list: readonly string[] = moduleFiles(kind)): string => list.map(f => readModule(kind, f)).join("\n");
const coreFiles = (kind: Kind): string[] => moduleFiles(kind).filter(f => !LAZY_FILES[kind].has(f));

// The web build id: a hash of every script and style file, so it changes with each web change and needs no hand-kept version.
// The script carries it as WEB_BUILD and /api/state reports it; a page that runs an older one fetches the new shell (23-installable-app-web.js).
let buildHit: { key: string; id: string; checkedAt: number } | undefined;
const BUILD_CHECK_MS = 2_000;
function computeWebBuild(key: string, v: { consts: string }, jsAll?: string): string {
	const now = Date.now();
	if (buildHit && buildHit.key === key) {
		buildHit.checkedAt = now;
		return buildHit.id;
	}
	buildHit = { key, id: createHash("sha1").update(jsAll ?? joined("js")).update(joined("css")).update(v.consts).digest("hex").slice(0, 12), checkedAt: now };
	return buildHit.id;
}
export function webBuild(force = false): string {
	const now = Date.now();
	if (!force && buildHit && now - buildHit.checkedAt < BUILD_CHECK_MS) return buildHit.id;
	const v = i18nView();
	const key = `${filesKey("js")}#${filesKey("css")}#${v.key}`;
	return computeWebBuild(key, v);
}

// The joined text, re-read only when a file changed (name list + sizes + mtimes), so an edit shows on the next load.
export function bundle(kind: Kind): { text: string; etag: string } {
	const v = i18nView();
	const jsKey = kind === "js" ? filesKey("js") : "";
	const key = kind === "js" ? `${jsKey}#${filesKey("css")}#${v.key}` : filesKey(kind);
	const hit = cache[kind];
	if (hit && hit.key === key) return hit;
	let text: string;
	if (kind === "js") {
		const allFiles = moduleFiles("js");
		const coreParts: string[] = [];
		const allParts: string[] = [];
		for (const f of allFiles) {
			const src = readModule("js", f);
			allParts.push(src);
			if (!LAZY_FILES.js.has(f)) coreParts.push(src);
		}
		const buildId = computeWebBuild(key, v, allParts.join("\n"));
		text = `"use strict";\nconst WEB_BUILD = "${buildId}";\n${v.coreConsts}\nconst APP_CHUNK_META=${CHUNK_META_JSON};\n${minifyJs(coreParts.join("\n").replace('"use strict";', ""), false)}`;
	} else {
		text = minifyCss(joined(kind, coreFiles(kind)));
	}
	const next = { key, text, etag: `W/"${createHash("sha1").update(text).digest("hex").slice(0, 16)}"` };
	cache[kind] = next;
	return next;
}

export function chunkBundle(name: string, kind: Kind): { text: string; etag: string } | undefined {
	const spec = APP_CHUNKS[name];
	if (!spec || !spec[kind].length) return undefined;
	const files = spec[kind];
	const cacheKey = `${name}.${kind}`;
	const i18nPrefix = kind === "js" ? CHUNK_I18N_PREFIX[name] : undefined;
	const i18nV = i18nPrefix ? i18nView() : undefined;
	const snap = committed();
	const baseKey = snap ? snap.tree : files.map(f => { const st = statSync(join(WEB_DIR, kind, f)); return `${f}:${st.size}:${st.mtimeMs}`; }).join("|");
	const key = i18nV ? `${baseKey}#${i18nV.key}` : baseKey;
	const hit = chunkCache.get(cacheKey);
	if (hit && hit.key === key) return hit;
	const raw = joined(kind, files);
	const i18nHead = i18nPrefix && i18nV ? (() => {
		const keys = lazyI18nMap(i18nV.view.catalog).byChunk[name];
		if (!keys?.size) return "";
		return `Object.assign(I18N,${JSON.stringify(Object.fromEntries(Object.entries(i18nV.view.catalog).filter(([k]) => keys.has(k))))});\n`;
	})() : "";
	const text = kind === "js" ? `${i18nHead}${minifyJs(raw, false)}` : minifyCss(raw);
	const next = { key, text, etag: `W/"${createHash("sha1").update(text).digest("hex").slice(0, 16)}"` };
	chunkCache.set(cacheKey, next);
	return next;
}

const CHUNK_PATH = /^\/app-chunk\/([a-z0-9-]+)\.(js|css)$/;
export function appAsset(req: Request, path: string): Promise<Response> | undefined {
	if (req.method !== "GET" && req.method !== "HEAD") return undefined;
	const kind: Kind | undefined = path === "/app.js" ? "js" : path === "/app.css" ? "css" : undefined;
	if (kind) {
		const b = bundle(kind);
		const headers = { "Content-Type": kind === "js" ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8", "Cache-Control": "no-cache", ETag: b.etag };
		if (notModified(req, b.etag)) return Promise.resolve(new Response(null, { status: 304, headers }));
		return compressResponse(req, new Response(req.method === "HEAD" ? null : b.text, { headers }), b.etag);
	}
	const cm = CHUNK_PATH.exec(path);
	if (!cm) return undefined;
	const ck = cm[2] as Kind;
	const cb = chunkBundle(cm[1]!, ck);
	if (!cb) return undefined;
	const v = new URL(req.url).searchParams.get("v");
	const cacheControl = v && v === webBuild() ? "public, max-age=31536000, immutable" : "no-cache";
	const headers = { "Content-Type": ck === "js" ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8", "Cache-Control": cacheControl, ETag: cb.etag };
	if (notModified(req, cb.etag)) return Promise.resolve(new Response(null, { status: 304, headers }));
	return compressResponse(req, new Response(req.method === "HEAD" ? null : cb.text, { headers }), cb.etag);
}

// The weak validator is the same for the plain and the gzip body, so a client that cached either one revalidates with it.
const notModified = (req: Request, etag: string): boolean => (req.headers.get("if-none-match") ?? "").split(",").some(t => t.trim() === etag);

// GET / : the page markup, revalidated by ETag (size + mtime) so a warm open costs one 304.
// The owner's assistant name (config identity.name, set by main.ts): the page's title, home-screen name and header carry it instead of the
// project's name; the page reads it back from its title before /api/state arrives (web/js/04-state.js botName).
let appName: string | undefined;
export const setAppName = (name: string): void => {
	appName = name.trim() || undefined;
};
const escHtml = (s: string) => s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
export const named = (html: string, name = appName): string => {
	if (!name) return html;
	const n = escHtml(name);
	return html
		.replace('<meta name="apple-mobile-web-app-title" content="dotz">', `<meta name="apple-mobile-web-app-title" content="${n}">`)
		.replace("<title>dotz</title>", `<title>${n}</title>`)
		.replace('<span id="brand-name">dotz</span>', `<span id="brand-name">${n}</span>`)
		.replace('<h1 id="title">dotz</h1>', `<h1 id="title">${n}</h1>`);
};
function normalizeFrameAncestors(origins?: Iterable<string>): string[] {
	if (!origins) return [];
	const out = new Set<string>();
	for (const raw of origins) {
		if (typeof raw !== "string") continue;
		const trimmed = raw.trim();
		if (!trimmed || /[\s;,'"*]/.test(trimmed)) continue;
		const u = URL.parse(trimmed);
		if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) continue;
		if (!u.hostname || u.username || u.password || u.origin === "null") continue;
		if (!/^https?:\/\/[^\s/;,'"*]+$/.test(u.origin)) continue;
		out.add(u.origin);
	}
	return [...out].sort();
}
export function indexPage(req: Request, frameAncestors?: Iterable<string>): Promise<Response> {
	const file = join(WEB_DIR, "index.html");
	const raw = committedText("index.html");
	const { view, key } = i18nView();
	const page = (s: string) => fillPage(named(s), view.lang, view.catalog);
	const html = raw === undefined ? undefined : page(raw);
	const st = html === undefined ? statSync(file) : undefined;
	const ancestors = normalizeFrameAncestors(frameAncestors);
	const frameKey = ancestors.join(" ");
	const csp = ancestors.length
		? `frame-ancestors 'self' ${frameKey}; object-src 'none'; base-uri 'self'`
		: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'";
	const etag = st ? `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}-${createHash("sha1").update(`${appName ?? ""}#${key}#${frameKey}`).digest("hex").slice(0, 6)}"` : `W/"${createHash("sha1").update(html!).update(`#${frameKey}`).digest("hex").slice(0, 16)}"`;
	const headers: Record<string, string> = {
		"Content-Type": "text/html; charset=utf-8",
		"Cache-Control": "no-cache",
		ETag: etag,
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy": "no-referrer",
		"Content-Security-Policy": csp,
	};
	if (!ancestors.length) headers["X-Frame-Options"] = "DENY";
	if (notModified(req, etag)) return Promise.resolve(new Response(null, { status: 304, headers }));
	return compressResponse(req, new Response(req.method === "HEAD" ? null : html ?? page(readFileSync(file, "utf8")), { headers }), etag);
}
