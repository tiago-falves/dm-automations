-- Comment-triggered automations: schema for Postgres 15+. Loaded and tested on Postgres 16.
-- Each constraint enforces a rule from README.md; tags [G1]..[G7] match the guarantees in DETAILED_DESIGN.md section 5.5.
-- The engine checks the same rules in code under the person lock. The constraint is the backstop:
-- a bug becomes a failed transaction, never a wrong message.
-- Every timestamp is written by the engine from its clock; the defaults are for hand-written rows.

-- Exists today in some form; shown so this file runs on its own.
create table social_accounts (
  id                 bigint generated always as identity primary key,
  platform           text not null check (platform in ('instagram', 'facebook')),
  breaker_open_until timestamptz,   -- per-account circuit breaker: sends wait while this is in the future
  breaker_reason     text           -- e.g. 'token_expired', shown to the customer
);

create table automations (
  id                   bigint generated always as identity primary key,
  account_id           bigint not null references social_accounts(id),
  name                 text   not null,
  description          text,          -- one line, shown in lists
  status               text   not null default 'draft'
                       check (status in ('draft', 'live', 'paused', 'stopped')),
  published_version_id bigint,  -- the live version
  live_since           timestamptz,  -- set at publish and at every resume: only comments made after it start runs
  draft_graph          jsonb,        -- the graph being edited; publishing copies it into an immutable version
  created_at           timestamptz not null default now(),
  check (status = 'draft' or published_version_id is not null),  -- nothing runs without a published version
  check (status <> 'live' or live_since is not null)              -- the catch-up never reaches back before going live
);
create index automations_live on automations (account_id) where status = 'live';

-- [G6] Append-only. Publishing inserts a row; a trigger refuses any update or delete.
create table automation_versions (
  id            bigint generated always as identity primary key,
  automation_id bigint   not null references automations(id),
  version_no    int      not null,
  graph         jsonb    not null,   -- validated graph, see pricing-automation.json
  max_run_time  interval not null,   -- computed at publish; a run older than this is an engine bug
  created_by    text     not null,   -- 'user:42' or 'agent:mcp:<client>'
  created_at    timestamptz not null default now(),
  unique (automation_id, version_no),
  unique (id, automation_id)         -- lets other tables check a version belongs to its automation
);
alter table automations
  add foreign key (published_version_id, id) references automation_versions (id, automation_id);

create function forbid_version_changes() returns trigger language plpgsql as $$
begin
  raise exception 'automation_versions are immutable: publish a new version instead';
end $$;
create trigger automation_versions_immutable
  before update or delete on automation_versions
  for each row execute function forbid_version_changes();

-- One row per person per account. Its row lock is the per-person lock:
-- every change to this person's runs starts with SELECT ... FOR UPDATE on this row.
create table contacts (
  id                bigint generated always as identity primary key,
  account_id        bigint not null references social_accounts(id),
  platform_user_id  text   not null,   -- Instagram or Facebook scoped user id
  email             text,              -- personal data, see DETAILED_DESIGN.md section 6
  email_captured_at timestamptz,
  last_inbound_at   timestamptz,       -- their last message: Meta's 24-hour window runs from here
  unique (account_id, platform_user_id)
);

-- Every comment, DM and echo, stored once. Not partitioned: the unique key below must
-- hold across all time, and Postgres only enforces one across partitions if it includes the partition column.
-- Rows are deleted in batches after 90 days, long past Meta's 7-day reply window and the catch-up's reach.
-- Also the inbox: a reply that arrives before its run is waiting stays here, unclaimed.
create table inbound_events (
  id                bigint generated always as identity primary key,
  account_id        bigint not null references social_accounts(id),
  kind              text   not null check (kind in ('comment', 'message', 'echo')),
                                     -- echo: Meta's copy of a message the account sent, ours or typed by the owner's team
  platform_event_id text   not null,   -- comment id or message id
  contact_id        bigint not null references contacts(id),  -- the commenter, the sender, or the echo's recipient
  occurred_at       timestamptz not null,  -- platform timestamp, used to order replies
  received_at       timestamptz not null default now(),
  payload           jsonb,                 -- raw webhook body; cleared after 30 days, while the row stays as the once-only key
  processed_at      timestamptz,           -- set when the Matcher has handled it
  claimed_by_run_id bigint,                -- set when a run consumes this reply
  unique (account_id, kind, platform_event_id)  -- [G1] Meta retries webhooks: a repeat insert is a no-op
);
create index inbound_inbox on inbound_events (contact_id, occurred_at)
  where kind = 'message' and claimed_by_run_id is null;
-- The Matcher's queue: each person's events, handled in order under their lock.
create index inbound_unprocessed on inbound_events (contact_id, occurred_at, id) where processed_at is null;

create table runs (
  id               bigint generated always as identity primary key,
  automation_id    bigint not null references automations(id),
  version_id       bigint not null,  -- [G6] pinned for the run's life (composite key below)
  account_id       bigint not null references social_accounts(id),
  contact_id       bigint not null references contacts(id),
  trigger_event_id bigint not null references inbound_events(id),
  -- A run is running, waiting or ended. When it has ended, `result` says how.
  status           text   not null
                   check (status in ('running', 'waiting', 'ended')),
  result           text,                         -- an end step's named result ('link_sent', 'replied_without_email', 'no_reply', 'dm_not_delivered'),
                                                 -- or set by the engine: 'cancelled' (stopped by the owner), 'taken_over' (the team wrote by hand), 'error' (a technical fault)
  waiting_for      text   check (waiting_for in ('start', 'send', 'reply')),  -- start: inserted, its first step not taken yet
  node_id          text   not null,              -- current node in the pinned graph
  step_seq         int    not null default 0,    -- +1 on every move; a job made for an older step does nothing
  wake_at          timestamptz,                  -- the only copy of this run's timer; the sweep wakes runs whose time has come
  visits           jsonb  not null default '{}', -- visits per node, for maxVisits
  context          jsonb  not null default '{}', -- node outputs: comment text, reply, email
  error_code       text,                         -- detail for result 'error', shown in the run log
  failures         smallint not null default 0,  -- attempts that failed inside advance(); the third ends the run as 'error'
  reopenable       boolean not null default false, -- true when it ended with its question unanswered (no reply, or no email in it): a later answer may reopen it
  started_at       timestamptz not null default now(),
  opened_at        timestamptz not null default now(),  -- start or last reopen; the max-run-time alert counts from here
  updated_at       timestamptz not null default now(),
  ended_at         timestamptz,
  unique (automation_id, trigger_event_id),      -- [G1] a redelivered comment can't start a second run
  foreign key (version_id, automation_id) references automation_versions (id, automation_id),
  -- [G7] the row always describes a coherent state
  check ((status = 'waiting') = (waiting_for is not null)),
  check ((status = 'ended') = (ended_at is not null)),
  check ((status = 'ended') = (result is not null)),      -- every ended run names its result
  check (waiting_for not in ('start', 'reply') or wake_at is not null)  -- every wait has a timeout
);
-- [G2] One open run per person per automation.
create unique index runs_one_open_per_person on runs (automation_id, contact_id)
  where status in ('running', 'waiting');
-- The sweeper's view: waiting runs whose timer is due.
create index runs_due on runs (wake_at) where status = 'waiting';
-- A later answer looks here: this person's runs that ended with their question unanswered.
-- Reopening sets status back to 'running'; runs_one_open_per_person refuses it if a newer run is open.
create index runs_reopenable on runs (contact_id, ended_at) where reopenable;
-- A person's open runs, which end together when the owner's team takes over.
create index runs_open_by_contact on runs (contact_id) where status in ('running', 'waiting');

alter table inbound_events add foreign key (claimed_by_run_id) references runs(id);

-- The send ledger: one row per outward message, committed as 'sending' before the platform call.
create table sends (
  id                  bigint generated always as identity primary key,
  run_id              bigint   not null references runs(id),
  step_key            text     not null,     -- node id + visit, or 'public_reply:<comment id>'
  account_id          bigint   not null references social_accounts(id),
  contact_id          bigint   not null references contacts(id),
  kind                text     not null check (kind in ('private_reply', 'dm', 'comment_reply')),
  comment_id          text,                  -- the comment a private or public reply answers
  body                jsonb    not null,
  priority            smallint not null,     -- 0 = person mid-conversation, 1 = new commenter, 2 = public reply
  deadline            timestamptz not null,  -- Meta: comment + 7 days, or last inbound message + 24 h
  queued_at           timestamptz not null default now(),
  not_before          timestamptz,           -- after a temporary refusal: not picked again before this
  status              text     not null default 'queued'
                      check (status in ('queued', 'sending', 'checking', 'sent', 'failed',
                                        'unknown', 'expired', 'cancelled')),
  attempts            smallint not null default 0 check (attempts <= 2),  -- [G4] a resend only after a read-back shows it absent
  platform_message_id text,
  sending_at          timestamptz,           -- set before the call
  settled_at          timestamptz,
  error_code          text,
  unique (run_id, step_key),                 -- [G4] a step sends once, however often it is replayed
  check (kind = 'dm' or comment_id is not null),
  check (status not in ('sending', 'checking') or sending_at is not null)
);
-- [G5] Meta's rule (one private reply per comment) and ours (one public reply per comment).
create unique index sends_one_private_reply on sends (account_id, comment_id) where kind = 'private_reply';
create unique index sends_one_public_reply  on sends (account_id, comment_id) where kind = 'comment_reply';
-- The per-account queue: one index per pick query below.
create index sends_queue     on sends (account_id, kind, deadline)     where status = 'queued';
create index sends_due_soon  on sends (account_id, deadline)           where status = 'queued';
-- Queued sends whose Meta deadline has passed, across accounts: they expire instead of going out.
create index sends_expiring  on sends (deadline) where status = 'queued';
-- Sends waiting for confirmation, for the one-minute check.
create index sends_unsettled on sends (sending_at) where status in ('sending', 'checking');
-- An echo confirms the send whose message id it carries,
create unique index sends_by_message_id on sends (account_id, platform_message_id) where platform_message_id is not null;
-- or, before that id is known, an attempted send to the same person with the same text.
create index sends_unconfirmed_by_contact on sends (contact_id)
  where attempts > 0 and status in ('queued', 'sending', 'checking', 'unknown');

-- Append-only run log: what the customer sees, and what support reads. The largest table and only a log
-- (seq comes from runs.step_seq under the person lock), so it is partitioned by month and old months are dropped.
create table run_steps (
  run_id  bigint not null references runs(id),
  seq     int    not null,
  node_id text   not null,
  event   text   not null,   -- 'entered', 'sent', 'waiting:reply', 'no_reply', 'no_email', 'result:link_sent', ...
  detail  jsonb,             -- emails masked
  at      timestamptz not null default now(),
  primary key (run_id, seq, at)
) partition by range (at);
-- A job creates each month's partition ahead of time; the default partition catches anything outside them.
create table run_steps_default partition of run_steps default;

-- The send budget: one counter per account and kind of send. A sender takes a ticket with one
-- atomic update before every send; no row returned means no ticket, so the send waits (never dropped).
-- A token bucket: tokens refill at `per_hour`, up to a small `burst`. With burst + per_hour <= Meta's
-- limit, no rolling hour can go over it (e.g. private replies: per_hour 675, burst 10, limit 750).
create table send_budgets (
  account_id  bigint  not null references social_accounts(id),
  kind        text    not null check (kind in ('private_reply', 'dm', 'comment_reply', 'conversation_read')),
  per_hour    numeric not null check (per_hour > 0),
  burst       numeric not null check (burst >= 1),
  tokens      numeric not null,
  refilled_at timestamptz not null default now(),
  primary key (account_id, kind),
  check (tokens >= 0 and tokens <= burst)
);

-- Taking a ticket ($1 account, $2 kind, $3 the engine's clock). Concurrent senders serialise on this one row for
-- microseconds; at 750 an hour that is one update every 4.8 seconds, so it never gets hot.
--    update send_budgets
--       set tokens      = least(burst, tokens + extract(epoch from $3 - refilled_at) * per_hour / 3600) - 1,
--           refilled_at = $3
--     where account_id = $1 and kind = $2
--       and least(burst, tokens + extract(epoch from $3 - refilled_at) * per_hour / 3600) >= 1
--    returning tokens;
--
-- Which account next: a free send worker takes the account served longest ago (oldest refilled_at)
-- that has a ticket and queued sends, so one viral account never starves the others.
--
-- What to send next for that account (see DETAILED_DESIGN.md section 5.3): two queries in turn.
-- Paused or stopped automations and accounts with an open breaker are skipped, so their sends wait;
-- so are sends backing off after a temporary refusal (not_before) and kinds with no ticket left ($2).
-- 1) Due soon, by deadline (index sends_due_soon):
--    select s.* from sends s
--      join runs r        on r.id = s.run_id
--      join automations a on a.id = r.automation_id and a.status = 'live'
--     where s.account_id = $1 and s.status = 'queued' and s.kind = any($2)
--       and (s.not_before is null or s.not_before <= $3)
--       and s.deadline > $3 and s.deadline < $3 + interval '1 hour'
--     order by s.deadline
--     limit 1
--       for update of s skip locked;
-- 2) If there is none, the rest, one kind at a time in priority order (mid-conversation DMs, then private
--    replies to new commenters, then public replies), oldest deadline first (index sends_queue):
--    ... the same joins and filters, with s.kind = $2 for one kind ...
--     where ... and s.deadline >= $3 + interval '1 hour'
--     order by s.deadline
--     limit 1
--       for update of s skip locked;
