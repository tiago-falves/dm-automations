# Demo simulation API (used by the page in web/)

`npm start` serves ./web at / when that folder exists.

JSON is camelCase. Times are ISO strings in SIMULATED time. Actions answer 204 (no body) unless a body is listed.
A bad body answers 400 `{error, details: ["field: problem"]}`; an unknown id 404.

## Automations on the demo account
The demo starts with two examples, in this order: `pricing-automation.json` (keyword "pricing") and
`examples/webinar-ask-twice.json` ("webinar"). Each node may carry a `label`, the owner's name for the step. Automations created with
`POST /automations` are added after them. ALL of them are live at once on the one account (the publish checks refuse
a keyword another automation already has), so a comment with any automation's keyword starts that automation.
"Selected" only says which one the page shows: the post's caption names its keyword, and the viral crowd comments it.
A reset keeps every automation: it empties the world and publishes them all again, in the same order (same ids).

## Primitives (all under /sim, demo only: simRoutes in src/http/routes.ts)
- POST /sim/automation/select {id}                             reset (as /sim/reset), with this automation selected; 404 if unknown
- POST /sim/reset                                              clean slate on the same selection: no comments or conversations,
                                                               faults off, speed 1, activity cleared, every automation kept
- POST /sim/comment {author, text} -> {commentId}             someone comments on the post (author is a display name: "Ana")
- POST /sim/dm {author, text, atTimeout?}                     the commenter writes a DM; atTimeout: at the very instant their reply timer fires
- POST /sim/team-dm {author, text}                             the owner's team types to the person by hand: their run ends taken_over
- POST /sim/reconnect                                          the customer reconnects: new login (tokenExpired off), breaker closed, held sends go out
- POST /sim/automation/pause | /resume                         pause or resume the selected automation (a reset keeps it, live)
- POST /sim/faults {any subset of the booleans below} -> all of them. They stay on until switched off.
    duplicateWebhooks  every webhook delivered twice (each is stored once)
    loseWebhooks       webhooks never arrive (catch-up finds comments within 10 min; a reply is read before a timeout)
    timeoutAfterSend   Instagram delivers, then our call times out (the check after a minute finds it: not resent)
    crashBeforeSend    the worker dies after recording the send, before calling (checked after a minute, resent once)
    slowCalls          every call takes about 2 s
    rateLimited        Instagram refuses for now (sends wait 60 s, then retry)
    tokenExpired       the login expired (sends held until /sim/reconnect)
    readFails          the check can't read the chat (send marked unknown, never resent, flagged)
- GET /sim/recordings/:key -> stored JSON, or null if not kept yet; PUT /sim/recordings/:key {any JSON, <=1 MB} -> 201 | 409 if kept already
                                                               key: 1-64 of [A-Za-z0-9-]. A scenario's first real run; first write wins; resets keep it
- POST /sim/clock/skip {hours} -> {now}                        jump ahead (a delivery check is due 1 minute after a send)
- POST /sim/viral {count: 1..20000} -> 202 {count}             a crowd comments the selected automation's keyword within seconds.
                                                               If it waits for a reply, one fan in four answers with an email.
                                                               Sets the clock to 200x until the next reset, the fastest one
                                                               worker keeps up with (1,500 comments drain in ~40 s)

## State: GET /sim/state
{ clock:{now, speed},
  account:{handle},
  automations:[{id, name, description}],                                          // every automation, in creation order
  automation:{id, name, description, status, keywords},                           // the selected one
  post:{id, caption},                                                              // caption names the selected keyword
  comments:[{id, author, text, at, publicReply?}],                                 // named people only
  conversations:{ [author]: [{from:"account"|"person", text, at}] },              // what the person sees in Instagram
  runs:[{id, automationId, author, version, status:"running"|"waiting"|"ended", waitingFor, result, wakeAt, step, path}],
        // step: the node id the run is at (or ended at); path: node ids visited so far, in order
  queue:{queued, sending, sent, perHour},   // private replies of the whole account, the viral crowd included; sent = settled
  faults:{duplicateWebhooks, crashBeforeSend} }

## Live stream: GET /sim/events (text/event-stream)
event "activity" (with an SSE id): {id, at, kind, author, runId, nodeId, text, detail:{fact, kind?, result?}}
  nodeId = the graph step the event is about (light it on the graph); null for the comment itself and its public reply (the trigger).
  On connect, every activity since the last reset is replayed; with Last-Event-ID, only what was missed.
  text = one short plain line (under 60 characters) shown under the message it is about; fact = a technical line;
  kind = the send kind (private_reply | dm | comment_reply); result = the check's outcome (found | missing | unclear)
  on send_checked, the run's result on run_ended.
event "state": same shape as GET /sim/state, when it changed, at most 4 per second

| kind | text |
|---|---|
| comment_received | Comment stored once |
| duplicate_ignored | Second copy of the webhook ignored |
| catch_up_found | Catch-up found a comment the webhook missed |
| run_started | Conversation started |
| already_in_conversation | Already in a conversation: no second one |
| send_recorded | Written down before sending |
| sent | Sent once |
| worker_crashed | Worker crashed before sending |
| send_unconfirmed | No answer from Instagram: the chat will be checked |
| send_checked | Checked the chat: already there, not resent (found) · Checked the chat: not there, sending once more (missing) · Couldn’t read the chat: not resent (unclear). "the replies" for a public reply |
| send_failed | Instagram refused the DM |
| send_expired | Past Meta’s deadline: DM dropped, never sent |
| waiting_for_reply | Sleeping until Ana replies (up to 24 h) |
| reply_received | Reply stored once |
| email_saved | Email saved: ana@example.com |
| no_email | No email in the reply |
| timed_out | No reply in time |
| run_reopened | Late reply, conversation reopened |
| run_ended | Done: link sent (the result in words) · Stopped on an error after 3 tries, flagged |
| step_retried | A step failed (try 1 of 3), retrying |
| automation_published | New automation “Recipe” published |
| viral | 1,500 people comment “guide” at once |
| queue | 1,200 of 1,500 sent, 675 an hour, none dropped (every 100 private replies to the crowd; show the latest only) |

The viral crowd's own events are not streamed one by one: they are the queue lines and state.queue.

## Product API (productRoutes in src/http/routes.ts)
- POST /webhooks/instagram {InboundEvent} -> {result: "stored" | "duplicate"}   the receiver's normalised event; 200 once stored
- GET  /automations -> [{id, name, description, status, keywords}]               the account's automations, in creation order
- POST /automations {name, description?, graph: {start, nodes}} -> 201 {id, version}
                                                                                  created and published at once (live, keyword
                                                                                  matching starts now); it shows in state.automations
                                                                                  and the stream gets automation_published
                                                  | 422 {issues: [{nodeId?, message}]}  the publish checks' issues; nothing is created
                                                  | 400                           the body is not {name, graph: {start, nodes}}
- GET  /automations/:id -> {id, accountId, name, description, status, version, start, nodes}   the live graph
- GET  /automations/:id/versions/:version -> {automationId, version, start, nodes}
Graph nodes: {type: "comment_keyword@1" | "send_dm@1" | "wait_for_reply@1" | "capture_email@1" | "branch@1", config, next, maxVisits?};
see the three examples. Default reply timeout: 24 h.
