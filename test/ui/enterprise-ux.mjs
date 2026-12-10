// Enterprise UX end-to-end: drives every control of the shared UI (viewer/) in a real browser against
// the real web container server (web/server.mjs), in two set-ups:
//   A. local (no sign-in), with a fake LiteLLM so Engagement, AI summary and Ask AI are on
//   B. production: REGION=east, PingIdentity OIDC (a mock IdP with a real RSA key) and the AI egress policy
// Clicks real buttons, submits real forms and checks the DOM and what went over the network.
// Writes screenshots to test/.out/ui-audit/ for people to look at.
//   node test/ui/enterprise-ux.mjs            (needs Chromium: npx playwright-core install chromium-headless-shell)
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { headlessShell } from '../lib/browser.mjs';
import { startFakeAi } from '../lib/fake-ai.mjs';
import { startMockIdp } from '../lib/mock-idp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'test', '.out', 'ui-audit');
fs.mkdirSync(OUT, { recursive: true });
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'parity-session-v2.json');      // people, engagements, summary
const FIXTURE_NAME = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')).name;

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const cleanups = [];
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- the real web container server
async function startWeb(name, env) {
  const port = await freePort();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), `al-ux-${name}-`));
  const p = spawn(process.execPath, ['web/server.mjs'], { cwd: ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_NO_WARNINGS: '1', AL_DATA: data, AL_PORT: String(port), LOG_LEVEL: 'warn', ...env(port) } });
  let log = ''; p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
  const stop = () => new Promise((r) => { if (p.exitCode != null) return r(); p.once('exit', r); p.kill('SIGTERM'); setTimeout(() => p.kill('SIGKILL'), 5000); });
  cleanups.push(async () => { await stop(); fs.rmSync(data, { recursive: true, force: true }); });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/readyz`)).ok) return { url: `http://localhost:${port}/`, port, log: () => log }; } catch {}
    await sleep(250);
  }
  throw new Error(`web/server.mjs (${name}) didn't become ready:\n${log}`);
}

// A page with error capture and a fake "shared window" (a canvas we draw on) instead of the share dialog.
async function newPage(browser, base, { width = 1360, height = 900, scheme = 'dark' } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, acceptDownloads: true, locale: 'en-AU', timezoneId: 'Australia/Sydney' });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(base).origin });
  const page = await ctx.newPage();
  const errors = [], consoleErrors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('dialog', (d) => { page.lastDialog = d.message(); d.accept(); });
  await page.addInitScript(() => {
    window.__draw = (text) => {
      const c = window.__canvas ??= Object.assign(document.createElement('canvas'), { width: 800, height: 450 });
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 800, 450); x.fillStyle = '#000'; x.font = '44px sans-serif'; x.fillText(text, 40, 200);
    };
    navigator.mediaDevices.getDisplayMedia = async () => { window.__draw('Case CASE-48213 notes'); return (window.__stream = window.__canvas.captureStream(5)); };
  });
  return { ctx, page, errors, consoleErrors };
}
const ready = (page) => page.waitForFunction(() => typeof S !== 'undefined' && S.status?.features, null, { timeout: 20000 });
const focused = (page) => page.evaluate(() => { const a = document.activeElement; return a ? (a.id ? `#${a.id}` : `${a.tagName.toLowerCase()}.${[...a.classList].join('.')}`) : ''; });
const insideOf = (page, sel) => page.evaluate((s) => !!document.activeElement?.closest(s), sel);
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const api = (page, u, init) => page.evaluate(([u, i]) => fetch(u, i).then(async (r) => ({ status: r.status, j: await r.json().catch(() => null) })), [u, init ?? {}]);

const fake = await startFakeAi();
cleanups.push(() => fake.close());
const browser = await chromium.launch({ executablePath: headlessShell() });
cleanups.push(() => browser.close());

try {
  // ======================================================================= A. local (no sign-in)
  const A = await startWeb('local', () => ({ AI_BASE_URL: fake.url, AI_MODEL: 'fake-model', AI_LOCAL: '1', AI_VISION: '0' }));
  const { page: p, errors, consoleErrors, ctx } = await newPage(browser, A.url);
  await p.goto(A.url);
  await ready(p);
  ok(await p.isHidden('#account'), 'local: no sign-in, so no account badge (same as the other flavours)');
  ok(/this deployment/.test(await p.getAttribute('.tag-local', 'title')), 'Local badge: tooltip says where this version keeps data (not “this PC”)');

  // ---- skip link
  await p.keyboard.press('Tab');
  const skipShown = await p.waitForFunction(() => { const r = $('.skip').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }, null, { timeout: 2000 }).then(() => true, () => false);
  ok(await focused(p) === 'a.skip' && skipShown, 'Skip to activity: first Tab stop, and it slides into view');
  await p.keyboard.press('Enter');
  ok(await focused(p) === '#main', 'Skip to activity: Enter moves focus to the activity area');

  // ---- start recording menu and its options
  await p.click('#startBtn');
  ok(await p.isVisible('#startMenu') && await p.getAttribute('#startBtn', 'aria-expanded') === 'true', 'Start recording: menu opens, aria-expanded=true');
  const menu = await p.evaluate(() => ({ focus: document.activeElement?.dataset?.mode, all: $('#startMenu [data-mode="all"] b').textContent,
    name: !!$('#sessionName').offsetParent, shots: !!$('#shotsOpt').offsetParent, typing: !!$('#typingOpt').offsetParent, pick: !!$('#startMenu [data-mode="pick"]').offsetParent }));
  ok(menu.focus === 'all' && menu.all === 'Share and record…' && menu.name && menu.shots && !menu.typing && !menu.pick,
    `Start recording: focus on the action, name + Keep screenshots offered, typing/pick hidden (web can't) ${JSON.stringify(menu)}`);
  await p.keyboard.press('Escape');
  ok(await p.isHidden('#startMenu') && await focused(p) === '#startBtn', 'Start recording: Escape closes the menu and returns focus to the button');
  await p.click('#startBtn');
  await p.fill('#sessionName', 'Audit run');
  await p.check('#shotsOpt');
  await p.click('#startMenu [data-mode="all"]');
  await p.waitForFunction(() => S.status?.recording, null, { timeout: 10000 });
  ok(/Audit run/.test(await p.textContent('#recText')) && await p.isVisible('#stopBtn'), `recording: pill names the session (${await p.textContent('#recText')})`);
  const shots = async (n) => { for (let i = 0; i < 30; i++) { const f = await api(p, '/api/feed?start=2000-01-01T00:00:00Z&limit=500'); if ((f.j ?? []).filter((e) => e.kind === 'screen').length >= n) return true; await sleep(400); } return false; };
  ok(await shots(1), 'recording: the shared screen arrives as a picture');
  await p.evaluate(() => window.__draw('Escalation email to Bob Smith'));
  ok(await shots(2), 'recording: a change on screen sends another picture');
  const announced = p.waitForFunction(() => /Recording stopped/.test($('#announcer').textContent), null, { timeout: 10000 }).then(() => true, () => false);
  await p.click('#stopBtn');
  await p.waitForFunction(() => S.status && !S.status.recording, null, { timeout: 10000 });
  ok(await announced, 'Stop: screen readers hear “Recording stopped”');
  ok(await p.isVisible('#startBtn'), 'Stop: Start recording is offered again');

  // ---- timeline: groups, thumbnails, drawer
  await p.click('#viewSeg [data-view="timeline"]');
  await p.click('#liveBtn');
  await p.waitForSelector('.session .s-head', { timeout: 10000 });
  const head = p.locator('.session .s-head').first();
  await head.click();
  ok(await p.locator('.session').first().evaluate((e) => e.classList.contains('collapsed')) && await head.getAttribute('aria-expanded') === 'false', 'Timeline: clicking an app group collapses it (aria-expanded=false)');
  await p.locator('.session .s-head').first().click();
  ok(await p.locator('.session .s-head').first().getAttribute('aria-expanded') === 'true', 'Timeline: clicking again expands it');
  if (await p.isVisible('#moreBtn')) {
    const feed = p.waitForResponse((r) => new URL(r.url()).pathname === '/api/feed' && /end=/.test(r.url()));
    await p.click('#moreBtn');
    ok((await feed).ok() && await p.waitForFunction(() => !$('#moreBtn').disabled, null, { timeout: 10000 }).then(() => true),
      'Load earlier activity: asks the server for the hours before and settles (button usable again)');
  } else ok(false, 'Load earlier activity: button missing on a live timeline with activity');
  await p.waitForSelector('.strip img', { timeout: 10000 });
  const thumb = p.locator('.strip img').first();
  await thumb.focus();
  await p.keyboard.press('Enter');
  await p.waitForSelector('#detail.open');
  ok(await p.evaluate(() => !$('#detail').inert && $('#detail').getAttribute('aria-hidden') === 'false') && await insideOf(p, '#detail'), 'thumbnail: Enter opens the capture drawer with focus inside it');
  for (let i = 0; i < 8; i++) await p.keyboard.press('Tab');
  ok(await insideOf(p, '#detail'), 'capture drawer: Tab stays inside it');
  await p.keyboard.press('Escape');
  await p.waitForFunction(() => !$('#detail').classList.contains('open'));
  ok(await p.evaluate(() => document.activeElement?.matches('.strip img')), 'capture drawer: Escape closes it and focus returns to the thumbnail');
  await thumb.focus(); await p.keyboard.press(' ');
  await p.waitForSelector('#detail.open');
  ok(true, 'thumbnail: Space opens it too');
  await p.click('#detail [data-close]');
  await p.waitForFunction(() => $('#detail').inert);

  // closed drawers can't be reached with the keyboard
  await p.locator('#search').focus();
  let reached = false;
  for (let i = 0; i < 60; i++) { await p.keyboard.press('Tab'); if (await p.evaluate(() => !!document.activeElement?.closest('#ask, #detail'))) { reached = true; break; } }
  ok(!reached, 'closed Ask and capture drawers are never reached by Tab');

  // ---- import a shared session file (Sessions)
  await p.click('#viewSeg [data-view="sessions"]');
  await p.waitForSelector('.sess');
  await p.setInputFiles('#importFile', FIXTURE);
  await p.waitForSelector(`.sess .nm:text("${FIXTURE_NAME}")`, { timeout: 10000 });
  const row = () => p.locator('.sess', { hasText: FIXTURE_NAME });
  ok(await row().locator('.badge-imp').isVisible(), 'Sessions › Import: the file appears, marked Imported');
  ok(await p.locator('#sessionsFolder a', { hasText: 'Change folder' }).count() === 0, 'Sessions: no “Change folder” link where the folder can’t be chosen');
  ok(!/\[object /.test(await p.textContent('#sessionsFolder')) && await p.isVisible('#sessionsFolder a[data-help="storage"]'),
    `Sessions: the folder line reads cleanly and keeps “How much space?” (${await p.textContent('#sessionsFolder')})`);
  const names = await row().locator('.sess-tools > *').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') || e.textContent.trim()));
  ok(names.every((n) => n.includes(FIXTURE_NAME)), `Sessions: every row button names its session for screen readers (${names.join(' | ')})`);
  // WCAG 2.5.3 label in name: what you see on the button is part of what a voice-control user can say
  const mismatched = await row().locator('.btn').evaluateAll((els) => els.map((b) => [b.textContent.trim(), b.getAttribute('aria-label') || ''])
    .filter(([t, l]) => t && l && !l.toLowerCase().includes(t.toLowerCase())));
  ok(!mismatched.length, `Sessions: each button's spoken name contains its visible text (${JSON.stringify(mismatched)})`);

  // rename
  await row().locator('button', { hasText: 'Rename' }).click();
  await p.fill('.s-name-input', 'Case 48213 review');
  await p.keyboard.press('Enter');
  await p.waitForSelector('.sess .nm:text("Case 48213 review")');
  const listed = (await api(p, '/api/sessions')).j.sessions;
  const imported = listed.find((s) => s.name === 'Case 48213 review');
  ok(!!imported, 'Sessions › Rename: Enter saves the new name on the server');
  const row2 = () => p.locator('.sess', { hasText: 'Case 48213 review' });
  await row2().locator('button', { hasText: 'Rename' }).click();
  await p.fill('.s-name-input', 'Should not be saved');
  await p.keyboard.press('Escape');
  await p.waitForSelector('.s-name-input', { state: 'detached' });
  ok(!(await api(p, '/api/sessions')).j.sessions.some((x) => x.name === 'Should not be saved') && await row2().count() === 1, 'Sessions › Rename: Escape cancels without saving');

  // downloads
  let dl = p.waitForEvent('download');
  await row2().locator('a', { hasText: 'JSON' }).click();
  let file = await (await dl).path();
  const js = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok(js.name === 'Case 48213 review' && js.people?.length === 3 && Array.isArray(js.actions), 'Sessions › JSON: downloads the session file (renamed, with people)');
  await p.check('#noAvatars');
  dl = p.waitForEvent('download');
  await row2().locator('a', { hasText: 'JSON' }).click();
  const noAv = fs.readFileSync(await (await dl).path(), 'utf8');
  ok(!/jpeg_base64/.test(noAv), 'Sessions › “Leave out profile pictures”: the JSON has no pictures');
  await p.uncheck('#noAvatars');
  dl = p.waitForEvent('download');
  await row2().locator('a', { hasText: 'TXT' }).click();
  file = await (await dl).path();
  ok(fs.readFileSync(file, 'utf8').length > 100 && (await dl).suggestedFilename().endsWith('.txt'), 'Sessions › TXT: downloads the plain-text log');

  // select / open selected / open all
  await row2().locator('input[type=checkbox]').check();
  ok(await p.isEnabled('#openSelBtn'), 'Sessions: ticking a session enables “Open selected”');
  await p.click('#openSelBtn');
  await p.waitForSelector('#actionsView:not([hidden]) .act-row', { timeout: 10000 });
  ok(/Case 48213 review/.test(await p.textContent('#sessionBannerText')), 'Open selected: Actions shows that session with a banner');
  await p.click('#sessionBack');
  await p.waitForFunction(() => S.mode === 'live' && !S.openSessions);
  ok(true, 'Back to live: leaves the opened session');
  await p.click('#viewSeg [data-view="sessions"]');
  await p.click('#openAllBtn');
  await p.waitForFunction(() => S.openSessions?.length === 2, null, { timeout: 10000 });
  ok(true, 'Open all: opens every session together');
  await p.click('#sessionBack');
  await p.waitForFunction(() => S.mode === 'live');

  // ---- Actions: filter, JSON, copy, download
  await p.click('#viewSeg [data-view="sessions"]');
  await row2().locator('button', { hasText: 'Open' }).click();
  await p.waitForSelector('#actionsView:not([hidden]) .act-row');
  const all = await p.locator('.act-row').count();
  await p.fill('#search', 'goldfish');
  await p.waitForFunction((n) => document.querySelectorAll('.act-row').length < n, all);
  const some = await p.locator('.act-row').count();
  ok(some > 0 && some < all && /^\d+ actions?$/.test(await p.textContent('#actionCount')), `Actions: the filter box narrows the list (${all} → ${some})`);
  await p.click('#jsonBtn');
  const pre = JSON.parse(await p.textContent('#actionJson'));
  ok(await p.getAttribute('#jsonBtn', 'aria-pressed') === 'true' && pre.count === some, 'Actions › JSON: shows the filtered actions as JSON');
  await p.click('#copyJsonBtn');
  ok(JSON.parse(await p.evaluate(() => navigator.clipboard.readText())).count === some, 'Actions › Copy: the JSON is on the clipboard');
  dl = p.waitForEvent('download');
  await p.click('#dlJsonBtn');
  ok(/^activity-.*\.json$/.test((await dl).suggestedFilename()) && JSON.parse(fs.readFileSync(await (await dl).path(), 'utf8')).count === some, 'Actions › Download: saves the same JSON');
  await p.click('#jsonBtn');
  await p.fill('#search', '');
  await p.dispatchEvent('#search', 'input');

  // ---- Timeline of the opened session: quotes by keyboard, show earlier, filters
  await p.click('#viewSeg [data-view="timeline"]');
  await p.waitForSelector('.session');
  const q = p.locator('.ev .q[role="button"]').first();
  await q.focus(); await p.keyboard.press('Enter');
  ok(await q.getAttribute('aria-expanded') === 'true', 'quote: Enter expands it (aria-expanded=true)');
  await p.keyboard.press(' ');
  ok(await q.getAttribute('aria-expanded') === 'false', 'quote: Space collapses it again');
  const more = p.locator('.show-more').first();
  if (await more.count()) {
    const before = await p.locator('.ev').count();
    await more.click();
    ok(await p.locator('.ev').count() > before, 'Timeline › Show earlier: shows the hidden rows of that group');
  } else ok(true, 'Timeline › Show earlier: no group long enough to need it');
  await p.uncheck('#kinds input[value="nav"]');
  await p.uncheck('#kinds input[value="act"]');
  await p.uncheck('#kinds input[value="typed"]');
  await p.uncheck('#kinds input[value="saw"]');
  await p.uncheck('#kinds input[value="voice"]');
  await p.waitForSelector('#timeline .empty-state');
  ok(/Nothing matches your filters/.test(await p.textContent('#timeline')), 'Event types: turning all off says nothing matches');
  await p.locator('#timeline .empty-state button', { hasText: 'Clear filters' }).click();
  ok(await p.locator('#kinds input:checked').count() === 5 && await p.locator('.session').count() > 0, 'Clear filters: every event type back on, rows back');
  const appBtn = p.locator('#apps li button').first();
  const appName = (await appBtn.locator('.a-name').textContent()).trim();
  await appBtn.click();
  ok(await appBtn.getAttribute('aria-pressed') === 'true' && await p.isVisible('#clearApp') && (await p.locator('.session .s-title').allTextContents()).every((t) => t.startsWith(appName)),
    `Applications: clicking ${appName} shows only it`);
  await p.click('#clearApp');
  ok(await p.isHidden('#clearApp'), 'Applications › Clear: back to all apps');

  // ---- Engagement: suggested match, merge, split, picture picker, platform chips
  await p.click('#viewSeg [data-view="engagement"]');
  await p.waitForSelector('#engBody .person');
  const people = async () => (await api(p, `/api/engagement?session=${encodeURIComponent(imported.id)}`)).j.people;
  ok((await people()).length === 3 && await p.locator('.suggestion').count() === 1, 'Engagement: 3 people and 1 suggested match from the file');
  await p.screenshot({ path: path.join(OUT, 'engagement-desktop.png') });
  await p.locator('.suggestion button', { hasText: 'Not the same' }).click();
  await p.waitForFunction(() => !document.querySelector('.suggestion'));
  ok((await people()).length === 3, 'Suggested match › Not the same: the suggestion goes, nobody is joined');
  const sel = p.locator('.person select').first();
  const keep = await p.locator('.person .person-name').first().textContent();
  const other = await sel.locator('option').nth(1).textContent();
  await sel.selectOption({ index: 1 });
  await p.waitForFunction(() => document.querySelectorAll('#engBody .person-head').length === 2);
  ok((await people()).length === 2, `Same person as… : joins ${keep} and ${other}`);
  const splitBtn = p.locator('.chip-x').first();
  await splitBtn.click();
  await p.waitForFunction(() => document.querySelectorAll('#engBody .person-head').length === 3);
  ok((await people()).length === 3, 'Split (×): separates them again');
  await p.locator('.person .avatar:not(.sm)').first().click();
  await p.waitForSelector('.avatar-pick');
  ok(await p.isVisible('.avatar-pick'), 'profile picture: clicking it opens the picture picker');
  const removeBtn = p.locator('.avatar-pick button', { hasText: 'Remove picture' });
  if (await removeBtn.count()) {
    await removeBtn.click();
    await p.waitForFunction(() => !document.querySelector('.person .avatar:not(.sm) img') || document.querySelectorAll('.person .avatar:not(.sm) img').length < 3);
    ok(true, 'picture picker › Remove picture: the picture goes');
  } else ok(true, 'picture picker: no picture to remove');
  const chipLinks = await p.locator('.chip a').evaluateAll((as) => as.map((a) => [a.href, a.target, a.rel]));
  ok(chipLinks.length > 0 && chipLinks.every(([h, t, r]) => /^https:/.test(h) && t === '_blank' && /noopener/.test(r)), `platform chips: profile links open safely in a new tab (${chipLinks.length})`);

  // ---- AI summary: states, regenerate, copy
  await p.click('#viewSeg [data-view="summary"]');
  await p.waitForSelector('#sumBody .sum-text');
  const sumText = await p.textContent('#sumBody .sum-text');
  await p.click('#sumCopy');
  ok((await p.evaluate(() => navigator.clipboard.readText())).startsWith(sumText.trim()), 'AI summary › Copy: the summary is on the clipboard');
  ok(await p.isVisible('#sumBuild'), 'AI summary: Regenerate is offered when a model is connected');
  await p.click('#sumBuild');
  await p.waitForFunction(() => /Messaged Bob Smith on Facebook about a case/.test($('#sumBody').textContent), null, { timeout: 20000 });
  ok(true, 'AI summary › Regenerate: the model writes a new summary');
  await p.click('#sessionBack').catch(() => {});
  await p.evaluate(() => closeSessions());

  // ---- Ask AI drawer
  await p.click('#askBtn');
  await p.waitForSelector('#ask.open');
  ok(await focused(p) === '#askInput', 'Ask AI: opens with the cursor in the question box');
  await p.fill('#askInput', 'Who did I message?');
  await p.keyboard.press('Enter');
  await p.waitForFunction(() => /You messaged Bob Smith/.test($('#thread').textContent), null, { timeout: 20000 });
  ok(await p.getAttribute('.msg-a', 'aria-busy') === 'false', 'Ask AI: the answer arrives (and the answer is no longer busy)');
  await p.waitForFunction(() => /^Answer: You messaged Bob Smith/.test($('#announcer').textContent), null, { timeout: 3000 }).catch(() => {});
  ok(/^Answer: You messaged Bob Smith/.test(await p.textContent('#announcer')), 'Ask AI: screen readers hear the answer');
  for (let i = 0; i < 12; i++) await p.keyboard.press('Tab');
  ok(await insideOf(p, '#ask'), 'Ask AI: Tab stays inside the drawer');
  await p.keyboard.press('Escape');
  await p.waitForFunction(() => $('#ask').inert);
  ok(await focused(p) === '#askBtn', 'Ask AI: Escape closes it and focus returns to the Ask AI button');

  // ---- Settings dialog
  await p.click('#settingsBtn');
  await p.waitForSelector('#settingsScrim:not([hidden])');
  await p.waitForFunction(() => document.activeElement?.closest('#settingsScrim'));
  ok(await insideOf(p, '#settingsScrim'), `Settings: focus moves into the dialog (${await focused(p)})`);
  ok(await p.isVisible('#setBrowser') && await p.isHidden('#setFolder') && await p.isHidden('#setSave') && await p.textContent('#setCancel') === 'Close', 'Settings: web keeps sessions in the container: nothing to choose, one Close button');
  for (let i = 0; i < 40; i++) await p.keyboard.press('Tab');
  ok(await insideOf(p, '#settingsScrim'), 'Settings: Tab stays inside the dialog');
  ok(await p.locator('#setCaps li .cap-mark[role="img"][aria-label]').count() === await p.locator('#setCaps li').count(), 'Settings › What this version can do: every mark has a spoken Yes/Partly/No');
  await p.fill('#aiUrl', 'not a url');
  await p.click('#aiSave');
  await p.waitForFunction(() => $('#aiMsg').classList.contains('bad'));
  ok((await p.textContent('#aiMsg')).length > 5, `AI model › invalid address: says why (${await p.textContent('#aiMsg')})`);
  await p.fill('#aiUrl', fake.url); await p.fill('#aiModel', 'fake-model');
  await p.click('#aiTest');
  await p.waitForFunction(() => /Works/.test($('#aiMsg').textContent), null, { timeout: 10000 });
  ok(true, 'AI model › Test: “Works.”');
  await p.click('#aiSave');
  await p.waitForFunction(() => /Connected/.test($('#aiMsg').textContent), null, { timeout: 10000 });
  ok(await p.isVisible('#aiClear'), 'AI model › Save model: connected, Disconnect offered');
  await p.click('#aiClear');
  await p.waitForFunction(() => /Not connected|Not answering/.test($('#aiMsg').textContent) || $('#aiClear').hidden, null, { timeout: 10000 });
  const cleared = (await api(p, '/api/ai')).j;
  ok(await p.isHidden('#aiClear') && cleared.baseUrl !== fake.url, `AI model › Disconnect: the saved model is cleared (${JSON.stringify({ baseUrl: cleared.baseUrl })})`);
  // "This model runs on this computer" decides what Ask AI tells you about where your data goes
  await p.fill('#aiUrl', fake.url); await p.fill('#aiModel', 'fake-model'); await p.uncheck('#aiLocal'); await p.click('#aiSave');
  await p.waitForFunction(() => /Connected/.test($('#aiMsg').textContent), null, { timeout: 10000 });
  await p.waitForFunction(() => /are sent there/.test($('#askModel').textContent), null, { timeout: 10000 }).catch(() => {});
  ok((await api(p, '/api/ai')).j.local === false && /fake-model.*are sent there/.test(await p.textContent('#askModel')),
    `AI model › “runs on this computer” off: saved, and Ask AI says your question is sent to that model (${await p.textContent('#askModel')})`);
  await p.check('#aiLocal'); await p.click('#aiSave');
  await p.waitForFunction(() => /Connected/.test($('#aiMsg').textContent), null, { timeout: 10000 });
  await p.waitForFunction(() => /nothing leaves it/.test($('#askModel').textContent), null, { timeout: 10000 }).catch(() => {});
  ok(/nothing leaves it/.test(await p.textContent('#askModel')), 'AI model › “runs on this computer” on: Ask AI says nothing leaves it');
  const plat = p.locator('#platList input[type=checkbox]').first();
  if (await plat.count()) {
    const was = await plat.isChecked();
    const posted = p.waitForRequest((r) => r.url().endsWith('/api/platforms') && r.method() === 'POST');
    await plat.click();
    ok(JSON.parse((await posted).postData()).social === !was, 'Sites and apps: switching one saves it');
  } else ok(true, 'Sites and apps: none yet');
  await p.locator('#setBrowser a[data-help="storage"]').click();
  await p.waitForSelector('#helpScrim:not([hidden])');
  ok(await focused(p) === '#helpOk', 'Storage help: opens on top of Settings, focus on Got it');
  await p.keyboard.press('Escape');
  ok(await p.isHidden('#helpScrim') && await p.isVisible('#settingsScrim'), 'Storage help: Escape closes only the help');
  await p.keyboard.press('Escape');
  ok(await p.isHidden('#settingsScrim') && await focused(p) === '#settingsBtn', 'Settings: Escape closes it, focus back on the Settings button');

  // ---- delete a session
  await p.click('#viewSeg [data-view="sessions"]');
  await row2().locator('button[aria-label^="Delete"]').click();
  await p.waitForFunction(() => !/Case 48213 review/.test($('#sessionList').textContent));
  ok(!(await api(p, '/api/sessions')).j.sessions.some((s) => s.name === 'Case 48213 review'), 'Sessions › Delete: gone from the server');
  ok(!/screenpipe/.test(p.lastDialog ?? '') && /Case 48213 review/.test(p.lastDialog ?? ''), `Delete asks first, in this version's words (“${p.lastDialog}”)`);

  // ---- load errors recover with “Try again”
  await p.click('#viewSeg [data-view="timeline"]');
  let failFeed = true;
  await p.route('**/api/feed?*', (r) => (failFeed ? r.fulfill({ status: 503, json: { error: 'The server is busy' } }) : r.continue()));
  await p.click('#liveBtn');
  await p.waitForSelector('#banner.warn');
  ok(await p.locator('#banner button', { hasText: 'Try again' }).isVisible(), `Timeline load error: banner with Try again (${(await p.textContent('#banner')).trim()})`);
  failFeed = false;
  await p.locator('#banner button', { hasText: 'Try again' }).click();
  await p.waitForFunction(() => $('#banner').hidden && document.querySelector('#timeline .session'));
  ok(true, 'Timeline › Try again: retries and recovers');
  await p.unroute('**/api/feed?*');
  let failSess = true;
  await p.route('**/api/sessions', (r) => (failSess ? r.fulfill({ status: 503, json: { error: 'The server is busy' } }) : r.continue()));
  await p.click('#viewSeg [data-view="sessions"]');
  await p.waitForSelector('#sessionList .empty-state button');
  failSess = false;
  await p.locator('#sessionList button', { hasText: 'Try again' }).click();
  await p.waitForSelector('#sessionList .sess');
  ok(true, 'Sessions load error › Try again: retries and recovers');
  await p.unroute('**/api/sessions');
  let failEng = true;
  await p.route('**/api/engagement*', (r) => (failEng ? r.fulfill({ status: 503, json: { error: 'The server is busy' } }) : r.continue()));
  await p.click('#viewSeg [data-view="engagement"]');
  await p.waitForSelector('#engBody .empty-state button');
  failEng = false;
  await p.locator('#engBody button', { hasText: 'Try again' }).click();
  await p.waitForFunction(() => !/Couldn’t load/.test($('#engBody').textContent));
  ok(true, 'Engagement load error › Try again: retries and recovers');
  await p.unroute('**/api/engagement*');
  ok(errors.length === 0, `no uncaught page errors during the click-through (${errors.join(' | ')})`);
  // expected: the forced 503s and the 400 for the deliberately invalid AI address
  const unexpected = consoleErrors.filter((m) => !/status of (503|400)/.test(m));
  ok(unexpected.length === 0 && consoleErrors.filter((m) => /status of 400/.test(m)).length <= 1, `no console errors apart from the forced 503s and the one invalid-address 400 (${unexpected.join(' | ')})`);
  await ctx.close();

  // ---- responsive sanity: 375 px phone and 1360 px desktop, every view
  for (const [w, h, scheme, shot] of [[1360, 900, 'dark', 'desktop-timeline.png'], [375, 812, 'light', 'mobile-timeline.png']]) {
    const r = await newPage(browser, A.url, { width: w, height: h, scheme });
    await r.page.goto(A.url); await ready(r.page);
    await r.page.evaluate(() => { setView('timeline'); goLive(); });
    await r.page.waitForSelector('.session');
    await r.page.waitForTimeout(500);
    await r.page.screenshot({ path: path.join(OUT, shot) });
    const bad = [];
    for (const v of ['timeline', 'actions', 'sessions', 'engagement', 'summary']) {
      await r.page.evaluate((v) => setView(v), v); await r.page.waitForTimeout(700);
      if (!(await noOverflow(r.page))) bad.push(v);
    }
    await r.page.evaluate(() => openSettings()); await r.page.waitForTimeout(400);
    if (!(await noOverflow(r.page))) bad.push('settings');
    ok(!bad.length, `${w}px: no horizontal overflow in any view or Settings (${bad.join(', ') || 'none'})`);
    ok(r.errors.length === 0 && r.consoleErrors.length === 0, `${w}px: no page or console errors (${[...r.errors, ...r.consoleErrors].join(' | ')})`);
    await r.ctx.close();
  }

  // ---- theme: the app bar button switches dark <-> light, remembers it, and follows the OS until used
  {
    const css = fs.readFileSync(path.join(ROOT, 'viewer', 'style.css'), 'utf8');
    const vars = (re) => [...(css.match(re)?.[1] ?? '').matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, k, v]) => `${k}:${v.trim()}`).join(';');
    const chosen = vars(/:root\[data-theme="light"\] \{([\s\S]*?)\n\}/), osLight = vars(/:root:not\(\[data-theme="dark"\]\) \{([\s\S]*?)\n  \}/);
    ok(chosen.length > 200 && chosen === osLight, 'theme: the chosen light theme and the OS-light fallback use identical tokens');

    const t = await newPage(browser, A.url, { width: 1360, height: 900, scheme: 'dark' });
    const tp = t.page;
    await tp.goto(A.url); await ready(tp);
    const look = () => tp.evaluate(() => ({ attr: document.documentElement.dataset.theme ?? null, label: $('#themeBtn').getAttribute('aria-label'), title: $('#themeBtn').title,
      stored: localStorage.getItem('sp.theme'), bg: getComputedStyle(document.body).backgroundColor, scheme: getComputedStyle(document.documentElement).colorScheme }));
    let s0 = await look();
    ok(s0.attr === null && s0.stored === null && s0.label === 'Switch to light theme' && s0.scheme === 'dark', `theme: first visit follows the OS (dark) and offers light (${JSON.stringify(s0)})`);
    await tp.click('#themeBtn');
    // the switch cross-fades colours for ~0.3 s; read them once it has settled
    await tp.waitForFunction(() => !document.documentElement.classList.contains('theme-switching') && getComputedStyle(document.body).backgroundColor === 'rgb(233, 237, 242)', null, { timeout: 3000 }).catch(() => {});
    let s1 = await look();
    ok(s1.attr === 'light' && s1.stored === 'light' && s1.label === 'Switch to dark theme' && s1.title === 'Switch to dark theme' && s1.scheme === 'light' && s1.bg === 'rgb(233, 237, 242)',
      `theme: clicking switches to light at once, relabels the button and remembers it (${JSON.stringify(s1)})`);
    await tp.reload(); await ready(tp);
    ok((await look()).attr === 'light', 'theme: light is kept after a reload');
    await tp.evaluate(() => { setView('timeline'); goLive(); });
    await tp.waitForSelector('.session'); await tp.waitForTimeout(500);
    await tp.screenshot({ path: path.join(OUT, 'desktop-timeline-light.png') });
    const overflowIn = async () => {
      const bad = [];
      for (const v of ['timeline', 'actions', 'sessions', 'engagement', 'summary']) { await tp.evaluate((v) => setView(v), v); await tp.waitForTimeout(400); if (!(await noOverflow(tp))) bad.push(v); }
      await tp.evaluate(() => openSettings()); await tp.waitForTimeout(300); if (!(await noOverflow(tp))) bad.push('settings');
      await tp.keyboard.press('Escape'); await tp.evaluate(() => setView('timeline'));
      return bad;
    };
    let bad = await overflowIn();
    ok(!bad.length, `theme: light, no horizontal overflow in any view or Settings (${bad.join(', ') || 'none'})`);
    await tp.focus('#themeBtn'); await tp.keyboard.press('Enter');
    let s2 = await look();
    ok(s2.attr === 'dark' && s2.stored === 'dark' && s2.label === 'Switch to light theme' && await focused(tp) === '#themeBtn',
      `theme: Enter on the focused button switches back to dark, focus stays on it (${JSON.stringify(s2)})`);
    await tp.reload(); await ready(tp);
    bad = await overflowIn();
    ok((await look()).attr === 'dark' && !bad.length, `theme: dark is kept after a reload, no horizontal overflow (${bad.join(', ') || 'none'})`);
    ok(t.errors.length === 0 && t.consoleErrors.length === 0, `theme: no page or console errors (${[...t.errors, ...t.consoleErrors].join(' | ')})`);
    await t.ctx.close();

    // an OS set to light, nothing chosen yet: light tokens through the fallback, button offers dark
    const u = await newPage(browser, A.url, { width: 1360, height: 900, scheme: 'light' });
    await u.page.goto(A.url); await ready(u.page);
    const su = await u.page.evaluate(() => ({ attr: document.documentElement.dataset.theme ?? null, label: $('#themeBtn').getAttribute('aria-label'), bg: getComputedStyle(document.body).backgroundColor }));
    ok(su.attr === null && su.label === 'Switch to dark theme' && su.bg === 'rgb(233, 237, 242)', `theme: an OS set to light gets the light theme until you choose (${JSON.stringify(su)})`);
    await u.ctx.close();
  }

  // ======================================================================= B. production: OIDC + egress policy
  const CLIENT_ID = 'activity-log-east', CLIENT_SECRET = crypto.randomBytes(18).toString('base64url');
  const idp = await startMockIdp({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, audience: 'activity-log-api', user: { sub: 'ana', name: 'Ana Analyst', groups: ['activity-log-users'] } });
  cleanups.push(() => idp.close());
  const fakeHost = new URL(fake.url).hostname;
  const B = await startWeb('prod', (port) => ({ REGION: 'east', OIDC_MODE: 'oidc', OIDC_ISSUER_URL: idp.issuer, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: CLIENT_SECRET,
    OIDC_REDIRECT_URI: `http://localhost:${port}/auth/callback`, OIDC_AUDIENCE: 'activity-log-api', OIDC_REQUIRED_GROUPS: 'activity-log-users',
    AL_SESSION_SECRET: crypto.randomBytes(36).toString('base64'), AI_ALLOWED_HOSTS: fakeHost }));
  const o = await newPage(browser, B.url);
  const op = o.page;
  await op.goto(B.url);                                           // → /auth/login → mock IdP → /auth/callback → back
  await ready(op);
  ok(idp.st.authorize.length === 1 && idp.st.authorize[0].code_challenge_method === 'S256' && idp.st.tokenCalls === 1, 'OIDC: opening the page signs in through PingIdentity (PKCE S256, one code exchange)');
  await op.waitForSelector('#account:not([hidden])');
  const badge = await op.evaluate(() => ({ init: $('#accountInitials').textContent, name: $('#accountName').textContent, form: $('#signOutForm').getAttribute('action'),
    method: $('#signOutForm').method, hidden: $('#signOutForm').hidden, label: $('#signOutBtn').getAttribute('aria-label') }));
  ok(badge.init === 'AA' && badge.name === 'Ana Analyst' && badge.form === '/auth/logout' && badge.method === 'post' && !badge.hidden && badge.label === 'Sign out Ana Analyst',
    `OIDC: account badge shows initials + name and a Sign out form posting to /auth/logout ${JSON.stringify(badge)}`);
  await op.locator('.appbar').screenshot({ path: path.join(OUT, 'oidc-account-badge.png') });

  // egress policy in Settings
  await op.click('#settingsBtn');
  await op.waitForSelector('#settingsScrim:not([hidden])');
  await op.fill('#aiUrl', 'https://api.openai.com/v1'); await op.fill('#aiModel', 'gpt-4o');
  const blocked = op.waitForResponse((r) => r.url().endsWith('/api/ai') && r.request().method() === 'POST');
  await op.click('#aiSave');
  const br = await blocked;
  const bj = await br.json();
  await op.waitForFunction(() => $('#aiUrl').getAttribute('aria-invalid') === 'true');
  const eg = await op.evaluate(() => ({ focus: document.activeElement?.id, msg: $('#aiMsg').textContent, bad: $('#aiMsg').classList.contains('bad'), desc: $('#aiUrl').getAttribute('aria-describedby') }));
  ok(br.status() === 400 && bj.code === 'ai_egress', `egress: a public AI address is refused by the server (400 ${bj.code})`);
  ok(eg.focus === 'aiUrl' && eg.bad && /allowed AI endpoints/.test(eg.msg) && /administrator/.test(eg.msg) && eg.desc === 'aiMsg', `egress: Address marked invalid, focused, with guidance (“${eg.msg}”)`);
  await (await op.$('#settingsScrim .picker')).screenshot({ path: path.join(OUT, 'settings-egress-error.png') });
  await op.fill('#aiUrl', fake.url);
  ok(await op.getAttribute('#aiUrl', 'aria-invalid') === null, 'egress: editing the address clears the error mark');
  await op.fill('#aiModel', 'fake-model');
  await op.click('#aiSave');
  await op.waitForFunction(() => /Connected/.test($('#aiMsg').textContent), null, { timeout: 10000 });
  ok((await api(op, '/api/ai')).j.baseUrl === fake.url, 'egress: an allowed internal address is saved');
  await op.keyboard.press('Escape');

  // expired sign-in → prompt → sign in again
  const before = idp.st.authorize.length;
  await o.ctx.clearCookies();
  await op.waitForSelector('#authAlert:not([hidden])', { timeout: 10000 });
  ok(/sign-in has expired/.test(await op.textContent('#authAlert')) && await op.isVisible('#authSignIn') && await op.textContent('#recText') === 'Signed out',
    'expired sign-in: “Your sign-in has expired” with Sign in again; status says Signed out');
  await op.waitForFunction(() => /Sign in to see your activity/.test(document.querySelector('#timeline .empty-state h3')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
  const overlap = await op.evaluate(() => {
    const a = $('#authAlert').getBoundingClientRect(), t = document.querySelector('.seg')?.getBoundingClientRect();
    const hits = !!(t && a.left < t.right && a.right > t.left && a.top < t.bottom && a.bottom > t.top);
    return { hitsTabs: hits };
  });
  ok(await op.isHidden('#account') && !overlap.hitsTabs, 'expired sign-in: stale account badge visually hidden and alert does not overlap view tabs');
  ok(await op.locator('#timeline .empty-state h3').textContent().catch(() => '') === 'Sign in to see your activity'
    && await op.locator('#timeline .empty-state button', { hasText: 'Sign in again' }).isVisible().catch(() => false)
    && !(await op.locator('#timeline .empty-state', { hasText: 'Start recording' }).count()),
    'expired sign-in: the timeline asks you to sign in again instead of offering Start recording');
  await op.screenshot({ path: path.join(OUT, 'oidc-session-expired.png') });
  await op.click('#authSignIn');
  await op.waitForURL((u) => u.pathname === '/' && u.origin === new URL(B.url).origin, { timeout: 10000 });
  await ready(op);
  await op.waitForSelector('#account:not([hidden])');
  ok(idp.st.authorize.length === before + 1 && await op.isHidden('#authAlert'), 'Sign in again: back through PingIdentity to the same page, signed in, prompt gone');

  // sign out
  const logout = op.waitForRequest((r) => new URL(r.url()).pathname === '/auth/logout');
  await op.click('#signOutBtn');
  const lr = await logout;
  await op.waitForURL((u) => u.pathname === '/idp/startSLO.ping', { timeout: 10000 });
  const slo = idp.st.endSession.at(-1);
  const cookies = (await o.ctx.cookies()).filter((c) => /session/.test(c.name) && c.value);
  ok(lr.method() === 'POST', 'Sign out: submits POST /auth/logout');
  ok(slo?.client_id === CLIENT_ID && slo.post_logout_redirect_uri === new URL('/', B.url).href && !cookies.length, `Sign out: PingIdentity end-session with post_logout_redirect_uri, session cookie gone (${JSON.stringify(slo)})`);
  ok(o.errors.length === 0, `OIDC: no uncaught page errors (${o.errors.join(' | ')})`);
  await o.ctx.close();
} catch (e) {
  ok(false, `crashed: ${e.stack}`);
} finally {
  for (const c of cleanups.reverse()) await Promise.resolve().then(c).catch(() => {});
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
