// Composition root: wires the engine to its ports. Everything outside src/core and src/engine
// (HTTP, the demo, tests) uses the system only through this App.

import type pg from 'pg';
import { standardBlocks, type Blocks } from './core/blocks/index.ts';
import type { ActivitySink, Clock, InboundEvent, Platform } from './ports.ts';
import { accounts, automations } from './engine/automations.ts';
import { sqlOn, type Engine } from './engine/engine.ts';
import { matchEvents, receive } from './engine/matcher.ts';
import { checkUnconfirmed, sendDue } from './engine/sender.ts';
import { catchUp, expireOverdueSends, wakeDueRuns } from './engine/timers.ts';
import { createWorker } from './engine/worker.ts';

export interface AppDeps {
  pool: pg.Pool;
  platform: Platform;
  clock: Clock;
  activity: ActivitySink;
  blocks?: Blocks; // defaults to standardBlocks; tests add a faulty block
}

export type App = ReturnType<typeof createApp>;

export function createApp(deps: AppDeps) {
  const engine: Engine = { ...deps, sql: sqlOn(deps.pool), blocks: deps.blocks ?? standardBlocks, graphs: new Map(), calling: new Set() };
  return {
    /** The webhook receiver's call: stores the event once, then the worker handles it. */
    receive: (event: InboundEvent) => receive(engine, event),
    accounts: accounts(engine),
    automations: automations(engine),
    worker: createWorker([
      catchUp(engine),
      () => matchEvents(engine),
      () => wakeDueRuns(engine),
      () => expireOverdueSends(engine),
      () => sendDue(engine),
      () => checkUnconfirmed(engine),
    ]),
  };
}
