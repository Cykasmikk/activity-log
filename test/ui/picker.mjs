import { chromium } from 'playwright-core';
import { headlessShell, fullChromium } from '../lib/browser.mjs';
const exe = headlessShell();
const [BASE, OUT] = process.argv.slice(2);
const b = await chromium.launch({ executablePath: exe });
const p = await b.newPage({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark' });
const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
const ok = (c, m) => console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`);
let posted = null; p.on('request', (r) => { if (r.url().endsWith('/api/recording') && r.method() === 'POST') posted = JSON.parse(r.postData()); });
const pressed = (sel) => p.locator(`${sel}[aria-pressed="true"]`).count();
const tile = (needle) => `.pick-tile[data-pat*="${needle}"]`;
const rec = () => p.textContent('#recText');
await p.goto(BASE); await p.evaluate(() => localStorage.clear()); await p.goto(BASE); await p.waitForSelector('.session');
await p.click('#stopBtn'); await p.waitForSelector('#startBtn:not([hidden])', { timeout: 15000 });
ok(await p.locator('#editBtn').isHidden(), 'no Windows button while stopped');
await p.click('#startBtn');
ok(await p.locator('#startMenu [data-mode]').count() === 2, 'menu: Everything + Choose windows');
await p.click('#startMenu [data-mode="pick"]'); await p.waitForSelector('.pick-tile');
ok(await p.locator('.pick-tile').count() === 8, 'one tile per open window (8)');
ok(await p.locator('.pick-chip').count() === 6, 'one "All <app>" chip per app (6)');
ok(await pressed('.pick-tile[data-proc="chrome"]') === 2, 'last choice (chrome) preselected');
// multi-select single windows
await p.click(tile('app.ts')); await p.click(tile('shopping-list'));
ok(await pressed(tile('app.ts')) === 1 && await pressed(tile('shopping-list')) === 1, 'two single windows selected');
ok(await pressed(tile('notes.txt')) === 0, 'other Notepad window not selected');
ok((await p.textContent('#pickCount')).startsWith('3 selected'), `count: ${await p.textContent('#pickCount')}`);
ok((await p.getAttribute(tile('shopping-list'), 'data-pat')) === 'shopping-list.txt - Notepad', 'unsaved marker * stripped from pattern');
ok((await p.getAttribute(tile('general'), 'data-pat')) === 'general | Gaming - Discord', '# cut from pattern');
await p.screenshot({ path: `${OUT}/19-picker-multi.png` });
// window titled exactly like its app (real case: "Claude" in claude.exe) must toggle both ways
await p.click('.pick-tile[data-proc="Spotify"]');
ok(await pressed('.pick-tile[data-proc="Spotify"]') === 1 && await pressed('.pick-chip:has-text("All Spotify")') === 1, 'title==app window selects');
await p.click('.pick-tile[data-proc="Spotify"]');
ok(await pressed('.pick-tile[data-proc="Spotify"]') === 0 && await pressed('.pick-chip:has-text("All Spotify")') === 0, 'title==app window deselects');
// whole app chip
await p.click('.pick-chip:has-text("All Notepad")');
ok(await pressed(tile('shopping-list')) === 1 && await pressed(tile('notes.txt')) === 1, '"All Notepad" covers both Notepad windows');
ok(await p.locator('.pick-tile.covered').count() === 2, 'covered tiles marked');
ok((await p.textContent('#pickCount')).startsWith('3 selected'), 'single Notepad window folded into the app');
await p.click('.pick-chip:has-text("All Notepad")');
ok(await pressed(tile('notes.txt')) === 0, 'unticking the app releases its windows');
await p.click(tile('shopping-list'));
await p.click('#pickerStart');
await p.waitForFunction(() => /^Recording/.test(document.querySelector('#recText').textContent), null, { timeout: 15000 });
ok(JSON.stringify(posted.apps.slice().sort()) === JSON.stringify(['app.ts - dashboard - Visual Studio Code', 'chrome', 'shopping-list.txt - Notepad']), `POST apps = ${JSON.stringify(posted.apps)}`);
ok(/Chrome, .*\+1/.test(await rec()), `pill: ${await rec()}`);
// add a window mid-recording
ok(await p.locator('#editBtn').isVisible() && (await p.textContent('#editCount')) === '3', 'Windows button with count while recording');
await p.click('#editBtn'); await p.waitForSelector('.pick-tile');
ok((await p.textContent('#pickerTitle')).startsWith('Change'), 'edit mode title');
ok(await pressed('.pick-tile') === 4, 'current selection preselected (4 tiles: 2 Chrome + VS Code + shopping list)');
ok(await p.locator('#pickerStart').isDisabled(), 'Update disabled until something changes');
ok(await p.locator('#pickTyping').isHidden(), 'typing option hidden mid-recording');
await p.click(tile('general'));
await p.click('#pickerStart');
await p.waitForFunction(() => /Switching/.test(document.querySelector('#recText').textContent), null, { timeout: 5000 }).then(() => ok(true, 'shows "Switching windows…"'), () => ok(false, 'shows "Switching windows…"'));
await p.waitForFunction(() => /^Recording/.test(document.querySelector('#recText').textContent), null, { timeout: 15000 });
ok(posted.action === 'restart' && posted.apps.length === 4 && !('typing' in posted), `restart POST: ${JSON.stringify(posted)}`);
ok((await p.textContent('#editCount')) === '4', 'count now 4');
// remove one mid-recording
await p.click('#editBtn'); await p.waitForSelector('.pick-tile');
await p.click(tile('app.ts')); await p.click('#pickerStart');
await p.waitForFunction(() => document.querySelector('#editCount').textContent === '3', null, { timeout: 15000 }).then(() => ok(true, 'removing a window mid-recording works'), () => ok(false, 'removing a window mid-recording works'));
// stopped app shows as "not open right now"
const apps = await p.evaluate(() => fetch('/api/windows').then((r) => r.json()).then((j) => j.saved));
ok(apps.length === 3, `saved selection persisted: ${JSON.stringify(apps)}`);
console.log('errors', errs);
await b.close();
