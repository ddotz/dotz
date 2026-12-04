/** The words a gateway note uses for a background worker: its name and the tool call that steers it, reads its result, or cancels it, which differ by runtime. */
export type WorkerWords = { name: (id: string) => string; steer: (id: string) => string; read: (id: string) => string; cancel: (id: string) => string };

/** OmO's worker tools take the task id the hub keeps. */
export const OMO_WORDS: WorkerWords = { name: id => id, steer: () => "task_send", read: () => "task_output", cancel: () => "task_cancel" };

/** omp has no such tools: a worker is `agent://<name>` (write revives or steers it, read shows its result) and `proc://<name>/kill` cancels it. */
export const ompWords = (nameOf: (id: string) => string): WorkerWords => ({
	name: nameOf,
	steer: id => `write agent://${nameOf(id)}`,
	read: id => `read agent://${nameOf(id)}`,
	cancel: id => `write proc://${nameOf(id)}/kill`,
});

/** agy subagents are steered with `send_message`, checked with `manage_subagents`, and stopped with `manage_subagents Action="kill"`. */
export const agyWords = (nameOf: (id: string) => string): WorkerWords => ({
	name: nameOf,
	steer: () => "send_message",
	read: () => "manage_subagents",
	cancel: () => 'manage_subagents Action="kill"',
});

const AGY_CONV_RE = /[/\\]brain[/\\]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[/\\]\.system_generated[/\\]/i;

/** Resolves the target name of an agy subagent: prefers its convId (`name` or transcript path UUID) over description/toolCallId. */
export const agyWorkerName = (s: { name?: string; description?: string; transcript?: string } | undefined, id: string): string =>
	s?.name?.trim() || (s?.transcript ? AGY_CONV_RE.exec(s.transcript)?.[1] : undefined) || s?.description?.trim() || runName(id);

/** The name omp knows a run by, from the `<name>~<process>.<run>` id the hub keeps (runtime/omp-runs.ts RunKeys). */
export const runName = (id: string): string => id.replace(/~[0-9a-z]+\.\d+$/, "");
