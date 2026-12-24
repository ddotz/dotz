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

const fillGeneratePrompt = async (p, target, kind, rawPrompt) => {
  const clean = String(rawPrompt || "").replace(/\\s*\\n+\\s*/g, " ").trim();
  if (!target.isAgentChat) {
    await fillFlowTextbox(p, target.box, clean);
    return;
  }
  const slashCmd = kind === "video" ? "/video" : "/image";
  const modeChip = p.getByRole("button", { name: kind === "video" ? /^\\/video$|^동영상$|^Video$/i : /^\\/image$|^이미지$|^Image$/i }).first();
  const hasSlashPrefix = /^\\/(?:image|video)\\b/i.test(clean);
  if (await clickIfVisible(modeChip, 1000)) {
    await sleep(250);
    await fillFlowTextbox(p, target.box, clean);
    return;
  }
  if (hasSlashPrefix) {
    await fillFlowTextbox(p, target.box, clean);
    return;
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
  await sleep(350);
  const slashOpt = p.locator('[role="option"], [role="menuitem"]').filter({ hasText: new RegExp(slashCmd.replace("/", "\\\\/"), "i") }).first();
  if (await clickIfVisible(slashOpt, 1200)) {
    await sleep(200);
    await p.keyboard.insertText(clean).catch(() => false);
    await sleep(200);
  } else {
    await p.keyboard.insertText(" " + clean).catch(() => false);
    await sleep(200);
  }
  const currentText = await target.box.evaluate((el) => ("value" in el ? String(el.value || "") : (el.innerText || el.textContent || "")).trim()).catch(() => "");
  if (!currentText) {
    await fillFlowTextbox(p, target.box, slashCmd + " " + clean);
  }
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

export function nativeExtractHelpersSource(): string {
	return `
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
    clickedAction = await clickIfVisible(removeBgBtn, 5000, true);
  } else {
    const nb3Btn = p.getByRole("button", { name: /추출\\s*NB3|Extract\\s*NB3/i })
      .filter({ hasNotText: /배경\\s*삭제|Remove\\s*background/i })
      .first();
    clickedAction = await clickIfVisible(nb3Btn, 4000, true);
    if (!clickedAction) {
      const plainBtn = p.locator('button:not([aria-label="추출"]):not([aria-label="Extract" i])')
        .filter({ hasText: /^추출$|^Extract$/i })
        .last();
      clickedAction = await clickIfVisible(plainBtn, 3000, true);
    }
  }
  if (!clickedAction) {
    return {
      ok: false,
      reason: "extract_action_unavailable",
      message: "Flow native NB3 action button not visible for " + action,
    };
  }

  await sleep(800);
  if (await floatingDoneBtn.isVisible().catch(() => false)) {
    await floatingDoneBtn.click({ force: true }).catch(() => false);
    await sleep(800);
  }
  await submitPendingEdit();
  return { ok: true, transformApplied: true, submitted: true };
};
`.trim();
}
