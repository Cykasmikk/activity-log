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
//   node test/ui/day-to-day.mjs          (needs Chromium: npx playwright-core install chromium-headless-shell)
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessShell } from '../lib/browser.mjs';
import { startFakeAi } from '../lib/fake-ai.mjs';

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
    await p.waitForFunction(() => !S.openSessions && S.mode === 'live', null, { timeout: 10000 });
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
    await p.waitForFunction(() => !S.openSessions && S.mode === 'live');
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
    await p.waitForFunction(() => !S.openSessions && S.mode === 'live');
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
    const hit = await p.evaluate(() => { const li = $('#actionList li.flash'); return { time: li.dataset.time, focused: document.activeElement === li, view: S.view, open: S.openSessions }; });
    const dt = Math.abs(Date.parse(hit.time) - Date.parse(target.time));
    ok(hit.view === 'actions' && hit.open?.length === 1 && dt <= 120_000 && hit.focused, `7. Show in Actions: Actions for that session, the nearest row flashed and focused (${Math.round(dt / 1000)} s away)`);
    // several sessions open: the selection is kept
    await view('sessions');
    for (const n of ['Case C', 'Case D']) await p.getByRole('checkbox', { name: `Select ${n}`, exact: true }).check();
    await p.click('#openSelBtn');
    await p.waitForFunction(() => S.openSessions?.length === 2 && S.actions?.loaded, null, { timeout: 10000 });
    await view('engagement');
    await p.waitForFunction(() => EG.data?.engagements?.length, null, { timeout: 10000 });
    await p.locator('#engBody button.t').first().click();
    await p.waitForSelector('#actionList li.act-row.flash', { timeout: 10000 });
    ok(await p.evaluate(() => S.openSessions?.length === 2), '7. Show in Actions with two sessions open: both stay open');
    // far from every action: says so instead of flashing something unrelated
    await view('engagement');
    await p.evaluate(() => jumpTo('2001-01-01T00:00:00Z'));
    await p.waitForFunction(() => /outside the current range/.test($('#toast')?.textContent ?? document.body.textContent), null, { timeout: 10000 });
    ok(await p.evaluate(() => S.jumpTo == null), '7. a time outside the loaded range: “Action is outside the current range”, nothing flashed');
    await p.click('#sessionBack');
    await p.waitForFunction(() => !S.openSessions && S.mode === 'live');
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
