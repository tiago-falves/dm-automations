import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { standardBlocks } from '../src/core/blocks/index.ts';
import { validate } from '../src/core/validate.ts';
import { Simulation } from '../src/demo/simulation.ts';
import { productRoutes, simRoutes } from '../src/http/routes.ts';
import { httpServer } from '../src/http/server.ts';
import { freshDatabase, type TestDatabase } from './support/world.ts';

// What `npm start` serves, on a fresh database and a free port.

interface Activity {
  id: number;
  kind: string;
  author: string | null;
  text: string;
  detail: { fact: string; kind?: string; result?: string };
}

let db: TestDatabase;
let sim: Simulation;
let server: ReturnType<typeof httpServer>;
let url: string;

before(async () => {
  db = await freshDatabase();
  sim = new Simulation(db.pool);
  await sim.reset();
  server = httpServer({ ...productRoutes(() => sim.world), ...simRoutes(sim) });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  url = `http://localhost:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await sim.close();
  await db.drop();
});

const get = async (path: string) => (await fetch(url + path)).json();
const post = async (path: string, body: unknown = {}) => {
  const res = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
};

test('A webhook is answered once it is stored, its copy is recognised, and a bad one is a 400', async () => {
  const comment = { kind: 'comment', accountId: 1, eventId: 'c_hook', userId: 'u_zoe', postId: 'post_1', text: 'pricing', at: new Date().toISOString(), fromAccount: false, isReply: false };
  assert.deepEqual((await post('/webhooks/instagram', comment)).body, { result: 'stored' });
  assert.deepEqual((await post('/webhooks/instagram', comment)).body, { result: 'duplicate' });
  assert.equal((await post('/webhooks/instagram', { kind: 'comment', accountId: 1 })).status, 400);
  assert.equal((await get('/automations/1')).start, 'trigger', 'the page draws the live graph');
});

test('An agent creates an automation: refused with the validator\'s issues, or published, listed and answering comments at once', async () => {
  const trigger = (keywords: string[], next: string) => ({ type: 'comment_keyword@1', config: { posts: 'all', keywords }, next: { matched: next } });
  const dm = { type: 'send_dm@1', config: { text: 'Here you go: https://example.com/recipe' }, next: { sent: { end: 'link_sent' }, not_delivered: { end: 'dm_not_delivered' } } };
  const invalid = { start: 'trigger', nodes: { trigger: trigger(['recipe'], 'link'), link: { ...dm, next: { sent: 'nowhere' } } } };
  assert.equal((await post('/automations', { name: 'No graph' })).status, 400);
  assert.deepEqual(await post('/automations', { name: 'Broken', graph: invalid }), { status: 422, body: { issues: validate(invalid, standardBlocks) } });
  const clash = { start: 'trigger', nodes: { trigger: trigger(['pricing'], 'link'), link: dm } };
  assert.match((await post('/automations', { name: 'Clash', graph: clash })).body.issues[0].message, /"pricing" is already a keyword/);

  const graph = { start: 'trigger', nodes: { trigger: trigger(['recipe'], 'link'), link: dm } };
  const created = await post('/automations', { name: 'Recipe', description: 'Sends the recipe link.', graph });
  assert.equal(created.status, 201);
  assert.equal(created.body.version, 1);
  const { id } = created.body;
  assert.deepEqual((await get('/automations')).at(-1), { id, name: 'Recipe', description: 'Sends the recipe link.', status: 'live', keywords: ['recipe'] });
  assert.deepEqual((await get('/sim/state')).automations.at(-1), { id, name: 'Recipe', description: 'Sends the recipe link.' });

  await post('/sim/comment', { author: 'Zoe', text: 'Recipe please!' });
  assert.deepEqual(await until(async () => (await get('/sim/state')).conversations.Zoe?.map((m: { text: string }) => m.text)), [dm.config.text]);

  assert.equal((await post('/sim/automation/select', { id })).status, 204);
  const state = await get('/sim/state');
  assert.deepEqual([state.automation.id, state.automations.length, state.comments.length], [id, 3, 0], 'a fresh world that keeps every automation');
  assert.match(state.post.caption, /“recipe”/);
});

test('The stream sends each activity as one plain sentence, and replays what a page missed', async () => {
  await post('/sim/reset');
  const stream = await open();
  await post('/sim/comment', { author: 'Ben', text: 'pricing?' });
  const lines = await stream.until((a) => a.kind === 'waiting_for_reply');
  const sent = lines.find((a) => a.kind === 'sent')!;
  assert.deepEqual([sent.author, sent.text, sent.detail.kind], ['Ben', 'Sent once', 'private_reply']);
  assert.deepEqual(lines.map((a) => a.text), [
    'Comment stored once',
    'Conversation started',
    'Written down before sending',
    'Sent once',
    'Sleeping until Ben replies (up to 24 h)',
  ]);
  stream.close();

  const missed = await open(lines[1]!.id);
  const replayed = await missed.until((a) => a.kind === 'waiting_for_reply');
  assert.deepEqual(replayed.map((a) => a.id), lines.slice(2).map((a) => a.id));
  missed.close();
});

/** Polls until `value` returns something. */
async function until<T>(value: () => Promise<T | undefined>): Promise<T> {
  for (const giveUp = Date.now() + 10_000; Date.now() < giveUp; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const found = await value();
    if (found !== undefined) return found;
  }
  throw new Error('timed out');
}

/** Opens the event stream, as the page's EventSource does. */
async function open(lastEventId?: number) {
  const controller = new AbortController();
  const res = await fetch(`${url}/sim/events`, { signal: controller.signal, headers: lastEventId ? { 'last-event-id': String(lastEventId) } : {} });
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  const lines: Activity[] = [];
  let buffer = '';
  return {
    /** Reads activities until one passes `done`. */
    async until(done: (a: Activity) => boolean): Promise<Activity[]> {
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        for (;;) {
          buffer += (await reader.read()).value;
          for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
            const event = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const data = /^event: activity\ndata: (.*)$/m.exec(event)?.[1];
            if (data) lines.push(JSON.parse(data));
            if (data && done(lines.at(-1)!)) return lines;
          }
        }
      } finally {
        clearTimeout(timer);
      }
    },
    close: () => controller.abort(),
  };
}

test('A recording is kept once: the first write wins and a reset keeps it', async () => {
  const at = `${url}/sim/recordings/pricing-happy`;
  const put = (body: unknown) => fetch(at, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(await (await fetch(at)).json(), null, 'not kept yet: null, not a 404 the browser would log');
  assert.equal((await put({ events: [1], runs: [] })).status, 201);
  assert.equal((await put({ events: [2], runs: [] })).status, 409);
  await fetch(`${url}/sim/reset`, { method: 'POST' });
  assert.deepEqual(await (await fetch(at)).json(), { events: [1], runs: [] });
  assert.equal((await fetch(`${url}/sim/recordings/bad key!`)).status, 400);
});
