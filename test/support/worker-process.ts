import pg from 'pg';
import { SimClock } from '../../src/adapters/clock.ts';
import { createApp } from '../../src/app.ts';
import type { Platform } from '../../src/ports.ts';

// A worker in its own process, so a test can really kill it (SIGKILL) in the middle of a send.
// Instagram stays in the test's process: every platform call is a message to the parent, which answers it.
// Usage: fork(this file, [databaseUrl, now]); it drains the work that is due, then exits.

const [url, now] = process.argv.slice(2) as [string, string];
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
let lastCall = 0;

process.on('message', ({ id, result, error }: { id: number; result?: unknown; error?: string }) => {
  const call = waiting.get(id)!;
  waiting.delete(id);
  if (error) call.reject(new Error(error));
  else call.resolve(result);
});

const platform = new Proxy({} as Platform, {
  get: (_, method: string) => (...args: unknown[]) =>
    new Promise((resolve, reject) => {
      const id = ++lastCall;
      waiting.set(id, { resolve, reject });
      process.send!({ id, method, args });
    }),
});

const pool = new pg.Pool({ connectionString: url });
const app = createApp({ pool, platform, clock: new SimClock(new Date(now), 0), activity: { emit: () => {} } });
await app.worker.drain();
await pool.end();
process.exit(0);
