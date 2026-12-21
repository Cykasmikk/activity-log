// The Timeline's time ruler (viewer/), clicked through in a real browser against the real web container. Its markers
// come from the clock alone: nobody adds, names, moves or stores them.
//   A. maths      ticks on round local clock times at every step, across midnight and both daylight-saving changes;
//                 activity buckets (bounded, aligned to the clock so they don't shimmer while panning)
//   B. strip      only in the Timeline view and only with something loaded, labels never overlap, day change, what the
//                 filters hide leaves the lane, a text alternative for the colours
//   C. seeking    click and drag move the playhead and the Timeline; scrolling moves the playhead; no feedback loop
//   D. zoom       + / − / Fit, Ctrl+wheel anchored at the pointer, plain wheel still scrolls the page, panning
//   E. keyboard   one slider tab stop: arrows, Page Up / Down, Home / End, + / − / 0, readable value text
//   F. live       new activity extends it without moving what is being looked at, unless that is the live end
//   G. reset      a deleted session and a new recording leave no stale tick; loading earlier activity extends it
//   H. size       20,000 events: bounded element count, rendered within a time budget
//   I. craft      AA text and 3:1 marks in Deep and Paper, 390 px with touch and no overflow, focus ring, no errors
//   node test/ui/time-ruler.mjs [folder for screenshots]     (needs Chromium: npx playwright-core install chromium-headless-shell)
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessShell } from '../lib/browser.mjs';
import { installContrast } from '../lib/contrast.mjs';
import { startWebServer } from '../lib/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHOTS = path.resolve(process.argv[2] ?? path.join(ROOT, 'test', '.out', 'time-ruler'));
fs.mkdirSync(SHOTS, { recursive: true });
const FX = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'two-sided-session.json'), 'utf8'));
const BUDGET = { rulerMs: 150, elements: 400 };         // 20,000 events: see H for what was measured

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const cleanups = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { url: BASE } = await startWebServer({ name: 'ruler', env: { AI_VISION: '0' }, cleanups });
const post = (u, body) => fetch(`${BASE}${u}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify(body) });
const imported = async (s) => { const r = await post('api/sessions/import', s), j = await r.json(); if (!r.ok) throw new Error(`import: ${JSON.stringify(j)}`); return j.id; };
const APPS = ['Slack', 'Chrome', 'Excel', 'Outlook', 'Teams'];
// a session of n steps every `every` seconds from `start`; the app changes every `run` steps
function session(name, start, n, every, { run = 12 } = {}) {
  const t0 = Date.parse(start), actions = [], at = (i) => new Date(t0 + i * every * 1000).toISOString();
  for (let i = 0; i < n; i++) {
    const app = APPS[Math.floor(i / run) % APPS.length], k = i % 4;
    actions.push(k === 0 ? { time: at(i), app, action: 'viewed', summary: `Viewed page ${i}`, target: `Page ${i}` }
      : k === 1 ? { time: at(i), app, action: 'typed', summary: `Typed note ${i}`, text: `note ${i}` }
      : k === 2 ? { time: at(i), app, action: 'clicked', summary: `Clicked Save ${i}`, target: `Save ${i}` }
      : { time: at(i), app, action: 'sent_message', summary: `Sent to ${app}: message ${i}`, text: `message ${i}` });
  }
  return { format: 'activity-log-session', version: 2, name, started_at: at(0), ended_at: at(n - 1), scope: 'all apps', typing: true, actions };
}

const browser = await chromium.launch({ executablePath: headlessShell() });
cleanups.push(() => browser.close());
const errors = [];
async function open({ tz = 'Australia/Sydney', width = 1360, height = 900, ...more } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: 'dark', locale: 'en-AU', timezoneId: tz, ...more });
  const pg = await ctx.newPage();
  pg.on('pageerror', (e) => errors.push(e.message));
  pg.on('console', (m) => { if (m.type() === 'error' && !/status of 404/.test(m.text())) errors.push(m.text()); });   // (a deleted session's routes answer 404)
  pg.on('dialog', (d) => d.accept());
  await pg.addInitScript(() => {
    navigator.mediaDevices.getDisplayMedia = async () => {
      const c = Object.assign(document.createElement('canvas'), { width: 800, height: 450 }), x = c.getContext('2d');
      x.fillStyle = '#fff'; x.fillRect(0, 0, 800, 450); x.fillStyle = '#000'; x.font = '44px sans-serif'; x.fillText(`Case notes ${Date.now()}`, 40, 200);
      return c.captureStream(5);
    };
  });
  await pg.goto(BASE);
  await pg.waitForFunction(() => typeof S !== 'undefined' && S.status?.features && !S.loading, null, { timeout: 20000 });
  await pg.evaluate(() => setView('timeline'));
  return pg;
}
const show = async (pg, id) => {
  await pg.evaluate((x) => { setView('timeline'); openSession(x); }, id);
  await pg.waitForFunction((x) => S.openSession === x && !S.loading && S.events.size && !document.querySelector('#ruler').hidden, id, { timeout: 20000 });
  await pg.evaluate(() => { window.scrollTo(0, 0); return document.fonts.ready; });
  await sleep(150);
};
// what the ruler shows now: its view and playhead, labels with their boxes, the slider's values, the readout, the row on top
const look = (pg) => pg.evaluate(() => {
  const strip = $('#rulerStrip'), r = strip.getBoundingClientRect(), box = $('#ruler').getBoundingClientRect();
  const labels = [...strip.querySelectorAll('.ruler-label')].map((e) => { const b = e.getBoundingClientRect(); return { t: +e.dataset.t, text: e.textContent, day: e.classList.contains('is-day'), l: b.left - r.left, r: b.right - r.left }; });
  const line = box.bottom + 10, top = [...document.querySelectorAll('#timeline .s-head, #timeline .ev')].find((e) => e.getBoundingClientRect().bottom > line);
  const head = $('#rulerHead').getBoundingClientRect();
  return { a: RULER.a, b: RULER.b, lo: RULER.lo, hi: RULER.hi, fit: RULER.fit, at: RULER.at, step: RULER.step, w: r.width, labels, head: head.left + head.width / 2 - r.left,
    now: +strip.getAttribute('aria-valuenow'), min: +strip.getAttribute('aria-valuemin'), max: +strip.getAttribute('aria-valuemax'), text: strip.getAttribute('aria-valuetext'),
    readout: $('#rulerNow').textContent, y: scrollY, top: top?.querySelector('.t, .s-time')?.textContent ?? null, topIsHead: !!top?.classList.contains('s-head') };
});
// the row the ruler went to is right below it, and the playhead still holds
const onTop = (pg) => pg.evaluate(() => { const d = RULER.hold && RULER.hold.el.getBoundingClientRect().top - $('#ruler').getBoundingClientRect().bottom; return d != null && Math.abs(d - 8) <= 1.5; });
const xOf = (v, t) => v.w * 0 + 10 + ((t - v.a) / (v.b - v.a)) * (v.w - 20);          // the strip keeps 10 px free at both ends
const clean = (v) => v.labels.every((l, i) => !i || l.l >= v.labels[i - 1].r + 4) && v.labels.every((l) => l.r <= v.w + 0.5 && l.l >= -0.5);
const stripBox = async (pg) => pg.locator('#rulerStrip').boundingBox();
const frame = (pg) => pg.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

try {
  const p = await open();

  // ======================================================================= A. maths
  {
    const T = await p.evaluate(() => {
      const wall = (t) => { const d = new Date(t); return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()].join('-'); };
      const at = (s) => Date.parse(s);
      const out = { steps: [], bad: [] };
      const from = at('2026-11-19T21:07:23.456Z');
      for (const [major, minor] of RULER_STEPS) for (const s of new Set([major, minor])) {
        const ts = rulerTicks(from, from + Math.max(s * 6000, 864e5 / 4), s);
        for (const t of ts) {
          const d = new Date(t), sec = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
          if (d.getMilliseconds() || (s < 86400 ? sec % s : sec)) out.bad.push(`${s}s: ${wall(t)}`);
        }
        out.steps.push([s, ts.length, ts.every((t, i) => !i || t > ts[i - 1])]);
      }
      // Sydney: clocks go forward 4 Oct 2026 02:00 → 03:00, back 5 Apr 2026 03:00 → 02:00
      out.fwd1 = rulerTicks(at('2026-10-03T14:00:00Z'), at('2026-10-03T19:00:00Z'), 3600).map((t) => new Date(t).getHours());
      out.fwd3 = rulerTicks(at('2026-10-03T14:00:00Z'), at('2026-10-04T12:59:00Z'), 10800).map((t) => new Date(t).getHours());
      out.back1 = rulerTicks(at('2026-04-04T13:00:00Z'), at('2026-04-04T18:00:00Z'), 3600).map((t) => new Date(t).getHours());
      out.back6 = rulerTicks(at('2026-04-04T13:00:00Z'), at('2026-04-05T13:59:00Z'), 21600).map((t) => new Date(t).getHours());
      out.days = rulerTicks(at('2026-10-01T14:00:00Z'), at('2026-10-06T12:00:00Z'), 86400).map(wall);
      out.pick = [1, 40, 1000, 4000, 60000, 864e5 / 200].map((mpp) => rulerStep(mpp, () => 70)[0]);
      const B = rulerBuckets([1000, 1100, 2000, 2100, 9000], [0, 1, 0, 0, 0], 0, 10000, 1000);
      out.runs = B; out.shift = rulerBuckets([5500, 6500], [2, 2], 5321, 7000, 1000)[2];
      return out;
    });
    ok(!T.bad.length, `A. every tick is a round local clock time at every step (${T.steps.map((s) => s[0]).join(', ')} s) ${T.bad.slice(0, 3)}`);
    ok(T.steps.every(([, n, up]) => n > 0 && up), 'A. ticks ascend, never twice the same');
    ok(JSON.stringify(T.fwd1) === '[0,1,3,4,5,6]', `A. clocks go forward: no 2 o'clock tick (${T.fwd1})`);
    ok(JSON.stringify(T.fwd3) === '[0,3,6,9,12,15,18,21]', `A. clocks go forward: 3-hour ticks stay on 3, 6, 9… (${T.fwd3})`);
    ok(JSON.stringify(T.back1) === '[0,1,2,2,3,4]', `A. clocks go back: the repeated hour shows twice, as it happened (${T.back1})`);
    ok(JSON.stringify(T.back6) === '[0,6,12,18]', `A. clocks go back: 6-hour ticks stay on 6, 12, 18 (${T.back6})`);
    ok(T.days.length === 5 && T.days.every((d) => /-0-0-0$/.test(d)), `A. day ticks at local midnight across the change (${T.days})`);
    ok(T.pick.every((s, i) => !i || s >= T.pick[i - 1]) && T.pick[0] === 5, `A. the step grows as the view widens (${T.pick})`);
    ok(JSON.stringify(T.runs[0]) === '[[1,1],[2,2],[9,1]]' && JSON.stringify(T.runs[1]) === '[[1,1]]', `A. activity is counted per bucket and kind (${JSON.stringify(T.runs)})`);
    ok(JSON.stringify(T.shift) === '[[5,1],[6,1]]', 'A. buckets sit on the clock, whatever the view starts at');
    // half-hour zone
    const k = await open({ tz: 'Asia/Kolkata' });
    const half = await k.evaluate(() => rulerTicks(Date.parse('2026-11-19T21:07:00Z'), Date.parse('2026-11-20T03:00:00Z'), 3600).every((t) => new Date(t).getMinutes() === 0));
    ok(half, 'A. whole hours are whole hours in a half-hour time zone too');
    await k.context().close();
  }

  // ======================================================================= B. strip
  const live0 = await p.evaluate(() => ({ hidden: $('#ruler').hidden, n: S.events.size }));
  ok(live0.hidden && !live0.n, 'B. nothing loaded: no ruler');
  const longId = await imported(session('Ruler long', '2026-11-19T21:03:20.000Z', 1200, 15));       // 08:03 → 13:03 in Sydney
  await show(p, longId);
  {
    const v = await look(p);
    ok(v.fit && v.a <= v.lo && v.b >= v.hi && v.labels.length >= 6, `B. the strip spans the first to the last event (${v.labels.map((l) => l.text).join(' | ')})`);
    ok(clean(v), 'B. labels never overlap and stay inside');
    ok(v.labels.every((l) => Math.abs(l.l - xOf(v, l.t)) < 8), 'B. labels sit at their time');
    ok(await p.evaluate(() => { const l = document.querySelector('.ruler-label:not(.is-day)'); return l.textContent === fmtTime(+l.dataset.t); }), 'B. labels use the app’s time format');
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      await p.click('#rulerIn'); await frame(p);
      const z = await look(p);
      const round = await p.evaluate(() => [...document.querySelectorAll('.ruler-label')].every((l) => { const d = new Date(+l.dataset.t), s = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds(); return !d.getMilliseconds() && s % RULER.step[0] === 0; }));
      if (!round || !clean(z) || !z.labels.length || n === 9) ok(round && clean(z) && z.labels.length > 0, `B. zoomed in ${n}×: round times, no overlap (${z.step} s: ${z.labels.map((l) => l.text).join(' | ')})`);
    }
    await p.screenshot({ path: path.join(SHOTS, 'zoomed-in-dark.png') });
    await p.click('#rulerFit'); await frame(p);
    for (const x of ['actions', 'sessions', 'engagement', 'summary']) { await p.evaluate((x) => setView(x), x); if (await p.locator('#ruler').isVisible()) ok(false, `B. the ruler shows in ${x}`); }
    await p.evaluate(() => setView('timeline')); await frame(p);
    ok(await p.locator('#ruler').isVisible() && (await look(p)).labels.length >= 6, 'B. only in the Timeline view, and back as it was');
    const lanes = () => p.evaluate(() => Object.fromEntries([...document.querySelectorAll('#rulerStrip .ruler-lane')].map((e) => [e.dataset.kind, (e.getAttribute('d') ?? '').length])));
    const l0 = await lanes();
    ok(l0.typed > 0 && l0.nav > 0 && l0.act > 0, `B. the lane has a track per kind (${Object.keys(l0)})`);
    await p.uncheck('#kinds input[value="typed"]'); await frame(p);
    const l1 = await lanes();
    ok(!l1.typed && l1.nav > 0, 'B. a kind switched off leaves the lane');
    await p.check('#kinds input[value="typed"]');
    await p.fill('#search', 'note 401'); await p.waitForFunction(() => S.filter === 'note 401'); await frame(p);
    const l2 = await lanes();
    const v2 = await look(p);
    ok(l2.typed > 0 && l2.typed < 60 && !l2.nav && !l2.act && v2.lo === v.lo, 'B. the filter box leaves only what matches in the lane; the span stays');
    await p.fill('#search', ''); await p.waitForFunction(() => S.filter === ''); await frame(p);
    const desc = await p.evaluate(() => $(`#${$('#rulerStrip').getAttribute('aria-describedby')}`).textContent);
    ok(/300 windows opened/.test(desc) && /600 typed/.test(desc) && /300 clicks/.test(desc), `B. text alternative: how much of each kind (“${desc}”)`);
    const b = await stripBox(p);
    await p.mouse.move(b.x + b.width / 2, b.y + b.height - 10); await frame(p);
    const tip = await p.evaluate(() => ({ shown: !$('#rulerTip').hidden, text: $('#rulerTip').textContent }));
    ok(tip.shown && /typed/.test(tip.text) && /\d/.test(tip.text), `B. hovering says when and how much of what (“${tip.text}”)`);
    await p.screenshot({ path: path.join(SHOTS, 'long-dark.png') });
    await p.mouse.move(2, 2);
    ok(await p.locator('#rulerTip').isHidden(), 'B. the tip goes with the pointer');
  }
  const midId = await imported(session('Ruler midnight', '2026-11-20T11:20:00.000Z', 400, 30));     // 22:20 → 01:40 in Sydney
  await show(p, midId);
  {
    const v = await look(p), day = v.labels.filter((l) => l.day);
    ok(day.length === 1 && /21/.test(day[0].text) && /Nov/.test(day[0].text) && new Date(day[0].t).toISOString() === '2026-11-20T13:00:00.000Z' && clean(v),
      `B. midnight carries the new date (${v.labels.map((l) => l.text).join(' | ')})`);
    await p.screenshot({ path: path.join(SHOTS, 'midnight-dark.png') });
  }
  const dstId = await imported(session('Ruler DST', '2026-10-03T13:10:00.000Z', 480, 60));            // over 4 Oct 2026 02:00 → 03:00
  await show(p, dstId);
  {
    const v = await look(p), texts = v.labels.map((l) => l.text);
    ok(texts.some((t) => /^3:00/.test(t)) && !texts.some((t) => /^2:/.test(t)) && clean(v), `B. daylight saving: 1:00 is followed by 3:00 (${texts.join(' | ')})`);
  }

  // ======================================================================= C. seeking and scroll sync
  await show(p, longId);
  {
    const v = await look(p), b = await stripBox(p), want = v.lo + (v.hi - v.lo) * 0.4;
    await p.mouse.click(b.x + xOf(v, want), b.y + 40); await sleep(200);
    const s = await look(p);
    const near = await p.evaluate((t) => { const xs = [...S.events.values()].map((e) => Date.parse(e.time)).filter((x) => x >= t); return fmtTimeS(Math.min(...xs)); }, s.at);
    ok(Math.abs(s.at - want) < (v.hi - v.lo) / v.w * 1.5 && Math.abs(s.head - xOf(s, s.at)) < 1.5, 'C. click: the playhead goes where it was clicked');
    ok(s.y > 0 && (s.top === near || s.topIsHead), `C. click: the first row at or after it is on top (${s.top} for ${near})`);
    await sleep(400);
    const s2 = await look(p);
    ok(s2.at === s.at && s2.y === s.y, 'C. it stays there: no loop between scrolling and seeking');
    ok(s.readout === await p.evaluate((t) => fmtTimeS(t), s.at), `C. the readout shows its time (${s.readout})`);
    // the page scrolls: the playhead follows the row on top; later rows are higher up
    await p.mouse.move(700, 700); await p.mouse.wheel(0, -900); await sleep(250);
    const up = await look(p);
    await p.mouse.wheel(0, 2600); await sleep(250);
    const down = await look(p);
    ok(up.at > s.at && down.at < up.at, 'C. scrolling up goes later, scrolling down earlier');
    ok(down.topIsHead || down.readout === down.top, `C. the playhead is at the row on top (${down.readout} / ${down.top})`);
    // drag
    const y0 = b.y + 40, d = await look(p), box = await stripBox(p);
    await p.mouse.move(box.x + xOf(d, d.lo + (d.hi - d.lo) * 0.8), box.y + 40); await p.mouse.down();
    const seen = [];
    for (const f of [0.7, 0.6, 0.5, 0.3]) { await p.mouse.move(box.x + xOf(d, d.lo + (d.hi - d.lo) * f), box.y + 40, { steps: 4 }); await sleep(60); seen.push(await look(p)); }
    await p.mouse.up(); await sleep(150);
    const end = await look(p);
    ok(seen.every((x, i) => !i || (x.at < seen[i - 1].at && x.y > seen[i - 1].y)), 'C. dragging moves the playhead and the Timeline along');
    ok(Math.abs(end.at - (d.lo + (d.hi - d.lo) * 0.3)) < (d.hi - d.lo) / d.w * 2 && y0 > 0, 'C. let go: it stays where it was dropped');
    // both ends
    await p.mouse.click(box.x + 2, box.y + 40); await sleep(150);
    const first = await look(p);
    ok(first.at === first.lo, 'C. a click left of everything goes to the first event');
    await p.mouse.click(box.x + box.width - 2, box.y + 40); await sleep(150);
    const last = await look(p);
    ok(last.at === last.hi && last.y === 0, 'C. the right end shows the newest activity, from the top of the page');
    // a row behind “Show N earlier in this session” is brought out
    const hid = await p.evaluate(() => { const c = [...document.querySelectorAll('#timeline .session')].find((s) => s.querySelector('.show-more')); const x = c.querySelector('.show-more'); return { id: c.dataset.id, n: x.textContent }; });
    const target = await p.evaluate((id) => { const s = buildSessions(S.events.values()).find((x) => x.id === id); s.frames = []; return buildRows(s)[1].t; }, hid.id);
    await p.evaluate((t) => rulerSeek(t, { final: true }), target); await sleep(150);
    ok(await p.evaluate((t) => [...document.querySelectorAll('#timeline .ev .t')].some((e) => e.textContent === fmtTimeS(t) && e.getClientRects().length), target), `C. a row folded away (${hid.n}) is brought out`);
    // every depth in a card, from above and from below
    const spots = await p.evaluate(() => { const n = RULER.rowT.length; return [0.62, 0.2, 0.51, 0.35, 0.74, 0.11].map((f) => RULER.rowT[Math.floor(n * f)] - 1); });
    let off = 0;
    for (const t of spots) { await p.evaluate((t) => rulerSeek(t, { final: true }), t); await sleep(250); if (!(await onTop(p)) || (await look(p)).at !== t) off++; }
    ok(!off, `C. wherever it goes, that row ends up right below the ruler (${spots.length - off}/${spots.length})`);
    await p.evaluate((t) => rulerSeek(t, { final: true }), target); await sleep(150);
    ok(await p.evaluate((id) => { render(); return !!document.querySelector('.show-more') && S.upTo.has(id); }, hid.id) && await p.evaluate((t) => [...document.querySelectorAll('#timeline .ev .t')].some((e) => e.textContent === fmtTimeS(t)), target), 'C. … and is still there after the next render');
  }

  // nothing the keyboard reaches hides behind the ruler
  await p.evaluate(() => scrollTo(0, 2400)); await sleep(100);
  await p.evaluate(() => { const l = $('#ruler').getBoundingClientRect().bottom, hs = [...document.querySelectorAll('#timeline .s-head')]; hs.filter((e) => e.getBoundingClientRect().bottom < l).pop().focus(); }); await sleep(150);
  ok(await p.evaluate(() => document.activeElement.classList.contains('s-head') && document.activeElement.getBoundingClientRect().top >= $('#ruler').getBoundingClientRect().bottom - 1), 'C. a control reached with Tab comes out below the ruler, not behind it');

  // … and reaching the ruler's own controls, stuck to the top, doesn't move the page
  const still = await p.evaluate(async () => { const out = []; for (const s of ['#rulerIn', '#rulerFit', '#rulerStrip']) { scrollTo(0, 2400); await new Promise((r) => setTimeout(r, 60)); $(s).focus(); await new Promise((r) => setTimeout(r, 60)); out.push(scrollY); } return out; });
  ok(still.every((y) => y === 2400), `C. focusing the ruler or its buttons while scrolled leaves the page where it is (${still})`);

  // ======================================================================= D. zoom and pan
  await show(p, longId);
  {
    const v = await look(p), b = await stripBox(p), px = Math.round(b.width * 0.7), t = v.a + ((px - 10) / (v.w - 20)) * (v.b - v.a);
    await p.mouse.move(b.x + px, b.y + 30);
    await p.keyboard.down('Control'); for (let i = 0; i < 4; i++) { await p.mouse.wheel(0, -120); await frame(p); } await p.keyboard.up('Control');
    const z = await look(p);
    ok(!z.fit && z.b - z.a < (v.b - v.a) * 0.7 && z.y === v.y, 'D. Ctrl+wheel zooms the strip, not the page');
    ok(Math.abs(xOf(z, t) - px) < 1.5, `D. what is under the pointer stays there (${(xOf(z, t) - px).toFixed(2)} px)`);
    await p.mouse.wheel(0, 300); await sleep(250);
    const w = await look(p);
    ok(w.y > v.y && Math.abs((w.b - w.a) - (z.b - z.a)) < 1, 'D. a plain wheel over the strip scrolls the page');
    await p.evaluate(() => scrollTo(0, 0)); await sleep(150);
    const z1 = await look(p), b1 = await stripBox(p);
    await p.mouse.move(b1.x + 300, b1.y + 30); await p.mouse.wheel(-200, 0); await frame(p);
    const pan = await look(p);
    ok(pan.a < z1.a && Math.abs((pan.b - pan.a) - (z1.b - z1.a)) < 1 && pan.at === z1.at, 'D. zoomed in, a sideways wheel pans; the playhead keeps its time');
    ok(await p.locator('#rulerRail').isVisible(), 'D. zoomed in, a rail shows which part is in view');
    const rb = await p.locator('#rulerThumb').boundingBox();
    await p.mouse.move(rb.x + rb.width / 2, rb.y + rb.height / 2); await p.mouse.down(); await p.mouse.move(rb.x + rb.width / 2 - 80, rb.y + rb.height / 2, { steps: 4 }); await p.mouse.up(); await frame(p);
    ok((await look(p)).a < pan.a, 'D. dragging the rail pans');
    await p.click('#rulerFit'); await frame(p);
    const f = await look(p);
    ok(f.fit && f.a === v.a && f.b === v.b && !(await p.locator('#rulerRail').isVisible()), 'D. Fit shows the whole span again');
    const off = await p.evaluate(() => [$('#rulerOut'), $('#rulerFit'), $('#rulerIn')].map((e) => e.getAttribute('aria-disabled')));
    ok(off[0] === 'true' && off[1] === 'true' && off[2] !== 'true', 'D. nothing to zoom out of: − and Fit say so');
    await p.click('#rulerIn'); await p.click('#rulerIn'); await frame(p);
    const i2 = await look(p);
    await p.click('#rulerOut'); await frame(p);
    const o1 = await look(p);
    ok(Math.abs((v.b - v.a) / (i2.b - i2.a) - 4) < 0.05 && Math.abs((v.b - v.a) / (o1.b - o1.a) - 2) < 0.05, 'D. + and − halve and double what is in view');
    for (let i = 0; i < 20; i++) await p.click('#rulerIn', { force: true });         // (past its end it only says it is off)
    const deep = await look(p);
    ok(clean(deep) && deep.b - deep.a >= 19_000 && await p.getAttribute('#rulerIn', 'aria-disabled') === 'true', `D. it stops at seconds (${deep.labels.map((l) => l.text).join(' | ')})`);
    // zoomed in, scrolling the Timeline keeps the playhead in view
    await p.mouse.move(700, 800); await p.mouse.wheel(0, 3000); await sleep(250);
    const far = await look(p);
    ok(far.at >= far.a && far.at <= far.b, 'D. zoomed in, the strip follows the playhead');
    await p.click('#rulerFit');
  }

  // ======================================================================= E. keyboard
  await show(p, longId);
  {
    const s = p.locator('#rulerStrip');
    ok(await s.getAttribute('role') === 'slider' && await s.getAttribute('tabindex') === '0' && (await p.locator('#rulerStrip [tabindex], #rulerStrip button').count()) === 0, 'E. the strip is one tab stop, a slider');
    ok(!!(await s.getAttribute('aria-label')), 'E. it has a name');
    await p.locator('#rulerFit').focus(); await p.keyboard.press('Tab');
    ok(await p.evaluate(() => document.activeElement.id === 'rulerStrip' && document.activeElement.matches(':focus-visible') && parseFloat(getComputedStyle(document.activeElement).outlineWidth) >= 2), 'E. Tab reaches it, with a visible focus ring');
    const key = async (k) => { await p.keyboard.press(k); await sleep(120); return look(p); };
    const v0 = await key('Home');
    ok(v0.at === v0.lo && v0.now === v0.min, 'E. Home: the first event');
    const [major, minor] = await p.evaluate(() => RULER.step);
    const r1 = await key('ArrowRight'), r2 = await key('ArrowRight'), l1 = await key('ArrowLeft');
    ok(r1.at > v0.at && r2.at - r1.at === minor * 1000 && l1.at === r1.at && r1.at % (minor * 1000) === 0, `E. Right / Left: one minor tick (${minor} s)`);
    const g1 = await key('PageUp'), g2 = await key('PageUp'), g3 = await key('PageDown');
    ok(g2.at - g1.at === major * 1000 && g3.at === g1.at, `E. Page Up / Page Down: one major tick (${major} s)`);
    ok(g1.now === Math.round((g1.at - g1.lo) / 1000) && g1.max === Math.round((g1.hi - g1.lo) / 1000), 'E. aria-valuenow / min / max follow');
    ok(g1.text.startsWith(g1.readout) && /typed|clicks|opened/.test(g1.text), `E. aria-valuetext reads well (“${g1.text}”)`);
    const e = await key('End');
    ok(e.at === e.hi && e.now === e.max && e.y === 0, 'E. End: the newest event');
    ok((await key('ArrowRight')).at === e.hi, 'E. no further than the end');
    const zi = await key('+'), zo = await key('-');
    ok(!zi.fit && zi.b - zi.a < (v0.b - v0.a) * 0.6 && zi.at === e.at && zo.fit, 'E. + and − zoom around the playhead');
    await key('='); await key('='); const z = await key('0');
    ok(z.fit, 'E. 0 fits');
    ok(await p.evaluate(() => document.activeElement.id === 'rulerStrip'), 'E. focus stays on it throughout');
    await s.screenshot({ path: path.join(SHOTS, 'focus-dark.png') });
  }

  // ======================================================================= G. reset: the open session is deleted
  {
    const gone = () => p.evaluate(() => ({ hidden: $('#ruler').hidden, labels: document.querySelectorAll('.ruler-label').length, d: [...document.querySelectorAll('#rulerStrip path')].map((e) => e.getAttribute('d') ?? '').join(''), t: RULER.t.length, at: RULER.at, text: $('#rulerNow').textContent }));
    const empty = (g) => g.hidden && !g.labels && !g.d && !g.t && g.at === null && !g.text;
    const id = await imported({ ...FX, name: 'Ruler delete' });
    await show(p, id);
    await p.click('#rulerIn');
    ok((await look(p)).labels.length > 0, 'G. setup: a session is open with its ruler zoomed in');
    const st = await p.evaluate((id) => { const r = fetch(`/api/sessions/${id}`, { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } }); return r.then((x) => x.status); }, id);
    await p.waitForFunction(() => !S.openSession, null, { timeout: 8000 }).catch(() => {});
    const g = await gone();
    ok(st === 200 && empty(g), `G. the open session deleted: no tick, lane or time of it stays ${JSON.stringify(g)}`);
    ok(await p.evaluate(() => { setView('timeline'); resetTimeline(); ingest([{ id: 'r1', time: new Date().toISOString(), kind: 'input', action: 'text', app: 'Slack', text: 'x' }]); render(); const on = !$('#ruler').hidden && RULER.fit; resetTimeline(); return on && $('#ruler').hidden; }), 'G. one single event is enough for a ruler; it starts fitted again, and resetTimeline clears it');

    // Load earlier activity
    await p.evaluate(() => {
      setView('timeline'); resetTimeline(); S.mode = 'day';
      const ev = (i, m) => ({ id: `e${i}`, time: new Date(Date.UTC(2026, 10, 19, 23, m)).toISOString(), kind: 'input', action: 'text', app: 'Slack', text: `t${i}` });
      ingest([ev(1, 40), ev(2, 50)]); render();
    });
    const before = await look(p);
    await p.evaluate(() => { ingest([{ id: 'e0', time: '2026-11-19T22:00:00.000Z', kind: 'input', action: 'text', app: 'Slack', text: 'older' }]); render(); });
    const after = await look(p);
    ok(after.lo === Date.parse('2026-11-19T22:00:00.000Z') && after.hi === before.hi && after.fit, 'G. earlier activity loaded: the ruler reaches back to it');

    // a new recording
    await show(p, longId);
    await p.evaluate(() => goLive());
    await p.click('#startBtn'); await p.fill('#sessionName', 'Ruler live');
    await p.evaluate(() => { window.__stale = []; const g = () => { if (recAction === 'start' && !$('#ruler').hidden) window.__stale.push(RULER.lo); if (recAction !== null || !S.status?.recording) requestAnimationFrame(g); }; g(); });
    await p.click('#startMenu [data-mode="all"]');
    await p.waitForFunction(() => S.status?.recording && !recAction, null, { timeout: 20000 });
    const started = await p.evaluate(() => Date.parse(S.status.session.started_at));
    await p.waitForFunction(() => !S.loading && S.events.size && !$('#ruler').hidden, null, { timeout: 20000 });
    const n = await look(p);
    ok(n.lo >= started - 1000 && !(await p.evaluate(() => window.__stale.length)), 'G. a new recording: the ruler starts again with it, nothing of before');
  }

  // ======================================================================= F. live
  {
    // the server's feed is stood in for from here, so what arrives and when is known; the recording is real
    let next = [];
    await p.route('**/api/feed**', (r) => { const list = r.request().url().includes('since=') ? next.splice(0) : []; r.fulfill({ json: list }); });
    await p.evaluate(() => {
      resetTimeline(); S.mode = 'live';
      window.__t0 = Date.now() - 30 * 60_000;
      const apps = ['slack.exe', 'chrome.exe', 'excel.exe'];
      ingest(Array.from({ length: 170 }, (_, i) => ({ id: `l${String(i).padStart(4, '0')}`, time: new Date(window.__t0 + i * 10_000).toISOString(), kind: 'input', action: 'text', app: apps[Math.floor(i / 8) % 3], text: `line ${i}` })));
      S.loading = false; render(); scrollTo(0, 0);
    });
    await sleep(200);
    const v = await look(p);
    ok(v.hi >= Date.now() - 5000 && v.fit, 'F. while recording, the ruler runs up to now');
    const arrive = async (i, text) => { next = [{ id: `n${String(i).padStart(4, '0')}`, time: new Date().toISOString(), kind: 'input', action: 'text', app: 'slack.exe', text }]; await p.evaluate(() => poll()); await sleep(120); };
    // looking at something earlier, zoomed in: nothing moves
    const mid = v.lo + (v.hi - v.lo) * 0.45;
    await p.evaluate((t) => { rulerSeek(t, { final: true }); rulerZoom(4, RULER.at); }, mid); await sleep(150);
    const s0 = await look(p);
    await arrive(1, 'new one');
    const s1 = await look(p);
    ok(s1.hi > s0.hi && s1.a === s0.a && s1.b === s0.b && s1.at === s0.at && s1.top === s0.top, `F. new activity extends it; the view, the playhead and the row on top stay (${s0.top} → ${s1.top})`);
    ok(await p.locator('#newPill').isVisible() && await p.evaluate(() => { const r = $('#newPill').getBoundingClientRect(), q = $('#ruler').getBoundingClientRect(); return r.top >= q.bottom; }), 'F. the “new events” pill shows below the ruler, not over it');
    ok(await p.evaluate(() => RULER.t.at(-1) > RULER.hi - 60_000), 'F. what has arrived is in the lane before the Timeline shows it');
    await p.evaluate(() => rulerSeek(RULER.hi, { final: true })); await sleep(150);
    ok(await p.evaluate(() => document.querySelector('#timeline .ev .q')?.textContent.includes('new one')), 'F. going to the live end brings the new rows in');
    // near the top of the page the Timeline takes new rows at once: what was gone to stays where it is
    await p.evaluate(() => { const r = [...document.querySelectorAll('#timeline .ev')][3]; rulerSeek(RULER.info.get(r).t, { final: true }); }); await sleep(100);
    const p0 = await p.evaluate(() => ({ y: scrollY, top: RULER.hold.el.getBoundingClientRect().top, text: RULER.hold.el.textContent, at: RULER.at }));
    await p.evaluate(() => {                                               // (what poll() does when the page is near its top)
      ingest([{ id: 'n0001b', time: new Date().toISOString(), kind: 'input', action: 'text', app: 'slack.exe', text: 'in between' }]); keepPlace(render);
    }); await sleep(100);
    const p1 = await p.evaluate(() => ({ top: RULER.hold?.el.getBoundingClientRect().top, text: RULER.hold?.el.textContent, at: RULER.at, in: [...document.querySelectorAll('#timeline .q')].some((q) => q.textContent.includes('in between')) }));
    ok(p1.in && p1.text === p0.text && Math.abs(p1.top - p0.top) <= 1 && p1.at === p0.at, `F. new rows above it don't move the row that was gone to (${p0.top.toFixed(0)} → ${p1.top?.toFixed(0)})`);
    await p.evaluate(() => rulerSeek(RULER.hi, { final: true })); await sleep(150);
    // at the live end, zoomed in: it follows
    const e0 = await look(p);
    await arrive(2, 'and another');
    const e1 = await look(p);
    ok(e1.b > e0.b && Math.abs(e1.b - e1.hi) < 1500 && Math.abs((e1.b - e1.a) - (e0.b - e0.a)) < 5 && e1.y === 0, 'F. at the live end, zoomed in: the strip follows');
    ok(await p.evaluate(() => document.querySelector('#timeline .ev .q')?.textContent.includes('and another')), 'F. … and so does the Timeline');
    await p.unroute('**/api/feed**');
    await p.click('#stopBtn'); await p.waitForFunction(() => S.status && !S.status.recording && !recAction, null, { timeout: 30000 });
  }

  // ======================================================================= H. 20,000 events
  {
    const id = await imported(session('Ruler 20k', '2026-11-18T22:00:00.000Z', 20_000, 3, { run: 40 }));
    await show(p, id);
    const m = await p.evaluate(async () => {
      const best = (fn) => { const xs = []; for (let i = 0; i < 5; i++) { const t = performance.now(); fn(); void $('#ruler').offsetHeight; xs.push(performance.now() - t); } return Math.round(Math.max(...xs) * 10) / 10; };
      const all = performance.now(); render(); const full = Math.round(performance.now() - all);
      const ss = buildSessions(S.events.values()); for (const s of ss) { if (!s.gap) { s.frames = []; s.rows = buildRows(s); } }
      return { n: S.events.size, elements: $('#ruler').querySelectorAll('*').length, load: best(() => rulerLoad(ss, '')), draw: best(() => rulerDraw()), sync: best(() => rulerSync()), full,
        d: Math.max(...[...document.querySelectorAll('#rulerStrip path')].map((e) => (e.getAttribute('d') ?? '').length)) };
    });
    ok(m.n === 20_000 && m.elements <= BUDGET.elements, `H. 20,000 events: ${m.elements} elements in the ruler (budget ${BUDGET.elements}; longest path ${m.d} characters)`);
    ok(m.load + m.draw + m.sync <= BUDGET.rulerMs, `H. ruler for 20,000 events: load ${m.load} ms, draw ${m.draw} ms, scroll sync ${m.sync} ms (budget ${BUDGET.rulerMs} ms together; the whole Timeline renders in ${m.full} ms)`);
    ok(clean(await look(p)), 'H. labels still clean');
    await p.screenshot({ path: path.join(SHOTS, 'long-20k-dark.png') });
  }

  // ======================================================================= I. craft: contrast, 390 px, motion
  {
    const id = await imported({ ...FX, name: 'Ruler two-sided' });
    await p.evaluate(() => loadSessions());                                // (the id of the one deleted above: it is back)
    await show(p, id);
    for (const mode of ['dark', 'light']) {
      await p.evaluate((m) => { localStorage.setItem('sp.theme', m); applyTheme(); }, mode); await sleep(450);
      await installContrast(p);
      const b = await stripBox(p); await p.mouse.move(b.x + b.width * 0.3, b.y + 30); await frame(p);
      const c = await p.evaluate(() => {
        const cv = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }), cx = cv.getContext('2d', { willReadFrequently: true });
        const rgba = (s) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = s; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
        const text = {}, marks = {};
        for (const e of $('#ruler').querySelectorAll('*')) {
          if (!e.getClientRects().length || e.closest('.sr-only') || ![...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) continue;
          const bg = WCAG.bgOf(e), k = e.id || e.className; text[k] = Math.min(text[k] ?? 99, WCAG.ratio(WCAG.over(rgba(getComputedStyle(e).color), bg), bg));
        }
        const bg = WCAG.bgOf($('#rulerStrip'));
        for (const e of document.querySelectorAll('#rulerStrip .ruler-lane')) if (e.getAttribute('d')) marks[e.dataset.kind] = WCAG.ratio(WCAG.over(rgba(getComputedStyle(e).fill), bg), bg);
        marks.head = WCAG.ratio(rgba(getComputedStyle($('#rulerHead')).backgroundColor), bg);
        return { text, marks };
      });
      const low = [...Object.entries(c.text).filter(([, r]) => r < 4.5), ...Object.entries(c.marks).filter(([, r]) => r < 3)];
      ok(Object.keys(c.text).length >= 5 && Object.keys(c.marks).length >= 5 && !low.length, `I. ${mode}: text 4.5:1, marks 3:1 (lowest ${Math.min(...Object.values(c.text)).toFixed(2)} and ${Math.min(...Object.values(c.marks)).toFixed(2)}) ${JSON.stringify(low)}`);
      await p.screenshot({ path: path.join(SHOTS, `${mode}.png`) });
      await p.mouse.move(2, 2);
    }
    const m = await open({ width: 390, height: 844, hasTouch: true, isMobile: true, reducedMotion: 'reduce' });
    await show(m, longId);
    const v = await look(m);
    ok(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'I. 390 px: no sideways scrolling');
    ok(v.labels.length >= 3 && clean(v) && await m.evaluate(() => $('#ruler').offsetHeight <= 130), `I. 390 px: a compact ruler (${v.labels.map((l) => l.text).join(' | ')})`);
    const b = await stripBox(m);
    await m.touchscreen.tap(b.x + b.width * 0.5, b.y + 30); await sleep(250);
    const t = await look(m);
    ok(Math.abs(xOf(t, t.at) - b.width * 0.5) < 2 && t.y > 0, 'I. 390 px: a tap seeks');
    // fingers: down the strip scrolls the page (and doesn't seek); along it moves the playhead
    const cdp = await m.context().newCDPSession(m), y = b.y + 30;
    const swipe = async (dx, dy) => { const q = await stripBox(m), x0 = q.x + 200, y0 = q.y + 30; await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0 }] });
      for (let i = 1; i <= 8; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 + (dx * i) / 8, y: y0 + (dy * i) / 8 }] }); await sleep(20); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(400); };
    await m.evaluate(() => rulerSeek(RULER.hi, { final: true })); await sleep(150);
    await swipe(0, -100);
    const sc = await look(m);
    ok(y > 0 && sc.y > 40 && !(await m.evaluate(() => RULER.hold)), `I. 390 px: a finger moving up from the strip scrolls the page (${sc.y} px), it doesn't seek`);
    await swipe(-120, 0);
    const dr = await look(m);
    ok(dr.at < sc.at && Math.abs(xOf(dr, dr.at) - 80) < 4, 'I. 390 px: a finger along the strip moves the playhead');
    ok(await onTop(m), 'I. 390 px: … and the row it went to is on top, brought out of its card');
    const sizes = await m.evaluate(() => ['#rulerIn', '#rulerOut', '#rulerFit'].map((s) => { const r = $(s).getBoundingClientRect(); return Math.min(r.width, r.height); }));
    ok(sizes.every((s) => s >= 32), `I. 390 px: buttons big enough to touch (${sizes})`);
    await m.locator('#rulerIn').tap(); await sleep(150);
    ok(await onTop(m) && (await look(m)).at === dr.at, 'I. 390 px: tapping + leaves the Timeline and the playhead alone');
    ok(!(await look(m)).fit && clean(await look(m)), 'I. 390 px: + zooms');
    await m.screenshot({ path: path.join(SHOTS, 'mobile-390-zoomed.png') });
    await m.locator('#rulerFit').tap(); await m.evaluate(() => scrollTo(0, 0)); await sleep(150);
    await m.screenshot({ path: path.join(SHOTS, 'mobile-390.png') });
    ok(await m.evaluate(() => [...$('#ruler').querySelectorAll('*')].every((e) => { const s = getComputedStyle(e); return s.animationName === 'none' && s.transitionDuration.split(',').every((d) => parseFloat(d) < 0.02); })), 'I. reduced motion: nothing in it animates');
    await m.context().close();
  }
  // The UI regression leaves the (sticky) ruler out of pictures of other things, so this is what notices it lying across one:
  // wherever a menu, drawer or dialog overlaps the stuck ruler, the ruler is never the one on top.
  {
    const q = await open();
    await show(q, longId);
    await q.evaluate(() => scrollTo(0, 900)); await sleep(250);
    const over = (sel) => q.evaluate((s) => {
      const r = $('#ruler').getBoundingClientRect(), o = document.querySelector(s).getBoundingClientRect();
      const x0 = Math.max(r.left, o.left), x1 = Math.min(r.right, o.right), y0 = Math.max(r.top, o.top), y1 = Math.min(r.bottom, o.bottom);
      if (x1 - x0 < 20 || y1 - y0 < 10) return { overlap: false };
      let points = 0, ruler = 0;
      for (let i = 1; i < 12; i++) for (let j = 1; j < 6; j++) { points++; if (document.elementFromPoint(x0 + ((x1 - x0) * i) / 12, y0 + ((y1 - y0) * j) / 6)?.closest('#ruler')) ruler++; }
      return { overlap: true, points, ruler };
    }, sel);
    for (const [what, sel, show_] of [
      ['the Record menu', '#startMenu', () => openMenu()],
      ['the Ask AI drawer', '#ask', () => { closeMenu(); openDrawer('#ask'); }],
      ['the Settings dialog', '.picker-scrim:not([hidden])', () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); $('#settingsBtn').click(); }],
    ]) {
      await q.evaluate(show_); await sleep(500);
      const o = await over(sel);
      ok(o.overlap && o.ruler === 0, `I. ${what} lies over the stuck ruler, never under it (${JSON.stringify(o)})`);
    }
    await q.context().close();
  }
  ok(!errors.length, `I. no page or console errors ${JSON.stringify(errors.slice(0, 3))}`);
} catch (e) { ok(false, `the suite ran to the end: ${e.stack.split('\n').slice(0, 4).join(' ')}`); }
finally { for (const c of cleanups.reverse()) await Promise.race([Promise.resolve(c()).catch(() => {}), sleep(6000)]); }
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
