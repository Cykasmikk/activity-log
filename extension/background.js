// Activity Log browser extension: background worker.
//  1. Records what you do in this browser while recording is on (tab/site focus from the tabs
//     API; clicks, typing and visible text from content.js; optional screenshots).
//  2. Serves the same /api the Windows app's server does, from this browser's storage, so the
//     shared viewer UI (index.html + app.js) works unchanged inside the extension.
// Nothing leaves the browser. Incognito windows are never recorded.
import { toActions, isSelf } from './actions.mjs';
import { FORMAT, idFor, validId, cleanName, toText, sanitize, fileBase } from './session-format.mjs';
import * as db from './db.js';
import { featuresFor } from './features.mjs';

const SELF = chrome.runtime.getURL('');
const BROWSER = (navigator.userAgentData?.brands ?? []).some((b) => /Edge/i.test(b.brand)) ? 'msedge.exe'
  : (navigator.userAgentData?.brands ?? []).some((b) => /Brave/i.test(b.brand)) ? 'brave.exe' : 'chrome.exe';
const KEEP_DAYS = 30;                       // raw activity kept this long (sessions are kept until deleted)
const DEFAULTS = { recording: false, only: [], saved: [], typing: false, screenshots: false, current: null };
const state = () => chrome.storage.local.get(DEFAULTS);
const setState = (x) => chrome.storage.local.set(x);
// per-run focus tracking (survives the worker sleeping, cleared when the browser closes)
const focusGet = () => chrome.storage.session.get({ mode: null, title: null, url: null, shotAt: 0, screenAt: {} });
const focusSet = (x) => chrome.storage.session.set(x);

// ------------------------------------------------------------------ recording
const httpUrl = (u) => (/^https?:/i.test(u ?? '') ? u : undefined);
const hostOf = (u) => { try { return httpUrl(u) ? new URL(u).hostname.replace(/^www\./, '') : ''; } catch { return ''; } };
const isOwn = (tab) => !tab || (tab.url ?? '').startsWith(SELF) || isSelf({ url: tab.url, window: tab.title });
const inScope = (only, tab) => !only?.length || only.some((p) => {
  const q = p.toLowerCase();
  return hostOf(tab.url).includes(q) || (tab.title ?? '').toLowerCase().includes(q);
});
let seq = 0;
const newId = () => `${Date.now().toString(36)}-${(seq++ % 1296).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const record = (ev) => db.put('events', { id: newId(), time: new Date().toISOString(), app: BROWSER, ...ev });

let awayTimer = null;
async function onTabFocus(tab) {
  const st = await state();
  if (!st.recording || !tab || isOwn(tab) || tab.incognito) return;
  clearTimeout(awayTimer);
  const f = await focusGet();
  if (!inScope(st.only, tab)) {                          // a site that isn't being recorded: say only that focus left
    if (f.mode !== 'away') { await record({ action: 'app_switch', away: true, app: undefined }); await focusSet({ mode: 'away', title: null, url: null }); }
    return;
  }
  const url = httpUrl(tab.url);
  // While a page loads its "title" is just its address (or about:blank): wait for the real one.
  const bare = (tab.url ?? '').replace(/^[a-z]+:\/\//i, '').replace(/\/$/, '');
  const placeholder = !tab.title || /^about:blank$/i.test(tab.title) || tab.title === tab.url || tab.title === bare || (tab.status === 'loading' && bare.startsWith(tab.title));
  if (f.mode !== 'in') await record({ action: 'app_switch', window: placeholder ? undefined : tab.title, url });
  if (placeholder) { await focusSet({ mode: 'in' }); return; }
  if (f.mode !== 'in' || tab.title !== f.title || url !== f.url) await record({ action: 'window_focus', window: tab.title, url });
  await focusSet({ mode: 'in', title: tab.title, url: url ?? null });
}
const activeTab = async (windowId) => (await chrome.tabs.query(windowId ? { active: true, windowId } : { active: true, lastFocusedWindow: true }))[0];

chrome.tabs.onActivated.addListener(({ tabId }) => chrome.tabs.get(tabId).then(onTabFocus).catch(() => {}));
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (!tab.active || !(info.url || info.title || info.status === 'complete')) return;
  const w = await chrome.windows.get(tab.windowId).catch(() => null);
  if (w?.focused) onTabFocus(tab);
});
chrome.windows.onFocusChanged.addListener((windowId) => {
  clearTimeout(awayTimer);
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    // the browser lost focus (another app). Switching between browser windows passes through
    // NONE briefly, hence the short wait.
    awayTimer = setTimeout(async () => {
      const st = await state(), f = await focusGet();
      if (st.recording && f.mode === 'in') { await record({ action: 'app_switch', away: true, app: undefined }); await focusSet({ mode: 'away', title: null, url: null }); }
    }, 800);
    return;
  }
  activeTab(windowId).then(onTabFocus).catch(() => {});
});

chrome.runtime.onMessage.addListener((m, sender) => {
  handlePage(m, sender.tab).catch((e) => console.warn('activity log:', e.message));
});
async function handlePage(m, tab) {
  const st = await state();
  if (!st.recording || !tab || isOwn(tab) || tab.incognito || !inScope(st.only, tab)) return;
  const base = { window: tab.title, url: httpUrl(tab.url) };
  switch (m.t) {
    case 'click': return record({ ...base, action: 'click', element: String(m.element ?? '').slice(0, 120), role: m.role });
    case 'scroll': return record({ ...base, action: 'scroll' });
    case 'text': if (st.typing) return record({ ...base, action: 'text', element: String(m.element ?? '').slice(0, 120), role: m.role,
      text: m.role === 'password' ? '[redacted]' : String(m.text ?? '').slice(0, 2000), entered: !!m.entered }); return;
    case 'copy': case 'paste': if (st.typing) return record({ ...base, action: m.t, element: m.element, text: String(m.text ?? '').slice(0, 500) }); return;
    case 'screen': return onScreen(st, tab, String(m.text ?? '').slice(0, 1500));
  }
}
// Visible text (and, with "Keep screenshots", a picture) of the tab you're looking at.
async function onScreen(st, tab, text) {
  const w = await chrome.windows.get(tab.windowId).catch(() => null);
  if (!tab.active || !w?.focused) return;
  const f = await focusGet(), now = Date.now();
  if (now - (f.screenAt[tab.id] ?? 0) < 2000) return;      // safety net; the page script paces itself (8 s)
  f.screenAt[tab.id] = now;
  const ev = { kind: 'screen', window: tab.title, url: httpUrl(tab.url), text };
  if (st.screenshots && now - f.shotAt > 3000) {
    try {
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 60 });
      const blob = await (await fetch(dataUrl)).blob();
      const frame = now * 100 + Math.floor(Math.random() * 100);
      await db.put('frames', { id: frame, blob, size: blob.size, time: new Date().toISOString() });
      ev.frame = frame; f.shotAt = now;
    } catch { /* tab not capturable (e.g. the Web Store): text only */ }
  }
  await focusSet({ screenAt: f.screenAt, shotAt: f.shotAt });
  return record(ev);
}

// ------------------------------------------------------------------ sessions
let chain = Promise.resolve();
const locked = (fn) => (chain = chain.then(fn, fn));
async function freeId(d) {
  const base = idFor(d);
  if (!(await db.get('sessions', base))) return base;
  for (let i = 2; i < 1000; i++) if (!(await db.get('sessions', `${base}-${i}`))) return `${base}-${i}`;
  throw new Error('too many sessions with the same start time');
}
async function beginSession({ name = '', typing = false, apps = [], screenshots = false }) {
  const now = new Date();
  const s = { format: FORMAT, version: 1, id: await freeId(now), name: cleanName(name), started_at: now.toISOString(), ended_at: null,
    scope: apps.length ? { only_apps: apps } : 'all apps', typing, screenshots, actions: [], recorder: 'browser-extension' };
  await db.put('sessions', s);
  return s;
}
const snapshot = ({ final = false, apps = null } = {}) => locked(async () => {
  const st = await state();
  if (!st.current) return null;
  const s = await db.get('sessions', st.current);
  if (!s) { await setState({ current: null }); return null; }
  const end = new Date().toISOString();
  const { list } = await db.range(s.started_at, end, { newestFirst: false, limit: 200_000 });
  s.actions = toActions(list);
  if (s.screenshots) {
    s.captures = [];
    let bytes = 0;
    for (const e of list) if (e.kind === 'screen' && e.frame != null) {
      const fr = await db.get('frames', e.frame);
      if (!fr) continue;
      bytes += fr.size ?? 0;
      s.captures.push({ time: e.time, app: e.app, window: e.window, url: e.url, text: e.text, frame: e.frame, file: `${e.frame}.jpg` });
    }
    s.captures_bytes = bytes; s.captures_until = end;
  }
  if (apps?.length) {
    s.scope = { only_apps: [...new Set([...(s.scope?.only_apps ?? []), ...apps])] };
    s.changes = [...(s.changes ?? []), { time: end, only_apps: apps }];
  }
  if (final) { s.ended_at = end; await setState({ current: null }); }
  s.count = s.actions.length; s.saved_at = end;
  await db.put('sessions', s);
  return s;
});
const meta = (s) => {
  const { actions, captures, ...m } = s;
  return { ...m, count: actions?.length ?? 0, screenshot_count: captures?.length ?? 0, file: `${fileBase(s)}.json`,
    apps: [...new Set((actions ?? []).map((a) => a.app).filter(Boolean))].slice(0, 8), last_action: actions?.length ? actions[actions.length - 1].time : null };
};
async function removeSession(id) {
  const s = await db.get('sessions', id);
  if (!s) return false;
  for (const c of s.captures ?? []) await db.del('frames', c.frame);
  await db.del('sessions', id);
  return true;
}

// ------------------------------------------------------------------ start / stop
async function setRecording(action, { mode = 'all', apps = null, typing = false, screenshots = false, name = '' } = {}) {
  const st = await state();
  if (action === 'stop') {
    if (st.recording) await snapshot({ final: true });
    await setState({ recording: false, current: null });
    await focusSet({ mode: null, title: null, url: null });
    return badge(false);
  }
  if (action === 'restart') {
    if (!st.recording) throw Object.assign(new Error('not recording'), { status: 409 });
    await snapshot({ apps });
    await setState({ only: apps, saved: apps });
    await focusSet({ mode: null, title: null, url: null });
    activeTab().then(onTabFocus).catch(() => {});
    return;
  }
  if (st.recording) await snapshot({ final: true });              // start while recording = new session
  const only = apps ?? (mode === 'focus' ? st.saved : []);
  const s = await beginSession({ name, typing, screenshots, apps: only });
  await setState({ recording: true, only, typing, screenshots, current: s.id, ...(apps ? { saved: apps } : {}) });
  await focusSet({ mode: null, title: null, url: null, screenAt: {} });
  badge(true);
  activeTab().then(onTabFocus).catch(() => {});
}
function badge(on) {
  chrome.action.setBadgeText({ text: on ? 'REC' : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#d93c3c' });
  chrome.action.setTitle({ title: on ? 'Activity Log — recording' : 'Activity Log' });
}

// ------------------------------------------------------------------ the /api the viewer uses
const HDR = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (code, body, headers = {}) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json', ...HDR, ...headers } });
const iso = (v, fb) => (v && !Number.isNaN(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : fb);
const attach = (name) => ({ 'Content-Disposition': `attachment; filename="${encodeURIComponent(name)}"; filename*=UTF-8''${encodeURIComponent(name)}` });

async function status() {
  const st = await state();
  const cur = st.current && await db.get('sessions', st.current);
  const last = (await db.range('2000-01-01', new Date().toISOString(), { limit: 1 })).list[0];
  return {
    demo: false, can_control: true, features: featuresFor('extension'),
    recording: st.recording, reachable: true, last_capture: last?.time ?? null, audio: null, ollama: false, ollama_busy: null,
    session: cur ? { id: cur.id, name: cur.name, started_at: cur.started_at } : null,
    focus: st.saved, active: { only: st.recording ? st.only : [], typing: st.typing, audio_off: true }, busy: null,
  };
}
async function feed(sp) {
  const end = iso(sp.get('end'), new Date().toISOString());
  const since = sp.get('since');
  const start = since ? new Date(Date.parse(iso(since, end)) + 1).toISOString() : iso(sp.get('start'), new Date(Date.now() - 15 * 60_000).toISOString());
  const limit = Math.min(Number(sp.get('limit')) || 200, 500);
  const q = (sp.get('q') ?? '').trim().toLowerCase();
  const filter = q ? (e) => [e.text, e.window, e.url, e.element].some((x) => x && String(x).toLowerCase().includes(q)) : null;
  const { list, more } = await db.range(start, end, { limit, filter });
  return json(200, list, more && list.length ? { 'X-Feed-More-Before': list[list.length - 1].time } : {});
}
async function windowsList() {
  const tabs = await chrome.tabs.query({});
  const st = await state();
  const windows = tabs.filter((t) => !t.incognito && httpUrl(t.url) && !isOwn(t)).map((t) => ({
    process: hostOf(t.url), name: hostOf(t.url), title: t.title || hostOf(t.url),
    icon: `${SELF}_favicon/?pageUrl=${encodeURIComponent(t.url)}&size=32`, thumb: null, minimized: false, self: false,
  }));
  return json(200, { windows, saved: st.saved });
}

async function api(request) {
  const url = new URL(request.url), p = url.pathname, sp = url.searchParams, method = request.method;
  if (p === '/api/status') return json(200, await status());
  if (p === '/api/feed') return feed(sp);
  if (p === '/api/actions') {
    const end = iso(sp.get('end'), new Date().toISOString());
    const minutes = Math.min(Number(sp.get('minutes')) || 60, 31 * 24 * 60);
    const start = iso(sp.get('start'), new Date(Date.parse(end) - minutes * 60_000).toISOString());
    const { list } = await db.range(start, end, { newestFirst: false, limit: 200_000 });
    const st = await state();
    const actions = toActions(list);
    const body = JSON.stringify({ generated_at: new Date().toISOString(), start, end, scope: st.recording && st.only.length ? { only_apps: st.only } : 'all apps',
      count: actions.length, actions }, null, 2);
    return new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', ...HDR,
      ...(sp.get('download') === '1' ? attach(`activity-${start.slice(0, 16).replace(/[:T]/g, '-')}.json`) : {}) } });
  }
  const fm = p.match(/^\/api\/frame\/(\d+)$/);
  if (fm) {
    const fr = await db.get('frames', Number(fm[1]));
    return fr ? new Response(fr.blob, { headers: { 'Content-Type': fr.blob.type || 'image/jpeg', 'Cache-Control': 'private, max-age=86400' } }) : json(404, { error: 'screenshot not found' });
  }
  if (p === '/api/windows') return windowsList();
  if (p === '/api/settings') {
    if (method !== 'GET') return json(400, { error: 'In the browser extension sessions are kept in the browser; there is no folder to choose.' });
    const est = await navigator.storage.estimate().catch(() => ({}));
    return json(200, { storage: 'browser', sessionsDir: 'This browser (extension storage)', usage: est.usage ?? null, sessions: await db.count('sessions'),
      isDefault: true, canPick: false, recording: (await state()).recording });
  }
  if (p === '/api/recording' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (!['start', 'stop', 'restart'].includes(b.action)) return json(400, { error: 'action must be start|stop|restart' });
    const apps = b.apps == null ? null : Array.isArray(b.apps) ? [...new Set(b.apps.filter((x) => typeof x === 'string' && x.length >= 2 && x.length <= 120))].slice(0, 30) : [];
    if (apps && !apps.length) return json(400, { error: 'choose at least one site or tab' });
    if (b.action === 'restart' && !apps) return json(400, { error: 'restart needs apps' });
    try { await setRecording(b.action, { mode: b.mode, apps, typing: b.typing === true, screenshots: b.screenshots === true, name: b.name }); }
    catch (e) { return json(e.status ?? 500, { error: e.message }); }
    return json(200, { ok: true });
  }
  if (p === '/api/sessions') {
    const st = await state();
    const list = (await db.all('sessions')).map(meta).sort((a, b) => (a.id < b.id ? 1 : -1));
    return json(200, { current: st.current, folder: 'this browser', sessions: list });
  }
  if (p === '/api/sessions/import' && method === 'POST') {
    let raw; try { raw = await request.json(); } catch { return json(400, { error: 'not a JSON file' }); }
    let s; try { s = sanitize(raw); } catch (e) { return json(400, { error: e.message }); }
    const id = await freeId(new Date(s.started_at));
    const saved = { ...s, id, imported: true, imported_at: new Date().toISOString(), ended_at: s.ended_at ?? s.actions.at(-1)?.time ?? s.started_at };
    await db.put('sessions', saved);
    return json(200, meta(saved));
  }
  const sf = p.match(/^\/api\/sessions\/([\w-]+)\/frame\/(\d+)\.jpg$/);
  if (sf && validId(sf[1])) {
    const fr = await db.get('frames', Number(sf[2]));
    return fr ? new Response(fr.blob, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' } }) : json(404, { error: 'screenshot not found' });
  }
  const ss = p.match(/^\/api\/sessions\/([\w-]+)\/screenshots$/);
  if (ss) return json(409, { error: 'In the browser extension, screenshots are kept only when “Keep screenshots” is ticked before recording starts.' });
  const sg = p.match(/^\/api\/sessions\/([\w-]+)(\.json|\.txt)?$/);
  if (sg && validId(sg[1])) {
    const id = sg[1], st = await state();
    if (method === 'DELETE') {
      if (id === st.current) return json(409, { error: 'this session is still recording' });
      return (await removeSession(id)) ? json(200, { ok: true }) : json(404, { error: 'no such session' });
    }
    if (method === 'POST') {
      const s = await db.get('sessions', id);
      if (!s) return json(404, { error: 'no such session' });
      const b = await request.json().catch(() => ({}));
      s.name = cleanName(b.name); await db.put('sessions', s);
      return json(200, { ok: true, name: s.name });
    }
    if (id === st.current && sp.get('fresh') === '1') await snapshot().catch(() => {});
    const s = await db.get('sessions', id);
    if (!s) return json(404, { error: 'no such session' });
    if (sg[2]) {
      const { captures, captures_bytes, captures_until, ...shareable } = s;   // screenshots stay in this browser
      return new Response(sg[2] === '.txt' ? toText(s) : JSON.stringify(shareable, null, 2), { headers: {
        'Content-Type': sg[2] === '.txt' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', ...HDR, ...attach(fileBase(s) + sg[2]) } });
    }
    return json(200, s);
  }
  if (p === '/api/ask' || p === '/api/ollama' || p === '/api/pick-folder') return json(501, { error: 'not available in the browser extension' });
  return json(404, { error: 'not found' });
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || !u.pathname.startsWith('/api/')) return;
  e.respondWith(api(e.request).catch((err) => json(500, { error: err.message })));
});

// ------------------------------------------------------------------ housekeeping
const VIEWER = 'index.html';
async function openViewer() {
  const [t] = await chrome.tabs.query({ url: `${SELF}${VIEWER}*` });
  if (t) { await chrome.tabs.update(t.id, { active: true }); await chrome.windows.update(t.windowId, { focused: true }); }
  else await chrome.tabs.create({ url: `${SELF}${VIEWER}` });
}
chrome.action.onClicked.addListener(openViewer);
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  // pages that were already open before install don't have the page script yet
  for (const t of await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })) {
    chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content.js'] }).catch(() => {});
  }
  if (reason === 'install') openViewer();
  chrome.alarms.create('autosave', { periodInMinutes: 0.5 });
  chrome.alarms.create('prune', { periodInMinutes: 24 * 60, delayInMinutes: 1 });
  badge((await state()).recording);
});
chrome.runtime.onStartup.addListener(async () => {
  const st = await state();
  badge(st.recording);
  chrome.alarms.create('autosave', { periodInMinutes: 0.5 });
});
chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name === 'autosave') { if ((await state()).recording) await snapshot().catch(() => {}); }
  if (a.name === 'prune') {
    await db.deleteBefore(new Date(Date.now() - KEEP_DAYS * 864e5).toISOString());
    // screenshots that no saved session refers to (e.g. its session was deleted mid-way)
    const keep = new Set((await db.all('sessions')).flatMap((s) => (s.captures ?? []).map((c) => c.frame)));
    const cutoff = new Date(Date.now() - 2 * 864e5).toISOString();
    for (const f of await db.all('frames')) if (!keep.has(f.id) && f.time < cutoff) await db.del('frames', f.id);
  }
});
