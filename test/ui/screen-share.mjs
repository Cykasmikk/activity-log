// Web container: record by sharing a screen, then find it in Timeline / Sessions; AI model, Engagement, summary, export.
// The browser's share dialog is replaced by a canvas we draw on, so what's "shared" is known.
//   node test/ui/screen-share.mjs <base url> <shots dir>   (test/run.mjs starts web/server.mjs and passes its URL)
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import { headlessShell } from '../lib/browser.mjs';
import { startFakeAi } from '../lib/fake-ai.mjs';

const [BASE, OUT] = process.argv.slice(2);
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const browser = await chromium.launch({ executablePath: headlessShell() });
const p = await browser.newPage({ viewport: { width: 1360, height: 900 } });
const errors = [];
p.on('pageerror', (e) => errors.push(e.message));
// a fake "shared window": a canvas whose text we change; cancelling is simulated with window.__deny
// (window.__dm: the constraints getDisplayMedia was called with; window.__jpeg: every JPEG encode (size, quality))
// The canvas is 2400 px wide, so the page must scale its pictures down to 1920.
await p.addInitScript(() => {
  window.__draw = (text) => {
    const c = window.__canvas ??= Object.assign(document.createElement('canvas'), { width: 2400, height: 1350 });
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 2400, 1350);
    x.fillStyle = '#000'; x.font = '144px sans-serif'; x.fillText(text, 120, 600);
  };
  window.__jpeg = [];
  const enc = OffscreenCanvas.prototype.convertToBlob;
  OffscreenCanvas.prototype.convertToBlob = function (o) { window.__jpeg.push({ w: this.width, h: this.height, type: o?.type, quality: o?.quality }); return enc.call(this, o); };
  navigator.mediaDevices.getDisplayMedia = async (constraints) => {
    window.__dm = constraints;
    if (window.__deny) throw new DOMException('Permission denied', 'NotAllowedError');
    window.__draw('Quarterly report draft');
    const s = window.__canvas.captureStream(5);
    window.__stream = s;
    return s;
  };
});
const api = (u) => p.evaluate((u) => fetch(u).then((r) => r.json()), u);
const post = (u, b) => p.evaluate(([u, b]) => fetch(u, { method: 'POST', headers: { 'X-SP-Viewer': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.status), [u, b]);

await p.goto(BASE);
await p.waitForFunction(() => typeof S !== 'undefined' && S.status?.features);
const f = await api('/api/status').then((s) => s.features);
ok(f.flavour === 'web' && f.capture === 'screen-share' && f.storage === 'server', `status says web flavour, screen-share, server storage (${f.flavour}/${f.capture}/${f.storage})`);

// start menu: the share wording, and only what this flavour can do
await p.click('#startBtn');
await p.waitForSelector('#startMenu:not([hidden])');
const menu = await p.evaluate(() => ({ all: $('#startMenu [data-mode="all"] b').textContent, pick: getComputedStyle($('#startMenu [data-mode="pick"]')).display,
  typing: getComputedStyle($('#typingOpt').closest('label')).display, shots: getComputedStyle($('#shotsOpt').closest('label')).display }));
ok(menu.all === 'Share and record…' && menu.pick === 'none' && menu.typing === 'none' && menu.shots !== 'none', `start menu offers share-and-record and screenshots only: ${JSON.stringify(menu)}`);
// training on (the server's default): the start menu says so, from status.training (data, not the flavour)
const notice = await p.evaluate(() => ({ shown: !$('#trainNotice').hidden && getComputedStyle($('#trainNotice')).display !== 'none', text: $('#trainNotice').textContent.trim(),
  status: S.status.training, role: $('#trainNotice').getAttribute('role'), described: $('#startMenu [data-mode="all"]').getAttribute('aria-describedby') }));
ok(notice.shown && notice.status?.enabled === true && notice.text === 'This recording also feeds a training dataset managed by your administrators. It is kept even if you delete the session.'
  && notice.text === notice.status.notice && notice.role === 'note' && notice.described === 'trainNotice', `start menu: the training notice is shown (${JSON.stringify(notice)})`);
await p.screenshot({ path: `${OUT}/web-01-menu.png` });

// cancelling the browser's share dialog: nothing starts
await p.evaluate(() => { window.__deny = true; });
await p.click('#startMenu [data-mode="all"]');
await p.waitForFunction(() => /choose a screen/.test($('#toast').textContent), null, { timeout: 5000 }).catch(() => {});
ok(!(await api('/api/status')).recording && /choose a screen, window or tab/.test(await p.textContent('#toast')), 'cancelled share: not recording, says why');

// share and record, with screenshots
await p.evaluate(() => { window.__deny = false; $('#shotsOpt').checked = true; $('#sessionName').value = 'Report writing'; });
await p.click('#startBtn'); await p.waitForSelector('#startMenu:not([hidden])');
await p.click('#startMenu [data-mode="all"]');
await p.waitForFunction(() => S.status?.recording, null, { timeout: 10000 });
ok(true, 'recording after sharing');
const dm = await p.evaluate(() => window.__dm);
ok(dm?.video?.cursor === 'always' && dm.audio === false, `getDisplayMedia asks for the pointer in the picture (cursor: always) (${JSON.stringify(dm?.video)})`);
const pictures = async () => (await api('/api/feed?start=2000-01-01T00:00:00Z&limit=500')).filter((e) => e.kind === 'screen');
const feedHas = async (n) => { for (let i = 0; i < 30; i++) { if ((await pictures()).length >= n) return true; await p.waitForTimeout(500); } return false; };
ok(await feedHas(1), 'first picture arrives');
await p.evaluate(() => window.__draw('Budget spreadsheet 2027'));
ok(await feedHas(2), 'a change on the shared screen sends another picture');
// the settled picture after the change: every action gets a before/after pair
await p.waitForTimeout(3000);
const enc = await p.evaluate(() => window.__jpeg);
ok(enc.length >= 3 && enc.every((e) => e.w <= 1920 && e.type === 'image/jpeg' && e.quality === 0.8) && enc.some((e) => e.w === 1920),
  `pictures are at most 1920 px wide, JPEG quality 0.8 (${JSON.stringify(enc.slice(0, 4))})`);
const nSettled = (await pictures()).length;
ok(nSettled === 3, `after a change settles, one settled picture is sent (${nSettled} pictures)`);
await p.waitForTimeout(4500);                                     // unchanged screen: no new picture
const n3 = (await pictures()).length;
ok(n3 === 3, `an unchanged screen sends nothing new (${n3} pictures)`);
const st = await api('/api/status');
ok((await pictures()).every((e) => e.window === 'Shared window'), 'a share without a title is called “Shared window”');
ok(st.sharing === true && st.session?.name === 'Report writing', `status: sharing, session named (${st.sharing}, ${st.session?.name})`);
const rec = await p.textContent('#recText');
ok(/^Report writing · Recording everything/.test(rec), `recording pill: "${rec}"`);
await p.screenshot({ path: `${OUT}/web-02-recording.png` });

// the browser's own "Stop sharing" ends the session
await p.evaluate(() => window.__stream.getVideoTracks()[0].dispatchEvent(new Event('ended')));
await p.waitForFunction(() => S.status && !S.status.recording, null, { timeout: 10000 }).catch(() => {});
ok(!(await api('/api/status')).recording, 'stopping the share stops recording');
const sessions = (await api('/api/sessions')).sessions;
const s = sessions.find((x) => x.name === 'Report writing');
ok(s && s.recorder === 'web-container' && s.screenshot_count === 3 && s.ended_at, `session saved with 3 screenshots (${JSON.stringify(s && { rec: s.recorder, shots: s.screenshot_count })})`);
// after Stop: the operator's JSON at once, from the banner
const dl = await p.waitForFunction(() => { const a = $('#procJson'); return a && !a.hidden && a.getClientRects().length ? a.getAttribute('href') : null; }, null, { timeout: 10000 }).then((h) => h.jsonValue(), () => null);
ok(dl === `/api/sessions/${s?.id}.json`, `after Stop the banner offers Download JSON for the session (${dl})`);
const dlA = await p.evaluate(() => ({ label: $('#procJson').getAttribute('aria-label'), text: $('#procJson').textContent.trim(), download: $('#procJson').hasAttribute('download') }));
ok(/^Download .*JSON$/.test(dlA.label) && dlA.text === 'Download JSON' && dlA.download, `Download JSON is a labelled download link (${JSON.stringify(dlA)})`);
const [download] = await Promise.all([p.waitForEvent('download', { timeout: 10000 }).catch(() => null), p.click('#procJson')]);
const body = download ? fs.readFileSync(await download.path(), 'utf8') : '';
let shared = null; try { shared = JSON.parse(body); } catch { /* not JSON */ }
ok(shared?.format === 'activity-log-session' && shared.name === 'Report writing' && Array.isArray(shared.actions) && /\.json$/.test(download?.suggestedFilename() ?? ''),
  `Download JSON saves the session file (${download?.suggestedFilename()})`);
ok(!/"(thought|bbox|point|operator|operator_groups|frame_before|frame_after|dwell_ms|dt_ms|captures)"|op-[0-9a-f]{16}/.test(body), 'the downloaded JSON has no training-only fields (and no screenshots)');
// WCAG AA (4.5:1) in all 10 themes: the saved banner's text and link, and the training notice in the start menu
await p.click('#startBtn'); await p.waitForSelector('#startMenu:not([hidden])');
const aa = await p.evaluate(() => {
  const still = Object.assign(document.createElement('style'), { textContent: '*, *::before, *::after { transition: none !important }' });   // read settled colours
  document.head.append(still);
  const rgb = (c) => c.match(/[\d.]+/g).map(Number).slice(0, 3);
  const lum = (c) => { const [r, g, b] = rgb(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const cr = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const bg = (el) => { for (let e = el; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (!/rgba\(.*, 0\)$|transparent/.test(c)) return c; } return 'rgb(255,255,255)'; };
  const out = {};
  for (const t of ['dark', 'light', 'black', 'black-light', 'burgundy', 'burgundy-light', 'ink', 'ink-light', 'neon', 'neon-light']) {
    document.documentElement.setAttribute('data-theme', t);
    out[t] = Math.min(...['#savedText', '#procJson', '#trainNotice'].map((q) => cr(getComputedStyle($(q)).color, bg($(q)))));
  }
  applyTheme();
  still.remove();
  return out;
});
const worstAa = Math.min(...Object.values(aa));
ok(worstAa >= 4.5, `saved banner and training notice are WCAG AA in all 10 themes (worst ${worstAa.toFixed(2)})`);
await p.keyboard.press('Escape');
// keyboard: Download JSON and Dismiss are reachable; Dismiss hides the banner and puts focus somewhere sensible
await p.focus('#procJson');
await p.keyboard.press('Tab');
const kb = await p.evaluate(() => document.activeElement?.id);
await p.keyboard.press('Enter');
const dismissed = await p.evaluate(() => ({ hidden: $('#savedBanner').hidden, focus: document.activeElement?.id }));
ok(kb === 'savedClose' && dismissed.hidden && ['startBtn', 'main'].includes(dismissed.focus), `keyboard: Tab from Download JSON reaches Dismiss; Enter hides the banner (${kb}, ${JSON.stringify(dismissed)})`);

// open it: Timeline shows the shared screen with its pictures
await p.click('#viewSeg [data-view="sessions"]');
await p.locator('.sess', { hasText: 'Report writing' }).locator('button', { hasText: 'Open' }).click();
await p.click('#viewSeg [data-view="timeline"]');
await p.waitForSelector('.session', { timeout: 10000 });
await p.waitForFunction(() => [...document.querySelectorAll('.strip img')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 10000 }).catch(() => {});
await p.waitForTimeout(600);
const tl = await p.evaluate(() => ({ caps: $('#statCaptures').textContent, imgs: [...document.querySelectorAll('.strip img')].filter((i) => i.naturalWidth > 0).length }));
ok(tl.caps === '3' && tl.imgs >= 1, `timeline shows the saved pictures (${JSON.stringify(tl)})`);
await p.screenshot({ path: `${OUT}/web-03-session.png` });

// settings: kept in the container, nothing to choose
await p.evaluate(() => openSettings());
await p.click('#tabStorage'); await p.waitForSelector('#setBrowser .set-help');
const set = await p.evaluate(() => ({ browser: !$('#setBrowser').hidden, folder: !$('#setFolder').hidden, sub: $('#settingsSub').textContent, help: $('#setBrowser .set-help').textContent }));
ok(set.browser && !set.folder && /container/.test(set.sub) && /data volume/.test(set.help), `settings: stored in the container (${set.sub})`);
await p.screenshot({ path: `${OUT}/web-04-settings.png` });
await p.keyboard.press('Escape');

// security: other host names and header-less writes are refused
const host = await new Promise((res) => http.get(new URL('/api/status', BASE), { headers: { Host: 'evil.example' } }, (r) => { r.resume(); res(r.statusCode); }).on('error', () => res(0)));
ok(host === 403, `unknown host name refused (${host})`);
const noHdr = await fetch(new URL('/api/recording', BASE), { method: 'POST', body: '{"action":"start"}' }).then((r) => r.status);
ok(noHdr === 403, `write without the viewer header refused (${noHdr})`);
const notJpeg = await p.evaluate(() => fetch('/api/capture', { method: 'POST', headers: { 'X-SP-Viewer': '1' }, body: 'hello' }).then((r) => r.status));
ok(notJpeg === 409, `capture while not recording refused (${notJpeg})`);

// AI: with no model, the new tabs say how to connect one
await p.evaluate(() => setView('engagement'));
await p.waitForSelector('#engBody .empty-state');
ok(/Connect an AI model/.test(await p.textContent('#engBody')), 'Engagement without a model: says to connect one');
await p.evaluate(() => setView('summary'));
await p.waitForSelector('#sumBody .empty-state');
ok(/Connect an AI model/.test(await p.textContent('#sumBody')), 'AI summary without a model: says to connect one');

// connect a (fake) model in Settings
const fake = await startFakeAi();
try {
  await p.evaluate(() => openSettings());
  await p.waitForSelector('#aiUrl');
  await p.fill('#aiUrl', fake.url); await p.fill('#aiKey', 'sk-test-secret');
  await p.click('#aiFetchModels');                     // the model is picked from the endpoint's list
  await p.waitForFunction(() => [...$('#aiModelSelect').options].some((o) => o.value === 'fake-model'), null, { timeout: 8000 });
  await p.selectOption('#aiModelSelect', 'fake-model');
  ok(await p.inputValue('#aiModel') === 'fake-model', 'Settings › AI model: the model is picked from the endpoint’s list');
  await p.click('#aiTest'); await p.waitForFunction(() => /Works/.test($('#aiMsg').textContent), null, { timeout: 8000 });
  ok(true, 'Settings › AI model: Test works');
  await p.click('#aiSave'); await p.waitForFunction(() => /Connected/.test($('#aiMsg').textContent), null, { timeout: 8000 });
  const pub = await p.evaluate(() => fetch('/api/ai').then((r) => r.json()));
  ok(pub.hasKey === true && !JSON.stringify(pub).includes('sk-test-secret'), 'the key is saved but never sent back to the page');
  await p.keyboard.press('Escape');
  const st = await p.evaluate(() => fetch('/api/status').then((r) => r.json()));
  ok(st.features.caps.engagement === true && st.features.caps.ai_summary === true && st.features.caps.ask === true && st.ai?.up, 'with a model: Engagement, AI summary and Ask on');

  // build a session's engagements + summary
  const fx = fs.readFileSync(new URL('../fixtures/engagement-session.json', import.meta.url), 'utf8');
  const imp = await p.evaluate((b) => fetch('/api/sessions/import', { method: 'POST', headers: { 'X-SP-Viewer': '1', 'Content-Type': 'application/json' }, body: b }).then((r) => r.json()), fx);
  await p.evaluate((id) => openSession(id), imp.id);
  await p.evaluate(() => setView('engagement'));
  await p.waitForSelector('#engBuild:not([hidden])');
  await p.click('#engBuild');
  await p.waitForSelector('#engBody .person', { timeout: 30000 });
  await p.waitForFunction(() => !EG.data?.building, null, { timeout: 30000 });
  const cards = await p.$$eval('#engBody .person', (els) => els.map((e) => e.querySelector('.person-name')?.textContent + ' | ' + [...e.querySelectorAll('.chip')].map((c) => c.textContent.trim()).join(', ')));
  ok(cards.some((c) => /^Bob Smith \| .*Facebook.*LinkedIn/i.test(c)), `Bob on Facebook and LinkedIn in one card (${cards.join(' / ')})`);
  ok(await p.locator('.suggestion', { hasText: 'Alice' }).count() === 1, 'Alice / Alice Nguyen offered as a suggested match');
  ok(await p.locator('.eng-sec', { hasText: 'Your posts and comments' }).count() === 1, 'posts listed on their own');
  ok(!(await p.textContent('#engBody')).includes('Seek'), 'job board left out (the model said not social)');
  await p.screenshot({ path: `${OUT}/web-05-engagement.png` });
  await p.locator('.suggestion button', { hasText: 'Same person' }).click();
  await p.waitForFunction(() => !document.querySelector('.suggestion') && EG.data?.people?.length === 2, null, { timeout: 8000 });
  ok(true, '"Same person" merges the suggestion');
  await p.evaluate(() => setView('summary'));
  await p.waitForSelector('#sumBody .sum-text', { timeout: 30000 });
  ok(/Bob Smith/.test(await p.textContent('#sumBody .sum-text')) && /fake-model/.test(await p.textContent('#sumBody .sum-meta')), 'AI summary shown with the model that wrote it');
  await p.screenshot({ path: `${OUT}/web-06-summary.png` });
  const txt = await p.evaluate((id) => fetch(`/api/sessions/${id}.txt`).then((r) => r.text()), imp.id);
  ok(/SUMMARY/.test(txt) && /ENGAGEMENTS/.test(txt), 'TXT export includes the summary and engagements');
  // Ask AI answers through the same model
  await p.evaluate(() => openDrawer('#ask'));
  await p.fill('#askInput', 'who did I message?'); await p.click('#askSend');
  await p.waitForSelector('.msg-a p', { timeout: 15000 });
  ok(/Bob Smith/.test(await p.textContent('.msg-a')), 'Ask AI answers through the connected model');
  await p.keyboard.press('Escape');
  // disconnect
  await p.evaluate(() => post('/api/ai', { baseUrl: '', model: '', apiKey: '' }));
  ok((await p.evaluate(() => fetch('/api/status').then((r) => r.json()))).features.caps.engagement === false, 'disconnecting turns the AI features off again');
} finally { fake.close(); }

// training off (TRAINING_ENABLED=0 sends no status.training): no notice, the menu as before
await p.route('**/api/status', async (route) => { const r = await route.fetch(); const j = await r.json(); delete j.training; await route.fulfill({ response: r, json: j }).catch(() => {}); });
await p.evaluate(() => refreshStatus());
await p.click('#startBtn'); await p.waitForSelector('#startMenu:not([hidden])');
const off = await p.evaluate(() => ({ hidden: $('#trainNotice').hidden, display: getComputedStyle($('#trainNotice')).display, described: $('#startMenu [data-mode="all"]').getAttribute('aria-describedby') }));
ok(off.hidden && off.display === 'none' && off.described === null, `no training notice when training is off (${JSON.stringify(off)})`);
await p.keyboard.press('Escape');
await p.unrouteAll({ behavior: 'wait' });                    // let a status poll still in the handler finish first

ok(!errors.length, `no page errors ${JSON.stringify(errors)}`);
console.log(`errors ${JSON.stringify(errors)}`);
console.log(`${pass} passed, ${fail} failed`);
await browser.close();
process.exit(fail ? 1 : 0);
