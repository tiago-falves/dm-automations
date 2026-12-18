// Draws an automation: build() lays out the graph, fit() scales it into its pane.
export const mk = (cls, text) => { const e = document.createElement('div'); e.className = cls; if (text != null) e.textContent = text; return e; };
export const words = s => s.replace(/_/g, ' ');

// Draw an automation. Returns the elements that can light up: blocks by id, exits by "block.outcome".
// The first outcome of a block continues down; the others leave to the right.
// Every block is drawn once: an outcome that leads to a block already on the page is a line that joins it.
export function build(a, host) {
  const els = {}, drawn = {}, joins = [], NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg'), wrap = mk('g');
  const join = (key, from, to, side, label) => { const p = document.createElementNS(NS, 'path'); svg.append(p); els[key] = p; joins.push({p, from, to, side, label}); };
  function spine(id) {
    const col = mk('spine'), later = [];
    while (id) {
      const d = a.nodes[id], n = mk('n'), l = mk('l'), r = mk('r'), from = id;
      drawn[id] = 1; els[id] = mk('box ' + d.type, d.label);
      const [[o, t], ...rest] = Object.entries(d.next), stem = mk('stem');
      if (rest.length) stem.append(mk('lab', words(o)));
      l.append(els[id], stem); n.append(l, r); col.append(n);
      for (const [o2, t2] of rest) later.push(() => {
        const key = from + '.' + o2, e = mk('exit');
        if (t2.startsWith('end:')) e.append(els[key] = mk('pill', words(t2.slice(4))));
        else if (drawn[t2]) return join(key, els[from], t2, true, words(o2));
        else e.append(mk('lab', words(o2)), spine(t2));
        r.append(e);
      });
      if (t.startsWith('end:')) col.append(els[id + '.' + o] = mk('box end', words(t.slice(4))));
      else if (drawn[t]) join(id + '.' + o, stem, t);
      id = t.startsWith('end:') || drawn[t] ? null : t;
    }
    later.forEach(f => f());
    return col;
  }
  wrap.append(spine(a.start), svg); host.replaceChildren(wrap);
  host.wire = () => {
    const W = wrap.getBoundingClientRect(), at = e => { const r = e.getBoundingClientRect(); return {l: r.left - W.left, t: r.top - W.top, b: r.bottom - W.top, x: (r.left + r.right) / 2 - W.left, y: (r.top + r.bottom) / 2 - W.top}; };
    svg.querySelectorAll('text').forEach(t => t.remove());
    for (const j of joins) {
      const f = at(j.from), t = at(els[j.to]), y = t.t - 8;
      j.p.setAttribute('d', j.side ? `M${f.l} ${f.y}H${f.l - 20}V${y}H${t.x}` : `M${f.x} ${f.b}V${y}H${t.x}`);
      if (j.label) { const x = document.createElementNS(NS, 'text'); x.textContent = j.label; x.setAttribute('x', f.l - 3); x.setAttribute('y', f.y - 5); svg.append(x); }
    }
    // A label on a join to the left can be wider than the margin: widen the margin and draw again.
    const over = Math.max(0, ...[...svg.querySelectorAll('text')].map(t => 4 - t.getBBox().x));
    if (over) { wrap.style.paddingLeft = parseFloat(getComputedStyle(wrap).paddingLeft) + over + 'px'; host.wire(); }
  };
  host.wire();
  return els;
}
export function fit(g) {
  const inner = g.firstChild; if (!inner) return;
  inner.style.zoom = 1; g.wire();
  inner.style.zoom = Math.min(1, (g.clientWidth - 16) / inner.offsetWidth, (g.clientHeight - 16) / inner.offsetHeight);
}
