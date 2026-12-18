import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { freshDatabase, graphFrom, type TestDatabase, world } from './support/world.ts';

// Each example in examples/ (the demo starts with them) runs end to end on the engine, as written.

let db: TestDatabase;
before(async () => (db = await freshDatabase()));
after(() => db.drop());

/** What Ana writes after her comment, one reply at a time, and the DMs (by step) she has after each. */
const STORIES: Record<string, { replies: string[]; dms: string[][] }> = {
  'webinar-ask-twice.json': {
    replies: ['sure!', 'it’s ana@example.com'],
    dms: [['ask'], ['ask', 'again'], ['ask', 'again', 'invite']],
  },
};

for (const file of readdirSync(new URL('../examples', import.meta.url))) {
  test(`examples/${file} runs end to end`, async () => {
    const story = STORIES[file];
    assert.ok(story, `${file} needs a story in this test`);
    const graph = graphFrom(`examples/${file}`);
    const w = await world(db.pool, { graph });
    const textOf = (nodeId: string) => (graph.nodes[nodeId]!.config as { text: string }).text;
    const keyword = (graph.nodes[graph.start]!.config as { keywords: string[] }).keywords[0]!;

    await w.comments('ana', `${keyword} please!`);
    await w.settle();
    assert.deepEqual(w.dmsTo('ana'), story.dms[0]!.map(textOf));
    for (const [i, reply] of story.replies.entries()) {
      await w.writes('ana', reply);
      await w.settle();
      assert.deepEqual(w.dmsTo('ana'), story.dms[i + 1]!.map(textOf));
    }
    assert.equal((await w.runOf('ana')).result, 'invited');
  });
}
