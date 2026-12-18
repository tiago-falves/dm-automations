import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import type { App } from '../app.ts';
import { FAULTS } from '../adapters/fake-instagram.ts';
import { HOUR } from '../core/duration.ts';
import type { Simulation } from '../demo/simulation.ts';
import type { InboundEvent } from '../ports.ts';
import { found, HttpError, parse, Reply, type Routes } from './server.ts';

const id = z.coerce.number().int().positive();
const recordingKey = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);

// What the existing receiver hands over once it has verified Meta's signature and normalised the payload.
const common = { accountId: id, eventId: z.string().min(1), userId: z.string().min(1), text: z.string(), at: z.coerce.date() };
const webhook: z.ZodType<InboundEvent> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('comment'), ...common, postId: z.string().min(1), fromAccount: z.boolean(), isReply: z.boolean() }),
  z.object({ kind: z.literal('message'), ...common }),
  z.object({ kind: z.literal('echo'), ...common }),
]);

// The graph's shape only: the publish checks then say what is wrong with its steps.
const node = z.object({
  type: z.string(),
  config: z.unknown(),
  next: z.record(z.string(), z.union([z.string(), z.object({ end: z.string() })])),
  maxVisits: z.number().int().positive().optional(),
});
const newAutomation = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(300).optional(),
  graph: z.object({ start: z.string(), nodes: z.record(z.string(), node) }),
});

/**
 * The product's side of the API: the webhook, and the account's automations, for the page and for an AI agent.
 * `world` is read per request, since the demo swaps in a fresh App on every reset. In the product, the account
 * comes from the caller's login.
 */
export function productRoutes(world: () => { app: App; accountId: number }): Routes {
  const app = () => world().app;
  return {
    // Answered only once the event is stored: Meta retries until it gets its 200.
    'POST /webhooks/instagram': async ({ body }) => ({ result: await app().receive(parse(webhook, body)) }),
    'GET /automations': () => app().automations.list(world().accountId),
    // Created and published at once, or refused with every issue of the publish checks.
    'POST /automations': async ({ body }) => {
      const created = await app().automations.create({ ...parse(newAutomation, body), accountId: world().accountId }, 'api');
      return new Reply('issues' in created ? 422 : 201, created);
    },
    'GET /automations/:id': async ({ params }) => {
      const { graph, ...view } = found(await app().automations.get(parse(id, params.id)), 'automation');
      return { ...view, ...graph };
    },
    // So a run on v1 is still drawn on v1 after an edit.
    'GET /automations/:id/versions/:version': async ({ params }) => {
      const { graph, ...view } = found(await app().automations.version(parse(id, params.id), parse(id, params.version)), 'version');
      return { ...view, ...graph };
    },
  };
}

// Demo only: the controls of the simulation page (docs/demo-api.md). Nothing here exists in the product.

const STATE_EVERY_MS = 250; // at most 4 state events a second
const RETRY_MS = 1_000; // how soon a browser reconnects after the stream drops
const KEEPALIVE_MS = 15_000; // a comment line now and then, so proxies keep the stream open

const message = z.object({ author: z.string().trim().min(1).max(40), text: z.string().trim().min(1).max(1000) });

export function simRoutes(sim: Simulation): Routes {
  return {
    'GET /sim/state': () => sim.state(),
    // A scenario's first real run, kept so later visitors see it at once. First write wins; a reset keeps them.
    'GET /sim/recordings/:key': async ({ params }) => new Reply(200, await sim.recording(parse(recordingKey, params.key))), // null: not kept yet
    'PUT /sim/recordings/:key': async ({ params, body }) => {
      const kept = await sim.keepRecording(parse(recordingKey, params.key), parse(z.record(z.string(), z.unknown()), body));
      if (!kept) throw new HttpError(409, 'already kept');
      return new Reply(201, undefined);
    },
    'GET /sim/events': ({ headers, res }) => events(sim, Number(headers['last-event-id']) || 0, res),
    'POST /sim/automation/select': async ({ body }) => {
      const selected = parse(z.object({ id }), body).id;
      if (!(await sim.select(selected))) throw new HttpError(404, `no automation ${selected}`);
    },
    'POST /sim/reset': () => sim.reset(),

    'POST /sim/comment': async ({ body }) => {
      const { author, text } = parse(message, body);
      return { commentId: await sim.comment(author, text) };
    },
    'POST /sim/dm': async ({ body }) => {
      const { author, text, atTimeout } = parse(message.extend({ atTimeout: z.boolean().optional() }), body);
      await sim.dm(author, text, atTimeout);
    },
    'POST /sim/team-dm': async ({ body }) => {
      const { author, text } = parse(message, body);
      await sim.teamDm(author, text);
    },
    // Reconnecting gives the account a new login, so the expired-login fault ends with it.
    'POST /sim/reconnect': () => (sim.setFaults({ tokenExpired: false }), sim.world.app.accounts.reconnect(sim.world.accountId)),
    'POST /sim/automation/pause': () => sim.world.app.automations.pause(sim.world.selected),
    'POST /sim/automation/resume': () => sim.world.app.automations.resume(sim.world.selected),
    'POST /sim/viral': async ({ body }) => {
      const { count } = parse(z.object({ count: z.number().int().min(1).max(20_000) }), body);
      await sim.viral(count);
      return new Reply(202, { count });
    },
    'POST /sim/faults': ({ body }) => sim.setFaults(parse(z.object(Object.fromEntries(FAULTS.map((fault) => [fault, z.boolean()]))).partial().strict(), body)),
    'POST /sim/clock/skip': ({ body }) => {
      sim.skip(parse(z.object({ hours: z.number().positive().max(24 * 30) }), body).hours * HOUR);
      return { now: sim.world.clock.now() };
    },
  };
}

/** The live stream: every activity (first what the page missed), and the state whenever it changed. */
function events(sim: Simulation, lastId: number, res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
  res.write(`retry: ${RETRY_MS}\n\n`);
  const send = (event: string, data: unknown, id?: number) => res.write(`${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  for (const entry of sim.feed.since(lastId)) send('activity', entry, entry.id);
  const unsubscribe = sim.feed.subscribe((entry) => send('activity', entry, entry.id));

  let last = '';
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const state = await sim.state();
      const json = JSON.stringify(state);
      if (json !== last) send('state', state);
      last = json;
    } catch {
      // a reset is under way: the next tick sees the new world
    } finally {
      busy = false;
    }
  };
  const timers = [setInterval(tick, STATE_EVERY_MS), setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS)];
  res.on('close', () => {
    unsubscribe();
    for (const timer of timers) clearInterval(timer);
  });
  void tick();
}
