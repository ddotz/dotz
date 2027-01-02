import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { AGENT_AUTHOR } from "./agent-author.ts";
import { getAmbientStats } from "./ambient-intake.ts";
import { getDeckSlideImage, previewDeck, renderPdfPages } from "./deck-preview.ts";
import { FileError, resolveAllowed } from "./files.ts";
import { loadPreferences, recordSpacePreference, removePreference, updatePreference, upsertPreference, type PreferenceCategory } from "./preference-graph.ts";
import { detectPromotion, dismissProactive, listFollowups } from "./proactive-conv.ts";
import { body, BodyError, json } from "./routes-util.ts";
import {
	canUndoSpaceState, createSpace, getSpace, getSpaceState, inspectSpace, listSpaceHistory, loadSpaces,
	patchSpaceState, removeSpace, restoreRemovedSpace, rollbackSpace, SPACE_HTML_MAX, SPACE_ROUTE_ROOT,
	SpaceConflictError, SpaceError, undoSpaceState, updateSpace, withSpaceLock,
} from "./spaces.ts";
import {
	executeSpaceAction, type SpaceActionRequest, type SpaceLedgerAdder, type SpacePeerDeliverer, type SpaceScheduleAdder,
} from "./spaces-actions.ts";
import { parseMarkdownToReport } from "./spaces-arch-report.ts";
import { ARCHETYPE_CATALOG, isSpaceArchetype, renderArchetypeSpace, STUDIO_KIT_SPEC, type SpaceArchetype } from "./spaces-archetypes.ts";
import { importSpaceAssetFromUrl, resolveSpaceAsset, saveSpaceAsset } from "./spaces-assets.ts";
import { fetchSpaceExternalData } from "./spaces-fetch.ts";
import { gatherSpaceContext } from "./spaces-context.ts";
import { convergeSignalDetailed, resolvePendingConverge, type ConvergeHit, type ConvergeSignal } from "./spaces-converge.ts";
import { broadcastSpaceChanged, broadcastSpaceState } from "./spaces-refresh.ts";
import { serveSpace } from "./spaces-serve.ts";
import { countSeededDataItems, deepMergeSpaceData, extractSmartSeed, inferSpaceArchetype, repairSpaceHtml } from "./spaces-smart.ts";
import { enrichSmartBriefWithModelDetailed, mergeEnrichedSpaceData, type SmartModelCaller } from "./spaces-smart-llm.ts";
import {
	broadcastSpaceAlert, canEditSpace, deliverPreparedSpaceOp, prepareLocalStateChange, prepareLocalUiChange, prepareSpaceDeleteSync,
	publicSharingView, readSpaceSharing, removeSharedMember, sharedSummaryOf, shareSpaceWithContact, type PreparedSpaceOp,
} from "./spaces-sync.ts";
import { verifySpaceHtml, type SpaceVerifyResult } from "./spaces-verify.ts";
import { autoVerifyCustomSpaceVisual, verifySpaceVisual, verifyVisualUrl } from "./visual-verify.ts";

export type SpaceRouteDeps = {
	dataDir: string;
	broadcast: (ev: unknown) => void;
	fileRoots: () => string[];
	listedFiles: () => ReadonlySet<string>;
	actor: string;
	isAgent?: boolean;
	historyOf?: (target: string, limit?: number) => { role: string; text: string; ts?: string }[];
	ledgerItems?: () => { id: string; what: string; due?: string; next?: string; state: string }[];
	sendMessage?: (prompt: string) => Promise<void> | void;
	addLedgerItem?: SpaceLedgerAdder;
	addSchedule?: SpaceScheduleAdder;
	deliverToPeer?: SpacePeerDeliverer;
	onConvergeAlert?: (text: string, hit: ConvergeHit) => void;
	onAgentSpaceTouch?: (spaceId: string) => void;
	callModel?: SmartModelCaller;
	triggerSync?: () => Promise<boolean | void> | void;
};

export type VisualPreviewDeps = { dataDir: string; fileRoots: () => string[]; listedFiles: () => ReadonlySet<string> };

function decodeId(raw: string): string {
	try { return decodeURIComponent(raw); }
	catch { throw new SpaceError("스페이스 ID가 올바르지 않아요", 400); }
}

function titleFromCanvas(html: string, resolvedPath: string): string {
	const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
	const fromTag = match ? match[1]!.replace(/\s+/g, " ").trim().slice(0, 60) : "";
	if (fromTag) return fromTag;
	const stem = basename(resolvedPath).replace(/\.html?$/i, "").trim().slice(0, 60);
	return stem || "캔버스 스페이스";
}

function pickActor(raw: unknown, fallback: string): string {
	return typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isAgentCaller(deps: SpaceRouteDeps): boolean {
	return Boolean(deps.isAgent) || deps.actor === AGENT_AUTHOR;
}

function serverAuthorKind(deps: SpaceRouteDeps): "agent" | "human" {
	return isAgentCaller(deps) ? "agent" : "human";
}

async function handleCreateSpace(req: Request, deps: SpaceRouteDeps): Promise<Response> {
	const b = await body(req);
	let html = b.html, state = b.state, archetype: SpaceArchetype | undefined;
	const hasHtml = typeof html === "string" && html.trim().length > 0;
	if (b.archetype !== undefined) {
		if (!isSpaceArchetype(b.archetype)) throw new SpaceError("지원하지 않는 스페이스 아키타입이에요", 400);
		archetype = b.archetype;
		if (!hasHtml) {
			if (typeof b.title !== "string" || !b.title.trim()) throw new SpaceError("제목은 1~60자로 입력해 주세요", 400);
			const rendered = renderArchetypeSpace(archetype, {
				title: b.title,
				subtitle: typeof b.description === "string" ? b.description : undefined,
				data: isRecord(b.state) ? b.state : undefined,
			});
			html = rendered.html;
			state = rendered.state;
		}
	}
	let verification: SpaceVerifyResult | undefined;
	if (typeof html === "string" && html.trim().length > 0) {
		html = repairSpaceHtml(html).html;
		verification = verifySpaceHtml(html, isRecord(state) ? state : undefined);
		if (!verification.ok) return json({ error: verification.errors[0] ?? "HTML 검증에 실패했어요", verification }, 422);
	}
	const lockKey = typeof b.id === "string" && b.id.trim() ? b.id.trim() : "__create__";
	const created = await withSpaceLock(deps.dataDir, lockKey, () =>
		createSpace(deps.dataDir, {
			id: b.id, title: b.title, description: b.description, icon: b.icon, archetype, html, state,
			pinned: b.pinned, refresh: b.refresh, sourceCanvas: b.sourceCanvas, actor: pickActor(b.actor, deps.actor),
		}),
	);
	broadcastSpaceChanged(deps.broadcast, created.meta.id, "created");
	if (isAgentCaller(deps)) deps.onAgentSpaceTouch?.(created.meta.id);
	const visual = hasHtml ? await autoVerifyCustomSpaceVisual(deps.dataDir, created.meta.id, { isAgent: isAgentCaller(deps), explicitVisual: typeof b.visual === "boolean" ? b.visual : undefined }) : undefined;
	return json({ ok: true, meta: created.meta, state: created.state, href: created.href, ...(verification ? { verification } : {}), ...(visual ? { visual } : {}) }, 201);
}

async function handleSmartCreateSpace(req: Request, deps: SpaceRouteDeps): Promise<Response> {
	const b = await body(req);
	const prompt = pickNonEmpty(b.prompt);
	const hasArch = b.archetype !== undefined && b.archetype !== "";
	if (hasArch && !isSpaceArchetype(b.archetype)) throw new SpaceError("지원하지 않는 스페이스 아키타입이에요", 400);
	const explicitArch = isSpaceArchetype(b.archetype) ? b.archetype : undefined;
	if (!prompt && !explicitArch) throw new SpaceError("스페이스 설명(prompt)을 입력해 주세요", 400);
	const target = pickNonEmpty(b.target) || undefined;
	const messages = b.gatherContext !== false ? (target && deps.historyOf ? deps.historyOf(target, 30) : Array.isArray(b.messages) ? b.messages : undefined) : undefined;
	const ledgerItems = b.gatherContext !== false && deps.ledgerItems ? deps.ledgerItems() : undefined;
	const gathered = b.gatherContext !== false && prompt ? gatherSpaceContext({ dataDir: deps.dataDir, query: prompt, convTarget: target, messages, ledgerItems, maxChars: 3200 }) : undefined;
	const seedCtx = { ...(gathered ?? {}), dataDir: deps.dataDir };
	const inferred = inferSpaceArchetype(prompt, gathered?.packet);
	let archetype: SpaceArchetype = explicitArch ?? inferred.archetype;
	const seed = extractSmartSeed(prompt, archetype, seedCtx);
	const explicitData = isRecord(b.data) ? b.data : isRecord(b.state) ? b.state : undefined;
	const attachments = Array.isArray(b.attachments) ? b.attachments.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 20) : [];
	const seededFromSet = new Set<string>(seed.seededFrom ?? []);
	let baseData = seed.data, llmTitle = "", llmSlug = "", llmDesc = "", enrichedByModel = false, llmStatus: "ok" | "skipped" | "fallback" = "skipped", llmFallbackReason: string | undefined;
	if (deps.callModel && prompt && !explicitData && (seed.needsEnrichment || inferred.confidence === "low") && b.useModel !== false) {
		const detailed = await enrichSmartBriefWithModelDetailed({ prompt, contextPacket: gathered?.packet, explicitArchetype: explicitArch, inferred, currentSeed: seed, callModel: deps.callModel });
		if (detailed.ok && detailed.result.enriched) {
			const llm = detailed.result, nextArch = explicitArch ?? llm.archetype;
			baseData = nextArch === archetype ? mergeEnrichedSpaceData(nextArch, seed.data, llm.data) : llm.data;
			archetype = nextArch; llmTitle = llm.title; llmSlug = llm.slug ?? ""; llmDesc = llm.description ?? "";
			seededFromSet.add("semantic"); enrichedByModel = true; llmStatus = "ok";
		} else if (!detailed.ok) { llmStatus = "fallback"; llmFallbackReason = detailed.reason; }
	}
	const mergedData = explicitData ? deepMergeSpaceData(baseData, explicitData) : baseData;
	const title = (pickNonEmpty(b.title) || llmTitle || inferred.title).slice(0, 60);
	const description = pickNonEmpty(b.description).slice(0, 200) || llmDesc || (prompt && prompt !== title ? prompt.slice(0, 140) : undefined);
	const rendered = renderArchetypeSpace(archetype, { title, subtitle: description, data: mergedData });
	const repaired = repairSpaceHtml(rendered.html);
	const verify = verifySpaceHtml(repaired.html, rendered.state);
	if (!verify.ok) return json({ error: verify.errors[0] ?? "HTML 검증에 실패했어요", verify, verification: verify }, 422);
	const computedCount = countSeededDataItems(archetype, rendered.state);
	const seededCount = enrichedByModel ? computedCount : explicitData ? Math.max(seed.seededCount, computedCount) : seed.seededCount;
	const needsEnrichment = attachments.length > 0 ? true : enrichedByModel ? computedCount < 1 : explicitData && seededCount >= 2 ? false : seed.needsEnrichment;
	const requestedId = pickNonEmpty(b.id) || (llmSlug || undefined);
	const created = await withSpaceLock(deps.dataDir, requestedId || "__create__", () =>
		createSpace(deps.dataDir, {
			id: requestedId && !getSpace(deps.dataDir, requestedId) ? requestedId : pickNonEmpty(b.id) || undefined,
			title, description, icon: b.icon, archetype, html: repaired.html, state: rendered.state,
			pinned: b.pinned, refresh: b.refresh, actor: pickActor(b.actor, deps.actor),
		}),
	);
	broadcastSpaceChanged(deps.broadcast, created.meta.id, "created");
	if (isAgentCaller(deps)) deps.onAgentSpaceTouch?.(created.meta.id);
	const space = { meta: created.meta, state: created.state, href: created.href };
	const inferredOut = enrichedByModel && archetype !== inferred.archetype ? { ...inferred, archetype, confidence: "high" as const } : inferred;
	const seededFrom = seededFromSet.size ? [...seededFromSet] : undefined;
	return json({ ok: true, space, ...space, inferred: inferredOut, seededCount, needsEnrichment, llmStatus, ...(llmFallbackReason ? { llmFallbackReason } : {}), ...(attachments.length ? { attachments } : {}), ...(seededFrom !== undefined ? { seededFrom } : {}), verify }, 201);
}

async function handleUndoSpaceState(req: Request, id: string, deps: SpaceRouteDeps): Promise<Response> {
	if (!canEditSpace(deps.dataDir, id)) return json({ error: "보기 전용 공유 스페이스예요" }, 403);
	const b = await body(req);
	const authorKind = serverAuthorKind(deps);
	const { state, canUndo, prepared, prepError } = await withSpaceLock(deps.dataDir, id, () => {
		if (!canEditSpace(deps.dataDir, id)) throw new SpaceError("보기 전용 공유 스페이스예요", 403);
		const prevData = getSpaceState(deps.dataDir, id)?.data;
		const undone = undoSpaceState(deps.dataDir, id, pickActor(b.actor, deps.actor));
		let prep: PreparedSpaceOp | undefined, errMsg: string | undefined;
		try {
			prep = prepareLocalStateChange(deps.dataDir, {
				spaceId: id, prevData, nextData: undone.state.data,
				patch: { replace: undone.state.data }, authorKind, summary: "이전 상태로 되돌림",
			});
		} catch (err) {
			errMsg = err instanceof Error ? err.message : String(err);
		}
		return { ...undone, prepared: prep, prepError: errMsg };
	});
	const sync = await deliverSyncOp(deps.dataDir, prepared, prepError);
	broadcastSpaceState(deps.broadcast, id, state);
	return json({ ok: true, state, canUndo, ...(sync !== undefined ? { sync } : {}) });
}

function pickNonEmpty(raw: unknown): string { return typeof raw === "string" ? raw.trim() : ""; }

async function deliverSyncOp(dataDir: string, prepared: PreparedSpaceOp | undefined, prepError: string | undefined): Promise<{ opId?: string; sent: number; total?: number; error?: string } | undefined> {
	if (prepError !== undefined) return { sent: 0, error: prepError };
	if (!prepared) return undefined;
	try { return await deliverPreparedSpaceOp(dataDir, prepared); }
	catch (err) { return { sent: 0, error: err instanceof Error ? err.message : String(err) }; }
}

async function handleSpaceAction(req: Request, id: string, deps: SpaceRouteDeps): Promise<Response> {
	if (isAgentCaller(deps)) return json({ error: "스페이스 작업 실행은 주인만 할 수 있어요", code: "owner_only" }, 403);
	const sp = getSpace(deps.dataDir, id);
	if (!sp) return json({ error: "스페이스를 찾지 못했어요" }, 404);
	if (!canEditSpace(deps.dataDir, id)) return json({ error: "보기 전용 공유 스페이스예요" }, 403);
	const b = await body(req);
	return json(await executeSpaceAction({ dataDir: deps.dataDir, spaceId: id, spaceTitle: sp.meta.title, action: (b.action ?? b) as SpaceActionRequest, broadcast: deps.broadcast, sendMessage: deps.sendMessage, addLedgerItem: deps.addLedgerItem, addSchedule: deps.addSchedule, deliverToPeer: deps.deliverToPeer }), 200);
}

async function handleConvergeSpaces(req: Request, deps: SpaceRouteDeps): Promise<Response> {
	if (isAgentCaller(deps)) return json({ error: "자동 수렴 실행은 주인만 할 수 있어요", code: "owner_only" }, 403);
	const b = await body(req);
	const src = isRecord(b.signal) ? b.signal : b;
	const rawKind = src.kind === undefined ? "message" : src.kind;
	if (rawKind !== "mail" && rawKind !== "message" && rawKind !== "watch") throw new SpaceError("signal.kind 값이 올바르지 않아요", 400);
	const key = pickNonEmpty(src.key);
	if (!key) throw new SpaceError("signal.key를 입력해 주세요", 400);
	const text = typeof src.text === "string" ? src.text.trim() : "";
	const subject = typeof src.subject === "string" ? src.subject.trim() : undefined;
	if (!text && !subject) throw new SpaceError("signal.text를 입력해 주세요", 400);
	if (src.trust !== undefined && src.trust !== "owner" && src.trust !== "external") throw new SpaceError("signal.trust 값이 올바르지 않아요", 400);
	if (src.speaker !== undefined && src.speaker !== "owner" && src.speaker !== "other") throw new SpaceError("signal.speaker 값이 올바르지 않아요", 400);
	const trust: "owner" | "external" | undefined = src.trust ?? (rawKind === "message" ? "external" : undefined);
	const signal: ConvergeSignal = {
		kind: rawKind, key, text, ...(subject ? { subject } : {}),
		...(typeof src.from === "string" && src.from.trim() ? { from: src.from.trim() } : {}),
		...(typeof src.at === "string" && src.at.trim() ? { at: src.at.trim() } : {}),
		...(trust ? { trust } : {}), ...(src.speaker ? { speaker: src.speaker } : {}),
	};
	const res = await convergeSignalDetailed({
		dataDir: deps.dataDir, signal, broadcast: deps.broadcast, onAlert: deps.onConvergeAlert,
		...(deps.callModel ? { callModel: deps.callModel } : {}),
	});
	return json({ ok: true, hits: res.hits, pending: res.pending });
}

async function handlePreferencesRoute(req: Request, p: string, deps: SpaceRouteDeps): Promise<Response | undefined> {
	if (p === "/api/preferences" && req.method === "GET") return json({ items: loadPreferences(deps.dataDir) });
	if (p === "/api/preferences" && req.method === "POST") {
		if (isAgentCaller(deps)) return json({ error: "선호 기준은 주인만 변경할 수 있어요", code: "owner_only" }, 403);
		const b = await body(req);
		if (typeof b.signal !== "string" || !b.signal.trim()) return json({ error: "선호 기준 내용이 비어 있어요" }, 400);
		if (b.weight !== undefined && (typeof b.weight !== "number" || !Number.isFinite(b.weight))) return json({ error: "선호 가중치가 올바르지 않아요" }, 400);
		if (b.pinned !== undefined && typeof b.pinned !== "boolean") return json({ error: "pinned 값이 올바르지 않아요" }, 400);
		if (b.evidence !== undefined && typeof b.evidence !== "string") return json({ error: "evidence 값이 올바르지 않아요" }, 400);
		try {
			const item = upsertPreference(deps.dataDir, {
				category: b.category as PreferenceCategory, signal: b.signal,
				...(b.pinned !== undefined ? { pinned: b.pinned } : {}),
				...(typeof b.evidence === "string" ? { evidence: b.evidence } : {}),
				...(typeof b.weight === "number" ? { weight: b.weight } : {}),
			});
			return json({ ok: true, item }, 201);
		} catch (err) {
			return json({ error: err instanceof Error ? err.message : String(err) }, 400);
		}
	}
	const m = /^\/api\/preferences\/([^/]+)$/.exec(p);
	if (!m) return undefined;
	if (req.method !== "PATCH" && req.method !== "DELETE") return undefined;
	if (isAgentCaller(deps)) return json({ error: "선호 기준은 주인만 변경할 수 있어요", code: "owner_only" }, 403);
	const id = decodeId(m[1]!);
	if (req.method === "DELETE") {
		if (!removePreference(deps.dataDir, id)) return json({ error: "선호 기준을 찾지 못했어요" }, 404);
		return json({ ok: true, id });
	}
	const b = await body(req);
	const item = updatePreference(deps.dataDir, id, {
		...(typeof b.pinned === "boolean" ? { pinned: b.pinned } : {}),
		...(typeof b.muted === "boolean" ? { muted: b.muted } : {}),
		...(typeof b.signal === "string" ? { signal: b.signal } : {}),
		...(typeof b.weight === "number" ? { weight: b.weight } : {}),
	});
	if (!item) return json({ error: "선호 기준을 찾지 못했어요" }, 404);
	return json({ ok: true, item });
}

async function handleFromReport(req: Request, deps: SpaceRouteDeps): Promise<Response> {
	const b = await body(req);
	const rawPath = pickNonEmpty(b.path);
	const rawSubtitle = typeof b.subtitle === "string" ? b.subtitle : typeof b.description === "string" ? b.description : undefined;
	let archetype: SpaceArchetype = "report";
	let title = "";
	let description: string | undefined;
	let rendered: { html: string; state: Record<string, unknown> } | undefined;
	let markdown = "";

	if (rawPath) {
		const resolved = resolveAllowed(rawPath, deps.fileRoots(), deps.listedFiles(), { noLoose: true });
		if (/\.pptx$/i.test(resolved)) {
			const preview = await previewDeck(resolved, deps.dataDir, { outlineOnly: true });
			const slides = preview.slides.map((s, idx) => ({
				id: `s-${idx + 1}`,
				layout: idx === 0 ? "cover" : "bullets",
				title: s.title,
				...(s.bullets.length ? { bullets: s.bullets } : {}),
				...(s.notes ? { notes: s.notes } : {}),
			}));
			const fallbackTitle = basename(resolved).replace(/\.pptx$/i, "").trim() || preview.slides[0]?.title || "프레젠테이션";
			title = (pickNonEmpty(b.title) || fallbackTitle).slice(0, 60);
			description = typeof b.description === "string" ? b.description : rawSubtitle;
			archetype = "deck";
			rendered = renderArchetypeSpace("deck", { title, subtitle: rawSubtitle, data: { sourcePptx: resolved, slides } });
		} else if (/\.(?:md|markdown|txt)$/i.test(resolved)) {
			if (statSync(resolved).size > SPACE_HTML_MAX) throw new SpaceError("파일 크기가 최대 용량(512KB)을 넘었어요", 413);
			markdown = readFileSync(resolved, "utf8");
		} else {
			throw new FileError("마크다운(.md), 텍스트(.txt), 또는 PPTX(.pptx) 파일만 스페이스로 만들 수 있어요", 415);
		}
	} else {
		markdown = typeof b.markdown === "string" ? b.markdown : "";
		if (Buffer.byteLength(markdown, "utf8") > SPACE_HTML_MAX) {
			throw new SpaceError("리포트 크기가 최대 용량(512KB)을 넘었어요", 413);
		}
	}

	if (!rendered) {
		if (!markdown.trim()) throw new SpaceError("리포트 마크다운 내용을 입력해 주세요", 400);
		const rawTitle = pickNonEmpty(b.title);
		const parsed = parseMarkdownToReport(markdown, {
			title: rawTitle ? rawTitle.slice(0, 60) : undefined,
			subtitle: rawSubtitle,
			author: typeof b.author === "string" ? b.author : undefined,
			date: typeof b.date === "string" ? b.date : undefined,
			theme: b.theme === "paper" ? "paper" : "clean",
		});
		title = parsed.title;
		description = typeof b.description === "string" ? b.description : parsed.subtitle;
		rendered = renderArchetypeSpace("report", { title: parsed.title, subtitle: parsed.subtitle, data: parsed.state });
	}

	const verification = verifySpaceHtml(rendered.html, rendered.state);
	if (!verification.ok) {
		return json({ error: verification.errors[0] ?? "HTML 검증에 실패했어요", verification }, 422);
	}
	const lockKey = typeof b.id === "string" && b.id.trim() ? b.id.trim() : "__create__";
	const created = await withSpaceLock(deps.dataDir, lockKey, () =>
		createSpace(deps.dataDir, {
			id: b.id, title, description, icon: b.icon, archetype, html: rendered.html,
			state: rendered.state, pinned: b.pinned, refresh: b.refresh, actor: pickActor(b.actor, deps.actor),
		}),
	);
	broadcastSpaceChanged(deps.broadcast, created.meta.id, "created");
	if (isAgentCaller(deps)) deps.onAgentSpaceTouch?.(created.meta.id);
	return json({ ok: true, meta: created.meta, state: created.state, href: created.href, verification }, 201);
}

async function handleAssetUpload(req: Request, id: string, deps: SpaceRouteDeps): Promise<Response> {
	if (!canEditSpace(deps.dataDir, id)) return json({ error: "보기 전용 공유 스페이스예요" }, 403);
	const ct = (req.headers.get("content-type") ?? "").toLowerCase();
	if (ct.includes("multipart/form-data")) {
		const entry = (await req.formData()).get("file");
		if (!(entry instanceof File)) throw new SpaceError("file 필드가 필요해요", 400);
		const bytes = new Uint8Array(await entry.arrayBuffer());
		const asset = await withSpaceLock(deps.dataDir, id, () => saveSpaceAsset(deps.dataDir, id, { name: entry.name || "asset.png", bytes, mime: entry.type || undefined }));
		return json({ ok: true, asset }, 201);
	}
	const b = await body(req);
	if (typeof b.url === "string" && b.url.trim()) {
		const asset = await withSpaceLock(deps.dataDir, id, () => importSpaceAssetFromUrl(deps.dataDir, id, { url: b.url.trim(), name: typeof b.name === "string" ? b.name : undefined }));
		return json({ ok: true, asset }, 201);
	}
	const b64 = typeof b.dataBase64 === "string" ? b.dataBase64 : "";
	if (!b64) throw new SpaceError("이미지 데이터 또는 url이 필요해요", 400);
	const asset = await withSpaceLock(deps.dataDir, id, () => saveSpaceAsset(deps.dataDir, id, { name: typeof b.name === "string" && b.name.trim() ? b.name.trim() : "asset.png", bytes: new Uint8Array(Buffer.from(b64, "base64")), mime: typeof b.mime === "string" ? b.mime : undefined }));
	return json({ ok: true, asset }, 201);
}

function serveCachedFile(req: Request, filePath: string, mime: string): Response {
	const f = Bun.file(filePath);
	const etag = `"${f.size.toString(36)}-${Math.round(f.lastModified).toString(36)}"`;
	const headers: Record<string, string> = {
		"Content-Type": mime, "X-Content-Type-Options": "nosniff",
		"Content-Security-Policy": "sandbox; default-src 'none'", "Cache-Control": "private, max-age=86400", ETag: etag,
	};
	if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
	return new Response(req.method === "HEAD" ? null : f, { status: 200, headers: { ...headers, "Content-Length": String(f.size) } });
}

async function handleSpaceSubRoute(
	req: Request,
	p: string,
	deps: SpaceRouteDeps,
): Promise<Response | undefined> {
	const method = req.method;
	const assetMatch = /^\/api\/spaces\/([^/]+)\/assets\/([^/]+)$/.exec(p);
	if (assetMatch && (method === "GET" || method === "HEAD")) {
		const id = decodeId(assetMatch[1]!);
		const file = decodeId(assetMatch[2]!);
		const found = resolveSpaceAsset(deps.dataDir, id, file);
		if (!found) return json({ error: "에셋을 찾지 못했어요" }, 404);
		return serveCachedFile(req, found.path, found.mime);
	}

	const shareMemberMatch = /^\/api\/spaces\/([^/]+)\/share\/([^/]+)$/.exec(p);
	if (shareMemberMatch && method === "DELETE") {
		if (isAgentCaller(deps)) return json({ error: "공유 설정은 주인만 변경할 수 있어요", code: "owner_only" }, 403);
		const id = decodeId(shareMemberMatch[1]!), targetUserId = decodeId(shareMemberMatch[2]!);
		const res = await removeSharedMember(deps.dataDir, { spaceId: id, targetUserId });
		broadcastSpaceChanged(deps.broadcast, id, "updated");
		return json({ ok: true, sharing: publicSharingView(res.sharing), deliveries: res.deliveries });
	}

	const convergeResolveMatch = /^\/api\/spaces\/([^/]+)\/converge\/resolve$/.exec(p);
	if (convergeResolveMatch && method === "POST") {
		if (isAgentCaller(deps)) return json({ error: "자동 반영 제안은 주인만 결정할 수 있어요", code: "owner_only" }, 403);
		const id = decodeId(convergeResolveMatch[1]!);
		const b = await body(req);
		const pendingId = typeof b.pendingId === "string" ? b.pendingId.trim() : "";
		const action = b.action === "apply" || b.action === "dismiss" ? b.action : null;
		const targetItemId = typeof b.targetItemId === "string" && b.targetItemId.trim() ? b.targetItemId.trim() : undefined;
		if (!pendingId || !action) throw new SpaceError("pendingId와 action(apply|dismiss)을 입력해 주세요", 400);
		const res = await resolvePendingConverge({
			dataDir: deps.dataDir, spaceId: id, pendingId, action, ...(targetItemId ? { targetItemId } : {}),
			actor: pickActor(b.actor, deps.actor), broadcast: deps.broadcast, onAlert: deps.onConvergeAlert,
		});
		return json(res);
	}

	const subMatch = /^\/api\/spaces\/([^/]+)(?:\/(state|history|rollback|undo|sharing|share|activity|assets|verify|action|fetch|notify))?$/.exec(p);
	if (!subMatch) return undefined;
	const id = decodeId(subMatch[1]!), sub = subMatch[2], authorKind = serverAuthorKind(deps);

	if (!sub && method === "GET") {
		const inspected = inspectSpace(deps.dataDir, id);
		if (inspected.kind === "missing") return json({ error: "스페이스를 찾지 못했어요" }, 404);
		if (inspected.kind === "corrupt") {
			return json({ error: "스페이스 파일이 손상되었어요. 히스토리에서 복원하거나 삭제할 수 있어요", corrupt: true, reason: inspected.reason }, 500);
		}
		const rawSharing = readSpaceSharing(deps.dataDir, id);
		return json({
			...inspected.detail, canUndo: canUndoSpaceState(deps.dataDir, id),
			...(rawSharing ? { sharing: publicSharingView(rawSharing), activity: rawSharing.activity } : {}),
		});
	}

	if (!sub && method === "PATCH") {
		if (!canEditSpace(deps.dataDir, id)) return json({ error: "보기 전용 공유 스페이스예요" }, 403);
		const b = await body(req);
		let verification: SpaceVerifyResult | undefined, nextHtml = b.html;
		if (typeof nextHtml === "string" && nextHtml.trim().length > 0) {
			nextHtml = repairSpaceHtml(nextHtml).html;
			verification = verifySpaceHtml(nextHtml);
			if (!verification.ok) return json({ error: verification.errors[0] ?? "HTML 검증에 실패했어요", verification }, 422);
		}
		const { updated, prepared, prepError } = await withSpaceLock(deps.dataDir, id, () => {
			if (!canEditSpace(deps.dataDir, id)) throw new SpaceError("보기 전용 공유 스페이스예요", 403);
			const next = updateSpace(deps.dataDir, id, {
				title: b.title, description: b.description, icon: b.icon, pinned: b.pinned,
				html: nextHtml, refresh: b.refresh, actor: pickActor(b.actor, deps.actor), reason: b.reason,
			});
			let prep: PreparedSpaceOp | undefined, errMsg: string | undefined;
			if (b.html !== undefined || b.title !== undefined || b.description !== undefined) {
				try {
					prep = prepareLocalUiChange(deps.dataDir, {
						spaceId: id, html: next.html, title: next.meta.title, description: next.meta.description, uiRev: next.meta.uiRev, authorKind,
						htmlChanged: typeof b.html === "string" && b.html.trim().length > 0,
					});
				} catch (err) { errMsg = err instanceof Error ? err.message : String(err); }
			}
			return { updated: next, prepared: prep, prepError: errMsg };
		});
		const sync = await deliverSyncOp(deps.dataDir, prepared, prepError);
		broadcastSpaceChanged(deps.broadcast, updated.meta.id, "updated");
		if (isAgentCaller(deps)) deps.onAgentSpaceTouch?.(updated.meta.id);
		const visual = typeof b.html === "string" && b.html.trim() ? await autoVerifyCustomSpaceVisual(deps.dataDir, updated.meta.id, { isAgent: isAgentCaller(deps), explicitVisual: typeof b.visual === "boolean" ? b.visual : undefined }) : undefined;
		return json({ ok: true, meta: updated.meta, state: updated.state, href: updated.href, ...(verification ? { verification } : {}), ...(sync !== undefined ? { sync } : {}), ...(visual ? { visual } : {}) });
	}

	if (!sub && method === "DELETE") {
		const { res, prepared, prepError } = await withSpaceLock(deps.dataDir, id, () => {
			let prep: PreparedSpaceOp | undefined, errMsg: string | undefined;
			try { prep = prepareSpaceDeleteSync(deps.dataDir, id); }
			catch (err) { errMsg = err instanceof Error ? err.message : String(err); }
			return { res: removeSpace(deps.dataDir, id), prepared: prep, prepError: errMsg };
		});
		if (!res) return json({ error: "스페이스를 찾지 못했어요" }, 404);
		const sync = await deliverSyncOp(deps.dataDir, prepared, prepError);
		broadcastSpaceChanged(deps.broadcast, res.removed, "deleted");
		return json({ ok: true, id: res.removed, removed: res.removed, removedName: res.removedName, trashId: res.removedName, ...(sync !== undefined ? { sync } : {}) });
	}

	if (sub === "state" && method === "GET") {
		const state = getSpaceState(deps.dataDir, id);
		if (!state) return json({ error: "스페이스를 찾지 못했어요" }, 404);
		return json({ state });
	}

	if (sub === "state" && method === "PATCH") {
		if (!canEditSpace(deps.dataDir, id)) return json({ error: "보기 전용 공유 스페이스예요" }, 403);
		const b = await body(req);
		const { state, meta, prevData, prepared, prepError } = await withSpaceLock(deps.dataDir, id, () => {
			if (!canEditSpace(deps.dataDir, id)) throw new SpaceError("보기 전용 공유 스페이스예요", 403);
			const existing = getSpace(deps.dataDir, id);
			const prev = existing?.state.data;
			const nextState = patchSpaceState(deps.dataDir, id, {
				baseRev: b.baseRev, set: b.set, patch: b.patch, unset: b.unset, replace: b.replace,
				appendItem: b.appendItem, upsertItem: b.upsertItem, removeItem: b.removeItem, toggleItem: b.toggleItem,
				actor: pickActor(b.actor, deps.actor),
			});
			const itemKeys = [b.appendItem, b.upsertItem, b.removeItem, b.toggleItem]
				.filter(isRecord)
				.map(op => (typeof op.listKey === "string" && op.listKey.trim() ? op.listKey.trim() : "items"));
			const combinedSet: Record<string, unknown> = { ...(isRecord(b.patch) ? b.patch : {}), ...(isRecord(b.set) ? b.set : {}) };
			for (const k of itemKeys) combinedSet[k] = nextState.data[k];
			let prep: PreparedSpaceOp | undefined, errMsg: string | undefined;
			try {
				prep = prepareLocalStateChange(deps.dataDir, {
					spaceId: id, prevData: prev, nextData: nextState.data,
					patch: {
						...(Object.keys(combinedSet).length ? { set: combinedSet } : {}),
						...(Array.isArray(b.unset) ? { unset: b.unset } : {}),
						...(isRecord(b.replace) ? { replace: b.replace } : {}),
					},
					authorKind, summary: typeof b.summary === "string" ? b.summary : undefined,
				});
			} catch (err) { errMsg = err instanceof Error ? err.message : String(err); }
			return { state: nextState, meta: existing?.meta, prevData: prev, prepared: prep, prepError: errMsg };
		});
		if (meta && !isAgentCaller(deps)) {
			try { recordSpacePreference(deps.dataDir, meta, prevData, state.data); }
			catch (err) { console.warn("space preference record failed:", err instanceof Error ? err.message : String(err)); }
		}
		const sync = await deliverSyncOp(deps.dataDir, prepared, prepError);
		broadcastSpaceState(deps.broadcast, id, state);
		if (isAgentCaller(deps)) deps.onAgentSpaceTouch?.(id);
		return json({ ok: true, state, canUndo: true, ...(sync !== undefined ? { sync } : {}) });
	}

	if (sub === "action" && method === "POST") return await handleSpaceAction(req, id, deps);

	if (sub === "undo" && method === "POST") return await handleUndoSpaceState(req, id, deps);

	if (sub === "history" && method === "GET") {
		const items = listSpaceHistory(deps.dataDir, id);
		return json({ items });
	}

	if (sub === "rollback" && method === "POST") {
		if (!canEditSpace(deps.dataDir, id)) return json({ error: "보기 전용 공유 스페이스예요" }, 403);
		const b = await body(req);
		const { rolled, uiOp, stateOp } = await withSpaceLock(deps.dataDir, id, () => {
			if (!canEditSpace(deps.dataDir, id)) throw new SpaceError("보기 전용 공유 스페이스예요", 403);
			const prevData = getSpaceState(deps.dataDir, id)?.data;
			const next = rollbackSpace(deps.dataDir, id, b.snapId, pickActor(b.actor, deps.actor));
			let preparedUi: PreparedSpaceOp | undefined, preparedState: PreparedSpaceOp | undefined;
			try {
				preparedUi = prepareLocalUiChange(deps.dataDir, {
					spaceId: id, html: next.html, title: next.meta.title, description: next.meta.description, uiRev: next.meta.uiRev, authorKind, htmlChanged: false,
				});
			} catch (err) { console.warn("space rollback ui sync prep failed:", err instanceof Error ? err.message : String(err)); }
			try {
				preparedState = prepareLocalStateChange(deps.dataDir, {
					spaceId: id, prevData, nextData: next.state.data, patch: { replace: next.state.data }, authorKind, summary: "스냅샷으로 복원",
				});
			} catch (err) { console.warn("space rollback state sync prep failed:", err instanceof Error ? err.message : String(err)); }
			return { rolled: next, uiOp: preparedUi, stateOp: preparedState };
		});
		if (uiOp) await deliverSyncOp(deps.dataDir, uiOp, undefined);
		if (stateOp) await deliverSyncOp(deps.dataDir, stateOp, undefined);
		broadcastSpaceChanged(deps.broadcast, rolled.meta.id, "rollback");
		broadcastSpaceState(deps.broadcast, rolled.meta.id, rolled.state);
		return json({ ok: true, meta: rolled.meta, state: rolled.state, href: rolled.href });
	}

	if (sub === "sharing" && method === "GET") {
		if (!getSpace(deps.dataDir, id)) return json({ error: "스페이스를 찾지 못했어요" }, 404);
		const raw = readSpaceSharing(deps.dataDir, id);
		return json({ shared: Boolean(raw), sharing: raw ? publicSharingView(raw) : null, activity: raw ? raw.activity : [] });
	}

	if (sub === "share" && method === "POST") {
		if (isAgentCaller(deps)) return json({ error: "공유 설정은 주인만 변경할 수 있어요", code: "owner_only" }, 403);
		const b = await body(req);
		const contactId = typeof b.contactId === "string" ? b.contactId.trim() : "";
		if (!contactId) throw new SpaceError("공유할 연락처 ID를 입력해 주세요", 400);
		const res = await shareSpaceWithContact(deps.dataDir, { spaceId: id, contactId, role: b.role === "viewer" ? "viewer" : "editor" });
		broadcastSpaceChanged(deps.broadcast, id, "updated");
		return json({ ok: true, sharing: publicSharingView(res.sharing), delivery: res.delivery });
	}

	if (sub === "activity" && method === "GET") {
		if (!getSpace(deps.dataDir, id)) return json({ error: "스페이스를 찾지 못했어요" }, 404);
		const raw = readSpaceSharing(deps.dataDir, id);
		return json({ items: raw ? [...raw.activity].reverse() : [] });
	}

	if (sub === "notify" && method === "POST") {
		const space = getSpace(deps.dataDir, id);
		if (!space) return json({ error: "스페이스를 찾지 못했어요" }, 404);
		if (!canEditSpace(deps.dataDir, id)) return json({ error: "보기 전용 공유 스페이스예요" }, 403);
		const b = await body(req);
		const res = await broadcastSpaceAlert(deps.dataDir, { spaceId: id, title: typeof b.title === "string" && b.title.trim() ? b.title : space.meta.title, body: typeof b.body === "string" ? b.body : "", alertKey: typeof b.key === "string" ? b.key : undefined, authorKind });
		return json({ ok: true, sent: res.sent, ...(res.opId ? { opId: res.opId } : {}) });
	}
	if (sub === "assets" && method === "POST") return await handleAssetUpload(req, id, deps);
	if (sub === "fetch" && method === "POST") {
		const b = await body(req);
		return json(await fetchSpaceExternalData(deps.dataDir, id, { url: String(b.url ?? ""), accept: typeof b.accept === "string" ? b.accept : undefined, timeoutMs: typeof b.timeoutMs === "number" ? b.timeoutMs : undefined }));
	}
	if (sub === "verify" && method === "POST") {
		const space = getSpace(deps.dataDir, id);
		if (!space) return json({ error: "스페이스를 찾지 못했어요" }, 404);
		const b = await body(req).catch(() => ({} as Record<string, unknown>));
		const staticRes = verifySpaceHtml(space.html, space.state.data);
		const visualRes = b.visual !== false ? await verifySpaceVisual(deps.dataDir, id, { theme: typeof b.theme === "string" ? b.theme : undefined, timeoutMs: typeof b.timeoutMs === "number" ? b.timeoutMs : undefined }) : undefined;
		return json({ ok: staticRes.ok && (!visualRes || visualRes.ok), static: staticRes, ...(visualRes ? { visual: visualRes } : {}) });
	}

	return undefined;
}

export async function routeSpaces(req: Request, url: URL, deps: SpaceRouteDeps): Promise<Response | undefined> {
	const p = url.pathname;
	const method = req.method;

	try {
		const pageMatch = p.startsWith(`${SPACE_ROUTE_ROOT}/`)
			? new RegExp(`^${SPACE_ROUTE_ROOT}/([^/]+)/?$`).exec(p)
			: null;
		if (pageMatch && (method === "GET" || method === "HEAD")) {
			const id = decodeId(pageMatch[1]!);
			return serveSpace(req, deps.dataDir, id, {
				pick: url.searchParams.get("pick") === "1",
				pickNonce: url.searchParams.get("pickNonce") || undefined,
				theme: url.searchParams.get("theme") ?? undefined,
				print: url.searchParams.get("print") === "1",
				readOnly: !canEditSpace(deps.dataDir, id),
			});
		}

		if (p === "/api/spaces" && method === "GET") {
			if (deps.triggerSync) {
				const syncTask = Promise.resolve(deps.triggerSync()).catch(err => { console.warn("spaces sync trigger failed:", err instanceof Error ? err.message : String(err)); return false; });
				if (url.searchParams.get("sync") === "1") await Promise.race([syncTask, new Promise<void>(r => setTimeout(r, 3_000))]);
			}
			const { spaces, errors } = loadSpaces(deps.dataDir);
			return json({ items: spaces.map(s => { const shared = sharedSummaryOf(deps.dataDir, s.id); return shared ? { ...s, shared } : s; }), errors });
		}
		if (p === "/api/spaces/sync" && method === "POST") {
			const synced = deps.triggerSync
				? Boolean(await Promise.race([Promise.resolve(deps.triggerSync()).catch(err => { console.warn("spaces manual sync failed:", err instanceof Error ? err.message : String(err)); return false; }), new Promise<boolean>(r => setTimeout(() => r(false), 4_000))]))
				: false;
			return json({ ok: true, synced });
		}

		const prefRes = await handlePreferencesRoute(req, p, deps);
		if (prefRes) return prefRes;

		if (p === "/api/spaces" && method === "POST") return await handleCreateSpace(req, deps);
		if (p === "/api/spaces/smart-create" && method === "POST") return await handleSmartCreateSpace(req, deps);
		if (p === "/api/spaces/converge" && method === "POST") return await handleConvergeSpaces(req, deps);
		if (p === "/api/spaces/ambient/stats" && method === "GET") return json(getAmbientStats());
		if (p === "/api/spaces/archetypes" && method === "GET") {
			return json({ items: ARCHETYPE_CATALOG, archetypes: ARCHETYPE_CATALOG, studioKit: STUDIO_KIT_SPEC });
		}

		if (p === "/api/spaces/restore" && method === "POST") {
			const b = await body(req);
			const removedName = pickNonEmpty(b.removedName) || pickNonEmpty(b.trashId) || pickNonEmpty(b.backupId);
			if (!removedName) throw new SpaceError("복원할 스페이스 이름이 필요해요", 400);
			const restored = await withSpaceLock(deps.dataDir, `restore:${removedName}`, () =>
				restoreRemovedSpace(deps.dataDir, removedName),
			);
			broadcastSpaceChanged(deps.broadcast, restored.meta.id, "created");
			return json({ ok: true, meta: restored.meta, state: restored.state, href: restored.href }, 201);
		}

		if (p === "/api/spaces/verify" && method === "POST") {
			const b = await body(req);
			if (typeof b.html !== "string" || !b.html.trim()) throw new SpaceError("검증할 HTML 내용을 입력해 주세요", 400);
			const verification = verifySpaceHtml(b.html, isRecord(b.state) ? b.state : undefined);
			return json({ ok: verification.ok, static: verification, verification });
		}

		if (p === "/api/spaces/from-report" && method === "POST") return await handleFromReport(req, deps);

		if (p === "/api/spaces/context" && method === "POST") {
			const b = await body(req);
			const query = typeof b.query === "string" ? b.query.trim() : "";
			if (!query) throw new SpaceError("컨텍스트를 수집할 query를 입력해 주세요", 400);
			const target = typeof b.target === "string" && b.target.trim() ? b.target.trim() : undefined;
			const messages = target && deps.historyOf ? deps.historyOf(target, 30) : Array.isArray(b.messages) ? b.messages : undefined;
			const ledgerItems = deps.ledgerItems ? deps.ledgerItems() : undefined;
			const maxChars = typeof b.maxChars === "number" && Number.isFinite(b.maxChars) ? b.maxChars : undefined;
			return json(gatherSpaceContext({ dataDir: deps.dataDir, query, convTarget: target, messages, ledgerItems, maxChars }));
		}

		if (p === "/api/spaces/proactive" && method === "GET") {
			const mode = url.searchParams.get("mode")?.trim(), target = url.searchParams.get("target")?.trim() || undefined, all = url.searchParams.get("all") === "1";
			const promotion = mode !== "followups" && target && deps.historyOf ? detectPromotion({ dataDir: deps.dataDir, conv: target, messages: deps.historyOf(target, 20) }) : null;
			const followups = mode === "promotion" ? [] : listFollowups(deps.dataDir, undefined, { ignoreQuiet: all });
			return json({ promotion, followups });
		}

		if (p === "/api/spaces/proactive/dismiss" && method === "POST") {
			const b = await body(req), key = typeof b.key === "string" ? b.key.trim() : "";
			if (!key) throw new SpaceError("숨길 항목 key를 입력해 주세요", 400);
			const snoozeHours = typeof b.snoozeHours === "number" && Number.isFinite(b.snoozeHours) && b.snoozeHours > 0 ? b.snoozeHours : undefined;
			dismissProactive(deps.dataDir, key, snoozeHours);
			return json({ ok: true });
		}

		if (p === "/api/spaces/from-canvas" && method === "POST") {
			const b = await body(req), rawPath = typeof b.path === "string" ? b.path : "";
			const resolved = resolveAllowed(rawPath, deps.fileRoots(), deps.listedFiles(), { noLoose: true });
			if (!/\.html?$/i.test(resolved)) throw new FileError("HTML 파일만 스페이스로 만들 수 있어요", 415);
			if (statSync(resolved).size > SPACE_HTML_MAX) throw new SpaceError("HTML 크기가 최대 용량(512KB)을 넘었어요", 413);
			const html = readFileSync(resolved, "utf8");
			const verification = verifySpaceHtml(html);
			if (!verification.ok) return json({ error: verification.errors[0] ?? "HTML 검증에 실패했어요", verification }, 422);
			const title = typeof b.title === "string" && b.title.trim() ? b.title : titleFromCanvas(html, resolved);
			const lockKey = typeof b.id === "string" && b.id.trim() ? b.id.trim() : "__create__";
			const created = await withSpaceLock(deps.dataDir, lockKey, () =>
				createSpace(deps.dataDir, {
					id: b.id, title, description: b.description, icon: b.icon, html, pinned: b.pinned,
					refresh: b.refresh, sourceCanvas: resolved, actor: pickActor(b.actor, deps.actor),
				}),
			);
			broadcastSpaceChanged(deps.broadcast, created.meta.id, "created");
			if (isAgentCaller(deps)) deps.onAgentSpaceTouch?.(created.meta.id);
			return json({ ok: true, meta: created.meta, state: created.state, href: created.href, verification }, 201);
		}

		return await handleSpaceSubRoute(req, p, deps);
	} catch (err) {
		if (err instanceof SpaceConflictError) return json({ error: err.message, conflict: true, current: err.current }, 409);
		if (err instanceof SpaceError) return json({ error: err.message }, err.status);
		if (err instanceof FileError) return json({ error: err.message }, err.status);
		if (err instanceof BodyError) return json({ error: err.message }, 400);
		throw err;
	}
}

export async function routeVisualPreview(req: Request, url: URL, deps: VisualPreviewDeps): Promise<Response | undefined> {
	const p = url.pathname, method = req.method;
	try {
		if (p === "/api/deck/preview" && method === "GET") {
			const resolved = resolveAllowed(url.searchParams.get("path") ?? "", deps.fileRoots(), deps.listedFiles());
			if (!/\.pptx$/i.test(resolved)) throw new FileError("PPTX 파일만 미리볼 수 있어요", 415);
			const outlineOnly = url.searchParams.get("outline") === "1" || url.searchParams.get("meta") === "1";
			return json({ ok: true, ...(await previewDeck(resolved, deps.dataDir, { outlineOnly })) });
		}

		if ((p === "/api/deck/thumb" || p === "/api/deck/slide") && (method === "GET" || method === "HEAD")) {
			let key = url.searchParams.get("key") ?? "";
			const rawPath = url.searchParams.get("path") ?? "", idx = Number(url.searchParams.get("slide") ?? url.searchParams.get("page") ?? "1");
			if (!key && rawPath) {
				const resolved = resolveAllowed(rawPath, deps.fileRoots(), deps.listedFiles());
				if (/\.pptx$/i.test(resolved)) key = (await previewDeck(resolved, deps.dataDir)).key;
				else if (/\.pdf$/i.test(resolved)) key = (await renderPdfPages(resolved, deps.dataDir)).key;
				else throw new FileError("PPTX 또는 PDF 파일만 슬라이드 이미지로 볼 수 있어요", 415);
			}
			const found = await getDeckSlideImage(deps.dataDir, key, idx, { thumb: p === "/api/deck/thumb" });
			if (!found) return json({ error: "슬라이드 이미지를 찾지 못했어요" }, 404);
			return serveCachedFile(req, found.path, found.mime);
		}

		if (p === "/api/doc/pages" && method === "GET") {
			const resolved = resolveAllowed(url.searchParams.get("path") ?? "", deps.fileRoots(), deps.listedFiles());
			if (!/\.pdf$/i.test(resolved)) throw new FileError("PDF 파일만 페이지별로 미리볼 수 있어요", 415);
			const maxPagesRaw = Number(url.searchParams.get("maxPages") ?? 40);
			const maxPages = Number.isFinite(maxPagesRaw) && maxPagesRaw > 0 ? maxPagesRaw : 40;
			const result = await renderPdfPages(resolved, deps.dataDir, { maxPages });
			return json(result, result.ok ? 200 : 503);
		}

		if (p === "/api/visual/verify" && method === "POST") {
			const b = await body(req);
			const timeoutMs = typeof b.timeoutMs === "number" && Number.isFinite(b.timeoutMs) ? b.timeoutMs : undefined;
			if (typeof b.spaceId === "string" && b.spaceId.trim()) {
				return json(await verifySpaceVisual(deps.dataDir, b.spaceId.trim(), { theme: typeof b.theme === "string" ? b.theme : undefined, timeoutMs }));
			}
			if (typeof b.path === "string" && b.path.trim()) {
				const resolved = resolveAllowed(b.path.trim(), deps.fileRoots(), deps.listedFiles(), { noLoose: true });
				if (!/\.html?$/i.test(resolved)) throw new FileError("HTML 파일만 시각 검증할 수 있어요", 415);
				return json(await verifyVisualUrl(resolved, { timeoutMs }));
			}
			throw new SpaceError("spaceId 또는 path가 필요해요", 400);
		}

		return undefined;
	} catch (err) {
		if (err instanceof SpaceError) return json({ error: err.message }, err.status);
		if (err instanceof FileError) return json({ error: err.message }, err.status);
		if (err instanceof BodyError) return json({ error: err.message }, 400);
		throw err;
	}
}
