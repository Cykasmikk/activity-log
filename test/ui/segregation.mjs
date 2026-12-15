// Multi-user data segregation & Ping security-group session sharing, end to end in a real browser:
//   - Alice (al-holding-alpha + noisy All-Staff) sees Private badge, opens Share panel (All-Staff excluded),
//     shares to al-holding-alpha, badge updates to "Shared · al-holding-alpha".
//   - Bob (al-holding-alpha) sees "Shared by alice · read-only", NO Rename/Delete/Share on Sessions,
//     opens Engagement & Summary with .ro-notice banner and NO Build / merge / split / avatar controls.
//   - Charlie (al-holding-beta) sees 0 sessions.
//   - Live push: Bob has Alice's shared session open, Alice deletes it → Bob's view clears by itself (Sessions list,
//     toast); Charlie, signed in at the same time, receives nothing about it.
//   - Stream lifetime: the server ends a live stream after its maximum age and the page reconnects by itself.
//   - Settings › Storage displays Oracle Object Storage backup bucket/region (no credentials).
//   - Restart from object storage only: the server restarts on an empty data folder against the same (mock) S3, which
//     holds only encrypted objects; Bob still opens Alice's shared session, which lives in her group's virtual bucket.
//   - WCAG AA ≥ 4.5:1 across all 10 Patina themes; saves screenshots for visual inspection; 0 console/page errors.
// Usage: node test/ui/segregation.mjs
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { headlessShell } from '../lib/browser.mjs';
import { loadConfig } from '../../web/config.mjs';
import { startServer } from '../../web/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'test', '.out', 'segregation');
fs.mkdirSync(OUT, { recursive: true });
const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'parity-session-v2.json'), 'utf8'));

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const cleanups = [];

// Minimal mock Oracle S3 server for E2E (accepts PUT/GET/HEAD/DELETE/LIST, refuses x-amz-tagging)
function startSimpleS3(bucket) {
  const objects = new Map();
  const srv = http.createServer((req, res) => {
    if ('x-amz-tagging' in req.headers) { res.writeHead(400); res.end('<Error><Code>InvalidRequest</Code></Error>'); return; }
    const u = new URL(req.url, 'http://local');
    const parts = u.pathname.replace(/^\/+/, '').split('/');
    const key = parts.slice(1).map(decodeURIComponent).join('/');
    if (req.method === 'HEAD' && !key) { res.writeHead(200); res.end(); return; }
    if (req.method === 'GET' && !key && u.searchParams.get('list-type') === '2') {
      const pfx = u.searchParams.get('prefix') || '';
      const keys = [...objects.keys()].filter((k) => k.startsWith(pfx)).sort();
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(`<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`);
      return;
    }
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => { objects.set(key, { body: Buffer.concat(chunks), headers: req.headers }); res.writeHead(200); res.end(); });
      return;
    }
    if (req.method === 'GET') {
      const o = objects.get(key);
      if (!o) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': o.headers['content-type'] || 'application/octet-stream' });
      res.end(o.body);
      return;
    }
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); res.end(); return; }
    res.writeHead(404); res.end();
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${srv.address().port}`, objects,
    close: () => new Promise((r) => srv.close(r)),
  })));
}

const s3Mock = await startSimpleS3('al-e2e-bucket');
cleanups.push(() => s3Mock.close());
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'al-seg-ui-'));
cleanups.push(() => fs.rmSync(data, { recursive: true, force: true }));
const silent = Object.fromEntries(['debug', 'info', 'warn', 'error', 'log'].map((k) => [k, () => {}]));
silent.child = () => silent;
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const cfg = loadConfig({
  AL_DATA: data, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'error', AI_VISION: '0',
  OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', SECURITY_GROUP_PREFIX: 'al-holding-', OIDC_ADMIN_GROUPS: 'al-admins',
  S3_ENDPOINT: s3Mock.url, S3_BUCKET: 'al-e2e-bucket', S3_REGION: 'us-ashburn-1',
  S3_ACCESS_KEY_ID: `key-${crypto.randomBytes(4).toString('hex')}`, S3_SECRET_ACCESS_KEY: crypto.randomBytes(24).toString('base64'),
  VB_MASTER_KEYS: `ui-k1:${crypto.randomBytes(32).toString('base64')}`, VB_ACTIVE_KID: 'ui-k1',          // throwaway key
});
let app = await startServer(cfg, { log: silent, drainDelayMs: 0 });
cleanups.push(() => app.shutdown('test'));
const BASE = `http://localhost:${app.port}`;

// Seed one rich v2 session imported by Alice (with people, engagements, suggestion, summary)
const imp = await fetch(`${BASE}/api/sessions/import`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-sp-viewer': '1', 'x-forwarded-user': 'alice', 'x-forwarded-groups': 'al-users,All-Staff,al-holding-alpha,al-holding-shared' },
  body: JSON.stringify({ ...FIXTURE, name: 'Case Alpha Holding' }),
});
ok(imp.status === 200, `setup: Alice imports session (${imp.status})`);

const browser = await chromium.launch({ executablePath: headlessShell(), headless: true });
cleanups.push(() => browser.close());
const pageErrors = [], consoleErrors = [];

async function openAs(user, groups, base = BASE) {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, serviceWorkers: 'block', extraHTTPHeaders: { 'x-forwarded-user': user, 'x-forwarded-groups': groups } });
  // every live notice this page receives, to prove who hears what
  await ctx.addInitScript(() => {
    window.__live = [];
    const ES = window.EventSource;
    window.EventSource = class extends ES {
      constructor(...a) { super(...a); window.__opens ??= 0; this.addEventListener('open', () => window.__opens++); for (const t of ['session.deleted', 'session.changed']) this.addEventListener(t, (e) => window.__live.push(`${t} ${e.data}`)); }
    };
  });
  const p = await ctx.newPage();
  p.on('dialog', (d) => d.accept());
  p.on('pageerror', (e) => pageErrors.push(`${user}: ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${user}: ${m.text()}`); });
  await p.goto(`${base}/?view=sessions`, { waitUntil: 'networkidle' });
  await p.waitForSelector('#sessionList', { timeout: 10000 });
  return { ctx, p };
}

try {
  // 1. Alice sees Private badge, opens Share panel (All-Staff excluded!), shares to al-holding-alpha
  const { ctx: cA, p: pA } = await openAs('alice', 'al-users,All-Staff,al-holding-alpha,al-holding-shared');
  await pA.waitForSelector('.sess .badge-priv', { timeout: 10000 });
  const privText = await pA.locator('.sess .badge-priv').first().textContent();
  ok(privText === 'Private', `Alice sees Private badge on her unshared session (${privText})`);

  await pA.getByRole('button', { name: 'Share Case Alpha Holding' }).click();
  await pA.waitForSelector('.share-panel', { timeout: 5000 });
  const opts = await pA.locator('.share-opt').allTextContents();
  ok(opts.includes('al-holding-alpha') && opts.includes('al-holding-shared') && !opts.includes('All-Staff') && !opts.includes('al-users'),
    `Share panel shows only allowed Ping holding groups (${opts.join(', ')})`);
  await pA.screenshot({ path: path.join(OUT, 'alice-share.png'), fullPage: true });

  await pA.locator('.share-opt input[value="al-holding-alpha"]').check();
  await pA.getByRole('button', { name: 'Save sharing' }).click();
  await pA.waitForSelector('.sess .badge-share', { timeout: 8000 });
  const shareBadge = await pA.locator('.sess .badge-share').first().textContent();
  ok(/Shared · al-holding-alpha/.test(shareBadge), `after saving, badge updates to "${shareBadge}"`);

  // Settings › Storage displays Oracle Object Storage backup info
  await pA.evaluate(() => openSettings('storage'));
  await pA.waitForFunction(() => /Oracle Object Storage \(al-e2e-bucket, us-ashburn-1\)/.test($('#setUsage').textContent), null, { timeout: 8000 });
  ok(/Oracle Object Storage \(al-e2e-bucket, us-ashburn-1\)/.test(await pA.locator('#setUsage').textContent()), 'Settings › Storage shows Oracle Object Storage bucket and region');
  await pA.keyboard.press('Escape');

  // WCAG AA >= 4.5:1 check across all 10 Patina themes on Share UI & badges
  await pA.getByRole('button', { name: 'Share Case Alpha Holding' }).click();
  await pA.waitForSelector('.share-panel');
  const THEMES = [['', 'dark'], ['', 'light'], ['black', 'dark'], ['black', 'light'], ['burgundy', 'dark'], ['burgundy', 'light'], ['ink', 'dark'], ['ink', 'light'], ['neon', 'dark'], ['neon', 'light']];
  const aa = await pA.evaluate((themes) => {
    const rgb = (s) => { const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/); return m ? [+m[1], +m[2], +m[3], m[4] == null ? 1 : +m[4]] : null; };
    const over = (f, b) => [f[0] * f[3] + b[0] * (1 - f[3]), f[1] * f[3] + b[1] * (1 - f[3]), f[2] * f[3] + b[2] * (1 - f[3]), 1];
    const bgOf = (el) => { const cs = []; for (let n = el; n && n.nodeType === 1; n = n.parentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if (c && c[3] > 0) cs.push(c); } return cs.reverse().reduce((a, c) => over(c, a), [0, 0, 0, 1]); };
    const lum = ([r, g, b]) => [r, g, b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const out = {};
    for (const [pal, mode] of themes) {
      document.documentElement.dataset.theme = mode;
      if (pal) document.documentElement.dataset.palette = pal; else delete document.documentElement.dataset.palette;
      const els = [...document.querySelectorAll('.badge-share, .share-note, .share-opt')];
      const worst = Math.min(...els.map((el) => ratio(rgb(getComputedStyle(el).color), bgOf(el))));
      out[`${pal || 'teal'}-${mode}`] = Number(worst.toFixed(2));
    }
    return out;
  }, THEMES);
  const worstA = Math.min(...Object.values(aa));
  ok(worstA >= 4.5, `WCAG AA ≥ 4.5:1 on Share badge & panel across all 10 Patina themes (worst ${worstA}: ${JSON.stringify(aa)})`);
  await cA.close();

  // 2. Bob (al-holding-alpha) sees shared session read-only with no destructive controls
  const { ctx: cB, p: pB } = await openAs('bob', 'al-users,al-holding-alpha');
  await pB.waitForSelector('.sess .badge-shared-in', { timeout: 10000 });
  const bobBadge = await pB.locator('.sess .badge-shared-in').first().textContent();
  ok(/Shared by alice · read-only/.test(bobBadge), `Bob sees "${bobBadge}" badge`);
  const bobTools = await pB.locator('.sess .sess-tools button, .sess .sess-tools a').allTextContents();
  ok(!bobTools.includes('Rename') && !bobTools.includes('Share') && (await pB.locator('.sess button[aria-label^="Delete "]').count()) === 0,
    `Bob has no Rename, Share, or Delete buttons on shared session (${bobTools.join(', ')})`);

  // Bob opens the shared session → Engagement & Summary are read-only
  await pB.getByRole('button', { name: 'Open Case Alpha Holding' }).click();
  await pB.waitForSelector('#sessionBanner:not([hidden])');
  ok(/shared read-only/.test(await pB.locator('#sessionBannerText').textContent()), 'Actions banner notes shared read-only');
  await pB.locator('[data-view="engagement"]').click();
  await pB.waitForSelector('#engBody .ro-notice', { timeout: 10000 });
  const roText = await pB.locator('#engBody .ro-notice').textContent();
  const editCtls = await pB.evaluate(() => ({
    engBuild: !$('#engBuild').hidden,
    selects: document.querySelectorAll('#engBody select').length,
    splits: document.querySelectorAll('#engBody .chip-x').length,
    sugg: document.querySelectorAll('#engBody .suggestion').length,
  }));
  ok(/Shared read-only/.test(roText) && !editCtls.engBuild && editCtls.selects === 0 && editCtls.splits === 0 && editCtls.sugg === 0,
    `Bob Engagement is read-only with .ro-notice and zero edit controls (${JSON.stringify(editCtls)})`);
  await pB.screenshot({ path: path.join(OUT, 'bob-readonly.png'), fullPage: true });

  await pB.locator('[data-view="summary"]').click();
  await pB.waitForSelector('#sumBody .ro-notice', { timeout: 10000 });
  ok(await pB.evaluate(() => $('#sumBuild').hidden && !$('#sumCopy').hidden), 'Bob Summary hides Regenerate while keeping Copy');
  await cB.close();

  // 2b. restart from object storage only: graceful shutdown flushes S3, the server comes back on the same port with an
  //     EMPTY data folder, so SQLite is rebuilt from the (encrypted) objects alone; Bob still opens Alice's session
  {
    await app.shutdown('test');
    const sealed = [...s3Mock.objects.entries()];
    const vbOf = (k) => k.match(/\/vb\/([^/]+)\//)?.[1];
    ok(sealed.length > 0 && sealed.every(([k, o]) => vbOf(k) && o.body.subarray(0, 4).toString('ascii') === 'ALVB' && !o.body.includes(Buffer.from('Case Alpha Holding'))),
      `restart: object storage holds only encrypted objects in the vb layout (${sealed.length})`);
    ok(sealed.some(([k]) => /^g-[0-9a-f]{16}$/.test(vbOf(k) ?? '') && /\/sessions\/[^/]+\/session\.alvb$/.test(k)), 'restart: Alice\'s session lives in her group virtual bucket (g-…)');
    const data2 = fs.mkdtempSync(path.join(os.tmpdir(), 'al-seg-ui-restart-'));
    cleanups.push(() => fs.rmSync(data2, { recursive: true, force: true }));
    app = await startServer({ ...cfg, dataDir: data2 }, { log: silent, drainDelayMs: 0 });
    ok(app.port === cfg.port, `restart: same address, empty data folder (${data2})`);
    const { ctx: cR, p: pR } = await openAs('bob', 'al-users,al-holding-alpha');
    await pR.waitForSelector('.sess .badge-shared-in', { timeout: 10000 });
    await pR.getByRole('button', { name: 'Open Case Alpha Holding' }).click();
    await pR.locator('[data-view="timeline"]').click();
    const opened = await pR.waitForFunction(() => S.openSession && S.sessionMeta && !S.loading && /shared read-only/.test(document.querySelector('#banner').textContent), null, { timeout: 10000 }).then(() => true, () => false);
    ok(opened, 'restart: Bob opens Alice\'s shared session restored from her encrypted group vb (read-only)');
    await cR.close();
  }

  // 3. Charlie (al-holding-beta) sees 0 sessions
  const { ctx: cC, p: pC } = await openAs('charlie', 'al-users,al-holding-beta');
  await pC.waitForSelector('#sessionList .empty-state', { timeout: 10000 });
  ok((await pC.locator('#sessionList .sess').count()) === 0, 'Charlie (al-holding-beta) sees 0 sessions');
  await cC.close();

  // 4. live push: Bob is looking at Alice's shared session when she deletes it; Charlie is signed in too
  {
    const { ctx: cB2, p: pB2 } = await openAs('bob', 'al-users,al-holding-alpha');
    const { ctx: cC2, p: pC2 } = await openAs('charlie', 'al-users,al-holding-beta');
    const { ctx: cA2, p: pA2 } = await openAs('alice', 'al-users,All-Staff,al-holding-alpha,al-holding-shared');
    for (const pg of [pB2, pC2, pA2]) await pg.waitForFunction(() => LIVE.ok, null, { timeout: 15000 });
    const sid = await pA2.evaluate(() => SS.list.find((s) => s.name === 'Case Alpha Holding')?.id);
    await pB2.getByRole('button', { name: 'Open Case Alpha Holding' }).click();
    await pB2.locator('[data-view="timeline"]').click();
    await pB2.waitForFunction((id) => S.openSession === id && S.sessionMeta && !S.loading, sid, { timeout: 10000 });
    ok(/shared read-only/.test(await pB2.textContent('#banner')), 'live: Bob has Alice\'s shared session open (read-only)');
    const t0 = Date.now();
    await pA2.getByRole('button', { name: 'Delete Case Alpha Holding' }).click();
    const bobCleared = await pB2.waitForFunction((id) => S.openSession === null && S.view === 'sessions' && !SS.list.some((s) => s.id === id)
      && /This session was deleted/.test(document.querySelector('#toast').textContent) && document.querySelectorAll('#sessionList .sess').length === 0, sid, { timeout: 5000 }).then(() => true, () => false);
    ok(bobCleared, `live: Alice deletes it → Bob's view clears by itself within seconds (${Date.now() - t0} ms): back to an empty Sessions list, toast`);
    ok((await pB2.evaluate(() => window.__live)).some((m) => m === `session.deleted {"id":"${sid}"}`), 'live: Bob\'s tab got session.deleted over /api/stream');
    await pC2.waitForTimeout(1500);
    const heard = await pC2.evaluate(() => window.__live);
    ok(!heard.some((m) => m.includes(sid)), `live: Charlie (not shared) receives nothing about it (${JSON.stringify(heard)})`);
    const gone = await fetch(`${BASE}/api/sessions/${sid}`, { headers: { 'x-forwarded-user': 'alice', 'x-forwarded-groups': 'al-users,al-holding-alpha' } });
    ok(gone.status === 404, `live: the session is gone for Alice too (${gone.status})`);
    await cA2.close(); await cB2.close(); await cC2.close();
  }

  // 5. stream lifetime: the server ends the stream after its maximum age, the page reconnects (signed in again)
  {
    const cfg2 = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(os.tmpdir(), 'al-seg-life-')), AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'error', AI_VISION: '0',
      OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', SECURITY_GROUP_PREFIX: 'al-holding-' });
    const app2 = await startServer(cfg2, { log: silent, drainDelayMs: 0, liveMaxAgeMs: 1500 });
    cleanups.push(() => app2.shutdown('test').then(() => fs.rmSync(cfg2.dataDir, { recursive: true, force: true })));
    const { ctx: cL, p: pL } = await openAs('alice', 'al-users,al-holding-alpha', `http://localhost:${app2.port}`);
    const again = await pL.waitForFunction(() => window.__opens >= 2 && LIVE.ok, null, { timeout: 12000 }).then(() => true, () => false);
    ok(again, `stream lifetime: the page's live stream ends after its maximum age and reconnects by itself (${await pL.evaluate(() => window.__opens)} opens)`);
    await cL.close();
  }

  ok(!pageErrors.length, `no page errors (${pageErrors.join(' | ')})`);
  ok(!consoleErrors.length, `no console errors (${consoleErrors.join(' | ')})`);
} catch (e) {
  ok(false, `crashed: ${e.stack ?? e.message}`);
} finally {
  for (const c of cleanups.reverse()) await Promise.resolve().then(c).catch(() => {});
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
