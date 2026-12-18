import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { seededRandom, type Delivery } from '../src/adapters/fake-instagram.ts';
import { createApp } from '../src/app.ts';
import { HOUR } from '../src/core/duration.ts';
import { findEmail } from '../src/core/text.ts';
import { freshDatabase, LINK, QUESTION, type TestDatabase, world } from './support/world.ts';

// Thousands of conversations while Instagram misbehaves at random: duplicate and lost webhooks, calls that
// time out after delivering, workers that die before the call, rate limits. Several workers, each with its
// own connections, drain in parallel while the clock moves on. Seeded, so a failure can be replayed.

const PEOPLE = 2_000;
const WORKERS = 4;
const SEED = 20_260_302;
const MINUTE = 60_000;

let db: TestDatabase;
before(async () => (db = await freshDatabase()));
after(() => db.drop());

type Reply = 'email' | 'no_email' | 'no_email_then_email' | 'silent';

interface Person {
  user: string;
  commentsAt: number; // ms after the start
  commentsTwice: boolean;
  reply: Reply;
  repliesAfter: number; // ms after their question arrived
}

test('Thousands of conversations under random faults: nobody gets the same message twice and nothing is lost', async () => {
  const w = await world(db.pool);
  const pools = Array.from({ length: WORKERS - 1 }, () => new pg.Pool({ connectionString: db.url, max: 4 }));
  const workers = [w.app, ...pools.map((pool) => createApp({ pool, platform: w.instagram, clock: w.clock, activity: w.activity }))];
  const start = w.clock.now().getTime();
  try {
    const random = seededRandom(SEED);
    const people = Array.from({ length: PEOPLE }, (_, i) => plan(`person${i}`, random));
    w.instagram.setFaultRates({ duplicateWebhooks: 0.1, loseWebhooks: 0.05, timeoutAfterSend: 0.05, crashBeforeSend: 0.05, rateLimited: 0.01 }, SEED);

    const questionAt = new Map<string, number>();
    const done = new Set<string>();
    let seen = 0;
    const end = start + 4 * 24 * HOUR;
    while (w.clock.now().getTime() < end) {
      const now = w.clock.now().getTime();
      for (const person of people) await act(person, now);
      await Promise.all(workers.map((app) => app.worker.drain()));
      const delivered = w.instagram.delivered();
      for (; seen < delivered.length; seen++) {
        const d = delivered[seen]!;
        if (d.text === QUESTION && !questionAt.has(d.userId)) questionAt.set(d.userId, d.at.getTime());
      }
      w.clock.skip(now - start < 4 * HOUR ? MINUTE : 5 * MINUTE);
    }

    async function act(person: Person, now: number): Promise<void> {
      const { user } = person;
      if (now >= start + person.commentsAt && !done.has(`${user}:comment`)) {
        done.add(`${user}:comment`);
        await w.comments(user);
        if (person.commentsTwice) await w.comments(user, 'pricing!!');
      }
      const asked = questionAt.get(user);
      if (asked === undefined || person.reply === 'silent' || now < asked + person.repliesAfter) return;
      if (!done.has(`${user}:reply`)) {
        done.add(`${user}:reply`);
        await w.writes(user, person.reply === 'email' ? `sure, ${user}@example.com` : 'what is this?');
      }
      if (person.reply === 'no_email_then_email' && now >= asked + person.repliesAfter + HOUR && !done.has(`${user}:email`)) {
        done.add(`${user}:email`);
        await w.writes(user, `ok fine: ${user}@example.com`);
      }
    }

    const happened = new Set<string>(w.activity.events.map((e) => e.kind));
    for (const kind of ['duplicate_ignored', 'catch_up_found', 'send_unconfirmed', 'send_resent', 'rate_limited', 'run_reopened']) {
      assert.ok(happened.has(kind), `the faults were exercised: ${kind}`);
    }
    assertNobodyGotAMessageTwice(w.instagram.delivered());
    await assertNothingWasLost();
  } finally {
    await Promise.all(pools.map((pool) => pool.end()));
  }

  async function assertNothingWasLost(): Promise<void> {
    const runs = await w.runs();
    const byUser = new Map(runs.map((run) => [run.userId, run]));
    assert.equal(byUser.size, PEOPLE, 'every person who commented has a conversation, lost webhooks included');
    assert.equal(runs.length, PEOPLE, 'and only one, however often the comment arrived');
    for (const run of runs) {
      assert.ok(['link_sent', 'no_reply', 'replied_without_email', 'dm_not_delivered'].includes(run.result ?? ''), `${run.userId}: ${run.status} ${run.result}`);
    }

    const { rows: unsettled } = await db.pool.query(`select count(*)::int as n from sends where status in ('queued', 'sending', 'checking')`);
    assert.equal(unsettled[0].n, 0, 'every send settled');

    // Every email we received was answered with the link, or the link's failure is on record.
    const { rows: emails } = await db.pool.query(
      `select distinct c.platform_user_id as user, e.payload->>'text' as text from inbound_events e join contacts c on c.id = e.contact_id where e.kind = 'message'`,
    );
    const answered = emails.filter((m: { text: string }) => findEmail(m.text) !== null).map((m: { user: string }) => m.user);
    assert.ok(answered.length > PEOPLE / 3, `plenty of emails came in (${answered.length})`);
    for (const user of new Set(answered)) {
      const gotLink = w.instagram.delivered().some((d) => d.userId === user && d.text === LINK);
      const run = byUser.get(user)!;
      assert.ok(gotLink || run.result === 'dm_not_delivered', `${user} sent an email but got no link (${run.result})`);
    }
  }
});

function assertNobodyGotAMessageTwice(delivered: readonly Delivery[]): void {
  const seen = new Set<string>();
  for (const d of delivered) {
    const key = `${d.accountId}:${d.userId}:${d.kind}:${d.commentId ?? ''}:${d.text}`;
    assert.ok(!seen.has(key), `delivered twice: ${key}`);
    seen.add(key);
  }
}

function plan(user: string, random: () => number): Person {
  const roll = random();
  const reply: Reply = roll < 0.45 ? 'email' : roll < 0.6 ? 'no_email' : roll < 0.7 ? 'no_email_then_email' : 'silent';
  const timing = random();
  // Most answer within the day; some exactly as their 24 hours run out; some days later.
  const repliesAfter = timing < 0.7 ? 30 * MINUTE + random() * 20 * HOUR : timing < 0.85 ? 24 * HOUR : 25 * HOUR + random() * 24 * HOUR;
  return { user, commentsAt: random() * 2 * HOUR, commentsTwice: random() < 0.1, reply, repliesAfter };
}
