import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { freshDatabase, LINK, QUESTION, type TestDatabase, world } from './support/world.ts';

// The pricing story from pricing-automation.json, end to end.

let db: TestDatabase;
before(async () => (db = await freshDatabase()));
after(() => db.drop());

test('Ana comments "pricing", gives her email and gets the link', async () => {
  const w = await world(db.pool);
  const commentId = await w.comments('ana', 'Pricing please! 🔥');
  await w.settle();

  assert.deepEqual(w.dmsTo('ana'), [QUESTION]);
  assert.deepEqual(w.instagram.comments(w.accountId).find((c) => c.id === commentId)?.replies.map((r) => r.text).length, 1);
  assert.equal((await w.runOf('ana')).waitingFor, 'reply');

  await w.passes('10m');
  await w.writes('ana', "sure, it's ana@example.com thanks");
  await w.settle();

  assert.deepEqual(w.dmsTo('ana'), [QUESTION, LINK]);
  const run = await w.runOf('ana');
  assert.equal(run.result, 'link_sent');
  assert.deepEqual(
    await w.stepsOf('ana'),
    ['outcome:matched', 'outcome:no', 'waiting:send', 'outcome:sent', 'waiting:reply', 'outcome:replied', 'outcome:email_received', 'waiting:send', 'outcome:sent', 'result:link_sent'],
  );
  assert.deepEqual((await w.sendsOf('ana')).map((s) => [s.kind, s.status]), [['private_reply', 'sent'], ['comment_reply', 'sent'], ['dm', 'sent']]);
});

test('A returning person whose email is saved gets the link straight away', async () => {
  const w = await world(db.pool);
  await w.comments('ana');
  await w.settle();
  await w.writes('ana', 'ana@example.com');
  await w.settle();

  await w.passes('3d');
  await w.comments('ana', 'pricing again?');
  await w.settle();

  assert.deepEqual(w.dmsTo('ana'), [QUESTION, LINK, LINK]);
  assert.equal(w.delivered('ana').at(-2)?.kind, 'private_reply', 'the link answers the new comment privately');
  assert.equal((await w.runOf('ana')).result, 'link_sent');
});

test('A reply without an email ends as replied_without_email, and nothing more is sent', async () => {
  const w = await world(db.pool);
  await w.comments('ana');
  await w.settle();
  await w.writes('ana', 'what is this about?');
  await w.settle();
  await w.passes('2d');

  assert.deepEqual(w.dmsTo('ana'), [QUESTION]);
  assert.equal((await w.runOf('ana')).result, 'replied_without_email');
});

test('No reply in 24 hours ends as no_reply, and nothing is sent after the question', async () => {
  const w = await world(db.pool);
  await w.comments('ana');
  await w.settle();
  await w.passes('23h');
  assert.equal((await w.runOf('ana')).status, 'waiting');

  await w.passes('1h');
  assert.equal((await w.runOf('ana')).result, 'no_reply');
  await w.passes('3d');
  assert.deepEqual(w.dmsTo('ana'), [QUESTION]);
});

test('An email two days after the timeout reopens the conversation and sends the link', async () => {
  const w = await world(db.pool);
  await w.comments('ana');
  await w.settle();
  await w.passes('24h');
  const timedOut = await w.runOf('ana');
  assert.equal(timedOut.result, 'no_reply');

  await w.passes('2d');
  await w.writes('ana', 'sorry, missed this: ana@example.com');
  await w.settle();

  const reopened = await w.runOf('ana');
  assert.equal(reopened.id, timedOut.id, 'the same run, reopened in place');
  assert.equal(reopened.result, 'link_sent');
  assert.deepEqual(w.dmsTo('ana'), [QUESTION, LINK]);
  assert.ok(w.activity.events.some((e) => e.kind === 'run_reopened'));
});

test('A message she wrote just before the question never answers it, even seconds before', async () => {
  const w = await world(db.pool);
  await w.writes('ana', 'hello??');
  await w.settle();
  await w.passes(2_000); // inside the few seconds allowed for clock differences
  await w.comments('ana', 'pricing');
  await w.settle();
  await w.passes('2d');

  assert.deepEqual(w.dmsTo('ana'), [QUESTION]);
  assert.equal((await w.runOf('ana')).result, 'no_reply');
});

test('An email she sends right after commenting, before the question goes out, is kept and used', async () => {
  const w = await world(db.pool);
  await w.comments('ana', 'pricing');
  await w.writes('ana', 'ana@example.com');
  await w.settle();

  assert.deepEqual(w.dmsTo('ana'), [QUESTION, LINK]);
  assert.equal((await w.runOf('ana')).result, 'link_sent');
});
