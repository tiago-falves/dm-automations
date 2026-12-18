// Plays a script on the engine: select (a reset), then each call, waiting until the engine is quiet after each.
import {engine, live} from './api.js';

const sleep = ms => new Promise(ok => setTimeout(ok, ms));
// Quiet: no activity for 700 ms, no run running, and the send queue settled (or stalled: a crashed send
// stays "sending" until its delivery check, a simulated minute later).
async function quiet() {
  await sleep(300);
  let sent = -1, moved = 0;
  for (let i = 0; i < 1200; i++) {
    const s = live.state, q = s.queue, now = Date.now();
    if (q.sent !== sent) [sent, moved] = [q.sent, now];
    const busy = s.runs.some(r => r.status === 'running') || (q.queued || q.sending) && now - moved < 3000;
    if (now - live.lastActivity > 700 && !busy) return;
    await sleep(100);
  }
}

// progress(events, state) is called as events arrive, so a long scenario shows its first steps at once.
export async function play(auto, other, script, progress, author = 'Ana') {
  await engine.select(auto.id);
  await quiet();
  const events = [];
  live.onActivity = e => { events.push(e); progress(events, live.state); };
  for (const [call, arg, flag] of script) {
    if (call === 'comment') await engine.comment(author, arg === 'other' ? other.keyword : arg ?? auto.keyword);
    else if (call === 'dm' && flag === 'ifWaiting') { if (live.state.runs.some(r => r.status === 'waiting')) await engine.dm(author, arg); }
    else if (call === 'dm') await engine.dm(author, arg, flag === 'atTimeout');
    else if (call === 'team') await engine.team(author, arg);
    else await engine[call](arg);
    if (flag !== 'now') await quiet();
  }
  live.onActivity = null;
  return {events, state: live.state};
}
