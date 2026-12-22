// Training data view in a real browser (PingIdentity OIDC sign-in through a mock IdP, so every request, downloads
// included, carries the session cookie as in production; in-process web container): an operator and a session admin
// have no Training data DOM and get 404s; a training admin sees the view, filters, pages, previews a trajectory
// (screenshots with the action point marked), exports chat lines (the download is parsed), purges one trajectory
// with a confirmation (it disappears in a second admin tab through the live stream), and a privacy purge that needs
// a reason and a typed confirmation; a keyboard-only path; WCAG AA contrast in all 10 Patina themes; [U1] on a 390 px
// phone nothing runs past the screen, the tiles wrap, rows become cards with Preview/Purge in reach. [labels] the check of
// the AI-suggested task labels: list state and filter, "Looks good", Edit / Save / Cancel, next unchecked, no suggestion,
// conflict, purge while open, a failed save, double clicks, a held Enter, keyboard, contrast, 390 px. SHOTS=<dir> also
// writes screenshots of those states there.
//   node test/ui/training-admin.mjs
// Every key here is a throwaway value generated at run time.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { headlessShell } from '../lib/browser.mjs';
import { startMockIdp } from '../lib/mock-idp.mjs';
import { loadConfig } from '../../web/config.mjs';
import { startServer } from '../../web/server.mjs';
import { validateLook } from '../../web/vision.mjs';
import { pseudonym } from '../../web/trajectory.mjs';
import { freePort } from '../lib/server.mjs';
import { installContrast } from '../lib/contrast.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'test', '.out', 'training-admin');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const req = createRequire(import.meta.url);
const encodeJpeg = req('../../vendor/jpeg-js/encoder.js');

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };
const cleanups = [];
const iso = (ms) => new Date(ms).toISOString();
const DAY = 864e5;
const silent = Object.fromEntries(['debug', 'info', 'warn', 'error', 'log'].map((k) => [k, () => {}]));
silent.child = () => silent;
const jpeg = (w, h, seed) => {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) { const x = i % w, y = Math.floor(i / w); data[i * 4] = (x * 3 + seed * 40) & 255; data[i * 4 + 1] = (y * 4 + seed * 25) & 255; data[i * 4 + 2] = 120; data[i * 4 + 3] = 255; }
  return Buffer.from(encodeJpeg({ data, width: w, height: h }, 85).data);
};

const KEY = crypto.randomBytes(32);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'al-tadmin-ui-'));
// one mock IdP; who signs in next is whoever `IDP_USER` says (it is read when the IdP issues the tokens)
const IDP_USER = { sub: 'nobody', name: 'Nobody', groups: [] };
const CLIENT_ID = 'activity-log', CLIENT_SECRET = crypto.randomBytes(18).toString('base64url');
const idp = await startMockIdp({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, audience: 'activity-log-api', user: IDP_USER });
cleanups.push(() => idp.close());
const PORT = await freePort();
const cfg = loadConfig({
  AL_DATA: data, AL_PORT: String(PORT), AL_HOSTS: 'localhost', LOG_LEVEL: 'error', AI_VISION: '0',
  OIDC_MODE: 'oidc', OIDC_ISSUER_URL: idp.issuer, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: CLIENT_SECRET, OIDC_REDIRECT_URI: `http://localhost:${PORT}/auth/callback`,
  OIDC_AUDIENCE: 'activity-log-api', OIDC_REQUIRED_GROUPS: 'al-users', AL_SESSION_SECRET: crypto.randomBytes(36).toString('base64'),
  SECURITY_GROUP_PREFIX: 'al-holding-', OIDC_ADMIN_GROUPS: 'al-admins', TRAINING_ADMIN_GROUPS: 'al-training-admins', TRAINING_PSEUDONYM_KEY: KEY.toString('base64'),
});
const app = await startServer(cfg, { log: silent, drainDelayMs: 0 });
cleanups.push(() => app.shutdown('test'));
const BASE = `http://localhost:${app.port}`;
for (let i = 0; i < 100 && (await fetch(`http://127.0.0.1:${PORT}/readyz`).then((r) => r.status, () => 0)) !== 200; i++) await new Promise((r) => setTimeout(r, 50));

// seed 30 trajectories of three operators (pictures, looks with a clicked point, inference)
const IMGS = [jpeg(160, 90, 1), jpeg(160, 90, 2), jpeg(160, 90, 3)];
const OUTCOMES = ['done', 'partial', 'abandoned'];
const SUBS = ['ana@corp.example', 'ben@corp.example', 'cy@corp.example'];
let obs = 0;
const now = Date.now();
for (let i = 0; i < 30; i++) {
  const session = `2026-12-01_09-${String(i).padStart(2, '0')}-00`, start = now - (40 - i) * DAY / 4;
  await app.training.begin({ session, startedAt: iso(start), sub: SUBS[i % 3], name: `Person ${i % 3}`, holdingGroups: [] });
  const ids = [];
  for (let k = 0; k < 3; k++) { const id = ++obs; ids.push(id); await app.training.frame({ session, id, time: iso(start + (k + 1) * 2000), buf: IMGS[k], ocr: [{ text: `cell ${k}`, bbox: [0, 0, 50, 10] }] }); }
  const ob = (k) => ({ obs: ids[k], time: iso(start + (k + 1) * 2000) });
  const ctx = { app: 'Excel', window: 'Q3.xlsx', url: null };
  await app.training.look(session, { time: iso(start + 2500), before: null, after: ob(0), look: validateLook({ app: 'Excel', window: 'Q3.xlsx', actions: [] }), context: ctx });
  await app.training.look(session, { time: iso(start + 4500), before: ob(0), after: ob(1), context: ctx,
    look: validateLook({ app: 'Excel', window: 'Q3.xlsx', actions: [{ type: 'click', target: 'Totals', role: 'button', point: [250, 750], thought: 'open the totals', confidence: 0.9 }], confidence: 0.8 }) });
  await app.training.look(session, { time: iso(start + 6500), before: ob(1), after: ob(2), context: ctx,
    look: validateLook({ app: 'Excel', window: 'Q3.xlsx', actions: [{ type: 'hotkey', keys: ['Ctrl', 'S'], target: 'Save' }], confidence: 0.7 }) });
  await app.training.finalize(session, { endedAt: iso(start + 8000), ai: { json: async () => (i === 26 ? { outcome: OUTCOMES[i % 3] } : { instruction: `Update the Q3 totals (${i})`, outcome: OUTCOMES[i % 3],
    episodes: [{ start_step: 0, end_step: 0, instruction: `Open the totals sheet (${i})` }, { start_step: 1, end_step: 1, instruction: 'Save the workbook' }] }) } });
}
await app.training.settled();
const OP = SUBS.map((s) => pseudonym(KEY, s));

const browser = await chromium.launch({ executablePath: headlessShell(), headless: true });
cleanups.push(() => browser.close());
const pageErrors = [];
async function openAs(user, groups) {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, serviceWorkers: 'block', acceptDownloads: true });
  await ctx.addInitScript(() => {
    window.__live = [];
    const ES = window.EventSource;
    window.EventSource = class extends ES { constructor(...a) { super(...a); this.addEventListener('training.changed', (e) => window.__live.push(e.data)); } };
  });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => pageErrors.push(`${user}: ${e.message}`));
  Object.assign(IDP_USER, { sub: user, name: `${user[0].toUpperCase()}${user.slice(1)}`, groups: groups.split(',') });
  await p.goto(`${BASE}/auth/login?return=%2F`, { waitUntil: 'networkidle' });          // → the IdP → /auth/callback → the app
  await p.waitForFunction(() => typeof S !== 'undefined' && S.status && !S.status.viewerDown && S.account?.name, null, { timeout: 10000 });
  return { ctx, p };
}
const rows = (p) => p.locator('#trRows tr[data-tid]');

try {
  // ---- no DOM for anyone else
  for (const [who, groups] of [['olivia', 'al-users,al-holding-alpha'], ['sam-admin', 'al-users,al-admins']]) {
    const { ctx, p } = await openAs(who, groups);
    await p.waitForTimeout(800);
    const dom = await p.evaluate(() => ({ nav: !!document.querySelector('[data-view="training"]'), view: !!document.querySelector('#trainingView'), scrim: !!document.querySelector('#trScrim'),
      text: /Training data/.test(document.body.innerText), status: fetch('/api/admin/training/summary').then((r) => r.status) }));
    const st = await p.evaluate(() => fetch('/api/admin/training/summary').then((r) => r.status));
    ok(!dom.nav && !dom.view && !dom.scrim && !dom.text && st === 404, `${who}: no Training data nav, view or dialog in the DOM; the API answers 404`);
    await p.goto(`${BASE}/?view=training`, { waitUntil: 'networkidle' });
    await p.waitForFunction(() => typeof S !== 'undefined' && S.status && S.account?.name, null, { timeout: 10000 });
    await p.waitForTimeout(500);
    ok(await p.evaluate(() => S.view === 'timeline' && !document.querySelector('#trainingView')), `${who}: ?view=training falls back to the timeline`);
    await ctx.close();
  }

  // ---- a training admin
  const { ctx: cA, p: A } = await openAs('tara', 'al-users,al-training-admins');
  const { ctx: cB, p: B } = await openAs('tom', 'al-users,al-training-admins');
  await A.waitForSelector('#viewSeg [data-view="training"]', { timeout: 10000 });
  ok(await A.evaluate(() => S.account?.trainingAdmin === true && !document.querySelector('#trIdentity')), 'admin: status.account.trainingAdmin builds the nav button');
  await A.click('#viewSeg [data-view="training"]');
  await A.waitForSelector('#trainingView:not([hidden]) #trRows tr[data-tid]', { timeout: 10000 });
  const tiles = await A.evaluate(() => ['#trKTraj', '#trKSteps', '#trKFrames', '#trKSize', '#trKWeek'].map((q) => document.querySelector(q).textContent));
  ok(tiles[0] === '30' && tiles[1] === '60' && tiles[2] === '90' && /KB|MB/.test(tiles[3]) && Number(tiles[4]) > 0, `admin: summary tiles (${tiles.join(' | ')})`);
  ok(await rows(A).count() === 25 && /^1–25 of 30$/.test(await A.locator('#trRange').textContent()), 'admin: the first page of 25 rows');
  const firstRow = await A.locator('#trRows tr[data-tid]').first().allInnerTexts();
  ok(/UTC/.test(firstRow[0]) && /op-[0-9a-f]{16}/.test(firstRow[0]) && /Update the Q3 totals \(29\)/.test(firstRow[0]) && !/ana@|ben@|cy@|Person/.test(await A.locator('#trainingView').innerText()),
    'admin: rows show started (UTC), duration, operator pseudonym, steps, outcome and instruction; never a sub or a name');
  await A.click('#trNext');
  await A.waitForFunction(() => document.querySelectorAll('#trRows tr[data-tid]').length === 5);
  ok(/^26–30 of 30$/.test(await A.locator('#trRange').textContent()) && await A.locator('#trNext').isDisabled(), 'admin: Older pages to the last 5');
  await A.click('#trPrev');
  await A.waitForFunction(() => document.querySelectorAll('#trRows tr[data-tid]').length === 25);
  ok(await A.locator('#trPrev').isDisabled(), 'admin: Newer pages back');
  // filters
  await A.selectOption('#trOutcome', 'partial');
  await A.selectOption('#trOperator', OP[1]);
  await A.click('#trFilters button[type=submit]');
  await A.waitForFunction(() => document.querySelector('#trKTraj').textContent !== '30');
  const fOps = await A.locator('#trRows .tr-op').allTextContents();
  const fOut = await A.locator('#trRows .tr-outcome').allTextContents();
  ok(fOps.length > 0 && fOps.every((o) => o === OP[1]) && fOut.every((o) => o === 'Partial') && await A.locator('#trKTraj').textContent() === String(fOps.length), `admin: operator + outcome filters (${fOps.length} rows; tiles follow)`);
  await A.fill('#trSince', '2030-01-01');
  await A.click('#trFilters button[type=submit]');
  await A.waitForSelector('#trRows .tr-empty');
  ok(/No trajectories match/.test(await A.locator('#trRows').innerText()), 'admin: a date range with nothing in it says so');
  await A.click('#trReset');
  await A.waitForFunction(() => document.querySelector('#trKTraj').textContent === '30');

  // ---- preview: steps, screenshots, the action point marked; Escape returns focus
  const prevBtn = A.locator('#trRows tr[data-tid]').first().getByRole('button', { name: /^Preview/ });
  await prevBtn.click();
  await A.waitForSelector('#trScrim:not([hidden]) .tr-step');
  await A.waitForFunction(() => [...document.querySelectorAll('.tr-img img')].every((i) => i.complete && i.naturalWidth > 0));
  const pv = await A.evaluate(() => {
    const m = document.querySelector('.tr-marker');
    const img = m?.parentElement.querySelector('img').getBoundingClientRect(), mb = m?.getBoundingClientRect();
    return { steps: document.querySelectorAll('.tr-step').length, imgs: document.querySelectorAll('.tr-img img').length, marker: !!m, style: m?.getAttribute('style'),
      relX: m ? (mb.x + mb.width / 2 - img.x) / img.width : null, relY: m ? (mb.y + mb.height / 2 - img.y) / img.height : null,
      dialog: document.activeElement?.closest('#trScrim') !== null, label: document.querySelector('#trScrim [role=dialog]')?.getAttribute('aria-labelledby'),
      thought: document.querySelector('.tr-thought')?.textContent };
  });
  ok(pv.steps === 2 && pv.imgs === 4 && pv.marker && Math.abs(pv.relX - 0.25) < 0.03 && Math.abs(pv.relY - 0.75) < 0.03 && /open the totals/.test(pv.thought),
    `preview: steps with before/after screenshots and the action point drawn where the model put it (${pv.relX?.toFixed(3)}, ${pv.relY?.toFixed(3)})`);
  ok(pv.dialog && pv.label === 'trDlgTitle', 'preview: a labelled modal dialog with the focus inside');
  await A.screenshot({ path: path.join(OUT, 'preview.png') });
  await A.keyboard.press('Escape');
  ok(await A.locator('#trScrim').isHidden() && await A.evaluate(() => document.activeElement?.getAttribute('aria-label')?.startsWith('Preview')), 'preview: Escape closes it and focus returns to its Preview button');

  // ---- [slice 5 E] races: a slow preview answer never opens over a later one; "Show more steps" loads once at a time
  {
    const tids = await A.evaluate(() => [...document.querySelectorAll('#trRows tr[data-tid]')].slice(0, 2).map((r) => r.dataset.tid));
    // route.fetch() replays the request outside the browser: the Sec-Fetch-Site the browser sent goes with it explicitly
    const refetch = (route) => route.fetch({ headers: { ...route.request().headers(), 'sec-fetch-site': 'same-origin' } });
    const isDetail = (u, tid) => new URL(u).pathname === `/api/admin/training/trajectories/${encodeURIComponent(tid)}`;
    let releaseFirst, heldFirst = false;
    const gateFirst = new Promise((r) => { releaseFirst = r; });
    const slowFirst = async (route) => { if (!isDetail(route.request().url(), tids[0])) return route.continue(); heldFirst = true; const resp = await refetch(route); await gateFirst; await route.fulfill({ response: resp }).catch(() => {}); };
    await A.route('**/api/admin/training/trajectories/**', slowFirst);
    await A.locator(`#trRows tr[data-tid="${tids[0]}"]`).getByRole('button', { name: /^Preview/ }).click();
    await A.waitForFunction(() => true);
    for (let i = 0; i < 50 && !heldFirst; i++) await A.waitForTimeout(50);
    await A.locator(`#trRows tr[data-tid="${tids[1]}"]`).getByRole('button', { name: /^Preview/ }).click();
    await A.waitForSelector('#trScrim:not([hidden]) .tr-step');
    releaseFirst();
    await A.waitForTimeout(600);
    await A.unroute('**/api/admin/training/trajectories/**', slowFirst);
    const firstOk = (await A.evaluate((t) => fetch(`/api/admin/training/trajectories/${encodeURIComponent(t)}?limit=50`).then((r) => r.status), tids[0])) === 200;
    const opened = await A.evaluate(() => ({ open: TR.open, sub: document.querySelector('#trScrim .tr-preview, #trScrim [role=dialog]')?.textContent ?? '', dialogs: document.querySelectorAll('#trScrim [role=dialog]').length }));
    ok(firstOk && heldFirst && opened.open === tids[1] && opened.sub.includes(tids[1]) && !opened.sub.includes(tids[0]) && opened.dialogs === 1,
      `preview: a slow answer for the first Preview doesn't replace the one opened after it (${JSON.stringify({ heldFirst, open: opened.open === tids[1], dialogs: opened.dialogs })})`);
    await A.keyboard.press('Escape');

    // "Show more steps": the first page says there is more; the next page is slow; clicking again while it loads adds nothing twice
    let moreReqs = 0, releaseMore, firstSteps = [];
    const gateMore = new Promise((r) => { releaseMore = r; });
    const paged = async (route) => {
      const u = new URL(route.request().url());
      if (!isDetail(u.href, tids[1])) return route.continue();
      const resp = await refetch(route), j = await resp.json();
      if (!u.searchParams.has('offset')) { firstSteps = j.steps; return route.fulfill({ response: resp, json: { ...j, next_offset: j.steps.length } }); }
      moreReqs++;
      await gateMore;
      return route.fulfill({ response: resp, json: { ...j, steps: firstSteps.map((s) => ({ ...s, index: (s.index ?? 0) + 100 })), next_offset: null } });   // (the fixture has 2 steps: page 2 repeats them)
    };
    await A.route('**/api/admin/training/trajectories/**', paged);
    await A.locator(`#trRows tr[data-tid="${tids[1]}"]`).getByRole('button', { name: /^Preview/ }).click();
    const more = A.locator('#trScrim button', { hasText: 'Show more steps' });
    await more.waitFor({ state: 'visible' });
    const before = await A.locator('#trScrim .tr-step').count();
    await more.click();
    await A.waitForTimeout(150);
    const busy = await more.evaluate((b) => b.disabled || b.getAttribute('aria-disabled') === 'true');
    await more.click({ force: true }).catch(() => {});
    await more.press('Enter').catch(() => {});
    await A.waitForTimeout(150);
    releaseMore();
    await A.waitForFunction(() => ![...document.querySelectorAll('#trScrim button')].some((b) => b.textContent === 'Show more steps' && !b.hidden), null, { timeout: 5000 }).catch(() => {});
    await A.waitForTimeout(300);
    const after = await A.locator('#trScrim .tr-step').count();
    ok(busy && moreReqs === 1 && after === before * 2, `preview: "Show more steps" is disabled while it loads and adds the next steps once (${JSON.stringify({ busy, moreReqs, before, after })})`);
    await A.unroute('**/api/admin/training/trajectories/**', paged);
    await A.keyboard.press('Escape');
    await A.waitForTimeout(200);
  }

  // ---- [slice 9] a preview that is late never opens over what was opened, or gone to, meanwhile
  {
    const tid = await A.evaluate(() => document.querySelector('#trRows tr[data-tid]').dataset.tid);
    const isDetail = (u) => u.pathname === `/api/admin/training/trajectories/${tid}`;
    const late = async (then) => {
      let release, held = false;
      const gate = new Promise((r) => { release = r; });
      const hold = async (route) => { held = true; await gate; await route.continue().catch(() => {}); };
      await A.route(isDetail, hold);
      await A.locator(`#trRows tr[data-tid="${tid}"]`).getByRole('button', { name: /^Preview/ }).click();
      for (let i = 0; i < 50 && !held; i++) await A.waitForTimeout(50);
      await then();
      const answered = A.waitForResponse((r) => isDetail(new URL(r.url())));
      release(); await answered; await A.waitForTimeout(400);
      await A.unroute(isDetail, hold);
      return A.evaluate(() => ({ held: true, open: TR.open, title: $('#trScrim').hidden ? null : $('#trDlgTitle').textContent, view: S.view }));
    };
    const x = await late(() => A.click('#trExport'));
    ok(x.open === null && x.title === 'Export training data', `preview: late, with Export open: Export stays (${JSON.stringify(x)})`);
    await A.keyboard.press('Escape');
    const y = await late(() => A.click('#trPrivacy'));
    ok(y.open === null && y.title === 'Privacy purge', `preview: late, with Privacy purge open: it stays (${JSON.stringify(y)})`);
    await A.keyboard.press('Escape');
    const u = await late(() => A.locator(`#trRows tr[data-tid="${tid}"]`).getByRole('button', { name: /^Purge/ }).click());
    ok(u.open === null && u.title === 'Purge this trajectory?', `preview: late, with a purge being confirmed: the confirmation stays (${JSON.stringify(u)})`);
    await A.keyboard.press('Escape');
    const c = await late(async () => { await A.click('#trExport'); await A.keyboard.press('Escape'); });
    ok(c.title === null, `preview: late, after another dialog was opened and closed: nothing opens (${JSON.stringify(c)})`);
    const v = await late(() => A.click('#viewSeg [data-view="sessions"]'));
    ok(v.title === null && v.view === 'sessions', `preview: late, after leaving Training data: nothing opens over the other view (${JSON.stringify(v)})`);
    await A.click('#viewSeg [data-view="training"]');
    await A.waitForSelector('#trRows tr[data-tid]');
  }

  // ---- [slice 9] reloading on Training data comes back to it, however slow the first status is (or if it fails)
  for (const [what, first] of [['slower than the poll', async (r) => { await new Promise((z) => setTimeout(z, 5000)); await r.continue().catch(() => {}); }], ['failing', (r) => r.abort('connectionreset')]]) {
    const t = await cA.newPage();
    t.on('pageerror', (e) => pageErrors.push(`reload: ${e.message}`));
    let n = 0;
    await t.route('**/api/status', (r) => (n++ ? r.continue() : first(r)));
    await t.goto(`${BASE}/?view=training`);
    const back = await t.waitForFunction(() => S.view === 'training' && !$('#trainingView').hidden && !!document.querySelector('#trRows tr[data-tid]'), null, { timeout: 14000 }).then(() => true, () => false);
    ok(back, `reload on Training data, the first status ${what}: it opens Training data (${JSON.stringify(await t.evaluate(() => ({ view: S.view, on: TR.on })))})`);
    await t.close();
  }

  // ---- [slice 9] every button keeps its plate (fill, sheen, outline) under the pointer, in dark and light
  {
    await A.evaluate(() => document.body.append(h('div', { id: 'plates', style: 'position:fixed;left:300px;top:200px;z-index:999;display:flex;gap:12px' },
      ['btn btn-primary', 'btn btn-sm btn-primary', 'btn btn-danger', 'btn btn-start', 'btn'].map((c) => h('button', { class: c, type: 'button' }, c)))));
    await A.evaluate(() => { $('#askBtn').classList.remove('cap-off'); });          // (hidden here: this server has no AI)
    const lost = [];
    for (const m of ['dark', 'light']) {
      await A.evaluate((v) => { document.documentElement.dataset.theme = v; }, m);
      for (const q of ['#plates button:nth-child(1)', '#plates button:nth-child(2)', '#plates button:nth-child(3)', '#plates button:nth-child(4)', '#plates button:nth-child(5)', '#askBtn', '#startBtn']) {
        const fill = () => A.evaluate(async (x) => { const e = document.querySelector(x); await new Promise((r) => setTimeout(r, 50)); await Promise.all(e.getAnimations().map((n) => n.finished.catch(() => {}))); const c = getComputedStyle(e); return [c.backgroundColor, c.backgroundImage.split('gradient(').length]; }, q);
        await A.mouse.move(5, 300); const off = await fill();
        await A.hover(q); const on = await fill();
        if (String(on) !== String(off)) lost.push([m, q, off, on]);
      }
    }
    await A.evaluate(() => { $('#plates').remove(); $('#askBtn').classList.add('cap-off'); document.documentElement.dataset.theme = 'dark'; }); await A.mouse.move(5, 300);
    ok(!lost.length, `buttons: primary, danger, Ask AI, Record and plain ones keep their fill and lines under the pointer in dark and light ${JSON.stringify(lost)}`);
  }

  // ---- contrast: the view and the preview in all 10 themes
  const THEMES = [['', 'dark'], ['', 'light'], ['black', 'dark'], ['black', 'light'], ['burgundy', 'dark'], ['burgundy', 'light'], ['ink', 'dark'], ['ink', 'light'], ['neon', 'dark'], ['neon', 'light']];
  await A.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important }' });   // settled colours
  const contrast = async (sel) => { await installContrast(A); return A.evaluate(([themes, sel]) => {
    const { rgb, bgOf, ratio } = WCAG;
    const out = {};
    for (const [pal, mode] of themes) {
      document.documentElement.dataset.theme = mode;
      if (pal) document.documentElement.dataset.palette = pal; else delete document.documentElement.dataset.palette;
      const els = [...document.querySelectorAll(sel)].filter((el) => el.getClientRects().length && [...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim()));
      const rs = els.map((el) => [ratio(rgb(getComputedStyle(el).color), bgOf(el)), el]);
      const w = rs.sort((a, b) => a[0] - b[0])[0];
      out[`${pal || 'teal'}-${mode}`] = Number(w[0].toFixed(2));
      if (w[0] < 4.5) out[`${pal || 'teal'}-${mode}-worst`] = `${w[1].tagName}.${w[1].className} "${w[1].textContent.trim().slice(0, 30)}"`;
    }
    return { out, n: document.querySelectorAll(sel).length };
  }, [THEMES, sel]); };
  const cv = await contrast('#trainingView th, #trainingView td, #trainingView td *, #trainingView .actions-note, #trainingView .label, #trainingView dt, #trainingView dd, #trainingView label, #trainingView .tr-range, #trainingView .btn');
  const worstV = Math.min(...Object.values(cv.out).filter((v) => typeof v === 'number'));
  ok(worstV >= 4.5, `WCAG AA ≥ 4.5:1 on the Training data view in all 10 Patina themes (worst ${worstV}: ${JSON.stringify(cv.out)})`);
  await prevBtn.click();
  await A.waitForSelector('#trScrim:not([hidden]) .tr-step');
  const cp = await contrast('#trScrim h2, #trScrim p, #trScrim dt, #trScrim dd, #trScrim .tr-step-head span, #trScrim figcaption, #trScrim .btn');
  const worstP = Math.min(...Object.values(cp.out).filter((v) => typeof v === 'number'));
  ok(worstP >= 4.5, `WCAG AA ≥ 4.5:1 in the preview dialog in all 10 Patina themes (worst ${worstP}: ${JSON.stringify(cp.out)})`);
  await A.evaluate(() => { delete document.documentElement.dataset.palette; document.documentElement.dataset.theme = 'dark'; });
  await A.keyboard.press('Escape');

  // ---- [labels] a training admin checks the AI-suggested task labels
  {
    const SHOTS = process.env.SHOTS || OUT;
    fs.mkdirSync(SHOTS, { recursive: true });
    const shot = (name) => A.screenshot({ path: path.join(SHOTS, `${name}.png`) });
    const theme = (m) => A.evaluate((v) => { document.documentElement.dataset.theme = v; }, m);
    const focused = () => A.evaluate(() => document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName);
    const text = (q) => A.locator(q).innerText();
    const openTid = () => A.evaluate(() => TR.open);
    const puts = [];
    A.on('request', (r) => { if (r.method() === 'PUT') puts.push(JSON.parse(r.postData())); });
    const tids = await A.evaluate(() => [...document.querySelectorAll('#trRows tr[data-tid]')].map((r) => r.dataset.tid));     // i = 29, 28, 27, 26 (no suggestion), 25, ...
    const row = (t) => A.locator(`#trRows tr[data-tid="${t}"]`);
    const label = (t) => row(t).locator('td[data-label="Labels"]');
    const stored = async (t) => (await A.evaluate((x) => fetch(`/api/admin/training/trajectories/${x}`).then((r) => r.json()), t));
    const show = async (t) => { await row(t).getByRole('button', { name: /^Preview/ }).click(); await A.waitForFunction((x) => TR.open === x, t); };
    const checkedRow = (t) => A.waitForFunction((x) => document.querySelector(`#trRows tr[data-tid="${x}"] td[data-label="Labels"]`)?.innerText.trim() === 'Checked', t);

    ok(await A.locator('#trRows td[data-label="Labels"]').count() === 25 && (await label(tids[0]).innerText()).trim() === 'Not checked' && await text('#trKChecked') === '0', '[labels] list: each row says in words whether its labels were checked; a tile counts them');

    // the suggestion, marked as such, with step ranges; the focus is on the heading, so a held Enter confirms nothing
    await row(tids[0]).getByRole('button', { name: /^Preview/ }).focus();
    await A.keyboard.down('Enter'); for (let i = 0; i < 6; i++) { await A.waitForTimeout(80); await A.keyboard.down('Enter'); } await A.keyboard.up('Enter');
    await A.waitForSelector('#trLabels');
    const sec = await text('#trLabels');
    ok(/AI-suggested, not checked/.test(sec) && /Whole task\s+Update the Q3 totals \(29\)/.test(sec) && /Step 1\s+Open the totals sheet \(29\)/.test(sec) && /Step 2\s+Save the workbook/.test(sec), `[labels] preview: the suggested task and its parts with their steps, marked AI-suggested (${sec.replace(/\s+/g, ' ').slice(0, 160)})`);
    ok(await focused() === 'trLabTitle' && puts.length === 0, `[labels] keyboard: focus starts on the heading; Enter held down on Preview confirms nothing (${puts.length} saves)`);
    const ringOf = () => A.evaluate(() => { const e = document.activeElement, c = getComputedStyle(e), a = getComputedStyle(e, '::after');
      return e.matches(':focus-visible') && ((c.outlineStyle !== 'none' && parseFloat(c.outlineWidth) > 0) || (a.content !== 'none' && parseFloat(a.height) >= 2) || /linear-gradient/.test(c.backgroundImage)); });
    await A.keyboard.press('Tab');
    ok(await focused() === 'trLabGood' && await ringOf(), `[labels] keyboard: Tab goes to "Looks good", with a focus ring (${await focused()})`);
    await A.hover('#trLabGood');
    ok(await A.evaluate(async () => { const e = document.querySelector('#trLabGood'); await Promise.all(e.getAnimations().map((a) => a.finished));
      return !CSS.supports('corner-shape', 'bevel') || !/, 0\)$|transparent/.test(getComputedStyle(e).backgroundColor); }), '[labels] the main button keeps its fill under the pointer (its text stays readable)');
    await shot('hover-dark'); await A.mouse.move(5, 300);
    await shot('suggested-dark'); await theme('light'); await shot('suggested-light'); await theme('dark');

    // "Looks good" from the keyboard: checked, focus on "Next unchecked", one key goes on
    await A.keyboard.press('Enter');
    await A.waitForSelector('#trLabels .is-checked');
    ok(puts.length === 1 && puts[0].instruction === 'Update the Q3 totals (29)' && puts[0].episodes.length === 2 && /Checked, unchanged/.test(await text('#trLabels')) && await focused() === 'trNextUnchecked' && await A.locator('#trLabGood').count() === 0,
      '[labels] "Looks good" sends the same texts back; it then says "Checked, unchanged" and the focus is on "Next unchecked"');
    await checkedRow(tids[0]);
    ok(await text('#trKChecked') === '1', '[labels] list and tile follow');
    await shot('checked-dark');
    await A.keyboard.press('Enter');
    await A.waitForFunction((t) => TR.open === t, tids[1]);
    ok(await focused() === 'trLabTitle' && /\(28\)/.test(await text('#trLabels')), '[labels] one key opens the next unchecked recording down the list');

    // edit: Cancel, Escape with and without changes, empty text, save
    await A.click('#trLabEdit');
    ok(await focused() === 'trLabTask' && await A.locator('#trLabels textarea').count() === 3 && await A.locator('#trNextUnchecked').isHidden() && await A.locator('#trLabels label').allInnerTexts().then((x) => x.join('|')) === 'Whole task|Step 1|Step 2', '[labels] Edit: labelled fields for the task and its parts, focus in the first');
    await A.keyboard.press('Escape');
    ok(await A.locator('#trLabels textarea').count() === 0 && await openTid() === tids[1] && await focused() === 'trLabEdit', '[labels] Escape without changes leaves the edit, not the preview; focus back on Edit');
    await A.click('#trLabEdit');
    await A.fill('#trLabTask', 'Correct the Q3 totals');
    for (const close of [() => A.keyboard.press('Escape'), () => A.click('#trScrim .picker-head .icon-btn'), () => A.mouse.click(5, 5)]) await close();
    ok(await openTid() === tids[1] && await A.inputValue('#trLabTask') === 'Correct the Q3 totals' && /aren’t saved/.test(await text('#trLabErr')), '[labels] Escape, Close or a click outside keep changed text on screen and say it isn\'t saved');
    await shot('editing-dark'); await theme('light'); await shot('editing-light'); await theme('dark');
    const ce = await contrast('#trLabels h3, #trLabels span, #trLabels label, #trLabels textarea, #trLabels p, #trLabels .btn');
    const worstE = Math.min(...Object.values(ce.out).filter((v) => typeof v === 'number'));
    ok(worstE >= 4.5, `[labels] WCAG AA ≥ 4.5:1 while editing, in all 10 themes (worst ${worstE}: ${JSON.stringify(ce.out)})`);
    await A.evaluate(() => { delete document.documentElement.dataset.palette; document.documentElement.dataset.theme = 'dark'; });
    await A.click('#trLabCancel');
    ok(/Update the Q3 totals \(28\)/.test(await text('#trLabels')) && puts.length === 1, '[labels] Cancel discards the text and sends nothing');
    await A.click('#trLabEdit');
    await A.fill('#trLabPart1', '   ');
    await A.click('#trLabSave');
    ok(puts.length === 1 && await focused() === 'trLabPart1' && await A.getAttribute('#trLabPart1', 'aria-invalid') === 'true' && /needs a text/.test(await text('#trLabErr')), '[labels] an empty label is refused here, with the field focused and marked');
    await A.fill('#trLabPart1', 'Save the corrected workbook');
    await A.fill('#trLabTask', 'Correct the Q3 totals');

    // a failed save keeps what was typed; then a slow one, clicked twice, saves once
    const isLabels = (u) => u.pathname.endsWith('/labels');
    await A.route(isLabels, (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"internal server error"}' }));
    await A.click('#trLabSave');
    await A.waitForSelector('#trLabErr .tr-error');
    ok(/Couldn’t save the labels/.test(await text('#trLabErr')) && await A.inputValue('#trLabTask') === 'Correct the Q3 totals' && await A.inputValue('#trLabPart1') === 'Save the corrected workbook', '[labels] a failed save says so and keeps the typed text');
    await A.unroute(isLabels);
    await A.route(isLabels, (r) => r.abort());
    await A.click('#trLabSave');
    await A.waitForFunction(() => /Couldn’t save/.test(document.querySelector('#trLabErr')?.textContent ?? ''));
    await A.unroute(isLabels);
    ok(await A.inputValue('#trLabTask') === 'Correct the Q3 totals', '[labels] ... also when the network fails');
    let release; const gate = new Promise((r) => { release = r; });
    await A.route(isLabels, async (r) => { await gate; await r.continue(); });
    const n0 = puts.length;
    await A.locator('#trLabSave').dblclick();
    await A.locator('#trLabSave').press('Enter');
    const busy = await A.evaluate(() => document.querySelector('#trLabSave').getAttribute('aria-disabled') === 'true' && document.querySelector('#trLabels').getAttribute('aria-busy') === 'true');
    release();
    await A.waitForSelector('#trLabels .is-checked');
    await A.unroute(isLabels);
    const s1 = await stored(tids[1]);
    ok(busy && puts.length === n0 + 1 && s1.trajectory.instruction === 'Correct the Q3 totals' && s1.trajectory.episodes[1].instruction === 'Save the corrected workbook' && s1.trajectory.labels_original.instruction === 'Update the Q3 totals (28)', '[labels] a double click and Enter while saving send one request');
    await A.locator('.tr-lab-was summary').click();
    const was = await text('.tr-lab-was');
    ok(/Checked, edited/.test(await text('#trLabels')) && /Update the Q3 totals \(28\)/.test(was) && /Step 2\s+Save the workbook/.test(was) && !/Open the totals/.test(was), '[labels] it says "Checked, edited"; the AI\'s original text of what changed is one click away');
    await shot('checked-edited-dark'); await theme('light'); await shot('checked-edited-light'); await theme('dark');
    const cc = await contrast('#trLabels h3, #trLabels span, #trLabels time, #trLabels dt, #trLabels dd, #trLabels summary, #trLabels .btn, #trScrim .picker-foot .btn');
    const worstC = Math.min(...Object.values(cc.out).filter((v) => typeof v === 'number'));
    ok(worstC >= 4.5, `[labels] WCAG AA ≥ 4.5:1 once checked, in all 10 themes (worst ${worstC}: ${JSON.stringify(cc.out)})`);
    await A.evaluate(() => { delete document.documentElement.dataset.palette; document.documentElement.dataset.theme = 'dark'; });

    // a conflict: another admin saves while this one is typing
    await A.click('#trNextUnchecked');
    await A.waitForFunction((t) => TR.open === t, tids[2]);
    await A.click('#trLabEdit');
    await A.fill('#trLabTask', 'My version');
    const saveAs = (p, t, instruction) => p.evaluate(async ([x, ins]) => { const v = await fetch(`/api/admin/training/trajectories/${x}`).then((r) => r.json());
      return fetch(`/api/admin/training/trajectories/${x}/labels`, { method: 'PUT', headers: { 'X-SP-Viewer': '1' }, body: JSON.stringify({ version: v.version, instruction: ins, episodes: v.trajectory.episodes }) }).then((r) => r.status); }, [t, instruction]);
    ok(await saveAs(B, tids[2], 'Their version') === 200, '[labels] conflict: the other admin saves first');
    await A.waitForSelector('#trLabReload', { timeout: 5000 });
    ok(await A.inputValue('#trLabTask') === 'My version' && /Someone else just checked these labels/.test(await text('#trLabErr')), '[labels] conflict: this tab is told at once (live), the typed text stays');
    await A.click('#trLabSave');
    await A.waitForFunction(() => document.activeElement?.id === 'trLabReload');
    ok(await A.inputValue('#trLabTask') === 'My version' && /nothing was saved/.test(await text('#trLabErr')) && (await stored(tids[2])).trajectory.instruction === 'Their version', '[labels] conflict: saving anyway is refused (409), nothing overwritten; the focus is on Reload');
    await shot('conflict-dark');
    await A.keyboard.press('Enter');
    await A.waitForFunction(() => /Their version/.test(document.querySelector('#trLabels')?.innerText ?? ''));
    ok(await openTid() === tids[2] && /Checked, edited/.test(await text('#trLabels')) && await focused() === 'trLabTitle', '[labels] conflict: Reload shows the current labels');

    // no suggestion
    await A.click('#trNextUnchecked');
    await A.waitForFunction((t) => TR.open === t, tids[3]);
    ok(/suggested no task/.test(await text('#trLabels')) && await A.locator('#trLabGood').count() === 0, '[labels] no suggestion: it says why; there is nothing to confirm');
    await shot('no-suggestion-dark');
    await A.click('#trLabEdit');
    ok(await A.locator('#trLabels textarea').count() === 1 && await focused() === 'trLabTask', '[labels] no suggestion: the task can be written');
    await A.click('#trLabCancel');
    // "next" skips it too, without checking it
    await A.click('#trNextUnchecked');
    await A.waitForFunction((t) => TR.open === t, tids[4]);
    ok(!(await stored(tids[3])).trajectory.labels_checked, '[labels] "Next unchecked" also skips one without checking it');

    // closing: focus goes to the row of the one that was showing
    await A.keyboard.press('Escape');
    ok(await A.evaluate((t) => document.activeElement?.closest('tr')?.dataset.tid === t, tids[4]), '[labels] Escape closes it; the focus is on the row of the recording that was showing');

    // purged while it is open: with text typed; and noticed only by the save (no live notice)
    await show(tids[4]);
    await A.click('#trLabEdit'); await A.fill('#trLabTask', 'About to go');
    const purgeAs = (p, t) => p.evaluate((x) => fetch(`/api/admin/training/trajectories/${x}`, { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } }).then((r) => r.status), t);
    await purgeAs(B, tids[4]);
    await A.waitForFunction(() => document.querySelector('#trScrim').hidden, null, { timeout: 5000 });
    ok(/was purged/.test(await A.locator('#toast').textContent()), '[labels] purged while open: the preview closes and says so');
    await A.waitForFunction((t) => !document.querySelector(`#trRows tr[data-tid="${t}"]`), tids[4]);
    await show(tids[5]);
    await A.evaluate(() => { window.__tc = trainingChanged; trainingChanged = () => {}; });
    await purgeAs(B, tids[5]);
    await A.click('#trLabGood');
    await A.waitForFunction(() => document.querySelector('#trScrim').hidden);
    ok(/purged: its labels weren’t saved/.test(await A.locator('#toast').textContent()), '[labels] purged, noticed at the save (404): it closes and says the labels weren\'t saved');
    await A.evaluate(() => { trainingChanged = window.__tc; });

    // closed while the save is on its way: it is saved, the next preview is left alone
    await show(tids[6]);
    let rel2; const gate2 = new Promise((r) => { rel2 = r; });
    await A.route(isLabels, async (r) => { await gate2; await r.continue(); });
    await A.click('#trLabGood');
    await A.keyboard.press('Escape');
    await show(tids[7]);
    rel2(); await checkedRow(tids[6]);
    await A.unroute(isLabels);
    ok(await openTid() === tids[7] && /not checked/.test(await text('#trLabels')) && await A.evaluate(() => TR.lab.version) === (await stored(tids[7])).version, '[labels] a slow answer for a closed preview doesn\'t touch the one open now');
    await A.keyboard.press('Escape');

    // the filter; nothing left to check
    await A.selectOption('#trChecked', 'yes');
    await A.click('#trFilters button[type=submit]');
    await A.waitForFunction(() => document.querySelectorAll('#trRows tr[data-tid]').length === 4);
    ok((await A.locator('#trRows td[data-label="Labels"]').allInnerTexts()).every((x) => x.trim() === 'Checked') && await text('#trKTraj') === '4', '[labels] filter: Checked');
    await shot('list-checked-dark');
    await A.click('#trExport');
    ok(/labels checked/.test(await text('#trDlgSub')), '[labels] export names the filter');
    await A.keyboard.press('Escape');
    await A.selectOption('#trChecked', 'no'); await A.selectOption('#trOutcome', 'abandoned'); await A.selectOption('#trOperator', OP[2]);
    const day = (await stored(tids[3])).trajectory.started_at.slice(0, 10);
    await A.fill('#trSince', day); await A.fill('#trUntil', day);
    await A.click('#trFilters button[type=submit]');
    await A.waitForFunction((t) => document.querySelectorAll('#trRows tr[data-tid]').length === 1 && document.querySelector('#trRows tr').dataset.tid === t, tids[3]);
    await show(tids[3]);
    await A.click('#trLabEdit'); await A.fill('#trLabTask', 'Update the Q3 totals by hand'); await A.click('#trLabSave');
    await A.waitForSelector('#trLabels .is-checked');
    await A.waitForFunction(() => !document.querySelector('#trRows tr[data-tid]'));
    await A.click('#trNextUnchecked');
    await A.waitForFunction(() => /No other unchecked/.test(document.querySelector('#trNextMsg').textContent));
    ok(await openTid() === tids[3] && await A.locator('#trNextMsg').getAttribute('role') === 'status', '[labels] nothing left with these filters: it says so and stays');
    await A.keyboard.press('Escape');
    ok(await focused() === 'trTitle', '[labels] closing when the row left the list: focus on the view\'s heading');
    await A.click('#trReset');
    await A.waitForFunction(() => document.querySelector('#trKTraj').textContent === '28');

    // 390 px: the list, the labels and the edit fit; touch targets reachable
    await A.setViewportSize({ width: 390, height: 844 });
    await shot('list-390');
    await show(tids[7]);
    const fits = () => A.evaluate(() => { const d = document.querySelector('#trScrim .picker').getBoundingClientRect();
      return [...document.querySelectorAll('#trLabels *, #trScrim .picker-foot *')].filter((e) => e.getClientRects().length).map((e) => [e, e.getBoundingClientRect()]).filter(([, b]) => b.width && (b.right > d.right + 0.5 || b.left < d.left - 0.5)).map(([e]) => e.id || e.className || e.tagName); });
    const o1 = await fits(); await shot('suggested-390');
    await A.click('#trLabEdit'); const o2 = await fits(); await shot('editing-390');
    await A.fill('#trLabPart0', 'Open the right sheet'); await A.click('#trLabSave');
    await A.waitForSelector('#trLabels .is-checked'); await A.locator('.tr-lab-was summary').click();
    const o3 = await fits(); await shot('checked-390');
    ok(!o1.length && !o2.length && !o3.length, `[labels] 390 px: suggestion, edit and result stay inside the dialog (${[...o1, ...o2, ...o3].join(', ')})`);
    await A.keyboard.press('Escape');
    await A.setViewportSize({ width: 1360, height: 900 });
    // two more recordings, so that what follows still counts 30
    for (const k of [0, 1]) {
      const session = `2026-12-02_09-0${k}-00`, start = now - (4 - k) * 3600_000;
      await app.training.begin({ session, startedAt: iso(start), sub: SUBS[k], holdingGroups: [] });
      const ids = [];
      for (let j = 0; j < 3; j++) { const id = ++obs; ids.push(id); await app.training.frame({ session, id, time: iso(start + (j + 1) * 2000), buf: IMGS[j], ocr: [] }); }
      for (const [j, a] of [{ type: 'click', target: 'Totals', point: [250, 750] }, { type: 'hotkey', keys: ['Ctrl', 'S'] }].entries()) {
        await app.training.look(session, { time: iso(start + 4500 + j * 2000), before: { obs: ids[j] }, after: { obs: ids[j + 1] }, look: validateLook({ app: 'Excel', window: 'Q3.xlsx', actions: [a] }), context: { app: 'Excel', window: 'Q3.xlsx', url: null } });
      }
      await app.training.finalize(session, { endedAt: iso(start + 8000), ai: null });
    }
    await app.training.settled();
    await A.click('#trReset');
    await A.waitForFunction(() => document.querySelector('#trKTraj').textContent === '30');
  }

  // ---- export chat: the download is a gzip JSONL of chat lines
  await A.click('#trExport');
  await A.waitForSelector('#trScrim:not([hidden]) #trExportGo');
  await A.waitForFunction(() => /30 trajectories/.test(document.querySelector('#trEstimate')?.textContent ?? ''));
  ok(await A.locator('#trIdentity').count() === 0, 'export: no identity option for a training admin without TRAINING_IDENTITY_GROUPS');
  await A.check('#trScrim input[name=trFormat][value=chat]');
  await A.check('#trScrim input[name=trFrames][value=refs]');
  const [dl] = await Promise.all([A.waitForEvent('download'), A.click('#trExportGo')]);
  const file = path.join(OUT, 'export.jsonl.gz');
  await dl.saveAs(file);
  const lines = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
  const trailer = lines.at(-1), chat = lines.slice(0, -1);
  ok(/^training-chat-[\d-]+\.jsonl\.gz$/.test(dl.suggestedFilename()) && trailer.record === 'export_end' && trailer.trajectories === 30 && chat.length === 60
    && chat.every((l) => l.messages?.length === 3 && typeof JSON.parse(l.messages[2].tool_calls[0].function.arguments) === 'object' && l.messages[1].content.some((c) => c.type === 'image_url')),
    `export: the browser downloads chat lines (${dl.suggestedFilename()}, ${chat.length} lines, screenshots as links)`);

  // ---- cross-site: a page on another site links to an identity export; Chromium sends the sign-in cookie with that
  // top-level navigation (SameSite=Lax) and the server must refuse it: no export starts, no export line is written
  const evil = http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' });
    r.end(`<!doctype html><title>elsewhere</title><a id="go" href="${BASE}/api/admin/training/export?format=raw&frames=inline">open</a>`); });
  await new Promise((r) => evil.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => evil.close(r)));
  const xsPage = await cA.newPage();
  const started0 = app.trainingAdmin.stats().exportsStarted;
  await xsPage.goto(`http://127.0.0.1:${evil.address().port}/`);
  const [xsResp] = await Promise.all([xsPage.waitForResponse((r) => r.url().includes('/api/admin/training/export')), xsPage.click('#go')]);
  const xsHeaders = await xsResp.request().allHeaders();
  ok(xsResp.status() === 403 && xsHeaders['sec-fetch-site'] === 'cross-site' && /al_session=/.test(xsHeaders.cookie ?? '') && app.trainingAdmin.stats().exportsStarted === started0,
    `cross-site: a link on another site to the export, followed in a signed-in admin's browser (cookie sent, Sec-Fetch-Site ${xsHeaders['sec-fetch-site']}), is refused (${xsResp.status()}) and starts nothing`);
  await xsPage.close();

  // ---- purge one: a confirmation; the row goes here and, through the live stream, in the other admin's tab
  await B.click('#viewSeg [data-view="training"]');
  await B.waitForSelector('#trRows tr[data-tid]');
  const victim = await A.locator('#trRows tr[data-tid]').nth(1).getAttribute('data-tid');
  ok(await B.locator(`#trRows tr[data-tid="${victim}"]`).count() === 1, 'purge: the second admin\'s tab shows the trajectory first');
  await A.locator(`#trRows tr[data-tid="${victim}"]`).getByRole('button', { name: /^Purge/ }).click();
  await A.waitForSelector('#trScrim:not([hidden]) .tr-confirm');
  ok(await A.evaluate(() => document.activeElement?.textContent === 'Cancel'), 'purge: the confirmation opens with Cancel focused');
  await A.locator('#trScrim .btn-danger').click();
  await A.waitForFunction((t) => !document.querySelector(`#trRows tr[data-tid="${t}"]`) && document.querySelector('#trKTraj').textContent === '29', victim);
  ok(true, 'purge: the row is gone and the tiles count 29');
  await B.waitForFunction((t) => !document.querySelector(`#trRows tr[data-tid="${t}"]`), victim, { timeout: 8000 });
  ok(await B.evaluate(() => window.__live.length >= 1 && document.querySelector('#trKTraj').textContent === '29'), 'live: the other admin\'s tab drops the row on training.changed');

  // ---- privacy purge: reason + typed confirmation (keyboard only)
  await A.focus('#trPrivacy');
  await A.keyboard.press('Enter');
  await A.waitForSelector('#trScrim:not([hidden]) .tr-privacy');
  ok(await A.evaluate(() => document.activeElement?.id === 'trPBy'), 'privacy purge: keyboard opens it, focus on the first field');
  let inside = true;
  for (let i = 0; i < 9; i++) { await A.keyboard.press('Tab'); inside &&= await A.evaluate(() => !!document.activeElement?.closest('#trScrim')); }
  ok(inside, 'privacy purge: Tab stays inside the dialog');
  await A.focus('#trPBy');
  await A.keyboard.press('Tab'); await A.keyboard.type(OP[2]);
  await A.keyboard.press('Tab'); await A.keyboard.type('Privacy request PR-7 (erasure)');
  ok(await A.inputValue('#trPVal') === OP[2] && await A.inputValue('#trPReason') === 'Privacy request PR-7 (erasure)' && await A.locator('#trPGo').isDisabled(),
    'privacy purge: still disabled with operator and reason but without the typed confirmation');
  await A.keyboard.press('Tab'); await A.keyboard.type('purge');
  ok(await A.inputValue('#trPConfirm') === 'purge' && await A.locator('#trPGo').isDisabled(), 'privacy purge: the confirmation is case-sensitive');
  await A.fill('#trPReason', '');
  await A.fill('#trPConfirm', 'PURGE');
  ok(await A.locator('#trPGo').isDisabled(), 'privacy purge: disabled without a reason');
  await A.fill('#trPReason', 'Privacy request PR-7 (erasure)');
  await A.fill('#trPConfirm', '');
  await A.focus('#trPConfirm'); await A.keyboard.type('PURGE');
  ok(await A.locator('#trPGo').isEnabled(), 'privacy purge: enabled with value, reason and PURGE');
  await A.focus('#trPGo');
  await A.keyboard.press('Enter');
  await A.waitForFunction(() => document.querySelector('#trScrim').hidden);
  await A.waitForFunction((op) => document.querySelector('#trKTraj').textContent !== '29' && ![...document.querySelectorAll('#trRows .tr-op')].some((x) => x.textContent === op), OP[2]);
  const left = await A.locator('#trKTraj').textContent();
  ok(left === '19' || left === '20', `privacy purge: every trajectory of that operator is gone (${left} left)`);
  ok(await A.evaluate(() => document.activeElement?.id === 'trPrivacy'), 'privacy purge: focus returns to the Privacy purge button');
  // a bad selector: the server's error shows in the dialog
  await A.click('#trPrivacy');
  await A.fill('#trPVal', 'not-a-pseudonym');
  await A.fill('#trPReason', 'r');
  await A.fill('#trPConfirm', 'PURGE');
  await A.click('#trPGo');
  await A.waitForSelector('#trPErr:not([hidden])');
  ok(/operator must be an operator pseudonym/.test(await A.locator('#trPErr').textContent()), 'privacy purge: a refused request shows the reason in the dialog (role=alert)');
  await A.keyboard.press('Escape');
  await A.screenshot({ path: path.join(OUT, 'admin.png'), fullPage: true });

  // ---- [U1] a phone (390 px): the tiles wrap into a grid, the rows become cards (label: value) with their actions in
  // reach, Export and Privacy purge stay reachable; nothing of the view runs past the screen; AA contrast kept
  await A.setViewportSize({ width: 390, height: 844 });
  await A.waitForTimeout(300);
  const nar = await A.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const view = document.querySelector('#trainingView');
    const over = [...view.querySelectorAll('*')].filter((el) => !el.closest('.sr-only') && el.getClientRects().length).map((el) => [el, el.getBoundingClientRect()])
      .filter(([, b]) => b.width && b.height && (b.right > vw + 0.5 || b.left < -0.5)).map(([el, b]) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}.${[...el.classList].join('.')} ${Math.round(b.left)}–${Math.round(b.right)}`);
    const kp = [...document.querySelectorAll('#trainingView .tr-kpis .kpi')].map((k) => k.getBoundingClientRect());
    const tops = [...new Set(kp.map((b) => Math.round(b.top)))];
    const row = document.querySelector('#trRows tr[data-tid]'), cells = [...row.querySelectorAll('td')];
    const label = (td) => getComputedStyle(td, '::before').content.replace(/^"|"$/g, '');
    return { vw, scroll: document.documentElement.scrollWidth, over: over.slice(0, 6), nOver: over.length, rows: tops.length, perRow: Math.max(...tops.map((t) => kp.filter((b) => Math.round(b.top) === t).length)),
      thead: getComputedStyle(document.querySelector('#trTable thead')).position, labels: cells.map(label),
      card: row.getBoundingClientRect().width, stacked: new Set(cells.slice(0, 6).map((td) => Math.round(td.getBoundingClientRect().left))).size === 1 };
  });
  ok(nar.scroll <= nar.vw && nar.nOver === 0, `[U1] 390 px: no part of the Training data view runs past the screen (page ${nar.scroll}/${nar.vw} px wide; ${nar.nOver} over: ${nar.over.join(', ')})`);
  ok(nar.rows >= 2 && nar.perRow >= 2 && nar.perRow <= 3, `[U1] 390 px: the six tiles wrap into a ${nar.perRow}-column grid (${nar.rows} rows)`);
  ok(nar.stacked && nar.thead === 'absolute' && nar.labels.slice(0, 6).join('|') === 'Started|Duration|Operator|Steps|Outcome|Instruction' && nar.card <= nar.vw,
    `[U1] 390 px: each trajectory is a card of label: value lines (${nar.labels.join(', ')}); the column headers stay for screen readers only`);
  const mRow = A.locator('#trRows tr[data-tid]').first();
  for (const name of [/^Preview/, /^Purge/]) {
    const b = mRow.getByRole('button', { name });
    await b.scrollIntoViewIfNeeded();
    const bb = await b.boundingBox();
    ok(await b.isVisible() && bb.x >= 0 && bb.x + bb.width <= 390 && !(await rejects(b.click({ trial: true, timeout: 3000 }))), `[U1] 390 px: ${name.source.slice(1)} is on screen and clickable (${Math.round(bb.x)}–${Math.round(bb.x + bb.width)})`);
  }
  await mRow.getByRole('button', { name: /^Preview/ }).click();
  await A.waitForSelector('#trScrim:not([hidden]) .tr-step');
  await A.keyboard.press('Escape');
  for (const q of ['#trExport', '#trPrivacy']) {
    await A.locator(q).scrollIntoViewIfNeeded();
    const bb = await A.locator(q).boundingBox();
    ok(bb.x >= 0 && bb.x + bb.width <= 390 && !(await rejects(A.locator(q).click({ trial: true, timeout: 3000 }))), `[U1] 390 px: ${q} is reachable (${Math.round(bb.x)}–${Math.round(bb.x + bb.width)})`);
  }
  const cm = await contrast('#trainingView td, #trainingView td *, #trainingView dt, #trainingView dd, #trainingView .btn');
  await installContrast(A);
  const cl = await A.evaluate((themes) => {
    const { rgb, bgOf, ratio } = WCAG;
    let worst = 99;
    for (const [pal, mode] of themes) {
      document.documentElement.dataset.theme = mode;
      if (pal) document.documentElement.dataset.palette = pal; else delete document.documentElement.dataset.palette;
      for (const td of document.querySelectorAll('#trRows td[data-label]')) worst = Math.min(worst, ratio(rgb(getComputedStyle(td, '::before').color), bgOf(td)));
    }
    delete document.documentElement.dataset.palette; document.documentElement.dataset.theme = 'dark';
    return Number(worst.toFixed(2));
  }, THEMES);
  const worstM = Math.min(...Object.values(cm.out).filter((v) => typeof v === 'number'));
  ok(worstM >= 4.5 && cl >= 4.5, `[U1] 390 px: WCAG AA ≥ 4.5:1 for the cards, their labels and the tiles in all 10 Patina themes (worst ${worstM}, labels ${cl})`);
  await A.locator('#trRows tr[data-tid] button').first().focus();
  await A.keyboard.press('Tab');                                                  // keyboard focus (focus-visible) on Purge
  const ring = await A.evaluate(() => { const el = document.activeElement, cs = getComputedStyle(el);
    const after = getComputedStyle(el, '::after');                                // the Patina button ring: an underline (::after) on :focus-visible
    return { purge: el.classList.contains('tr-purge'), visible: el.matches(':focus-visible'),
      ring: (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) || (after.content !== 'none' && parseFloat(after.height) >= 2 && !/rgba\(0, 0, 0, 0\)|transparent/.test(after.backgroundColor)) }; });
  ok(ring.purge && ring.visible && ring.ring, `[U1] 390 px: Tab moves from Preview to Purge inside a card and the focus ring shows (${JSON.stringify(ring)})`);
  await A.screenshot({ path: path.join(OUT, 'admin-390.png'), fullPage: true });
  await A.setViewportSize({ width: 1360, height: 900 });
  ok(!pageErrors.length, `no page errors (${pageErrors.join(' | ')})`);
  await cA.close(); await cB.close();
} catch (e) {
  fail++;
  console.log(`FAIL  crashed: ${e.stack}`);
} finally {
  for (const c of cleanups.reverse()) { try { await c(); } catch { /* best effort */ } }
  fs.rmSync(data, { recursive: true, force: true });
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
