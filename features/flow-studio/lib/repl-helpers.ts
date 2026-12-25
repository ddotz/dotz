const MAX_REPL_TIMEOUT_MS = 105_000;

export function capReplTimeout(raw: number | undefined, fallback: number): number {
	const value = typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
	return Math.max(10_000, Math.min(Math.round(value), MAX_REPL_TIMEOUT_MS));
}

export function computeImageRectInCanvas(
	canvasBox: { x: number; y: number; width: number; height: number },
	aspectStr?: string,
): { x: number; y: number; width: number; height: number } {
	if (!aspectStr || canvasBox.width <= 0 || canvasBox.height <= 0) {
		return { x: canvasBox.x, y: canvasBox.y, width: canvasBox.width, height: canvasBox.height };
	}
	const m = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(aspectStr);
	if (!m) {
		return { x: canvasBox.x, y: canvasBox.y, width: canvasBox.width, height: canvasBox.height };
	}
	const aw = Number(m[1]);
	const ah = Number(m[2]);
	if (!Number.isFinite(aw) || !Number.isFinite(ah) || aw <= 0 || ah <= 0) {
		return { x: canvasBox.x, y: canvasBox.y, width: canvasBox.width, height: canvasBox.height };
	}
	const targetRatio = aw / ah;
	const canvasRatio = canvasBox.width / canvasBox.height;
	const round2 = (v: number) => Math.round(v * 100) / 100;
	if (Math.abs(targetRatio - canvasRatio) < 1e-6) {
		return { x: canvasBox.x, y: canvasBox.y, width: canvasBox.width, height: canvasBox.height };
	}
	if (targetRatio > canvasRatio) {
		const width = canvasBox.width;
		const height = width / targetRatio;
		return {
			x: round2(canvasBox.x),
			y: round2(canvasBox.y + (canvasBox.height - height) / 2),
			width: round2(width),
			height: round2(height),
		};
	}
	const height = canvasBox.height;
	const width = height * targetRatio;
	return {
		x: round2(canvasBox.x + (canvasBox.width - width) / 2),
		y: round2(canvasBox.y),
		width: round2(width),
		height: round2(height),
	};
}

export function replCatchFinallySource(keepTabVar?: string): string {
	const closeCond = keepTabVar ? `tab && !${keepTabVar}` : "tab";
	return `} catch (err) {
  if (err && err.code === "policy_blocked") {
    emitResult({ ok: false, reason: "policy_blocked", message: String(err.message || "Policy blocked").slice(0, 280), url: tab ? tab.url() : "" });
  } else {
    const errMsg = [err && err.name, err && err.message, err && err.stack].filter(Boolean).join(" | ") || String(err);
    emitResult({ ok: false, reason: "script_error", message: errMsg.slice(0, 600), url: tab ? tab.url() : "" });
  }
} finally {
  if (${closeCond}) {
    try {
      await closeTab(tab);
    } catch (e) {
      void e;
    }
  }
}`;
}

function coreHelpersSource(): string {
	return `
const emitResult = (payload) => {
  console.log("FLOW_RESULT_JSON:" + JSON.stringify(payload));
};

const extractFlowIds = (rawUrl) => {
  const projMatch = /\\/project\\/([^/?#]+)/.exec(rawUrl || "");
  const assetMatch = /\\/edit\\/([^/?#]+)/.exec(rawUrl || "");
  return {
    projectId: projMatch ? projMatch[1] : "",
    assetId: assetMatch ? assetMatch[1] : "",
  };
};

const detectFlowGate = async (p) => {
  const url = p.url();
  if (/accounts\\.google\\.com|\\/ServiceLogin|\\/signin/i.test(url)) {
    return { blocked: true, reason: "login_required", url };
  }
  const state = await p.evaluate(() => {
    const frames = Array.from(document.querySelectorAll("iframe"));
    for (const f of frames) {
      const src = (f.getAttribute("src") || "") + " " + (f.getAttribute("title") || "");
      if (/recaptcha|captcha|challenge/i.test(src)) {
        const rect = f.getBoundingClientRect();
        const style = window.getComputedStyle(f);
        if (style.display !== "none" && style.visibility !== "hidden" && rect.width > 120 && rect.height > 120) {
          return "captcha_required";
        }
      }
    }
    const bodyText = (document.body && document.body.innerText) || "";
    if (/verify you are human|로봇이 아닙니다|unusual traffic/i.test(bodyText)) {
      return "captcha_required";
    }
    if (/sign in to continue|계속하려면 로그인/i.test(bodyText)) {
      return "login_required";
    }
    return "";
  }).catch(() => "");
  if (state) return { blocked: true, reason: state, url };
  return { blocked: false, reason: "", url };
};

const detectPolicyRefusal = async (p) => {
  return await p.evaluate(() => {
    const policyRe = /정책|가이드라인|안전\\s*필터|생성할\\s*수\\s*없|만들\\s*수\\s*없|차단되|위반|violates?|policy|safety|unable to generate|couldn'?t generate|can'?t generate|blocked|not allowed|harmful|inappropriate/i;
    const footerRe = /privacy policy|terms of service|개인정보처리방침|서비스\\s*약관/i;
    const isVisible = (el) => {
      if (!el) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
      const r = el.getBoundingClientRect();
      return r.width > 10 && r.height > 8;
    };
    const isIgnored = (el) => Boolean(el.closest('footer, [role="contentinfo"], nav, [role="navigation"]'));
    const inspectNodes = (nodes, maxLen) => {
      for (const el of nodes) {
        if (isIgnored(el) || !isVisible(el)) continue;
        const txt = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
        if (!txt || txt.length > maxLen) continue;
        if (footerRe.test(txt) && !/생성할\\s*수\\s*없|만들\\s*수\\s*없|차단되|위반|violates?|unable to generate|couldn'?t generate|can'?t generate|blocked|not allowed|harmful|inappropriate/i.test(txt)) {
          continue;
        }
        if (policyRe.test(txt)) {
          return { blocked: true, message: txt.slice(0, 280) };
        }
      }
      return null;
    };
    const primary = document.querySelectorAll(
      '[role="alert"], [role="alertdialog"], [role="status"], [role="dialog"], [aria-live="assertive"], [aria-live="polite"], [class*="snackbar" i], [class*="toast" i], [class*="banner" i], [class*="error" i], [data-testid*="error" i]'
    );
    const hitPrimary = inspectNodes(primary, 600);
    if (hitPrimary) return hitPrimary;
    const fallback = document.querySelectorAll('main p, main span, main div, [role="main"] p, [role="main"] span');
    const redOrShort = [];
    for (const el of fallback) {
      if (el.children.length > 3 || isIgnored(el) || !isVisible(el)) continue;
      const txt = (el.innerText || "").replace(/\\s+/g, " ").trim();
      if (!txt || txt.length < 8 || txt.length > 260) continue;
      const cls = String(el.className || "");
      const color = window.getComputedStyle(el).color || "";
      const m = /rgb\\((\\d+),\\s*(\\d+),\\s*(\\d+)/.exec(color);
      const isRed = m ? Number(m[1]) > 165 && Number(m[2]) < 110 && Number(m[3]) < 110 : false;
      if (isRed || /error|warn|danger|alert|fail|refus|block|toast/i.test(cls)) {
        redOrShort.push(el);
      }
    }
    const hitFallback = inspectNodes(redOrShort, 260);
    if (hitFallback) return hitFallback;
    return { blocked: false, message: "" };
  }).catch(() => ({ blocked: false, message: "" }));
};

const collectTileSignatures = async (p) => {
  return await p.evaluate(() => {
    const groups = Array.from(document.querySelectorAll('[role="group"][aria-label]'));
    const tileRe = /thumbnail|image|video|asset|clip|frame|generated|생성|타일|이미지|동영상|영상|미디어|결과/i;
    const busyRe = /생성\\s*중|Generating|Loading|\\b\\d{1,3}%/i;
    const out = [];
    for (let i = 0; i < groups.length; i++) {
      const el = groups[i];
      if (el.closest('header, nav, [role="toolbar"], [role="navigation"], [role="menubar"], [role="banner"]')) continue;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 48 || rect.height < 48) continue;
      const label = (el.getAttribute("aria-label") || "").trim();
      const hasMedia = Boolean(el.querySelector('img, video, canvas, [role="progressbar"], [aria-busy="true"]'));
      const inMainGrid = Boolean(el.closest('main, [role="grid"], [role="list"], [role="main"]'));
      if (!hasMedia && !tileRe.test(label) && !inMainGrid) continue;
      const text = (el.innerText || "").replace(/\\s+/g, " ").trim();
      const imgs = Array.from(el.querySelectorAll("img"));
      const hasUnloadedImg = imgs.length > 0 && imgs.every((im) => !im.complete || im.naturalWidth === 0);
      const hasBusy =
        el.getAttribute("aria-busy") === "true" ||
        Boolean(el.querySelector('[role="progressbar"], [aria-busy="true"]')) ||
        hasUnloadedImg ||
        busyRe.test(label + " " + text);
      out.push({ index: i, label, hasBusy });
    }
    return out;
  }).catch(() => []);
};

const isUploadedFilenameLabel = (lbl) => /^\\d{10,}-[a-z0-9]{4}-.+\\.(?:jpe?g|png|webp)$/i.test(String(lbl || "").trim());

const findReadyNewTile = (curTiles, beforeTiles, beforeLabels) => {
  const isFresh = (t) => !t.hasBusy && (!t.label || (!beforeLabels.has(t.label) && !isUploadedFilenameLabel(t.label)));
  const byLabel = curTiles.find((t) => t.label && isFresh(t));
  if (byLabel) return byLabel;
  if (curTiles.length > beforeTiles.length) {
    const firstBefore = beforeTiles[0] ? beforeTiles[0].label : "";
    if (curTiles[0] && curTiles[0].label !== firstBefore && isFresh(curTiles[0])) {
      return curTiles[0];
    }
    for (let i = curTiles.length - 1; i >= 0; i--) {
      if (isFresh(curTiles[i])) return curTiles[i];
    }
  }
  return null;
};

const clickTileForEdit = async (p, tile, excludeAssetId) => {
  const loc = p.locator('[role="group"][aria-label]').nth(tile.index);
  try {
    await loc.click({ timeout: 5000 });
  } catch (e) {
    void e;
    await loc.click({ force: true, timeout: 5000 }).catch(() => false);
  }
  await p.waitForURL((u) => {
    const ids = extractFlowIds(String(u));
    return Boolean(ids.assetId && ids.assetId !== excludeAssetId);
  }, { timeout: 15000 }).catch(() => false);
  const ids = extractFlowIds(p.url());
  return ids.assetId && ids.assetId !== excludeAssetId ? p.url() : "";
};

const ensureParentDir = async (filePath) => {
  const idx = filePath.lastIndexOf("/");
  if (idx > 0 && typeof fs !== "undefined" && typeof fs.mkdir === "function") {
    await fs.mkdir(filePath.slice(0, idx), { recursive: true }).catch(() => false);
  }
};

const clickIfVisible = async (locator, timeoutMs = 2500, force = false) => {
  try {
    await locator.first().waitFor({ state: "visible", timeout: timeoutMs });
    await locator.first().click(force ? { force: true } : undefined);
    return true;
  } catch (e) {
    void e;
    return false;
  }
};

const isPaidDownloadOption = (text) => {
  const s = String(text || "");
  if (/\\b0\\s*(?:크레딧|credit|credits|토큰|token)/i.test(s) || /무료|free/i.test(s)) return false;
  return /크레딧|credit|credits|토큰|token|coins|유료|\\b\\d+\\s*(?:cr|pt)\\b/i.test(s);
};

const downloadResolutionRank = (text) => {
  const s = String(text || "");
  if (/\\b8K\\b|4320p/i.test(s)) return 8000;
  if (/\\b4K\\b|2160p/i.test(s)) return 4000;
  if (/\\b2K\\b|1440p/i.test(s)) return 2000;
  if (/1080p/i.test(s)) return 1080;
  if (/\\b1K\\b/i.test(s)) return 1000;
  if (/720p/i.test(s)) return 720;
  if (/480p/i.test(s)) return 480;
  if (/360p/i.test(s)) return 360;
  if (/원본|Original/i.test(s)) return 500;
  if (/GIF|270p/i.test(s)) return 100;
  return 200;
};

const pickMenuIndex = (items, exportOpts) => {
  const enabled = items.map((it, idx) => ({ ...it, idx })).filter((it) => !it.disabled);
  if (enabled.length === 0) return 0;
  const reqRes = exportOpts && exportOpts.exportResolution ? String(exportOpts.exportResolution).trim() : "";
  const allowPaid = Boolean(exportOpts && exportOpts.allowPaidExport);
  if (reqRes) {
    const re = new RegExp("\\\\b" + reqRes.replace(/[.*+?^$()|[\\]\\\\]/g, "\\\\$&") + "\\\\b", "i");
    const matched = enabled.filter((it) => re.test(it.text));
    if (matched.length > 0) {
      const freeMatch = matched.find((it) => !isPaidDownloadOption(it.text));
      if (freeMatch) return freeMatch.idx;
      return matched[0].idx;
    }
  }
  const pool = allowPaid ? enabled : enabled.filter((it) => !isPaidDownloadOption(it.text));
  const nonGif = pool.filter((it) => !/\\bGIF\\b|애니메이션\\s*GIF/i.test(it.text));
  const candidates = nonGif.length > 0 ? nonGif : (pool.length > 0 ? pool : enabled);
  candidates.sort((a, b) => downloadResolutionRank(b.text) - downloadResolutionRank(a.text));
  return candidates[0].idx;
};

const downloadFromEdit = async (p, outPath, waitReadyMs = 75000, exportOpts = {}) => {
  await ensureParentDir(outPath);
  const dlBtn = p.getByRole("button", { name: /미디어 다운로드|Download|^다운로드$/i }).first();
  await dlBtn.waitFor({ state: "visible", timeout: 30000 });
  const readyDeadline = Date.now() + waitReadyMs;
  while (Date.now() < readyDeadline) {
    const disabled = await dlBtn.isDisabled().catch(() => true);
    if (!disabled) break;
    const refusal = await detectPolicyRefusal(p);
    if (refusal.blocked) {
      const err = new Error(refusal.message || "Policy blocked");
      err.code = "policy_blocked";
      throw err;
    }
    await sleep(1500);
  }
  const clickSelectedMenuItem = async () => {
    const menuItems = p.locator('[role="menuitem"]');
    const items = await menuItems.evaluateAll((els) => els.map((el) => ({
      text: (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim(),
      disabled: el.getAttribute("aria-disabled") === "true" || el.hasAttribute("disabled"),
    })));
    const idx = pickMenuIndex(items, exportOpts);
    const chosen = items[idx] ? items[idx].text : "";
    const dlWaitMs = /업스케일|upscale|4K|8K|1080p/i.test(chosen) ? 95000 : 45000;
    const [dl] = await Promise.all([
      p.waitForEvent("download", { timeout: dlWaitMs }),
      menuItems.nth(idx).click(),
    ]);
    return { dl, chosen };
  };
  const hasPopup = await dlBtn.getAttribute("aria-haspopup").catch(() => "");
  let download;
  let selectedExportLabel = "";
  if (hasPopup === "menu" || hasPopup === "listbox" || hasPopup === "true") {
    await dlBtn.click();
    await p.locator('[role="menuitem"]').first().waitFor({ state: "visible", timeout: 5000 });
    const res = await clickSelectedMenuItem();
    download = res.dl;
    selectedExportLabel = res.chosen;
  } else {
    const dlPromise = p.waitForEvent("download", { timeout: 45000 }).catch(() => null);
    await dlBtn.click();
    const menuAppeared = await p.locator('[role="menuitem"]').first().waitFor({ state: "visible", timeout: 2000 }).then(() => true).catch(() => false);
    if (menuAppeared) {
      const res = await clickSelectedMenuItem();
      download = res.dl;
      selectedExportLabel = res.chosen;
    } else {
      download = await dlPromise;
    }
  }
  if (!download) throw new Error("Download event did not fire after clicking download button");
  const suggestedFilename = typeof download.suggestedFilename === "function" ? download.suggestedFilename() : "";
  let downloadedPath = "";
  if (typeof download.path === "function") {
    try {
      downloadedPath = (await download.path()) || "";
    } catch (e) {
      void e;
    }
  }
  if (!downloadedPath && typeof download.saveAs === "function") {
    await download.saveAs(outPath);
    downloadedPath = outPath;
  }
  if (downloadedPath && typeof fs !== "undefined" && typeof fs.stat === "function") {
    for (let i = 0; i < 20; i++) {
      const st = await fs.stat(downloadedPath).catch(() => null);
      if (st && st.size > 0) break;
      await sleep(250);
    }
  }
  return { downloadedPath, suggestedFilename, selectedExportLabel };
};

const dismissFlowOverlays = async (p) => {
  for (let i = 0; i < 3; i++) {
    const consentBtn = p.getByRole("button", { name: /^(동의함|나중에|모두 동의|시작하기|건너뛰기|Accept all|Accept|Later|Got it|I agree|Get started|Skip)$/i }).first();
    if (!(await consentBtn.isVisible({ timeout: 500 }).catch(() => false))) break;
    await consentBtn.click({ timeout: 2000 }).catch(() => false);
    await sleep(300);
  }
};

const fillFlowTextbox = async (p, locator, rawText) => {
  const clean = String(rawText || "").replace(/\\s*\\n+\\s*/g, " ").trim();
  await dismissFlowOverlays(p);
  await locator.waitFor({ state: "visible", timeout: 15000 });
  await locator.click().catch(() => false);
  await locator.evaluate((el) => {
    if (typeof el.focus === "function") el.focus();
  }).catch(() => false);
  await sleep(150);
  await p.keyboard.press("Meta+A").catch(() => false);
  await p.keyboard.press("Control+A").catch(() => false);
  await p.keyboard.press("Backspace").catch(() => false);
  await sleep(100);
  const readVal = () =>
    locator
      .evaluate((el) => ("value" in el ? String(el.value || "") : (el.innerText || el.textContent || "")))
      .catch(() => "");
  try {
    await p.keyboard.insertText(clean);
  } catch (e) {
    void e;
  }
  await sleep(200);
  if (!(await readVal()).trim()) {
    await locator.evaluate((el, txt) => {
      if (typeof el.focus === "function") el.focus();
      try {
        document.execCommand("selectAll", false);
        document.execCommand("insertText", false, txt);
      } catch (err) {
        void err;
      }
    }, clean).catch(() => false);
    await sleep(200);
  }
  if (!(await readVal()).trim()) {
    await locator.click().catch(() => false);
    await locator.pressSequentially(clean, { delay: 0 });
    await sleep(200);
  }
};

const collectEditHrefs = async (p) => {
  return await p.evaluate(() =>
    Array.from(document.querySelectorAll('a[href*="/edit/"]'))
      .map((el) => el.getAttribute("href") || "")
      .filter(Boolean)
  ).catch(() => []);
};
`.trim();
}

function objectHelpersSource(): string {
	return `
const computeImgRect = (canvasBox, aspectStr) => {
  if (!aspectStr || !canvasBox || canvasBox.width <= 0 || canvasBox.height <= 0) {
    return canvasBox;
  }
  const m = /^\\s*(\\d+(?:\\.\\d+)?)\\s*:\\s*(\\d+(?:\\.\\d+)?)\\s*$/.exec(String(aspectStr));
  if (!m) return canvasBox;
  const aw = Number(m[1]);
  const ah = Number(m[2]);
  if (!Number.isFinite(aw) || !Number.isFinite(ah) || aw <= 0 || ah <= 0) return canvasBox;
  const targetRatio = aw / ah;
  const canvasRatio = canvasBox.width / canvasBox.height;
  const round2 = (v) => Math.round(v * 100) / 100;
  if (Math.abs(targetRatio - canvasRatio) < 1e-6) return canvasBox;
  if (targetRatio > canvasRatio) {
    const width = canvasBox.width;
    const height = width / targetRatio;
    return {
      x: round2(canvasBox.x),
      y: round2(canvasBox.y + (canvasBox.height - height) / 2),
      width: round2(width),
      height: round2(height),
    };
  }
  const height = canvasBox.height;
  const width = height * targetRatio;
  return {
    x: round2(canvasBox.x + (canvasBox.width - width) / 2),
    y: round2(canvasBox.y),
    width: round2(width),
    height: round2(height),
  };
};

const enterImageEditMode = async (p) => {
  const canvas = p.locator("canvas").first();
  await canvas.waitFor({ state: "visible", timeout: 15000 });
  const editBox = p.getByRole("textbox", { name: /어떤 내용을 변경하려 하시나요|What would you like to change/i }).first();
  if (await editBox.isVisible().catch(() => false)) return true;
  await canvas.hover().catch(() => false);
  await sleep(400);
  const editBtn = p.locator("button").filter({ hasText: /수정|Edit/i }).filter({ hasNotText: /완료|Done/i }).first();
  await editBtn.click({ force: true }).catch(() => false);
  await sleep(700);
  if (!(await editBox.isVisible().catch(() => false))) {
    const box = await canvas.boundingBox().catch(() => false);
    if (box) await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(300);
    await editBtn.click({ force: true }).catch(() => false);
    await sleep(700);
  }
  return true;
};

const scanDetectedObjectNodes = async (p, aspectStr) => {
  const canvas = p.locator("canvas").first();
  const canvasBox = await canvas.boundingBox().catch(() => false);
  if (!canvasBox || canvasBox.width <= 0 || canvasBox.height <= 0) {
    return { canvasBox: false, imgRect: false, items: [] };
  }
  const imgRect = computeImgRect(canvasBox, aspectStr);
  const items = await p.evaluate(({ canvasBox, imgRect }) => {
    const uiExcludeRe = /프로젝트에 저장|다운로드|결과물 신고|프롬프트 재사용|즐겨찾기|미디어 공유|휴지통|애셋 정보|뒤로|닫기|선택|자르기|삭제|색상|추출|수정|생성|Save to project|Download|Report|Reuse prompt|Favorite|Share media|Move to trash|Asset info|Go back|Close|Select|Crop|Delete|Color|Extract|Done editing|Undo|Redo/i;
    const clamp = (v) => Math.max(0, Math.min(1000, Math.round(v)));
    const buttons = Array.from(document.querySelectorAll("button[aria-label]"));
    const seen = new Set();
    const out = [];
    for (let i = 0; i < buttons.length; i++) {
      const el = buttons[i];
      if (el.closest('header, nav, [role="toolbar"], [role="navigation"], [role="menubar"], [role="dialog"], [role="region"][aria-label*="기록"], [role="region"][aria-label*="History" i]')) continue;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden") continue;
      if ((el.innerText || "").trim() !== "") continue;
      const label = (el.getAttribute("aria-label") || "").trim();
      if (!label || uiExcludeRe.test(label)) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 12 || r.height <= 12) continue;
      if (
        r.left < canvasBox.x - 4 ||
        r.top < canvasBox.y - 4 ||
        r.right > canvasBox.x + canvasBox.width + 4 ||
        r.bottom > canvasBox.y + canvasBox.height + 4
      ) continue;
      const x1 = clamp(((r.left - imgRect.x) / imgRect.width) * 1000);
      const y1 = clamp(((r.top - imgRect.y) / imgRect.height) * 1000);
      const x2 = clamp(((r.right - imgRect.x) / imgRect.width) * 1000);
      const y2 = clamp(((r.bottom - imgRect.y) / imgRect.height) * 1000);
      if (x2 <= x1 || y2 <= y1) continue;
      const key = label.toLowerCase() + ":" + x1 + "," + y1 + "," + x2 + "," + y2;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name: label, bbox: [x1, y1, x2, y2], domIndex: i });
    }
    return out;
  }, { canvasBox, imgRect }).catch(() => []);
  return { canvasBox, imgRect, items };
};

const collectDetectedObjects = async (p, aspectStr) => {
  await enterImageEditMode(p);
  let scan = await scanDetectedObjectNodes(p, aspectStr);
  for (let attempt = 0; attempt < 5 && scan.items.length === 0; attempt++) {
    await sleep(300);
    scan = await scanDetectedObjectNodes(p, aspectStr);
  }
  return scan.items.map((item) => ({ name: item.name, bbox: item.bbox }));
};

const bboxIoU = (a, b) => {
  if (!a || !b || a.length !== 4 || b.length !== 4) return 0;
  const ix1 = Math.max(a[0], b[0]);
  const iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(a[2], b[2]);
  const iy2 = Math.min(a[3], b[3]);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
};

const selectNativeObject = async (p, opts, aspectStr) => {
  await enterImageEditMode(p);
  let scan = await scanDetectedObjectNodes(p, aspectStr);
  for (let attempt = 0; attempt < 5 && scan.items.length === 0; attempt++) {
    await sleep(300);
    scan = await scanDetectedObjectNodes(p, aspectStr);
  }
  if (!scan.imgRect || scan.items.length === 0) {
    return { found: false, imgRect: scan.imgRect, canvasBox: scan.canvasBox };
  }
  const wantName = opts && opts.objectName ? String(opts.objectName).trim().toLowerCase() : "";
  const wantBbox = opts && Array.isArray(opts.srcBbox) && opts.srcBbox.length === 4 ? opts.srcBbox : false;
  let matched = false;
  if (wantName) {
    matched = scan.items.find((it) => it.name.toLowerCase() === wantName) || false;
  }
  if (!matched && wantBbox) {
    let bestIoU = 0;
    for (const it of scan.items) {
      const score = bboxIoU(it.bbox, wantBbox);
      if (score >= 0.2 && score > bestIoU) {
        bestIoU = score;
        matched = it;
      }
    }
  }
  if (!matched) {
    return { found: false, imgRect: scan.imgRect, canvasBox: scan.canvasBox };
  }
  const btn = p.locator("button[aria-label]").nth(matched.domIndex);
  await btn.click({ force: true });
  await sleep(300);
  return { found: true, name: matched.name, bbox: matched.bbox, imgRect: scan.imgRect, canvasBox: scan.canvasBox };
};

const replayObjectTransform = async (p, transform, aspectStr) => {
  if (!transform || !Array.isArray(transform.dstBbox) || transform.dstBbox.length !== 4) {
    return { appliedNative: false };
  }
  const sel = await selectNativeObject(p, { objectName: transform.objectName, srcBbox: transform.srcBbox }, aspectStr);
  if (!sel.found || !sel.imgRect) {
    return { appliedNative: false };
  }
  const grp = p.locator('[role="group"][aria-label*="이동"], [role="group"][aria-label*="Move" i]').first();
  const grpVisible = await grp.waitFor({ state: "visible", timeout: 4000 }).then(() => true).catch(() => false);
  if (!grpVisible) return { appliedNative: false };

  const b0 = await grp.boundingBox().catch(() => false);
  if (!b0 || b0.width <= 0 || b0.height <= 0) return { appliedNative: false };

  const dst = transform.dstBbox;
  const x1 = sel.imgRect.x + (Math.max(0, Math.min(1000, dst[0])) / 1000) * sel.imgRect.width;
  const y1 = sel.imgRect.y + (Math.max(0, Math.min(1000, dst[1])) / 1000) * sel.imgRect.height;
  const x2 = sel.imgRect.x + (Math.max(0, Math.min(1000, dst[2])) / 1000) * sel.imgRect.width;
  const y2 = sel.imgRect.y + (Math.max(0, Math.min(1000, dst[3])) / 1000) * sel.imgRect.height;
  const targetW = Math.max(8, x2 - x1);
  const targetH = Math.max(8, y2 - y1);
  const targetCx = (x1 + x2) / 2;
  const targetCy = (y1 + y2) / 2;

  for (let pass = 0; pass < 2; pass++) {
    const cur = await grp.boundingBox().catch(() => false);
    if (!cur || cur.width <= 0 || cur.height <= 0) break;
    if (Math.abs(targetW - cur.width) <= 6 && Math.abs(targetH - cur.height) <= 6) break;
    const br = await grp.evaluate((el) => {
      const spans = Array.from(el.querySelectorAll("span"));
      let best = false;
      let bestScore = -Infinity;
      for (const sp of spans) {
        if (window.getComputedStyle(sp).cursor !== "nwse-resize") continue;
        const r = sp.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        if (cx + cy > bestScore) {
          bestScore = cx + cy;
          best = { cx, cy };
        }
      }
      return best;
    }).catch(() => false);
    if (!br) break;
    const ratio = (targetW / cur.width + targetH / cur.height) / 2;
    const dx = cur.width * ratio - cur.width;
    const dy = cur.height * ratio - cur.height;
    await p.mouse.move(br.cx, br.cy);
    await p.mouse.down();
    await p.mouse.move(br.cx + dx, br.cy + dy, { steps: 10 });
    await p.mouse.up();
    await sleep(350);
  }

  const b1 = await grp.boundingBox().catch(() => false);
  if (b1 && b1.width > 0 && b1.height > 0) {
    const curCx = b1.x + b1.width / 2;
    const curCy = b1.y + b1.height / 2;
    const moveDx = targetCx - curCx;
    const moveDy = targetCy - curCy;
    if (Math.hypot(moveDx, moveDy) > 4) {
      await p.mouse.move(curCx, curCy);
      await p.mouse.down();
      await p.mouse.move(targetCx, targetCy, { steps: 10 });
      await p.mouse.up();
      await sleep(400);
    }
  }

  const afterBox = await grp.boundingBox().catch(() => false);
  return {
    appliedNative: true,
    objectName: sel.name,
    beforeBox: b0,
    afterBox: afterBox || b1 || b0,
  };
};
`.trim();
}

export function sharedHelpersSource(): string {
	return `${coreHelpersSource()}\n\n${objectHelpersSource()}`;
}

export type FlowDownloadMenuItem = { text: string; disabled?: boolean };

export function isPaidDownloadOption(text: string): boolean {
	if (/\b0\s*(?:크레딧|credit|credits|토큰|token)/i.test(text) || /무료|free/i.test(text)) return false;
	return /크레딧|credit|credits|토큰|token|coins|유료|\b\d+\s*(?:cr|pt)\b/i.test(text);
}

export function downloadResolutionRank(text: string): number {
	if (/\b8K\b|4320p/i.test(text)) return 8000;
	if (/\b4K\b|2160p/i.test(text)) return 4000;
	if (/\b2K\b|1440p/i.test(text)) return 2000;
	if (/1080p/i.test(text)) return 1080;
	if (/\b1K\b/i.test(text)) return 1000;
	if (/720p/i.test(text)) return 720;
	if (/480p/i.test(text)) return 480;
	if (/360p/i.test(text)) return 360;
	if (/원본|Original/i.test(text)) return 500;
	if (/GIF|270p/i.test(text)) return 100;
	return 200;
}

export function pickDownloadMenuItem(
	items: FlowDownloadMenuItem[],
	opts?: { exportResolution?: string; allowPaidExport?: boolean },
): number {
	const enabled = items.map((it, idx) => ({ ...it, idx })).filter(it => !it.disabled);
	if (enabled.length === 0) return 0;
	const reqRes = opts?.exportResolution?.trim() ?? "";
	const allowPaid = Boolean(opts?.allowPaidExport);
	if (reqRes) {
		const re = new RegExp(`\\b${reqRes.replace(/[.*+?^$()|[\]\\]/g, "\\$&")}\\b`, "i");
		const matched = enabled.filter(it => re.test(it.text));
		if (matched.length > 0) {
			const freeMatch = matched.find(it => !isPaidDownloadOption(it.text));
			return freeMatch ? freeMatch.idx : matched[0]!.idx;
		}
	}
	const pool = allowPaid ? enabled : enabled.filter(it => !isPaidDownloadOption(it.text));
	const nonGif = pool.filter(it => !/\bGIF\b|애니메이션\s*GIF/i.test(it.text));
	const candidates = nonGif.length > 0 ? nonGif : pool.length > 0 ? pool : enabled;
	candidates.sort((a, b) => downloadResolutionRank(b.text) - downloadResolutionRank(a.text));
	return candidates[0]!.idx;
}

export function deriveFlowProjectTitle(opts: { explicit?: string; text?: string; prompt?: string; kind?: string }): string {
	const clean = (raw?: string) => (raw ?? "").replace(/\s+/g, " ").trim();
	const explicit = clean(opts.explicit);
	if (explicit) return explicit.slice(0, 48);
	const raw = clean(opts.text) || clean(opts.prompt);
	if (!raw) return opts.kind === "video" ? "Flow 영상 프로젝트" : "Flow 이미지 프로젝트";
	const stripped = raw
		.replace(/^(?:please\s+)?(?:generate|create|make|draw)\s+(?:an?\s+)?(?:image|picture|photo|video|illustration)\s+(?:of\s+)?/i, "")
		.replace(/\s*(?:이미지|사진|그림|일러스트|영상|비디오)?\s*(?:로\s*)?(?:만들어\s*줘|만들어줘|그려\s*줘|그려줘|생성해\s*줘|생성해줘|뽑아\s*줘|뽑아줘|부탁해|해\s*줘|해줘)[.!?~]*$/i, "")
		.replace(/[.!?~]+$/, "")
		.trim();
	const base = stripped || raw;
	if (base.length <= 36) return base;
	const cut = base.slice(0, 36);
	const sp = cut.lastIndexOf(" ");
	return (sp >= 16 ? cut.slice(0, sp) : cut).trim();
}

export function renameProjectTitleHelperSource(): string {
	return `const renameProjectTitle = async (p, title) => {
  const clean = String(title || "").trim();
  if (!clean) return false;
  try {
    const target = await p.evaluate(() => {
      const tsRe = /(\\d{1,2}월\\s*\\d{1,2}일|\\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\s+\\d{1,2}\\b|\\d{1,2}:\\d{2}|제목\\s*없는|Untitled)/i;
      const labelRe = /(프로젝트\\s*(이름|제목)|Project\\s*(name|title)|이름\\s*변경|Rename)/i;
      const nodes = [...document.querySelectorAll('header input, header textarea, header [contenteditable="true"], header button, header [role="button"], input[aria-label], button[aria-label], [contenteditable="true"]')];
      for (const el of nodes) {
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 14 || r.top > 110 || r.left > window.innerWidth * 0.65) continue;
        const aria = el.getAttribute("aria-label") || el.getAttribute("placeholder") || "";
        const val = "value" in el ? String(el.value || "") : (el.innerText || el.textContent || "");
        if (labelRe.test(aria) || tsRe.test(val.trim())) {
          el.setAttribute("data-dotz-title-target", "1");
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
      }
      return null;
    });
    if (!target) return false;
    await p.locator('[data-dotz-title-target="1"]').first().click({ timeout: 2500 });
    await sleep(250);
    const mod = process.platform === "darwin" ? "Meta" : "Control";
    await p.keyboard.press(mod + "+A");
    await p.keyboard.press("Backspace");
    await p.keyboard.insertText(clean);
    await sleep(150);
    await p.keyboard.press("Enter");
    await sleep(300);
    return true;
  } catch (err) {
    void err;
    return false;
  }
};`;
}
