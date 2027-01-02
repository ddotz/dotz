// HTTP routes of models, runtimes, accounts, providers, activity and commands (the middle part of the route chain). Split out of main.ts.
import { ContextLimitError, DATA_DIR, lanesModel, log, orchestratorModel, parseSelector, selectorOf, updateModels } from "./config.ts";
import { commandGate, compactTarget, ControlError, contextView, setContextModel, ForceRequired, modelsView, providersView, requestGatewayRestart, runCommand, setFallback, setModel, setModelBinding, VerifyRequired } from "./control.ts";
import { defaultForRole } from "./role-defaults.ts";
import { runtimeSupportsModel } from "./runtime/index.ts";
import { subagentDetail, subagentLists, transcriptPage } from "./activity.ts";
import { activityItems } from "./events.ts";
import { msg } from "./i18n.ts";
import { lanes } from "./lanes.ts";
import { checkNow as checkAccountNow } from "./account-rules.ts";
import { accountsRoute } from "./accounts-api.ts";
import { applyModelChange, cancelByOwner, main as mainOrch, orch, orchestratorPid, restart as restartOrchestrator, resumeNow } from "./orchestrator.ts";
import { convs } from "./convsessions.ts";
import { stopAnswer } from "./ownerstop.ts";
import { anthropicUsage, cancelLogin, completeLogin, forgetAccountUsage, LoginBusy, loginStatus, logoutProvider, quota, refreshQuota, saveProviderKey, startLogin } from "./providers.ts";
import { featureCatalog } from "./features.ts";
import { mailboxRoute } from "./routes-mailbox.ts";
import { harnessGraph, readHarnessFile } from "./harness.ts";
import { accountHarnesses, detectAll, lastReport, LOGIN_REFUSAL, loginView, refusalFor, RUNTIME_IDS, runtimesView, startVerify, UseRefused, useRuntime, verifyState, type UseRole } from "./runtime/verify.ts";
import { parseRuntimeId, runtimeIdOf } from "./runtime/runtime-id.ts";
import { usesOmo, usesOmp } from "./credential-stores.ts";
import { useOmpReset } from "./omp-reset.ts";
import { json, body, terminals, BodyError } from "./routes-util.ts";
import { useClaudeReset } from "./claude-reset.ts";
import { checkUsageLimit, restartChecked } from "./limit-lift.ts";
import { liftAfterReset } from "./limit-peer.ts";
import { useResetCredit } from "./codex-usage.ts";
import { budgetSettings, deleteAdminKey, monthlyLimitOf, saveAdminKey, saveMonthlyLimit } from "./api-budget.ts";
import { postSettings, savePostSettings } from "./discord-post.ts";
import { discordConnectionRoute } from "./discord-connection.ts";
import { messengersRoute } from "./messengers-api.ts";
import { onboardingRoute } from "./onboarding.ts";
import { introOf, setIntro } from "../firstrun/first-run.ts";
import { convOfTarget, grantExpensive, isAgentRequest, isGrantKey, ownerGate } from "./model-guard.ts";
import { apiKeysAllowed, setApiKeysAllowed } from "./apikey-policy.ts";
import { applyFix } from "./usage-fix.ts";
import { routeSkillPacks } from "./skill-packs-api.ts";
import { routeProjectStructure } from "./project-structure.ts";

async function routeModelsAndRuntimes(req: Request, url: URL, parts: string[], fail: (error: unknown) => Response): Promise<Response | undefined> {
	if (req.method === "GET" && url.pathname === "/api/models") return json(await modelsView(url.searchParams.get("refresh") === "1"));
	if (req.method === "PUT" && url.pathname === "/api/models/binding") {
		if (isAgentRequest(req)) return json({ error: "only the owner can change model bindings" }, 403);
		const b = await body(req);
		try {
			return json(await setModelBinding(String(b.model ?? ""), {
				...(b.runtime !== undefined ? { runtime: b.runtime === null ? null : String(b.runtime) } : {}),
				...(typeof b.pinned === "boolean" ? { pinned: b.pinned } : {}),
			}));
		} catch (error) {
			return fail(error);
		}
	}
	if (req.method === "PUT" && url.pathname === "/api/models") {
		const b = await body(req);
		try {
			const target = String(b.target ?? "");
			if (target === "replies") return json(await (await import("./reply-model-choices.ts")).setReplyDefault(String(b.model ?? "")));
			const hasModelChange = Boolean(b.model || b.thinking || b.runtime);
			const gate = hasModelChange ? ownerGate(isAgentRequest(req), { conv: convOfTarget(target), model: b.model ? String(b.model) : undefined, thinking: b.thinking ? String(b.thinking) : undefined, runtime: b.runtime ? String(b.runtime) : undefined }, b.owner_message) : undefined;
			if (gate && "denied" in gate) return json({ error: gate.denied, owner_message_required: true }, 403);
			const changed = hasModelChange ? await setModel(target, b.model ? String(b.model) : undefined, b.thinking ? String(b.thinking) : undefined, b.force === true, gate && "by" in gate ? gate.by : undefined, b.runtime ? String(b.runtime) : undefined) : undefined;
			if (target === "orchestrator" && changed) void refreshQuota().catch(e => log(`usage refresh failed: ${(e as Error).message}`));
			const fb = Array.isArray(b.fallback) ? await setFallback(target, b.fallback) : undefined;
			if (!changed && !fb) return fail(new ControlError("model, thinking, runtime or fallback required"));
			return json({ ...(changed ?? { ok: true, target, applied: fb!.applied, note: fb!.note }), ...(fb ? { fallback: fb.chain } : {}) });
		} catch (error) {
			return fail(error);
		}
	}
	if (req.method === "PUT" && url.pathname === "/api/fallbacks") {
		const b = await body(req);
		try {
			return json(await setFallback(String(b.target ?? ""), Array.isArray(b.chain) ? b.chain : []));
		} catch (error) {
			return fail(error);
		}
	}
	if (parts[0] === "api" && parts[1] === "runtimes") {
		if (req.method === "GET" && parts.length === 2) return json(await runtimesView(url.searchParams.get("refresh") === "1"));
		const id = parts[2];
		if (!RUNTIME_IDS.includes(id as never)) return json({ error: `알 수 없는 작업 프로그램이에요: ${id}` }, 404);
		if (req.method === "GET" && parts.length === 3) {
			const detected = (await detectAll()).find(d => d.id === id);
			const login = await loginView(id as never, false);
			const report = lastReport(id);
			const refusal = refusalFor(id, detected, report, login);
			return json({ id, version: detected?.version ?? null, login, report: report ?? null, state: verifyState(id) ?? null, switchable: !refusal, refusal: refusal ?? null });
		}
		if (req.method === "GET" && parts[3] === "login" && parts.length === 4) return json(await loginView(id as never));
		if (req.method === "POST" && parts[3] === "verify" && parts.length === 4) {
			const b = await body(req);
			if (b.real !== true) return json({ error: "a runtime check starts real paid sessions: send {\"real\": true} to run it", report: lastReport(id) ?? null }, 400);
			const login = await loginView(id as never);
			if (login.checked && !login.ready) return json({ error: LOGIN_REFUSAL, login_required: true, command: login.command, runtime: id }, 409);
			return json({ ok: true, state: startVerify(id as never, { real: true, ...(b.model ? { model: String(b.model) } : {}) }) }, 202);
		}
		if (req.method === "POST" && parts[3] === "use" && parts.length === 4) {
			if (isAgentRequest(req)) return json({ error: "only the owner can switch runtimes" }, 403);
			if (!parseRuntimeId(id)) return json({ error: `알 수 없는 작업 프로그램이에요: ${id}` }, 400);
			const b = await body(req);
			const roles = (Array.isArray(b.roles) ? b.roles : ["orchestrator", "lanes"]).map(String) as UseRole[];
			const prevOrchRt = runtimeIdOf("orchestrator");
			if (roles.includes("orchestrator") && prevOrchRt !== id && orchestratorPid() !== undefined && orch.ctx.tokens >= 30_000 && b.force !== true) {
				return fail(new ForceRequired(`The orchestrator is running with a context of ${orch.ctx.tokens.toLocaleString()} tokens. Switching its runtime starts its prompt cache over, so the next turn re-writes that whole context into the cache (about 2x the input price). Nothing was changed. To confirm, repeat the request with "force": true.`, orch.ctx.tokens));
			}
			try {
				const done = await useRuntime(id, roles);
				log(`runtime ${id} selected for ${done.join(", ")}`);
				if (done.includes("orchestrator") && !runtimeSupportsModel(id, selectorOf(orchestratorModel()))) {
					updateModels("orchestrator", parseSelector(defaultForRole("primary", "orchestrator", id)));
				}
				if (done.includes("lanes") && !runtimeSupportsModel(id, selectorOf(lanesModel()))) {
					updateModels("lanes", parseSelector(defaultForRole("primary", "lane", id)));
				}
				if (done.includes("orchestrator")) {
					applyModelChange();
					convs.followMain(prevOrchRt !== id);
				}
				return json({ ok: true, runtime: id, roles: done, applies: "게이트웨이 재시작 없이 바로 적용했어요. 실행 중인 세션은 현재 턴이 끝나면 새 작업 프로그램으로 이어가요." });
			} catch (error) {
				if (error instanceof UseRefused) return json({ error: error.message, runtime: id }, 409);
				throw error;
			}
		}
	}
	if (req.method === "GET" && url.pathname === "/api/context") return json(contextView());
	if (req.method === "PUT" && url.pathname === "/api/context/model") {
		const b = await body(req);
		const val = (v: unknown) => (v === null || v === undefined || v === "" ? null : (v as number));
		try {
			const saved = setContextModel(String(b.model ?? ""), { window: val(b.window), compact_at: val(b.compact_at) });
			return json({ ok: true, saved, ...contextView() });
		} catch (error) {
			if (error instanceof ContextLimitError) return json({ error: error.message }, 400);
			throw error;
		}
	}
	if (req.method === "POST" && url.pathname === "/api/compact") {
		try {
			const r = compactTarget(String((await body(req)).target ?? ""));
			return json({ ok: true, target: r.target, state: r.compaction.state, message: r.message });
		} catch (error) {
			return fail(error);
		}
	}
}

export async function routeSettings(req: Request, url: URL, parts: string[]): Promise<Response | undefined> {
	if (url.pathname.startsWith("/api/mailbox/")) return mailboxRoute(req, url);
	const onboarding = await onboardingRoute(req, url);
	if (onboarding) return onboarding;
	// Whether the app tour was seen (docs/web-onboarding.md): the marker's intro, "seen" for an install that has no marker.
	if (url.pathname === "/api/intro") {
		if (req.method === "GET") return json({ intro: introOf(DATA_DIR) });
		if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
		const b = await body(req);
		if (b.intro !== "seen" && b.intro !== "pending") return json({ error: "intro must be seen or pending" }, 400);
		setIntro(DATA_DIR, b.intro);
		return json({ intro: introOf(DATA_DIR) });
	}
	const fail = (error: unknown) =>
		error instanceof VerifyRequired
			? json({ error: error.message, verify_required: true, login_required: error.loginRequired, runtime: error.runtime, ...(error.command ? { command: error.command } : {}) }, error.status)
			: error instanceof ForceRequired
			? json({ error: error.message, requires_force: true, context_tokens: error.contextTokens }, error.status)
			: error instanceof LoginBusy
			? json({ error: error.message, pending: error.pending }, error.status)
			: json({ error: (error as Error).message }, error instanceof ControlError ? error.status : 400);
	if (req.method === "GET" && parts[0] === "api" && parts[1] === "harness") {
		try {
			if (parts.length === 2) return json(await harnessGraph({ terminals: terminals.size }));
			if (parts[2] === "file" && parts.length > 3) return json(readHarnessFile(decodeURIComponent(parts.slice(3).join("/"))));
		} catch (error) {
			return fail(error);
		}
	}
	if (req.method === "GET" && parts[0] === "api" && parts[1] === "features" && parts.length === 2) {
		try {
			return json(await featureCatalog());
		} catch (error) {
			return fail(error);
		}
	}
	const messengers = await messengersRoute(req, url, parts);
	if (messengers) return messengers;
	const sp = await routeSkillPacks(req, url);
	if (sp) return sp;
	const ps = routeProjectStructure(req, url);
	if (ps) return ps;
	const mr = await routeModelsAndRuntimes(req, url, parts, fail);
	if (mr) return mr;
	// The dotz extension asks at the start of every turn which account to pin in its own process (extension/index.ts followAccount).
	const accountsResponse = await accountsRoute(req, url);
	if (accountsResponse) return accountsResponse;
	if (req.method === "POST" && url.pathname === "/api/accounts/check") {
		try {
			return json({ ok: true, ...(await checkAccountNow()) });
		} catch (error) {
			return fail(error);
		}
	}
	if (req.method === "GET" && url.pathname === "/api/subagents") return json({ sources: subagentLists() });
	if (req.method === "GET" && parts[0] === "api" && parts[1] === "subagents" && parts.length === 3) {
		const source = url.searchParams.get("source") ?? "orchestrator";
		// An OmO process's workers are read from its task store, which its session file locates.
		const sessionFile = source === "orchestrator" ? orch.sessionFile : source.startsWith("lane:") ? lanes.get(source.slice(5))?.sessionFile : undefined;
		const detail = await subagentDetail(source, decodeURIComponent(parts[2]), sessionFile);
		return detail ? json(detail) : json({ error: msg().refuse.subagentGone }, 404);
	}
	if (req.method === "GET" && url.pathname === "/api/activity") {
		const source = url.searchParams.get("source") ?? "orchestrator";
		if (source !== "orchestrator" && !source.startsWith("lane:")) return json({ error: "source must be orchestrator or lane:<name>" }, 400);
		const limit = Number(url.searchParams.get("limit") ?? 300) || 300;
		const before = url.searchParams.get("before") || undefined;
		const lane = source.startsWith("lane:") ? lanes.get(source.slice(5)) : undefined;
		const file = source === "orchestrator" ? orch.sessionFile : lane?.sessionFile;
		// Older pages ("load more" in the terminal view) come from the saved session transcript.
		if (before) return json({ source, history: true, ...(await transcriptPage(file, limit, before)) });
		// The live buffer is memory only (300 items, empty after a gateway restart): the transcript fills in everything
		// older than it, for the orchestrator and lanes alike, so the view survives restarts and can page back with `before`.
		const live = activityItems(source, limit);
		if (!file) return json({ source, items: live, more: false });
		if (live.length >= limit) return json({ source, items: live, more: true });
		const page = await transcriptPage(file, limit - live.length, live[0]?.ts);
		return json({ source, history: page.items.length > 0, items: [...page.items, ...live], more: page.more });
	}
	if (req.method === "GET" && url.pathname === "/api/quota") return json(await (url.searchParams.has("fresh") ? refreshQuota() : quota()));
	if (url.pathname === "/api/guard/allow-api-key" && (req.method === "GET" || req.method === "PUT")) {
		if (req.method === "GET") return json({ allow: apiKeysAllowed() });
		if (isAgentRequest(req)) return json({ error: "only the owner can change guard.allow_api_key" }, 403);
		const b = await body(req);
		if (typeof b.allow !== "boolean") return json({ error: "allow must be true or false" }, 400);
		if (b.allow && b.confirm !== true) return json({ error: "turning API keys on needs confirm: true", confirm_required: true }, 400);
		setApiKeysAllowed(b.allow);
		log(`guard.allow_api_key set to ${b.allow} by the owner`);
		return json({ allow: apiKeysAllowed() });
	}
	// One fix the usage screen listed, applied on the owner's press (hub/usage-fix.ts); the screen reads the usage again after it.
	if (req.method === "POST" && url.pathname === "/api/usage/fix") {
		const r = await applyFix(req, await body(req));
		if (r.status === 200) void refreshQuota().catch(e => log(`usage refresh failed: ${(e as Error).message}`));
		return json(r.body, r.status);
	}
	// Spends one 리셋권, only with confirm: true from the usage screen's confirm step: Codex (hub/codex-usage.ts), or with provider
	// "anthropic" a Claude account's (hub/claude-reset.ts); then the usage is read again.
	if (req.method === "POST" && url.pathname === "/api/quota/reset-credit") {
		const b = await body(req);
		const claude = b?.provider === "anthropic";
		const viaOmp = claude && !usesOmo() && usesOmp();
		const r = await (viaOmp ? useOmpReset(b, account => liftAfterReset(account)) : claude ? useClaudeReset(b, undefined, account => liftAfterReset(account)) : useResetCredit(b));
		if (claude && typeof b.account === "string") forgetAccountUsage(b.account);
		const reread = viaOmp && r.status === 200 ? anthropicUsage("orchestrator", true).then(() => undefined) : Promise.resolve();
		if (r.status === 200) void reread.then(() => refreshQuota()).catch(e => log(`usage refresh failed: ${(e as Error).message}`));
		return json(r.body, r.status);
	}
	// The monthly API limit and the admin key behind the usage screen's spend figure (hub/api-budget.ts): the key is never returned, only its mask.
	if (url.pathname === "/api/api-budget" && (req.method === "GET" || req.method === "PUT")) {
		try {
			if (req.method === "PUT") {
				const b = await body(req);
				// All or nothing: the limit is checked first and written only after the key is accepted, so an error never leaves half a save.
				if ("monthly_usd" in b) monthlyLimitOf(b.monthly_usd);
				if (b.clear_admin_key === true) deleteAdminKey();
				else if (typeof b.admin_key === "string" && b.admin_key.trim()) await saveAdminKey(b.admin_key);
				if ("monthly_usd" in b) saveMonthlyLimit(b.monthly_usd);
			}
			return json(budgetSettings());
		} catch (error) {
			return fail(error);
		}
	}
	// Which conversations also go to Discord (hub/discord-post.ts); the web always gets everything. PUT and PATCH both merge the given booleans.
	if (url.pathname === "/api/discord/post" && (req.method === "GET" || req.method === "PUT" || req.method === "PATCH")) {
		if (req.method === "GET") return json(postSettings());
		try {
			return json(savePostSettings((await body(req)) as Record<string, unknown>));
		} catch (error) {
			return json({ error: String((error as Error).message ?? error) }, 400);
		}
	}
	// The bot connection (token, server, owner): hub/discord-connection.ts. The UI restarts the gateway with POST /api/update/restart.
	if (url.pathname.startsWith("/api/discord/connection")) {
		const r = await discordConnectionRoute(req, url);
		if (r) return r;
	}
	if (req.method === "POST" && url.pathname === "/api/command") {
		const b = await body(req), text = String(b.text ?? "").trim();
		if (!text) return json({ error: "text required" }, 400);
		try {
			const line = /^[/!]/.test(text) ? text : `/${text}`, from = typeof b.from === "string" ? b.from : undefined;
			const gate = commandGate(line, from, isAgentRequest(req), b.owner_message);
			if ("denied" in gate) return json({ error: gate.denied, owner_message_required: true }, 403);
			const card = await runCommand(line, from, gate.by);
			return card.tone === "err" ? json({ error: card.note ?? card.title, output: card.text, card }, 400) : json({ ok: true, output: card.text, card });
		} catch (error) {
			return fail(error);
		}
	}
	if (req.method === "POST" && url.pathname === "/api/expensive-grant") {
		const b = await body(req), conversation = String(b.conversation ?? "main");
		if (!isGrantKey(conversation)) return json({ error: "conversation must be main, ch:<id> or lane:<name>" }, 400);
		const gate = ownerGate(isAgentRequest(req), { conv: convOfTarget(conversation), expensive: true }, b.owner_message);
		if ("denied" in gate) return json({ error: gate.denied, owner_message_required: true }, 403);
		return json({ ok: true, conversation, ...grantExpensive(conversation, gate.by) });
	}
	if (parts[0] === "api" && parts[1] === "providers") {
		try {
			if (req.method === "GET" && parts.length === 2) return json({ ...(await providersView()), harnesses: await accountHarnesses() });
			if (req.method === "POST" && parts.length === 2) {
				const b = await body(req);
				const provider = String(b.provider ?? "").trim();
				return json({ ok: true, provider, masked: await saveProviderKey(provider, String(b.key ?? "")) });
			}
			if (req.method === "DELETE" && parts.length === 3) {
				await logoutProvider(decodeURIComponent(parts[2]));
				return json({ ok: true });
			}
			if (parts.length >= 4 && parts[3] === "login") {
				const provider = decodeURIComponent(parts[2]);
				if (req.method === "POST" && parts.length === 4) {
					const b = await body(req);
					return json({ ok: true, ...(await startLogin(provider, b.pending === "resume" || b.pending === "restart" ? b.pending : undefined, b.via === "omo" || b.via === "omp" ? b.via : undefined)) });
				}
				if (req.method === "POST" && parts.length === 5 && parts[4] === "complete") {
					const b = await body(req);
					return json({ ok: true, ...(await completeLogin(provider, String(b.login_id ?? ""), String(b.code ?? ""))) });
				}
				if (req.method === "GET" && parts.length === 4) return json(loginStatus(provider, url.searchParams.get("login_id") ?? ""));
				if (req.method === "DELETE" && parts.length === 4) {
					await cancelLogin(provider);
					return json({ ok: true });
				}
			}
			if (req.method === "POST" && parts.length === 4 && parts[3] === "logout") {
				await logoutProvider(decodeURIComponent(parts[2]));
				return json({ ok: true });
			}
		} catch (error) {
			return fail(error);
		}
	}
	if (req.method === "POST" && parts[0] === "api" && parts[1] === "orchestrator" && (parts[2] === "restart" || parts[2] === "abort" || parts[2] === "resume")) {
		try {
			const payload = (await body(req).catch(error => { if (error instanceof BodyError) throw error; return {}; })) as { target?: unknown; force?: unknown };
			const t = String(payload.target ?? "").trim();
			const force = payload.force === true;
			const conv = t && t !== "main" && t !== "web" && t !== "chat" ? convs.forTarget(t) : undefined;
			const needsLogin = (o: { orch?: { status?: string; pauseKind?: string; pauseCause?: string }; authUnchanged?: () => boolean }) =>
				!force && o.orch?.status === "rate-limited" && o.orch.pauseKind === "owner" && o.orch.pauseCause === "auth" && (o.authUnchanged?.() ?? true);
			if (parts[2] === "resume") {
				if (conv) {
					if (needsLogin(conv.o)) return json({ ok: true, needs_login: true, provider: conv.o.orch?.pauseProvider ?? "" });
					await checkUsageLimit(false).catch(() => false);
					conv.o.resumeNow("web 재개 (POST /api/orchestrator/resume)");
				} else {
					if (needsLogin(mainOrch)) return json({ ok: true, needs_login: true, provider: orch.pauseProvider ?? "" });
					await checkUsageLimit(false).catch(() => false);
					const why = "web 재개 (POST /api/orchestrator/resume)";
					resumeNow(why);
					for (const c of convs.conversations()) if ((c.o.orch.status === "rate-limited" || c.o.orch.error) && !needsLogin(c.o)) c.o.resumeNow(why);
				}
			} else if (parts[2] === "restart") {
				const why = "web restart (POST /api/orchestrator/restart)";
				if (conv) await restartChecked(() => conv.o.restart(why), () => conv.o.resumeNow(why));
				else await restartChecked(() => restartOrchestrator(why), () => resumeNow(why));
			} else {
				return json(await stopAnswer(t ? convs.cancelFor(t) : cancelByOwner()));
			}
			return json({ ok: true });
		} catch (error) {
			return fail(error);
		}
	}
}
