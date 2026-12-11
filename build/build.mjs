// Builds the distributable flavours from this repo:
//   dist/extension/                      unpacked browser extension (Chrome / Edge / Brave)
//   dist/activity-log-extension-<v>.zip   the same, zipped (Chrome Web Store / "Load unpacked")
//   dist/ActivityLog-windows/             no-admin PowerShell install (Install.cmd)
//   dist/ActivityLog-windows-<v>.zip
//   dist/web/                            the web container (docker build dist/web)
// The installable app (PWA) is built into the viewer itself: any copy of the Windows app offers
// "Install app" in the browser.
// Usage: node build/build.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8')).version;
const r = (...p) => path.join(ROOT, ...p);
const copy = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); };

// ---------------------------------------------------------------- parity guards (see PARITY.md)
// The flavours share one UI and one feature list. Stop the build if that's no longer true.
const problems = [];
// 1. no flavour-only UI: the extension folder holds only its recorder/API code
const EXT_ALLOWED = new Set(['manifest.json', 'background.js', 'content.js', 'db.js', 'boot.js', 'README.md']);
const WEB_ALLOWED = new Set(['server.mjs', 'sqlite-db.mjs', 's3-store.mjs', 'vision.mjs', 'logger.mjs', 'config.mjs', 'auth.mjs', 'signin.mjs', 'Dockerfile', 'compose.yaml', 'README.md']);
for (const f of fs.readdirSync(r('web'))) if (!WEB_ALLOWED.has(f)) problems.push(`web/${f}: UI files belong in viewer/ (shared by every flavour). If it isn't UI, add it to WEB_ALLOWED in build.mjs.`);
for (const f of fs.readdirSync(r('extension'))) if (!EXT_ALLOWED.has(f)) problems.push(`extension/${f}: UI files belong in viewer/ (shared by every flavour). If it isn't UI, add it to EXT_ALLOWED in build.mjs.`);
// 2. every /api route the UI calls is answered by both backends
const appJs = fs.readFileSync(r('viewer/app.js'), 'utf8');
const routes = [...new Set([...appJs.matchAll(/['`]\/api\/([a-z-]+)/g)].map((m) => m[1]))];
for (const [name, file] of [['Windows app', 'sp-viewer.mjs'], ['extension + web container', 'event-api.mjs']]) {
  const src = fs.readFileSync(r(file), 'utf8') + fs.readFileSync(r('ai-service.mjs'), 'utf8');   // both delegate AI routes to it
  for (const rt of routes) if (!src.includes(`/api/${rt}`) && !src.includes(`\\/api\\/${rt}`)) problems.push(`${name} (${file}) doesn't handle /api/${rt}, which the UI calls`);
}
// 3. per-flavour wording only through features.mjs, and only for elements that exist
const { TEXT } = await import(pathToFileURL(r('features.mjs')).href);
const indexHtml = fs.readFileSync(r('viewer/index.html'), 'utf8');
for (const [fl, map] of Object.entries(TEXT)) for (const k of Object.keys(map)) {
  const m = k.match(/^#([\w-]+)/);
  if (m && !indexHtml.includes(`id="${m[1]}"`)) problems.push(`features.mjs TEXT.${fl}["${k}"]: no element with id "${m[1]}" in viewer/index.html`);
  if (k.startsWith('msg:') && !appJs.includes(`T('${k.slice(4)}'`)) problems.push(`features.mjs TEXT.${fl}["${k}"]: app.js never uses T('${k.slice(4)}', …)`);
}
if (/flavour\s*===?\s*['"]/.test(appJs)) problems.push('viewer/app.js compares the flavour by name: use capabilities (can(...), data-needs) or TEXT in features.mjs instead');
if (problems.length) { console.error('Parity check failed:\n  - ' + problems.join('\n  - ')); process.exit(1); }

fs.rmSync(DIST, { recursive: true, force: true });

// ---------------------------------------------------------------- browser extension
const EXT = path.join(DIST, 'extension');
for (const f of ['manifest.json', 'background.js', 'content.js', 'db.js', 'boot.js']) copy(r('extension', f), path.join(EXT, f));
for (const f of ['actions.mjs', 'session-format.mjs', 'features.mjs', 'event-api.mjs', 'ai-client.mjs', 'ai-service.mjs', 'ask-agent.mjs', 'engage.mjs']) copy(r(f), path.join(EXT, f));
for (const f of ['app.js', 'patina-tokens.css', 'patina-fonts.css', 'style.css']) copy(r('viewer', f), path.join(EXT, f));
for (const f of fs.readdirSync(r('viewer/fonts'))) copy(r('viewer/fonts', f), path.join(EXT, 'fonts', f));
for (const f of ['ext-16.png', 'ext-32.png', 'ext-48.png', 'ext-128.png', 'icon.svg']) copy(r('viewer/icons', f), path.join(EXT, 'icons', f));
let html = fs.readFileSync(r('viewer/index.html'), 'utf8')
  .replace(/<link rel="manifest"[^>]*>\n?/, '').replace(/<meta name="theme-color"[^>]*>\n?/, '')
  .replace('<script src="/app.js"></script>', '<script src="/boot.js"></script>');
if (!html.includes('/boot.js')) throw new Error('index.html: app.js script tag not found');
{ // the extension's page may differ from viewer/index.html only by these three lines
  const a = fs.readFileSync(r('viewer/index.html'), 'utf8').split('\n'), b = new Set(html.split('\n'));
  const diff = a.filter((l) => !b.has(l));
  if (diff.length !== 3) throw new Error(`extension index.html differs from viewer/index.html by ${diff.length} lines (expected 3: manifest, theme-color, script):\n${diff.join('\n')}`);
}
fs.writeFileSync(path.join(EXT, 'index.html'), html);

// ---------------------------------------------------------------- Windows (no admin)
const WIN = path.join(DIST, 'ActivityLog-windows'), APP = path.join(WIN, 'app');
for (const f of ['sp-viewer.mjs', 'actions.mjs', 'sessions.mjs', 'session-format.mjs', 'features.mjs', 'appwatch.mjs', 'ai-client.mjs', 'ai-service.mjs', 'ask-agent.mjs', 'engage.mjs', 'crop.mjs', 'sp-support.mjs',
  'vendor/jpeg-js/decoder.js', 'vendor/jpeg-js/encoder.js', 'vendor/jpeg-js/LICENSE',
  'start-screenpipe.ps1', 'stop-screenpipe.ps1', 'list-windows.ps1', 'pick-folder.ps1', 'watch-claude.ps1']) copy(r(f), path.join(APP, f));
copy(r('windows/ActivityLog.ps1'), path.join(APP, 'ActivityLog.ps1'));
for (const f of ['index.html', 'app.js', 'patina-tokens.css', 'patina-fonts.css', 'style.css', 'manifest.webmanifest', 'pwa-sw.js']) copy(r('viewer', f), path.join(APP, 'viewer', f));
for (const f of fs.readdirSync(r('viewer/fonts'))) copy(r('viewer/fonts', f), path.join(APP, 'viewer/fonts', f));
for (const f of ['icon-192.png', 'icon-512.png', 'maskable-512.png', 'icon.svg']) copy(r('viewer/icons', f), path.join(APP, 'viewer/icons', f));
fs.writeFileSync(path.join(APP, 'focus-apps.txt'), '# One app name or window title per line: used by "Choose windows…" as the last selection.\r\n');
fs.writeFileSync(path.join(APP, 'VERSION'), VERSION);
fs.writeFileSync(path.join(APP, 'app.ico'), ico(['ext-16.png', 'ext-32.png', 'ext-48.png', 'app-256.png'].map((f) => fs.readFileSync(r('viewer/icons', f)))));
for (const f of ['Install.cmd', 'Install-ActivityLog.ps1', 'Uninstall-ActivityLog.ps1']) copy(r('windows', f), path.join(WIN, f));
fs.writeFileSync(path.join(WIN, 'README.txt'), [
  `Activity Log ${VERSION} for Windows — installs for your user account only, no administrator rights needed.`,
  '',
  'Install:   double-click Install.cmd',
  '           (or: powershell -NoProfile -ExecutionPolicy Bypass -File .\\Install-ActivityLog.ps1 -AutoStart)',
  'Open:      Start menu > Activity Log. Choose "Install app" in its window to pin it like any other app.',
  'Uninstall: Settings > Apps > Activity Log (your sessions in Documents\\Activity Log are kept).',
  '',
  'Downloads during install, only if this PC doesn\'t already have them: Node.js (nodejs.org) and',
  'ffmpeg (gyan.dev), both checked against their published SHA-256 sums, and the screenpipe recorder.',
  'Everything it records stays on this PC.',
  '',
].join('\r\n'));

// ---------------------------------------------------------------- web container
// The same files the Dockerfile copies, laid out as in the repo so `docker build dist/web` works.
const WEB = path.join(DIST, 'web');
for (const f of ['actions.mjs', 'session-format.mjs', 'features.mjs', 'event-api.mjs', 'ai-client.mjs', 'ai-service.mjs', 'ask-agent.mjs', 'engage.mjs', 'crop.mjs',
  'vendor/jpeg-js/decoder.js', 'vendor/jpeg-js/encoder.js', 'vendor/jpeg-js/LICENSE']) copy(r(f), path.join(WEB, f));
for (const f of ['index.html', 'app.js', 'patina-tokens.css', 'patina-fonts.css', 'style.css', 'manifest.webmanifest', 'pwa-sw.js']) copy(r('viewer', f), path.join(WEB, 'viewer', f));
for (const f of fs.readdirSync(r('viewer/fonts'))) copy(r('viewer/fonts', f), path.join(WEB, 'viewer/fonts', f));
for (const f of ['icon-192.png', 'icon-512.png', 'maskable-512.png', 'icon.svg']) copy(r('viewer/icons', f), path.join(WEB, 'viewer/icons', f));
for (const f of ['server.mjs', 'sqlite-db.mjs', 's3-store.mjs', 'vision.mjs', 'logger.mjs', 'config.mjs', 'auth.mjs', 'signin.mjs', 'compose.yaml', 'README.md']) copy(r('web', f), path.join(WEB, 'web', f));
fs.writeFileSync(path.join(WEB, 'Dockerfile'), fs.readFileSync(r('web/Dockerfile'), 'utf8'));
fs.writeFileSync(path.join(WEB, 'VERSION'), VERSION);

// ---------------------------------------------------------------- zips
zipDir(EXT, path.join(DIST, `activity-log-extension-${VERSION}.zip`));
zipDir(WIN, path.join(DIST, `ActivityLog-windows-${VERSION}.zip`), 'ActivityLog-windows');
for (const f of fs.readdirSync(DIST)) {
  const s = fs.statSync(path.join(DIST, f));
  console.log(`${f.padEnd(40)} ${s.isDirectory() ? 'folder' : (s.size / 1024).toFixed(0) + ' KB'}`);
}

// .ico holding PNG images (supported since Windows Vista)
function ico(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  let off = head.length;
  pngs.forEach((p, i) => {
    const w = p.readUInt32BE(16), e = 6 + 16 * i;
    head[e] = w >= 256 ? 0 : w; head[e + 1] = w >= 256 ? 0 : w;
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(p.length, e + 8); head.writeUInt32LE(off, e + 12);
    off += p.length;
  });
  return Buffer.concat([head, ...pngs]);
}

// Minimal zip writer (deflate), no dependencies.
function zipDir(dir, out, prefix = '') {
  const files = [];
  const walk = (d) => { for (const f of fs.readdirSync(d).sort()) { const p = path.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : files.push(p); } };
  walk(dir);
  const local = [], central = [];
  let offset = 0;
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const f of files) {
    const name = Buffer.from(path.posix.join(prefix, path.relative(dir, f).split(path.sep).join('/')));
    const data = fs.readFileSync(f), comp = zlib.deflateRawSync(data, { level: 9 }), crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
    local.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(out, Buffer.concat([...local, cd, end]));
}
