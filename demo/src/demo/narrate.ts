import { HOUR } from '../core/duration.ts';
import type { ActivityEvent, SendKind } from '../ports.ts';

// The backend's activity as one short, plain line for someone watching the demo, shown under the message it is
// about, with a technical fact behind it. A line under a message describes what kept it safe, not the message.

export interface Narration {
  kind: string;
  text: string;
  detail: { fact: string; kind?: SendKind; result?: string };
}

const NOUN: Record<SendKind, string> = { private_reply: 'private reply', dm: 'DM', comment_reply: 'public reply' };

/** `who` is the person's display name, or null for events about the account or an automation. Null: no line. */
export function narrate(event: ActivityEvent, who: string | null): Narration | null {
  const d = event.detail ?? {};
  const run = `run #${event.runId}`;
  const sendKind = d.sendKind as SendKind | undefined;
  const noun = sendKind ? NOUN[sendKind] : 'message';
  const chat = sendKind === 'comment_reply' ? 'the replies' : 'the chat';
  const say = (text: string, fact: string, result?: string, kind: string = event.kind): Narration => ({
    kind,
    text,
    detail: { fact, ...(sendKind && { kind: sendKind }), ...(result && { result }) },
  });

  switch (event.kind) {
    case 'comment_received':
      return say('Comment stored once', 'webhook stored · inbound_events');
    case 'duplicate_ignored':
      return say('Second copy of the webhook ignored', 'unique (account, kind, event id) · copy skipped');
    case 'catch_up_found':
      return say('Catch-up found a comment the webhook missed', 'recent comments read · same once-only insert');
    case 'run_started':
      return say('Conversation started', `${run} · started`);
    case 'already_in_conversation':
      return say('Already in a conversation: no second one', 'one open run per person');
    case 'send_recorded':
      return say('Written down before sending', 'sends · queued → sending · committed before the call');
    case 'sent':
      return say('Sent once', 'sends · sending → sent · budget ticket taken');
    case 'send_failed':
      return say(`Instagram refused the ${noun}`, 'sends · → failed');
    case 'send_unknown':
      return say(`Marked unknown: the ${noun} is never resent, the conversation carries on`, 'sends · checking → unknown · never retried');
    case 'send_expired':
      return say(`Past Meta’s deadline: ${noun} dropped, never sent`, 'sends · queued → expired');
    case 'send_unconfirmed':
      // The engine only knows the outcome is unknown; the fake Instagram's error says why.
      return String(d.error).includes('worker died')
        ? say('Worker crashed before sending', 'sends · sending · outcome unknown', undefined, 'worker_crashed')
        : say(`No answer from Instagram: ${chat} will be checked`, 'sends · sending · no confirmation');
    case 'send_checked': {
      const check = String(d.check);
      const text = { found: `Checked ${chat}: already there, not resent`, missing: `Checked ${chat}: not there, sending once more` }[check];
      return say(text ?? `Couldn’t read ${chat}: not resent`, `delivery check after 1 min · ${check}`, check);
    }
    case 'waiting_for_reply': {
      if (!d.wakeAt) return null; // the reply was already in: the next line is about it
      const hours = Math.round((new Date(d.wakeAt as Date).getTime() - event.at.getTime()) / HOUR);
      return say(`Sleeping until ${who ?? 'they'} replies (up to ${hours} h)`, `${run} · waiting · a timer in the row, nothing running`);
    }
    case 'send_resent':
      return say('Sent once more, the only resend allowed', 'sends · checking → queued · attempt 2 of 2');
    case 'rate_limited':
      return say('Instagram said slow down: sends wait, nothing dropped', 'account breaker · open until the retry time');
    case 'breaker_opened':
      return say('Instagram login expired: sends held until the account reconnects', 'account breaker · open · token_expired');
    case 'breaker_closed':
      return say('Account reconnected: held sends go out', 'account breaker · closed');
    case 'automation_paused':
      return say('Automation paused: new comments start nothing, replies are kept, sends wait', 'automations.status · paused');
    case 'automation_resumed':
      return say('Automation resumed: waiting sends go out', 'automations.status · live');
    case 'reply_received':
      return d.recovered
        ? say('Reply found by reading the chat', 'webhook lost · conversation read before the timeout')
        : say('Reply stored once', 'webhook stored · inbound_events');
    case 'email_saved':
      return say(`Email saved: ${d.email}`, 'contacts.email');
    case 'no_email':
      return say('No email in the reply', 'capture_email → no_email');
    case 'timed_out':
      return say('No reply in time', 'wait_for_reply → no_reply');
    case 'run_reopened':
      return say('Late reply, conversation reopened', `${run} · reopened · history kept`);
    case 'run_ended': {
      const result = String(d.result);
      const text = result === 'error' ? 'Stopped on an error after 3 tries, flagged' : `Done: ${result.replaceAll('_', ' ')}`;
      return say(text, `${run} · ended: ${result}`, result);
    }
    case 'step_retried':
      return say(`A step failed (try ${d.failures} of 3), retrying`, `${run} · ${d.error}`);
    case 'automation_published':
      return d.version === 1
        ? say(`New automation “${d.name}” published`, 'automation_versions · v1 · live')
        : say(`“${d.name}” v${d.version} published`, `automation_versions · v${d.version}`);
    default:
      return null; // the demo has no switch that causes the rest
  }
}
