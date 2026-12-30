const clean = (v: unknown, max = 140): string => {
	const s = String(v ?? "").replace(/\s+/g, " ").trim();
	return s.length > max ? `${s.slice(0, max)}…` : s;
};

const shortTime = (v: unknown): string => {
	if (typeof v === "number" && Number.isFinite(v)) {
		const ms = v > 1e12 ? v : v * 1000;
		const kst = new Date(ms + 9 * 3600e3).toISOString();
		return `${kst.slice(5, 10)} ${kst.slice(11, 16)}`;
	}
	if (typeof v === "string" && v.trim()) {
		const t = v.trim();
		const ms = Date.parse(t);
		if (Number.isFinite(ms)) {
			const kst = new Date(ms + 9 * 3600e3).toISOString();
			return `${kst.slice(5, 10)} ${kst.slice(11, 16)}`;
		}
		return t.slice(0, 16);
	}
	return "";
};

const clipLines = (lines: string[], maxChars: number, mode: "head" | "tail" = "head"): string => {
	if (!lines.length) return "(none)";
	if (mode === "head") {
		const kept: string[] = [];
		let len = 0;
		for (const line of lines) {
			const add = kept.length ? line.length + 1 : line.length;
			if (kept.length > 0 && len + add > maxChars - 40) {
				kept.push(`... (${lines.length - kept.length} more omitted)`);
				break;
			}
			kept.push(line);
			len += add;
		}
		return kept.join("\n");
	}
	const kept: string[] = [];
	let len = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!;
		const add = kept.length ? line.length + 1 : line.length;
		if (kept.length > 0 && len + add > maxChars - 44) {
			kept.unshift(`... (${i + 1} older omitted)`);
			break;
		}
		kept.unshift(line);
		len += add;
	}
	return kept.join("\n");
};

export function formatLanesList(raw: unknown, maxChars = 4000): string {
	const items = Array.isArray(raw) ? raw : [];
	if (!items.length) return "(no lanes)";
	const lines = items.map((l: any) => {
		const name = clean(l?.name, 48);
		const title = clean(l?.title, 48);
		const head = title && title !== name ? `${name} (${title})` : name;
		const st = `${clean(l?.status, 20) || "?"}${l?.live ? "[live]" : ""}`;
		const rt = [clean(l?.runtime, 12), clean(l?.model, 48)].filter(Boolean).join(" ");
		const mode = l?.mode && l.mode !== "coding" ? `mode:${l.mode}` : "";
		const ctx = typeof l?.context?.percent === "number" ? `ctx:${Math.round(l.context.percent)}%` : "";
		const workers = Array.isArray(l?.workers) && l.workers.length ? `workers:${l.workers.length}` : "";
		const claim = l?.claim?.state ? `claim:${l.claim.state}` : "";
		const cwd = clean(l?.cwd, 60);
		return [head, st, rt, mode, ctx, workers, claim, cwd].filter(Boolean).join(" | ");
	});
	return clipLines(lines, maxChars, "head");
}

export function formatConvList(raw: unknown, maxChars = 4000): string {
	const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, any>) : {};
	const items = Array.isArray(obj.items) ? obj.items : Array.isArray(raw) ? raw : [];
	const lines: string[] = [];
	if (obj.capacity && typeof obj.capacity === "object") {
		const cap = obj.capacity as { max?: unknown; reason?: unknown };
		const reason = clean(cap.reason, 120);
		lines.push(`capacity: max=${cap.max ?? "?"}${reason ? ` (${reason})` : ""}`);
	}
	if (!items.length) {
		lines.push("(no sessions)");
		return lines.join("\n");
	}
	for (const s of items) {
		const key = clean(s?.key, 48);
		const name = clean(s?.name, 40);
		const head = name && name !== key ? `${key} (${name})` : key;
		const st = `${clean(s?.state ?? s?.status, 20) || "?"}${s?.live ? "[live]" : ""}`;
		const model = clean(s?.model, 48);
		const ctx = typeof s?.ctx === "number" && s.ctx > 0 ? `ctx:${Math.round(s.ctx / 1000)}K` : typeof s?.ctx === "string" && s.ctx ? `ctx:${s.ctx}` : "";
		lines.push([head, st, model, ctx].filter(Boolean).join(" | "));
	}
	return clipLines(lines, maxChars, "head");
}

export function formatConvHistory(raw: unknown, maxChars = 4000): string {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean(raw, maxChars);
	const obj = raw as Record<string, any>;
	const events = Array.isArray(obj.events) ? obj.events : [];
	const header = [clean(obj.key, 48), obj.primary ? `(${clean(obj.primary, 24)})` : ""].filter(Boolean).join(" ");
	if (!events.length) return header ? `${header}\n(no messages)` : "(no messages)";
	const lines = events.map((ev: any) => {
		const ts = shortTime(ev?.ts);
		const kind = clean(ev?.kind, 16) || "msg";
		const src = clean(ev?.source, 24);
		const tgt = clean(ev?.target, 24);
		const route = src && tgt ? `${src}->${tgt}` : src || tgt;
		const text = clean(ev?.text, 360);
		return `${ts ? `[${ts}] ` : ""}${kind}${route ? `(${route})` : ""}: ${text}`;
	});
	const body = clipLines(lines, header ? maxChars - header.length - 1 : maxChars, "tail");
	return header ? `${header}\n${body}` : body;
}

export function formatSchedulesList(raw: unknown, maxChars = 3500): string {
	const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, any>) : {};
	const items = Array.isArray(obj.items) ? obj.items : Array.isArray(raw) ? raw : [];
	const runs = Array.isArray(obj.runs) ? obj.runs : [];
	const lines: string[] = [];
	if (!items.length) lines.push("(no schedules)");
	for (const s of items) {
		const id = clean(s?.id, 24);
		const name = clean(s?.name, 48);
		const kind = clean(s?.kind, 16);
		const when = s?.every_minutes ? `every ${s.every_minutes}m` : shortTime(s?.at) || clean(s?.at, 24);
		const last = shortTime(s?.last);
		const text = clean(s?.text, 120);
		lines.push(`[${id}] ${name} | ${[kind, when, last ? `last:${last}` : "", text].filter(Boolean).join(" | ")}`);
	}
	if (runs.length) {
		lines.push("recent_runs:");
		for (const r of runs.slice(-6)) {
			const when = shortTime(r?.firedAt);
			lines.push(`- ${when || "?"} | ${clean(r?.name, 40)} | ${clean(r?.kind, 12)} | ${clean(r?.state, 20)}`);
		}
	}
	return clipLines(lines, maxChars, "head");
}

export function formatChannelsList(raw: unknown, maxChars = 4000): string {
	const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, any>) : {};
	const work = Array.isArray(obj.work_channels) ? obj.work_channels : [];
	const setups = Array.isArray(obj.setups) ? obj.setups : [];
	const setupByCh = new Map<string, any>();
	for (const s of setups) {
		const ch = String(s?.channel ?? "").replace(/^ch:/, "");
		if (ch) setupByCh.set(ch, s);
	}
	const lines: string[] = [];
	for (const s of setups) {
		const ch = String(s?.channel ?? "");
		const tag = ch.startsWith("ch:") ? ch : `ch:${ch}`;
		const name = clean(s?.name, 36);
		const purpose = clean(s?.purpose, 100);
		const standing = clean(s?.standing, 80);
		const logins = Array.isArray(s?.logins) && s.logins.length ? `logins:${s.logins.length}` : "";
		const monitors = Array.isArray(s?.monitors) && s.monitors.length ? `monitors:${s.monitors.length}` : "";
		lines.push([`${tag}${name ? ` (${name})` : ""}`, purpose, standing ? `standing:${standing}` : "", logins, monitors].filter(Boolean).join(" | "));
	}
	const bare = work
		.filter((w: any) => !setupByCh.has(String(w?.channel ?? "").replace(/^ch:/, "")))
		.map((w: any) => `${w?.channel}${w?.name ? ` (${clean(w.name, 28)})` : ""}`);
	if (bare.length) lines.push(`other_channels: ${bare.join(", ")}`);
	return clipLines(lines, maxChars, "head");
}

export function formatWatchesList(raw: unknown, maxChars = 3500): string {
	const items = Array.isArray(raw) ? raw : [];
	if (!items.length) return "(no watches)";
	const lines = items.map((w: any) => {
		const name = clean(w?.name, 36);
		const label = clean(w?.label, 36);
		const head = label && label !== name ? `${name} (${label})` : name;
		const every = w?.every_minutes ? `${w.every_minutes}m` : "";
		const on = w?.on ? `on:${w.on}` : "";
		const to = w?.to ? `to:${w.to}` : "";
		const fails = typeof w?.fails === "number" && w.fails > 0 ? `fails:${w.fails}` : "";
		const last = shortTime(w?.lastOk ?? w?.lastRun);
		const target = clean(w?.script ?? w?.session_url ?? w?.command, 80);
		return [head, every, on, to, fails, last ? `last:${last}` : "", target].filter(Boolean).join(" | ");
	});
	return clipLines(lines, maxChars, "head");
}

export function validateLaneParams(p: Record<string, any>): string | undefined {
	const action = String(p.action ?? "");
	if (action === "launch") {
		const missing: string[] = [];
		if (!String(p.title ?? "").trim()) missing.push("title (2-4 plain words in the owner's language, e.g. 디스코드 설정)");
		if (!String(p.cwd ?? "").trim() || !String(p.cwd).trim().startsWith("/")) missing.push("cwd (existing absolute path)");
		if (!String(p.brief ?? "").trim()) missing.push("brief (include 'Done when:')");
		if (missing.length) return `dotz_lane launch missing required field(s): ${missing.join("; ")}`;
		return undefined;
	}
	if (action === "list") return undefined;
	if (!["send", "handover", "verify", "mode", "stop"].includes(action)) return `Invalid action: ${action}`;
	const missing: string[] = [];
	if (!String(p.name ?? "").trim()) missing.push("name");
	if (action === "send" && !String(p.text ?? "").trim()) missing.push("text");
	if (action === "mode" && !String(p.mode ?? "").trim()) missing.push("mode (coding|assistant)");
	return missing.length ? `dotz_lane ${action} requires: ${missing.join(", ")}` : undefined;
}

export function validateConvParams(p: Record<string, any>): string | undefined {
	const action = String(p.action ?? "");
	if (action === "list") return undefined;
	if (action !== "read" && action !== "send") return `Invalid action: ${action}`;
	const missing: string[] = [];
	if (!String(p.key ?? "").trim()) missing.push("key (from list)");
	if (action === "send" && !String(p.text ?? "").trim()) missing.push("text");
	return missing.length ? `dotz_conv ${action} requires: ${missing.join(", ")}` : undefined;
}
