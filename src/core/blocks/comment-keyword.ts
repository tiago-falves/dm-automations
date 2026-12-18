import { z } from 'zod';
import { normalise } from '../text.ts';
import type { TriggerBlock } from './block.ts';

const config = z.object({
  posts: z.union([z.literal('all'), z.array(z.string()).min(1)]),
  keywords: z.array(z.string().min(1)).min(1),
  match: z.enum(['word', 'contains', 'exact']).default('word'),
  publicReply: z
    .object({ variants: z.array(z.string().min(1)).min(1), ifNoDm: z.string().min(1) })
    .optional(),
});
type Config = z.infer<typeof config>;

function matchesKeyword(text: string, keyword: string, mode: Config['match']): boolean {
  const kw = normalise(keyword);
  if (mode === 'exact') return text === kw;
  if (mode === 'contains') return text.includes(kw);
  return ` ${text.replace(/[^\p{L}\p{N}]+/gu, ' ')} `.includes(` ${kw} `);
}

/** Deterministic, so a retried step picks the same variant. */
function pick<T>(items: readonly T[], seed: string): T {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return items[Math.abs(hash) % items.length]!;
}

export const commentKeyword: TriggerBlock<Config> = {
  type: 'comment_keyword@1',
  trigger: true,
  config,
  outcomes: ['matched'],

  // Only on the chosen posts. Never the account's own comments (its "Comment guide!" prompt
  // would trigger itself), never replies to comments, never empty text.
  matches(cfg, comment) {
    if (cfg.posts !== 'all' && !cfg.posts.includes(comment.postId)) return false;
    if (comment.fromAccount || comment.isReply) return false;
    const text = normalise(comment.text);
    return text !== '' && cfg.keywords.some((kw) => matchesKeyword(text, kw, cfg.match));
  },

  publicReply(cfg, { commentId, dmDelivered }) {
    if (!cfg.publicReply) return null;
    return dmDelivered ? pick(cfg.publicReply.variants, commentId) : cfg.publicReply.ifNoDm;
  },

  run: () => ({ outcome: 'matched' }),
};
