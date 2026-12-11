import { chromium } from 'playwright-core';
import { headlessShell, fullChromium } from '../lib/browser.mjs'; import fs from 'node:fs'; import path from 'node:path';
const exe = headlessShell();
const [BASE, OUT, DIR] = process.argv.slice(2);
const b = await chromium.launch({ executablePath: exe });
const ctx = await b.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark', acceptDownloads: true });
const p = await ctx.newPage();
const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => m.type() === 'error' && !/40[09]/.test(m.text()) && errs.push(m.text()));
p.on('dialog', (d) => d.accept());
const ok = (c, m) => console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`);
const files = () => fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => !f.startsWith('.')).sort() : [];
await p.goto(BASE); await p.evaluate(() => localStorage.clear()); await p.goto(BASE); await p.waitForSelector('.session');
await p.click('#stopBtn'); await p.waitForSelector('#startBtn:not([hidden])', { timeout: 15000 });
// start a named session
await p.click('#startBtn');
ok(await p.locator('#sessionName').isVisible(), 'session name field in start menu');
await p.fill('#sessionName', 'Job applications');
await p.click('#startMenu [data-mode="all"]');
await p.waitForFunction(() => /Job applications/.test(document.querySelector('#recText').textContent), null, { timeout: 15000 });
ok(true, `pill shows session name: ${await p.textContent('#recText')}`);
let f = files();
ok(f.length === 2 && /^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d_job-applications\.(json|txt)$/.test(f[0]), `date-time named files created on start: ${f}`);
const id1 = f[0].slice(0, 19);
// sessions view
await p.click('#viewSeg [data-view="sessions"]'); await p.waitForSelector('.sess');
ok(await p.locator('.sess .badge-rec').count() === 1, 'running session marked Recording');
ok(await p.locator('.sess .sess-tools button[title^="Delete"]').count() === 0, 'running session cannot be deleted');
// stop -> session finalised
await p.click('#stopBtn'); await p.waitForSelector('#startBtn:not([hidden])', { timeout: 15000 });
const s1 = JSON.parse(fs.readFileSync(path.join(DIR, f.find((x) => x.endsWith('.json'))), 'utf8'));
ok(s1.ended_at && s1.name === 'Job applications' && s1.format === 'activity-log-session', `stop finalises session (ended_at=${s1.ended_at})`);
ok(fs.readFileSync(path.join(DIR, f.find((x) => x.endsWith('.txt'))), 'utf8').startsWith('Activity Log session: Job applications'), 'txt log written');
// second session via picker, unnamed
await p.click('#startBtn'); await p.click('#startMenu [data-mode="pick"]'); await p.waitForSelector('.pick-tile');
ok(await p.locator('#pickName').isVisible(), 'name field in picker');
await p.fill('#pickName', 'Chats'); await p.click('#pickerStart');
await p.waitForFunction(() => /Chats/.test(document.querySelector('#recText').textContent), null, { timeout: 15000 });
await p.click('#stopBtn'); await p.waitForSelector('#startBtn:not([hidden])', { timeout: 15000 });
ok(files().length === 4, `second session files: ${files().length}`);
// import a shared file, including junk + an HTML injection attempt
const shared = { format: 'activity-log-session', version: 1, name: 'From Sam <b>x</b>', started_at: '2026-11-30T01:00:00Z', ended_at: '2026-11-30T02:00:00Z',
  scope: { only_apps: ['chrome'] }, evil: 'drop me', actions: [
    { time: '2026-11-30T01:05:00Z', app: 'Chrome', action: 'navigated', target: 'example.com', url: 'https://example.com', summary: 'Navigated to example.com' },
    { time: '2026-11-30T01:06:00Z', app: 'Chrome', action: 'typed', text: '<img src=x onerror=alert(1)>', summary: "Typed '<img src=x onerror=window.__pwned=1>'" },
    { time: 'garbage', action: 'typed', summary: 'bad row' }, { time: '2026-11-30T01:07:00Z', action: 'rm -rf', summary: 'bad kind' } ] };
const imp = path.join(OUT, 'shared-session.json'); fs.writeFileSync(imp, JSON.stringify(shared));
const bad = path.join(OUT, 'not-a-session.json'); fs.writeFileSync(bad, '{"hello":1}');
await p.setInputFiles('#importFile', [imp, bad]);
await p.waitForFunction(() => /Imported 1/.test(document.querySelector('.toast')?.textContent || ''), null, { timeout: 8000 }).then(() => ok(true, 'import: 1 ok, 1 rejected'), async () => ok(false, `import toast: ${await p.textContent('.toast')}`));
await p.waitForTimeout(500);
ok(await p.locator('.sess').count() === 3 && await p.locator('.sess .badge-imp').count() === 1, 'imported session listed with badge');
const impFile = files().find((x) => x.startsWith('2026-11-30') && x.endsWith('.json'));
const impJson = JSON.parse(fs.readFileSync(path.join(DIR, impFile), 'utf8'));
ok(impJson.actions.length === 2 && !('evil' in impJson) && impJson.imported, `import sanitised (2 valid actions kept, unknown fields dropped)`);
// open one
await p.locator('.sess', { hasText: 'From Sam' }).getByRole('button', { name: 'Open' }).click();
await p.waitForSelector('.act-row');
ok(/Viewing session “From Sam/.test(await p.textContent('#sessionBannerText')), `banner: ${await p.textContent('#sessionBannerText')}`);
ok(await p.locator('.act-row').count() === 2, 'imported actions shown');
ok(await p.evaluate(() => !window.__pwned && !document.querySelector('.act-row img')), 'imported text rendered as text, not HTML');
await p.screenshot({ path: `${OUT}/20-session-open.png` });
// open several together
await p.click('#viewSeg [data-view="sessions"]'); await p.waitForSelector('.sess');
await p.click('#openAllBtn'); await p.waitForSelector('#sessionBanner:not([hidden])');
await p.waitForFunction(() => /3 sessions/.test(document.querySelector('#sessionBannerText').textContent), null, { timeout: 8000 }).then(() => ok(true, 'open all: 3 sessions together'), () => ok(false, 'open all'));
await p.click('#sessionBack');
ok(await p.locator('#sessionBanner').isHidden(), 'back to live');
// rename
await p.click('#viewSeg [data-view="sessions"]'); await p.waitForSelector('.sess');
await p.locator('.sess', { hasText: 'Chats' }).getByRole('button', { name: 'Rename' }).click();
await p.fill('.s-name-input', 'Messenger catch-up'); await p.keyboard.press('Enter');
await p.waitForFunction(() => /Messenger catch-up/.test(document.querySelector('#sessionList').textContent), null, { timeout: 8000 });
ok(files().some((x) => x.endsWith('_messenger-catch-up.json')) && !files().some((x) => x.includes('_chats.')), `rename renames files: ${files().filter((x) => x.endsWith('.json'))}`);
// downloads
const [dl] = await Promise.all([p.waitForEvent('download'), p.locator('.sess', { hasText: 'Job applications' }).getByRole('link', { name: 'TXT' }).click()]);
// the same name as the session's file on disk and in every other flavour (session-format.mjs fileBase)
ok(/^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d_job-applications\.txt$/.test(dl.suggestedFilename()), `txt download name: ${dl.suggestedFilename()}`);
// delete
await p.locator('.sess', { hasText: 'From Sam' }).locator('button[title^="Delete"]').click();
await p.waitForFunction(() => document.querySelectorAll('.sess').length === 2, null, { timeout: 8000 });
ok(!files().some((x) => x.startsWith('2026-11-30')), 'delete removes both files');
// path traversal / bad ids
const r1 = await p.evaluate(() => fetch('/api/sessions/..%2F..%2Fsp-viewer').then((r) => r.status));
const r2 = await p.evaluate(() => fetch('/api/sessions/x', { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } }).then((r) => r.status));
ok(r1 === 404 && r2 === 404, `bad ids rejected (${r1}, ${r2})`);
await p.screenshot({ path: `${OUT}/21-sessions.png` });
console.log('errors', errs);
await b.close();
