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
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fullChromium } from '../lib/browser.mjs';
import { diffPng, closeDiff } from '../lib/imgdiff.mjs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { openDb } from '../../web/sqlite-db.mjs';
import { createTrainingPipeline } from '../../web/trajectory.mjs';
import { validateLook } from '../../web/vision.mjs';
import { freePort } from '../lib/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASE = path.join(ROOT, 'test', 'baselines', 'web');
const OUT = path.join(ROOT, 'test', '.out', 'web-regression');
const UPDATE = process.argv.includes('--update');
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'parity-session-v2.json');   // people, engagements and a summary
const TWO_SIDED = path.join(ROOT, 'test', 'fixtures', 'two-sided-session.json');   // what came in (person, group, AI, system, terminal), seen, two-way engagements
// Every screen and dialog that is snapped. A new screen or dialog needs an entry here and a snap() below.
const SCREENS = ['sessions-row', 'actions', 'timeline', 'sidebar', 'side-nav', 'side-dock', 'engagement', 'summary',
  'storage-help', 'settings-capabilities', 'settings-appearance', 'start-menu',
  'timeline-two-sided', 'timeline-seen-open', 'timeline-two-sided-light', 'timeline-two-sided-mobile', 'engagement-two-way', 'engagement-two-way-light', 'engagement-agents',
  'engagement-network', 'engagement-network-light', 'engagement-network-table', 'engagement-network-mobile',
  'timeline-ruler', 'timeline-ruler-zoomed', 'timeline-ruler-light', 'timeline-ruler-mobile',
  'training-view', 'training-preview', 'training-labels-edit', 'training-export', 'training-purge', 'training-view-mobile'];

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
if (UPDATE) fs.mkdirSync(BASE, { recursive: true });

let pass = 0, fail = 0;
const ok = (c, m, detail = []) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) for (const d of detail) console.log(`      ${d}`); };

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

// the Training data server (started after the main drive): fixed trajectories, training admin on this machine
const training = await (async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-uireg-training-'));
  const key = crypto.createHash('sha256').update('activity-log web-regression training fixture').digest();
  const encodeJpeg = createRequire(import.meta.url)('../../vendor/jpeg-js/encoder.js');
  const jpeg = (seed) => {
    const w = 192, h = 108, px = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i++) { const x = i % w, y = Math.floor(i / w); px[i * 4] = (40 + x + seed * 30) & 255; px[i * 4 + 1] = (60 + y * 2) & 255; px[i * 4 + 2] = (90 + seed * 50) & 255; px[i * 4 + 3] = 255; }
    return Buffer.from(encodeJpeg({ data: px, width: w, height: h }, 85).data);
  };
  const db = openDb(path.join(dir, 'activity-log.db'), {});
  const P = createTrainingPipeline({ db, s3: null, training: { enabled: true, captureFrames: true }, pseudonymKey: key, region: 'local', appVersion: '0.1.0' });
  const rows = [
    ['analyst-a', 'done', 'Reconcile the November supplier invoices'], ['analyst-b', 'partial', 'Update the Q4 forecast workbook'],
    ['analyst-a', 'done', 'File the travel expense claim'], ['analyst-c', 'abandoned', null],
    ['analyst-b', 'done', 'Triage the shared mailbox'], ['analyst-a', 'unknown', 'Export the monthly access review'],
  ];
  const ctxOf = { app: 'Excel', window: 'Invoices.xlsx', url: null };
  let obs = 0;
  for (const [i, [sub, outcome, instruction]] of rows.entries()) {
    const session = `2026-11-0${i + 2}_09-30-00`, t0 = Date.UTC(2026, 10, i + 2, 9, 30);
    const at = (ms) => new Date(t0 + ms).toISOString();
    await P.begin({ session, startedAt: at(0), sub, holdingGroups: [] });
    const ids = [];
    for (let k = 0; k < 3; k++) { const id = ++obs; ids.push(id); await P.frame({ session, id, time: at((k + 1) * 4000), buf: jpeg(k), ocr: [{ text: `row ${k}`, bbox: [0, 0, 100, 20] }] }); }
    const ob = (k) => ({ obs: ids[k], time: at((k + 1) * 4000) });
    await P.look(session, { time: at(4500), before: null, after: ob(0), look: validateLook({ ...ctxOf, actions: [] }), context: ctxOf });
    await P.look(session, { time: at(8500), before: ob(0), after: ob(1), context: ctxOf,
      look: validateLook({ ...ctxOf, actions: [{ type: 'click', target: 'Approve', role: 'button', point: [700, 300], bbox: [650, 280, 750, 320], thought: 'approve the matched invoice', confidence: 0.9 }], confidence: 0.8 }) });
    await P.look(session, { time: at(12500), before: ob(1), after: ob(2), context: ctxOf,
      look: validateLook({ ...ctxOf, actions: [{ type: 'type', target: 'Comment', text: 'matched to PO', thought: 'note why' }], confidence: 0.7 }) });
    await P.finalize(session, { endedAt: at(60_000 * (i + 2)), ai: { json: async () => ({ instruction, outcome,
      episodes: instruction ? [{ start_step: 0, end_step: 0, instruction: 'Approve the matched invoice' }, { start_step: 1, end_step: 1, instruction: 'Note why it was approved' }] : [] }) } });
  }
  await P.settled();
  db.close();
  let child = null, url = null;
  return {
    get url() { return url; },
    async start() {
      const p2 = await freePort();
      child = spawn(process.execPath, ['web/server.mjs'], { cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_NO_WARNINGS: '1', AL_DATA: dir, AL_PORT: String(p2),
        LOG_LEVEL: 'warn', AI_VISION: '0', TRAINING_ADMIN_LOCAL: '1', TRAINING_PSEUDONYM_KEY: key.toString('base64') } });
      child.stdout.on('data', (d) => { srvLog += d; }); child.stderr.on('data', (d) => { srvLog += d; });
      let ready = false;
      for (let i = 0; i < 80 && !ready; i++) { try { ready = (await fetch(`http://127.0.0.1:${p2}/readyz`)).ok; } catch {} if (!ready) await new Promise((r) => setTimeout(r, 250)); }
      if (!ready) throw new Error(`the training data server did not start:\n${srvLog}`);
      url = `http://localhost:${p2}/`;
    },
    async stop() {
      if (child && child.exitCode == null) await new Promise((r) => { child.once('exit', r); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5000); });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
})();

// ---------------------------------------------------------------------------------------------- drive
const ctx = await chromium.launchPersistentContext('', { executablePath: fullChromium(), headless: true, viewport: { width: 1360, height: 900 }, colorScheme: 'dark',
  timezoneId: 'Australia/Sydney', locale: 'en-AU', deviceScaleFactor: 1, args: ['--headless=new', '--hide-scrollbars', '--font-render-hinting=none'] });
const page = ctx.pages()[0] ?? await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'warning' && /features\.mjs/.test(m.text())) errors.push(m.text()); });
const post = (u, body) => page.evaluate(([u, b]) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify(b) }).then((r) => r.status), [u, body]);

// ruler: whether the time ruler belongs to the snapshot. It sticks to the top of the window, so in a picture of something
// else (a dialog over the Timeline, the rows below it) it would only lie across it: it is left out there, as the app bar is.
async function snap(name, root, { exclude = [], ruler = false } = {}) {
  await page.mouse.move(1, 1);
  await page.evaluate((on) => document.documentElement.classList.toggle('no-ruler', !on), ruler);
  if (ruler) await page.evaluate(() => { scrollTo(0, 0); rulerSync(); });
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
    + ' .appbar, #toast { visibility: hidden !important } .no-ruler #timeline * { scroll-margin: 0 !important } .no-ruler #ruler { display: none !important }' });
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
  await snap('timeline', '#main', { ruler: true });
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
  await page.evaluate(() => document.querySelector('.appbar').style.removeProperty('visibility'));

  // two-sided capture: what came in (a 1:1 chat, a group chat with three senders, an AI answer, a system dialog, terminal
  // output), what was only seen in passing, and two-way engagements with an AI assistant
  await page.click('#viewSeg [data-view="sessions"]');
  await page.setInputFiles('#importFile', TWO_SIDED);
  await page.waitForSelector('.sess .nm:text("Two-sided fixture")', { timeout: 15000 });
  await page.locator('.sess', { hasText: 'Two-sided fixture' }).locator('button', { hasText: 'Open' }).click();
  await page.waitForFunction(() => S.openSession && !S.loading && S.sessionMeta?.name === 'Two-sided fixture', null, { timeout: 15000 });
  await page.click('#viewSeg [data-view="timeline"]');
  await page.waitForSelector('.ev.in', { timeout: 15000 });
  await snap('timeline-two-sided', '#timeline');
  await page.locator('.ev.seen .seen-btn').last().click();
  await page.waitForSelector('.ev.seen .seen-btn[aria-expanded="true"]');
  await snap('timeline-seen-open', '.session:has(.seen-btn[aria-expanded="true"])');
  await page.locator('.ev.seen .seen-btn[aria-expanded="true"]').click();
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await snap('timeline-two-sided-light', '#timeline');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.setViewportSize({ width: 390, height: 844 });
  await snap('timeline-two-sided-mobile', '#timeline');
  await page.setViewportSize({ width: 1360, height: 900 });
  // the time ruler above the Timeline: dark, zoomed in (its rail shows), light, 390 px
  const ruler = async (name) => { await snap(name, '#ruler', { ruler: true }); };
  await ruler('timeline-ruler');
  for (let i = 0; i < 2; i++) await page.click('#rulerIn');
  await ruler('timeline-ruler-zoomed');
  await page.click('#rulerFit');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await ruler('timeline-ruler-light');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.setViewportSize({ width: 390, height: 844 });
  await ruler('timeline-ruler-mobile');
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.click('#viewSeg [data-view="engagement"]');
  await page.waitForSelector('#engBody .person .eng-dir', { timeout: 15000 });
  await snap('engagement-two-way', '#engageView');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await snap('engagement-two-way-light', '#engageView');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.click('#engType [data-type="ai_agent"]');
  await page.waitForFunction(() => EG.data?.people?.length && EG.data.people.every((p) => p.type === 'ai_agent') && document.querySelectorAll('#engBody .person').length === 1);
  await snap('engagement-agents', '#engageView');
  await page.click('#engType [data-type=""]');
  await page.waitForFunction(() => document.querySelectorAll('#engBody .person').length > 1);
  // Engagement as a network, and as its table
  const network = async (theme = 'dark') => {                            // (made anew: a map keeps the places it had at the last window size)
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; netClear(); renderEngagement(); }, theme);
    await page.waitForFunction(() => NET.map?.nodes().length > 5 && !NET.map.busy());
  };
  await page.click('#engMode [data-mode="network"]');
  await network(); await snap('engagement-network', '#engageView');
  await network('light'); await snap('engagement-network-light', '#engageView');
  await network(); await page.click('.net-as [data-as="table"]');
  await snap('engagement-network-table', '#engageView');
  await page.click('.net-as [data-as="map"]');
  await page.setViewportSize({ width: 390, height: 844 });
  await network(); await snap('engagement-network-mobile', '#engageView');
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.click('#engMode [data-mode="list"]');
  const features = await page.evaluate(() => fetch('/api/status').then((r) => r.json()).then((s) => s.features));
  fs.writeFileSync(path.join(OUT, 'features.json'), JSON.stringify(features, null, 1) + '\n');

  // ---- Training data (training admins only): a second server, TRAINING_ADMIN_LOCAL=1 (development), on a data volume
  // seeded with fixed trajectories. The pseudonym key is derived from a fixed label (not a secret: these fixtures only)
  // so operators and trajectory ids are the same every run. Training images get random ids, so the two byte counts
  // (stored size, export estimate) move by a few bytes per run: they are masked before the snapshot.
  await training.start();
  await page.goto(`${training.url}?view=training`);
  await page.waitForSelector('#trainingView:not([hidden]) #trRows tr[data-tid]', { timeout: 20000 });
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; caret-color: transparent !important }'
    + ' .appbar, #toast { visibility: hidden !important }' });
  const mask = () => page.evaluate(() => { for (const q of ['#trKSize', '#trEstimate']) { const e = document.querySelector(q); if (e) e.textContent = q === '#trKSize' ? '(size)' : '(estimate)'; } });
  await mask();
  await snap('training-view', '#trainingView');
  await page.locator('#trRows tr[data-tid]').first().getByRole('button', { name: /^Preview/ }).click();
  await page.waitForSelector('#trScrim:not([hidden]) .tr-step');
  await page.waitForFunction(() => [...document.querySelectorAll('.tr-img img')].every((i) => i.complete && i.naturalWidth > 0));
  await snap('training-preview', '#trScrim .picker');
  await page.click('#trLabEdit');                          // correcting the AI-suggested labels
  await snap('training-labels-edit', '#trScrim .picker');
  await page.click('#trLabCancel');
  await page.keyboard.press('Escape');
  await page.click('#trExport');
  await page.waitForFunction(() => /trajectories, about/.test(document.querySelector('#trEstimate')?.textContent ?? ''));
  await mask();
  await snap('training-export', '#trScrim .picker');
  await page.keyboard.press('Escape');
  await page.click('#trPrivacy');
  await page.waitForSelector('#trScrim:not([hidden]) .tr-privacy');
  await snap('training-purge', '#trScrim .picker');
  await page.keyboard.press('Escape');
  // the same view on a phone (390 px): tiles in a grid, each trajectory a card (label: value) with its actions
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await mask();
  await snap('training-view-mobile', '#trainingView');
  await page.setViewportSize({ width: 1360, height: 900 });
} catch (e) { driveError = e; }
await Promise.race([ctx.close(), new Promise((r) => setTimeout(r, 5000))]);
await stopServer();
await training.stop();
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
