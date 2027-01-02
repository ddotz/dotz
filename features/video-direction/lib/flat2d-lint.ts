import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import {
	contrastRatioHex,
	designSystemToThemePalettes,
	hexToRgbTuple,
	resolveScenePaletteColors,
	validateDesignSystem,
} from "./flat2d-themes.ts";

export type Flat2dLintSeverity = "error" | "warn";

export type Flat2dLintFinding = {
	code:
		| "F2D-BAN-3D"
		| "F2D-BAN-NONDET"
		| "F2D-BAN-HEX"
		| "F2D-BAN-RMS"
		| "F2D-BAN-PPT"
		| "F2D-REQ-ANCHOR"
		| "F2D-REQ-5LAYER"
		| "F2D-WARN-PLACEHOLDER-SVG"
		| "F2D-WARN-PPT-SLIDE"
		| "F2D-WARN-TOOL-JARGON"
		| "F2D-WARN-LOW-CONTRAST"
		| "F2D-WARN-GENERIC-DESIGN";
	severity: Flat2dLintSeverity;
	file: string;
	line: number;
	message: string;
	snippet?: string;
};

export type Flat2dLintReport = {
	ok: boolean;
	projectDir: string;
	filesScanned: number;
	errorCount: number;
	warnCount: number;
	findings: Flat2dLintFinding[];
	summaryLines: string[];
};

const SCAN_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".css"]);

const REQUIRED_LAYERS = [
	"L1StageParallax",
	"L2MidgroundType",
	"L3Character",
	"L4VirtualCamera",
	"L5TactileOverlay",
] as const;

type PatternRule = {
	code: Flat2dLintFinding["code"];
	severity: Flat2dLintSeverity;
	regex: RegExp;
	message: string;
	skipTokensTs?: boolean;
};

const LINE_RULES: readonly PatternRule[] = [
	{
		code: "F2D-BAN-3D",
		severity: "error",
		regex: /(@remotion\/three|\bfrom\s+["']three["']|\bWebGL\w*|\bperspective\s*\(|\brotateX\s*\(|\brotateY\s*\(|\btranslateZ\s*\(|\bblender\b)/i,
		message: "3D/WebGL/원근 변환 금지 (Flat 2D 순수 평면 구도 유지)",
	},
	{
		code: "F2D-BAN-NONDET",
		severity: "error",
		regex: /(\bMath\.random\s*\(|\bDate\.now\s*\(|\bperformance\.now\s*\(|\brequestAnimationFrame\s*\(|\btransition\s*:|@keyframes\b)/,
		message: "비결정적 API 또는 CSS transition/keyframes 금지 (useCurrentFrame 순수 함수만 사용)",
	},
	{
		code: "F2D-BAN-HEX",
		severity: "error",
		regex: /(#[0-9a-fA-F]{3,8}\b|\brgba?\s*\()/,
		message: "tokens.ts 외부 원시 Hex/RGB 색상 리터럴 금지 (ColorToken 사용)",
		skipTokensTs: true,
	},
	{
		code: "F2D-BAN-RMS",
		severity: "error",
		regex: /(\bvisualizeAudio\b|\brawRms\b|\.rms\b)/i,
		message: "raw RMS/visualizeAudio 직접 바인딩 금지 (onsetDecayPulse 또는 vocalEnvelope 사용)",
	},
	{
		code: "F2D-BAN-PPT",
		severity: "error",
		regex: /(backdrop-filter|backdropFilter|\bEasing\.linear\b|blur\(\s*(?:1[2-9]|[2-9]\d|\d{3,})px\s*\))/i,
		message: "PPT/SaaS 스타일 금지 (backdrop-filter, 강한 blur>=12px, Easing.linear 차단)",
	},
];

function stripLineComments(src: string): string {
	return src.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, " "));
}

function collectSourceFiles(rootDir: string, currentDir: string, out: string[]): void {
	if (!existsSync(currentDir)) return;
	for (const entry of readdirSync(currentDir)) {
		if (entry === "node_modules" || entry === ".flat2d-qa" || entry === "out") continue;
		const full = join(currentDir, entry);
		const st = statSync(full);
		if (st.isDirectory()) {
			collectSourceFiles(rootDir, full, out);
		} else if (SCAN_EXTS.has(extname(entry).toLowerCase())) {
			out.push(full);
		}
	}
}

function checkPackageJson(projectDir: string, findings: Flat2dLintFinding[]): number {
	const pkgPath = join(projectDir, "package.json");
	if (!existsSync(pkgPath)) return 0;
	const raw = readFileSync(pkgPath, "utf8");
	const bannedDep = /"(three|@remotion\/three|blender|react-three-fiber|@react-three\/fiber)"\s*:/;
	if (bannedDep.test(raw)) {
		const lines = raw.split(/\r?\n/);
		const idx = lines.findIndex(l => bannedDep.test(l));
		findings.push({
			code: "F2D-BAN-3D",
			severity: "error",
			file: "package.json",
			line: idx >= 0 ? idx + 1 : 1,
			message: "package.json에 금지된 3D 의존성이 포함되어 있어요",
			snippet: idx >= 0 ? lines[idx]!.trim() : undefined,
		});
	}
	return 1;
}

const PLACEHOLDER_SVG_MARKER = /data-flat2d-placeholder=["']svg-rig["']|flat2d:placeholder-svg-rig/;

function checkPlaceholderSvg(
	projectDir: string,
	charRaw: string,
	findings: Flat2dLintFinding[],
): void {
	const sbPath = join(projectDir, "storyboard.json");
	if (!existsSync(sbPath) || !charRaw || !PLACEHOLDER_SVG_MARKER.test(charRaw)) return;
	let parsed: { characterRenderer?: string; scenes?: Array<{ characterPlacement?: string }> };
	try {
		parsed = JSON.parse(readFileSync(sbPath, "utf8")) as typeof parsed;
	} catch {
		return;
	}
	if (parsed.characterRenderer !== "svg-rig" || !Array.isArray(parsed.scenes)) return;
	const activeSceneIdx = parsed.scenes.findIndex(
		s => s && typeof s.characterPlacement === "string" && s.characterPlacement !== "none",
	);
	if (activeSceneIdx < 0) return;
	findings.push({
		code: "F2D-WARN-PLACEHOLDER-SVG",
		severity: "warn",
		file: "storyboard.json",
		line: 1,
		message:
			"자리표시용 기본 SVG 캐릭터가 활성화돼 있어요. Flow 스튜디오로 플랫 2D 포즈 시트를 뽑아 `sprite normalize` → `--sprite`로 교체하거나, 캐릭터 없는 장면은 `characterPlacement: \"none\"`으로 두세요",
	});
}

function checkPptSlideWall(projectDir: string, findings: Flat2dLintFinding[]): void {
	const sbPath = join(projectDir, "storyboard.json");
	if (!existsSync(sbPath)) return;
	let parsed: { scenes?: Array<{ id?: string; callout?: { bullets?: unknown[] } }> };
	try {
		parsed = JSON.parse(readFileSync(sbPath, "utf8")) as typeof parsed;
	} catch {
		return;
	}
	if (!Array.isArray(parsed.scenes)) return;
	for (const scene of parsed.scenes) {
		const rawBullets = scene?.callout?.bullets;
		if (!Array.isArray(rawBullets) || rawBullets.length === 0) continue;
		const bullets = rawBullets.filter((b): b is string => typeof b === "string");
		const totalChars = bullets.reduce((sum, b) => sum + b.trim().length, 0);
		if (bullets.length >= 4 || totalChars > 110) {
			findings.push({
				code: "F2D-WARN-PPT-SLIDE",
				severity: "warn",
				file: "storyboard.json",
				line: 1,
				message: `씬 "${scene.id ?? "unknown"}"에 PPT 불릿 텍스트 벽이 감지됐어요 (${bullets.length}개 · ${totalChars}자). split-compare / step-sequence / visual-metaphor 레이아웃으로 전환해 보세요`,
			});
		}
	}
}

const TOOL_JARGON_REGEX =
	/\b(worldStyleLock|ColorToken|5-Layer|F2D-(?:BAN|REQ|WARN)-|sprite-sheet|svg-rig|RhythmSyncData|bgSafeZoneForScene|L[1-5](?:StageParallax|MidgroundType|Character|VirtualCamera|TactileOverlay))\b/;

function collectViewerTexts(scene: {
	headline?: string;
	subline?: string;
	narration?: string;
	callout?: { badge?: string; statUnit?: string; bullets?: unknown[] };
	compare?: { leftLabel?: string; leftValue?: string; rightLabel?: string; rightValue?: string; verdict?: string };
	steps?: Array<{ label?: string; detail?: string }>;
}): string[] {
	const out: string[] = [];
	const push = (v: unknown) => {
		if (typeof v === "string" && v.trim()) out.push(v);
	};
	push(scene.headline);
	push(scene.subline);
	push(scene.narration);
	push(scene.callout?.badge);
	push(scene.callout?.statUnit);
	if (Array.isArray(scene.callout?.bullets)) scene.callout.bullets.forEach(push);
	push(scene.compare?.leftLabel);
	push(scene.compare?.leftValue);
	push(scene.compare?.rightLabel);
	push(scene.compare?.rightValue);
	push(scene.compare?.verdict);
	if (Array.isArray(scene.steps)) {
		for (const st of scene.steps) {
			push(st?.label);
			push(st?.detail);
		}
	}
	return out;
}

function checkToolJargonLeak(projectDir: string, findings: Flat2dLintFinding[]): void {
	const sbPath = join(projectDir, "storyboard.json");
	if (!existsSync(sbPath)) return;
	let parsed: {
		scenes?: Array<{
			id?: string;
			headline?: string;
			subline?: string;
			narration?: string;
			callout?: { badge?: string; statUnit?: string; bullets?: unknown[] };
			compare?: { leftLabel?: string; leftValue?: string; rightLabel?: string; rightValue?: string; verdict?: string };
			steps?: Array<{ label?: string; detail?: string }>;
		}>;
	};
	try {
		parsed = JSON.parse(readFileSync(sbPath, "utf8")) as typeof parsed;
	} catch {
		return;
	}
	if (!Array.isArray(parsed.scenes)) return;
	for (const scene of parsed.scenes) {
		const texts = collectViewerTexts(scene);
		for (const t of texts) {
			const hit = TOOL_JARGON_REGEX.exec(t);
			if (hit) {
				findings.push({
					code: "F2D-WARN-TOOL-JARGON",
					severity: "warn",
					file: "storyboard.json",
					line: 1,
					message: `씬 "${scene.id ?? "unknown"}"의 시청자 노출 카피에 내부 엔진 용어 "${hit[1]}"가 포함됐어요. 자연스러운 시청자용 표현으로 다듬어 주세요`,
					snippet: t.slice(0, 120),
				});
				break;
			}
		}
	}
}

function checkStoryboardJson(projectDir: string, findings: Flat2dLintFinding[]): number {
	const sbPath = join(projectDir, "storyboard.json");
	if (!existsSync(sbPath)) return 0;
	const raw = readFileSync(sbPath, "utf8");
	const lines = raw.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (/(#[0-9a-fA-F]{3,8}\b|\brgba?\s*\()/.test(line)) {
			findings.push({
				code: "F2D-BAN-HEX",
				severity: "error",
				file: "storyboard.json",
				line: i + 1,
				message: "storyboard.json에 원시 Hex/RGB 색상을 넣지 말고 paletteIndex를 사용해요",
				snippet: line.trim(),
			});
		}
	}
	checkPptSlideWall(projectDir, findings);
	checkToolJargonLeak(projectDir, findings);
	return 1;
}

const SLOP_STYLE_RE = /\b(corporate\s+memphis|alegria|generic\s+clip\s*art|stock\s+clipart)\b/i;

function stripNegatedClauses(text: string): string {
	return text.replace(/\b(?:no|without|avoid|never)\s+[^,.;]+/gi, " ");
}

function checkDesignSystemQuality(projectDir: string, findings: Flat2dLintFinding[]): number {
	const dsPath = join(projectDir, "design-system.json");
	if (!existsSync(dsPath)) return 0;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(dsPath, "utf8"));
	} catch (err) {
		findings.push({
			code: "F2D-WARN-GENERIC-DESIGN",
			severity: "error",
			file: "design-system.json",
			line: 1,
			message: `design-system.json JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
		});
		return 1;
	}
	const validated = validateDesignSystem(parsed);
	if (!validated.ok) {
		findings.push({
			code: "F2D-WARN-GENERIC-DESIGN",
			severity: "error",
			file: "design-system.json",
			line: 1,
			message: `design-system.json 스키마 오류: ${validated.error}`,
		});
		return 1;
	}
	const ds = validated.designSystem;

	const bgContrast = contrastRatioHex(ds.palette.ink, ds.palette.bg);
	if (bgContrast > 0 && bgContrast < 4.5) {
		findings.push({
			code: "F2D-WARN-LOW-CONTRAST",
			severity: "warn",
			file: "design-system.json",
			line: 1,
			message: `palette.ink(${ds.palette.ink}) vs palette.bg(${ds.palette.bg}) WCAG 대비가 ${bgContrast.toFixed(2)}:1로 낮아요 (4.5:1 이상 권장)`,
		});
	}
	const surfContrast = contrastRatioHex(ds.palette.ink, ds.palette.surface);
	if (surfContrast > 0 && surfContrast < 4.5) {
		findings.push({
			code: "F2D-WARN-LOW-CONTRAST",
			severity: "warn",
			file: "design-system.json",
			line: 1,
			message: `palette.ink(${ds.palette.ink}) vs palette.surface(${ds.palette.surface}) WCAG 대비가 ${surfContrast.toFixed(2)}:1로 낮아요 (4.5:1 이상 권장)`,
		});
	}

	if (ds.scenePalettes && ds.scenePalettes.length > 0) {
		for (let i = 0; i < ds.scenePalettes.length; i++) {
			const sp = ds.scenePalettes[i]!;
			const merged = { ...ds.palette, ...sp.colors };
			const label = sp.id ?? `#${i}`;
			const spBg = contrastRatioHex(merged.ink, merged.bg);
			if (spBg > 0 && spBg < 4.5) {
				findings.push({
					code: "F2D-WARN-LOW-CONTRAST",
					severity: "warn",
					file: "design-system.json",
					line: 1,
					message: `scenePalettes[${label}] ink(${merged.ink}) vs bg(${merged.bg}) 대비가 ${spBg.toFixed(2)}:1로 낮아요 (4.5:1 이상 권장)`,
				});
			}
			const spSurf = contrastRatioHex(merged.ink, merged.surface);
			if (spSurf > 0 && spSurf < 4.5) {
				findings.push({
					code: "F2D-WARN-LOW-CONTRAST",
					severity: "warn",
					file: "design-system.json",
					line: 1,
					message: `scenePalettes[${label}] ink(${merged.ink}) vs surface(${merged.surface}) 대비가 ${spSurf.toFixed(2)}:1로 낮아요 (4.5:1 이상 권장)`,
				});
			}
		}
	}

	for (const themePal of designSystemToThemePalettes(ds)) {
		const flipPal = resolveScenePaletteColors(themePal.colors, { flip: true });
		const flipBgR = contrastRatioHex(flipPal.ink, flipPal.bg);
		if (flipBgR > 0 && flipBgR < 4.5) {
			findings.push({
				code: "F2D-WARN-LOW-CONTRAST",
				severity: "warn",
				file: "design-system.json",
				line: 1,
				message: `flipPalette(${themePal.id}) ink(${flipPal.ink}) vs bg(${flipPal.bg}) 대비가 ${flipBgR.toFixed(2)}:1로 낮아요 (4.5:1 이상 권장)`,
			});
		}
		const flipSplitR = contrastRatioHex(flipPal.surface, flipPal.primary);
		if (flipSplitR > 0 && flipSplitR < 4.5) {
			findings.push({
				code: "F2D-WARN-LOW-CONTRAST",
				severity: "warn",
				file: "design-system.json",
				line: 1,
				message: `flipPalette+split-compare(${themePal.id}) surface(${flipPal.surface}) vs primary(${flipPal.primary}) 대비가 ${flipSplitR.toFixed(2)}:1로 낮아요 (4.5:1 이상 권장)`,
			});
		}
	}

	const sbPath = join(projectDir, "storyboard.json");
	let hasActiveChar = false;
	if (existsSync(sbPath)) {
		try {
			const sb = JSON.parse(readFileSync(sbPath, "utf8")) as { scenes?: Array<{ characterPlacement?: string }> };
			hasActiveChar = Boolean(sb.scenes?.some(s => s.characterPlacement && s.characterPlacement !== "none"));
		} catch {
			hasActiveChar = false;
		}
	}

	const lockEmpty = ds.worldStyleLock.trim().length < 15;
	const charEmpty = hasActiveChar && ds.characterDirection.trim().length < 15;
	const missingRefsAndDirection =
		ds.referenceNotes.length === 0 && !ds.worldStyleLock.trim() && !ds.characterDirection.trim();
	const isUnresearchedStarter =
		ds.customNeeded === true ||
		(ds.name === "neutral-starter" && ds.referenceNotes.length === 0) ||
		missingRefsAndDirection;
	if (lockEmpty || charEmpty || isUnresearchedStarter) {
		const missing: string[] = [];
		if (isUnresearchedStarter) missing.push("레퍼런스 리서치(referenceNotes)");
		if (lockEmpty) missing.push("worldStyleLock");
		if (charEmpty) missing.push("characterDirection");
		findings.push({
			code: "F2D-WARN-GENERIC-DESIGN",
			severity: "warn",
			file: "design-system.json",
			line: 1,
			message: `맞춤형 아트 디렉션 항목이 비어 있거나 기본 스타터 상태예요: ${missing.join(", ")}`,
		});
	}

	const sanitizedDirection = stripNegatedClauses(`${ds.worldStyleLock} ${ds.characterDirection}`);
	const slopHit = SLOP_STYLE_RE.exec(sanitizedDirection);
	if (slopHit) {
		findings.push({
			code: "F2D-WARN-GENERIC-DESIGN",
			severity: "warn",
			file: "design-system.json",
			line: 1,
			message: `저품질 클립아트/원색 키워드("${slopHit[1]}")가 아트 디렉션에 포함됐어요`,
		});
	}

	for (const [k, hex] of Object.entries(ds.palette)) {
		const rgb = hexToRgbTuple(hex);
		if (rgb && rgb[1] >= 220 && rgb[1] - Math.max(rgb[0], rgb[2]) >= 160) {
			findings.push({
				code: "F2D-WARN-GENERIC-DESIGN",
				severity: "warn",
				file: "design-system.json",
				line: 1,
				message: `palette.${k}(${hex})가 크로마키 순수 그린과 충돌해 UI 색 오용 위험이 있어요`,
			});
		}
	}
	return 1;
}

export function lintFlat2dProject(projectDir: string): Flat2dLintReport {
	const absDir = resolve(projectDir);
	if (!existsSync(absDir)) {
		throw new Error(`프로젝트 디렉터리를 찾을 수 없어요: ${absDir}`);
	}

	const findings: Flat2dLintFinding[] = [];
	const srcFiles: string[] = [];
	collectSourceFiles(absDir, join(absDir, "src"), srcFiles);

	let filesScanned = srcFiles.length;
	filesScanned += checkPackageJson(absDir, findings);
	filesScanned += checkStoryboardJson(absDir, findings);
	filesScanned += checkDesignSystemQuality(absDir, findings);

	let charLayerFound = false;
	let charAnchorFound = false;
	let charRaw = "";
	let compFound = false;
	let compText = "";

	for (const fullPath of srcFiles) {
		const relPath = relative(absDir, fullPath).replace(/\\/g, "/");
		const raw = readFileSync(fullPath, "utf8");
		const isTokens = relPath.endsWith("/tokens.ts") || relPath === "src/tokens.ts";
		const isCharLayer = /L3Character\.(tsx|jsx|ts|js)$/.test(relPath);
		const isComp = /Composition\.(tsx|jsx|ts|js)$/.test(relPath);

		if (isCharLayer) {
			charLayerFound = true;
			charRaw = raw;
			if (/50%\s+100%/.test(raw)) charAnchorFound = true;
		}
		if (isComp) {
			compFound = true;
			compText = raw;
		}

		const stripped = stripLineComments(raw);
		const lines = stripped.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const rawLine = lines[i]!;
			const trimmed = rawLine.trim();
			if (!trimmed || trimmed.startsWith("//")) continue;
			const codePart = rawLine.replace(/\/\/.*$/, "");
			if (!codePart.trim()) continue;
			for (const rule of LINE_RULES) {
				if (rule.skipTokensTs && isTokens) continue;
				if (rule.regex.test(codePart)) {
					findings.push({
						code: rule.code,
						severity: rule.severity,
						file: relPath,
						line: i + 1,
						message: rule.message,
						snippet: trimmed.slice(0, 140),
					});
				}
			}
		}
	}

	if (!charLayerFound || !charAnchorFound) {
		findings.push({
			code: "F2D-REQ-ANCHOR",
			severity: "error",
			file: "src/engine/layers/L3Character.tsx",
			line: 1,
			message: "L3Character 레이어에 접지 고정 transformOrigin: \"50% 100%\"가 필요해요",
		});
	}

	checkPlaceholderSvg(absDir, charRaw, findings);

	if (!compFound) {
		findings.push({
			code: "F2D-REQ-5LAYER",
			severity: "error",
			file: "src/Composition.tsx",
			line: 1,
			message: "src/Composition.tsx 파일이 없어요",
		});
	} else {
		const missing = REQUIRED_LAYERS.filter(name => !compText.includes(name));
		if (missing.length > 0) {
			findings.push({
				code: "F2D-REQ-5LAYER",
				severity: "error",
				file: "src/Composition.tsx",
				line: 1,
				message: `5-Layer 필수 컴포넌트 누락: ${missing.join(", ")}`,
			});
		}
	}

	const errorCount = findings.filter(f => f.severity === "error").length;
	const warnCount = findings.filter(f => f.severity === "warn").length;
	const ok = errorCount === 0;

	const summaryLines = [
		`Flat 2D 린트 ${ok ? "통과" : "실패"}: 스캔 ${filesScanned}개 · error ${errorCount}건 · warn ${warnCount}건`,
		...findings.map(f => `  [${f.severity}] ${f.code} ${f.file}:${f.line} — ${f.message}`),
	];

	return {
		ok,
		projectDir: absDir,
		filesScanned,
		errorCount,
		warnCount,
		findings,
		summaryLines,
	};
}
