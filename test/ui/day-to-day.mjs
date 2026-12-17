// Day-to-day journeys, end to end: the shared UI (viewer/) in a real browser against the real web container
// (web/server.mjs), doing what an analyst does every day and checking nothing stale, lost or broken is left behind:
//   1. reload mid-recording → "Share again" → frames go on into the SAME session
//   2. delete the session that is open → the views leave it cleanly (no "no such session")
//   3. rename the session that is open → Timeline and Actions banners say the new name
//   4. an app filter and the screenshot drawer don't carry over into another session or a new recording
//   5. dismiss a suggestion + split a person → export JSON → delete → import: the analyst's work survived
//   6. connect / disconnect the AI in Settings → Engagement and Summary update without switching views
//   7. Engagement → "Show in Actions": the right session, the right row flashed (no fixed timers)
//   8. reload on Actions / Engagement / Summary: no page or console errors, views hydrate cleanly
//  10. cut the screen share while the AI is connected: the pill says "Finishing…", a banner over every view and the
//      Sessions row say what is still being done, and everything refreshes itself (with a toast) once it is
//  11. a session with 1-on-1 chats AND group chats: People and Group chats apart, group cards without merge or picture,
//      1-on-1 rows tagged, the count says how many group chats, export → import keeps them, AA contrast in every theme
//   node test/ui/day-to-day.mjs          (needs Chromium: npx playwright-core install chromium-headless-shell)
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessShell } from '../lib/browser.mjs';
import { startFakeAi, fakeAnswer } from '../lib/fake-ai.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'test', '.out', 'day-to-day');
fs.mkdirSync(OUT, { recursive: true });
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'parity-session-v2.json');      // people, engagements, summary, a suggestion
const FX = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const cleanups = [];
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) return null; await sleep(200); } };

// ---------------------------------------------------------------- the real web container (no AI to begin with)
const port = await freePort();
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'al-d2d-'));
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

// A page with error capture and a fake shared window (a canvas we draw on) instead of the share dialog.
const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark', acceptDownloads: true, locale: 'en-AU', timezoneId: 'Australia/Sydney' });
const p = await ctx.newPage();
const errors = [], consoleErrors = [];
p.on('pageerror', (e) => errors.push(e.message));
p.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
p.on('dialog', (d) => d.accept());                                     // Delete's confirm()
await p.addInitScript(() => {
  window.__draw = (text) => {
    const c = window.__canvas ??= Object.assign(document.createElement('canvas'), { width: 800, height: 450 });
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 800, 450); x.fillStyle = '#000'; x.font = '44px sans-serif'; x.fillText(text, 40, 200);
  };
  window.__shares = 0;
  navigator.mediaDevices.getDisplayMedia = async () => { window.__shares++; window.__draw(`Case notes ${Date.now()}`); return (window.__stream = window.__canvas.captureStream(5)); };
});
const ready = () => p.waitForFunction(() => typeof S !== 'undefined' && S.status?.features && !recAction, null, { timeout: 20000 });
const api = (u, init) => p.evaluate(([u, i]) => fetch(u, i).then(async (r) => ({ status: r.status, j: await r.json().catch(() => null) })), [u, init ?? {}]);
const post = (u, body) => api(u, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify(body) });
const view = async (v) => { await p.click(`#viewSeg [data-view="${v}"]`); await p.waitForFunction((x) => S.view === x, v); };
const engText = () => p.textContent('#engBody');
const sumText = () => p.textContent('#sumBody');
const sessions = async () => (await api('/api/sessions')).j.sessions;
const screensSince = async (t) => ((await api(`/api/feed?start=${encodeURIComponent(t)}&limit=500`)).j ?? []).filter((e) => e.kind === 'screen');
async function importFixture(name) {
  const body = { ...FX, name };
  const r = await post('/api/sessions/import', body);
  if (r.status !== 200) throw new Error(`import failed: ${r.status} ${JSON.stringify(r.j)}`);
  return (await sessions()).find((s) => s.name === name).id;
}
const row = (name) => p.locator('.sess', { hasText: name });
async function openFromSessions(name) {
  await view('sessions');
  await p.waitForSelector(`.sess .nm:text-is("${name}")`, { timeout: 10000 });
  await row(name).getByRole('button', { name: new RegExp(`^Open ${name}`) }).click();
  await p.waitForFunction(() => S.view === 'actions' && S.actions?.loaded, null, { timeout: 10000 });
}

try {
  await p.goto(BASE);
  await ready();

  // ======================================================================= 1. reload mid-recording → Share again
  {
    ok(await p.isHidden('#reshareBtn'), '1. Share again: hidden while not recording');
    await p.click('#startBtn');
    await p.fill('#sessionName', 'Morning triage');
    await p.check('#shotsOpt');
    await p.click('#startMenu [data-mode="all"]');
    await p.waitForFunction(() => S.status?.recording && !recAction, null, { timeout: 15000 });
    const id = (await api('/api/status')).j.session.id;
    ok(await p.isHidden('#reshareBtn') && !!(await until(async () => (await screensSince('2000-01-01T00:00:00Z')).length >= 1)), '1. recording: frames arrive; Share again stays hidden while this page shares');
    await p.reload();
    await ready();
    await p.waitForSelector('#reshareBtn:not([hidden])', { timeout: 10000 });
    const pill = await p.textContent('#recText');
    ok(/waiting for the screen share/.test(pill) && !/another window/.test(pill), `1. after a reload: “Share again” offered, the pill says the share is missing (${pill.trim()})`);
    const bb = await p.locator('#reshareBtn').boundingBox();
    ok(bb && bb.width >= 24 && bb.height >= 24 && await p.locator('#reshareBtn').getAttribute('title'), '1. Share again: a real, labelled button of a usable size');
    const after = new Date().toISOString();
    await p.locator('#reshareBtn').focus();
    await p.keyboard.press('Enter');                                    // keyboard works too (a user gesture)
    await p.waitForSelector('#reshareBtn[hidden]', { state: 'attached', timeout: 10000 });
    await p.evaluate(() => window.__draw('After the reload: escalation to Bob'));
    const resumed = await until(async () => { const l = await screensSince(after); return l.length ? l : null; });
    const st = (await api('/api/status')).j;
    ok(!!resumed && st.recording && st.session.id === id && await p.evaluate(() => window.__shares) === 1,
      `1. Share again: frames go on into the SAME session (${id} → ${st.session.id}, ${resumed?.length ?? 0} new pictures)`);
    await p.click('#stopBtn');
    await p.waitForFunction(() => S.status && !S.status.recording && !recAction, null, { timeout: 15000 });
    ok((await sessions()).filter((s) => s.name === 'Morning triage').length === 1, '1. Stop: one session, not two');
  }

  // ======================================================================= 2. delete the open session
  {
    await importFixture('Case A');
    await openFromSessions('Case A');
    await view('timeline');
    await p.waitForFunction(() => /Viewing session “Case A”/.test($('#banner').textContent), null, { timeout: 10000 });
    await view('sessions');
    await row('Case A').getByRole('button', { name: /^Delete Case A/ }).click();
    await p.waitForFunction(() => !S.openSession && S.mode === 'live', null, { timeout: 10000 });
    ok(await p.locator('.sess', { hasText: 'Case A' }).count() === 0 || !!(await until(async () => (await p.locator('.sess', { hasText: 'Case A' }).count()) === 0)), '2. Delete: the row is gone');
    await view('timeline');
    const banner = await p.evaluate(() => ({ hidden: $('#banner').hidden, text: $('#banner').textContent, sess: $('#sessionBanner').hidden }));
    ok((banner.hidden || !/Case A/.test(banner.text)) && banner.sess, `2. Timeline: back to live, no banner for the deleted session (${JSON.stringify(banner)})`);
    await view('actions');
    await p.waitForFunction(() => S.actions, null, { timeout: 10000 });
    const actText = await p.innerText('#actionsView');
    ok(!/no such session|Case A/.test(actText), `2. Actions: no “no such session” and no stale rows from it (${actText.slice(0, 120).replace(/\s+/g, ' ')})`);
    await view('engagement');
    await p.waitForFunction(() => EG.data, null, { timeout: 10000 });
    ok(!/no such session/i.test(await engText()), '2. Engagement: no “no such session” error');
  }

  // ======================================================================= 3. rename the open session
  {
    await importFixture('Case B');
    await openFromSessions('Case B');
    await view('sessions');
    await row('Case B').getByRole('button', { name: /^Rename Case B/ }).click();
    await p.fill('.s-name-input', 'Renamed Case');
    await p.keyboard.press('Enter');
    await p.waitForSelector('.sess .nm:text-is("Renamed Case")', { timeout: 10000 });
    await view('timeline');
    const tl = await p.textContent('#banner');
    await view('actions');
    await p.waitForFunction(() => /Renamed Case/.test($('#sessionBannerText').textContent), null, { timeout: 5000 }).catch(() => {});
    const ac = await p.textContent('#sessionBannerText');
    ok(/Renamed Case/.test(tl) && !/Case B/.test(tl), `3. Timeline banner says the new name (${tl.trim()})`);
    ok(/Renamed Case/.test(ac) && !/Case B/.test(ac), `3. Actions banner says the new name (${ac.trim()})`);
    await p.click('#sessionBack');
    await p.waitForFunction(() => !S.openSession && S.mode === 'live');
  }

  // ======================================================================= 4. app filter + screenshot drawer don't carry over
  {
    await view('timeline');
    await p.click('#liveBtn');                                         // live: the last hour, with the share's screenshots
    await p.waitForSelector('#apps li button', { timeout: 10000 });
    await p.locator('#apps li button').first().click();
    const app = await p.evaluate(() => S.app);
    await p.waitForSelector('.strip img', { timeout: 10000 });
    await p.locator('.strip img').first().click();
    await p.waitForSelector('#detail.open');
    ok(!!app && await p.evaluate(() => localStorage.getItem('sp.app')) === app, `4. setup: filtered by “${app}”, a screenshot open in the drawer`);
    // a recording started from another window: this page follows it (refreshStatus), leaving the screenshot and the filter behind
    const r = await post('/api/recording', { action: 'start', name: 'Afternoon' });
    ok(r.status === 200, '4. setup: a new recording starts from another window');
    const closed = await p.waitForFunction(() => !$('#detail').classList.contains('open') && $('#detail').inert && $('#scrim').hidden, null, { timeout: 15000 }).then(() => true, () => false);
    ok(closed && await p.evaluate(() => S.app === null && localStorage.getItem('sp.app') === null), '4. new recording: the drawer closed and the app filter cleared');
    await post('/api/recording', { action: 'stop' });
    await p.waitForFunction(() => S.status && !S.status.recording, null, { timeout: 15000 });
    // the same in a session opened while filtered: its actions all show
    await importFixture('Case C');
    await view('timeline');
    await p.evaluate(() => { S.app = 'Not in that session'; localStorage.setItem('sp.app', S.app); render(); });
    await openFromSessions('Case C');
    const shown = await p.locator('#actionList li.act-row').count();
    ok(await p.evaluate(() => S.app === null && localStorage.getItem('sp.app') === null) && shown === FX.actions.length,
      `4. open a session: the old app filter is cleared, all its actions show (${shown}/${FX.actions.length})`);
    await p.click('#sessionBack');
    await p.waitForFunction(() => !S.openSession && S.mode === 'live');
  }

  // ======================================================================= 5. dismiss + split → export → delete → import
  {
    await importFixture('Case D');
    await openFromSessions('Case D');
    await view('engagement');
    await p.waitForSelector('.suggestion', { timeout: 10000 });
    await p.locator('.suggestion').getByRole('button', { name: 'Not the same' }).click();
    await p.waitForSelector('.suggestion', { state: 'detached', timeout: 10000 });
    await p.getByRole('button', { name: /^Split Bob Smith on LinkedIn out/ }).click();
    await p.waitForFunction(() => EG.data?.people?.length === 4, null, { timeout: 10000 });
    ok(true, '5. Engagement: a suggestion dismissed and Bob Smith split in two');
    await view('sessions');
    const dl = p.waitForEvent('download');
    await row('Case D').getByRole('link', { name: /JSON/ }).click();
    const file = path.join(OUT, 'case-d.json');
    await (await dl).saveAs(file);
    const js = JSON.parse(fs.readFileSync(file, 'utf8'));
    ok(js.engage?.dismissed?.length === 1 && js.engage?.keep_apart?.length >= 1 && !('captures' in js) && !('cursor' in (js.engage ?? {})),
      `5. Export JSON: has the analyst's decisions, no screenshots or internal state (${JSON.stringify(js.engage)})`);
    await row('Case D').getByRole('button', { name: /^Delete Case D/ }).click();
    await until(async () => !(await sessions()).some((s) => s.name === 'Case D'));
    await p.setInputFiles('#importFile', file);
    await p.waitForSelector('.sess .nm:text-is("Case D")', { timeout: 10000 });
    const back = (await sessions()).find((s) => s.name === 'Case D');
    const full = (await api(`/api/sessions/${back.id}`)).j;
    ok(full.people.length === 4 && full.engagements.length === FX.engagements.length && full.summary?.text === FX.summary.text,
      `5. Import: people (${full.people.length}), engagements (${full.engagements.length}) and summary survived`);
    ok(JSON.stringify(full.engage?.dismissed) === JSON.stringify(js.engage.dismissed) && JSON.stringify(full.engage?.keep_apart) === JSON.stringify(js.engage.keep_apart),
      '5. Import: dismissed suggestions and kept-apart people survived');
    await openFromSessions('Case D');
    await view('engagement');
    await p.waitForFunction(() => EG.data?.people, null, { timeout: 10000 });
    ok(await p.locator('.suggestion').count() === 0 && await p.evaluate(() => EG.data.people.length) === 4, '5. Engagement after import: the dismissed suggestion stays gone, the split stays split');
  }

  // ======================================================================= 7. Engagement → Show in Actions (session mode)
  {
    const target = FX.engagements.find((e) => e.kind === 'connect');
    const btn = p.locator('#engBody button.t').filter({ hasText: await p.evaluate((t) => fmtTime(Date.parse(t)), target.time) }).first();
    await btn.click();
    await p.waitForSelector('#actionList li.act-row.flash', { timeout: 10000 });
    const hit = await p.evaluate(() => { const li = $('#actionList li.flash'); return { time: li.dataset.time, focused: document.activeElement === li, view: S.view, open: S.openSession }; });
    const dt = Math.abs(Date.parse(hit.time) - Date.parse(target.time));
    ok(hit.view === 'actions' && typeof hit.open === 'string' && dt <= 120_000 && hit.focused, `7. Show in Actions: Actions for that session, the nearest row flashed and focused (${Math.round(dt / 1000)} s away)`);
    // another session open: Show in Actions stays in that one session (never two at once)
    await view('sessions');
    await p.getByRole('button', { name: 'Open Case D', exact: true }).click();
    await p.waitForFunction(() => S.openSession && S.actions?.loaded, null, { timeout: 10000 });
    const openId = await p.evaluate(() => S.openSession);
    await view('engagement');
    await p.waitForFunction(() => EG.data?.engagements?.length, null, { timeout: 10000 });
    await p.locator('#engBody button.t').first().click();
    await p.waitForSelector('#actionList li.act-row.flash', { timeout: 10000 });
    ok(await p.evaluate((id) => S.openSession === id && S.actions?.loaded?.length === 1 && S.actions.loaded[0].id === id, openId), '7. Show in Actions with another session open: that one session stays open, alone');
    // far from every action: says so instead of flashing something unrelated
    await view('engagement');
    await p.evaluate(() => jumpTo('2001-01-01T00:00:00Z'));
    await p.waitForFunction(() => /outside the current range/.test($('#toast')?.textContent ?? document.body.textContent), null, { timeout: 10000 });
    ok(await p.evaluate(() => S.jumpTo == null), '7. a time outside the loaded range: “Action is outside the current range”, nothing flashed');
    await p.click('#sessionBack');
    await p.waitForFunction(() => !S.openSession && S.mode === 'live');
  }

  // ======================================================================= 6. connect / disconnect the AI
  {
    await view('engagement');
    await p.waitForFunction(() => EG.data && !EG.data.error, null, { timeout: 10000 });
    ok(/Connect an AI model/.test(await engText()), `6. Engagement with no AI: “Connect an AI model” (${(await engText()).slice(0, 60)})`);
    await p.locator('#engBody').getByRole('button', { name: 'Open Settings' }).click();
    await p.waitForSelector('#settingsScrim:not([hidden])');
    await p.fill('#aiUrl', fake.url);
    await p.click('#aiFetchModels');
    await p.waitForFunction(() => /Found \d+ models/.test($('#aiMsg').textContent), null, { timeout: 10000 });
    await p.selectOption('#aiModelSelect', 'fake-model');
    await p.click('#aiSave');
    await p.waitForFunction(() => /Connected/.test($('#aiMsg').textContent), null, { timeout: 10000 });
    await p.click('#settingsClose');
    const on = await p.waitForFunction(() => EG.data?.ai === true && !/Connect an AI model/.test($('#engBody').textContent), null, { timeout: 10000 }).then(() => true, () => false);
    ok(on && await p.evaluate(() => S.view === 'engagement'), `6. Save model: Engagement updates at once, same view (${(await engText()).slice(0, 60)})`);
    await view('summary');
    ok(!/Connect an AI model/.test(await sumText()), '6. Summary: no longer asks to connect a model');
    await p.evaluate(() => openSettings('ai'));
    await p.waitForSelector('#aiClear:not([hidden])');
    await p.click('#aiClear');
    await p.waitForFunction(() => /disconnected|Not connected|off/i.test($('#aiMsg').textContent) || $('#aiClear').hidden, null, { timeout: 10000 });
    await p.click('#settingsClose');
    const off = await p.waitForFunction(() => EG.data && EG.data.ai === false && /Connect an AI model/.test($('#sumBody').textContent), null, { timeout: 10000 }).then(() => true, () => false);
    ok(off && await p.evaluate(() => S.view === 'summary'), '6. Disconnect: Summary updates at once, same view');
  }

  // ======================================================================= 8. reload on Actions / Engagement / Summary
  {
    const before = errors.length + consoleErrors.length;
    for (const v of ['actions', 'engagement', 'summary']) {
      await view(v);
      await p.reload();
      await ready();
      const settled = await p.waitForFunction((x) => S.view === x && (x === 'actions' ? !!S.actions && !S.actions.error : !!EG.data && !EG.data.error)
        && !document.querySelector(`#${x === 'actions' ? 'actionList' : x === 'engagement' ? 'engBody' : 'sumBody'} .skel`), v, { timeout: 15000 }).then(() => true, () => false);
      const banner = await p.evaluate(() => ({ sess: $('#sessionBanner').hidden, text: $('#sessionBannerText').textContent }));
      ok(settled && !/Loading session/.test(banner.text), `8. reload on ${v}: the view comes back loaded, with no half-loaded session banner`);
    }
    await p.screenshot({ path: path.join(OUT, 'after-reloads.png') });
    ok(errors.length + consoleErrors.length === before, `8. reloads: no page or console errors (${[...errors, ...consoleErrors].slice(before).join(' | ')})`);
  }

  // ======================================================================= 9. Sweep #2 UI regressions (UI-3 rename guard, UI-4 Ask AI Enter while busy, UI-8 broken-image fallback)
  {
    // UI-3: periodic loadSessions() must not destroy an active inline rename input
    await view('sessions');
    await p.waitForSelector('.sess .nm', { timeout: 10000 });
    await p.locator('.sess button[aria-label^="Rename "]').first().click();
    await p.waitForSelector('.s-name-input', { timeout: 5000 });
    await p.fill('.s-name-input', 'Half Typed');
    const renamingProtected = await p.evaluate(() => SS.renaming === true);
    await p.keyboard.press('Escape');
    await p.waitForFunction(() => !document.querySelector('.s-name-input'), null, { timeout: 5000 });
    ok(renamingProtected && await p.evaluate(() => SS.renaming === false), '9. UI-3: inline Rename sets SS.renaming so 10 s poll cannot wipe input, and clears on Escape');

    // UI-4: pressing Enter in Ask AI while a question is streaming must not clear the follow-up input
    await p.evaluate(() => { asking = true; $('#askInput').value = 'Follow-up question'; $('#askForm').dispatchEvent(new Event('submit', { cancelable: true })); });
    const kept = await p.evaluate(() => { const v = $('#askInput').value; asking = false; $('#askInput').value = ''; return v; });
    ok(kept === 'Follow-up question', `9. UI-4: Ask AI Enter while busy preserves follow-up text ("${kept}")`);

    // UI-8: broken capture image in #detail drawer hides #dImgLink and shows #dImgMissing cleanly
    await p.evaluate(() => {
      S.captures = [{ id: 'missing-1', time: new Date().toISOString(), app: 'Chrome', window: 'Test', text: 'hello', frameUrl: 'data:image/jpeg;base64,AA==' }];
      S.detailIdx = 0; showDetail(); openDrawer('#detail');
    });
    const fallbackShown = await p.waitForFunction(() => $('#dImgLink').hidden && !$('#dImgMissing').hidden, null, { timeout: 8000 }).then(() => true, () => false);
    await p.evaluate(() => closeDetail());
    ok(fallbackShown, '9. UI-8: missing screenshot in capture drawer shows clean fallback note instead of broken image');
  }

  // ======================================================================= 10. cut the stream while the session is still being finished
  {
    // a model that holds its answers until the test lets them through: what Stop starts stays 'building' meanwhile
    const held = [];
    let open = false;
    const gated = http.createServer(async (rq, rs) => {
      let b = ''; for await (const c of rq) b += c;
      const send = (body) => { rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(body)); };
      if (rq.url === '/v1/models') return send({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] });
      if (!open) await new Promise((r) => held.push(r));
      const j = JSON.parse(b || '{}'), sys = j.messages?.find((m) => m.role === 'system')?.content ?? '', user = j.messages?.find((m) => m.role === 'user')?.content;
      send({ choices: [{ message: { role: 'assistant', content: JSON.stringify(fakeAnswer(sys, user)) } }] });
    });
    await new Promise((r) => gated.listen(0, '127.0.0.1', r));
    const release = () => { open = true; held.splice(0).forEach((r) => r()); };
    cleanups.push(() => { release(); gated.closeAllConnections?.(); gated.close(); });
    const before = errors.length + consoleErrors.length;
    const r = await post('/api/ai', { baseUrl: `http://127.0.0.1:${gated.address().port}/v1`, model: 'fake-model', visionModel: '' });
    ok(r.status === 200, '10. setup: an AI model is connected (it answers only when the test says so)');
    await p.evaluate(() => refreshStatus());
    await view('timeline');
    await p.click('#startBtn');
    await p.fill('#sessionName', 'Proc journey');
    await p.click('#startMenu [data-mode="all"]');
    await p.waitForFunction(() => S.status?.recording && !recAction, null, { timeout: 15000 });
    const id = (await api('/api/status')).j.session.id;
    const since = (await sessions()).find((s) => s.id === id).started_at;
    await p.evaluate(() => window.__draw('Messenger: Bob Smith — see you at 10'));
    ok(!!(await until(async () => (await screensSince(since)).length >= 1)), '10. recording: the shared screen arrives');
    // the analyst cuts the share from the browser's own "Stop sharing" bar
    await p.evaluate(() => { const t = window.__stream.getVideoTracks()[0]; t.stop(); t.dispatchEvent(new Event('ended')); });
    const cut = await p.waitForFunction(() => /^Screen share ended — finishing final screenshots and engagements…$/.test($('#toast').textContent) && !$('#toast').hidden, null, { timeout: 15000 }).then(() => true, () => false);
    ok(cut, `10. cut the stream: the toast says the share ended and what is still being finished (${await p.textContent('#toast')})`);
    const building = await p.waitForFunction((x) => S.status?.processing?.some((y) => y.id === x && y.stage === 'building'), id, { timeout: 20000 }).then(() => true, () => false);
    ok(building && !(await api('/api/status')).j.recording, '10. the server says the stopped session is still being built (status.processing)');
    await p.waitForFunction(() => $('#rec').className === 'rec proc', null, { timeout: 10000 });
    const pill = await p.evaluate(() => {
      const dot = $('#rec .rec-dot').getBoundingClientRect(), start = $('#startBtn');
      return { cls: $('#rec').className, text: $('#recText').textContent, dot: dot.width >= 6 && dot.height >= 6, start: !start.hidden && !start.disabled && start.getBoundingClientRect().width > 20 };
    });
    ok(pill.cls === 'rec proc' && pill.text === 'Finishing · building AI' && pill.dot && pill.start,
      `10. #rec.proc: the pill keeps its dot and says “${pill.text}”, Record stays offered (${JSON.stringify(pill)})`);
    const msg = 'Building engagements and AI summary for “Proc journey” — new items will appear automatically when ready.';
    for (const v of ['timeline', 'actions', 'sessions', 'engagement', 'summary']) {
      await view(v);
      const b = await p.evaluate(() => ({ visible: !!$('#procBanner').offsetParent && !$('#procBanner').hidden, text: $('#procText').textContent,
        role: $('#procBanner').getAttribute('role'), live: $('#procBanner').getAttribute('aria-live'), above: $('#procBanner').nextElementSibling === $('#banner') }));
      ok(b.visible && b.text === msg && b.role === 'status' && b.live === 'polite' && b.above, `10. ${v}: the processing banner shows (${b.text})`);
      if (v === 'sessions') {
        const badge = await p.waitForFunction((x) => [...document.querySelectorAll('.sess')].find((li) => li.querySelector('.nm')?.textContent === x)?.querySelector('.badge-proc')?.textContent, 'Proc journey', { timeout: 10000 })
          .then((h) => h.jsonValue(), () => null);
        ok(badge === 'Building AI…', `10. Sessions: the row says “${badge}”`);
      }
    }
    // the same session's engagements found so far stay on show with what is still going on (a "Look again" on a session with some)
    const pid = await importFixture('Case P');
    ok((await post(`/api/sessions/${pid}/build`, { what: 'all' })).status === 202, '10. setup: “Look again” on a session that already has engagements');
    await openFromSessions('Case P');
    await view('engagement');
    const inline = await p.waitForFunction(() => $('#engBody .proc-inline')?.textContent, null, { timeout: 10000 }).then((h) => h.jsonValue(), () => null);
    ok(/^Building engagements and the AI summary/.test(inline ?? '') && await p.locator('#engBody .person').count() > 0,
      `10. Engagement: the people found so far show, with a clear “still building” notice (${inline})`);
    await view('actions');
    await p.click('#sessionBack');
    await p.waitForFunction(() => !S.openSession && S.mode === 'live');
    // WCAG AA in every theme: the banner, the pill's text and the Sessions badge
    await p.evaluate(() => refreshStatus());
    await view('sessions');
    await p.waitForSelector('.badge-proc', { timeout: 10000 });
    const contrast = await p.evaluate(() => {
      const rgb = (c) => { const m = c.match(/[\d.]+/g).map(Number); return m.slice(0, 3); };
      const lum = (c) => { const [r, g, b] = rgb(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const cr = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const token = (n) => { const d = document.createElement('i'); d.style.color = `var(${n})`; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; };
      const out = {};
      for (const t of ['dark', 'light', 'black', 'black-light', 'burgundy', 'burgundy-light', 'ink', 'ink-light', 'neon', 'neon-light']) {
        document.documentElement.setAttribute('data-theme', t);
        const wash = token('--seaglass-wash'), well = token('--well');
        const ban = getComputedStyle($('#procText')), pill = getComputedStyle($('#recText')), badge = getComputedStyle(document.querySelector('.badge-proc'));
        out[t] = Math.min(cr(ban.color, getComputedStyle($('#procBanner')).backgroundColor), cr(pill.color, wash), cr(pill.color, well), cr(badge.color, wash));
      }
      applyTheme();
      return out;
    });
    const worst = Math.min(...Object.values(contrast));
    ok(worst >= 4.5 && contrast.dark >= 4.5 && contrast.light >= 4.5, `10. WCAG AA ≥ 4.5:1 for the banner, #rec.proc and the badge in all 10 themes (worst ${worst.toFixed(2)}: ${JSON.stringify(Object.fromEntries(Object.entries(contrast).map(([k, v]) => [k, +v.toFixed(2)])))})`);
    await p.screenshot({ path: path.join(OUT, 'processing.png') });
    // the stage wording the analyst sees before the AI starts (reading the last screenshots, saving the actions)
    const words = await p.evaluate(() => {
      const keep = S.status;
      const at = (x) => { S.status = { ...keep, recording: false, processing: [x] }; renderProcessing(); renderRecControl(); return [$('#recText').textContent, $('#procText').textContent]; };
      const out = [at({ id: 'x', name: 'Synthetic', stage: 'reading', remaining: 3 }), at({ id: 'x', name: 'Synthetic', stage: 'saving', remaining: 0 })];
      S.status = keep; renderProcessing(); renderRecControl();
      return out;
    });
    ok(words[0][0] === 'Finishing · reading 3 screenshots' && words[0][1] === 'Reading final screenshots for “Synthetic” (3 left) — more actions and engagements will appear shortly.'
      && words[1][0] === 'Finishing · saving actions' && words[1][1] === 'Saving final actions for “Synthetic” — updating Timeline and Sessions…', `10. reading / saving wording (${JSON.stringify(words)})`);
    // the model answers: everything is written, the views refresh by themselves and say so
    release();
    const ready = await p.waitForFunction(() => /is ready — all actions, engagements and summary are up to date\.$/.test($('#toast').textContent) && !$('#toast').hidden, null, { timeout: 30000 }).then(() => true, () => false);
    ok(ready, `10. done: a toast says the session is ready (${await p.textContent('#toast')})`);
    const said = await p.waitForFunction(() => /is ready|finished/.test($('#announcer').textContent), null, { timeout: 5000 }).then(() => true, () => false);
    const after = await p.evaluate(() => ({ cls: $('#rec').className, banner: $('#procBanner').hidden, text: $('#recText').textContent, said: $('#announcer').textContent }));
    ok(after.cls === 'rec off' && after.banner && said, `10. done: #rec back to “rec off”, the banner hidden, announced (${JSON.stringify(after)})`);
    const gone = await p.waitForFunction(() => !document.querySelector('.badge-proc'), null, { timeout: 10000 }).then(() => true, () => false);
    ok(gone, '10. done: Sessions refreshed by itself (no badge left, no reload)');
    const s = (await api(`/api/sessions/${id}`)).j;
    ok(!!s.summary?.text && s.finalized === true, `10. done: the stopped session has its summary (${s.summary?.text?.slice(0, 40)})`);
    await view('summary');
    const sum = await p.waitForFunction(() => !!$('#sumBody .sum-text'), null, { timeout: 10000 }).then(() => true, () => false);
    ok(sum, '10. Summary shows the finished summary');
    ok(errors.length + consoleErrors.length === before, `10. no page or console errors (${[...errors, ...consoleErrors].slice(before).join(' | ')})`);
    await post('/api/ai', { baseUrl: '', model: '', visionModel: '', apiKey: '' });
  }

  // ======================================================================= 11. group chats vs 1-on-1 conversations
  {
    const before = errors.length + consoleErrors.length;
    const at = (m) => new Date(Date.parse(FX.started_at) + m * 60_000).toISOString();
    const mixed = { ...FX, name: 'Group mix',
      platforms: [...FX.platforms, { key: 'slack.com', name: 'Slack', social: true, source: 'ai' }],
      engagements: [
        ...FX.engagements.map((e) => (e.kind === 'message_sent' && e.person ? { ...e, chat_type: 'direct' } : e)),
        { id: 'g1', time: at(14), platform: 'slack.com', platform_kind: 'work_chat', kind: 'message_sent', chat_type: 'group', group: 'Ops Team', participants: ['Carol King', 'Dan Brown'], text: 'Deploying the fix now', source: 'ai_final', confidence: 0.9 },
        { id: 'g2', time: at(16), platform: 'slack.com', platform_kind: 'work_chat', kind: 'message_sent', chat_type: 'group', group: 'ops team', participants: ['Erin Wu'], text: 'Done, all green', source: 'ai_final', confidence: 0.9 },
        { id: 'g3', time: at(20), platform: 'facebook.com', platform_kind: 'social', kind: 'message_sent', chat_type: 'group', group: '#incident-42', text: 'Looking into it', source: 'ai_final', confidence: 0.8 },
      ].sort((a, b) => (a.time < b.time ? -1 : 1)) };
    const r = await post('/api/sessions/import', mixed);
    ok(r.status === 200, `11. setup: a session with 1-on-1 and group chats imports (${r.status})`);
    await openFromSessions('Group mix');
    await view('engagement');
    await p.waitForSelector('#engBody .person.is-group', { timeout: 10000 });
    const ui = await p.evaluate(() => {
      const secs = [...document.querySelectorAll('#engBody .eng-sec')].map((x) => x.querySelector('.label').textContent);
      const groups = [...document.querySelectorAll('#engBody .person.is-group')].map((g) => ({
        name: g.querySelector('.person-name').textContent, badge: g.querySelector('.badge-group')?.textContent, icon: !!g.querySelector('.group-avatar use[href="#i-users"]'),
        members: [...g.querySelectorAll('.group-members .chip')].map((c) => c.textContent), select: !!g.querySelector('select'), avatarBtn: !!g.querySelector('button.avatar'),
        rows: g.querySelectorAll('.eng-list li').length, jump: !!g.querySelector('.eng-list button.t'), sub: g.querySelector('.person-sub').textContent }));
      const sec = (n) => [...document.querySelectorAll('#engBody .eng-sec')].find((x) => x.querySelector('.label').textContent === n);
      const people = [...(sec('People')?.querySelectorAll('.person .person-name') ?? [])].map((x) => x.textContent);
      const tags = [...document.querySelectorAll('#engBody .chat-tag')].map((t) => t.closest('li').querySelector('.x').textContent);
      return { secs, groups, people, tags, count: $('#engCount').textContent };
    });
    ok(JSON.stringify(ui.secs.filter((x) => x !== 'Suggested matches')) === JSON.stringify(['People', 'Group chats', 'Your posts and comments']), `11. sections: People, then Group chats, then posts (${ui.secs.join(', ')})`);
    const ops = ui.groups.find((g) => g.name === 'Ops Team'), chan = ui.groups.find((g) => g.name === '#incident-42');
    ok(ui.groups.length === 2 && ops && chan && ops.rows === 2 && JSON.stringify(ops.members) === JSON.stringify(['Carol King', 'Dan Brown', 'Erin Wu']) && ops.sub === 'Slack · 2 engagements · 3 members seen',
      `11. group cards: one per group (“Ops Team” and “ops team” are one), members merged (${JSON.stringify(ui.groups)})`);
    ok(ui.groups.every((g) => g.badge === 'Group chat' && g.icon && !g.select && !g.avatarBtn && g.jump), '11. group cards: Group chat badge and group icon, no “Same person as…”, no profile picture, times jump to Actions');
    ok(!ui.people.some((n) => /Ops Team|incident|Carol|Dan|Erin/.test(n)) && ui.people.length === FX.people.length, `11. People: only the real people, no group or member cards (${ui.people.join(', ')})`);
    ok(ui.tags.length === 2 && ui.tags.every((t) => /1-on-1$/.test(t)), `11. 1-on-1 messages are tagged “1-on-1” (${ui.tags.join(' | ')})`);
    ok(ui.count === `${FX.people.length} people · 2 group chats · ${mixed.engagements.length} engagements`, `11. count: “${ui.count}”`);
    // Show in Actions from a group row
    await p.locator('#engBody .person.is-group .eng-list button.t').first().click();
    await p.waitForSelector('#actionList li.act-row.flash', { timeout: 10000 }).catch(() => {});
    ok(await p.evaluate(() => S.view === 'actions'), '11. Show in Actions from a group chat row opens Actions');
    // AA contrast for the new marks in all 10 themes
    await view('engagement');
    await p.waitForSelector('#engBody .badge-group');
    const contrast = await p.evaluate(() => {
      const rgb = (c) => c.match(/[\d.]+/g).map(Number).slice(0, 3);
      const lum = (c) => { const [r, g, b] = rgb(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const cr = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const token = (n) => { const d = document.createElement('i'); d.style.color = `var(${n})`; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; };
      const out = {};
      for (const t of ['dark', 'light', 'black', 'black-light', 'burgundy', 'burgundy-light', 'ink', 'ink-light', 'neon', 'neon-light']) {
        document.documentElement.setAttribute('data-theme', t);
        const wash = token('--seaglass-wash'), card = token('--surface-2');
        const col = (sel) => getComputedStyle(document.querySelector(sel)).color;
        out[t] = Math.min(cr(col('.badge-group'), wash), cr(col('.chat-tag'), card), cr(col('.is-group .person-name'), wash), cr(col('.is-group .person-name'), card),
          cr(col('.is-group .person-sub'), wash), cr(col('.is-group .person-sub'), card), cr(col('.group-members .chip'), card));
      }
      applyTheme();
      return out;
    });
    const worst = Math.min(...Object.values(contrast));
    ok(worst >= 4.5, `11. WCAG AA ≥ 4.5:1 for group cards, the Group chat badge and the 1-on-1 tag in all 10 themes (worst ${worst.toFixed(2)}: ${JSON.stringify(Object.fromEntries(Object.entries(contrast).map(([k, v]) => [k, +v.toFixed(2)])))})`);
    await p.screenshot({ path: path.join(OUT, 'group-chats.png'), fullPage: true });
    // export → delete → import keeps the group chats
    await view('sessions');
    const dl = p.waitForEvent('download');
    await row('Group mix').getByRole('link', { name: /JSON/ }).click();
    const file = path.join(OUT, 'group-mix.json');
    await (await dl).saveAs(file);
    const js = JSON.parse(fs.readFileSync(file, 'utf8'));
    const gs = (js.engagements ?? []).filter((e) => e.chat_type === 'group');
    ok(gs.length === 3 && gs.every((e) => !e.person) && JSON.stringify(gs.find((e) => e.text === 'Deploying the fix now').participants) === JSON.stringify(['Carol King', 'Dan Brown'])
      && js.engagements.filter((e) => e.chat_type === 'direct').length === 2, '11. Export JSON keeps chat_type, group and participants');
    await row('Group mix').getByRole('button', { name: /^Delete Group mix/ }).click();
    await until(async () => !(await sessions()).some((x) => x.name === 'Group mix'));
    await p.setInputFiles('#importFile', file);
    await p.waitForSelector('.sess .nm:text-is("Group mix")', { timeout: 10000 });
    const back = (await sessions()).find((x) => x.name === 'Group mix');
    const full = (await api(`/api/sessions/${back.id}`)).j;
    ok(JSON.stringify(full.engagements.map(({ id, chat_type, group, participants, person }) => ({ id, chat_type, group, participants, person })))
      === JSON.stringify(js.engagements.map(({ id, chat_type, group, participants, person }) => ({ id, chat_type, group, participants, person }))), '11. Import: group chats and 1-on-1 tags survive the round trip');
    await openFromSessions('Group mix');
    await view('engagement');
    await p.waitForSelector('#engBody .person.is-group', { timeout: 10000 });
    ok(await p.locator('#engBody .person.is-group').count() === 2 && await p.textContent('#engCount') === ui.count, '11. after import: the same group chats and count');
    await view('actions');
    await p.click('#sessionBack');
    await p.waitForFunction(() => !S.openSession && S.mode === 'live');
    ok(errors.length + consoleErrors.length === before, `11. no page or console errors (${[...errors, ...consoleErrors].slice(before).join(' | ')})`);
  }

  // ======================================================================= 12. two-way engagements (what came in, AI assistants)
  // Minimal viewer support (the visual design is a later slice): inbound kinds read as words (never "undefined"), a group
  // message that came in names its sender, AI assistants sit apart from People and can't be joined with a person.
  {
    const before = errors.length + consoleErrors.length;
    const at = (m) => new Date(Date.parse(FX.started_at) + m * 60_000).toISOString();
    const two = { ...FX, name: 'Two way',
      people: [...FX.people, { id: 'pai', name: 'ChatGPT', type: 'ai_agent', identities: [{ platform: 'chatgpt.com', display_name: 'ChatGPT' }], merged_by: null, suggested_matches: [] },
        { id: 'pcar', name: 'Carol King', identities: [{ platform: 'slack.com', display_name: 'Carol King' }], merged_by: null, suggested_matches: [] }],
      platforms: [...FX.platforms, { key: 'slack.com', name: 'Slack', social: true, source: 'ai' }, { key: 'chatgpt.com', name: 'ChatGPT', social: false, source: 'ai' }],
      engagements: [...FX.engagements,
        { id: 'i1', time: at(14), platform: 'slack.com', platform_kind: 'work_chat', kind: 'message_received', direction: 'in', person: 'pcar', chat_type: 'group', group: 'Ops Team', thread: 'Ops Team', participants: ['Carol King'], text: 'Is the fix out?', source: 'ai_final' },
        { id: 'i2', time: at(15), platform: 'chatgpt.com', platform_kind: 'other', kind: 'message_sent', direction: 'out', person: 'pai', chat_type: 'direct', text: 'summarise CASE-48213', source: 'ai_final' },
        { id: 'i3', time: at(16), platform: 'chatgpt.com', platform_kind: 'other', kind: 'message_received', direction: 'in', person: 'pai', chat_type: 'direct', text: 'CASE-48213 is a benign login.', source: 'ai_final' },
        { id: 'i4', time: at(17), platform: 'linkedin.com', platform_kind: 'social', kind: 'mention', direction: 'in', person: FX.people[0].id, text: '@you see this', source: 'ai_final' },
        { id: 'i5', time: at(18), platform: 'linkedin.com', platform_kind: 'social', kind: 'reaction_received', direction: 'in', person: FX.people[0].id, source: 'ai_final' },
      ].sort((a, b) => (a.time < b.time ? -1 : 1)) };
    const r = await post('/api/sessions/import', two);
    ok(r.status === 200, `12. setup: a session with inbound engagements and an AI assistant imports (${r.status})`);
    await openFromSessions('Two way');
    await view('engagement');
    await p.waitForSelector('#engBody .eng-sec[aria-label="AI assistants"]', { timeout: 10000 });
    const ui = await p.evaluate(() => {
      const sec = (n) => [...document.querySelectorAll('#engBody .eng-sec')].find((x) => x.querySelector('.label').textContent === n);
      return { secs: [...document.querySelectorAll('#engBody .eng-sec')].map((x) => x.querySelector('.label').textContent),
        people: [...(sec('People')?.querySelectorAll('.person .person-name') ?? [])].map((x) => x.textContent),
        agents: [...(sec('AI assistants')?.querySelectorAll('.person .person-name') ?? [])].map((x) => x.textContent),
        agentRows: [...(sec('AI assistants')?.querySelectorAll('.eng-list li .k') ?? [])].map((x) => x.textContent),
        agentJoin: [...(sec('AI assistants')?.querySelectorAll('select option') ?? [])].map((o) => o.textContent),
        peopleJoin: [...(sec('People')?.querySelectorAll('select option') ?? [])].map((o) => o.textContent),
        kinds: [...document.querySelectorAll('#engBody .eng-list li .k')].map((x) => x.textContent),
        group: [...document.querySelectorAll('#engBody .person.is-group .eng-list li .x')].map((x) => x.textContent),
        text: $('#engBody').textContent, count: $('#engCount').textContent };
    });
    ok(ui.secs.includes('AI assistants') && JSON.stringify(ui.agents) === '["ChatGPT"]' && !ui.people.includes('ChatGPT')
      && ui.agentRows.join() === 'Message,Message received', `12. AI assistants: ChatGPT apart from People, its prompt and answer (${ui.secs.join(', ')} | ${ui.agentRows.join()})`);
    ok(['Message received', 'Mention', 'Reaction received'].every((k) => ui.kinds.includes(k)) && !/undefined/.test(ui.text) && !ui.kinds.some((k) => /_/.test(k)),
      `12. inbound kinds read as words, never “undefined” (${[...new Set(ui.kinds)].join(', ')})`);
    ok(ui.group.some((x) => /^Carol King: “Is the fix out\?”/.test(x)), `12. a message that came in in a group chat names its sender (${ui.group.join(' | ')})`);
    ok(!ui.agentJoin.some((o) => o !== 'Same person as…') && !ui.peopleJoin.includes('ChatGPT'), '12. a person and an AI assistant are never offered to be joined');
    ok(/1 AI assistant · /.test(ui.count), `12. count names the AI assistants apart: “${ui.count}”`);
    await view('sessions');
    await row('Two way').getByRole('button', { name: /^Delete Two way/ }).click();
    await until(async () => !(await sessions()).some((x) => x.name === 'Two way'));
    ok(errors.length + consoleErrors.length === before, `12. no page or console errors (${[...errors, ...consoleErrors].slice(before).join(' | ')})`);
  }

  ok(!errors.length, `no page errors over every journey (${errors.join(' | ')})`);
  ok(!consoleErrors.length, `no console errors over every journey (${consoleErrors.join(' | ')})`);
} catch (e) {
  ok(false, `crashed: ${e.stack ?? e.message}`);
  await p.screenshot({ path: path.join(OUT, 'crash.png') }).catch(() => {});
} finally {
  for (const c of cleanups.reverse()) await Promise.resolve().then(c).catch(() => {});
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
