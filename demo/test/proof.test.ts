import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { createApp, type App } from '../src/app.ts';
import { HOUR } from '../src/core/duration.ts';
import type { InboundEvent, Platform } from '../src/ports.ts';
import { freshDatabase, LINK, noCalls, pricingGraph, publishAutomation, QUESTION, type Calls, type TestDatabase, watch, world, type World, wrapClients } from './support/world.ts';

// The hardest promises, proven without help from the fake Instagram: it keeps every message it is sent,
// duplicates included. Its one refusal is Meta's real rule of one private reply per comment, and these tests
// fail if the engine ever leans on it. Crashes are real (a worker process is killed), and races are real
// (two workers on their own connections, commits held back at random so their transactions overlap).

let db: TestDatabase;
before(async () => (db = await freshDatabase()));
after(() => db.drop());

/** A world whose Instagram notes any time the engine tried a second private reply to the same comment. */
async function honestWorld(): Promise<World & { calls: Calls }> {
  const calls = noCalls();
  const w = await world(db.pool, { platform: (instagram) => watch(instagram, calls) });
  return Object.assign(w, { calls });
}

// Never sending twice

test('A worker is killed mid-send: whether or not Instagram got the message, Ana receives it exactly once', async (t) => {
  for (const instagramGotIt of [true, false]) {
    await t.test(instagramGotIt ? 'killed after Instagram delivered it, before the database heard back' : 'killed after writing it down, before calling Instagram', async () => {
      const w = await honestWorld();
      w.instagram.setFaults({ loseWebhooks: true }); // not even Meta's echo will say it arrived
      await w.app.receive(commentEvent(w, 'ana', await w.comments('ana')));

      const signal = await workerKilledDuringItsFirstSend(w, instagramGotIt);
      assert.equal(signal, 'SIGKILL', 'the worker really died mid-send');
      assert.equal(w.dmsTo('ana').length, instagramGotIt ? 1 : 0);

      w.instagram.setFaults({ loseWebhooks: false });
      await w.passes(61_000); // the survivors check the conversation and resend only if it is missing
      assert.deepEqual(w.dmsTo('ana'), [QUESTION]);
      await w.writes('ana', 'ana@example.com');
      await w.settle();
      assert.deepEqual(w.dmsTo('ana'), [QUESTION, LINK], "Instagram's own record: each message once");
      assert.deepEqual(w.calls.refusedAsDuplicate, []);
    });
  }
});

test('A worker freezes after writing a send down. The others resend it after a minute; when the frozen worker wakes it must not send it too', async () => {
  const w = await honestWorld();
  let froze!: () => void;
  const frozen = new Promise<void>((resolve) => (froze = resolve));
  const sleepy = createApp({ pool: freezesAfterRecordingASend(db.pool, 6_000, froze), platform: watch(w.instagram, w.calls), clock: w.clock, activity: w.activity });

  await w.comments('ana');
  const wakesUp = sleepy.worker.drain();
  await frozen;
  await w.passes(61_000); // meanwhile the rest of the system moves on, as it would after a crash
  assert.deepEqual(w.dmsTo('ana'), [QUESTION], 'missing, so sent once more by another worker');

  await wakesUp;
  await w.settle();
  assert.deepEqual(w.dmsTo('ana'), [QUESTION], 'the frozen worker did not send it again');
  assert.deepEqual(w.calls.refusedAsDuplicate, [], 'and did not try to');
});

// Two automations, one person

const DEMO_LINK = 'Book your demo: https://example.com/demo';

/** A second automation on the same account: "demo" gets the same question, then a different link. */
async function withDemoAutomation(w: World): Promise<void> {
  const graph = pricingGraph();
  (graph.nodes.trigger!.config as { keywords: string[] }).keywords = ['demo'];
  (graph.nodes.link!.config as { text: string }).text = DEMO_LINK;
  await publishAutomation(w.app, w.accountId, 'Demo', graph);
}

test('Two automations want Ana\'s email at once: she is asked once, and her one answer brings both links', async () => {
  const w = await honestWorld();
  await withDemoAutomation(w);
  await w.comments('ana', 'demo please');
  await w.comments('ana', 'pricing please');
  await w.settle();
  assert.deepEqual(w.dmsTo('ana'), [QUESTION], 'one question at a time');

  await w.writes('ana', 'ana@example.com');
  await w.settle();
  await w.passes('2m'); // the waiting conversation takes its turn
  assert.deepEqual(w.dmsTo('ana').sort(), [DEMO_LINK, LINK, QUESTION].sort(), 'never asked twice, no link missing');
});

test('Her email comes days late while another conversation of hers is open: it still reopens the one that asked', async () => {
  const w = await honestWorld();
  await withDemoAutomation(w);
  await w.comments('ana', 'pricing please');
  await w.settle();
  await w.passes('25h');
  assert.equal((await w.runOf('ana')).result, 'no_reply');

  w.instagram.setFaults({ tokenExpired: true }); // keeps the demo conversation open: its DM is held
  await w.comments('ana', 'demo please');
  await w.settle();
  w.instagram.setFaults({ tokenExpired: false });
  await w.app.accounts.reconnect(w.accountId);

  await w.writes('ana', 'ana@example.com');
  await w.settle();
  assert.ok(w.dmsTo('ana').includes(LINK), 'the late email was heard');
  assert.equal((await w.runOf('ana')).result, 'link_sent');
});

// Two events at the same moment, raced for real

const ROUNDS = 15;

test('Two events at the same moment, on two workers at once: every race ends with each message sent once', async (t) => {
  await t.test('Ana replies as her 24 hours expire: the reply takes precedence', () =>
    eachRound(async (w, [a, b]) => {
      await w.comments('ana');
      await w.settle();
      w.clock.skip(24 * HOUR);
      const reply = await messageEvent(w, 'ana', 'ana@example.com');
      await Promise.all([a.receive(reply).then(() => a.worker.drain()), b.worker.drain()]);
      await w.settle();
      assert.deepEqual(w.dmsTo('ana'), [QUESTION, LINK]);
      assert.equal((await w.runOf('ana')).result, 'link_sent');
    }));

  await t.test('Meta delivers the same comment twice, to two workers at once: stored once, one conversation', () =>
    eachRound(async (w, [a, b]) => {
      const comment = commentEvent(w, 'ana', await lostComment(w, 'ana', 'pricing'));
      assert.deepEqual((await Promise.all([a.receive(comment), b.receive(comment)])).sort(), ['duplicate', 'stored']);
      await Promise.all([a.worker.drain(), b.worker.drain()]);
      await w.settle();
      assert.deepEqual(w.dmsTo('ana'), [QUESTION]);
      assert.equal((await w.runs()).length, 1);
    }));

  await t.test('Ana comments twice in the same second: one conversation; the second comment gets only its public reply', () =>
    eachRound(async (w, [a, b]) => {
      const first = commentEvent(w, 'ana', await lostComment(w, 'ana', 'pricing'));
      const second = commentEvent(w, 'ana', await lostComment(w, 'ana', 'pricing??'));
      await Promise.all([a.receive(first).then(() => a.worker.drain()), b.receive(second).then(() => b.worker.drain())]);
      await w.settle();
      assert.deepEqual(w.dmsTo('ana'), [QUESTION]);
      assert.equal((await w.runs()).length, 1);
      assert.deepEqual(w.instagram.comments(w.accountId).map((c) => c.replies.length), [1, 1]);
    }));

  await t.test('Her email arrives days later, twice, on two workers at once: the conversation reopens once', () =>
    eachRound(async (w, [a, b]) => {
      await w.comments('ana');
      await w.settle();
      await w.passes('24h');
      await w.passes('2d');
      assert.equal((await w.runOf('ana')).result, 'no_reply');
      const reply = await messageEvent(w, 'ana', 'ana@example.com');
      await Promise.all([a.receive(reply).then(() => a.worker.drain()), b.receive(reply).then(() => b.worker.drain())]);
      await w.settle();
      assert.deepEqual(w.dmsTo('ana'), [QUESTION, LINK]);
      assert.equal((await w.runOf('ana')).result, 'link_sent');
    }));
});

/** Runs a race ROUNDS times, each on a fresh world with two extra workers whose commits are held back at random. */
async function eachRound(race: (w: World, workers: [App, App]) => Promise<void>): Promise<void> {
  const pools = [0, 1].map(() => new pg.Pool({ connectionString: db.url, max: 3 }));
  try {
    for (let round = 0; round < ROUNDS; round++) {
      const w = await honestWorld();
      const [a, b] = pools.map((pool) => createApp({ pool: jitteryCommits(pool), platform: watch(w.instagram, w.calls), clock: w.clock, activity: w.activity }));
      await race(w, [a!, b!]);
      assert.deepEqual(w.calls.refusedAsDuplicate, [], `round ${round}: no second private reply was even tried`);
    }
  } finally {
    await Promise.all(pools.map((pool) => pool.end()));
  }
}

// Helpers

/** Forks a worker, lets it drain, and SIGKILLs it at its first send: after Instagram delivered it, or before. */
async function workerKilledDuringItsFirstSend(w: World, instagramGotIt: boolean): Promise<NodeJS.Signals | null> {
  const child = fork(new URL('./support/worker-process.ts', import.meta.url), [db.url, w.clock.now().toISOString()], { serialization: 'advanced' });
  const exited = once(child, 'exit');
  child.on('message', async ({ id, method, args }: { id: number; method: keyof Platform; args: [Parameters<Platform["send"]>[0]] }) => {
    if (method === 'send') {
      if (instagramGotIt) await w.instagram.send(args[0]);
      child.kill('SIGKILL');
      return;
    }
    try {
      child.send({ id, result: await (w.instagram[method] as (...a: unknown[]) => Promise<unknown>)(...args) });
    } catch (error) {
      child.send({ id, error: String(error) });
    }
  });
  const [, signal] = (await exited) as [number | null, NodeJS.Signals | null];
  return signal;
}

/** A comment whose webhook is lost, so the test can deliver it itself. */
async function lostComment(w: World, user: string, text: string): Promise<string> {
  w.instagram.setFaults({ loseWebhooks: true });
  const id = await w.comments(user, text);
  w.instagram.setFaults({ loseWebhooks: false });
  return id;
}

function commentEvent(w: World, userId: string, eventId: string): InboundEvent {
  const comment = w.instagram.comments(w.accountId).find((c) => c.id === eventId)!;
  return { kind: 'comment', accountId: w.accountId, eventId, userId, postId: comment.postId, text: comment.text, at: comment.at, fromAccount: false, isReply: false };
}

/** The person writes; the webhook is held back so the test can deliver it, twice or at the same moment as something else. */
async function messageEvent(w: World, userId: string, text: string): Promise<InboundEvent> {
  w.instagram.setFaults({ loseWebhooks: true });
  const eventId = await w.writes(userId, text);
  w.instagram.setFaults({ loseWebhooks: false });
  return { kind: 'message', accountId: w.accountId, eventId, userId, text, at: w.clock.now() };
}

/** A pool whose transactions hold their commit back 0-15 ms, so two workers' transactions overlap. */
function jitteryCommits(pool: pg.Pool): pg.Pool {
  return wrapClients(pool, async (text, run) => {
    if (text === 'commit') await sleep(Math.random() * 15);
    return run();
  });
}

/** A pool that, once, freezes for `ms` right after committing a send as 'sending' (a long GC pause, a stalled VM). */
function freezesAfterRecordingASend(pool: pg.Pool, ms: number, froze: () => void): pg.Pool {
  let recording = false;
  let done = false;
  return wrapClients(pool, async (text, run) => {
    if (!done && /set status = 'sending'/.test(text)) recording = true;
    const result = await run();
    if (recording && text === 'commit') {
      recording = false;
      done = true;
      froze();
      await sleep(ms);
    }
    return result;
  });
}
