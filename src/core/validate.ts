import type { Blocks } from './blocks/index.ts';
import { isTrigger } from './blocks/block.ts';
import { DAY, HOUR, parseDuration } from './duration.ts';
import { isEnd, type Graph, type NodeId } from './graph.ts';
import { normalise } from './text.ts';

// The publish checks. One validator for the form, the API and AI agents: each problem names its step.

export interface Issue {
  nodeId?: NodeId;
  message: string;
}

const PRIVATE_REPLY_WINDOW = 7 * DAY;
const MESSAGING_WINDOW = 24 * HOUR;

export function validate(graph: Graph, blocks: Blocks): Issue[] {
  const structural = checkStructure(graph, blocks);
  if (structural.length > 0) return structural; // the path checks below need a well-formed graph
  return [...checkLoops(graph), ...checkMessagingWindow(graph)];
}

/** Blocks exist, configs fit their schemas, one trigger, every outcome wired, every step reachable. */
function checkStructure(graph: Graph, blocks: Blocks): Issue[] {
  const issues: Issue[] = [];
  const start = graph.nodes[graph.start];
  if (!start) return [{ message: `start "${graph.start}" is not a step` }];

  for (const [nodeId, node] of Object.entries(graph.nodes)) {
    const block = blocks.get(node.type);
    if (!block) {
      issues.push({ nodeId, message: `unknown block "${node.type}"` });
      continue;
    }
    const parsed = block.config.safeParse(node.config);
    if (!parsed.success) {
      for (const problem of parsed.error.issues) {
        issues.push({ nodeId, message: `config ${problem.path.join('.') || '(root)'}: ${problem.message}` });
      }
    }
    if (isTrigger(block) !== (nodeId === graph.start)) {
      issues.push({ nodeId, message: isTrigger(block) ? 'a trigger must be the start step' : 'the start step must be a trigger' });
    }
    for (const outcome of block.outcomes) {
      const edge = node.next[outcome];
      if (edge === undefined) issues.push({ nodeId, message: `outcome "${outcome}" leads nowhere` });
      else if (!isEnd(edge) && !graph.nodes[edge]) issues.push({ nodeId, message: `outcome "${outcome}" leads to missing step "${edge}"` });
      else if (isEnd(edge) && !/^[a-z][a-z0-9_]*$/.test(edge.end)) issues.push({ nodeId, message: `result "${edge.end}" must be snake_case` });
    }
    for (const outcome of Object.keys(node.next)) {
      if (!block.outcomes.includes(outcome)) issues.push({ nodeId, message: `"${node.type}" has no outcome "${outcome}"` });
    }
    for (const message of block.validate?.(node, graph) ?? []) issues.push({ nodeId, message });
  }
  if (issues.length > 0) return issues;

  const reachable = new Set<NodeId>();
  const visit = (id: NodeId): void => {
    if (reachable.has(id)) return;
    reachable.add(id);
    for (const edge of Object.values(graph.nodes[id]!.next)) if (!isEnd(edge)) visit(edge);
  };
  visit(graph.start);
  for (const nodeId of Object.keys(graph.nodes)) {
    if (!reachable.has(nodeId)) issues.push({ nodeId, message: 'not reachable from the trigger' });
  }
  return issues;
}

/** Every loop passes a step with maxVisits, so no run loops forever. */
function checkLoops(graph: Graph): Issue[] {
  const issues: Issue[] = [];
  const path: NodeId[] = [];
  const walk = (id: NodeId): void => {
    const at = path.indexOf(id);
    if (at >= 0) {
      const loop = path.slice(at);
      if (!loop.some((n) => graph.nodes[n]!.maxVisits !== undefined)) {
        issues.push({ nodeId: id, message: `loop ${[...loop, id].join(' → ')} needs a step with maxVisits` });
      }
      return;
    }
    path.push(id);
    for (const edge of Object.values(graph.nodes[id]!.next)) if (!isEnd(edge)) walk(edge);
    path.pop();
  };
  walk(graph.start);
  return issues;
}

/**
 * Meta's rule on every path: a DM is either the run's first (the private reply to the comment)
 * or follows a reply from the person, which opens a 24-hour window.
 */
function checkMessagingWindow(graph: Graph): Issue[] {
  const issues = new Map<NodeId, Issue>();
  const walk = (id: NodeId, sentBefore: boolean, windowOpen: boolean, seen: Set<NodeId>): void => {
    if (seen.has(id)) return; // loops are bounded by checkLoops
    const node = graph.nodes[id]!;
    const isSend = node.type.startsWith('send_dm@');
    if (isSend && sentBefore && !windowOpen) {
      issues.set(id, { nodeId: id, message: 'this DM can be reached without a reply from the person, so Meta would refuse it (24-hour rule)' });
    }
    for (const [outcome, edge] of Object.entries(node.next)) {
      if (isEnd(edge)) continue;
      const opens = outcome === 'replied' ? true : outcome === 'no_reply' ? false : windowOpen;
      walk(edge, sentBefore || isSend, opens, new Set(seen).add(id));
    }
  };
  walk(graph.start, false, false, new Set());
  return [...issues.values()];
}

/** The longest a run can take, for the run-age alert: an upper bound over every path. */
export function maxRunTimeMs(graph: Graph): number {
  const longest = (id: NodeId, sentBefore: boolean, seen: Set<NodeId>): number => {
    if (seen.has(id)) return 0;
    const node = graph.nodes[id]!;
    const isSend = node.type.startsWith('send_dm@');
    const own = isSend
      ? sentBefore ? MESSAGING_WINDOW : PRIVATE_REPLY_WINDOW
      : node.type.startsWith('wait_for_reply@') ? parseDuration((node.config as { timeout?: string }).timeout ?? '24h') : 0;
    const visits = node.maxVisits ?? 1;
    const after = Object.values(node.next).map((edge) =>
      isEnd(edge) ? 0 : longest(edge, sentBefore || isSend, new Set(seen).add(id)),
    );
    return own * visits + Math.max(0, ...after);
  };
  return longest(graph.start, false, new Set());
}

/** Two live automations on one account must never both match a comment. */
export function keywordClash(graph: Graph, other: Graph): string | null {
  const a = triggerConfig(graph);
  const b = triggerConfig(other);
  if (!a || !b) return null;
  const samePosts = a.posts === 'all' || b.posts === 'all' || a.posts.some((p) => (b.posts as string[]).includes(p));
  if (!samePosts) return null;
  const words = new Set(b.keywords.map(normalise));
  return a.keywords.find((kw) => words.has(normalise(kw))) ?? null;
}

function triggerConfig(graph: Graph): { posts: 'all' | string[]; keywords: string[] } | null {
  const node = graph.nodes[graph.start];
  return node?.type.startsWith('comment_keyword@') ? (node.config as { posts: 'all' | string[]; keywords: string[] }) : null;
}
