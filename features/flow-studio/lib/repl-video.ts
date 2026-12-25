import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { runAsideRepl, type ReplGeneratedAsset, type ReplResult } from "./cli-support.ts";
import type { MediaKind } from "./meta-prompt.ts";
import { downloadAssetsAndEmitFragment, openFlowProjectFragment, pollProjectAssetsFragment } from "./repl-fragments.ts";
import { capReplTimeout, replCatchFinallySource, sharedHelpersSource } from "./repl-helpers.ts";
import { runWithPolicyRetry, type PolicyRetryAttempt } from "./retry.ts";
import { flowRoot, getProject, loadJsonFile, writeAtomic } from "./store.ts";

export type FlowJobStatus = "pending" | "done" | "failed";

export type FlowJobRecord = {
	jobId: string; kind: MediaKind; projectId: string; projectUrl: string; title: string;
	prompt: string; koSummary: string; aspect: string; resolution: string; model?: string;
	count: number; beforeAssetIds: string[]; beforeTileLabels: string[]; foundUrls: string[];
	outputPath: string; exportResolution?: string; allowPaidExport?: boolean;
	status: FlowJobStatus; error?: string; createdAt: string; updatedAt: string;
};

export type SubmitGenerateOptions = {
	kind: MediaKind; prompt: string; projectUrl?: string; projectTitle?: string;
	aspect: string; resolution?: string; model?: string; thinking?: string;
	count: number; videoMode?: "frames" | "ingredients";
	startFrame?: string; endFrame?: string; ingredients?: string[]; timeoutMs?: number;
};

export type PollDownloadOptions = {
	kind: MediaKind; projectUrl: string; count: number; aspect: string;
	beforeAssetIds: string[]; beforeTileLabels: string[]; knownFoundUrls?: string[];
	exportResolution?: string; allowPaidExport?: boolean; outputPath: string; chunkTimeoutMs?: number;
};

export type ChunkedGenerateResult = {
	result: ReplResult & {
		submitted?: boolean;
		status?: "done" | "pending";
		foundUrls?: string[];
		beforeAssetIds?: string[];
		beforeTileLabels?: string[];
		selectedModel?: string;
		modelMatched?: boolean;
		attachedCount?: number;
		jobId?: string;
	};
	exitCode: number;
	finalPrompt: string;
	attempts: PolicyRetryAttempt[];
	job?: FlowJobRecord;
};

function wrapRepl(body: string): string {
	return `await (async () => {\n${body.trim()}\n})();`;
}

function jobsDir(dataDir: string): string {
	return join(flowRoot(dataDir), "jobs");
}

function sanitizeJobId(raw: string): string {
	return raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_") || `job-${Date.now()}`;
}

export function saveFlowJob(dataDir: string, job: FlowJobRecord): FlowJobRecord {
	const next: FlowJobRecord = { ...job, updatedAt: new Date().toISOString() };
	writeAtomic(join(jobsDir(dataDir), `${sanitizeJobId(next.jobId)}.json`), `${JSON.stringify(next, null, 2)}\n`);
	return next;
}

export function loadFlowJob(dataDir: string, jobId: string): FlowJobRecord | null {
	return loadJsonFile<FlowJobRecord>(join(jobsDir(dataDir), `${sanitizeJobId(jobId)}.json`));
}

export function listFlowJobs(dataDir: string): FlowJobRecord[] {
	const dir = jobsDir(dataDir);
	if (!existsSync(dir)) return [];
	const items: FlowJobRecord[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		const parsed = loadJsonFile<FlowJobRecord>(join(dir, entry.name));
		if (parsed && typeof parsed.jobId === "string" && typeof parsed.projectUrl === "string") {
			items.push(parsed);
		}
	}
	return items.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

export function latestFlowJobForProject(dataDir: string, projectId: string): FlowJobRecord | null {
	return listFlowJobs(dataDir).find(j => j.projectId === projectId) ?? null;
}

type UploadPayload = { name: string; path: string; base64: string };

function prepareUploadPayload(rawPath: string): UploadPayload {
	const full = resolve(rawPath);
	const base = basename(full);
	if (!existsSync(full)) return { name: base, path: full, base64: "" };
	const ext = extname(full).toLowerCase();
	const isRaster = ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp";
	let data: Buffer | null = null;
	let name = base;
	const sz = statSync(full).size;
	if (isRaster && process.platform === "darwin" && sz > 220_000) {
		const dir = join(tmpdir(), "dotz-flow-upload");
		mkdirSync(dir, { recursive: true });
		const tmpOut = join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jpg`);
		try {
			const res = Bun.spawnSync(["sips", "-Z", "1024", "-s", "format", "jpeg", "-s", "formatOptions", "86", full, "--out", tmpOut], {
				stdout: "ignore",
				stderr: "ignore",
				timeout: 15_000,
			});
			if (res.exitCode === 0 && existsSync(tmpOut)) {
				data = readFileSync(tmpOut);
				name = `${base.replace(/\.[^.]+$/, "")}.jpg`;
			}
		} finally {
			if (existsSync(tmpOut)) {
				try {
					unlinkSync(tmpOut);
				} catch (err) {
					void err;
				}
			}
		}
	}
	if (!data) data = readFileSync(full);
	return { name, path: full, base64: data.toString("base64") };
}

function uploadAndSettingsHelpersSource(): string {
	return `
const uploadedTileNames = [];
const resolveUploadTarget = async (item) => {
  if (!item) return { path: "", fileName: "" };
  if (typeof item === "string") {
    const seg = item.split("/").pop() || "";
    if (seg) uploadedTileNames.push(seg);
    return { path: item, fileName: seg };
  }
  if (item.base64 && typeof fs !== "undefined" && typeof fs.writeFile === "function") {
    await fs.mkdir("./uploads", { recursive: true });
    const safeName = String(item.name || "ref.jpg").replace(/[^a-zA-Z0-9._-]/g, "_");
    const fileName = Date.now() + "-" + Math.random().toString(36).slice(2, 6) + "-" + safeName;
    const relPath = "./uploads/" + fileName;
    const tmpRel = relPath + ".tmp";
    await fs.writeFile(tmpRel, Buffer.from(item.base64, "base64"));
    await fs.rename(tmpRel, relPath);
    uploadedTileNames.push(fileName);
    const fullPath = typeof fs.resolvePath === "function" ? fs.resolvePath(relPath) : relPath;
    return { path: fullPath, fileName };
  }
  const fallbackPath = String(item.path || "");
  const seg = fallbackPath.split("/").pop() || "";
  if (seg) uploadedTileNames.push(seg);
  return { path: fallbackPath, fileName: seg };
};

const uploadViaPicker = async (p, localItem) => {
  const target = await resolveUploadTarget(localItem);
  const localPath = target.path;
  const fileName = target.fileName;
  if (!localPath) return false;
  const primaryUploadBtn = p.getByRole("button", { name: /미디어 업로드|Upload media/i }).first();
  const hasPrimary = await primaryUploadBtn.isVisible({ timeout: 3500 }).catch(() => false);
  const uploadBtn = hasPrimary
    ? primaryUploadBtn
    : p.getByRole("button", { name: /^업로드$|^Upload$/i }).first();
  const hasUploadBtn = hasPrimary || (await uploadBtn.isVisible({ timeout: 1500 }).catch(() => false));
  let uploaded = false;
  if (hasUploadBtn) {
    try {
      const [fc] = await Promise.all([
        p.waitForEvent("filechooser", { timeout: 5000 }),
        uploadBtn.click(),
      ]);
      await fc.setFiles(localPath);
      uploaded = true;
    } catch (err) {
      void err;
    }
  }
  if (!uploaded) {
    const fileInput = p.locator('input[type="file"]').first();
    if ((await fileInput.count().catch(() => 0)) > 0) {
      await fileInput.setInputFiles(localPath);
      uploaded = true;
    }
  }
  if (!uploaded) return false;
  await sleep(1200);
  const addConfirm = p.getByRole("button", { name: /프롬프트에 추가|Add to prompt|선택 완료|Done/i }).first();
  const escapedName = fileName.replace(/[.*+?^$()|[\\]\\\\]/g, "\\\\$&");
  const uploadedOpt = fileName ? p.getByRole("option", { name: new RegExp(escapedName, "i") }).first() : null;
  let switchedUploadsTab = false;
  let selectedUploaded = false;
  const waitEnd = Date.now() + 25000;
  const startedAt = Date.now();
  while (Date.now() < waitEnd) {
    if (uploadedOpt && (await uploadedOpt.isVisible().catch(() => false))) {
      await uploadedOpt.click().catch(() => false);
      await sleep(350);
      selectedUploaded = true;
      break;
    }
    const pickerStillOpen = await addConfirm.isVisible().catch(() => false);
    if (!pickerStillOpen && Date.now() - startedAt > 2500) {
      selectedUploaded = true;
      break;
    }
    if (!switchedUploadsTab && Date.now() - startedAt > 5000) {
      const uploadsTab = p.getByRole("tab", { name: /^업로드$|^Uploads$/i }).first();
      if (await uploadsTab.isVisible().catch(() => false)) {
        await uploadsTab.click().catch(() => false);
        switchedUploadsTab = true;
      }
    }
    await sleep(600);
  }
  if (!selectedUploaded && fileName) {
    const stillOpen = await addConfirm.isVisible().catch(() => false);
    if (stillOpen) {
      await p.keyboard.press("Escape").catch(() => false);
      return false;
    }
  }
  if (await addConfirm.isVisible({ timeout: 1500 }).catch(() => false)) {
    const disabled = await addConfirm.isDisabled().catch(() => true);
    if (!disabled) {
      await addConfirm.click().catch(() => false);
      await sleep(500);
    }
  }
  await p.keyboard.press("Escape").catch(() => false);
  await sleep(300);
  return true;
};

const attachFrameSlot = async (p, slotRe, localPath) => {
  const slotBtn = p.getByRole("button", { name: slotRe }).first();
  if (!(await clickIfVisible(slotBtn, 3500))) return false;
  await sleep(400);
  return await uploadViaPicker(p, localPath);
};

const attachIngredientFile = async (p, localPath) => {
  const addBtn = p.getByRole("button", { name: /프롬프트 상자에 소재 추가|소재 추가|Add.*ingredient|Add.*media|Add to prompt/i }).first();
  if (!(await clickIfVisible(addBtn, 3500))) return false;
  await sleep(400);
  return await uploadViaPicker(p, localPath);
};

const activateDirectSlashMode = async (p, slashCmd) => {
  const agentBox = p.getByRole("textbox", { name: /목표를 설명하고|Describe your goal/i }).first();
  if (!(await agentBox.isVisible({ timeout: 1500 }).catch(() => false))) return false;
  const clearCmd = p.getByRole("button", { name: /명령어 삭제|Remove command|Clear command/i }).first();
  if (await clearCmd.isVisible({ timeout: 500 }).catch(() => false)) {
    await clearCmd.click().catch(() => false);
    await sleep(250);
  }
  await agentBox.click();
  await p.keyboard.press("Meta+A").catch(() => false);
  await p.keyboard.press("Control+A").catch(() => false);
  await p.keyboard.press("Backspace").catch(() => false);
  await p.keyboard.insertText("/" + slashCmd);
  await sleep(400);
  const opt = p.getByRole("option", { name: new RegExp("/" + slashCmd + "\\\\b", "i") }).first();
  if (await opt.isVisible({ timeout: 2500 }).catch(() => false)) {
    await opt.click();
    await sleep(450);
    return true;
  }
  await p.keyboard.press("Enter").catch(() => false);
  await sleep(450);
  return true;
};

const configureFlowSettings = async (p, isSlashUi) => {
  await dismissFlowOverlays(p);
  const trigger = p.getByRole("button", { name: /설정 트리거|Settings/i }).first();
  if (!(await clickIfVisible(trigger, 4000))) {
    return { selectedModel: "", modelMatched: !CFG.model };
  }
  await sleep(400);

  if (!isSlashUi) {
    if (CFG.kind === "video") {
      await clickIfVisible(p.getByRole("radio", { name: /동영상|Video/i }), 2000);
      await sleep(250);
      const subRe = CFG.videoMode === "ingredients" ? /소재|Ingredients/i : /프레임|Frames/i;
      await clickIfVisible(p.getByRole("radio", { name: subRe }), 1800);
    } else {
      await clickIfVisible(p.getByRole("radio", { name: /이미지|Image/i }), 2000);
      await sleep(250);
    }
  }

  if (CFG.aspect) {
    if (CFG.kind === "video") {
      await clickIfVisible(p.getByRole("radio", { name: CFG.aspect, exact: true }), 2000);
    } else {
      const aspectBtn = p.getByRole("button", { name: /가로세로 비율|Aspect ratio/i }).first();
      if (await clickIfVisible(aspectBtn, 2000)) {
        await sleep(250);
        const clickedOption =
          (await clickIfVisible(p.getByRole("menuitemradio", { name: CFG.aspect }), 1500)) ||
          (await clickIfVisible(p.getByRole("option", { name: CFG.aspect }), 1500)) ||
          (await clickIfVisible(p.getByRole("radio", { name: CFG.aspect }), 1500)) ||
          (await clickIfVisible(p.getByText(CFG.aspect, { exact: true }), 1500));
        if (!clickedOption) await p.keyboard.press("Escape").catch(() => false);
      }
    }
  }

  if (CFG.resolution) {
    await clickIfVisible(p.getByRole("radio", { name: new RegExp("^" + CFG.resolution.replace(/[.*+?^$()|[\\]\\\\]/g, "\\\\$&") + "\\\\b", "i") }), 2000);
  }
  if (CFG.kind === "image" && CFG.thinking) {
    const map = { low: /낮음|Low/i, medium: /보통|Medium/i, high: /높음|High/i };
    const re = map[CFG.thinking.toLowerCase()];
    if (re) await clickIfVisible(p.getByRole("radio", { name: re }), 1800);
  }

  let selectedModel = "";
  let modelMatched = !CFG.model;
  if (CFG.model) {
    const labels = {
      "nano-banana-3": /Nano Banana 3/i,
      "nano-banana-2": /Nano Banana 2/i,
      "imagen-4": /Imagen 4/i,
      "veo-3.1-fast": /Veo 3\\.1\\s*[-–]?\\s*Fast/i,
      "veo-3.1-quality": /Veo 3\\.1\\s*[-–]?\\s*Quality/i,
      "veo-3.1-lite": /Veo 3\\.1\\s*[-–]?\\s*Lite/i,
      "omni-1.2-flash": /Omni 1\\.2/i,
    };
    const re = labels[CFG.model] || new RegExp(CFG.model.replace(/[-/\\\\^$*+?.()|[\\]{}]/g, "\\\\$&"), "i");
    const modelBtn = p.getByRole("button", { name: /모델 제품군 선택|모델|Model|Nano Banana|Imagen|Veo|Omni/i }).first();
    if (await clickIfVisible(modelBtn, 1500)) {
      await sleep(250);
      const picked =
        (await clickIfVisible(p.getByRole("menuitemradio", { name: re }), 1400)) ||
        (await clickIfVisible(p.getByRole("radio", { name: re }), 1400)) ||
        (await clickIfVisible(p.getByRole("option", { name: re }), 1400)) ||
        (await clickIfVisible(p.getByRole("menuitem", { name: re }), 1400)) ||
        (await clickIfVisible(p.getByText(re).first(), 1400));
      if (!picked) await p.keyboard.press("Escape").catch(() => false);
      await sleep(200);
      selectedModel = await modelBtn.innerText().catch(() => "");
      modelMatched = Boolean(picked || re.test(selectedModel));
    }
  }

  await clickIfVisible(p.getByRole("radio", { name: "x" + CFG.count, exact: true }), 1800);
  await p.keyboard.press("Escape").catch(() => false);
  await sleep(250);
  return { selectedModel: String(selectedModel || "").trim(), modelMatched };
};
`.trim();
}

export function buildSubmitGenerateScript(opts: SubmitGenerateOptions): string {
	const timeoutMs = capReplTimeout(opts.timeoutMs, 60_000);
	const count = Math.max(1, Math.min(4, Math.round(opts.count || 1)));
	const ingredients = (opts.ingredients ?? []).slice(0, 4).map(p => prepareUploadPayload(p));
	const startFrame = opts.startFrame ? prepareUploadPayload(opts.startFrame) : null;
	const endFrame = opts.endFrame ? prepareUploadPayload(opts.endFrame) : null;
	const slashCmd = opts.kind === "image" ? "image" : startFrame || endFrame ? "animate" : "video";
	const cfg = JSON.stringify({
		kind: opts.kind,
		slashCmd,
		prompt: opts.prompt,
		projectUrl: opts.projectUrl ?? "",
		projectTitle: (opts.projectTitle ?? "").trim().slice(0, 48),
		aspect: opts.aspect,
		resolution: opts.resolution ?? "",
		model: opts.model ?? "",
		thinking: opts.thinking ?? "",
		count,
		videoMode: opts.videoMode ?? (startFrame || endFrame ? "frames" : "ingredients"),
		startFrame,
		endFrame,
		ingredients,
		timeoutMs,
	});

	return wrapRepl(`
const CFG = ${cfg};
${sharedHelpersSource()}
${uploadAndSettingsHelpersSource()}

${openFlowProjectFragment()}

  const projectId = extractFlowIds(tab.url()).projectId;
  const projectUrl = projectId ? "https://flow.google.com/project/" + projectId : tab.url().split("/edit/")[0];
  const initialHrefs = await collectEditHrefs(tab);
  const initialTiles = await collectTileSignatures(tab);

  const isSlashUi = await activateDirectSlashMode(tab, CFG.slashCmd);
  const modelState = await configureFlowSettings(tab, isSlashUi);

  let attachedCount = 0;
  if (CFG.startFrame) {
    const okStart = await attachFrameSlot(tab, /^시작$|^Start$/i, CFG.startFrame);
    if (!okStart) {
      emitResult({ ok: false, reason: "upload_failed", message: "Failed to attach start frame: " + (CFG.startFrame.path || CFG.startFrame), url: projectUrl });
      return;
    }
    attachedCount++;
  }
  if (CFG.endFrame) {
    const okEnd = await attachFrameSlot(tab, /^종료$|^End$/i, CFG.endFrame);
    if (!okEnd) {
      emitResult({ ok: false, reason: "upload_failed", message: "Failed to attach end frame: " + (CFG.endFrame.path || CFG.endFrame), url: projectUrl });
      return;
    }
    attachedCount++;
  }
  if (!CFG.startFrame && !CFG.endFrame && Array.isArray(CFG.ingredients)) {
    for (const ingPath of CFG.ingredients) {
      const okIng = await attachIngredientFile(tab, ingPath);
      if (okIng) attachedCount++;
    }
  }

  const promptBox = tab.getByRole("textbox", {
    name: /동영상을 설명하세요|이미지를 설명하세요|무엇을 만들고 싶으신가요|Describe.*video|Describe.*image|What would you like to create|목표를 설명하고|Describe your goal/i,
  }).first();
  await fillFlowTextbox(tab, promptBox, CFG.prompt);
  await sleep(300);

  const postHrefs = await collectEditHrefs(tab);
  const beforeAssetIds = Array.from(new Set([...initialHrefs, ...postHrefs].map((h) => extractFlowIds(h).assetId).filter(Boolean)));
  const postTiles = await collectTileSignatures(tab);
  const beforeTileLabels = Array.from(
    new Set([...initialTiles.map((t) => t.label), ...postTiles.map((t) => t.label), ...uploadedTileNames].filter(Boolean))
  );

  const genBtn = tab.getByRole("button", { name: /생성 시작|Generate|Create/i }).first();
  await genBtn.waitFor({ state: "visible", timeout: 10000 });
  await dismissFlowOverlays(tab);
  await genBtn.click();
  await sleep(1400);

  const isUnsent = async () => {
    const txt = await promptBox.evaluate((el) => ("value" in el ? String(el.value || "") : (el.innerText || el.textContent || "")).trim()).catch(() => "");
    if (!txt) return false;
    return !(await genBtn.isDisabled().catch(() => true));
  };
  if (await isUnsent()) {
    await genBtn.click({ force: true }).catch(() => false);
    await sleep(800);
  }
  if (await isUnsent()) {
    await promptBox.click().catch(() => false);
    await tab.keyboard.press("Enter").catch(() => false);
    await sleep(800);
  }

  await sleep(1200);
  gate = await detectFlowGate(tab);
  if (gate.blocked) {
    emitResult({ ok: false, reason: gate.reason, url: gate.url });
    return;
  }
  const refusal = await detectPolicyRefusal(tab);
  if (refusal.blocked) {
    emitResult({ ok: false, reason: "policy_blocked", message: refusal.message, url: tab.url() });
    return;
  }

  emitResult({
    ok: true,
    submitted: true,
    projectId,
    projectUrl,
    beforeAssetIds,
    beforeTileLabels,
    selectedModel: modelState.selectedModel,
    modelMatched: modelState.modelMatched,
    attachedCount,
  });
${replCatchFinallySource()}
`);
}

export function buildPollDownloadScript(opts: PollDownloadOptions): string {
	const chunkTimeoutMs = Math.max(15_000, Math.min(opts.chunkTimeoutMs ?? 90_000, 95_000));
	const count = Math.max(1, Math.min(4, Math.round(opts.count || 1)));
	const cfg = JSON.stringify({
		kind: opts.kind,
		projectUrl: opts.projectUrl,
		count,
		aspect: opts.aspect,
		beforeAssetIds: opts.beforeAssetIds,
		beforeTileLabels: opts.beforeTileLabels,
		knownFoundUrls: opts.knownFoundUrls ?? [],
		exportResolution: opts.exportResolution ?? "",
		allowPaidExport: Boolean(opts.allowPaidExport),
		outputPath: opts.outputPath,
		chunkTimeoutMs,
	});

	return wrapRepl(`
const CFG = ${cfg};
${sharedHelpersSource()}

let tab;
try {
  const initProjectId = extractFlowIds(CFG.projectUrl).projectId;
  const pollProjectUrl = initProjectId ? "https://flow.google.com/project/" + initProjectId : CFG.projectUrl;
  tab = await openTab(pollProjectUrl);
  await sleep(1800);
  await dismissFlowOverlays(tab);

  let gate = await detectFlowGate(tab);
  if (gate.blocked) {
    emitResult({ ok: false, reason: gate.reason, url: gate.url });
    return;
  }

  const beforeAssetIds = new Set(CFG.beforeAssetIds || []);
  const beforeTileLabels = new Set(CFG.beforeTileLabels || []);
  const beforeTiles = Array.from(beforeTileLabels).map((label, index) => ({ index, label, hasBusy: false }));
${pollProjectAssetsFragment({ projectUrlExpr: "pollProjectUrl", timeoutExpr: "CFG.chunkTimeoutMs", sleepMs: 3000, preSleep: false })}

  const targetUrls = Array.from(foundByAsset.values()).slice(0, CFG.count);
  const projectId = initProjectId || extractFlowIds(pollProjectUrl).projectId;
  if (targetUrls.length === 0 || (CFG.count > 1 && targetUrls.length < CFG.count && sawBusy)) {
    emitResult({
      ok: true,
      status: "pending",
      projectId,
      projectUrl: pollProjectUrl,
      foundUrls: targetUrls,
      sawBusy,
    });
    return;
  }

${downloadAssetsAndEmitFragment({ projectUrlExpr: "pollProjectUrl", statusField: "done" })}
${replCatchFinallySource()}
`);
}

type ChunkedRunner = (title: string, script: string, timeoutMs: number) => { result: ReplResult; exitCode: number };

export function pollFlowJobToCompletion(opts: {
	dataDir: string;
	job: FlowJobRecord;
	totalTimeoutMs: number;
	chunkTimeoutMs?: number;
	maxChunks?: number;
	runRepl?: ChunkedRunner;
}): { result: ChunkedGenerateResult["result"]; exitCode: number; job: FlowJobRecord } {
	const runRepl = opts.runRepl ?? runAsideRepl;
	const chunkMs = Math.max(15_000, Math.min(opts.chunkTimeoutMs ?? 90_000, 95_000));
	const maxChunks = Math.max(1, opts.maxChunks ?? Math.ceil(Math.max(chunkMs, opts.totalTimeoutMs) / chunkMs));
	const deadline = Date.now() + Math.max(chunkMs, opts.totalTimeoutMs);
	let currentJob = opts.job;
	let chunksRun = 0;

	while (chunksRun < maxChunks && Date.now() < deadline) {
		chunksRun++;
		const remaining = deadline - Date.now();
		const thisChunk = Math.max(15_000, Math.min(chunkMs, remaining));
		const pollScript = buildPollDownloadScript({
			kind: currentJob.kind,
			projectUrl: currentJob.projectUrl,
			count: currentJob.count,
			aspect: currentJob.aspect,
			beforeAssetIds: currentJob.beforeAssetIds,
			beforeTileLabels: currentJob.beforeTileLabels,
			knownFoundUrls: currentJob.foundUrls,
			exportResolution: currentJob.exportResolution,
			allowPaidExport: currentJob.allowPaidExport,
			outputPath: currentJob.outputPath,
			chunkTimeoutMs: thisChunk,
		});
		const { result, exitCode } = runRepl("Flow Studio poll", pollScript, thisChunk + 25_000);
		const typed = result as ChunkedGenerateResult["result"];
		if (!typed.ok) {
			currentJob = saveFlowJob(opts.dataDir, {
				...currentJob,
				status: typed.reason === "timeout" ? "pending" : "failed",
				error: typed.message ?? typed.reason,
			});
			return { result: typed, exitCode, job: currentJob };
		}
		if (typed.status === "done" && typed.assetId && typed.editUrl) {
			currentJob = saveFlowJob(opts.dataDir, {
				...currentJob,
				status: "done",
				foundUrls: Array.isArray(typed.assets)
					? typed.assets.map((a: ReplGeneratedAsset) => a.editUrl)
					: [typed.editUrl],
			});
			return { result: typed, exitCode: 0, job: currentJob };
		}
		const foundUrls = Array.isArray(typed.foundUrls) ? typed.foundUrls : currentJob.foundUrls;
		currentJob = saveFlowJob(opts.dataDir, {
			...currentJob,
			status: "pending",
			foundUrls,
		});
		if (Date.now() + 2000 >= deadline) break;
	}

	currentJob = saveFlowJob(opts.dataDir, {
		...currentJob,
		status: "pending",
		error: `Timed out after ${Math.round(opts.totalTimeoutMs / 1000)}s; resume with \`flow.ts resume --job ${currentJob.jobId}\``,
	});
	return {
		result: {
			ok: false,
			reason: "timeout",
			url: currentJob.projectUrl,
			projectId: currentJob.projectId,
			jobId: currentJob.jobId,
			message: currentJob.error,
		},
		exitCode: 1,
		job: currentJob,
	};
}

export function runChunkedGenerate(opts: {
	dataDir: string;
	kind: MediaKind;
	initialPrompt: string;
	koSummary: string;
	projectUrl?: string;
	projectTitle: string;
	aspect: string;
	resolution: string;
	model?: string;
	thinking?: string;
	count: number;
	videoMode?: "frames" | "ingredients";
	startFrame?: string;
	endFrame?: string;
	ingredients?: string[];
	exportResolution?: string;
	allowPaidExport?: boolean;
	outputPath: string;
	totalTimeoutMs: number;
	chunkTimeoutMs?: number;
	maxChunks?: number;
	runRepl?: ChunkedRunner;
}): ChunkedGenerateResult {
	const runRepl = opts.runRepl ?? runAsideRepl;
	let lastJob: FlowJobRecord | undefined;

	const retryOut = runWithPolicyRetry<ChunkedGenerateResult["result"]>({
		initialPrompt: opts.initialPrompt,
		kind: opts.kind,
		maxPolicyRetries: 2,
		runAttempt: (attemptPrompt) => {
			const submitScript = buildSubmitGenerateScript({
				kind: opts.kind,
				prompt: attemptPrompt,
				projectUrl: opts.projectUrl,
				projectTitle: opts.projectTitle,
				aspect: opts.aspect,
				resolution: opts.resolution,
				model: opts.model,
				thinking: opts.thinking,
				count: opts.count,
				videoMode: opts.videoMode,
				startFrame: opts.startFrame,
				endFrame: opts.endFrame,
				ingredients: opts.ingredients,
				timeoutMs: 75_000,
			});
			const sub = runRepl("Flow Studio submit", submitScript, 95_000);
			const subRes = sub.result as ChunkedGenerateResult["result"];
			if (!subRes.ok || !subRes.projectUrl || !subRes.projectId) {
				return { result: subRes, exitCode: sub.exitCode };
			}
			const storedAssetIds = (getProject(opts.dataDir, subRes.projectId)?.assets ?? []).map(a => a.assetId).filter(Boolean);
			const mergedBeforeAssetIds = Array.from(
				new Set([...(Array.isArray(subRes.beforeAssetIds) ? subRes.beforeAssetIds : []), ...storedAssetIds]),
			);
			const jobId = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
			const job = saveFlowJob(opts.dataDir, {
				jobId,
				kind: opts.kind,
				projectId: subRes.projectId,
				projectUrl: subRes.projectUrl,
				title: opts.projectTitle,
				prompt: attemptPrompt,
				koSummary: opts.koSummary,
				aspect: opts.aspect,
				resolution: opts.resolution,
				...(opts.model ? { model: opts.model } : {}),
				count: opts.count,
				beforeAssetIds: mergedBeforeAssetIds,
				beforeTileLabels: Array.isArray(subRes.beforeTileLabels) ? subRes.beforeTileLabels : [],
				foundUrls: [],
				outputPath: opts.outputPath,
				...(opts.exportResolution ? { exportResolution: opts.exportResolution } : {}),
				...(opts.allowPaidExport ? { allowPaidExport: true } : {}),
				status: "pending",
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			});
			lastJob = job;

			const polled = pollFlowJobToCompletion({
				dataDir: opts.dataDir,
				job,
				totalTimeoutMs: opts.totalTimeoutMs,
				chunkTimeoutMs: opts.chunkTimeoutMs,
				maxChunks: opts.maxChunks,
				runRepl,
			});
			lastJob = polled.job;
			return {
				result: {
					...polled.result,
					jobId: job.jobId,
					...(subRes.selectedModel ? { selectedModel: subRes.selectedModel } : {}),
					...(subRes.modelMatched !== undefined ? { modelMatched: subRes.modelMatched } : {}),
					...(subRes.attachedCount !== undefined ? { attachedCount: subRes.attachedCount } : {}),
				},
				exitCode: polled.exitCode,
			};
		},
	});

	return {
		result: retryOut.result,
		exitCode: retryOut.exitCode,
		finalPrompt: retryOut.finalPrompt,
		attempts: retryOut.attempts,
		...(lastJob ? { job: lastJob } : {}),
	};
}
