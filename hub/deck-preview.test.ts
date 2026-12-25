import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { getDeckSlideImage, parsePptxOutline, previewDeck, renderPdfPages } from "./deck-preview.ts";

let dir = "";

function crc32(buf: Buffer): number {
	let crc = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		crc ^= buf[i]!;
		for (let j = 0; j < 8; j++) {
			crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(files: Record<string, string>): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const [name, content] of Object.entries(files)) {
		const nameBuf = Buffer.from(name, "utf8");
		const raw = Buffer.from(content, "utf8");
		const comp = deflateRawSync(raw);
		const crc = crc32(raw);

		const local = Buffer.alloc(30 + nameBuf.length);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0, 6);
		local.writeUInt16LE(8, 8);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(comp.length, 18);
		local.writeUInt32LE(raw.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		local.writeUInt16LE(0, 28);
		nameBuf.copy(local, 30);
		locals.push(local, comp);

		const cd = Buffer.alloc(46 + nameBuf.length);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(20, 4);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(0, 8);
		cd.writeUInt16LE(8, 10);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(comp.length, 20);
		cd.writeUInt32LE(raw.length, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt32LE(offset, 42);
		nameBuf.copy(cd, 46);
		centrals.push(cd);

		offset += local.length + comp.length;
	}
	const cdBuf = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(Object.keys(files).length, 8);
	eocd.writeUInt16LE(Object.keys(files).length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cdBuf, eocd]);
}

function writeSamplePptx(dest: string): void {
	const files: Record<string, string> = {
		"[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
<Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>
</Types>`,
		"_rels/.rels": `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
		"ppt/presentation.xml": `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst>
</p:presentation>`,
		"ppt/_rels/presentation.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>`,
		"ppt/slides/slide1.xml": `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
<p:cSld><p:spTree>
<p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>2026 제품 전략</a:t></a:r></a:p></p:txBody></p:sp>
<p:sp><p:nvSpPr><p:nvPr><p:ph type="subTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Q4 성과 &amp; 로드맵</a:t></a:r></a:p></p:txBody></p:sp>
</p:spTree></p:cSld></p:sld>`,
		"ppt/slides/_rels/slide1.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>`,
		"ppt/slides/slide2.xml": `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
<p:cSld><p:spTree>
<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>핵심 지표</a:t></a:r></a:p></p:txBody></p:sp>
<p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody>
<a:p><a:r><a:t>MAU 42% 증가</a:t></a:r></a:p>
<a:p><a:r><a:t>응답 시간 180ms 달성</a:t></a:r></a:p>
</p:txBody></p:sp>
</p:spTree></p:cSld></p:sld>`,
		"ppt/notesSlides/notesSlide1.xml": `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
<p:cSld><p:spTree>
<p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>오프닝 인사 후 전체 일정을 소개해요</a:t></a:r></a:p></p:txBody></p:sp>
<p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody></p:sp>
</p:spTree></p:cSld></p:notes>`,
	};
	writeFileSync(dest, buildZip(files));
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-deck-preview-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("parsePptxOutline reads slide order, titles, bullets, XML entities, and speaker notes quickly", () => {
	const pptx = join(dir, "sample.pptx");
	writeSamplePptx(pptx);
	const outline = parsePptxOutline(pptx);
	expect(outline.slideCount).toBe(2);
	expect(outline.slides[0]).toEqual({
		index: 1,
		title: "2026 제품 전략",
		bullets: ["Q4 성과 & 로드맵"],
		notes: "오프닝 인사 후 전체 일정을 소개해요",
	});
	expect(outline.slides[1]).toEqual({
		index: 2,
		title: "핵심 지표",
		bullets: ["MAU 42% 증가", "응답 시간 180ms 달성"],
		notes: "",
	});
});

test("previewDeck falls back gracefully to outline mode when soffice is unavailable or outlineOnly is set", async () => {
	const pptx = join(dir, "sample.pptx");
	writeSamplePptx(pptx);

	const outlineOnly = await previewDeck(pptx, dir, { outlineOnly: true });
	expect(outlineOnly.mode).toBe("outline");
	expect(outlineOnly.slideCount).toBe(2);
	expect(outlineOnly.slides[0]?.title).toBe("2026 제품 전략");

	const missingSoffice = await previewDeck(pptx, dir, { sofficePath: "/nonexistent/soffice" });
	expect(missingSoffice.mode).toBe("outline");
	expect(missingSoffice.slideCount).toBe(2);

	expect(await getDeckSlideImage(dir, "bad-key", 1)).toBeUndefined();
	expect(await getDeckSlideImage(dir, outlineOnly.key, 0)).toBeUndefined();
});

test("renderPdfPages falls back cleanly when pdftoppm is unavailable", async () => {
	const fakePdf = join(dir, "doc.pdf");
	writeFileSync(fakePdf, "%PDF-1.4\n%%EOF\n");
	const res = await renderPdfPages(fakePdf, dir, { pdftoppmPath: "/nonexistent/pdftoppm" });
	expect(res.ok).toBe(false);
	expect(res.pages).toEqual([]);
});

test("previewDeck uses same-fs workDir under deck-previews, coalesces concurrent renders, and serves cached thumbs in outlineOnly mode", async () => {
	const pptx = join(dir, "coalesce.pptx");
	writeSamplePptx(pptx);
	const countFile = join(dir, "soffice-runs.txt");
	const outdirFile = join(dir, "soffice-outdir.txt");
	const fakeSoffice = join(dir, "fake-soffice.sh");
	const fakePdftoppm = join(dir, "fake-pdftoppm.sh");
	const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X8cAAAAASUVORK5CYII=";
	writeFileSync(
		fakeSoffice,
		`#!/bin/sh
echo run >> "${countFile}"
outdir=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--outdir" ]; then
    outdir="$2"
    shift 2
  else
    shift 1
  fi
done
echo "$outdir" > "${outdirFile}"
printf '%%PDF-1.4\\n%%%%EOF\\n' > "$outdir/out.pdf"
`,
	);
	chmodSync(fakeSoffice, 0o755);
	writeFileSync(
		fakePdftoppm,
		`#!/bin/sh
prefix=""
for arg in "$@"; do prefix="$arg"; done
printf '${tinyPngB64}' | base64 -d > "\${prefix}-1.png"
printf '${tinyPngB64}' | base64 -d > "\${prefix}-2.png"
`,
	);
	chmodSync(fakePdftoppm, 0o755);

	const [r1, r2] = await Promise.all([
		previewDeck(pptx, dir, { sofficePath: fakeSoffice, pdftoppmPath: fakePdftoppm }),
		previewDeck(pptx, dir, { sofficePath: fakeSoffice, pdftoppmPath: fakePdftoppm }),
	]);
	expect(r1.mode).toBe("rendered");
	expect(r2.mode).toBe("rendered");
	expect(r1.slides[0]?.thumbUrl).toContain(`/api/deck/thumb?key=${r1.key}&slide=1`);
	expect(readFileSync(countFile, "utf8").trim().split("\n").length).toBe(1);
	expect(readFileSync(outdirFile, "utf8").trim().startsWith(join(dir, "deck-previews", ".tmp-"))).toBe(true);

	const cachedOutline = await previewDeck(pptx, dir, { outlineOnly: true });
	expect(cachedOutline.mode).toBe("rendered");
	expect(cachedOutline.slideCount).toBe(2);
	expect(cachedOutline.slides[0]?.thumbUrl).toContain(`/api/deck/thumb?key=${r1.key}&slide=1`);
	expect(readFileSync(countFile, "utf8").trim().split("\n").length).toBe(1);
});
