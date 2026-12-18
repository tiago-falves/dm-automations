import { z } from 'zod';
import { findEmail } from '../text.ts';
import type { Block } from './block.ts';

const config = z.object({
  from: z.string().regex(/^[\w-]+\.text$/, 'a reply, like "wait.text"'),
  saveToContact: z.boolean().default(true),
});

export const captureEmail: Block<z.infer<typeof config>> = {
  type: 'capture_email@1',
  config,
  outcomes: ['email_received', 'no_email'],
  unanswered: ['no_email'],

  validate(node, graph) {
    const source = (node.config as { from?: string }).from?.split('.')[0];
    return source && graph.nodes[source]?.type.startsWith('wait_for_reply@')
      ? []
      : [`"from" must name a wait_for_reply step`];
  },

  // "sure it's ana@example.com thanks" -> ana@example.com. Two different addresses are no clear answer.
  run(ctx) {
    const source = ctx.config.from.split('.')[0]!;
    const email = findEmail(String(ctx.outputs[source]?.text ?? ''));
    if (!email) return { outcome: 'no_email' };
    return {
      outcome: 'email_received',
      output: { email },
      ...(ctx.config.saveToContact && { saveEmail: email }),
    };
  },
};
