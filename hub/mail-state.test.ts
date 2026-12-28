// Mail direction and reply state (hub/mail-state.ts): addresses and aliases, folders and labels, every reply transition, the old flags, and the one-time migration.
import { describe, expect, test } from "bun:test";
import { addressKey, directionOf, evictSurplus, isOwnAddress, mailLabel, migrateMails, nextReply, noteOwnSender, ownAddressesFor, replyExpected, replyOf, resetOwnAddresses, selfSent, setOwnAddresses, type MailReply, type MailReplyEvent, type StoredMail } from "./mail-state.ts";
import { mailUnreplied } from "./unreplied.ts";

const own = new Set(["owner@example.com", "owner@gmail.com"]);
const NOW = Date.parse("2026-10-25T00:00:00Z");

describe("addresses", () => {
	test("a display name, case, a plus-tag and the dots of a Gmail address do not matter", () => {
		expect(addressKey("Owner Kim <Owner@Example.com>")).toBe("owner@example.com");
		expect(addressKey("owner+shop@example.com")).toBe("owner@example.com");
		expect(addressKey("o.w.n.e.r+news@googlemail.com")).toBe("owner@gmail.com");
		expect(addressKey("owner.kim@example.com")).toBe("owner.kim@example.com");
		expect(addressKey("(제목 없음)")).toBe("");
		expect(addressKey('"owner@example.com" <Kim@Example.com>')).toBe("kim@example.com");
	});
	test("an alias is the owner's, a lookalike is not", () => {
		expect(isOwnAddress("나 <owner+alias@example.com>", own)).toBe(true);
		expect(isOwnAddress("Owner <o.wner@gmail.com>", own)).toBe(true);
		expect(isOwnAddress("Kim <kim@example.com>", own)).toBe(false);
		expect(isOwnAddress("owner@example.org", own)).toBe(false);
		expect(isOwnAddress("", own)).toBe(false);
	});
});

describe("selfSent", () => {
	test("the sender alone decides once an address is known, display name and case aside", () => {
		expect(selfSent({ from: '"나" <OWNER@example.com>', to: "kim@example.com" }, own)).toBe(true);
		expect(selfSent({ from: "Kim <kim@example.com>", to: "owner@example.com" }, own)).toBe(false);
		expect(selfSent({ from: '"owner@example.com" <kim@example.com>', to: "kim@example.com" }, own)).toBe(false);
		expect(selfSent({ account: "owner@corp.example", from: "Owner+x@corp.example", to: "kim@example.com" }, new Set())).toBe(true);
	});
	test("with nothing known only a mail to its sender alone is his; a known set leaves out a stranger writing to himself", () => {
		const none = new Set<string>();
		expect(selfSent({ from: "a@x.example", to: "나 <A@x.example>" }, none)).toBe(true);
		expect(selfSent({ from: "a@x.example", to: "a@x.example", cc: "b@x.example" }, none)).toBe(false);
		expect(selfSent({ from: "news@x.example", to: "news@x.example" }, own)).toBe(false);
	});
	test("a source's address set is built once and rebuilt only when an address is learned", () => {
		resetOwnAddresses();
		setOwnAddresses("config", ["alias@example.com"]);
		noteOwnSender("acme", "나 <me@corp.example>");
		const first = ownAddressesFor("acme");
		expect([...first].sort()).toEqual(["alias@example.com", "me@corp.example"]);
		noteOwnSender("acme", "ME@corp.example");
		expect(ownAddressesFor("acme")).toBe(first);
		expect(ownAddressesFor("zele").has("me@corp.example")).toBe(false);
		noteOwnSender("acme", "second@corp.example");
		expect(ownAddressesFor("acme").has("second@corp.example")).toBe(true);
		resetOwnAddresses();
	});
});

describe("directionOf", () => {
	test("the owner's own address, an alias, a sent folder or a SENT label make a mail outgoing", () => {
		expect(directionOf({ from: "Owner <owner@example.com>" }, own)).toBe("out");
		expect(directionOf({ from: "owner+invoice@example.com" }, own)).toBe("out");
		expect(directionOf({ from: "Kim <kim@example.com>", folder: "보낸편지함" }, own)).toBe("out");
		expect(directionOf({ from: "Kim <kim@example.com>", folder: "Sent Items" }, own)).toBe("out");
		expect(directionOf({ from: "Kim <kim@example.com>", labels: ["INBOX", "SENT"] }, own)).toBe("out");
	});
	test("everything else is incoming, and the poster's own word wins", () => {
		expect(directionOf({ from: "Kim <kim@example.com>", folder: "INBOX", labels: ["UNREAD"] }, own)).toBe("in");
		expect(directionOf({ from: "Kim <kim@example.com>", direction: "out" }, own)).toBe("out");
		expect(directionOf({ from: "Owner <owner@example.com>", direction: "in" }, own)).toBe("in");
	});
});

describe("reply transitions", () => {
	const table: [MailReply | undefined, MailReplyEvent, MailReply | undefined][] = [
		[undefined, "need", "needs"],
		[undefined, "draft", "draft"],
		[undefined, "sent", "replied"],
		[undefined, "skip", "skipped"],
		[undefined, "fyi", "fyi"],
		[undefined, "reopen", "needs"],
		["needs", "reopen", "needs"],
		["draft", "reopen", "draft"],
		["needs", "draft", "draft"],
		["needs", "need", "needs"],
		["needs", "sent", "replied"],
		["needs", "skip", "skipped"],
		["needs", "fyi", "fyi"],
		["draft", "need", "draft"],
		["draft", "draft", "draft"],
		["draft", "sent", "replied"],
		["draft", "skip", "skipped"],
		["replied", "need", "replied"],
		["replied", "draft", "replied"],
		["replied", "skip", "replied"],
		["replied", "fyi", "replied"],
		["replied", "reopen", "needs"],
		["skipped", "need", "skipped"],
		["skipped", "draft", "skipped"],
		["skipped", "reopen", "needs"],
		["skipped", "sent", "replied"],
		["fyi", "reopen", "needs"],
		["fyi", "skip", "skipped"],
		["fyi", "sent", "replied"],
	];
	for (const [from, ev, to] of table) test(`${from ?? "(none)"} + ${ev} -> ${to ?? "(none)"}`, () => expect(nextReply(from, ev)).toBe(to));
});

describe("labels", () => {
	test("the tag is an incoming mail's reply state only: never read or unread, none for outgoing, and both marks read 답장 안 함", () => {
		expect(mailLabel("out")).toBe("");
		expect(mailLabel("out", "needs")).toBe("");
		expect(mailLabel("in")).toBe("");
		expect(mailLabel("in", "needs")).toBe("답장 필요");
		expect(mailLabel("in", "draft")).toBe("초안 있음");
		expect(mailLabel("in", "replied")).toBe("답장함");
		expect(mailLabel("in", "skipped")).toBe("답장 안 함");
		expect(mailLabel("in", "fyi")).toBe("답장 안 함");
	});
});

describe("older records", () => {
	test("the flags and the suggested draft still read as a reply state", () => {
		expect(replyOf({ needsReply: true })).toBe("needs");
		expect(replyOf({ suggest: {} })).toBe("draft");
		expect(replyOf({ suggest: { state: "waiting" } })).toBe("needs");
		expect(replyOf({ suggest: { state: "sent" }, needsReply: true })).toBe("replied");
		expect(replyOf({ noReply: true, needsReply: true })).toBe("skipped");
		expect(replyOf({ reply: "fyi", noReply: true })).toBe("fyi");
		expect(replyOf({})).toBeUndefined();
	});
	test("미답장 is an incoming mail in 답장 필요 or 초안 있음, fresh, with no sent draft", () => {
		const base = { key: "zele-1", at: "2026-10-24T00:00:00Z" };
		expect(mailUnreplied({ ...base, reply: "needs" }, new Set(), NOW)).toBe(true);
		expect(mailUnreplied({ ...base, reply: "draft" }, new Set(), NOW)).toBe(true);
		for (const reply of ["replied", "skipped", "fyi"] as const) expect(mailUnreplied({ ...base, reply }, new Set(), NOW)).toBe(false);
		expect(mailUnreplied({ ...base, reply: "needs", dir: "out" }, new Set(), NOW)).toBe(false);
		expect(mailUnreplied({ ...base, reply: "needs" }, new Set(["zele-1"]), NOW)).toBe(false);
		expect(mailUnreplied({ ...base, at: "2026-08-01T00:00:00Z", reply: "needs" }, new Set(), NOW)).toBe(false);
		expect(mailUnreplied({ ...base, needsReply: true }, new Set(), NOW)).toBe(true);
	});
});

describe("migration", () => {
	const stored = (): StoredMail[] => [
		{ key: "zele-in1", subject: "견적 문의", from: "Kim <kim@example.com>", to: "owner@example.com", at: "2026-10-24T01:00:00Z", needsReply: true },
		{ key: "zele-sent1", subject: "Re: 견적 문의", from: "Owner <owner@example.com>", to: "Kim <kim@example.com>", at: "2026-10-24T02:00:00Z", needsReply: true },
		{ key: "zele-in2", subject: "일정 확인", from: "Lee <lee@example.com>", at: "2026-10-24T03:00:00Z", noReply: true },
		{ key: "zele-in3", subject: "자료 요청", from: "Park <park@example.com>", at: "2026-10-24T04:00:00Z", suggest: { state: "draft" } },
		{ key: "zele-in4", subject: "계약서 확인", from: "Choi <choi@example.com>", at: "2026-10-24T05:00:00Z", suggest: { state: "draft" } },
		{ key: "zele-in5", subject: "안내", from: "Han <han@example.com>", at: "2026-10-24T06:00:00Z" },
		{ key: "zele-sent2", subject: "혼자 보낸 메모", from: "owner+memo@example.com", at: "2026-10-24T07:00:00Z" },
	];

	test("his own mails become outgoing without unread state; flags become one reply state; a thread with his reply becomes 답장함", () => {
		const rows = stored();
		const changed = migrateMails(rows, { own, sentRefs: new Set(["zele-in4"]) });
		const by = Object.fromEntries(rows.map(r => [r.key, r]));
		expect(changed).toBeGreaterThan(0);
		expect(by["zele-sent1"]).toMatchObject({ dir: "out" });
		expect(by["zele-sent1"]!.reply).toBeUndefined();
		expect("needsReply" in by["zele-sent1"]!).toBe(false);
		expect(by["zele-sent2"]).toMatchObject({ dir: "out" });
		expect(by["zele-in1"]).toMatchObject({ reply: "replied", sentAt: "2026-10-24T02:00:00Z" });
		expect("needsReply" in by["zele-in1"]!).toBe(false);
		expect(by["zele-in2"]!.reply).toBe("skipped");
		expect("noReply" in by["zele-in2"]!).toBe(false);
		expect(by["zele-in3"]!.reply).toBe("draft");
		expect(by["zele-in4"]!.reply).toBe("replied");
		expect(by["zele-in5"]!.reply).toBeUndefined();
		expect(by["zele-in5"]!.dir).toBeUndefined();
	});
	test("a reply before the mail, to someone else or under another subject does not count", () => {
		const rows: StoredMail[] = [
			{ key: "a", subject: "견적", from: "Kim <kim@example.com>", at: "2026-10-24T05:00:00Z", needsReply: true },
			{ key: "early", subject: "Re: 견적", from: "owner@example.com", to: "kim@example.com", at: "2026-10-24T01:00:00Z" },
			{ key: "other", subject: "Re: 견적", from: "owner@example.com", to: "lee@example.com", at: "2026-10-24T06:00:00Z" },
			{ key: "topic", subject: "다른 주제", from: "owner@example.com", to: "kim@example.com", at: "2026-10-24T06:00:00Z" },
		];
		migrateMails(rows, { own });
		expect(rows[0]!.reply).toBe("needs");
	});
	test("running it again changes nothing", () => {
		const rows = stored();
		migrateMails(rows, { own, sentRefs: new Set(["zele-in4"]) });
		const once = JSON.stringify(rows);
		expect(migrateMails(rows, { own, sentRefs: new Set(["zele-in4"]) })).toBe(0);
		expect(JSON.stringify(rows)).toBe(once);
	});
});

describe("does an incoming mail expect a reply", () => {
	const m = (subject: string, text = "", more: Partial<{ from: string; to: string; cc: string }> = {}) => replyExpected({ from: "Kim <kim@example.com>", subject, text, ...more }, own);
	test("a 할 일 asking to check/confirm a draft or send owes a reply", () => {
		expect(m("자료 요청", "할 일: 초안 확인 후 발송 컨펌")).toBe(true);
		expect(m("자료 요청", "할 일: 초안과 첨부 파일을 확인하고 컨펌해 주세요.")).toBe(true);
		expect(m("자료 요청", "할 일: 곡이 맞는지 확인하고 초안을 컨펌해 주세요.")).toBe(true);
		expect(m("자료 요청", "할 일: 없음")).toBe(false);
	});
	test("the summary's 할 일 decides: a thing to send back owes a reply; 없음 or only reading owes none", () => {
		expect(m("견적 요청 드립니다", "**요약** • 내년 자문 견적 요청 **할 일** • 견적서 작성·회신 — 10/27까지")).toBe(true);
		expect(m("회의 개최 안내", "**요약** • 10.29 회의 **할 일** • 참석자 명단·식사 여부 회신 — 10.27")).toBe(true);
		expect(m("RE: 현황 조사", "**요약** • 조사에 대한 회신 **할 일** • 없음")).toBe(false);
		expect(m("수정본 송부", "**요약** • 진술서 수정본 **할 일** • 수정본 내용 검토·확인 (기한 없음)")).toBe(false);
	});
	test("a 할 일 that makes something for the sender owes a reply: 작성, 견적, 해설, 자료 (anonymized real mails)", () => {
		expect(m("(기관) (내일 퇴근 전까지) 기능개편 관련 자료작성 요청", "**요약** • 상급 기관 요청, 대상 기관 개요 작성 **할 일** • 1팀: 5년 예산 세부내역 작성\n• 2팀: 자회사 개요·예산 작성\n• 회신 기한: 화 17시")).toBe(true);
		expect(m("[회사] 내년 자문 용역 견적 요청 드립니다.", "**요약** • 자문 용역 견적 요청 **할 일** • 견적서 작성·회신 — 화 오전까지")).toBe(true);
		expect(m("연결 스크립트 파일 송부", "**요약** • 스크립트 파일 전달 **할 일** • 배치별 사용 자료·계산식 해설 (기한 미정)")).toBe(true);
		expect(m("월말 보고 준비", "**요약** • 다음 주 보고 **할 일** • 보고용 자료 준비 — 금요일까지")).toBe(true);
		expect(m("(협회) 특별출연금 계정과목 현황 조사", "**요약** • 계정과목 현황 조사 **할 일** • 현 시점 기준 전환 계획 유무 회신 (기한 미명시)")).toBe(true);
		expect(m("수정본 송부", "**요약** • 진술서 수정본 **할 일** • 첨부 자료 확인")).toBe(false);
	});
	test("without a 할 일 line: a request or a question does, a plain notice does not", () => {
		expect(m("상품 문의 드립니다", "변동 사유를 알려 주시기 바랍니다")).toBe(true);
		expect(m("Quick question", "Could you send the file by Friday?")).toBe(true);
		expect(m("자료 공유드립니다", "첨부 참고 바랍니다")).toBe(false);
	});
	test("machines, mailing lists, ads and a copy where the owner is only in CC never do", () => {
		expect(m("[AntiSpam] 스팸 리포트 (10/27자)", "회신 바랍니다", { from: "Administrator" })).toBe(false);
		expect(m("일일 리포트 안내", "의견 주세요")).toBe(false);
		expect(m("SAP 리더들의 전략", "문의 주세요. 수신거부는 여기를 누르세요")).toBe(false);
		expect(m("검토 요청", "검토 부탁드립니다", { to: "Lee <lee@example.com>", cc: "Owner <owner@example.com>" })).toBe(false);
		expect(m("검토 요청", "검토 부탁드립니다", { to: "Owner <owner@example.com>" })).toBe(true);
	});
	test("only a mail with his address in To needs a reply: CC only, a group / list mail or a notice does not", () => {
		const ask = (to: string, cc = "", subject = "검토 요청") => m(subject, "검토 부탁드립니다", { to, ...(cc ? { cc } : {}) });
		expect(ask("Owner <owner@example.com>, Lee <lee@example.com>")).toBe(true);
		expect(ask("Lee <lee@example.com>", "Owner <owner@example.com>")).toBe(false);
		expect(ask("Team <team@example.com>")).toBe(false);
		expect(ask("Team <team@example.com>", "Lee <lee@example.com>")).toBe(false);
		expect(ask("Owner <owner@example.com>", "", "[공지] 일정 변경")).toBe(false);
		expect(ask("Owner <owner@example.com>", "", "Notice: maintenance window")).toBe(false);
	});
	test("the stored mails get it once, only within 30 days, and a second pass changes nothing", () => {
		const base = { from: "Kim <kim@example.com>", subject: "견적 요청", summary: "**할 일** • 견적서 회신" };
		const recs: StoredMail[] = [{ ...base, key: "a", at: "2026-10-24T00:00:00Z" }, { ...base, key: "old", at: "2026-08-01T00:00:00Z" }, { ...base, key: "fyi", at: "2026-10-24T00:00:00Z", reply: "fyi" }];
		expect(migrateMails(recs, { own, now: NOW })).toBe(1);
		expect(recs.map(r => r.reply)).toEqual(["needs", undefined, "fyi"]);
		expect(migrateMails(recs, { own, now: NOW })).toBe(0);
	});
});

describe("evictSurplus: the keep limit", () => {
	type R = { key: string; reply?: MailReply; suggest?: { state?: string } };
	const list: R[] = [
		{ key: "draft", reply: "draft" },
		{ key: "pending", suggest: {} },
		{ key: "sent", suggest: { state: "sent" } },
		{ key: "needs1", reply: "needs" },
		{ key: "needs2", reply: "needs" },
		{ key: "plain" },
		{ key: "new1" },
		{ key: "new2" },
	];
	const keys = (l: R[]) => l.map(r => r.key);
	test("pending drafts always stay, even past the needs bound", () => {
		expect(keys(evictSurplus(list, 1, 1))).toEqual(["draft", "pending"]);
	});
	test("mails that only await a reply stay while the total is within the bound, and go oldest first beyond it", () => {
		expect(keys(evictSurplus(list, 5, 8))).toEqual(["draft", "pending", "needs1", "needs2", "new2"]);
		expect(keys(evictSurplus(list, 5, 5))).toEqual(["draft", "pending", "plain", "new1", "new2"]);
	});
	test("a list within the keep limit is returned as it is, and each dropped key is reported", () => {
		expect(evictSurplus(list, 8, 8)).toBe(list);
		const dropped: string[] = [];
		evictSurplus(list, 6, 8, k => dropped.push(k));
		expect(dropped).toEqual(["sent", "plain"]);
	});
	test("a mail whose automatic offer failed (suggest waiting, no draft) only awaits a reply: it goes beyond the needs bound", () => {
		const failed: R[] = [{ key: "failed", reply: "needs", suggest: { state: "waiting" } }, { key: "new1" }];
		expect(keys(evictSurplus(failed, 1, 1))).toEqual(["new1"]);
	});
});

describe("classification and migration edge cases", () => {
	const m = (subject: string, text = "", more: Partial<{ from: string; to: string; cc: string }> = {}) => replyExpected({ from: "Kim <kim@example.com>", to: "Owner <owner@example.com>", subject, text, ...more }, own);

	test("tail unsubscribe/수신거부 past 4KB still excludes newsletters from 답장 필요", () => {
		const longBody = `안녕하세요, 확인 부탁드립니다.\n${"본문 내용입니다. ".repeat(500)}\n더 이상 받지 않으려면 수신거부 링크를 눌러주세요.`;
		expect(longBody.length).toBeGreaterThan(5000);
		expect(m("이번 주 소식", longBody)).toBe(false);
		const enBody = `Could you check this?\n${"Newsletter update content. ".repeat(300)}\nClick here to unsubscribe.`;
		expect(enBody.length).toBeGreaterThan(5000);
		expect(m("Weekly roundup", enBody)).toBe(false);
	});

	test("URLs with query params, pleased, and Pull Request do not false-trigger 답장 필요", () => {
		expect(m("배포 완료", "로그는 https://example.com/logs?id=42&request=1 에서 확인하세요.")).toBe(false);
		expect(m("Update", "I am pleased to share the final build.")).toBe(false);
		expect(m("Pull Request #42 merged", "Pull Request #42 was merged into main.")).toBe(false);
		expect(m("Review", "Please take a look at the deck.")).toBe(true);
		expect(m("Quote", "We have a request for next month.")).toBe(true);
	});

	test("TODO regex only anchors to summary section headers so prose 할 일이 많아 does not suppress real questions", () => {
		expect(m("일정 문의", "요즘 할 일이 많아 바쁩니다. 내일 미팅 가능하실까요?")).toBe(true);
		expect(m("일정 문의", "할 일이 많아서 늦었습니다. 견적 확인 부탁드립니다.")).toBe(true);
		expect(m("일정 안내", "요약: 공유\n- 할 일: 없음")).toBe(false);
		expect(m("일정 안내", "요약: 공유\n할 일: 참석 여부 회신")).toBe(true);
	});

	test("BULK_SUBJECT only suppresses tagged 공지/공고/announcement/notice prefixes, not 1:1 reviews", () => {
		expect(m("공지사항 문구 검토 부탁드립니다", "초안 확인 부탁드립니다.")).toBe(true);
		expect(m("채용 공고 초안 확인 요청", "문구 의견 주세요.")).toBe(true);
		expect(m("Can you review our announcement draft?", "Let me know your thoughts.")).toBe(true);
		expect(m("[공지] 점검 안내", "확인 부탁드립니다.")).toBe(false);
		expect(m("공지: 점검 안내", "확인 부탁드립니다.")).toBe(false);
		expect(m("[Announcement] Office closed", "Please note.")).toBe(false);
	});

	test("할 일 없음 prefix, 홍보 bulk tags, and contact-info 문의 notices do not trigger 답장 필요", () => {
		expect(m("[타기관 홍보] 2027 국제 심포지엄 안내", "할 일 없음: 회원 전체에게 보낸 타기관 홍보 메일이야. 사전등록은 5월 1일까지이고 문의는 info@example.com / 02-000-0000야.")).toBe(false);
		expect(m("2027 국제 심포지엄 안내", "할 일 없음: 회원 전체에게 보낸 타기관 홍보 메일이야. 사전등록은 5월 1일까지이고 문의는 info@example.com / 02-000-0000야.")).toBe(false);
		expect(m("2027 행사 안내", "할 일 없음: 행사 일정을 알리는 안내 메일입니다. 참가 신청을 부탁드립니다.")).toBe(false);
		expect(m("일정 안내", "요약: 행사 안내\n할 일 없음")).toBe(false);
		expect(m("일정 안내", "- **할 일 없음**: 참고용 안내 메일입니다.")).toBe(false);
		expect(m("일정 안내", "할 일 없음: 참고 안내\n할 일: 참석 여부 회신")).toBe(true);
		expect(m("일정 확인", "할 일 없음으로 정리하기 전에 일정 확인 부탁드립니다.")).toBe(true);
		expect(m("[타기관 홍보] 2027 국제 심포지엄 안내", "사전등록 부탁드립니다.")).toBe(false);
		expect(m("[타학회 홍보] 정기 학술대회 안내", "참여 부탁드립니다.")).toBe(false);
		expect(m("[행사 홍보] 워크숍 개최 안내", "문의드립니다.")).toBe(false);
		expect(m("[홍보] 세미나 안내", "확인 부탁드립니다.")).toBe(false);
		expect(m("홍보: 2027 심포지엄 안내", "확인 부탁드립니다.")).toBe(false);
		expect(m("홍보 문구 검토 부탁드립니다", "초안 확인 부탁드립니다.")).toBe(true);
		expect(m("행사 홍보 자료 요청", "파일 보내주세요.")).toBe(true);
		expect(m("[홍보팀] 보도자료 검토 요청", "의견 주세요.")).toBe(true);
		expect(m("2027 심포지엄 안내", "사전등록은 5월 1일까지이고 문의는 info@example.com / 02-000-0000야.")).toBe(false);
		expect(m("2027 심포지엄 안내", "문의처: OO학회 사무국 (info@example.com)")).toBe(false);
		expect(m("2027 심포지엄 안내", "문의: info@example.com")).toBe(false);
		expect(m("2027 심포지엄 안내", "문의전화: 02-000-0000")).toBe(false);
		expect(m("2027 심포지엄 안내", "문의사항은 info@example.com으로 연락 바랍니다.")).toBe(false);
		expect(m("행사 안내", "참가 절차 문의드립니다.")).toBe(true);
		expect(m("행사 안내", "등록비 관련 문의가 있습니다.")).toBe(true);
		expect(m("일정 관련", "여쭤보고 싶은 문의")).toBe(true);
		expect(m("일정 관련", "문의사항이 있어 연락드립니다.")).toBe(true);
		expect(m("[문의] 계약 조건", "안녕하세요, 조건 확인차 연락드립니다.")).toBe(true);
	});

	test("migrateMails normalizes addresses, compares timestamps across offsets, and ignores empty or (제목 없음) subjects", () => {
		const rows: StoredMail[] = [
			{ key: "in-tz", subject: "견적서", from: '"Kim, Min" <k.im+work@gmail.com>', at: "2026-10-24T10:00:00+09:00", needsReply: true },
			{ key: "out-tz", subject: "Re: 견적서", from: "owner@example.com", to: "kim@gmail.com", at: "2026-10-24T02:00:00Z" },
			{ key: "in-nosub", subject: "(제목 없음)", from: "lee@example.com", at: "2026-10-24T01:00:00Z", needsReply: true },
			{ key: "out-nosub", subject: "(제목 없음)", from: "owner@example.com", to: "lee@example.com", at: "2026-10-24T02:00:00Z" },
		];
		migrateMails(rows, { own, now: NOW });
		expect(rows.find(r => r.key === "in-tz")?.reply).toBe("replied");
		expect(rows.find(r => r.key === "in-nosub")?.reply).toBe("needs");
	});
});
