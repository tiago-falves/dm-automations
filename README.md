# Comment-to-DM automations

Backend design for automations that start when someone comments on a post: reply under the comment, ask for an email by DM, wait for the answer, send a link. The brief states that receiving and sending already exist, so this design covers everything in between.

This page is the summary, organised by the four areas the brief asks for: **[architecture](#1-architecture)**, **[data model](#2-data-model)**, **[execution model](#3-execution-model)**, and **[reliability and concurrency](#4-reliability-and-concurrency)**. Each section links to the matching section of [DETAILED_DESIGN.md](DETAILED_DESIGN.md), which covers it in depth.

## Key decisions

**Architecture**
- Build on the existing web server, workers and Postgres with a small purpose-built engine, rather than adopting DBOS or Temporal.
- Triggers and actions are plug-ins, so adding one does not change the engine.

**Data model**
- An automation is a versioned graph of typed steps, stored as data.
- Published versions are immutable, and each conversation stays on the version it started with.

**Execution model**
- A run is a database row that advances only when an event arrives. Waiting consumes no resources.

**Reliability and concurrency**
- Every message is recorded before it is sent. If it is not confirmed, the conversation is checked; nothing is resent blindly.
- Changes for one person are serialised by a lock, and the database enforces one open conversation per person per automation.
- A reply always takes precedence over the timeout, and a late reply reopens the conversation.
- Each account has its own send budget. A burst of comments is delayed, never dropped.

Alternatives considered and the cost of each decision: [Detailed design §1](DETAILED_DESIGN.md#1-key-decisions).

---

## 1. Architecture

<p align="center"><img src="img/architecture.svg" alt="Architecture in three bands: the web server with the Automations API, Webhook receiver and Sender; the background workers with the Matcher, Run engine and Send queue; and the Postgres tables. Numbered arrows 1 to 6 follow one comment from Instagram to the delivered DM" width="860"></p>

Because all state lives in Postgres, any worker can continue any conversation, including after a crash or a deploy. The only new dependency is pg-boss, which keeps its timer jobs in that same database.

Details: [Detailed design §2](DETAILED_DESIGN.md#2-architecture)

## 2. Data model

<p align="center"><img src="img/data-model.svg" alt="Data model: an automation has many versions, and each version contains the graph. A contact has many conversations, each running one version. A conversation records its step history and sends messages, and each message takes a ticket from the account's send budget. Events start or wake conversations" width="860"></p>

Two parts of this model carry most of the design. A **conversation** is a single row holding the current step, state and result, and the database allows only one open conversation per person per automation. A **version** holds the automation itself, stored as a graph.

### An automation is a graph

The platform provides a fixed set of blocks (send a DM, wait for a reply, read an email, branch). The owner chooses which blocks to use, sets each one's options, and connects each block's outcomes to the next block. That saved arrangement is the graph. I chose it over a fixed list of steps for three reasons:

- **Every outcome is explicit.** Each step declares its outcomes, and the owner decides where each one leads. A reply without an email is the outcome `no_email`, not an error: the owner can ask again, end politely, hand the conversation to a person, or stop.
- **It is checked before it runs.** At publish, every outcome must lead to a step or to a named result, and Meta's messaging rules are verified on every path. The same validator serves the dashboard, the API and AI agents.
- **Simple cases stay simple.** A plain list of steps is a graph with one path; branches appear only when an automation needs them.

<p align="center"><img src="img/pricing-flow.svg" alt="Example: the pricing automation as its owner built it. The normal path runs down the left; not delivered, no reply and no email each lead straight to a named result on the right" width="860"></p>

Details: [Detailed design §3](DETAILED_DESIGN.md#3-data-model) · [`schema.sql`](schema.sql) · [`pricing-automation.json`](pricing-automation.json)

## 3. Execution model

<p align="center"><img src="img/execution-loop.svg" alt="Execution model as a loop of six steps: receive the comment, match it to the automation, run the next step, queue the message, send it, then sleep until the reply wakes the conversation and the loop starts again" width="860"></p>

Four events advance a conversation: the comment, the person's reply, a confirmed send, or a timer. Each advance is one short database transaction that saves the new step and queues any message and timer together, so a worker crash never loses a conversation. Nothing runs while a conversation sleeps. The reply timeout (the owner's setting, 24 hours by default because Meta allows no further DM after that until the person writes) only marks it `no_reply`, which gives the owner an accurate status and frees the person for other automations.

Details, with a sequence diagram: [Detailed design §4](DETAILED_DESIGN.md#4-execution-model)

---

## 4. Reliability and concurrency

Three mechanisms carry this section: every message is **recorded before it is sent**; **a lock per person**, with a step number on every run, so one conversation changes one step at a time; and **database constraints** that refuse an invalid write even if the code has a bug.

### Never sending twice

- **Every message is written down before it is sent**, so a crash can never lose track of whether a send was attempted.
- **A send normally confirms within seconds.** If no confirmation arrives within a minute, the system reads the conversation to see whether the message is there.
- **It is there:** marked sent. **It is missing:** sent once more, and never again. **It is unclear:** flagged for the owner and never resent.

A duplicate DM irritates the recipient and can get the account throttled, whereas a missed one is visible in the run history. The design therefore accepts a rare miss in order to rule out duplicates.

Details: [Detailed design §5.1](DETAILED_DESIGN.md#51-never-sending-twice)

### Two events at the same moment

- **Ana replies as her 24 hours expire.** The reply takes precedence. If she sends her email days later, the conversation reopens where it stopped, provided the automation is unchanged.
- **Ana comments twice in the same second**, or Meta delivers the same event twice. The event is stored once and the database refuses a second open conversation; the second comment receives only the public reply.
- **The owner edits or pauses the automation mid-conversation.** Ana finishes on her original version. A pause sends nothing, retains her replies, and resumes from the same point.
- **Someone on the owner's team writes to Ana by hand.** The automation steps back: her conversation ends as `taken_over`, and nothing automated follows.

Details: [Detailed design §5.2](DETAILED_DESIGN.md#52-concurrency)

### A viral post

- **Each account has its own send budget**, set to [Meta's limit](https://developers.facebook.com/docs/graph-api/overview/rate-limiting/) of 750 first DMs per hour. 20,000 comments queue and leave at 90% of that rate, in about 30 hours, well inside Meta's 7-day deadline. None are dropped.
- **Order in the queue**: messages closest to their Meta deadline, then people mid-conversation, then new commenters.
- **One busy account never delays another.** Public replies are delayed along with their DM, so they are late but never inaccurate.
- **Normal traffic is light for Postgres.** At an assumed 10,000 accounts with 200 matching comments a day each, that is about 23 new conversations a second and 1,000 row writes a second. Meta's limits bind long before the database does.

Details: [Detailed design §5.3](DETAILED_DESIGN.md#53-viral-posts-and-rate-limits) · [§6](DETAILED_DESIGN.md#6-running-it)

### Failures

- **A worker crashes.** Each step is one transaction, so it rolls back cleanly and another worker continues.
- **Meta is slow, down, or rate-limits us.** The system waits and retries. The owner never sees it.
- **An account's login expires.** Its messages are held, the customer is asked to reconnect, and nothing is lost.
- **Meta never delivers a comment.** A catch-up check every 10 minutes finds it, and the once-only intake stops it from starting a second conversation.
- **One conversation keeps failing** because of a bug. After three attempts it ends as `error` and is flagged; every other conversation carries on.

Every database rule has been tested against Postgres 16: all 18 attempts to break them are refused. Each promise in this section also has a test against the working engine ([Run it](#run-it)).

Details: [Detailed design §5.4–5.5](DETAILED_DESIGN.md#54-when-things-fail) · [`schema-tests.sql`](schema-tests.sql)

---

## Why a purpose-built engine

The flow is a small state machine with one long wait, so a database row plus a timer is the simplest thing that works. Durable-workflow engines such as DBOS and Temporal solve a harder problem: they resume a run by replaying code, so every code change while runs wait for days needs versioning. The parts that matter most here (the send record, the rate limiter, the run history) are needed under any engine. DBOS is the runner-up. Details: [Detailed design §7](DETAILED_DESIGN.md#7-why-a-purpose-built-engine)

## Build order and open questions

- **Build order**: first, the pricing flow end to end; second, the delivery check, the rate limiter, and the crash and burst tests; after that, new steps and tools for AI agents.
- **Three questions for the team**: how often Meta leaves a send unconfirmed; whether customers have reached Meta's hourly limit; and whether an AI agent should be allowed to publish an automation without human approval.

Plan, questions and scope: [Detailed design §8](DETAILED_DESIGN.md#8-build-order-questions-out-of-scope)

---

## Run it

A small working version of this design: the engine on Postgres, a pretend Instagram that can fail on purpose, and a demo page. It needs Node 22.18 or later; there is nothing to configure and no API key.

```bash
npm install
npm start          # http://localhost:3000, with its own Postgres in ./.pgdata
npm run story      # Ana's pricing conversation, told step by step in the terminal
```

The tests use a real Postgres (any version from 15, with trust access on port 5433):

```bash
docker run -d --name pg-test -p 5433:5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17
npm run test:quick # about a minute
npm test           # adds the chaos test (2,000 conversations with random faults) and the 20,000-comment viral post, about 20 minutes
```

| Where | What |
|---|---|
| `src/core` | The pure part: the graph, one file per block, the interpreter, the publish checks, Meta's delivery rules |
| `src/engine` | The engine on Postgres: matcher, run engine (`advance`), send queue and budget, timers and catch-up |
| `src/adapters` | The pretend Instagram, the clock, the database connection |
| `src/demo`, `src/http` | The demo page's server |
| `examples`, `pricing-automation.json` | Two automations the demo loads; any valid graph runs the same way |
| `test` | One test per promise above, the pricing story, a killed and a frozen worker, races between two workers, chaos, the viral post |

### What the working version simplifies

The design above is the target. The working version proves its core and takes these shortcuts:

- **Timers.** No pg-boss: a sweep reads `runs.wake_at`, which the design already keeps as the only copy of each timer.
- **One question at a time.** No `contacts.turn_run_id`: a run that would ask while an older open run of the person asks stays at `waiting_for = 'start'` and rechecks every minute. The person is still asked once, and one answer serves both automations.
- **`unknown` sends** are flagged and never resent, but not rechecked at 10 minutes, 1 hour and 6 hours.
- **Automations API.** Over HTTP, only creating (which also publishes) and reading automations. Pause and resume exist in the engine (the demo page drives them); Stop is not built. Validate on its own, simulate, run lists, run detail and retry are not built.
- **Edits.** Open runs stay on their version; moving them to an edited version is not built.
- **Keyword overlap** is checked at publish by exact keyword. If a comment still matches two automations ("price" and "pricing"), only the first starts a run.
- **Blocks.** No `delay` block, and of the branch conditions only `email is set`. The public reply is an option of the trigger, not a `reply_to_comment` block. The plug-in interface (`Block`, in `src/core/blocks/block.ts`) has no `platforms` field.
- **Account breaker.** Opens on an expired login or a rate limit with a retry time, not after 5 server errors in a minute; it closes on reconnect or when that time passes, with no probe. Meta's usage headers are not read.
- **Operations.** No alerts, retention jobs, monthly partitions, webhook-subscription check, recipient-id check, row-level security or token encryption.
- **Platform.** A pretend Instagram stands in for Meta, and everything runs in one Node process. No Facebook, dashboard, simple form or MCP tools.

**Files:** [DETAILED_DESIGN.md](DETAILED_DESIGN.md) · [schema.sql](schema.sql) · [schema-tests.sql](schema-tests.sql) · [pricing-automation.json](pricing-automation.json) · [AI_USAGE.md](AI_USAGE.md) (my work and the AI's)
