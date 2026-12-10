// Cross-flavour parity: the same session file, opened in each flavour, must look and behave the
// same. Drives one target (given as JSON on argv) through an identical script and writes a
// snapshot: the rendered DOM (structure, text, key styles, positions) of each screen, plus
// screenshots. run.mjs then compares the snapshots of all flavours.
//   node test/parity.mjs '{"name":"windows","url":"http://localhost:3047/"}' <outDir>
//   node test/parity.mjs '{"name":"extension","extension":"dist/extension"}' <outDir>
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fullChromium } from './lib/browser.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const target = JSON.parse(process.argv[2]);
const OUT = path.resolve(process.argv[3]);
fs.mkdirSync(OUT, { recursive: true });
const FIXTURE = path.join(HERE, 'fixtures/parity-session-v2.json');   // with people, engagements and a summary

// Same browser binary, window size, colour scheme, time zone and locale for every flavour.
const opts = { executablePath: fullChromium(), headless: true, viewport: { width: 1360, height: 900 }, colorScheme: 'dark',
  timezoneId: 'Australia/Sydney', locale: 'en-AU', deviceScaleFactor: 1, args: ['--headless=new', '--hide-scrollbars', '--font-render-hinting=none'] };
let ctx, url;
if (target.extension) {
  const ext = path.resolve(target.extension);
  ctx = await chromium.launchPersistentContext('', { ...opts, args: [...opts.args, `--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker');
  url = `chrome-extension://${new URL(sw.url()).host}/index.html`;
  await new Promise((r) => setTimeout(r, 1200));
  for (const p of ctx.pages()) if (p.url().startsWith(url)) await p.close();      // the welcome tab
} else {
  ctx = await chromium.launchPersistentContext('', opts);
  url = target.url;
}
const page = ctx.pages()[0] ?? await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'warning' && /features\.mjs/.test(m.text())) errors.push(m.text()); });
const post = (u, body) => page.evaluate(([u, b]) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify(b) }).then((r) => r.status), [u, body]);

await page.goto(url);
await page.waitForFunction(() => typeof S !== 'undefined' && S.status, null, { timeout: 20000 }).catch(() => {});
await post('/api/recording', { action: 'stop' });                    // same state everywhere: not recording
await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; caret-color: transparent !important }'
  // the app bar shows recorder state (differs by machine, not by flavour; covered by the start-menu check), toasts are transient
  + ' .appbar, #toast { visibility: hidden !important }' });
await page.waitForTimeout(800);

// ---- snapshot: every visible element under `root`, in document order
async function snap(name, root, { exclude = [] } = {}) {
  // park the pointer on the (hover-less) brand corner: where the last click left it is not a flavour difference
  await page.mouse.move(1, 1);
  await page.evaluate(() => document.fonts?.ready);
  await page.waitForTimeout(500);
  const data = await page.evaluate(([root, exclude]) => {
    const r0 = document.querySelector(root);
    if (!r0) return { missing: root };
    const base = r0.getBoundingClientRect();
    const out = [];
    // Elements that need a capability (data-needs) are declared differences: listed, not compared.
    const needs = [...(r0.matches('[data-needs]') ? [r0] : []), ...r0.querySelectorAll('[data-needs]')].filter((el) => getComputedStyle(el).display !== 'none').map((el) => el.dataset.needs);
    const skip = (el) => exclude.some((sel) => el.matches(sel)) || el.hasAttribute('data-needs');
    const walk = (el, depth) => {
      if (skip(el)) return;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
      const b = el.getBoundingClientRect();
      if (!b.width && !b.height && el.children.length === 0) return;
      const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join('').replace(/\s+/g, ' ').trim();
      out.push({
        d: depth, tag: el.tagName.toLowerCase(), id: el.id || undefined, cls: [...el.classList].filter((c) => !/^(open|hover|focus)$/.test(c)).sort().join(' ') || undefined,
        text: own || undefined, attrs: ['title', 'aria-label', 'href', 'src'].map((a) => (el.hasAttribute(a) ? `${a}=${el.getAttribute(a).replace(/^chrome-extension:\/\/[a-z]+|^https?:\/\/localhost:\d+/, '')}` : '')).filter(Boolean).join(' ') || undefined,
        box: [Math.round(b.x - base.x), Math.round(b.y - base.y), Math.round(b.width), Math.round(b.height)].join(','),
        style: [cs.fontSize, cs.fontWeight, cs.color, cs.backgroundColor, cs.borderTopColor, cs.padding, cs.borderRadius].join('|'),
      });
      for (const c of el.children) walk(c, depth + 1);
    };
    walk(r0, 0);
    return { nodes: out, needs: [...new Set(needs)].sort() };
  }, [root, exclude]);
  const shot = path.join(OUT, `${name}.png`);
  const el = await page.$(root);
  if (el) await el.screenshot({ path: shot, animations: 'disabled' });
  fs.writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify(data, null, 1));
}

// 1. import the shared session file through the UI
await page.click('#viewSeg [data-view="sessions"]');
await page.setInputFiles('#importFile', FIXTURE);
await page.waitForSelector('.sess .nm:text("Parity fixture")', { timeout: 15000 });
await snap('sessions-row', '.sess', {});
// 2. open it: Actions view, then Timeline
await page.locator('.sess', { hasText: 'Parity fixture' }).locator('button', { hasText: 'Open' }).click();
await page.waitForSelector('#actionsView:not([hidden]) .act-row', { timeout: 15000 });
await page.waitForFunction(() => !S.loading && S.sessionMeta, null, { timeout: 15000 });
await snap('actions', '#main');
await page.click('#viewSeg [data-view="timeline"]');
await page.waitForSelector('.session', { timeout: 15000 });
await page.waitForFunction(() => !S.loading && S.sessionMeta && !/Loading/.test(document.querySelector('#rangeTitle')?.textContent ?? ''));
await snap('timeline', '#main');
// 3. the sidebar for that session
// the sidebar: filters, view navigation and the utility dock must match exactly. Its brand block is left out:
// the source copy runs on demo data (Demo data tag) and the Local tag's tooltip is per-flavour wording (features.mjs).
// the filter list scrolls inside a zone whose height depends on the dock (Install app is a declared difference),
// so lay the sidebar out at full height for this one snapshot (without the dots mark, which is pinned to the
// sidebar's bottom edge and so moves with the dock), then put it back
await page.evaluate(() => document.body.classList.add('parity-full-side'));
await page.addStyleTag({ content: '.parity-full-side .side { height: auto !important; overflow: visible !important } .parity-full-side .side-filters { overflow: visible !important; flex: none !important } .parity-full-side .side::after { display: none !important }' });
await snap('sidebar', '.side-filters-in');
await page.evaluate(() => document.body.classList.remove('parity-full-side'));
await snap('side-nav', '.side-nav');
await snap('side-dock', '.side-dock');
// 3b. the session's Engagement and AI summary (saved in the file: no model needed to show them)
await page.click('#viewSeg [data-view="engagement"]');
await page.waitForSelector('#engBody .person', { timeout: 15000 });
await snap('engagement', '#engageView');
await page.click('#viewSeg [data-view="summary"]');
await page.waitForSelector('#sumBody .sum-text', { timeout: 15000 });
await snap('summary', '#summaryView');
await page.click('#viewSeg [data-view="timeline"]');
// 4. dialogs: storage guide (same everywhere) and the settings capability list
await page.evaluate(() => openStorageHelp());
await page.waitForSelector('#helpScrim:not([hidden])');
await snap('storage-help', '#helpScrim .picker', { exclude: ['#helpYours'] });
await page.click('#helpOk');
await page.evaluate(() => openSettings());
await page.click('#tabCaps');                   // Settings opens on Storage or AI model depending on the flavour
await page.waitForSelector('#setCaps li');
await snap('settings-capabilities', '#setCaps');
await page.click('#tabLook');                   // Settings › Appearance: Patina palettes and Deep / Paper / system
await page.waitForSelector('#paneLook:not([hidden])');
await snap('settings-appearance', '#paneLook');
await page.keyboard.press('Escape');
// 5. back to live: the start menu (its wording may differ only where features.mjs says)
await page.locator('#banner button', { hasText: 'Back to live' }).click();
await page.waitForFunction(() => S.mode === 'live');
await page.evaluate(() => document.querySelector('.appbar').style.setProperty('visibility', 'visible', 'important'));
await page.evaluate(() => openMenu());          // (the button itself needs Windows: tests may run elsewhere)
await page.waitForSelector('#startMenu:not([hidden])');
await snap('start-menu', '#startMenu');
await page.keyboard.press('Escape');
// 6. what the API says this flavour can do
fs.writeFileSync(path.join(OUT, 'features.json'), JSON.stringify(await page.evaluate(() => fetch('/api/status').then((r) => r.json()).then((s) => s.features)), null, 1));
fs.writeFileSync(path.join(OUT, 'errors.json'), JSON.stringify(errors));
console.log(`${target.name}: snapshots written, ${errors.length} page errors`);
await Promise.race([ctx.close(), new Promise((r) => setTimeout(r, 5000))]);
process.exit(0);
