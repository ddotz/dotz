import { findSubagent, onSubagentChange, type Subagent } from "./activity.ts";
import type { FoundWork } from "./workrows.ts";

export const SUB_WORK_TEXT = (title: string) => `서브에이전트를 시작했어요: ${title}`;

const STATUS = { running: "running", done: "done", failed: "failed", aborted: "failed" } as const;
const RAW = { running: "running", done: "done", failed: "failed", aborted: "cancelled" } as const;
const MAX_SEEN = 500;

export function subTitle(s: Pick<Subagent, "description" | "agent" | "name" | "id">): string {
	const desc = s.description?.replace(/\s+/g, " ").trim();
	if (desc) return desc.slice(0, 120);
	const agent = s.agent?.trim();
	if (agent && agent !== "subagent") return agent.slice(0, 120);
	const name = s.name?.trim();
	if (name) return name.slice(0, 120);
	return "서브에이전트";
}

export function subWork(id: string, find: (id: string) => Subagent | undefined = findSubagent): FoundWork | undefined {
	const s = find(id);
	if (!s) return undefined;
	const ended = s.status !== "running";
	return {
		work: {
			id,
			description: subTitle(s),
			status: STATUS[s.status],
			started_at: s.started_at,
			...(ended ? { ended_at: s.updated_at } : {}),
			...(s.status === "aborted" ? { cancelled: true } : {}),
		},
		raw: RAW[s.status],
		created: s.started_at,
	};
}

type AnnouncerDeps = {
	targetOf: (source: string) => string | undefined;
	post: (target: string, text: string, id: string, source: string) => void | Promise<unknown>;
	onUpdate?: () => void;
};

export function createSubAnnouncer(deps: AnnouncerDeps) {
	const seen = new Set<string>();
	const keyOf = (target: string, id: string) => `${target}\n${id}`;

	function announce(source: string, sub: Subagent): boolean {
		const target = deps.targetOf(source);
		if (!target) return false;
		const key = keyOf(target, sub.id);
		if (seen.has(key)) return false;
		seen.add(key);
		if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value!);
		void Promise.resolve(deps.post(target, SUB_WORK_TEXT(subTitle(sub)), sub.id, source)).then(() => deps.onUpdate?.());
		return true;
	}

	const has = (target: string, id: string): boolean => seen.has(keyOf(target, id));
	return { announce, has };
}

type BindDeps = {
	mainCurrent: () => { target?: string; quiet?: boolean; from?: string } | undefined;
	convOf: (key: string) => { primary: string; current: () => { target?: string; quiet?: boolean; from?: string } | undefined } | undefined;
	hasLane: (name: string) => boolean;
	post: (target: string, text: string, id: string, source: string) => void | Promise<unknown>;
	sweep: () => void;
};

export function bindSubWork(deps: BindDeps) {
	const announcer = createSubAnnouncer({
		targetOf: source => {
			if (source === "orchestrator") {
				const p = deps.mainCurrent();
				return p && !p.quiet ? (p.from ? "web" : p.target) : undefined;
			}
			if (source.startsWith("conv:")) {
				const c = deps.convOf(source.slice(5));
				const p = c?.current();
				return !c || p?.quiet ? undefined : p?.from ? c.primary : (p?.target ?? c.primary);
			}
			return source.startsWith("lane:") && deps.hasLane(source.slice(5)) ? source : undefined;
		},
		post: deps.post,
		onUpdate: deps.sweep,
	});
	const stop = onSubagentChange((source, sub, spawned) => {
		if (spawned) announcer.announce(source, sub);
		else deps.sweep();
	});
	return { ...announcer, stop };
}
