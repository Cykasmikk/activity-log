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
const TEST_TRAINING_KEY = crypto.randomBytes(32).toString('base64');   // production regions need it while training is on; throwaway, made at run time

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
  await p.waitForFunction(() => S.status?.recording && !recAction, null, { timeout: 10000 });   // Start has finished (not still “Starting recorder…”)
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

  // open one session (one at a time: there is no way to open several together)
  ok(await p.locator('#openSelBtn, #openAllBtn, .sess input[type=checkbox]').count() === 0, 'Sessions: no “Open selected” / “Open all” / selection boxes (one session at a time)');
  await row2().getByRole('button', { name: /^Open / }).click();
  await p.waitForSelector('#actionsView:not([hidden]) .act-row', { timeout: 10000 });
  ok(/Case 48213 review/.test(await p.textContent('#sessionBannerText')), 'Open: Actions shows that session with a banner');
  await p.click('#sessionBack');
  await p.waitForFunction(() => S.mode === 'live' && !S.openSession);
  ok(true, 'Back to live: leaves the opened session');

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
  await p.uncheck('#kinds input[value="in"]');
  await p.uncheck('#kinds input[value="seen"]');
  await p.waitForSelector('#timeline .empty-state');
  ok(/Nothing matches your filters/.test(await p.textContent('#timeline')), 'Event types: turning all off says nothing matches');
  await p.locator('#timeline .empty-state button', { hasText: 'Clear filters' }).click();
  ok(await p.locator('#kinds input:checked').count() === 7 && await p.locator('.session').count() > 0, 'Clear filters: every event type back on, rows back');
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
  await p.evaluate(() => closeSession());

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

  // ---- Settings dialog: four tabs (AI model, Storage, Sites & apps, Capabilities)
  await p.click('#settingsBtn');
  await p.waitForSelector('#settingsScrim:not([hidden])');
  await p.waitForFunction(() => document.activeElement?.closest('#settingsScrim'));
  ok(await insideOf(p, '#settingsScrim'), `Settings: focus moves into the dialog (${await focused(p)})`);
  const tabs = () => p.evaluate(() => ({
    selected: [...document.querySelectorAll('#setTabs [role=tab]')].filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.id),
    visible: [...document.querySelectorAll('.set-panes > [role=tabpanel]')].filter((x) => !x.hidden).map((x) => x.id),
    roving: [...document.querySelectorAll('#setTabs [role=tab]')].map((t) => t.tabIndex),
    list: $('#setTabs').getAttribute('role'), labelled: [...document.querySelectorAll('.set-panes > [role=tabpanel]')].every((x) => x.getAttribute('aria-labelledby') || x.getAttribute('aria-label')),
  }));
  let tb = await tabs();
  ok(tb.list === 'tablist' && JSON.stringify(tb.selected) === '["tabAi"]' && JSON.stringify(tb.visible) === '["paneAi"]' && tb.roving.filter((x) => x === 0).length === 1 && tb.labelled,
    `Settings: opens on AI model (no folder to choose on the web), one tab in the Tab order, panels labelled (${JSON.stringify(tb)})`);
  ok(await p.isVisible('#aiCard') && /Connected/.test(await p.textContent('#aiCardTitle')) && /fake-model on 127\.0\.0\.1/.test(await p.textContent('#aiCardSub'))
    && await p.getAttribute('#aiDot', 'data-state') === 'on', `AI model: status card "${await p.textContent('#aiCardTitle')} · ${await p.textContent('#aiCardSub')}", green tab dot`);
  await p.focus('#tabAi');
  await p.keyboard.press('ArrowDown');
  tb = await tabs();
  ok(JSON.stringify(tb.selected) === '["tabStorage"]' && JSON.stringify(tb.visible) === '["paneStorage"]' && await focused(p) === '#tabStorage', 'Settings tabs: ArrowDown moves to Storage and shows it');
  ok(await p.isVisible('#setBrowser') && await p.isHidden('#setFolder') && await p.isHidden('#setSave') && await p.textContent('#setCancel') === 'Close', 'Storage: web keeps sessions in the container: nothing to choose, one Close button');
  const meter = await p.evaluate(() => ({ text: $('#setUsage').textContent, bar: !$('#setUsageBar').hidden, now: $('#setUsageBar').getAttribute('aria-valuenow'), role: $('#setUsageBar').getAttribute('role') }));
  ok(/Using/.test(meter.text) && (!meter.bar || (meter.role === 'meter' && meter.now !== null)), `Storage: usage card (${meter.text}${meter.bar ? `, meter ${meter.now}%` : ''})`);
  await p.keyboard.press('End');
  ok(JSON.stringify((await tabs()).selected) === '["tabLook"]' && await focused(p) === '#tabLook', 'Settings tabs: End goes to Appearance');
  ok(await p.locator('#paneLook input[name=lookPalette]').count() === 5 && await p.isChecked('#paneLook input[name=lookPalette][value=teal]') && await p.isChecked('#paneLook input[name=lookMode][value=system]'),
    'Appearance: four Patina palettes (Teal chosen) and the mode set to match the system');
  await p.keyboard.press('ArrowUp');
  ok(JSON.stringify((await tabs()).selected) === '["tabCaps"]' && await focused(p) === '#tabCaps', 'Settings tabs: ArrowUp goes back to Capabilities');
  ok(await p.locator('#setCaps li .cap-mark[role="img"][aria-label]').count() === await p.locator('#setCaps li').count() && await p.locator('#setCaps li').count() > 5, 'Capabilities: every mark has a spoken Yes/Partly/No');
  await p.keyboard.press('ArrowUp');
  ok(JSON.stringify((await tabs()).visible) === '["panePlat"]', 'Settings tabs: ArrowUp goes back to Sites & apps');
  ok(await p.isVisible('#platList') || await p.isVisible('#platEmpty'), 'Sites & apps: the list, or a note saying when sites appear');
  await p.keyboard.press('Home');
  ok(JSON.stringify((await tabs()).visible) === '["paneAi"]', 'Settings tabs: Home goes back to AI model');
  for (let i = 0; i < 40; i++) await p.keyboard.press('Tab');
  ok(await insideOf(p, '#settingsScrim'), 'Settings: Tab stays inside the dialog');
  await p.click('#tabAi');

  // AI model: the model is picked from the endpoint's list, not typed
  ok(await p.isHidden('#aiModel') && await p.isVisible('#aiModelSelect') && await p.inputValue('#aiModelSelect') === 'fake-model', 'AI model: the saved model is selected in the picker; no free-text box');
  const opts = await p.$$eval('#aiModelSelect option', (o) => o.map((x) => x.value));
  ok(['fake-model', 'fake-vision', 'qwen3:8b', 'llama-3.3-70b-instruct'].every((m) => opts.includes(m)) && opts.at(-1) === '__custom__', `AI model: the picker lists the endpoint's models, then Custom model ID… (${opts.join(', ')})`);
  ok(await p.inputValue('#aiVisionSelect') === '' && /Same as primary model/.test(await p.textContent('#aiVisionSelect option[value=""]')), 'Vision model: "Same as primary model" by default');
  await p.fill('#aiUrl', 'not a url');
  await p.click('#aiSave');
  await p.waitForFunction(() => $('#aiMsg').classList.contains('bad'));
  ok((await p.textContent('#aiMsg')).length > 5, `AI model › invalid address: says why (${await p.textContent('#aiMsg')})`);
  // key: hidden by default, Show/Hide toggle
  await p.fill('#aiKey', 'sk-local-test');
  ok(await p.getAttribute('#aiKey', 'type') === 'password' && await p.getAttribute('#aiKeyToggle', 'aria-pressed') === 'false', 'API key: hidden while typed');
  await p.click('#aiKeyToggle');
  ok(await p.getAttribute('#aiKey', 'type') === 'text' && await p.getAttribute('#aiKeyToggle', 'aria-pressed') === 'true' && await p.getAttribute('#aiKeyToggle', 'aria-label') === 'Hide key', 'API key: Show key reveals it (aria-pressed, label Hide key)');
  await p.click('#aiKeyToggle');
  ok(await p.getAttribute('#aiKey', 'type') === 'password', 'API key: Hide key hides it again');
  // Fetch models
  await p.fill('#aiUrl', fake.url);
  const listing = p.waitForResponse((r) => r.url().endsWith('/api/ai') && r.request().method() === 'POST' && /listModels/.test(r.request().postData() ?? ''));
  await p.click('#aiFetchModels');
  const lj = await (await listing).json();
  await p.waitForFunction(() => /Found 4 models/.test($('#aiMsg').textContent), null, { timeout: 10000 });
  ok(lj.up === true && lj.models.length === 4 && await p.isEnabled('#aiFetchModels') && /4 models at this endpoint/.test(await p.textContent('#aiModelHint')), `Fetch models: the endpoint's GET /models fills the pickers (${lj.models.join(', ')})`);
  await p.selectOption('#aiModelSelect', 'qwen3:8b');
  ok(await p.inputValue('#aiModel') === 'qwen3:8b' && await p.isHidden('#aiModel'), 'AI model: picking qwen3:8b chooses it');
  await p.selectOption('#aiVisionSelect', 'fake-vision');
  ok(await p.inputValue('#aiVision') === 'fake-vision' && await p.isHidden('#aiVision'), 'Vision model: picked from the same list');
  await p.selectOption('#aiModelSelect', '__custom__');
  ok(await p.isVisible('#aiModel') && await focused(p) === '#aiModel', 'AI model › Custom model ID…: a text box appears, focused');
  await p.fill('#aiModel', 'my-finetune');
  await p.selectOption('#aiVisionSelect', '__custom__');
  ok(await p.isVisible('#aiVision'), 'Vision model › Custom vision model…: a text box appears');
  await p.fill('#aiVision', ''); await p.selectOption('#aiVisionSelect', '');
  ok(await p.inputValue('#aiVision') === '' && await p.isHidden('#aiVision'), 'Vision model: back to "Same as primary model"');
  await p.selectOption('#aiModelSelect', 'fake-model');
  ok(await p.inputValue('#aiModel') === 'fake-model' && await p.isHidden('#aiModel'), 'AI model: back to a listed model hides the text box');
  await p.fill('#aiKey', '');
  await p.click('#aiTest');
  await p.waitForFunction(() => /Works/.test($('#aiMsg').textContent), null, { timeout: 10000 });
  ok(true, 'AI model › Test connection: “Works.”');
  await p.click('#aiSave');
  await p.waitForFunction(() => /Connected/.test($('#aiMsg').textContent), null, { timeout: 10000 });
  ok(await p.isVisible('#aiClear') && await p.getAttribute('#aiCard', 'data-state') === 'on' && (await api(p, '/api/ai')).j.model === 'fake-model', 'AI model › Save model: connected, card green, Disconnect offered');
  await p.selectOption('#aiVisionSelect', 'fake-vision');
  await p.evaluate(() => { for (const el of document.querySelectorAll('#settingsScrim .picker-body, #paneAi')) el.scrollTop = 0; document.activeElement?.blur(); });
  await (await p.$('#settingsScrim .picker')).screenshot({ path: path.join(OUT, 'settings-redesign.png') });
  await p.click('#tabStorage'); await p.evaluate(() => document.activeElement?.blur());
  await (await p.$('#settingsScrim .picker')).screenshot({ path: path.join(OUT, 'settings-storage.png') });
  await p.click('#tabCaps'); await p.evaluate(() => document.activeElement?.blur());
  await (await p.$('#settingsScrim .picker')).screenshot({ path: path.join(OUT, 'settings-capabilities.png') });
  await p.click('#tabAi');
  await p.selectOption('#aiVisionSelect', '');
  await p.click('#aiClear');
  await p.waitForFunction(() => /Not connected|Not answering/.test($('#aiMsg').textContent) || $('#aiClear').hidden, null, { timeout: 10000 });
  const cleared = (await api(p, '/api/ai')).j;
  ok(await p.isHidden('#aiClear') && cleared.baseUrl !== fake.url && await p.getAttribute('#aiDot', 'data-state') === 'off', `AI model › Disconnect: the saved model is cleared, dot neutral (${JSON.stringify({ baseUrl: cleared.baseUrl })})`);
  // "Runs locally on this machine" decides what Ask AI tells you about where your data goes
  const setLocal = async (want) => { if (await p.isChecked('#aiLocal') !== want) await p.click('#aiLocalRow .switch'); };
  ok(await p.isVisible('#aiLocalRow') && await p.getAttribute('#aiLocal', 'role') === 'switch', 'AI model: "Runs locally on this machine" is a switch (this machine, no managed policy)');
  await p.fill('#aiUrl', fake.url); await p.click('#aiFetchModels');
  await p.waitForFunction(() => [...$('#aiModelSelect').options].some((o) => o.value === 'fake-model'), null, { timeout: 10000 });
  await p.selectOption('#aiModelSelect', 'fake-model'); await setLocal(false); await p.click('#aiSave');
  await p.waitForFunction(() => /Connected/.test($('#aiMsg').textContent), null, { timeout: 10000 });
  await p.waitForFunction(() => /are sent there/.test($('#askModel').textContent), null, { timeout: 10000 }).catch(() => {});
  ok((await api(p, '/api/ai')).j.local === false && /fake-model.*are sent there/.test(await p.textContent('#askModel')),
    `AI model › local switch off: saved, and Ask AI says your question is sent to that model (${await p.textContent('#askModel')})`);
  await setLocal(true); await p.click('#aiSave');
  await p.waitForFunction(() => /Connected/.test($('#aiMsg').textContent), null, { timeout: 10000 });
  await p.waitForFunction(() => /nothing leaves it/.test($('#askModel').textContent), null, { timeout: 10000 }).catch(() => {});
  ok(/nothing leaves it/.test(await p.textContent('#askModel')), 'AI model › local switch on: Ask AI says nothing leaves it');
  await p.click('#tabPlat');
  const plat = p.locator('#platList input[type=checkbox]').first();
  if (await plat.count()) {
    const was = await plat.isChecked();
    const posted = p.waitForRequest((r) => r.url().endsWith('/api/platforms') && r.method() === 'POST');
    await plat.click();
    ok(JSON.parse((await posted).postData()).social === !was, 'Sites and apps: switching one saves it');
  } else ok(await p.isVisible('#platEmpty'), 'Sites and apps: none yet, and it says when they appear');
  await p.click('#tabStorage');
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

  // ---- app shell: sidebar navigation, view title, desktop collapse, phone drawer
  {
    const d = await newPage(browser, A.url, { width: 1360, height: 900, scheme: 'dark' });
    const dp = d.page;
    await dp.goto(A.url); await ready(dp);
    const nav = await dp.evaluate(() => ({ inSide: !!$('#viewSeg').closest('#sidebar'), inMain: !!$('#main #viewSeg'), dock: ['#settingsBtn', '#themeBtn'].every((x) => $(x).closest('.side-dock')),
      bar: [...document.querySelectorAll('.appbar-right > *')].map((x) => x.id || x.className).join(','), title: $('#viewTitle').textContent }));
    ok(nav.inSide && !nav.inMain && nav.dock && !/settingsBtn|themeBtn|account/.test(nav.bar) && nav.title === 'Timeline',
      `shell: views live in the sidebar, Settings + theme in its dock, the app bar keeps only live controls (${JSON.stringify(nav)})`);
    const titles = [];
    for (const [v, t] of [['actions', 'Actions'], ['sessions', 'Sessions'], ['engagement', 'Engagement'], ['summary', 'AI summary'], ['timeline', 'Timeline']]) {
      await dp.click(`#viewSeg [data-view="${v}"]`); await dp.waitForTimeout(250);
      const st = await dp.evaluate((v) => ({ title: $('#viewTitle').textContent, on: $('#viewSeg [aria-pressed="true"]')?.dataset.view, view: S.view }), v);
      if (st.title !== t || st.on !== v || st.view !== v) titles.push(`${v}: ${JSON.stringify(st)}`);
    }
    ok(!titles.length, `shell: each sidebar view switches the view and names it in the app bar (${titles.join('; ') || 'all five'})`);
    const edge = await dp.evaluate(() => { const c = getComputedStyle($('#viewSeg [aria-pressed="true"]')); return { radius: c.borderRadius, bg: c.backgroundImage }; });
    ok(edge.radius === '0px' && /radial-gradient/.test(edge.bg) && !/999/.test(edge.radius), `shell: the current view is a dissolving well with a rule, not a pill (${edge.radius})`);
    // collapse to the icon rail, remembered across a reload
    await dp.click('#sideToggle'); await dp.waitForTimeout(400);
    const col = async () => dp.evaluate(() => ({ on: $('#layout').classList.contains('side-collapsed'), w: Math.round($('#sidebar').getBoundingClientRect().width), exp: $('#sideToggle').getAttribute('aria-expanded'),
      label: $('#sideToggle').getAttribute('aria-label'), stored: localStorage.getItem('sp.sideCollapsed'), over: document.documentElement.scrollWidth > innerWidth,
      navNamed: [...document.querySelectorAll('#viewSeg [data-view]')].every((b) => b.title && b.textContent.trim()) }));
    let c1 = await col();
    ok(c1.on && c1.w === 60 && c1.exp === 'false' && c1.label === 'Expand sidebar' && c1.stored === '1' && !c1.over && c1.navNamed,
      `shell: Collapse sidebar shrinks it to a 60px icon rail, named for screen readers and tooltips, no overflow (${JSON.stringify(c1)})`);
    await dp.screenshot({ path: path.join(OUT, 'desktop-collapsed.png') });
    await dp.click('#viewSeg [data-view="sessions"]'); await dp.waitForTimeout(250);
    ok(await dp.textContent('#viewTitle') === 'Sessions', 'shell: the collapsed rail still switches views in one click');
    await dp.click('#viewSeg [data-view="timeline"]');
    await dp.reload(); await ready(dp);
    c1 = await col();
    ok(c1.on && c1.w === 60 && c1.label === 'Expand sidebar', `shell: the collapsed rail is kept after a reload (${JSON.stringify(c1)})`);
    await dp.focus('#sideToggle'); await dp.keyboard.press('Enter'); await dp.waitForTimeout(400);
    c1 = await col();
    ok(!c1.on && c1.w === 232 && c1.exp === 'true' && c1.stored === null && !c1.over && await focused(dp) === '#sideToggle',
      `shell: Enter on Expand sidebar restores it, forgets the choice, focus stays (${JSON.stringify(c1)})`);
    ok(d.errors.length === 0 && d.consoleErrors.length === 0, `shell (desktop): no page or console errors (${[...d.errors, ...d.consoleErrors].join(' | ')})`);
    await d.ctx.close();

    // phone: the sidebar is a slide-over drawer
    const m = await newPage(browser, A.url, { width: 375, height: 812, scheme: 'light' });
    const mp = m.page;
    await mp.goto(A.url); await ready(mp);
    const dr = () => mp.evaluate(() => ({ open: $('#layout').classList.contains('side-open'), exp: $('#sideDrawerBtn').getAttribute('aria-expanded'), scrim: !$('#sideScrim').hidden,
      left: Math.round($('#sidebar').getBoundingClientRect().left), vis: getComputedStyle($('#sidebar')).visibility, over: document.documentElement.scrollWidth > innerWidth,
      focus: document.activeElement?.id || document.activeElement?.dataset?.view || document.activeElement?.tagName }));
    let m0 = await dr();
    ok(!m0.open && m0.exp === 'false' && m0.vis === 'hidden' && !m0.over && await mp.isVisible('#sideDrawerBtn') && await mp.isHidden('#sideToggle'),
      `drawer (375px): closed at first, the app bar shows the navigation button, no overflow (${JSON.stringify(m0)})`);
    await mp.click('#sideDrawerBtn'); await mp.waitForTimeout(400);
    let m1 = await dr();
    ok(m1.open && m1.exp === 'true' && m1.scrim && m1.left === 0 && m1.vis === 'visible' && m1.focus === 'timeline' && !m1.over,
      `drawer (375px): opens over the page with a scrim and moves focus to the current view (${JSON.stringify(m1)})`);
    await mp.screenshot({ path: path.join(OUT, 'mobile-drawer.png') });
    await mp.keyboard.press('Escape'); await mp.waitForTimeout(400);
    m1 = await dr();
    ok(!m1.open && m1.exp === 'false' && !m1.scrim && m1.vis === 'hidden' && m1.focus === 'sideDrawerBtn', `drawer (375px): Escape closes it and returns focus to the button (${JSON.stringify(m1)})`);
    await mp.click('#sideDrawerBtn'); await mp.waitForTimeout(400);
    await mp.click('#viewSeg [data-view="actions"]'); await mp.waitForTimeout(400);
    m1 = await dr();
    ok(!m1.open && m1.focus === 'sideDrawerBtn' && await mp.textContent('#viewTitle') === 'Actions' && !m1.over, `drawer (375px): choosing a view switches it and closes the drawer (${JSON.stringify(m1)})`);
    await mp.click('#sideDrawerBtn'); await mp.waitForTimeout(400);
    await mp.mouse.click(360, 400); await mp.waitForTimeout(400);
    ok(!(await dr()).open, 'drawer (375px): a click on the scrim closes it');
    await mp.evaluate(() => setView('timeline'));
    ok(m.errors.length === 0 && m.consoleErrors.length === 0, `drawer (375px): no page or console errors (${[...m.errors, ...m.consoleErrors].join(' | ')})`);
    await m.ctx.close();
  }

  // ---- theme: the app bar button switches dark <-> light, remembers it, and follows the OS until used
  {
    const css = ['patina-tokens.css', 'patina-fonts.css', 'style.css'].map((f) => fs.readFileSync(path.join(ROOT, 'viewer', f), 'utf8')).join('\n');
    // custom properties of a rule body (values may hold url("data:...;...") masks)
    const decls = (body) => [...body.matchAll(/(--[\w-]+)\s*:\s*((?:url\("[^"]*"\)|[^;}"])+)/g)].map(([, k, v]) => `${k}:${v.trim()}`).sort().join(';');
    // Paper = the [data-theme="light"] tokens plus the rules shared by every Paper theme; the OS fallback must say exactly the same
    const paper = decls([...css.matchAll(/^(?:\[data-theme="light"\]|:is\(\[data-theme="light"\], \[data-theme\$="-light"\]\)) ?\{([\s\S]*?)\}/gm)].map((m) => m[1]).join(';'));
    const osLight = decls(css.match(/:root:not\(\[data-theme\]\) \{([\s\S]*?)\n  \}/)?.[1] ?? '');
    const nProps = (paper.match(/(?:^|;)--/g) ?? []).length;
    ok(nProps >= 50 && paper === osLight, `theme: the chosen Paper theme and the OS-light fallback use identical tokens (${nProps} properties)`);
    const themes = [...css.matchAll(/^(?::root, )?\[data-theme="([\w-]+)"\] ?\{/gm)].map((m) => m[1]);
    ok(JSON.stringify(themes) === '["dark","light","black","black-light","burgundy","burgundy-light","ink","ink-light","neon","neon-light"]', `theme: all ten Patina themes are defined (${themes.join(', ')})`);
    ok(!/999px|@import|https?:\/\/(?!www\.w3\.org\/2000\/svg)/.test(css), 'theme: no pill radii, no @import, no external URL in the stylesheet');
    // WCAG AA for every text colour on every surface it sits on, in all ten themes
    const lum = (h) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
    const lowAA = [];
    for (const m of css.matchAll(/^(?::root, )?\[data-theme="([\w-]+)"\] ?\{([\s\S]*?)\}/gm)) {
      const tk = Object.fromEntries([...m[2].matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-f]{6})/gi)].map((x) => [x[1], x[2]]));
      const pairs = ['--ink', '--ink-muted', '--seaglass-ink', '--danger-ink', '--warning-ink'].flatMap((f) => ['--ground', '--surface-1', '--surface-2', '--surface-3', '--well'].map((b) => [f, b]))
        .concat([['--on-primary', '--primary'], ['--on-secondary', '--secondary'], ['--on-seaglass', '--seaglass'], ['--on-accent', '--accent'], ['--on-danger', '--danger'], ['--on-warning', '--warning'], ['--ink', '--seaglass-wash'], ['--ink', '--danger-wash'], ['--ink', '--warning-wash'], ['--danger-ink', '--danger-wash'], ['--seaglass-ink', '--seaglass-wash'], ['--warning-ink', '--warning-wash']]);
      for (const [f, b] of pairs) if (!tk[f] || !tk[b] || ratio(tk[f], tk[b]) < 4.5) lowAA.push(`${m[1]} ${f}/${b} ${tk[f] && tk[b] ? ratio(tk[f], tk[b]).toFixed(2) : 'missing'}`);
    }
    ok(!lowAA.length, `theme: every text colour is WCAG AA (4.5:1) on its surfaces in all ten themes (${lowAA.join(', ') || 'ok'})`);
    // Neon's magenta focus ring is its own token; a focus ring (non-text) needs 3:1 on the surfaces it is drawn over
    const neonRing = [];
    for (const m of css.matchAll(/^\[data-theme="(neon(?:-light)?)"\] ?\{([\s\S]*?)\}/gm)) {
      const tk = Object.fromEntries([...m[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((x) => [x[1], x[2].trim()]));
      if (tk['--focus-ring'] !== 'var(--accent)') neonRing.push(`${m[1]} --focus-ring is ${tk['--focus-ring']}`);
      for (const b of ['--ground', '--surface-1', '--surface-2', '--surface-3', '--well']) if (ratio(tk['--accent'], tk[b]) < 3) neonRing.push(`${m[1]} --accent/${b} ${ratio(tk['--accent'], tk[b]).toFixed(2)}`);
    }
    ok(!neonRing.length && /\[data-theme="neon"\] \{[\s\S]*?--accent: #e04fce/.test(css) && /\[data-theme="neon-light"\] \{[\s\S]*?--accent: #9f0f8e/.test(css),
      `theme: Neon and Neon Paper draw a magenta focus ring (the accent) at 3:1 or better on every surface (${neonRing.join(', ') || 'ok'})`);

    const t = await newPage(browser, A.url, { width: 1360, height: 900, scheme: 'dark' });
    const tp = t.page;
    await tp.goto(A.url); await ready(tp);
    const look = () => tp.evaluate(() => ({ attr: document.documentElement.dataset.theme ?? null, label: $('#themeBtn').getAttribute('aria-label'), title: $('#themeBtn').title,
      stored: localStorage.getItem('sp.theme'), bg: getComputedStyle(document.body).backgroundColor, scheme: getComputedStyle(document.documentElement).colorScheme }));
    let s0 = await look();
    ok(s0.attr === null && s0.stored === null && s0.label === 'Switch to light theme' && s0.scheme === 'dark', `theme: first visit follows the OS (dark) and offers light (${JSON.stringify(s0)})`);
    await tp.click('#themeBtn');
    // the switch cross-fades colours for ~0.3 s; read them once it has settled
    await tp.waitForFunction(() => !document.documentElement.classList.contains('theme-switching') && getComputedStyle(document.body).backgroundColor === 'rgb(244, 240, 231)', null, { timeout: 3000 }).catch(() => {});
    let s1 = await look();
    ok(s1.attr === 'light' && s1.stored === 'light' && s1.label === 'Switch to dark theme' && s1.title === 'Switch to dark theme' && s1.scheme === 'light' && s1.bg === 'rgb(244, 240, 231)',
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
    // ---- Patina palettes: Settings › Appearance picks one; the app bar button still flips Deep <-> Paper inside it
    const settled = (bg) => tp.waitForFunction((bg) => !document.documentElement.classList.contains('theme-switching') && getComputedStyle(document.body).backgroundColor === bg, bg, { timeout: 3000 }).catch(() => {});
    const pal = () => tp.evaluate(() => ({ attr: document.documentElement.dataset.theme ?? null, palette: localStorage.getItem('sp.palette'), mode: localStorage.getItem('sp.theme'),
      bg: getComputedStyle(document.body).backgroundColor, meta: document.querySelector('meta[name="theme-color"]')?.content ?? null,
      checked: document.querySelector('input[name=lookPalette]:checked')?.value, modeChecked: document.querySelector('input[name=lookMode]:checked')?.value, said: $('#announcer')?.textContent ?? '' }));
    await tp.evaluate(() => openSettings('look')); await tp.waitForTimeout(200);
    ok(await tp.isVisible('#paneLook') && await tp.getAttribute('#tabLook', 'aria-selected') === 'true', 'palette: openSettings("look") opens Settings › Appearance');
    await tp.screenshot({ path: path.join(OUT, 'settings-appearance.png') });
    await tp.click('#paneLook label.look-opt:has(input[value=burgundy])');
    await settled('rgb(47, 21, 25)');
    let p1 = await pal();
    ok(p1.attr === 'burgundy' && p1.palette === 'burgundy' && p1.mode === 'dark' && p1.bg === 'rgb(47, 21, 25)' && p1.checked === 'burgundy' && p1.modeChecked === 'dark',
      `palette: choosing Burgundy applies Deep Burgundy at once and remembers it (${JSON.stringify(p1)})`);
    await tp.keyboard.press('Escape');
    await tp.click('#themeBtn'); await settled('rgb(244, 240, 231)');
    p1 = await pal();
    ok(p1.attr === 'burgundy-light' && p1.mode === 'light' && p1.palette === 'burgundy' && p1.bg === 'rgb(244, 240, 231)', `palette: the app bar button flips to Burgundy Paper (${JSON.stringify(p1)})`);
    await tp.reload(); await ready(tp);
    p1 = await pal();
    ok(p1.attr === 'burgundy-light' && p1.checked === 'burgundy' && p1.modeChecked === 'light' && p1.meta === '#f4f0e7', `palette: kept after a reload, Appearance shows it, title bar colour follows (${JSON.stringify(p1)})`);
    await tp.evaluate(() => { setView('timeline'); goLive(); }); await tp.waitForSelector('.session'); await tp.waitForTimeout(400);
    await tp.screenshot({ path: path.join(OUT, 'palette-burgundy-light.png') });
    // keyboard: arrow keys move through the native radio group
    await tp.evaluate(() => openSettings('look')); await tp.waitForTimeout(200);
    await tp.focus('#paneLook input[name=lookPalette][value=burgundy]'); await tp.keyboard.press('ArrowRight'); await settled('rgb(244, 240, 231)');
    await tp.click('#paneLook label.look-mode:has(input[value=dark])'); await settled('rgb(20, 30, 49)'); await tp.waitForTimeout(150);
    p1 = await pal();
    ok(p1.attr === 'ink' && p1.palette === 'ink' && p1.mode === 'dark' && /Dark theme|Ink palette/.test(p1.said), `palette: arrow keys reach Ink, Mode › Deep gives Deep Ink, both announced (${JSON.stringify(p1)})`);
    await tp.keyboard.press('Escape');
    await tp.screenshot({ path: path.join(OUT, 'palette-ink.png') });
    bad = await overflowIn();
    ok(!bad.length, `palette: Ink, no horizontal overflow in any view or Settings (${bad.join(', ') || 'none'})`);
    // ---- Neon (Patina e26cb54): Deep navy with a magenta accent and focus ring; the app bar button flips to Neon Paper
    const neon = () => tp.evaluate(() => { const cs = getComputedStyle(document.documentElement); return { attr: document.documentElement.dataset.theme ?? null, palette: localStorage.getItem('sp.palette'),
      ring: cs.getPropertyValue('--focus-ring').trim(), accent: cs.getPropertyValue('--accent').trim(), bg: getComputedStyle(document.body).backgroundColor,
      meta: document.querySelector('meta[name="theme-color"]')?.content ?? null, checked: document.querySelector('input[name=lookPalette]:checked')?.value, said: $('#announcer')?.textContent ?? '',
      modeRule: getComputedStyle(document.querySelector('#paneLook label.look-mode:has(input:checked)')).boxShadow }; });
    await tp.evaluate(() => openSettings('look')); await tp.waitForTimeout(200);
    await tp.click('#paneLook label.look-opt:has(input[value=neon])'); await settled('rgb(0, 8, 18)'); await tp.waitForTimeout(150);
    let n1 = await neon();
    ok(n1.attr === 'neon' && n1.palette === 'neon' && n1.checked === 'neon' && n1.bg === 'rgb(0, 8, 18)' && n1.ring === '#e04fce' && n1.accent === '#e04fce' && /Neon palette/.test(n1.said),
      `palette: Settings › Appearance › Neon applies Deep Neon at once, magenta --focus-ring, announced (${JSON.stringify(n1)})`);
    ok(/rgb\(224, 79, 206\)/.test(n1.modeRule), `palette: Neon marks the chosen mode with a magenta rule (${n1.modeRule})`);
    await tp.keyboard.press('Tab');
    const ringOn = await tp.evaluate(() => { const a = document.activeElement, el = a?.closest('.look-mode, .look-opt') ?? a; const s = getComputedStyle(el); return { style: s.outlineStyle, color: s.outlineColor, what: el?.className || el?.id || a?.tagName }; });
    ok(ringOn.style === 'solid' && ringOn.color === 'rgb(224, 79, 206)', `palette: in Neon the keyboard focus ring is magenta (${JSON.stringify(ringOn)})`);
    await tp.screenshot({ path: path.join(OUT, 'palette-neon-settings.png') });
    await tp.keyboard.press('Escape');
    await tp.click('#themeBtn'); await settled('rgb(255, 255, 255)'); await tp.waitForTimeout(150);
    n1 = await neon();
    ok(n1.attr === 'neon-light' && n1.palette === 'neon' && n1.bg === 'rgb(255, 255, 255)' && n1.ring === '#9f0f8e' && n1.meta === '#ffffff',
      `palette: the app bar button flips to Neon Paper, its own magenta focus ring, title bar colour follows (${JSON.stringify(n1)})`);
    await tp.evaluate(() => { setView('timeline'); goLive(); }); await tp.waitForTimeout(400);
    await tp.screenshot({ path: path.join(OUT, 'palette-neon-light.png') });
    await tp.evaluate(() => openSettings('look')); await tp.waitForTimeout(200);
    await tp.click('#paneLook label.look-mode:has(input[value=system])'); await tp.click('#paneLook label.look-opt:has(input[value=teal])'); await settled('rgb(0, 36, 36)');
    p1 = await pal();
    ok(p1.attr === null && p1.palette === null && p1.mode === null && p1.bg === 'rgb(0, 36, 36)', `palette: Teal + Match system forgets both choices and follows the OS again (${JSON.stringify(p1)})`);
    await tp.keyboard.press('Escape');
    ok(t.errors.length === 0 && t.consoleErrors.length === 0, `theme: no page or console errors (${[...t.errors, ...t.consoleErrors].join(' | ')})`);
    await t.ctx.close();

    // an OS set to light, nothing chosen yet: light tokens through the fallback, button offers dark
    const u = await newPage(browser, A.url, { width: 1360, height: 900, scheme: 'light' });
    await u.page.goto(A.url); await ready(u.page);
    const su = await u.page.evaluate(() => ({ attr: document.documentElement.dataset.theme ?? null, label: $('#themeBtn').getAttribute('aria-label'), bg: getComputedStyle(document.body).backgroundColor }));
    ok(su.attr === null && su.label === 'Switch to dark theme' && su.bg === 'rgb(244, 240, 231)', `theme: an OS set to light gets the light theme until you choose (${JSON.stringify(su)})`);
    await u.ctx.close();
  }

  // ---- what's shown is flushed: switching sessions, starting a recording from an open session, reloading mid-view
  {
    const fx = await newPage(browser, A.url, { width: 1360, height: 900, scheme: 'dark' });
    const fp = fx.page;
    await fp.goto(A.url); await ready(fp);
    // the shared session file (with people) again: the one imported above was deleted
    const imp = await api(fp, '/api/sessions/import', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: fs.readFileSync(FIXTURE, 'utf8') });
    ok(imp.status < 300, `flush: the shared session file is imported again (${imp.status})`);
    const list = (await api(fp, '/api/sessions')).j.sessions ?? [];
    const names = {};
    for (const s of list) names[s.id] = ((await api(fp, `/api/engagement?session=${encodeURIComponent(s.id)}`)).j.people ?? []).map((x) => x.name);
    // two sessions where the first has people the second doesn't
    let sA = null, sB = null, only = [];
    for (const a of list) for (const b of list) {
      if (sA || a.id === b.id) continue;
      const diff = names[a.id].filter((n) => !names[b.id].includes(n));
      if (diff.length) { sA = a.id; sB = b.id; only = diff; }
    }
    ok(sA && sB && only.length, `flush: two saved sessions with different people to switch between (${only.join(', ')})`);
    const shown = (sel) => fp.evaluate((sel) => $(sel).textContent, sel);
    await fp.evaluate((a) => { setView('engagement'); openSession(a); }, sA);
    await fp.waitForFunction((a) => EG.data?.session === a && $('#engBody').getAttribute('aria-busy') === 'false', sA, { timeout: 10000 });
    ok(only.some((n) => names[sA].includes(n)) && (await shown('#engBody')).includes(only[0]), `flush: session A's people show in Engagement (${only[0]})`);
    const at = await fp.evaluate((b) => { openSession(b); return { data: EG.data, id: EG.id, pick: EG.pick, actions: S.actions, busy: $('#engBody').getAttribute('aria-busy'), text: $('#engBody').textContent }; }, sB);
    ok(at.data === null && at.id === null && at.pick === null && at.actions === null && at.busy === 'true' && !only.some((n) => at.text.includes(n)),
      `flush: opening session B drops A's Engagement and Actions at once, a skeleton in their place (${JSON.stringify({ ...at, text: at.text.slice(0, 60) })})`);
    await fp.waitForFunction((b) => EG.data?.session === b && $('#engBody').getAttribute('aria-busy') === 'false', sB, { timeout: 10000 });
    let txt = await shown('#engBody');
    ok(!only.some((n) => txt.includes(n)), `flush: session B's Engagement never shows A's people (${only.join(', ')})`);
    await fp.evaluate(() => setView('summary'));
    await fp.waitForFunction((b) => EG.data?.session === b, sB, { timeout: 10000 });
    const sum = await fp.evaluate((a) => { openSession(a); return { data: EG.data, busy: $('#sumBody').getAttribute('aria-busy') }; }, sA);
    await fp.waitForFunction((a) => EG.data?.session === a && $('#sumBody').getAttribute('aria-busy') === 'false', sA, { timeout: 10000 });
    ok(sum.data === null && sum.busy === 'true', `flush: Summary switching sessions shows a skeleton, never the previous session's summary (${JSON.stringify(sum)})`);

    // an older session open on Engagement, then Start recording: back to live, only the new recording, nothing of the old one
    await fp.evaluate((a) => { setView('engagement'); openSession(a); }, sA);
    await fp.waitForFunction((a) => EG.data?.session === a, sA, { timeout: 10000 });
    await fp.click('#startBtn'); await fp.click('#startMenu [data-mode="all"]');
    await fp.waitForFunction(() => S.status?.recording && S.mode === 'live' && !S.openSession && EG.data?.session === S.status.session?.id, null, { timeout: 20000 });
    const live = await fp.evaluate(() => ({ mode: S.mode, open: S.openSession, live: $('#liveBtn').getAttribute('aria-pressed'), from: S.rangeStart?.toISOString(), started: S.status.session.started_at,
      session: EG.data.session, current: S.status.session.id, recording: EG.data.recording, text: $('#engBody').textContent,
      older: [...S.events.values()].filter((e) => Date.parse(e.time) < Date.parse(S.status.session.started_at)).length }));
    ok(live.mode === 'live' && live.open === null && live.live === 'true' && live.session === live.current && live.recording === true && !only.some((n) => live.text.includes(n)),
      `flush: Start recording leaves the open session for live, Engagement shows the new recording only (${JSON.stringify({ ...live, text: live.text.slice(0, 60) })})`);
    ok(Date.parse(live.from) === Date.parse(live.started) && live.older === 0, `flush: the live Timeline starts at the new recording, nothing earlier mixed in (${live.from} / ${live.started}, ${live.older} older)`);
    await fp.evaluate(() => setView('actions'));
    await fp.waitForFunction(() => S.actions && !S.actions.error, null, { timeout: 10000 });
    ok(await fp.evaluate(() => +actionsRange()[0] === Date.parse(S.status.session.started_at)), 'flush: live Actions are scoped to the new recording');
    // reload mid-recording: the views wait for the status before loading, then show the current recording
    const order = [];
    fp.on('request', (r) => { const u = new URL(r.url()); if (/^\/api\/(status|engagement|actions|feed|sessions)$/.test(u.pathname)) order.push(`req ${u.pathname}`); });
    fp.on('requestfinished', (r) => { if (new URL(r.url()).pathname === '/api/status') order.push('done /api/status'); });
    const early = () => order.slice(0, Math.max(0, order.indexOf('done /api/status'))).filter((x) => x !== 'req /api/status');
    await fp.reload(); await ready(fp);
    await fp.waitForFunction(() => S.actions && !S.actions.error, null, { timeout: 10000 });
    let r1 = await fp.evaluate(() => ({ view: S.view, from: +actionsRange()[0], started: Date.parse(S.status.session?.started_at ?? ''), busy: $('#actionList').getAttribute('aria-busy') }));
    ok(order.includes('done /api/status') && !early().length && r1.view === 'actions' && r1.from === r1.started && r1.busy === 'false',
      `flush: reload on Actions waits for /api/status, then loads the current recording (${JSON.stringify({ early: early(), ...r1 })})`);
    await fp.evaluate(() => setView('engagement'));
    order.length = 0;
    await fp.reload(); await ready(fp);
    await fp.waitForFunction(() => EG.data && $('#engBody').getAttribute('aria-busy') === 'false', null, { timeout: 10000 });
    r1 = await fp.evaluate(() => ({ view: S.view, session: EG.data.session, current: S.status.session?.id, error: EG.data.error ?? null }));
    ok(order.includes('done /api/status') && !early().length && r1.view === 'engagement' && r1.session === r1.current && !r1.error,
      `flush: reload on Engagement waits for /api/status, then shows the recording session (${JSON.stringify({ early: early(), ...r1 })})`);
    await fp.click('#stopBtn');
    await fp.waitForFunction(() => S.status && !S.status.recording, null, { timeout: 15000 });
    ok(fx.errors.length === 0 && fx.consoleErrors.length === 0, `flush: no page or console errors (${[...fx.errors, ...fx.consoleErrors].join(' | ')})`);
    await fx.ctx.close();
  }

  // ======================================================================= B. production: OIDC + egress policy
  const CLIENT_ID = 'activity-log-east', CLIENT_SECRET = crypto.randomBytes(18).toString('base64url');
  const idp = await startMockIdp({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, audience: 'activity-log-api', user: { sub: 'ana', name: 'Ana Analyst', groups: ['activity-log-users', 'al-admins'] } });   // Ana runs the deployment: she sets its AI model
  cleanups.push(() => idp.close());
  const fakeHost = new URL(fake.url).hostname;
  const B = await startWeb('prod', (port) => ({ REGION: 'east', RETENTION_TRAINING_DAYS: '730', TRAINING_PSEUDONYM_KEY: TEST_TRAINING_KEY, TRAINING_ADMIN_GROUPS: 'al-training-admins', OIDC_ADMIN_GROUPS: 'al-admins', OIDC_MODE: 'oidc', OIDC_ISSUER_URL: idp.issuer, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: CLIENT_SECRET,
    OIDC_REDIRECT_URI: `http://localhost:${port}/auth/callback`, OIDC_AUDIENCE: 'activity-log-api', OIDC_REQUIRED_GROUPS: 'activity-log-users',
    AL_SESSION_SECRET: crypto.randomBytes(36).toString('base64'), AI_ALLOWED_HOSTS: fakeHost }));
  // the sign-in screen: GET / → /auth/signin, styled, both themes, no script, no errors
  for (const scheme of ['dark', 'light']) {
    const sp = await newPage(browser, B.url, { width: 1360, height: 900, scheme });
    const csp = [];
    sp.page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) csp.push(m.text()); });
    await sp.page.goto(`${B.url}?view=sessions`);
    await sp.page.waitForSelector('a.cta');
    const look = await sp.page.evaluate(() => ({ path: location.pathname + location.search, h1: document.querySelector('h1').textContent, cta: document.querySelector('a.cta').textContent.trim(),
      href: document.querySelector('a.cta').getAttribute('href'), pill: document.querySelector('.region').textContent.trim(), bg: getComputedStyle(document.body).backgroundColor,
      ink: getComputedStyle(document.body).color, scripts: document.scripts.length, scriptSrc: document.scripts[0]?.getAttribute('src') ?? null, living: !!document.querySelector('.pt-living canvas.pt-living__gl'), over: document.documentElement.scrollWidth > innerWidth }));
    ok(look.path === '/auth/signin?return=%2F%3Fview%3Dsessions' && look.h1 === 'Sign in to Activity Log' && look.cta === 'Sign in with PingIdentity SSO' && look.pill === 'east'
      && look.href === '/auth/login?return=%2F%3Fview%3Dsessions' && look.scripts === 1 && look.scriptSrc === '/auth/living.js' && look.living && !look.over,
      `sign-in screen (${scheme}): opening the app lands here with pt-living, region tag and “Sign in with PingIdentity SSO” (${JSON.stringify(look)})`);
    ok(scheme === 'dark' ? look.bg === 'rgb(0, 36, 36)' && look.ink === 'rgb(251, 246, 237)' : look.bg === 'rgb(244, 240, 231)' && look.ink === 'rgb(2, 40, 40)',
      `sign-in screen (${scheme}): Patina ${scheme === 'dark' ? 'Deep Teal' : 'Paper'} colours (${look.bg} / ${look.ink})`);
    await sp.page.screenshot({ path: path.join(OUT, `signin-oidc-${scheme}.png`) });
    await sp.page.setViewportSize({ width: 375, height: 760 });
    ok(!(await sp.page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), `sign-in screen (${scheme}): no horizontal overflow at 375px`);
    ok(sp.errors.length === 0 && sp.consoleErrors.length === 0 && !csp.length, `sign-in screen (${scheme}): no page, console or CSP errors (${[...sp.errors, ...sp.consoleErrors, ...csp].join(' | ')})`);
    await sp.ctx.close();
  }

  // the sign-in screen in Neon: chosen in the app (same origin), applied by /auth/living.js; other names are ignored
  for (const [palette, mode, want] of [['neon', 'dark', 'neon'], ['neon', 'light', 'neon-light'], ['<b>', 'dark', null], ['burgundy', 'dark', null]]) {
    const np = await newPage(browser, B.url, { width: 1360, height: 900, scheme: 'dark' });
    const csp = [];
    np.page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) csp.push(m.text()); });
    await np.ctx.addInitScript(([p, m]) => { try { localStorage.setItem('sp.palette', p); localStorage.setItem('sp.theme', m); } catch {} }, [palette, mode]);
    await np.page.goto(`${B.url}auth/signin`);
    await np.page.waitForSelector('a.cta');
    await np.page.waitForFunction(() => document.readyState === 'complete');
    const nl = await np.page.evaluate(() => { const h = document.querySelector('.pt-living'), hs = getComputedStyle(h), rs = getComputedStyle(document.documentElement);
      return { attr: document.documentElement.dataset.theme ?? null, bg: getComputedStyle(document.body).backgroundColor, paper: h.classList.contains('pt-hide--paper'),
        teal: hs.getPropertyValue('--pt-living-teal').trim(), glass: hs.getPropertyValue('--pt-living-glass').trim(), ring: rs.getPropertyValue('--focus-ring').trim(), scripts: document.scripts.length }; });
    const good = want === 'neon' ? nl.attr === 'neon' && nl.bg === 'rgb(0, 8, 18)' && !nl.paper && nl.teal === '#9a3fc8' && nl.glass === '#e04fce' && nl.ring === '#e04fce'
      : want === 'neon-light' ? nl.attr === 'neon-light' && nl.bg === 'rgb(255, 255, 255)' && nl.paper && nl.teal === '#ecd3f1' && nl.glass === '#9f0f8e' && nl.ring === '#9f0f8e'
        : nl.attr === null && nl.bg === 'rgb(0, 36, 36)';
    ok(good && nl.scripts === 1 && !csp.length && !np.errors.length && !np.consoleErrors.length,
      `sign-in screen: palette “${palette}” ${mode} → ${want ? `Neon Living backdrop (violet field, magenta glass and focus ring)` : 'the Teal screen'} (${JSON.stringify(nl)})`);
    if (want) await np.page.screenshot({ path: path.join(OUT, `signin-${want}.png`) });
    await np.ctx.close();
  }

  for (const [state, scheme, want] of [['forbidden', 'dark', /not in an authorized group/], ['failed', 'light', /Sign-in didn’t work/]]) {
    const ep = await newPage(browser, B.url, { width: 1360, height: 900, scheme });
    const resp = await ep.page.goto(`${B.url}auth/signin?error=${state}`);
    const t = await ep.page.evaluate(() => ({ banner: document.querySelector('.banner[role=alert]')?.textContent ?? '', cta: document.querySelector('a.cta')?.textContent.trim() }));
    ok(want.test(t.banner) && t.cta === (state === 'forbidden' ? 'Try another account' : 'Try again') && resp.status() === (state === 'forbidden' ? 403 : 200),
      `sign-in screen › ${state} (${scheme}): a readable error card with “${t.cta}”, not JSON (${resp.status()})`);
    await ep.page.screenshot({ path: path.join(OUT, `signin-oidc-${state}.png`) });
    await ep.ctx.close();
  }

  const o = await newPage(browser, B.url);
  const op = o.page;
  await op.goto(B.url);                                           // → /auth/signin
  await op.waitForURL((u) => u.pathname === '/auth/signin');
  await op.keyboard.press('Tab');
  ok(await op.evaluate(() => document.activeElement?.classList.contains('cta')), 'sign-in screen: the SSO button is the first thing Tab reaches');
  await op.click('a.cta');                                        // → /auth/login → mock IdP → /auth/callback → back
  await op.waitForURL((u) => u.pathname === '/' && u.origin === new URL(B.url).origin, { timeout: 10000 });
  await ready(op);
  ok(idp.st.authorize.length === 1 && idp.st.authorize[0].code_challenge_method === 'S256' && idp.st.tokenCalls === 1, 'OIDC: “Sign in with PingIdentity SSO” signs in through PingIdentity (PKCE S256, one code exchange) and opens the app');
  await op.waitForSelector('#account:not([hidden])');
  const badge = await op.evaluate(() => ({ init: $('#accountInitials').textContent, name: $('#accountName').textContent, form: $('#signOutForm').getAttribute('action'),
    method: $('#signOutForm').method, hidden: $('#signOutForm').hidden, label: $('#signOutBtn').getAttribute('aria-label') }));
  ok(badge.init === 'AA' && badge.name === 'Ana Analyst' && badge.form === '/auth/logout' && badge.method === 'post' && !badge.hidden && badge.label === 'Sign out Ana Analyst',
    `OIDC: account badge shows initials + name and a Sign out form posting to /auth/logout ${JSON.stringify(badge)}`);
  ok(await op.evaluate(() => !!$('#account').closest('.side-dock')), 'OIDC: the account card is docked at the bottom of the sidebar');
  await op.locator('.side-dock').screenshot({ path: path.join(OUT, 'oidc-account-badge.png') });

  // egress policy in Settings
  await op.click('#settingsBtn');
  await op.waitForSelector('#settingsScrim:not([hidden])');
  ok(await op.isHidden('#aiLocalRow'), 'managed deployment (egress policy): no "Runs locally on this machine" switch');
  await op.fill('#aiUrl', 'https://api.openai.com/v1');
  let blocked = op.waitForResponse((r) => r.url().endsWith('/api/ai') && r.request().method() === 'POST');
  await op.click('#aiFetchModels');
  let br = await blocked;
  await op.waitForFunction(() => $('#aiUrl').getAttribute('aria-invalid') === 'true' && $('#aiMsg').classList.contains('bad'));
  ok(br.status() === 400 && (await br.json()).code === 'ai_egress' && await focused(op) === '#aiUrl' && /administrator/.test(await op.textContent('#aiMsg')),
    'egress: Fetch models at a public AI address is refused (400 ai_egress), Address marked and focused');
  await op.selectOption('#aiModelSelect', '__custom__'); await op.fill('#aiModel', 'gpt-4o');
  blocked = op.waitForResponse((r) => r.url().endsWith('/api/ai') && r.request().method() === 'POST' && !/listModels/.test(r.request().postData() ?? ''));
  await op.click('#aiSave');
  br = await blocked;
  const bj = await br.json();
  await op.waitForFunction(() => $('#aiUrl').getAttribute('aria-invalid') === 'true');
  const eg = await op.evaluate(() => ({ focus: document.activeElement?.id, msg: $('#aiMsg').textContent, bad: $('#aiMsg').classList.contains('bad'), desc: $('#aiUrl').getAttribute('aria-describedby') }));
  ok(br.status() === 400 && bj.code === 'ai_egress', `egress: a public AI address is refused by the server (400 ${bj.code})`);
  ok(eg.focus === 'aiUrl' && eg.bad && /allowed AI endpoints/.test(eg.msg) && /administrator/.test(eg.msg) && eg.desc.split(' ').includes('aiMsg'), `egress: Address marked invalid, focused, with guidance (“${eg.msg}”)`);
  await (await op.$('#settingsScrim .picker')).screenshot({ path: path.join(OUT, 'settings-egress-error.png') });
  await op.fill('#aiUrl', fake.url);
  ok(await op.getAttribute('#aiUrl', 'aria-invalid') === null, 'egress: editing the address clears the error mark');
  await op.click('#aiFetchModels');
  await op.waitForFunction(() => [...$('#aiModelSelect').options].some((o) => o.value === 'fake-model'), null, { timeout: 10000 });
  ok(await op.getAttribute('#aiUrl', 'aria-invalid') === null, 'egress: models listed from the allowed internal address');
  await op.selectOption('#aiModelSelect', 'fake-model');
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
    const a = $('#authAlert').getBoundingClientRect(), t = $('#viewSeg')?.getBoundingClientRect();
    const hits = !!(t && a.left < t.right && a.right > t.left && a.top < t.bottom && a.bottom > t.top);
    return { hitsTabs: hits };
  });
  ok(await op.isHidden('#account') && !overlap.hitsTabs, 'expired sign-in: stale account badge visually hidden and alert does not overlap the view navigation');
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
  await op.waitForURL((u) => u.pathname === '/auth/signin' && u.searchParams.get('signed_out') === '1', { timeout: 10000 });
  const slo = idp.st.endSession.at(-1);
  const cookies = (await o.ctx.cookies()).filter((c) => /session/.test(c.name) && c.value);
  ok(lr.method() === 'POST', 'Sign out: submits POST /auth/logout');
  ok(slo?.client_id === CLIENT_ID && slo.post_logout_redirect_uri === new URL('/auth/signin?signed_out=1', B.url).href && !cookies.length, `Sign out: PingIdentity end-session with post_logout_redirect_uri, session cookie gone (${JSON.stringify(slo)})`);
  const authorizeAfter = idp.st.authorize.length;
  await op.waitForTimeout(500);
  ok(/You have been signed out/.test(await op.textContent('.banner')) && await op.textContent('a.cta') === 'Sign in again' && idp.st.authorize.length === authorizeAfter,
    'Sign out: lands on “You have been signed out” with Sign in again, and stays there (no automatic sign-in loop)');
  await op.screenshot({ path: path.join(OUT, 'signin-oidc-signed-out.png') });
  ok(o.errors.length === 0, `OIDC: no uncaught page errors (${o.errors.join(' | ')})`);
  await o.ctx.close();

  // ======================================================================= C. shared password (AL_PASSWORD): sign-in page + session cookie
  const PASS = crypto.randomBytes(15).toString('base64url');
  const C = await startWeb('basic', () => ({ AL_PASSWORD: PASS, AI_VISION: '0' }));
  const bb = await newPage(browser, C.url, { width: 1360, height: 900, scheme: 'light' });
  const bp = bb.page;
  await bp.goto(C.url);
  await bp.waitForURL((u) => u.pathname === '/auth/signin');
  ok(await bp.isVisible('#password') && await focused(bp) === '#password' && !(await bp.locator('a.cta').count()), 'basic sign-in screen: password field, focused; no SSO button');
  await bp.fill('#password', 'not-it'); await bp.click('button.cta');
  await bp.waitForSelector('.banner[role=alert]');
  ok(/Wrong password/.test(await bp.textContent('.banner')) && await bp.getAttribute('#password', 'aria-invalid') === 'true' && await bp.getAttribute('#password', 'aria-describedby') === 'err',
    'basic sign-in: a wrong password shows “Wrong password”, field marked and described');
  await bp.screenshot({ path: path.join(OUT, 'signin-basic-error.png') });
  await bp.fill('#password', PASS); await bp.click('button.cta');
  await bp.waitForURL((u) => u.pathname === '/', { timeout: 10000 });
  await ready(bp);
  await bp.waitForSelector('#account:not([hidden])');
  ok(await bp.textContent('#accountName') === 'Shared password' && await bp.getAttribute('#signOutForm', 'action') === '/auth/logout', 'basic sign-in: right password opens the app; badge “Shared password” with Sign out');
  const sc = (await bb.ctx.cookies()).find((c) => c.name === 'al_session');
  ok(sc?.httpOnly === true && sc.sameSite === 'Lax', 'basic sign-in: session cookie is HttpOnly, SameSite=Lax');
  await bp.click('#signOutBtn');
  await bp.waitForURL((u) => u.pathname === '/auth/signin' && u.searchParams.get('signed_out') === '1', { timeout: 10000 });
  ok(/You have been signed out/.test(await bp.textContent('.banner')) && !(await bb.ctx.cookies()).some((c) => c.name === 'al_session' && c.value), 'basic sign out: lands on “You have been signed out”, cookie gone');
  ok(bb.errors.length === 0 && bb.consoleErrors.length === 0, `basic: no page or console errors (${[...bb.errors, ...bb.consoleErrors].join(' | ')})`);
  await bb.ctx.close();
} catch (e) {
  ok(false, `crashed: ${e.stack}`);
} finally {
  for (const c of cleanups.reverse()) await Promise.resolve().then(c).catch(() => {});
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
