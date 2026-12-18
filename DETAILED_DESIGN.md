# Detailed design

This is the long version of the [README](README.md), in the same order. The four middle sections follow the brief: architecture, data model, execution model, and reliability and concurrency. In the text, a *run* is one person's conversation in one automation (the Conversation box in the pictures).

1. [Key decisions](#1-key-decisions)
2. [Architecture](#2-architecture)
3. [Data model](#3-data-model): [the automation graph](#31-an-automation-is-a-graph), [tables](#32-tables)
4. [Execution model](#4-execution-model)
5. [Reliability and concurrency](#5-reliability-and-concurrency): [never sending twice](#51-never-sending-twice), [concurrency](#52-concurrency), [viral posts](#53-viral-posts-and-rate-limits), [failures](#54-when-things-fail), [guarantees and tests](#55-guarantees-and-tests)
6. [Running it](#6-running-it)
7. [Why a purpose-built engine](#7-why-a-purpose-built-engine)
8. [Build order, questions, out of scope](#8-build-order-questions-out-of-scope)
9. [The working demo](#9-the-working-demo)

---

## 1. Key decisions

The most important choices, grouped under the brief's four headings. Each one says what I rejected and what it costs, and links to its section.

### Architecture

**Build inside the existing workers and Postgres, with my own small engine.**
*Rejected:* DBOS (the runner-up), Temporal. *Cost:* we own timers and recovery, and their tests. [§2](#2-architecture) · [§7](#7-why-a-purpose-built-engine)

**Triggers and actions are plug-ins** with declared config and outcomes.
*Rejected:* hard-coding the pricing flow. *Cost:* one interface to keep stable. [§3.1](#31-an-automation-is-a-graph)

### Data model

**An automation is a graph of steps stored as data**; a simple step-by-step form is one template on top.
*Rejected:* a fixed list of steps (every new step changes the schema); customer code (can't be checked, unsafe when AI agents write it). *Cost:* a validator and a form-to-graph compiler. [§3.1](#31-an-automation-is-a-graph)

**Published versions never change**, and each run stays on its version.
*Rejected:* editing a live graph in place. *Cost:* old versions are kept while runs use them. [§5.2, rule 4](#52-concurrency)

### Execution model

**Event-driven waiting.**
*Rejected:* workers that sleep or poll. *Cost:* an inbox for early replies and a step counter for stale jobs. [§4](#4-execution-model)

### Reliability and concurrency

**No blind retries.**
*Rejected:* automatic retry (duplicates); never resending (silent misses). *Cost:* rare "unknown" sends that a person looks at. [§5.1](#51-never-sending-twice)

**A lock per person and a step number on every run**, with database rules as the backstop.
*Rejected:* superseding the older run; running them in parallel. *Cost:* a few milliseconds of waiting when two events for one person collide. [§5.2](#52-concurrency)

**The reply always beats the timeout, and a late reply reopens the conversation.**
*Rejected:* first-come-first-served; closing for good after the timeout. *Cost:* a reopen check on every reply that finds no waiting run. [§5.2, rule 2](#52-concurrency)

**One question at a time per person**, with the email saved on the contact.
*Rejected:* parallel questions from several automations. *Cost:* a second automation that also asks a question waits until the first one ends, at worst its reply timeout (24 hours by default). [§5.2](#52-concurrency)

**A send budget per account that delays and never drops.**
*Rejected:* one global queue; dropping the overflow. *Cost:* 20,000 comments take about 30 hours to answer. [§5.3](#53-viral-posts-and-rate-limits)

---

## 2. Architecture

<p align="center"><img src="img/architecture.svg" alt="Architecture in three bands: the web server with the Automations API, Webhook receiver and Sender; the background workers with the Matcher, Run engine and Send queue; and the Postgres tables. Numbered arrows 1 to 6 follow one comment from Instagram to the delivered DM" width="860"></p>

**Given by the brief:** the Webhook receiver and the Sender already work. I also assume the platform normally confirms or rejects each send; [5.1](#51-never-sending-twice) covers the case where it does not. What each component guarantees, beyond its label in the picture:

- **Webhook receiver** answers Meta with 200 only after the event is stored. Meta retries and reorders webhooks, so the unique platform id stops duplicates here.
- **Matcher** works under the person's lock, so a reply is attached to exactly one conversation.
- **Run engine** advances one conversation per transaction, with no network call inside.
- **Send queue** takes a ticket from the account's send budget and records the message as `sending` before handing it to the Sender, so Meta's limits hold however many workers run.
- **Timers · pg-boss** only wake conversations up. The rows are the truth, so a lost or doubled job is harmless.

The picture's table names map to the schema in [3.2](#32-tables).

**Automations API.** The dashboard, the public API and the MCP tools for AI agents use the same endpoints, so an agent gets exactly the checks a person gets:

| Endpoint | What it does |
|---|---|
| `POST /automations` | Create a draft, from the simple form or as a graph |
| `POST /automations/validate` | Run the publish checks ([3.1](#checks-at-publish)) and return each problem with its step id |
| `POST /automations/simulate` | Play a scripted conversation ("pricing please", then "not sure") through the real engine against a fake platform and clock; returns the path taken and the exact messages |
| `POST /automations/:id/publish` | Validate, save an immutable version, make it live |
| `POST /automations/:id/pause` · `resume` · `stop` | [5.2, rule 6](#52-concurrency) |
| `GET /automations/:id/runs?result=` | Conversations by status and result, for the owner's report |
| `GET /runs/:id` | One conversation: its step history and every send |
| `POST /runs/:id/retry` · `POST /automations/:id/runs/retry?result=error` | After a fix, resume runs that ended as `error` from the step where they stopped. Safe, because a step that already sent never sends again (G4) |

---

## 3. Data model

### 3.1 An automation is a graph

<p align="center"><img src="img/pricing-flow.svg" alt="The pricing automation: happy path in the left column, fallbacks to the right, every path ending in a named result" width="860"></p>

The reasons for a graph are in the [README](README.md#2-data-model). The stored example is [`pricing-automation.json`](demo/pricing-automation.json).

#### Outcomes and results

Each outcome of a step is an edge in the graph. It leads either to another step or to an end with a named result, written `{ "end": "replied_without_email" }`. Outcomes describe what happened, not whether it was good:

| Step | Outcomes |
|---|---|
| Ask for the email (`send_dm`) | `sent`, `not_delivered` |
| Wait for the answer (`wait_for_reply`) | `replied`, `no_reply` |
| Read the answer (`capture_email`) | `email_received`, `no_email` |

In the example, `no_email` ends the run as `replied_without_email`, flagged in the run history. The platform also lets an owner route it to a second request, a hand-off to a person, or a different question. A run is `running`, `waiting` or `ended`, and an ended run stores one result (`runs.result`), which the run history and reports show. Besides the owner's named results, the engine can set three: `cancelled` (the owner stopped the automation), `taken_over` (someone on the owner's team wrote to the person by hand, [5.2](#when-people-do-what-the-flow-did-not-plan-for)) and `error` (a technical fault the graph cannot route).

#### The plug-in contract

```ts
interface NodePlugin<Config> {
  type: string;                        // "send_dm@1"
  configSchema: z.ZodType<Config>;     // checked at publish
  outcomes: string[];                  // each must lead to a step or to a named result
  platforms: ("instagram" | "facebook")[];
  validate?(node: GraphNode<Config>, graph: Graph): Issue[];  // rules that span steps
  run(ctx: NodeContext<Config>): Effect;                      // pure: no I/O, no clock, no DB
}

type Effect =
  | { outcome: string; output?: Json }      // continue now
  | { send: SendRequest }                   // engine records and sends, resumes with sent / not_delivered
  | { wait: "reply"; timeout: Duration }    // resumes with replied / no_reply
  | { sleep: Duration };                    // resumes with done
```

Plug-ins never call Meta, never touch the database and never sleep. They return an effect and the engine does the work, which is why one engine can promise "never twice" and "never late" for all of them, and why each plug-in is unit-tested as a plain function. A run is pinned to a graph version, and the graph names plug-in versions (`send_dm@1`), so a plug-in whose behaviour changes ships as `@2` and `@1` stays until no live run uses it.

#### The plug-ins this needs

- **`comment_keyword`** (trigger): posts, keywords, match mode, optional public reply. Ignores case, accents and emoji. Never fires on the account's own comments (otherwise its own prompt, "Comment pricing for the link!", would trigger itself), on replies to comments, or on empty text.
- **`send_dm`**: text and up to 3 link buttons; outcomes `sent`, `not_delivered` (a permanent refusal, [5.1](#51-never-sending-twice)). The first DM of a comment-triggered run is the private reply to that comment (once, within 7 days). Any later DM needs Meta's 24-hour window, opened by the person's last message.
- **`wait_for_reply`**: nothing runs; the conversation sleeps as a row until the reply webhook wakes it. The timeout (the owner's setting, at most 7 days) defaults to 24 hours: after that Meta allows no further DM until the person writes, so waiting longer only delays the status. It only marks the outcome `no_reply` and frees the person for other automations; outcomes `replied`, `no_reply`. Claims a reply that arrived early, first, but only one sent after the question went out (a few seconds of margin for clock differences); older messages are never taken as the answer. Before ending as `no_reply`, it reads the conversation once, so an answer whose webhook was lost still counts. A valid answer after the timeout reopens the run ([5.2, rule 2](#52-concurrency)).
- **`capture_email`**: extracts the address from a sentence ("sure it's ana@example.com thanks"), validates it and saves it on the contact; two different addresses in one message count as no clear answer; outcomes `email_received`, `no_email`. A later message with an email reopens a run that ended on `no_email` (rule 2).
- **`reply_to_comment`**: at most one public reply per comment. Used by the trigger's public-reply option, which posts once the first DM settles ("Sent you a DM!", or "We couldn't DM you, send us a message" if it was not delivered).
- **`branch`**: one condition from a fixed list (`email is set`, `reply contains`, `follows the account`). No free-form expressions, so the validator can reason about every path.
- **`delay`**: waits a set time; must keep any following DM inside the 24-hour window.

Next in line, one line each: a DM-keyword trigger, a story-reply trigger, a webhook to a CRM (safe to retry, because the receiver can dedupe), a hand-off to the customer's inbox, and an AI reply reader: a step that asks a language model for the requested field in a messy reply ("it's ana at example dot com"). Its answer passes the same validation as `capture_email`, and it only fills a field; the graph still decides the path.

#### Checks at publish

One validator, used by the dashboard, the API and the MCP tools:

1. Exactly one trigger, and every step reachable from it.
2. Every outcome leads to a step or to a named result. No dead ends.
3. Every loop passes a step with `maxVisits`. No endless loops.
4. Every config matches its plug-in's schema and platform.
5. Meta's rules on every path: a DM is either the run's first or follows a reply within 24 hours. A DM on a `no_reply` path is refused, because the person has not written in the last 24 hours.
6. No keyword overlap with another live automation on the account (checked under a lock on the account).
7. A maximum run time, from the longest path (9 days for the example). A run older than that can only mean an engine bug.

**For AI agents:** an agent drafts through the same API, receives each problem with its step id, and can simulate a conversation before it publishes ([Automations API](#2-architecture)).

### 3.2 Tables

<p align="center"><img src="img/data-model.svg" alt="The tables and how they relate" width="860"></p>

Full definitions with comments: [`schema.sql`](demo/schema.sql).

| Table (name in the pictures) | What it holds, and what its constraints guarantee |
|---|---|
| `automations` (Automation) | One per automation; points at the live version. Cannot go live without one. `live_since` (set at publish and at every resume) is the earliest comment time that may start a run |
| `automation_versions` (Version) | Each published graph. A trigger refuses any edit or delete |
| `contacts` (Contacts) | One per person per account. **Its row lock is the per-person lock.** Holds the email, the time of their last message (Meta's 24-hour window) and the one run allowed to ask them a question. A comment and a later DM reach the same contact because, on Instagram, the comment's author id is the id their messages carry; the private reply's response returns the recipient's id, and the Send queue alerts if it differs from the contact's. Facebook is unverified, so it ships after the same check in a sandbox |
| `inbound_events` (Events) | Every comment, message and confirmation, stored once. A reply that arrives early waits here |
| `runs` (Conversations; `wake_at` is the timer pg-boss fires) | One per person in one automation. One open run per person per automation; pinned to a version of its own automation; every wait has a timeout; every ended run names its result; a run that ended with its question unanswered is marked `reopenable` |
| `send_budgets` (Send budgets) | One counter per account and kind of send. The Send queue takes tickets from it atomically |
| `sends` (Messages) | Every outgoing message. One per step; one private and one public reply per comment; at most two attempts |
| `run_steps` (Step history) | The history the customer sees |

**Deliberate choices.** The graph is one JSON document per version rather than tables of steps and edges, because a version never changes and is always read whole. `account_id` is repeated on runs and sends so that the per-account queries (the send queue, the budget, the breaker) need no joins. Every hot query has a partial index that covers only open or queued rows, so these indexes stay small as history grows.

**Growth.** `inbound_events` and `sends` hold the once-only keys, and Postgres enforces a unique key across partitions only if the key includes the partition column, so these two are not partitioned. Raw webhook bodies are cleared after 30 days while the row and its key stay; after 90 days, events, ended runs and their sends are deleted in small batches. That is long past Meta's 7-day reply window and the catch-up's reach, so no deleted key can be needed again. `run_steps`, the largest table and only a log, is partitioned by month and old months are dropped.

---

## 4. Execution model

<p align="center"><img src="img/run-sequence.svg" alt="Sequence of one run from the comment to the link" width="860"></p>

Every change to a person's runs goes through one function:

```ts
async function advance(contactId: Id, event: EngineEvent) {
  await db.tx(async (tx) => {
    await tx.lockContact(contactId);               // SELECT ... FOR UPDATE: one writer per person
    const run = await tx.runFor(contactId, event);  // the run this event belongs to, if any
    if (!run || isStale(run, event)) return;        // a job made for an older step does nothing
    const graph = versions.get(run.versionId);      // never changes, so cached
    const next = interpret(graph, run, event);      // pure: runs steps until a send or a wait
    await tx.saveRun(run, next);                    // step, status, wake_at, step_seq + 1, history
    await tx.queueSends(next.sends);                // send rows, status 'queued'
    await tx.queueJobs(next.wakeUps);               // pg-boss jobs, same transaction
  });                                               // no network call ever happens in here
}
```

- Waiting costs nothing. A waiting run is a row with `waiting_for` and `wake_at`; no worker holds it.
- The timer lives only in `wake_at`. A pg-boss job fires at that time, and a one-minute sweeper picks up any job that went missing.
- Early replies are kept. Someone can answer before our confirmation arrives. Their reply waits unclaimed in `inbound_events`, and a run that starts waiting checks there first, under the same lock. Only messages sent after the question went out count; an old "hi" never becomes the answer.

How races are handled: [section 5.2](#52-concurrency).

---

## 5. Reliability and concurrency

### 5.1 Never sending twice

<p align="center"><img src="img/send-states.svg" alt="States of a send: queued, sending, sent, failed, expired, checking, unknown" width="860"></p>

I assume sends have no idempotency key, so no retry is safe on its own. Each send is a row:

1. **queued**, written in the same transaction that moves the run, with Meta's deadline and a priority.
2. **sending**, committed *before* the call, with the time, so that after a crash the system knows a send may have gone out. The Sender refuses to start the call if that mark is more than 5 seconds old (a frozen worker), and the call has a hard 10-second timeout. So by the one-minute check, no call of ours can still be starting or waiting.
3. **sent** when the platform confirms it. The API response, or Meta's echo webhook, normally does so within seconds. A refusal is handled by kind:
   - temporary (rate limit, outage, Meta asking to retry later): back to **queued** with a delay, without using an attempt, and the account breaker ([5.4](#54-when-things-fail)) holds the account if it persists. An error code we do not recognise counts as temporary, up to the send's deadline, and raises an alert, so a new code from Meta never ends runs;
   - permanent (the person does not accept DMs or has blocked the account, the comment was deleted, Meta's window has passed): **failed**, and the step takes its `not_delivered` outcome.

   Everything recoverable is therefore handled here and never reaches the owner's graph; `not_delivered` only ever means a refusal no retry can fix.
4. **checking**, only if neither arrived within a minute (a crash or a timeout). The Send queue reads the conversation, or the comment's replies, for our text after the send time:
   - found: **sent**;
   - the read worked and it's clearly absent: back to **queued** as attempt 2, never a third;
   - the read failed or is unclear: **unknown**.
5. **unknown** is never resent. The run carries on (a reply would prove the DM arrived), its history says "sent, not confirmed", and rechecks at 10 minutes, 1 hour and 6 hours settle it.

What remains, to verify first: Meta could still deliver a call that our timeout abandoned, more than a minute later; how often that happens sets the check delay (question 1 in [§8](#8-build-order-questions-out-of-scope)). The private reply is safer still: Meta allows one per comment, so if the read misses a private reply sitting in message requests, the resend is refused rather than delivered twice, and that refusal settles it as `sent`.

### 5.2 Concurrency

I use Ana from the pricing example throughout.

<p align="center"><img src="img/concurrency.svg" alt="Ana's reply and her timer arrive together. Her lock lets one in at a time. The reply wins; the other sees step 4 and does nothing" width="860"></p>

**Three tools, used everywhere.**

1. **A lock per person.** Each person is one `contacts` row per account. Every change to that person's runs starts with `SELECT ... FOR UPDATE` on that row, inside a transaction of a few milliseconds with no network call. Two workers never change Ana's runs at the same time; different people never wait on each other.
2. **A step number.** Every run has a `step_seq` that rises on every move, and every job and timer carries the value it was made for. Anything that arrives late or twice, such as a timer that fires after the reply, sees a newer number and does nothing.
3. **Database rules as the backstop.** Unique keys and checks in [`schema.sql`](demo/schema.sql) refuse the bad write even if the code has a bug, so a race fails a transaction instead of sending a wrong message.

Locks are always taken in one order (account for a publish, then the person, then the send budget), and every transaction sets a short lock timeout, so no two transactions can wait on each other.

#### The decisions, case by case

**1. Two workers pick up work for Ana at once.** Without protection, both could run the same step and send the same DM twice. The person lock makes the second wait a few milliseconds; then it sees the step number has moved on and does nothing.

**2. Ana's reply and her 24-hour timeout land in the same second.** The reply takes precedence: if the timeout acquires the lock first, it checks Ana's inbox before closing, finds the reply and handles it as a reply. A reply is never discarded. If Ana answers *after* the run ended with its question unanswered (no reply in time, or a reply without an email), the run reopens at the step where it stopped. Meta gives a fresh 24-hour window whenever she writes, so the link can be sent; there is no day limit. Three guards: the automation must still be live and unchanged, the message must be a valid answer for that step (here, it must contain an email), and nothing else may be waiting on Ana (another automation holding her turn, or a newer run of the same automation, which the one-open-run index refuses).

**3. Meta delivers the same event twice.** Each event is stored once by its platform id, so the second insert does nothing. If two copies of a comment still raced, the one-open-run database rule refuses the second run.

**4. The owner edits the automation while Ana is mid-conversation.** Base rule: a run finishes on the version it started with, because versions never change. A second step on top, later: a run may move to the new version when every step it has already been through, including the one it is waiting at, is identical in the new version. Steps keep stable ids, so the check compares those steps and nothing else. The owner decides at save: "12 people are mid-conversation. Move the ones who can?"

**5. Ana comments twice in the same second.** Only one conversation per person per automation, and the database enforces it: the second insert of an open run is refused by a unique index, not by a check in code that two workers could both pass. The second comment still gets its public reply. A comment *after* a finished run starts a new run, and since her email is saved, the link goes straight out.

**6. The owner pauses while Ana is mid-conversation.** Pause freezes: no new runs start and nothing more is sent. A send already in flight finishes and is recorded. Replies that arrive during the pause are kept, and Resume carries on from there. Meta's deadlines keep running, so a send whose window passed during the pause is not attempted and its step takes the `not_delivered` outcome. Stop is separate: one transaction cancels queued sends and open runs, and anything already `sending` settles normally.

**7. Many workers share one account's send budget.** Every send takes a ticket from the account's counter first, in one atomic update, so the limit holds however many workers run. How the budget works: [5.3](#53-viral-posts-and-rate-limits).

**8. We deploy while Ana's run is waiting.** A waiting run is a row, so whichever version of the code is running picks it up. The sweeper catches any job a restart dropped.

#### Other races

| At the same moment | What could go wrong | What prevents it |
|---|---|---|
| Reply while a step is running | Reply handled against stale state | It waits for the lock, then runs against the saved state |
| Reply before the run starts waiting | Reply never matched | Kept unclaimed in `inbound_events`; a run checks there first when it starts waiting |
| A confirmation arrives while the run moves | Run moves on a stale send status | Settling a send takes the same person lock |
| Two publishes with overlapping keywords | One comment starts two automations | The overlap check runs under a lock on the account |

#### One person, several automations

One question at a time per person. Several automations may run for one person, but a run that can ask a question holds the person's turn (`contacts.turn_run_id`) until it ends, and the next waits in line. So every reply has exactly one owner. A run that asks nothing never waits; one that does waits at most until the holder ends, which is the holder's reply timeout at worst. Because the email is saved on the contact, the next automation skips its own email question.

#### When people do what the flow did not plan for

- **Someone on the owner's team writes to Ana by hand.** Meta sends an echo of every message the account sends, including those typed in the Instagram inbox. An echo is ours if its message id matches a send, or, while one of our sends to that person is still `sending` or `checking`, if its text matches that send (Meta can deliver the echo before the API response gives us the id). Only an echo that matches neither is stored as `team_message`. Under Ana's lock, her open run ends as `taken_over` and releases her turn, so the automation never talks over a person.
- **Ana writes "sure", then her email.** Messages are handled one at a time, in order, under her lock. "sure" ends the run as `replied_without_email`; the email, seconds later, reopens it and the link goes out (rule 2). If the owner wired an ask-again step instead, the email simply answers it.
- **Ana edits or deletes her comment.** The run acts on the comment as it arrived. If it is deleted before the private reply, Meta refuses the send and the step takes `not_delivered`. An edit changes nothing already started.

### 5.3 Viral posts and rate limits

<p align="center"><img src="img/viral-post.svg" alt="20,000 comments go into one waiting line per account, ordered by deadline, then people mid-conversation, then new commenters, and leave at 675 per hour, under Meta's 750" width="860"></p>

From [Meta's rate-limit page](https://developers.facebook.com/docs/graph-api/overview/rate-limiting/), per Instagram account:

| Budget | Limit and use |
|---|---|
| Private replies, posts and reels | 750 per hour. The first DM to each commenter |
| Send API, text | 100 per second. Every later DM in the conversation |
| Conversations API | 2 per second. Reading a conversation to check a send |
| Public comment replies | No specific limit listed; the general platform limit applies |

**The numbers.** We run at 90% of Meta's limit, 675 an hour, so 20,000 matching comments on one post take 20,000 ÷ 675 ≈ 30 hours for every first DM to go out. Meta allows a private reply up to 7 days after the comment, so one account can clear about 113,000 comments from one post.

The same Meta page adds a volume ceiling: an Instagram professional account that sends and receives more than 72,000 messages stops showing new ones in its inbox and cannot send until the volume falls ([Messenger rate limits](https://developers.facebook.com/docs/messenger-platform/overview/rate-limiting); no period is stated). A viral post is how an account reaches it, so Meta's refusal for it is handled as temporary: the account's sends wait, and nothing is dropped.

**How the limiter works.**
- Each account has one counter per kind of send (`send_budgets`). Any worker takes a ticket with one atomic update before sending; tickets refill at 90% of Meta's rate with a small burst, so no rolling hour goes over the limit. No ticket means the send waits. Meta's usage headers on each response slow the account down before a refusal, not only after.
- Order: anything within an hour of its deadline, then people mid-conversation, then new commenters oldest first. These are two indexed queries in turn: due-soon sends by deadline, then the rest by priority and deadline.
- Separate budgets: a person who has sent their email receives the link within seconds, even during a 30-hour backlog.
- Public replies wait for their first DM, so during a backlog they are late too: a quiet comment section during a burst, but never a false one.
- Each send carries its Meta deadline (see `send_dm` in [3.1](#31-an-automation-is-a-graph)). A send that would miss it becomes `expired`, and the step takes its `not_delivered` outcome.
- Accounts have separate counters, and a free send worker takes the account served longest ago that has a ticket and queued sends, so one viral post never slows other customers. At 750 an hour, a counter row is updated once every 4.8 seconds, so contention is negligible.
- The engine's own work is short: starting 20,000 runs is 20,000 transactions of a few milliseconds, under ten seconds across 15 workers. After that only sends wait, and those wait per account.

### 5.4 When things fail

| Crash or fault | What happens |
|---|---|
| Before a webhook is stored | We answer 200 only after the insert, so Meta retries |
| Inside `advance()` | The transaction rolls back and the job reruns. Nothing was sent inside it |
| After `sending` is committed, before the call | The one-minute check finds it absent and sends once more (it never left) |
| After the call, before the result is saved | The check finds it in the conversation and marks it `sent` |
| A confirmation is lost | Same check |
| A timer job is lost, or delivered twice | The sweeper finds due runs; a doubled job sees an old `step_seq` and exits |
| Meta never delivers a comment webhook | A catch-up job every 10 minutes reads the newest comments on each post that has a live automation and a comment in the last 7 days, and stores them through the same once-only insert. A late webhook and the catch-up can never both start a run. The Matcher applies one rule to both: only a comment made after the automation's `live_since` starts a run, so publishing never messages people who commented earlier, and Resume never answers comments made during a pause. A late-found comment runs on the version live when it is matched |
| Meta never delivers a reply webhook | Before a wait ends as `no_reply`, the conversation is read once (see `wait_for_reply`). An account that normally receives webhooks and goes silent for an hour raises an alert, and an hourly check confirms the app is still subscribed, since Meta unsubscribes an app after an hour of failed deliveries |
| Postgres is down or failing over | The receiver answers with an error, so Meta retries, and the catch-up fills any gap. Sends interrupted mid-call are settled by the one-minute check |
| One run fails inside `advance()` every time (a bug) | After 3 attempts its job stops retrying: the run ends as `error`, the fault goes to the run log and an alert fires. The person's turn is released, and every other run carries on. Once fixed, it can be retried ([API](#2-architecture)) |

**Account breaker.** An expired token or revoked permission opens it at once; repeated server errors or timeouts open it after 5 in a minute. While open, that account's sends wait and its runs keep waiting. A probe every 5 minutes, or the customer reconnecting, closes it. Sends whose deadline passed meanwhile become `expired`.

**Pause and stop:** [5.2, rule 6](#52-concurrency).

### 5.5 Guarantees and tests

"Database" means a constraint in [`schema.sql`](demo/schema.sql) refuses the bad write, so a bug fails a transaction instead of sending a wrong message.

| | Guarantee · enforced by |
|---|---|
| G1 | A webhook delivered twice is processed once, and one comment starts at most one run · database |
| G2 | One open run per person per automation · database |
| G3 | One run at a time may ask a person a question · engine, under the person lock (`contacts.turn_run_id` stores the single owner) |
| G4 | A step sends at most once; a resend happens at most once, after a check · database and the delivery check |
| G5 | One private and one public reply per comment · database |
| G6 | Published versions never change; a run stays on a version of its own automation · database |
| G7 | A run row is always consistent: a waiting run says what for and has a timeout; a finished one has an end time · database |
| G8 | Meta's windows and limits are checked before every send · Run engine, validator and Send queue |
| G9 | Every run ends, though a late reply may reopen it · validator, stored timers and the sweeper |

**Constraint tests.** [`schema-tests.sql`](demo/schema-tests.sql) tries to break each database rule on Postgres 16. All 18 attempts are refused: a duplicate webhook, a second run from one comment, a second open run, editing or deleting a version, a run on another automation's version, going live without a version or without `live_since`, three kinds of incoherent run, an ended run with no result, a second send from one step, a second private or public reply to one comment, `sending` without a time, a third attempt, and reopening a run while a newer one is open. It also checks that a budget hands out exactly as many tickets as it holds, that a timed-out run can reopen, and the pick order.

**Scenario tests.** Real Postgres, the real engine, a fake platform that can delay, duplicate, reorder and drop events, and a fake clock, so a 24-hour wait takes milliseconds. Each scenario also runs with the worker killed at every commit point. What the working demo already tests: [§9](#9-the-working-demo).

1. Happy path, and a returning person whose email is saved.
2. A reply without an email: result `replied_without_email`, nothing more sent.
3. No reply in 24 hours: result `no_reply`, nothing sent after the first DM.
4. A reply before the run is waiting.
5. Webhooks duplicated and reordered.
6. Confirmation lost but message delivered: found, not resent.
7. Send lost before reaching Meta: found absent, resent once.
8. Conversation read failing: `unknown`, run continues, flagged.
9. 24-hour window closed before a send: no call, and the step takes `not_delivered`.
10. 20,000 comments on one account: never over the limit, links still in seconds, other accounts unaffected.
11. Token expires mid-burst: breaker holds, reconnect resumes, deadlines kept.
12. Two automations for one person: turns taken, email reused, never asked twice.
13. Repeat comment mid-run: one public reply, no second run.
14. Overlapping keyword at publish refused; edit mid-run leaves open runs on their version.
15. Stop with queued sends: nothing queued is sent.
16. Deploy while 1,000 runs wait: all finish.
17. Reply and timeout in the same instant, in both orders: the reply takes precedence.
18. An email two days after the timeout, or after a reply without one: the run reopens and sends the link; without an email, or with the automation edited, it stays closed.
19. Pause with sends queued and replies arriving: nothing is sent, replies are kept, Resume continues.
20. Many workers sending for one account: tickets never exceed the budget.
21. A team member writes mid-run: the run ends `taken_over`, and nothing automated follows.
22. A comment webhook never arrives: the catch-up starts the run once, even if the webhook then turns up.
23. A step that always throws: that run ends `error`, and every other run finishes; a retry after the fix completes it.
24. Our own DM's echo arrives before its message id is saved: matched by text, and the run carries on.
25. A message sent before the question (an old "hi", or "hello??" during a backlog): never taken as the answer.
26. An automation published today: comments from earlier in the week start nothing, by webhook or catch-up.
27. A sender frozen after marking `sending`: it never calls late, and the check resends at most once.
28. A reply whose webhook is lost: found by the read before the timeout, and the run continues.

After every test: no person got the same message twice from one step, every run ended or waits with a future wake-up, every reply belongs to one run, and no account went over a limit.

---

## 6. Running it

- **Load.** Real traffic numbers are not public, so the basis is an assumption: 10,000 connected accounts with a live automation, each receiving 200 matching comments a day. That is 2 million runs a day: about 23 new runs a second on average and about 120 in a busy hour (5 times the average). The example run writes about 45 rows over its life (events, run updates, step history, three sends with their status changes, budget tickets, and pg-boss jobs), so about 1,000 row writes a second on average and 5,000 at the peak, in short single-person transactions. That is within one well-sized Postgres; the burst test in the build order confirms it before launch. Runs waiting for a reply cost only rows: with half of people never answering, about 3 million rows wait at any moment, covered by a small partial index on `wake_at`.
- **Speed.** Estimate, to be measured: Meta's webhook reaches us, the event is stored in milliseconds, and two worker hops (run engine, send queue) each take up to half a second with pg-boss polling every 0.5 s. With Meta's send call taking up to a second, the first DM leaves about 2 seconds after the webhook, and the public reply 1 to 2 seconds later, once the DM settles. In a backlog, the send budget sets the pace instead.
- **At 10 times the load** (about 50,000 writes a second at the peak), in the order things would strain: first the job table, so wake-ups move to a sweep over `wake_at` and pg-boss keeps only scheduled jobs; then sharding by account. Every transaction touches one person, so one account, and every once-only key includes the account or a row that belongs to it, which makes accounts a clean shard key.
- **Connections.** Postgres connections are the scarce resource, often around 100 on a mid-size managed instance. Workers keep small fixed pools (3 processes × 5 to start), plus pg-boss's own, with web traffic through a pooler. Every transaction is short, so nothing holds a connection while waiting.
- **Queue health.** Postgres only reclaims dead rows when vacuum runs, and one long query stalls it. So: no transaction spans a network call, finished jobs are kept a day, autovacuum is tuned on the job table and `sends`, reports run on a read replica, raw webhooks are kept 30 days and run history 90.
- **Alerts.**

| Watch | Alert when |
|---|---|
| Oldest due job | Over 1 minute late |
| Sends in `sending` or `checking` | Any older than 10 minutes |
| `unknown` sends | Any new one |
| Failure rate per account | Jumps against its 7-day baseline (also flags the automation for the customer) |
| Breakers | Open for over an hour |
| Private-reply backlog | Projected to miss the 7-day deadline |
| Run age | Past its version's maximum run time since it opened or last reopened |

- **Personal data and security.** The existing receiver checks Meta's signature on every webhook before anything is stored. An email lives on the contact row and in the run that captured it, visible only to that account's team (row-level security); it is masked in the run log and kept out of application logs and error reports. It leaves only through a webhook the customer set up. A deletion request, or Meta's data-deletion callback, deletes the contact and clears the text of their events and sends; the once-only keys hold no message text. Account tokens are stored encrypted. Contacts belong to one account, so no customer sees another's leads.

---

## 7. Why a purpose-built engine

**The plain reason.** The flow is a small state machine with one long wait. A run that is a row ("on step `wait`, until Friday 10:00, version 3") plus a timer job is the simplest thing that works, needs no new infrastructure, and is resumed by whatever code is deployed.

**What every option needs anyway.** No engine knows Meta's rules, so four pieces are ours whatever runs the steps: the send record (without idempotency keys, a step cut off by a crash either runs again or doesn't), the per-account limiter, the runs table (customers need run history), and the "who is this reply for" lookup. So the real question is narrower: who stores "where is this run, and when does it wake up"?

**Why not a durable-workflow engine.** They solve a harder problem than this one. They resume a waiting run by re-running its workflow code, so every change to that code while runs wait for days needs version handling (DBOS only recovers runs started by the same code version; Temporal uses patch markers). An interpreter workflow, which Temporal recommends for user-defined flows, makes such changes rarer, but then run state lives both in the engine and in our runs table.

| Option | Fit, and why not first |
|---|---|
| **Own engine on Postgres** (chosen) | A run is a row; no new infrastructure. We write the claim loop, timers and sweeper |
| **DBOS** (runner-up) | A library on the same Postgres, with built-in per-key rate limits and priority. Replay-based, so versioning as above |
| **Temporal** | Mature; one attempt gives at-most-once. A cluster or Temporal Cloud, patch markers, a second copy of run history |

**Two arguments I dropped.** An early draft said "Temporal can't prevent duplicate sends" and "engines are for code-defined flows". Both are wrong: Temporal with one attempt sends at most once, and its team recommends an interpreter workflow for user-defined flows. An independent analysis I asked for, written to argue against my choice, caught them.

**The cost, and when to revisit.** A few hundred lines that must be right (`advance()`, the claim loop, timers and sweeper, the limiter, the inbox), kept in one module and tested with crash injection. I'd move step execution to DBOS, keeping the send record, if a burst test showed its rate limiting fits better than ours, or if automations grew into long programs with parallel branches.

---

## 8. Build order, questions, out of scope

**Build order**, behind a flag on a few accounts:

- *First:* the tables, dedup on receive, the engine, the send record with confirmation, and the simple form compiled to a graph. The pricing flow runs end to end.
- *Second:* the conversation check, the send budget, the concurrency rules (reply precedence, late-reply reopen, pause), the validator, alerts, and the crash and burst tests. It survives crashes, duplicates and a viral post.
- *After:* `simulate` for agents, new plug-ins (delay, webhook, DM-keyword trigger), and moving open runs to a new version when their steps are unchanged. Two things are left out on purpose until then: message variables, such as the person's name in a DM, and saving answers other than an email, such as a phone number, as named contact fields.

**Questions for the team.**

1. How often does Meta leave a send unconfirmed, and what happens to it? That sets the one-minute check.
2. Have customers hit Meta's 750-per-hour limit, and what did they expect to happen?
3. Should an AI agent be able to publish an automation on its own? My default: agents draft and simulate, and a person publishes, unless the owner allows otherwise.

**Out of scope.** The builder UI, analytics, billing, platforms beyond Instagram and Facebook (each is a send adapter plus plug-ins), and multi-region: Meta's limits bind long before one Postgres does.

---

## 9. The working demo

A small version of this design that runs, to show the hard parts work: the engine on Postgres, following any automation's JSON graph; a pretend Instagram that can fail on purpose; and one page where you pick an automation and a scenario and watch each step. Three results stand out, each one a test below. Nobody receives the same message twice, even when a worker is killed mid-send, freezes after recording a send, or races another worker, though the pretend Instagram, like the real one, has no idempotency key for DMs. 2,000 conversations under random faults on four workers lose and double nothing. A 20,000-comment viral post leaves at 90% of Meta's hourly limit in about 30 hours, with nothing dropped and other accounts unaffected.

### Running it

```bash
cd demo
npm install
npm start          # http://localhost:3000, with its own Postgres; Node 22.18+, nothing to configure
npm run story      # Ana's pricing conversation, step by step in the terminal
docker run -d --name pg-test -p 5433:5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16
npm test           # about 20 minutes with the chaos and viral tests; npm run test:quick takes a minute
```

### How it is built

| Where | What |
|---|---|
| `demo/schema.sql`, `demo/schema-tests.sql` | The tables and constraints, loaded as written, and the attempts to break them |
| `demo/src/core` | The pure part: the graph, one file per block, the interpreter, the publish checks, Meta's delivery rules. No I/O, so each piece is tested as a plain function |
| `demo/src/engine` | The engine on Postgres: the Matcher, `advance()`, the Sender with its budgets and delivery check, the sweep for timers and the catch-up |
| `demo/src/adapters` | The pretend Instagram, the clock, the database connection |
| `demo/src/http`, `demo/src/demo` | The webhook and automation routes, and the demo page's controls |
| `demo/examples`, `demo/pricing-automation.json` | The two automations loaded at start, pricing and webinar; any valid graph runs the same way |
| `demo/web`, `demo/API.md` | The demo page, and the routes it drives |

The platform, the clock and the activity feed sit behind interfaces (`demo/src/ports.ts`), so tests swap in a pretend Instagram and a fake clock. The database deliberately does not: the engine is built on Postgres guarantees (row locks, unique indexes), and [`schema.sql`](demo/schema.sql) is loaded as written.

The pretend Instagram keeps comments, DM threads and comment replies in memory, applies Meta's rules (one private reply per comment, DMs only inside the 24-hour window), echoes every message the account sends, and records every message that reached it, which is what the tests check for duplicates. Each fault can be switched on alone: duplicated or lost webhooks, a call that times out after delivering, a call that dies before reaching it, slow calls, rate limits, an expired login, and failing reads.

### What each test proves

| File (`demo/test`) | What it proves, and how |
|---|---|
| `core.test.ts` | Blocks and checks as plain functions: keyword matching ignores case, accents and emoji; one address or none; the 24-hour rule and loops refused at publish; keyword clashes; only a reply sent after the question answers it |
| `pricing.test.ts` | The pricing conversation end to end: the link, a returning person, a reply without an email, no reply, and an email two days late that reopens the run |
| `promises.test.ts` | One test per behaviour in the README's section 4, named in its own words: the send record, the delivery check (found, missing, unclear), reply against timeout, duplicates, edit and pause, take-over, the budget and its order, a crash, rate limits, an expired login, a lost comment webhook, a step that keeps failing |
| `proof.test.ts` | A worker killed mid-send, whether or not Instagram got the message: delivered once. A worker frozen after recording a send: the others resend after a minute and the frozen one never calls late. Two automations asking at once: one question, both links. Four races run for real on two workers, 15 rounds each: reply against timeout, a duplicated comment, two comments in one second, a late email delivered twice |
| `chaos.test.ts` | 2,000 seeded random people on four workers while webhooks are lost and duplicated, calls time out after delivering or die before it, and rate limits hit: each person has exactly one conversation, every send settles, every email got its link (or its failure is on record), and no message reached anyone twice |
| `viral.test.ts` | 20,000 comments on one post: never over 750 in any hour, done in about 30 hours, a link mid-backlog within 5 seconds, another account's DM within 5 seconds |
| `http.test.ts`, `examples.test.ts` | The webhook answers only once stored; an agent's automation is refused with the checker's issues or goes live; every example runs end to end |

### Where the demo is simpler than the design

- **Timers.** No pg-boss: a sweep reads `runs.wake_at` every 50 ms. That column is already the only copy of each timer, so the guarantees are the same; this is the step [§6](#6-running-it) plans at 10 times the load.
- **One question at a time.** Same behaviour, different mechanism: instead of `contacts.turn_run_id`, a run that would ask while an older open run of the person asks waits at `waiting_for = 'start'` and rechecks every minute.
- **`unknown` sends** are never resent and the run carries on, but they are not rechecked at 10 minutes, 1 hour and 6 hours.
- **Still missing after the resend.** The design leaves this case open; the demo marks the send `failed` and the step takes `not_delivered`, never a third attempt.
- **Automations API.** Over HTTP, only creating (which publishes at once) and reading automations. Pause and resume exist in the engine and the demo page drives them; Stop, validate on its own, simulate, run lists, run detail and retry are not built.
- **Edits.** Open runs stay on their version; moving them to the new one is not built.
- **Keyword overlap** is checked by exact keyword; if a comment still matches two automations, only the first starts a run.
- **Blocks.** No `delay`, and of the branch conditions only `email is set`; the public reply is an option of the trigger rather than its own block.
- **Account breaker.** Opens on an expired login or a rate limit, and closes on reconnect or when the wait ends; no error count, probe or usage headers.
- **Operations.** No alerts, retention jobs, webhook-subscription check, recipient-id check, row-level security or token encryption. One Node process runs everything, and there is no Facebook, dashboard or MCP tool.
