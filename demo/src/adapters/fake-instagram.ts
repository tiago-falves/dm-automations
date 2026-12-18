import { HOUR } from '../core/duration.ts';
import { PlatformError, type Clock, type CommentReply, type InboundEvent, type OutgoingMessage, type Platform, type SendKind, type ThreadMessage } from '../ports.ts';

// Instagram as the engine sees it, in memory: posts' comments, one DM thread per person, the replies
// under comments, and Meta's rules (one private reply per comment, DMs only inside the 24-hour window).
// Webhooks go out through `deliver`; every message the account sends is echoed back, as Meta does.

// What can go wrong with Instagram, each switchable on its own.
export const FAULTS = [
  'duplicateWebhooks', // every webhook delivered twice
  'loseWebhooks', // webhooks never arrive; the comments and conversations still hold the truth
  'timeoutAfterSend', // the message is delivered, then the call times out
  'crashBeforeSend', // the call dies before reaching Instagram, like a worker crashing mid-call
  'slowCalls', // every call takes about 2 seconds
  'rateLimited', // sends are refused for now, retry after 60 s
  'tokenExpired', // the account's login expired: sends refused until it reconnects
  'readFails', // reading a conversation or a comment's replies fails
] as const;

type Fault = (typeof FAULTS)[number];
export type Faults = Record<Fault, boolean>;

/** A small seeded generator (mulberry32), so a chaos run can be replayed exactly. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const SLOW_CALL_MS = 2_000;
const RATE_LIMIT_RETRY_MS = 60_000;
const MESSAGING_WINDOW_MS = 24 * HOUR;

/** One message in a DM thread, as the person sees it. */
interface ThreadEntry {
  messageId: string;
  from: 'account' | 'person' | 'team';
  text: string;
  at: Date;
}

interface Comment {
  id: string;
  postId: string;
  userId: string;
  text: string;
  at: Date;
  replies: CommentReply[]; // the account's public replies under it
}

/** A message that actually reached Instagram. */
export interface Delivery {
  accountId: number;
  userId: string;
  kind: SendKind;
  commentId?: string;
  text: string;
  at: Date;
  messageId: string;
}

interface Options {
  clock: Clock;
  deliver: (event: InboundEvent) => Promise<unknown>;
}

export class FakeInstagram implements Platform {
  readonly #options: Options;
  #faults = Object.fromEntries(FAULTS.map((fault) => [fault, false])) as Faults;
  #rates: Partial<Record<Fault, number>> = {};
  #random: () => number = Math.random;
  readonly #comments = new Map<number, Comment[]>();
  readonly #privatelyReplied = new Set<string>(); // comment ids
  readonly #threads = new Map<string, ThreadEntry[]>();
  readonly #delivered: Delivery[] = [];
  #lastId = 0;

  constructor(options: Options) {
    this.#options = options;
  }

  // The Platform port.

  async send(message: OutgoingMessage): Promise<{ messageId: string }> {
    await this.#maybeSlow();
    if (this.#hits('crashBeforeSend')) throw new Error('the worker died before the call reached Instagram');
    if (this.#hits('tokenExpired')) throw new PlatformError('auth', 'the access token has expired');
    if (this.#hits('rateLimited')) throw new PlatformError('temporary', 'rate limited', RATE_LIMIT_RETRY_MS);

    const at = this.#options.clock.now();
    const messageId = this.#id('m');
    if (message.kind === 'comment_reply') {
      this.#commentOrRefuse(message).replies.push({ text: message.text, at });
    } else {
      if (message.kind === 'private_reply') {
        const comment = this.#commentOrRefuse(message);
        if (this.#privatelyReplied.has(comment.id)) throw new PlatformError('already_replied', 'this comment already has a private reply');
        this.#privatelyReplied.add(comment.id);
      } else if (!this.#windowOpen(message.accountId, message.userId, at)) {
        throw new PlatformError('permanent', 'outside the 24-hour messaging window');
      }
      this.#thread(message.accountId, message.userId).push({ messageId, from: 'account', text: message.text, at });
      // Meta retries a webhook it could not deliver; here a lost echo is covered by this call's answer or the delivery check.
      await this.#webhook({ kind: 'echo', accountId: message.accountId, eventId: messageId, userId: message.userId, text: message.text, at }).catch(() => {});
    }
    this.#delivered.push(Object.freeze({ ...message, at, messageId }));

    if (this.#hits('timeoutAfterSend')) throw new Error('Instagram took too long to answer');
    return { messageId };
  }

  async readConversation(accountId: number, userId: string): Promise<ThreadMessage[]> {
    await this.#maybeSlow();
    if (this.#hits('readFails')) throw new Error('could not read the conversation');
    return this.thread(accountId, userId).map((m) => ({ ...m, from: m.from === 'person' ? 'person' : 'account' }));
  }

  async readCommentReplies(accountId: number, commentId: string): Promise<CommentReply[]> {
    await this.#maybeSlow();
    if (this.#hits('readFails')) throw new Error("could not read the comment's replies");
    return structuredClone(this.#commentsOf(accountId).find((c) => c.id === commentId)?.replies ?? []);
  }

  async recentComments(accountId: number, since: Date): Promise<InboundEvent[]> {
    await this.#maybeSlow();
    return this.#commentsOf(accountId)
      .filter((c) => c.at >= since)
      .map((c) => this.#commentEvent(accountId, c));
  }

  // The control surface, for tests and the demo.

  /** Someone comments on the account's one post. */
  async comment(accountId: number, userId: string, text: string): Promise<string> {
    const comment: Comment = { id: this.#id('c'), postId: 'post_1', userId, text, at: this.#options.clock.now(), replies: [] };
    this.#commentsOf(accountId).push(comment);
    await this.#webhook(this.#commentEvent(accountId, comment));
    return comment.id;
  }

  async personWrites(accountId: number, userId: string, text: string): Promise<string> {
    const entry = this.#write(accountId, userId, 'person', text);
    await this.#webhook({ kind: 'message', accountId, eventId: entry.messageId, userId, text, at: entry.at });
    return entry.messageId;
  }

  /** Someone on the owner's team types in the Instagram inbox: Meta echoes it like any message the account sends. */
  async teamWrites(accountId: number, userId: string, text: string): Promise<string> {
    const entry = this.#write(accountId, userId, 'team', text);
    await this.#webhook({ kind: 'echo', accountId, eventId: entry.messageId, userId, text, at: entry.at });
    return entry.messageId;
  }

  thread(accountId: number, userId: string): ThreadEntry[] {
    return structuredClone(this.#threads.get(threadKey(accountId, userId)) ?? []);
  }

  comments(accountId: number): Comment[] {
    return structuredClone(this.#commentsOf(accountId));
  }

  setFaults(faults: Partial<Faults>): Faults {
    this.#faults = { ...this.#faults, ...faults };
    return this.faults();
  }

  faults(): Faults {
    return { ...this.#faults };
  }

  /** Chaos: each fault strikes each call (or webhook) with its own probability, from a seeded generator. */
  setFaultRates(rates: Partial<Record<Fault, number>>, seed: number): void {
    this.#rates = { ...rates };
    this.#random = seededRandom(seed);
  }

  /** Every message that actually reached Instagram, in order: the record to check for duplicates. */
  delivered(): readonly Delivery[] {
    return [...this.#delivered];
  }

  async #webhook(event: InboundEvent): Promise<void> {
    if (this.#hits('loseWebhooks')) return;
    await this.#options.deliver(event);
    if (this.#hits('duplicateWebhooks')) await this.#options.deliver(event);
  }

  #hits(fault: Fault): boolean {
    return this.#faults[fault] || this.#random() < (this.#rates[fault] ?? 0);
  }

  async #maybeSlow(): Promise<void> {
    if (this.#hits('slowCalls')) await new Promise((resolve) => setTimeout(resolve, SLOW_CALL_MS));
  }

  #id(prefix: 'c' | 'm'): string {
    return `${prefix}_${++this.#lastId}`;
  }

  #commentsOf(accountId: number): Comment[] {
    let comments = this.#comments.get(accountId);
    if (!comments) this.#comments.set(accountId, (comments = []));
    return comments;
  }

  #commentOrRefuse(message: OutgoingMessage): Comment {
    const comment = this.#commentsOf(message.accountId).find((c) => c.id === message.commentId);
    if (!comment) throw new PlatformError('permanent', 'the comment no longer exists');
    return comment;
  }

  #commentEvent(accountId: number, c: Comment): InboundEvent {
    return { kind: 'comment', accountId, eventId: c.id, userId: c.userId, postId: c.postId, text: c.text, at: c.at, fromAccount: false, isReply: false };
  }

  #thread(accountId: number, userId: string): ThreadEntry[] {
    const key = threadKey(accountId, userId);
    let thread = this.#threads.get(key);
    if (!thread) this.#threads.set(key, (thread = []));
    return thread;
  }

  #write(accountId: number, userId: string, from: ThreadEntry['from'], text: string): ThreadEntry {
    const entry = { messageId: this.#id('m'), from, text, at: this.#options.clock.now() };
    this.#thread(accountId, userId).push(entry);
    return entry;
  }

  /** Meta allows a DM only within 24 hours of the person's last message. */
  #windowOpen(accountId: number, userId: string, at: Date): boolean {
    const lastFromPerson = this.#thread(accountId, userId).findLast((m) => m.from === 'person');
    return lastFromPerson !== undefined && at.getTime() - lastFromPerson.at.getTime() <= MESSAGING_WINDOW_MS;
  }
}

function threadKey(accountId: number, userId: string): string {
  return `${accountId}:${userId}`;
}
