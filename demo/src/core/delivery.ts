import { DAY, HOUR } from './duration.ts';

// Meta's delivery rules, as pure functions: which kind of message a step sends,
// by when it must leave, in what order, and whether a check found it.

export type SendKind = 'private_reply' | 'dm' | 'comment_reply';

/** Each account's send budget, at 90% of Meta's limits. Delayed, never dropped. */
export const BUDGETS: Record<SendKind | 'conversation_read', { perHour: number; burst: number }> = {
  private_reply: { perHour: 675, burst: 10 }, // Meta: 750 private replies per hour
  dm: { perHour: 324_000, burst: 90 }, // Meta: 100 per second in an open conversation
  comment_reply: { perHour: 675, burst: 10 }, // follows its private reply, so the same pace
  conversation_read: { perHour: 6_480, burst: 2 }, // Meta: 2 per second, for delivery checks
};

/** Lower is sooner: people mid-conversation, then new commenters, then public replies. */
export const PRIORITY: Record<SendKind, number> = { dm: 0, private_reply: 1, comment_reply: 2 };

export const CONFIRM_WITHIN_MS = 60_000; // no confirmation by then: read the conversation
export const STALE_SENDING_MS = 5_000; // a 'sending' mark older than this is never called
export const CALL_TIMEOUT_MS = 10_000;
export const MAX_ATTEMPTS = 2; // the original and, only if a check shows it absent, one resend
const CLOCK_MARGIN_MS = 5_000;

export interface PlannedSend {
  kind: SendKind;
  commentId: string | null;
  priority: number;
  deadline: Date;
}

/**
 * The first DM of a comment-triggered run is the private reply to that comment (once, within 7 days).
 * Any later DM needs Meta's 24-hour window, opened by the person's last message.
 */
export function planDm(run: { firstSend: boolean; commentId: string; commentAt: Date }, lastInboundAt: Date | null): PlannedSend {
  if (run.firstSend) {
    return { kind: 'private_reply', commentId: run.commentId, priority: PRIORITY.private_reply, deadline: new Date(run.commentAt.getTime() + 7 * DAY) };
  }
  const opened = lastInboundAt ?? new Date(0);
  return { kind: 'dm', commentId: null, priority: PRIORITY.dm, deadline: new Date(opened.getTime() + 24 * HOUR) };
}

export function planPublicReply(commentId: string, commentAt: Date): PlannedSend {
  return { kind: 'comment_reply', commentId, priority: PRIORITY.comment_reply, deadline: new Date(commentAt.getTime() + 7 * DAY) };
}

/** Did a message we may have sent at `sendingAt` arrive? `ours` are the account's own messages; only one sent after the attempt counts. */
export function foundInThread(text: string, sendingAt: Date, ours: readonly { text: string; at: Date }[]): boolean {
  const since = sendingAt.getTime() - CLOCK_MARGIN_MS;
  return ours.some((m) => m.text === text && m.at.getTime() >= since);
}

/** A reply counts as the answer only if sent after the question went out (with a margin for clock differences). */
export function isAnswerTo(questionSentAt: Date, replyAt: Date): boolean {
  return replyAt.getTime() >= questionSentAt.getTime() - CLOCK_MARGIN_MS;
}
