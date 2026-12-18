import { z } from 'zod';
import type { Block } from './block.ts';

// One condition from a fixed list, so the validator can reason about every path.
const CONDITIONS = {
  'contact.email is set': (ctx: { contact: { email: string | null } }) => ctx.contact.email !== null,
} as const;

const config = z.object({ if: z.enum(Object.keys(CONDITIONS) as [keyof typeof CONDITIONS]) });

export const branch: Block<z.infer<typeof config>> = {
  type: 'branch@1',
  config,
  outcomes: ['yes', 'no'],
  run: (ctx) => ({ outcome: CONDITIONS[ctx.config.if](ctx) ? 'yes' : 'no' }),
};
