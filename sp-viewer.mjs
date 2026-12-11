#!/usr/bin/env node
// screenpipe activity log — a small local web UI over screenpipe's REST API.
//
//   node sp-viewer.mjs            -> http://localhost:3040  (run on Windows, next to screenpipe)
//   node sp-viewer.mjs --demo     -> same UI with synthetic data; needs no screenpipe/Ollama
//
// Binds 127.0.0.1 only. The screenpipe API token stays in this process.
// Env: SCREENPIPE_URL (http://localhost:3030), SCREENPIPE_API_KEY (else fetched via npx),
//      OLLAMA_URL (http://localhost:11434), SP_VIEWER_PORT (3040)

import http from 'node:http';
import { readFile, writeFile, rename, mkdir, unlink, readdir, copyFile, cp, rm } from 'node:fs/promises';
import { execSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createStore, cleanName, validId, fileBase, shareable } from './sessions.mjs';
import { createClaudeWatcher } from './appwatch.mjs';
import { createAiService, withProcessing, LIVE_EVERY_MS } from './ai-service.mjs';
import { featuresFor } from './features.mjs';
import { actionLines, engagementLines, screenHits, since } from './ask-agent.mjs';
import { platformKeys } from './engage.mjs';
import { createScreenSource, createRecorderHealth, mergeCaptures } from './sp-support.mjs';
import { cropJpeg } from './crop.mjs';
import { toActions, isSelf, cleanScreenText, isSecretField, attributeTyping, hideUnseenTyping, joinTypingChunks } from './actions.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEMO = process.argv.includes('--demo');
const SP = process.env.SCREENPIPE_URL ?? 'http://localhost:3030';
const PORT = Number(process.env.SP_VIEWER_PORT ?? 3040);
const IS_WINDOWS = process.platform === 'win32';
const MAX_TEXT = 1500;

const demo = DEMO ? await import('./viewer/demo-data.mjs') : null;
// ---------------------------------------------------------------- settings
// viewer-settings.json next to the app: { sessionsDir }. Default sessions folder: ./sessions
// (demo mode: ./sessions-demo so demo data never mixes in; SP_SESSIONS_DIR overrides the default).
// SP_APP_DATA: where personal data lives (the installed Windows app points it at
// Documents\Activity Log so it survives upgrades/uninstall). Default: next to this file.
const APP_DATA = process.env.SP_APP_DATA ?? HERE;
const SETTINGS_FILE = process.env.SP_SETTINGS_FILE ?? path.join(APP_DATA, DEMO ? 'viewer-settings-demo.json' : 'viewer-settings.json');
const DEFAULT_SESSIONS_DIR = process.env.SP_SESSIONS_DIR ?? path.join(APP_DATA, DEMO ? 'sessions-demo' : 'sessions');
const FLAVOUR = process.env.SP_FLAVOUR ?? 'dev';               // which build this is (features.mjs)
let settings = {};
try { settings = JSON.parse(await readFile(SETTINGS_FILE, 'utf8')); } catch {}
let sessions = createStore(settings.sessionsDir || DEFAULT_SESSIONS_DIR);
async function saveSettings(next) {
  settings = { ...settings, ...next };
  await writeFile(SETTINGS_FILE + '.tmp', JSON.stringify(settings, null, 2)); await rename(SETTINGS_FILE + '.tmp', SETTINGS_FILE);
}
// Check a folder can hold sessions: absolute, creatable, writable.
async function checkFolder(dir) {
  if (typeof dir !== 'string' || !dir.trim() || dir.length > 400) throw Object.assign(new Error('enter a folder path'), { status: 400 });
  dir = path.resolve(dir.trim());
  if (!path.isAbsolute(dir) || /[\0<>"|?*]/.test(dir.replace(/^[a-zA-Z]:/, ''))) throw Object.assign(new Error('not a valid folder path'), { status: 400 });
  try {
    await mkdir(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    await writeFile(probe, 'ok'); await unlink(probe);
  } catch (e) { throw Object.assign(new Error(`can't write to that folder (${e.code ?? e.message})`), { status: 400 }); }
  return dir;
}
// Move a store's session files (.json/.txt) into another folder; works across drives.
async function moveSessions(fromDir, toDir) {
  let n = 0;
  for (const f of await readdir(fromDir).catch(() => [])) {
    if (/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(-\d+)?\.frames$/.test(f)) {        // saved screenshots folder
      const src = path.join(fromDir, f), dst = path.join(toDir, f);
      try { await rename(src, dst); } catch { await cp(src, dst, { recursive: true }); await rm(src, { recursive: true, force: true }); }
      continue;
    }
    if (!/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}.*\.(json|txt)$/.test(f) && f !== '.current') continue;
    const src = path.join(fromDir, f), dst = path.join(toDir, f);
    try { await rename(src, dst); } catch { await copyFile(src, dst); await unlink(src); }
    if (f.endsWith('.json')) n++;
  }
  return n;
}
// Native "choose folder" dialog on this PC (Windows only): returns a path or null if cancelled.
function pickFolder(start) {
  if (!IS_WINDOWS) return Promise.reject(Object.assign(new Error('folder picker is only available on Windows'), { status: 501 }));
  return new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'pick-folder.ps1'), '-Start', String(start ?? '').slice(0, 400)]);
    let out = '', err = '';
    p.stdout.setEncoding('utf8'); p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code && !out ? reject(new Error(err.trim().split('\n')[0] || `picker exited ${code}`)) : resolve(out.trim() || null)));
  });
}

// ---------------------------------------------------------------- screenpipe
let token = process.env.SCREENPIPE_API_KEY ?? null;
function getToken() {
  if (token) return token;
  try {
    token = execSync('npx -y screenpipe@latest auth token', {
      env: { ...process.env, SCREENPIPE_NO_REMINDERS: '1' }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000,
    }).toString().trim().split(/\r?\n/).pop().trim() || null;
  } catch { token = null; }
  return token;
}

// screenpipe's /search admits only a few requests at once ("route-wide admission is full" -> 503).
// Run at most 2 at a time from here and retry a 503 with a short backoff.
let spActive = 0; const spQueue = [];
const spSlot = () => (spActive < 2 ? (spActive++, Promise.resolve()) : new Promise((r) => spQueue.push(r)));
const spFree = () => { const n = spQueue.shift(); if (n) n(); else spActive--; };
async function sp(p, { timeout = 8000 } = {}) {
  for (let attempt = 0; ; attempt++) {
    await spSlot();
    let r;
    try { r = await fetch(`${SP}${p}`, { headers: { Authorization: `Bearer ${getToken()}` }, signal: AbortSignal.timeout(timeout) }); }
    finally { spFree(); }
    if (r.status === 401 || r.status === 403) token = null;           // token rotated: refetch next time
    if (r.status === 503 && attempt < 3) { await new Promise((res) => setTimeout(res, 300 * (attempt + 1))); continue; }
    if (!r.ok) throw Object.assign(new Error(`screenpipe ${r.status} on ${p.split('?')[0]}`), { status: r.status });
    return r;
  }
}

const clean = (s) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);

// One flat, newest-first event list for [start, end].
// Focus mode: screenpipe still records input events (app switches, clicks, window titles)
// for every app, so the viewer enforces the include list too. Same rule as screenpipe's
// --included-windows: case-insensitive "contains" on the app name OR the window title.
const matchesOnly = (only, app, win) => !only?.length ||
  only.some((o) => { o = o.toLowerCase(); return (app ?? '').toLowerCase().includes(o) || (win ?? '').toLowerCase().includes(o); });

// Text typed into password / PIN / one-time-code fields never leaves this process.
const redactInput = (e) => (e.kind === 'input' && e.text && isSecretField(e) ? { ...e, text: '[redacted]' } : e);

async function feed({ start, end, limit, query, only }) {
  if (demo) return demo.events(start, end, limit, query).filter((e) => !isSelf(e, PORT))
    .map((e) => (e.kind === 'screen' ? { ...e, text: clean(cleanScreenText(e.text, e.app)) } : redactInput(e)));
  const q = (ct) => {
    const p = new URLSearchParams({ content_type: ct, limit: String(limit), start_time: start, end_time: end });
    if (query) p.set('q', query);
    return p;
  };
  const [all, input] = await Promise.all([
    sp(`/search?${q('all')}`).then((r) => r.json()),
    sp(`/search?${q('input')}`).then((r) => r.json()).catch(() => ({ data: [] })),
  ]);
  const events = [];
  const rawScreen = new Map();                     // id -> full screen text, for the "was it on screen?" check
  const seenFrames = new Set();
  for (const { type, content: c } of all.data ?? []) {
    if (type === 'Audio') {
      const device = c.device_name ?? '';
      events.push({ id: `a${c.chunk_id ?? ''}-${c.timestamp}-${device}`, kind: 'audio', time: c.timestamp,
        device, text: clean(c.transcription), speaker: c.speaker?.name || undefined,
        direction: /output/i.test(`${device} ${c.device_type ?? ''}`) ? 'heard' : 'said' });
      continue;
    }
    const fid = c.frame_id ?? c.id;                // OCR + UI hits for one frame are the same capture
    if (fid != null && seenFrames.has(fid)) continue;
    if (fid != null) seenFrames.add(fid);
    rawScreen.set(`f${fid}`, c.text ?? '');
    events.push({ id: `f${fid}`, kind: 'screen', time: c.timestamp, app: c.app_name, window: c.window_name,
      url: c.browser_url || undefined, text: clean(cleanScreenText(c.text, c.app_name)), frame: c.frame_name || c.file_path ? fid : undefined });
  }
  // screenpipe flushes typed text on every short pause ("cat" + "s\n"): join the pieces first,
  // using the raw text so spaces / Tab / Enter between pieces still count.
  const inputs = joinTypingChunks((input.data ?? []).map(({ content: c }) => ({ id: `i${c.id}`, kind: 'input', time: c.timestamp,
    app: c.app_name, window: c.window_title, action: c.event_type, raw: c.text_content ?? '', element: clean(c.element_name),
    role: c.element_role || undefined, url: c.browser_url || undefined,
    keyCode: c.key_code ?? undefined, mods: c.modifiers ?? undefined })));
  for (const { raw, ...e } of inputs) {
    // Bare `key` rows are shortcuts (Ctrl+L etc.), and Tab/Enter-only flushes carry no text.
    if (/^(text|key)$/i.test(e.action ?? '') && !raw.trim()) continue;
    const { keyCode, mods, ...rest } = e;
    events.push({ ...rest, text: clean(raw) });
  }
  // Claude desktop: chat switches and messages read by watch-claude.ps1 (screenpipe sees no text there)
  if (claudeWatch) events.push(...await claudeWatch.events(start, end).catch(() => []));
  events.sort((a, b) => new Date(b.time) - new Date(a.time));
  // Typed-text rows arrive without app/window/field: borrow them from neighbouring rows first,
  // otherwise the focus-mode filter below drops all typing.
  // Then hide typed text that never appeared on screen (password boxes show dots).
  const attributed = hideUnseenTyping(attributeTyping(events), (e) => rawScreen.get(e.id) ?? e.text);
  events.length = 0; events.push(...attributed);
  // Never log the viewer itself (watching your own log would feed the log), and in focus mode
  // keep only the included apps (audio isn't tied to an app, so it goes too).
  // A switch to an app that isn't recorded is kept as an anonymous "away" marker (no app, no
  // title), so the log shows focus leaving and coming back without saying where it went.
  const inScope = (e) => !only?.length || (e.kind !== 'audio' && matchesOnly(only, e.app, e.window));
  const kept = events.filter((e) => !isSelf(e, PORT)).flatMap((e) => (inScope(e) ? [redactInput(e)]
    : e.kind === 'input' && /^app_switch$/i.test(e.action ?? '') ? [{ id: e.id, kind: 'input', time: e.time, action: 'app_switch', away: true }] : []));
  events.length = 0; events.push(...kept);
  // The two queries are truncated independently. If one hit its limit, events older than its
  // oldest row would be one-sided, so cut both at the later of the truncation points; the
  // client's "load earlier" continues from there.
  const cut = [all.data, input.data].filter((d) => (d?.length ?? 0) >= limit)
    .map((d) => Math.min(...d.map((x) => Date.parse(x.content.timestamp))));
  // `truncatedAt` (ms) = how far back this answer really reaches. Callers page from there, NOT
  // from the oldest returned event: in focus mode most raw rows (other apps) are filtered out,
  // so the returned list can be short or empty while older data still exists.
  if (cut.length) { const c = Math.max(...cut); const out = events.filter((e) => Date.parse(e.time) >= c); out.truncatedAt = c; return out; }
  events.truncatedAt = null;
  return events;
}

// focus-apps.txt: the app list offered for "focus" recording (see start-screenpipe.ps1)
const readFocusList = () => readFile(path.join(HERE, 'focus-apps.txt'), 'utf8')
  .then((s) => s.split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean)).catch(() => []);

// Save the picker's choice as the focus list, keeping the file's comment lines.
// Include patterns: app names ("chrome") or window titles ("ha - hands up - Notepad"). They end up
// on a cmd.exe command line (npx.cmd) inside quotes and in focus-apps.txt, so no quotes, %, ^, `,
// commas (list separator), # (comment) or "::" (screenpipe's App::Title scoping).
const validPattern = (a) => typeof a === 'string' && a.trim() === a && a.length >= 2 && a.length <= 120
  && !/[",#%^`\r\n\t]|::/.test(a);
async function saveFocusList(apps) {
  const file = path.join(HERE, 'focus-apps.txt');
  const old = await readFile(file, 'utf8').catch(() => '');
  const comments = old.split(/\r?\n/).filter((l) => /^\s*#/.test(l));
  await writeFile(file + '.tmp', [...comments, ...apps].join('\r\n') + '\r\n');
  await rename(file + '.tmp', file);
}

// Open application windows for the picker (list-windows.ps1: titles, icons, thumbnails in memory).
function listWindows() {
  if (demo) return Promise.resolve(demo.windows());
  if (!IS_WINDOWS) return Promise.reject(Object.assign(new Error('the window list is only available on Windows'), { status: 501 }));
  return new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'list-windows.ps1')], { windowsHide: true });
    let out = '', err = '';
    const t = setTimeout(() => { p.kill(); reject(new Error('listing windows timed out')); }, 20_000);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => {
      clearTimeout(t);
      if (code !== 0) return reject(new Error(err.trim().split('\n').pop() || `list-windows.ps1 exited ${code}`));
      try {
        const list = JSON.parse(out.replace(/^\uFEFF/, '').trim() || '[]');
        // A browser window currently showing this viewer is still listed (recording follows the
        // app, so you must be able to pick Chrome); the recorder skips the viewer tab itself.
        resolve(list.map((w) => ({ ...w, self: isSelf({ window: w.title }, PORT) || undefined,
          icon: w.icon ? `data:image/png;base64,${w.icon}` : null, thumb: w.thumb ? `data:image/jpeg;base64,${w.thumb}` : null })));
      } catch (e) { reject(new Error('could not read the window list')); }
    });
  });
}

// What the recorder is actually configured with: screenpipe persists its settings in store.bin.
const DATA_DIR = path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.screenpipe');
const readActiveSettings = () => readFile(path.join(DATA_DIR, 'store.bin'), 'utf8')
  .then((s) => { const st = JSON.parse(s).settings ?? {}; return { only: st.includedWindows ?? [], audio_off: !!st.disableAudio, typing: st.disableKeyboardCapture === false }; })
  .catch(() => ({ only: [], audio_off: false, typing: false }));

let busy = null;   // 'start' | 'stop' while a recorder action is running

async function status() {
  // processing: what is still being finished after Stop (here: engagements + summary), null when idle; same shape as event-api.mjs
  if (demo) return { ...(await demoStatus()), demo: true, ...demo.status(), busy, last_capture: new Date().toISOString(), audio: 'ok', session: await currentSessionMeta(), processing: await svc.processing() };
  const [focus, active] = await Promise.all([readFocusList(), readActiveSettings()]);
  let h = null;
  try { h = await fetch(`${SP}/health`, { signal: AbortSignal.timeout(2500) }).then((r) => r.json()); } catch {}
  return {
    demo: false, can_control: IS_WINDOWS, features: await svc.features(), ai: await svc.aiStatus(),
    recording: !!h && h.status !== 'unhealthy' && h.frame_status === 'ok',
    reachable: !!h, last_capture: h?.last_frame_timestamp ?? null, audio: h?.audio_status ?? null,
    session: await currentSessionMeta(),
    focus,                       // configured focus list (offered in the Start menu)
    active,                      // what the recorder is set to: { only: [...apps] | [], audio_off }
    busy,
    processing: await svc.processing(),
  };
}

// Start/stop the recorder via the scripts next to this file (Windows only).
// mode: 'all' | 'focus'. Do NOT spawn PowerShell with `detached: true`: on Windows that
// (DETACHED_PROCESS) makes powershell.exe exit 0 without running the script. It isn't needed
// either: the script launches the recorder via Start-Process, and libuv's job object allows
// silent breakaway, so the recorder outlives the viewer (verified 2026-12-03).
// Run one of the recorder scripts in PowerShell. Do NOT spawn with `detached: true`: on Windows
// that makes powershell.exe exit 0 without running the script. A plain spawn works, and the
// recorder (launched via Start-Process) still outlives this server.
function runScript(name, args = []) {
  const script = path.join(HERE, name);
  return new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], { stdio: 'ignore', windowsHide: true });
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${name} exited with code ${code}`))));
  });
}
const spUp = (ms = 1000) => fetch(`${SP}/health`, { signal: AbortSignal.timeout(ms) }).then(() => true).catch(() => false);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// action: start | stop | restart (= stop, then start with a new selection: used to add or
// remove windows mid-recording; screenpipe can't change its include list while running).
// mode: 'all' | 'focus'. apps: include patterns (app names or window titles) -> focus-apps.txt.
async function recorder(action, mode = 'all', typing = false, apps = null, name = '', screenshots = false) {
  if (busy) throw Object.assign(new Error(`already ${busy === 'stop' ? 'stopping' : 'starting'}`), { status: 409 });
  busy = action;
  try {
    // Capture the running session's actions while the recorder's API is still up.
    if (action === 'stop' || action === 'restart') await snapshotSession({ final: action === 'stop', apps }).catch((e) => console.error('session save:', e.message));
    const r = await runRecorder(action, mode, typing, apps);
    if (action === 'start') await beginSession({ name, typing, screenshots, apps: mode === 'focus' ? (apps ?? await readFocusList()) : [] });
    return r;
  } finally { busy = null; }
}
async function runRecorder(action, mode, typing, apps) {
  {
    if (demo) { await sleep(800); return demo.setRecording(action !== 'stop', mode, apps); }
    if (!IS_WINDOWS) throw new Error('recording can only be controlled from Windows');
    if (action !== 'stop' && apps?.length) await saveFocusList(apps);
    if (action === 'stop' || action === 'restart') {
      await runScript('stop-screenpipe.ps1');
      let down = false;
      for (let i = 0; i < 20 && !(down = !(await spUp())); i++) await sleep(500);
      if (!down) throw new Error('recorder is still running after stop');
      if (action === 'stop') return true;
      await sleep(1500);                                   // let the process exit fully before restarting
    }
    const args = [];
    if (mode === 'focus') {
      // the script reads focus-apps.txt itself: titles can contain characters that don't survive
      // a comma-joined command-line argument
      if (!(await readFocusList()).length) throw new Error('nothing selected to record');
    } else args.push('-AllApps');
    if (typing) args.push('-RecordTyping');
    await runScript('start-screenpipe.ps1', args);
    return true;
  }
}

// ---------------------------------------------------------------- sessions
// Each Start creates a session (id = local start date-time, optional name). Its sanitised action
// list is written to sessions/<id>[_name].json + .txt every 30 s while recording, when the window
// selection changes, and once more on Stop. A session started outside the viewer (script, or the
// viewer was restarted) is picked up by `.current` or created on first status poll.
async function currentSessionMeta() {
  const id = await sessions.getCurrent();
  const s = id && await sessions.get(id).catch(() => null);
  return s ? { id: s.id, name: s.name, started_at: s.started_at } : null;
}
async function beginSession({ name = '', typing = false, apps = [], screenshots = false }) {
  const prev = await sessions.getCurrent();
  if (prev) await snapshotSession({ final: true }).catch(() => {});
  const now = new Date();
  const s = { format: 'activity-log-session', version: 2, id: await sessions.freeId(now), name: cleanName(name),
    started_at: now.toISOString(), ended_at: null, scope: apps.length ? { only_apps: apps } : 'all apps', typing, screenshots: screenshots === true, actions: [] };
  await sessions.save(s);
  await sessions.setCurrent(s.id);
  return s;
}
// One writer at a time per sessions folder: autosaves and the AI's engagement updates never overwrite each other.
let sessionLock = Promise.resolve();
function locked(fn) { const p = sessionLock.then(fn, fn); sessionLock = p.catch(() => {}); return p; }
let snapshotting = null;
async function snapshotSession({ final = false, apps = null } = {}) {
  if (snapshotting) await snapshotting.catch(() => {});
  snapshotting = locked(async () => {
    const id = await sessions.getCurrent();
    if (!id) return null;
    const s = await sessions.get(id);
    if (!s) { await sessions.setCurrent(null); return null; }
    const end = new Date().toISOString();
    try {
      // the scope that was active during this session (focus list) filters the actions
      const only = s.scope?.only_apps ?? [];
      s.actions = await actions({ start: s.started_at, end, only });
      if (s.screenshots) await saveCaptures(s, end).catch((e) => console.error('session screenshots:', e.message));
    } catch (e) { if (!final) throw e; }          // recorder already gone: keep the last snapshot
    if (apps?.length) {                            // window selection changed mid-session
      const prevApps = s.scope?.only_apps ?? [];
      s.scope = { only_apps: [...new Set([...prevApps, ...apps])] };
      s.changes = [...(s.changes ?? []), { time: end, only_apps: apps }];
    }
    if (final) { s.ended_at = end; await sessions.setCurrent(null); }
    const saved = await sessions.save(s);
    if (final) svc.stopped(s.id).catch(() => {});       // engagements + summary, in the background
    return saved;
  });
  try { return await snapshotting; } finally { snapshotting = null; }
}
// "Keep screenshots": copy the session's screen captures out of screenpipe into
// <sessions>/<id>.frames/ so they can be reviewed after recording stops (or after screenpipe
// deletes old data). Near-identical captures (same window, same text, < 60 s apart) are skipped.
const MAX_SAVED_CAPTURES = 3000;
async function saveCaptures(s, end) {
  s.captures ??= [];
  const only = s.scope?.only_apps ?? [];
  const dir = sessions.framesDir(s.id);
  let last = s.captures.at(-1) ?? null, added = 0;
  const stop = Date.parse(end);
  for (let t = Date.parse(s.captures_until ?? s.started_at); t < stop && s.captures.length < MAX_SAVED_CAPTURES; t += 10 * 60_000) {
    const chunkEnd = new Date(Math.min(t + 10 * 60_000, stop)).toISOString();
    const evs = (await feed({ start: new Date(t).toISOString(), end: chunkEnd, limit: 500, only }))
      .filter((e) => e.kind === 'screen' && e.frame != null).sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    for (const e of evs) {
      if (s.captures.length >= MAX_SAVED_CAPTURES) break;
      if (s.captures.some((c) => c.frame === e.frame)) continue;
      if (last && last.window === e.window && last.text === e.text && Date.parse(e.time) - Date.parse(last.time) < 60_000) continue;
      let buf, ext;
      if (demo) { buf = Buffer.from(demo.frameSvg(Number(e.frame))); ext = 'svg'; }
      else {
        const r = await sp(`/frames/${e.frame}`, { timeout: 15000 });
        buf = Buffer.from(await r.arrayBuffer()); ext = /png/i.test(r.headers.get('content-type') ?? '') ? 'png' : 'jpg';
      }
      if (!added++) await mkdir(dir, { recursive: true });
      const file = `${e.frame}.${ext}`;
      await writeFile(path.join(dir, file), buf);
      last = { time: e.time, app: e.app, window: e.window, url: e.url, text: e.text, frame: e.frame, file };
      for (const k of Object.keys(last)) if (last[k] === undefined) delete last[k];
      s.captures.push(last);
      s.captures_bytes = (s.captures_bytes ?? 0) + buf.length;
    }
    s.captures_until = chunkEnd;
  }
  return added;
}
// autosave + adopt a recorder started outside the viewer
// The recorder counts as gone only after 3 health checks in a row fail (each waits up to 3 s): one slow answer from
// a busy screenpipe must not end a named session (and its "Keep screenshots") and start an unnamed one.
const health = createRecorderHealth({ downAfter: 3 });
async function sessionTick() {
  if (busy) return;
  const answered = demo ? demo.status().recording : await spUp(3000);
  const said = demo ? (answered ? 'up' : 'down') : health.check(answered);
  if (said === 'unsure') return;                   // maybe a hiccup: keep the session open, check again next tick
  const up = said === 'up';
  const cur = await sessions.getCurrent();
  if (up && !cur) {
    const a = demo ? { only: demo.status().active.only, typing: false } : await readActiveSettings();
    await beginSession({ typing: !!a.typing, apps: a.only ?? [] });
  } else if (up && cur) await snapshotSession();
  else if (!up && cur) await snapshotSession({ final: true });
}
setInterval(() => { sessionTick().catch((e) => console.error('session autosave:', e.message)); }, 30_000);

// Claude desktop reader: runs only while recording AND Claude is in the recording scope.
const claudeWatch = !demo && IS_WINDOWS ? createClaudeWatcher({ dir: path.join(APP_DATA, 'app-events'), script: path.join(HERE, 'watch-claude.ps1') }) : null;
async function claudeTick() {
  if (!claudeWatch || busy) return;
  const up = await spUp();
  const { only } = up ? await readActiveSettings() : { only: [] };
  const want = up && (!only.length || matchesOnly(only, 'claude.exe', 'Claude'));
  if (want && !claudeWatch.running()) claudeWatch.start();
  if (!want && claudeWatch.running()) claudeWatch.stop();
}
setInterval(() => { claudeTick().catch((e) => console.error('claude watch:', e.message)); }, 5000);
process.on('exit', () => claudeWatch?.stop());

// Sanitised user actions for [start, end], oldest first. Pages through the feed (500 rows per
// query) back from `end` so a whole day fits; stops at `max` raw events.
async function actions({ start, end, only, max = 20_000 }) {
  const all = new Map();
  let to = end;
  for (let i = 0; i < 60 && all.size < max; i++) {
    const page = await feed({ start, end: to, limit: 500, only });
    let added = 0;
    for (const e of page) if (!all.has(e.id)) { all.set(e.id, e); added++; }
    if (page.truncatedAt == null || page.truncatedAt <= Date.parse(start)) break;   // reached `start`
    if (!added && to === new Date(page.truncatedAt - 1).toISOString()) break;          // no progress
    to = new Date(page.truncatedAt - 1).toISOString();
  }
  return toActions(all.values());
}

// screen text for the AI across a whole session, and pictures for it (sp-support.mjs, same rules as event-api.mjs)
const screenSource = createScreenSource({
  feed: (q) => feed({ ...q, only: [] }),
  screenpipeFrame: async (e) => {
    const r = await sp(`/frames/${e.frame}`, { timeout: 15000 }).catch(() => null);
    if (!r?.ok || !/jpe?g/i.test(r.headers.get('content-type') ?? '')) return null;
    return Buffer.from(await r.arrayBuffer());
  },
  session: async (id) => (validId(id) ? sessions.get(id).catch(() => null) : null),
  savedFrame: async (id, file) => { try { return await readFile(path.join(sessions.framesDir(id), path.basename(file))); } catch { return null; } },
  enabled: () => !demo,
});
const screensAcross = screenSource.screens, framesFor = screenSource.frames;

// ---------------------------------------------------------------- AI (ai-service.mjs, shared by every version)
// Model settings live in viewer-settings.json (`kv`); AI_BASE_URL / AI_MODEL / AI_API_KEY / AI_VISION_MODEL
// give defaults. Nothing is sent anywhere until a model is connected in Settings › AI model.
const AI_ENV = process.env.AI_BASE_URL ? { baseUrl: process.env.AI_BASE_URL, apiKey: process.env.AI_API_KEY ?? '', model: process.env.AI_MODEL ?? '',
  visionModel: process.env.AI_VISION_MODEL ?? '', local: process.env.AI_LOCAL !== '0' } : null;
const svc = createAiService({
  flavour: FLAVOUR, aiDefaults: AI_ENV ?? undefined, crop: cropJpeg,
  kv: { get: async (k) => settings.kv?.[k], set: (k, v) => saveSettings({ kv: { ...(settings.kv ?? {}), [k]: v } }) },
  sessions: {
    get: (id) => sessions.get(id),
    update: (id, fn) => locked(async () => { const s = await sessions.get(id); if (s) { fn(s); await sessions.save(s); } }),
    currentId: () => sessions.getCurrent(),
  },
  async actionsOf(s) {
    if (s.id !== await sessions.getCurrent()) return s.actions ?? [];
    return actions({ start: s.started_at, end: new Date().toISOString(), only: s.scope?.only_apps ?? [] });
  },
  screens: (start, end, opts) => screensAcross(start, end, opts),
  frames: (q) => framesFor(q),
  askSource: () => ({
    async actions({ minutes_ago = 120, kind = 'all' }) {
      const { only } = await readActiveSettings();            // focus mode: the model only sees those apps
      return actionLines(await actions({ start: since(minutes_ago), end: new Date().toISOString(), only }), kind);
    },
    async screenText({ query = '', minutes_ago = 120, limit = 15 }) {
      const { only } = await readActiveSettings();
      return screenHits(await feed({ start: since(minutes_ago), end: new Date().toISOString(), limit: 200, query: String(query).slice(0, 200), only }), limit);
    },
    engagements: async ({ minutes_ago = 24 * 60, person = '' }) => engagementLines(await svc.engagementsSince(since(minutes_ago, 24 * 60)), person),
  }),
});
setInterval(() => { svc.live().catch(() => {}); }, LIVE_EVERY_MS).unref();
const AI_ROUTE = /^\/api\/(ai|platforms|engagement|ask)$|^\/api\/sessions\/[\w-]+\/(engagement|build)$/;
// Demo mode with SP_DEMO_AI=1 (screenshots, UI tests): a pretend model that answers from the demo data.
const DEMO_AI = { up: true, hasModel: true, hasVision: true, model: 'demo model', visionModel: 'demo model', where: 'demo', local: true };
async function demoStatus() {
  const real = await svc.aiStatus();
  if (real || process.env.SP_DEMO_AI !== '1') return { features: await svc.features(), ai: real };
  return { features: featuresFor(FLAVOUR, { ai: true }), ai: DEMO_AI };
}
async function aiRoute(req, res, url) {
  if (demo && process.env.SP_DEMO_AI === '1' && url.pathname === '/api/ask' && !(await svc.ai())) {
    const body = JSON.parse((await readBody(req, 64 * 1024)) || '{}');
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
    return demo.ask(String(body.question ?? '').slice(0, 500), (o) => res.write(JSON.stringify(o) + '\n'), () => res.end());
  }
  const body = req.method === 'POST' ? await readBody(req, 64 * 1024) : undefined;
  const r = await svc.api(new Request(url, { method: req.method, headers: { 'Content-Type': 'application/json' }, body }));
  if (!r) return send(res, 404, { error: 'not found' });
  res.writeHead(r.status, Object.fromEntries(r.headers));
  if (!r.body) return res.end();
  for await (const chunk of r.body) res.write(chunk);       // streams (Ask AI sends its steps as they happen)
  res.end();
}

// ---------------------------------------------------------------- http
const STATIC = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/patina-tokens.css': ['patina-tokens.css', 'text/css; charset=utf-8'],
  '/patina-fonts.css': ['patina-fonts.css', 'text/css; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  // installable app (PWA)
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/pwa-sw.js': ['pwa-sw.js', 'text/javascript; charset=utf-8'],
  '/icons/icon-192.png': ['icons/icon-192.png', 'image/png'], '/icons/icon-512.png': ['icons/icon-512.png', 'image/png'],
  '/icons/maskable-512.png': ['icons/maskable-512.png', 'image/png'], '/icons/icon.svg': ['icons/icon.svg', 'image/svg+xml'] };

const send = (res, code, body, type = 'application/json', cache = 'no-store') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
const iso = (v, fallback) => (v && !isNaN(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : fallback);

async function readBody(req, max) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > max) throw new Error('body too large'); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}
async function readJson(req) { return JSON.parse((await readBody(req, 16 * 1024)) || '{}'); }

const server = http.createServer(async (req, res) => {
  // Only answer requests addressed to localhost (DNS-rebinding guard).
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '')) return send(res, 403, { error: 'forbidden' });
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === 'POST') {
      // State-changing calls need our custom header; a cross-site page can't send it without a CORS preflight we never grant.
      if (req.headers['x-sp-viewer'] !== '1') return send(res, 403, { error: 'forbidden' });
      if (AI_ROUTE.test(url.pathname)) return aiRoute(req, res, url);
      if (url.pathname === '/api/sessions/import') {     // a session file someone shared (up to 25 MB)
        let raw;
        try { raw = JSON.parse(await readBody(req, 25 * 1024 * 1024)); } catch (e) { return send(res, 400, { error: e.message === 'body too large' ? 'file is too large (max 25 MB)' : 'not a JSON file' }); }
        try { const s = await sessions.importSession(raw); return send(res, 200, { ok: true, id: s.id, name: s.name, count: s.actions.length }); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (url.pathname === '/api/capture') return send(res, 501, { error: 'this version records by itself' });   // (screen-share backends only)
      const body = await readJson(req);
      if (url.pathname === '/api/recording') {
        if (!['start', 'stop', 'restart'].includes(body.action)) return send(res, 400, { error: 'action must be start|stop|restart' });
        if (body.mode != null && !['all', 'focus'].includes(body.mode)) return send(res, 400, { error: 'mode must be all|focus' });
        // apps: the picker's selection (app names / window titles); implies focus mode
        const apps = body.apps == null ? null : Array.isArray(body.apps) ? [...new Set(body.apps)] : [];
        if (apps && (!apps.length || apps.length > 30 || !apps.every(validPattern)))
          return send(res, 400, { error: 'apps must be 1-30 app names or window titles (2-120 chars, no quotes, commas, #, %, ^ or `)' });
        let typing = body.typing === true;
        if (body.action === 'restart') {
          if (!apps) return send(res, 400, { error: 'restart needs apps' });
          if (!demo && !(await spUp())) return send(res, 409, { error: 'not recording' });
          if (typeof body.typing !== 'boolean') typing = demo ? false : (await readActiveSettings()).typing;   // keep current
        }
        try { await recorder(body.action, apps ? 'focus' : body.mode ?? 'all', typing, apps, cleanName(body.name), body.screenshots === true); }
        catch (e) { return send(res, e.status ?? 500, { error: e.message }); }
        return send(res, 200, { ok: true });
      }
      const ss = url.pathname.match(/^\/api\/sessions\/([\w-]+)\/screenshots$/);
      if (ss && validId(ss[1])) {
        if (!demo && !(await spUp())) return send(res, 409, { error: 'Screenshots can only be copied while the recorder is running (they come from its database).' });
        if (ss[1] === await sessions.getCurrent()) {        // the running session: just switch it on (the autosave copies them)
          const on = await locked(async () => { const cur = await sessions.get(ss[1]); if (!cur) return false; cur.screenshots = true; await sessions.save(cur); return true; });
          if (!on) return send(res, 404, { error: 'no such session' });
          await snapshotSession().catch(() => {});
          const s2 = await sessions.get(ss[1]);
          return send(res, 200, { ok: true, saved: s2?.captures?.length ?? 0, bytes: s2?.captures_bytes ?? 0 });
        }
        // A finished session: the pictures are copied from screenpipe outside the session lock (it can take minutes),
        // then merged into the session as it is now, under the lock, so a rename or engagement save meanwhile stays.
        const s2 = await sessions.get(ss[1]);
        if (!s2) return send(res, 404, { error: 'no such session' });
        if (s2.imported) return send(res, 409, { error: 'Imported sessions were recorded on another PC; their screenshots aren’t here.' });
        const copy = { ...s2, captures: [...(s2.captures ?? [])], screenshots: true };
        let added;
        try { added = await saveCaptures(copy, copy.ended_at ?? new Date().toISOString()); }
        catch (e) { return send(res, e.status === 503 ? 503 : 500, { error: e.message }); }
        const merged = await locked(async () => {
          const fresh = await sessions.get(ss[1]);
          if (!fresh) return null;
          await sessions.save(mergeCaptures(fresh, copy));
          return fresh;
        });
        if (!merged) return send(res, 404, { error: 'no such session' });
        return send(res, 200, { ok: true, added, saved: merged.captures.length, bytes: merged.captures_bytes ?? 0 });
      }
      const sh = url.pathname.match(/^\/api\/sessions\/([\w-]+)\/sharing$/);
      if (sh) return send(res, 501, { error: 'sharing requires the enterprise web deployment' });
      const sm = url.pathname.match(/^\/api\/sessions\/([\w-]+)$/);
      if (sm && validId(sm[1])) {                      // rename: { name }
        // read-modify-write under the session lock: an autosave or engagement save in flight would otherwise put the old name back
        const name = await locked(async () => {
          const s = await sessions.get(sm[1]);
          if (!s) return null;
          s.name = cleanName(body.name);
          await sessions.save(s);
          return s.name;
        });
        if (name == null) return send(res, 404, { error: 'no such session' });
        return send(res, 200, { ok: true, name });
      }
      if (url.pathname === '/api/settings') {           // { sessionsDir, move } ; sessionsDir null/'' = default
        const reset = body.sessionsDir == null || body.sessionsDir === '';
        if (await sessions.getCurrent()) return send(res, 409, { error: 'Stop recording before changing the sessions folder.' });
        let dir;
        try { dir = reset ? await checkFolder(DEFAULT_SESSIONS_DIR) : await checkFolder(body.sessionsDir); }
        catch (e) { return send(res, e.status ?? 400, { error: e.message }); }
        const from = sessions.dir;
        let moved = 0;
        if (body.move === true && path.resolve(from) !== dir) moved = await moveSessions(from, dir);
        await saveSettings({ sessionsDir: reset ? null : dir });
        sessions = createStore(dir);
        return send(res, 200, { ok: true, sessionsDir: dir, moved });
      }
      if (url.pathname === '/api/pick-folder') {
        try { return send(res, 200, { path: await pickFolder(body.start) }); }
        catch (e) { return send(res, e.status ?? 500, { error: e.message }); }
      }
      return send(res, 404, { error: 'not found' });
    }

    const st = STATIC[url.pathname];
    // the app shell (no activity data): always revalidated, but the installable app may keep it for offline use
    if (st) return send(res, 200, await readFile(path.join(HERE, 'viewer', st[0])), st[1], 'no-cache');
    const fm = url.pathname.match(/^\/fonts\/([\w.-]+\.woff2)$/);
    if (fm) {
      try { return send(res, 200, await readFile(path.join(HERE, 'viewer', 'fonts', fm[1])), 'font/woff2'); }
      catch { return send(res, 404, { error: 'not found' }); }
    }
    if (url.pathname === '/api/status') return send(res, 200, await status());
    if (req.method === 'GET' && AI_ROUTE.test(url.pathname)) return aiRoute(req, res, url);
    if (url.pathname === '/api/settings') return send(res, 200, { storage: 'folder', sessionsDir: sessions.dir, defaultSessionsDir: path.resolve(DEFAULT_SESSIONS_DIR),
      isDefault: !settings.sessionsDir, canPick: IS_WINDOWS, recording: !!(await sessions.getCurrent()) });
    if (url.pathname === '/api/sessions') return send(res, 200, { current: await sessions.getCurrent(), folder: sessions.dir, sessions: withProcessing(await sessions.list(), await svc.processing()) });
    const sf = url.pathname.match(/^\/api\/sessions\/([\w-]+)\/frame\/(\d+)\.(jpg|png|svg)$/);
    if (sf && validId(sf[1])) {
      let buf;
      try { buf = await readFile(path.join(sessions.framesDir(sf[1]), `${sf[2]}.${sf[3]}`)); } catch { return send(res, 404, { error: 'screenshot not found' }); }
      res.writeHead(200, { 'Content-Type': sf[3] === 'svg' ? 'image/svg+xml' : `image/${sf[3] === 'jpg' ? 'jpeg' : 'png'}`, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
      return res.end(buf);
    }
    const sg = url.pathname.match(/^\/api\/sessions\/([\w-]+)(\.json|\.txt)?$/);
    if (sg && validId(sg[1])) {
      if (req.method === 'DELETE') {
        if (req.headers['x-sp-viewer'] !== '1') return send(res, 403, { error: 'forbidden' });
        if (sg[1] === await sessions.getCurrent()) return send(res, 409, { error: 'this session is still recording' });
        if (!(await sessions.remove(sg[1]))) return send(res, 404, { error: 'no such session' });
      svc.forget(sg[1]);
      return send(res, 200, { ok: true });
      }
      if (sg[1] === await sessions.getCurrent() && url.searchParams.get('fresh') === '1') await snapshotSession().catch(() => {});
      const s = await sessions.get(sg[1]);
      if (!s) return send(res, 404, { error: 'no such session' });
      if (sg[2]) {                                    // download as file
        // the same file and name in every flavour (session-format.mjs): no screenshots, the analyst's decisions kept
        const { toText } = await import('./sessions.mjs');
        const base = fileBase(s);
        res.writeHead(200, { 'Content-Type': sg[2] === '.txt' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `attachment; filename="${encodeURIComponent(base)}${sg[2]}"; filename*=UTF-8''${encodeURIComponent(base + sg[2])}` });
        return res.end(sg[2] === '.txt' ? toText(s) : JSON.stringify(shareable(s, { avatars: url.searchParams.get('avatars') !== '0' }), null, 2));
      }
      return send(res, 200, s);
    }
    if (url.pathname === '/api/windows') {
      try { return send(res, 200, { windows: await listWindows(), saved: demo ? demo.status().focus : await readFocusList() }); }
      catch (e) { return send(res, e.status ?? 500, { error: e.message }); }
    }
    if (url.pathname === '/api/feed') {
      const end = iso(url.searchParams.get('end'), new Date().toISOString());
      const since = url.searchParams.get('since');
      const start = since ? new Date(Date.parse(iso(since, end)) + 1).toISOString()
        : iso(url.searchParams.get('start'), new Date(Date.now() - 15 * 60_000).toISOString());
      const limit = Math.min(Number(url.searchParams.get('limit')) || 200, 500);
      const query = (url.searchParams.get('q') ?? '').trim().slice(0, 200) || undefined;
      // ?only=["chrome","Claude"] : a saved session's own scope (used when re-opening it); else the current one
      let only;
      const op = url.searchParams.get('only');
      if (op != null) {
        try { only = JSON.parse(op); } catch { only = null; }
        if (!Array.isArray(only) || only.length > 30 || !only.every((x) => typeof x === 'string' && x.length <= 120)) return send(res, 400, { error: 'bad only list' });
      } else ({ only } = await readActiveSettings());
      const list = await feed({ start, end, limit, query, only });
      if (list.truncatedAt != null) res.setHeader('X-Feed-More-Before', new Date(list.truncatedAt).toISOString());
      return send(res, 200, list);
    }
    if (url.pathname === '/api/actions') {        // JSON export: ?start=&end= (ISO) or ?minutes=N; &download=1 to save
      const end = iso(url.searchParams.get('end'), new Date().toISOString());
      const minutes = Math.min(Number(url.searchParams.get('minutes')) || 60, 31 * 24 * 60);
      const start = iso(url.searchParams.get('start'), new Date(Date.parse(end) - minutes * 60_000).toISOString());
      const { only } = await readActiveSettings();
      const list = await actions({ start, end, only });
      const body = JSON.stringify({ generated_at: new Date().toISOString(), start, end,
        scope: only.length ? { only_apps: only } : 'all apps', count: list.length, actions: list }, null, 2);
      if (url.searchParams.get('download') === '1') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': `attachment; filename="activity-${start.slice(0, 16).replace(/[:T]/g, '-')}.json"` });
        return res.end(body);
      }
      return send(res, 200, body, 'application/json; charset=utf-8');
    }
    const m = url.pathname.match(/^\/api\/frame\/(\d+)$/);
    if (m) {
      if (demo) return send(res, 200, demo.frameSvg(Number(m[1])), 'image/svg+xml');
      const r = await sp(`/frames/${m[1]}`, { timeout: 15000 });
      res.writeHead(200, { 'Content-Type': r.headers.get('content-type') ?? 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    const unreachable = e.name === 'TimeoutError' || e.cause?.code === 'ECONNREFUSED' || /fetch failed/.test(e.message);
    if (!res.headersSent) send(res, unreachable ? 503 : 502, { error: unreachable ? 'screenpipe is not running' : e.message });
    else res.end();
  }
});

server.listen(PORT, '127.0.0.1', () =>
  console.log(`screenpipe activity log${DEMO ? ' (DEMO data)' : ''}: http://localhost:${PORT}`));
