import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.ts';
import { HOUR } from '../src/core/duration.ts';
import { freshDatabase, inParallel, LINK, maxInAnyHour, pricingGraph, publishAutomation, QUESTION, START, type TestDatabase, world } from './support/world.ts';

// A viral post: 20,000 matching comments on one account, worked off by two workers on a fake clock.

const COMMENTS = 20_000;
const WORKERS = 2;
const STEP_MS = 30_000; // short enough that the private-reply bucket (burst 10) never fills up and caps the pace

let db: TestDatabase;
before(async () => (db = await freshDatabase()));
after(() => db.drop());

test('20,000 comments leave at the send budget, in about 30 hours, with nothing dropped, links in seconds and other accounts unaffected', async () => {
  const w = await world(db.pool);
  const workers = [w.app, ...Array.from({ length: WORKERS - 1 }, () => createApp({ pool: db.pool, platform: w.instagram, clock: w.clock, activity: w.activity }))];
  const drainAll = () => Promise.all(workers.map((app) => app.worker.drain()));
  const quiet = await w.app.accounts.connect('instagram');
  await publishAutomation(w.app, quiet, 'Pricing', pricingGraph());

  const fans = Array.from({ length: COMMENTS }, (_, i) => `fan${i}`);
  await inParallel(fans, 20, (fan) => w.comments(fan));
  await drainAll();

  const privateReplies = () => w.instagram.delivered().filter((d) => d.kind === 'private_reply' && d.accountId === w.accountId);
  let linkAskedAt: Date | null = null;
  let quietAskedAt: Date | null = null;
  for (let hour = 0; privateReplies().length < COMMENTS; ) {
    w.clock.skip(STEP_MS);
    if (Math.floor((w.clock.now().getTime() - START.getTime()) / HOUR) > hour) {
      hour++;
      if (hour === 5) {
        quietAskedAt = w.clock.now();
        await w.comments('ana', 'pricing', quiet);
      }
      if (hour === 10) {
        linkAskedAt = w.clock.now();
        await w.writes('fan0', 'fan0@example.com'); // fan0 got the question in the first minute
      }
    }
    await drainAll();
  }

  const replies = privateReplies();
  assert.equal(new Set(replies.map((d) => d.userId)).size, COMMENTS, 'every commenter got exactly one private reply');
  assert.equal(replies.length, COMMENTS);
  assert.ok(maxInAnyHour(replies.map((d) => d.at)) <= 750, "never over Meta's 750 an hour");
  const hours = (replies.at(-1)!.at.getTime() - replies[0]!.at.getTime()) / HOUR;
  assert.ok(hours > 29 && hours < 30.5, `about 30 hours (took ${hours.toFixed(1)})`);

  const link = w.instagram.delivered().find((d) => d.userId === 'fan0' && d.text === LINK);
  assert.ok(link && link.at.getTime() - linkAskedAt!.getTime() <= 5_000, 'the link went out within seconds, mid-backlog');
  const quietReply = w.instagram.delivered().find((d) => d.accountId === quiet && d.userId === 'ana');
  assert.equal(quietReply?.text, QUESTION);
  assert.ok(quietReply.at.getTime() - quietAskedAt!.getTime() <= 5_000, 'the other account was not slowed down');
});
