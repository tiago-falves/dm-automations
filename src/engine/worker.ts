import { setTimeout as sleep } from 'node:timers/promises';
import { Busy } from './engine.ts';

/** One piece of the engine's background work. True when it found something to do. */
export type Job = () => Promise<boolean>;

const IDLE_MS = 50;

export function createWorker(jobs: Job[]) {
  let running = false;
  let loops: Promise<void>[] = [];

  const loop = async (job: Job): Promise<void> => {
    while (running) {
      try {
        if (!(await job())) await sleep(IDLE_MS);
      } catch (error) {
        if (!(error instanceof Busy)) console.error(error);
        await sleep(IDLE_MS);
      }
    }
  };

  return {
    /** Background loops, for the server. */
    start(): void {
      if (running) return;
      running = true;
      loops = jobs.map(loop);
    },

    async stop(): Promise<void> {
      running = false;
      await Promise.all(loops);
    },

    /** Do every piece of work that is due now, until none is left. Tests and the story use this. */
    async drain(): Promise<void> {
      for (let worked = true; worked; ) {
        worked = false;
        for (const job of jobs) if (await busyMeansWorked(job)) worked = true;
      }
    },
  };
}

/** A transaction that lost a lock race wrote nothing: the work is still there for the next round. */
async function busyMeansWorked(job: Job): Promise<boolean> {
  try {
    return await job();
  } catch (error) {
    if (error instanceof Busy) return true;
    throw error;
  }
}
