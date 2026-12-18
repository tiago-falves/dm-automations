import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { createApp } from '../src/app.ts';
import { blockRegistry, standardBlocks } from '../src/core/blocks/index.ts';
import { captureEmail } from '../src/core/blocks/capture-email.ts';
import { HOUR } from '../src/core/duration.ts';
import { PlatformError, type InboundEvent } from '../src/ports.ts';
import { freshDatabase, LINK, maxInAnyHour, noCalls, pricingGraph, publishAutomation, QUESTION, type TestDatabase, watch, world, wrapClients } from './support/world.ts';

// One test per promise in README.md, "4. Reliability and concurrency", named with its words.
// Real engine and Postgres, a fake Instagram and a fake clock.

let db: TestDatabase;
before(async () => (db = await freshDatabase()));
after(() => db.drop());

const PUBLIC_REPLIES = ['Sent you a DM!', 'Check your DMs!'];

// Never sending twice

test('Every message is written down before it is sent, so a crash can never lose track of whether a send was attempted', async () => {
  const seenAtCall: string[] = [];
  const recorded = async (text: string) => {
    const { rows } = await db.pool.query(`select status from sends where body->>'text' = $1 order by id desc limit 1`, [text]);
    seenAtCall.push(rows[0]?.status ?? 'missing');
  };
  const w = await world(db.pool, { platform: (instagram) => watch(instagram, noCalls(), (message) => recorded(message.text)) });

  await w.comments('ana');
  await w.settle();
  await w.writes('ana', 'ana@example.com');
  await w.settle();
  assert.deepEqual(seenAtCall, ['sending', 'sending', 'sending'], 'question, public reply and link were each recorded before the call');

  w.instagram.setFaults({ crashBeforeSend: true });
  await w.comments('bruno');
  await w.settle();
  const [question] = await w.sendsOf('bruno');
  assert.equal(question?.status, 'sending', 'after the crash the record says the send may have gone out');
  assert.equal(question?.attempts, 1);
});

test('A send normally confirms within seconds. If no confirmation arrives within a minute, the system reads the conversation to see whether the message is there', async () => {
  const calls = noCalls();
  const w = await world(db.pool, { platform: (instagram) => watch(instagram, calls) });
  await w.comments('ana');
  await w.settle();
  assert.equal((await w.sendsOf('ana'))[0]?.status, 'sent', 'confirmed at once, no clock time passed');
  assert.equal(calls.reads, 0);

  await w.comments('bruno');
  w.instagram.setFaults({ timeoutAfterSend: true, loseWebhooks: true }); // no answer and no echo: nothing confirms it
  await w.settle();
  await w.passes(30_000);
  assert.equal((await w.sendsOf('bruno'))[0]?.status, 'sending');
  assert.equal(calls.reads, 0, 'not checked before a minute');

  await w.passes(31_000);
  assert.equal(calls.reads, 1, 'one read of the conversation');
  assert.equal((await w.sendsOf('bruno'))[0]?.status, 'sent');
});

test('It is there: marked sent. It is missing: sent once more, and never again. It is unclear: flagged for the owner and never resent', async (t) => {
  await t.test('there: marked sent, not resent', async () => {
    const w = await world(db.pool);
    await w.comments('ana');
    w.instagram.setFaults({ timeoutAfterSend: true, loseWebhooks: true });
    await w.settle();
    await w.passes('1h');
    assert.equal((await w.sendsOf('ana'))[0]?.status, 'sent');
    assert.equal(w.delivered('ana').filter((d) => d.kind === 'private_reply').length, 1);
    assert.equal((await w.runOf('ana')).waitingFor, 'reply');
  });

  await t.test('missing: sent once more, and never again', async () => {
    const calls = noCalls();
    const w = await world(db.pool, { platform: (instagram) => watch(instagram, calls) });
    w.instagram.setFaults({ crashBeforeSend: true });
    await w.comments('ana');
    await w.settle();
    w.instagram.setFaults({ crashBeforeSend: false });
    await w.passes(61_000);
    assert.deepEqual(w.dmsTo('ana'), [QUESTION], 'absent, so sent once more');
    assert.equal((await w.sendsOf('ana'))[0]?.attempts, 2);

    w.instagram.setFaults({ crashBeforeSend: true });
    await w.comments('bruno');
    await w.settle();
    await w.passes(61_000);
    await w.passes(61_000);
    await w.passes('1h');
    assert.equal(calls.sends.filter((m) => m.userId === 'bruno' && m.kind === 'private_reply').length, 2, 'never a third attempt');
    assert.equal((await w.sendsOf('bruno'))[0]?.status, 'failed');
    assert.equal((await w.runOf('bruno')).result, 'dm_not_delivered');
  });

  await t.test('unclear: flagged for the owner and never resent', async () => {
    const calls = noCalls();
    const w = await world(db.pool, { platform: (instagram) => watch(instagram, calls) });
    await w.comments('ana');
    w.instagram.setFaults({ timeoutAfterSend: true, loseWebhooks: true, readFails: true });
    await w.settle();
    await w.passes(61_000);
    w.instagram.setFaults({ timeoutAfterSend: false, loseWebhooks: false, readFails: false });
    await w.passes('6h');

    assert.equal((await w.sendsOf('ana'))[0]?.status, 'unknown');
    assert.ok((await w.stepsOf('ana')).includes('sent_unconfirmed'), 'flagged in the run history');
    assert.equal(calls.sends.filter((m) => m.kind === 'private_reply').length, 1, 'never resent');
    assert.equal((await w.runOf('ana')).waitingFor, 'reply', 'the run carries on as if sent');
    await w.writes('ana', 'ana@example.com');
    await w.settle();
    assert.equal((await w.runOf('ana')).result, 'link_sent');
  });
});

// Two events at the same moment

test('Ana replies as her 24 hours expire. The reply takes precedence. If she sends her email days later, the conversation reopens where it stopped, provided the automation is unchanged', async (t) => {
  await t.test('the reply arrives in the same instant as the timeout', async () => {
    const w = await world(db.pool);
    await w.comments('ana');
    await w.settle();
    w.clock.skip(24 * HOUR);
    await w.writes('ana', 'ana@example.com');
    await w.settle();
    assert.equal((await w.runOf('ana')).result, 'link_sent');
  });

  await t.test('the timeout fires first, and finds the reply whose webhook never came', async () => {
    const w = await world(db.pool);
    await w.comments('ana');
    await w.settle();
    w.instagram.setFaults({ loseWebhooks: true });
    w.clock.skip(24 * HOUR - 1_000);
    await w.writes('ana', 'ana@example.com');
    w.instagram.setFaults({ loseWebhooks: false });
    await w.passes(1_000);
    assert.equal((await w.runOf('ana')).result, 'link_sent');
    assert.deepEqual(w.dmsTo('ana'), [QUESTION, LINK]);
  });

  await t.test('an email days later reopens it; after an edit it stays closed', async () => {
    const w = await world(db.pool);
    await w.comments('ana');
    await w.comments('bruno');
    await w.settle();
    await w.passes('24h');
    await w.passes('2d');
    await w.writes('ana', 'ana@example.com');
    await w.settle();
    assert.equal((await w.runOf('ana')).result, 'link_sent');

    const edited = pricingGraph();
    (edited.nodes.link!.config as { text: string }).text = 'New prices: https://example.com/new';
    await w.app.automations.publish(w.automationId, 'user:1', edited);
    await w.writes('bruno', 'bruno@example.com');
    await w.settle();
    assert.equal((await w.runOf('bruno')).result, 'no_reply');
    assert.deepEqual(w.dmsTo('bruno'), [QUESTION]);
  });
});

test('Ana comments twice in the same second, or Meta delivers the same event twice. The event is stored once and the database refuses a second open conversation; the second comment receives only the public reply', async () => {
  const w = await world(db.pool);
  const secondWorker = createApp({ pool: db.pool, platform: w.instagram, clock: w.clock, activity: w.activity });

  w.instagram.setFaults({ duplicateWebhooks: true });
  await w.comments('ana', 'pricing');
  await w.comments('ana', 'pricing??');
  await Promise.all([w.settle(), secondWorker.worker.drain()]);

  const duplicateComments = w.activity.events.filter((e) => e.kind === 'duplicate_ignored' && e.detail?.eventKind === 'comment');
  assert.equal(duplicateComments.length, 2);
  assert.equal((await w.runs()).length, 1, 'one conversation');
  assert.deepEqual(w.delivered('ana').map((d) => d.kind).sort(), ['comment_reply', 'comment_reply', 'private_reply']);
  for (const comment of w.instagram.comments(w.accountId)) assert.equal(comment.replies.length, 1, 'each comment gets its public reply');
});

test('The owner edits or pauses the automation mid-conversation. Ana finishes on her original version. A pause sends nothing, retains her replies, and resumes from the same point', async (t) => {
  await t.test('an edit mid-conversation', async () => {
    const w = await world(db.pool);
    await w.comments('ana');
    await w.settle();
    const edited = pricingGraph();
    (edited.nodes.ask!.config as { text: string }).text = 'What is your email?';
    (edited.nodes.link!.config as { text: string }).text = 'New prices: https://example.com/new';
    await w.app.automations.publish(w.automationId, 'user:1', edited);

    await w.writes('ana', 'ana@example.com');
    await w.comments('bruno');
    await w.settle();
    assert.deepEqual(w.dmsTo('ana'), [QUESTION, LINK], 'Ana finishes on version 1');
    assert.deepEqual(w.dmsTo('bruno'), ['What is your email?'], 'Bruno starts on version 2');
    assert.equal((await w.runOf('ana')).version, 1);
  });

  await t.test('a pause', async () => {
    const w = await world(db.pool);
    await w.comments('ana');
    await w.settle();
    await w.app.automations.pause(w.automationId);

    await w.writes('ana', 'ana@example.com');
    await w.comments('bruno');
    await w.passes('1h');
    assert.deepEqual(w.dmsTo('ana'), [QUESTION], 'nothing sent while paused');
    assert.deepEqual(w.dmsTo('bruno'), [], 'no new conversation while paused');

    await w.app.automations.resume(w.automationId);
    await w.settle();
    assert.deepEqual(w.dmsTo('ana'), [QUESTION, LINK], 'her reply was kept, and she continues from the same point');
    assert.deepEqual(w.dmsTo('bruno'), [], 'a comment made during the pause starts nothing');
  });
});

test("Someone on the owner's team writes to Ana by hand. The automation steps back: her conversation ends as taken_over, and nothing automated follows", async () => {
  const w = await world(db.pool);
  await w.comments('ana');
  await w.settle();
  await w.teamWrites('ana', 'Hi Ana, Maria here. What are you looking for?');
  await w.settle();
  assert.equal((await w.runOf('ana')).result, 'taken_over');

  await w.writes('ana', 'ana@example.com, thanks Maria');
  await w.passes('2d');
  assert.deepEqual(w.dmsTo('ana'), [QUESTION]);
  assert.equal((await w.runOf('ana')).result, 'taken_over');
});

// A viral post

test("Each account has its own send budget, set to Meta's limit of 750 first DMs per hour. 20,000 comments queue and leave at 90% of that rate, in about 30 hours, well inside Meta's 7-day deadline. None are dropped", async () => {
  // The full 20,000 run in test/viral.test.ts; here 1,500, which take a little over two hours.
  const w = await world(db.pool);
  for (let i = 0; i < 1_500; i++) await w.comments(`fan${i}`);
  await w.settle();
  while (w.instagram.delivered().filter((d) => d.kind === 'private_reply').length < 1_500) await w.passes(30_000);

  const replies = w.instagram.delivered().filter((d) => d.kind === 'private_reply');
  assert.equal(new Set(replies.map((d) => d.userId)).size, 1_500, 'none dropped, none twice');
  assert.ok(maxInAnyHour(replies.map((d) => d.at)) <= 750);
  const hours = (replies.at(-1)!.at.getTime() - replies[0]!.at.getTime()) / HOUR;
  assert.ok(Math.abs(hours - 1_490 / 675) < 0.1, `left at 675 an hour after the burst of 10 (took ${hours.toFixed(2)} h)`);
});

test('Order in the queue: messages closest to their Meta deadline, then people mid-conversation, then new commenters', async () => {
  const w = await world(db.pool);
  await w.settle(); // the catch-up has looked once
  w.instagram.setFaults({ loseWebhooks: true });
  await w.comments('early'); // its webhook is lost; the catch-up finds it later
  w.instagram.setFaults({ loseWebhooks: false });
  w.clock.skip(60_000);
  for (let i = 0; i < 30; i++) await w.comments(`fan${i}`);
  await w.settle();
  const first = w.instagram.delivered().filter((d) => d.kind === 'private_reply');
  assert.equal(first.length, 10, 'the burst');

  await w.passes('10m'); // the catch-up queues the early comment behind 20 others; tickets refill
  const order = w.instagram.delivered().filter((d) => d.kind === 'private_reply').slice(10).map((d) => d.userId);
  assert.equal(order[0], 'early', 'closest to its deadline goes first, though queued last');

  await w.writes(first[0]!.userId, 'me@example.com');
  await w.settle();
  assert.equal(w.dmsTo(first[0]!.userId).at(-1), LINK, 'someone mid-conversation is not stuck behind new commenters');
});

test('One busy account never delays another. Public replies are delayed along with their DM, so they are late but never inaccurate', async () => {
  const w = await world(db.pool, {
    platform: (instagram) =>
      watch(instagram, noCalls(), async (message) => {
        if (message.userId === 'blocked' && message.kind !== 'comment_reply') throw new PlatformError('permanent', 'this person does not accept messages');
      }),
  });
  const quiet = await w.app.accounts.connect('instagram');
  await publishAutomation(w.app, quiet, 'Pricing', pricingGraph());

  await w.comments('blocked');
  for (let i = 0; i < 200; i++) await w.comments(`fan${i}`);
  await w.settle();
  await w.comments('ana', 'pricing', quiet);
  await w.settle();
  assert.deepEqual(w.dmsTo('ana', quiet), [QUESTION], "the quiet account's DM leaves at once");

  await w.passes('1h');
  for (const comment of w.instagram.comments(w.accountId)) {
    const dm = w.instagram.delivered().find((d) => d.kind === 'private_reply' && d.commentId === comment.id);
    const reply = comment.replies[0];
    if (comment.userId === 'blocked') assert.equal(reply?.text, "We couldn't DM you. Send us a message and we'll send it over!");
    else if (!dm) assert.equal(reply, undefined, 'no public reply before its DM');
    else if (reply) assert.ok(PUBLIC_REPLIES.includes(reply.text) && reply.at >= dm.at);
  }
});

// Failures

test('A worker crashes. Each step is one transaction, so it rolls back cleanly and another worker continues', async () => {
  const w = await world(db.pool);
  const crashing = createApp({ pool: dyingAt(db.pool, /insert into sends/), platform: w.instagram, clock: w.clock, activity: w.activity });
  await w.comments('ana');
  await assert.rejects(crashing.worker.drain(), /worker died/);

  const { rows } = await db.pool.query(`select (select count(*) from runs)::int as runs, (select count(*) from sends)::int as sends,
                                               (select count(*) from inbound_events where processed_at is null)::int as unprocessed`);
  assert.deepEqual(rows[0], { runs: 0, sends: 0, unprocessed: 1 }, 'nothing of the half-done step was kept');

  await w.settle();
  assert.deepEqual(w.dmsTo('ana'), [QUESTION]);
  assert.equal((await w.runs()).length, 1);
});

test('Meta is slow, down, or rate-limits us. The system waits and retries. The owner never sees it', async () => {
  let outage = 2;
  const w = await world(db.pool, {
    platform: (instagram) =>
      watch(instagram, noCalls(), async () => {
        if (outage-- > 0) throw new PlatformError('temporary', 'Instagram is having trouble');
      }),
  });
  await w.comments('ana');
  await w.settle();
  await w.passes(30_000);
  assert.deepEqual(w.dmsTo('ana'), [], 'down: waiting');
  await w.passes(30_000);
  assert.deepEqual(w.dmsTo('ana'), [QUESTION], 'retried once it was back');

  w.instagram.setFaults({ rateLimited: true });
  await w.writes('ana', 'ana@example.com');
  await w.settle();
  assert.equal((await w.app.accounts.breaker(w.accountId))?.reason, 'rate_limited');
  w.instagram.setFaults({ rateLimited: false });
  await w.passes(30_000);
  assert.deepEqual(w.dmsTo('ana'), [QUESTION], 'held while Meta asked us to wait');
  await w.passes(30_000);
  assert.deepEqual(w.dmsTo('ana'), [QUESTION, LINK]);

  const run = await w.runOf('ana');
  assert.equal(run.result, 'link_sent');
  assert.ok((await w.sendsOf('ana')).every((s) => s.status === 'sent' && s.attempts === 1), 'no attempt was used up');
  assert.ok(!(await w.stepsOf('ana')).some((e) => e.includes('not_delivered')));
});

test("An account's login expires. Its messages are held, the customer is asked to reconnect, and nothing is lost", async () => {
  const w = await world(db.pool);
  w.instagram.setFaults({ tokenExpired: true });
  await w.comments('ana');
  await w.comments('bruno');
  await w.settle();
  assert.equal((await w.app.accounts.breaker(w.accountId))?.reason, 'token_expired', 'the customer is asked to reconnect');

  await w.comments('carla');
  await w.passes('6h');
  assert.equal(w.instagram.delivered().length, 0, 'held');

  w.instagram.setFaults({ tokenExpired: false });
  await w.app.accounts.reconnect(w.accountId);
  await w.settle();
  for (const user of ['ana', 'bruno', 'carla']) assert.deepEqual(w.dmsTo(user), [QUESTION], `${user} got the question once`);
  assert.equal(await w.app.accounts.breaker(w.accountId), null);
});

test('Meta never delivers a comment. A catch-up check every 10 minutes finds it, and the once-only intake stops it from starting a second conversation', async () => {
  const lost: InboundEvent[] = [];
  const w = await world(db.pool);
  await w.settle();
  w.instagram.setFaults({ loseWebhooks: true });
  const commentId = await w.comments('ana');
  w.instagram.setFaults({ loseWebhooks: false });
  lost.push(...(await w.instagram.recentComments(w.accountId, new Date(0))).filter((e) => e.eventId === commentId));
  await w.passes('5m');
  assert.deepEqual(w.dmsTo('ana'), []);

  await w.passes('5m');
  assert.deepEqual(w.dmsTo('ana'), [QUESTION], 'found by the catch-up');

  assert.equal(await w.app.receive(lost[0]!), 'duplicate', 'the late webhook is stored once');
  await w.settle();
  assert.equal((await w.runs()).length, 1);
  assert.deepEqual(w.dmsTo('ana'), [QUESTION]);
});

test('One conversation keeps failing because of a bug. After three attempts it ends as error and is flagged; every other conversation carries on', async () => {
  const buggyCapture = { ...captureEmail, run: (ctx: Parameters<typeof captureEmail.run>[0]) => {
    if (String(ctx.outputs.wait?.text).includes('+')) throw new Error('cannot handle a + in an address');
    return captureEmail.run(ctx);
  } };
  const w = await world(db.pool, { blocks: blockRegistry([...standardBlocks.values()].map((b) => (b.type === captureEmail.type ? buggyCapture : b))) });

  await w.comments('ana');
  await w.comments('bruno');
  await w.settle();
  await w.writes('ana', 'ana+news@example.com');
  await w.writes('bruno', 'bruno@example.com');
  await w.settle();

  const ana = await w.runOf('ana');
  assert.equal(ana.result, 'error');
  assert.equal(w.activity.events.filter((e) => e.kind === 'step_retried' && e.runId === ana.id).length, 2, 'three attempts');
  assert.equal((await w.runOf('bruno')).result, 'link_sent', 'every other conversation carries on');
});

/** A pool whose connections die on the first statement matching `pattern`, like a worker killed mid-transaction. */
function dyingAt(pool: pg.Pool, pattern: RegExp): pg.Pool {
  return wrapClients(pool, async (text, run) => {
    if (pattern.test(text)) throw new Error('worker died');
    return run();
  });
}
