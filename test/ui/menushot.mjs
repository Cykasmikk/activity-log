import { chromium } from 'playwright-core';
import { headlessShell, fullChromium } from '../lib/browser.mjs';
const exe = headlessShell();
const b = await chromium.launch({ executablePath: exe }); const p = await b.newPage({ viewport: { width: 1360, height: 700 }, colorScheme: 'dark' });
await p.goto(process.argv[2]); await p.evaluate(() => fetch('/api/recording', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify({ action: 'stop' }) })); await p.goto(process.argv[2]); await p.click('#startBtn'); await p.waitForTimeout(300);
const r = await p.evaluate(() => { const q = document.querySelector('#startMenu .help-q').getBoundingClientRect(), t = document.querySelector('#startMenu .help-q').parentElement.getBoundingClientRect(); return Math.abs(q.top - t.top) < 6; });
console.log(r ? 'PASS  ? sits on the title line' : 'FAIL  ? wraps');
await p.screenshot({ path: process.argv[3] + '/31-menu.png', clip: { x: 1020, y: 40, width: 340, height: 560 } }); await b.close();
