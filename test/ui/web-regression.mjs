// Web UI regression suite: boots web/server.mjs (sign-in off, no AI, fresh data volume), drives every screen and
// dialog the old cross-flavour parity test snapped, and compares each one with the committed baseline in
// test/baselines/web/: DOM structure (tag, id, classes, own text, key attributes), computed styles (font, colours,
// padding, radius), element boxes, the capabilities a screen declares (data-needs) and the pixels.
//
//   node test/ui/web-regression.mjs            compare with the baselines (exit 1 on any difference)
//   node test/ui/web-regression.mjs --update   rewrite the baselines from the current UI (review the diff in git!)
//
// A UI change that is meant to happen needs --update in the same change, so the reviewer sees the new
// snapshots. Snapshots and differences of the last run are kept in test/.out/web-regression/.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fullChromium } from '../lib/browser.mjs';
import { diffPng, closeDiff } from '../lib/imgdiff.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASE = path.join(ROOT, 'test', 'baselines', 'web');
const OUT = path.join(ROOT, 'test', '.out', 'web-regression');
const UPDATE = process.argv.includes('--update');
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'parity-session-v2.json');   // people, engagements and a summary
// Every screen and dialog that is snapped. A new screen or dialog needs an entry here and a snap() below.
const SCREENS = ['sessions-row', 'actions', 'timeline', 'sidebar', 'side-nav', 'side-dock', 'engagement', 'summary',
  'storage-help', 'settings-capabilities', 'settings-appearance', 'start-menu'];

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
if (UPDATE) fs.mkdirSync(BASE, { recursive: true });

let pass = 0, fail = 0;
const ok = (c, m, detail = []) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) for (const d of detail) console.log(`      ${d}`); };
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });

// ---------------------------------------------------------------------------------------------- server
const port = await freePort();
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'al-uireg-'));
const srv = spawn(process.execPath, ['web/server.mjs'], { cwd: ROOT,     // a clean environment: no developer OIDC/AI settings leak in
  env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_NO_WARNINGS: '1', AL_DATA: data, AL_PORT: String(port), LOG_LEVEL: 'warn', AI_VISION: '0' } });
let srvLog = ''; srv.stdout.on('data', (d) => { srvLog += d; }); srv.stderr.on('data', (d) => { srvLog += d; });
const stopServer = () => new Promise((r) => { if (srv.exitCode != null) return r(); srv.once('exit', r); srv.kill('SIGTERM'); setTimeout(() => srv.kill('SIGKILL'), 5000); });
let up = false;
for (let i = 0; i < 80 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${port}/readyz`)).ok; } catch {} if (!up) await new Promise((r) => setTimeout(r, 250)); }
if (!up) { console.log(`FAIL  web server did not start:\n${srvLog}`); await stopServer(); process.exit(1); }
const URL_ = `http://localhost:${port}/`;

// ---------------------------------------------------------------------------------------------- drive
const ctx = await chromium.launchPersistentContext('', { executablePath: fullChromium(), headless: true, viewport: { width: 1360, height: 900 }, colorScheme: 'dark',
  timezoneId: 'Australia/Sydney', locale: 'en-AU', deviceScaleFactor: 1, args: ['--headless=new', '--hide-scrollbars', '--font-render-hinting=none'] });
const page = ctx.pages()[0] ?? await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'warning' && /features\.mjs/.test(m.text())) errors.push(m.text()); });
const post = (u, body) => page.evaluate(([u, b]) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify(b) }).then((r) => r.status), [u, body]);

async function snap(name, root, { exclude = [] } = {}) {
  await page.mouse.move(1, 1);
  await page.evaluate(() => document.fonts?.ready);
  await page.waitForTimeout(500);
  const snapshot = await page.evaluate(([root, exclude]) => {
    const r0 = document.querySelector(root);
    if (!r0) return { missing: root };
    const base = r0.getBoundingClientRect();
    const out = [];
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
        text: own || undefined, attrs: ['title', 'aria-label', 'href', 'src'].map((a) => (el.hasAttribute(a) ? `${a}=${el.getAttribute(a).replace(/^https?:\/\/localhost:\d+/, '')}` : '')).filter(Boolean).join(' ') || undefined,
        box: [Math.round(b.x - base.x), Math.round(b.y - base.y), Math.round(b.width), Math.round(b.height)].join(','),
        style: [cs.fontSize, cs.fontWeight, cs.color, cs.backgroundColor, cs.borderTopColor, cs.padding, cs.borderRadius].join('|'),
      });
      for (const c of el.children) walk(c, depth + 1);
    };
    walk(r0, 0);
    return { nodes: out, needs: [...new Set(needs)].sort() };
  }, [root, exclude]);
  const el = await page.$(root);
  if (el) await el.screenshot({ path: path.join(OUT, `${name}.png`), animations: 'disabled' });
  fs.writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify(snapshot, null, 1) + '\n');
}

let driveError = null;
try {
  await page.goto(URL_);
  await page.waitForFunction(() => typeof S !== 'undefined' && S.status, null, { timeout: 20000 });
  await post('/api/recording', { action: 'stop' });                    // a known state: not recording
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; caret-color: transparent !important }'
    + ' .appbar, #toast { visibility: hidden !important }' });
  await page.waitForTimeout(800);

  await page.click('#viewSeg [data-view="sessions"]');
  await page.setInputFiles('#importFile', FIXTURE);
  await page.waitForSelector('.sess .nm:text("Parity fixture")', { timeout: 15000 });
  await snap('sessions-row', '.sess');
  await page.locator('.sess', { hasText: 'Parity fixture' }).locator('button', { hasText: 'Open' }).click();
  await page.waitForSelector('#actionsView:not([hidden]) .act-row', { timeout: 15000 });
  await page.waitForFunction(() => !S.loading && S.sessionMeta, null, { timeout: 15000 });
  await snap('actions', '#main');
  await page.click('#viewSeg [data-view="timeline"]');
  await page.waitForSelector('.session', { timeout: 15000 });
  await page.waitForFunction(() => !S.loading && S.sessionMeta && !/Loading/.test(document.querySelector('#rangeTitle')?.textContent ?? ''));
  await snap('timeline', '#main');
  await page.evaluate(() => document.body.classList.add('parity-full-side'));
  await page.addStyleTag({ content: '.parity-full-side .side { height: auto !important; overflow: visible !important } .parity-full-side .side-filters { overflow: visible !important; flex: none !important } .parity-full-side .side::after { display: none !important }' });
  await snap('sidebar', '.side-filters-in');
  await page.evaluate(() => document.body.classList.remove('parity-full-side'));
  await snap('side-nav', '.side-nav');
  await snap('side-dock', '.side-dock');
  await page.click('#viewSeg [data-view="engagement"]');
  await page.waitForSelector('#engBody .person', { timeout: 15000 });
  await snap('engagement', '#engageView');
  await page.click('#viewSeg [data-view="summary"]');
  await page.waitForSelector('#sumBody .sum-text', { timeout: 15000 });
  await snap('summary', '#summaryView');
  await page.click('#viewSeg [data-view="timeline"]');
  await page.evaluate(() => openStorageHelp());
  await page.waitForSelector('#helpScrim:not([hidden])');
  await snap('storage-help', '#helpScrim .picker', { exclude: ['#helpYours'] });
  await page.click('#helpOk');
  await page.evaluate(() => openSettings());
  await page.click('#tabCaps');
  await page.waitForSelector('#setCaps li');
  await snap('settings-capabilities', '#setCaps');
  await page.click('#tabLook');                   // Settings › Appearance: Patina palettes and Deep / Paper / system
  await page.waitForSelector('#paneLook:not([hidden])');
  await snap('settings-appearance', '#paneLook');
  await page.keyboard.press('Escape');
  await page.locator('#banner button', { hasText: 'Back to live' }).click();
  await page.waitForFunction(() => S.mode === 'live');
  await page.evaluate(() => document.querySelector('.appbar').style.setProperty('visibility', 'visible', 'important'));
  await page.evaluate(() => openMenu());
  await page.waitForSelector('#startMenu:not([hidden])');
  await snap('start-menu', '#startMenu');
  await page.keyboard.press('Escape');
  const features = await page.evaluate(() => fetch('/api/status').then((r) => r.json()).then((s) => s.features));
  fs.writeFileSync(path.join(OUT, 'features.json'), JSON.stringify(features, null, 1) + '\n');
} catch (e) { driveError = e; }
await Promise.race([ctx.close(), new Promise((r) => setTimeout(r, 5000))]);
await stopServer();
fs.rmSync(data, { recursive: true, force: true });

ok(!driveError, `drove every screen of the web UI${driveError ? `: ${driveError.message.split('\n')[0]}` : ''}`);
ok(!errors.length, `no page errors (${errors.length})`, errors);
if (driveError || errors.length) finish();

// ---------------------------------------------------------------------------------------------- update or compare
if (UPDATE) {
  for (const f of fs.readdirSync(BASE)) if (!SCREENS.some((s) => f === `${s}.json` || f === `${s}.png`) && f !== 'features.json') fs.rmSync(path.join(BASE, f));
  for (const s of SCREENS) for (const ext of ['json', 'png']) fs.copyFileSync(path.join(OUT, `${s}.${ext}`), path.join(BASE, `${s}.${ext}`));
  fs.copyFileSync(path.join(OUT, 'features.json'), path.join(BASE, 'features.json'));
  ok(true, `baselines rewritten in ${path.relative(ROOT, BASE)} (${SCREENS.length} screens + features.json): review them in git before committing`);
  finish();
}

const load = (dir, f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } };
{
  const a = load(BASE, 'features.json'), b = load(OUT, 'features.json');
  ok(a && JSON.stringify(a) === JSON.stringify(b), 'features (capabilities, wording, storage) are unchanged',
    a ? [`baseline: ${path.join(BASE, 'features.json')}`, `now:      ${path.join(OUT, 'features.json')}`] : ['no baseline: run node test/ui/web-regression.mjs --update']);
}
for (const s of SCREENS) {
  const a = load(BASE, `${s}.json`), b = load(OUT, `${s}.json`);
  if (!a) { ok(false, `"${s}": baseline exists`, ['run node test/ui/web-regression.mjs --update and commit test/baselines/web/']); continue; }
  const diffs = [a.missing && `baseline was missing ${a.missing}`, b?.missing && `element ${b.missing} not found`].filter(Boolean);
  if (JSON.stringify(a.needs) !== JSON.stringify(b?.needs)) diffs.push(`declared capabilities (data-needs) ${JSON.stringify(a.needs)} → ${JSON.stringify(b?.needs)}`);
  diffs.push(...diffNodes(a.nodes ?? [], b?.nodes ?? []));
  ok(!diffs.length, `"${s}": DOM, styles and layout match the baseline`, diffs);
  const d = await diffPng(path.join(BASE, `${s}.png`), path.join(OUT, `${s}.png`));
  ok(d.same, `"${s}": pixels match the baseline`, d.same ? [] : [`${d.size ?? `${d.changed} pixels differ in box ${d.box}`}: ${path.join(BASE, s + '.png')} vs ${path.join(OUT, s + '.png')}`]);
}
await closeDiff();
finish();

function diffNodes(a, b) {
  const out = [];
  const label = (n) => `${'  '.repeat(Math.min(n.d, 6))}<${n.tag}${n.id ? '#' + n.id : ''}${n.cls ? '.' + n.cls.replace(/ /g, '.') : ''}>${n.text ? ` "${n.text.slice(0, 60)}"` : ''}`;
  if (a.length !== b.length) out.push(`element count differs: ${a.length} vs ${b.length}`);
  for (let i = 0; i < Math.min(a.length, b.length) && out.length < 8; i++) {
    const x = a[i], y = b[i];
    if (x.tag !== y.tag || x.id !== y.id || x.cls !== y.cls || x.d !== y.d) { out.push(`#${i} element: ${label(x)}  vs  ${label(y)}`); break; }
    if (x.text !== y.text) out.push(`#${i} text: ${label(x)}  vs  "${y.text}"`);
    if (x.style !== y.style) out.push(`#${i} style: ${label(x)}\n        ${x.style}\n        ${y.style}`);
    if (x.box !== y.box) out.push(`#${i} position/size: ${label(x)}  ${x.box} vs ${y.box}`);
    if (x.attrs !== y.attrs) out.push(`#${i} attributes: ${label(x)}  ${x.attrs} vs ${y.attrs}`);
  }
  return out;
}

function finish() {
  console.log(`${pass} passed, ${fail} failed${fail ? `\nsnapshots of this run: ${OUT}` : ''}`);
  process.exit(fail ? 1 : 0);
}
