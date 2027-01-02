import { expect, test } from "bun:test";
import { catalogSnapshot } from "../lib/catalog.ts";
import { recommendDirection } from "../lib/recommend.ts";

test("카탈로그는 5종 형식·6종 캐릭터 표현·9종 스택·4종 플랫폼·10종 Flow 스타일을 제공해요", () => {
	const snap = catalogSnapshot();
	expect(snap.formats.length).toBe(5);
	expect(snap.characterModes.length).toBe(6);
	expect(snap.stacks.length).toBe(9);
	expect(snap.platforms.length).toBe(4);
	expect(snap.flowStyles.length).toBe(10);
});

test("음악/스토리 MV 요청은 캐릭터 스토리·뮤비형과 하이브리드/AI 조합을 상위 추천해요", () => {
	const res = recommendDirection({
		topic: "어린이 동요 캐릭터 뮤비",
		platform: "youtube",
		durationSec: 90,
		needsCharacter: true,
		musicSync: true,
	});
	expect(res.candidates.length).toBe(3);
	expect(res.candidates[0]!.format).toBe("character-story-mv");
	expect(res.candidates[0]!.characterMode).toBe("hybrid-ai-code");
	expect(res.candidates[0]!.stack).toBe("hybrid-flow-remotion");
	expect(res.candidates[1]!.stack).toBe("flow-studio");
	expect(res.decisionCardMarkdown).toContain("결정:");
	expect(res.decisionCardMarkdown).toContain(" · ");
	expect(res.decisionCardMarkdown).toContain("**1)");
	expect(res.decisionCardMarkdown).toContain("(추천)");
	expect(res.decisionCardMarkdown).toContain("**2)");
	expect(res.decisionCardMarkdown).toContain("16:9");
	expect(res.candidates[0]!.lookbookPrompt).toContain("1920x1080");
	expect(res.candidates[0]!.lookbookPrompt).toContain("Zero garbled text");
});

test("강의·해설 호스트 설명 요청은 host-explainer와 마스코트/SVG 리깅을 추천해요", () => {
	const res = recommendDirection({
		topic: "외국어 핵심 표현과 문법 구조 설명 강의",
		platform: "youtube",
		durationSec: 180,
		needsCharacter: true,
		textHeavy: true,
	});
	expect(res.candidates[0]!.format).toBe("host-explainer");
	expect(res.candidates[0]!.characterMode).toBe("mascot-overlay");
	expect(res.candidates[0]!.stack).toBe("hybrid-flow-remotion");
	const pairs = new Set(res.candidates.map(c => `${c.format}:${c.stack}`));
	expect(pairs.size).toBe(res.candidates.length);
});

test("지식 쇼츠 타이포 요청은 kinetic-infographic + none + reelforge를 1순위로 추천하고 9:16 세이프존을 반영해요", () => {
	const res = recommendDirection({
		topic: "60초 경제 지식 요약 쇼츠 타이포그래픽",
		platform: "shorts",
		durationSec: 60,
		needsCharacter: false,
		textHeavy: true,
	});
	expect(res.candidates[0]!.format).toBe("kinetic-infographic");
	expect(res.candidates[0]!.characterMode).toBe("none");
	expect(res.candidates[0]!.stack).toBe("reelforge");
	expect(res.candidates[0]!.aspect).toBe("9:16");
	expect(res.platform.safeZoneKo).toContain("우측 15%");
	expect(res.decisionCardMarkdown).toContain("9:16");
	expect(res.candidates[0]!.lookbookPrompt).toContain("1080x1920");
});

test("실사 오버레이 요청은 live-motion-overlay를 1순위로 추천해요", () => {
	const res = recommendDirection({
		topic: "카페 브이로그 실사 촬영 컷에 자막과 콜아웃 오버레이",
		platform: "reels",
		durationSec: 45,
		liveFootage: true,
		textHeavy: true,
	});
	expect(res.candidates[0]!.format).toBe("live-motion-overlay");
	expect(res.candidates[0]!.stack).toBe("hybrid-flow-remotion");
	expect(res.candidates[0]!.aspect).toBe("9:16");
});

test("3D 마스코트 요청은 3d-cg와 Blender/Three.js 및 pixar_3d 후보를 다양하게 추천해요", () => {
	const res = recommendDirection({
		topic: "귀여운 3D 마스코트 브랜드 단편 애니메이션",
		platform: "youtube",
		durationSec: 60,
		needsCharacter: true,
		wants3d: true,
	});
	expect(res.candidates[0]!.characterMode).toBe("3d-cg");
	expect(res.candidates[0]!.stack).toBe("code-blender");
	expect(res.candidates.some(c => c.stack === "code-threejs")).toBe(true);
	expect(res.candidates.some(c => c.flowStyle === "pixar_3d")).toBe(true);
});

test("수식·알고리즘 칠판 강의 요청은 Python(Manim)을 1순위로 추천해요", () => {
	const res = recommendDirection({
		topic: "푸리에 변환 수식과 알고리즘 원리 칠판 강의",
		platform: "youtube",
		durationSec: 120,
		needsCharacter: false,
		textHeavy: true,
	});
	expect(res.candidates[0]!.format).toBe("kinetic-infographic");
	expect(res.candidates[0]!.characterMode).toBe("none");
	expect(res.candidates[0]!.stack).toBe("code-python");
	expect(res.candidates.some(c => c.stack === "code-motion-canvas")).toBe(true);
});
