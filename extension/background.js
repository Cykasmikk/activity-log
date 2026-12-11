// Activity Log browser extension: background worker.
//  1. Records what you do in this browser while recording is on (tab/site focus from the tabs
//     API; clicks, typing and visible text from content.js; optional screenshots).
//  2. Serves the same /api the Windows app's server does, from this browser's storage, so the
//     shared viewer UI (index.html + app.js) works unchanged inside the extension.
// Nothing leaves the browser unless an AI model is connected in Settings (then only what the AI
// features need goes to that model). Incognito windows are never recorded.
import { isSelf } from './actions.mjs';
import * as db from './db.js';
import { createEventApi, STATE_DEFAULTS, newEventId, json } from './event-api.mjs';
import { LIVE_EVERY_MS } from './ai-service.mjs';
import { platformKeys } from './engage.mjs';

const SELF = chrome.runtime.getURL('');
const BROWSER = (navigator.userAgentData?.brands ?? []).some((b) => /Edge/i.test(b.brand)) ? 'msedge.exe'
  : (navigator.userAgentData?.brands ?? []).some((b) => /Brave/i.test(b.brand)) ? 'brave.exe' : 'chrome.exe';
const KEEP_DAYS = 30;                       // raw activity kept this long (sessions are kept until deleted)
const state = () => chrome.storage.local.get(STATE_DEFAULTS);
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
const record = (ev) => db.put('events', { id: newEventId(), time: new Date().toISOString(), app: BROWSER, ...ev });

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
    case 'screen': return onScreen(st, tab, String(m.text ?? '').slice(0, 1500), { canvas: m.canvas === true });
  }
}
// Visible text (and, with "Keep screenshots", a picture) of the tab you're looking at.
// canvas: a VM/remote-desktop console drawing on a canvas: recorded even with no (or the same) text, since the
// picture is the only record of what happened inside it.
async function onScreen(st, tab, text, { canvas = false } = {}) {
  if (!canvas && !text) return;
  const w = await chrome.windows.get(tab.windowId).catch(() => null);
  if (!tab.active || !w?.focused) return;
  const f = await focusGet(), now = Date.now();
  if (now - (f.screenAt[tab.id] ?? 0) < 2000) return;      // safety net; the page script paces itself (8 s)
  f.screenAt[tab.id] = now;
  const ev = { kind: 'screen', window: tab.title, url: httpUrl(tab.url), text, ...(canvas ? { canvas: true } : {}) };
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
  await avatarShot(tab, now).catch(() => {});
  return record(ev);
}
// Profile pictures: on sites the AI has classed as social, keep the latest picture of the tab in
// memory only (never stored), so the engagement pass can cut out the person's profile picture.
let lastAvatarShot = 0;
async function avatarShot(tab, now) {
  if (now - lastAvatarShot < 15_000 || !(await aiOn())) return;
  const [key] = platformKeys([{ app: BROWSER, url: httpUrl(tab.url), window: tab.title }]);
  if (!(await chrome.storage.local.get('kv:platforms'))['kv:platforms']?.[key]?.social) return;
  lastAvatarShot = now;
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 80 });
  const buf = new Uint8Array(await (await fetch(dataUrl)).arrayBuffer());
  noteFrame({ buf, time: new Date(now).toISOString(), app: BROWSER, window: tab.title, url: httpUrl(tab.url) });
}
const aiOn = async () => !!(await chrome.storage.local.get('kv:ai'))['kv:ai']?.baseUrl;
// Cut a square profile picture out of a screenshot (box = fractions of the picture), 96 px JPEG.
async function crop(buf, { l, t, r, b }, size = 96) {
  const img = await createImageBitmap(new Blob([buf], { type: 'image/jpeg' }));
  const w = (r - l) * img.width, h = (b - t) * img.height, side = Math.max(w, h) * 1.08;
  const cx = (l + r) / 2 * img.width, cy = (t + b) / 2 * img.height;
  const sx = Math.max(0, Math.min(img.width - side, cx - side / 2)), sy = Math.max(0, Math.min(img.height - side, cy - side / 2));
  const c = new OffscreenCanvas(size, size);
  c.getContext('2d').drawImage(img, sx, sy, Math.min(side, img.width), Math.min(side, img.height), 0, 0, size, size);
  return new Uint8Array(await (await c.convertToBlob({ type: 'image/jpeg', quality: 0.85 })).arrayBuffer());
}

// ------------------------------------------------------------------ the /api the viewer uses
// Sessions, start/stop and every route live in event-api.mjs (shared with the web container);
// this worker adds only what depends on recording in a browser.
const resetFocus = (x = {}) => focusSet({ mode: null, title: null, url: null, ...x });
const { api, snapshot, prune, live, noteFrame } = createEventApi({
  db,
  state: { get: state, set: setState },
  flavour: 'extension', crop,
  kv: { get: async (k) => (await chrome.storage.local.get(`kv:${k}`))[`kv:${k}`], set: (k, v) => chrome.storage.local.set({ [`kv:${k}`]: v }) },
  recorder: {
    name: 'browser-extension',
    async started() { await resetFocus({ screenAt: {} }); badge(true); activeTab().then(onTabFocus).catch(() => {}); },
    async stopped() { await resetFocus(); badge(false); },
    async restarted() { await resetFocus(); activeTab().then(onTabFocus).catch(() => {}); },
    async windows() {
      const tabs = await chrome.tabs.query({});
      return tabs.filter((t) => !t.incognito && httpUrl(t.url) && !isOwn(t)).map((t) => ({
        process: hostOf(t.url), name: hostOf(t.url), title: t.title || hostOf(t.url),
        icon: `${SELF}_favicon/?pageUrl=${encodeURIComponent(t.url)}&size=32`, thumb: null, minimized: false, self: false,
      }));
    },
    async storage() {
      const est = await navigator.storage.estimate().catch(() => ({}));
      return { kind: 'browser', label: 'this browser', usage: est.usage ?? null, quota: est.quota ?? null };
    },
  },
});
function badge(on) {
  chrome.action.setBadgeText({ text: on ? 'REC' : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#d93c3c' });
  chrome.action.setTitle({ title: on ? 'Activity Log — recording' : 'Activity Log' });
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
    chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['content.js'] }).catch(() => {});
  }
  if (reason === 'install') openViewer();
  await ensureAlarms();
  badge((await state()).recording);
});
chrome.runtime.onStartup.addListener(async () => {
  const st = await state();
  badge(st.recording);
  await ensureAlarms();
});
// The three alarms, each created only if it's missing (re-creating one would restart its period). Run on install,
// on browser start and every time the service worker wakes: an alarm lost (e.g. "prune" after an update that
// didn't go through onInstalled) comes back.
const ALARMS = { autosave: { periodInMinutes: 0.5 }, engage: { periodInMinutes: LIVE_EVERY_MS / 60_000 }, prune: { periodInMinutes: 24 * 60, delayInMinutes: 1 } };
async function ensureAlarms(api = chrome.alarms) {
  for (const [name, opts] of Object.entries(ALARMS)) if (!(await api.get(name))) await api.create(name, opts);
}
ensureAlarms().catch(() => {});
chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name === 'autosave') { if ((await state()).recording) await snapshot().catch(() => {}); }
  if (a.name === 'prune') await prune(KEEP_DAYS);
  if (a.name === 'engage') await live().catch(() => {});       // engagements while recording
});
