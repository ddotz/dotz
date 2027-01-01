/* ---------- the command palette while a relayed computer is the chosen one: its commands and its sessions (hub/relay-reply.ts) ---------- */
// What may be run there is ROOM_COMMANDS of hub/relay-reply.ts, which that computer checks again; accounts, logins and this page's own commands are not in it.
const RVC_CMDS = new Set(["/help", "/status", "/context", "/lanes", "/compact", "/model", "/effort", "/restart", "/stop", "/resume", "/abort"]);
const rvcSessions = (pc = relayCur()) => { const s = (RV.by[pc] || {}).snap; return s ? s.sessions.filter(x => x.live) : []; };
const rvcModels = (pc = relayCur()) => { const r = (RVS[pc] || {}).r, v = r && r.settings; return v ? v.choices.map(c => [c[0], c[1]]) : []; };
// /abort is the stop button's own request: it names the turn it stops, so one that comes late never stops the next.
async function rvcAbort(pc, name) {
  const s = name && name !== "orchestrator" ? rvcSessions(pc).find(x => x.name === name && x.chat) : null, t = s ? relayProjT(pc, rvSessChat(s)) : pc, run = rvlRun(t);
  if ((name && name !== "orchestrator" && !s) || !run || run.kind !== "working") throw new Error(TX("chat.send.nothing_to_stop"));
  await rvlTap(pc, { action: "stop", c: rvlRef(t), since: run.since });
  return { card: { title: TX("chat.send.stopped"), tone: "ok", facts: [] } };
}
// POST /api/command for that computer: the card its own window would show.
async function rvcRun(text, pc = relayCur()) {
  const line = text.startsWith("/") ? text : `/${text}`, [cmd, first] = line.trim().split(/\s+/);
  if (!RVC_CMDS.has(cmd.toLowerCase())) throw new Error(TX("relay.cmd_there", { pc: targetName(pc) }));
  if (cmd.toLowerCase() === "/abort") return rvcAbort(pc, first);
  return rvlTap(pc, { action: "command", c: "main", text: line });
}
