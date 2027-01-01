import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { draftAttachRoute, stageCardFiles } from "./draft-attach.ts";
import { onBroadcast } from "./events.ts";
import { loadPlugins, pluginsLoaded } from "./plugins.ts";
import { saveMailboxes } from "./mailbox.ts";
import { addDraft, getDraft, type DraftRec } from "../features/reply-drafts/lib/store.ts";
import { addStagedFile, fileDigest, stagedFiles } from "../features/reply-drafts/lib/staged.ts";
import { paths } from "../features/reply-drafts/lib/settings.ts";

const dir = mkdtempSync(join(tmpdir(), "draft-attach-test-"));
const srcDir = mkdtempSync(join(tmpdir(), "draft-attach-src-"));
const boxLib = mkdtempSync(join(tmpdir(), "draft-attach-box-"));
const savedDir = process.env.DOTZ_DIR;
process.env.DOTZ_DIR = dir;

afterAll(() => {
	if (savedDir === undefined) delete process.env.DOTZ_DIR;
	else process.env.DOTZ_DIR = savedDir;
	rmSync(dir, { recursive: true, force: true });
	rmSync(srcDir, { recursive: true, force: true });
	rmSync(boxLib, { recursive: true, force: true });
});

beforeEach(() => {
	for (const p of [paths.config(), paths.drafts(), join(dir, "draft-files"), join(dir, "custom", "mailboxes.json")]) rmSync(p, { force: true, recursive: true });
});

const makeDraft = (id: string, extra: Partial<DraftRec> = {}): DraftRec => ({
	id,
	kind: "mail",
	app: "mail",
	source: "zele",
	mailId: `m-${id}`,
	ref: `k-${id}`,
	to: "kim@example.com",
	subject: "Re: 자료",
	body: "보내드립니다.",
	status: "pending",
	created: new Date().toISOString(),
	changes: [],
	questions: [],
	item: { kind: "mail", app: "mail", from: "kim@example.com", subject: "자료", text: "자료 부탁드려요" },
	...extra,
});

describe("stageCardFiles", () => {
	test("removes stale staged files that were dropped from the manual card", async () => {
		const a = join(srcDir, "a.pdf");
		const b = join(srcDir, "b.pdf");
		writeFileSync(a, "aaa");
		writeFileSync(b, "bbb");
		const rec = makeDraft("RCARD01");
		addDraft(rec);
		addStagedFile(rec.id, a);
		addStagedFile(rec.id, b);
		expect(stagedFiles(rec.id).map(f => f.name)).toEqual(["a.pdf", "b.pdf"]);

		await stageCardFiles(getDraft(rec.id)!, [b], { retry: false });
		expect(stagedFiles(rec.id).map(f => f.name)).toEqual(["b.pdf"]);

		await stageCardFiles(getDraft(rec.id)!, [], { retry: false });
		expect(stagedFiles(rec.id)).toEqual([]);
	});
});

describe("draftAttachRoute respects boxFolders(box)", () => {
	const call = async (method: string, ref: string, tail: string, body?: object, query = "") => {
		const url = new URL(`http://x/api/drafts/${ref}/${tail}${query}`);
		const res = await draftAttachRoute(new Request(url, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }), url, ref, tail);
		return { status: res.status, body: (await res.json()) as any };
	};

	test("lists and stages files from the draft's mailbox folder even when the app has no attachFolder", async () => {
		mkdirSync(boxLib, { recursive: true });
		writeFileSync(join(boxLib, "박스전용.pdf"), "box-file-bytes");
		saveMailboxes(dir, {
			accounts: {
				mail: {
					boxes: [{ id: "vip", name: "VIP", base: false, alone: false, mode: "", how: "", greets: [], folders: [boxLib], bans: [], rules: [], match: { senders: [], subjects: [], keywords: [] }, judge: { on: false, text: "" } }],
				},
			},
		});
		const rec = makeDraft("RBOX001", { box: "vip", instance: "mail" });
		addDraft(rec);
		expect((await call("GET", rec.id, "files")).body.library).toBe(true);
		const listed = await call("GET", rec.id, "library");
		expect(listed.status).toBe(200);
		expect(listed.body.items.map((i: { rel: string }) => i.rel)).toEqual(["박스전용.pdf"]);
		const picked = await call("POST", rec.id, "files", { library: "박스전용.pdf" });
		expect(picked.status).toBe(200);
		expect(stagedFiles(rec.id).map(f => f.name)).toEqual(["박스전용.pdf"]);
	});
});

describe("fileDigest bounded cache", () => {
	test("hashes distinct files accurately past the cache cap and reflects updated content", () => {
		const tmp = mkdtempSync(join(tmpdir(), "digest-cap-"));
		try {
			const seen = new Set<string>();
			for (let i = 0; i < 550; i++) {
				const p = join(tmp, `f${i}.txt`);
				writeFileSync(p, `payload-${i}`);
				seen.add(fileDigest(p));
			}
			expect(seen.size).toBe(550);
			const p0 = join(tmp, "f0.txt");
			const before = fileDigest(p0);
			writeFileSync(p0, "payload-0-updated");
			expect(fileDigest(p0)).not.toBe(before);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("plugin load before canAttach and SSE reply broadcast on file edit", () => {
	test("draftAttachRoute loads plugins before checking canAttach and emits reply SSE on POST", async () => {
		const plugDir = join(dir, "custom", "plugins");
		mkdirSync(plugDir, { recursive: true });
		writeFileSync(join(plugDir, "custom-files.ts"), `export default { name: "custom-files", repliesWithFiles: (s: string) => s === "custommail" };\n`);
		writeFileSync(join(srcDir, "guide.pdf"), "guide-bytes");
		mkdirSync(join(dir, "custom", "reply-drafts"), { recursive: true });
		writeFileSync(join(dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true, attachFolders: { mail: srcDir } }));
		const events: Record<string, unknown>[] = [];
		onBroadcast(e => events.push(e));
		const rec = makeDraft("RPLUG01", { source: "custommail" });
		addDraft(rec);
		try {
			const res = await draftAttachRoute(new Request(`http://x/api/drafts/${rec.id}/files`), new URL(`http://x/api/drafts/${rec.id}/files`), rec.id, "files");
			const view = (await res.json()) as { canAttach: boolean };
			expect(pluginsLoaded()).toBe(true);
			expect(view.canAttach).toBe(true);

			const post = await draftAttachRoute(
				new Request(`http://x/api/drafts/${rec.id}/files`, { method: "POST", body: JSON.stringify({ library: "guide.pdf" }) }),
				new URL(`http://x/api/drafts/${rec.id}/files`),
				rec.id,
				"files",
			);
			expect(post.status).toBe(200);
			expect(events.some(e => e.kind === "reply" && e.ref === rec.id)).toBe(true);
		} finally {
			rmSync(plugDir, { recursive: true, force: true });
			await loadPlugins(dir);
		}
	});

	test("draftAttachRoute clears stale fileChangeMissed, fileChangeWhy, libraryMiss, and no-file questions when staged files change", async () => {
		const a = join(srcDir, "one.pdf");
		const b = join(srcDir, "two.pdf");
		writeFileSync(a, "one");
		writeFileSync(b, "two");
		mkdirSync(join(dir, "custom", "reply-drafts"), { recursive: true });
		writeFileSync(join(dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true, attachFolders: { mail: srcDir } }));
		const rec = makeDraft("RCLEAR1", {
			fileChangeMissed: ["one.pdf", "two.pdf"],
			fileChangeWhy: "undecided",
			libraryMiss: true,
			questions: ["첨부 폴더를 볼 수 없어 파일을 붙이지 못했습니다", "확인 부탁드려요"],
		});
		addDraft(rec);
		addStagedFile(rec.id, a);
		addStagedFile(rec.id, b);

		const remRes = await draftAttachRoute(
			new Request(`http://x/api/drafts/${rec.id}/files`, { method: "POST", body: JSON.stringify({ remove: 0, name: "one.pdf" }) }),
			new URL(`http://x/api/drafts/${rec.id}/files`),
			rec.id,
			"files",
		);
		expect(remRes.status).toBe(200);
		const afterRem = getDraft(rec.id)!;
		expect(afterRem.fileChangeMissed).toBeUndefined();
		expect(afterRem.fileChangeWhy).toBeUndefined();

		const addRes = await draftAttachRoute(
			new Request(`http://x/api/drafts/${rec.id}/files`, { method: "POST", body: JSON.stringify({ library: "one.pdf" }) }),
			new URL(`http://x/api/drafts/${rec.id}/files`),
			rec.id,
			"files",
		);
		expect(addRes.status).toBe(200);
		const afterAdd = getDraft(rec.id)!;
		expect(afterAdd.libraryMiss).toBeUndefined();
		expect(afterAdd.questions).toEqual(["확인 부탁드려요"]);
	});

	test("draftAttachRoute exposes originalHasInline and mail original hasInlineImages when item.text carries an inline image cue", async () => {
		const rec = makeDraft("RINLINE1", {
			item: { kind: "mail", from: "sender@example.com", to: ["me@example.com"], subject: "Re: 자료 요청", text: "[image: sample\\_photo.jpeg]\n이 버전이요!" },
		});
		addDraft(rec);
		const filesRes = await draftAttachRoute(
			new Request(`http://x/api/drafts/${rec.id}/files`),
			new URL(`http://x/api/drafts/${rec.id}/files`),
			rec.id,
			"files",
		);
		expect(filesRes.status).toBe(200);
		expect(((await filesRes.json()) as { originalHasInline?: boolean }).originalHasInline).toBe(true);

		const origRes = await draftAttachRoute(
			new Request(`http://x/api/drafts/${rec.id}/original`),
			new URL(`http://x/api/drafts/${rec.id}/original`),
			rec.id,
			"original",
		);
		expect(origRes.status).toBe(200);
		expect(((await origRes.json()) as { hasInlineImages?: boolean }).hasInlineImages).toBe(true);
	});
});
