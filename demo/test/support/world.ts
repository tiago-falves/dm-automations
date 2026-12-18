import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { SimClock } from '../../src/adapters/clock.ts';
import { FakeInstagram } from '../../src/adapters/fake-instagram.ts';
import { migrate, resetDatabase } from '../../src/adapters/postgres.ts';
import { createApp, type App } from '../../src/app.ts';
import type { Blocks } from '../../src/core/blocks/index.ts';
import { HOUR, parseDuration } from '../../src/core/duration.ts';
import type { Graph } from '../../src/core/graph.ts';
import { PlatformError, type ActivityEvent, type OutgoingMessage, type Platform } from '../../src/ports.ts';

// A small language for the stories the tests tell ("Ana comments pricing", "24 hours pass", "what did Ana get?"),
// and the tools the tests share: a fresh database, a watched Instagram, pools that misbehave, counting.

export const START = new Date('2026-03-02T09:00:00Z');
export const QUESTION = "Happy to send it! What's the best email for you?";
export const LINK = "Here's our pricing: https://example.com/pricing";

/** A graph from a JSON file at the repository's root: its start and nodes. */
export function graphFrom(file: string): Graph {
  const { start, nodes } = JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
  return { start, nodes };
}

export const pricingGraph = () => graphFrom('../pricing-automation.json');

export interface RunRow {
  id: number;
  userId: string;
  version: number;
  status: 'running' | 'waiting' | 'ended';
  waitingFor: string | null;
  result: string | null;
}

export interface WorldOptions {
  graph?: Graph;
  blocks?: Blocks;
  /** Wraps the fake Instagram, to watch or interfere with the engine's calls. */
  platform?: (instagram: FakeInstagram) => Platform;
}

export type World = Awaited<ReturnType<typeof world>>;

/** A clean database, a fake Instagram and clock, one connected account with the pricing automation live. */
export async function world(pool: pg.Pool, options: WorldOptions = {}) {
  await resetDatabase(pool);
  const clock = new SimClock(START, 0);
  const events: ActivityEvent[] = [];
  const activity = { events, emit: (event: ActivityEvent) => void events.push(event) };
  let app: App | undefined;
  const instagram = new FakeInstagram({ clock, deliver: (event) => app!.receive(event) });
  app = createApp({ pool, platform: options.platform?.(instagram) ?? instagram, clock, activity, ...(options.blocks && { blocks: options.blocks }) });
  const accountId = await app.accounts.connect('instagram');
  const automationId = await publishAutomation(app, accountId, 'Pricing', options.graph ?? pricingGraph());

  /** The person's latest run in the pricing automation. */
  const runOf = async (user: string): Promise<RunRow> => {
    const runs = (await runsOf(pool, automationId)).filter((r) => r.userId === user);
    assert.ok(runs.length > 0, `${user} has no run`);
    return runs.at(-1)!;
  };

  return {
    app,
    instagram,
    clock,
    activity,
    accountId,
    automationId,

    comments: (user: string, text = 'pricing please', account = accountId) => instagram.comment(account, user, text),
    writes: (user: string, text: string) => instagram.personWrites(accountId, user, text),
    teamWrites: (user: string, text: string) => instagram.teamWrites(accountId, user, text),

    /** Lets the worker do everything that is due now. */
    settle: () => app.worker.drain(),

    /** Time passes ("24h", "10m", or milliseconds), then the worker catches up. */
    async passes(duration: string | number) {
      clock.skip(typeof duration === 'number' ? duration : parseDuration(duration));
      await app.worker.drain();
    },

    /** What the person sees from the account in their DMs. */
    dmsTo: (user: string, account = accountId) => instagram.thread(account, user).filter((m) => m.from === 'account').map((m) => m.text),

    /** The pricing automation's runs, oldest first. */
    runs: () => runsOf(pool, automationId),

    runOf,

    /** The history of the person's latest run: its steps' events, in order. */
    async stepsOf(user: string): Promise<string[]> {
      const { rows } = await pool.query('select event from run_steps where run_id = $1 order by seq', [(await runOf(user)).id]);
      return rows.map((r) => r.event);
    },

    /** The sends of the person's latest run, in order. */
    async sendsOf(user: string): Promise<{ kind: string; status: string; attempts: number }[]> {
      const { rows } = await pool.query('select kind, status, attempts from sends where run_id = $1 order by id', [(await runOf(user)).id]);
      return rows;
    },

    delivered: (user: string) => instagram.delivered().filter((d) => d.userId === user),
  };
}

export async function publishAutomation(app: App, accountId: number, name: string, graph: Graph): Promise<number> {
  const created = await app.automations.create({ accountId, name, graph }, 'user:1');
  assert.ok('id' in created, JSON.stringify(created));
  return created.id;
}

async function runsOf(pool: pg.Pool, automationId: number): Promise<RunRow[]> {
  const { rows } = await pool.query(
    `select r.id, c.platform_user_id as "userId", v.version_no as version, r.status, r.waiting_for as "waitingFor", r.result
       from runs r join contacts c on c.id = r.contact_id join automation_versions v on v.id = r.version_id
      where r.automation_id = $1 order by r.id`,
    [automationId],
  );
  return rows;
}

// A fresh database

const SERVER = process.env.DATABASE_URL ?? 'postgres://postgres@localhost:5433/postgres';

export interface TestDatabase {
  url: string;
  pool: pg.Pool;
  drop(): Promise<void>;
}

/** A new database loaded from schema.sql, on the server DATABASE_URL points at (or the local test server). */
export async function freshDatabase(): Promise<TestDatabase> {
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  await onServer(`create database ${name}`);
  // Throwaway databases: no need to wait for each commit to reach the disk.
  await onServer(`alter database ${name} set synchronous_commit = off`);
  const url = new URL(SERVER);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool);
  return {
    url: url.toString(),
    pool,
    async drop() {
      await pool.end();
      await onServer(`drop database ${name} with (force)`);
    },
  };
}

async function onServer(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: SERVER });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

// Watching the engine's calls

export interface Calls {
  sends: OutgoingMessage[];
  reads: number;
  refusedAsDuplicate: string[]; // people the engine tried to send a second private reply to the same comment
}

export function noCalls(): Calls {
  return { sends: [], reads: 0, refusedAsDuplicate: [] };
}

/** The fake Instagram, with every call the engine makes counted, and a hook that runs before each send reaches it. */
export function watch(instagram: FakeInstagram, calls: Calls, beforeSend: (message: OutgoingMessage) => Promise<void> = async () => {}): Platform {
  return {
    async send(message) {
      calls.sends.push(message);
      await beforeSend(message);
      try {
        return await instagram.send(message);
      } catch (error) {
        if (error instanceof PlatformError && error.kind === 'already_replied') calls.refusedAsDuplicate.push(message.userId);
        throw error;
      }
    },
    readConversation(accountId, userId) {
      calls.reads++;
      return instagram.readConversation(accountId, userId);
    },
    readCommentReplies(accountId, commentId) {
      calls.reads++;
      return instagram.readCommentReplies(accountId, commentId);
    },
    recentComments: (accountId, since) => instagram.recentComments(accountId, since),
  };
}

/** A pool whose clients run each statement through `around`: to hold a commit back, freeze, or die mid-transaction. */
export function wrapClients(pool: pg.Pool, around: (text: string, run: () => Promise<unknown>) => Promise<unknown>): pg.Pool {
  return {
    query: pool.query.bind(pool), // the workers' polling reads
    async connect() {
      const client = await pool.connect();
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(Object.create(client), {
        query: (text: unknown, ...rest: unknown[]) => (typeof text === 'string' ? around(text, () => query(text, ...rest)) : query(text, ...rest)),
        release: (destroy?: boolean) => client.release(destroy),
      });
    },
  } as unknown as pg.Pool;
}

/** The most events inside any rolling hour. */
export function maxInAnyHour(times: Date[]): number {
  const sorted = times.map((t) => t.getTime()).sort((a, b) => a - b);
  let most = 0;
  for (let start = 0, end = 0; end < sorted.length; end++) {
    while (sorted[end]! - sorted[start]! >= HOUR) start++;
    most = Math.max(most, end - start + 1);
  }
  return most;
}

/** Runs `work` on every item, `width` at a time. */
export async function inParallel<T>(items: T[], width: number, work: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) await work(items[next++]!);
  };
  await Promise.all(Array.from({ length: width }, lane));
}
