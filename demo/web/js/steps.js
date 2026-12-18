// Pure: the engine's activity events + the graph + the runs' paths -> the steps panel 3 lists, {key, via, title, lines}.
// key = the graph element a step lights (a block id, or "block.outcome" for an end); via = the edge it came in by.
import {words} from './graph.js';

const LINE = {
  comment_received: 'in', reply_received: 'in', viral: 'in',
  send_recorded: 'db', email_saved: 'db', no_email: 'db', waiting_for_reply: 'db', run_started: 'db', run_ended: 'db', timed_out: 'db',
  sent: 'out', send_unconfirmed: 'out',
  duplicate_ignored: 'guard', already_in_conversation: 'guard', send_checked: 'guard', run_reopened: 'guard', catch_up_found: 'guard', queue: 'guard',
  send_resent: 'guard', send_unknown: 'guard', breaker_closed: 'guard', automation_paused: 'guard', automation_resumed: 'guard',
  worker_crashed: 'bad', send_failed: 'bad', step_retried: 'bad', send_expired: 'bad', rate_limited: 'bad', breaker_opened: 'bad',
};
// Events about the account or the automation, not one conversation: their own step, at the block where things stand.
const ACCOUNT = {rate_limited: 'Instagram says slow down', breaker_opened: 'Instagram login expires', breaker_closed: 'The owner reconnects the account',
  automation_paused: 'The owner pauses the automation', automation_resumed: 'The owner resumes it'};

export function toSteps(events, g, runs) {
  const N = g.nodes, steps = [], mine = new Map(runs.filter(r => r.automationId === g.id).map(r => [r.id, {path: r.path, at: -1}]));
  const edge = (a, b) => a && b && a + '.' + Object.keys(N[a].next).find(o => N[a].next[o] === b);
  // The viral crowd: only its latest queue line, right under the viral line.
  const list = events.filter(e => e.kind !== 'queue'), queue = events.filter(e => e.kind === 'queue').at(-1);
  if (queue) list.splice(list.findIndex(e => e.kind === 'viral') + 1, 0, queue);
  // A reply stored between the comment and the start of its conversation is told after the start.
  for (let i = 0; i < list.length - 1; i++) if (list[i].kind === 'reply_received' && list[i + 1].kind === 'run_started' && list[i].author === list[i + 1].author) [list[i], list[i + 1]] = [list[i + 1], list[i]];
  let waitAt = g.start;
  for (const [n, e] of list.entries()) {
    const run = mine.get(e.runId), last = steps.at(-1), line = [LINE[e.kind] ?? 'db', e.text];
    let key = g.start, title = N[g.start].label, via;
    // A comment carries no run; the run it starts tells which automation it matched.
    const other = e.runId ? !run : e.kind === 'comment_received' && !mine.has(list.slice(n + 1).find(x => x.runId && x.author === e.author)?.runId ?? [...mine.keys()][0]);
    if (other) [key, title] = [last?.key ?? g.start, 'Meanwhile, another automation'];
    else if (e.kind === 'run_ended') {
      const out = Object.keys(N[e.nodeId].next).find(o => N[e.nodeId].next[o] === 'end:' + e.detail.result);
      steps.push({key: e.nodeId + '.' + out, title: 'Result: ' + words(e.detail.result), lines: [line]});
      continue;
    } else if (e.nodeId) {
      [key, title] = [e.nodeId, N[e.nodeId].label];
      const j = run.path.indexOf(e.nodeId, run.at + 1);
      if (j > 0) {
        // Path steps that left no event (a branch decides silently) still get their place, with no lines.
        for (let k = run.at + 1; k < j; k++) if (k > 0 && steps.at(-1)?.key !== run.path[k])
          steps.push({key: run.path[k], via: edge(run.path[k - 1], run.path[k]), title: N[run.path[k]].label, lines: []});
        run.at = j;
      }
      const i = j >= 0 ? j : run.path.indexOf(e.nodeId);
      via = i > 0 ? edge(run.path[i - 1], e.nodeId) : undefined;
      if (e.kind === 'waiting_for_reply' || e.kind === 'timed_out') waitAt = e.nodeId;
    }
    // A second copy of a webhook belongs to the step it would have disturbed.
    else if (e.kind === 'duplicate_ignored' && last) [key, title] = [last.key, last.title];
    else if (ACCOUNT[e.kind]) [key, title] = [last?.key ?? g.start, ACCOUNT[e.kind]];
    else if (e.kind === 'viral' || e.kind === 'queue') title = 'The post goes viral';
    else if (e.kind === 'reply_received' && !steps.length) title = 'An older message from ' + e.author;
    else if (e.kind === 'reply_received' && waitAt === g.start) [key, title] = [last.key, e.author + ' replies before the question is sent'];
    else if (e.kind === 'reply_received' || e.kind === 'run_reopened') [key, title] = [waitAt, e.author + ' replies'];
    else if (e.detail?.kind === 'comment_reply') title = 'Public reply under the comment';
    if (last && last.key === key && last.title === title && !last.title.startsWith('Result')) last.lines.push(line);
    // The result stays last: a public reply posted after it goes just before it.
    else if (last?.title.startsWith('Result') && e.detail?.kind === 'comment_reply') {
      const before = steps.at(-2);
      if (before?.title === title) before.lines.push(line); else steps.splice(-1, 0, {key, via, title, lines: [line]});
    }
    else steps.push({key, via, title, lines: [line]});
  }
  return steps;
}
