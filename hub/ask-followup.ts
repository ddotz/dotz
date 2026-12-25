import { boundedSet } from "./bounded.ts";
import type { ListedChoice } from "./notices.ts";
import type { OwnerSaid } from "./notices-types.ts";

type Asked = { key: string; refs: string[]; listed: ListedChoice[]; said?: OwnerSaid };
type Following = Asked & { prompt: string };
type Deps = {
	untouched: (listed: readonly ListedChoice[]) => ListedChoice[];
	waiting: (key: string, target: string) => string[];
	followUp: (key: string, target: string, titles: string[]) => string;
	judging: (listed: readonly ListedChoice[], said: OwnerSaid) => void;
	keptOpen: (listed: readonly ListedChoice[], at: string) => void;
	optionLabels?: (cardId: string) => readonly string[];
	log: (message: string) => void;
};

const PHATIC_ACK =
	/^(?:고마워(?:요)?|감사(?:해|해요|합니다|드려요)?|알겠(?:어|어요|습니다)|확인(?:했어|했어요|했습니다|요)?|ㅇㅇ|ㅇㅋ|ㅋㅋ+|ㅎㅎ+|네+|예+|응+|어+|오케이|좋아(?:요)?|수고(?:했어|했어요|하셨어요)?|ok(?:ay)?|thanks|thank\s+you|thx|ty|got\s+it|roger|ack|kk?)\s*[.!~❤️👍]*$/i;
const CHOICE_SIGNAL = /^\s*[1-9]\s*[.)]?\s*$|(?:^|[\s(])[1-9]\s*(?:번|\)|으로|로|할게|하자|해줘|해요|선택|가자|고르|쪽)|(?:첫\s*번째|두\s*번째|세\s*번째|네\s*번째|전부|둘\s*다|셋\s*다|그대로|취소|보류|스킵|넘어가|안\s*할|안\s*함|하지\s*마|이대로|반영하자|적용하자|진행하자|진행해|보내줘|보내기|고치기|말고|만\s*(?:반영|적용|가져|해|하자|쓰|넣))/i;
const NEW_TOPIC_LEAD = /^(?:오늘|내일|어제|지금|방금|혹시|그나저나|그런데|그리고|뭐|어디|언제|누가|왜|어떻게|알려줘|찾아줘|확인해줘|검색해줘|보여줘|날씨|점심|저녁)(?=$|[\s,.!?])/;
const CARD_STOPWORDS = new Set([
	"무엇", "무엇을", "할까요", "어떻게", "어느", "어떤", "이거", "그거", "저거", "이것", "그것", "방식",
	"그쪽", "이쪽", "저쪽", "지금", "오늘", "내일", "정도", "하나", "있을", "없을", "하는", "되는",
	"what", "which", "should", "would", "could", "this", "that", "with", "from", "option", "choice",
]);
const WORD_RE = /[\uAC00-\uD7A3]{2,}|[a-z0-9]{2,}/gi;

function cardTokens(text: string): Set<string> {
	const out = new Set<string>();
	for (const m of text.toLowerCase().matchAll(WORD_RE)) {
		const w = m[0];
		if (CARD_STOPWORDS.has(w)) continue;
		out.add(w);
		if (/^[\uAC00-\uD7A3]{3,}$/.test(w)) {
			const stem = w.replace(/(?:을|를|이|가|은|는|에|에서|으로|로|와|과|만|도|의|까지|부터)$/, "");
			if (stem.length >= 2 && !CARD_STOPWORDS.has(stem)) out.add(stem);
		}
	}
	return out;
}

export function isCardRelevant(text: string, card: Pick<ListedChoice, "title">, optionLabels: readonly string[] = []): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;
	if (PHATIC_ACK.test(trimmed)) return false;
	if (CHOICE_SIGNAL.test(trimmed)) return true;
	if (trimmed.length <= 24 && !/[?？]\s*$/.test(trimmed) && !NEW_TOPIC_LEAD.test(trimmed)) return true;
	const msgTokens = cardTokens(trimmed);
	if (!msgTokens.size) return false;
	const targetTokens = cardTokens([card.title, ...optionLabels].join(" "));
	for (const t of msgTokens) if (targetTokens.has(t)) return true;
	return false;
}

export function createAskFollowup(deps: Deps) {
	const pending = new Map<string, Asked>();
	const following = new Map<string, Following>();
	const seenPairs = boundedSet<string>(500);
	const msgIdOf = (a: Asked): string => a.refs[0] ?? a.said?.ts ?? "";
	const pairKey = (cardId: string, msgId: string): string => `${cardId}\0${msgId}`;
	const settle = (a: Asked): void => {
		if (a.said) deps.keptOpen(deps.untouched(a.listed), a.said.ts);
	};
	return {
		asked(target: string, a: Asked): void {
			const waiting = deps.waiting(a.key, target);
			if (!a.listed.length || !a.refs.some(r => waiting.includes(r))) return;
			const msgId = msgIdOf(a);
			const relevant = a.said
				? a.listed.filter(q => !(msgId && seenPairs.has(pairKey(q.id, msgId))) && isCardRelevant(a.said!.text, q, deps.optionLabels?.(q.id)))
				: a.listed.filter(q => !(msgId && seenPairs.has(pairKey(q.id, msgId))));
			if (!relevant.length) return;
			const filtered: Asked = { ...a, listed: relevant };
			const prev = pending.get(target);
			if (prev) settle(prev);
			pending.set(target, filtered);
			if (filtered.said) deps.judging(filtered.listed, filtered.said);
		},
		forget(target: string): void {
			const p = pending.get(target), f = following.get(target);
			pending.delete(target);
			following.delete(target);
			if (p) settle(p);
			if (f) settle(f);
		},
		turnEnded(key: string, prompt?: string): void {
			for (const [target, a] of following) {
				if (a.key !== key || !prompt?.includes(a.prompt)) continue;
				following.delete(target);
				settle(a);
			}
			for (const [target, a] of pending) {
				if (a.key !== key) continue;
				const waiting = deps.waiting(key, target);
				if (a.refs.some(r => waiting.includes(r))) continue;
				pending.delete(target);
				const open = deps.untouched(a.listed);
				if (open.length < a.listed.length) {
					settle(a);
					continue;
				}
				const msgId = msgIdOf(a);
				const fresh = msgId ? open.filter(q => !seenPairs.has(pairKey(q.id, msgId))) : open;
				if (!fresh.length) {
					settle(a);
					continue;
				}
				if (msgId) for (const q of fresh) seenPairs.add(pairKey(q.id, msgId));
				deps.log(`turn of ${key} closed none of the ${fresh.length} open question(s) its message in ${target} went in with; asking once`);
				const prevFollowing = following.get(target);
				if (prevFollowing) settle(prevFollowing);
				following.set(target, { ...a, listed: fresh, prompt: deps.followUp(key, target, fresh.map(q => q.title)) });
			}
		},
	};
}
