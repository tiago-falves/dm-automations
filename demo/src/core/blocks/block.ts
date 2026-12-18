import type { z } from 'zod';
import type { Graph, GraphNode } from '../graph.ts';

// A block is a plug-in: the platform's fixed building blocks, each with fixed outcomes.
// Blocks are pure. They never call the platform, touch the database or read the clock:
// they return an Effect and the engine does the work. That is why one engine can promise
// "never twice" for all of them, and why each block is tested as a plain function.

export type Outputs = Record<string, Record<string, unknown>>; // node id -> what that node produced

export interface StepContext<Config> {
  config: Config;
  outputs: Outputs;
  contact: { email: string | null };
}

export type Effect =
  | { outcome: string; output?: Record<string, unknown>; saveEmail?: string } // continue now
  | { send: { text: string } } // the engine records and sends it; resumes with sent | not_delivered
  | { waitForReply: { timeoutMs: number } }; // resumes with replied | no_reply

export interface Block<Config = unknown> {
  type: string; // "send_dm@1": a block whose behaviour changes ships as @2
  config: z.ZodType<Config>;
  outcomes: readonly string[];
  /** Outcomes that mean the person's question went unanswered: a later answer may reopen the run. */
  unanswered?: readonly string[];
  /** Rules that span steps, checked at publish. */
  validate?(node: GraphNode, graph: Graph): string[];
  run(ctx: StepContext<Config>): Effect;
}

export interface IncomingComment {
  commentId: string;
  postId: string;
  text: string;
  fromAccount: boolean; // the account's own comment
  isReply: boolean; // a reply to another comment
}

/** A trigger is the first node of a graph. It decides which comments start a run. */
export interface TriggerBlock<Config = unknown> extends Block<Config> {
  trigger: true;
  matches(config: Config, comment: IncomingComment): boolean;
  /** The public reply under the comment, once the first DM settles. Null for none. */
  publicReply(config: Config, comment: { commentId: string; dmDelivered: boolean }): string | null;
}

export function isTrigger(block: Block): block is TriggerBlock {
  return 'trigger' in block && block.trigger === true;
}
