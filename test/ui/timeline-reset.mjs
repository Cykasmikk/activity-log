// The Timeline flushes: nothing of a session that is gone, or of the one before a new recording, stays on screen or
// comes back late. The shared UI (viewer/) in a real browser against the real web container (web/server.mjs):
//   A. delete the session the live Timeline is showing → this tab, and another browser told by the live push
//      (/api/stream), drop its rows, screenshot strips, open drawer, counts and cached captures at once; a feed answer
//      already on its way when it went is ignored (never re-rendered)
//   B. Start a new recording → the Timeline empties at once (before the first frame), shows only the new session's
//      activity, and a feed answer for the previous one that lands after Start is ignored
//   C. delete the session open in another browser (session mode) → its rows, strips and drawer go there too
//   node test/ui/timeline-reset.mjs          (needs Chromium: npx playwright-core install chromium-headless-shell)
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessShell } from '../lib/browser.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'test', '.out', 'timeline-reset');
fs.mkdirSync(OUT, { recursive: true });
const FX = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'parity-session-v2.json'), 'utf8'));

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const cleanups = [];
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) return null; await sleep(200); } };

const port = await freePort();
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'al-flush-'));
const srv = spawn(process.execPath, ['web/server.mjs'], { cwd: ROOT,
  env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_NO_WARNINGS: '1', AL_DATA: data, AL_PORT: String(port), LOG_LEVEL: 'warn', AI_VISION: '0' } });
let srvLog = ''; srv.stdout.on('data', (d) => { srvLog += d; }); srv.stderr.on('data', (d) => { srvLog += d; });
cleanups.push(async () => { await new Promise((r) => { if (srv.exitCode != null) return r(); srv.once('exit', r); srv.kill('SIGTERM'); setTimeout(() => srv.kill('SIGKILL'), 5000); }); fs.rmSync(data, { recursive: true, force: true }); });
const BASE = `http://localhost:${port}/`;
if (!(await until(async () => (await fetch(`http://127.0.0.1:${port}/readyz`)).ok, 20000))) throw new Error(`web/server.mjs didn't become ready:\n${srvLog}`);
const browser = await chromium.launch({ executablePath: headlessShell() });
cleanups.push(() => browser.close());

// Two browsers (separate contexts: no BroadcastChannel between them, so B hears of a delete only through /api/stream).
const errors = [];
async function page() {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark', locale: 'en-AU', timezoneId: 'Australia/Sydney' });
  const pg = await ctx.newPage();
  pg.on('pageerror', (e) => errors.push(e.message));
  // a screenshot of a deleted session answers 404 (the image is dropped); that is the point, not an error
  pg.on('console', (m) => { if (m.type() === 'error' && !/status of 40[49]/.test(m.text())) errors.push(m.text()); });
  pg.on('dialog', (d) => d.accept());                                  // Delete's confirm()
  await pg.addInitScript(() => {
    window.__in = (t, a, b) => { const x = Date.parse(t); return x >= Date.parse(a) && (b == null || x <= Date.parse(b)); };
    window.__draw = (text) => {
      const c = window.__canvas ??= Object.assign(document.createElement('canvas'), { width: 800, height: 450 });
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 800, 450); x.fillStyle = '#000'; x.font = '44px sans-serif'; x.fillText(text, 40, 200);
    };
    navigator.mediaDevices.getDisplayMedia = async () => { window.__draw(`Case notes ${Date.now()}`); return (window.__stream = window.__canvas.captureStream(5)); };
  });
  return pg;
}
const p = await page(), q = await page();
const ready = (pg) => pg.waitForFunction(() => typeof S !== 'undefined' && S.status?.features && !recAction && !S.loading, null, { timeout: 20000 });
const api = (u, init) => p.evaluate(([u, i]) => fetch(u, i).then(async (r) => ({ status: r.status, j: await r.json().catch(() => null) })), [u, init ?? {}]);
const sessions = async () => (await api('/api/sessions')).j.sessions;
const view = async (pg, v) => { await pg.click(`#viewSeg [data-view="${v}"]`); await pg.waitForFunction((x) => S.view === x, v); };
const row = (name) => p.locator('.sess').filter({ has: p.locator('.nm', { hasText: new RegExp(`^${name}$`) }) });
const screensIn = async (a, b) => ((await api(`/api/feed?start=${encodeURIComponent(a)}${b ? `&end=${encodeURIComponent(b)}` : ''}&limit=500`)).j ?? []).filter((e) => e.kind === 'screen' && e.frame != null);

// What the timeline of a page still holds of a session's window [a, b] and of its screenshots (frame ids): events,
// cached captures, strip pictures, the drawer.
const held = (pg, a, b, frames) => pg.evaluate(([a, b, frames]) => {
  const inWin = (t) => { const x = Date.parse(t); return x >= Date.parse(a) && x <= Date.parse(b); };
  const src = (f) => [`/api/frame/${f}`];
  return {
    events: [...S.events.values()].filter((e) => inWin(e.time)).length,
    captures: S.captures.filter((c) => inWin(c.time) || frames.includes(String(c.frame))).length,
    strips: [...document.querySelectorAll('#timeline .strip img')].filter((i) => frames.some((f) => src(f).some((s) => (i.getAttribute('src') ?? '').endsWith(s)))).length,
    drawer: $('#detail').classList.contains('open') || S.detailIdx !== -1,
    stat: $('#statCaptures').textContent,
  };
}, [a, b, frames]);
const empty = (h) => !h.events && !h.captures && !h.strips && !h.drawer;

// Holds the next /api/feed answer for a range (catchUp / loadInitial, not a since= poll) of a page until release() (the request has already been answered by the server:
// what comes back is what was there before). Returns { seen, release }.
async function holdFeed(pg) {
  let release, seen, taken = false;
  const gate = new Promise((r) => { release = r; });
  const got = new Promise((r) => { seen = r; });
  const handler = async (route) => {
    // a poll for what's newer, or anything after the one held: straight through
    if (taken || route.request().url().includes('since=')) return route.continue();
    taken = true;
    const resp = await route.fetch();
    seen(resp);
    await gate;
    await route.fulfill({ response: resp });
  };
  await pg.route('**/api/feed**', handler);
  return { seen: got, release: async () => { release(); await sleep(300); await pg.unroute('**/api/feed**', handler); } };
}

async function record(name, texts) {
  await p.click('#startBtn');
  await p.fill('#sessionName', name);
  await p.check('#shotsOpt');
  await p.click('#startMenu [data-mode="all"]');
  await p.waitForFunction(() => S.status?.recording && !recAction, null, { timeout: 20000 });
  const st = (await api('/api/status')).j.session;
  for (const [i, t] of texts.entries()) {
    await p.evaluate((x) => window.__draw(x), t);
    if (!(await until(async () => (await screensIn(st.started_at)).length >= i + 1))) throw new Error(`no frame for “${t}”`);
  }
  return st;
}
async function stop() {
  await p.click('#stopBtn');
  await p.waitForFunction(() => S.status && !S.status.recording && !recAction && !procList().length, null, { timeout: 30000 });
}

try {
  await p.goto(BASE); await ready(p);
  await view(p, 'timeline');

  // ======================================================================= A. delete the session the live Timeline shows
  {
    const st = await record('Flush A', ['Ticket 4411: reset the VPN token', 'Ticket 4411: closed']);
    await stop();
    const s = (await sessions()).find((x) => x.id === st.id);
    const a = s.started_at, b = s.ended_at;
    const frames = (await screensIn(a, b)).map((e) => String(e.frame));
    ok(frames.length >= 2, `A. setup: “Flush A” recorded with ${frames.length} screenshots`);
    await p.waitForFunction(([a, b]) => [...S.events.values()].some((e) => __in(e.time, a, b)) && document.querySelector('#timeline .strip img'), [a, b], { timeout: 15000 });
    const before = await held(p, a, b, frames);
    ok(before.events > 0 && before.captures > 0 && before.strips > 0, `A. setup: the live Timeline shows it (rows, strips, cached captures) ${JSON.stringify(before)}`);
    // the other browser shows it too, and has a feed answer about it on its way when it goes
    await q.goto(BASE); await ready(q);
    await view(q, 'timeline');
    await q.waitForFunction(([a, b]) => [...S.events.values()].some((e) => __in(e.time, a, b)) && document.querySelector('#timeline .strip img'), [a, b], { timeout: 15000 });
    await q.locator('#timeline .strip img').first().click();                // one of its screenshots open in the drawer
    await q.waitForSelector('#detail.open');
    ok((await held(q, a, b, frames)).drawer, 'A. setup: the other browser has one of its screenshots open in the drawer');
    await q.waitForFunction(() => LIVE.ok, null, { timeout: 10000 });
    const late = await holdFeed(q);
    q.evaluate(() => catchUp()).catch(() => {});
    await late.seen;

    await view(p, 'sessions');
    await row('Flush A').getByRole('button', { name: /^Delete Flush A/ }).click();
    const gone = await p.waitForFunction(([a, b, frames]) => {
      const inWin = (t) => __in(t, a, b);
      return ![...S.events.values()].some((e) => inWin(e.time)) && !S.captures.some((c) => frames.includes(String(c.frame)))
        && !$('#detail').classList.contains('open') && S.detailIdx === -1;
    }, [a, b, frames], { timeout: 3000 }).then(() => true, () => false);
    await view(p, 'timeline');
    const after = await held(p, a, b, frames);
    ok(gone && empty(after), `A. delete here: the Timeline drops its rows, strips and cached captures at once ${JSON.stringify(after)}`);
    await p.waitForFunction(() => !S.loading, null, { timeout: 10000 });
    const tl = await p.evaluate(() => ({ empty: !!document.querySelector('#timeline .empty-state'), rows: document.querySelectorAll('#timeline .session').length, stat: $('#statCaptures').textContent, apps: $('#apps').textContent }));
    ok(tl.empty && !tl.rows && tl.stat === '–' && /No applications yet/.test(tl.apps), `A. delete here: nothing left to show, counts back to “–” ${JSON.stringify(tl)}`);

    const qGone = await q.waitForFunction(([a, b]) => ![...S.events.values()].some((e) => __in(e.time, a, b)) && !document.querySelector('#timeline .strip img'), [a, b], { timeout: 8000 }).then(() => true, () => false);
    ok(qGone && empty(await held(q, a, b, frames)), 'A. the other browser (live push): its Timeline and the open drawer drop the deleted session at once');
    await late.release();
    await sleep(800);
    await q.waitForFunction(() => !S.loading, null, { timeout: 10000 });
    const qLate = await held(q, a, b, frames);
    ok(empty(qLate) && !(await q.locator('#timeline .strip img').count()), `A. a feed answer already on its way when it went is ignored, not re-rendered ${JSON.stringify(qLate)}`);
  }

  // ======================================================================= B. a new recording starts with an empty Timeline
  {
    const prev = await record('Flush B', ['Inbox: quarterly report draft']);
    await stop();
    const s = (await sessions()).find((x) => x.id === prev.id);
    const a = s.started_at, b = s.ended_at;
    const frames = (await screensIn(a, b)).map((e) => String(e.frame));
    await view(p, 'timeline');
    await p.waitForFunction(([a, b]) => [...S.events.values()].some((e) => __in(e.time, a, b)) && document.querySelector('#timeline .strip img'), [a, b], { timeout: 15000 });
    ok((await held(p, a, b, frames)).events > 0, 'B. setup: the live Timeline shows the previous session “Flush B”');
    // a feed answer about it is on its way when Start is pressed
    const late = await holdFeed(p);
    p.evaluate(() => catchUp()).catch(() => {});
    await late.seen;

    await p.click('#startBtn');
    await p.fill('#sessionName', 'Flush C');
    await p.click('#startMenu [data-mode="all"]');
    // before the recording is confirmed (Start is still in progress): already empty
    const cleared = await p.waitForFunction(([a, b]) => recAction === 'start' && ![...S.events.values()].some((e) => __in(e.time, a, b))
      && !document.querySelector('#timeline .strip img') && !document.querySelector('#timeline .session') && !S.captures.length, [a, b], { timeout: 10000, polling: 50 }).then(() => true, () => false);
    ok(cleared, 'B. Start: the Timeline empties at once, before the first frame of the new recording');
    await late.release();
    await sleep(500);
    const mid = await held(p, a, b, frames);
    ok(empty(mid), `B. a feed answer for the previous session landing after Start is ignored ${JSON.stringify(mid)}`);
    await p.waitForFunction(() => S.status?.recording && !recAction, null, { timeout: 20000 });
    const cur = (await api('/api/status')).j.session;
    await p.evaluate(() => window.__draw('New case: printer on level 3'));
    ok(!!(await until(async () => (await screensIn(cur.started_at)).length >= 1)), 'B. setup: the new recording sends a frame');
    const shown = await p.waitForFunction((t) => S.events.size > 0 && [...S.events.values()].every((e) => __in(e.time, t)) && !S.loading, cur.started_at, { timeout: 15000 }).then(() => true, () => false);
    const prevLeft = await held(p, a, b, frames);
    ok(shown && empty(prevLeft), `B. the Timeline shows only the new session's activity ${JSON.stringify(prevLeft)}`);
    // the other browser follows the new recording too, without the previous one
    const qFollow = await q.waitForFunction(([t, a, b]) => S.status?.session?.started_at === t && !S.loading && ![...S.events.values()].some((e) => __in(e.time, a, b)), [cur.started_at, a, b], { timeout: 15000 }).then(() => true, () => false);
    ok(qFollow, 'B. the other browser follows the new recording, nothing of the previous one');
    await stop();
  }

  // ======================================================================= C. delete the session open in another browser
  {
    const r = await api('/api/sessions/import', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify({ ...FX, name: 'Flush D' }) });
    ok(r.status === 200, 'C. setup: a session imports');
    const id = r.j.id;
    await q.evaluate((x) => { setView('timeline'); openSession(x); }, id);
    await q.waitForFunction((x) => S.openSession === x && !S.loading && [...S.events.keys()].some((k) => k.startsWith(`s:${x}:`)), id, { timeout: 10000 });
    const del = await api(`/api/sessions/${id}`, { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } });
    ok(del.status === 200, 'C. setup: deleted from the first browser');
    const left = await q.waitForFunction((x) => !S.openSession && ![...S.events.keys()].some((k) => k.startsWith(`s:${x}:`))
      && !document.querySelector(`img[src*="/api/sessions/${x}/"]`) && !$('#detail').classList.contains('open'), id, { timeout: 8000 }).then(() => true, () => false);
    ok(left, 'C. the other browser leaves it: no rows, strips or drawer of it remain');
  }

  // ======================================================================= D. event kinds from two-sided capture
  {
    const r = await p.evaluate(() => {
      const t = (s) => new Date(Date.now() - 60_000 + s * 1000).toISOString();
      resetTimeline();
      ingest([
        { id: 'tsd-1', time: t(1), kind: 'input', action: 'text', app: 'Chrome', window: 'Chat', text: 'are you there?', entered: true },
        { id: 'tsd-2', time: t(2), kind: 'received', from: 'person', speaker: 'Bob Smith', channel: 'Bob Smith', text: 'Yes, here', app: 'Chrome', window: 'Chat' },
        { id: 'tsd-3', time: t(3), kind: 'received', from: 'ai', speaker: 'Copilot', text: 'Partial ans', app: 'Chrome', window: 'Chat' },
        { id: 'tsd-4', time: t(4), kind: 'seen', gist: 'A feed', items: ['x'], app: 'Chrome', window: 'Chat' },
        { id: 'tsd-5', time: t(5), kind: 'hologram', app: 'Chrome', window: 'Chat', element: 'Not a click' },
      ]);
      ingest([{ id: 'tsd-6', time: t(6), kind: 'received', from: 'ai', speaker: 'Copilot', text: 'Partial answer, now complete.', app: 'Chrome', window: 'Chat', replaces: 'tsd-3', first_seen: t(3) }]);
      render();
      const text = $('#timeline').innerText;
      const seenRow = document.querySelector('#timeline .ev.seen');
      const out = { text, bob: /Bob Smith wrote/.test(text) && /Yes, here/.test(text), ai: (text.match(/Copilot replied/g) ?? []).length, partial: S.events.has('tsd-3'),
        fakeClick: /Not a click|Clicked/.test(text), seen: !!seenRow && /A feed/.test(seenRow.textContent) && seenRow.querySelector('.seen-btn')?.getAttribute('aria-expanded') === 'false' };
      resetTimeline(); loadInitial();
      return out;
    });
    ok(r.bob && r.ai === 1 && !r.partial && !r.fakeClick && r.seen, `D. received messages show; a grown AI answer is one “replied” row; seen is one collapsed line; unknown kinds never render as clicks ${JSON.stringify({ ...r, text: undefined })}`);
  }

  ok(!errors.length, `no page or console errors (${errors.join(' | ')})`);
} catch (e) {
  ok(false, `crashed: ${e.stack ?? e.message}`);
  await p.screenshot({ path: path.join(OUT, 'crash.png') }).catch(() => {});
} finally {
  for (const c of cleanups.reverse()) await Promise.resolve().then(c).catch(() => {});
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
