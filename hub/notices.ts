// The web notification store (facade): the importers keep `./notices.ts`; the code lives in the notices-*.ts files, and the three import-time hooks
// below stay in this order (listen for broadcasts, listen for events, then reconcile what was stored) after every module is loaded.
import { onBroadcast, onEmit } from "./events.ts";
import { feed, reconcileStored } from "./notices-store.ts";
import { laneTurnEnded } from "./notices-judging.ts";
import { DRAFT_CHANGED, settleSoon } from "./notices-drafts.ts";
export type { NoticeKind, NoticeTone, Notice, DecisionOpt, Decision } from "./notices-types.ts";
export { setLaneTitleResolver, setWatchLabelResolver, setAppResolver, setAppBlocker, setWatchSummarizer, setOrchestratorAvailable, onNoticeUnread, setConvNameResolver, onDecision, onHalfTime, onDraftRepost, onDecisionClosed, onDecisionReopened, setDraftHandled, setStoredDraft, setAppLabelResolver } from "./notices-wiring.ts";
export type { ClosedCard } from "./notices-wiring.ts";
export { repostNote, NOTICE_CAP, WATCH_KEEP, WATCH_DAYS, keepWatchNewest, needsAnswer, ANSWER_WINDOW_MS, ALERT_ANSWER_WINDOW_MS, BACKFILL_DAYS } from "./notices-rules.ts";
export type { Waits } from "./notices-rules.ts";
export { laneNameKo, conversationTitle } from "./notices-lanes.ts";
export { summary } from "./notices-read.ts";
export { activeSpaces, extractSpaceLine, isValidSpaceId, isViewing, noteActiveSpace, spaceOfReply } from "./notices-viewing.ts";
export { decisionsOf } from "./notices-decisions.ts";
export { unreadCount, answerReply, orchestratorTurnStarted, backfillNotices, readConversationNotices, markNoticesRead, resetNoticesForTest, flushNotices } from "./notices-store.ts";
export { openChoices, untouchedChoices, markJudging, keepOpen, JUDGING_MS } from "./notices-judging.ts";
export type { ListedChoice } from "./notices-judging.ts";
export { moreNotice, laterNotice, sweepQuestions, nextMorning, clockText, cardAsked, LATER_FOR } from "./notices-later.ts";
export type { CardReply } from "./notices-later.ts";
export { takeAskerNotes } from "./notices-tell.ts";
export { refreshNoticeDrafts, tagStoredApps } from "./notices-stored.ts";
export { onDraftCardRefreshed, refreshDraftFiles, syncDraftFiles, markDraftPosted, markCardsPosted, markCardShown, stampDraftCard, openDraftRefs, openDraftCards, draftCardsOf, markDraftSend, openDraftText, rewriteOpenDraft, redrawDraftCards, repostDraftCard, reviseDraftCard, setCardFingerprint, settleHandledDrafts, draftCardCounts, refreshStoredDrafts, confirmNoun, confirmGroup, reopenDraftNotices, updateDraftRecipients } from "./notices-drafts.ts";
export { settleExpiredQuestions, settleOpenDecision, answerDecision, SessionEnded, authRequested, authSettled, orchestratorAnswered, closeLaneCards, resolveNotices, ignoreNotice, unignoreNotice, reopenNotices, ownerOnlyCard } from "./notices-answers.ts";
export type { DecisionSend } from "./notices-answers.ts";
export { readNoticesByOwner } from "./notices-sources.ts";
export { laneVerified, UPDATE_NOTICE_KEY, updateAvailable, accountUsedChanged, updateResolved, resolveLedgerNoticeItem } from "./notices-signals.ts";
export { laneHasOpenCard, setViewing, readSeenMessage, dropLaneNotices, dropChannelNotices, countChannelNotices, listNotices, allNotices, openDecisionNotices, dismissedAlertAts, dismissNotice, handledNotice, undismissNotice } from "./notices-bell.ts";

onBroadcast(e => {
	if (DRAFT_CHANGED.has(String(e.kind))) settleSoon();
});

onEmit(feed);
onEmit(laneTurnEnded);

reconcileStored();
