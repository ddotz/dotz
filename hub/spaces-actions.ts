import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createLedger, localDate } from "./ledger.ts";
import { createThread } from "./net-a2a.ts";
import { getContact } from "./net-contacts.ts";
import { SpaceError } from "./spaces.ts";

export type SpaceActionRequest = {
	kind: "create_ledger" | "draft_mail" | "schedule_reminder" | "share_to_peer";
	title: string;
	detail?: string;
	due?: string;
	to?: string;
	contactId?: string;
	itemId?: string;
};

export type SpaceActionResult = {
	ok: boolean;
	kind: SpaceActionRequest["kind"];
	summary: string;
	refId?: string;
	scheduleId?: string;
	delivered?: boolean;
	via?: string;
	queued?: boolean;
	dispatched?: boolean;
};

export type SpaceLedgerAdder = (input: {
	what: string;
	source: { kind: "conversation"; ref: string };
	due?: string;
	next?: string;
}) => { id: string };

export type SpaceScheduleAdder = (input: {
	name: string;
	text: string;
	at: string;
	kind: "owner";
}) => { id: string; at: string };

export type SpacePeerDeliverer = (opts: {
	contactId: string;
	kind: "a2a_proposal" | "a2a_message";
	payload: { threadId: string; topic: string; text: string };
}) => Promise<{ ok: boolean; via?: string; queued?: boolean; error?: string }>;

const ALLOWED_ACTION_KINDS = new Set<SpaceActionRequest["kind"]>([
	"create_ledger",
	"draft_mail",
	"schedule_reminder",
	"share_to_peer",
]);

const ACTION_DUE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SAFE_AUDIT_SPACE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

function sanitizeActionLine(raw: unknown, maxLen: number, label: string, required: boolean): string | undefined {
	if (raw === undefined || raw === null) {
		if (required) throw new SpaceError(`${label}을(를) 입력해 주세요`, 400);
		return undefined;
	}
	if (typeof raw !== "string") throw new SpaceError(`${label} 형식이 올바르지 않아요`, 400);
	const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
	if (!cleaned) {
		if (required) throw new SpaceError(`${label}을(를) 입력해 주세요`, 400);
		return undefined;
	}
	if (cleaned.length > maxLen) {
		if (required) throw new SpaceError(`${label}은(는) 1~${maxLen}자로 입력해 주세요`, 400);
		return cleaned.slice(0, maxLen);
	}
	return cleaned;
}

function sanitizeActionDetail(raw: unknown): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string") throw new SpaceError("상세 내용 형식이 올바르지 않아요", 400);
	const cleaned = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, 1000);
	return cleaned || undefined;
}

function validateActionDue(raw: unknown): string | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined;
	if (typeof raw !== "string") throw new SpaceError("마감일 형식이 올바르지 않아요", 400);
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const match = ACTION_DUE_RE.exec(trimmed);
	if (!match) throw new SpaceError("마감일은 YYYY-MM-DD 형식이어야 해요", 400);
	const y = Number(match[1]);
	const m = Number(match[2]);
	const d = Number(match[3]);
	const dt = new Date(y, m - 1, d);
	if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
		throw new SpaceError("유효하지 않은 날짜예요", 400);
	}
	return trimmed;
}

function appendSpaceActionAudit(dataDir: string, spaceId: string, record: Record<string, unknown>): void {
	if (!SAFE_AUDIT_SPACE_RE.test(spaceId) || spaceId.includes("..")) return;
	try {
		const dir = join(dataDir, "spaces", spaceId);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		appendFileSync(join(dir, "actions.jsonl"), `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
	} catch (err) {
		void err;
	}
}

function normalizeSpaceAction(raw: unknown): {
	kind: SpaceActionRequest["kind"];
	title: string;
	detail?: string;
	due?: string;
	to?: string;
	contactId?: string;
	itemId?: string;
} {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new SpaceError("스페이스 액션 요청이 비어 있어요", 400);
	}
	const rec = raw as Record<string, unknown>;
	const kind = rec.kind as SpaceActionRequest["kind"];
	if (typeof kind !== "string" || !ALLOWED_ACTION_KINDS.has(kind)) {
		throw new SpaceError("지원하지 않는 스페이스 액션이에요", 400);
	}
	const title = sanitizeActionLine(rec.title, 200, "액션 제목", true)!;
	const detail = sanitizeActionDetail(rec.detail);
	const due = validateActionDue(rec.due);
	const to = sanitizeActionLine(rec.to, 200, "수신자", false);
	const contactId = sanitizeActionLine(rec.contactId, 120, "연락처 ID", false);
	const itemId = sanitizeActionLine(rec.itemId, 120, "항목 ID", false);
	return { kind, title, detail, due, to, contactId, itemId };
}

function formatLocalIsoWithOffset(dt: Date): string {
	const pad2 = (n: number) => String(n).padStart(2, "0");
	const offMin = -dt.getTimezoneOffset();
	const sign = offMin >= 0 ? "+" : "-";
	const absMin = Math.abs(offMin);
	return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}T${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}${sign}${pad2(Math.floor(absMin / 60))}:${pad2(absMin % 60)}`;
}

function computeReminderIsoAt(reminderDue: string, nowMs = Date.now()): string {
	const [y, m, d] = reminderDue.split("-").map(Number);
	const morning = new Date(y!, m! - 1, d!, 9, 0, 0, 0);
	if (reminderDue === localDate(nowMs, 0) && nowMs >= morning.getTime()) {
		return formatLocalIsoWithOffset(new Date(nowMs + 60 * 60_000));
	}
	return formatLocalIsoWithOffset(morning);
}

function addToLedger(
	opts: { dataDir: string; addLedgerItem?: SpaceLedgerAdder },
	input: { what: string; source: { kind: "conversation"; ref: string }; due?: string; next?: string },
): { id: string } {
	if (opts.addLedgerItem) return opts.addLedgerItem(input);
	return createLedger({ file: join(opts.dataDir, "ledger.json"), now: () => Date.now() }).add(input);
}

export async function executeSpaceAction(opts: {
	dataDir: string;
	spaceId: string;
	spaceTitle: string;
	action: SpaceActionRequest;
	broadcast?: (ev: unknown) => void;
	sendMessage?: (prompt: string) => Promise<void> | void;
	addLedgerItem?: SpaceLedgerAdder;
	addSchedule?: SpaceScheduleAdder;
	deliverToPeer?: SpacePeerDeliverer;
}): Promise<SpaceActionResult> {
	const act = normalizeSpaceAction(opts.action);
	const spaceTitle =
		String(opts.spaceTitle || opts.spaceId || "스페이스")
			.replace(/[\u0000-\u001f\u007f]+/g, " ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 80) || "스페이스";
	const nowMs = Date.now();
	const at = new Date(nowMs).toISOString();

	if (act.kind === "create_ledger") {
		const item = addToLedger(opts, {
			what: `[스페이스: ${spaceTitle}] ${act.title}`,
			source: { kind: "conversation", ref: `space:${opts.spaceId}` },
			...(act.due ? { due: act.due } : {}),
			next: act.detail || "스페이스에서 승격된 항목",
		});
		const summary = `원장에 '${act.title}' 항목을 등록했어요`;
		opts.broadcast?.({
			kind: "space_action",
			id: opts.spaceId,
			action: "create_ledger",
			refId: item.id,
			summary,
			ts: at,
		});
		appendSpaceActionAudit(opts.dataDir, opts.spaceId, {
			at,
			spaceId: opts.spaceId,
			kind: "create_ledger",
			title: act.title,
			...(act.detail ? { detail: act.detail } : {}),
			...(act.due ? { due: act.due } : {}),
			...(act.itemId ? { itemId: act.itemId } : {}),
			refId: item.id,
			summary,
		});
		return { ok: true, kind: "create_ledger", summary, refId: item.id };
	}

	if (act.kind === "schedule_reminder") {
		const today = localDate(nowMs, 0);
		const reminderDue = act.due || localDate(nowMs, 1);
		if (reminderDue < today) {
			throw new SpaceError("과거 날짜로는 리마인더를 등록할 수 없어요", 400);
		}
		const scheduleAt = computeReminderIsoAt(reminderDue, nowMs);
		let scheduleId: string | undefined;
		let scheduledAt: string | undefined;
		if (opts.addSchedule) {
			const scheduleName = `${spaceTitle} · ${act.title}`.slice(0, 40).trim() || "스페이스 리마인더";
			const scheduleText = `[스페이스 리마인더 · ${spaceTitle}] ${act.title}${act.detail ? ` — ${act.detail}` : ""}`;
			const sched = opts.addSchedule({ name: scheduleName, text: scheduleText, at: scheduleAt, kind: "owner" });
			scheduleId = sched.id;
			scheduledAt = sched.at;
		}
		const item = addToLedger(opts, {
			what: `[리마인더 · ${spaceTitle}] ${act.title}`,
			source: { kind: "conversation", ref: `space:${opts.spaceId}` },
			due: reminderDue,
			next: act.detail || "예정 일정 확인",
		});
		const summary = `${reminderDue} 리마인더로 '${act.title}' 일정을 등록했어요`;
		opts.broadcast?.({
			kind: "space_action",
			id: opts.spaceId,
			action: "schedule_reminder",
			refId: item.id,
			...(scheduleId ? { scheduleId } : {}),
			title: act.title,
			due: reminderDue,
			summary,
			ts: at,
		});
		appendSpaceActionAudit(opts.dataDir, opts.spaceId, {
			at,
			spaceId: opts.spaceId,
			kind: "schedule_reminder",
			title: act.title,
			...(act.detail ? { detail: act.detail } : {}),
			due: reminderDue,
			...(act.itemId ? { itemId: act.itemId } : {}),
			refId: item.id,
			...(scheduleId ? { scheduleId, scheduledAt: scheduledAt ?? scheduleAt } : {}),
			summary,
		});
		return { ok: true, kind: "schedule_reminder", summary, refId: item.id, ...(scheduleId ? { scheduleId } : {}) };
	}

	if (act.kind === "draft_mail") {
		const refId = `draft_${randomBytes(4).toString("hex")}`;
		const promptLines = [
			`[스페이스 요청] ${spaceTitle} 기준으로 메일 초안을 작성해 주세요(발송 전 승인 필수):`,
			`제목: ${act.title}`,
			...(act.to ? [`수신자: ${act.to}`] : []),
			...(act.due ? [`기한: ${act.due}`] : []),
			...(act.detail ? [`내용: ${act.detail}`] : []),
		];
		const prompt = promptLines.join("\n");
		const dispatched = Boolean(opts.sendMessage);
		if (opts.sendMessage) {
			await opts.sendMessage(prompt);
		}
		const summary = dispatched
			? `'${act.title}' 메일 초안 작성을 요청했어요 (발송 전 승인 필수)`
			: `'${act.title}' 메일 초안 요청을 기록했어요 (발송 전 승인 필수)`;
		opts.broadcast?.({
			kind: "space_action",
			id: opts.spaceId,
			action: "draft_mail",
			refId,
			dispatched,
			summary,
			ts: at,
		});
		appendSpaceActionAudit(opts.dataDir, opts.spaceId, {
			at,
			spaceId: opts.spaceId,
			kind: "draft_mail",
			title: act.title,
			...(act.to ? { to: act.to } : {}),
			...(act.due ? { due: act.due } : {}),
			...(act.detail ? { detail: act.detail } : {}),
			...(act.itemId ? { itemId: act.itemId } : {}),
			prompt,
			refId,
			dispatched,
			summary,
		});
		return { ok: true, kind: "draft_mail", summary, refId, dispatched };
	}

	if (!act.contactId) {
		throw new SpaceError("공유할 연락처(contactId)를 입력해 주세요", 400);
	}
	const contact = getContact(opts.dataDir, act.contactId);
	if (!contact) {
		throw new SpaceError("연락처를 찾을 수 없어요", 404);
	}
	if (contact.status !== "active") {
		throw new SpaceError("활성 상태의 연락처에게만 공유할 수 있어요", 403);
	}
	const proposalText = [
		`[스페이스 공유 제안: ${spaceTitle}] ${act.title}`,
		...(act.detail ? [act.detail] : []),
		...(act.due ? [`기한: ${act.due}`] : []),
	].join("\n");
	const topic = `[스페이스] ${spaceTitle} · ${act.title}`.slice(0, 120);
	const thread = createThread(opts.dataDir, {
		contactId: contact.userId,
		contactName: contact.displayName,
		topic,
		initialText: proposalText,
		kind: "proposal",
	});
	let delivery: { ok: boolean; via?: string; queued?: boolean; error?: string } | undefined;
	if (opts.deliverToPeer) {
		try {
			delivery = await opts.deliverToPeer({
				contactId: contact.userId,
				kind: "a2a_proposal",
				payload: { threadId: thread.id, topic, text: proposalText },
			});
		} catch (err) {
			delivery = { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	} else if (opts.sendMessage) {
		const sharePrompt = `[스페이스 공유 요청] ${contact.displayName}(${contact.userId})님과의 제안 스레드(${thread.id})로 '${spaceTitle}'의 '${act.title}' 내용을 전달해 주세요.${act.detail ? `\n${act.detail}` : ""}`;
		await opts.sendMessage(sharePrompt);
	}
	const deliveryMeta = delivery
		? {
			delivered: delivery.ok,
			...(delivery.via ? { via: delivery.via } : {}),
			...(delivery.queued !== undefined ? { queued: delivery.queued } : {}),
		}
		: {};
	const summary = delivery?.ok
		? `${contact.displayName}님에게 '${act.title}' 제안을 전송했어요`
		: delivery?.queued
			? `${contact.displayName}님에게 보낼 '${act.title}' 제안을 전송 대기열에 저장했어요`
			: `${contact.displayName}님에게 '${act.title}' 제안 스레드를 준비했어요`;
	opts.broadcast?.({
		kind: "space_action",
		id: opts.spaceId,
		action: "share_to_peer",
		refId: thread.id,
		contactId: contact.userId,
		...deliveryMeta,
		summary,
		ts: at,
	});
	appendSpaceActionAudit(opts.dataDir, opts.spaceId, {
		at,
		spaceId: opts.spaceId,
		kind: "share_to_peer",
		title: act.title,
		contactId: contact.userId,
		contactName: contact.displayName,
		...(act.detail ? { detail: act.detail } : {}),
		...(act.due ? { due: act.due } : {}),
		...(act.itemId ? { itemId: act.itemId } : {}),
		refId: thread.id,
		...deliveryMeta,
		...(delivery?.error ? { deliveryError: delivery.error } : {}),
		summary,
	});
	return { ok: true, kind: "share_to_peer", summary, refId: thread.id, ...deliveryMeta };
}
