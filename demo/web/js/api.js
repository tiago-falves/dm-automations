// The only file that knows the engine's URLs and wire format (API.md).
const post = async (path, body) => {
  const r = await fetch(path, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body ?? {})});
  if (!r.ok) throw new Error(path + ' answered ' + r.status);
};

// The live stream: the latest state, and every activity event to whoever listens.
export const live = {state: null, onActivity: null, lastActivity: 0};
const es = new EventSource('/sim/events');
es.addEventListener('state', e => { live.state = JSON.parse(e.data); });
es.addEventListener('activity', e => { live.lastActivity = Date.now(); live.onActivity?.(JSON.parse(e.data)); });
export const ready = new Promise(ok => { const t = setInterval(() => live.state && (clearInterval(t), ok(live.state)), 50); });

export const engine = {
  select: id => post('/sim/automation/select', {id}),
  comment: (author, text) => post('/sim/comment', {author, text}),
  dm: (author, text, atTimeout) => post('/sim/dm', {author, text, ...(atTimeout && {atTimeout: true})}),
  faults: f => post('/sim/faults', f),
  skip: hours => post('/sim/clock/skip', {hours}),
  viral: count => post('/sim/viral', {count}),
  team: (author, text) => post('/sim/team-dm', {author, text}),
  reconnect: () => post('/sim/reconnect'),
  pause: () => post('/sim/automation/pause'),
  resume: () => post('/sim/automation/resume'),
};

// A scenario's first real run is kept on the server, so later visitors see it at once (see API.md).
const recordingUrl = key => '/sim/recordings/' + encodeURIComponent(key);
export const recordings = {
  get: async key => { const r = await fetch(recordingUrl(key)).catch(() => null); return r?.ok ? r.json() : null; },
  save: (key, recording) => fetch(recordingUrl(key), {method: 'PUT', headers: {'content-type': 'application/json'}, body: JSON.stringify(recording)}).catch(() => {}),
};

// GET /automations/:id in the page's node shape: {type, label, next: {outcome: id | 'end:result'}}.
const TYPE = {comment_keyword: 'trigger', branch: 'branch', send_dm: 'send_dm', wait_for_reply: 'wait', capture_email: 'capture'};
export async function graph(id) {
  const g = await (await fetch('/automations/' + id)).json(), nodes = {};
  let asks = 0;
  for (const [nid, n] of Object.entries(g.nodes)) {
    const type = TYPE[n.type.split('@')[0]], c = n.config ?? {};
    const next = Object.fromEntries(Object.entries(n.next).map(([o, t]) => [o, typeof t === 'string' ? t : 'end:' + t.end]));
    nodes[nid] = {type, next, label: n.label ?? (
      type === 'trigger' ? 'Comment has “' + c.keywords[0] + '”' :
      type === 'branch' ? (c.if === 'contact.email is set' ? 'Email already known?' : c.if + '?') :
      type === 'send_dm' ? (c.text.includes('?') ? (asks++ ? 'Ask once more' : 'Ask for email') : 'Send the link') :
      type === 'wait' ? 'Wait for reply · ' + (c.timeout ?? '24h').replace(/(\d)([a-z])/, '$1 $2') : 'Read the email')};
  }
  // The first outcome continues down the page, so an end is never first; otherwise the JSON's order stands.
  for (const n of Object.values(nodes)) n.next = Object.fromEntries(Object.entries(n.next).sort(([, a], [, b]) => a.startsWith('end:') - b.startsWith('end:')));
  return {id: g.id, name: g.name, keyword: g.nodes[g.start].config.keywords[0], start: g.start, nodes};
}
