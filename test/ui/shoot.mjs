// UI smoke test + screenshots against the demo server.
import { chromium } from 'playwright-core';
import { headlessShell, fullChromium } from '../lib/browser.mjs';
const BASE = process.argv[2] ?? 'http://localhost:3041';
const OUT = process.argv[3];
const exe = headlessShell();

const browser = await chromium.launch({ executablePath: exe });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => m.type() === 'error' && errors.push('console: ' + m.text()));
const ok = (cond, msg) => console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`);

await page.goto(BASE);
await page.waitForSelector('.session', { timeout: 10000 });
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/1-live.png` });
ok(await page.locator('.session').count() > 2, `sessions rendered (${await page.locator('.session').count()})`);
ok(await page.locator('#demoTag').isVisible(), 'demo tag shown');
ok((await page.textContent('#recText')).startsWith('Recording'), `rec pill: "${await page.textContent('#recText')}"`);
ok(await page.locator('.apps li button').count() > 2, `app list (${await page.locator('.apps li button').count()})`);
const verbs = await page.locator('.ev .v').allTextContents();
console.log('      verbs seen:', [...new Set(verbs.map((v) => v.split(' ')[0]))].join(', '));

// app focus: Chrome
await page.locator('.apps li button', { hasText: 'Chrome' }).click();
await page.waitForTimeout(300);
const titles = await page.locator('.s-title').allTextContents();
ok(titles.length > 0 && titles.every((t) => t.startsWith('Chrome')), `Chrome focus: ${titles.length} sessions, all Chrome`);
await page.screenshot({ path: `${OUT}/2-chrome-only.png` });
await page.reload(); await page.waitForSelector('.session');
ok((await page.locator('.s-title').allTextContents()).every((t) => t.startsWith('Chrome')), 'Chrome focus survives reload');
await page.click('#clearApp');
ok(!(await page.locator('.s-title').allTextContents()).every((t) => t.startsWith('Chrome')), 'show all restores other apps');

// instant filter
await page.fill('#search', 'build');
await page.waitForTimeout(400);
ok(await page.locator('mark').count() > 0, `filter highlights (${await page.locator('mark').count()} marks)`);
await page.screenshot({ path: `${OUT}/3-filter.png` });
// server search
await page.press('#search', 'Enter');
await page.waitForTimeout(800);
ok(await page.locator('#banner').isVisible(), `search banner: "${(await page.textContent('#banner')).trim()}"`);
await page.click('#banner button');
await page.waitForSelector('.session');

// capture drawer
await page.locator('.strip img').first().click();
await page.waitForTimeout(400);
ok(await page.locator('#detail.open').count() === 1, 'capture drawer opens');
const before = await page.textContent('#dTime');
await page.keyboard.press('ArrowLeft'); await page.waitForTimeout(200);
ok(before !== await page.textContent('#dTime'), 'arrow keys step captures');
await page.waitForTimeout(300);
await page.screenshot({ path: `${OUT}/4-detail.png` });
await page.keyboard.press('Escape');
ok(await page.locator('#detail.open').count() === 0, 'Esc closes drawer');

// ask
await page.keyboard.press('a');
await page.locator('#suggest button').first().click();
await page.waitForSelector('.msg-a p', { timeout: 8000 });
ok((await page.locator('.msg-a .steps li').count()) >= 2, 'ask shows friendly steps');
await page.screenshot({ path: `${OUT}/5-ask.png` });
await page.keyboard.press('Escape');

// recording stop/start
const recText = () => page.textContent('#recText');
ok(await page.locator('#stopBtn').isVisible() && !(await page.locator('#startBtn').isVisible()), 'while recording: Stop shown, Start hidden');
await page.click('#stopBtn');
ok((await recText()).startsWith('Stopping'), `stop shows progress: "${await recText()}"`);
await page.waitForFunction(() => document.querySelector('#recText').textContent === 'Not recording', null, { timeout: 8000 });
ok(await page.locator('#startBtn').isVisible(), 'after stop: Start button shown');
await page.waitForSelector('#toast:not([hidden])');
ok((await page.textContent('#toast')).includes('stopped'), `toast: "${await page.textContent('#toast')}"`);
// menu open / Esc / outside click
await page.click('#startBtn');
ok(await page.locator('#startMenu').isVisible(), 'start menu opens');
ok(!(await page.locator('#focusLabel').count()) && !(await page.getByText('Chrome only').count()), 'no "Chrome only" option in the menu');
await page.screenshot({ path: `${OUT}/7-start-menu.png` });
await page.keyboard.press('Escape');
ok(!(await page.locator('#startMenu').isVisible()), 'Esc closes menu');
await page.click('#startBtn'); await page.click('h1, .brand');
ok(!(await page.locator('#startMenu').isVisible()), 'outside click closes menu');
// start Chrome only
await page.click('#startBtn'); await page.click('#startMenu [data-mode="pick"]'); await page.waitForSelector('.pick-tile');
await page.click('#pickerStart');
ok((await recText()).startsWith('Starting'), `start shows progress: "${await recText()}"`);
await page.waitForFunction(() => document.querySelector('#recText').textContent.startsWith('Recording'), null, { timeout: 10000 });
ok((await recText()).startsWith('Recording Chrome only'), `focus mode pill: "${await recText()}"`);
await page.screenshot({ path: `${OUT}/8-recording-chrome.png`, clip: { x: 0, y: 0, width: 1440, height: 70 } });
// switch to everything
await page.click('#stopBtn');
await page.waitForFunction(() => document.querySelector('#recText').textContent === 'Not recording', null, { timeout: 8000 });
await page.click('#startBtn');
ok(await page.locator('#startMenu [data-mode="pick"].default').count() === 1, 'last-used mode is highlighted');
ok(await page.locator('#startMenu [data-mode]').count() === 2, 'menu has only Everything + Choose windows');
await page.click('#startMenu [data-mode="all"]');
await page.waitForFunction(() => document.querySelector('#recText').textContent.startsWith('Recording'), null, { timeout: 10000 });
ok((await recText()).startsWith('Recording everything'), `all-apps pill: "${await recText()}"`);
// server-side lock: two concurrent stops -> one 409
const codes = await page.evaluate(async () => {
  const p = () => fetch('/api/recording', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: '{"action":"stop"}' }).then((r) => r.status);
  return Promise.all([p(), p()]);
});
ok(codes.sort().join() === '200,409', `concurrent stops -> ${codes.join(', ')}`);
const bad = await page.evaluate(() => fetch('/api/recording', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: '{"action":"start","mode":"evil"}' }).then((r) => r.status));
ok(bad === 400, `invalid mode rejected (${bad})`);
await page.evaluate(() => fetch('/api/recording', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: '{"action":"start","mode":"all"}' }));
await page.waitForFunction(() => document.querySelector('#recText').textContent.startsWith('Recording'), null, { timeout: 10000 });

// day view: yesterday has no data -> empty state
const y = new Date(Date.now() - 2 * 864e5).toLocaleDateString('en-CA');
await page.fill('#dayPick', y); await page.dispatchEvent('#dayPick', 'change'); await page.waitForTimeout(800);
ok(await page.locator('.empty-state').isVisible(), `empty day state: "${(await page.textContent('.empty-state h3'))}"`);

// light + narrow
const p2 = await browser.newPage({ viewport: { width: 820, height: 1000 }, colorScheme: 'light' });
await p2.goto(BASE); await p2.waitForSelector('.session'); await p2.waitForTimeout(600);
await p2.screenshot({ path: `${OUT}/6-light-narrow.png` });

console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'no console/page errors');
await browser.close();
