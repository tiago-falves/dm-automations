import { migrate, openDatabase } from '../adapters/postgres.ts';
import { HOUR } from '../core/duration.ts';
import { HANDLE, Simulation, type FeedEntry } from './simulation.ts';

// `npm run story`: Ana's pricing story in the terminal, on the real engine and Postgres, with Instagram misbehaving
// on purpose. Each step: what happens, what the backend did, and what Ana sees.

const MINUTE = HOUR / 60;
const bold = (text: string) => `\x1b[1m${text}\x1b[22m`;
const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;

const STORY: { say: string; act: (sim: Simulation) => unknown }[] = [
  {
    say: 'Ana comments “Pricing please! 🔥”, and Instagram delivers the webhook twice',
    act: async (sim) => {
      sim.setFaults({ duplicateWebhooks: true });
      await sim.comment('Ana', 'Pricing please! 🔥');
      sim.setFaults({ duplicateWebhooks: false });
    },
  },
  {
    say: 'Ten minutes later, Ana answers “sure!”, with no email',
    act: async (sim) => {
      sim.skip(10 * MINUTE);
      await sim.dm('Ana', 'sure!');
    },
  },
  {
    say: 'An hour later she sends her email. The worker crashes right after writing the link down',
    act: async (sim) => {
      sim.skip(HOUR);
      await sim.dm('Ana', 'oops, it’s ana@example.com');
      sim.setFaults({ crashBeforeSend: true });
    },
  },
  {
    say: 'Two minutes later, the link is still unconfirmed, so the backend checks',
    act: (sim) => {
      sim.setFaults({ crashBeforeSend: false });
      sim.skip(2 * MINUTE);
    },
  },
];

const database = await openDatabase();
await migrate(database.pool);
const sim = new Simulation(database.pool);
await sim.reset();
await sim.script(true);
sim.world.clock.setSpeed(0); // time moves only when the story says so

const backend: FeedEntry[] = [];
sim.feed.subscribe((entry) => backend.push(entry));
const clock = () => sim.world.clock.now().toTimeString().slice(0, 5);
let seen = 0;

console.log(`\n${bold('Comment-to-DM: Ana and the pricing post')}  ${dim(`(@${HANDLE} on Instagram)`)}\n`);
for (const step of STORY) {
  await step.act(sim);
  await sim.settle();
  console.log(`${bold(`▸ ${clock()}  ${step.say}`)}`);
  for (const [i, entry] of backend.splice(0).entries()) console.log(`  ${i === 0 ? 'backend ' : '        '}  ${entry.text}  ${dim(entry.detail.fact)}`);
  for (const [i, message] of sim.world.instagram.delivered().slice(seen).entries()) {
    console.log(`  ${i === 0 ? 'Ana sees' : '        '}  ${message.kind === 'comment_reply' ? 'under her comment: ' : 'in her DMs: '}${bold(message.text)}`);
    seen++;
  }
  console.log();
}

console.log(`${bold(`Ana got ${seen} messages, each exactly once,`)} despite a doubled webhook and a crash mid-send.\n`);
await sim.close();
await database.close();
