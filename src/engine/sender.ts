import { BUDGETS, CALL_TIMEOUT_MS, CONFIRM_WITHIN_MS, foundInThread, MAX_ATTEMPTS, planPublicReply, PRIORITY, STALE_SENDING_MS, type SendKind } from '../core/delivery.ts';
import { DAY } from '../core/duration.ts';
import { sendStepKey } from '../core/interpret.ts';
import { PlatformError, type ActivityKind } from '../ports.ts';
import { advance, emit, graphOf, lockContact, queueSend, runById, stepNode, transaction, triggerOf, type Contact, type Context, type Engine, type Run, type Sql } from './engine.ts';

// The Sender: a few sends per account per round, under each account's token bucket. Each send is committed as
// 'sending' before the call; its outcome settles under the person's lock. One with no answer is checked after a minute.

const ACCOUNTS_PER_ROUND = 50;
const SENDS_PER_ACCOUNT_PER_ROUND = 10;
const CHECKS_PER_ROUND = 20;
const TEMPORARY_BACKOFF_MS = 30_000;
// Held until the customer reconnects. After 7 days every held send is past its Meta deadline anyway.
const AUTH_HOLD_MS = 7 * DAY;

type SendStatus = 'queued' | 'sending' | 'checking' | 'sent' | 'failed' | 'unknown' | 'expired' | 'cancelled';

export interface Send {
  id: number;
  runId: number;
  accountId: number;
  contactId: number;
  userId: string;
  kind: SendKind;
  stepKey: string;
  commentId: string | null;
  text: string;
  status: SendStatus;
  attempts: number;
  sendingAt: Date | null;
}

export const SEND = `
  select s.id, s.run_id as "runId", s.account_id as "accountId", s.contact_id as "contactId", c.platform_user_id as "userId",
         s.kind, s.step_key as "stepKey", s.comment_id as "commentId", s.body->>'text' as text, s.status, s.attempts,
         s.sending_at as "sendingAt"
    from sends s join contacts c on c.id = s.contact_id`;

// Only sends of a live automation go out: a paused one's wait.
const OF_LIVE_AUTOMATION = `
    join runs r        on r.id = s.run_id
    join automations a on a.id = r.automation_id and a.status = 'live'`;

// A send ready to go at $1: queued, inside its deadline, outside any back-off.
const READY = `s.status = 'queued' and (s.not_before is null or s.not_before <= $1) and s.deadline > $1`;

// Tokens refill continuously at per_hour, up to burst ($1 is the engine's clock).
const AVAILABLE = 'least(b.burst, b.tokens + greatest(0, extract(epoch from $1::timestamptz - b.refilled_at)) * b.per_hour / 3600)';

/** One atomic update on the account's budget row: false means no ticket, so the caller waits. */
export function takeTicket(ctx: Context, accountId: number, kind: keyof typeof BUDGETS): Promise<boolean> {
  return ctx.changed(
    `update send_budgets b set tokens = ${AVAILABLE} - 1, refilled_at = $1 where account_id = $2 and kind = $3 and ${AVAILABLE} >= 1`,
    [ctx.now, accountId, kind],
  );
}

export function breaker(sql: Sql, accountId: number, now: Date): Promise<{ reason: string; until: Date } | null> {
  return sql.row(
    `select breaker_reason as reason, breaker_open_until as until from social_accounts where id = $1 and breaker_open_until > $2`,
    [accountId, now],
  );
}

/** Accounts with ready sends and a closed breaker, the one served longest ago first, so a busy account never delays another. */
export async function sendDue(engine: Engine): Promise<boolean> {
  const accounts = await engine.sql.rows<{ id: number }>(
    `select sa.id from social_accounts sa
      where (sa.breaker_open_until is null or sa.breaker_open_until <= $1)
        and exists (select 1 from sends s ${OF_LIVE_AUTOMATION} where s.account_id = sa.id and ${READY})
      order by (select max(b.refilled_at) from send_budgets b where b.account_id = sa.id), sa.id
      limit $2`,
    [engine.clock.now(), ACCOUNTS_PER_ROUND],
  );
  let sent = false;
  for (const { id } of accounts) {
    for (let n = 0; n < SENDS_PER_ACCOUNT_PER_ROUND && (await sendNext(engine, id)); n++) sent = true;
  }
  return sent;
}

async function sendNext(engine: Engine, accountId: number): Promise<boolean> {
  // Measured from before the commit: a worker frozen while committing must not call late.
  const recordedAt = performance.now();
  // Written down as 'sending', with its ticket taken, before the call: after a crash we know it may have gone out.
  const send = await transaction(engine, async (ctx) => {
    // A refusal earlier in this round may have opened the account's breaker: its other sends wait too.
    if (await breaker(ctx, accountId, ctx.now)) return null;
    const next = await nextSend(ctx, accountId);
    if (!next || !(await takeTicket(ctx, accountId, next.kind))) return null;
    await ctx.changed(`update sends set status = 'sending', sending_at = $2, attempts = attempts + 1 where id = $1 and status = 'queued'`, [next.id, ctx.now]);
    ctx.note({ kind: 'send_recorded', accountId, userId: next.userId, runId: next.runId, nodeId: stepNode(next.stepKey), detail: { sendKind: next.kind, text: next.text } });
    return next;
  });
  if (!send) return false;
  engine.calling.add(send.id);
  try {
    await call(engine, send, recordedAt);
  } finally {
    engine.calling.delete(send.id);
  }
  return true;
}

/**
 * Locks the account's next send of a live automation, among the kinds with a ticket: any due within the hour, by
 * deadline; otherwise the first kind with a ready send, in priority order, by deadline. Two picks, one index each.
 */
async function nextSend(ctx: Context, accountId: number): Promise<Send | null> {
  const withTickets = await ctx.rows<{ kind: SendKind }>(
    `select kind from send_budgets b where account_id = $2 and kind <> 'conversation_read' and ${AVAILABLE} >= 1`,
    [ctx.now, accountId],
  );
  const kinds = withTickets.map((b) => b.kind).sort((a, b) => PRIORITY[a] - PRIORITY[b]);
  const pick = (ofKinds: SendKind[], window: '<' | '>=') =>
    ctx.row<Send>(
      `${SEND} ${OF_LIVE_AUTOMATION}
        where ${READY} and s.account_id = $2 and s.kind = any($3) and s.deadline ${window} $1::timestamptz + interval '1 hour'
        order by s.deadline limit 1 for update of s skip locked`,
      [ctx.now, accountId, ofKinds],
    );
  const dueSoon = await pick(kinds, '<');
  if (dueSoon) return dueSoon;
  for (const kind of kinds) {
    const next = await pick([kind], '>=');
    if (next) return next;
  }
  return null;
}

async function call(engine: Engine, send: Send, recordedAt: number): Promise<void> {
  // Only the worker that recorded the send calls, so its own elapsed time is the mark's age. One that froze
  // since must not call late: by the one-minute check, no call of ours may still be starting.
  if (performance.now() - recordedAt > STALE_SENDING_MS) return;
  let messageId: string;
  try {
    const message = { accountId: send.accountId, kind: send.kind, userId: send.userId, text: send.text, ...(send.commentId && { commentId: send.commentId }) };
    ({ messageId } = await withTimeout(engine.platform.send(message), CALL_TIMEOUT_MS));
  } catch (error) {
    if (error instanceof PlatformError) return refused(engine, send, error);
    // A timeout, a dropped connection, a crash: it may have gone out. It stays 'sending' until confirmed or checked.
    emit(engine, { kind: 'send_unconfirmed', accountId: send.accountId, userId: send.userId, runId: send.runId, nodeId: stepNode(send.stepKey), detail: { sendKind: send.kind, text: send.text, error: String(error) } });
    return;
  }
  await settleUnderLock(engine, send, 'sent', { messageId });
}

async function refused(engine: Engine, send: Send, error: PlatformError): Promise<void> {
  const who = { accountId: send.accountId, userId: send.userId, runId: send.runId };
  // A temporary refusal: queued again after `notBefore`, without using up the attempt.
  const retryLater = (ctx: Context, notBefore: Date) =>
    ctx.changed(`update sends set status = 'queued', not_before = $2, attempts = attempts - 1 where id = $1 and status = 'sending'`, [send.id, notBefore]);
  const openBreaker = (ctx: Context, reason: string, until: Date) =>
    ctx.changed('update social_accounts set breaker_open_until = $2, breaker_reason = $3 where id = $1', [send.accountId, until, reason]);
  switch (error.kind) {
    case 'already_replied': // Meta allows one private reply per comment: an earlier attempt of ours got through.
      return settleUnderLock(engine, send, 'sent');
    case 'permanent':
      return settleUnderLock(engine, send, 'failed', { errorCode: error.message });
    case 'temporary':
      return transaction(engine, async (ctx) => {
        const until = new Date(ctx.now.getTime() + (error.retryAfterMs ?? TEMPORARY_BACKOFF_MS));
        await retryLater(ctx, until);
        if (error.retryAfterMs === undefined) return;
        await openBreaker(ctx, 'rate_limited', until);
        ctx.note({ kind: 'rate_limited', ...who, detail: { until } });
      });
    case 'auth':
      return transaction(engine, async (ctx) => {
        await retryLater(ctx, ctx.now);
        await openBreaker(ctx, 'token_expired', new Date(ctx.now.getTime() + AUTH_HOLD_MS));
        ctx.note({ kind: 'breaker_opened', ...who, detail: { reason: 'token_expired' } });
      });
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Settling

type Outcome = 'sent' | 'failed' | 'unknown' | 'expired';

const SETTLES_FROM: Record<Outcome, SendStatus[]> = {
  // Any proof that it arrived settles it, even after a check queued a resend or could not tell.
  sent: ['queued', 'sending', 'checking', 'unknown'],
  failed: ['sending', 'checking'],
  unknown: ['checking'],
  expired: ['queued'],
};

const NOTE: Record<Outcome, ActivityKind | null> = { sent: 'sent', failed: 'send_failed', expired: 'send_expired', unknown: null };

/**
 * A send's outcome is known, or known to be unknowable. Under the person's lock: record it once, move on the
 * run that waits for it, and after the first DM queue the public reply.
 */
export async function settleSend(ctx: Context, contact: Contact, send: Send, outcome: Outcome, detail: { messageId?: string; errorCode?: string } = {}): Promise<void> {
  const settled = await ctx.changed(
    `update sends set status = $3, settled_at = $6,
                      platform_message_id = coalesce($4, platform_message_id), error_code = coalesce($5, error_code)
      where id = $1 and status = any($2)`,
    [send.id, SETTLES_FROM[outcome], outcome, detail.messageId ?? null, detail.errorCode ?? null, ctx.now],
  );
  if (!settled) return; // it already settled
  const note = NOTE[outcome];
  if (note) ctx.note({ kind: note, accountId: send.accountId, userId: contact.userId, runId: send.runId, nodeId: stepNode(send.stepKey), detail: { sendKind: send.kind, text: send.text } });

  // An unconfirmed send counts as sent: the run carries on, since a reply would prove it arrived.
  const delivered = outcome === 'sent' || outcome === 'unknown';
  const run = await runById(ctx, send.runId);
  if (run.waitingFor === 'send' && sendStepKey(run) === send.stepKey) {
    const log = outcome === 'unknown' ? [{ nodeId: run.nodeId, event: 'sent_unconfirmed' }] : [];
    await advance(ctx, contact, run, { type: delivered ? 'sent' : 'not_delivered' }, { log });
  }
  // No public "Sent you a DM!" under a conversation the team took over.
  if (send.kind === 'private_reply' && run.result !== 'taken_over') await queuePublicReply(ctx, contact, run, delivered);
}

export function settleUnderLock(engine: Engine, send: Send, outcome: Outcome, detail: { messageId?: string; errorCode?: string } = {}): Promise<void> {
  return transaction(engine, async (ctx) => settleSend(ctx, await lockContact(ctx, send.contactId), send, outcome, detail));
}

/** The public reply under a comment, queued once its first DM settles: late during a backlog, but never false. */
export async function queuePublicReply(ctx: Context, contact: Contact, run: Run, dmDelivered: boolean, comment = { commentId: run.commentId, at: run.commentAt }): Promise<void> {
  const { block, config } = triggerOf(await graphOf(ctx, run.versionId), ctx.engine.blocks);
  const text = block.publicReply(config, { commentId: comment.commentId, dmDelivered });
  if (text === null) return;
  const send = { runId: run.id, accountId: run.accountId, contactId: contact.id, stepKey: `public_reply:${comment.commentId}`, text, ...planPublicReply(comment.commentId, comment.at), status: 'queued' as const };
  if (await queueSend(ctx, send)) {
    ctx.note({ kind: 'send_queued', accountId: run.accountId, userId: contact.userId, runId: run.id, detail: { sendKind: send.kind, text } });
  }
}

// The delivery check

/**
 * A send with no confirmation within a minute: read the conversation (or the comment's replies).
 * There: sent. Clearly absent: sent once more, and never a third time. Unreadable: 'unknown', never resent.
 */
export async function checkUnconfirmed(engine: Engine): Promise<boolean> {
  const sentBefore = new Date(engine.clock.now().getTime() - CONFIRM_WITHIN_MS);
  const sends = await engine.sql.rows<Send>(
    `${SEND} where s.status in ('sending', 'checking') and s.sending_at < $1 order by s.sending_at limit $2`,
    [sentBefore, CHECKS_PER_ROUND],
  );
  let checked = false;
  for (const send of sends) {
    // Our own call is still waiting for its answer. With a real clock that cannot outlast the minute (the call
    // times out first); with the demo's fast clock it can, and reading now could resend a message on its way.
    if (engine.calling.has(send.id)) continue;
    if (await check(engine, send, sentBefore)) checked = true;
  }
  return checked;
}

async function check(engine: Engine, send: Send, sentBefore: Date): Promise<boolean> {
  // Claimed for the check, unless a newer attempt started since it was found.
  const claimed = await transaction(engine, async (ctx) =>
    (await takeTicket(ctx, send.accountId, 'conversation_read')) &&
    (await ctx.changed(`update sends set status = 'checking' where id = $1 and status in ('sending', 'checking') and sending_at < $2`, [send.id, sentBefore])),
  );
  if (!claimed) return false;

  let found: boolean | null;
  try {
    found = foundInThread(send.text, send.sendingAt!, await ours(engine, send));
  } catch {
    found = null;
  }

  await transaction(engine, async (ctx) => {
    const contact = await lockContact(ctx, send.contactId);
    const who = { accountId: send.accountId, userId: contact.userId, runId: send.runId, nodeId: stepNode(send.stepKey) };
    const detail = { sendKind: send.kind, text: send.text };
    ctx.note({ kind: 'send_checked', ...who, detail: { ...detail, check: found === null ? 'unclear' : found ? 'found' : 'missing' } });
    if (found === null) return settleSend(ctx, contact, send, 'unknown');
    if (found) return settleSend(ctx, contact, send, 'sent');
    if (send.attempts >= MAX_ATTEMPTS) return settleSend(ctx, contact, send, 'failed', { errorCode: 'missing after a resend' });
    // Absent: queued for its second and last attempt.
    if (await ctx.changed(`update sends set status = 'queued', not_before = null where id = $1 and status = 'checking'`, [send.id])) {
      ctx.note({ kind: 'send_resent', ...who, detail });
    }
  });
  return true;
}

/** What the account itself posted where this send should be. */
async function ours(engine: Engine, send: Send): Promise<{ text: string; at: Date }[]> {
  if (send.kind === 'comment_reply') return engine.platform.readCommentReplies(send.accountId, send.commentId!);
  const thread = await engine.platform.readConversation(send.accountId, send.userId);
  return thread.filter((message) => message.from === 'account');
}
