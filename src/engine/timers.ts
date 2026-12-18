import { isAnswerTo } from '../core/delivery.ts';
import { DAY } from '../core/duration.ts';
import { sendStepKey } from '../core/interpret.ts';
import type { InboundEvent, ThreadMessage } from '../ports.ts';
import { advance, emit, lockContact, questionSentAt, runById, saveRun, transaction, type Contact, type Context, type Engine, type Run } from './engine.ts';
import { intake, replyFromInbox, startRun } from './matcher.ts';
import { SEND, settleUnderLock, takeTicket, type Send } from './sender.ts';

// Everything time sets off: due runs (the reply timeout, a start or a send outcome to retry), sends past their
// Meta deadline, and the catch-up for comments whose webhook never came.

const BATCH = 50;
const CATCH_UP_EVERY_MS = 10 * 60_000;
const CATCH_UP_REACH_MS = 7 * DAY; // Meta's private-reply window: an older comment can no longer be answered

const WAKE_FOR_SEND: Partial<Record<Send['status'], 'sent' | 'not_delivered'>> = { sent: 'sent', unknown: 'sent', failed: 'not_delivered', expired: 'not_delivered' };

interface DueRun {
  id: number;
  contactId: number;
  accountId: number;
  userId: string;
  waitingFor: 'start' | 'send' | 'reply';
  stepSeq: number;
}

/**
 * The sweep over runs.wake_at: the only copy of every timer. A run that moved on since it was found
 * (its step_seq changed) is left alone, so a doubled or late wake-up does nothing.
 */
export async function wakeDueRuns(engine: Engine): Promise<boolean> {
  const due = await engine.sql.rows<DueRun>(
    `select r.id, r.contact_id as "contactId", r.account_id as "accountId", c.platform_user_id as "userId",
            r.waiting_for as "waitingFor", r.step_seq as "stepSeq"
       from runs r join contacts c on c.id = r.contact_id
      where r.status = 'waiting' and r.wake_at <= $1
      order by r.wake_at limit $2`,
    [engine.clock.now(), BATCH],
  );
  let progressed = false;
  for (const run of due) if (await wake(engine, run)) progressed = true;
  return progressed;
}

/** A queued send whose Meta deadline passed is never attempted: it expires, and its step takes not_delivered. */
export async function expireOverdueSends(engine: Engine): Promise<boolean> {
  const overdue = await engine.sql.rows<Send>(`${SEND} where s.status = 'queued' and s.deadline <= $1 order by s.deadline limit $2`, [engine.clock.now(), BATCH]);
  for (const send of overdue) await settleUnderLock(engine, send, 'expired');
  return overdue.length > 0;
}

async function wake(engine: Engine, due: DueRun): Promise<boolean> {
  if (due.waitingFor === 'reply') return replyOrTimeout(engine, due);
  await whereLeft(engine, due, (ctx, contact, run) => (due.waitingFor === 'start' ? startRun(ctx, contact, run) : resumeSendWait(ctx, contact, run)));
  return true;
}

/** Runs `work` under the person's lock, unless the run has moved on since the sweep found it. */
function whereLeft<T>(engine: Engine, due: DueRun, work: (ctx: Context, contact: Contact, run: Run) => Promise<T>): Promise<T | 'moved_on'> {
  return transaction(engine, async (ctx) => {
    const contact = await lockContact(ctx, due.contactId);
    const run = await runById(ctx, due.id);
    if (run.stepSeq !== due.stepSeq || run.status !== 'waiting') return 'moved_on';
    return work(ctx, contact, run);
  });
}

/**
 * The reply beats the timeout. First the inbox, under the lock. Then, before ending as no_reply, one read of
 * the conversation outside any transaction: a reply whose webhook was lost goes through intake like any other.
 */
async function replyOrTimeout(engine: Engine, due: DueRun): Promise<boolean> {
  const seen = await whereLeft(engine, due, async (ctx, contact, run) =>
    (await replyFromInbox(ctx, contact, run)) ? ('answered' as const) : { askedAt: await questionSentAt(ctx, run.id) },
  );
  if (typeof seen === 'string') return true;
  if (seen.askedAt) {
    if (!(await transaction(engine, (ctx) => takeTicket(ctx, due.accountId, 'conversation_read')))) return false;
    await recoverLostReplies(engine, due, seen.askedAt);
  }
  await whereLeft(engine, due, async (ctx, contact, run) => {
    if (!(await replyFromInbox(ctx, contact, run))) await advance(ctx, contact, run, { type: 'timeout' });
  });
  return true;
}

async function recoverLostReplies(engine: Engine, due: DueRun, askedAt: Date): Promise<void> {
  let thread: ThreadMessage[];
  try {
    thread = await engine.platform.readConversation(due.accountId, due.userId);
  } catch {
    return; // unreadable: the timeout goes ahead on what we know
  }
  for (const message of thread) {
    if (message.from !== 'person' || !isAnswerTo(askedAt, message.at)) continue;
    const event = { kind: 'message' as const, accountId: due.accountId, eventId: message.messageId, userId: due.userId, text: message.text, at: message.at };
    if (await intake(engine, event)) {
      emit(engine, { kind: 'reply_received', accountId: due.accountId, userId: due.userId, runId: due.id, detail: { text: message.text, recovered: true } });
    }
  }
}

/** A run that failed on its send's outcome is retried from the send's row; one still in flight waits for its settlement. */
async function resumeSendWait(ctx: Context, contact: Contact, run: Run): Promise<void> {
  const send = await ctx.row<{ status: Send['status'] }>('select status from sends where run_id = $1 and step_key = $2', [run.id, sendStepKey(run)]);
  const wake = send && WAKE_FOR_SEND[send.status];
  if (wake) await advance(ctx, contact, run, { type: wake });
  else await saveRun(ctx, { ...run, wakeAt: null }, []);
}

/**
 * Meta sometimes never delivers a comment webhook. Every 10 minutes, the comments on accounts with a live
 * automation go through the same once-only intake, so a late webhook and the catch-up never both start a run.
 */
export function catchUp(engine: Engine): () => Promise<boolean> {
  let lastRun: number | null = null;
  return async () => {
    const now = engine.clock.now().getTime();
    if (lastRun !== null && now - lastRun < CATCH_UP_EVERY_MS) return false;
    lastRun = now;
    let found = false;
    // The earliest comment any live automation of the account may act on.
    const accounts = await engine.sql.rows<{ accountId: number; liveSince: Date }>(
      `select account_id as "accountId", min(live_since) as "liveSince" from automations where status = 'live' group by account_id order by account_id`,
    );
    for (const { accountId, liveSince } of accounts) {
      let comments: InboundEvent[];
      try {
        comments = await engine.platform.recentComments(accountId, new Date(Math.max(liveSince.getTime(), now - CATCH_UP_REACH_MS)));
      } catch {
        continue; // the next round reads again
      }
      const unseen = await engine.sql.rows<{ event_id: string }>(
        `select event_id from unnest($2::text[]) as event_id
          where not exists (select 1 from inbound_events where account_id = $1 and kind = 'comment' and platform_event_id = event_id)`,
        [accountId, comments.map((c) => c.eventId)],
      );
      const unseenIds = new Set(unseen.map((u) => u.event_id));
      for (const comment of comments.filter((c) => unseenIds.has(c.eventId))) {
        if (!(await intake(engine, comment))) continue;
        found = true;
        emit(engine, { kind: 'catch_up_found', accountId, userId: comment.userId, detail: { text: comment.text } });
      }
    }
    return found;
  };
}
