// npm test: build every flavour, test each one, then check they still match each other.
//   node test/run.mjs                 everything
//   node test/run.mjs --only parity   just the build guards + cross-flavour comparison
//   node test/run.mjs --keep          keep test/.out (snapshots, screenshots, logs)
// Exit code 1 if anything failed. See PARITY.md for what "match" means.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { diffPng, closeDiff } from './lib/imgdiff.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'test', '.out');
const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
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
// A suite passes if it exits 0, prints no FAIL line and reports no page errors.
async function suite(name, file, argv, opts) {
  const { code, out } = await run(process.execPath, [path.resolve(ROOT, file), ...argv], opts);
  const pass = (out.match(/^PASS/gm) ?? []).length, fail = out.split('\n').filter((l) => /^FAIL/.test(l));
  const errs = out.split('\n').filter((l) => /^errors \[.+\]$/.test(l) && l !== 'errors []');
  const crashed = code !== 0 || /\[timed out\]|^\s*at .*\.mjs:\d+/m.test(out) && !pass;
  const ok = !fail.length && !errs.length && code === 0;
  results.push({ name, ok, pass, detail: [...fail, ...errs, ...(ok ? [] : crashed || !pass ? [out.trim().split('\n').slice(-12).join('\n')] : [])] });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${pass ? ` (${pass} checks)` : ''}`);
  fs.writeFileSync(path.join(OUT, `${name.replace(/[^\w.-]+/g, '_')}.log`), out);
}
// Start a viewer server and wait until it answers.
async function server(dir, env, port) {
  const p = spawn(process.execPath, ['sp-viewer.mjs', ...(env.DEMO ? ['--demo'] : [])], { cwd: dir, env: { ...process.env, ...env, SP_VIEWER_PORT: String(port) } });
  let log = ''; p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/status`); if (r.ok) return { stop: () => p.kill(), url: `http://localhost:${port}/` }; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  p.kill(); throw new Error(`server in ${dir} didn't start:\n${log}`);
}

// Start the web container's server (the same code the image runs) on a fresh data folder.
async function webServer(data, port) {
  const p = spawn(process.execPath, ['web/server.mjs'], { cwd: ROOT, env: { ...process.env, AL_DATA: data, AL_PORT: String(port), NODE_NO_WARNINGS: '1' } });
  let log = ''; p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/status`); if (r.ok) return { stop: () => p.kill(), url: `http://localhost:${port}/` }; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  p.kill(); throw new Error(`web server didn't start:\n${log}`);
}

// ---------------------------------------------------------------- 1. build (includes the parity guards)
{
  const { code, out } = await run(process.execPath, ['build/build.mjs']);
  results.push({ name: 'build + parity guards', ok: code === 0, detail: code ? [out.trim()] : [] });
  console.log(`${code ? 'FAIL' : 'ok  '}  build + parity guards`);
  if (code) { report(); process.exit(1); }
}
const DIST_WIN = path.join(ROOT, 'dist', 'ActivityLog-windows', 'app'), DIST_EXT = path.join(ROOT, 'dist', 'extension');

// ---------------------------------------------------------------- 2. each flavour's own tests
if (only !== 'parity') {
  await suite('unit: Claude desktop reader', 'test/unit/claude-watch.mjs', [tmp('claude')]);
  await suite('unit: engagement, people and AI summary', 'test/unit/engage.mjs', []);
  await suite('unit: web container characterization, logger and config', 'test/unit/web-enterprise.mjs', []);
  await suite('unit: sign-in (OIDC/proxy/basic), hardened web server, AI retry + egress', 'test/unit/auth-and-ai.mjs', []);
  await suite('unit: deployment (Dockerfile, Kustomize overlays, Istio, GitOps, CI)', 'test/unit/deploy-manifests.mjs', []);
  await suite('unit: data segregation (security groups) + Oracle Object Storage (S3 SigV4)', 'test/unit/s3-and-segregation.mjs', []);
  const UI = ['shoot', 'actions-test', 'picker', 'sessions-test', 'fallback', 'settings-test', 'sessopen', 'help-test', 'menushot'];
  for (const t of UI) {                                     // UI suites use the demo data, one fresh server each
    const port = await freePort(3141);
    const sess = tmp(`${t}-sessions`), alt = tmp(`${t}-alt`);
    const s = await server(ROOT, { DEMO: '1', SP_DEMO_AI: '1', SP_SESSIONS_DIR: sess, SP_SETTINGS_FILE: path.join(tmp(`${t}-cfg`), 'settings.json'), SP_APP_DATA: tmp(`${t}-data`) }, port);
    try { await suite(`ui (Windows app, demo data): ${t}`, `test/ui/${t}.mjs`, [s.url, path.join(OUT, 'shots'), sess, alt], { cwd: path.join(ROOT, 'test', 'ui') }); }
    finally { s.stop(); }
  }
  {
    const port = await freePort(3147);
    const data = tmp('win-data');
    const s = await server(DIST_WIN, { SP_APP_DATA: data, SP_FLAVOUR: 'windows' }, port);
    try { await suite('flavour: Windows install + installable app (PWA)', 'test/flavours/windows-pwa.mjs', [s.url, path.join(OUT, 'shots'), data]); }
    finally { s.stop(); }
  }
  await suite('flavour: browser extension', 'test/flavours/extension.mjs', [DIST_EXT, path.join(OUT, 'shots')]);
  {
    const port = await freePort(3157), s = await webServer(tmp('web-data'), port);
    try { await suite('flavour: web container (screen share)', 'test/flavours/web.mjs', [s.url, path.join(OUT, 'shots')]); }
    finally { s.stop(); }
  }
  // starts its own web servers (local, then OIDC + production egress with a mock PingIdentity); screenshots in .out/ui-audit
  await suite('ui (web container): enterprise UX click-through, keyboard, OIDC, egress', 'test/ui/enterprise-ux.mjs', []);
  // its own web server + fake AI: reload/Share again, delete/rename the open session, filters, export→import, AI on/off, Show in Actions
  await suite('ui (web container): day-to-day journeys (reload, delete, rename, round trip, AI, jump)', 'test/ui/day-to-day.mjs', []);
  // its own proxy-mode web server + mock Oracle S3: Ping security-group sharing UI, read-only peer views, cross-holding isolation
  await suite('ui (web container): multi-user segregation & Ping security-group sharing', 'test/ui/segregation.mjs', []);
}

// ---------------------------------------------------------------- 3. cross-flavour parity
// dev copy (source tree) · packaged Windows app (= PWA = no-admin install) · extension · web container
{
  const targets = [];
  const devPort = await freePort(3241), winPort = await freePort(devPort + 1), webPort = await freePort(winPort + 1);
  const dev = await server(ROOT, { DEMO: '1', SP_SESSIONS_DIR: tmp('p-dev-s'), SP_SETTINGS_FILE: path.join(tmp('p-dev-c'), 's.json'), SP_APP_DATA: tmp('p-dev-d'), SP_FLAVOUR: 'windows' }, devPort);
  const win = await server(DIST_WIN, { SP_APP_DATA: tmp('p-win-d'), SP_FLAVOUR: 'windows' }, winPort);
  const web = await webServer(tmp('p-web-d'), webPort);
  try {
    for (const t of [{ name: 'source', url: dev.url }, { name: 'windows', url: win.url }, { name: 'extension', extension: DIST_EXT }, { name: 'web', url: web.url }]) {
      const dir = path.join(OUT, 'parity', t.name);
      const { code, out } = await run(process.execPath, ['test/parity.mjs', JSON.stringify(t), dir]);
      fs.writeFileSync(path.join(OUT, `parity-${t.name}.log`), out);
      if (code) results.push({ name: `parity: drive ${t.name}`, ok: false, detail: [out.trim().split('\n').slice(-12).join('\n')] });
      else targets.push({ ...t, dir });
    }
  } finally { dev.stop(); win.stop(); web.stop(); }
  if (targets.length === 4) { await compare(targets); await closeDiff(); }
}

report();
if (!args.includes('--keep') && results.every((r) => r.ok)) fs.rmSync(path.join(OUT, 'tmp'), { recursive: true, force: true });
process.exit(results.every((r) => r.ok) ? 0 : 1);

// ---------------------------------------------------------------- comparison rules
async function compare(targets) {
  const { TEXT } = await import(new URL('../features.mjs', import.meta.url));
  const allowedText = new Set(Object.values(TEXT).flatMap((m) => Object.values(m)));
  const load = (t, f) => JSON.parse(fs.readFileSync(path.join(t.dir, f), 'utf8'));
  const [src, win, ext, web] = targets;
  const check = (name, ok, detail = []) => { results.push({ name, ok, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}`); };
  for (const t of targets) { const e = load(t, 'errors.json'); check(`parity: no page errors (${t.name})`, !e.length, e); }

  // screens that must be identical in every flavour: same elements, text, styles and positions
  for (const screen of ['sessions-row', 'actions', 'timeline', 'sidebar', 'side-nav', 'side-dock', 'engagement', 'summary', 'storage-help', 'settings-appearance']) {
    for (const other of [win, ext, web]) {
      const a = load(src, `${screen}.json`), b = load(other, `${screen}.json`);
      // capability-dependent elements may differ, but only as features.mjs declares
      const fa = load(src, 'features.json'), fb = load(other, 'features.json');
      const needsDiff = JSON.stringify(a.needs) !== JSON.stringify(b.needs);
      const unexplained = [...new Set([...(a.needs ?? []), ...(b.needs ?? [])])]
        .filter((k) => (a.needs ?? []).includes(k) !== (b.needs ?? []).includes(k) && (fa.caps[k] === true) === (fb.caps[k] === true));
      const diffs = diffNodes(a.nodes ?? [], b.nodes ?? [], { ignoreBoxes: needsDiff });
      check(`parity: "${screen}" is the same in ${src.name} and ${other.name}${needsDiff ? ' (apart from declared capabilities)' : ''}`,
        !diffs.length && !a.missing && !b.missing && !unexplained.length,
        [a.missing, b.missing, ...diffs, ...unexplained.map((k) => `element needing "${k}" shown in one flavour only, but both declare the same capability`)].filter(Boolean));
      if (!diffs.length && !needsDiff) {
        const d = await diffPng(path.join(src.dir, `${screen}.png`), path.join(other.dir, `${screen}.png`));
        check(`parity: "${screen}" pixels match (${src.name} vs ${other.name})`, d.same,
          d.same ? [] : [`${d.size ?? `${d.changed} pixels differ in box ${d.box}`}: ${path.join(src.dir, screen + '.png')} vs ${path.join(other.dir, screen + '.png')}`]);
      }
    }
  }
  // capability list: same items in the same order everywhere; source and Windows identical
  const capsOf = (t) => load(t, 'settings-capabilities.json').nodes.filter((n) => n.tag === 'span' && n.text).map((n) => n.text);
  for (const t of [ext, web]) check(`parity: capability list has the same items (source vs ${t.name})`, JSON.stringify(capsOf(src)) === JSON.stringify(capsOf(t)),
    [`source: ${capsOf(src).join(' | ')}`, `${t.name}: ${capsOf(t).join(' | ')}`]);
  const [fs1, fw, fe, fweb] = targets.map((t) => load(t, 'features.json'));
  check('parity: source copy and Windows install have identical features', JSON.stringify(fs1) === JSON.stringify(fw));
  for (const [t, f] of [[ext, fe], [web, fweb]]) check(`parity: ${t.name} features come from features.mjs`, f.list?.length === fs1.list?.length && Object.keys(f.caps).join() === Object.keys(fs1.caps).join());
  // start menu: same structure and styles; text may differ only where features.mjs TEXT says so,
  // and items may be missing only where a capability says so
  for (const t of [ext, web]) {
    const a = load(src, 'start-menu.json'), b = load(t, 'start-menu.json');
    const diffs = JSON.stringify(a.needs) === JSON.stringify(b.needs) ? diffNodes(a.nodes, b.nodes, { allowedText, ignoreBoxes: true }) : [];
    const ft = load(t, 'features.json');
    const unexplained = (a.needs ?? []).filter((k) => !(b.needs ?? []).includes(k) && ft.caps[k] === true);
    check(`parity: start menu differs from source only as features.mjs says (${t.name})`, !diffs.length && !unexplained.length,
      [...diffs, ...unexplained.map((k) => `"${k}" item hidden but the capability is declared`)]);
  }
}

// Compare two node lists; report the first differences in readable form.
function diffNodes(a, b, { allowedText = null, ignoreText = null, ignoreBoxes = false } = {}) {
  const out = [];
  const label = (n) => `${'  '.repeat(Math.min(n.d, 6))}<${n.tag}${n.id ? '#' + n.id : ''}${n.cls ? '.' + n.cls.replace(/ /g, '.') : ''}>${n.text ? ` "${n.text.slice(0, 60)}"` : ''}`;
  if (a.length !== b.length) out.push(`element count differs: ${a.length} vs ${b.length}`);
  for (let i = 0; i < Math.min(a.length, b.length) && out.length < 8; i++) {
    const x = a[i], y = b[i];
    if (x.tag !== y.tag || x.id !== y.id || x.cls !== y.cls) { out.push(`#${i} element: ${label(x)}  vs  ${label(y)}`); break; }
    if (x.text !== y.text && !(allowedText && (allowedText.has(y.text) || allowedText.has(x.text))) && !(ignoreText && (ignoreText.test(x.text ?? '') || ignoreText.test(y.text ?? ''))))
      out.push(`#${i} text: ${label(x)}  vs  "${y.text}"`);
    if (x.style !== y.style) out.push(`#${i} style: ${label(x)}\n      ${x.style}\n      ${y.style}`);
    if (!ignoreBoxes && x.box !== y.box && !(allowedText && x.text !== y.text)) out.push(`#${i} position/size: ${label(x)}  ${x.box} vs ${y.box}`);
    if (x.attrs !== y.attrs && !(allowedText && (allowedText.has(y.attrs?.replace(/^title=/, '')) ?? false))) out.push(`#${i} attributes: ${label(x)}  ${x.attrs} vs ${y.attrs}`);
  }
  return out;
}

function report() {
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} passed${bad.length ? '' : ' — all flavours match'}`);
  for (const r of bad) console.log(`\nFAIL ${r.name}\n  ${r.detail.join('\n  ')}`);
  if (bad.length) console.log(`\nLogs, snapshots and screenshots: ${OUT}`);
}
