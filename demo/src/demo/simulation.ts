import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import { SimClock } from '../adapters/clock.ts';
import { FakeInstagram, type Faults } from '../adapters/fake-instagram.ts';
import { resetDatabase } from '../adapters/postgres.ts';
import { createApp, type App } from '../app.ts';
import { BUDGETS } from '../core/delivery.ts';
import type { Graph } from '../core/graph.ts';
import type { ActivityEvent } from '../ports.ts';
import { narrate, type Narration } from './narrate.ts';

// The demo: people comment and write, Instagram misbehaves, time flies. It drives the real engine through the App,
// against a fake Instagram and a simulated clock. Every automation of the demo account is live at once (their
// keywords differ); the page shows the selected one. Named people (whoever the page types) appear on the page;
// the crowd of a viral post only counts, in the queue.


interface Definition {
  name: string;
  description: string | null;
  graph: Graph;
}

/** The examples every demo starts with, in this order. Automations created through the API are added after them. */
const EXAMPLES: Definition[] = ['pricing-automation.json', 'examples/webinar-ask-twice.json'].map((file) => {
  const { name, description, start, nodes } = JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
  return { name, description, graph: { start, nodes } };
});

export const HANDLE = 'studio.nova';
const MAX_RECORDINGS = 200; // the page has about 50 (scenarios x automations); a cap keeps strangers from filling the disk
const POST_ID = 'post_1'; // the fake Instagram's one post

// Simulated time runs this fast during a viral burst: 675 private replies an hour is then about 40 a second, which
// one worker on a laptop keeps up with. Faster, the queue would fall behind the clock and miss Meta's 7-day deadline.
const VIRAL_SPEED = 200;
const VIRAL_LANES = 8; // webhooks arriving at the same time
const ANSWER_EVERY = 4; // one fan in four answers the question, when the automation asks one
const QUEUE_LINE_EVERY = 100; // private replies to the crowd between two queue lines
const FEED_KEEP = 2_000;

export interface FeedEntry extends Narration {
  id: number;
  at: Date;
  author: string | null;
  runId: number | null;
  nodeId: string | null; // the graph step, null for the comment itself (the trigger)
}

/**
 * The activity feed the page shows, since the last reset. A page that reconnects gets what it missed
 * (Last-Event-ID) and a page that opens gets the story so far.
 */
export class Feed {
  #entries: FeedEntry[] = [];
  #lastId = 0; // never restarts, so a reconnecting page never mistakes a new entry for one it has
  readonly #listeners = new Set<(entry: FeedEntry) => void>();

  publish(entry: Omit<FeedEntry, 'id'>): void {
    const numbered = { id: ++this.#lastId, ...entry };
    this.#entries.push(numbered);
    if (this.#entries.length > FEED_KEEP) this.#entries.splice(0, this.#entries.length - FEED_KEEP);
    for (const listener of this.#listeners) listener(numbered);
  }

  since(lastId = 0): FeedEntry[] {
    return this.#entries.filter((entry) => entry.id > lastId);
  }

  clear(): void {
    this.#entries = [];
  }

  subscribe(listener: (entry: FeedEntry) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

/** One clean demo world: a fake Instagram with one connected account, its post, and every automation live. */
interface World {
  app: App;
  instagram: FakeInstagram;
  clock: SimClock;
  accountId: number;
  selected: number; // the automation the page shows
  names: Map<string, string>; // user id -> name, for the named people
  crowd: { fans: number; answer: boolean; sent: number; dropped: number };
  closed: boolean; // a reset replaced it: background work about it stops
}

export type SimState = Awaited<ReturnType<Simulation['state']>>;

export class Simulation {
  readonly feed = new Feed();
  readonly #pool: pg.Pool;
  #world: World | undefined;
  #scripted = false;
  #resetting: Promise<unknown> = Promise.resolve(); // one reset at a time, even on a double click
  readonly #background = new Set<Promise<unknown>>(); // work a reset must wait for

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  get world(): World {
    return this.#world!;
  }

  /**
   * A clean slate: empty database, a new fake Instagram with no faults, speed 1, and every automation live again,
   * the same ones in the same order. `select` (an automation's id) changes the one the page shows.
   */
  reset(select?: number): Promise<void> {
    const done = this.#resetting.then(() => this.#reset(select));
    this.#resetting = done.catch(() => {});
    return done;
  }

  /** Resets with this automation selected. False when the demo account has no such automation. */
  async select(id: number): Promise<boolean> {
    const known = (await this.world.app.automations.list(this.world.accountId)).some((a) => a.id === id);
    if (known) await this.reset(id);
    return known;
  }

  async #reset(select = this.#world?.selected): Promise<void> {
    const old = this.#world;
    const definitions = old ? await this.#definitions(old) : EXAMPLES.map((example) => ({ ...example, id: 0 }));
    await this.close();
    await resetDatabase(this.#pool);
    this.feed.clear();
    this.#scripted = false;
    const clock = new SimClock(new Date());
    let world: World | undefined; // events from building the world itself (publishing again) are not part of the story
    const instagram = new FakeInstagram({ clock, deliver: (event) => app.receive(event) });
    const app = createApp({ pool: this.#pool, platform: instagram, clock, activity: { emit: (event) => world && this.#onActivity(world, event) } });
    const accountId = await app.accounts.connect('instagram');
    const ids: number[] = [];
    for (const { name, description, graph } of definitions) {
      const created = await app.automations.create({ accountId, name, description, graph }, 'user:owner');
      if ('issues' in created) throw new Error(`"${name}" does not publish: ${JSON.stringify(created.issues)}`);
      ids.push(created.id);
    }
    const selected = ids[Math.max(0, definitions.findIndex((d) => d.id === select))]!;
    world = this.#world = { app, instagram, clock, accountId, selected, names: new Map(), crowd: { fans: 0, answer: false, sent: 0, dropped: 0 }, closed: false };
    app.worker.start();
  }

  /** The live and paused automations of a world, oldest first, to publish (live) again in the next one. */
  async #definitions({ app, accountId }: World): Promise<(Definition & { id: number })[]> {
    const views = await Promise.all((await app.automations.list(accountId)).map((a) => app.automations.get(a.id)));
    return views.filter((view) => view?.status === 'live' || view?.status === 'paused').map((view) => view!);
  }

  async close(): Promise<void> {
    if (!this.#world) return;
    this.#world.closed = true;
    await this.#world.app.worker.stop();
    await Promise.allSettled(this.#background);
  }

  /** A scripted story moves the engine itself, step by step, so it plays the same way every time. */
  async script(on: boolean): Promise<void> {
    this.#scripted = on;
    if (on) await this.world.app.worker.stop();
    else this.world.app.worker.start();
  }

  /** In a scripted story: do all the work that is due now. Otherwise the background workers do it. */
  async settle(): Promise<void> {
    if (this.#scripted) await this.world.app.worker.drain();
  }

  /** The post and DMs as people see them in Instagram, and the named people's runs as the backend sees them. */
  async state() {
    const { app, instagram, names, accountId, selected, clock } = this.world;
    const named = [...names.keys()];
    const nameOf = (userId: string) => names.get(userId) ?? userId;
    const [automations, runs, [queue]] = await Promise.all([
      app.automations.list(accountId),
      this.#pool.query<{ automationId: number; userId: string; version: number; status: string; waitingFor: string | null; result: string | null; wakeAt: Date | null; steps: string[] }>(
        `select r.id, r.automation_id as "automationId", c.platform_user_id as "userId", v.version_no as version, r.status,
                r.waiting_for as "waitingFor", r.result, r.wake_at as "wakeAt",
                array(select s.node_id from run_steps s where s.run_id = r.id order by s.seq) as steps
           from runs r join contacts c on c.id = r.contact_id join automation_versions v on v.id = r.version_id
          where r.account_id = $1 and c.platform_user_id = any($2) order by r.id`,
        [accountId, named],
      ),
      this.#pool.query<{ queued: number; sending: number; sent: number }>(
        `select count(*) filter (where status = 'queued')::int as queued,
                count(*) filter (where status in ('sending', 'checking'))::int as sending,
                count(*) filter (where status not in ('queued', 'sending', 'checking'))::int as sent
           from sends where account_id = $1 and kind = 'private_reply'`,
        [accountId],
      ).then((r) => r.rows),
    ]);
    const automation = automations.find((a) => a.id === selected)!;

    return {
      clock: { now: clock.now(), speed: clock.speed },
      account: { handle: HANDLE },
      automations: automations.map(({ id, name, description }) => ({ id, name, description })),
      automation,
      post: { id: POST_ID, caption: `New post ✨ Comment “${automation.keywords[0]}” and we’ll DM you.` },
      comments: instagram
        .comments(accountId)
        .filter((c) => names.has(c.userId))
        .map((c) => ({ id: c.id, author: nameOf(c.userId), text: c.text, at: c.at, ...(c.replies[0] && { publicReply: c.replies[0].text }) })),
      conversations: Object.fromEntries(
        named
          .map((userId) => [nameOf(userId), instagram.thread(accountId, userId).map(({ from, text, at }) => ({ from, text, at }))] as const)
          .filter(([, thread]) => thread.length > 0),
      ),
      runs: runs.rows.map(({ userId, steps, ...run }) => {
        const path = steps.filter((id, i) => id !== steps[i - 1]); // node ids in the order the run visited them
        return { ...run, author: nameOf(userId), step: path.at(-1) ?? null, path };
      }),
      queue: { ...queue!, perHour: BUDGETS.private_reply.perHour },
      faults: this.setFaults({}),
    };
  }

  // Recordings: each scenario's first real run, kept in a demo-only table that a reset never clears.

  async recording(key: string): Promise<unknown> {
    await this.#recordingsTable();
    return (await this.#pool.query('select body from demo_recordings where key = $1', [key])).rows[0]?.body ?? null;
  }

  /** False when the key is already kept, or the demo already keeps as many as it allows. */
  async keepRecording(key: string, body: unknown): Promise<boolean> {
    await this.#recordingsTable();
    const { rowCount } = await this.#pool.query(
      `insert into demo_recordings (key, body) select $1, $2 where (select count(*) from demo_recordings) < ${MAX_RECORDINGS}
       on conflict do nothing`,
      [key, body],
    );
    return rowCount === 1;
  }

  #recordingsTable(): Promise<unknown> {
    return this.#pool.query('create table if not exists demo_recordings (key text primary key, body jsonb not null, at timestamptz not null default now())');
  }

  // People. Instagram knows them by id, so each name gets a stable one.

  comment(author: string, text: string): Promise<string> {
    return this.world.instagram.comment(this.world.accountId, this.#idOf(author), text);
  }

  /** With `atTimeout`, the reply lands at the very instant the person's reply timer fires: the person's lock decides. */
  async dm(author: string, text: string, atTimeout = false): Promise<void> {
    const userId = this.#idOf(author);
    if (atTimeout) {
      const { rows } = await this.#pool.query<{ at: Date | null }>(
        `select min(r.wake_at) as at from runs r join contacts c on c.id = r.contact_id
          where c.platform_user_id = $1 and r.waiting_for = 'reply'`,
        [userId],
      );
      const at = rows[0]?.at;
      if (at) this.world.clock.skip(Math.max(0, at.getTime() - this.world.clock.now().getTime()));
    }
    await this.world.instagram.personWrites(this.world.accountId, userId, text);
  }

  /** Someone on the owner's team types to the person by hand: the automation steps back. */
  async teamDm(author: string, text: string): Promise<void> {
    await this.world.instagram.teamWrites(this.world.accountId, this.#idOf(author), text);
  }

  /** A crowd comments the selected automation's keyword within seconds. If it asks a question, one fan in four answers with an email. */
  async viral(count: number): Promise<void> {
    const world = this.world;
    const { graph } = (await world.app.automations.get(world.selected))!;
    const keyword = (graph.nodes[graph.start]!.config as { keywords: string[] }).keywords[0]!;
    const comments = [keyword, `${keyword} please!`, `${keyword} 🙏`, keyword.toUpperCase()];
    world.crowd.answer = Object.values(graph.nodes).some((node) => node.type.startsWith('wait_for_reply@'));
    world.clock.setSpeed(VIRAL_SPEED);
    const n = count.toLocaleString('en-US');
    this.feed.publish({
      at: world.clock.now(),
      kind: 'viral',
      author: null,
      runId: null,
      nodeId: null,
      text: `${n} people comment “${keyword}” at once`,
      detail: { fact: `${n} webhooks · each stored once · private replies paced at ${BUDGETS.private_reply.perHour} an hour` },
    });
    const fans = Array.from({ length: count }, () => `fan_${++world.crowd.fans}`);
    let next = 0;
    const lane = async () => {
      while (next < fans.length && !world.closed) {
        const i = next++;
        await world.instagram.comment(world.accountId, fans[i]!, comments[i % comments.length]!);
      }
    };
    this.#track(world, Promise.all(Array.from({ length: VIRAL_LANES }, lane)));
  }

  // Instagram and time.

  setFaults(faults: Partial<Faults>): Faults {
    return this.world.instagram.setFaults(faults);
  }

  skip(ms: number): void {
    this.world.clock.skip(ms);
  }

  #idOf(name: string): string {
    const userId = `ig_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
    this.world.names.set(userId, name);
    return userId;
  }

  #onActivity(world: World, event: ActivityEvent): void {
    if (world.closed) return;
    if (event.userId && !world.names.has(event.userId)) return this.#onCrowd(world, event);
    const author = event.userId ? world.names.get(event.userId)! : null;
    const line = narrate(event, author);
    if (line) this.feed.publish({ at: event.at, author, runId: event.runId ?? null, nodeId: event.nodeId ?? null, ...line });
  }

  /** The crowd shows as one queue line now and then, not line by line. A fan who got the question may answer it a moment later. */
  #onCrowd(world: World, event: ActivityEvent): void {
    if (event.detail?.sendKind !== 'private_reply') return;
    const { crowd } = world;
    if (event.kind === 'send_expired') crowd.dropped++;
    if (event.kind !== 'sent') return;
    crowd.sent++;
    if (crowd.sent % QUEUE_LINE_EVERY === 0 || crowd.sent + crowd.dropped === crowd.fans) {
      const dropped = crowd.dropped ? `${crowd.dropped.toLocaleString('en-US')} dropped` : 'none dropped';
      this.feed.publish({
        at: event.at,
        kind: 'queue',
        author: null,
        runId: null,
        nodeId: null,
        text: `${crowd.sent.toLocaleString('en-US')} of ${crowd.fans.toLocaleString('en-US')} sent, ${BUDGETS.private_reply.perHour} an hour, ${dropped}`,
        detail: { fact: `private replies · token bucket ${BUDGETS.private_reply.perHour}/h, burst ${BUDGETS.private_reply.burst}` },
      });
    }
    const n = Number(event.userId!.replace('fan_', ''));
    if (!crowd.answer || n % ANSWER_EVERY !== 0) return;
    const answer = async () => {
      await sleep(300 + Math.random() * 1_200);
      if (!world.closed) await world.instagram.personWrites(world.accountId, event.userId!, `sure! fan${n}@example.com`);
    };
    this.#track(world, answer());
  }

  #track(world: World, work: Promise<unknown>): void {
    const tracked = work.catch((error) => {
      if (!world.closed) console.error(error); // after a reset, failing on the emptied database is expected
    });
    this.#background.add(tracked);
    tracked.finally(() => this.#background.delete(tracked));
  }
}
