import { join } from "node:path";
import { parseJson } from "../../../hub/json-update.ts";
import { engineDir, featureSwitchFile, onboardStateFile, PIN, reelforgeRoot, UPSTREAM_GIT, venvDir } from "./paths.ts";

export { PIN, UPSTREAM_GIT };

export const STEPS = ["preflight", "engine", "deps", "tts", "smoke", "enable"] as const;
export type Step = (typeof STEPS)[number];

export type ExecOpts = {
	cwd?: string;
	env?: Record<string, string | undefined>;
	timeoutMs?: number;
};

export type ExecResult = { code: number; stdout: string; stderr: string };
export type Exec = (argv: string[], opts?: ExecOpts) => Promise<ExecResult>;

export type OnboardIo = {
	dataDir: string;
	repo: string;
	exec: Exec;
	which(bin: string): boolean;
	exists(path: string): boolean;
	read(file: string): string | undefined;
	write(file: string, text: string): void;
	remove(path: string): void;
	copyDir(src: string, dst: string): void;
	say(line: string): void;
};

export type OnboardFlags = {
	rebuild?: boolean;
	fullSmoke?: boolean;
	json?: boolean;
};

export type OnboardSaved = {
	done: Step[];
	pin?: string;
	ttsAvailable?: boolean;
	warnings?: string[];
	updatedAt?: string;
};

export type OnboardResult = {
	code: 0 | 1 | 3;
	status: "done" | "waiting" | "failed";
	step?: Step;
	done: Step[];
	ttsAvailable?: boolean;
	warnings: string[];
	error?: string;
};

function parseNodeMajor(versionOut: string): number | null {
	const m = /v?(\d+)\.\d+\.\d+/.exec(versionOut.trim());
	return m ? Number(m[1]) : null;
}

export function readOnboardStatus(io: Pick<OnboardIo, "dataDir" | "read" | "exists">): {
	installed: boolean;
	enabled: boolean;
	pin: string;
	saved: OnboardSaved | null;
} {
	const raw = io.read(onboardStateFile(io.dataDir));
	const parsed = raw ? (parseJson(raw) as Partial<OnboardSaved> | undefined) : undefined;
	const saved: OnboardSaved | null = parsed
		? {
			done: Array.isArray(parsed.done) ? (parsed.done.filter(s => (STEPS as readonly string[]).includes(s)) as Step[]) : [],
			...(parsed.pin ? { pin: parsed.pin } : {}),
			...(typeof parsed.ttsAvailable === "boolean" ? { ttsAvailable: parsed.ttsAvailable } : {}),
			...(Array.isArray(parsed.warnings) ? { warnings: parsed.warnings } : {}),
			...(parsed.updatedAt ? { updatedAt: parsed.updatedAt } : {}),
		}
		: null;
	const switchText = io.read(featureSwitchFile(io.dataDir));
	const enabled = switchText ? /^enabled:\s*true$/m.test(switchText) : false;
	return {
		installed: io.exists(join(engineDir(io.dataDir), "bin", "vf")),
		enabled,
		pin: PIN,
		saved,
	};
}

export async function runOnboard(io: OnboardIo, flags: OnboardFlags = {}): Promise<OnboardResult> {
	const stateFile = onboardStateFile(io.dataDir);
	const prev = parseJson(io.read(stateFile)) as Partial<OnboardSaved> | undefined;
	const saved: OnboardSaved = {
		done: Array.isArray(prev?.done) ? (prev.done.filter(s => (STEPS as readonly string[]).includes(s)) as Step[]) : [],
		...(prev?.pin ? { pin: prev.pin } : {}),
		...(typeof prev?.ttsAvailable === "boolean" ? { ttsAvailable: prev.ttsAvailable } : {}),
	};
	const warnings: string[] = [];

	if (flags.rebuild) {
		saved.done = saved.done.filter(s => s !== "engine" && s !== "deps" && s !== "smoke");
	}

	const persist = () => {
		saved.pin = PIN;
		saved.warnings = warnings;
		saved.updatedAt = new Date().toISOString();
		io.write(stateFile, `${JSON.stringify(saved, null, 2)}\n`);
	};

	const markDone = (step: Step) => {
		if (!saved.done.includes(step)) saved.done.push(step);
		persist();
	};

	const fail = (step: Step, why: string): OnboardResult => {
		io.say(why);
		return { code: 1, status: "failed", step, done: [...saved.done], ttsAvailable: saved.ttsAvailable, warnings, error: why };
	};

	// 1. preflight: node >= 20, ffmpeg, git, python3
	const missing: string[] = [];
	for (const bin of ["node", "ffmpeg", "git", "python3"]) {
		if (!io.which(bin)) missing.push(bin);
	}
	if (missing.length > 0) {
		return fail("preflight", `필수 도구가 없어요: ${missing.join(", ")}. 설치한 뒤 같은 명령을 다시 돌려 주세요`);
	}
	const nodeVer = await io.exec(["node", "-v"]);
	const major = parseNodeMajor(`${nodeVer.stdout}\n${nodeVer.stderr}`);
	if (nodeVer.code !== 0 || major === null || major < 20) {
		return fail("preflight", `Node.js 20 이상이 필요해요 (현재: ${nodeVer.stdout.trim() || "확인 불가"}). 업그레이드한 뒤 다시 돌려 주세요`);
	}
	markDone("preflight");

	// 2. engine: checkout PIN into <dataDir>/reelforge/engine
	const eng = engineDir(io.dataDir);
	if (!saved.done.includes("engine")) {
		if (flags.rebuild && io.exists(eng)) {
			io.remove(eng);
		}
		let atPin = false;
		if (io.exists(join(eng, ".git"))) {
			const head = await io.exec(["git", "-C", eng, "rev-parse", "HEAD"]);
			atPin = head.code === 0 && head.stdout.trim() === PIN;
		}
		if (!atPin) {
			if (!io.exists(join(eng, ".git"))) {
				if (io.exists(eng)) io.remove(eng);
				io.say(`ReelForge 엔진을 설치해요 (${PIN.slice(0, 10)})`);
				const cloned = await io.exec(["git", "clone", "--filter=blob:none", "--no-checkout", UPSTREAM_GIT, eng], { timeoutMs: 300_000 });
				if (cloned.code !== 0) {
					return fail("engine", `ReelForge 저장소 클론이 실패했어요: ${(cloned.stderr || cloned.stdout).trim().slice(-300)}`);
				}
			} else {
				const fetched = await io.exec(["git", "-C", eng, "fetch", "origin", PIN], { timeoutMs: 180_000 });
				if (fetched.code !== 0) {
					return fail("engine", `ReelForge 커밋(${PIN.slice(0, 10)})을 가져오지 못했어요: ${(fetched.stderr || fetched.stdout).trim().slice(-300)}`);
				}
			}
			const checkedOut = await io.exec(["git", "-C", eng, "checkout", "--force", PIN], { timeoutMs: 180_000 });
			if (checkedOut.code !== 0) {
				return fail("engine", `ReelForge 커밋(${PIN.slice(0, 10)}) 체크아웃이 실패했어요: ${(checkedOut.stderr || checkedOut.stdout).trim().slice(-300)}`);
			}
		}
		markDone("engine");
	}

	// 3. deps: npm ci + ./node_modules/.bin/hyperframes doctor
	if (!saved.done.includes("deps")) {
		io.say("ReelForge 엔진 의존성을 설치해요 (npm ci)");
		const ci = await io.exec(["npm", "ci"], { cwd: eng, timeoutMs: 600_000 });
		if (ci.code !== 0) {
			return fail("deps", `npm ci가 실패했어요: ${(ci.stderr || ci.stdout).trim().slice(-300)}`);
		}
		io.say("hyperframes 로컬 오프라인 렌더 환경을 점검해요 (hyperframes doctor)");
		const doctor = await io.exec([join(eng, "node_modules", ".bin", "hyperframes"), "doctor"], { cwd: eng, timeoutMs: 300_000 });
		if (doctor.code !== 0) {
			return fail("deps", `hyperframes doctor가 실패했어요: ${(doctor.stderr || doctor.stdout).trim().slice(-300)}`);
		}
		markDone("deps");
	}

	// 4. tts: <dataDir>/reelforge/.venv + edge-tts (mock fallback warning on failure)
	const venv = venvDir(io.dataDir);
	const edgeTtsBin = join(venv, "bin", "edge-tts");
	if (!saved.done.includes("tts") || flags.rebuild) {
		let ttsOk = io.exists(edgeTtsBin);
		if (!ttsOk) {
			io.say("한국어 나레이션용 edge-tts 가상환경을 준비해요");
			const mkVenv = io.exists(join(venv, "bin", "pip"))
				? { code: 0, stdout: "", stderr: "" }
				: await io.exec(["python3", "-m", "venv", venv], { timeoutMs: 180_000 });
			if (mkVenv.code === 0) {
				const install = await io.exec([join(venv, "bin", "pip"), "install", "--quiet", "edge-tts"], { timeoutMs: 300_000 });
				ttsOk = install.code === 0;
				if (!ttsOk) {
					const detail = (install.stderr || install.stdout).trim().slice(-200);
					const warn = `edge-tts 설치를 건너뛰었어요(${detail || "pip 실패"}). --profile mock으로 계속 사용할 수 있고, 나중에 \`${join(venv, "bin", "pip")} install edge-tts\`로 추가할 수 있어요.`;
					warnings.push(warn);
					io.say(warn);
				}
			} else {
				const detail = (mkVenv.stderr || mkVenv.stdout).trim().slice(-200);
				const warn = `python3 venv 생성에 실패해 edge-tts를 건너뛰었어요(${detail || "venv 실패"}). --profile mock으로 계속 사용할 수 있어요.`;
				warnings.push(warn);
				io.say(warn);
			}
		}
		saved.ttsAvailable = ttsOk;
		markDone("tts");
	}

	// 5. smoke: minimal-3scene fixture -> vf pipeline run --profile mock --until compile (or render with --full-smoke)
	if (!saved.done.includes("smoke")) {
		const fixtureSrc = join(eng, "fixtures", "golden-specs", "minimal-3scene");
		if (!io.exists(join(fixtureSrc, "scene_specs.json"))) {
			return fail("smoke", `스모크 검증용 픽스처가 없어요: ${fixtureSrc}`);
		}
		const smokeWork = join(reelforgeRoot(io.dataDir), "smoke-work");
		if (io.exists(smokeWork)) io.remove(smokeWork);
		io.copyDir(fixtureSrc, smokeWork);
		const untilStep = flags.fullSmoke ? "render" : "compile";
		io.say(`최소 3씬 픽스처로 스모크 검증을 돌려요 (--profile mock --until ${untilStep})`);
		const smoke = await io.exec(
			["node", join(eng, "bin", "vf"), "pipeline", "run", smokeWork, "--profile", "mock", "--until", untilStep],
			{ cwd: eng, timeoutMs: flags.fullSmoke ? 600_000 : 180_000 },
		);
		if (smoke.code !== 0) {
			return fail("smoke", `스모크 검증이 실패했어요: ${(smoke.stderr || smoke.stdout).trim().slice(-300)}`);
		}
		markDone("smoke");
	}

	// 6. enable: write personal switch file <dataDir>/features/reelforge/feature.md
	const shippedPath = join(io.repo, "features", "reelforge", "feature.md");
	const shipped = io.read(shippedPath);
	if (!shipped) {
		return fail("enable", "features/reelforge/feature.md가 없어요");
	}
	io.write(featureSwitchFile(io.dataDir), shipped.replace(/^enabled:\s*false$/m, "enabled: true"));
	markDone("enable");

	io.say("모션 영상 제작(ReelForge) 기능을 켰어요. 이제 `bun features/reelforge/bin/reelforge.ts`로 프로젝트를 만들고 렌더할 수 있어요.");
	return {
		code: 0,
		status: "done",
		done: [...saved.done],
		ttsAvailable: saved.ttsAvailable,
		warnings,
	};
}
