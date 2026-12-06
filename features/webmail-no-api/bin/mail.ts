// Action CLI the orchestrator runs for one site: list / read / search / draft / send. Reading is free; drafting only writes
// a local draft record; sending is refused unless the owner approved it in the mail thread (the gateway also blocks the
// raw `send` command through a deny line until then), so nothing ever leaves the account on the model's own judgment.
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { endpointUrl, type SiteSpec } from "../lib/spec.ts";
import { headers } from "../lib/session.ts";
import { list, read, search, sentList, SENT_LIMIT, makeDraft, type Draft } from "../lib/adapter.ts";
import { loadConfig, loadSpec, liveCtx, paths, writeJson, type Ctx, type SiteConfig } from "../lib/config.ts";
import { cookieHeaderFromAside } from "../lib/cookies.ts";
import { draftFile, uploadFile, type UploadedFile } from "../lib/upload.ts";

const APPROVAL_TTL_MS = 15 * 60_000;

export const draftPath = (site: string, id: string) => join(paths.drafts(site), `${id}.json`);

// The marker stores the epoch ms the owner approved at, so freshness is judged against the same clock that wrote it (the
// gateway touches it only after an OK in the mail thread).
export function approveSend(site: string, now: number, draftId: string): void {
	writeJson(paths.approval(site), { approvedAt: now, draftId });
}

function markerOf(site: string): { at: number; draftId: unknown } | undefined {
	const f = paths.approval(site);
	if (!existsSync(f)) return undefined;
	try {
		const marker: unknown = JSON.parse(readFileSync(f, "utf8"));
		if (typeof marker !== "object" || marker === null) return undefined;
		return { at: "approvedAt" in marker ? Number(marker.approvedAt) : Number.NaN, draftId: "draftId" in marker ? marker.draftId : undefined };
	} catch (error) {
		console.error(`webmail ${site}: approval marker not read: ${(error as Error).message}`);
		return undefined;
	}
}

export function sendApproved(site: string, now: number, draftId: string): boolean {
	const marker = markerOf(site);
	return marker !== undefined && marker.draftId === draftId && Number.isFinite(marker.at) && now - marker.at < APPROVAL_TTL_MS;
}

export function discardDraft(site: string, draftId: string): void {
	rmSync(draftPath(site, draftId), { force: true });
	if (markerOf(site)?.draftId === draftId) rmSync(paths.approval(site), { force: true });
}

export async function runList(ctx: Ctx, spec: SiteSpec): Promise<{ lines: string[]; code: number }> {
	const { state, mails } = await list(ctx, spec);
	if (state.kind === "loggedout") return { lines: [`로그인이 풀렸어요 (${state.why}). Aside에서 다시 로그인해 주세요`], code: 1 };
	if (state.kind === "rate_limited") return { lines: [`요청이 많아 잠시 뒤에 다시 확인해야 해요 (${state.msg})`], code: 1 };
	if (state.kind === "error") return { lines: [`메일 목록을 못 가져왔어요: ${state.msg}`], code: 1 };
	return { lines: mails.slice(0, 30).map((m) => `${m.read ? " " : "•"} ${m.id}\t${m.time}\t${m.from}\t${m.subject}`), code: 0 };
}

export async function runRead(ctx: Ctx, spec: SiteSpec, id: string): Promise<{ lines: string[]; code: number }> {
	const d = await read(ctx, spec, id);
	return { lines: [d.body || "(본문 없음)"], code: 0 };
}

export async function runSearch(ctx: Ctx, spec: SiteSpec, q: string): Promise<{ lines: string[]; code: number }> {
	const mails = await search(ctx, spec, q);
	return { lines: mails.slice(0, 30).map((m) => `${m.id}\t${m.time}\t${m.from}\t${m.subject}`), code: 0 };
}

// epoch seconds or ms as a string, else a date text; 0 when the site gives none
const atOf = (time: string): number => (/^\d{10}$/.test(time) ? Number(time) * 1000 : /^\d{13}$/.test(time) ? Number(time) : Date.parse(time) || 0);

// The newest `limit` sent mails as one JSON line per mail `{id,to,subject,at,body}` (reply-drafts SentMail), newest first. A mail that cannot be read is left out. Read-only.
// One read at a time: a real server answered reads run side by side with blank bodies.
export async function runSent(ctx: Ctx, spec: SiteSpec, limit = SENT_LIMIT, opts?: { rand?: () => number }): Promise<{ lines: string[]; code: number }> {
	if (!spec.sent) return { lines: ["이 사이트 스펙에는 보낸편지함(sent)이 없어요"], code: 1 };
	const mails = await sentList(ctx, spec, limit);
	const lines: string[] = [];
	for (let i = 0; i < mails.length; i++) {
		const m = mails[i]!;
		if (i > 0 && process.env.DOTZ_WEBMAIL_NO_PACE !== "1") {
			await ctx.sleep(150 + Math.floor((opts?.rand ?? Math.random)() * 251));
		}
		try {
			const d = await read(ctx, spec, m.id);
			lines.push(JSON.stringify({ id: m.id, to: m.to ?? "", subject: m.subject, at: atOf(m.time), body: d.body }));
		} catch (e) {
			const msg = (e as Error).message;
			ctx.log(`sent ${m.id}: ${msg}`);
			if (/\bHTTP 429\b/i.test(msg)) {
				return { lines: lines.length ? lines : [`요청이 많아 보낸편지함 읽기를 멈췄어요 (${msg})`], code: 1 };
			}
		}
	}
	return { lines, code: 0 };
}

// `files` are paths; the draft keeps path, name and size only (the bytes are read from disk at send).
export function runDraft(site: string, now: number, input: { to: string; subject: string; body: string; cc?: string; files?: string[] }): { draft: Draft; code: number } {
	const draft = makeDraft(now, { ...input, files: (input.files ?? []).map(draftFile) });
	writeJson(draftPath(site, draft.id), draft);
	return { draft, code: 0 };
}

export function draftInput(rest: string[]): { to: string; subject: string; body: string; files: string[] } {
	const cut = rest.indexOf("--");
	const options = cut < 0 ? rest : rest.slice(0, cut);
	const files: string[] = [];
	const args = options.filter((a, i) => {
		if (a === "--file") return false;
		if (options[i - 1] === "--file") return void files.push(a);
		return true;
	});
	const [to = "", subject = "", ...words] = [...args, ...(cut < 0 ? [] : rest.slice(cut + 1))];
	return { to, subject, body: words.join(" "), files };
}

// Exit codes of `send`, so its caller (features/reply-drafts/lib/senders.ts) reads no text: 0 sent, 1 surely not sent, 2 not approved,
// 3 may have been sent, 4 login expired. `reason` is the code of design 2.2 for the `DOTZ_SEND` line `main` prints.
type SendRun = { lines: string[]; code: number; reason?: { sent: "yes" | "no" | "maybe"; code?: string } };
const notSent = (line: string, reason: string): SendRun => ({ lines: [line], code: 1, reason: { sent: "no", code: reason } });
// The POST threw: one that never connected sent nothing; a timeout or a cut connection may have left the mail with the server.
const NO_CONNECT = /ConnectionRefused|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|FailedToOpenSocket|Unable to connect/i;
function postThrew(error: Error & { code?: string }): SendRun {
	const why = `${error.name} ${error.code ?? ""} ${error.message}`;
	if (NO_CONNECT.test(why)) return notSent(`전송 실패: 서버에 연결하지 못했어요 (${error.message})`, "offline");
	const timeout = error.name === "TimeoutError" || /timed? ?out/i.test(why);
	return { lines: [`전송 중 ${timeout ? "시간이 다 돼서" : "연결이 끊겨서"} 멈췄어요. 메일이 나갔을 수 있어요 (${error.message})`], code: 3, reason: { sent: "maybe", code: timeout ? "timeout" : "net_cut" } };
}
function refusedWith(status: number): SendRun {
	const line = `전송 실패: HTTP ${status}`;
	if (status === 401 || status === 403) return { lines: [line], code: 4, reason: { sent: "no", code: "login_expired" } };
	if (status === 429) return notSent(line, "rate_limited");
	if (status >= 400 && status < 500) return notSent(line, "rejected");
	return { lines: [line], code: 3, reason: { sent: "maybe", code: "server_error" } };
}

export async function runSend(ctx: Ctx, spec: SiteSpec, site: string, draftId: string, now: number): Promise<SendRun> {
	const f = draftPath(site, draftId);
	if (!existsSync(f)) return notSent(`초안 ${draftId}을(를) 찾지 못했어요`, "gone");
	if (!spec.send) return notSent("이 사이트 스펙에는 전송 엔드포인트가 없어요. 초안만 만들 수 있어요", "manual_only");
	if (!sendApproved(site, now, draftId)) return { lines: [`전송은 메일 스레드에서 오너가 OK(ㅇㅇ/보내)해야 돼요. 초안 ${draftId}을(를) 보여주고 승인을 기다려 주세요`], code: 2, reason: { sent: "no", code: "not_approved" } };
	const draft = JSON.parse(readFileSync(f, "utf8")) as Draft;
	const cookie = await ctx.cookieHeader(spec);
	// Every file must be accepted before the mail goes out; one refusal stops here, so no mail leaves half-attached.
	const files: UploadedFile[] = [];
	if (draft.files?.length) {
		if (!spec.send.upload) return notSent(`이 사이트 스펙에는 파일 올리기(send.upload)가 없어서 파일이 붙은 초안 ${draftId}은(는) 보내지 않았어요`, "cannot_attach");
		for (const df of draft.files) {
			try {
				files.push(await uploadFile(ctx, spec, cookie, df));
			} catch (error) {
				return { lines: [`첨부를 다 올리지 못해서 보내지 않았어요: ${(error as Error).message}`, `올라간 파일 ${files.length}/${draft.files.length}개. 초안과 승인은 그대로예요`], code: 1, reason: { sent: "no", code: "attach_upload" } };
			}
		}
	}
	const attached = files.length ? { [spec.send.upload?.sendField ?? "attachments"]: files.map(({ name, size, id, link, url }) => ({ name, size, id, ...(link ? { link } : {}), ...(url ? { url } : {}) })) } : {};
	const url = endpointUrl(spec.origin, spec.send, {});
	let r: Response;
	try {
		r = await ctx.fetch(url, { method: spec.send.method ?? "POST", headers: headers(spec, cookie, { "Content-Type": "application/json", Accept: "application/json" }), body: JSON.stringify({ to: draft.to, cc: draft.cc, subject: draft.subject, body: draft.body, ...attached }), signal: AbortSignal.timeout(30_000) });
	} catch (error) {
		return postThrew(error as Error);
	}
	if (!r.ok) return refusedWith(r.status);
	// The mail is out: a leftover approval or draft file must not turn that into a failure.
	try {
		rmSync(paths.approval(site), { force: true });
		rmSync(f, { force: true });
	} catch (error) {
		ctx.log(`sent ${draftId}, but its draft or approval was not removed: ${(error as Error).message}`);
	}
	const links = files.filter((x) => x.link).length;
	return { lines: [`보냈어요: ${draft.subject} → ${draft.to}${files.length ? ` (첨부 ${files.length}개${links ? `, 그중 대용량 링크 ${links}개` : ""})` : ""}`], code: 0, reason: { sent: "yes" } };
}

export function listDrafts(site: string): Draft[] {
	const dir = paths.drafts(site);
	if (!existsSync(dir)) return [];
	return readdirSync(dir).filter((n) => n.endsWith(".json")).map((n) => JSON.parse(readFileSync(join(dir, n), "utf8")) as Draft);
}

async function main(argv: string[]): Promise<number> {
	const [site, cmd, ...rest] = argv;
	const spec = loadSpec(site ?? "");
	const config: SiteConfig | undefined = loadConfig(site ?? "");
	if (!spec || !config) {
		console.log(`"${site}" 메일은 아직 연결 전이에요. onboard.ts로 연결하면 쓸 수 있어요`);
		return 1;
	}
	const ctx = liveCtx(cookieHeaderFromAside);
	const now = Date.now();
	let out: SendRun;
	switch (cmd) {
		case "list":
			out = await runList(ctx, spec);
			break;
		case "read":
			out = await runRead(ctx, spec, rest[0]);
			break;
		case "search":
			out = await runSearch(ctx, spec, rest.join(" "));
			break;
		case "sent": {
			const n = Number(rest[rest.indexOf("--limit") + 1]);
			out = await runSent(ctx, spec, rest.includes("--limit") && Number.isInteger(n) && n > 0 ? n : SENT_LIMIT).catch((e: Error) => ({ lines: [`보낸편지함을 못 읽었어요: ${e.message}`], code: 1 }));
			break;
		}
		case "draft": {
			try {
				const { draft } = runDraft(site, now, draftInput(rest));
				out = { lines: [`초안 저장: ${draft.id}${draft.files ? ` (파일 ${draft.files.length}개)` : ""}`], code: 0 };
			} catch (error) {
				out = { lines: [(error as Error).message], code: 1 };
			}
			break;
		}
		case "approve":
			if (!rest[0]) {
				out = { lines: ["승인할 초안id가 필요해요: approve <초안id>"], code: 1 };
				break;
			}
			approveSend(site, now, rest[0]);
			out = { lines: [`전송 승인됨 (15분 유효, 초안 ${rest[0]}만): ${site}`], code: 0 };
			break;
		case "discard":
			if (!rest[0]) {
				out = { lines: ["지울 초안id가 필요해요: discard <초안id>"], code: 1 };
				break;
			}
			discardDraft(site, rest[0]);
			out = { lines: [`초안과 승인을 지웠어요: ${rest[0]}`], code: 0 };
			break;
		case "send":
			out = await runSend(ctx, spec, site, rest[0], now);
			break;
		default:
			out = { lines: ["사용법: list | read <id> | search <말> | sent [--limit n] | draft [--file <경로>]... [--] <받는이> <제목> <본문...> | approve <초안id> | send <초안id> | discard <초안id>"], code: 1 };
	}
	for (const l of out.lines) console.log(l);
	if (out.reason) console.log(`DOTZ_SEND ${JSON.stringify(out.reason)}`);
	return out.code;
}

if (import.meta.main) main(process.argv.slice(2)).then((code) => process.exit(code));
