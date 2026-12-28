export function configureSettingsHelperSource(): string {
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

export function generatePromptHelpersSource(): string {
	return `
const locateGeneratePromptBox = async (p) => {
  const legacyBox = p.getByRole("textbox", { name: /무엇을 만들고 싶으신가요|What would you like to create/i }).first();
  if (await legacyBox.isVisible({ timeout: 2500 }).catch(() => false)) {
    return { box: legacyBox, isAgentChat: false };
  }
  const agentRoleBox = p.getByRole("textbox", { name: /목표를 설명하고|Describe your goal/i }).first();
  if (await agentRoleBox.isVisible({ timeout: 2500 }).catch(() => false)) {
    return { box: agentRoleBox, isAgentChat: true };
  }
  const agentFallback = p.locator(
    'textarea[placeholder*="목표를 설명하고"], textarea[placeholder*="Describe your goal" i], [role="textbox"][aria-label*="목표를 설명하고"], [contenteditable="true"][data-placeholder*="목표를 설명하고"], [contenteditable="true"][role="textbox"]'
  ).last();
  if (await agentFallback.isVisible({ timeout: 3000 }).catch(() => false)) {
    return { box: agentFallback, isAgentChat: true };
  }
  return { box: legacyBox, isAgentChat: false };
};

const locateDirectPromptBox = async (p, fallbackBox) => {
  const directRoleBox = p.getByRole("textbox", {
    name: /이미지를 설명하세요|동영상을 설명하세요|Describe (?:your )?(?:image|video)|무엇을 만들고 싶으신가요|What would you like to create/i,
  }).first();
  if (await directRoleBox.isVisible({ timeout: 2500 }).catch(() => false)) {
    return directRoleBox;
  }
  const visibleBox = p.locator('[role="textbox"][contenteditable="true"], textarea, [role="textbox"]').first();
  if (await visibleBox.isVisible({ timeout: 2000 }).catch(() => false)) {
    return visibleBox;
  }
  return fallbackBox;
};

const fillGeneratePrompt = async (p, target, kind, rawPrompt) => {
  const clean = String(rawPrompt || "").replace(/\\s*\\n+\\s*/g, " ").trim();
  if (!target.isAgentChat) {
    await fillFlowTextbox(p, target.box, clean);
    return target.box;
  }
  const slashCmd = kind === "video" ? "/video" : "/image";
  const modeChip = p.getByRole("button", { name: kind === "video" ? /^\\/video$|^동영상$|^Video$/i : /^\\/image$|^이미지$|^Image$/i }).first();
  const hasSlashPrefix = /^\\/(?:image|video)\\b/i.test(clean);
  if (await clickIfVisible(modeChip, 1000)) {
    await sleep(300);
    await configureSettings(p);
    const activeBox = await locateDirectPromptBox(p, target.box);
    await fillFlowTextbox(p, activeBox, clean);
    return activeBox;
  }
  if (hasSlashPrefix) {
    await fillFlowTextbox(p, target.box, clean);
    return target.box;
  }
  await dismissFlowOverlays(p);
  await target.box.waitFor({ state: "visible", timeout: 15000 });
  await target.box.click().catch(() => false);
  await target.box.evaluate((el) => {
    if (typeof el.focus === "function") el.focus();
  }).catch(() => false);
  await sleep(150);
  await p.keyboard.press("Meta+A").catch(() => false);
  await p.keyboard.press("Control+A").catch(() => false);
  await p.keyboard.press("Backspace").catch(() => false);
  await sleep(100);
  await p.keyboard.insertText(slashCmd).catch(() => false);
  await sleep(450);
  const slashOpt = p.locator('[role="option"], [role="menuitem"]').filter({ hasText: new RegExp(slashCmd.replace("/", "\\\\/"), "i") }).first();
  if (await clickIfVisible(slashOpt, 1500)) {
    await sleep(400);
    await configureSettings(p);
    const activeBox = await locateDirectPromptBox(p, target.box);
    await fillFlowTextbox(p, activeBox, clean);
    return activeBox;
  }
  await p.keyboard.insertText(" " + clean).catch(() => false);
  await sleep(200);
  const activeBox = await locateDirectPromptBox(p, target.box);
  const currentText = await activeBox.evaluate((el) => ("value" in el ? String(el.value || "") : (el.innerText || el.textContent || "")).trim()).catch(() => "");
  if (!currentText) {
    await fillFlowTextbox(p, activeBox, slashCmd + " " + clean);
  }
  return activeBox;
};

const resolveGenerateSubmitButton = async (p) => {
  const primary = p.getByRole("button", { name: /생성 시작|Generate|Create/i }).first();
  if (await primary.isVisible({ timeout: 2500 }).catch(() => false)) {
    return primary;
  }
  const sendBtn = p.getByRole("button", { name: /보내기|전송|Send|Submit/i }).first();
  if (await sendBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
    return sendBtn;
  }
  return primary;
};
`.trim();
}

export function selectHistoryTileSource(): string {
	return `
const selectHistoryTile = async (p, targetIdx) => {
  if (typeof targetIdx !== "number" || targetIdx < 0) {
    return { ok: true, selectedHistoryIndex: -1, historyCount: 0 };
  }
  const hRegion = p.getByRole("region", { name: /기록|History/i }).first();
  const visible = await hRegion.isVisible({ timeout: 2500 }).catch(() => false);
  if (!visible) {
    if (targetIdx === 0) return { ok: true, selectedHistoryIndex: 0, historyCount: 0 };
    return {
      ok: false,
      reason: "history_index_out_of_range",
      message: "Requested historyIndex " + targetIdx + " but Flow History panel is not visible (available tiles: 0)",
      historyCount: 0,
    };
  }
  const tileImgs = hRegion.locator('img[alt*="타일"], img[alt*="tile" i]');
  let cnt = await tileImgs.count().catch(() => 0);
  let items = tileImgs;
  if (cnt === 0) {
    const fallbackItems = hRegion.locator('button, a, [role="button"], [role="option"], [role="listitem"], [role="group"]');
    cnt = await fallbackItems.count().catch(() => 0);
    items = fallbackItems;
  }
  if (cnt === 0 && targetIdx === 0) {
    return { ok: true, selectedHistoryIndex: 0, historyCount: 0 };
  }
  if (targetIdx >= cnt) {
    return {
      ok: false,
      reason: "history_index_out_of_range",
      message: "Requested historyIndex " + targetIdx + " is out of range for Flow History panel (available tiles: " + cnt + ")",
      historyCount: cnt,
    };
  }
  try {
    await items.nth(targetIdx).click({ force: true });
  } catch (err) {
    return {
      ok: false,
      reason: "history_select_failed",
      message: "Failed to click Flow History tile " + targetIdx + ": " + String(err && err.message ? err.message : err),
      historyCount: cnt,
    };
  }
  await sleep(1500);
  return { ok: true, selectedHistoryIndex: targetIdx, historyCount: cnt };
};
`.trim();
}

export function nativeExtractHelpersSource(): string {
	return `
const collectHistoryCount = async (p) => {
  return await p.evaluate(() => {
    const region = document.querySelector('[role="region"][aria-label*="기록"], [role="region"][aria-label*="History" i], [aria-label="기록"], [aria-label="History" i]');
    if (!region) return 0;
    const tileImgs = region.querySelectorAll('img[alt*="타일"], img[alt*="tile" i]');
    if (tileImgs.length > 0) return tileImgs.length;
    const items = region.querySelectorAll('button, a, [role="button"], [role="option"], [role="listitem"], [role="group"]');
    return items.length;
  }).catch(() => 0);
};

const clickNewestHistoryItem = async (p) => {
  const region = p.getByRole("region", { name: /기록|History/i }).first();
  const visible = await region.isVisible().catch(() => false);
  if (!visible) return false;
  const tileImgs = region.locator('img[alt*="타일"], img[alt*="tile" i]');
  const tileCount = await tileImgs.count().catch(() => 0);
  if (tileCount > 0) {
    await tileImgs.nth(tileCount - 1).click({ force: true }).catch(() => false);
    await sleep(1200);
    return true;
  }
  const items = region.locator('button, a, [role="button"], [role="option"], [role="group"]');
  const count = await items.count().catch(() => 0);
  if (count <= 0) return false;
  const target = items.nth(count - 1);
  await target.click({ force: true }).catch(() => false);
  await sleep(1200);
  return true;
};

const openExtractedLibraryAsset = async (p, projectId, prevAssetId) => {
  if (!projectId) return false;
  await p.goto("https://flow.google.com/project/" + projectId, { waitUntil: "domcontentloaded" });
  const tile = p.locator('img[alt*="타일"], img[alt*="tile" i]').first();
  if (!(await tile.waitFor({ state: "visible", timeout: 12000 }).then(() => true).catch(() => false))) {
    return false;
  }
  await sleep(800);
  await tile.click({ force: true }).catch(() => false);
  const navDeadline = Date.now() + 12000;
  while (Date.now() < navDeadline) {
    await sleep(400);
    const ids = extractFlowIds(p.url());
    if (ids.assetId && ids.assetId !== prevAssetId) {
      await sleep(1500);
      return true;
    }
  }
  return false;
};

const selectPrimaryForegroundObject = async (p, aspectStr) => {
  await enterImageEditMode(p);
  let scan = await scanDetectedObjectNodes(p, aspectStr);
  for (let attempt = 0; attempt < 5 && scan.items.length === 0; attempt++) {
    await sleep(300);
    scan = await scanDetectedObjectNodes(p, aspectStr);
  }
  if (!scan.items.length) return false;
  const bgRe = /^(background|sky|wall|window|ceiling|floor|ground|table|wooden table|desk|curtain|backdrop|surface|room)$/i;
  const fgItems = scan.items.filter((it) => !bgRe.test(String(it.name || "").trim()));
  const pool = fgItems.length > 0 ? fgItems : scan.items;
  let best = pool[0];
  let bestScore = -Infinity;
  for (const it of pool) {
    const [x1, y1, x2, y2] = it.bbox;
    const area = Math.max(1, (x2 - x1) * (y2 - y1));
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const dist = Math.hypot(cx - 500, cy - 500);
    const score = area / 10000 - dist / 40;
    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  const btn = p.locator("button[aria-label]").nth(best.domIndex);
  await btn.click({ force: true });
  await sleep(400);
  return true;
};

const runNativeExtractAction = async (p, action, opts, floatingDoneBtn, submitPendingEdit) => {
  if (action === "extract_object") {
    const sel = await selectNativeObject(
      p,
      { objectName: opts.objectName || "", srcBbox: opts.srcBbox || false },
      opts.aspect || "",
    );
    if (!sel.found) {
      if (opts.fallbackRegion) {
        await replayCanvasSelection(p, opts.fallbackRegion);
      } else {
        return {
          ok: false,
          reason: "object_not_found",
          message: "Could not find target object on Flow canvas: " + (opts.objectName || "unknown"),
        };
      }
    }
    await sleep(300);
  } else if (action === "remove_bg") {
    const extractCheck = p.locator(
      '.mode-pill-row button[aria-label="추출"], .mode-pill-row button[aria-label="Extract" i]'
    ).first();
    if (!(await extractCheck.isVisible({ timeout: 800 }).catch(() => false))) {
      let selected = false;
      if (opts.objectName || opts.srcBbox) {
        const sel = await selectNativeObject(
          p,
          { objectName: opts.objectName || "", srcBbox: opts.srcBbox || false },
          opts.aspect || "",
        );
        selected = Boolean(sel.found);
      }
      if (!selected) {
        selected = await selectPrimaryForegroundObject(p, opts.aspect || "");
      }
      if (!selected && opts.fallbackRegion) {
        await replayCanvasSelection(p, opts.fallbackRegion);
      }
      await sleep(300);
    }
  }

  const extractPill = p.locator(
    '.mode-pill-row button[aria-label="추출"], .mode-pill-row button[aria-label="Extract" i], button[aria-label="추출"], button[aria-label="Extract" i]'
  ).first();
  const openedExtract = await clickIfVisible(extractPill, 5000, true);
  if (!openedExtract) {
    return {
      ok: false,
      reason: "extract_toolbar_unavailable",
      message: "Flow image edit extract toolbar button not found",
    };
  }
  await sleep(500);

  let clickedAction = false;
  if (action === "remove_bg") {
    const removeBgBtn = p.getByRole("button", { name: /배경\\s*삭제\\s*NB3|배경\\s*삭제|Remove\\s*background\\s*NB3|Remove\\s*background/i }).first();
    clickedAction = (await clickIfVisible(removeBgBtn, 5000, false)) || (await clickIfVisible(removeBgBtn, 2000, true));
  } else {
    const nb3Btn = p.getByRole("button", { name: /추출\\s*NB3|Extract\\s*NB3/i })
      .filter({ hasNotText: /배경\\s*삭제|Remove\\s*background/i })
      .first();
    clickedAction = (await clickIfVisible(nb3Btn, 4000, false)) || (await clickIfVisible(nb3Btn, 2000, true));
    if (!clickedAction) {
      const plainBtn = p.locator('button:not([aria-label="추출"]):not([aria-label="Extract" i])')
        .filter({ hasText: /^추출$|^Extract$/i })
        .last();
      clickedAction = (await clickIfVisible(plainBtn, 3000, false)) || (await clickIfVisible(plainBtn, 1500, true));
    }
  }
  if (!clickedAction) {
    return {
      ok: false,
      reason: "extract_action_unavailable",
      message: "Flow native NB3 action button not visible for " + action,
    };
  }

  await sleep(500);
  const extractDoneBtn = p.locator('.extract-panel button').filter({ hasText: /^완료$|^Done$/i }).last();
  let clickedDone = false;
  if (await extractDoneBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
    for (let i = 0; i < 10; i++) {
      if (!(await extractDoneBtn.isDisabled().catch(() => false))) break;
      await sleep(200);
    }
    clickedDone = await extractDoneBtn.click().then(() => true).catch(() => false);
    if (!clickedDone) {
      clickedDone = await extractDoneBtn.click({ force: true }).then(() => true).catch(() => false);
    }
    await sleep(800);
  }
  if (!clickedDone && (await floatingDoneBtn.isVisible().catch(() => false))) {
    clickedDone = await floatingDoneBtn.click({ force: true }).then(() => true).catch(() => false);
    await sleep(800);
  }
  const submittedNow = await submitPendingEdit();
  return { ok: true, transformApplied: true, submitted: clickedDone || submittedNow };
};
`.trim();
}
