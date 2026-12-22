// The Timeline flushes: nothing of a session that is gone, or of the one before a new recording, stays on screen or
// comes back late. The shared UI (viewer/) in a real browser against the real web container (web/server.mjs):
//   A. delete the session the live Timeline is showing → this tab, and another browser told by the live push
//      (/api/stream), drop its rows, screenshot strips, open drawer, counts and cached captures at once; a feed answer
//      already on its way when it went is ignored (never re-rendered)
//   B. Start a new recording → the Timeline empties at once (before the first frame), shows only the new session's
//      activity, and a feed answer for the previous one that lands after Start is ignored
//   C. delete the session open in another browser (session mode) → its rows, strips and drawer go there too
//   E. late or failed answers never win: a stale /api/status doesn't flip the control or announce, a 503 fallback that
//      ends after a newer Actions load is dropped, a failed rename / delete / build / engagement edit shows a toast (no
//      stuck input, no unhandled error), anything left unhandled shows one generic toast
//   node test/ui/timeline-reset.mjs          (needs Chromium: npx playwright-core install chromium-headless-shell)
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessShell } from '../lib/browser.mjs';
import { startWebServer } from '../lib/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'test', '.out', 'timeline-reset');
fs.mkdirSync(OUT, { recursive: true });
const FX = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'parity-session-v2.json'), 'utf8'));

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const cleanups = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) return null; await sleep(200); } };

const { port } = await startWebServer({ name: 'flush', env: { AI_VISION: '0' }, cleanups });
const BASE = `http://localhost:${port}/`;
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

  // ======================================================================= E. [slice 5] late or failed answers never win
  // (the failures below are made here: the browser's own "Failed to load resource" lines for them are expected)
  const induced = (m) => /^Failed to load resource: (net::ERR_CONNECTION_RESET|the server responded with a status of 50[03])/.test(m);
  const e0 = errors.length;
  {
    await p.goto(BASE); await ready(p);
    await p.evaluate(() => {
      window.__ann = [];
      new MutationObserver(() => { const t = $('#announcer').textContent; if (t) window.__ann.push(t); }).observe($('#announcer'), { childList: true, characterData: true, subtree: true });
    });
    // C. a slow /api/status answer from before Stop (still recording) lands after a newer one (stopped)
    {
      let release, held = false;
      const gate = new Promise((r) => { release = r; });
      const stale = async (route) => {
        if (held) return route.continue();
        held = true;
        const resp = await route.fetch(), j = await resp.json();
        await gate;
        await route.fulfill({ response: resp, json: { ...j, recording: true, session: { id: '2026-01-01_0000', name: 'Old', started_at: '2026-01-01T00:00:00.000Z' } } }).catch(() => {});
      };
      await p.route('**/api/status', stale);
      await p.evaluate(() => { window.__first = refreshStatus(); });
      for (let i = 0; i < 50 && !held; i++) await sleep(50);
      await p.evaluate(() => refreshStatus());
      release();
      await p.evaluate(() => window.__first);
      await sleep(300);
      await p.unroute('**/api/status', stale);
      const r = await p.evaluate(() => ({ rec: !!S.status?.recording, stopShown: !$('#stopBtn') || $('#stopBtn').hidden || getComputedStyle($('#stopBtn')).display === 'none', ann: window.__ann.slice() }));
      ok(held && !r.rec && !r.ann.includes('Recording started'), `E. a stale status answer doesn't flip the control back to recording or announce it (${JSON.stringify(r)})`);
    }
    // D. Actions, live, the recorder gone (503): the fallback's own lookups end after a newer load; its error never replaces it
    {
      await view(p, 'actions');
      await p.evaluate(() => loadActions());
      let firstActions = true, release, held = false;
      const gate = new Promise((r) => { release = r; });
      const down = async (route) => { if (!firstActions) return route.continue(); firstActions = false; await route.fulfill({ status: 503, json: { error: 'recorder not running' } }); };
      const slowList = async (route) => {
        if (held || new URL(route.request().url()).pathname !== '/api/sessions') return route.continue();
        held = true; await gate; await route.fulfill({ status: 500, json: { error: 'internal server error' } }).catch(() => {});
      };
      await p.route('**/api/actions**', down);
      await p.route('**/api/sessions**', slowList);
      await p.evaluate(() => { window.__stale = loadActions(); });
      for (let i = 0; i < 50 && !held; i++) await sleep(50);
      await p.evaluate(() => loadActions());                         // the newer load: answered normally
      const fresh = await p.evaluate(() => !!S.actions && !S.actions.error);
      release();
      await p.evaluate(() => window.__stale);
      await p.unroute('**/api/actions**', down); await p.unroute('**/api/sessions**', slowList);
      const r = await p.evaluate(() => ({ error: S.actions?.error ?? null, shown: $('#actionsView')?.innerText?.includes('internal server error') ?? false }));
      ok(held && fresh && !r.error && !r.shown, `E. a 503 fallback that ends after a newer Actions load leaves the newer one shown (${JSON.stringify({ held, fresh, ...r })})`);
    }
    // F. rename / delete / build / engagement edit whose request fails: a toast, no stuck input, no unhandled error
    {
      const before = errors.length;
      await view(p, 'timeline');
      const st = await record('Race F', ['Race F: a note']);
      await stop();
      await view(p, 'sessions');
      const r1 = row('Race F');
      await r1.waitFor();
      const cut = async (route) => { const m = route.request().method(); if (m === 'POST' || m === 'DELETE') return route.abort('connectionreset'); return route.continue(); };
      const mine = (u) => u.pathname === `/api/sessions/${st.id}` || u.pathname.startsWith(`/api/sessions/${st.id}/`);
      await p.route(mine, cut);
      await r1.getByRole('button', { name: /^Rename/ }).click();
      await p.fill('.s-name-input', 'Race F renamed');
      await p.press('.s-name-input', 'Enter');
      const renameToast = await p.waitForFunction(() => !$('#toast').hidden && /rename/i.test($('#toast').textContent) && $('#toast').textContent, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
      const stuck = await until(async () => (await p.locator('.s-name-input').count()) === 0, 5000);
      ok(!!renameToast && !!stuck && await row('Race F').count() === 1, `E. a failed rename shows a toast and the row comes back, not a stuck input (${JSON.stringify(renameToast)})`);
      await p.evaluate(() => { $('#toast').hidden = true; });
      await row('Race F').getByRole('button', { name: /^Delete/ }).click();
      const delToast = await p.waitForFunction(() => !$('#toast').hidden && /delete/i.test($('#toast').textContent) && $('#toast').textContent, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => null);
      ok(!!delToast && await row('Race F').count() === 1, `E. a failed delete shows a toast and keeps the row (${JSON.stringify(delToast)})`);
      const eng = await p.evaluate(async (id) => {
        const out = {};
        EG.id = id;
        $('#toast').hidden = true; await buildEngagement('summary'); out.build = $('#toast').hidden ? null : $('#toast').textContent;
        $('#toast').hidden = true; await engEdit({ op: 'dismiss', person: 'x', other: 'y' }); out.edit = $('#toast').hidden ? null : $('#toast').textContent;
        return out;
      }, st.id).catch((e) => ({ threw: e.message }));
      ok(!eng.threw && !!eng.build && !!eng.edit, `E. a failed build / engagement edit shows a toast instead of throwing (${JSON.stringify(eng)})`);
      await p.unroute(mine, cut);
      const left = errors.slice(before).filter((m) => !induced(m));
      ok(!left.length, `E. none of those left an unhandled error (${left.join(' | ')})`);
      // anything else that slips through: one generic toast, never the error's own text
      await p.evaluate(() => { $('#toast').hidden = true; Promise.reject(new Error('synthetic-unhandled detail 7f3a')); });
      const generic = await p.waitForFunction(() => !$('#toast').hidden && $('#toast').textContent, null, { timeout: 3000 }).then((h) => h.jsonValue(), () => null);
      ok(!!generic && !generic.includes('7f3a'), `E. an unhandled rejection shows a generic toast without its detail (${JSON.stringify(generic)})`);
      for (let i = errors.length - 1; i >= before; i--) if (errors[i].includes('synthetic-unhandled')) errors.splice(i, 1);
      await api(`/api/sessions/${st.id}`, { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } });
    }
  }
  // [slice 9] a slow or hanging server: every answer counts unless a newer one was applied, and polls don't pile up
  {
    const shown = () => p.evaluate(() => ({ known: !!S.status, down: !!S.status?.viewerDown, rec: !!S.status?.recording, text: $('#recText')?.textContent ?? $('#rec').textContent, start: !!$('#startBtn')?.getClientRects().length }));
    let now = 0, most = 0, mode = 'slow';
    const slow = async (route) => {
      now++; most = Math.max(most, now);
      await sleep(5000);
      now--;
      if (mode === 'fail') return route.abort('connectionreset').catch(() => {});
      return route.continue().catch(() => {});
    };
    await p.route('**/api/status', slow);
    await p.goto(BASE);
    const seen = await until(async () => { const s = await shown(); return s.known && !s.down && s.start && s; }, 13000);
    ok(!!seen, `E. every status slower than the poll: the first one is used and Record shows (${JSON.stringify(seen || await shown())})`);
    ok(most === 1, `E. … and polls don't pile up (${most} at once)`);
    mode = 'fail';
    const down = await until(async () => { const s = await shown(); return s.down && s; }, 14000);
    ok(!!down && /reach the server/.test(down.text), `E. requests that hang and then fail: it says the server can't be reached (${JSON.stringify(down || await shown())})`);
    await p.unroute('**/api/status', slow);
    ok(!!(await until(async () => { const s = await shown(); return !s.down && s.start; }, 12000)), 'E. … and it recovers when the server answers again');
    // an older poll that lands first, while an action's own refresh is still on its way, isn't shown either
    let n = 0, letPoll, letMine;
    const g1 = new Promise((r) => { letPoll = r; }), g2 = new Promise((r) => { letMine = r; });
    const two = async (route) => {
      const i = ++n, resp = await route.fetch(), j = await resp.json();
      await (i === 1 ? g1 : g2);
      await route.fulfill({ response: resp, json: i === 1 ? { ...j, recording: true, session: { id: '2026-01-01_0000', name: 'Old', started_at: '2026-01-01T00:00:00.000Z' } } : j }).catch(() => {});
    };
    await until(() => p.evaluate(() => !S.statusBusy), 6000);
    await p.route('**/api/status', two);
    await until(async () => n === 1, 9000);                                // the timer's own poll
    await p.evaluate(() => { window.__mine = refreshStatus(); });
    await until(async () => n === 2, 3000);
    letPoll(); await sleep(400);
    const mid = await shown();
    letMine(); await p.evaluate(() => window.__mine);
    const end = await shown();
    await p.unroute('**/api/status', two);
    ok(n >= 2 && !mid.rec && !end.rec, `E. an action's refresh wins over a poll asked before it, whichever lands first (${JSON.stringify({ n, mid: mid.rec, end: end.rec })})`);
  }
  // [slice 9] Sessions: a load that fails late never replaces the list a newer one brought
  {
    await view(p, 'sessions');
    let release, n = 0;
    const gate = new Promise((r) => { release = r; });
    const isList = (u) => u.pathname === '/api/sessions';
    const late = async (route) => { if (n++) return route.continue(); await gate; await route.fulfill({ status: 500, json: { error: 'internal server error' } }).catch(() => {}); };
    await p.route(isList, late);
    await p.evaluate(() => { window.__stale = loadSessions(); });
    await until(async () => n === 1, 3000);
    await p.evaluate(() => loadSessions());
    release(); await p.evaluate(() => window.__stale); await sleep(150);
    await p.unroute(isList, late);
    ok(n >= 2 && !(await p.locator('#sessionList').innerText()).includes('load sessions'), 'E. a Sessions load that fails late leaves the newer list shown');
    ok(await p.locator('#sessionList').getAttribute('aria-busy') === 'false', 'E. … and the list isn\'t left busy');
  }
  for (let i = errors.length - 1; i >= e0; i--) if (induced(errors[i])) errors.splice(i, 1);

  ok(!errors.length, `no page or console errors (${errors.join(' | ')})`);
} catch (e) {
  ok(false, `crashed: ${e.stack ?? e.message}`);
  await p.screenshot({ path: path.join(OUT, 'crash.png') }).catch(() => {});
} finally {
  for (const c of cleanups.reverse()) await Promise.resolve().then(c).catch(() => {});
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
