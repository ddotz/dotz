function measureWrap(K: any): void {
	const { D, root, add, cs, path, vis, items } = K;
	const EXCL = "code,pre,kbd,samp,textarea,input,svg,sub,sup,script,style,noscript,template,option,title";
	const BLK_TAG = "h1,h2,h3,h4,h5,h6,p,li,blockquote,figcaption,dd,dt,button";
	const SEP = /[\s·•\-/,.!?;:()\[\]{}""''<>]/;
	const HANGUL = /[\uAC00-\uD7A3]/;
	const SKIP_CH = /^[\s\u200B-\u200D\uFEFF\u00AD]+$/;

	const blocks = new Set<Element>();
	for (const it of items as { n: Text; p: Element; t: string }[]) {
		if (it.p.closest(EXCL)) continue;
		let el: Element | null = it.p;
		while (el && el !== D.body && el !== root) {
			if (el.matches(BLK_TAG)) break;
			const d = cs(el).display;
			if (d !== "inline" && d !== "contents") break;
			el = el.parentElement;
		}
		if (el && el !== D.body && el !== root) blocks.add(el);
	}

	const rg = D.createRange();
	const sameLine = (a: DOMRect, b: DOMRect) => {
		const am = (a.top + a.bottom) / 2;
		const bm = (b.top + b.bottom) / 2;
		return bm - am < Math.max(a.height, b.height) * 0.5;
	};
	const bandMatch = (r: DOMRect, midY: number, h: number) =>
		Math.abs((r.top + r.bottom) / 2 - midY) < Math.max(r.height, h) * 0.5;

	for (const blk of blocks) {
		if (blk.closest(EXCL)) continue;
		const st = cs(blk);
		if (/^(nowrap|pre)$/.test(st.whiteSpace)) continue;
		if (st.writingMode && !st.writingMode.startsWith("horizontal")) continue;
		if (st.direction === "rtl") continue;
		if (st.getPropertyValue("-webkit-line-clamp").trim() === "1") continue;

		const segs: { n: Text; text: string; base: number }[] = [];
		const brAt = new Set<number>();
		let totalLen = 0;
		const collect = (parent: Node) => {
			for (const child of Array.from(parent.childNodes)) {
				if (child.nodeType === 3) {
					const v = child.nodeValue || "";
					if (v.length > 0) {
						segs.push({ n: child as Text, text: v, base: totalLen });
						totalLen += v.length;
					}
				} else if (child.nodeType === 1) {
					const el = child as Element;
					if (el.tagName === "BR") {
						brAt.add(totalLen);
					} else if (!el.matches(EXCL)) {
						const d = cs(el).display;
						if ((d === "inline" || d === "contents") && vis(el)) collect(el);
					}
				}
			}
		};
		collect(blk);
		if (segs.length === 0 || totalLen < 2) continue;

		const bands: { midY: number; h: number }[] = [];
		for (const s of segs) {
			rg.selectNodeContents(s.n);
			for (const q of Array.from<DOMRect>(rg.getClientRects())) {
				if (q.width <= 0.5 || q.height <= 0.5) continue;
				if (!bands.some((b) => bandMatch(q, b.midY, b.h))) {
					bands.push({ midY: (q.top + q.bottom) / 2, h: q.height });
				}
			}
			if (bands.length >= 2) break;
		}
		if (bands.length < 2) continue;

		const fullText = segs.map((s) => s.text).join("");
		const visChars: { idx: number; len: number; seg: number; off: number }[] = [];
		for (let si = 0; si < segs.length && visChars.length < 2000; si++) {
			const txt = segs[si].text;
			for (let off = 0; off < txt.length && visChars.length < 2000; ) {
				const code = txt.charCodeAt(off);
				const step = code >= 0xd800 && code <= 0xdbff && off + 1 < txt.length ? 2 : 1;
				const ch = txt.slice(off, off + step);
				if (!SKIP_CH.test(ch)) {
					visChars.push({ idx: segs[si].base + off, len: step, seg: si, off });
				}
				off += step;
			}
		}
		if (visChars.length < 2) continue;

		const rectOf = (vi: number): DOMRect | null => {
			const c = visChars[vi];
			const s = segs[c.seg];
			rg.setStart(s.n, c.off);
			rg.setEnd(s.n, c.off + c.len);
			for (const q of Array.from<DOMRect>(rg.getClientRects())) {
				if (q.width > 0 && q.height > 0) return q;
			}
			const b = rg.getBoundingClientRect();
			return b.width > 0 && b.height > 0 ? b : null;
		};

		const lines: { startVi: number; endVi: number; text: string; width: number }[] = [];
		let cur = 0;
		while (cur < visChars.length && lines.length < 80) {
			let r0 = rectOf(cur);
			while (!r0 && cur + 1 < visChars.length) {
				cur++;
				r0 = rectOf(cur);
			}
			if (!r0) break;

			let endVi = cur;
			const rLast = rectOf(visChars.length - 1);
			if (rLast && sameLine(r0, rLast)) {
				endVi = visChars.length - 1;
			} else {
				let lo = cur;
				let hi = visChars.length - 1;
				while (lo < hi) {
					const mid = (lo + hi + 1) >> 1;
					const rm = rectOf(mid);
					if (rm && sameLine(r0, rm)) lo = mid;
					else hi = mid - 1;
				}
				endVi = lo;
			}

			const c0 = visChars[cur];
			const c1 = visChars[endVi];
			rg.setStart(segs[c0.seg].n, c0.off);
			rg.setEnd(segs[c1.seg].n, c1.off + c1.len);
			const r0Mid = (r0.top + r0.bottom) / 2;
			let minL = Infinity;
			let maxR = -Infinity;
			for (const q of Array.from<DOMRect>(rg.getClientRects())) {
				if (q.width <= 0 || q.height <= 0) continue;
				if (Math.abs((q.top + q.bottom) / 2 - r0Mid) < Math.max(q.height, r0.height) * 0.65) {
					if (q.left < minL) minL = q.left;
					if (q.right > maxR) maxR = q.right;
				}
			}
			const width = maxR > minL ? maxR - minL : r0.width;
			const text = fullText.slice(c0.idx, c1.idx + c1.len);
			lines.push({ startVi: cur, endVi, text, width });
			cur = endVi + 1;
		}
		if (lines.length < 2) continue;

		const hasBrBetween = (aEnd: number, bStart: number) => {
			for (const pos of brAt) {
				if (pos >= aEnd && pos <= bStart) return true;
			}
			return false;
		};
		const tokenPixelWidth = (startIdx: number, endIdx: number) => {
			let sum = 0;
			for (const s of segs) {
				const segEnd = s.base + s.text.length;
				if (segEnd <= startIdx || s.base >= endIdx) continue;
				const a = Math.max(0, startIdx - s.base);
				const b = Math.min(s.text.length, endIdx - s.base);
				if (b <= a) continue;
				rg.setStart(s.n, a);
				rg.setEnd(s.n, b);
				for (const q of Array.from<DOMRect>(rg.getClientRects())) {
					if (q.width > 0 && q.height > 0) sum += q.width;
				}
			}
			return sum;
		};

		const blkRect = blk.getBoundingClientRect();
		const padL = parseFloat(st.paddingLeft) || 0;
		const padR = parseFloat(st.paddingRight) || 0;
		const innerW = Math.max(0, blkRect.width - padL - padR);

		const cjkHits: string[] = [];
		for (let i = 0; i < lines.length - 1; i++) {
			const aChar = visChars[lines[i].endVi];
			const bChar = visChars[lines[i + 1].startVi];
			const aEnd = aChar.idx + aChar.len;
			if (hasBrBetween(aEnd, bChar.idx)) continue;
			if (fullText.slice(aEnd, bChar.idx).length > 0) continue;
			const prevCh = fullText.slice(aChar.idx, aEnd);
			const nextCh = fullText.slice(bChar.idx, bChar.idx + bChar.len);
			if (!HANGUL.test(prevCh) || !HANGUL.test(nextCh)) continue;

			let l = aChar.idx;
			while (l > 0 && !SEP.test(fullText[l - 1]) && !brAt.has(l)) l--;
			let r = bChar.idx + bChar.len;
			while (r < fullText.length && !SEP.test(fullText[r]) && !brAt.has(r)) r++;

			const tokLen = r - l;
			const tokW = tokenPixelWidth(l, r);
			if (innerW > 0 && (tokW >= innerW - 1 || (tokLen >= 12 && tokW >= innerW * 0.9))) continue;

			const leftPart = fullText.slice(l, aEnd);
			const rightPart = fullText.slice(bChar.idx, r);
			cjkHits.push(leftPart.slice(-4) + "/" + rightPart.slice(0, 4));
		}
		if (cjkHits.length > 0) {
			const extra = cjkHits.length > 1 ? " 외 " + (cjkHits.length - 1) + "건" : "";
			add("line-break-cjk", path(blk), '"' + cjkHits[0] + '"' + extra + " (word-break: " + st.wordBreak + ")");
		}

		const fontSize = parseFloat(st.fontSize) || 16;
		const isHeading = blk.matches("h1,h2,h3,h4,h5,h6") || (fontSize >= 20 && lines.length <= 4);
		const isCta =
			blk.matches('button,[role="button"]') ||
			(blk.matches("a") && (st.display !== "inline" || blk.matches('.btn,.cta,[class*="btn" i],[class*="cta" i]')));
		const isShortPara = blk.matches("p,figcaption,blockquote") && lines.length <= 3;
		if (!(isHeading || isCta || isShortPara)) continue;

		const prevLast = visChars[lines[lines.length - 2].endVi];
		const curFirst = visChars[lines[lines.length - 1].startVi];
		if (hasBrBetween(prevLast.idx + prevLast.len, curFirst.idx)) continue;

		const last = lines[lines.length - 1];
		const lastText = last.text.replace(/\s+/g, " ").trim();
		const words = lastText.split(" ").filter(Boolean);
		if (words.length > 1) continue;
		const core = lastText.replace(/[\s\p{P}\p{S}]/gu, "");
		if (core.length === 0) continue;

		let prevSum = 0;
		for (let i = 0; i < lines.length - 1; i++) prevSum += lines[i].width;
		const prevAvg = prevSum / (lines.length - 1);
		const widthPct = prevAvg > 0 ? Math.round((last.width / prevAvg) * 100) : 100;
		const hasHangul = HANGUL.test(fullText);
		const shortPiece = core.length <= 2 && (hasHangul || isHeading || isCta || widthPct < 25);
		const narrowHeadOrCta = (isHeading || isCta) && prevAvg > 0 && last.width < prevAvg * 0.25;
		if (shortPiece || narrowHeadOrCta) {
			const tw = st.getPropertyValue("text-wrap") || st.getPropertyValue("text-wrap-style") || "wrap";
			add(
				"line-orphan",
				path(blk),
				'끝줄 "' + lastText.slice(0, 16) + '" (' + words.length + "어절, 폭 " + widthPct + "%, text-wrap: " + tw + ")",
			);
		}
	}
}

export { measureWrap };
