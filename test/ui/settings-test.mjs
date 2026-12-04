import { chromium } from 'playwright-core';
import { headlessShell, fullChromium } from '../lib/browser.mjs';
import fs from 'node:fs';
const exe = headlessShell();
const [BASE, OUT, SESS, NEWDIR] = process.argv.slice(2);
const ok = (c, m) => console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`);
const b = await chromium.launch({ executablePath: exe });
const p = await b.newPage({ viewport: { width: 1360, height: 800 }, colorScheme: 'dark' });
const errors = []; p.on('pageerror', (e) => errors.push(e.message));
await p.goto(BASE);
const rec = (action) => p.evaluate((a) => fetch('/api/recording', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify({ action: a, mode: 'all' }) }).then((r) => r.status), action);
await rec('stop'); await p.waitForTimeout(500);
for (const f of fs.readdirSync(SESS)) fs.rmSync(`${SESS}/${f}`);
fs.writeFileSync(`${SESS}/notafolder.txt`, 'x');
await p.evaluate(() => fetch('/api/sessions/import', { method: 'POST', headers: { 'X-SP-Viewer': '1' }, body: JSON.stringify({ format: 'activity-log-session', name: 'cats', started_at: '2026-12-03T23:17:58Z', actions: [] }) }));
ok(fs.readdirSync(SESS).some((f) => f.endsWith('.json')), 'a session exists in the default folder');
await p.click('#settingsBtn');
await p.waitForFunction(() => document.querySelector('#setDir').value.length > 0);
ok(await p.inputValue('#setDir') === SESS, `dialog shows current folder`);
ok(await p.isHidden('#setBrowse'), 'Browse hidden when not on Windows');
await p.screenshot({ path: `${OUT}/24-settings.png` });
// bad path
await p.fill('#setDir', `${SESS}/notafolder.txt/sessions`);
await p.click('#setSave');
await p.waitForSelector('#setWarn:not([hidden])');
ok(/can.t write/.test(await p.textContent('#setWarn')), `unwritable folder refused: ${await p.textContent('#setWarn')}`);
ok(!(await p.isHidden('#settingsScrim')), 'dialog stays open on error');
// good path, move
await p.fill('#setDir', NEWDIR);
await p.click('#setSave');
await p.waitForSelector('#settingsScrim', { state: 'hidden' });
ok(fs.readdirSync(NEWDIR).filter((f) => /\.(json|txt)$/.test(f)).length === 2, 'session .json+.txt moved to the new folder');
ok(!fs.readdirSync(SESS).some((f) => f.endsWith('.json')), 'old folder emptied');
const s = await p.evaluate(() => fetch('/api/sessions').then((r) => r.json()));
ok(s.folder === NEWDIR && s.sessions.length === 1, 'sessions list reads the new folder');
await p.click('#viewSeg [data-view="sessions"]'); await p.waitForSelector('.sess');
ok((await p.textContent('#sessionsFolder')).includes(NEWDIR) && await p.isVisible('#sessionsFolder a'), 'Sessions tab shows new folder + Change folder link');
await p.click('#sessionsFolder a'); await p.waitForSelector('#settingsScrim:not([hidden])');
ok(true, 'Change folder link opens settings');
await p.screenshot({ path: `${OUT}/25-settings-changed.png` });
// reset without move
await p.uncheck('#setMove');
await p.click('#setReset');
await p.waitForSelector('#settingsScrim', { state: 'hidden' });
const s2 = await p.evaluate(() => fetch('/api/settings').then((r) => r.json()));
ok(s2.isDefault && s2.sessionsDir === SESS, 'Use default restores the default folder');
ok(fs.readdirSync(NEWDIR).some((f) => f.endsWith('.json')), 'unticked move leaves files where they were');
// Escape closes
await p.click('#settingsBtn'); await p.waitForSelector('#settingsScrim:not([hidden])');
await p.keyboard.press('Escape'); await p.waitForSelector('#settingsScrim', { state: 'hidden' });
ok(true, 'Escape closes');
// blocked while recording
await rec('start');
await p.waitForTimeout(800);
const r = await p.evaluate((d) => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify({ sessionsDir: d }) }).then((r) => r.status), NEWDIR);
const cur = await p.evaluate(() => fetch('/api/sessions').then((r) => r.json()).then((j) => j.current));
ok(cur ? r === 409 : r === 200, `change refused while recording (current=${cur}, status ${r})`);
if (cur) { await p.click('#settingsBtn'); await p.waitForSelector('#settingsScrim:not([hidden])'); await p.waitForTimeout(300); ok(await p.isDisabled('#setSave') && await p.isVisible('#setWarn'), 'dialog explains stop recording first'); }
console.log('errors', JSON.stringify(errors));
await b.close();
