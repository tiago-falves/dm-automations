// Wiring: intro / demo, the automation picker, the scenario list, and panel 3. Nothing animates.
import {ready, graph, recordings} from './api.js';
import {build, fit, mk} from './graph.js';
import {SCENARIOS} from './scenarios.js';
import {play as run} from './run.js';
import {toSteps} from './steps.js';

const $ = id => document.getElementById(id);
const KIND = {in: 'event', db: 'database', out: 'Instagram', guard: 'protection', bad: 'failure'};
const GROUPS = []; for (const s of SCENARIOS) typeof s === 'string' ? GROUPS.push({name: s, items: []}) : GROUPS[GROUPS.length - 1].items.push(s);
let autos = [], auto, els = {}, scenario = GROUPS[0].items[0], open = GROUPS[0], steps = [];
const cache = new Map(); let busy = Promise.resolve();
// Hidden: the "email known" scenario on a graph with no such branch.
const fits = s => !s.needs || Object.values(auto.nodes).some(n => n.type === 'branch');

function paint(i) {
  Object.values(els).forEach(e => e.classList.remove('done', 'now'));
  if (i < 0) return;
  for (let j = 0; j <= i; j++) for (const k of [steps[j].via, steps[j].key]) els[k] && els[k].classList.add('done');
  els[steps[i].key] && els[steps[i].key].classList.add('now');
}
function select(i) { paint(i); [...$('log').children].forEach((e, j) => e.classList.toggle('sel', j === i)); }

// Played on the real engine when clicked (one at a time), then kept: clicking it again is instant.
async function play(s) {
  scenario = s; list();
  $('verdict').replaceChildren(mk('tag', 'What this shows'), mk('', s.verdict));
  const a = auto, k = a.id + '/' + s.name;
  if (!cache.has(k)) {
    const other = autos.find(x => x !== a);
    // Shown while it plays: the events whose conversation the page already knows.
    const progress = (events, {runs}) => { if (scenario === s && auto === a) { steps = toSteps(events.filter(e => !e.runId || runs.some(r => r.id === e.runId)), a, runs); render(); $('log').append(mk('running', 'Still running…')); } };
    // The key changes whenever the script does, so a kept recording always matches the scenario shown.
    const key = a.id + '-' + [...JSON.stringify([s.name, s.script])].reduce((h, c) => Math.imul(h, 31) + c.charCodeAt(0) | 0, 7).toString(36);
    const record = () => busy = busy.catch(() => {}).then(() => run(a, other, s.script, progress)).then(r => {
      const rec = {events: r.events, runs: r.state.runs.map(({id, automationId, path}) => ({id, automationId, path}))};
      recordings.save(key, rec);
      return rec;
    });
    cache.set(k, recordings.get(key).then(rec => rec ?? record()).then(r => toSteps(r.events, a, r.runs)));
  }
  $('log').replaceChildren(mk('running', 'Running…')); paint(-1);
  let st;
  try { st = await cache.get(k); } catch (err) { cache.delete(k); if (scenario === s && auto === a) $('log').replaceChildren(mk('running', 'The engine did not answer: ' + err.message)); return; }
  if (scenario !== s || auto !== a) return;
  steps = st; render();
}
function render() {
  const seen = new Set(), fresh = ([k, t]) => k !== 'db' || !seen.has(t.slice(0, 26)) && !!seen.add(t.slice(0, 26));
  // In a scenario where something goes wrong, routine steps shrink to their title: only what matters is spelled out.
  const key = st => st.lines.some(l => l[0] === 'guard' || l[0] === 'bad'), hot = steps.some(key);
  $('log').replaceChildren(...steps.map((st, i) => {
    const el = mk('step'), h = document.createElement('h3'), n = document.createElement('i');
    n.textContent = i + 1; h.append(n, st.title); el.append(h);
    for (const [k, t] of st.lines.filter(hot ? () => key(st) : fresh)) { const ln = mk('ln ' + k), b = document.createElement('b'); b.textContent = KIND[k]; ln.append(b, mk('', t)); el.append(ln); }
    if (hot && !key(st)) el.classList.add('dim');
    el.onclick = () => select(i);
    return el;
  }));
  $('log').scrollTop = 0;
  // The graph ends on the result, even when the public reply under the comment is posted after it.
  const end = steps.findLastIndex(st => st.title.startsWith('Result'));
  paint(end >= 0 ? end : steps.length - 1);
}
function list() {
  $('list').replaceChildren();
  for (const g of GROUPS) {
    const items = g.items.filter(fits), h = document.createElement('button'), c = document.createElement('span'), box = mk('items');
    if (!items.length) continue;
    h.className = 'grp' + (g === open ? ' open' : ''); h.append(g.name, c); c.textContent = items.length;
    h.onclick = () => { open = g; list(); };
    for (const s of items) { const b = document.createElement('button'); b.textContent = s.name; b.className = s === scenario ? 'on' : ''; b.onclick = () => play(s); box.append(b); }
    $('list').append(h, box);
  }
}
function choose(a) {
  auto = a; els = build(a, $('graph')); fit($('graph'));
  [...$('pick').querySelectorAll('button')].forEach(b => b.classList.toggle('on', b.a === a));
  if (!fits(scenario)) { scenario = GROUPS[0].items[0]; open = GROUPS[0]; }
  play(scenario);
}
function show(demo) {
  $('intro').classList.toggle('hide', demo); $('demo').classList.toggle('hide', !demo);
  if (demo) choose(auto);
}

// The automations on the demo account.
const state = await ready;
autos = await Promise.all(state.automations.map(a => graph(a.id)));
auto = autos[0];
build(auto, $('introGraph'));
for (const a of autos) { const b = document.createElement('button'); b.textContent = a.name.split(':')[0]; b.a = a; b.onclick = () => choose(a); $('pick').append(b); }
$('start').onclick = () => show(true);
$('how').onclick = () => show(false);
addEventListener('resize', () => fit($('graph')));
