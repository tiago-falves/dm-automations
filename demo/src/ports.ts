// The engine's ports: what it needs from Instagram (or Facebook), a clock, and somewhere to report what it did.
// Each has a fake for tests and the demo (src/adapters).

import type { SendKind } from './core/delivery.ts';

export type { SendKind };

export interface Clock {
  now(): Date;
}

// What the backend did, as it happens: the demo page's live feed and the story command read this.
// Emitted only after the transaction that made it true has committed.

export type ActivityKind =
  | 'comment_received' | 'duplicate_ignored' | 'catch_up_found'
  | 'run_started' | 'already_in_conversation'
  | 'send_queued' | 'send_recorded' | 'sent' | 'send_failed' | 'send_unconfirmed'
  | 'send_checked' | 'send_resent' | 'send_expired' | 'send_unknown' | 'rate_limited' | 'breaker_opened' | 'breaker_closed'
  | 'waiting_for_reply' | 'reply_received' | 'email_saved' | 'no_email' | 'timed_out'
  | 'run_reopened' | 'taken_over' | 'run_ended' | 'step_retried'
  | 'automation_published' | 'automation_paused' | 'automation_resumed';

export interface ActivityEvent {
  kind: ActivityKind;
  at: Date;
  accountId?: number;
  userId?: string;
  runId?: number;
  nodeId?: string; // the graph step it is about, so the demo can light it
  detail?: Record<string, unknown>; // e.g. { sendKind: 'dm', text }, { result: 'link_sent' }, { check: 'found' }
}

export interface ActivitySink {
  emit(event: ActivityEvent): void;
}

// The brief says receiving and sending already exist; this is the narrow interface the engine uses for them.

export interface OutgoingMessage {
  accountId: number;
  kind: SendKind;
  userId: string; // the person (for a private reply: the comment's author)
  commentId?: string; // private_reply and comment_reply answer this comment
  text: string;
}

export interface ThreadMessage {
  messageId: string;
  from: 'account' | 'person';
  text: string;
  at: Date;
}

export interface CommentReply {
  text: string;
  at: Date;
}

/**
 * A refusal the platform explained. Anything else thrown by send() (a timeout, a dropped
 * connection, a crash) means the outcome is unknown: the message may or may not have gone out.
 */
export class PlatformError extends Error {
  readonly kind: 'temporary' | 'permanent' | 'auth' | 'already_replied';
  readonly retryAfterMs: number | undefined;
  constructor(kind: PlatformError['kind'], message: string, retryAfterMs?: number) {
    super(message);
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface Platform {
  send(message: OutgoingMessage): Promise<{ messageId: string }>;
  /** The DM thread with one person, oldest first. Throws when it can't be read. */
  readConversation(accountId: number, userId: string): Promise<ThreadMessage[]>;
  /** The account's replies under one comment. Throws when they can't be read. */
  readCommentReplies(accountId: number, commentId: string): Promise<CommentReply[]>;
  /** Comments made since a time on the account's posts, for the catch-up of lost webhooks. */
  recentComments(accountId: number, since: Date): Promise<InboundEvent[]>;
}

/** A webhook, already verified and normalised by the existing receiver. */
export type InboundEvent =
  | {
      kind: 'comment';
      accountId: number;
      eventId: string; // the comment id
      userId: string;
      postId: string;
      text: string;
      at: Date;
      fromAccount: boolean;
      isReply: boolean;
    }
  | { kind: 'message'; accountId: number; eventId: string; userId: string; text: string; at: Date }
  /** Meta echoes every message the account sends, ours and those typed by the owner's team. */
  | { kind: 'echo'; accountId: number; eventId: string; userId: string; text: string; at: Date };
