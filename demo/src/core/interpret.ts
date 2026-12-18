import type { Blocks } from './blocks/index.ts';
import type { Block, Effect, Outputs } from './blocks/block.ts';
import { isEnd, nodeOf, type Graph, type NodeId } from './graph.ts';

// The pure heart of the engine: given where a run is and what just happened,
// decide where it goes next. No I/O, no clock (the time comes in as a value).

export interface RunState {
  nodeId: NodeId; // current step; for a reopenable ended run, the wait it would resume at
  status: 'running' | 'waiting' | 'ended';
  waitingFor: 'send' | 'reply' | null;
  wakeAt: Date | null; // the reply timeout
  visits: Record<NodeId, number>;
  outputs: Outputs;
  result: string | null;
  reopenable: boolean; // ended with its question unanswered
}

/** What woke the run. */
export type Wake =
  | { type: 'start'; comment: { commentId: string; text: string } }
  | { type: 'sent' }
  | { type: 'not_delivered' }
  | { type: 'reply'; text: string }
  | { type: 'timeout' };

export interface StepLog {
  nodeId: NodeId;
  event: string; // "outcome:sent", "waiting:reply", "result:link_sent"
}

export interface Decision {
  state: RunState;
  send?: { nodeId: NodeId; stepKey: string; text: string }; // a send pauses the run, so at most one
  saveEmail?: string;
  log: StepLog[];
}

export interface Env {
  now: Date;
  contact: { email: string | null };
}

export function newRun(graph: Graph): RunState {
  return {
    nodeId: graph.start,
    status: 'running',
    waitingFor: null,
    wakeAt: null,
    visits: {},
    outputs: {},
    result: null,
    reopenable: false,
  };
}

export function interpret(graph: Graph, blocks: Blocks, current: RunState, wake: Wake, env: Env): Decision {
  const state: RunState = structuredClone(current);
  const decision: Decision = { state, log: [] };
  const contact = { ...env.contact };
  let lastWait = current.waitingFor === 'reply' ? current.nodeId : null;

  const enterAndRun = (nodeId: NodeId): Effect => {
    const node = nodeOf(graph, nodeId);
    const visits = (state.visits[nodeId] ?? 0) + 1;
    if (node.maxVisits !== undefined && visits > node.maxVisits) {
      throw new Error(`step "${nodeId}" visited more than its maxVisits (${node.maxVisits})`);
    }
    state.visits[nodeId] = visits;
    state.nodeId = nodeId;
    const block = blockOf(blocks, node.type);
    return block.run({ config: block.config.parse(node.config), outputs: state.outputs, contact });
  };

  // 1. Turn the wake into an outcome of the current step (or run the first step).
  let effect: Effect;
  switch (wake.type) {
    case 'start':
      state.outputs[graph.start] = { ...wake.comment };
      effect = enterAndRun(graph.start);
      break;
    case 'sent':
    case 'not_delivered':
      expectWaiting(current, 'send', wake);
      effect = { outcome: wake.type };
      break;
    case 'reply':
      expectWaiting(current, 'reply', wake);
      state.outputs[current.nodeId] = { text: wake.text };
      effect = { outcome: 'replied' };
      break;
    case 'timeout':
      expectWaiting(current, 'reply', wake);
      effect = { outcome: 'no_reply' };
      break;
  }
  state.status = 'running';
  state.waitingFor = null;
  state.wakeAt = null;

  // 2. Follow outcomes until the run sends, waits or ends.
  for (;;) {
    const nodeId = state.nodeId;
    if ('send' in effect) {
      state.status = 'waiting';
      state.waitingFor = 'send';
      decision.send = { nodeId, stepKey: sendStepKey(state), text: effect.send.text };
      decision.log.push({ nodeId, event: 'waiting:send' });
      return decision;
    }
    if ('waitForReply' in effect) {
      state.status = 'waiting';
      state.waitingFor = 'reply';
      state.wakeAt = new Date(env.now.getTime() + effect.waitForReply.timeoutMs);
      decision.log.push({ nodeId, event: 'waiting:reply' });
      return decision;
    }

    decision.log.push({ nodeId, event: `outcome:${effect.outcome}` });
    if (effect.output) state.outputs[nodeId] = { ...state.outputs[nodeId], ...effect.output };
    if (effect.saveEmail) contact.email = decision.saveEmail = effect.saveEmail;

    const node = nodeOf(graph, nodeId);
    const edge = node.next[effect.outcome];
    if (edge === undefined) throw new Error(`step "${nodeId}" has no edge for outcome "${effect.outcome}"`);
    if (isEnd(edge)) {
      const unanswered = blockOf(blocks, node.type).unanswered?.includes(effect.outcome) ?? false;
      state.status = 'ended';
      state.result = edge.end;
      state.reopenable = unanswered && lastWait !== null;
      if (state.reopenable) state.nodeId = lastWait!;
      decision.log.push({ nodeId, event: `result:${edge.end}` });
      return decision;
    }
    effect = enterAndRun(edge);
    if ('waitForReply' in effect) lastWait = edge;
  }
}

/**
 * A run that ended with its question unanswered, answered later: resume it at its wait with this reply.
 * Returns null unless the answer moves the conversation on (here: the reply must contain an email).
 */
export function answerLate(graph: Graph, blocks: Blocks, ended: RunState, text: string, env: Env): Decision | null {
  if (ended.status !== 'ended' || !ended.reopenable) return null;
  const waiting: RunState = { ...ended, status: 'waiting', waitingFor: 'reply', result: null, reopenable: false };
  const decision = interpret(graph, blocks, waiting, { type: 'reply', text }, env);
  return decision.state.status === 'ended' && decision.state.reopenable ? null : decision;
}

/** The send a run waiting at a send step is waiting for: one per visit, so a replayed step never sends twice. */
export function sendStepKey(state: Pick<RunState, 'nodeId' | 'visits'>): string {
  return `${state.nodeId}#${state.visits[state.nodeId]}`;
}

export function blockOf(blocks: Blocks, type: string): Block {
  const block = blocks.get(type);
  if (!block) throw new Error(`unknown block type "${type}"`);
  return block;
}

function expectWaiting(run: RunState, waitingFor: 'send' | 'reply', wake: Wake): void {
  if (run.status !== 'waiting' || run.waitingFor !== waitingFor) {
    throw new Error(`"${wake.type}" woke a run that is ${run.status}${run.waitingFor ? ` for ${run.waitingFor}` : ''}`);
  }
}
