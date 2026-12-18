import { MINUTE } from '../core/duration.ts';
import { answerLate } from '../core/interpret.ts';
import type { InboundEvent } from '../ports.ts';
import {
  advance, CONTACT, emit, endRun, graphOf, inboxAnswer, OPEN, runById, runsWhere, stateOf, transaction, triggerOf,
  type Contact, type Context, type Engine, type Run,
} from './engine.ts';
import { queuePublicReply, SEND, settleSend, type Send } from './sender.ts';

// Intake stores each event once; the Matcher then takes each person's new events, in the order they happened,
// under the person's lock: a comment may start a run, a message answers one, an echo confirms a send.

const BATCH = 100;

type Comment = Extract<InboundEvent, { kind: 'comment' }>;
type Stored = { id: number; claimed: boolean; event: InboundEvent };

/** The once-only insert, shared by webhooks and the catch-up. A message also opens Meta's 24-hour window. */
export function intake(engine: Engine, event: InboundEvent): Promise<boolean> {
  return transaction(engine, async (ctx) => {
    const contact = await ctx.row<{ id: number }>(
      `insert into contacts (account_id, platform_user_id) values ($1, $2)
       on conflict (account_id, platform_user_id) do update set platform_user_id = excluded.platform_user_id
       returning id`,
      [event.accountId, event.userId],
    );
    const stored = await ctx.changed(
      `insert into inbound_events (account_id, kind, platform_event_id, contact_id, occurred_at, received_at, payload)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (account_id, kind, platform_event_id) do nothing`,
      [event.accountId, event.kind, event.eventId, contact!.id, event.at, ctx.now, event],
    );
    if (stored && event.kind === 'message') {
      await ctx.changed('update contacts set last_inbound_at = greatest(last_inbound_at, $2) where id = $1', [contact!.id, event.at]);
    }
    return stored;
  });
}

/** The webhook receiver's call: Meta gets its 200 once this returns, so the event is stored before anything else. */
export async function receive(engine: Engine, event: InboundEvent): Promise<'stored' | 'duplicate'> {
  const stored = await intake(engine, event);
  const who = { accountId: event.accountId, userId: event.userId };
  if (!stored) emit(engine, { kind: 'duplicate_ignored', ...who, detail: { eventKind: event.kind, eventId: event.eventId } });
  else if (event.kind !== 'echo') emit(engine, { kind: event.kind === 'comment' ? 'comment_received' : 'reply_received', ...who, detail: { text: event.text } });
  return stored ? 'stored' : 'duplicate';
}

/** A person whose lock another worker holds is left to that worker, or to the next round. */
export async function matchEvents(engine: Engine): Promise<boolean> {
  const contacts = await engine.sql.rows<{ contact_id: number }>(
    `select contact_id from inbound_events where processed_at is null group by contact_id order by min(id) limit $1`,
    [BATCH],
  );
  let matched = false;
  for (const { contact_id } of contacts) if (await matchContact(engine, contact_id)) matched = true;
  return matched;
}

function matchContact(engine: Engine, contactId: number): Promise<boolean> {
  return transaction(engine, async (ctx) => {
    const contact = await ctx.row<Contact>(`${CONTACT} for update skip locked`, [contactId]);
    if (!contact) return false;
    for (let next = await nextNewEvent(ctx, contactId); next; next = await nextNewEvent(ctx, contactId)) {
      const { event } = next;
      if (event.kind === 'comment') await handleComment(ctx, contact, next.id, event);
      else if (event.kind === 'message') await handleMessage(ctx, contact, next);
      else await handleEcho(ctx, contact, event);
      await ctx.changed('update inbound_events set processed_at = $2 where id = $1', [next.id, ctx.now]);
    }
    return true;
  });
}

async function nextNewEvent(ctx: Context, contactId: number): Promise<Stored | null> {
  const found = await ctx.row<{ id: number; claimed: boolean; at: Date; payload: InboundEvent }>(
    `select id, claimed_by_run_id is not null as claimed, occurred_at as at, payload from inbound_events
      where contact_id = $1 and processed_at is null order by occurred_at, id limit 1`,
    [contactId],
  );
  return found && { id: found.id, claimed: found.claimed, event: { ...found.payload, at: found.at } };
}

// Comments

/**
 * A comment starts a run in the first live automation whose trigger matches it (Meta allows one private reply
 * per comment), if it was made after the automation went live: publishing never messages earlier commenters,
 * and Resume never answers the pause.
 */
async function handleComment(ctx: Context, contact: Contact, eventId: number, comment: Comment): Promise<void> {
  const live = await ctx.rows<{ id: number; versionId: number; liveSince: Date }>(
    `select id, published_version_id as "versionId", live_since as "liveSince" from automations
      where account_id = $1 and status = 'live' order by id`,
    [contact.accountId],
  );
  for (const automation of live) {
    if (comment.at < automation.liveSince) continue;
    const graph = await graphOf(ctx, automation.versionId);
    const { block, config } = triggerOf(graph, ctx.engine.blocks);
    const incoming = { commentId: comment.eventId, postId: comment.postId, text: comment.text, fromAccount: comment.fromAccount, isReply: comment.isReply };
    if (!block.matches(config, incoming)) continue;

    // Inserted waiting to start. Refused when the person already has an open run here (G2) or this comment a run (G1).
    const inserted = await ctx.row<{ id: number }>(
      `insert into runs (automation_id, version_id, account_id, contact_id, trigger_event_id, status, waiting_for,
                         node_id, wake_at, started_at, opened_at, updated_at)
       values ($1, $2, $3, $4, $5, 'waiting', 'start', $6, $7, $7, $7, $7)
       on conflict do nothing
       returning id`,
      [automation.id, automation.versionId, contact.accountId, contact.id, eventId, graph.start, ctx.now],
    );
    if (!inserted) return alreadyInConversation(ctx, contact, automation.id, comment);
    // Only the person's latest run in an automation may reopen: a late answer must never re-send an older run's link.
    await ctx.changed(`update runs set reopenable = false where automation_id = $1 and contact_id = $2 and reopenable`, [automation.id, contact.id]);
    ctx.note({ kind: 'run_started', accountId: contact.accountId, userId: contact.userId, runId: inserted.id, nodeId: graph.start, detail: { automationId: automation.id, text: comment.text } });
    return startRun(ctx, contact, await runById(ctx, inserted.id));
  }
}

/** [G2] The database refused a second open run for this person: the comment still gets its public reply. */
async function alreadyInConversation(ctx: Context, contact: Contact, automationId: number, comment: Comment): Promise<void> {
  const [open] = await runsWhere(ctx, `r.automation_id = $1 and r.contact_id = $2 and ${OPEN}`, [automationId, contact.id]);
  if (!open) return;
  ctx.note({ kind: 'already_in_conversation', accountId: contact.accountId, userId: contact.userId, runId: open.id, detail: { text: comment.text } });
  await queuePublicReply(ctx, contact, open, true, { commentId: comment.eventId, at: comment.at });
}

/**
 * A run's first step, from the comment that started it. Also the sweep's retry of a start that failed or waited.
 * One question at a time per person: a run that asks one waits while an older open run that asks one exists,
 * so every reply has one owner and an email given to the first is reused by the next.
 */
export async function startRun(ctx: Context, contact: Contact, run: Run): Promise<void> {
  if (await asksQuestion(ctx, run.versionId)) {
    const older = await runsWhere(ctx, `r.contact_id = $1 and r.id < $2 and ${OPEN}`, [contact.id, run.id]);
    for (const other of older) {
      if (await asksQuestion(ctx, other.versionId)) {
        await ctx.changed('update runs set wake_at = $2 where id = $1', [run.id, new Date(ctx.now.getTime() + MINUTE)]);
        return;
      }
    }
  }
  return advance(ctx, contact, run, { type: 'start', comment: { commentId: run.commentId, text: run.commentText } });
}

async function asksQuestion(ctx: Context, versionId: number): Promise<boolean> {
  return Object.values((await graphOf(ctx, versionId)).nodes).some((node) => node.type.startsWith('wait_for_reply@'));
}

// Messages

/**
 * A message from the person goes to their oldest run waiting for a reply. With none waiting, it may be a late
 * answer that reopens an ended run; otherwise it stays in the inbox for a run whose question is still being sent.
 */
async function handleMessage(ctx: Context, contact: Contact, message: Stored): Promise<void> {
  if (message.claimed) return;
  const open = await runsWhere(ctx, `r.contact_id = $1 and ${OPEN} order by r.id`, [contact.id]);
  const waiting = open.find((run) => run.waitingFor === 'reply');
  if (waiting) await replyFromInbox(ctx, contact, waiting);
  else await reopenWithLateAnswer(ctx, contact, message.id, message.event.text);
}

/** The reply takes precedence: a run waiting for one takes the oldest answer in the inbox. False when there is none. */
export async function replyFromInbox(ctx: Context, contact: Contact, run: Run): Promise<boolean> {
  const answer = await inboxAnswer(ctx, contact, run.id);
  if (!answer) return false;
  await advance(ctx, contact, run, { type: 'reply', text: answer.text }, { claimed: [answer.id] });
  return true;
}

/**
 * An answer after the run ended with its question unanswered reopens it where it stopped, keeping its history.
 * Only the person's latest run, only if the automation is unchanged and live or paused, and only if the message
 * moves the conversation on (here: it contains an email).
 */
async function reopenWithLateAnswer(ctx: Context, contact: Contact, messageId: number, text: string): Promise<void> {
  const [ended] = await runsWhere(ctx, 'r.contact_id = $1 and r.reopenable order by r.ended_at desc limit 1', [contact.id]);
  if (!ended) return;
  // A paused automation still takes the answer; its link waits for Resume like any queued send.
  const unchanged = await ctx.row(
    `select 1 from automations where id = $1 and status in ('live', 'paused') and published_version_id = $2`,
    [ended.automationId, ended.versionId],
  );
  if (!unchanged) return;
  const graph = await graphOf(ctx, ended.versionId);
  if (!movesOn(() => answerLate(graph, ctx.engine.blocks, stateOf(ended), text, { now: ctx.now, contact }))) return;

  ctx.note({ kind: 'run_reopened', accountId: ended.accountId, userId: contact.userId, runId: ended.id });
  const reopened: Run = { ...ended, status: 'waiting', waitingFor: 'reply', result: null, reopenable: false, openedAt: ctx.now };
  await advance(ctx, contact, reopened, { type: 'reply', text }, { claimed: [messageId], log: [{ nodeId: ended.nodeId, event: 'reopened' }] });
}

/** A step that throws cannot take a late answer: the run stays ended as it was. */
function movesOn(answer: () => unknown): boolean {
  try {
    return answer() !== null;
  } catch {
    return false;
  }
}

// Echoes

/**
 * Meta echoes every message the account sends. Ours: it confirms the send, by message id, or by text while
 * the id is not known yet. Anything else was typed by the owner's team, and the automation steps back.
 */
async function handleEcho(ctx: Context, contact: Contact, echo: Extract<InboundEvent, { kind: 'echo' }>): Promise<void> {
  const ours =
    (await ctx.row<Send>(`${SEND} where s.account_id = $1 and s.platform_message_id = $2`, [echo.accountId, echo.eventId])) ??
    // An attempted send to this person with exactly this text, not yet tied to a message id.
    (await ctx.row<Send>(
      `${SEND} where s.contact_id = $1 and s.attempts > 0
          and (s.status in ('queued', 'sending', 'checking', 'unknown') or (s.status = 'sent' and s.platform_message_id is null))
          and s.body->>'text' = $2 order by s.sending_at limit 1`,
      [contact.id, echo.text],
    ));
  if (ours) return settleSend(ctx, contact, ours, 'sent', { messageId: echo.eventId });

  for (const run of await runsWhere(ctx, `r.contact_id = $1 and ${OPEN} order by r.id`, [contact.id])) {
    await ctx.changed(`update sends set status = 'cancelled', settled_at = $2 where run_id = $1 and status = 'queued'`, [run.id, ctx.now]);
    await endRun(ctx, contact, run, 'taken_over');
    ctx.note({ kind: 'taken_over', accountId: run.accountId, userId: contact.userId, runId: run.id, detail: { text: echo.text } });
  }
}
