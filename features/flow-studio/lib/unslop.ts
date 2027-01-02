export type UnslopStyleCategory = "photoreal" | "anime_2d" | "3d_clay" | "minimal";

export type UnslopIssueSeverity = "error" | "warn";

export type UnslopIssue = {
	severity: UnslopIssueSeverity;
	code: string;
	message: string;
	matches?: string[];
	fix: string;
};

export type PromptUnslopAuditResult = {
	clean: boolean;
	score: number;
	issues: UnslopIssue[];
	hasPhysicalGrounding: boolean;
	missingGrounding: ("lighting" | "surface" | "camera")[];
};

export type CopyUnslopFinding = {
	text: string;
	matchedPhrases: string[];
	fix: string;
};

export type CopyUnslopAuditResult = {
	clean: boolean;
	score: number;
	findings: CopyUnslopFinding[];
};

export type TransitionRestraintResult = {
	passed: boolean;
	totalTransitions: number;
	nonCutCount: number;
	nonCutRatio: number;
	maxNonCutRun: number;
	issues: UnslopIssue[];
};

const STYLE_CATEGORY_BANS: Record<UnslopStyleCategory, string[]> = {
	photoreal: [
		"waxy plastic skin",
		"over-smoothed pores",
		"AI HDR sheen",
		"unmotivated purple-cyan neon glow",
		"sticker cutout halo",
	],
	anime_2d: [
		"inconsistent line weight",
		"generic glossy airbrush gradient",
		"garbled signs",
		"sticker cutout halo",
		"3D plastic shading drift",
	],
	"3d_clay": [
		"generic stock plastic shine",
		"floating limbs",
		"uniform glossy shader on matte props",
		"sticker cutout halo",
	],
	minimal: [
		"busy stock clutter",
		"over-processed glossy bevels",
		"garbled text labels",
		"sticker cutout halo",
	],
};

const DEFAULT_UNSLOP_BANS: string[] = [
	"waxy plastic skin",
	"AI HDR sheen",
	"garbled text",
	"distorted hands",
	"sticker cutout halo",
];

const PHOTOREAL_STYLE_IDS = new Set([
	"photoreal",
	"editorial",
	"luxury_cf",
	"k_drama_cinema",
	"cyber_neon",
	"vintage_analog",
	"editorial_docu",
	"viral_shorts_pop",
]);

const ANIME_2D_STYLE_IDS = new Set(["illustration", "anime_feature", "webtoon_motion", "anime_2d"]);
const THREE_D_CLAY_STYLE_IDS = new Set(["3d", "pixar_3d", "clay_stopmotion", "3d_clay"]);

export function resolveUnslopStyleCategory(styleId?: string): UnslopStyleCategory | null {
	if (!styleId?.trim()) return null;
	const key = styleId.trim().toLowerCase();
	if (PHOTOREAL_STYLE_IDS.has(key)) return "photoreal";
	if (ANIME_2D_STYLE_IDS.has(key)) return "anime_2d";
	if (THREE_D_CLAY_STYLE_IDS.has(key)) return "3d_clay";
	if (key === "minimal") return "minimal";
	return null;
}

export function getUnslopNegativeTerms(styleId?: string): string[] {
	const category = resolveUnslopStyleCategory(styleId);
	return category ? [...STYLE_CATEGORY_BANS[category]] : [...DEFAULT_UNSLOP_BANS];
}

export function mergeNegativeTerms(...lists: Array<readonly string[] | undefined>): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const list of lists) {
		if (!list) continue;
		for (const raw of list) {
			const clean = raw.trim();
			if (!clean) continue;
			const key = clean.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(clean);
		}
	}
	return out;
}

export function buildUnslopNegativeBlock(styleId?: string): string {
	const terms = getUnslopNegativeTerms(styleId);
	return `Anti-Slop Lock: Avoid ${terms.join(", ")}.`;
}

function stripNegativeClauses(prompt: string): string {
	return prompt
		.split(/\r?\n/)
		.filter(line => !/^\s*(?:constraints|avoid|forbid|anti-artifact|anti-slop|negative|strict no-text)\b/i.test(line))
		.map(line => line.replace(/\b(?:avoid|zero|no|without|forbid|never)\s+[^.;\n]+/gi, " "))
		.join("\n");
}

function collectMatches(text: string, patterns: RegExp[]): string[] {
	const found: string[] = [];
	const seen = new Set<string>();
	for (const re of patterns) {
		const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
		const globalRe = new RegExp(re.source, flags);
		let m: RegExpExecArray | null;
		while ((m = globalRe.exec(text)) !== null) {
			const hit = m[0].trim();
			const key = hit.toLowerCase();
			if (hit && !seen.has(key)) {
				seen.add(key);
				found.push(hit);
			}
			if (m.index === globalRe.lastIndex) globalRe.lastIndex++;
		}
	}
	return found;
}

const SLOP_BUZZWORD_PATTERNS: RegExp[] = [
	/\bhyper-?realistic\b/i,
	/\b(?:8k|16k|4k\s*uhd)\b/i,
	/\bmasterpiece\b/i,
	/\bbest\s+quality\b/i,
	/\baward-?winning\b/i,
	/\bunreal\s+engine(?:\s*\d+)?\b/i,
	/\boctane\s+render\b/i,
	/\btrending\s+on\s+artstation\b/i,
	/\bultra-?detailed\b/i,
	/\binsanely\s+detailed\b/i,
	/\bvolumetric\s+god\s*rays?\b/i,
	/\bgod\s*rays?\b/i,
	/\bphotorealistic\s+masterpiece\b/i,
];

const PLASTIC_SHEEN_PATTERNS: RegExp[] = [
	/\bflawless\s+porcelain\s+skin\b/i,
	/\bairbrushed\s+(?:skin|perfection|glow)\b/i,
	/\bplastic\s+skin\b/i,
	/\bhyper-?glossy\b/i,
	/\bneon\s+(?:purple|magenta)\s*(?:and|&|-|\/)\s*(?:cyan|teal)\s*(?:glow|sheen|lighting)?\b/i,
	/\bcyan-?magenta\s+(?:glow|sheen|rim\s+lighting)\b/i,
	/\bover-?saturated\s+hdr\b/i,
	/\bmirror-?smooth\s+skin\b/i,
	/플라스틱\s*피부|과도한\s*광택|보라[-\s]*청록\s*네온\s*광택/i,
];

const VAGUE_FLUFF_PATTERNS: RegExp[] = [
	/\bstunning\s+breathtaking\b/i,
	/\bmagical\s+ethereal\s+perfection\b/i,
	/\bepic\s+cinematic\s+masterpiece\b/i,
	/\bmind-?blowing\s+visuals?\b/i,
	/\bvisually\s+stunning\b/i,
	/\bextraordinary\s+beauty\b/i,
];

const PROMPT_TEXT_RISK_PATTERNS: RegExp[] = [
	/\b(?:readable\s+text|text\s+on\s+screen|sign\s+reading|phone\s+screen\s+text|embedded\s+subtitle|printed\s+headline)\b/i,
	/(?:화면\s*내\s*글자|자막\s*포함|메뉴판\s*글씨|간판\s*글씨|로고\s*문구|읽히는\s*텍스트)/i,
];

const PROMPT_ANATOMY_RISK_PATTERNS: RegExp[] = [
	/\b(?:counting\s+fingers|typing\s+text|writing\s+letters|tangled\s+hands|crowd\s+of\s+(?:dozens\s+of\s+)?faces)\b/i,
	/(?:손가락을\s*세|손글씨|키보드\s*타이핑|군중\s*클로즈업|수십\s*명의\s*얼굴)/i,
];

const STICKER_HALO_PATTERNS: RegExp[] = [
	/\b(?:glowing\s+white\s+outline|cutout\s+aura|bright\s+sticker\s+halo|neon\s+outline\s+around\s+subject|white\s+halo\s+outline)\b/i,
	/(?:스티커\s*후광|흰\s*테두리\s*후광|외곽선\s*발광)/i,
];

const EXAGGERATED_EXPRESSION_PATTERNS: RegExp[] = [
	/\b(?:exaggerated\s+screaming\s+jaw|screaming\s+wide\s+jaw|bulging\s+eyes|popping\s+eyes|jaw\s+dropping\s+to\s+the\s+floor|caricature\s+distortion|super\s+deformed|chibi\s+distortion|wildly\s+distorted\s+face|rubber-?hose\s+face\s+stretch|extreme\s+cartoon\s+smear\s+face)\b/i,
	/(?:턱이\s*(?:과하게|바닥까지)\s*(?:벌어지|빠지)|눈알이?\s*튀어나오|과장된\s*절규|캐리커처\s*왜곡|갑작스런\s*치비\s*변형|얼굴이?\s*(?:과장되게|심하게)\s*일그러)/i,
];

const LIGHTING_GROUNDING_RE =
	/\b(?:light|lighting|daylight|sunlight|window|tungsten|softbox|key\s*light|rim|shadow|shade|lamp|backlit|practical|exposure|dusk|dawn)\b|조명|자연광|햇살|창가\s*빛|역광|그림자|노을|스튜디오\s*광/i;

const SURFACE_GROUNDING_RE =
	/\b(?:texture|pore|grain|fabric|matte|wood|ceramic|paper|linework|ink|gouache|clay|wool|fur|surface|rough|knit|leather|cotton|linen|brick|metal|glass|micro-?imperfection|material)\b|질감|매트|결|선화|원단|피부|털|도자기|우드|종이|니트|클레이/i;

const CAMERA_GROUNDING_RE =
	/\b(?:\d{2,3}mm|lens|f\/\d|shot|close-?up|medium|wide|eye-?level|angle|framing|composition|tripod|dolly|tracking|pan|handheld|macro|anamorphic|focal|bokeh|depth\s+of\s+field|portrait|turnaround|full-?body|rule-of-thirds)\b|구도|샷|렌즈|앵글|카메라|클로즈업|와이드|미디엄|정면|측면|줌|패닝|트래킹/i;

export function auditUnslopPrompt(
	prompt: string,
	opts?: { checkPhysicalGrounding?: boolean; inFrameTextPolicy?: "forbid" | "minimal_signage" },
): PromptUnslopAuditResult {
	const positiveText = stripNegativeClauses(prompt);
	const issues: UnslopIssue[] = [];
	let score = 100;

	const buzzwords = collectMatches(positiveText, SLOP_BUZZWORD_PATTERNS);
	if (buzzwords.length > 0) {
		score -= Math.min(24, 10 + buzzwords.length * 4);
		issues.push({
			severity: "warn",
			code: "AI_SLOP_BUZZWORDS",
			message: `AI 슬롭 버즈워드 감지: ${buzzwords.join(", ")}`,
			matches: buzzwords,
			fix: "추상적 퀄리티 수식어 대신 렌즈 초점거리·조리개·동기화된 광원·실제 표면 질감으로 교체하세요.",
		});
	}

	const sheen = collectMatches(positiveText, PLASTIC_SHEEN_PATTERNS);
	if (sheen.length > 0) {
		score -= 14;
		issues.push({
			severity: "warn",
			code: "PLASTIC_SHEEN_RISK",
			message: `플라스틱 피부/과도한 광택 유발 표현 감지: ${sheen.join(", ")}`,
			matches: sheen,
			fix: "자연 피부 모공·매트 표면 거칠기·근거 있는 실용 광원(창광/텅스텐) 표현으로 바꾸세요.",
		});
	}

	const fluff = collectMatches(positiveText, VAGUE_FLUFF_PATTERNS);
	if (fluff.length > 0) {
		score -= 8;
		issues.push({
			severity: "warn",
			code: "VAGUE_FLUFF",
			message: `구체성이 없는 미사여구 감지: ${fluff.join(", ")}`,
			matches: fluff,
			fix: "카메라 구도·동작·소품·조명 방향 등 관찰 가능한 물리 묘사로 구체화하세요.",
		});
	}

	if (opts?.inFrameTextPolicy !== "minimal_signage") {
		const textRisk = collectMatches(positiveText, PROMPT_TEXT_RISK_PATTERNS);
		if (textRisk.length > 0) {
			score -= 18;
			issues.push({
				severity: "error",
				code: "IN_FRAME_TEXT_RISK",
				message: `화면 내 글자/깨진 텍스트 위험 표현 감지: ${textRisk.join(", ")}`,
				matches: textRisk,
				fix: "생성 프롬프트에서 글자/자막 지시를 제거하고 후처리 벡터 오버레이로 합성하세요.",
			});
		}
	}

	const anatomyRisk = collectMatches(positiveText, PROMPT_ANATOMY_RISK_PATTERNS);
	if (anatomyRisk.length > 0) {
		score -= 10;
		issues.push({
			severity: "warn",
			code: "ANATOMY_HAND_RISK",
			message: `손·인체 기형 유발 동작 감지: ${anatomyRisk.join(", ")}`,
			matches: anatomyRisk,
			fix: "단순한 단일 제스처·오버더숄더 아웃포커스·표정 클로즈업으로 구도를 정리하세요.",
		});
	}

	const haloRisk = collectMatches(positiveText, STICKER_HALO_PATTERNS);
	if (haloRisk.length > 0) {
		score -= 10;
		issues.push({
			severity: "warn",
			code: "STICKER_HALO_RISK",
			message: `스티커 합성 후광(halo) 유발 표현 감지: ${haloRisk.join(", ")}`,
			matches: haloRisk,
			fix: "외곽 발광 대신 피사체와 배경의 자연스러운 콘택트 섀도와 광원 일치로 분리하세요.",
		});
	}

	const exprBreak = collectMatches(positiveText, EXAGGERATED_EXPRESSION_PATTERNS);
	if (exprBreak.length > 0) {
		score -= 14;
		issues.push({
			severity: "warn",
			code: "EXAGGERATED_EXPRESSION_BREAK",
			message: `캐릭터 디자인 붕괴 위험 과장 표정 감지: ${exprBreak.join(", ")}`,
			matches: exprBreak,
			fix: "on-model 자연 표정 프리셋(warm_smile, gentle_laugh, singing_open, soft_surprise 등)으로 눈썹·눈꺼풀·입꼬리 변화만 제한하세요.",
		});
	}

	const missingGrounding: ("lighting" | "surface" | "camera")[] = [];
	if (opts?.checkPhysicalGrounding !== false && positiveText.trim().length >= 16) {
		if (!LIGHTING_GROUNDING_RE.test(positiveText)) missingGrounding.push("lighting");
		if (!SURFACE_GROUNDING_RE.test(positiveText)) missingGrounding.push("surface");
		if (!CAMERA_GROUNDING_RE.test(positiveText)) missingGrounding.push("camera");
		if (missingGrounding.length >= 2) {
			score -= 10;
			issues.push({
				severity: "warn",
				code: "MISSING_PHYSICAL_GROUNDING",
				message: `물리적 근거 결여 (${missingGrounding.join(", ")} 미지정)`,
				fix: "광원 방향(lighting)·표면 질감(surface)·렌즈/구도(camera)를 함께 명시해 AI 평균화 슬롭을 방지하세요.",
			});
		}
	}

	const finalScore = Math.max(0, Math.min(100, score));
	return {
		clean: issues.length === 0,
		score: finalScore,
		issues,
		hasPhysicalGrounding: missingGrounding.length < 2,
		missingGrounding,
	};
}

const COPY_SLOP_PATTERNS: RegExp[] = [
	/혁신적인/g,
	/놀라운\s*여정/g,
	/완벽한\s*조합/g,
	/미래를\s*여는/g,
	/새로운\s*차원/g,
	/지금\s*바로\s*만나보세요/g,
	/당신의\s*일상을\s*바꾸는/g,
	/차원이\s*다른/g,
	/궁극의\s*솔루션/g,
	/새로운\s*패러다임/g,
	/압도적인\s*퀄리티/g,
	/상상을\s*초월하는/g,
	/게임\s*체인저/g,
	/단순한\s*[^\n,.!?]{1,16}\s*그\s*이상/g,
	/\bunlock\s+the\s+power\b/gi,
	/\bgame-?changer\b/gi,
	/\bseamless\s+journey\b/gi,
	/\belevate\s+your\b/gi,
	/\brevolutioniz(?:e|ing)\b/gi,
	/\bdelve\s+into\b/gi,
	/\btapestry\s+of\b/gi,
	/\bnext-?level\s+experience\b/gi,
	/\bunleash\s+your\s+potential\b/gi,
	/\bin\s+today'?s\s+fast-?paced\s+world\b/gi,
];

export function auditCopyUnslop(texts: string[]): CopyUnslopAuditResult {
	const findings: CopyUnslopFinding[] = [];
	let score = 100;

	for (const raw of texts) {
		const text = raw.trim();
		if (!text) continue;
		const matched = collectMatches(text, COPY_SLOP_PATTERNS);
		if (matched.length > 0) {
			score -= Math.min(25, 8 + matched.length * 5);
			findings.push({
				text,
				matchedPhrases: matched,
				fix: "추상적 AI 번역투·마케팅 상투어 대신 구체적 장면·감각·행동 기반의 자연스러운 구어체로 고쳐 쓰세요.",
			});
		}
	}

	return {
		clean: findings.length === 0,
		score: Math.max(0, Math.min(100, score)),
		findings,
	};
}

const CLEAN_CUT_TRANSITIONS = new Set(["cut", "match_frame", "j_cut", "l_cut"]);

export function auditTransitionRestraint(
	scenes: ReadonlyArray<{ sceneNumber: number; transition?: string }>,
): TransitionRestraintResult {
	const boundaries = scenes.slice(1);
	const totalTransitions = boundaries.length;
	if (totalTransitions === 0) {
		return {
			passed: true,
			totalTransitions: 0,
			nonCutCount: 0,
			nonCutRatio: 0,
			maxNonCutRun: 0,
			issues: [],
		};
	}

	let nonCutCount = 0;
	let currentRun = 0;
	let maxNonCutRun = 0;
	let streakEndScene: number | undefined;

	for (const s of boundaries) {
		const tr = (s.transition ?? "cut").trim().toLowerCase();
		const isCleanCut = CLEAN_CUT_TRANSITIONS.has(tr);
		if (!isCleanCut) {
			nonCutCount++;
			currentRun++;
			if (currentRun > maxNonCutRun) {
				maxNonCutRun = currentRun;
				streakEndScene = s.sceneNumber;
			}
		} else {
			currentRun = 0;
		}
	}

	const nonCutRatio = Number((nonCutCount / totalTransitions).toFixed(3));
	const issues: UnslopIssue[] = [];

	if (maxNonCutRun >= 3) {
		issues.push({
			severity: "error",
			code: "TRANSITION_SOUP_STREAK",
			message: `씬 ${streakEndScene}까지 비-컷 전환이 ${maxNonCutRun}회 연속 이어져 전환 남발(transition soup)로 차단됐어요.`,
			fix: "상업 편집 기준(70%+ 깔끔한 cut/match_frame/J-cut)에 맞춰 중간 경계를 cut 또는 match_frame으로 정리하세요.",
		});
	}

	if (totalTransitions >= 2 && nonCutRatio > 0.35) {
		const pct = Math.round(nonCutRatio * 100);
		issues.push({
			severity: "warn",
			code: "TRANSITION_SOUP_RATIO",
			message: `비-컷 전환 비율이 ${pct}% (${nonCutCount}/${totalTransitions})로 상업 편집 기준(35% 이하, 70%+ 깔끔한 컷)을 초과했어요.`,
			fix: "대부분의 씬 경계는 cut 또는 match_frame으로 두고, 장면 전환/시간 경과에만 dissolve·dip_black을 제한적으로 쓰세요.",
		});
	}

	return {
		passed: issues.every(i => i.severity !== "error") && nonCutRatio <= 0.35,
		totalTransitions,
		nonCutCount,
		nonCutRatio,
		maxNonCutRun,
		issues,
	};
}
