// Engagement as a network (viewer/network.js + the glue in viewer/app.js), clicked through in a real browser against the
// real web container. One session: You in the middle, people, AI assistants and group chats around.
//   A. switch     List | Network at the top of Engagement, remembered, keyboard
//   B. truth      nodes, kinds, counts and lines equal what the list and the data say; the table equals the map; filter
//   C. details    the card, "Show in list" with focus, Escape gives focus back
//   D. pointer    drag stays, zoom buttons, Ctrl + wheel, plain wheel scrolls the page, fold / unfold, touch
//   E. keyboard   one Tab stop, arrows, every node reachable, Enter, Escape, + − 0, Shift + arrows
//   F. hostile    names from other people's screens stay text
//   G. steady     the same picture twice; no animation frames when idle; reduced motion
//   H. live       new people and counts appear without moving anything; an unchanged poll leaves the DOM alone
//   I. states     empty, not built, building, error, shared read-only; deleted session and new recording clear it
//   J. craft      contrast in all ten themes, 390 px, focus ring, no page errors
//   K. size       200 people + 40 groups of 20: bounded, and the longest main-thread task
//   node test/ui/network.mjs [folder for screenshots]     (needs Chromium: npx playwright-core install chromium-headless-shell)
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessShell } from '../lib/browser.mjs';
import { installContrast } from '../lib/contrast.mjs';
import { startWebServer } from '../lib/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHOTS = path.resolve(process.argv[2] ?? path.join(ROOT, 'test', '.out', 'network'));
fs.mkdirSync(SHOTS, { recursive: true });
const FX = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'network-session.json'), 'utf8'));
const THEMES = ['dark', 'light', 'black', 'black-light', 'burgundy', 'burgundy-light', 'ink', 'ink-light', 'neon', 'neon-light'];
const LONGEST_MS = 400;                      // the 240-node case: see K for what was measured (a slow CI machine gets room)

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m}${JSON.stringify(a) === JSON.stringify(b) ? '' : `\n      got  ${JSON.stringify(a)}\n      want ${JSON.stringify(b)}`}`);
const cleanups = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (x) => JSON.parse(JSON.stringify(x));

const { url: BASE } = await startWebServer({ name: 'network', env: { AI_VISION: '0' }, cleanups });
const post = (u, body) => fetch(`${BASE}${u}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify(body) });
const imported = async (s) => { const r = await post('api/sessions/import', s), j = await r.json(); if (!r.ok) throw new Error(`import: ${JSON.stringify(j)}`); return j.id; };

const browser = await chromium.launch({ executablePath: headlessShell() });
cleanups.push(() => browser.close());
const errors = [];
async function open({ width = 1360, height = 900, mode = null, scheme = 'dark', ...more } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, locale: 'en-AU', timezoneId: 'Australia/Sydney', ...more });
  const pg = await ctx.newPage();
  pg.on('pageerror', (e) => errors.push(e.message));
  pg.on('console', (m) => { if (m.type() === 'error' && !/status of (404|500)/.test(m.text())) errors.push(m.text()); });
  pg.on('dialog', (d) => d.accept());
  await pg.addInitScript((mode) => {
    if (mode) localStorage.setItem('sp.engView', mode);
    navigator.mediaDevices.getDisplayMedia = async () => {
      const c = Object.assign(document.createElement('canvas'), { width: 800, height: 450 }), x = c.getContext('2d');
      x.fillStyle = '#fff'; x.fillRect(0, 0, 800, 450);
      return c.captureStream(5);
    };
    // how many animation frames run, and the long tasks
    window.__raf = 0; const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (f) => raf((t) => { window.__raf++; f(t); });
    window.__long = []; try { new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__long.push(Math.round(e.duration)))).observe({ type: 'longtask', buffered: true }); } catch { /* not in this browser */ }
  }, mode);
  await pg.goto(BASE);
  await pg.waitForFunction(() => typeof S !== 'undefined' && S.status?.features && !S.loading, null, { timeout: 20000 });
  return pg;
}
const show = async (pg, id) => {
  await pg.evaluate((x) => { setView('engagement'); openSession(x); setView('engagement'); }, id);
  await pg.waitForFunction((x) => S.openSession === x && !S.loading && EG.id === x && EG.data && $('#engBody').getAttribute('aria-busy') === 'false', id, { timeout: 20000 });
  await pg.evaluate(() => document.fonts.ready);
};
const mapped = (pg) => pg.waitForFunction(() => document.querySelector('#engBody .net-svg') && NET.map?.nodes().length > 1, null, { timeout: 15000 });
const look = (pg) => pg.evaluate(() => ({ nodes: NET.map.nodes(), links: NET.map.links(), view: NET.map.view(), current: NET.map.current(), card: NET.map.card() }));
const at = (v) => Object.fromEntries(v.nodes.map((n) => [n.id, [n.x, n.y]]));
const byName = (v, name) => v.nodes.find((n) => n.name === name);
// where a node is on the page (its centre), scrolled into view first
const spot = async (pg, name) => {
  await pg.evaluate(() => document.querySelector('.net-svg').scrollIntoView({ block: 'center' }));
  return pg.evaluate((name) => { const n = NET.map.nodes().find((x) => x.name === name), r = document.querySelector('.net-svg').getBoundingClientRect(); return { x: r.left + n.sx, y: r.top + n.sy, w: r.width, h: r.height, l: r.left, t: r.top }; }, name);
};
// which names a line runs through (as drawn), and how many shapes lie on another
const crossed = (pg) => pg.evaluate(() => {
  const N = new Map(NET.map.nodes().map((n) => [n.id, n])), L = NET.map.labels(), out = [];
  for (const l of NET.map.links()) { const a = N.get(l.a), b = N.get(l.b);
    for (const r of L) for (let t = 0.04; t < 0.97; t += 0.01) { const x = a.sx + (b.sx - a.sx) * t, y = a.sy + (b.sy - a.sy) * t; if (x > r[0] + 6 && x < r[2] - 6 && y > r[1] + 4 && y < r[3] - 4) { out.push(`${a.name} – ${b.name}`); break; } } }
  return out;
});
const piled = (pg) => pg.evaluate(() => { const c = [...document.querySelectorAll('.net-node')].filter((n) => n.getAttribute('display') !== 'none').map((n) => { const r = n.querySelector('.net-shape').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2, r.width / 2]; }); let n = 0; c.forEach((a, i) => c.slice(i + 1).forEach((b) => { if (Math.hypot(a[0] - b[0], a[1] - b[1]) < a[2] + b[2] - 3) n++; })); return n; });
const shot = async (pg, name) => { await pg.evaluate(() => document.querySelector('.net').scrollIntoView({ block: 'end' })); await pg.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
const focused = (pg) => pg.evaluate(() => { const a = document.activeElement; return { label: a.getAttribute('aria-label'), node: a.classList.contains('net-node'), act: a.dataset?.act ?? null, cls: a.getAttribute('class') }; });
const card = (pg) => pg.evaluate(() => { const c = document.querySelector('.net-card'); if (!c || c.hidden) return null;
  return { name: c.querySelector('.net-card-name').textContent, kind: c.querySelector('.net-card-kind').textContent, facts: Object.fromEntries([...c.querySelectorAll('dl > div:not([hidden])')].map((d) => [d.querySelector('dt').textContent, d.querySelector('dd').textContent])),
    acts: [...c.querySelectorAll('button:not([hidden])')].map((b) => b.textContent || b.getAttribute('aria-label')) }; });
// the answer of GET /api/engagement, changed on its way (what a live recording does to it)
async function rewrite(pg, fn) {
  await pg.unroute('**/api/engagement**').catch(() => {});
  if (fn) await pg.route('**/api/engagement**', async (route) => { const r = await route.fetch(), d = await r.json(); await route.fulfill({ response: r, json: fn(d) ?? d }); });
}
const reload = (pg) => pg.evaluate(() => loadEngagement());

try {
  const id = await imported(FX);
  const p = await open();
  await show(p, id);

  // ======================================================================= A. the switch
  {
    const s0 = await p.evaluate(() => ({ hidden: $('#engMode').hidden, on: [...document.querySelectorAll('#engMode [data-mode]')].map((b) => [b.textContent.trim(), b.getAttribute('aria-pressed')]), net: !!document.querySelector('.net'), label: $('#engMode').getAttribute('aria-label') }));
    eq(s0.on, [['List', 'true'], ['Network', 'false']], 'A. List | Network at the top of Engagement; List is the default');
    ok(!s0.hidden && !s0.net && s0.label, 'A. the switch shows and is labelled, no map is made for the list');
    await p.click('#engMode [data-mode="network"]'); await mapped(p);
    ok(await p.evaluate(() => localStorage.getItem('sp.engView') === 'network' && !document.querySelector('#engBody .person') && $('#engMode [data-mode="network"]').getAttribute('aria-pressed') === 'true'), 'A. Network replaces the list and is remembered');
    await p.reload();
    await p.waitForFunction(() => typeof S !== 'undefined' && S.status?.features && !S.loading);
    await show(p, id); await mapped(p);
    ok(true, 'A. after a reload Engagement opens as the network');
    await p.focus('#engMode [data-mode="network"]');
    await p.keyboard.press('ArrowLeft');
    ok(await p.evaluate(() => document.activeElement.dataset.mode === 'list' && !!document.querySelector('#engBody .person') && !document.querySelector('.net')), 'A. arrow keys move along the switch and choose');
  }

  // ======================================================================= B. the map says what the list says
  {
    const list = await p.evaluate(() => [...document.querySelectorAll('#engBody .person')].filter((c) => c.querySelector('.person-head')).map((c) => {
      const sub = c.querySelector('.person-sub').textContent, n = +sub.match(/(\d+) engagements?/)[1], io = sub.match(/(\d+) in · (\d+) out/);
      return [c.querySelector('.person-name').textContent, c.classList.contains('is-group') ? 'group' : c.querySelector('.badge-agent') ? 'agent' : 'person', io ? +io[1] : 0, io ? +io[2] : n];
    }).sort());
    await p.click('#engMode [data-mode="network"]'); await mapped(p);
    const v = await look(p);
    eq(v.nodes.filter((n) => n.kind !== 'you' && !n.seenOnly).map((n) => [n.name, n.kind, n.in, n.out]).sort(), list, 'B. every card of the list is one node: same names, kinds and in / out counts');
    eq(v.nodes.filter((n) => n.seenOnly).map((n) => [n.name, n.in + n.out]).sort(), [['Noor Haddad', 0], ['Sol Ferreira', 0]], 'B. members only seen in a group chat are nodes too, without counts');
    ok(v.nodes.filter((n) => n.kind === 'you').length === 1 && byName(v, 'You'), 'B. one You');
    const name = Object.fromEntries(v.nodes.map((n) => [n.id, n.name]));
    eq(v.links.map((l) => [name[l.a], name[l.b], l.in, l.out]).sort(), [
      ['Payments Ops', 'Ines Okafor', 1, 0], ['Payments Ops', 'Mara Quill', 1, 0], ['Payments Ops', 'Noor Haddad', 0, 0], ['Payments Ops', 'Theo Brandt', 2, 0],
      ['Release Crew', 'Lena Duarte', 1, 0], ['Release Crew', 'Mara Quill', 1, 0], ['Release Crew', 'Ravi Menon', 0, 0], ['Release Crew', 'Sol Ferreira', 0, 0],
      ['You', 'ChatGPT', 1, 1], ['You', 'Gemini', 2, 2], ['You', 'Lena Duarte', 0, 1], ['You', 'Mara Quill', 1, 2], ['You', 'Otto Lind', 0, 2], ['You', 'Payments Ops', 4, 2], ['You', 'Ravi Menon', 4, 3], ['You', 'Release Crew', 2, 1], ['You', 'Yuki Arden', 1, 0],
    ].sort(), 'B. lines: You to each person, assistant and group; groups to their members; a direct contact in a group has both');
    eq(byName(v, 'Mara Quill').apps, ['Slack', 'Microsoft Teams'], 'B. one person in two apps is one node that names both');
    const w = (n) => v.links.find((l) => name[l.a] === 'You' && name[l.b] === n).width;
    ok(w('Ravi Menon') > w('Gemini') && w('Gemini') > w('ChatGPT') && w('ChatGPT') > w('Yuki Arden') && Math.max(...v.links.map((l) => l.width)) <= 8, `B. lines get thicker with more engagements, up to 8 px (${w('Yuki Arden')} … ${w('Ravi Menon')})`);
    const drawn = await p.evaluate(() => ({
      shapes: Object.fromEntries(['person', 'agent', 'group'].map((k) => [k, [...new Set([...document.querySelectorAll(`.net-node.k-${k}:not(.is-seen) .net-shape`)].map((s) => s.tagName + (s.getAttribute('d') ?? '')))]])),
      labels: [...document.querySelectorAll('.net-node')].map((n) => n.getAttribute('aria-label')), counts: [...document.querySelectorAll('.net-node .net-sub')].map((t) => t.textContent),
      heads: [...document.querySelectorAll('.net-heads')].map((x) => (x.getAttribute('d').match(/M/g) ?? []).length), images: [...document.querySelectorAll('.net image')].map((i) => i.getAttribute('href').slice(0, 23)), key: document.querySelector('.net-key').textContent, note: document.querySelector('.net-note').textContent }));
    ok(new Set(Object.values(drawn.shapes).map(String)).size === 3 && Object.values(drawn.shapes).every((s) => s.length === 1), 'B. people, assistants and groups are three different shapes');
    ok(drawn.labels.includes('Ravi Menon, person, 4 in, 3 out, Microsoft Teams, in Release Crew') && drawn.labels.includes('Gemini, AI assistant, 2 in, 2 out, Gemini') && drawn.labels.some((l) => /^Payments Ops, group chat, 4 in, 2 out, Slack, 4 members$/.test(l)), `B. each node says its name, kind, counts and apps (${drawn.labels[1]})`);
    ok(drawn.counts.some((t) => t === '4 in · 3 out'), 'B. counts stand in words by each node');
    eq(drawn.heads.sort().join(''), v.links.map((l) => (l.in ? 1 : 0) + (l.out ? 1 : 0)).sort().join(''), 'B. an arrowhead for each direction that happened, none for the others');
    eq(drawn.images, ['data:image/jpeg;base64,'], 'B. the one picture is the one the app already holds, inline');
    ok(/Person/.test(drawn.key) && /AI assistant/.test(drawn.key) && /Group chat/.test(drawn.key) && /1 post or comment/.test(drawn.note), `B. a key in words, and a note on what the map leaves out (${drawn.note})`);
    const flat = await p.evaluate(() => { const L = NET.map.labels(); let hit = 0; for (let i = 0; i < L.length; i++) for (let j = i + 1; j < L.length; j++) { const a = L[i], b = L[j]; if (a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]) hit++; } return { n: L.length, hit }; });
    ok(flat.hit === 0 && flat.n === v.nodes.length - 1, `B. every name shows and no two labels overlap (${JSON.stringify(flat)})`);
    eq(await crossed(p), [], 'B. no line runs through a name');
    await shot(p, 'network-dark');

    // the table says the same
    await p.click('.net-as [data-as="table"]');
    const table = await p.evaluate(() => { const t = document.querySelector('.net-table'); return { heads: [...t.querySelectorAll('thead th')].map((x) => [x.textContent, x.scope]), rows: [...t.querySelectorAll('tbody tr')].map((r) => [...r.children].map((c) => c.textContent)), rowHeads: t.querySelectorAll('tbody th[scope="row"]').length, caption: t.caption?.textContent, map: !!document.querySelector('.net-svg')?.getClientRects().length }; });
    eq(table.heads.map(([a, b]) => `${a}/${b}`), ['Name/col', 'Kind/col', 'In/col', 'Out/col', 'Apps/col', 'Group chats/col', 'Last/col'], 'B. the table has real column headers');
    ok(table.caption && table.rowHeads === table.rows.length && !table.map, 'B. … a caption, row headers, and stands in for the map');
    eq(table.rows.map((r) => [r[0], +r[2], +r[3]]).sort(), v.nodes.filter((n) => n.kind !== 'you').map((n) => [n.name, n.in, n.out]).sort(), 'B. the table equals the map');
    ok(table.rows.some((r) => r[0] === 'Mara Quill' && r[1] === 'Person' && r[4] === 'Slack, Microsoft Teams' && /Payments Ops/.test(r[5]) && /Release Crew/.test(r[5]) && /\d/.test(r[6])), 'B. … with kind, apps, group chats and last time');
    await p.screenshot({ path: path.join(SHOTS, 'network-table.png') });
    await p.click('.net-as [data-as="map"]');

    // the filter
    const before = at(await look(p));
    await p.click('#engType [data-type="ai_agent"]'); await p.waitForFunction(() => EG.data?.type === 'ai_agent' && NET.map?.nodes().length === 3);
    ok((await look(p)).nodes.every((n) => ['you', 'agent'].includes(n.kind)), 'B. AI assistants: only You and the assistants');
    await p.click('#engType [data-type="person"]'); await p.waitForFunction(() => EG.data?.type === 'person' && NET.map?.nodes().length > 3);
    ok(!(await look(p)).nodes.some((n) => n.kind === 'agent'), 'B. People: no assistants');
    await p.click('#engType [data-type=""]'); await p.waitForFunction(() => EG.data?.type === '' && NET.map?.nodes().some((n) => n.kind === 'agent') && NET.map.nodes().length > 10);
    eq(at(await look(p)), before, 'B. back to All: everything where it was');
  }

  // ======================================================================= C. details, and to the list
  {
    const s = await spot(p, 'Ravi Menon');
    await p.mouse.click(s.x, s.y);
    let c = await card(p);
    eq([c?.name, c?.kind, c?.facts.In, c?.facts.Out, c?.facts.Apps, c?.facts['Group chats']], ['Ravi Menon', 'Person', '4', '3', 'Microsoft Teams', 'Release Crew'], 'C. selecting a person shows name, kind, in, out, apps and groups');
    ok(/\d/.test(c?.facts.Last ?? ''), `C. … and the last time (${c?.facts.Last})`);
    await shot(p, 'network-details');
    await p.locator('.net-card [data-act="list"]').click();
    let f = await p.evaluate(() => { const a = document.activeElement, r = a.getBoundingClientRect(); return { cls: a.className, name: a.querySelector('.person-name')?.textContent, seen: r.top >= 0 && r.top < innerHeight, mode: localStorage.getItem('sp.engView'), ring: getComputedStyle(a).outlineStyle }; });
    ok(f.name === 'Ravi Menon' && f.seen && f.mode === 'list' && f.ring !== 'none', `C. “Show in list” opens the list with focus on that person's card (${JSON.stringify(f)})`);
    await p.click('#engMode [data-mode="network"]'); await mapped(p);
    for (const [name, kind, target] of [['Release Crew', 'Group chat', 'Release Crew'], ['Gemini', 'AI assistant', 'Gemini'], ['Noor Haddad', 'Person seen in a group chat', 'Payments Ops']]) {
      await p.evaluate((n) => NET.map.open(NET.map.nodes().find((x) => x.name === n).id), name);
      c = await card(p);
      ok(c?.kind === kind, `C. ${name}: ${c?.kind}`);
      await p.locator('.net-card [data-act="list"]').click();
      f = await p.evaluate(() => document.activeElement.querySelector?.('.person-name')?.textContent);
      ok(f === target, `C. … to the list: focus on ${f}`);
      await p.click('#engMode [data-mode="network"]'); await mapped(p);
    }
    const e = await spot(p, 'Ravi Menon');
    await p.mouse.click(e.l + 6, e.t + 6);
    ok(await card(p) === null, 'C. a click on the empty map closes the card');
  }

  // ======================================================================= D. pointer
  {
    let s = await spot(p, 'Otto Lind');
    const v0 = await look(p);
    await p.mouse.move(s.x, s.y); await p.mouse.down(); await p.mouse.move(s.x + 30, s.y + 20, { steps: 4 }); await p.mouse.move(s.x + 60, s.y + 44, { steps: 4 }); await p.mouse.up();
    const v1 = await look(p), o0 = byName(v0, 'Otto Lind'), o1 = byName(v1, 'Otto Lind');
    ok(Math.abs(o1.sx - o0.sx - 60) < 2 && Math.abs(o1.sy - o0.sy - 44) < 2 && await card(p) === null, `D. dragging moves a node with the pointer, without opening it (${Math.round(o1.sx - o0.sx)}, ${Math.round(o1.sy - o0.sy)})`);
    const others = (v) => { const a = at(v); delete a[o0.id]; return a; };
    eq(others(v1), others(v0), 'D. … and nothing else moves');
    await sleep(600);
    eq(at(await look(p)), at(v1), 'D. it stays put');

    // zoom
    const k0 = v1.view.k;
    const settle = () => p.waitForFunction(() => !NET.map.busy());
    await p.click('#netIn'); await settle(); const k1 = (await look(p)).view.k;
    await p.click('#netOut'); await p.click('#netOut'); await settle(); const k2 = (await look(p)).view.k;
    ok(k1 > k0 * 1.2 && k2 < k1, `D. zoom buttons (${k0.toFixed(2)} → ${k1.toFixed(2)} → ${k2.toFixed(2)})`);
    await p.click('#netFit'); await settle();
    s = await spot(p, 'Payments Ops');
    const y0 = await p.evaluate(() => scrollY);
    await p.mouse.move(s.x, s.y); await p.keyboard.down('Control'); await p.mouse.wheel(0, -240); await p.keyboard.up('Control'); await settle();
    const z = await look(p), s2 = await spot(p, 'Payments Ops');
    ok(z.view.k > k0 * 1.2 && Math.abs(s2.x - s.x) < 3 && Math.abs(s2.y - s.y) < 3 && await p.evaluate(() => scrollY) === y0, `D. Ctrl + wheel zooms at the pointer (${z.view.k.toFixed(2)}), the page stays`);
    await p.evaluate(() => { document.body.style.minHeight = '3000px'; scrollTo(0, 0); });
    const r = await p.evaluate(() => { const b = document.querySelector('.net-svg').getBoundingClientRect(); return [b.left + b.width / 2, b.top + 80]; });
    await p.mouse.move(...r); await p.mouse.wheel(0, 200); await sleep(200);
    ok(await p.evaluate(() => scrollY) > 100 && (await look(p)).view.k === z.view.k, 'D. the plain wheel scrolls the page, not the map');
    await p.evaluate(() => { document.body.style.minHeight = ''; scrollTo(0, 0); });
    // pan
    s = await spot(p, 'Payments Ops');
    const v2 = await look(p);
    await p.mouse.move(s.l + 12, s.t + 12); await p.mouse.down(); await p.mouse.move(s.l + 72, s.t + 42, { steps: 5 }); await p.mouse.up();
    const v3 = await look(p);
    ok(Math.abs(v3.view.x - v2.view.x - 60) < 2 && Math.abs(v3.view.y - v2.view.y - 30) < 2, 'D. dragging the empty map pans it');
    eq(at(v3), at(v2), 'D. zoom and pan move no node on the map');
    await p.click('#netFit'); await settle();
    const fit = await p.evaluate(() => { const r = document.querySelector('.net-svg').getBoundingClientRect(); return NET.map.labels().every((l) => l[0] >= 0 && l[1] >= 0 && l[2] <= r.width && l[3] <= r.height); });
    ok(fit, 'D. Fit shows every node and its label');

    // fold and unfold
    await p.evaluate(() => NET.map.open(NET.map.nodes().find((x) => x.name === 'Payments Ops').id));
    const f0 = await look(p);
    await p.locator('.net-card [data-act="fold"]').click();
    const f1 = await look(p), shown = (v) => v.nodes.filter((n) => n.shown).map((n) => n.name).sort();
    eq(shown(f0).filter((n) => !shown(f1).includes(n)), ['Ines Okafor', 'Noor Haddad', 'Theo Brandt'], 'D. folding a group hides the members only it brought in; a direct contact stays');
    ok(await p.evaluate(() => [...document.querySelectorAll('.net-node')].some((n) => /^Payments Ops,.*3 members folded$/.test(n.getAttribute('aria-label')))) && await p.evaluate(() => document.querySelector('.net-card [data-act="fold"]').textContent) === 'Show 3 members', 'D. … and the group says how many');
    eq(at(f1), at(f0), 'D. … nothing moves');
    await p.locator('.net-card [data-act="fold"]').click();
    eq(shown(await look(p)), shown(f0), 'D. unfolding brings them back, in place');
    s = await spot(p, 'Payments Ops');
    await p.keyboard.press('Escape');
    await p.mouse.dblclick(s.x, s.y);
    ok(shown(await look(p)).length === shown(f0).length - 3, 'D. a double click folds too');
    await p.mouse.dblclick(s.x, s.y); await p.keyboard.press('Escape');
  }

  // ======================================================================= E. keyboard
  {
    await p.focus('.net-as [data-as="map"]');
    const stops = [];
    for (let i = 0; i < 6; i++) { await p.keyboard.press('Tab'); stops.push(await focused(p)); }
    ok(stops.filter((s) => s.node).length === 1, `E. Tab reaches the map once (${stops.filter((s) => s.node).map((s) => s.label)})`);
    await p.evaluate(() => document.querySelector('.net-node[tabindex="0"]').focus());
    await p.keyboard.press('Home');
    ok(/^You,/.test((await focused(p)).label ?? ''), `E. Home goes to You (${(await focused(p)).label})`);
    const reached = await p.evaluate(() => {
      const all = NET.map.nodes().filter((n) => n.shown).map((n) => n.id), seen = new Set([NET.map.current()]), todo = [NET.map.current()];
      while (todo.length) { const from = todo.pop(); for (const k of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) { const to = NET.map.neighbour(from, k); if (to && !seen.has(to)) { seen.add(to); todo.push(to); } } }
      return [seen.size, all.length];
    });
    ok(reached[0] === reached[1], `E. arrows reach every node (${reached})`);
    const from = (await focused(p)).label; await p.keyboard.press('ArrowRight'); const to = (await focused(p)).label;
    const a = await look(p), cur = a.nodes.find((n) => n.id === a.current);
    ok(to !== from && cur.x > 0, `E. right arrow goes right: ${to}`);
    const walked = new Set(); for (let i = 0; i < a.nodes.length; i++) { await p.keyboard.press('PageDown'); walked.add((await focused(p)).label); }
    ok(walked.size === a.nodes.length, `E. Page Down steps through all of them (${walked.size})`);
    const ring = await p.evaluate(() => { const n = document.activeElement, r = n.querySelector('.net-focus'); return n.matches(':focus-visible') && getComputedStyle(r).visibility === 'visible' && parseFloat(getComputedStyle(r).strokeWidth) >= 2; });
    ok(ring, 'E. the focused node has a visible ring');
    const here = (await focused(p)).label;
    await p.keyboard.press('Enter');
    ok((await card(p)) && ['list', 'close'].includes((await focused(p)).act), 'E. Enter opens the details and goes there');
    await p.keyboard.press('Escape');
    ok(await card(p) === null && (await focused(p)).label === here, 'E. Escape closes them and gives focus back to the node');
    const k0 = (await look(p)).view.k, settle = () => p.waitForFunction(() => !NET.map.busy());
    await p.keyboard.press('+'); await settle(); const k1 = (await look(p)).view.k;
    await p.keyboard.press('-'); await p.keyboard.press('-'); await settle(); const k2 = (await look(p)).view.k;
    await p.keyboard.press('0'); await settle(); const k3 = (await look(p)).view.k;
    ok(k1 > k0 && k2 < k1 && Math.abs(k3 - k0) < 0.02, `E. + − 0 zoom and fit (${[k0, k1, k2, k3].map((k) => k.toFixed(2))})`);
    const m0 = await look(p); await p.keyboard.press('Shift+ArrowRight'); const m1 = await look(p);
    const n0 = m0.nodes.find((n) => n.id === m0.current), n1 = m1.nodes.find((n) => n.id === m0.current);
    ok(n1.x > n0.x && n1.y === n0.y, 'E. Shift + arrow moves the node');
    const app = await p.evaluate(() => { const s = document.querySelector('.net-svg'); return { role: s.getAttribute('role'), name: s.getAttribute('aria-label'), desc: document.getElementById(s.getAttribute('aria-describedby'))?.textContent, nodes: [...s.querySelectorAll('[role]')].every((n) => n.getAttribute('role') === 'button' && n.hasAttribute('tabindex') && n.getAttribute('aria-label')) }; });
    ok(app.role === 'application' && /network/i.test(app.name) && /[Aa]rrow/.test(app.desc) && app.nodes, `E. the map is a labelled application of focusable buttons (${app.name})`);
  }

  { const ms = await p.evaluate(() => { netClear(); const t = performance.now(); renderEngagement(); return Math.round(performance.now() - t); }); ok(ms < LONGEST_MS, `G. an ordinary map is made in ${ms} ms`); }

  // ======================================================================= G. the same picture twice, still when idle
  {
    const q = await open({ mode: 'network' }); await show(q, id); await mapped(q);
    const a = await look(q);
    await q.reload(); await q.waitForFunction(() => typeof S !== 'undefined' && S.status?.features && !S.loading); await show(q, id); await mapped(q);
    const b = await look(q);
    eq([at(b), b.view], [at(a), a.view], 'G. the same picture twice: every coordinate equal over two loads');
    await sleep(500); await q.evaluate(() => { window.__raf = 0; }); await sleep(1200);
    ok(await q.evaluate(() => window.__raf) === 0, 'G. an idle map runs no animation frames');
    await q.click('#netIn'); await q.evaluate(() => { setView('actions'); window.__raf = 0; }); await sleep(400);
    ok(await q.evaluate(() => window.__raf) <= 1 && await q.evaluate(() => !NET.map.busy()), 'G. leaving the view stops its animation');
    await q.context().close();
    const m = await open({ mode: 'network', reducedMotion: 'reduce' }); await show(m, id); await mapped(m);
    const still = await m.evaluate(() => { const k = NET.map.view().k; $('#netIn').click(); const now = NET.map.view().k, busy = NET.map.busy(); return { jumped: now > k * 1.2, busy, anim: [...document.querySelectorAll('.net *')].filter((e) => getComputedStyle(e).animationName !== 'none').length }; });
    ok(still.jumped && !still.busy && !still.anim, `G. reduced motion: zoom arrives at once, nothing animates (${JSON.stringify(still)})`);
    await m.context().close();
  }

  // ======================================================================= H. live
  {
    await p.evaluate(() => NET.map.open(NET.map.nodes().find((x) => x.name === 'Ravi Menon').id));
    await p.evaluate(() => NET.map.fold(NET.map.nodes().find((x) => x.name === 'Release Crew').id));
    await p.click('#netIn'); await p.waitForFunction(() => !NET.map.busy());
    await p.evaluate(() => document.querySelector('.net-card [data-act="list"]').focus());
    const a = await look(p);
    await p.evaluate(() => { window.__mut = 0; window.__mo = new MutationObserver((l) => { window.__mut += l.length; }); window.__mo.observe($('#engageView'), { subtree: true, childList: true, attributes: true, characterData: true }); });
    await reload(p); await reload(p); await sleep(200);
    ok(await p.evaluate(() => window.__mut) === 0, 'H. an unchanged poll leaves the DOM alone');
    await rewrite(p, (d) => {
      d.recording = true;
      d.people.push({ id: 'n-new', name: 'Petra Vance', identities: [{ platform: 'app:teams', display_name: 'Petra Vance' }], suggested_matches: [], type: 'person' });
      d.engagements.push({ id: 'x1', time: '2026-11-24T22:50:00.000Z', platform: 'app:teams', kind: 'message_received', direction: 'in', person: 'n-new', text: 'Hello', chat_type: 'direct' },
        { id: 'x2', time: '2026-11-24T22:51:00.000Z', platform: 'app:teams', kind: 'message_received', direction: 'in', person: 'n-ravi', text: 'One more', chat_type: 'direct' });
    });
    await reload(p); await p.waitForFunction(() => NET.map.nodes().some((n) => n.name === 'Petra Vance'));
    const b = await look(p), pos = at(b); delete pos[byName(b, 'Petra Vance').id];
    eq(pos, at(a), 'H. a new person appears and every other node keeps its place');
    eq([b.view, b.card, byName(b, 'Release Crew').folded], [a.view, a.card, true], 'H. zoom, the open card and the folded group survive (and Otto Lind stays where he was dragged)');
    const c = await card(p);
    ok(c.name === 'Ravi Menon' && c.facts.In === '5' && (await focused(p)).act === 'list', `H. the card's count follows, focus stays on its button (${c.facts.In} in)`);
    const petra = byName(b, 'Petra Vance');
    ok(b.nodes.every((n) => n === petra || Math.hypot(n.x - petra.x, n.y - petra.y) > 40), 'H. the new node lies on nobody');
    await p.keyboard.press('Escape');
    ok(/^Ravi Menon, person, 5 in/.test((await focused(p)).label), 'H. … and Escape still leads back to the node');
    await p.evaluate(() => { window.__mut = 0; }); await reload(p); await sleep(150);
    ok(await p.evaluate(() => window.__mut) === 0 && (await focused(p)).node, 'H. the next, unchanged poll: DOM untouched, focus kept');
    // the table: the same promise
    await p.click('.net-as [data-as="table"]'); await sleep(100);
    await p.evaluate(() => { window.__row = document.querySelector('.net-table tbody tr'); window.__mut = 0; });
    await reload(p); await sleep(150);
    ok(await p.evaluate(() => window.__mut === 0 && window.__row.isConnected), 'H. an unchanged poll leaves the table alone too');
    const more = (d) => {
      d.people.push({ id: 'n-new', name: 'Petra Vance', identities: [{ platform: 'app:teams', display_name: 'Petra Vance' }], suggested_matches: [], type: 'person' });
      for (const id of ['x1', 'x3']) d.engagements.push({ id, time: '2026-11-24T22:52:00.000Z', platform: 'app:teams', kind: 'message_received', direction: 'in', person: 'n-new', text: 'Again', chat_type: 'direct' });
    };
    await rewrite(p, more); await reload(p); await sleep(150);
    ok(await p.evaluate(() => [...document.querySelectorAll('.net-table tbody tr')].find((r) => r.cells[0].textContent === 'Petra Vance')?.cells[2].textContent) === '2', 'H. a changed one updates it');
    await p.evaluate(() => { window.__row = document.querySelector('.net-table tbody tr'); });
    await rewrite(p, (d) => { more(d); d.building = { waiting: true }; }); await reload(p); await sleep(150);
    ok(await p.evaluate(() => window.__row.isConnected && !!document.querySelector('#engBody .proc-inline')), 'H. AI progress shows above the table without rebuilding its rows');
    await rewrite(p, more); await reload(p);
    await p.click('.net-as [data-as="map"]'); await p.waitForFunction(() => !NET.map.busy());
    await p.evaluate(() => { const n = NET.map.nodes().find((x) => x.name === 'Ravi Menon'); NET.map.open(n.id, { inside: true }); });
    await p.keyboard.press('Escape');
    // someone joined with someone else (or gone) leaves the map; the rest stays
    await rewrite(p, (d) => { d.people = d.people.filter((x) => x.id !== 'n-ravi'); d.engagements = d.engagements.filter((e) => e.person !== 'n-ravi'); });
    await reload(p); await p.waitForFunction(() => !NET.map.nodes().some((n) => n.kind === 'person' && !n.seenOnly && n.name === 'Ravi Menon'));
    ok((await focused(p)).node, `H. when the focused person goes, focus stays on the map (${(await focused(p)).label})`);
    await p.evaluate(() => window.__mo.disconnect());
    await rewrite(p, null); await reload(p);
    // a picture taken off somebody in the list (removed, or gone with a split) is off the map as well
    const pics = () => p.evaluate(() => document.querySelectorAll('.net-svg image').length);
    await p.waitForFunction(() => document.querySelectorAll('.net-svg image').length === 1);
    await rewrite(p, (d) => { for (const x of d.people) for (const i of x.identities) i.avatar = null; });
    await reload(p); await sleep(200);
    ok(await pics() === 0, `H. a removed profile picture leaves the map (${await pics()} left)`);
    await rewrite(p, null); await reload(p); await sleep(200);
    ok(await pics() === 1, 'H. … and shows again once it is back');
    // two people of one name on the group's platform: which of them the member is, nobody knows
    await rewrite(p, (d) => {
      const pl = d.engagements.find((e) => e.group === 'Payments Ops' || e.thread === 'Payments Ops').platform;
      for (const [id, name] of [['n-a', 'Noor Haddad'], ['n-b', 'Noor H. Smith']]) d.people.push({ id, name, identities: [{ platform: pl, display_name: 'Noor Haddad', handle: `@${id}` }], suggested_matches: [], type: 'person' });
    });
    await reload(p); await sleep(200);
    const two = await look(p), ops = byName(two, 'Payments Ops').id;
    ok(two.nodes.some((n) => n.seenOnly && n.name === 'Noor Haddad') && !two.links.some((l) => l.a === ops && ['p|n-a', 'p|n-b'].includes(l.b)), 'H. a member two people could be stays a name, joined to neither');
    await rewrite(p, null); await reload(p); await sleep(200);
  }

  // ======================================================================= I. states
  {
    const state = async (fn) => { await rewrite(p, fn); await p.evaluate(() => { flushViews(); }); await p.waitForFunction(() => EG.data && $('#engBody').getAttribute('aria-busy') === 'false'); await sleep(100);
      return p.evaluate(() => ({ text: $('#engBody').textContent, net: !!document.querySelector('.net-svg'), ring: !!document.querySelector('#engBody .spin-ring'), ro: !!document.querySelector('#engBody .ro-notice') })); };
    const none = (d) => { d.people = []; d.engagements = []; d.summary = null; d.version = 0; d.ai = true; return d; };
    let s = await state((d) => none(d)); ok(!s.net && /Not built yet/.test(s.text), 'I. not built yet: said so, no empty map');
    s = await state((d) => ({ ...none(d), recording: true })); ok(!s.net && /Nothing yet/.test(s.text), 'I. still recording, nothing yet');
    s = await state((d) => ({ ...none(d), building: { what: 'all' } })); ok(!s.net && s.ring && /Finding engagements/.test(s.text), 'I. the AI is reading: a spinner');
    s = await state((d) => ({ ...none(d), building: { error: 'model offline' } })); ok(!s.net && /couldn’t finish/.test(s.text), 'I. the build failed');
    s = await state((d) => ({ ...none(d), version: 1 })); ok(!s.net && /No engagements in this session/.test(s.text), 'I. looked, found nothing');
    s = await state((d) => { d.people = []; d.engagements = d.engagements.filter((e) => e.kind === 'post'); return d; }); ok(!s.net && /nobody to draw/i.test(s.text), `I. only posts: no map with just You (${s.text.slice(0, 80)})`);
    s = await state((d) => ({ ...d, building: { waiting: true } })); ok(s.net && s.ring && /Reading the final screenshots/.test(s.text), 'I. the map stays while a build goes on, with its progress line');
    s = await state((d) => ({ ...d, access: 'shared', owner_name: 'Avery Stone', shared_groups: ['Ops'] })); ok(s.net && s.ro && /Shared read-only by Avery Stone/.test(s.text), 'I. shared read-only says so');
    ok(await p.evaluate(() => NET.map.nodes().find((n) => n.kind === 'you').name) === 'Avery Stone', 'I. … and the middle is its owner, not You');
    await p.unroute('**/api/engagement**'); await p.route('**/api/engagement**', (r) => r.fulfill({ status: 500, json: { error: 'internal server error' } }));
    await p.evaluate(() => flushViews()); await p.waitForFunction(() => EG.data?.error);
    ok(await p.evaluate(() => /Couldn’t load engagements/.test($('#engBody').textContent) && !document.querySelector('.net-svg')), 'I. an error is an error, with Try again');
    await rewrite(p, null); await p.evaluate(() => flushViews()); await mapped(p);
  }

  // ======================================================================= F. hostile names
  {
    const evil = clone(FX), long = 'L'.repeat(300);
    const bad = ['<img src=x onerror="window.__pwned=1">', '"><script>window.__pwned=1</script>', 'Eve\u202Egnp.exe', long, "O'Brien \"Q\" & <b>co</b>", '${1+1} \' ; style="x"'];
    bad.forEach((n, i) => { evil.people[i].name = n; evil.people[i].identities[0].display_name = n; });
    evil.platforms[0].name = '<svg onload=window.__pwned=1>';
    evil.engagements.filter((e) => e.group === 'Payments Ops').forEach((e) => { e.group = '<iframe srcdoc="<script>parent.__pwned=1</script>">'; e.participants = ['<u>x</u>', 'constructor', '__proto__']; });
    evil.people[6].id = '__proto__'; evil.engagements.filter((e) => e.person === 'n-yuki').forEach((e) => { e.person = '__proto__'; });
    const eid = await imported(evil);
    await show(p, eid); await mapped(p); await sleep(200);
    const v = await look(p);
    const dom = await p.evaluate(() => { const q = document.querySelector('.net'); const attrs = [...q.querySelectorAll('*')].flatMap((e) => ['id', 'class', 'style', 'href'].map((a) => e.getAttribute(a) ?? '')); return { pwned: window.__pwned, odd: q.querySelectorAll('img, script, iframe, b, u').length, leak: attrs.filter((a) => /onerror|LLLL|Brien|__proto__|script/.test(a)).length, wide: document.documentElement.scrollWidth - innerWidth }; });
    ok(!dom.pwned && !dom.odd && !dom.leak && dom.wide <= 0, `F. names are text only: no element, no id, class or style made of them (${JSON.stringify(dom)})`);
    ok(v.nodes.some((n) => n.name === bad[0]) && v.nodes.some((n) => n.name === bad[1]) && v.nodes.some((n) => n.name === 'constructor') && v.nodes.some((n) => n.name === '__proto__') && v.nodes.some((n) => n.name === 'Yuki Arden'), 'F. … and shown as they are, odd ids and all');
    ok(!v.nodes.some((n) => /[\u202a-\u202e\u2066-\u2069]/.test(n.name)) && v.nodes.every((n) => n.name.length <= 160), 'F. direction overrides are left out; names keep the app\'s caps');
    const w = await p.evaluate(() => Math.max(...[...document.querySelectorAll('.net-node text')].map((t) => t.getComputedTextLength())));
    ok(w <= 132, `F. a 300 character name is cut with an ellipsis (${Math.round(w)} px)`);
    await p.evaluate(() => NET.map.open(NET.map.nodes().find((n) => /^L{50}/.test(n.name)).id));
    const box = await p.evaluate(() => { const c = document.querySelector('.net-card'), r = c.getBoundingClientRect(), s = document.querySelector('.net-svg').getBoundingClientRect(); return { in: r.left >= s.left && r.right <= s.right && r.bottom <= s.bottom + 1, wide: c.scrollWidth - c.clientWidth }; });
    ok(box.in && box.wide <= 0, `F. its card stays in the map and wraps (${JSON.stringify(box)})`);
    await shot(p, 'network-hostile');
    await p.click('.net-as [data-as="table"]');
    ok(await p.evaluate(() => !window.__pwned && !document.querySelector('.net-table :is(img, script, iframe, svg)') && document.documentElement.scrollWidth <= innerWidth), 'F. the table too');
    await p.click('.net-as [data-as="map"]');
  }

  // ======================================================================= J. craft
  {
    await show(p, id); await mapped(p); await installContrast(p);
    await p.evaluate(() => NET.map.open(NET.map.nodes().find((n) => n.name === 'Ravi Menon').id));
    const res = await p.evaluate((themes) => {
      const cr = (a, b) => WCAG.ratio(WCAG.rgb(a), b), out = {};
      const paint = (c) => { const x = document.createElement('canvas').getContext('2d', { willReadFrequently: true }); x.fillStyle = c; x.fillRect(0, 0, 1, 1); return [...x.getImageData(0, 0, 1, 1).data].slice(0, 3).concat(1); };
      const css = (sel, prop) => paint(getComputedStyle(document.querySelector(sel))[prop]);
      for (const t of themes) {
        document.documentElement.setAttribute('data-theme', t);
        const map = css('.net-view', 'backgroundColor'), R = (a, b) => WCAG.ratio(a, b);
        const text = { name: R(css('.net-name', 'fill'), map), sub: R(css('.net-sub', 'fill'), map), key: R(css('.net-key', 'color'), WCAG.bgOf($('.net-key'))), card: R(css('.net-card dt', 'color'), css('.net-card', 'backgroundColor')), kind: R(css('.net-card-kind', 'color'), css('.net-card', 'backgroundColor')),
          ini: Math.min(...[...document.querySelectorAll('.net-node.k-person:not(.has-pic):not(.is-seen)')].map((n) => R(paint(getComputedStyle(n.querySelector('.net-ini')).fill), paint(getComputedStyle(n.querySelector('.net-shape')).fill)))), you: R(css('.k-you .net-ini', 'fill'), css('.k-you .net-shape', 'fill')) };
        const marks = { line: R(css('.net-line', 'stroke'), map), head: R(css('.net-heads', 'fill'), map), ring: R(css('.k-person .net-shape', 'stroke'), map), group: R(css('.k-group .net-shape', 'stroke'), map), agent: R(css('.k-agent .net-shape', 'fill'), map), glyph: R(css('.k-agent .net-glyph', 'stroke'), css('.k-agent .net-shape', 'fill')), users: R(css('.k-group .net-glyph', 'stroke'), css('.k-group .net-shape', 'fill')), focus: R(css('.net-focus', 'stroke'), map), hot: R(css('.net-link.is-hot .net-line', 'stroke'), map), you: R(css('.k-you .net-shape', 'fill'), map) };
        out[t] = { text: Math.min(...Object.values(text)), marks: Math.min(...Object.values(marks)), low: [...Object.entries(text).filter(([, r]) => !(r >= 4.5)), ...Object.entries(marks).filter(([, r]) => !(r >= 3))].map(([k, r]) => `${k} ${r.toFixed(2)}`) };
      }
      applyTheme();
      return out;
    }, THEMES);
    const low = Object.entries(res).filter(([, r]) => r.low.length).map(([t, r]) => `${t}: ${r.low}`);
    ok(!low.length, `J. text 4.5:1 and marks 3:1 in all ten themes (worst text ${Math.min(...Object.values(res).map((r) => r.text)).toFixed(2)}, marks ${Math.min(...Object.values(res).map((r) => r.marks)).toFixed(2)}) ${low.join('; ')}`);
    await p.keyboard.press('Escape');
    const l = await open({ mode: 'network', scheme: 'light' }); await show(l, id); await mapped(l);
    await shot(l, 'network-light'); await l.context().close();

    // a phone
    const m = await open({ mode: 'network', width: 390, height: 844, hasTouch: true, isMobile: true }); await show(m, id); await mapped(m);
    const small = await m.evaluate(() => ({ wide: document.documentElement.scrollWidth - innerWidth, buttons: [...document.querySelectorAll('.net button, #engMode button')].filter((b) => b.getClientRects().length).map((b) => { const r = b.getBoundingClientRect(); return [b.id || b.textContent.trim(), Math.round(r.width), Math.round(r.height)]; }).filter(([, w, h]) => w < 44 || h < 44), touch: getComputedStyle(document.querySelector('.net-svg')).touchAction, h: document.querySelector('.net-svg').clientHeight, shown: NET.map.nodes().filter((n) => n.shown).length, inside: NET.map.nodes().every((n) => n.sx > 0 && n.sx < document.querySelector('.net-svg').clientWidth) }));
    ok(small.wide <= 0 && small.inside, `J. 390 px: no sideways scroll, every node in view (${JSON.stringify({ wide: small.wide, h: small.h })})`);
    ok(!small.buttons.length, `J. touch targets are at least 44 px (${JSON.stringify(small.buttons)})`);
    ok(small.touch === 'pan-y' && small.h <= 844 * 0.75, `J. one finger scrolls the page up and down over the map (${small.touch}, ${small.h} px high)`);
    const named = await m.evaluate(() => [NET.map.labels().length, NET.map.nodes().length - 1]);
    ok(named[0] >= named[1] - 1 && (await look(m)).view.k > 0.5, `J. 390 px: names still show (${named.join(' of ')}, zoom ${(await look(m)).view.k.toFixed(2)})`);
    await m.evaluate(() => { window.scrollTo(0, 0); }); await m.screenshot({ path: path.join(SHOTS, 'network-390.png'), fullPage: true });
    // real fingers, through the browser's own touch input
    const cdp = await m.context().newCDPSession(m), touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], i) => ({ x, y, id: i })) });
    let s = await spot(m, 'Ravi Menon'); const y0 = await m.evaluate(() => scrollY);
    const mv0 = await look(m);
    await touch('touchStart', [[s.x, s.y]]); for (let i = 1; i <= 8; i++) { await touch('touchMove', [[s.x, s.y - i * 15]]); await sleep(16); } await touch('touchEnd', []); await sleep(300);
    const y1 = await m.evaluate(() => scrollY);
    ok(Math.abs(y1 - y0) > 40 || await m.evaluate(() => document.documentElement.scrollHeight - innerHeight < 40), `J. a finger that starts on a person scrolls the page (${Math.round(y1 - y0)} px)`);
    eq(at(await look(m)), at(mv0), 'J. … and moves nobody');
    s = await spot(m, 'Ravi Menon'); await touch('touchStart', [[s.x, s.y]]); await touch('touchEnd', []); await sleep(150);
    ok((await card(m))?.name === 'Ravi Menon', 'J. a tap opens the details');
    const sheet = await m.evaluate(() => { const c = document.querySelector('.net-card').getBoundingClientRect(), v = document.querySelector('.net-view').getBoundingClientRect(), n = NET.map.nodes().find((x) => x.name === 'Ravi Menon'); return { fits: c.left >= v.left && c.right <= v.right && c.bottom <= v.bottom + 1, clear: v.top + n.sy < c.top || v.top + n.sy > c.bottom, small: [...document.querySelectorAll('.net-card button')].filter((b) => b.getClientRects().length && b.getBoundingClientRect().height < 44).length }; });
    ok(sheet.fits && sheet.clear && !sheet.small, `J. … which leave the person visible (${JSON.stringify(sheet)})`);
    await m.screenshot({ path: path.join(SHOTS, 'network-390-details.png') });
    const sel0 = byName(await look(m), 'Ravi Menon'); s = await spot(m, 'Ravi Menon');
    await touch('touchStart', [[s.x, s.y]]); for (let i = 1; i <= 6; i++) { await touch('touchMove', [[s.x - i * 4, s.y - i * 6]]); await sleep(16); } await touch('touchEnd', []); await sleep(100);
    const sel1 = byName(await look(m), 'Ravi Menon');
    ok(sel1.sy < sel0.sy - 15, `J. once selected, a finger drags the person (${Math.round(sel1.sy - sel0.sy)} px)`);
    await m.locator('.net-card [data-act="close"]').click();
    const kk = (await look(m)).view.k, c = [s.l + s.w / 2, s.t + s.h / 3];
    await touch('touchStart', [[c[0] - 30, c[1]], [c[0] + 30, c[1]]]); for (let i = 1; i <= 6; i++) { await touch('touchMove', [[c[0] - 30 - i * 8, c[1]], [c[0] + 30 + i * 8, c[1]]]); await sleep(16); } await touch('touchEnd', []); await sleep(100);
    ok((await look(m)).view.k > kk * 1.4, `J. two fingers zoom (${kk.toFixed(2)} → ${(await look(m)).view.k.toFixed(2)})`);
    await m.click('.net-as [data-as="table"]');
    ok(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'J. 390 px: the table scrolls in its own box');
    await m.evaluate(() => scrollTo(0, 0)); await m.screenshot({ path: path.join(SHOTS, 'network-390-table.png'), fullPage: true });
    await m.context().close();
  }

  // ======================================================================= K. a very large session
  {
    const big = clone(FX); big.name = 'Large network'; big.people = []; big.engagements = [];
    const t = (i) => new Date(Date.parse(FX.started_at) + i * 1000).toISOString();
    let n = 0; const add = (o) => big.engagements.push({ id: `b${n}`, time: t(n++), platform_kind: 'work_chat', source: 'ai_final', confidence: 0.9, ...o });
    for (let i = 0; i < 200; i++) { big.people.push({ id: `b${i}`, name: `Person ${i} Example`, identities: [{ platform: i % 2 ? 'app:slack' : 'app:teams', display_name: `Person ${i} Example` }], suggested_matches: [] });
      for (let k = 0; k <= i % 7; k++) add({ platform: i % 2 ? 'app:slack' : 'app:teams', kind: k % 2 ? 'message_sent' : 'message_received', direction: k % 2 ? 'out' : 'in', person: `b${i}`, text: 'hi', chat_type: 'direct' }); }
    for (let g = 0; g < 40; g++) for (let k = 0; k <= g % 5; k++) add({ platform: 'app:slack', kind: 'message_sent', direction: 'out', text: 'all', chat_type: 'group', group: `Channel ${g}`, thread: `Channel ${g}`, participants: Array.from({ length: 20 }, (_, j) => (j < 8 ? `Person ${(g * 5 + j) % 200} Example` : `Guest ${g}-${j}`)) });
    const bid = await imported(big);
    const q = await open(); await show(q, bid); await sleep(500);
    const took = await q.evaluate(async () => { window.__long = []; const t0 = performance.now(); document.querySelector('#engMode [data-mode="network"]').click(); const sync = performance.now() - t0; await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 400))); return { sync: Math.round(sync), long: window.__long, nodes: NET.map.nodes().length, els: document.querySelectorAll('.net *').length, note: document.querySelector('.net-note').textContent }; });
    ok(took.nodes === 151 && /150/.test(took.note) && /only in the table/.test(took.note), `K. 200 people + 40 groups of 20: 150 drawn, the note says the rest (${took.note})`);
    ok(Math.max(took.sync, ...took.long) < LONGEST_MS, `K. drawn in ${took.sync} ms; longest main-thread task ${Math.max(0, ...took.long)} ms, ${took.els} elements (budget ${LONGEST_MS})`);
    await shot(q, 'network-busy');
    const orphan = await q.evaluate(() => { const l = NET.map.links(), has = new Set(l.flatMap((x) => [x.a, x.b])); return NET.map.nodes().filter((n) => !has.has(n.id)).length; });
    ok(await piled(q) === 0, `K. no shape lies on another (${await piled(q)})`);
    ok(orphan === 0, 'K. no node floats without a line');
    await q.evaluate(() => { window.__long = []; }); await q.click('.net-as [data-as="table"]'); await sleep(400);
    const rows = await q.evaluate(() => ({ rows: document.querySelectorAll('.net-table tbody tr').length, long: Math.max(0, ...window.__long) }));
    ok(rows.rows === 200 + 40 + 40 * 12 && rows.long < LONGEST_MS, `K. the table has everybody (${rows.rows} rows, longest task ${rows.long} ms)`);
    await q.click('.net-as [data-as="map"]');
    await q.evaluate(() => { window.__long = []; }); await rewrite(q, (d) => { d.engagements.push({ ...d.engagements[0], id: 'later', time: '2026-11-25T03:00:00.000Z' }); }); await reload(q); await sleep(300);
    ok(Math.max(0, ...await q.evaluate(() => window.__long)) < LONGEST_MS, `K. a live change there: longest task ${Math.max(0, ...await q.evaluate(() => window.__long))} ms`);
    await q.context().close();

    // a busy but ordinary day, to look at
    const busy = clone(big); busy.name = 'Busy network'; busy.people = busy.people.slice(0, 32); busy.engagements = busy.engagements.filter((e) => (e.person ? +e.person.slice(1) < 32 : +e.group.slice(8) < 5)); busy.engagements.forEach((e) => { if (e.participants) e.participants = e.participants.slice(3, 13); });
    const yid = await imported(busy), y = await open({ mode: 'network' }); await show(y, yid); await mapped(y); await sleep(200);
    { const ms = await y.evaluate(() => { netClear(); const t = performance.now(); renderEngagement(); return Math.round(performance.now() - t); }); ok(ms < LONGEST_MS, `K. a busy day (${busy.people.length} people, 5 groups) is made in ${ms} ms`); }
    await shot(y, 'network-ordinary-busy'); await y.context().close();
  }

  // ======================================================================= I (rest). deleted session, new recording
  {
    await show(p, id); await mapped(p);
    await p.evaluate(() => NET.map.open(NET.map.nodes().find((n) => n.name === 'Gemini').id));
    await fetch(`${BASE}api/sessions/${id}`, { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } });
    await p.waitForFunction((x) => S.openSession !== x, id, { timeout: 20000 });
    ok(await p.evaluate(() => !NET.map && !document.querySelector('.net-svg') && !document.body.textContent.includes('Mara Quill')), 'I. the session deleted: the map and everything it knew are gone');
    const again = await imported({ ...FX, name: 'Network again', started_at: '2026-11-20T22:00:00.000Z' });
    await show(p, again); await mapped(p);
    ok(!(await look(p)).nodes.some((n) => n.folded) && await card(p) === null, 'I. another session starts fresh: nothing folded or open');
    await p.evaluate(() => { closeSession(); });
    await p.click('#startBtn'); await p.click('#startMenu [data-mode="all"]');
    await p.waitForFunction(() => S.status?.recording && !recAction, null, { timeout: 20000 });
    await p.evaluate(() => setView('engagement'));
    await p.waitForFunction(() => EG.data && EG.id === S.status.session.id && $('#engBody').getAttribute('aria-busy') === 'false', null, { timeout: 15000 });
    ok(await p.evaluate(() => !NET.map && !document.querySelector('.net-svg')), 'I. a new recording clears it');
    await p.click('#stopBtn'); await p.waitForFunction(() => S.status && !S.status.recording && !recAction, null, { timeout: 30000 });
  }
  ok(!errors.length, `no page errors (${errors.slice(0, 5).join(' | ')})`);
} catch (e) {
  ok(false, `the suite stopped: ${e.stack}`);
  console.log(errors);
} finally {
  for (const c of cleanups.reverse()) await c();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
