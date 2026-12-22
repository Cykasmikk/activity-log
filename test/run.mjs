// npm test: build the web container, run every unit and UI suite, then compare every screen with its baseline.
//   node test/run.mjs                 everything (~5 min; needs Chromium, see test/lib/browser.mjs)
//   node test/run.mjs --only ui       just the build guards + the web UI regression suite (alias: --only parity)
//   node test/run.mjs --only unit     just the build guards + the unit suites (no browser)
//   node test/run.mjs --only browser  the build guards + every browser suite + the UI regression suite (CI test:ui)
//   node test/run.mjs --update        rewrite the UI baselines (test/baselines/web/) instead of comparing with them
//   --keep                            keep test/.out/tmp after a passing run
// Logs, screenshots and the last UI snapshots are in test/.out/.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'test', '.out');
const args = process.argv.slice(2);
const only = ({ parity: 'ui' })[args[args.indexOf('--only') + 1]] ?? (args.includes('--only') ? args[args.indexOf('--only') + 1] : null);
if (only && !['ui', 'unit', 'browser'].includes(only)) { console.error(`--only ${only}: expected ui (or parity), unit or browser`); process.exit(2); }
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'shots'), { recursive: true });
const results = [];
const tmp = (name) => { const d = path.join(OUT, 'tmp', name); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); return d; };
const free = (port) => new Promise((res) => { const s = net.createServer().once('error', () => res(false)).once('listening', () => s.close(() => res(true))).listen(port, '127.0.0.1'); });
async function freePort(from) { for (let p = from; p < from + 50; p++) if (await free(p)) return p; throw new Error('no free port'); }

function run(cmd, argv, { cwd = ROOT, env = {}, timeout = 300_000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, argv, { cwd, env: { ...process.env, ...env } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => { out += '\n[timed out]'; p.kill('SIGKILL'); }, timeout);
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}
async function suite(name, file, argv, opts) {
  const { code, out } = await run(process.execPath, [path.resolve(ROOT, file), ...argv], opts);
  const pass = (out.match(/^PASS/gm) ?? []).length, fail = out.split('\n').filter((l) => /^FAIL/.test(l));
  const errs = out.split('\n').filter((l) => /^errors \[.+\]$/.test(l) && l !== 'errors []');
  const ok = !fail.length && !errs.length && code === 0 && pass > 0;
  results.push({ name, ok, pass, detail: [...fail, ...errs, ...(ok ? [] : [out.trim().split('\n').slice(-12).join('\n')])] });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${pass ? ` (${pass} checks)` : ''}`);
  fs.writeFileSync(path.join(OUT, `${name.replace(/[^\w.-]+/g, '_')}.log`), out);
}
// web/server.mjs on a fresh data volume, sign-in off (localhost), for suites that are handed a URL
async function webServer(data, port) {
  const p = spawn(process.execPath, ['web/server.mjs'], { cwd: ROOT, env: { ...process.env, AL_DATA: data, AL_PORT: String(port), NODE_NO_WARNINGS: '1' } });
  let log = ''; p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/status`); if (r.ok) return { stop: () => p.kill(), url: `http://localhost:${port}/` }; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  p.kill(); throw new Error(`web server didn't start:\n${log}`);
}

// ---------------------------------------------------------------- 1. build + guards
{
  const { code, out } = await run(process.execPath, ['build/build.mjs']);
  results.push({ name: 'build + guards', ok: code === 0, detail: code ? [out.trim()] : [] });
  console.log(`${code ? 'FAIL' : 'ok  '}  build + guards`);
  if (code) { report(); process.exit(1); }
}

// ---------------------------------------------------------------- 2. unit suites
if (!only || only === 'unit') {
  await suite('unit: engagement, people and AI summary', 'test/unit/engage.mjs', []);
  await suite('unit: web container characterization, logger and config', 'test/unit/web-enterprise.mjs', []);
  await suite('unit: sign-in (OIDC/proxy/basic), hardened web server, AI retry + egress', 'test/unit/auth-and-ai.mjs', []);
  await suite('unit: deployment (Dockerfile, Kustomize overlays, Istio, GitOps, CI)', 'test/unit/deploy-manifests.mjs', []);
  await suite('unit: data segregation (security groups) + Oracle Object Storage (S3 SigV4)', 'test/unit/s3-and-segregation.mjs', []);
  await suite('unit: session lifecycle (single-session data, delete cascade, live push)', 'test/unit/session-lifecycle.mjs', []);
  await suite('unit: virtual buckets (client-side encryption, Ceph/Oracle profiles, legacy migration, retention)', 'test/unit/virtual-buckets.mjs', []);
  await suite('unit: training telemetry (redaction, validated vision, trajectories, training vb, pseudonyms, frame ownership)', 'test/unit/training.mjs', []);
  await suite('unit: two-sided capture (incoming person/ai/system + seen: validation, dedupe, AI join, verbatim, order, delete cascade, isolation)', 'test/unit/two-sided.mjs', []);
  await suite('unit: sanitizer time budget (every text cleaner on 1 MB of hostile input)', 'test/unit/sanitizer-budget.mjs', []);
  await suite('unit: the one "present" cleaner (nothing-words, control/bidi, cap before regex)', 'test/unit/present.mjs', []);
  await suite('unit: training data admin (access matrix, summary/list/cursor, raw + chat export streamed and capped, identity, purges, audit, live)', 'test/unit/training-admin.mjs', []);
}

// ---------------------------------------------------------------- 3. UI suites (web container in a real browser)
if (!only || only === 'browser') {
  {
    const port = await freePort(3157), s = await webServer(tmp('web-data'), port);
    try { await suite('ui: recording a shared screen, AI model, engagement, summary, export', 'test/ui/screen-share.mjs', [s.url, path.join(OUT, 'shots')]); }
    finally { s.stop(); }
  }
  await suite('ui: core journeys (start menu, guide, recording, sessions, import, timeline, actions, fallback, Ask)', 'test/ui/web-journeys.mjs', []);
  await suite('ui: enterprise UX click-through, keyboard, OIDC, egress', 'test/ui/enterprise-ux.mjs', []);
  await suite('ui: day-to-day journeys (reload, delete, rename, round trip, AI, jump)', 'test/ui/day-to-day.mjs', []);
  await suite('ui: Timeline flush (delete here / elsewhere / open session, new recording, late answers ignored)', 'test/ui/timeline-reset.mjs', []);
  await suite('ui: two-sided capture (received people/groups/AI/system/terminal, seen, two-way engagements, filter, keyboard, contrast, 390 px)', 'test/ui/two-sided.mjs', []);
  await suite('ui: engagement network (switch, map = list = table, details, drag, fold, zoom, keyboard, hostile names, live, states, contrast, 390 px touch, 200 people)', 'test/ui/network.mjs', [path.join(OUT, 'shots')]);
  await suite('ui: time ruler (clock ticks, day + DST change, seeking, scroll sync, zoom, keyboard, live, reset, 20,000 events, contrast, 390 px touch)', 'test/ui/time-ruler.mjs', [path.join(OUT, 'shots')]);
  await suite('ui: AI progress (reading while recording, pictures left, caught up, unreachable, after Stop, contrast, 390 px)', 'test/ui/ai-progress.mjs', [path.join(OUT, 'shots')]);
  await suite('ui: multi-user segregation & Ping security-group sharing', 'test/ui/segregation.mjs', []);
  await suite('ui: training data admin (no DOM for others, filters, paging, preview, export download, purges, live, keyboard, contrast)', 'test/ui/training-admin.mjs', []);
}

// ---------------------------------------------------------------- 4. web UI regression (every screen vs its baseline)
if (only !== 'unit') await suite(`ui regression: every screen and dialog vs test/baselines/web${args.includes('--update') ? ' (baselines rewritten)' : ''}`,
  'test/ui/web-regression.mjs', args.includes('--update') ? ['--update'] : []);

report();
if (!args.includes('--keep') && results.every((r) => r.ok)) fs.rmSync(path.join(OUT, 'tmp'), { recursive: true, force: true });
process.exit(results.every((r) => r.ok) ? 0 : 1);

function report() {
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} passed${bad.length ? '' : ' — the web UI matches its baselines'}`);
  for (const r of bad) console.log(`\nFAIL ${r.name}\n  ${r.detail.join('\n  ')}`);
  if (bad.length) console.log(`\nLogs, snapshots and screenshots: ${OUT}`);
}
