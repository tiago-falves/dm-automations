import assert from 'node:assert/strict';
import { test } from 'node:test';
import { branch } from '../src/core/blocks/branch.ts';
import { captureEmail } from '../src/core/blocks/capture-email.ts';
import { commentKeyword } from '../src/core/blocks/comment-keyword.ts';
import { standardBlocks } from '../src/core/blocks/index.ts';
import { waitForReply } from '../src/core/blocks/wait-for-reply.ts';
import { foundInThread, isAnswerTo } from '../src/core/delivery.ts';
import { HOUR } from '../src/core/duration.ts';
import type { Graph } from '../src/core/graph.ts';
import { answerLate, interpret, newRun, type RunState, type Wake } from '../src/core/interpret.ts';
import { keywordClash, validate } from '../src/core/validate.ts';
import { LINK, pricingGraph, QUESTION } from './support/world.ts';

// The pure core: blocks, the interpreter and the publish checks, as plain functions on the pricing graph.

const NOW = new Date('2026-03-02T09:00:00Z');
const graph = pricingGraph();
const env = (email: string | null = null) => ({ now: NOW, contact: { email } });
const step = (state: RunState, wake: Wake, email: string | null = null) => interpret(graph, standardBlocks, state, wake, env(email));
const start: Wake = { type: 'start', comment: { commentId: 'c1', text: 'pricing please' } };
const waitingForReply = () => step(step(newRun(graph), start).state, { type: 'sent' }).state;

const problems = (g: Graph) => validate(g, standardBlocks).map((i) => `${i.nodeId ?? '-'}: ${i.message}`);
const edited = (change: (g: Graph) => void) => {
  const g = pricingGraph();
  change(g);
  return g;
};

// Blocks

test('The keyword matches as a word, whatever the case, accents or emoji, and never the account’s own comments or replies', () => {
  const config = commentKeyword.config.parse({ posts: 'all', keywords: ['pricing'] });
  const comment = (text: string, more: object = {}) => ({ commentId: 'c1', postId: 'p1', text, fromAccount: false, isReply: false, ...more });
  for (const text of ['pricing', 'Pricing please! 🔥', 'how much? PRICING']) assert.ok(commentKeyword.matches(config, comment(text)), text);
  for (const text of ['repricing', 'prices', '', '🔥']) assert.ok(!commentKeyword.matches(config, comment(text)), text);
  assert.ok(!commentKeyword.matches(config, comment('pricing', { fromAccount: true })));
  assert.ok(!commentKeyword.matches(config, comment('pricing', { isReply: true })));
});

test('Capture email takes the one address in a reply; none or two is no answer', () => {
  const config = captureEmail.config.parse({ from: 'wait.text' });
  const run = (text: string) => captureEmail.run({ config, outputs: { wait: { text } }, contact: { email: null } });
  assert.deepEqual(run("sure, it's Ana@Example.com thanks"), { outcome: 'email_received', output: { email: 'ana@example.com' }, saveEmail: 'ana@example.com' });
  assert.deepEqual(run('sure, send it'), { outcome: 'no_email' });
  assert.deepEqual(run('ana@example.com or ana@work.com'), { outcome: 'no_email' });
});

test('The branch asks whether the email is already known', () => {
  const config = branch.config.parse({ if: 'contact.email is set' });
  assert.deepEqual(branch.run({ config, outputs: {}, contact: { email: 'ana@example.com' } }), { outcome: 'yes' });
  assert.deepEqual(branch.run({ config, outputs: {}, contact: { email: null } }), { outcome: 'no' });
});

test('A wait defaults to 24 hours and allows up to 7 days', () => {
  assert.deepEqual(waitForReply.run({ config: waitForReply.config.parse({}), outputs: {}, contact: { email: null } }), { waitForReply: { timeoutMs: 24 * HOUR } });
  assert.ok(waitForReply.config.safeParse({ timeout: '7d' }).success);
  assert.ok(!waitForReply.config.safeParse({ timeout: '8d' }).success);
});

// The interpreter

test('The pricing story: ask, wait 24 hours, save the email, send the link, end', () => {
  const asked = step(newRun(graph), start);
  assert.deepEqual(asked.send, { nodeId: 'ask', stepKey: 'ask#1', text: QUESTION });
  assert.equal(asked.state.waitingFor, 'send');

  const waiting = waitingForReply();
  assert.equal(waiting.waitingFor, 'reply');
  assert.deepEqual(waiting.wakeAt, new Date(NOW.getTime() + 24 * HOUR));

  const replied = step(waiting, { type: 'reply', text: "it's ana@example.com" });
  assert.equal(replied.saveEmail, 'ana@example.com');
  assert.equal(replied.send?.text, LINK);
  const done = step(replied.state, { type: 'sent' }).state;
  assert.deepEqual([done.status, done.result, done.reopenable], ['ended', 'link_sent', false]);

  assert.equal(step(newRun(graph), start, 'ana@example.com').send?.text, LINK, 'a known email skips the question');
});

test('A late answer reopens a run that ended unanswered, only if it brings an email', () => {
  const ended = step(waitingForReply(), { type: 'timeout' }).state;
  assert.deepEqual([ended.result, ended.reopenable, ended.nodeId], ['no_reply', true, 'wait']);
  assert.equal(answerLate(graph, standardBlocks, ended, 'sorry, still interested', env()), null);
  assert.equal(answerLate(graph, standardBlocks, ended, 'ana@example.com', env())?.send?.text, LINK);

  const finished = step(step(waitingForReply(), { type: 'reply', text: 'ana@example.com' }).state, { type: 'sent' }).state;
  assert.equal(answerLate(graph, standardBlocks, finished, 'ben@example.com', env()), null, 'a finished run never reopens');
});

// The publish checks

test('The pricing automation passes every check; a loose end is named by its step', () => {
  assert.deepEqual(problems(pricingGraph()), []);
  assert.deepEqual(problems(edited((g) => delete g.nodes.wait!.next.no_reply)), ['wait: outcome "no_reply" leads nowhere']);
});

test("Meta's 24-hour rule: a second DM must follow a reply from the person", () => {
  assert.deepEqual(problems(edited((g) => (g.nodes.wait!.next.no_reply = 'link'))), [
    'link: this DM can be reached without a reply from the person, so Meta would refuse it (24-hour rule)',
  ]);
});

test('A loop must pass a step with maxVisits, so no run loops forever', () => {
  const loop = (g: Graph) => (g.nodes.capture!.next.no_email = 'ask');
  assert.deepEqual(problems(edited(loop)), ['ask: loop ask → wait → capture → ask needs a step with maxVisits']);
  const bounded = edited((g) => {
    loop(g);
    g.nodes.ask!.maxVisits = 2;
  });
  assert.deepEqual(problems(bounded), []);
});

test('Two automations clash when they share a keyword on the same posts', () => {
  const withTrigger = (keywords: string[], posts: 'all' | string[]) => edited((g) => Object.assign(g.nodes.trigger!.config as object, { keywords, posts }));
  assert.equal(keywordClash(withTrigger(['préço'], ['p1']), withTrigger(['preco'], ['p1', 'p2'])), 'préço');
  assert.equal(keywordClash(withTrigger(['pricing'], ['p1']), withTrigger(['pricing'], ['p2'])), null);
});

// Delivery

test('A check finds only our message sent since the attempt; only a reply after the question answers it', () => {
  const at = (ms: number) => new Date(NOW.getTime() + ms);
  assert.ok(foundInThread('Hi', at(HOUR), [{ text: 'Hi', at: at(HOUR + 1_000) }]));
  assert.ok(!foundInThread('Hi', at(HOUR), [{ text: 'Hi', at: at(0) }]), 'an older identical message is not this one');
  assert.ok(!foundInThread('Hi', at(HOUR), [{ text: 'Hello', at: at(HOUR + 1_000) }]));
  assert.ok(isAnswerTo(at(HOUR), at(HOUR + 1)));
  assert.ok(!isAnswerTo(at(HOUR), at(0)));
});
