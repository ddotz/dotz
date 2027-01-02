import { sameConv } from "./promptburst.ts";
import { dispatchOf, labels, MAX_ANSWERED, settledKey, TURN_SLACK_MS, type Prompt, type PromptDeps, type Reply, type Turn, type Woke, type WorkLink } from "./prompts-model.ts";

/** What the prompt queue (prompts.ts) lends the two re-asks below. */
export type AskAgainState = {
	deps: PromptDeps;
	woke: Woke[];
	links: Map<string, WorkLink>;
	askedBack: Set<string>;
	turns: Turn[];
	saveLinks: () => void;
	tiedOpen: (l: WorkLink) => Prompt[];
	linksOf: (p: { target?: string; replyTo?: string }) => WorkLink[];
	openDeferred: () => Prompt[];
	deliver: (text: string, reply: Reply) => boolean;
};

/**
 * The two ways a request whose worker's result was read where it was not answered is asked again, each once per worker and leaving the request open.
 * `askLeftover`: the run ended, so a wake still listed was read there and not answered and may not pair with the next run; its request is asked
 * again when it waits on nothing else (a run that said [later] chose to wait; a conversation switch is askBack's).
 * `askBack`: a turn for one conversation ended while a worker of another finished during it: OmO read that result here, but the request it
 * answers still waits in its own conversation, and is asked again with its own text.
 */
export function createAskAgain(c: AskAgainState) {
	const { deps, woke, links, askedBack, turns } = c;

	function askLeftover(target?: string): void {
		const work = deps.work?.() ?? [];
		const live = new Set(work.filter(w => w.status === "running" || w.status === "stalled").map(w => w.id));
		for (const w of woke.splice(0).filter(w => !w.waited)) {
			const l = links.get(w.id);
			if (!l || l.delivered || l.cancelled) continue;
			l.read = true;
			c.saveLinks();
			const d = c.tiedOpen(l)[0];
			if (!d?.target || askedBack.has(l.id) || !deps.readHereNote || (target && !sameConv(target, d.target)) || c.linksOf(d).some(o => live.has(o.id))) continue;
			askedBack.add(l.id);
			deps.log(`the result of ${l.id} was read in a run that did not answer ${d.replyTo ?? "(no id)"}; it is asked again`);
			c.deliver(`${deps.readHereNote(l.id)}\n\n${d.text}`, { target: d.target, replyTo: d.replyTo, ...labels(d) });
		}
	}

	function askBack(target: string | undefined): void {
		const work = deps.work?.();
		const note = deps.readElsewhereNote;
		if (!target || !note || !work?.length) return;
		const from = turns.at(-1)?.start ?? 0;
		const to = Date.now();
		for (const w of work) {
			if (w.status === "running" || w.status === "stalled" || w.endedAt === undefined || w.endedAt < from || w.endedAt > to) continue;
			if (!w.target || sameConv(w.target, target) || askedBack.has(w.id)) continue;
			const open = c.openDeferred().filter(p => p.target === w.target);
			const d = open.find(p => w.replyTo !== undefined && p.replyTo === w.replyTo) ?? open.at(-1);
			if (!d) continue;
			askedBack.add(w.id);
			if (askedBack.size > MAX_ANSWERED) askedBack.delete(askedBack.values().next().value!);
			deps.log(`the result of ${w.id} for ${w.target} was read in a turn for ${target}; ${w.target} is asked again`);
			c.deliver(`${note(w, target)}\n\n${d.text}`, { target: w.target, replyTo: d.replyTo, ...labels(d) });
		}
	}

	return { askLeftover, askBack };
}

export type DeferState = {
	deps: PromptDeps;
	deferred: Prompt[];
	links: Map<string, WorkLink>;
	receipted: Set<string>;
	receiptKey: (target: string, id?: string) => string;
	receiptedWorker: (l: WorkLink, to?: string) => boolean;
	receipt: (l: WorkLink, to?: string) => void;
	link: (id: string, to: { target: string; replyTo?: string; handedId?: string }, description?: string) => WorkLink;
	linksOf: (p: { target?: string; replyTo?: string; from?: string; handedId?: string }) => WorkLink[];
	openDeferred: () => Prompt[];
	isAnswered: (replyTo?: string) => boolean;
	tie: (l: WorkLink, p: Prompt) => void;
	save: () => void;
};

export function createDeferHelpers(s: DeferState) {
	const isCurrentSettled = (p: Prompt): boolean => Boolean(p.done || p.deferred || (!p.from && !p.handback && s.isAnswered(settledKey(p))));

	function finishDeferral(cardTo: string, waiting: Prompt[], fresh: WorkLink[], told: WorkLink[], interimText: string, steeredNew: boolean, skipReceipt: boolean): void {
		for (const l of told) for (const q of waiting) s.tie(l, q);
		if (fresh.length || skipReceipt) return void s.save();
		const heard = told.at(-1);
		const w = heard ? { id: heard.id, description: heard.description ?? "" } : s.deps.workFor?.(cardTo);
		const unowned = !heard && w ? s.links.get(w.id) : undefined;
		if (unowned && !unowned.replyTo && !unowned.handedId && !unowned.also?.length) for (const q of waiting) s.tie(unowned, q);
		const took = w?.description.trim();
		const note = took ? `백그라운드 작업으로 맡겼어요: ${took}` : "백그라운드 작업으로 맡겼어요";
		const rk = s.receiptKey(cardTo, w?.id);
		if (s.receipted.has(rk) || (heard && s.receiptedWorker(heard, cardTo))) {
			if (heard && steeredNew && !interimText) {
				const forwarded = took ? `진행 중인 작업에 전달했어요: ${took}` : "진행 중인 작업에 전달했어요";
				s.deps.log(`the answer to ${cardTo} is forwarded to running worker ${heard.id}`);
				s.deps.announce?.(cardTo, forwarded, heard.id, true);
			} else {
				s.deps.log(`the answer to ${cardTo} is deferred again to ${w ? `worker ${w.id}` : "a background worker"}; receipt already sent`);
			}
		} else {
			s.receipted.add(rk);
			if (s.receipted.size > MAX_ANSWERED) s.receipted.delete(s.receipted.values().next().value!);
			s.deps.log(`the answer to ${cardTo} is deferred to a background worker`);
			if (!interimText) s.deps.announce?.(cardTo, note, w?.id);
		}
		s.save();
	}

	function deferContinued(p: Prompt, target: string, steered: Prompt[], interimText: string, fallbackFrom: number): void {
		if (!steered.length) return;
		if (interimText && !p.from && s.deps.interim) void s.deps.interim(target, interimText);
		const waiting: Prompt[] = [];
		for (const q of steered) {
			Object.assign(q, { deferred: true, steered: false, noted: undefined, seen: undefined });
			if (!q.replyTo || !s.openDeferred().some(d => d.replyTo === q.replyTo && dispatchOf(d) === dispatchOf(q))) s.deferred.push(q);
			waiting.push(q);
		}
		const from = (p.doneAt ?? fallbackFrom) - TURN_SLACK_MS;
		const primary = waiting.find(q => q.replyTo) ?? waiting[0];
		const toTarget = primary?.target ?? target;
		for (const w of s.deps.work?.() ?? [])
			if ((w.status === "running" || w.status === "stalled") && w.startedAt >= from && (!w.target || sameConv(w.target, toTarget))) s.link(w.id, { target: toTarget, replyTo: primary?.replyTo }, w.description);
		const fresh = [...s.links.values()].filter(l => l.at >= from && !s.receiptedWorker(l, toTarget) && waiting.some(q => s.linksOf(q).includes(l)));
		for (const l of fresh) {
			for (const q of waiting) s.tie(l, q);
			s.receipt(l, target);
		}
		const told = (p.continuedTold ?? []).flatMap(id => s.links.get(id) ?? []);
		p.continuedTold = undefined;
		finishDeferral(target, waiting, fresh, told, interimText, !p.from, false);
	}

	function linkSpawnedForSettled(current: Prompt, workers: { id: string; description?: string }[], seen: Prompt[]): boolean {
		if (seen.length > 0) {
			const primary = seen.find(q => q.replyTo) ?? seen[0]!;
			const toTarget = primary.target ?? current.target!;
			for (const w of workers) {
				const l = s.link(w.id, { target: toTarget, replyTo: primary.replyTo }, w.description);
				for (const q of seen) if (q !== primary) s.tie(l, q);
			}
			return true;
		}
		if (current.steeredSent?.length) {
			for (const w of workers) s.link(w.id, { target: current.target!, replyTo: current.steeredSent.at(-1) }, w.description);
			return true;
		}
		return false;
	}

	return { isCurrentSettled, finishDeferral, deferContinued, linkSpawnedForSettled };
}
