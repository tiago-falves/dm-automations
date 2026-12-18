import { z } from 'zod';
import { DAY, parseDuration } from '../duration.ts';
import type { Block } from './block.ts';

const config = z.object({
  timeout: z
    .string()
    .default('24h')
    .refine((t) => /^\d+[mhd]$/.test(t) && parseDuration(t) <= 7 * DAY, 'a duration up to 7d, like 24h'),
});

/** Nothing runs while waiting: the run is a row until the reply (or the timeout) wakes it. */
export const waitForReply: Block<z.infer<typeof config>> = {
  type: 'wait_for_reply@1',
  config,
  outcomes: ['replied', 'no_reply'],
  unanswered: ['no_reply'],
  run: (ctx) => ({ waitForReply: { timeoutMs: parseDuration(ctx.config.timeout) } }),
};
