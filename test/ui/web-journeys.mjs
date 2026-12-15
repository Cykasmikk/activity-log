// Core UI journeys on the web container, ported from the suites that used to run only against the Windows app's
// demo data (test/ui/shoot, actions-test, sessions-test, sessopen, fallback, help-test, menushot and
// test/flavours/windows-pwa at tag archive/multi-flavour). Data is seeded the way a user gets it in: a shared
// screen (a canvas instead of the browser's share dialog) and session files imported through the public API.
// Each check names the suite it came from in [brackets].
// Usage: node test/ui/web-journeys.mjs
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessShell, fullChromium } from '../lib/browser.mjs';
import { startFakeAi } from '../lib/fake-ai.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'test', '.out', 'web-journeys');
fs.mkdirSync(OUT, { recursive: true });

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const cleanups = [];
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) return null; await sleep(200); } };

const port = await freePort();
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'al-journeys-'));
const srv = spawn(process.execPath, ['web/server.mjs'], { cwd: ROOT,
  env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_NO_WARNINGS: '1', AL_DATA: data, AL_PORT: String(port), LOG_LEVEL: 'warn', AI_VISION: '0' } });
let srvLog = ''; srv.stdout.on('data', (d) => { srvLog += d; }); srv.stderr.on('data', (d) => { srvLog += d; });
cleanups.push(async () => { await new Promise((r) => { if (srv.exitCode != null) return r(); srv.once('exit', r); srv.kill('SIGTERM'); setTimeout(() => srv.kill('SIGKILL'), 5000); }); fs.rmSync(data, { recursive: true, force: true }); });
const BASE = `http://localhost:${port}/`;
if (!(await until(async () => (await fetch(`http://127.0.0.1:${port}/readyz`)).ok, 20000))) throw new Error(`web/server.mjs didn't become ready:\n${srvLog}`);
const fake = await startFakeAi();
cleanups.push(() => fake.close());
const browser = await chromium.launch({ executablePath: headlessShell() });
cleanups.push(() => browser.close());

const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark', acceptDownloads: true, locale: 'en-AU', timezoneId: 'Australia/Sydney' });
const p = await ctx.newPage();
const errors = [];
p.on('pageerror', (e) => errors.push(e.message));
p.on('console', (m) => { if (m.type() === 'error' && !/status of 40[049]|status of 503/.test(m.text())) errors.push(m.text()); });
p.on('dialog', (d) => d.accept());                                     // Delete's confirm()
await p.addInitScript(() => {
  window.__draw = (text) => {
    const c = window.__canvas ??= Object.assign(document.createElement('canvas'), { width: 800, height: 450 });
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 800, 450); x.fillStyle = '#000'; x.font = '44px sans-serif'; x.fillText(text, 40, 200);
  };
  navigator.mediaDevices.getDisplayMedia = async () => { window.__draw(`Case notes ${Date.now()}`); return (window.__stream = window.__canvas.captureStream(5)); };
});
const ready = () => p.waitForFunction(() => typeof S !== 'undefined' && S.status?.features && !recAction, null, { timeout: 20000 });
const api = (u, init) => p.evaluate(([u, i]) => fetch(u, i).then(async (r) => ({ status: r.status, j: await r.json().catch(() => null) })), [u, init ?? {}]);
const post = (u, body) => api(u, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify(body) });
const view = async (v) => { await p.click(`#viewSeg [data-view="${v}"]`); await p.waitForFunction((x) => S.view === x, v); };
const sessions = async () => (await api('/api/sessions')).j.sessions;
const row = (name) => p.locator('.sess').filter({ has: p.locator('.nm', { hasText: new RegExp(`^${name}$`) }) });
const recText = () => p.textContent('#recText');
const screens = async () => ((await api('/api/feed?start=2000-01-01T00:00:00Z&limit=500')).j ?? []).filter((e) => e.kind === 'screen');

// A session with Chrome and Claude steps, as a file someone shared (from sessopen.mjs).
const T = (m, s = 0) => `2026-11-19T23:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}Z`;
const CATS = { format: 'activity-log-session', name: 'cats', started_at: T(17), ended_at: T(36), scope: { only_apps: ['chrome', 'Claude'] }, typing: true, actions: [
  { time: T(18), app: 'Chrome', action: 'switched_app', summary: 'Switched to Chrome' },
  { time: T(18, 5), app: 'Chrome', action: 'navigated', url: 'https://www.google.com/', target: 'google.com', summary: 'Navigated to google.com' },
  { time: T(19), app: 'Chrome', action: 'clicked', target: 'Search', count: 3, summary: "Clicked 'Search' (3×)" },
  { time: T(20), app: 'Chrome', action: 'typed', text: 'cats', summary: "Typed 'cats'" },
  { time: T(22), action: 'switched_away', summary: 'Switched to an app that isn’t recorded' },
  { time: T(25), app: 'Claude', action: 'switched_app', summary: 'Switched to Claude' },
  { time: T(25, 10), app: 'Claude', action: 'viewed', target: 'Timesheet webform automation', summary: "Viewed 'Timesheet webform automation'" },
  { time: T(26), app: 'Claude', action: 'typed', text: 'good work', summary: "Typed 'good work'" },
  { time: T(27), app: 'Claude', action: 'ai_reply', text: 'Thanks. Here is where things stand.', summary: "Claude replied: 'Thanks.'" },
] };

try {
  await p.goto(`${BASE}?view=sessions`);
  await ready();
  // ======================================================================= A. boot
  ok(await p.evaluate(() => !document.querySelector('#sessionsView').hidden), '[windows-pwa] ?view=sessions opens Sessions');
  await p.goto(BASE); await p.evaluate(() => localStorage.clear()); await p.goto(BASE); await ready();
  ok((await p.evaluate(() => S.status.features.ask)) === false && await p.isHidden('#askBtn') && await p.isHidden('.ask-only'), '[windows-pwa] no AI model: Ask off, Ask button and A-shortcut hint hidden');
  await p.keyboard.press('a'); await sleep(300);
  ok(!(await p.evaluate(() => document.querySelector('#ask').classList.contains('open'))), '[windows-pwa] no AI model: pressing A does nothing');

  // ======================================================================= B. start menu and the storage guide
  {
    await p.click('#startBtn');
    ok(await p.locator('#startMenu').isVisible(), '[shoot] start menu opens');
    ok(!(await p.getByText('Chrome only').count()), '[shoot] no "Chrome only" option in the menu');
    const onLine = await p.evaluate(() => { const q = document.querySelector('#startMenu .help-q').getBoundingClientRect(), t = document.querySelector('#startMenu .help-q').parentElement.getBoundingClientRect(); return Math.abs(q.top - t.top) < 6; });
    ok(onLine, '[menushot] the ? sits on the title line');
    const before = await p.isChecked('#shotsOpt');
    await p.click('#startMenu .help-q');
    await p.waitForSelector('#helpScrim:not([hidden])');
    ok(await p.isChecked('#shotsOpt') === before, '[help-test] Start menu ? opens the guide without ticking the option');
    const guide = await p.textContent('#helpScrim');
    ok(/\d+–\d+ MB/.test(guide) && /\d+–\d+ KB/.test(guide), '[help-test] the guide shows per-hour figures');
    await p.keyboard.press('Escape'); await p.waitForSelector('#helpScrim', { state: 'hidden' });
    ok(true, '[help-test] Escape closes the guide');
    if (await p.locator('#startMenu').isVisible()) await p.keyboard.press('Escape');
    ok(!(await p.locator('#startMenu').isVisible()), '[shoot] Esc closes the menu');
    await p.click('#startBtn'); await p.click('h1, .brand');
    ok(!(await p.locator('#startMenu').isVisible()), '[shoot] an outside click closes the menu');

    await p.click('#settingsBtn'); await p.waitForSelector('#settingsScrim:not([hidden])');
    await p.click('#tabStorage');
    await p.click('#setBrowser [data-help="storage"]'); await p.waitForSelector('#helpScrim:not([hidden])');
    await p.keyboard.press('Escape'); await sleep(200);
    ok(await p.isHidden('#helpScrim') && !(await p.isHidden('#settingsScrim')), '[help-test] Escape on the guide over Settings closes only the guide');
    await p.keyboard.press('Escape'); await p.waitForSelector('#settingsScrim', { state: 'hidden' });
    ok(true, '[settings-test] Escape closes Settings');
  }

  // ======================================================================= C. record a shared screen, stop, the session it leaves
  let recId;
  {
    ok(await p.isVisible('#startBtn') && await p.isHidden('#stopBtn'), '[shoot] not recording: Start shown, Stop hidden');
    await p.click('#startBtn');
    ok(await p.locator('#sessionName').isVisible(), '[sessions-test] session name field in the start menu');
    await p.fill('#sessionName', 'Job applications');
    await p.check('#shotsOpt');
    await p.click('#startMenu [data-mode="all"]');
    await p.waitForFunction(() => /Job applications/.test(document.querySelector('#recText').textContent), null, { timeout: 15000 });
    ok(true, `[sessions-test] the pill shows the session name: ${await recText()}`);
    ok(await p.isVisible('#stopBtn') && !(await p.isVisible('#startBtn')), '[shoot] while recording: Stop shown, Start hidden');
    recId = (await api('/api/status')).j.session?.id;
    ok(!!(await until(async () => (await screens()).length >= 1)), 'recording: the first picture arrives');
    await p.evaluate(() => window.__draw('Second page of the form'));
    ok(!!(await until(async () => (await screens()).length >= 2)), 'recording: a change on the shared screen sends another picture');
    const cur = await api('/api/sessions').then((r) => r.j.sessions.find((x) => x.id === r.j.current));
    ok(cur?.screenshots === true, `[sessopen] Start with "Keep screenshots" marks the session (${JSON.stringify(cur?.screenshots)})`);
    await view('sessions'); await p.waitForSelector('.sess');
    ok(await row('Job applications').locator('.badge-rec').count() === 1, '[sessions-test] the running session is marked Recording');
    ok(await row('Job applications').locator('.sess-tools button[title^="Delete"]').count() === 0, '[sessions-test] the running session cannot be deleted');
    await p.click('#stopBtn');
    const stopping = await recText();
    ok(/^Stopping/.test(stopping), `[shoot] Stop shows progress: "${stopping}"`);
    await p.waitForFunction(() => document.querySelector('#recText').textContent === 'Not recording' || /Finishing|finishing/.test(document.querySelector('#recText').textContent), null, { timeout: 15000 });
    await p.waitForSelector('#startBtn:not([hidden])', { timeout: 15000 });
    ok(await p.isVisible('#startBtn'), '[shoot] after Stop: Start shown');
    await p.waitForSelector('#toast:not([hidden])');
    ok(/stopped|saved/i.test(await p.textContent('#toast')), `[shoot] a toast says it stopped: "${await p.textContent('#toast')}"`);
    const s1 = (await api(`/api/sessions/${recId}`)).j;
    ok(s1?.ended_at && s1.name === 'Job applications' && s1.format === 'activity-log-session', `[sessions-test] Stop finalises the session (ended_at=${s1?.ended_at})`);
    const txt = await p.evaluate((id) => fetch(`/api/sessions/${id}.txt`).then((r) => r.text()), recId);
    ok(txt.startsWith('Activity Log session: Job applications'), '[sessions-test] the TXT log is written');
  }

  // ======================================================================= D. recording API: lock and validation
  {
    const st = await post('/api/recording', { action: 'start', mode: 'all' });
    await until(async () => (await api('/api/status')).j.recording);
    const tmpId = (await api('/api/status')).j.session?.id;
    const codes = await p.evaluate(async () => {
      const one = () => fetch('/api/recording', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: '{"action":"stop"}' }).then((r) => r.status);
      return Promise.all([one(), one()]);
    });
    // the web API's Stop is idempotent (the Windows app answered the second one 409): both succeed, one session ends
    const after = (await api('/api/status')).j;
    ok(st.status === 200 && codes.join() === '200,200' && !after.recording && after.session == null, `[shoot] two Stops at once: both answer, recording ends once (start ${st.status}, stops ${codes.join(', ')})`);
    const bad = await post('/api/recording', { action: 'evil' });
    const restart = await post('/api/recording', { action: 'restart', apps: ['x1'] });
    ok(bad.status === 400 && restart.status === 409, `[shoot] an unknown action is refused, restart while stopped is 409 (${bad.status}, ${restart.status})`);
    await until(async () => (await api('/api/status')).j.processing == null, 20000);
    const del = await api(`/api/sessions/${tmpId}`, { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } });
    ok(del.status === 200 && !(await sessions()).some((x) => x.id === tmpId), `an empty session started through the API can be deleted (${del.status})`);
    await p.goto(BASE); await ready();
  }

  // ======================================================================= E. the capture drawer on a recorded session
  {
    await view('sessions');
    await row('Job applications').getByRole('button', { name: /^Open/ }).click();
    await view('timeline');
    await p.waitForFunction(() => [...document.querySelectorAll('.strip img')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 15000 }).catch(() => {});
    await p.locator('.strip img').first().click();
    await p.waitForSelector('#detail.open', { timeout: 5000 }).catch(() => {});
    ok(await p.locator('#detail.open').count() === 1, '[shoot] a capture opens in the drawer');
    const src = await p.getAttribute('#dImg', 'src');
    ok((src ?? '').startsWith(`/api/sessions/${recId}/frame/`), `[sessopen] the drawer shows the saved screenshot (${src})`);
    const before = await p.textContent('#dTime');
    await p.keyboard.press('ArrowRight'); await sleep(200);
    if (before === await p.textContent('#dTime')) { await p.keyboard.press('ArrowLeft'); await sleep(200); }
    ok(before !== await p.textContent('#dTime'), '[shoot] arrow keys step through the captures');
    await p.keyboard.press('Escape');
    ok(await p.locator('#detail.open').count() === 0, '[shoot] Esc closes the drawer');
    const bad = await p.evaluate((id) => fetch(`/api/sessions/${id}/frame/..%2f..%2fapp.db`).then((r) => r.status), recId);
    ok(bad === 404, `[sessopen] path traversal in a frame name is refused (${bad})`);
    await p.click('#banner button');                          // Back to live
    await p.waitForFunction(() => S.mode === 'live');
  }

  // ======================================================================= F. import a shared session (sanitised), open it, timeline
  let catsId;
  {
    await view('sessions');
    const shared = { format: 'activity-log-session', version: 1, name: 'From Sam <b>x</b>', started_at: '2026-11-30T01:00:00Z', ended_at: '2026-11-30T02:00:00Z',
      scope: { only_apps: ['chrome'] }, evil: 'drop me', actions: [
        { time: '2026-11-30T01:05:00Z', app: 'Chrome', action: 'navigated', target: 'example.com', url: 'https://example.com', summary: 'Navigated to example.com' },
        { time: '2026-11-30T01:06:00Z', app: 'Chrome', action: 'typed', text: '<img src=x onerror=alert(1)>', summary: "Typed '<img src=x onerror=window.__pwned=1>'" },
        { time: 'garbage', action: 'typed', summary: 'bad row' }, { time: '2026-11-30T01:07:00Z', action: 'rm -rf', summary: 'bad kind' } ] };
    const imp = path.join(OUT, 'shared-session.json'); fs.writeFileSync(imp, JSON.stringify(shared));
    const bad = path.join(OUT, 'not-a-session.json'); fs.writeFileSync(bad, '{"hello":1}');
    await p.setInputFiles('#importFile', [imp, bad]);
    ok(!!(await p.waitForFunction(() => /Imported 1/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 8000 }).catch(() => null)), `[sessions-test] import: 1 ok, 1 rejected (${await p.textContent('#toast')})`);
    await p.waitForSelector('.sess .badge-imp');
    ok(await p.locator('.sess .badge-imp').count() === 1 && await row('From Sam <b>x</b>').locator('.badge-imp').count() === 1, '[sessions-test] the imported session is listed with a badge');
    const samId = (await sessions()).find((s) => s.name === 'From Sam <b>x</b>')?.id;
    const sam = (await api(`/api/sessions/${samId}`)).j;
    ok(sam?.actions?.length === 2 && !('evil' in sam) && sam.imported, '[sessions-test] import sanitised (2 valid actions kept, unknown fields dropped)');
    await row('From Sam <b>x</b>').getByRole('button', { name: /^Open/ }).click();
    await p.waitForSelector('.act-row');
    ok(/Viewing session “From Sam/.test(await p.textContent('#sessionBannerText')), `[sessions-test] banner: ${await p.textContent('#sessionBannerText')}`);
    ok(await p.locator('.act-row').count() === 2, '[sessions-test] the imported actions are shown');
    ok(await p.evaluate(() => !window.__pwned && !document.querySelector('.act-row img')), '[sessions-test] imported text is rendered as text, not HTML');

    catsId = (await post('/api/sessions/import', CATS)).j?.id;
    await view('sessions'); await p.waitForSelector('.sess .nm:text-is("cats")');
    await row('cats').getByRole('button', { name: /^Open/ }).click();
    await p.waitForSelector('#sessionBanner:not([hidden])');
    await p.waitForFunction(() => !document.querySelector('#sessionBannerText').textContent.startsWith('Loading'));
    await view('timeline');
    await p.waitForSelector('.session');
    await p.waitForFunction(() => !S.loading && S.sessionMeta);
    const st = await p.evaluate(() => ({ active: $('#statActive').textContent, apps: $('#statApps').textContent, caps: $('#statCaptures').textContent, capLabel: $('#statCapturesLabel').textContent,
      title: $('#rangeTitle').textContent, banner: $('#banner').hidden ? null : $('#banner').textContent, cards: [...document.querySelectorAll('.session .s-title')].map((e) => e.textContent),
      rows: [...document.querySelectorAll('.ev')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()), sidebar: [...document.querySelectorAll('#apps .a-name')].map((e) => e.textContent) }));
    ok(st.active !== '–' && st.apps !== '–', `[sessopen] stats filled: active ${st.active}, apps ${st.apps}`);
    ok(st.capLabel === 'Actions' && st.caps === '9', `[sessopen] the third stat counts actions when there are no captures (${st.capLabel} ${st.caps})`);
    ok(st.cards.includes('Chrome') && st.cards.includes('Claude'), '[sessopen] the timeline has Chrome and Claude cards');
    ok(st.rows.some((r) => /Claude replied/.test(r) && /Thanks/.test(r)), '[sessopen] Claude reply row');
    ok(st.rows.some((r) => /Clicked “Search”/.test(r)) && st.rows.some((r) => /Typed.*cats/.test(r)) && st.rows.some((r) => /Opened google\.com/.test(r)), '[sessopen] click / typed / navigated rows');
    ok(st.sidebar.includes('Chrome') && st.sidebar.includes('Claude'), `[sessopen] sidebar apps: ${st.sidebar}`);
    ok(/Viewing session “cats”/.test(st.banner ?? '') && /Back to live/.test(st.banner), '[sessopen] timeline banner with Back to live');
    ok(/20 Nov|Nov(ember)? 20/.test(st.title), `[sessopen] range title: ${st.title}`);
    await p.screenshot({ path: `${OUT}/session-timeline.png` });

    // ---- [shoot] app focus, instant filter, server search (on the open session)
    ok(await p.locator('.apps li button').count() >= 2, `[shoot] app list (${await p.locator('.apps li button').count()})`);
    await p.locator('.apps li button', { hasText: 'Chrome' }).click();
    await sleep(300);
    const titles = await p.locator('.s-title').allTextContents();
    ok(titles.length > 0 && titles.every((t) => t.startsWith('Chrome')), `[shoot] Chrome focus: ${titles.length} cards, all Chrome`);
    await p.click('#clearApp');
    ok(!(await p.locator('.s-title').allTextContents()).every((t) => t.startsWith('Chrome')), '[shoot] Show all restores the other apps');
    await p.fill('#search', 'cats');
    await sleep(400);
    ok(await p.locator('#timeline mark').count() > 0, `[shoot] the instant filter highlights (${await p.locator('#timeline mark').count()} marks)`);
    await p.fill('#search', '');
    await sleep(300);

    // ---- [sessopen] back to live
    await p.click('#banner button');
    await p.waitForFunction(() => S.mode === 'live');
    await sleep(600);
    const live = await p.evaluate(() => ({ mode: document.querySelector('#liveBtn').getAttribute('aria-pressed'), label: $('#statCapturesLabel').textContent, banner: !$('#banner').hidden }));
    ok(live.mode === 'true' && live.label === 'Screen captures' && !live.banner, `[sessopen] Back to live restores the live view (${JSON.stringify(live)})`);
  }

  // ======================================================================= G. Actions view on an open session
  {
    await view('sessions');
    await row('cats').getByRole('button', { name: /^Open/ }).click();
    await p.waitForSelector('#actionsView:not([hidden]) #actionList .act-row');
    ok(await p.locator('#timeline').isHidden(), '[actions-test] the timeline is hidden in the Actions view');
    const all = await p.locator('#actionList .act-row').count();
    ok(all >= 7, `[actions-test] action rows: ${all}`);
    await p.fill('#search', 'Claude'); await sleep(400);
    const rows = await p.locator('#actionList .act-row').allTextContents();
    ok(rows.length > 0 && rows.length < all && rows.every((t) => /claude/i.test(t)), `[actions-test] filter "Claude" in the Actions view (${all} -> ${rows.length} rows)`);
    await p.fill('#search', ''); await sleep(300);
    await p.click('#jsonBtn');
    const parsed = JSON.parse(await p.textContent('#actionJson'));
    ok(parsed.count === parsed.actions.length && parsed.count > 0, `[actions-test] the JSON view parses (${parsed.count})`);
    const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#dlJsonBtn')]);
    ok(/^activity-.*\.json$/.test(dl.suggestedFilename()), `[actions-test] JSON download: ${dl.suggestedFilename()}`);
    await p.click('#jsonBtn');
    await p.reload(); await ready();
    await p.waitForSelector('#actionsView:not([hidden])');
    ok(await p.locator('#actionsView').isVisible(), '[actions-test] the Actions view is remembered after a reload');
    await view('timeline');
    ok(await p.locator('#timeline').isVisible() && await p.locator('#actionsView').isHidden(), '[actions-test] back to the timeline');
    if (await p.locator('#banner button', { hasText: 'Back to live' }).count()) { await p.click('#banner button'); await p.waitForFunction(() => S.mode === 'live'); }
  }

  // ======================================================================= H. Sessions: open all, rename, download, delete, bad ids
  {
    await view('sessions'); await p.waitForSelector('.sess');
    const n = await p.locator('.sess').count();
    await p.click('#openAllBtn'); await p.waitForSelector('#sessionBanner:not([hidden])');
    ok(!!(await p.waitForFunction((n) => new RegExp(`${n} sessions`).test(document.querySelector('#sessionBannerText').textContent), n, { timeout: 8000 }).catch(() => null)), `[sessions-test] Open all: ${n} sessions together`);
    await p.click('#sessionBack');
    ok(await p.locator('#sessionBanner').isHidden(), '[sessions-test] back to live');
    await view('sessions'); await p.waitForSelector('.sess');
    await row('cats').getByRole('button', { name: /^Rename/ }).click();
    await p.fill('.s-name-input', 'Messenger catch-up'); await p.keyboard.press('Enter');
    await p.waitForFunction(() => /Messenger catch-up/.test(document.querySelector('#sessionList').textContent), null, { timeout: 8000 });
    ok((await api(`/api/sessions/${catsId}`)).j?.name === 'Messenger catch-up', '[sessions-test] Rename renames the session');
    const [dl] = await Promise.all([p.waitForEvent('download'), row('Job applications').getByRole('link', { name: /as TXT$/ }).click()]);
    ok(/^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d_job-applications\.txt$/.test(dl.suggestedFilename()), `[sessions-test] TXT download name: ${dl.suggestedFilename()}`);
    await row('From Sam <b>x</b>').locator('button[title^="Delete"]').click();
    await p.waitForFunction((n) => document.querySelectorAll('.sess').length === n - 1, n, { timeout: 8000 });
    ok(!(await sessions()).some((s) => s.name.startsWith('From Sam')), '[sessions-test] Delete removes the session');
    const r1 = await p.evaluate(() => fetch('/api/sessions/..%2F..%2Fapp').then((r) => r.status));
    const r2 = await p.evaluate(() => fetch('/api/sessions/x', { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } }).then((r) => r.status));
    ok(r1 === 404 && r2 === 404, `[sessions-test] bad ids are refused (${r1}, ${r2})`);
  }

  // ======================================================================= I. the server can't answer Actions: the last session is shown
  {
    const t0 = Date.now() - 10_000, at = (ms) => new Date(t0 + ms).toISOString();      // the newest session
    const fb = await post('/api/sessions/import', { format: 'activity-log-session', name: 'cats', started_at: at(0), ended_at: at(9_000),
      actions: [{ time: at(5_000), app: 'Chrome', action: 'typed', text: 'cats', summary: "Typed 'cats' in 'Address and search bar' and pressed Enter" }] });
    await api(`/api/sessions/${recId}`, { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } });          // leave "cats" the newest
    ok(fb.status === 200 && (await sessions())[0]?.id === fb.j?.id, `[fallback] setup: the newest session has one action (${fb.status})`);
    await p.evaluate(() => localStorage.setItem('sp.view', 'actions'));
    await p.route('**/api/actions*', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' }));
    await p.goto(BASE);
    await p.waitForSelector('.act-row', { timeout: 10000 }).catch(() => {});
    ok(await p.locator('.act-row').count() === 1 && /Typed/.test(await p.textContent('.act-row')), '[fallback] Actions unavailable: the last session’s actions are shown');
    const ban = await p.textContent('#sessionBannerText');
    ok(/Recording is off — showing your last session “cats”/.test(ban), `[fallback] banner: ${ban}`);
    ok(await p.locator('#sessionBack').isHidden(), '[fallback] no "Back to live" in the fallback');
    ok(!(await p.locator('text=Couldn’t load actions').count()), '[fallback] no error state');
    await p.unroute('**/api/actions*');
    ok(!!(await p.waitForFunction(() => document.querySelector('#sessionBanner').hidden, null, { timeout: 15000 }).catch(() => null)), '[fallback] switches back to live when Actions answers again');
    await view('timeline');
  }

  // ======================================================================= J. a day with nothing recorded
  {
    const y = new Date(Date.now() - 2 * 864e5).toLocaleDateString('en-CA');
    await p.fill('#dayPick', y); await p.dispatchEvent('#dayPick', 'change'); await sleep(800);
    ok(await p.locator('.empty-state').first().isVisible(), `[shoot] empty day: "${await p.textContent('.empty-state h3')}"`);
    await p.locator('#banner button', { hasText: 'Back to live' }).click().catch(() => {});
  }

  // ======================================================================= K. Ask AI (a connected model)
  {
    const r = await post('/api/ai', { baseUrl: fake.url, model: 'fake-model', apiKey: '' });
    await p.evaluate(() => refreshStatus());
    await p.waitForFunction(() => S.status?.features?.ask === true, null, { timeout: 8000 });
    ok(r.status === 200 && await p.isVisible('#askBtn'), `[shoot] with a model: Ask on (${r.status})`);
    await p.keyboard.press('a');
    await p.waitForSelector('#ask.open', { timeout: 5000 });
    await p.locator('#suggest button').first().click();
    await p.waitForSelector('.msg-a p', { timeout: 15000 });
    ok(/Bob Smith/.test(await p.textContent('.msg-a')), '[shoot] Ask: a suggested question is answered');
    await p.keyboard.press('Escape');
    await post('/api/ai', { baseUrl: '', model: '', apiKey: '' });
  }

  // ======================================================================= L. installable app (PWA), in a full Chromium
  {
    const full = await chromium.launchPersistentContext('', { executablePath: fullChromium(), headless: true, args: ['--headless=new'], viewport: { width: 1360, height: 800 } });
    cleanups.push(() => full.close());
    const q = full.pages()[0] ?? await full.newPage();
    await q.goto(BASE); await q.waitForTimeout(2500);
    const cdp = await full.newCDPSession(q);
    const inst = await cdp.send('Page.getInstallabilityErrors');
    ok(inst.installabilityErrors.length === 0, `[windows-pwa] installable as an app (errors: ${JSON.stringify(inst.installabilityErrors.map((e) => e.errorId))})`);
    const m = await cdp.send('Page.getAppManifest');
    ok(m.errors.length === 0 && /Activity Log/.test(m.data), '[windows-pwa] the manifest parses');
    const swOk = await q.evaluate(async () => !!(await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(r, 8000))]))?.active);
    ok(swOk, '[windows-pwa] the app service worker is active');
    ok(await q.isVisible('#installBtn'), '[windows-pwa] "Install app" button offered');
  }
} catch (e) {
  ok(false, `crashed: ${e.stack ?? e.message}`);
} finally {
  ok(!errors.length, `no page or console errors (${errors.join(' | ')})`);
  for (const c of cleanups.reverse()) await Promise.resolve().then(c).catch(() => {});
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
