// Builds the web container from this repo into dist/web/ (docker build -f dist/web/Dockerfile dist/web, or build
// from the repo root with web/Dockerfile: both get the same files). Before it builds, it checks the guards below.
// (The Windows app and the browser extension were dropped; their build is at git tag archive/multi-flavour.)
// Usage: node build/build.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const r = (...p) => path.join(ROOT, ...p);
const copy = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); };

// ---------------------------------------------------------------- what the image ships (keep in sync: the guards check it)
// Modules shared with a future browser extension or other flavour: plain ESM, no node: imports, no process, no Buffer.
const SHARED = ['actions.mjs', 'session-format.mjs', 'features.mjs', 'event-api.mjs', 'ai-client.mjs', 'ai-service.mjs', 'ask-agent.mjs', 'engage.mjs', 'redact.mjs'];
const NODE_ONLY = ['crop.mjs'];                                                 // web/server.mjs: profile-picture crops
const VENDOR = ['vendor/jpeg-js/decoder.js', 'vendor/jpeg-js/encoder.js', 'vendor/jpeg-js/LICENSE'];
const VIEWER = ['index.html', 'app.js', 'network.js', 'patina-tokens.css', 'patina-fonts.css', 'style.css', 'manifest.webmanifest', 'pwa-sw.js'];   // + installable app (PWA)
const ICONS = ['icon-192.png', 'icon-512.png', 'maskable-512.png', 'icon.svg'];   // PWA icons; icon.svg is also the favicon and on the sign-in page
// web/: the server modules, plus what may sit next to them without shipping (all UI lives in viewer/)
const WEB_MODULES = ['server.mjs', 'sqlite-db.mjs', 's3-store.mjs', 'vb-crypto.mjs', 'retention.mjs', 'trajectory.mjs', 'vision.mjs', 'logger.mjs', 'config.mjs', 'auth.mjs', 'signin.mjs', 'live.mjs', 'training-admin.mjs'];
const WEB_ALLOWED = new Set([...WEB_MODULES, 'Dockerfile', 'compose.yaml', 'README.md']);

// Files in a folder that would be shipped or committed: tracked, or new and not git-ignored. A developer's ignored
// local files (web/.env, editor swap files) never ship (.dockerignore is an allow-list too), so they must not fail
// the guards. Without git (e.g. a source tarball) fall back to the folder, minus local .env files.
function shippable(dir) {
  const g = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', `${dir}/`], { cwd: ROOT, encoding: 'utf8' });
  if (g.status === 0) return [...new Set(g.stdout.split('\0').filter(Boolean).map((p) => p.slice(dir.length + 1).split('/')[0]))].filter((f) => fs.existsSync(r(dir, f)));
  return fs.readdirSync(r(dir)).filter((f) => !/^\.env(\..*)?$/.test(f));
}

// ---------------------------------------------------------------- guards
const problems = [];
// 1. one UI: all of it lives in viewer/; web/ holds only the server
for (const f of shippable('web')) if (!WEB_ALLOWED.has(f)) problems.push(`web/${f}: UI files belong in viewer/. If it isn't UI, add it to WEB_MODULES in build/build.mjs, the COPY line in web/Dockerfile and .dockerignore (!web/${f}).`);
// 2. every /api route the UI calls is answered by the shared API (AI routes by ai-service.mjs, which it delegates to);
//    the live push stream (/api/stream) is the web server's own (web/server.mjs + web/live.mjs), and so is the
//    training data admin (/api/admin/training/...: web/server.mjs routes it to web/training-admin.mjs)
const appJs = fs.readFileSync(r('viewer/app.js'), 'utf8'), networkJs = fs.readFileSync(r('viewer/network.js'), 'utf8');
const routes = [...new Set([...(appJs + networkJs).matchAll(/['`]\/api\/([a-z-]+)/g)].map((m) => m[1]))];
{
  const src = fs.readFileSync(r('event-api.mjs'), 'utf8') + fs.readFileSync(r('ai-service.mjs'), 'utf8');
  const SERVER_ROUTES = ['stream'];
  const srv = fs.readFileSync(r('web/server.mjs'), 'utf8');
  for (const rt of routes) {
    if (SERVER_ROUTES.includes(rt)) { if (!srv.includes(`url.pathname === '/api/${rt}'`)) problems.push(`web/server.mjs doesn't handle /api/${rt}, which the UI calls`); continue; }
    if (rt === 'admin') {
      const adm = fs.existsSync(r('web/training-admin.mjs')) ? fs.readFileSync(r('web/training-admin.mjs'), 'utf8') : '';
      if (!srv.includes('trainingAdmin.handles(url.pathname)') || !adm.includes("export const PREFIX = '/api/admin/training'")) problems.push('web/server.mjs doesn\'t route /api/admin/training to web/training-admin.mjs, which the UI calls');
      continue;
    }
    if (!src.includes(`/api/${rt}`) && !src.includes(`\\/api\\/${rt}`)) problems.push(`event-api.mjs doesn't handle /api/${rt}, which the UI calls`);
  }
}
// 3. wording that depends on the flavour only through features.mjs TEXT, and only for elements that exist
const { TEXT, FLAVOURS } = await import(pathToFileURL(r('features.mjs')).href);
const indexHtml = fs.readFileSync(r('viewer/index.html'), 'utf8');
for (const [fl, map] of Object.entries(TEXT)) for (const k of Object.keys(map)) {
  if (!Object.hasOwn(FLAVOURS, fl)) problems.push(`features.mjs TEXT.${fl}: no such flavour in FLAVOURS`);
  const m = k.match(/^#([\w-]+)/);
  if (m && !indexHtml.includes(`id="${m[1]}"`)) problems.push(`features.mjs TEXT.${fl}["${k}"]: no element with id "${m[1]}" in viewer/index.html`);
  if (k.startsWith('msg:') && !appJs.includes(`T('${k.slice(4)}'`)) problems.push(`features.mjs TEXT.${fl}["${k}"]: app.js never uses T('${k.slice(4)}', …)`);
}
// 4. the UI never asks which flavour it is: capabilities (can(...), data-needs) or TEXT instead
if (/flavour\s*[!=]==?\s*['"`]|['"`]\s*[!=]==?\s*(S\.status\.features\.|f\.)?flavour\b/.test(appJs + '\n' + networkJs)) problems.push('viewer/app.js or viewer/network.js compares the flavour by name: use capabilities (can(...), data-needs) or TEXT in features.mjs instead');
// 4b. the network map draws names read from other people's screens: never as markup. And the same data must give the same
// picture, so nothing in it may be random (comments ignored)
{
  const code = networkJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
  const bad = ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'DOMParser', 'createContextualFragment', 'Math.random', 'setHTMLUnsafe', 'srcdoc', 'fetch(', 'import(', 'sendBeacon', 'new Image', 'XMLHttpRequest', 'eval('].filter((x) => code.includes(x));
  if (bad.length) problems.push(`viewer/network.js must build its elements itself, draw the same picture every time and load nothing: it uses ${bad.join(', ')}`);
}
// 5. shared modules stay free of Node-only APIs, so a browser flavour can load them again (comments are ignored)
for (const f of SHARED) {
  const code = fs.readFileSync(r(f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
  const bad = [[/\bfrom\s*['"]node:|import\(\s*['"]node:/, 'a node: import'], [/\brequire\s*\(/, 'require()'], [/\bprocess\s*\./, 'process'], [/\bBuffer\b/, 'Buffer']]
    .filter(([re]) => re.test(code)).map(([, what]) => what);
  if (f === 'ai-client.mjs' && /^\s*import\s/m.test(code)) bad.push('an import (ai-client.mjs has none)');
  if (bad.length) problems.push(`${f} is shared and must run outside Node: it uses ${bad.join(', ')}`);
}
// 6. the image gets exactly what the build ships: web/Dockerfile COPY sources and the .dockerignore allow-list
{
  const df = fs.readFileSync(r('web/Dockerfile'), 'utf8');
  const sources = df.split('\n').filter((l) => /^COPY /.test(l)).flatMap((l) => l.replace(/^COPY\s+/, '').split(/\s+/).filter((t) => !t.startsWith('--')).slice(0, -1));
  const covered = (f) => sources.some((s) => s === f || (s.endsWith('/') && f.startsWith(s)));
  const ship = [...SHARED, ...NODE_ONLY, ...VENDOR, ...VIEWER.map((f) => `viewer/${f}`), ...fs.readdirSync(r('viewer/fonts')).map((f) => `viewer/fonts/${f}`),
    ...ICONS.map((f) => `viewer/icons/${f}`), ...WEB_MODULES.map((f) => `web/${f}`)];
  for (const f of ship) if (!covered(f)) problems.push(`web/Dockerfile doesn't COPY ${f}, which the build ships`);
  for (const s of sources) if (!ship.some((f) => f === s || (s.endsWith('/') && f.startsWith(s)))) problems.push(`web/Dockerfile COPYs ${s}, which build/build.mjs doesn't ship (remove it, or add it to the lists in build.mjs)`);
  const allow = fs.readFileSync(r('.dockerignore'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('!')).map((l) => l.slice(1));
  for (const s of sources) if (!allow.some((a) => a === s || (a.endsWith('/') && s.startsWith(a)))) problems.push(`.dockerignore doesn't let ${s} into the build context (add !${s})`);
}
if (problems.length) { console.error('Build guards failed:\n  - ' + problems.join('\n  - ')); process.exit(1); }

// ---------------------------------------------------------------- dist/web
fs.rmSync(DIST, { recursive: true, force: true });
const WEB = path.join(DIST, 'web');
for (const f of [...SHARED, ...NODE_ONLY, ...VENDOR]) copy(r(f), path.join(WEB, f));
for (const f of VIEWER) copy(r('viewer', f), path.join(WEB, 'viewer', f));
for (const f of fs.readdirSync(r('viewer/fonts'))) copy(r('viewer/fonts', f), path.join(WEB, 'viewer/fonts', f));
for (const f of ICONS) copy(r('viewer/icons', f), path.join(WEB, 'viewer/icons', f));
for (const f of [...WEB_MODULES, 'compose.yaml', 'README.md']) copy(r('web', f), path.join(WEB, 'web', f));
copy(r('web/Dockerfile'), path.join(WEB, 'Dockerfile'));
fs.writeFileSync(path.join(WEB, 'VERSION'), VERSION);
console.log(`dist/web  Activity Log ${VERSION}, web container (${fs.readdirSync(WEB, { recursive: true }).length} entries)`);
