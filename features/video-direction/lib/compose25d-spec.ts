import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { getPlatformSpec, isPlatform, type PlatformId } from "./catalog.ts";

export type Compose25dCameraMove =
	| "pan-right"
	| "pan-left"
	| "dolly-in"
	| "dolly-out"
	| "truck-arc"
	| "drift"
	| "static";

export type Compose25dRenderer = "auto" | "depth-parallax" | "svg";

export type Compose25dPlaneRole = "bg" | "mid" | "fg" | "prop";

export type Compose25dPlane = {
	id: string;
	role: Compose25dPlaneRole;
	path: string;
	/** Depth distance from camera (>1 = background, 1 = focal plane, <1 = foreground) */
	z: number;
	/** Normalized center position (0..1) */
	x?: number;
	y?: number;
	scale?: number;
	opacity?: number;
	blurPx?: number;
	swayAmpDeg?: number;
	swayPeriodSec?: number;
	pivotX?: number;
	pivotY?: number;
	tintColor?: string;
	tintOpacity?: number;
	depthMap?: string;
	depthStrength?: number;
	focusDepth?: number;
	bokehStrength?: number;
};

export type Compose25dCharacterVariants = {
	neutral: string;
	blink?: string;
	talkLow?: string;
	talkMid?: string;
	talkHigh?: string;
	smile?: string;
	[key: string]: string | undefined;
};

export type Compose25dCharacterGrounding = {
	contactShadow?: boolean;
	shadowOpacity?: number;
	shadowOffsetY?: number;
	shadowScaleX?: number;
	rimLightColor?: string;
	rimLightAngleDeg?: number;
	rimLightOpacity?: number;
	ambientTint?: string;
	ambientTintOpacity?: number;
};

export type Compose25dCharacter = {
	id: string;
	z: number;
	/** Normalized anchor position on canvas (0..1) */
	x: number;
	y: number;
	/** Height ratio relative to canvas height (0.1..1.2) */
	heightRatio?: number;
	scale?: number;
	/** Pivot normalized within character box (default 0.5, 0.88 = feet/lower torso) */
	pivotX?: number;
	pivotY?: number;
	variants: Compose25dCharacterVariants;
	blink?: {
		enabled?: boolean;
		minIntervalSec?: number;
		maxIntervalSec?: number;
		durationSec?: number;
	};
	breathe?: {
		ampY?: number;
		ampScale?: number;
		periodSec?: number;
	};
	sway?: {
		ampDeg?: number;
		periodSec?: number;
	};
	lipSync?: {
		enabled?: boolean;
		lowThreshold?: number;
		highThreshold?: number;
	};
	grounding?: Compose25dCharacterGrounding;
};

export type Compose25dCamera = {
	move?: Compose25dCameraMove;
	panX?: number;
	panY?: number;
	zoomFrom?: number;
	zoomTo?: number;
	breatheAmp?: number;
	breathePeriodSec?: number;
	beatPunchStrength?: number;
	beatPunchDecaySec?: number;
	focalZ?: number;
	depthBlurMaxPx?: number;
	fovDeg?: number;
	yawDeg?: number;
	pitchDeg?: number;
	rollDeg?: number;
	orbitDeg?: number;
};

export type Compose25dShotOverride = {
	id: string;
	startSec: number;
	endSec: number;
	camera?: Partial<Compose25dCamera>;
	characterExpression?: Record<string, string>;
};

export type Compose25dAtmosphere = {
	backgroundColor?: string;
	vignette?: number;
	grain?: number;
	lightGradient?: {
		color: string;
		opacity: number;
		angleDeg?: number;
	};
	particles?: {
		count: number;
		color?: string;
		opacity?: number;
		speed?: number;
		sizeMin?: number;
		sizeMax?: number;
	};
};

export type Compose25dSubtitleConfig = {
	enabled?: boolean;
	scrimBottom?: number;
	accentColor?: string;
	fontFiles?: string[];
	cues?: Array<{
		startSec: number;
		endSec: number;
		text: string;
	}>;
};

export type Compose25dSpec = {
	version?: 1;
	title?: string;
	renderer?: Compose25dRenderer;
	platform: PlatformId;
	width?: number;
	height?: number;
	fps: number;
	durationSec: number;
	seed?: number;
	syncMapPath?: string;
	audioPath?: string;
	camera?: Compose25dCamera;
	planes: Compose25dPlane[];
	characters?: Compose25dCharacter[];
	atmosphere?: Compose25dAtmosphere;
	subtitles?: Compose25dSubtitleConfig;
	shots?: Compose25dShotOverride[];
};

export type Compose25dLintIssue = {
	code: string;
	severity: "fail" | "warn";
	message: string;
	fixHint: string;
};

export type Compose25dLintReport = {
	ok: boolean;
	status: "pass" | "warn" | "fail";
	failCount: number;
	warnCount: number;
	issues: Compose25dLintIssue[];
	summaryLines: string[];
};

const VALID_CAMERA_MOVES = new Set<Compose25dCameraMove>([
	"pan-right",
	"pan-left",
	"dolly-in",
	"dolly-out",
	"truck-arc",
	"drift",
	"static",
]);

const VALID_ROLES = new Set<Compose25dPlaneRole>(["bg", "mid", "fg", "prop"]);
const VALID_RENDERERS = new Set<Compose25dRenderer>(["auto", "depth-parallax", "svg"]);

export function resolveSpecAssetPath(rawPath: string, baseDir: string): string {
	return isAbsolute(rawPath) ? rawPath : resolve(baseDir, rawPath);
}

export function resolveCanvasSize(spec: Compose25dSpec): { width: number; height: number } {
	const plat = getPlatformSpec(spec.platform);
	return {
		width: spec.width ?? plat.width,
		height: spec.height ?? plat.height,
	};
}

export function createCompose25dTemplate(opts: {
	platform?: PlatformId;
	title?: string;
	durationSec?: number;
	fps?: number;
	layersManifest?: {
		backgroundPath?: string;
		layers?: Array<{ id?: string; name?: string; role?: string; path: string; bbox?: number[] }>;
	};
}): Compose25dSpec {
	const platform: PlatformId = opts.platform ?? "youtube";
	const plat = getPlatformSpec(platform);
	const planes: Compose25dPlane[] = [];

	if (opts.layersManifest) {
		if (opts.layersManifest.backgroundPath) {
			planes.push({
				id: "bg-main",
				role: "bg",
				path: opts.layersManifest.backgroundPath,
				z: 2.2,
				scale: 1.12,
				opacity: 1,
			});
		}
		const extras = opts.layersManifest.layers ?? [];
		extras.forEach((layer, idx) => {
			if (!layer.path) return;
			const isBg = layer.role === "background";
			if (isBg && planes.some(p => p.role === "bg")) return;
			planes.push({
				id: layer.id || `layer-${idx + 1}`,
				role: isBg ? "bg" : idx === extras.length - 1 ? "fg" : "mid",
				path: layer.path,
				z: isBg ? 2.2 : Math.max(0.65, 1.4 - idx * 0.22),
				scale: isBg ? 1.12 : 1.0,
				opacity: 1,
			});
		});
	}

	if (planes.length === 0) {
		planes.push(
			{ id: "bg-sky", role: "bg", path: "./assets/bg.png", z: 2.4, scale: 1.14, opacity: 1 },
			{ id: "mid-stage", role: "mid", path: "./assets/mid.png", z: 1.25, scale: 1.06, opacity: 1 },
			{ id: "fg-accent", role: "fg", path: "./assets/fg.png", z: 0.72, scale: 1.04, opacity: 0.95 },
		);
	}

	return {
		version: 1,
		title: opts.title ?? "2.5D 레이어 합성 프로젝트",
		platform,
		width: plat.width,
		height: plat.height,
		fps: opts.fps ?? 30,
		durationSec: opts.durationSec ?? 8,
		seed: 42,
		camera: {
			move: "truck-arc",
			panX: 36,
			panY: 10,
			zoomFrom: 1.0,
			zoomTo: 1.07,
			breatheAmp: 0.008,
			breathePeriodSec: 4.2,
			beatPunchStrength: 0.024,
			beatPunchDecaySec: 0.22,
			focalZ: 1.0,
			depthBlurMaxPx: 4.5,
		},
		planes,
		characters: [
			{
				id: "hero",
				z: 1.0,
				x: 0.5,
				y: 0.58,
				heightRatio: 0.62,
				pivotX: 0.5,
				pivotY: 0.88,
				variants: {
					neutral: "./assets/char-neutral.png",
					blink: "./assets/char-blink.png",
					talkLow: "./assets/char-talk-low.png",
					talkHigh: "./assets/char-talk-high.png",
				},
				blink: { enabled: true, minIntervalSec: 2.8, maxIntervalSec: 4.4, durationSec: 0.14 },
				breathe: { ampY: 5, ampScale: 0.014, periodSec: 3.6 },
				sway: { ampDeg: 1.3, periodSec: 5.2 },
				lipSync: { enabled: true, lowThreshold: 0.2, highThreshold: 0.55 },
				grounding: {
					contactShadow: true,
					shadowOpacity: 0.34,
					shadowOffsetY: 10,
					shadowScaleX: 0.72,
					rimLightColor: "#FFE6B8",
					rimLightAngleDeg: -35,
					rimLightOpacity: 0.35,
					ambientTint: "#FFF4E0",
					ambientTintOpacity: 0.06,
				},
			},
		],
		atmosphere: {
			backgroundColor: "#141824",
			vignette: 0.32,
			grain: 0.16,
			lightGradient: { color: "#FFDFA8", opacity: 0.14, angleDeg: 35 },
			particles: { count: 18, color: "#FFF6DC", opacity: 0.45, speed: 18, sizeMin: 2, sizeMax: 5 },
		},
		subtitles: {
			enabled: true,
			scrimBottom: 0.42,
			accentColor: "#FFE600",
			cues: [
				{ startSec: 0.3, endSec: 3.8, text: "Flow 레이어와 2.5D 엔진으로 완성해요" },
				{ startSec: 4.1, endSec: 7.6, text: "카메라 깊이와 표정이 박자에 맞춰 움직여요" },
			],
		},
	};
}

export function loadCompose25dSpec(specPath: string): { spec: Compose25dSpec; baseDir: string; absPath: string } {
	const absPath = resolve(specPath);
	if (!existsSync(absPath)) {
		throw new Error(`2.5D 씬 스펙 파일을 찾을 수 없어요: ${absPath}`);
	}
	const parsed = JSON.parse(readFileSync(absPath, "utf8")) as Partial<Compose25dSpec> | null;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("2.5D 씬 스펙 JSON은 객체여야 해요");
	}
	return { spec: parsed as Compose25dSpec, baseDir: dirname(absPath), absPath };
}

export function lintCompose25dSpec(
	spec: Compose25dSpec,
	opts: { baseDir?: string; checkFiles?: boolean } = {},
): Compose25dLintReport {
	const issues: Compose25dLintIssue[] = [];
	const baseDir = opts.baseDir ?? process.cwd();
	const checkFiles = opts.checkFiles ?? true;

	if (!isPlatform(spec.platform)) {
		issues.push({
			code: "C25D-001",
			severity: "fail",
			message: `유효하지 않은 platform이에요: "${String(spec.platform)}"`,
			fixHint: "platform에 youtube | shorts | reels | square 중 하나를 지정하세요",
		});
	}
	if (!Number.isFinite(spec.fps) || spec.fps <= 0 || spec.fps > 120) {
		issues.push({
			code: "C25D-002",
			severity: "fail",
			message: `유효하지 않은 fps 값이에요: ${String(spec.fps)}`,
			fixHint: "fps를 15~60 사이 숫자(기본 24 또는 30)로 설정하세요",
		});
	}
	if (!Number.isFinite(spec.durationSec) || spec.durationSec <= 0 || spec.durationSec > 600) {
		issues.push({
			code: "C25D-003",
			severity: "fail",
			message: `유효하지 않은 durationSec 값이에요: ${String(spec.durationSec)}`,
			fixHint: "durationSec를 0 초과 600 이하 초 단위로 설정하세요",
		});
	}

	if (spec.renderer && !VALID_RENDERERS.has(spec.renderer)) {
		issues.push({
			code: "C25D-011",
			severity: "fail",
			message: `지원하지 않는 renderer 값이에요: "${String(spec.renderer)}"`,
			fixHint: "renderer에 auto | depth-parallax | svg 중 하나를 지정하세요",
		});
	}

	if (spec.camera?.move && !VALID_CAMERA_MOVES.has(spec.camera.move)) {
		issues.push({
			code: "C25D-004",
			severity: "fail",
			message: `지원하지 않는 camera.move 값이에요: "${spec.camera.move}"`,
			fixHint: "pan-right | pan-left | dolly-in | dolly-out | truck-arc | drift | static 중 하나를 쓰세요",
		});
	}

	if (!Array.isArray(spec.planes) || spec.planes.length === 0) {
		issues.push({
			code: "C25D-005",
			severity: "fail",
			message: "최소 1개 이상의 배경/레이어 plane이 필요해요",
			fixHint: "planes 배열에 bg/mid/fg 레이어(Flow 출력 PNG)를 추가하세요",
		});
	} else {
		const seenIds = new Set<string>();
		for (const p of spec.planes) {
			if (!p.id?.trim() || seenIds.has(p.id)) {
				issues.push({
					code: "C25D-005",
					severity: "fail",
					message: `중복되거나 비어 있는 plane id예요: "${String(p.id)}"`,
					fixHint: "각 plane에 고유 id를 지정하세요",
				});
			}
			seenIds.add(p.id);
			if (!VALID_ROLES.has(p.role)) {
				issues.push({
					code: "C25D-005",
					severity: "fail",
					message: `plane(${p.id})의 role이 유효하지 않아요: "${String(p.role)}"`,
					fixHint: "bg | mid | fg | prop 중 하나를 지정하세요",
				});
			}
			if (!Number.isFinite(p.z) || p.z <= 0) {
				issues.push({
					code: "C25D-005",
					severity: "fail",
					message: `plane(${p.id})의 z 깊이는 양수여야 해요 (${String(p.z)})`,
					fixHint: "배경은 1.5~3.0, 초점면은 1.0, 전경은 0.5~0.85로 설정하세요",
				});
			}
			if (checkFiles) {
				const abs = resolveSpecAssetPath(p.path, baseDir);
				if (!existsSync(abs)) {
					issues.push({
						code: "C25D-006",
						severity: "fail",
						message: `plane(${p.id}) 이미지 파일을 찾을 수 없어요: ${abs}`,
						fixHint: "flow.ts generate / layers로 생성된 실제 PNG 경로를 지정하세요",
					});
				}
				if (p.depthMap) {
					const absDepth = resolveSpecAssetPath(p.depthMap, baseDir);
					if (!existsSync(absDepth)) {
						issues.push({
							code: "C25D-006",
							severity: "fail",
							message: `plane(${p.id}) 깊이맵 파일을 찾을 수 없어요: ${absDepth}`,
							fixHint: "depth-map 생성기 또는 유효한 8비트 그레이스케일 PNG 깊이맵 경로를 지정하세요",
						});
					}
				}
			}
			if (p.depthStrength !== undefined && (!Number.isFinite(p.depthStrength) || p.depthStrength < 0 || p.depthStrength > 0.35)) {
				issues.push({
					code: "C25D-012",
					severity: "warn",
					message: `plane(${p.id})의 depthStrength(${String(p.depthStrength)})가 권장 범위(0~0.35)를 벗어났어요`,
					fixHint: "자연스러운 2.5D 깊이 패럴랙스를 위해 depthStrength를 0.03~0.14 사이로 설정하세요",
				});
			}
		}
		const distinctZ = new Set(spec.planes.map(p => Math.round(p.z * 10)));
		if (spec.planes.length >= 2 && distinctZ.size < 2) {
			issues.push({
				code: "C25D-007",
				severity: "warn",
				message: "모든 plane의 z 깊이가 동일해 2.5D 패럴랙스 깊이감이 사라져요",
				fixHint: "원경(2.0+) · 중경(1.0~1.3) · 전경(0.6~0.85)으로 z 깊이를 분리하세요",
			});
		}
	}

	for (const ch of spec.characters ?? []) {
		if (!ch.variants?.neutral) {
			issues.push({
				code: "C25D-008",
				severity: "fail",
				message: `캐릭터(${ch.id})에 필수 neutral 변형 이미지가 없어요`,
				fixHint: "variants.neutral에 투명 PNG 경로를 지정하세요",
			});
		} else if (checkFiles) {
			for (const [k, vPath] of Object.entries(ch.variants)) {
				if (!vPath) continue;
				const abs = resolveSpecAssetPath(vPath, baseDir);
				if (!existsSync(abs)) {
					issues.push({
						code: "C25D-006",
						severity: "fail",
						message: `캐릭터(${ch.id}) 변형(${k}) 파일을 찾을 수 없어요: ${abs}`,
						fixHint: "flow.ts generate --kind image --transparent 로 생성한 실제 PNG 경로를 연결하세요",
					});
				}
			}
		}
		if (ch.blink?.enabled !== false) {
			const minI = ch.blink?.minIntervalSec ?? 2.8;
			const maxI = ch.blink?.maxIntervalSec ?? 4.5;
			if (minI < 1.5 || maxI > 8.0 || minI > maxI) {
				issues.push({
					code: "C25D-009",
					severity: "warn",
					message: `캐릭터(${ch.id}) 눈 깜빡임 주기(${minI}~${maxI}s)가 자연 범위(2.8~4.5s)를 벗어났어요`,
					fixHint: "blink.minIntervalSec=2.8, maxIntervalSec=4.5를 권장해요",
				});
			}
		}
		if (ch.grounding && ch.grounding.contactShadow === false && !(ch.grounding.rimLightOpacity ?? 0)) {
			issues.push({
				code: "C25D-010",
				severity: "warn",
				message: `캐릭터(${ch.id})에 콘택트 그림자와 림라이트가 모두 꺼져 스티커처럼 붕 뜰 수 있어요`,
				fixHint: "grounding.contactShadow: true 및 rimLightOpacity(0.25~0.45)를 활성화하세요",
			});
		}
	}

	if (checkFiles && spec.syncMapPath) {
		const abs = resolveSpecAssetPath(spec.syncMapPath, baseDir);
		if (!existsSync(abs)) {
			issues.push({
				code: "C25D-006",
				severity: "fail",
				message: `syncMapPath 파일을 찾을 수 없어요: ${abs}`,
				fixHint: "video.ts sync <audio> --out sync-map.json으로 생성된 경로를 지정하세요",
			});
		}
	}
	if (checkFiles && spec.audioPath) {
		const abs = resolveSpecAssetPath(spec.audioPath, baseDir);
		if (!existsSync(abs)) {
			issues.push({
				code: "C25D-006",
				severity: "fail",
				message: `audioPath 파일을 찾을 수 없어요: ${abs}`,
				fixHint: "video.ts mix로 생성한 오디오 파일 경로를 지정하세요",
			});
		}
	}

	const failCount = issues.filter(i => i.severity === "fail").length;
	const warnCount = issues.filter(i => i.severity === "warn").length;
	const status: Compose25dLintReport["status"] = failCount > 0 ? "fail" : warnCount > 0 ? "warn" : "pass";
	const summaryLines = [
		`2.5D 씬 린트: ${status.toUpperCase()} | planes ${spec.planes?.length ?? 0} · chars ${spec.characters?.length ?? 0} | fail ${failCount} · warn ${warnCount}`,
		...issues.map(i => `  [${i.severity.toUpperCase()}] ${i.code}: ${i.message} -> ${i.fixHint}`),
	];
	return { ok: failCount === 0, status, failCount, warnCount, issues, summaryLines };
}
