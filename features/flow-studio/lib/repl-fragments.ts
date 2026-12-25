import { renameProjectTitleHelperSource } from "./repl-helpers.ts";

export function openFlowProjectFragment(): string {
	return `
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
    const alreadyVisible = await newBtn.isVisible({ timeout: 1500 }).catch(() => false);
    if (!alreadyVisible) {
      const projectsTab = tab.getByRole("tab", { name: /프로젝트|Projects/i }).first();
      if (await projectsTab.isVisible({ timeout: 3000 }).catch(() => false)) {
        await projectsTab.click();
        await sleep(800);
      }
    }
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

  const openedProjectId = extractFlowIds(tab.url()).projectId;
  const canonicalProjectUrl = openedProjectId ? "https://flow.google.com/project/" + openedProjectId : tab.url().split("/edit/")[0];
  if (openedProjectId && /\\/(?:chat|edit|tools|trash)(?:\\/|$)/.test(tab.url())) {
    await tab.goto(canonicalProjectUrl, { waitUntil: "domcontentloaded" });
    await sleep(1400);
    await dismissFlowOverlays(tab);
  }

${renameProjectTitleHelperSource()}
  if (createdNewProject && CFG.projectTitle) {
    await renameProjectTitle(tab, CFG.projectTitle);
  }
`.trim();
}

export function pollProjectAssetsFragment(opts: {
	projectUrlExpr: string;
	timeoutExpr: string;
	sleepMs: number;
	preSleep: boolean;
}): string {
	return `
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
  for (const prevUrl of CFG.knownFoundUrls || []) addFoundUrl(prevUrl);

  const findNextReadyTile = (curTiles) => {
    const byLabel = curTiles.find((t) => !t.hasBusy && t.label && !beforeTileLabels.has(t.label) && !isUploadedFilenameLabel(t.label) && !clickedTileLabels.has(t.label));
    if (byLabel) return byLabel;
    const fallback = findReadyNewTile(curTiles, beforeTiles, beforeTileLabels);
    if (fallback && (!fallback.label || !clickedTileLabels.has(fallback.label))) return fallback;
    return null;
  };

  const deadline = Date.now() + ${opts.timeoutExpr};
  let firstFoundAt = foundByAsset.size > 0 ? Date.now() : 0;
  let sawBusy = false;
  while (Date.now() < deadline) {
    ${opts.preSleep ? `await sleep(${opts.sleepMs});` : ""}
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
    if (/\\/chat\\//.test(tab.url()) && ${opts.projectUrlExpr}) {
      await tab.goto(${opts.projectUrlExpr}, { waitUntil: "domcontentloaded" });
      await sleep(1200);
    }
    if (/\\/edit\\/[^/?#]+/.test(tab.url())) {
      addFoundUrl(tab.url());
      if (foundByAsset.size >= CFG.count) break;
      if (CFG.count > 1) {
        if (!firstFoundAt && foundByAsset.size > 0) firstFoundAt = Date.now();
        await tab.goto(${opts.projectUrlExpr}, { waitUntil: "domcontentloaded" });
        await sleep(1100);
      }
    }
    const hrefs = await collectEditHrefs(tab);
    for (const h of hrefs) addFoundUrl(h);
    if (foundByAsset.size >= CFG.count) break;

    const curTiles = await collectTileSignatures(tab);
    if (curTiles.some((t) => t.hasBusy)) sawBusy = true;
    const readyTile = findNextReadyTile(curTiles);
    if (readyTile) {
      if (readyTile.label) clickedTileLabels.add(readyTile.label);
      const clickedUrl = await clickTileForEdit(tab, readyTile, "");
      const added = clickedUrl ? addFoundUrl(clickedUrl) : false;
      if (foundByAsset.size >= CFG.count) break;
      if (/\\/edit\\/[^/?#]+/.test(tab.url()) && (!added || CFG.count > 1)) {
        if (added && !firstFoundAt && foundByAsset.size > 0) firstFoundAt = Date.now();
        await tab.goto(${opts.projectUrlExpr}, { waitUntil: "domcontentloaded" });
        await sleep(1100);
      }
    }
    if (foundByAsset.size > 0 && !firstFoundAt) firstFoundAt = Date.now();
    if (CFG.count > 1 && firstFoundAt > 0 && Date.now() - firstFoundAt >= 20000) break;
    ${opts.preSleep ? "" : `await sleep(${opts.sleepMs});`}
  }
`.trim();
}

export function downloadAssetsAndEmitFragment(opts: { projectUrlExpr: string; statusField?: string }): string {
	return `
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
  const finalProjectId = firstIds.projectId || extractFlowIds(${opts.projectUrlExpr}).projectId;
  const finalProjectUrl = finalProjectId ? "https://flow.google.com/project/" + finalProjectId : ${opts.projectUrlExpr};
  emitResult({
    ok: true,
    ${opts.statusField ? `status: ${JSON.stringify(opts.statusField)},` : ""}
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
`.trim();
}
