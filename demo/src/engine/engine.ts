import pg from 'pg';
import { isTrigger, type TriggerBlock } from '../core/blocks/block.ts';
import type { Blocks } from '../core/blocks/index.ts';
import { isAnswerTo, planDm, type PlannedSend } from '../core/delivery.ts';
import { nodeOf, type Graph } from '../core/graph.ts';
import { blockOf, interpret, type Decision, type RunState, type StepLog, type Wake } from '../core/interpret.ts';
import type { ActivityEvent, ActivityKind, ActivitySink, Clock, Platform } from '../ports.ts';

// The engine's shared ground: its transactions, and advance(), the one function that moves a run.
// Every time written comes from the engine's clock as a parameter, so a fake clock drives everything in tests.

// Ids are bigint in the schema and stay far below 2^53, so the engine sees plain numbers.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export function sqlOn(db: Pick<pg.Pool, 'query'>) {
  const rows = async <T>(text: string, params: unknown[] = []) => (await db.query(text, params)).rows as T[];
  return {
    rows,
    row: async <T>(text: string, params?: unknown[]) => (await rows<T>(text, params))[0] ?? null,
    /** True when the statement changed (or returned) a row. */
    changed: async (text: string, params: unknown[] = []) => ((await db.query(text, params)).rowCount ?? 0) > 0,
  };
}

export type Sql = ReturnType<typeof sqlOn>;

export interface Engine {
  pool: pg.Pool;
  sql: Sql; // reads outside any transaction, each seeing what is committed: the workers poll with these
  platform: Platform;
  clock: Clock;
  activity: ActivitySink;
  blocks: Blocks;
  graphs: Map<number, Graph>; // by version id: versions never change, so they are cached for good
  calling: Set<number>; // ids of the sends this worker is calling the platform for right now
}

/** One transaction: its queries, one clock reading, and notes that reach the activity feed only if it commits. */
export interface Context extends Sql {
  engine: Engine;
  now: Date;
  note(event: Omit<ActivityEvent, 'at'>): void;
}

/** A transaction lost a race for a lock (timeout, deadlock): nothing was written and the work can simply run again. */
export class Busy extends Error {}
const BUSY = new Set(['55P03', '40P01', '40001']); // lock_not_available, deadlock_detected, serialization_failure

/** One short transaction. Never wrap a platform call in it. */
export async function transaction<T>(engine: Engine, work: (ctx: Context) => Promise<T>): Promise<T> {
  const now = engine.clock.now();
  const notes: ActivityEvent[] = [];
  const client = await engine.pool.connect();
  let result: T;
  try {
    await client.query(`begin; set local lock_timeout = '2s'`);
    result = await work({ ...sqlOn(client), engine, now, note: (event) => notes.push({ ...event, at: now }) });
    await client.query('commit');
    client.release();
  } catch (error) {
    await client.query('rollback').then(() => client.release(), () => client.release(true));
    throw BUSY.has((error as { code?: string }).code ?? '') ? new Busy((error as Error).message) : error;
  }
  for (const event of notes) engine.activity.emit(event);
  return result;
}

/** For work outside any transaction (a platform call): emitted at once. */
export function emit(engine: Engine, event: Omit<ActivityEvent, 'at'>): void {
  engine.activity.emit({ ...event, at: engine.clock.now() });
}

export async function graphOf({ engine, row }: Context, versionId: number): Promise<Graph> {
  let graph = engine.graphs.get(versionId);
  if (!graph) {
    graph = (await row<{ graph: Graph }>('select graph from automation_versions where id = $1', [versionId]))!.graph;
    engine.graphs.set(versionId, graph);
  }
  return graph;
}

export function triggerOf(graph: Graph, blocks: Blocks): { block: TriggerBlock; config: unknown } {
  const node = nodeOf(graph, graph.start);
  const block = blockOf(blocks, node.type);
  if (!isTrigger(block)) throw new Error(`start step "${graph.start}" is not a trigger`);
  return { block, config: block.config.parse(node.config) };
}

// The person and their runs.

export interface Contact {
  id: number;
  accountId: number;
  userId: string;
  email: string | null;
  lastInboundAt: Date | null;
}

export const CONTACT = `
  select id, account_id as "accountId", platform_user_id as "userId", email, last_inbound_at as "lastInboundAt"
    from contacts where id = $1`;

/** The per-person lock: every change to this person's runs and sends happens under it. */
export async function lockContact(ctx: Context, contactId: number): Promise<Contact> {
  return (await ctx.row<Contact>(`${CONTACT} for update`, [contactId]))!;
}

export interface Run extends Omit<RunState, 'waitingFor'> {
  id: number;
  automationId: number;
  versionId: number;
  accountId: number;
  contactId: number;
  waitingFor: 'start' | 'send' | 'reply' | null; // start: inserted, its first step not taken yet
  errorCode: string | null;
  failures: number;
  stepSeq: number;
  openedAt: Date;
  commentId: string; // the comment that started it
  commentText: string;
  commentAt: Date;
}

const RUN = `
  select r.id, r.automation_id as "automationId", r.version_id as "versionId", r.account_id as "accountId",
         r.contact_id as "contactId", r.status, r.waiting_for as "waitingFor", r.node_id as "nodeId", r.wake_at as "wakeAt",
         r.visits, r.context as outputs, r.result, r.reopenable, r.error_code as "errorCode", r.failures,
         r.step_seq as "stepSeq", r.opened_at as "openedAt",
         e.platform_event_id as "commentId", e.payload->>'text' as "commentText", e.occurred_at as "commentAt"
    from runs r join inbound_events e on e.id = r.trigger_event_id`;

/** The graph step a send belongs to: 'ask#1' -> 'ask'. A public reply belongs to the trigger, and has none. */
export function stepNode(stepKey: string): string | undefined {
  return stepKey.includes('#') ? stepKey.split('#')[0] : undefined;
}

export const OPEN = `r.status in ('running', 'waiting')`;

export function runsWhere(sql: Sql, where: string, params: unknown[]): Promise<Run[]> {
  return sql.rows<Run>(`${RUN} where ${where}`, params);
}

export async function runById(sql: Sql, runId: number): Promise<Run> {
  return (await runsWhere(sql, 'r.id = $1', [runId]))[0]!;
}

/** Writes the run's state, adds the log to its history and moves step_seq on by one per line. */
export async function saveRun(ctx: Context, run: Run, log: StepLog[]): Promise<void> {
  const saved = await ctx.row<{ step_seq: number }>(
    `update runs set status = $2, waiting_for = $3, node_id = $4, wake_at = $5, visits = $6, context = $7, result = $8,
                     reopenable = $9, error_code = $10, failures = $11, opened_at = $12, updated_at = $13,
                     ended_at = case when $2 = 'ended' then $13::timestamptz end,
                     step_seq = step_seq + $14
      where id = $1
      returning step_seq`,
    [run.id, run.status, run.waitingFor, run.nodeId, run.wakeAt, run.visits, run.outputs, run.result,
      run.reopenable, run.errorCode, run.failures, run.openedAt, ctx.now, log.length],
  );
  if (log.length === 0) return;
  await ctx.changed(
    `insert into run_steps (run_id, seq, node_id, event, at)
     select $1, $2 + line.n, line.node_id, line.event, $5
       from unnest($3::text[], $4::text[]) with ordinality as line(node_id, event, n)`,
    [run.id, saved!.step_seq - log.length, log.map((l) => l.nodeId), log.map((l) => l.event), ctx.now],
  );
}

/** Ends an open run with a result the engine sets ('taken_over', 'error'). */
export async function endRun(ctx: Context, contact: Contact, run: Run, result: string, errorCode: string | null = null): Promise<void> {
  const ended: Run = { ...run, status: 'ended', waitingFor: null, wakeAt: null, result, errorCode, reopenable: false };
  await saveRun(ctx, ended, [{ nodeId: run.nodeId, event: `result:${result}` }]);
  ctx.note({ kind: 'run_ended', accountId: run.accountId, userId: contact.userId, runId: run.id, nodeId: run.nodeId, detail: { result, ...(errorCode && { error: errorCode }) } });
}

/** The run as the interpreter sees it. A run waiting to start waits for nothing yet. */
export function stateOf(run: Run): RunState {
  const { nodeId, status, wakeAt, visits, outputs, result, reopenable } = run;
  return { nodeId, status, waitingFor: run.waitingFor === 'start' ? null : run.waitingFor, wakeAt, visits, outputs, result, reopenable };
}

// Sends and replies, as advance() needs them.

interface NewSend extends PlannedSend {
  runId: number;
  accountId: number;
  contactId: number;
  stepKey: string;
  text: string;
  status: 'queued' | 'expired';
}

/** False when the database refuses it: this step, or this comment's reply, already has its send (G4, G5). */
export function queueSend(ctx: Context, send: NewSend): Promise<boolean> {
  return ctx.changed(
    `insert into sends (run_id, step_key, account_id, contact_id, kind, comment_id, body, priority, deadline, status, queued_at, settled_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, case when $10 = 'expired' then $11::timestamptz end)
     on conflict do nothing`,
    [send.runId, send.stepKey, send.accountId, send.contactId, send.kind, send.commentId, { text: send.text },
      send.priority, send.deadline, send.status, ctx.now],
  );
}

/** When the run's latest DM went out: only a message after it can answer it. */
export async function questionSentAt(sql: Sql, runId: number): Promise<Date | null> {
  return (await sql.row<{ at: Date | null }>(`select max(sending_at) as at from sends where run_id = $1 and kind <> 'comment_reply'`, [runId]))!.at;
}

/**
 * The oldest unclaimed message sent after the run's question went out. An older one (an old "hi") never answers it,
 * nor does one received before the comment that started the run, however close its timestamp. One that came after the comment but
 * just before the question (she answered early) waits in the inbox and is used.
 */
export async function inboxAnswer(ctx: Context, contact: Contact, runId: number, skip: number[] = []) {
  const askedAt = await questionSentAt(ctx, runId);
  if (!askedAt) return null;
  const inbox = await ctx.rows<{ id: number; text: string; at: Date }>(
    `select id, payload->>'text' as text, occurred_at as at from inbound_events
      where contact_id = $1 and kind = 'message' and claimed_by_run_id is null
        and id > (select trigger_event_id from runs where id = $2) -- stored after the comment that started the run
      order by occurred_at, id`,
    [contact.id, runId],
  );
  return inbox.find((message) => !skip.includes(message.id) && isAnswerTo(askedAt, message.at)) ?? null;
}

// advance()

const MAX_FAILURES = 3;

const ACTIVITY: Record<string, ActivityKind> = {
  'waiting:reply': 'waiting_for_reply',
  'outcome:no_email': 'no_email',
  'outcome:no_reply': 'timed_out',
};

/** A block threw. The run's saved state is untouched, so the same wake can be tried again. */
class StepFailed extends Error {}

interface Decided {
  state: RunState;
  log: StepLog[];
  sends: NewSend[];
  claimed: number[];
  email: string | null;
}

/**
 * The one function that moves a run. The caller holds the person's lock. It decides first, from the saved
 * state and the pure interpreter, then writes the run, its history, its send and the replies it claimed,
 * all in the caller's transaction. No network call ever happens in here.
 * `claimed`: inbox messages this wake consumes; `log`: history lines that come before the step's own.
 */
export async function advance(ctx: Context, contact: Contact, run: Run, wake: Wake, { claimed = [], log = [] }: { claimed?: number[]; log?: StepLog[] } = {}): Promise<void> {
  let decided: Decided;
  try {
    decided = await decide(ctx, contact, run, wake, claimed);
  } catch (error) {
    if (error instanceof StepFailed) return recordFailure(ctx, contact, run, error.cause);
    throw error;
  }
  await write(ctx, contact, run, decided, [...log, ...decided.log]);
}

async function decide(ctx: Context, contact: Contact, run: Run, wake: Wake, claimed: number[]): Promise<Decided> {
  const graph = await graphOf(ctx, run.versionId);
  const decided: Decided = { state: stateOf(run), log: [], sends: [], claimed: [...claimed], email: null };
  let firstDm = !(await ctx.row(`select 1 from sends where run_id = $1 and kind <> 'comment_reply' limit 1`, [run.id]));

  for (let next: Wake | null = wake; next !== null; ) {
    const env = { now: ctx.now, contact: { email: decided.email ?? contact.email } };
    const decision = runStep(() => interpret(graph, ctx.engine.blocks, decided.state, next!, env));
    decided.state = decision.state;
    decided.log.push(...decision.log);
    next = null;
    if (decision.saveEmail) decided.email = decision.saveEmail;

    if (decision.send) {
      const plan = planDm({ firstSend: firstDm, commentId: run.commentId, commentAt: run.commentAt }, contact.lastInboundAt);
      firstDm = false;
      const expired = plan.deadline <= ctx.now;
      decided.sends.push({
        runId: run.id,
        accountId: run.accountId,
        contactId: contact.id,
        stepKey: decision.send.stepKey,
        text: decision.send.text,
        ...plan,
        status: expired ? 'expired' : 'queued',
      });
      // Meta's deadline has already passed: no call, and the step takes its not_delivered outcome.
      if (expired) next = { type: 'not_delivered' };
    } else if (decided.state.waitingFor === 'reply') {
      // Someone can answer before we know our question arrived: their reply waits in the inbox.
      const answer = await inboxAnswer(ctx, contact, run.id, decided.claimed);
      if (answer) {
        decided.claimed.push(answer.id);
        next = { type: 'reply', text: answer.text };
      }
    }
  }
  return decided;
}

function runStep(step: () => Decision): Decision {
  try {
    return step();
  } catch (cause) {
    throw new StepFailed('a step failed', { cause });
  }
}

async function write(ctx: Context, contact: Contact, run: Run, decided: Decided, log: StepLog[]): Promise<void> {
  const who = { accountId: run.accountId, userId: contact.userId, runId: run.id };
  if (decided.email) {
    await ctx.changed('update contacts set email = $2, email_captured_at = $3 where id = $1', [contact.id, decided.email, ctx.now]);
    contact.email = decided.email;
    ctx.note({ kind: 'email_saved', ...who, nodeId: log.find((l) => l.event === 'outcome:email_received')?.nodeId, detail: { email: decided.email } });
  }
  for (const send of decided.sends) {
    if (await queueSend(ctx, send)) {
      ctx.note({ kind: send.status === 'queued' ? 'send_queued' : 'send_expired', ...who, nodeId: stepNode(send.stepKey), detail: { sendKind: send.kind, text: send.text } });
    }
  }
  for (const eventId of decided.claimed) await ctx.changed('update inbound_events set claimed_by_run_id = $2 where id = $1', [eventId, run.id]);
  await saveRun(ctx, { ...run, ...decided.state, failures: 0 }, log);

  for (const line of log) {
    if (line.event.startsWith('result:')) ctx.note({ kind: 'run_ended', ...who, nodeId: line.nodeId, detail: { result: line.event.slice('result:'.length) } });
    else if (ACTIVITY[line.event]) ctx.note({ kind: ACTIVITY[line.event]!, ...who, nodeId: line.nodeId, detail: { wakeAt: decided.state.wakeAt } });
  }
}

/** A poison run: the sweep retries the same wake; the third failure ends the run as 'error' and every other run carries on. */
async function recordFailure(ctx: Context, contact: Contact, run: Run, cause: unknown): Promise<void> {
  const failures = run.failures + 1;
  const error = cause instanceof Error ? cause.message : String(cause);
  if (failures >= MAX_FAILURES) return endRun(ctx, contact, { ...run, failures }, 'error', error);
  await saveRun(ctx, { ...run, failures, wakeAt: ctx.now }, []);
  ctx.note({ kind: 'step_retried', accountId: run.accountId, userId: contact.userId, runId: run.id, nodeId: run.nodeId, detail: { failures, error } });
}
