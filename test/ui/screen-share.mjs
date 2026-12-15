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
await p.addInitScript(() => {
  window.__draw = (text) => {
    const c = window.__canvas ??= Object.assign(document.createElement('canvas'), { width: 800, height: 450 });
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 800, 450);
    x.fillStyle = '#000'; x.font = '48px sans-serif'; x.fillText(text, 40, 200);
  };
  navigator.mediaDevices.getDisplayMedia = async () => {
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
const pictures = async () => (await api('/api/feed?start=2000-01-01T00:00:00Z&limit=500')).filter((e) => e.kind === 'screen');
const feedHas = async (n) => { for (let i = 0; i < 30; i++) { if ((await pictures()).length >= n) return true; await p.waitForTimeout(500); } return false; };
ok(await feedHas(1), 'first picture arrives');
await p.evaluate(() => window.__draw('Budget spreadsheet 2027'));
ok(await feedHas(2), 'a change on the shared screen sends another picture');
await p.waitForTimeout(4500);                                     // unchanged screen: no new picture
const n3 = (await pictures()).length;
ok(n3 === 2, `an unchanged screen sends nothing new (${n3} pictures)`);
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
ok(s && s.recorder === 'web-container' && s.screenshot_count === 2 && s.ended_at, `session saved with 2 screenshots (${JSON.stringify(s && { rec: s.recorder, shots: s.screenshot_count })})`);

// open it: Timeline shows the shared screen with its pictures
await p.click('#viewSeg [data-view="sessions"]');
await p.locator('.sess', { hasText: 'Report writing' }).locator('button', { hasText: 'Open' }).click();
await p.click('#viewSeg [data-view="timeline"]');
await p.waitForSelector('.session', { timeout: 10000 });
await p.waitForFunction(() => [...document.querySelectorAll('.strip img')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 10000 }).catch(() => {});
await p.waitForTimeout(600);
const tl = await p.evaluate(() => ({ caps: $('#statCaptures').textContent, imgs: [...document.querySelectorAll('.strip img')].filter((i) => i.naturalWidth > 0).length }));
ok(tl.caps === '2' && tl.imgs >= 1, `timeline shows the saved pictures (${JSON.stringify(tl)})`);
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
  await p.evaluate((id) => openSessions([id]), imp.id);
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

ok(!errors.length, `no page errors ${JSON.stringify(errors)}`);
console.log(`errors ${JSON.stringify(errors)}`);
console.log(`${pass} passed, ${fail} failed`);
await browser.close();
process.exit(fail ? 1 : 0);
