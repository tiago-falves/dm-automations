import type { Block } from './block.ts';
import { branch } from './branch.ts';
import { captureEmail } from './capture-email.ts';
import { commentKeyword } from './comment-keyword.ts';
import { sendDm } from './send-dm.ts';
import { waitForReply } from './wait-for-reply.ts';

/** The blocks an owner can use. A new trigger or action is one new file and one line here. */
export type Blocks = ReadonlyMap<string, Block<any>>;

export function blockRegistry(blocks: Block<any>[]): Blocks {
  return new Map(blocks.map((b) => [b.type, b]));
}

export const standardBlocks: Blocks = blockRegistry([commentKeyword, branch, sendDm, waitForReply, captureEmail]);
