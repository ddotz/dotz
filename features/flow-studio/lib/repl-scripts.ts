import type { FlowObjectAction, FlowRegion, FlowTransform, MediaKind } from "./meta-prompt.ts";
import { capReplTimeout, deriveFlowProjectTitle, renameProjectTitleHelperSource, replCatchFinallySource, sharedHelpersSource } from "./repl-helpers.ts";

export { buildLoginScript } from "./repl-login.ts";
export { deriveFlowProjectTitle };

export function mapNormPointToBox(
	pt: [number, number],
	box: { x: number; y: number; width: number; height: number },
): { x: number; y: number } {
	const nx = Math.max(0, Math.min(1000, pt[0]));
	const ny = Math.max(0, Math.min(1000, pt[1]));
	return {
		x: Math.round((box.x + (nx / 1000) * box.width) * 100) / 100,
		y: Math.round((box.y + (ny / 1000) * box.height) * 100) / 100,
	};
}

function wrapRepl(body: string): string {
	return `await (async () => {\n${body.trim()}\n})();`;
}

function configureSettingsHelperSource(): string {
	return `const configureSettings = async (p) => {
  await dismissFlowOverlays(p);
  const trigger = p.getByRole("button", { name: /설정 트리거|Settings/i }).first();
  if (!(await clickIfVisible(trigger, 4000))) return;
  await sleep(400);

  const pickModel = async (modelId) => {
    if (!modelId) return;
    const labels = {
      "nano-banana-3": /Nano Banana 3/i,
      "nano-banana-2": /Nano Banana 2/i,
      "imagen-4": /Imagen 4/i,
      "veo-3.1-fast": /Veo 3\\.1\\s*[-–]?\\s*Fast/i,
      "veo-3.1-quality": /Veo 3\\.1\\s*[-–]?\\s*Quality/i,
      "omni-1.2-flash": /Omni 1\\.2/i,
    };
    const re = labels[modelId] || new RegExp(modelId.replace(/[-/\\\\^$*+?.()|[\\]{}]/g, "\\\\$&"), "i");
    const modelBtn = p.getByRole("button", { name: /모델|Model|Nano Banana|Imagen|Veo|Omni/i }).first();
    if (await clickIfVisible(modelBtn, 1200)) {
      await sleep(200);
      const picked =
        (await clickIfVisible(p.getByRole("menuitemradio", { name: re }), 1200)) ||
        (await clickIfVisible(p.getByRole("option", { name: re }), 1200)) ||
        (await clickIfVisible(p.getByRole("menuitem", { name: re }), 1200)) ||
        (await clickIfVisible(p.getByText(re).first(), 1200));
      if (!picked) await p.keyboard.press("Escape").catch(() => false);
      await sleep(200);
    }
  };

  if (CFG.kind === "video") {
    await clickIfVisible(p.getByRole("radio", { name: /동영상|Video/i }), 2500);
    await sleep(300);
    const subRe = CFG.videoMode === "ingredients" ? /소재|Ingredients/i : /프레임|Frames/i;
    await clickIfVisible(p.getByRole("radio", { name: subRe }), 2000);
    if (CFG.aspect) {
      await clickIfVisible(p.getByRole("radio", { name: CFG.aspect, exact: true }), 2000);
    }
    if (CFG.resolution) {
      await clickIfVisible(p.getByRole("radio", { name: CFG.resolution, exact: true }), 2000);
    }
  } else {
    await clickIfVisible(p.getByRole("radio", { name: /이미지|Image/i }), 2500);
    await sleep(300);
    if (CFG.aspect) {
      const aspectBtn = p.getByRole("button", { name: /가로세로 비율|Aspect ratio/i });
      if (await clickIfVisible(aspectBtn, 2000)) {
        await sleep(250);
        const clickedOption =
          (await clickIfVisible(p.getByRole("menuitemradio", { name: CFG.aspect }), 1500)) ||
          (await clickIfVisible(p.getByRole("option", { name: CFG.aspect }), 1500)) ||
          (await clickIfVisible(p.getByRole("radio", { name: CFG.aspect }), 1500)) ||
          (await clickIfVisible(p.getByText(CFG.aspect, { exact: true }), 1500));
        if (!clickedOption) {
          await p.keyboard.press("Escape").catch(() => false);
        }
      }
    }
    if (CFG.resolution) {
      await clickIfVisible(p.getByRole("radio", { name: CFG.resolution, exact: true }), 2000);
    }
    if (CFG.thinking) {
      const map = { low: /낮음|Low/i, medium: /보통|Medium/i, high: /높음|High/i };
      const re = map[CFG.thinking.toLowerCase()];
      if (re) await clickIfVisible(p.getByRole("radio", { name: re }), 2000);
    }
  }

  await pickModel(CFG.model);
  await clickIfVisible(p.getByRole("radio", { name: "x" + CFG.count, exact: true }), 2000);
  await p.keyboard.press("Escape").catch(() => false);
  await sleep(250);
};`;
}

export function buildGenerateScript(opts: {
	kind: MediaKind;
	prompt: string;
	projectUrl?: string;
	projectTitle?: string;
	aspect: string;
	resolution?: string;
	model?: string;
	thinking?: string;
	count: number;
	videoMode?: "frames" | "ingredients";
	exportResolution?: string;
	allowPaidExport?: boolean;
	outputPath: string;
	timeoutMs?: number;
}): string {
	const timeoutMs = capReplTimeout(opts.timeoutMs, opts.kind === "video" ? 105_000 : 90_000);
	const count = Math.max(1, Math.min(4, Math.round(opts.count || 1)));
	const cfg = JSON.stringify({
		kind: opts.kind,
		prompt: opts.prompt,
		projectUrl: opts.projectUrl ?? "",
		projectTitle: (opts.projectTitle ?? "").trim().slice(0, 48),
		aspect: opts.aspect,
		resolution: opts.resolution ?? "",
		model: opts.model ?? "",
		thinking: opts.thinking ?? "",
		count,
		videoMode: opts.videoMode ?? "frames",
		exportResolution: opts.exportResolution ?? "",
		allowPaidExport: Boolean(opts.allowPaidExport),
		outputPath: opts.outputPath,
		timeoutMs,
	});

	return wrapRepl(`
const CFG = ${cfg};
${sharedHelpersSource()}

${configureSettingsHelperSource()}

let tab;
try {
  tab = await openTab(CFG.projectUrl || "https://flow.google.com/");
  await sleep(1800);
  await dismissFlowOverlays(tab);

  let gate = await detectFlowGate(tab);
  if (gate.blocked) {
    emitResult({ ok: false, reason: gate.reason, url: gate.url });
    return;
  }

  let createdNewProject = false;
  if (!/\\/project\\/[^/?#]+/.test(tab.url())) {
    const newBtn = tab.getByRole("button", { name: /새 프로젝트|New project/i }).first();
    await newBtn.waitFor({ state: "visible", timeout: 15000 });
    await newBtn.click();
    await tab.waitForURL(/\\/project\\/[^/?#]+/, { timeout: 20000 });
    createdNewProject = true;
    await sleep(1200);
    await dismissFlowOverlays(tab);
    gate = await detectFlowGate(tab);
    if (gate.blocked) {
      emitResult({ ok: false, reason: gate.reason, url: gate.url });
      return;
    }
  }

${renameProjectTitleHelperSource()}
  if (createdNewProject && CFG.projectTitle) {
    await renameProjectTitle(tab, CFG.projectTitle);
  }

  const projectUrl = tab.url().split("/edit/")[0];
  const beforeHrefs = new Set(await collectEditHrefs(tab));
  const beforeTiles = await collectTileSignatures(tab);
  const beforeTileLabels = new Set(beforeTiles.map((t) => t.label));

  await configureSettings(tab);

  const promptBox = tab.getByRole("textbox", { name: /무엇을 만들고 싶으신가요|What would you like to create/i }).first();
  await fillFlowTextbox(tab, promptBox, CFG.prompt);
  await sleep(300);

  const genBtn = tab.getByRole("button", { name: /생성 시작|Generate|Create/i }).first();
  await genBtn.waitFor({ state: "visible", timeout: 10000 });
  await dismissFlowOverlays(tab);
  await genBtn.click();
  await sleep(1200);
  const isPromptStillUnsent = async () => {
    const txt = await promptBox.evaluate((el) => ("value" in el ? String(el.value || "") : (el.innerText || el.textContent || "")).trim()).catch(() => "");
    if (!txt) return false;
    return !(await genBtn.isDisabled().catch(() => true));
  };
  if (await isPromptStillUnsent()) {
    await dismissFlowOverlays(tab);
    await genBtn.click({ force: true }).catch(() => false);
    await sleep(800);
  }
  if (await isPromptStillUnsent()) {
    await promptBox.click().catch(() => false);
    await promptBox.evaluate((el) => { if (typeof el.focus === "function") el.focus(); }).catch(() => false);
    await tab.keyboard.press("Enter").catch(() => false);
    await sleep(800);
  }
  if (await isPromptStillUnsent()) {
    await promptBox.click().catch(() => false);
    await promptBox.evaluate((el) => { if (typeof el.focus === "function") el.focus(); }).catch(() => false);
    await tab.keyboard.press("Meta+Enter").catch(() => false);
    await sleep(800);
  }

  const beforeAssetIds = new Set(Array.from(beforeHrefs).map((h) => extractFlowIds(h).assetId).filter(Boolean));
  const foundByAsset = new Map();
  const clickedTileLabels = new Set();
  const addFoundUrl = (rawUrl) => {
    if (!rawUrl) return false;
    const abs = rawUrl.startsWith("http") ? rawUrl : new URL(rawUrl, "https://flow.google.com").toString();
    const ids = extractFlowIds(abs);
    if (!ids.assetId || beforeAssetIds.has(ids.assetId) || foundByAsset.has(ids.assetId)) return false;
    foundByAsset.set(ids.assetId, abs);
    return true;
  };
  const findNextReadyTile = (curTiles) => {
    if (CFG.count <= 1) return findReadyNewTile(curTiles, beforeTiles, beforeTileLabels);
    const byLabel = curTiles.find((t) => !t.hasBusy && t.label && !beforeTileLabels.has(t.label) && !clickedTileLabels.has(t.label));
    if (byLabel) return byLabel;
    const fallback = findReadyNewTile(curTiles, beforeTiles, beforeTileLabels);
    if (fallback && (!fallback.label || !clickedTileLabels.has(fallback.label))) return fallback;
    return null;
  };

  const deadline = Date.now() + CFG.timeoutMs;
  let firstFoundAt = 0;
  while (Date.now() < deadline) {
    await sleep(2500);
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
    if (/\\/edit\\/[^/?#]+/.test(tab.url())) {
      addFoundUrl(tab.url());
      if (foundByAsset.size >= CFG.count) break;
      if (CFG.count > 1) {
        if (!firstFoundAt && foundByAsset.size > 0) firstFoundAt = Date.now();
        await tab.goto(projectUrl, { waitUntil: "domcontentloaded" });
        await sleep(1200);
      }
    }
    const hrefs = await collectEditHrefs(tab);
    for (const h of hrefs) {
      if (!beforeHrefs.has(h)) addFoundUrl(h);
    }
    if (foundByAsset.size >= CFG.count) break;

    const curTiles = await collectTileSignatures(tab);
    const readyTile = findNextReadyTile(curTiles);
    if (readyTile) {
      if (readyTile.label) clickedTileLabels.add(readyTile.label);
      const clickedUrl = await clickTileForEdit(tab, readyTile, "");
      if (clickedUrl) addFoundUrl(clickedUrl);
      if (foundByAsset.size >= CFG.count) break;
      if (CFG.count > 1 && /\\/edit\\/[^/?#]+/.test(tab.url())) {
        if (!firstFoundAt && foundByAsset.size > 0) firstFoundAt = Date.now();
        await tab.goto(projectUrl, { waitUntil: "domcontentloaded" });
        await sleep(1200);
      }
    }
    if (foundByAsset.size > 0 && !firstFoundAt) firstFoundAt = Date.now();
    if (CFG.count > 1 && firstFoundAt > 0 && Date.now() - firstFoundAt >= 20000) break;
  }

  const targetUrls = Array.from(foundByAsset.values()).slice(0, CFG.count);
  if (targetUrls.length === 0) {
    emitResult({ ok: false, reason: "timeout", url: tab.url(), message: "Timed out waiting for generated asset" });
    return;
  }

  const indexedOutputPath = (basePath, idx) => {
    if (idx === 0) return basePath;
    const dot = basePath.lastIndexOf(".");
    const slash = basePath.lastIndexOf("/");
    return dot > slash && dot > 0
      ? basePath.slice(0, dot) + "-" + (idx + 1) + basePath.slice(dot)
      : basePath + "-" + (idx + 1);
  };

  const items = [];
  for (let idx = 0; idx < targetUrls.length; idx++) {
    const targetUrl = targetUrls[idx];
    if (tab.url() !== targetUrl) {
      await tab.goto(targetUrl, { waitUntil: "domcontentloaded" });
      await sleep(1500);
    }
    const itemOutPath = indexedOutputPath(CFG.outputPath, idx);
    const dlInfo = await downloadFromEdit(tab, itemOutPath, 75000, {
      exportResolution: CFG.exportResolution,
      allowPaidExport: CFG.allowPaidExport,
    });
    const objects = CFG.kind === "image" ? await collectDetectedObjects(tab, CFG.aspect).catch(() => []) : [];
    const editUrl = tab.url();
    const ids = extractFlowIds(editUrl);
    items.push({
      assetId: ids.assetId,
      editUrl,
      outputPath: itemOutPath,
      downloadedPath: dlInfo.downloadedPath,
      suggestedFilename: dlInfo.suggestedFilename,
      objects,
    });
  }

  const first = items[0];
  const firstIds = extractFlowIds(first.editUrl);
  const finalProjectId = firstIds.projectId || extractFlowIds(projectUrl).projectId;
  const finalProjectUrl = finalProjectId ? "https://flow.google.com/project/" + finalProjectId : projectUrl;
  emitResult({
    ok: true,
    projectId: finalProjectId,
    assetId: first.assetId,
    projectUrl: finalProjectUrl,
    editUrl: first.editUrl,
    outputPath: first.outputPath,
    downloadedPath: first.downloadedPath,
    suggestedFilename: first.suggestedFilename,
    objects: first.objects,
    ...(CFG.count > 1 || items.length > 1 ? { assets: items } : {}),
  });
${replCatchFinallySource()}
`);
}

export function buildEditScript(opts: {
	editUrl: string;
	kind: MediaKind;
	prompt: string;
	region?: FlowRegion;
	aspect?: string;
	transform?: FlowTransform;
	objectAction?: FlowObjectAction;
	hasUserInstruction?: boolean;
	exportResolution?: string;
	allowPaidExport?: boolean;
	outputPath: string;
	timeoutMs?: number;
}): string {
	const timeoutMs = capReplTimeout(opts.timeoutMs, 100_000);
	const cfg = JSON.stringify({
		editUrl: opts.editUrl,
		kind: opts.kind,
		prompt: opts.prompt,
		region: opts.region ?? null,
		aspect: opts.aspect ?? "",
		transform: opts.transform ?? null,
		objectAction: opts.objectAction ?? "edit",
		hasUserInstruction: Boolean(opts.hasUserInstruction),
		exportResolution: opts.exportResolution ?? "",
		allowPaidExport: Boolean(opts.allowPaidExport),
		outputPath: opts.outputPath,
		timeoutMs,
	});

	return wrapRepl(`
const CFG = ${cfg};
${sharedHelpersSource()}

const mapPt = (pt, box) => {
  const nx = Math.max(0, Math.min(1000, pt[0]));
  const ny = Math.max(0, Math.min(1000, pt[1]));
  return {
    x: box.x + (nx / 1000) * box.width,
    y: box.y + (ny / 1000) * box.height,
  };
};

const collectHistoryCount = async (p) => {
  return await p.evaluate(() => {
    const region = document.querySelector('[role="region"][aria-label*="기록"], [role="region"][aria-label*="History" i], [aria-label="기록"], [aria-label="History" i]');
    if (!region) return 0;
    const items = region.querySelectorAll('button, a, [role="button"], [role="option"], [role="listitem"], [role="group"]');
    return items.length;
  }).catch(() => 0);
};

const clickNewestHistoryItem = async (p) => {
  const region = p.getByRole("region", { name: /기록|History/i }).first();
  const visible = await region.isVisible().catch(() => false);
  if (!visible) return false;
  const items = region.locator('button, a, [role="button"], [role="option"], [role="group"]');
  const count = await items.count().catch(() => 0);
  if (count <= 0) return false;
  const target = items.nth(count - 1);
  await target.click({ force: true }).catch(() => false);
  await sleep(1200);
  return true;
};

const snapshotCanvasSig = async (p) => {
  return await p.evaluate(() => {
    const c = document.querySelector("canvas");
    if (c) {
      try {
        const d = c.toDataURL("image/png");
        return c.width + "x" + c.height + ":" + d.length + ":" + d.slice(0, 96) + ":" + d.slice(-64);
      } catch (e) {
        void e;
      }
    }
    const imgs = Array.from(document.querySelectorAll("main img, img")).map((im) => im.currentSrc || im.src || "").filter(Boolean);
    return "imgs:" + imgs.length + ":" + (imgs[imgs.length - 1] || "").slice(-64);
  }).catch(() => "");
};

const replayCanvasSelection = async (p, region) => {
  if (!region || (!region.bbox && (!region.polygon || region.polygon.length < 2))) return;
  const canvas = p.locator("canvas").first();
  await canvas.waitFor({ state: "visible", timeout: 10000 });
  const rawBox = await canvas.boundingBox();
  if (!rawBox || rawBox.width <= 0 || rawBox.height <= 0) return;
  const box = computeImgRect(rawBox, CFG.aspect);

  await clickIfVisible(p.getByRole("button", { name: /^선택$|^Select$/i }), 4000);
  await sleep(350);

  if (region.polygon && region.polygon.length >= 2) {
    const pts = region.polygon.map((pt) => mapPt(pt, box));
    await p.mouse.move(pts[0].x, pts[0].y);
    await p.mouse.down();
    for (let i = 1; i < pts.length; i++) {
      await p.mouse.move(pts[i].x, pts[i].y, { steps: 6 });
    }
    await p.mouse.move(pts[0].x, pts[0].y, { steps: 6 });
    await p.mouse.up();
    await sleep(400);
  } else if (region.bbox && region.bbox.length === 4) {
    const start = mapPt([region.bbox[0], region.bbox[1]], box);
    const end = mapPt([region.bbox[2], region.bbox[3]], box);
    await p.mouse.move(start.x, start.y);
    await p.mouse.down();
    await p.mouse.move(end.x, end.y, { steps: 10 });
    await p.mouse.up();
    await sleep(400);
  }
};

let tab;
try {
  tab = await openTab(CFG.editUrl);
  await sleep(1800);
  await dismissFlowOverlays(tab);

  let gate = await detectFlowGate(tab);
  if (gate.blocked) {
    emitResult({ ok: false, reason: gate.reason, url: gate.url });
    return;
  }

  const beforeUrl = tab.url();
  const beforeIds = extractFlowIds(beforeUrl);
  let beforeHistoryCount = await collectHistoryCount(tab);
  let beforeCanvasSig = await snapshotCanvasSig(tab);
  let transformApplied = false;
  let submitted = false;
  const genBtn = tab.getByRole("button", { name: /생성 시작|Generate/i }).first();
  const applyChangesBtn = tab.locator("button").filter({ hasText: /변경사항.*적용|Apply\\s+\\d+\\s+change|Apply\\s+changes?/i }).first();
  const floatingDoneBtn = tab.locator('button:not([aria-label="수정 완료"]):not([aria-label="Done editing" i])').filter({ hasText: /^완료$|^Done$/i }).first();

  const submitPendingEdit = async () => {
    beforeHistoryCount = await collectHistoryCount(tab);
    beforeCanvasSig = await snapshotCanvasSig(tab);
    if ((await applyChangesBtn.isVisible().catch(() => false)) && !(await applyChangesBtn.isDisabled().catch(() => true))) {
      await applyChangesBtn.click();
      return true;
    }
    if ((await genBtn.isVisible().catch(() => false)) && !(await genBtn.isDisabled().catch(() => true))) {
      await genBtn.click();
      return true;
    }
    return false;
  };

  if (CFG.kind === "image") {
    await enterImageEditMode(tab);
    const editBox = tab.getByRole("textbox", { name: /어떤 내용을 변경하려 하시나요|What would you like to change/i }).first();
    const fallbackRegion =
      CFG.region ||
      (CFG.transform && CFG.transform.srcBbox ? { label: CFG.transform.objectName, bbox: CFG.transform.srcBbox } : false);

    if (CFG.objectAction === "delete") {
      const sel = await selectNativeObject(
        tab,
        {
          objectName: (CFG.transform && CFG.transform.objectName) || (CFG.region && CFG.region.label) || "",
          srcBbox: (CFG.transform && CFG.transform.srcBbox) || (CFG.region && CFG.region.bbox) || false,
        },
        CFG.aspect,
      );
      if (sel.found) {
        await sleep(300);
        const delBtn = tab.locator('button[aria-label="삭제"], button[aria-label="Delete" i]').first();
        if (await clickIfVisible(delBtn, 3000, true)) {
          transformApplied = true;
          await sleep(600);
          if (await floatingDoneBtn.isVisible().catch(() => false)) {
            await floatingDoneBtn.click({ force: true }).catch(() => false);
            await sleep(800);
          }
          if (CFG.hasUserInstruction && CFG.prompt && (await editBox.isVisible().catch(() => false))) {
            await editBox.click();
            await tab.keyboard.insertText(" " + String(CFG.prompt).replace(/\\s*\\n+\\s*/g, " ").trim()).catch(() => false);
            await sleep(250);
          }
          submitted = await submitPendingEdit();
        }
      }
      if (!submitted) {
        if (fallbackRegion) await replayCanvasSelection(tab, fallbackRegion);
        await fillFlowTextbox(tab, editBox, CFG.prompt);
        await sleep(250);
      }
    } else if (CFG.transform && CFG.transform.dstBbox) {
      const tr = await replayObjectTransform(tab, CFG.transform, CFG.aspect);
      if (tr.appliedNative) {
        transformApplied = true;
        await clickIfVisible(floatingDoneBtn, 3000, true);
        await sleep(800);
        if (CFG.hasUserInstruction && CFG.prompt && (await editBox.isVisible().catch(() => false))) {
          await editBox.click();
          await tab.keyboard.insertText(" " + String(CFG.prompt).replace(/\\s*\\n+\\s*/g, " ").trim()).catch(() => false);
          await sleep(250);
        }
        submitted = await submitPendingEdit();
      } else {
        if (fallbackRegion) await replayCanvasSelection(tab, fallbackRegion);
        await fillFlowTextbox(tab, editBox, CFG.prompt);
        await sleep(250);
      }
    } else {
      await replayCanvasSelection(tab, CFG.region);
      await fillFlowTextbox(tab, editBox, CFG.prompt);
      await sleep(250);
    }
  } else {
    const videoBox = tab.getByRole("textbox", { name: /이 동영상을 어떻게 수정할지 설명하세요|Describe how to edit this video/i }).first();
    await fillFlowTextbox(tab, videoBox, CFG.prompt);
    await sleep(250);
  }

  if (!submitted) {
    beforeHistoryCount = await collectHistoryCount(tab);
    beforeCanvasSig = await snapshotCanvasSig(tab);
    if (await applyChangesBtn.isVisible().catch(() => false)) {
      await applyChangesBtn.click();
    } else {
      await genBtn.waitFor({ state: "visible", timeout: 10000 });
      await genBtn.click();
    }
  }

  const clickedAt = Date.now();
  const deadline = clickedAt + CFG.timeoutMs;
  let sawBusy = false;
  let updated = false;
  while (Date.now() < deadline) {
    await sleep(2500);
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
    const busy = await tab.locator('[role="progressbar"], [aria-busy="true"]').first().isVisible().catch(() => false);
    if (busy) sawBusy = true;

    const curIds = extractFlowIds(tab.url());
    if (curIds.assetId && curIds.assetId !== beforeIds.assetId && !busy) {
      updated = true;
      break;
    }
    const curHistoryCount = await collectHistoryCount(tab);
    if (curHistoryCount > beforeHistoryCount && !busy) {
      const sigAfter = await snapshotCanvasSig(tab);
      if (sigAfter === beforeCanvasSig) {
        await clickNewestHistoryItem(tab);
      }
      updated = true;
      break;
    }
    const elapsed = Date.now() - clickedAt;
    const dlVisible = await tab.getByRole("button", { name: /미디어 다운로드|Download/i }).first().isVisible().catch(() => false);
    const curCanvasSig = await snapshotCanvasSig(tab);
    if (elapsed >= 5000 && dlVisible && !busy && (sawBusy || (beforeCanvasSig && curCanvasSig && curCanvasSig !== beforeCanvasSig))) {
      updated = true;
      break;
    }
  }

  if (!updated) {
    emitResult({ ok: false, reason: "timeout", url: tab.url(), message: "Timed out waiting for edited asset" });
    return;
  }

  const dlInfo = await downloadFromEdit(tab, CFG.outputPath, 75000, {
    exportResolution: CFG.exportResolution,
    allowPaidExport: CFG.allowPaidExport,
  });
  const objects = CFG.kind === "image" ? await collectDetectedObjects(tab, CFG.aspect).catch(() => []) : [];
  const finalUrl = tab.url();
  const ids = extractFlowIds(finalUrl);
  emitResult({
    ok: true,
    projectId: ids.projectId || beforeIds.projectId,
    assetId: ids.assetId || beforeIds.assetId,
    projectUrl: "https://flow.google.com/project/" + (ids.projectId || beforeIds.projectId),
    editUrl: finalUrl,
    outputPath: CFG.outputPath,
    downloadedPath: dlInfo.downloadedPath,
    suggestedFilename: dlInfo.suggestedFilename,
    objects,
    transformApplied,
  });
${replCatchFinallySource()}
`);
}

export function buildAnimateScript(opts: {
	editUrl: string;
	prompt?: string;
	exportResolution?: string;
	allowPaidExport?: boolean;
	outputPath: string;
	timeoutMs?: number;
}): string {
	const timeoutMs = capReplTimeout(opts.timeoutMs, 105_000);
	const cfg = JSON.stringify({
		editUrl: opts.editUrl,
		prompt: opts.prompt ?? "",
		exportResolution: opts.exportResolution ?? "",
		allowPaidExport: Boolean(opts.allowPaidExport),
		outputPath: opts.outputPath,
		timeoutMs,
	});

	return wrapRepl(`
const CFG = ${cfg};
${sharedHelpersSource()}

let tab;
try {
  tab = await openTab(CFG.editUrl);
  await sleep(1800);
  await dismissFlowOverlays(tab);

  let gate = await detectFlowGate(tab);
  if (gate.blocked) {
    emitResult({ ok: false, reason: gate.reason, url: gate.url });
    return;
  }

  const beforeIds = extractFlowIds(tab.url());
  const beforeHrefs = new Set(await collectEditHrefs(tab));
  const beforeTiles = await collectTileSignatures(tab);
  const beforeTileLabels = new Set(beforeTiles.map((t) => t.label));

  const canvas = tab.locator("canvas").first();
  await canvas.waitFor({ state: "visible", timeout: 15000 });
  await canvas.hover();
  await sleep(400);

  const animateBtn = tab.locator("button").filter({ hasText: /애니메이션|Animate/i }).first();
  await animateBtn.click({ force: true });
  await sleep(800);

  if (CFG.prompt) {
    const promptBox = tab.getByRole("textbox", { name: /무엇을 만들고 싶으신가요|What would you like to create|이 동영상을 어떻게 수정할지 설명하세요|Describe/i }).first();
    if (await clickIfVisible(promptBox, 4000)) {
      await fillFlowTextbox(tab, promptBox, CFG.prompt);
      await sleep(250);
    }
  }

  await clickIfVisible(tab.getByRole("button", { name: /생성 시작|Generate|Create/i }), 5000);

  const deadline = Date.now() + CFG.timeoutMs;
  let targetUrl = "";
  while (Date.now() < deadline) {
    await sleep(3000);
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
    const curIds = extractFlowIds(tab.url());
    if (curIds.assetId && curIds.assetId !== beforeIds.assetId) {
      targetUrl = tab.url();
      break;
    }
    const hrefs = await collectEditHrefs(tab);
    const fresh = hrefs.find((h) => !beforeHrefs.has(h) && !h.includes(beforeIds.assetId));
    if (fresh) {
      targetUrl = fresh.startsWith("http") ? fresh : new URL(fresh, "https://flow.google.com").toString();
      break;
    }
    const curTiles = await collectTileSignatures(tab);
    const readyTile = findReadyNewTile(curTiles, beforeTiles, beforeTileLabels);
    if (readyTile) {
      const clickedUrl = await clickTileForEdit(tab, readyTile, beforeIds.assetId);
      if (clickedUrl) {
        targetUrl = clickedUrl;
        break;
      }
    }
  }

  if (!targetUrl) {
    emitResult({ ok: false, reason: "timeout", url: tab.url(), message: "Timed out waiting for animated video" });
    return;
  }

  if (tab.url() !== targetUrl) {
    await tab.goto(targetUrl, { waitUntil: "domcontentloaded" });
    await sleep(1500);
  }

  const dlInfo = await downloadFromEdit(tab, CFG.outputPath, 75000, {
    exportResolution: CFG.exportResolution,
    allowPaidExport: CFG.allowPaidExport,
  });
  const finalUrl = tab.url();
  const ids = extractFlowIds(finalUrl);
  emitResult({
    ok: true,
    projectId: ids.projectId || beforeIds.projectId,
    assetId: ids.assetId,
    projectUrl: "https://flow.google.com/project/" + (ids.projectId || beforeIds.projectId),
    editUrl: finalUrl,
    outputPath: CFG.outputPath,
    downloadedPath: dlInfo.downloadedPath,
    suggestedFilename: dlInfo.suggestedFilename,
  });
${replCatchFinallySource()}
`);
}

export function buildInspectObjectsScript(opts: {
	editUrl: string;
	aspect?: string;
	timeoutMs?: number;
}): string {
	const timeoutMs = capReplTimeout(opts.timeoutMs, 45_000);
	const cfg = JSON.stringify({
		editUrl: opts.editUrl,
		aspect: opts.aspect ?? "",
		timeoutMs,
	});

	return wrapRepl(`
const CFG = ${cfg};
${sharedHelpersSource()}

let tab;
try {
  tab = await openTab(CFG.editUrl);
  await sleep(1800);
  await dismissFlowOverlays(tab);

  const gate = await detectFlowGate(tab);
  if (gate.blocked) {
    emitResult({ ok: false, reason: gate.reason, url: gate.url });
    return;
  }

  const objects = await collectDetectedObjects(tab, CFG.aspect);
  emitResult({ ok: true, objects, url: tab.url() });
${replCatchFinallySource()}
`);
}
