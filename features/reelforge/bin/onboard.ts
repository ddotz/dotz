#!/usr/bin/env bun
// Turns ReelForge (features/reelforge/) on by installing the pinned upstream engine under <dataDir>/reelforge/
// without vendoring heavy dependencies into the dotz repo.
// Usage: bun <dotz>/features/reelforge/bin/onboard.ts [--status] [--rebuild] [--full-smoke] [--json] [--help]
// Exit 0 done, 3 owner step needed, 1 failed. Re-run to resume from the last unfinished step.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { readOnboardStatus, runOnboard, type OnboardIo } from "../lib/onboard-core.ts";
import { buildExtraPath, createLiveExec, resolveDataDir, resolveRepoRoot, writeFileAtomic } from "../lib/paths.ts";

const USAGE = [
	"usage: bun features/reelforge/bin/onboard.ts [옵션]",
	"  --status       설치·활성화 상태와 완료된 단계 확인",
	"  --rebuild      엔진·의존성·스모크 단계를 처음부터 다시 설치",
	"  --full-smoke   스모크 검증을 compile 대신 render 단계까지 실행",
	"  --json         결과를 JSON으로 출력",
	"  --help         도움말 출력",
	"종료 코드: 0 완료, 3 오너 단계 필요, 1 실패",
];

function liveIo(silent: boolean): OnboardIo {
	const extraPath = buildExtraPath();
	return {
		dataDir: resolveDataDir(),
		repo: resolveRepoRoot(import.meta.dir),
		exec: createLiveExec(extraPath),
		which: bin => !!Bun.which(bin, { PATH: extraPath }),
		exists: p => existsSync(p),
		read: file => (existsSync(file) ? readFileSync(file, "utf8") : undefined),
		write: writeFileAtomic,
		remove: p => rmSync(p, { recursive: true, force: true }),
		copyDir: (src, dst) => {
			mkdirSync(dirname(dst), { recursive: true });
			cpSync(src, dst, { recursive: true });
		},
		say: line => {
			if (!silent) console.log(line);
		},
	};
}

if (import.meta.main) {
	const argv = process.argv.slice(2);
	if (argv.includes("--help") || argv.includes("-h")) {
		console.log(USAGE.join("\n"));
		process.exit(0);
	}
	const asJson = argv.includes("--json");
	const io = liveIo(asJson);
	if (argv.includes("--status")) {
		const st = readOnboardStatus(io);
		if (asJson) {
			console.log(JSON.stringify(st, null, 2));
		} else if (!st.saved) {
			console.log("모션 영상 제작(ReelForge)을 켠 적이 없어요");
		} else {
			console.log(`설치됨: ${st.installed ? "예" : "아니오"} · 활성화: ${st.enabled ? "예" : "아니오"} · PIN: ${st.pin.slice(0, 10)}`);
			console.log(`끝난 단계: ${st.saved.done.join(", ") || "없음"}`);
			if (st.saved.ttsAvailable === false) console.log("TTS: edge-tts 미설치 (--profile mock 폴백 사용 중)");
		}
		process.exit(0);
	}
	const res = await runOnboard(io, {
		rebuild: argv.includes("--rebuild"),
		fullSmoke: argv.includes("--full-smoke"),
		json: asJson,
	});
	if (asJson) {
		console.log(JSON.stringify(res, null, 2));
	} else {
		console.log(`REELFORGE_ONBOARD ${res.status}${res.step ? ` ${res.step}` : ""}`);
	}
	process.exit(res.code);
}
