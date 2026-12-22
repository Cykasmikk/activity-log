'use strict';
// The network map of Engagement. Adapted copy of the owner's own Patina design system, component "Network"
// (components/bundle.js, sha256 b35d290df9619f3b…, version 1797823149-966a). See AGENTS.md rule 8.
//
// Kept: You in the middle, round people with the wave pattern, the cut-corner plate, selection, drag, pan, zoom, pinch,
//   fold, arrow keys, the details card beside the node.
// Changed:
//   - names come from other people's screens: every element is made with createElementNS + textContent / setAttribute;
//     a name never becomes markup, an id, a class, a selector or a style
//   - no randomness and no running physics: the layout is worked out at once, in a fixed number of steps seeded from the
//     node ids, so the same data gives the same picture whatever the frame rate; after that nothing moves by itself
//   - update(): new nodes find a free place, everything already there keeps its own
//   - lines have a width (how much), arrowheads (which way) and stop at the shapes; groups have a shape of their own;
//     text keeps its size at every zoom and gives way instead of overlapping
//   - the plain wheel and one finger scroll the page; Ctrl / Cmd + wheel and two fingers zoom
//   - an application of real buttons with one tab stop, instead of one focusable box around unreachable ones
// Dropped: file / site / app types, colour and size mappings, expand by loading, pin menu, timers, export, the icon set.
//
// PatinaNetwork(host, options) → { update, open, close, fold, zoom, fit, rest, destroy, … }
//   options: label, describedBy (id), card (element beside the open node), fill(node) (writes the card), say(text)
//   update({ nodes, links }): nodes { id, was (its id before, if that changed), kind: you | person | agent | group, name,
//   sub: [line, …], aria, total, in, out, apps, picture, initials, seenOnly }, the first one is the middle; links { a, b, in, out } (in: from b towards a, out: from a towards b)
(function () {
  const NS = 'http://www.w3.org/2000/svg';
  const REDUCE = window.matchMedia('(prefers-reduced-motion: reduce)'), COARSE = window.matchMedia('(pointer: coarse)');
  const TONES = 5, STEPS = 260, MIN_K = 0.25, MAX_K = 3, NAME_W = 126, LINE_H = 14;
  const hash = (s) => { let x = 2166136261; for (let i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619); } return x >>> 0; };
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  // writes only what changed: a poll without news must not touch the page
  const set = (e, k, v) => { v = String(v); if (e.getAttribute(k) !== v) e.setAttribute(k, v); };
  const text = (e, v) => { if (e.textContent !== v) e.textContent = v; };
  const el = (tag, attrs, parent) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (parent) parent.append(e); return e; };

  // ---- shapes, drawn at radius 20 and scaled: a disc for people, the cut plate for assistants, a hexagon for groups
  const PLATE = 'M-18 -18H18V7L7 18H-18Z', HEXAGON = 'M-10.5 -18.5H10.5L21 0L10.5 18.5H-10.5L-21 0Z';
  function drawShape(g, n) {
    if (n.kind === 'agent' || n.kind === 'group') {
      el('path', { class: 'net-shape', d: n.kind === 'agent' ? PLATE : HEXAGON }, g);
      el('use', { class: 'net-glyph', href: n.kind === 'agent' ? '#i-sparkle' : '#i-users', x: -12, y: -12, width: 24, height: 24 }, g);
      return;
    }
    el('circle', { class: 'net-shape', r: 20 }, g);
    if (n.seenOnly) return;
    if (/^data:image\//.test(n.picture ?? '')) { el('image', { href: n.picture, x: -20, y: -20, width: 40, height: 40, preserveAspectRatio: 'xMidYMid slice', 'clip-path': 'url(#net-clip)' }, g); el('circle', { class: 'net-rim', r: 20 }, g); return; }
    const x = hash(n.id);
    let d = '';
    for (let i = 0; i < 4; i++) { const y = -14 + i * 9 + ((x >> (i * 3)) % 5), a = 4 + ((x >> (i * 2 + 5)) % 6); d += `M-24 ${y}c8 ${-a} 16 ${a} 24 0s16 ${-a} 24 0`; }
    el('path', { class: 'net-waves', d, 'clip-path': 'url(#net-clip)' }, g);
    el('text', { class: 'net-ini', y: 1, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, g).textContent = n.initials ?? '';
  }
  // a small copy for the key (and nowhere else): no name, no focus
  function mark(kind, seenOnly = false) {
    const s = el('svg', { class: 'net-mark', viewBox: '-22 -22 44 44', 'aria-hidden': 'true' });
    drawShape(el('g', { class: `k-${kind}${seenOnly ? ' is-seen' : ''}` }, s), { id: kind, kind, seenOnly, initials: '' });
    return s;
  }
  const radius = (n) => (n.kind === 'you' ? 27 : n.seenOnly ? 9 : (n.kind === 'group' ? 18 : 15) + Math.min(8, 2.2 * Math.log2(1 + n.total)));
  const lineWidth = (l) => { const n = l.in + l.out; return n ? Math.min(8, 1 + 1.5 * Math.sqrt(n)) : 1; };

  function PatinaNetwork(host, opts) {
    const nodes = new Map(), homes = new Map(), folded = new Set();    // homes: where each node was, also while it isn't drawn
    let order = [], links = [], W = 0, H = 0, view = { x: 0, y: 0, k: 1 }, auto = true;   // auto: nobody zoomed or panned yet
    let current = null, opened = null, hover = null, waiting = null, drag = null, pinch = null, raf = 0, glide = null, alive = true;
    const svg = el('svg', { class: 'net-svg', role: 'application', 'aria-label': opts.label, 'aria-describedby': opts.describedBy }, host);
    el('circle', { r: 20 }, el('clipPath', { id: 'net-clip' }, el('defs', {}, svg)));
    const world = el('g', {}, svg), gLinks = el('g', { 'aria-hidden': 'true' }, world), gNodes = el('g', {}, world);
    const pen = document.createElement('canvas').getContext('2d');
    let font = '';
    const widthOf = (s, bold) => { pen.font = `${bold ? '600 12px' : '500 11px'} ${font}`; return pen.measureText(s).width; };
    function cut(s, bold) {
      if (widthOf(s, bold) <= NAME_W) return s;
      const cs = Array.from(s.slice(0, 200)); let a = 0, b = cs.length;
      while (a < b) { const m = (a + b + 1) >> 1; if (widthOf(cs.slice(0, m).join('').trimEnd() + '…', bold) <= NAME_W) a = m; else b = m - 1; }
      return cs.slice(0, a).join('').trimEnd() + '…';
    }

    // ---- what shows: a folded group hides the members nothing else holds on the map
    const you = () => order[0];
    const holders = (n) => links.filter((l) => l.b === n).map((l) => l.a).sort((a, b) => a.at - b.at);   // You first
    function applyFolds() {
      for (const n of order) { n.hides = 0; }
      for (const n of order) {
        const by = n.kind === 'you' ? [] : n.holders;
        n.shown = !by.length || by.some((a) => !folded.has(a.id));
        if (!n.shown) for (const a of by) a.hides++;
      }
      for (const g of order) g.canFold = g.kind === 'group' ? (folded.has(g.id) ? g.hides : links.filter((l) => l.a === g && l.b.holders.every((a) => a === g || folded.has(a.id))).length) : 0;
    }

    // ---- layout: world units are pixels at zoom 1, You is at 0, 0
    // the room a node wants: its shape and the lines of text under it (guessed from their length, so a font that arrives
    // late can't change the picture); on crowded maps less, the text there waits for a zoom
    function room(n, tight) {
      const chars = Math.min(20, Math.max(0, ...[n.name, ...n.sub].map((s) => s.length))), big = W < 560 ? 1.3 : 1;   // (a phone's map is drawn smaller, its text isn't)
      const bare = n.kind === 'you' ? n.r + 8 : (n.r + 8) * Math.max(tight, 0.8);
      return { w: Math.max(bare, ((chars * 6.4) / 2 + 7) * tight * big), bare, named: n.kind === 'you' ? bare : bare + (1 + n.sub.length) * LINE_H * tight * big };
    }
    // the text stands on the far side of whoever the node hangs on, so its own line never runs through it
    // (when another line leaves on that side and none on the other: the other one)
    const above = (n) => {
      const a = n.holders[0]; if (!a) return false;
      const high = n.y < a.y - 1; if (n.ends.length < 2) return high;
      let up = 0, down = 0;
      for (const o of n.ends) { const dx = Math.abs(o.x - n.x), dy = o.y - n.y; if (dx < Math.abs(dy) * 1.2) { if (dy < 0) up++; else down++; } }
      return high ? up <= down : up < down;
    };
    const up = (n, b) => (above(n) ? b.named : b.bare), down = (n, b) => (above(n) ? b.bare : b.named);
    const spread = () => (order.length > 90 ? 0.6 : order.length > 45 ? 0.75 : 1);
    // An ordinary map is laid out a few ways, always the same ones, and the most readable is kept; a crowded one once.
    function layout() {
      const ways = order.length > 45 ? [[0, 1]] : order.length > 24 ? [[0, 1], [0, 3], [1.1, 1], [-1.1, 3]] : [0, 0.6, -0.6, 1.3, -1.3, Math.PI].flatMap((turn) => [[turn, 1], [turn, 3], [turn, 7]]);
      let best = null;
      for (const [turn, flat] of ways) {
        arrange(turn, flat);
        const score = ways.length > 1 ? readable() : 0;
        if (!best || score > best.score + 1e-6) best = { score, at: order.map((n) => [n.x, n.y]) };
      }
      order.forEach((n, i) => { [n.x, n.y] = best.at[i]; });
    }
    // how large it can be drawn on this map, less for every text that would then find no room or have a line through it
    // (with guessed text widths, for the same reason as in room)
    function readable() {
      const guess = order.map((n) => ({ n, w: (Math.min(20, Math.max(0, ...n.lines.map((s) => s.length))) * 6.1) / 2 + 2, h: n.lines.length * LINE_H, up: above(n) }));
      let k = 1.15;
      const at = (k) => guess.map((g) => { const r = g.n.r * Math.max(k, Math.pow(k, 0.85)), x = g.n.x * k, y = g.n.y * k; return { x, y, r, t: g.up ? y - r - 4 - g.h : y + r + 3, h: g.h, w: g.w, l: Math.min(x - g.w, x - r), e: Math.max(x + g.w, x + r) }; });
      for (let i = 0; i < 24; i++) { const b = at(k), wide = Math.max(...b.map((o) => o.e)) - Math.min(...b.map((o) => o.l)), high = Math.max(...b.map((o) => Math.max(o.y + o.r, o.t + o.h))) - Math.min(...b.map((o) => Math.min(o.y - o.r, o.t))); if (wide <= W - 28 && high <= H - 24) break; k *= 0.95; }
      const b = at(k), idx = new Map(order.map((n, i) => [n, i])); let bad = 0;
      for (let i = 0; i < b.length; i++) {
        const o = b[i]; if (!o.h) continue;
        for (let j = 0; j < b.length; j++) if (j !== i) {
          const q = b[j], over = (l, r, t, e) => o.x - o.w < r && l < o.x + o.w && o.t < e && t < o.t + o.h;
          if (over(q.x - q.r, q.x + q.r, q.y - q.r, q.y + q.r)) bad += 1.5; else if (q.h && over(q.x - q.w, q.x + q.w, q.t, q.t + q.h)) bad += 0.75;
        }
        for (const l of links) {
          const p = b[idx.get(l.a)], q = b[idx.get(l.b)]; let hit = false;
          for (let t = 0.05; t < 0.96 && !hit; t += 0.05) { const x = p.x + (q.x - p.x) * t, y = p.y + (q.y - p.y) * t; hit = Math.abs(x - o.x) < o.w - 3 && y > o.t + 2 && y < o.t + o.h - 2; }
          if (hit) bad++;
        }
      }
      return k - bad * 0.07;
    }
    function arrange(more, flat) {
      const tight = spread(), wide = W / H, ex = wide > 1.25 ? 1.45 : wide < 0.85 ? 0.78 : 1, ey = wide > 1.25 ? 0.8 : wide < 0.85 ? 1.5 : 1;
      const mid = you(), rest = order.slice(1), direct = new Set(links.filter((l) => l.a === mid).map((l) => l.b));
      const byId = (a, b) => hash(a.id) - hash(b.id) || (a.id < b.id ? -1 : 1);
      // round the middle: each group with the people it shares with You beside it, everybody else between the groups
      const groups = rest.filter((n) => n.kind === 'group').sort((a, b) => b.total - a.total || byId(a, b)), taken = new Set(groups);
      const arms = groups.map((g) => {
        const own = links.filter((l) => l.a === g && !taken.has(l.b)).map((l) => l.b).sort(byId); own.forEach((n) => taken.add(n));
        const near = own.filter((n) => direct.has(n)), only = own.filter((n) => !direct.has(n));
        return { g, only, near };
      });
      const singles = rest.filter((n) => !taken.has(n)).sort(byId), ring = [];
      for (let i = 0; i < Math.max(1, arms.length); i++) {
        const a = arms[i], half = a ? Math.ceil(a.near.length / 2) : 0;
        if (a) ring.push(...a.near.slice(0, half).map((n) => ({ n, w: 1 })), { n: a.g, w: 1.3 + a.only.length * 0.35, only: a.only }, ...a.near.slice(half).map((n) => ({ n, w: 1 })));
        ring.push(...singles.slice(Math.floor((i * singles.length) / Math.max(1, arms.length)), Math.floor(((i + 1) * singles.length) / Math.max(1, arms.length))).map((n) => ({ n, w: 1 })));
      }
      const sum = ring.reduce((s, x) => s + x.w, 0), rows = Math.max(1, Math.ceil(sum / 13)), R = 158 * Math.min(1, tight + 0.15);
      // the busiest group goes where the map is long: to the right on a wide one, to the top on a tall one
      const lead = ring.findIndex((x) => x.n.kind === 'group'), turn = (wide < 0.85 ? -Math.PI / 2 : -0.12) - (lead < 0 ? 0 : ((ring.slice(0, lead).reduce((s, x) => s + x.w, 0) + ring[lead].w / 2) / sum) * Math.PI * 2) + more;
      let at = 0;
      const put = (n, x, y) => { n.x = x; n.y = y; };
      put(mid, 0, 0);
      ring.forEach((x, i) => {
        const ang = ((at + x.w / 2) / sum) * Math.PI * 2 + turn, far = R + (i % rows) * 92 * tight; at += x.w;
        put(x.n, Math.cos(ang) * far * ex, Math.sin(ang) * far * ey);
        (x.only ?? []).forEach((m, j) => { const a2 = ang + ((j - (x.only.length - 1) / 2) * 2.4) / Math.max(3, x.only.length); put(m, x.n.x + Math.cos(a2) * 88 * ex, x.n.y + Math.sin(a2) * 88 * ey); });
      });
      const L = order, box = L.map((n) => room(n, tight)), N = L.length, idx = new Map(L.map((n, i) => [n, i]));
      const springs = links.map((l) => ({ a: idx.get(l.a), b: idx.get(l.b), mid: l.a === mid }));
      const X = L.map((n) => n.x), Y = L.map((n) => n.y);
      const U = new Float64Array(N), D = new Float64Array(N);
      const sides = () => { for (let i = 0; i < N; i++) { L[i].x = X[i]; L[i].y = Y[i]; } for (let i = 0; i < N; i++) { const a = above(L[i]); U[i] = a ? box[i].named : box[i].bare; D[i] = a ? box[i].bare : box[i].named; } };
      // a node (with its text) lies on somebody else's line: it steps aside, the line's end a little the other way
      const aside = (part) => {
        for (const l of springs) {
          const ax = X[l.a], ay = Y[l.a], dx = X[l.b] - ax, dy = Y[l.b] - ay, d = Math.hypot(dx, dy) || 1, ux = dx / d, uy = dy / d;
          for (let i = 0; i < N; i++) {
            if (i === l.a || i === l.b) continue;
            if (!i) {                                      // You never move: the line does, both its ends
              const s = -(ay * ux - ax * uy), t = -(ax * ux + ay * uy), c = L[0].r + 16; if (t < 0 || t > d || Math.abs(s) >= c) continue;
              const m = (s >= 0 ? c - s : -c - s) * part; X[l.a] += uy * m; Y[l.a] -= ux * m; X[l.b] += uy * m; Y[l.b] -= ux * m; continue;
            }
            const px = X[i] - ax, py = Y[i] + (D[i] - U[i]) / 2 - ay, t = px * ux + py * uy; if (t < 12 || t > d - 4) continue;
            const s = py * ux - px * uy, c = Math.abs(ux) * (U[i] + D[i]) / 2 + Math.abs(uy) * box[i].w; if (Math.abs(s) >= c) continue;
            const m = (s >= 0 ? c - s : -c - s) * part;
            X[i] -= uy * m; Y[i] += ux * m; X[l.b] += uy * m * 0.4; Y[l.b] -= ux * m * 0.4;
          }
        }
      };
      // a line that would leave a node through its own text swings to the side of it
      const swing = (part) => {
        for (const l of springs) for (const [e, o] of [[l.a, l.b], [l.b, l.a]]) {
          if (!e) continue;
          const dy = Y[o] - Y[e], high = U[e] > D[e]; if (high ? dy >= 0 : dy <= 0) continue;
          const dx = X[o] - X[e], need = Math.abs(dy) * Math.min(1.35, box[e].w / (box[e].bare + 4)); if (Math.abs(dx) >= need) continue;
          const m = Math.min(8, need - Math.abs(dx)) * part * (dx > 0 || (dx === 0 && o & 1) ? 1 : -1);
          if (o) X[o] += m; else X[e] -= m;
        }
      };
      const apart = (i, j, part) => {                       // two rooms overlap: push them apart the short way
        const a = box[i], b = box[j], ox = a.w + b.w - Math.abs(X[j] - X[i]); if (ox <= 0) return false;
        const dy = Y[j] - Y[i], oy = dy >= 0 ? D[i] + U[j] - dy : U[i] + D[j] + dy; if (oy <= 0) return false;
        const si = i === 0 ? 0 : j === 0 ? 1 : 0.5, sj = 1 - si;
        if (ox < oy) { const d = (X[j] - X[i] || (i - j)) > 0 ? ox : -ox; X[i] -= d * si * part; X[j] += d * sj * part; }
        else { const d = dy >= 0 ? oy : -oy; Y[i] -= d * si * part; Y[j] += d * sj * part; }
        return true;
      };
      for (let s = 0; s < STEPS; s++) {
        const cool = 1 - s / STEPS;
        sides();
        for (const l of springs) {
          const dx = X[l.b] - X[l.a], dy = Y[l.b] - Y[l.a], d = Math.hypot(dx, dy) || 1;
          const len = l.mid ? R / Math.hypot(dx / d / ex, dy / d / ey) : 88 * tight, f = ((d - len) / d) * (l.mid ? 0.03 : 0.05) * cool;
          if (l.a) { X[l.a] += dx * f * 0.5; Y[l.a] += dy * f * 0.5; }
          X[l.b] -= dx * f; Y[l.b] -= dy * f;
        }
        for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
          if (cool > 0.25) {
            const dx = X[j] - X[i], dy = Y[j] - Y[i], d2 = dx * dx + dy * dy + 1;
            if (d2 < 60000) { const f = Math.min(0.05, 260 / d2) * cool; if (i) { X[i] -= dx * f; Y[i] -= dy * f; } X[j] += dx * f; Y[j] += dy * f; }
          }
          apart(i, j, 0.6);
        }
        // a crowd is a disc by nature: pressed into the shape of the map
        const press = 1 - 0.012 * cool * (N > 90 ? 3 : N > 24 ? 1.3 * flat : 0.3 * flat), P = wide > 1.25 ? Y : wide < 0.85 ? X : null;
        if (P) for (let i = 1; i < N; i++) P[i] *= press;
        if (s > 30) swing(0.35);
        if (N < 46 ? s > 30 : s > 60 && s % 4 === 0) aside(N < 46 ? 0.22 : 0.12);
      }
      for (let s = 0; s < 120; s++) { let hit = false; sides(); for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) if (apart(i, j, 1)) hit = true; if (!hit) break; }
      L.forEach((n, i) => put(n, i ? Math.round(X[i] * 10) / 10 : 0, i ? Math.round(Y[i] * 10) / 10 : 0));
    }
    // a newcomer on a map that is already there: the nearest free place to whoever it belongs to, inside what is being
    // looked at when there is one, and not on somebody's line
    function settle(n, placed) {
      const tight = spread(), me = room(n, tight), by = (links.find((l) => l.b === n && placed.has(l.a)) ?? {}).a ?? you(), turn = ((hash(n.id) % 360) / 180) * Math.PI;
      const boxes = [...placed].map((o) => [o, room(o, tight)]);
      let best = null;
      for (let far = by.kind === 'you' ? 130 : 80; far < 2400; far += 34) {
        for (let i = 0; i < 28; i++) {
          const a = turn + (i / 28) * Math.PI * 2, x = by.x + Math.cos(a) * far, y = by.y + Math.sin(a) * far;
          if (boxes.some(([o, b]) => Math.abs(o.x - x) < b.w + me.w && (y >= o.y ? y - o.y < down(o, b) + (y < by.y - 1 ? me.named : me.bare) : o.y - y < up(o, b) + (y < by.y - 1 ? me.bare : me.named)))) continue;
          const sx = x * view.k + view.x, sy = y * view.k + view.y;
          let cost = far + (sx < 60 || sy < 30 || sx > W - 60 || sy > H - 60 ? 420 : 0);
          for (const [o] of boxes) if (o !== by) { const t = clamp(((o.x - by.x) * (x - by.x) + (o.y - by.y) * (y - by.y)) / (far * far), 0, 1); if (Math.hypot(by.x + (x - by.x) * t - o.x, by.y + (y - by.y) * t - o.y) < o.r + 8) cost += 90; }
          if (!best || cost < best.cost) best = { cost, x, y };
        }
        if (best && best.cost < far + 34) break;
      }
      n.x = Math.round((best?.x ?? by.x + 60) * 10) / 10; n.y = Math.round((best?.y ?? by.y + 60) * 10) / 10;
    }

    // ---- drawing
    const grow = () => (view.k < 1 ? Math.max(view.k, 0.4, Math.pow(view.k, 0.85)) : Math.min(1.5, Math.sqrt(view.k)));   // shapes grow slower than the map
    let boxes = [];
    // Names never overlap: the open and the pointed-at one first, then groups, then the busiest. One that finds no room
    // shows only its name, or nothing until the map is zoomed.
    function label() {
      const f = grow(), k = view.k, all = order.filter((n) => n.shown), taken = all.map((n) => ({ n, l: n.x * k - n.r * f, t: n.y * k - n.r * f, r: n.x * k + n.r * f, b: n.y * k + n.r * f }));
      const first = (n) => (n.id === hover ? 4 : n.id === opened ? 3 : n.kind === 'you' ? 2 : n.kind === 'group' ? 1 : 0);
      boxes = [];
      for (const n of [...all].sort((a, b) => first(b) - first(a) || b.total - a.total || a.at - b.at)) {
        const high = above(n), full = n.lines.length;
        let show = 0, top = 0;
        // everything, or the name alone, on its side; else the name on the other side
        const ways = full ? [[full, high], ...(first(n) >= 3 ? [[full, !high]] : []), [1, high], [1, !high]] : [];
        if (first(n) >= 3 && full) ways.push([full, high]);                      // the open and the pointed-at one show in any case
        for (const [i, [lines, over]] of ways.entries()) {
          const w = lines > 1 ? n.wide : n.wides[0], t = over ? n.y * k - n.r * f - 4 - lines * LINE_H : n.y * k + n.r * f + 3;
          const b = { n, l: n.x * k - w / 2 - 2, r: n.x * k + w / 2 + 2, t, b: t + lines * LINE_H + 1 };
          if (i > 3 || !taken.some((o) => o.n !== n && o.l < b.r && b.l < o.r && o.t < b.b && b.t < o.b)) { show = lines; top = t - n.y * k; taken.push(b); boxes.push(b); break; }
        }
        n.texts.forEach((t, i) => { if (i < show) set(t, 'y', (top + 10 + i * LINE_H).toFixed(1)); set(t, 'visibility', i < show ? 'inherit' : 'hidden'); });
      }
    }
    function draw() {
      if (!W) return;
      const f = grow(), k = view.k;
      set(world, 'transform', `translate(${view.x.toFixed(1)} ${view.y.toFixed(1)})`);
      for (const n of order) {
        set(n.g, 'display', n.shown ? 'inline' : 'none');
        if (!n.shown) continue;
        const r = n.r * f;
        set(n.g, 'transform', `translate(${(n.x * k).toFixed(1)} ${(n.y * k).toFixed(1)})`);
        set(n.body, 'transform', `scale(${(r / 20).toFixed(3)})`);
        set(n.ring, 'r', (r + 6).toFixed(1));
        set(n.hit, 'r', Math.max(r + 3, COARSE.matches ? 22 : 12).toFixed(1));
        set(n.g, 'class', `net-node k-${n.kind} tone-${hash(n.id) % TONES}${n.seenOnly ? ' is-seen' : ''}${n.picture ? ' has-pic' : ''}${n.id === opened ? ' is-open' : ''}${n.fresh ? ' is-new' : ''}`);
        set(n.g, 'aria-label', n.aria + (folded.has(n.id) && n.hides ? `, ${n.hides} member${n.hides === 1 ? '' : 's'} folded` : ''));
        set(n.g, 'tabindex', n.id === current ? 0 : -1);
        set(n.g, 'aria-expanded', n.id === opened);
      }
      for (const l of links) {
        const on = l.a.shown && l.b.shown;
        set(l.g, 'display', on ? 'inline' : 'none');
        if (!on) continue;
        const ax = l.a.x * k, ay = l.a.y * k, dx = l.b.x * k - ax, dy = l.b.y * k - ay, d = Math.hypot(dx, dy) || 1, ux = dx / d, uy = dy / d;
        const w = l.width * Math.min(1, f), head = (n) => (n ? 5 + w * 1.15 : 0), a0 = l.a.r * f + 3, b0 = d - l.b.r * f - 3, room = b0 - a0;
        const hi = room > 14 ? Math.min(head(l.in), room * 0.4) : 0, ho = room > 14 ? Math.min(head(l.out), room * 0.4) : 0;
        const p = (t, s = 0) => `${(ax + ux * t - uy * s).toFixed(1)} ${(ay + uy * t + ux * s).toFixed(1)}`;
        set(l.line, 'd', room > 0 ? `M${p(a0 + hi * 0.8)}L${p(b0 - ho * 0.8)}` : '');
        set(l.line, 'stroke-width', w.toFixed(2));
        const tri = (tip, base, half) => `M${p(tip)}L${p(base, half)}L${p(base, -half)}Z`;
        set(l.heads, 'd', (hi ? tri(a0, a0 + hi, hi * 0.62) : '') + (ho ? tri(b0, b0 - ho, ho * 0.62) : ''));
        set(l.g, 'class', `net-link${l.in + l.out ? '' : ' is-quiet'}${[opened, hover].some((x) => x != null && (l.a.id === x || l.b.id === x)) ? ' is-hot' : ''}`);
      }
      label(); placeCard();
    }
    // the card stands beside its node; on a narrow map it takes the end of the map the node isn't in
    function placeCard() {
      const n = nodes.get(opened), c = opts.card;
      if (!n || c.hidden) return;
      const x = n.x * view.k + view.x, y = n.y * view.k + view.y, r = Math.max(n.r * grow(), n.wide / 2) + 12, cw = c.offsetWidth, ch = c.offsetHeight;
      const slim = W < 560;
      // the side with room, and of two such sides the one where it hides fewer others
      const hides = (l) => order.filter((m) => m !== n && m.shown && m.x * view.k + view.x > l - 20 && m.x * view.k + view.x < l + cw + 20 && Math.abs(m.y * view.k + view.y - y) < ch).length;
      const fits = [x + r + cw <= W - 8, x - r - cw >= 8], right = fits[0] === fits[1] ? (fits[0] ? hides(x + r) <= hides(x - r - cw) : x < W / 2) : fits[0];
      const left = slim ? (W - cw) / 2 : clamp(right ? x + r : x - r - cw, 8, Math.max(8, W - cw - 8));
      const top = slim ? (y < H / 2 ? H - ch - 8 : 8) : clamp(y - 40, 8, Math.max(8, H - ch - 8));
      for (const [p, v] of [['left', left], ['top', top]]) { const s = `${Math.round(v)}px`; if (c.style[p] !== s) c.style[p] = s; }
    }

    // ---- view
    function to(v, soon = false) {                         // soon: at once (wheel, fingers, dragging, reduced motion)
      cancelAnimationFrame(raf); raf = 0; glide = null;
      if (soon || REDUCE.matches || !W) { view = v; draw(); return; }
      const from = { ...view }, t0 = performance.now(); glide = v;
      const step = (t) => {
        const p = clamp((t - t0) / 180, 0, 1), e = 1 - (1 - p) ** 3;
        view = p === 1 ? v : { x: from.x + (v.x - from.x) * e, y: from.y + (v.y - from.y) * e, k: from.k + (v.k - from.k) * e };
        raf = p === 1 ? 0 : requestAnimationFrame(step);
        if (p === 1) glide = null;
        draw();
      };
      raf = requestAnimationFrame(step);
    }
    function zoomAt(k, x, y, soon) {
      const v = glide ?? view; k = clamp(k, MIN_K, MAX_K); auto = false;
      to({ k, x: x - ((x - v.x) * k) / v.k, y: y - ((y - v.y) * k) / v.k }, soon);
    }
    function fitView() {                                   // everything with its text, never larger than life
      const L = order.filter((n) => n.shown), span = (k) => {
        const f = k < 1 ? Math.max(k, 0.4, Math.pow(k, 0.85)) : 1, half = (n) => Math.max(n.r * f, (n.lines.length ? n.wide : 0) / 2) + 4;
        return [Math.min(...L.map((n) => n.x * k - half(n))), Math.min(...L.map((n) => n.y * k - n.r * f - 6 - (above(n) ? n.lines.length * LINE_H : 0))), Math.max(...L.map((n) => n.x * k + half(n))), Math.max(...L.map((n) => n.y * k + n.r * f + 6 + (above(n) ? 0 : n.lines.length * LINE_H)))];
      };
      let a = MIN_K, b = 1.15;
      for (let i = 0; i < 24; i++) { const m = (a + b) / 2, s = span(m); if (s[2] - s[0] <= W - 24 && s[3] - s[1] <= H - 20) a = m; else b = m; }
      const s = span(a);
      return { k: a, x: (W - s[0] - s[2]) / 2, y: (H - s[1] - s[3]) / 2 };
    }
    function fit(soon) { to(fitView(), soon); auto = true; }
    const outside = (n) => { const x = n.x * view.k + view.x, y = n.y * view.k + view.y; return x < 30 || y < 20 || x > W - 30 || y > H - 50; };
    function reveal(n) {                                   // a node reached by keyboard comes into view
      const x = n.x * view.k + view.x, y = n.y * view.k + view.y, dx = x < 50 ? 70 - x : x > W - 50 ? W - 70 - x : 0, dy = y < 34 ? 50 - y : y > H - 60 ? H - 80 - y : 0;
      if (dx || dy) { auto = false; to({ k: view.k, x: view.x + dx, y: view.y + dy }, true); }
    }

    // ---- data
    function build(n) {
      n.g = el('g', { role: 'button', 'aria-controls': opts.card.id }, gNodes);
      n.hit = el('circle', { class: 'net-hit' }, n.g);
      n.ring = el('circle', { class: 'net-focus' }, n.g);
      n.body = el('g', { class: 'net-body' }, n.g);
      n.texts = [];
      n.g.addEventListener('focus', () => { if (current !== n.id) { current = n.id; draw(); } });
      n.g.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse' && !drag) { hover = n.id; draw(); } });
      n.g.addEventListener('click', (e) => { if (!e.detail) open(n.id, { inside: true }); });   // pressed by a screen reader or voice control
      n.g.addEventListener('pointerleave', () => { if (hover === n.id) { hover = null; draw(); } });
    }
    function dress(n) {                                    // its shape (when that changed) and its lines of text
      const look = JSON.stringify([n.kind, n.seenOnly, n.picture, n.initials]);
      if (n.look !== look) { n.look = look; n.body.replaceChildren(); drawShape(n.body, n); }
      n.lines = n.initials === n.name ? [] : [n.name, ...n.sub];      // (“You” stands in the disc itself)
      const cls = (i) => (i === 0 ? 'net-name' : i === n.lines.length - 1 && !n.seenOnly ? 'net-sub' : 'net-app');
      n.wides = [0];
      while (n.texts.length > n.lines.length) n.texts.pop().remove();
      n.lines.forEach((s, i) => { const t = n.texts[i] ??= el('text', { 'text-anchor': 'middle' }, n.g), v = cut(s, i === 0); set(t, 'class', cls(i)); text(t, v); n.wides[i] = widthOf(v, i === 0); });
      n.wide = Math.max(...n.wides);
    }
    function update(spec) {
      if (!measure()) { waiting = spec; return; }          // hidden for now: drawn once there is something to draw on
      waiting = null;
      font = getComputedStyle(host).fontFamily;
      const held = svg.contains(document.activeElement), known = homes.size > 0, was = new Set(nodes.keys()), placed = new Set(), fresh = [];
      order = spec.nodes.map((s, at) => {
        let n = nodes.get(s.id);
        if (!n) { n = { id: s.id }; nodes.set(s.id, n); build(n); }
        was.delete(s.id);
        Object.assign(n, { picture: null, seenOnly: false, initials: '' }, s, { at, fresh: false });    // (what it no longer has must not linger)
        n.r = radius(n);
        dress(n);
        // somebody first only seen in a group chat, now a person of their own: the same place on the map
        const home = homes.get(n.id) ?? homes.get(s.was);
        if (s.was != null && s.was !== s.id) { homes.delete(s.was); if (opened === s.was) opened = s.id; if (current === s.was) current = s.id; }
        if (home) { n.x = home.x; n.y = home.y; placed.add(n); } else fresh.push(n);
        return n;
      });
      for (const id of was) { nodes.get(id).g.remove(); nodes.delete(id); }
      const old = new Map(links.map((l) => [l.key, l]));
      links = spec.links.filter((l) => nodes.has(l.a) && nodes.has(l.b)).map((s) => {
        const key = JSON.stringify([s.a, s.b]); let l = old.get(key); old.delete(key);
        if (!l) { l = { key, g: el('g', {}, gLinks) }; l.line = el('path', { class: 'net-line' }, l.g); l.heads = el('path', { class: 'net-heads' }, l.g); }
        return Object.assign(l, { a: nodes.get(s.a), b: nodes.get(s.b), in: s.in, out: s.out, width: lineWidth(s) });
      });
      for (const l of old.values()) l.g.remove();
      for (const n of order) { n.holders = holders(n); n.ends = links.filter((l) => l.a === n || l.b === n).map((l) => (l.a === n ? l.b : l.a)); }
      if (!known) layout(); else for (const n of fresh.sort((a, b) => (b.kind === 'group') - (a.kind === 'group') || a.at - b.at)) { settle(n, placed); placed.add(n); n.fresh = true; }
      for (const n of order) homes.set(n.id, { x: n.x, y: n.y });
      applyFolds();
      if (!nodes.get(current)?.shown) current = you().id;
      if (hover != null && !nodes.has(hover)) hover = null;
      const lost = opened != null && !nodes.get(opened)?.shown, inCard = opts.card.contains(document.activeElement);
      if (lost) { opened = null; opts.card.hidden = true; }
      if (!known) fit(true); else draw();
      // nobody chose this view, and a newcomer lies outside it: the whole map again (the places on it stay)
      if (known && auto && opened == null && order.some((n) => n.fresh && outside(n))) fit();
      if (opened != null) { opts.fill(nodes.get(opened)); placeCard(); }
      if ((held && !svg.contains(document.activeElement)) || (lost && inCard)) nodes.get(current).g.focus({ preventScroll: true });
    }
    function measure() {
      const b = svg.getBoundingClientRect(), w = Math.round(b.width), h = Math.round(b.height);
      if (!w || !h) return false;                          // not on the page, or in a view that isn't showing
      if (w !== W || h !== H) { const dx = (w - W) / 2, dy = (h - H) / 2, first = !W; W = w; H = h; if (!first && order.length) { if (auto) fit(true); else to({ k: view.k, x: view.x + dx, y: view.y + dy }, true); } }
      return true;
    }
    const seen = new ResizeObserver(() => { if (measure() && waiting) update(waiting); });
    seen.observe(svg);
    // text was measured with whatever font was there: once more when the page's own has come
    document.fonts?.ready.then(() => { if (alive && order.length && W) { order.forEach(dress); if (auto) fit(true); else draw(); } });

    // ---- details, fold, focus
    function focusOn(id) { const n = nodes.get(id); if (!n?.shown) return; current = id; draw(); reveal(n); n.g.focus({ preventScroll: true }); }
    function open(id, { inside = false } = {}) {
      const n = nodes.get(id); if (!n?.shown) return;
      opened = current = id; opts.fill(n); opts.card.hidden = false; draw();
      if (inside) opts.card.querySelector('.btn:not([hidden]), button')?.focus({ preventScroll: true });
    }
    function close({ back = false } = {}) {
      if (opened == null) return;
      const id = opened, had = opts.card.contains(document.activeElement);
      opened = null; opts.card.hidden = true; draw();
      if (back || had) focusOn(id);
    }
    function fold(id) {
      const g = nodes.get(id); if (g?.kind !== 'group' || !(g.canFold || folded.has(id))) return;
      const n = g.canFold;
      if (folded.has(id)) folded.delete(id); else folded.add(id);
      applyFolds();
      if (!nodes.get(current)?.shown) current = id;
      if (opened != null && !nodes.get(opened)?.shown) close();
      draw();
      if (opened != null) { opts.fill(nodes.get(opened)); placeCard(); }
      opts.say(`${n} member${n === 1 ? '' : 's'} of ${g.name} ${folded.has(id) ? 'folded away' : 'shown'}`);
    }
    // the next node that way: the nearest one within 45° of the arrow, else the nearest on that side
    const DIRS = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] };
    function neighbour(id, key) {
      const n = nodes.get(id), [ux, uy] = DIRS[key]; let best = null;
      for (const m of order) {
        if (m === n || !m.shown) continue;
        const dx = m.x - n.x, dy = m.y - n.y, along = dx * ux + dy * uy, across = Math.abs(dx * uy - dy * ux); if (along <= 0) continue;
        const cost = along + across + (across > along ? 1e5 : 0);
        if (!best || cost < best.cost) best = { cost, id: m.id };
      }
      return best?.id ?? null;
    }
    function move(n, x, y) { n.x = Math.round(x * 10) / 10; n.y = Math.round(y * 10) / 10; homes.set(n.id, { x: n.x, y: n.y }); draw(); }

    svg.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const n = nodes.get(current), L = order.filter((x) => x.shown); if (!n) return;
      const d = DIRS[e.key];
      if (d && e.shiftKey) { move(n, n.x + (d[0] * 20) / view.k, n.y + (d[1] * 20) / view.k); reveal(n); }
      else if (d) { const id = neighbour(current, e.key); if (id != null) step(id); }
      else if (e.key === 'Home') step(L[0].id);
      else if (e.key === 'End') step(L[L.length - 1].id);
      else if (e.key === 'PageDown' || e.key === 'PageUp') step(L[(L.indexOf(n) + (e.key === 'PageDown' ? 1 : -1) + L.length) % L.length].id);
      else if (e.key === 'Enter' || e.key === ' ') open(current, { inside: true });
      else if (e.key === 'Escape' && opened != null) close({ back: true });
      else if (e.key === '+' || e.key === '=') zoom(1.3);
      else if (e.key === '-' || e.key === '_') zoom(1 / 1.3);
      else if (e.key === '0') fit();
      else return;
      e.preventDefault(); e.stopPropagation();
    });
    function step(id) { if (opened != null && opened !== id) close(); focusOn(id); }
    opts.card.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close({ back: true }); } });

    // ---- pointer. One finger scrolls the page (touch-action: pan-y); on the node whose details are open it drags that
    // node. Two fingers zoom and pan.
    const fingers = new Map();
    const nodeAt = (t) => { const g = t.closest?.('.net-node'); return g ? order.find((n) => n.g === g) : null; };
    const local = (e) => { const r = svg.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const two = () => { const [a, b] = [...fingers.values()]; return { d: Math.max(1, Math.hypot(a[0] - b[0], a[1] - b[1])), x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 }; };
    svg.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      const [x, y] = local(e);
      if (e.pointerType === 'touch') { fingers.set(e.pointerId, [x, y]); if (fingers.size === 2) { const t = two(); pinch = { d: t.d, x: t.x, y: t.y, v: { ...(glide ?? view) } }; drag = null; return; } if (fingers.size > 2) return; }
      const n = nodeAt(e.target);
      drag = { n, id: e.pointerId, x, y, nx: n?.x, ny: n?.y, v: { ...(glide ?? view) }, moved: false, free: e.pointerType !== 'touch' || n?.id === opened };
      if (e.pointerType !== 'touch') e.preventDefault();   // no text selection, no focus on the way down
    });
    svg.addEventListener('pointermove', (e) => {
      const [x, y] = local(e);
      if (fingers.has(e.pointerId)) fingers.set(e.pointerId, [x, y]);
      if (pinch && fingers.size === 2) {
        const t = two(), k = clamp((pinch.v.k * t.d) / pinch.d, MIN_K, MAX_K); auto = false;
        to({ k, x: t.x - ((pinch.x - pinch.v.x) * k) / pinch.v.k, y: t.y - ((pinch.y - pinch.v.y) * k) / pinch.v.k }, true); return;
      }
      if (!drag || drag.id !== e.pointerId) return;
      if (!drag.moved) { if (Math.hypot(x - drag.x, y - drag.y) < 4) return; drag.moved = true; svg.setPointerCapture(e.pointerId); svg.classList.add('is-dragging'); }
      if (drag.n && drag.free) move(drag.n, drag.nx + (x - drag.x) / view.k, drag.ny + (y - drag.y) / view.k);
      else { auto = false; to({ k: drag.v.k, x: drag.v.x + x - drag.x, y: drag.v.y + (e.pointerType === 'touch' ? 0 : y - drag.y) }, true); }
    });
    const lift = (e) => {
      fingers.delete(e.pointerId); svg.classList.remove('is-dragging');
      if (pinch) { if (!fingers.size) pinch = null; drag = null; return; }
      const was = drag; drag = null;
      if (!was || was.id !== e.pointerId || was.moved || e.type === 'pointercancel') return;
      if (!was.n) { close(); return; }
      open(was.n.id); was.n.g.focus({ preventScroll: true });
    };
    svg.addEventListener('pointerup', lift); svg.addEventListener('pointercancel', lift);
    svg.addEventListener('dblclick', (e) => { const n = nodeAt(e.target); if (n) { e.preventDefault(); fold(n.id); } });
    // two fingers, or one on the open node, are ours: the page must not scroll under them
    for (const t of ['touchstart', 'touchmove']) svg.addEventListener(t, (e) => { if (e.cancelable && (e.touches.length > 1 || (t === 'touchmove' && drag?.n && drag.free))) e.preventDefault(); }, { passive: false });
    svg.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;                // the plain wheel scrolls the page
      e.preventDefault();
      const dy = clamp(e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? H : 1), -120, 120), [x, y] = local(e);
      zoomAt((glide ?? view).k * Math.exp(-dy * (Math.abs(dy) < 50 ? 0.01 : 0.0022)), x, y, true);   // (a trackpad pinch comes in small steps)
    }, { passive: false });

    function zoom(by) { zoomAt((glide ?? view).k * by, W / 2, H / 2); }
    // nothing may run on while the map isn't looked at: a zoom on its way arrives at once
    function rest() { if (glide) to(glide, true); drag = pinch = null; fingers.clear(); }
    return {
      refit: () => { if (auto && order.length) fit(true); },   // other nodes show now: the whole map again, unless somebody chose the view
      update, open, close, fold, zoom, fit, rest, neighbour,
      destroy() { alive = false; cancelAnimationFrame(raf); raf = 0; glide = null; seen.disconnect(); svg.remove(); opts.card.hidden = true; nodes.clear(); homes.clear(); order = []; links = []; },
      busy: () => raf !== 0, view: () => ({ ...view }), current: () => current, card: () => opened,
      nodes: () => order.map((n) => ({ id: n.id, name: n.name, kind: n.kind, in: n.in, out: n.out, apps: n.apps, seenOnly: !!n.seenOnly, x: n.x, y: n.y, sx: n.x * view.k + view.x, sy: n.y * view.k + view.y, shown: n.shown, folded: folded.has(n.id) })),
      links: () => links.map((l) => ({ a: l.a.id, b: l.b.id, in: l.in, out: l.out, width: l.width })),
      labels: () => boxes.map((b) => [b.l + view.x, b.t + view.y, b.r + view.x, b.b + view.y]),
      foldable: (id) => ({ n: nodes.get(id)?.canFold ?? 0, folded: folded.has(id) }),
    };
  }
  PatinaNetwork.mark = mark;
  window.PatinaNetwork = PatinaNetwork;
})();
