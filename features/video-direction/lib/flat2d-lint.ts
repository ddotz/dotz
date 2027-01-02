import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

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
		| "F2D-WARN-PLACEHOLDER-SVG";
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
