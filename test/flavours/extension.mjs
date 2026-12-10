import { chromium } from 'playwright-core';
import { headlessShell, fullChromium } from '../lib/browser.mjs';
import http from 'node:http';
import fs from 'node:fs';
const [EXT, OUT] = process.argv.slice(2);
const ok = (c, m) => console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`);
const SECRET = 'hunter2-Very-Secret';
// a tiny local site
const pages = {
  '/': `<!doctype html><title>Pet Shop</title><body style="font:16px sans-serif;height:3000px"><h1>Welcome to the pet shop</h1><p>Cats, dogs and goldfish.</p>
    <label>Search <input id=q name=q></label> <button id=add>Add to cart</button>
    <p><label>Password <input id=pw type=password></label></p><textarea aria-label="Message"></textarea>
    <a href="/checkout" id=go>Checkout</a></body>`,
  '/checkout': `<!doctype html><title>Checkout - Pet Shop</title><body style="font:16px sans-serif"><h1>Checkout</h1><p>Your basket has 1 cat.</p><button>Pay now</button></body>`,
};
const srv = http.createServer((q, s) => { s.writeHead(pages[q.url] ? 200 : 404, { 'Content-Type': 'text/html' }); s.end(pages[q.url] ?? 'nope'); }).listen(3055);
const SITE = 'http://localhost:3055';

const ctx = await chromium.launchPersistentContext('', { executablePath: fullChromium(),
  headless: true, viewport: { width: 1280, height: 800 }, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--headless=new'] });
let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker');
const id = new URL(sw.url()).host;
const errors = [];
const viewerUrl = `chrome-extension://${id}/index.html`;
await new Promise((r) => setTimeout(r, 1500));
let v = ctx.pages().find((p) => p.url().startsWith(viewerUrl));      // opened on install
ok(!!v, 'viewer opens itself on install');
if (!v) { v = await ctx.newPage(); await v.goto(viewerUrl); }
v.on('pageerror', (e) => errors.push('viewer: ' + e.message));
await v.waitForSelector('#startBtn:not([hidden])', { timeout: 15000 });
const st = await v.evaluate(() => fetch('/api/status').then((r) => r.json()));
ok(st.features?.flavour === 'extension' && st.recording === false, 'API answered by the extension (status)');
ok(await v.isHidden('#askBtn'), 'Ask hidden until a model is connected');
ok(await v.evaluate(() => document.documentElement.dataset.flavour) === 'extension', 'UI switched to extension wording');

// start recording: everything, typing + screenshots
await v.click('#startBtn');
ok((await v.textContent('#startMenu [data-mode="pick"] b')) === 'Choose sites…', 'Start menu says "Choose sites…"');
await v.check('#typingOpt'); await v.check('#shotsOpt'); await v.fill('#sessionName', 'pet shop test');
await v.click('#startMenu [data-mode="all"]');
await v.waitForFunction(() => /Recording/.test(document.querySelector('.rec-pill, #recPill, .rec')?.textContent ?? document.body.textContent), null, { timeout: 10000 }).catch(() => {});
const st2 = await v.evaluate(() => fetch('/api/status').then((r) => r.json()));
ok(st2.recording && st2.session?.name === 'pet shop test', `recording started (session ${st2.session?.id})`);

// browse
const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push('site: ' + e.message));
await p.goto(SITE); await p.bringToFront(); await p.waitForTimeout(2500);
await p.click('#add'); await p.waitForTimeout(300);
await p.click('#q'); await p.keyboard.type('cats', { delay: 40 }); await p.keyboard.press('Enter'); await p.waitForTimeout(300);
await p.click('#pw'); await p.keyboard.type(SECRET, { delay: 20 }); await p.click('h1'); await p.waitForTimeout(400);
await p.mouse.wheel(0, 900); await p.waitForTimeout(3500);
await p.click('#go'); await p.waitForURL('**/checkout'); await p.waitForTimeout(3000);
await p.click('text=Pay now'); await p.waitForTimeout(9500);   // > 8 s so a second screen capture is allowed

// actions
await v.bringToFront();
const act = await v.evaluate(() => fetch('/api/actions?minutes=10').then((r) => r.json()));
const sums = act.actions.map((a) => a.summary);
console.log(sums.map((s) => '   ' + s).join('\n'));
ok(sums.some((s) => /^Navigated to localhost/.test(s)), 'navigation recorded');
ok(sums.includes("Clicked 'Add to cart'") && sums.includes("Clicked 'Pay now'"), 'clicks recorded with their labels');
ok(sums.some((s) => s === "Typed 'cats' in 'Search' and pressed Enter"), 'typing recorded with field + Enter');
ok(sums.some((s) => /Typed something hidden in 'Password'/.test(s)), 'password field recorded as hidden');
ok(sums.some((s) => /^Viewed 'Checkout - Pet Shop'/.test(s)), 'page title change recorded');
ok(sums.some((s) => /^Scrolled/.test(s)), 'scroll recorded');
const feed = await v.evaluate(() => fetch('/api/feed?start=2000-01-01T00:00:00Z&limit=500').then((r) => r.json()));
ok(!JSON.stringify(feed).includes(SECRET) && !JSON.stringify(act).includes(SECRET), 'password text never stored');
const screens = feed.filter((e) => e.kind === 'screen');
ok(screens.length >= 2 && screens.some((e) => /pet shop/i.test(e.text)) && screens.some((e) => /basket has 1 cat/.test(e.text)), `visible text captured on both pages (${screens.length} screens)`);
ok(!sums.some((s) => /about:blank|Viewed 'localhost:3055/.test(s)) && !sums.includes("Clicked 'Search'"), 'no loading-page titles or clicks into fields');
ok(screens.filter((e) => e.frame).length >= 1, `screenshots captured (${screens.filter((e) => e.frame).length})`);

// timeline shows them
await v.click('#viewSeg [data-view="timeline"]');
await v.waitForTimeout(3500);
const tl = await v.evaluate(() => ({ cards: [...document.querySelectorAll('.session .s-title')].map((e) => e.textContent), imgs: [...document.querySelectorAll('.strip img')].map((i) => [i.getAttribute('src'), i.naturalWidth]) }));
ok(tl.cards.some((c) => /Chrome/.test(c)), `timeline card: ${tl.cards}`);
ok(tl.imgs.length && tl.imgs.every(([, w]) => w > 0), `screenshots render in the timeline (${tl.imgs.length})`);
await v.screenshot({ path: `${OUT}/40-ext-timeline.png` });

// picker lists tabs by site
await v.evaluate(() => openPicker('start'));
await v.waitForSelector('.pick-tile', { timeout: 8000 }).catch(() => {});
const pk = await v.evaluate(() => ({ chips: [...document.querySelectorAll('.pick-chip')].map((e) => e.textContent), labels: [...document.querySelectorAll('.pick-section-label')].map((e) => e.textContent) }));
ok(pk.chips.some((c) => /localhost/.test(c)) && pk.labels.includes('Whole sites') && pk.labels.includes('Tabs'), `site picker: ${pk.chips}`);
await v.screenshot({ path: `${OUT}/41-ext-picker.png` });
await v.click('#pickerCancel');

// stop → session
await v.click('#stopBtn').catch(async () => { await v.evaluate(() => fetch('/api/recording', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'stop' }) })); });
await v.waitForTimeout(1500);
const ss = await v.evaluate(() => fetch('/api/sessions').then((r) => r.json()));
const s0 = ss.sessions[0];
ok(!ss.current && s0?.name === 'pet shop test' && s0.count > 5 && s0.screenshot_count >= 1 && s0.ended_at, `session saved: ${s0?.count} actions, ${s0?.screenshot_count} screenshots`);
await v.click('#viewSeg [data-view="sessions"]'); await v.waitForSelector('.sess');
ok(await v.locator('.sess button', { hasText: 'Save screenshots' }).count() === 0, 'no "Save screenshots" button (not needed in the extension)');
const [dl] = await Promise.all([v.waitForEvent('download', { timeout: 8000 }).catch(() => null), v.locator('.sess a', { hasText: 'JSON' }).first().click()]);
let shared = null;
if (dl) { const f = await dl.path(); shared = JSON.parse(fs.readFileSync(f, 'utf8')); }
ok(shared && shared.format === 'activity-log-session' && !shared.captures && !JSON.stringify(shared).includes(SECRET), `JSON download works, no screenshots or password inside (${dl?.suggestedFilename()})`);
await v.screenshot({ path: `${OUT}/42-ext-sessions.png` });
// open the session: saved screenshots in the timeline
await v.locator('.sess', { hasText: 'pet shop test' }).locator('button', { hasText: 'Open' }).click();
await v.click('#viewSeg [data-view="timeline"]'); await v.waitForTimeout(1500);
const so = await v.evaluate(() => ({ banner: document.querySelector('#banner').textContent, imgs: [...document.querySelectorAll('.strip img')].map((i) => i.naturalWidth) }));
ok(/saved screenshots/.test(so.banner) && so.imgs.length && so.imgs.every((w) => w > 0), `opened session shows its saved screenshots (${so.imgs.length})`);
// settings
await v.click('#settingsBtn'); await v.waitForSelector('#settingsScrim:not([hidden])'); await v.waitForTimeout(400);
await v.click('#tabStorage'); await v.waitForTimeout(200);
ok(await v.isVisible('#setBrowser') && await v.isHidden('#setFolder') && /Using/.test(await v.textContent('#setUsage')), `settings explains browser storage: ${await v.textContent('#setUsage')}`);
await v.screenshot({ path: `${OUT}/43-ext-settings.png` });
// delete session removes frames
await v.keyboard.press('Escape');
const frameBefore = await sw.evaluate(async () => { const d = await new Promise((r) => { const q = indexedDB.open('activity-log'); q.onsuccess = () => r(q.result); }); return new Promise((r) => { const q = d.transaction('frames').objectStore('frames').count(); q.onsuccess = () => r(q.result); }); });
const del = await v.evaluate((id) => fetch(`/api/sessions/${id}`, { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } }).then((r) => r.status), s0.id);
const frameAfter = await sw.evaluate(async () => { const d = await new Promise((r) => { const q = indexedDB.open('activity-log'); q.onsuccess = () => r(q.result); }); return new Promise((r) => { const q = d.transaction('frames').objectStore('frames').count(); q.onsuccess = () => r(q.result); }); });
ok(del === 200 && frameAfter < frameBefore, `deleting the session deletes its screenshots (${frameBefore} → ${frameAfter})`);
// not recording now: nothing more is stored
const n0 = (await v.evaluate(() => fetch('/api/feed?start=2000-01-01T00:00:00Z&limit=500').then((r) => r.json()))).length;
await p.bringToFront(); await p.click('text=Pay now'); await p.waitForTimeout(1000);
const n1 = (await v.evaluate(() => fetch('/api/feed?start=2000-01-01T00:00:00Z&limit=500').then((r) => r.json()))).length;
ok(n0 === n1, 'nothing recorded after Stop');
console.log('errors', JSON.stringify(errors));
srv.closeAllConnections?.(); srv.close(); await Promise.race([ctx.close(), new Promise((r) => setTimeout(r, 5000))]); process.exit(0);
