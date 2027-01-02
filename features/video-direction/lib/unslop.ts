export type ExpressionRange = "subtle" | "natural" | "expressive";

export type OnModelExpressionPreset = {
	id: OnModelExpressionPresetId;
	labelKo: string;
	facialCueEn: string;
	allowedMotionEn: string;
	lockedAnatomyEn: string;
};

export type OnModelExpressionPresetId =
	| "neutral"
	| "warm_smile"
	| "gentle_laugh"
	| "singing_open"
	| "curious_focus"
	| "soft_surprise"
	| "eyes_closed_blink";

export type CharacterDetailSpec = {
	proportions?: string;
	hair?: string;
	eyes?: string;
	skinOrSurface?: string;
	outfitDetails?: string;
	signatureProps?: string;
	lineworkOrRender?: string;
};

export type VideoUnslopIssueSeverity = "error" | "warn";

export type VideoUnslopIssue = {
	severity: VideoUnslopIssueSeverity;
	code: string;
	message: string;
	matches?: string[];
	fix: string;
};

export type VideoPromptUnslopResult = {
	clean: boolean;
	score: number;
	issues: VideoUnslopIssue[];
	hasPhysicalGrounding: boolean;
	missingGrounding: ("lighting" | "surface" | "camera")[];
};

export type VideoCopyUnslopFinding = {
	text: string;
	matchedPhrases: string[];
	fix: string;
};

export type VideoCopyUnslopResult = {
	clean: boolean;
	score: number;
	findings: VideoCopyUnslopFinding[];
};

const LOCKED_MODEL_ANATOMY =
	"Lock skull proportions, head-to-body ratio, nose bridge, eye spacing, iris color, hair silhouette, outfit collar, framing, and light direction 100%.";

const EXPRESSION_PRESET_ROWS: ReadonlyArray<readonly [OnModelExpressionPresetId, string, string, string]> = [
	["neutral", "기본 무표정", "Calm neutral gaze, relaxed eyelids, softly closed mouth, level eyebrows", "Resting facial muscles only; zero brow or jaw distortion"],
	["warm_smile", "따뜻한 미소", "Gentle upturned mouth corners, slightly lifted lower eyelids, soft warm brow", "Subtle mouth-corner lift and gentle cheek raise without altering jawline"],
	["gentle_laugh", "자연스러운 웃음", "Soft happy crinkle at outer eye corners, modest open smile with natural teeth peek, relaxed brows", "Controlled natural smile opening without exaggerated jaw drop or squashing face proportions"],
	["singing_open", "노래·발성 오픈", "Controlled rounded open mouth for natural singing or speaking, attentive bright eyes, relaxed raised brows", "Modest vertical mouth opening while preserving chin contour and cheek proportions"],
	["curious_focus", "호기심·집중", "Slightly raised inner eyebrows, attentive focused pupils, gently closed or barely parted lips", "Micro brow tilt and focused eyelid alignment only"],
	["soft_surprise", "부드러운 놀람", "Lightly lifted eyebrows, modestly widened eyes without bulging, small soft O-shaped mouth", "Restrained upper-lid lift and small mouth opening; zero bulging eyes or rubbery stretch"],
	["eyes_closed_blink", "눈 감음·깜박임", "Gently curved closed eyelids, serene soft mouth line, calm resting brows", "Clean eyelid closure only while preserving eye-line height and brow spacing"],
];

export const ON_MODEL_EXPRESSION_PRESETS: Record<OnModelExpressionPresetId, OnModelExpressionPreset> =
	Object.fromEntries(
		EXPRESSION_PRESET_ROWS.map(([id, labelKo, facialCueEn, allowedMotionEn]) => [
			id,
			{ id, labelKo, facialCueEn, allowedMotionEn, lockedAnatomyEn: LOCKED_MODEL_ANATOMY },
		]),
	) as Record<OnModelExpressionPresetId, OnModelExpressionPreset>;

export const ON_MODEL_EXPRESSION_BANS: string[] = [
	"exaggerated screaming jaw",
	"bulging eyes",
	"sudden chibi or caricature distortion",
	"shifting head silhouette or eye spacing",
	"changing hair silhouette or outfit collar",
];

export function isExpressionRange(raw: string | undefined): raw is ExpressionRange {
	return raw === "subtle" || raw === "natural" || raw === "expressive";
}

export function isOnModelExpressionPresetId(raw: string | undefined): raw is OnModelExpressionPresetId {
	return Boolean(raw && raw in ON_MODEL_EXPRESSION_PRESETS);
}

export function buildOnModelExpressionGuardrail(range: ExpressionRange = "natural"): string {
	const notes: Record<ExpressionRange, string> = {
		subtle: "Subtle micro-expression articulation only (minimal eyebrow, eyelid, and lip-corner shift).",
		natural: "Natural on-model facial acting (only eyebrow, eyelid, and mouth-corner articulation; never warp facial proportions).",
		expressive: "Clear on-model expressive acting within strict character geometry (no caricature stretch or model break).",
	};
	return `On-Model Expression Lock (${range}): ${notes[range]} ${LOCKED_MODEL_ANATOMY} Forbid ${ON_MODEL_EXPRESSION_BANS.join(", ")}.`;
}

function isolatePositivePrompt(raw: string): string {
	const negLine = /^\s*(?:constraints|avoid|forbid|anti-artifact|anti-slop|negative|strict no-text)\b/i;
	const negPhrase = /\b(?:avoid|zero|no|without|forbid|never)\s+[^.;\n]+/gi;
	return raw
		.split(/\r?\n/)
		.filter(line => !negLine.test(line))
		.map(line => line.replace(negPhrase, " "))
		.join("\n");
}

function scanUniqueMatches(input: string, rules: readonly RegExp[]): string[] {
	const dedup = new Map<string, string>();
	for (const pattern of rules) {
		const globalPattern = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
		for (const hit of input.matchAll(globalPattern)) {
			const token = hit[0].trim();
			const lower = token.toLowerCase();
			if (token && !dedup.has(lower)) dedup.set(lower, token);
		}
	}
	return [...dedup.values()];
}

type PromptRuleSpec = {
	code: string;
	severity: VideoUnslopIssueSeverity;
	penalty: (count: number) => number;
	label: string;
	fix: string;
	patterns: readonly RegExp[];
	skipWhenMinimalSignage?: boolean;
};

const EXAGGERATED_EXPR_RULES: readonly RegExp[] = [
	/\b(?:exaggerated\s+screaming\s+jaw|screaming\s+wide\s+jaw|bulging\s+eyes|popping\s+eyes|jaw\s+dropping\s+to\s+the\s+floor|caricature\s+distortion|super\s+deformed|chibi(?:\s+distortion)?|wildly\s+distorted\s+face|rubber-?hose\s+face\s+stretch|extreme\s+cartoon\s+smear\s+face)\b/i,
	/(?:턱이\s*(?:과하게|바닥까지)\s*(?:벌어지|빠지)|눈알이?\s*튀어나오|과장된\s*절규|캐리커처\s*왜곡|갑작스런\s*치비\s*변형|얼굴이?\s*(?:과장되게|심하게)\s*일그러)/i,
];

const PROMPT_RULE_SPECS: readonly PromptRuleSpec[] = [
	{
		code: "AI_SLOP_BUZZWORDS",
		severity: "warn",
		penalty: n => Math.min(24, 10 + n * 4),
		label: "AI 슬롭 버즈워드 감지",
		fix: "추상적 퀄리티 수식어 대신 렌즈 초점거리·조리개·동기화된 광원·실제 표면 질감으로 교체하세요.",
		patterns: [
			/\b(?:hyper-?realistic|8k|16k|4k\s*uhd|best\s+quality|award-?winning)\b/i,
			/\b(?:unreal\s+engine(?:\s*\d+)?|octane\s+render|trending\s+on\s+artstation)\b/i,
			/\b(?:ultra-?detailed|insanely\s+detailed)\b/i,
			/\bmasterpiece\b/i,
			/\bphotorealistic\s+masterpiece\b/i,
			/\bvolumetric\s+god\s*rays?\b/i,
			/\bgod\s*rays?\b/i,
		],
	},
	{
		code: "PLASTIC_SHEEN_RISK",
		severity: "warn",
		penalty: () => 14,
		label: "플라스틱 피부/과도한 광택 유발 표현 감지",
		fix: "자연 피부 모공·매트 표면 거칠기·근거 있는 실용 광원(창광/텅스텐) 표현으로 바꾸세요.",
		patterns: [
			/\bflawless\s+porcelain\s+skin\b/i,
			/\bairbrushed\s+(?:skin|perfection|glow)\b/i,
			/\bplastic\s+skin\b/i,
			/\bhyper-?glossy\b/i,
			/\bneon\s+(?:purple|magenta)\s*(?:and|&|-|\/)\s*(?:cyan|teal)\s*(?:glow|sheen|lighting)?\b/i,
			/\bcyan-?magenta\s+(?:glow|sheen|rim\s+lighting)\b/i,
			/\bover-?saturated\s+hdr\b/i,
			/\bmirror-?smooth\s+skin\b/i,
			/플라스틱\s*피부|과도한\s*광택|보라[-\s]*청록\s*네온\s*광택/i,
		],
	},
	{
		code: "VAGUE_FLUFF",
		severity: "warn",
		penalty: () => 8,
		label: "구체성이 없는 미사여구 감지",
		fix: "카메라 구도·동작·소품·조명 방향 등 관찰 가능한 물리 묘사로 구체화하세요.",
		patterns: [
			/\bstunning\s+breathtaking\b/i,
			/\bmagical\s+ethereal\s+perfection\b/i,
			/\bepic\s+cinematic\s+masterpiece\b/i,
			/\bmind-?blowing\s+visuals?\b/i,
			/\bvisually\s+stunning\b/i,
			/\bextraordinary\s+beauty\b/i,
		],
	},
	{
		code: "IN_FRAME_TEXT_RISK",
		severity: "error",
		penalty: () => 18,
		label: "화면 내 글자/깨진 텍스트 위험 표현 감지",
		fix: "생성 프롬프트에서 글자/자막 지시를 제거하고 후처리 코드 오버레이로 합성하세요.",
		skipWhenMinimalSignage: true,
		patterns: [
			/\b(?:readable\s+text|text\s+on\s+screen|sign\s+reading|phone\s+screen\s+text|embedded\s+subtitle|printed\s+headline)\b/i,
			/(?:화면\s*내\s*글자|자막\s*포함|메뉴판\s*글씨|간판\s*글씨|로고\s*문구|읽히는\s*텍스트)/i,
		],
	},
	{
		code: "ANATOMY_HAND_RISK",
		severity: "warn",
		penalty: () => 10,
		label: "손·인체 기형 유발 동작 감지",
		fix: "단순한 단일 제스처·오버더숄더 아웃포커스·표정 클로즈업으로 구도를 정리하세요.",
		patterns: [
			/\b(?:counting\s+fingers|typing\s+text|writing\s+letters|tangled\s+hands|crowd\s+of\s+(?:dozens\s+of\s+)?faces)\b/i,
			/(?:손가락을\s*세|손글씨|키보드\s*타이핑|군중\s*클로즈업|수십\s*명의\s*얼굴)/i,
		],
	},
	{
		code: "STICKER_HALO_RISK",
		severity: "warn",
		penalty: () => 10,
		label: "스티커 합성 후광(halo) 유발 표현 감지",
		fix: "외곽 발광 대신 피사체와 배경의 자연스러운 콘택트 섀도와 광원 일치로 분리하세요.",
		patterns: [
			/\b(?:glowing\s+white\s+outline|cutout\s+aura|bright\s+sticker\s+halo|neon\s+outline\s+around\s+subject|white\s+halo\s+outline)\b/i,
			/(?:스티커\s*후광|흰\s*테두리\s*후광|외곽선\s*발광)/i,
		],
	},
	{
		code: "EXAGGERATED_EXPRESSION_BREAK",
		severity: "warn",
		penalty: () => 14,
		label: "캐릭터 디자인 붕괴 위험 과장 표정 감지",
		fix: "on-model 자연 표정 프리셋(warm_smile, gentle_laugh, singing_open, soft_surprise 등)으로 눈썹·눈꺼풀·입꼬리 변화만 제한하세요.",
		patterns: EXAGGERATED_EXPR_RULES,
	},
];

const GROUNDING_AXES: ReadonlyArray<readonly ["lighting" | "surface" | "camera", RegExp]> = [
	[
		"lighting",
		/\b(?:light|lighting|daylight|sunlight|sunlit|window|tungsten|softbox|key\s*light|rim|shadow|shade|lamp|backlit|practical|exposure|dusk|dawn|studio)\b|조명|자연광|햇살|창가\s*빛|역광|그림자|노을|스튜디오\s*광/i,
	],
	[
		"surface",
		/\b(?:texture|pore|grain|fabric|matte|wood|ceramic|paper|linework|ink|gouache|clay|wool|fur|surface|rough|knit|leather|cotton|linen|brick|metal|glass|micro-?imperfection|material|pastel|slate|sculpture)\b|질감|매트|결|선화|원단|피부|털|도자기|우드|종이|니트|클레이/i,
	],
	[
		"camera",
		/\b(?:\d{2,3}mm|lens|f\/\d|shot|close-?up|medium|wide|eye-?level|angle|framing|composition|tripod|dolly|tracking|pan|handheld|macro|anamorphic|focal|bokeh|depth\s+of\s+field|portrait|turnaround|full-?body|rule-of-thirds|backdrop|margin)\b|구도|샷|렌즈|앵글|카메라|클로즈업|와이드|미디엄|정면|측면|줌|패닝|트래킹/i,
	],
];

export function detectExaggeratedExpression(text: string): string[] {
	return scanUniqueMatches(isolatePositivePrompt(text), EXAGGERATED_EXPR_RULES);
}

export function auditVideoPromptUnslop(
	prompt: string,
	opts?: { checkPhysicalGrounding?: boolean; inFrameTextPolicy?: "forbid" | "minimal_signage" },
): VideoPromptUnslopResult {
	const cleaned = isolatePositivePrompt(prompt);
	const foundIssues: VideoUnslopIssue[] = [];
	let points = 100;

	for (const spec of PROMPT_RULE_SPECS) {
		if (spec.skipWhenMinimalSignage && opts?.inFrameTextPolicy === "minimal_signage") continue;
		const hits = scanUniqueMatches(cleaned, spec.patterns);
		if (hits.length === 0) continue;
		points -= spec.penalty(hits.length);
		foundIssues.push({
			severity: spec.severity,
			code: spec.code,
			message: `${spec.label}: ${hits.join(", ")}`,
			matches: hits,
			fix: spec.fix,
		});
	}

	const missingAxes: ("lighting" | "surface" | "camera")[] = [];
	if (opts?.checkPhysicalGrounding !== false && cleaned.trim().length >= 16) {
		for (const [axis, re] of GROUNDING_AXES) {
			if (!re.test(cleaned)) missingAxes.push(axis);
		}
		if (missingAxes.length >= 2) {
			points -= 10;
			foundIssues.push({
				severity: "warn",
				code: "MISSING_PHYSICAL_GROUNDING",
				message: `물리적 근거 결여 (${missingAxes.join(", ")} 미지정)`,
				fix: "광원 방향(lighting)·표면 질감(surface)·렌즈/구도(camera)를 함께 명시해 AI 평균화 슬롭을 방지하세요.",
			});
		}
	}

	return {
		clean: foundIssues.length === 0,
		score: Math.max(0, Math.min(100, points)),
		issues: foundIssues,
		hasPhysicalGrounding: missingAxes.length < 2,
		missingGrounding: missingAxes,
	};
}

const COPY_CLICHE_RULES: readonly RegExp[] = [
	/혁신적인|놀라운\s*여정|완벽한\s*조합|미래를\s*여는|새로운\s*차원|지금\s*바로\s*만나보세요|당신의\s*일상을\s*바꾸는|차원이\s*다른|궁극의\s*솔루션|새로운\s*패러다임|압도적인\s*퀄리티|상상을\s*초월하는|게임\s*체인저/g,
	/단순한\s*[^\n,.!?]{1,16}\s*그\s*이상/g,
	/\b(?:unlock\s+the\s+power|game-?changer|seamless\s+journey|elevate\s+your|revolutioniz(?:e|ing)|delve\s+into|tapestry\s+of|next-?level\s+experience|unleash\s+your\s+potential|in\s+today'?s\s+fast-?paced\s+world)\b/gi,
];

export function auditVideoCopyUnslop(texts: readonly string[]): VideoCopyUnslopResult {
	const entries: VideoCopyUnslopFinding[] = [];
	let points = 100;

	for (const item of texts) {
		const normalized = item.trim();
		if (!normalized) continue;
		const phrases = scanUniqueMatches(normalized, COPY_CLICHE_RULES);
		if (phrases.length > 0) {
			points -= Math.min(25, 8 + phrases.length * 5);
			entries.push({
				text: normalized,
				matchedPhrases: phrases,
				fix: "추상적 AI 번역투·마케팅 상투어 대신 구체적 장면·감각·행동 기반의 자연스러운 구어체로 고쳐 쓰세요.",
			});
		}
	}

	return {
		clean: entries.length === 0,
		score: Math.max(0, Math.min(100, points)),
		findings: entries,
	};
}
