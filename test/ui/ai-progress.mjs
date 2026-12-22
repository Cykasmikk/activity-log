// What the pages say while the AI is working: a page that waits for it must never look as if nothing were happening.
// The real server with its screen reader on, and a model that answers only when the test lets it.
//   node test/ui/ai-progress.mjs [folder for screenshots]      (needs Chromium: npx playwright-core install chromium-headless-shell)
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessShell } from '../lib/browser.mjs';
import { installContrast } from '../lib/contrast.mjs';
import { fakeAnswer } from '../lib/fake-ai.mjs';
import { startWebServer } from '../lib/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHOTS = path.resolve(process.argv[2] ?? path.join(ROOT, 'test', '.out', 'ai-progress'));
fs.mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanups = [];

const held = [];
let open = false;
const LOOK = { app: 'Chrome', window: 'Gemini', vm: null, url: null, confidence: 0.9, seen: null, incoming: [],
  actions: [{ type: 'click', target: 'New chat', role: 'button', point: [100, 100], confidence: 0.9 }] };
const model = http.createServer(async (rq, rs) => {
  let b = ''; for await (const c of rq) b += c;
  const send = (x) => { rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(x)); };
  if (rq.url === '/v1/models') return send({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] });
  if (!open) await new Promise((r) => held.push(r));
  const m = JSON.parse(b || '{}').messages ?? [], user = m.find((x) => x.role === 'user')?.content;
  send({ choices: [{ message: { role: 'assistant', content: JSON.stringify(Array.isArray(user) ? LOOK : fakeAnswer(m.find((x) => x.role === 'system')?.content ?? '', user)) } }] });
});
try {
  await new Promise((r) => model.listen(0, '127.0.0.1', r));
  const letGo = () => { open = true; held.splice(0).forEach((r) => r()); };
  cleanups.push(() => { letGo(); model.closeAllConnections(); model.close(); });
  const { port } = await startWebServer({ name: 'ai-progress', env: { AI_BASE_URL: `http://127.0.0.1:${model.address().port}/v1`, AI_MODEL: 'fake-model' }, cleanups });
  const base = `http://127.0.0.1:${port}/`;
  const browser = await chromium.launch({ executablePath: headlessShell() });
  cleanups.push(() => browser.close());
  const p = await (await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark' })).newPage();
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(base);
  await p.waitForFunction(() => S.status?.reachable !== undefined && !S.loading);
  const jpeg = (n) => p.evaluate((n) => { const c = document.createElement('canvas'); c.width = 640; c.height = 400; const g = c.getContext('2d'); g.fillStyle = `hsl(${n * 70} 60% 50%)`; g.fillRect(0, 0, 640, 400); g.fillStyle = '#fff'; g.font = '40px sans-serif'; g.fillText(`Page ${n}`, 40, 80); return c.toDataURL('image/jpeg').split(',')[1]; }, n);
  const shot = async (n) => (await fetch(`${base}api/capture`, { method: 'POST', headers: { 'content-type': 'image/jpeg', 'x-sp-viewer': '1', 'x-al-title': 'Browser%20tab' }, body: Buffer.from(await jpeg(n), 'base64') })).status;
  const rec = (action) => fetch(`${base}api/recording`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sp-viewer': '1' }, body: JSON.stringify({ action, scope: 'all', screenshots: true }) });
  const refresh = () => p.evaluate(() => refreshStatus());
  const view = async (v) => { await p.evaluate((x) => setView(x), v); await sleep(250); };
  const banner = () => p.evaluate(() => { const b = $('#procBanner'), r = b.querySelector('.spin-ring'); return { shown: !b.hidden && !!b.offsetParent, stage: b.dataset.stage ?? null, text: $('#procText').textContent, side: $('#procSide').textContent,
    ring: r.offsetWidth > 0, turns: getComputedStyle(r).animationName, live: b.getAttribute('aria-live') }; });

  await view('actions');
  ok(!(await banner()).shown, 'not recording: no banner');
  await rec('start'); await refresh(); await sleep(300);
  let b = await banner();
  ok(b.shown && b.stage === 'idle' && !b.ring && /has read everything so far/.test(b.text), `recording, nothing to read yet: it says so, without a spinner (${JSON.stringify(b)})`);

  for (const n of [1, 2, 3]) { await shot(n); await sleep(n === 1 ? 3600 : 100); }
  await refresh();
  await p.evaluate(() => loadActions()); await sleep(200);
  b = await banner();
  ok(b.shown && b.stage === 'busy' && b.ring && b.turns === 'al-turn' && /reading your screen/.test(b.text) && /^\d pictures? left$/.test(b.side), `recording, the AI reads: a turning spinner and how many are left, no invented time (${JSON.stringify(b)})`);
  ok(b.live === 'off', 'the busy banner is not read out at every change');
  const empty = () => p.evaluate(() => { const e = document.querySelector('#actionList .empty-state'); return e && { title: e.querySelector('h3').textContent, ring: !!e.querySelector('.spin-ring'), same: e === window.__e, set: !!(window.__e = e) }; });
  let e = await empty();
  ok(e?.title === 'Reading your screen…' && e.ring, `Actions, still empty: “${e?.title}” with a spinner, not “No actions”`);
  await p.evaluate(() => loadActions()); await sleep(200);
  ok((await empty())?.same, 'a poll leaves that spinner alone (it doesn\'t start over)');
  await p.screenshot({ path: path.join(SHOTS, 'progress-actions-dark.png') });
  for (const v of ['timeline', 'engagement', 'summary']) { await view(v); b = await banner(); ok(b.shown && b.stage === 'busy', `${v}: the banner shows there too`); }
  for (const v of ['sessions']) { await view(v); ok(!(await banner()).shown, `${v}: no recording banner`); }
  await view('engagement'); await p.screenshot({ path: path.join(SHOTS, 'progress-engagement-dark.png') });

  await installContrast(p);
  const cr = await p.evaluate(() => { const out = {}; for (const t of ['dark', 'light']) { document.documentElement.dataset.theme = t; const x = document.createElement('i'); x.style.color = 'var(--seaglass-wash)'; document.body.append(x); const bg = getComputedStyle(x).color; x.remove();
    out[t] = { text: WCAG.cssRatio(getComputedStyle($('#procText')).color, bg), side: WCAG.cssRatio(getComputedStyle($('#procSide')).color, bg), ring: WCAG.cssRatio(getComputedStyle($('#procBanner .spin-ring')).borderTopColor, bg) }; } return out; });
  ok(['dark', 'light'].every((t) => cr[t].text >= 4.5 && cr[t].side >= 4.5 && cr[t].ring >= 3), `contrast: words 4.5:1, spinner 3:1, dark and light (${JSON.stringify(cr)})`);
  await view('actions'); await p.screenshot({ path: path.join(SHOTS, 'progress-actions-light.png') });
  await p.setViewportSize({ width: 390, height: 844 }); await sleep(200);
  const wide = await p.evaluate(() => { const own = document.documentElement.scrollWidth, b = $('#procBanner').getBoundingClientRect(); const out = [...document.querySelectorAll('body *')].filter((e) => e.checkVisibility() && e.getBoundingClientRect().right > innerWidth + 1).slice(0, 6).map((e) => `${e.id || e.className}:${Math.round(e.getBoundingClientRect().right)}`); return { own, inner: innerWidth, banner: Math.round(b.right), out }; });
  ok(wide.own <= wide.inner, `390 px: no sideways scrolling (${JSON.stringify(wide)})`);
  ok(await p.evaluate(() => { const r = $('#stopBtn').getBoundingClientRect(); return r.width > 20 && r.right <= innerWidth; }), '390 px: Stop is on the screen, however long the recording label');
  await p.screenshot({ path: path.join(SHOTS, 'progress-actions-390.png') });
  await p.setViewportSize({ width: 1360, height: 900 });
  await p.emulateMedia({ reducedMotion: 'reduce' });
  ok((await banner()).turns === 'none', 'reduced motion: the spinner stands still');
  await p.emulateMedia({ reducedMotion: 'no-preference' });
  const eta = await p.evaluate(() => { const k = S.status, at = (r) => { S.status = { ...k, reader: { ...k.reader, looking: true, waiting: true, ...r } }; renderProcessing(); return $('#procSide').textContent; };
    const out = [at({ looks: 3, busyMs: 108_000, queued: 3, look_ms: 10_000 }), at({ looks: 3, busyMs: 108_000, queued: 0, look_ms: 30_000 })]; S.status = k; renderProcessing(); return out; });
  ok(eta[0] === '4 pictures left · about 2 min' && eta[1] === '1 picture left · under a minute', `the time left comes from how long the looks so far took (${eta.join(' | ')})`);
  const off = await p.evaluate(() => { const k = S.status, at = (ai, r) => { S.status = { ...k, ai, reader: { ...k.reader, looking: false, waiting: false, ...r } }; renderProcessing(); return [$('#procBanner').dataset.stage, $('#procText').textContent, $('#procBanner').getAttribute('aria-live')]; };
    const out = [at({ ...k.ai, up: false }), at(null)]; S.status = k; renderProcessing(); return out; });
  ok(off[0][0] === 'off' && /Can’t reach the AI model/.test(off[0][1]) && off[1][0] === 'off' && /No AI model is connected/.test(off[1][1]) && off[0][2] === 'polite', `the model can't be reached, or there is none: said plainly, and read out (${JSON.stringify(off)})`);

  // still recording: what the AI names and finds a while after the picture was taken reaches the open page by itself
  await view('timeline');
  const apps = () => p.evaluate(() => [...document.querySelectorAll('#apps .a-name')].map((x) => x.textContent));
  ok((await apps()).join() === 'Shared screen', `before the AI has looked: Applications says what is known (${await apps()})`);
  held.shift()?.();
  const named = await p.waitForFunction(() => [...document.querySelectorAll('#apps .a-name')].some((x) => x.textContent === 'Chrome – Gemini'), null, { timeout: 15000 }).then(() => true, () => false);
  ok(named, `recording: Applications says “Chrome – Gemini” once the AI has looked, without a reload (${await apps()})`);
  ok(await p.evaluate(() => [...S.events.values()].some((e) => e.action === 'click') && /New chat/.test($('#timeline').textContent)), 'recording: the click it found, older than the newest picture, is on the Timeline');
  ok(await p.evaluate(() => S.status.recording), 'setup: still recording');
  await p.screenshot({ path: path.join(SHOTS, 'apps-named-dark.png') });
  ok(await p.evaluate(() => pageOf('Pay\u202eroll \u2066x\u2069 - Google Chrome')) === 'Payroll x', 'a page title can\'t turn the words after it round');

  // reading further down while the next answer comes in: what is focused and selected stays, the pill says there is more
  for (let i = 0; i < 40 && !held.length; i++) await sleep(250);
  await p.setViewportSize({ width: 1360, height: 420 });
  await p.evaluate(() => { window.scrollTo(0, 420); const b = [...document.querySelectorAll('#timeline button')].at(-1); b.focus({ preventScroll: true }); window.__kept = b; getSelection().selectAllChildren([...document.querySelectorAll('#timeline .s-title')].at(-1)); });
  const low = await p.evaluate(() => ({ y: scrollY, sel: String(getSelection()), done: S.status.reader.done }));
  ok(low.y > 250 && low.sel.length > 0 && held.length > 0, `setup: scrolled down, something focused and selected, an answer on its way (${JSON.stringify(low)})`);
  held.shift()?.();
  await p.waitForFunction((n) => S.status.reader?.done > n, low.done, { timeout: 15000 }); await sleep(800);
  const kept = await p.evaluate(() => ({ focus: document.activeElement === window.__kept, sel: String(getSelection()), pill: !$('#newPill').hidden, n: +$('#newCount').textContent }));
  ok(kept.focus && kept.sel === low.sel && kept.pill && kept.n > 0, `scrolled down: an answer leaves focus and selection alone and shows the pill (${JSON.stringify(kept)})`);
  await p.evaluate(() => window.scrollTo(0, 0)); await sleep(300);
  ok(await p.evaluate(() => $('#newPill').hidden && !$('#timeline').textContent.includes('Shared screen')), 'back at the top: it is all there, named');
  await p.setViewportSize({ width: 1360, height: 900 });
  await shot(5); await sleep(3600);

  await view('actions');
  await rec('stop'); await refresh(); await sleep(2300);
  b = await banner();
  ok(b.shown && b.stage === 'reading' && b.ring && /^0:0[1-9]$/.test(b.side), `after Stop: the spinner, and the time it has been going (${JSON.stringify(b)})`);
  letGo();
  const done = await p.waitForFunction(() => { if (!S.statusBusy) refreshStatus(); return S.status?.processing == null && $('#procBanner').hidden && document.querySelectorAll('#actionList .act, #actionList li:not(.day):not(.empty-state)').length > 0; }, null, { timeout: 30000, polling: 500 }).then(() => true, () => false);
  ok(done, 'the model answers: the actions appear by themselves and the banner goes');
  await view('timeline');
  const all = await p.waitForFunction(() => [...document.querySelectorAll('#apps .a-name')].map((x) => x.textContent).join() === 'Chrome – Gemini', null, { timeout: 10000 }).then(() => true, () => false);
  ok(all, `finished: no “Shared screen” and no “Browser tab” left (${await apps()})`);
  ok(await p.evaluate(() => { const b = document.querySelector('#apps button'); b.click(); const on = S.app === 'Chrome' && !$('#focusNote').hidden && /New chat/.test($('#timeline').textContent); document.querySelector('#apps button').click(); return on && !S.app; }), 'the row still filters by its application, and clears');
  ok(!errors.length, `no page errors ${JSON.stringify(errors.slice(0, 3))}`);
} catch (e) { ok(false, `the suite ran to the end: ${e.stack.split('\n').slice(0, 4).join(' ')}`); }
finally { for (const c of cleanups.reverse()) await Promise.race([Promise.resolve(c()).catch(() => {}), sleep(6000)]); }
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
