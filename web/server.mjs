// Activity Log, web container flavour: serves the shared viewer (viewer/) and the shared /api
// (event-api.mjs) from SQLite. It records what you share from the page (a screen, window or
// tab): the page sends a picture when the view changes, this server reads the text on it
// (tesseract OCR) and keeps the picture only if "Keep screenshots" is on.
//
// Settings come from the environment, validated by config.mjs (see there and web/README.md):
//       AL_DATA      data folder (default ../web-data; /data in the container)
//       AL_PORT      port (default 3050)          AL_HOST  bind address (default 127.0.0.1)
//       AL_HOSTS     extra host names the page may be opened as, comma-separated (default: localhost only)
//       AL_PASSWORD  if set, the browser asks for it (user name: anything). Some sign-in is required when
//                    AL_HOSTS names anything other than this machine.
//       AL_KEEP_DAYS raw activity kept this long (default 30); sessions stay until deleted
//       AI_BASE_URL  default AI model endpoint (OpenAI-compatible): LiteLLM in production, e.g.
//                    https://litellm.example.com/v1; Ollama for testing, http://host.docker.internal:11434/v1.
//       AI_API_KEY   its key (LiteLLM virtual key)    AI_MODEL  model name    AI_VISION_MODEL  model that sees pictures
//       AI_LOCAL     1 if the model runs on this machine (changes the privacy note in the Ask panel)
//                    These are defaults: Settings › AI model in the page can change them (saved in /data).
//       AI_VISION    1 (default) = the model also reads each step off the shared screen and logs what the
//                    user did ("seen on screen"); 0 = off.
//       REGION, OIDC_*, AL_SESSION_SECRET, AI_ALLOW_EXTERNAL, AI_ALLOWED_HOSTS, AL_SHUTDOWN_GRACE_MS, LOG_LEVEL:
//                    production settings, see config.mjs (sign-in modes: auth.mjs).
//       S3_*, VB_*, RETENTION_*: durable storage on S3-compatible object storage (Ceph RGW or Oracle Object Storage),
//                    encrypted client-side into virtual buckets (s3-store.mjs, vb-crypto.mjs), and retention
//                    (retention.mjs), see config.mjs. With S3 on, start-up first migrates the v0.1.0 plaintext
//                    layout (once), then restores sessions from object storage.
//
// Live push: GET /api/stream (Server-Sent Events, live.mjs) tells each signed-in person's open tabs when a session
// they can read is deleted or changed, so every tab drops or refreshes it at once. Deleting a session writes an
// audit line ({ event: 'audit', action: 'session.delete', actor, session, counts }, no content).
//
// Probes (no Host check, no sign-in): GET /healthz (alive) and GET /readyz (database answers, sign-in ready,
// with S3 on: the bucket answers and the active encryption key is loaded; not shutting down; never any details). Logs are JSON lines (logger.mjs), one per request with request_id/trace_id; the
// request id is echoed in X-Request-Id and trace headers are passed on to the AI model.
// SIGTERM/SIGINT: /readyz turns 503, new connections stop, in-flight requests finish (AL_SHUTDOWN_GRACE_MS),
// the recording session is saved and SQLite closed.
//
// `node web/server.mjs` runs it; importing this file only defines startServer() and cleanOcr().
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from './sqlite-db.mjs';
import { createLiveHub, liveActor, LOCAL_ACTOR } from './live.mjs';
import { createS3Store } from './s3-store.mjs';
import { createRetentionSweeper } from './retention.mjs';
import { createTrainingPipeline, ocrLines, jpegSize, APP_VERSION } from './trajectory.mjs';
import { createTrainingAdmin } from './training-admin.mjs';
import { redactText, redactCap } from '../redact.mjs';
import { createEventApi, STATE_DEFAULTS, newEventId, json, replaceableWindow } from '../event-api.mjs';
import { LIVE_EVERY_MS, createSessionShared } from '../ai-service.mjs';
import { traceOnly } from '../ai-client.mjs';
import { cropJpeg } from '../crop.mjs';
import { createScreenReader } from './vision.mjs';
import { loadConfig, aiHostAllowed, holdingGroupsOf, isAdminUser, isTrainingAdmin, isTrainingIdentity, ConfigError } from './config.mjs';
import { createLogger, requestContext } from './logger.mjs';
import { createAuthProvider } from './auth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VIEWER = path.join(HERE, '..', 'viewer');           // the shared UI (same layout in the repo and the image)

// Tesseract reads icons, buttons and wallpaper as characters too (a browser's back/forward/reload
// come out as "€ > G"). From its word-by-word output keep only words it's fairly sure of that
// contain a letter or digit; single characters are mostly icons, so keep only digits, "a" and "I".
// Screen-text rows recorded before the screen reader named what was on screen carry only the share's labels
// ("Shared screen", "Shared window", no address). Once it has looked, the rows in [from, to] get the app it named,
// and its window and address where theirs were only the generic ones.
// Titles that name no page (the share's own labels, a bare browser or new tab) and the host windows of virtual
// machines / remote desktops are always replaced by the window the reader saw (event-api replaceableWindow, the
// same rule relabelFrames uses). vm: the VM the reader saw the user working inside, stamped on the rows as in_vm.
// The page's title for what it shares (X-AL-Title, URI-encoded): a malformed encoding is kept as sent rather than
// failing the picture; control characters are dropped and it's cut at 200 characters without splitting one in two.
// redact: applied BEFORE the 200-character cap (a secret at the cut is never left as a short fragment)
export function shareTitle(raw, redact = null) {
  let t = String(raw ?? '');
  try { t = decodeURIComponent(t); } catch { /* not valid percent-encoding: the raw header */ }
  t = t.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (redact) t = redact(t);
  return Array.from(t).slice(0, 200).join('').replace(HALF_MARK, '').trim() || 'Shared window';   // (no half "[redacted:" marker)
}
export async function relabelScreens(db, from, to, { app, window, url, vm = null } = {}) {
  if (!app || !to) return 0;
  const w = (e) => !!window && e.window !== window && replaceableWindow(e.window);
  const { list } = await db.range(from ?? new Date(Date.parse(to) - 30_000).toISOString(), to, { newestFirst: false, limit: 2000,
    filter: (e) => e.kind === 'screen' && (e.app !== app || w(e) || (url && !e.url) || (vm && e.in_vm !== vm)) });
  for (const e of list) await db.put('events', { ...e, app, ...(w(e) ? { window } : {}), ...(url && !e.url ? { url } : {}), ...(vm ? { in_vm: vm } : {}) });
  return list.length;
}

// The environment a child process (tesseract) is started with: only what it needs to find itself, its language data and a
// locale. Never the server's own environment: that holds VB_MASTER_KEYS, S3 credentials, the AI key and session secrets,
// and a child (or anything it loads from TESSDATA_PREFIX) would inherit them.
export const OCR_ENV_KEYS = Object.freeze(['PATH', 'LANG', 'LC_ALL', 'TESSDATA_PREFIX']);
export function ocrEnv(env = process.env) {
  const out = {};
  for (const k of OCR_ENV_KEYS) if (typeof env[k] === 'string' && env[k] !== '') out[k] = env[k];
  out.HOME = '/tmp';                       // read-only root filesystem: /tmp is the writable mount
  return out;
}

const HALF_MARK = /\[(?:r(?:e(?:d(?:a(?:c(?:t(?:e(?:d(?::[a-z_]*)?)?)?)?)?)?)?)?)?$/;
// redact (truthy): the whole text is redacted BEFORE the 4000-character cap (redact.mjs redactCap)
export function cleanOcr(tsv, redact = null) {
  const lines = new Map();
  for (const row of tsv.split('\n').slice(1)) {
    const c = row.split('\t');
    if (c.length < 12 || c[0] !== '5') continue;               // level 5 = a word
    const word = c[11].trim(), conf = Number(c[10]);
    if (!word || conf < 60 || !/[\p{L}\p{N}]/u.test(word)) continue;
    if (word.length === 1 && !/^[\daAI]$/.test(word)) continue;
    const key = `${c[2]}.${c[3]}.${c[4]}`;                    // block.paragraph.line
    if (!lines.has(key)) lines.set(key, []);
    lines.get(key).push(word);
  }
  const text = [...lines.values()].map((w) => w.join(' ')).filter((l) => l.replace(/[^\p{L}\p{N}]/gu, '').length >= 2).join('\n');
  return redact ? redactCap(text, 4000) : text.slice(0, 4000);
}

const STATIC = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/network.js': ['network.js', 'text/javascript; charset=utf-8'],
  '/patina-tokens.css': ['patina-tokens.css', 'text/css; charset=utf-8'],
  '/patina-fonts.css': ['patina-fonts.css', 'text/css; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/pwa-sw.js': ['pwa-sw.js', 'text/javascript; charset=utf-8'],
  '/icons/icon-192.png': ['icons/icon-192.png', 'image/png'], '/icons/icon-512.png': ['icons/icon-512.png', 'image/png'],
  '/icons/maskable-512.png': ['icons/maskable-512.png', 'image/png'], '/icons/icon.svg': ['icons/icon.svg', 'image/svg+xml'] };
// Browsers fetch the web app manifest (and its icons) without cookies; Patina fonts/tokens also style /auth/signin. They hold no data.
const PUBLIC_WITH_OIDC = new Set(['/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/maskable-512.png', '/icons/icon.svg', '/patina-fonts.css', '/patina-tokens.css']);
const FONT_PATH = /^\/fonts\/([\w.-]+\.woff2)$/;
const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; media-src 'self' blob:; frame-ancestors 'none'" };
const MAX_BODY = { '/api/capture': 5 * 1024 * 1024, '/api/sessions/import': 25 * 1024 * 1024 };
const MAX_FRAME = 4 * 1024 * 1024;              // one picture (the page sends at most 1920 px wide, JPEG 0.8: well under this)
// shown in the start menu while training telemetry is on (status.training: data the other flavours never send)
export const TRAINING_NOTICE = 'This recording also feeds a training dataset managed by your administrators. It is kept even if you delete the session.';
const TRACE_IN = ['traceparent', 'tracestate', 'baggage', 'b3', 'x-b3-traceid', 'x-b3-spanid', 'x-b3-parentspanid', 'x-b3-sampled', 'x-b3-flags', 'x-ot-span-context'];
const QUIET = new Set(['/healthz', '/readyz', '/api/capture', '/api/status', '/api/feed']);   // polled: logged at debug
const LIVE_PER_PERSON = 6;                 // open tabs per person on /api/stream (more get 429 and fall back to polling)
const LIVE_HEARTBEAT_MS = 25_000;         // comment line on quiet streams, well inside the mesh's 60 s idle timeout
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The request target, read once: everything (gates, body caps, sign-in, the API itself) sees this one URL. Only the
// origin form ("/path?query") is served; an absolute form, "//host", "*" or a backslash in the path (which URL parsing
// turns into "/") is refused (null), so no two readers can ever disagree about the path.
export function requestTarget(raw) {
  if (typeof raw !== 'string' || raw[0] !== '/' || raw[1] === '/' || raw.split(/[?#]/, 1)[0].includes('\\')) return null;
  try { const u = new URL(`http://local${raw}`); u.hash = ''; return u.host === 'local' ? u : null; } catch { return null; }
}

// Start the web container's server. Resolves once it is listening; { server, port, shutdown(signal) }.
export async function startServer(cfg, {
  log = createLogger({ region: cfg.region, level: cfg.logLevel }),
  fetch: fetchImpl = globalThis.fetch,
  drainDelayMs = Math.min(5_000, Math.floor(cfg.shutdownGraceMs / 3)),   // time for probes/load balancers to see 503 before closing
  authOptions = {},
  liveMaxAgeMs = 10 * 60_000,             // a live stream's longest life before the browser reconnects (and signs in again)
  trainingAdminOptions = {},              // tests: createTrainingAdmin limits (orphanScanLimit, loadsAtOnce, exportsPerActor)
} = {}) {
  for (const w of cfg.warnings) log.warn(`config: ${w}`);
  const als = new AsyncLocalStorage();
  const ctxLog = () => als.getStore()?.log ?? log;
  const apiLog = Object.fromEntries(['debug', 'info', 'warn', 'error', 'log'].map((k) => [k, (m, e) => ctxLog()[k](m, e)]));

  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const s3 = cfg.s3 ? createS3Store(cfg, { log: apiLog, fetch: fetchImpl }) : null;
  const db = openDb(path.join(cfg.dataDir, 'activity-log.db'), { s3, log: apiLog, vbGroupPriority: cfg.vb?.groupPriority ?? [] });
  // training telemetry (web/trajectory.mjs): one trajectory per recording, frames kept for training; admins' data
  const trainingCfg = cfg.training ?? { enabled: false, captureFrames: false, pseudonymKey: null };
  // the key also while training is off (privacy purges by sub / by session need it for data still held): the configured
  // one always; the per-install one only once training was on here (never made just for this)
  const training = createTrainingPipeline({ db, s3, training: trainingCfg, region: cfg.region, appVersion: APP_VERSION, log: apiLog,
    pseudonymKey: trainingCfg.pseudonymKey ?? (trainingCfg.enabled || db.training.hasAny() ? db.training.localKey() : null),
    isRecording: (who, id) => db.isRecordingSession(who, id) });     // the sweep leaves stale rows of live recordings alone
  if (s3 && !s3.keysReady()) log.error('the active encryption key (VB_ACTIVE_KID) is not loaded: nothing is written to object storage and /readyz stays 503');
  // Object storage start-up work (the one-time legacy migration, deletes still pending, hydration) runs AFTER listen
  // (startObjectStorage below): /healthz answers at once, so a big bucket or a slow object store can't trip the
  // startupProbe; /readyz answers 503 (checks.hydrated false) until it is done. /api requests that reach the pod
  // meanwhile (the mesh routes none to a pod that isn't ready) wait for it: nobody sees a half-restored session list.
  let started = !s3, startup = Promise.resolve();
  let s3Probe = { at: 0, ok: false };
  const s3Ready = async () => {
    if (!s3) return true;
    const now = Date.now();
    if (now - s3Probe.at < 5_000) return s3Probe.ok;
    const ok = await s3.headBucket();
    s3Probe = { at: Date.now(), ok };
    return ok;
  };
  const auth = createAuthProvider(cfg, { log, fetch: fetchImpl, ...authOptions });
  auth.start();                                              // oidc: discovery + keys; /readyz waits for it
  const multiUser = auth.mode === 'oidc' || auth.mode === 'proxy';

  // ---------------------------------------------------------------- live push (GET /api/stream)
  const hub = createLiveHub({ maxPerActor: LIVE_PER_PERSON, heartbeatMs: LIVE_HEARTBEAT_MS, maxAgeMs: liveMaxAgeMs, headers: SECURITY, log });
  // A session changed or went: tell the tabs of everyone who could read it (for a delete: as it was before it went;
  // for a sharing change: before or after). Single-user modes: every tab is the local owner's.
  // A delete also clears what the OWNER's runtime still holds for it (pictures in memory from its window, build state):
  // when an admin deletes it, that is another runtime than the one that answered the request.
  function sessionNotice(type, id, info) {
    if (type === 'deleted') {
      const ownerRt = info?.window?.owner ? (multiUser ? tenants.get(info.window.owner) : localRuntime) : null;
      ownerRt?.events.forgetSession(id, info.window);
      ownerRt?.vision?.forget(id);                                   // what its screen reader heard in it, so nothing is joined to it
      if (info?.audience) hub.publish('session.deleted', { id }, info.audience);
      return;
    }
    hub.publish('session.changed', { id }, [db.audienceOf(id), info?.before]);
  }

  // ---------------------------------------------------------------- training data admin (/api/admin/training/...)
  // A separate duty: TRAINING_ADMIN_GROUPS members in oidc / proxy (OIDC_ADMIN_GROUPS alone never grants it); the
  // single-user modes only with TRAINING_ADMIN_LOCAL=1 outside production (config refuses it there). Identity export
  // needs TRAINING_IDENTITY_GROUPS as well. Live: training.changed goes only to training admins' streams.
  const trainingRights = (u) => {
    if (!u) return { admin: false, identity: false, bearer: false };
    if (multiUser) return { admin: isTrainingAdmin(u.groups, cfg), identity: isTrainingIdentity(u.groups, cfg), bearer: u.via === 'bearer' };
    return { admin: !cfg.production && trainingCfg.adminLocal === true, identity: false, bearer: false };
  };
  const trainingAdmin = createTrainingAdmin({ ...trainingAdminOptions, db, training, log: apiLog, maxExportBytes: trainingCfg.exportMaxBytes ?? 2 * 1024 ** 3, headers: SECURITY,
    notify: (data) => hub.publishRole('training.changed', data, 'training-admin') });

  // ---------------------------------------------------------------- AI egress policy + trace propagation
  const egress = cfg.ai.egress.enforce ? cfg.ai.egress : { allowExternal: true };     // link-local is refused either way
  const validateUrl = (u) => aiHostAllowed(u, egress);
  const aiClientOptions = { traceHeaders: () => als.getStore()?.trace ?? null, validateUrl };
  const saved = await db.kv.get('ai');
  if (saved?.baseUrl && !validateUrl(saved.baseUrl)) {
    log.warn('the AI address saved in Settings is outside the AI egress policy: calls to it are blocked until it is changed', { host: (() => { try { return new URL(saved.baseUrl).host; } catch { return '?'; } })() });
  }

  // ---------------------------------------------------------------- reading text off a picture
  const OCR_ENV = ocrEnv();
  const OCR = spawnSync('tesseract', ['--version'], { encoding: 'utf8', env: OCR_ENV }).status === 0;
  if (!OCR) log.warn('tesseract not found: shared pictures are recorded without their text (the container image includes it)');
  let ocrBusy = 0;
  // the picture's text as tesseract's TSV (words with their boxes), '' when there is none
  function ocr(buf) {
    if (!OCR || ocrBusy >= 2) return Promise.resolve('');      // falling behind: skip this picture's text
    ocrBusy++;
    return new Promise((resolve) => {
      const p = spawn('tesseract', ['stdin', 'stdout', '-l', 'eng', '--psm', '3', 'tsv'], { stdio: ['pipe', 'pipe', 'ignore'], env: OCR_ENV });
      let out = '';
      const t = setTimeout(() => p.kill('SIGKILL'), 30_000);
      p.stdout.on('data', (d) => { out += d; });
      p.on('error', () => {});
      p.on('close', () => { clearTimeout(t); ocrBusy--; resolve(out); });
      p.stdin.on('error', () => {});
      p.stdin.end(buf);
    });
  }

  // ---------------------------------------------------------------- the recorder: pictures from the page (one runtime per user in multi-user mode)
  const APP = 'Shared screen';
  const DRAIN_MAX_MS = 180_000;              // longest Stop waits for the screen reader to catch up
  const MAX_TENANTS = 200;
  const dirSize = () => fs.readdirSync(cfg.dataDir).reduce((n, f) => n + (fs.statSync(path.join(cfg.dataDir, f)).size || 0), 0);
  // what the data volume can hold for us: what we use plus what is still free (null if the platform can't say)
  const volumeSize = (usage) => { try { const v = fs.statfsSync(cfg.dataDir); return usage + Number(v.bavail) * Number(v.bsize); } catch { return null; } };

  // one session lock + build map for every person's runtime (single-user: the one runtime's): an admin's rename or
  // "Look again" on someone else's session waits for the owner's own save / build instead of racing it
  const sessionShared = createSessionShared();
  function createRuntime(initialDb, sub = null) {
    let curDb = initialDb;
    const proxyDb = {
      put: (...a) => curDb.put(...a),
      get: (...a) => curDb.get(...a),
      del: (...a) => curDb.del(...a),
      all: (...a) => curDb.all(...a),
      count: (...a) => curDb.count(...a),
      range: (...a) => curDb.range(...a),
      deleteBefore: (...a) => curDb.deleteBefore(...a),
      watchEvents: () => curDb.watchEvents(),
      frameSize: (id) => curDb.frameSize(id),
      getState: (...a) => curDb.getState(...a),
      setState: (...a) => curDb.setState(...a),
      kv: { get: (k) => curDb.kv.get(k), set: (k, v) => curDb.kv.set(k, v) },
      ping: () => curDb.ping(),
      sessionIdTaken: (...a) => curDb.sessionIdTaken(...a),
      deleteSession: (...a) => curDb.deleteSession(...a),
      ...(sub ? {
        access: (...a) => curDb.access(...a),
        updateSharing: (...a) => curDb.updateSharing(...a),
      } : {}),
    };
    const state = { get: async () => proxyDb.getState(STATE_DEFAULTS), set: async (x) => proxyDb.setState(STATE_DEFAULTS, x) };
    let lastBeat = Date.now();                 // after a restart, give an open page a moment to report in
    let shown = null;                          // title of what's being shared, to notice switches
    let events = null;                         // the API (below); the screen reader uses its AI model
    let actor = null;                          // the signed-in person (multi-user): their holding groups for the trajectory
    const vision = cfg.ai.vision ? createScreenReader({
      ai: () => events.ai(),
      record: (e) => proxyDb.put('events', { id: newEventId(), ...e }),
      drop: (id) => proxyDb.del('events', id),                      // the shorter copy of an AI answer / terminal output that grew
      log: apiLog,
      // every validated look, with the pictures it compared, goes to the training trajectory of their session
      onLook: (l) => training.look(l.after?.session ?? l.before?.session ?? null, l),
      // pictures taken since the model's previous look show the app it has just named
      // (app, and the window and address too where the row only has the share's generic title)
      // (the recent pictures kept in memory for the AI too, so they agree with the saved rows)
      relabel: async (from, to, seen) => { events?.relabelFrames(from, to, seen); return relabelScreens(proxyDb, from, to, seen); },
    }) : null;
    async function capture(request, st, { noteFrame }) {
      if (!st.recording) return json(409, { error: 'not recording' });
      lastBeat = Date.now();
      const title = shareTitle(request.headers.get('x-al-title'), redactText);   // a token in a tab title isn't kept (redacted before the cap)
      const now = new Date().toISOString();
      const reader = vision && (await events.ai()) ? vision : null;
      if (title !== shown && !reader) {               // (with the screen reader, it names the app itself)
        await proxyDb.put('events', { id: newEventId(), time: now, app: APP, action: shown == null ? 'app_switch' : 'window_focus', window: title });
        shown = title;
      }
      const buf = Buffer.from(await request.arrayBuffer());
      if (!buf.length) return json(200, { ok: true });            // heartbeat
      if (buf.length > MAX_FRAME || buf[0] !== 0xff || buf[1] !== 0xd8) return json(400, { error: 'expected a JPEG picture under 4 MB' });
      const tsv = await ocr(buf);                     // first: the screen reader uses it to notice a change of page
      const text = cleanOcr(tsv, redactText);
      const frameId = Date.now() * 100 + Math.floor(Math.random() * 100);
      // training telemetry: every picture is recorded once for training with its OCR lines (with their boxes) and
      // size, and its image kept (TRAINING_CAPTURE_FRAMES, under its own id) whatever "Keep screenshots" says; the
      // look that reads it refers to it by `obs` (the training store's id, scoped to the recording)
      // Only while the screen reader is reading (an AI model connected, AI_VISION on): steps come only from its looks, so
      // without it a picture kept for training is one no step could ever refer to.
      let meta = null;
      if (training.enabled && st.current && reader) {
        const size = jpegSize(buf), lines = ocrLines(tsv, size ?? {});
        const kept = await training.frame({ session: st.current, id: frameId, time: now, buf, ocr: lines }).catch((e) => { apiLog.warn('training frame not kept', { err: e?.message }); return null; });
        meta = { session: st.current, obs: kept?.obs ?? null, w: size?.w ?? null, h: size?.h ?? null };
      }
      reader?.frame(buf, now, title, text, meta);
      // With the screen reader on, the app and address it last named belong to an earlier picture: this row and picture
      // stay the share's until the reader has looked at them (relabelScreens / relabelFrames). The raw row and the
      // picture kept for profile pictures and sent messages always agree.
      const ev = { id: newEventId(), time: now, app: APP, kind: 'screen', window: title, text };
      noteFrame({ buf, time: now, app: APP, window: title, text });
      if (st.screenshots) {
        await proxyDb.put('frames', { id: frameId, blob: new Blob([buf], { type: 'image/jpeg' }), size: buf.length, time: now });
        ev.frame = frameId;
      }
      await proxyDb.put('events', ev);
      return json(200, { ok: true, text: ev.text.length });
    }
    events = createEventApi({
      db: proxyDb, state, flavour: 'web', kv: proxyDb.kv, crop: cropJpeg, aiDefaults: cfg.ai.defaults, aiClientOptions, aiManaged: cfg.ai.egress.enforce, isRecording: sub ? (id) => { const a = curDb.access(id); return !!a && db.isRecordingSession(a.owner, id); } : null, mayChangeAi: multiUser ? () => als.getStore()?.aiAdmin === true : null, featureOpts: () => ({ screenReader: !!vision }), log: apiLog, notify: sessionNotice, shared: sessionShared, requestId: () => als.getStore()?.trace?.['x-request-id'] ?? null,
      recorder: {
        name: 'web-container',
        async started(st) {
          lastBeat = Date.now(); shown = null; vision?.reset(st?.current ?? null);
          const s = training.enabled && st?.current ? await proxyDb.get('sessions', st.current) : null;
          if (s) await training.begin({ session: s.id, startedAt: s.started_at, sub: sub ?? 'local', name: actor?.name ?? null, holdingGroups: actor?.holdingGroups ?? [] }).catch((e) => apiLog.warn('training trajectory not started', { err: e?.message }));
        },
        async stopped() { shown = null; },
        // after Stop, once the screen reader has read the last pictures: the trajectory, with the stop-time inference.
        // Detached and tracked (training.settled()): the session's finishing chain never waits for the inference or uploads.
        async finished(id, { ended_at: endedAt = null } = {}) { vision?.forget(id); if (training.enabled) training.finalizeLater(id, { endedAt, ai: () => events.ai() }); },
        // after Stop: let the screen reader finish the pictures it still has (bounded; a new recording cancels it)
        // (a new recording resets the reader, which ends the wait at once: what is left belongs to the new session)
        async drain() {
          if (!vision) return;
          let t;
          await Promise.race([vision.flush(), new Promise((r) => { t = setTimeout(r, DRAIN_MAX_MS); t.unref?.(); })]);
          clearTimeout(t);
        },
        async restarted() {},
        async windows() { return []; },
        async storage() { const usage = dirSize(); return { kind: 'server', label: 'the container’s data volume', usage, quota: volumeSize(usage) }; },
        capture,
        sharing: () => Date.now() - lastBeat < 20_000,
        reader: () => vision?.stats() ?? null,
      },
    });
    const rt = {
      sub,
      state,
      vision,
      events,
      touchedAt: Date.now(),
      getLastBeat: () => lastBeat,
      setActor(a) { curDb = db.forActor(a); actor = a; rt.touchedAt = Date.now(); },
    };
    return rt;
  }

  const localRuntime = multiUser ? null : createRuntime(db, null);
  const tenants = new Map();
  if (multiUser) {
    for (const ownerSub of db.recordingOwners()) {
      tenants.set(ownerSub, createRuntime(db.forActor({ sub: ownerSub, name: '', holdingGroups: [], admin: false }), ownerSub));
    }
  }
  const activeRuntimes = () => (multiUser ? [...tenants.values()] : [localRuntime]);
  // the store refuses (409) to delete a session its owner's runtime is still finishing after Stop, whoever asks (the
  // owner, an admin, the retention sweeper)
  db.setFinishingCheck((owner, id) => !!(multiUser ? tenants.get(owner) : localRuntime)?.events.isFinishing(id));
  function runtimeFor(actor) {
    if (!multiUser) return localRuntime;
    let rt = tenants.get(actor.sub);
    if (rt) { rt.setActor(actor); return rt; }
    if (tenants.size >= MAX_TENANTS) {
      let oldestKey = null, oldestAt = Infinity;
      for (const [k, v] of tenants) {
        if (v.state && !v.events.idle()) continue;
        const st = db.forActor({ sub: k, name: '', holdingGroups: [], admin: false }).getState(STATE_DEFAULTS);
        if (st.recording) continue;
        if (v.touchedAt < oldestAt) { oldestAt = v.touchedAt; oldestKey = k; }
      }
      if (oldestKey) tenants.delete(oldestKey);
    }
    rt = createRuntime(db.forActor(actor), actor.sub);
    rt.setActor(actor);
    tenants.set(actor.sub, rt);
    return rt;
  }
  const pruneAll = () => db.pruneAll(new Date(Date.now() - cfg.keepDays * 864e5).toISOString());
  // RETENTION_*: sessions past RETENTION_SESSIONS_DAYS go through the same delete cascade + live push as a person
  // deleting them; training telemetry (trajectories, training frames) is swept by the training pipeline's hook,
  // whenever training data may be held: also after TRAINING_ENABLED was turned off (rows in SQLite, or objects in the
  // training vb of object storage); off, no object storage and nothing in SQLite: nothing to sweep.
  const retention = createRetentionSweeper({ db, retention: cfg.retention, log, notify: sessionNotice,
    training: (x) => (training.enabled || s3 || db.training.hasAny() ? training.sweep(x) : null) });
  // trajectories a restart left open (their recording is over) are finished now; recordings still on finish at their Stop
  training.recover({ isRecording: (who, id) => db.isRecordingSession(who, id), endedAtOf: (id) => db.sessionEndedAt(id) })
    .catch((e) => log.warn('training telemetry: recovery failed (retried at the next start)', { err: e?.message }));

  // The background loops, one tenant at a time: a tenant that fails (its state unreadable, its save refused) is logged
  // and the next one still runs; nothing is left as an unhandled rejection. rts: the runtimes (tests pass their own).
  const each = async (rts, what, fn) => {
    for (const rt of rts) {
      try { await fn(rt); } catch (e) { log.warn(`${what} failed`, { user: rt.sub ?? undefined, err: e }); }
    }
  };
  let saving = null;                                  // the autosave tick still running (the next one is skipped meanwhile)
  let watching = null;                                // the same for the screen share check
  const ticks = {
    // The share lives in a browser tab: if it stops reporting (tab closed, computer asleep), end the session.
    watchdog(rts = activeRuntimes()) {
      if (watching) return watching;
      watching = each(rts, 'the screen share check', async (rt) => {
        const st = await rt.state.get();
        if (st.recording && Date.now() - rt.getLastBeat() > 45_000) {
          log.info('screen share stopped reporting: session ended', { user: rt.sub ?? undefined });
          await rt.events.setRecording('stop').catch((e) => log.warn('ending the session failed', { err: e }));
        }
      }).finally(() => { watching = null; });
      return watching;
    },
    autosave(rts = activeRuntimes()) {
      if (saving) return saving;
      saving = each(rts, 'session autosave', async (rt) => {
        const st = await rt.state.get();
        if (st.recording) await rt.events.snapshot();
      }).finally(() => { saving = null; });
      return saving;
    },
    // engagements while recording (each tenant's pass runs in the background; a failure is logged)
    live: (rts = activeRuntimes()) => each(rts, 'engagements (live)', (rt) => {
      Promise.resolve().then(() => rt.events.live()).catch((e) => log.warn('engagements (live) failed', { user: rt.sub ?? undefined, err: e }));
    }),
  };
  const timers = [
    setInterval(() => { ticks.watchdog(); }, 10_000),
    setInterval(() => { ticks.autosave(); }, 30_000),
    setInterval(() => { ticks.live(); }, LIVE_EVERY_MS),
    setInterval(() => pruneAll().catch((e) => log.warn('pruning old activity failed', { err: e })), 6 * 3600_000),
  ];
  for (const t of timers) t.unref();
  pruneAll().catch((e) => log.warn('pruning old activity failed', { err: e }));
  // retention: now, then every ~6 h (unref'd); with object storage, once its start-up work is done (startObjectStorage),
  // so the first sweep sees the restored sessions
  if (!s3) retention.start();

  // ---------------------------------------------------------------- http
  const HOSTS = new Set(cfg.hosts);
  const send = (res, code, body, type = 'application/json', cache = 'no-store') => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': cache, ...SECURITY }); res.end(body); };
  // the sign-in page brings its own, stricter Content-Security-Policy; everything else gets SECURITY as is
  const reply = (res, r) => { res.writeHead(r.status, { ...r.headers, ...SECURITY, ...(r.headers?.['Content-Security-Policy'] ? { 'Content-Security-Policy': r.headers['Content-Security-Policy'] } : {}) }); res.end(r.body ?? ''); };
  const internalError = (res, requestId) => send(res, 500, JSON.stringify({ error: 'internal server error', requestId }));
  const traceOf = (req, requestId) => {
    const h = { 'x-request-id': requestId };
    for (const k of TRACE_IN) if (typeof req.headers[k] === 'string') h[k] = req.headers[k];
    return traceOnly(h);
  };
  let draining = false, inflight = 0;
  const actorOf = (u) => (multiUser && u ? {
    sub: u.sub,
    name: String(u.name ?? u.sub).slice(0, 120),
    holdingGroups: holdingGroupsOf(u.groups, cfg),
    admin: isAdminUser(u.groups, cfg),
  } : null);
  const accountOf = (u) => (u && multiUser && u.via !== 'bearer'
    ? { name: String(u.name ?? u.sub).slice(0, 120), signOut: auth.mode === 'oidc' ? '/auth/logout' : null, signIn: auth.mode === 'oidc' ? '/auth/login' : null }
    : u?.via === 'basic-session' ? { name: 'Shared password', signOut: '/auth/logout', signIn: '/auth/signin' }   // signed in on the password page
    : null);

  async function route(req, res, ctx, rlog, seen) {
    let gone = false, onGone = null;                             // the client went away (at any time from here on)
    res.once('close', () => { gone = true; onGone?.(); });
    const url = requestTarget(req.url);
    if (!url) return send(res, 400, '{"error":"bad request"}');
    seen.path = url.pathname;
    try {
      // probes: kubelet and the mesh call these by pod IP, without a Host name or credentials
      if (url.pathname === '/healthz' || url.pathname === '/readyz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, '{"error":"method not allowed"}');
        if (url.pathname === '/healthz') return send(res, 200, JSON.stringify({ ok: true, region: cfg.region }));
        const checks = { db: db.ping(), auth: auth.isReady(), ...(s3 ? { s3: await s3Ready(), keys: s3.keysReady(), hydrated: started } : {}), draining };
        const ready = checks.db && checks.auth && (checks.s3 ?? true) && (checks.keys ?? true) && (checks.hydrated ?? true) && !draining;
        return send(res, ready ? 200 : 503, JSON.stringify({ ok: ready, region: cfg.region, checks }));
      }
      const host = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
      if (!HOSTS.has(host)) return send(res, 403, '{"error":"forbidden"}');                 // DNS-rebinding guard
      if (url.pathname === '/auth/logout') {
        // signing out also ends that person's live streams at once (single-user modes: the shared owner's; the
        // other tabs still signed in simply reconnect)
        const who = await auth.authenticate(req).catch(() => null);
        const r = await auth.handle(req, url);
        if (who?.ok && r.status < 400) hub.closeFor(multiUser ? who.user.sub : LOCAL_ACTOR.sub);
        return reply(res, r);
      }
      if (auth.handles(url.pathname)) return reply(res, await auth.handle(req, url));
      if (!(req.method === 'GET' && (PUBLIC_WITH_OIDC.has(url.pathname) || FONT_PATH.test(url.pathname)) && (auth.mode === 'oidc' || auth.mode === 'basic'))) {
        const who = await auth.authenticate(req);
        if (!who.ok) {
          // a browser opening a page goes to the sign-in screen (or sees why it can't get in); API clients get JSON / challenges
          if (req.method === 'GET' && !url.pathname.startsWith('/api/') && /text\/html/.test(req.headers.accept ?? '')) {
            if (who.login) return reply(res, { status: 302, headers: { Location: `/auth/signin?return=${encodeURIComponent(url.pathname + url.search)}`, 'Cache-Control': 'no-store' }, body: '' });
            const page = auth.failurePage(who);
            if (page) return reply(res, page);
          }
          return reply(res, who);
        }
        seen.user = who.user.sub;
        seen.who = who.user;
      }
      if (!started && url.pathname.startsWith('/api/')) await startup;      // object storage start-up still running
      if (url.pathname === '/api/stream') {
        if (req.method !== 'GET') return send(res, 405, '{"error":"method not allowed"}');
        if (draining) return send(res, 503, '{"error":"shutting down"}');
        const liveFor = liveActor(multiUser, actorOf(seen.who));
        if (!liveFor) return send(res, 401, '{"error":"not signed in"}');
        const roles = trainingRights(seen.who).admin ? ['training-admin'] : [];
        if (hub.open(res, liveFor, { roles })) return undefined;                       // stays open until the tab goes
        res.writeHead(429, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '30', ...SECURITY });
        return res.end(JSON.stringify({ error: `too many live connections (at most ${LIVE_PER_PERSON} per person)` }));
      }
      if (trainingAdmin.handles(url.pathname)) {
        const rights = trainingRights(seen.who);
        const who = seen.who?.sub ?? LOCAL_ACTOR.sub;
        if (rights.admin) {
          // a bearer client (API token) may read and export; purges are for people signed in to the viewer
          if (rights.bearer && req.method !== 'GET' && req.method !== 'HEAD') {
            rlog.warn('audit', { event: 'audit', action: 'training.denied', actor: who, reason: 'bearer_write', method: req.method, identity: false, requestId: ctx.request_id });
            return send(res, 403, '{"error":"forbidden"}');
          }
          return await trainingAdmin.handle(req, res, url, { actorSub: who, rights, rlog, requestId: ctx.request_id, draining });
        }
        // everyone else: audited, then exactly the answer any unknown /api route gets (403 without the viewer's
        // header for a write, else 404): nothing tells them this area exists
        rlog.warn('audit', { event: 'audit', action: 'training.denied', actor: who, reason: 'not_training_admin', method: req.method, identity: false, requestId: ctx.request_id });
      }
      if (url.pathname.startsWith('/api/')) {
        // state-changing calls need the viewer's header: a cross-site page can't send it without a CORS preflight we never grant
        if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-sp-viewer'] !== '1') return send(res, 403, '{"error":"forbidden"}');
        const actor = actorOf(seen.who);
        // the deployment's AI model is everyone's: in multi-user mode only admins (OIDC_ADMIN_GROUPS) change, test or probe it,
        // also when no admin group is set (then nobody does); single-user modes (none, basic) are unchanged. The AI
        // service asks again (mayChangeAi, from this request's own person), so this path check isn't the only barrier.
        const scope = als.getStore();
        if (scope) scope.aiAdmin = actor?.admin === true;
        const aiWrite = url.pathname === '/api/ai' && req.method !== 'GET' && req.method !== 'HEAD';
        if (multiUser && aiWrite && !actor?.admin) {
          return send(res, 403, JSON.stringify({ error: 'Only administrators can change deployment AI settings.' }));
        }
        const chunks = []; let n = 0; const max = MAX_BODY[url.pathname] ?? 64 * 1024;
        for await (const c of req) { n += c.length; if (n > max) return send(res, 413, '{"error":"too large"}'); chunks.push(c); }
        const headers = Object.entries(req.headers).filter(([k]) => !/^(host|connection|content-length|transfer-encoding|keep-alive|upgrade)$/i.test(k));
        const request = new Request(url, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
        const rt = runtimeFor(actor);
        const delId = req.method === 'DELETE' ? url.pathname.match(/^\/api\/sessions\/([\w-]+)$/)?.[1] : null;
        const delVb = delId ? db.vbOf(delId) : undefined;            // for the audit line only (taken before it goes)
        const r = await rt.events.api(request);
        if (r.status === 500) {                                    // the shared API's own message stays in the log
          rlog.error('api error', { path: url.pathname, detail: (await r.text().catch(() => '')).slice(0, 2000) });
          return internalError(res, ctx.request_id);
        }
        if (multiUser && aiWrite && r.status === 200) {
          for (const other of tenants.values()) if (other !== rt) other.events.reloadAi();
        }
        const delMatch = req.method === 'DELETE' && r.status === 200 && url.pathname.match(/^\/api\/sessions\/([\w-]+)$/);
        if (delMatch) {
          const bodyText = await r.text();
          let parsed = null; try { parsed = JSON.parse(bodyText); } catch { /* counts unknown */ }
          const d = parsed?.deleted ?? {};
          rlog.info('audit', { event: 'audit', action: 'session.delete', actor: seen.who?.sub ?? LOCAL_ACTOR.sub, session: delMatch[1], vb: delVb,
            counts: { events: Number(d.events) || 0, frames: Number(d.frames) || 0 } });
          return send(res, 200, bodyText);
        }
        const shareMatch = req.method === 'POST' && r.status === 200 && url.pathname.match(/^\/api\/sessions\/([\w-]+)\/sharing$/);
        if (shareMatch) {
          const bodyText = await r.text();
          let parsed = null; try { parsed = JSON.parse(bodyText); } catch {}
          rlog.info('session_sharing_updated', { user: actor?.sub, session: shareMatch[1], visibility: parsed?.visibility, shared_groups: parsed?.shared_groups });
          return send(res, 200, bodyText);
        }
        // The signed-in person, for the viewer's account badge: only where people sign in as themselves
        // (oidc, proxy). Other modes and the other flavours never send it, so their UI is unchanged.
        // Training telemetry on: status.training carries the start menu's notice (data the other flavours never send).
        // Training data admins: account.trainingAdmin (+ trainingIdentity) shows them the Training data view; no one
        // else is ever sent the keys (so the view's DOM is never built for them).
        let account = accountOf(seen.who);
        const tr = url.pathname === '/api/status' ? trainingRights(seen.who) : null;
        if (tr?.admin && !tr.bearer) account = { ...(account ?? {}), trainingAdmin: true, ...(tr.identity ? { trainingIdentity: true } : {}) };
        if ((account || training.enabled) && url.pathname === '/api/status' && req.method === 'GET' && r.status === 200) {
          const st = await r.json().catch(() => null);
          if (st && typeof st === 'object') {
            return send(res, 200, JSON.stringify({ ...st, ...(account ? { account } : {}), ...(training.enabled ? { training: { enabled: true, notice: TRAINING_NOTICE } } : {}) }));
          }
        }
        if (multiUser && actor && url.pathname === '/api/sessions' && req.method === 'GET' && r.status === 200) {
          const st = await r.json().catch(() => null);
          if (st && typeof st === 'object') return send(res, 200, JSON.stringify({ ...st, sharing: { groups: actor.holdingGroups, admin: actor.admin } }));
        }
        if (s3 && url.pathname === '/api/settings' && req.method === 'GET' && r.status === 200) {
          const st = await r.json().catch(() => null);
          if (st && typeof st === 'object') return send(res, 200, JSON.stringify({ ...st, s3: { bucket: cfg.s3.bucket, region: cfg.s3.region, provider: s3.provider, label: s3.label } }));
        }
        res.writeHead(r.status, { ...Object.fromEntries(r.headers), ...SECURITY });
        if (!r.body) return res.end();
        const reader = r.body.getReader();                       // stream (Ask AI sends its steps as they happen)
        onGone = () => reader.cancel().catch(() => {});          // stops the model call and frees the Ask AI slot
        if (gone) return void onGone();                          // it left before the API answered
        for (;;) { const { value, done } = await reader.read(); if (done) break; res.write(value); }
        return res.end();
      }
      const st = STATIC[url.pathname];
      // the app shell (no activity data): always revalidated, but the installable app may keep it for offline use
      if (st && req.method === 'GET') return send(res, 200, fs.readFileSync(path.join(VIEWER, st[0])), st[1], 'no-cache');
      const fm = req.method === 'GET' && url.pathname.match(FONT_PATH);
      if (fm) {
        const fp = path.join(VIEWER, 'fonts', fm[1]);
        if (fs.existsSync(fp)) return send(res, 200, fs.readFileSync(fp), 'font/woff2');
      }
      send(res, 404, '{"error":"not found"}');
    } catch (e) {
      rlog.error('request failed', { err: e, method: req.method, path: url.pathname });
      if (!res.headersSent) internalError(res, ctx.request_id);
      else res.destroy();
    }
  }

  const server = http.createServer((req, res) => {
    const ctx = requestContext(req.headers);
    const rlog = log.child(ctx);
    const t0 = process.hrtime.bigint();
    const seen = { path: null, user: null };
    inflight++;
    res.setHeader('X-Request-Id', ctx.request_id);
    if (draining) res.setHeader('Connection', 'close');
    res.on('close', () => {
      inflight--;
      const level = res.statusCode >= 500 ? 'error' : QUIET.has(seen.path) ? 'debug' : 'info';
      rlog[level]('request', { method: req.method, path: seen.path?.slice(0, 200), status: res.statusCode,
        duration_ms: Math.round(Number(process.hrtime.bigint() - t0) / 1e4) / 100, user: seen.user ?? undefined, aborted: !res.writableFinished || undefined });
    });
    als.run({ log: rlog, trace: traceOf(req, ctx.request_id) }, () => route(req, res, ctx, rlog, seen))
      .catch((e) => { rlog.error('request failed', { err: e }); if (!res.headersSent) internalError(res, ctx.request_id); else res.destroy(); });
  });
  server.keepAliveTimeout = 65_000;          // longer than the mesh's idle timeout, so Envoy never reuses a closed socket
  server.headersTimeout = 66_000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(cfg.port, cfg.host, () => { server.off('error', reject); resolve(); }); });
  const port = server.address().port;
  log.info('listening', { url: `http://localhost:${port}/`, bind: cfg.host, port, data: cfg.dataDir, region: cfg.region, auth: auth.mode, multi_user: multiUser,
    s3_bucket: cfg.s3?.bucket ?? null, ocr: OCR, screen_reader: !!cfg.ai.vision, ai_model: cfg.ai.defaults?.model || null, ai_host: cfg.ai.defaults ? (() => { try { return new URL(cfg.ai.defaults.baseUrl).host; } catch { return null; } })() : null,
    ai_egress: cfg.ai.egress.enforce ? (cfg.ai.egress.allowExternal ? 'any host' : cfg.ai.egress.allowedHosts.length ? 'allow-list' : 'internal only') : 'not enforced' });

  // ---------------------------------------------------------------- object storage start-up (after listen)
  // the legacy migration (once: a done marker in SQLite and, sealed, in object storage; S3_MIGRATE_LEGACY=1 runs it
  // again on purpose), deletes that weren't confirmed before the restart, then hydration; each step's failure is logged
  // and the next one still runs. /readyz turns ready when all are done.
  async function startObjectStorage() {
    const t0 = Date.now();
    try {
      const mig = await db.migrateLegacyS3({ force: cfg.s3.migrateLegacy === true });
      if (!mig.ran) log.debug('legacy object storage migration already done', { done_at: mig.done_at ?? undefined });
      else if (!mig.done_at) log.warn('legacy object storage migration not finished: what failed is retried at the next start', { failed: mig.failed });
    } catch (e) {
      log.error('legacy object storage migration failed at startup; it is retried at the next start', { err: e?.message });
    }
    try { await db.retrySessionDeletes({ all: true }); } catch (e) { log.warn('object storage deletes could not be retried at startup (retried at the next sweep)', { err: e?.message }); }
    try {
      const h = await db.hydrateFromS3();
      log.info('object storage hydrated', { provider: s3.provider, bucket: cfg.s3.bucket, region: cfg.s3.region, restored: h.loaded, skipped: h.skipped, deleted: h.deleted, took_ms: Date.now() - t0 });
    } catch (e) {
      log.warn('object storage hydration failed at startup; continuing with local SQLite', { err: e?.message, took_ms: Date.now() - t0 });
    }
  }
  if (s3) {
    startup = startObjectStorage().catch((e) => log.error('object storage start-up failed', { err: e?.message })).finally(() => {
      started = true;
      if (!draining) retention.start();
    });
  }

  // ---------------------------------------------------------------- graceful shutdown
  // The grace period is shared out, so nothing slow (a request, a model call, one person's build) takes everyone's time:
  //   requests in flight                                     until `saveFrom`
  //   every person's screen reader and recording, at once    until `readUntil`, then each recording is saved
  //   refreshes and builds after Stop, waited for once       until `tailFrom`
  //   trajectories, the retention sweep, object storage      until `deadline`
  // Timed with performance.now(): a clock correction (NTP, a resumed VM) can't cut the time for saving short or stretch it.
  let stopping = null;
  function shutdown(signal = 'shutdown') {
    stopping ??= (async () => {
      draining = true;
      hub.closeAll();                     // live streams would otherwise hold the drain open for the whole grace period
      trainingAdmin.abortAll();           // so would exports (resumable from their last next_cursor)
      const grace = cfg.shutdownGraceMs, deadline = performance.now() + grace;
      const tailFrom = deadline - Math.min(5_000, grace / 4), readUntil = tailFrom - Math.min(1_000, grace / 10), saveFrom = tailFrom - Math.min(5_000, grace / 4);
      const left = (until) => Math.max(0, until - performance.now());
      const within = (p, until) => Promise.race([p.then(() => true, () => true), sleep(left(until)).then(() => false)]);   // false: not in time
      log.info('shutting down: draining', { signal, inflight, grace_ms: grace });
      for (const t of timers) clearInterval(t);
      retention.stop();
      if (drainDelayMs > 0) await sleep(Math.min(drainDelayMs, grace));
      const closed = new Promise((r) => server.close(() => r()));
      server.closeIdleConnections();
      while (inflight > 0 && performance.now() < saveFrom) await sleep(25);
      if (inflight > 0) log.warn('shutdown: the time for requests is over: closing open connections', { inflight });
      server.closeAllConnections();
      await within(closed, Math.min(performance.now() + 1000, readUntil));
      auth.close();
      if (!started && !(await within(startup, saveFrom))) log.warn('shutdown: object storage start-up did not finish in time (it runs again at the next start)');
      const rts = activeRuntimes();
      await Promise.all(rts.map(async (rt) => {
        if (rt.vision && !(await within(rt.vision.flush(), readUntil))) {
          log.warn('shutdown: screen reader did not finish in time', { user: rt.sub ?? undefined, queued_pictures: rt.vision.stats().queued });
          rt.vision.reset();
        }
        const saved = rt.state.get().then((st) => st.recording && rt.events.snapshot()).catch((e) => log.error('saving the recording session failed', { err: e }));
        if (!(await within(saved, tailFrom))) log.warn('shutdown: the recording session was not saved in time', { user: rt.sub ?? undefined });
      }));
      const refreshed = await Promise.all(rts.map((rt) => within(rt.events.finished(), tailFrom)));
      rts.forEach((rt, i) => { if (!refreshed[i]) log.warn('shutdown: the stopped session was not refreshed in time', { user: rt.sub ?? undefined }); });
      // engagements and summaries written after Stop (or asked for): saved before the database closes
      if (!(await within(Promise.all(rts.map((rt) => rt.events.builds())), tailFrom))) {
        log.warn('shutdown: a summary or engagements build did not finish in time', { builds: rts.reduce((n, rt) => n + rt.events.activeBuilds(), 0) });
      }
      const [trained, swept, synced] = await Promise.all([within(training.settled(), deadline), within(retention.idle(), deadline), s3 ? within(db.flushS3(), deadline) : true]);
      if (!trained) log.warn('shutdown: training trajectories did not finish in time (finished at the next start)');
      if (!swept) log.warn('shutdown: the retention sweep did not finish in time');
      // (once more: the trajectories and the sweep may have queued copies meanwhile)
      if (s3 && !(synced && await within(db.flushS3(), deadline))) log.warn('shutdown: object storage sync did not finish in time');
      try { db.close(); } catch (e) { log.error('closing the database failed', { err: e }); }
      log.info('shutdown complete', { signal });
    })();
    return stopping;
  }

  // runtimeOf(sub): a person's event API (single-user: the one), for tests and diagnostics; not reachable over HTTP
  // retention: the sweeper (sweep(), idle(), setTrainingHook()), for tests and the training telemetry slice
  // trainingAdmin: the training data admin (stats(): exports running, trajectories read), for tests
  // started: resolves once the object storage start-up work is done (at once without object storage), for tests
  // ticks: the background loops' bodies (watchdog, autosave, live), each optionally given the runtimes: for tests
  return { server, port, shutdown, auth, retention, training, trainingAdmin, ticks, isDraining: () => draining, started: startup.then(() => undefined),
    runtimeOf: (sub) => (multiUser ? tenants.get(sub) : localRuntime)?.events ?? null };
}

// ---------------------------------------------------------------- `node web/server.mjs`
async function main() {
  let cfg;
  try { cfg = loadConfig(); } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    createLogger().error('invalid configuration', { problems: e.problems });
    process.exit(1);
  }
  const log = createLogger({ region: cfg.region, level: cfg.logLevel });
  process.on('unhandledRejection', (e) => log.error('unhandled promise rejection', { err: e }));
  process.on('uncaughtException', (e) => { log.error('uncaught exception', { err: e }); process.exit(1); });
  let app;
  try { app = await startServer(cfg, { log }); } catch (e) { log.error('could not start', { err: e }); process.exit(1); }
  const stop = (signal) => app.shutdown(signal).then(() => process.exit(0), (e) => { log.error('shutdown failed', { err: e }); process.exit(1); });
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
