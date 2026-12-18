-- Constraint tests for schema.sql. Run on an empty database after loading schema.sql:
--   psql -d test -f schema.sql && psql -d test -f schema-tests.sql
-- Every line marked 'refused' must print an ERROR; the others must succeed. Last run on Postgres 16: all as expected.
\set ON_ERROR_STOP 0
\set VERBOSITY terse
insert into social_accounts (platform) values ('instagram');
insert into automations (account_id, name) values (1, 'Pricing');
insert into automation_versions (automation_id, version_no, graph, max_run_time, created_by) values (1, 1, '{}', '360 hours', 'user:1');
update automations set status='live', published_version_id=1, live_since=now() where id=1;
insert into contacts (account_id, platform_user_id) values (1, 'ana');
insert into inbound_events (account_id, kind, platform_event_id, contact_id, occurred_at, payload) values (1,'comment','c1',1,now(),'{}');
\echo T1 G1 duplicate webhook refused
insert into inbound_events (account_id, kind, platform_event_id, contact_id, occurred_at, payload) values (1,'comment','c1',1,now(),'{}');
\echo T1b dedup via on conflict is a no-op
insert into inbound_events (account_id, kind, platform_event_id, contact_id, occurred_at, payload) values (1,'comment','c1',1,now(),'{}') on conflict do nothing;
insert into runs (automation_id, version_id, account_id, contact_id, trigger_event_id, status, node_id) values (1,1,1,1,1,'running','trigger');
\echo T2 G1 second run from same trigger refused
insert into runs (automation_id, version_id, account_id, contact_id, trigger_event_id, status, result, node_id, ended_at) values (1,1,1,1,1,'ended','link_sent','trigger',now());
insert into inbound_events (account_id, kind, platform_event_id, contact_id, occurred_at, payload) values (1,'comment','c2',1,now(),'{}');
\echo T3 G2 second open run for same person and automation refused
insert into runs (automation_id, version_id, account_id, contact_id, trigger_event_id, status, node_id) values (1,1,1,1,(select id from inbound_events where platform_event_id='c2'),'running','trigger');
\echo T5 G6 version update refused
update automation_versions set graph='{"x":1}' where id=1;
\echo T5b G6 version delete refused
delete from automation_versions where id=1;
insert into automations (account_id, name) values (1, 'Other');
insert into automation_versions (automation_id, version_no, graph, max_run_time, created_by) values (2, 1, '{}', '1 hour', 'user:1');
\echo T6 G6 run pinned to a version of a different automation refused
insert into runs (automation_id, version_id, account_id, contact_id, trigger_event_id, status, result, node_id, ended_at) values (1,2,1,1,(select id from inbound_events where platform_event_id='c2'),'ended','link_sent','x',now());
\echo T7 live automation without version refused
insert into automations (account_id, name, status) values (1, 'Bad', 'live');
\echo T7b live automation without live_since refused
update automations set status='paused' where id=1;
update automations set status='live' , live_since=null where id=1;
update automations set status='live' where id=1;
\echo T8 G7 waiting without waiting_for refused
update runs set status='waiting' where id=1;
\echo T9 G7 reply wait without wake_at refused
update runs set status='waiting', waiting_for='reply' where id=1;
\echo T10 G7 ended without ended_at refused
update runs set status='ended' where id=1;
\echo T10b G7 ended without a named result refused
update runs set status='ended', ended_at=now() where id=1;
\echo T11 ok: waiting for reply with timer
update runs set status='waiting', waiting_for='reply', wake_at=now()+interval '24 hours' where id=1;
insert into sends (run_id, step_key, account_id, contact_id, kind, comment_id, body, priority, deadline) values (1,'ask#1',1,1,'private_reply','c1','{}',1,now()+interval '7 days');
\echo T12 G4 same step sends twice refused
insert into sends (run_id, step_key, account_id, contact_id, kind, comment_id, body, priority, deadline) values (1,'ask#1',1,1,'dm',null,'{}',0,now()+interval '1 day');
\echo T13 G5 second private reply to same comment refused
insert into sends (run_id, step_key, account_id, contact_id, kind, comment_id, body, priority, deadline) values (1,'ask#2',1,1,'private_reply','c1','{}',1,now()+interval '7 days');
insert into sends (run_id, step_key, account_id, contact_id, kind, comment_id, body, priority, deadline) values (1,'public_reply:c1',1,1,'comment_reply','c1','{}',2,now()+interval '7 days');
\echo T14 G5 second public reply to same comment refused
insert into sends (run_id, step_key, account_id, contact_id, kind, comment_id, body, priority, deadline) values (1,'public_reply:c1b',1,1,'comment_reply','c1','{}',2,now()+interval '7 days');
\echo T15 sending without sending_at refused
update sends set status='sending' where id=1;
\echo T16 G4 third attempt refused
update sends set status='sending', sending_at=now(), attempts=3 where id=1;
\echo T17 ok: attempt 1 in flight
update sends set status='sending', sending_at=now(), attempts=1 where id=1;
insert into contacts (account_id, platform_user_id) values (1, 'bruno');
insert into inbound_events (account_id, kind, platform_event_id, contact_id, occurred_at, payload) values (1,'comment','c3',2,now(),'{}');
insert into runs (automation_id, version_id, account_id, contact_id, trigger_event_id, status, node_id) values (1,1,1,2,(select id from inbound_events where platform_event_id='c3'),'running','link');
insert into sends (run_id, step_key, account_id, contact_id, kind, comment_id, body, priority, deadline) values ((select id from runs where contact_id=2),'link#1',1,2,'dm',null,'{"t":"near"}',1,now()+interval '30 minutes');
insert into sends (run_id, step_key, account_id, contact_id, kind, comment_id, body, priority, deadline) values ((select id from runs where contact_id=2),'x#1',1,2,'dm',null,'{"t":"mid"}',0,now()+interval '20 hours');
insert into sends (run_id, step_key, account_id, contact_id, kind, comment_id, body, priority, deadline) values ((select id from runs where contact_id=2),'y#1',1,2,'dm',null,'{"t":"new"}',1,now()+interval '6 days');
\echo T19 pick order, query 1 then query 2 (expect near; then mid, new, the public reply)
select s.body from sends s join runs r on r.id = s.run_id join automations a on a.id = r.automation_id and a.status = 'live'
 where s.account_id = 1 and s.status = 'queued' and (s.not_before is null or s.not_before <= now())
   and s.deadline > now() and s.deadline < now() + interval '1 hour'
 order by s.deadline limit 20 for update of s skip locked;
select s.body from sends s join runs r on r.id = s.run_id join automations a on a.id = r.automation_id and a.status = 'live'
 where s.account_id = 1 and s.status = 'queued' and (s.not_before is null or s.not_before <= now())
   and s.deadline >= now() + interval '1 hour'
 order by s.priority, s.deadline limit 20 for update of s skip locked;
\echo T19b ok: run log written into the partitioned run_steps
insert into run_steps (run_id, seq, node_id, event) values (1, 1, 'trigger', 'entered') returning run_id, seq;

\echo T20 send tickets: a budget with 2 tokens and no refill gives exactly 2 tickets (expect 1 row, 1 row, 0 rows)
insert into send_budgets (account_id, kind, per_hour, burst, tokens, refilled_at) values (1, 'private_reply', 0.000001, 2, 2, now());
update send_budgets set tokens = least(burst, tokens + extract(epoch from now() - refilled_at) * per_hour / 3600) - 1, refilled_at = now()
 where account_id = 1 and kind = 'private_reply' and least(burst, tokens + extract(epoch from now() - refilled_at) * per_hour / 3600) >= 1 returning 1 as ticket;
update send_budgets set tokens = least(burst, tokens + extract(epoch from now() - refilled_at) * per_hour / 3600) - 1, refilled_at = now()
 where account_id = 1 and kind = 'private_reply' and least(burst, tokens + extract(epoch from now() - refilled_at) * per_hour / 3600) >= 1 returning 1 as ticket;
update send_budgets set tokens = least(burst, tokens + extract(epoch from now() - refilled_at) * per_hour / 3600) - 1, refilled_at = now()
 where account_id = 1 and kind = 'private_reply' and least(burst, tokens + extract(epoch from now() - refilled_at) * per_hour / 3600) >= 1 returning 1 as ticket;
\echo T21 a later answer reopens a run that ended with its question unanswered (ok)
update runs set status = 'ended', result = 'no_reply', waiting_for = null, wake_at = null, ended_at = now(), reopenable = true where id = 1;
update runs set status = 'running', result = null, ended_at = null, opened_at = now() where id = 1 and reopenable;
\echo T22 refused: reopening while a newer run of the same automation is open for that person
update runs set status = 'ended', result = 'no_reply', ended_at = now() where id = 1;
insert into inbound_events (account_id, kind, platform_event_id, contact_id, occurred_at, payload) values (1,'comment','c9',1,now(),'{}');
insert into runs (automation_id, version_id, account_id, contact_id, trigger_event_id, status, node_id) values (1,1,1,1,(select id from inbound_events where platform_event_id='c9'),'running','trigger');
update runs set status = 'running', result = null, ended_at = null where id = 1;
