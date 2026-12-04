import { chromium } from 'playwright-core';
import { headlessShell, fullChromium } from '../lib/browser.mjs';
const exe = headlessShell();
import fs from 'node:fs';
const [BASE, OUT, SESS] = process.argv.slice(2);
const ok = (c, m) => console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`);
const b = await chromium.launch({ executablePath: exe });
const p = await b.newPage({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark' });
const errors = []; p.on('pageerror', (e) => errors.push(e.message));
await p.goto(BASE);
const post = (u, body) => p.evaluate(([u, body]) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify(body) }).then((r) => r.json()), [u, body]);
await post('/api/recording', { action: 'stop' });
const T = (m, s = 0) => `2026-11-19T23:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}Z`;
const old = await post('/api/sessions/import', { format: 'activity-log-session', name: 'cats', started_at: T(17), ended_at: T(36), scope: { only_apps: ['chrome', 'Claude'] }, typing: true, actions: [
  { time: T(18), app: 'Chrome', action: 'switched_app', summary: 'Switched to Chrome' },
  { time: T(18, 5), app: 'Chrome', action: 'navigated', url: 'https://www.google.com/', target: 'google.com', summary: 'Navigated to google.com' },
  { time: T(19), app: 'Chrome', action: 'clicked', target: 'Search', count: 3, summary: "Clicked 'Search' (3×)" },
  { time: T(20), app: 'Chrome', action: 'typed', text: 'cats', summary: "Typed 'cats'" },
  { time: T(22), action: 'switched_away', summary: 'Switched to an app that isn’t recorded' },
  { time: T(25), app: 'Claude', action: 'switched_app', summary: 'Switched to Claude' },
  { time: T(25, 10), app: 'Claude', action: 'viewed', target: 'Timesheet webform automation', summary: "Viewed 'Timesheet webform automation'" },
  { time: T(26), app: 'Claude', action: 'typed', text: 'good work', summary: "Typed 'good work'" },
  { time: T(27), app: 'Claude', action: 'ai_reply', text: 'Thanks. Here is where things stand.', summary: "Claude replied: 'Thanks.'" },
] });
// a recent session the demo still has captures for
const now = Date.now();
const recent = await post('/api/sessions/import', { format: 'activity-log-session', name: 'recent', started_at: new Date(now - 40 * 60_000).toISOString(), ended_at: new Date(now - 5 * 60_000).toISOString(), actions: [] });
await p.goto(BASE);
await p.click('#viewSeg [data-view="sessions"]'); await p.waitForSelector('.sess');
const openBtn = p.locator('.sess', { hasText: 'cats' }).locator('button', { hasText: 'Open' });
await openBtn.click();
await p.waitForSelector('#sessionBanner:not([hidden])');
await p.waitForFunction(() => !document.querySelector('#sessionBannerText').textContent.startsWith('Loading'));
await p.click('#viewSeg [data-view="timeline"]');
await p.waitForSelector('.session');
const st = await p.evaluate(() => ({ active: $('#statActive').textContent, apps: $('#statApps').textContent, caps: $('#statCaptures').textContent, capLabel: $('#statCapturesLabel').textContent,
  title: $('#rangeTitle').textContent, banner: $('#banner').hidden ? null : $('#banner').textContent, cards: [...document.querySelectorAll('.session .s-title')].map((e) => e.textContent),
  rows: [...document.querySelectorAll('.ev')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()), sidebar: [...document.querySelectorAll('#apps .a-name')].map((e) => e.textContent) }));
console.log(JSON.stringify(st, null, 1));
ok(st.active !== '–' && st.apps !== '–', `stats filled: active ${st.active}, apps ${st.apps}`);
ok(st.capLabel === 'Actions' && st.caps === '9', `third stat counts actions when no captures (${st.capLabel} ${st.caps})`);
ok(st.cards.includes('Chrome') && st.cards.includes('Claude'), 'timeline has Chrome and Claude cards');
ok(st.rows.some((r) => /Claude replied/.test(r) && /Thanks/.test(r)), 'Claude reply row');
ok(st.rows.some((r) => /Clicked “Search”/.test(r)) && st.rows.some((r) => /Typed.*cats/.test(r)) && st.rows.some((r) => /Opened google\.com/.test(r)), 'click/typed/navigated rows');
ok(st.sidebar.includes('Chrome') && st.sidebar.includes('Claude'), `sidebar apps: ${st.sidebar}`);
ok(/Viewing session “cats”/.test(st.banner ?? '') && /Back to live/.test(st.banner), 'timeline banner with Back to live');
ok(/20 Nov|Nov(ember)? 20/.test(st.title), `range title: ${st.title}`);
await p.screenshot({ path: `${OUT}/26-session-timeline.png` });
// back to live
await p.click('#banner button');
await p.waitForTimeout(600);
const live = await p.evaluate(() => ({ mode: document.querySelector('#liveBtn').getAttribute('aria-pressed'), label: $('#statCapturesLabel').textContent, banner: !$('#banner').hidden }));
ok(live.mode === 'true' && live.label === 'Screen captures' && !live.banner, 'Back to live restores live view');
await p.screenshot({ path: `${OUT}/27-live-off.png` });

// recent session, recorder off: its data can't be read, so straight to the saved actions
await p.click('#viewSeg [data-view="sessions"]'); await p.waitForSelector('.sess');
await p.locator('.sess', { hasText: 'recent' }).locator('button', { hasText: 'Open' }).click();
await p.click('#viewSeg [data-view="timeline"]');
await p.waitForFunction(() => !S.loading && S.sessionMeta, null, { timeout: 5000 }).catch(() => {});
ok(await p.evaluate(() => S.sessionSource) === 'actions', 'recorder off: opened from saved actions without waiting on the recorder');
// recorder running: the original captures are used
await post('/api/recording', { action: 'start', mode: 'all' }); await p.waitForTimeout(800);
await p.evaluate(() => refreshStatus());
await p.click('#viewSeg [data-view="sessions"]'); await p.waitForSelector('.sess');
await p.locator('.sess', { hasText: 'recent' }).locator('button', { hasText: 'Open' }).click();
await p.click('#viewSeg [data-view="timeline"]');
await p.waitForFunction(() => document.querySelector('#statCapturesLabel').textContent === 'Screen captures' && document.querySelectorAll('.session').length > 0, null, { timeout: 15000 }).catch(() => {});
const rc = await p.evaluate(() => ({ label: $('#statCapturesLabel').textContent, caps: $('#statCaptures').textContent, cards: document.querySelectorAll('.session').length, imgs: document.querySelectorAll('.strip img').length }));
ok(rc.label === 'Screen captures' && rc.caps !== '–' && rc.imgs > 0, `recent session uses original captures: ${JSON.stringify(rc)}`);
await post('/api/recording', { action: 'stop' }); await p.waitForTimeout(800);
await p.screenshot({ path: `${OUT}/28-session-captures.png` });
// actions tab still shows the session
await p.click('#viewSeg [data-view="actions"]');
await p.waitForTimeout(800);
ok(!(await p.isHidden('#sessionBanner')) && await p.isHidden('#banner'), 'actions tab shows its own session banner only');
// ---- Keep screenshots: a finished (non-imported) session, saved via the button, viewed with the recorder off
const id = '2026-12-04_09-00-00';
fs.writeFileSync(`${SESS}/${id}.json`, JSON.stringify({ format: 'activity-log-session', version: 1, id, name: 'shots', started_at: new Date(now - 50 * 60_000).toISOString(),
  ended_at: new Date(now - 2 * 60_000).toISOString(), scope: 'all apps', typing: false, actions: [{ time: new Date(now - 45 * 60_000).toISOString(), app: 'Chrome', action: 'switched_app', summary: 'Switched to Chrome' }] }));
await post('/api/recording', { action: 'start', mode: 'all' }); await p.waitForTimeout(1200);
await p.click('#viewSeg [data-view="sessions"]'); await p.waitForSelector('.sess');
const row = p.locator('.sess').filter({ has: p.locator('.nm', { hasText: /^shots$/ }) });
await row.locator('button', { hasText: 'Save screenshots' }).waitFor({ timeout: 12000 }).catch(() => {});
ok(await row.locator('button', { hasText: 'Save screenshots' }).count() === 1, 'finished session offers Save screenshots');
ok(await p.locator('.sess', { hasText: 'Imported' }).first().locator('button', { hasText: 'Save screenshots' }).count() === 0, 'imported sessions do not');
await row.locator('button', { hasText: 'Save screenshots' }).click();
await p.waitForFunction(() => /screenshot/.test(document.querySelector('.toast')?.textContent ?? ''), null, { timeout: 20000 }).catch(() => {});
console.log('   toast:', await p.evaluate(() => document.querySelector('.toast')?.textContent));
const files = fs.existsSync(`${SESS}/${id}.frames`) ? fs.readdirSync(`${SESS}/${id}.frames`) : [];
const saved = JSON.parse(fs.readFileSync(`${SESS}/${fs.readdirSync(SESS).find((f) => f.startsWith(id) && f.endsWith('.json'))}`, 'utf8'));
ok(files.length > 0 && saved.captures?.length === files.length && saved.screenshots === true, `screenshots copied into ${id}.frames (${files.length})`);
await p.waitForTimeout(500);
const sub = await row.locator('.sess-sub').textContent();
ok(/\d+ screenshots? \(/.test(sub) && await row.locator('button', { hasText: 'Save screenshots' }).count() === 0, `list shows count + size: ${sub}`);
await post('/api/recording', { action: 'stop' }); await p.waitForTimeout(800);
await row.locator('button', { hasText: 'Open' }).click();
await p.click('#viewSeg [data-view="timeline"]');
await p.waitForFunction(() => document.querySelectorAll('.strip img').length > 0, null, { timeout: 10000 }).catch(() => {});
const sv = await p.evaluate(() => ({ label: $('#statCapturesLabel').textContent, caps: $('#statCaptures').textContent, imgs: [...document.querySelectorAll('.strip img')].map((i) => i.getAttribute('src')),
  banner: $('#banner').textContent }));
ok(sv.imgs.length && sv.imgs.every((u) => u.startsWith(`/api/sessions/${id}/frame/`)) && sv.label === 'Screen captures', `opened with recorder off: saved screenshots shown (${sv.imgs.length}, stat ${sv.caps})`);
ok(/saved screenshots/.test(sv.banner), 'banner says saved screenshots');
const img = await p.evaluate((u) => fetch(u).then((r) => r.status + ' ' + r.headers.get('content-type')), sv.imgs[0]);
ok(/^200 image\//.test(img), `screenshot served: ${img}`);
await p.locator('.strip img').first().click();
await p.waitForTimeout(400);
ok((await p.getAttribute('#dImg', 'src')).startsWith(`/api/sessions/${id}/frame/`), 'detail drawer shows the saved screenshot');
await p.screenshot({ path: `${OUT}/29-saved-shots.png` });
await p.keyboard.press('Escape');
const bad = await p.evaluate((id) => fetch(`/api/sessions/${id}/frame/..%2f..%2fsessions.mjs`).then((r) => r.status), id);
ok(bad === 404, `path traversal refused (${bad})`);
const del = await p.evaluate((id) => fetch(`/api/sessions/${id}`, { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } }).then((r) => r.status), id);
ok(del === 200 && !fs.existsSync(`${SESS}/${id}.frames`), 'delete removes the screenshots folder');
// start option reaches the session
await p.goto(BASE);
await p.click('#startBtn'); await p.check('#shotsOpt');
await p.click('#startMenu [data-mode="all"]');
await p.waitForTimeout(1500);
const cur = await p.evaluate(() => fetch('/api/sessions').then((r) => r.json()).then((j) => j.sessions.find((x) => x.id === j.current)));
ok(cur?.screenshots === true, `Start with "Keep screenshots" marks the session (${JSON.stringify(cur?.screenshots)})`);
console.log('errors', JSON.stringify(errors));
await b.close();
