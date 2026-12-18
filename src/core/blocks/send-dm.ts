import { z } from 'zod';
import type { Block } from './block.ts';

const config = z.object({ text: z.string().min(1).max(1000) });

/** The first DM of a comment-triggered run is the private reply to that comment; later ones need Meta's 24-hour window. */
export const sendDm: Block<z.infer<typeof config>> = {
  type: 'send_dm@1',
  config,
  outcomes: ['sent', 'not_delivered'], // not_delivered: a permanent refusal no retry can fix
  run: (ctx) => ({ send: { text: ctx.config.text } }),
};
