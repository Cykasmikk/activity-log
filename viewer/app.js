'use strict';
// Activity log UI. Talks only to the web container's /api (web/server.mjs, same origin). All user data is
// rendered with textContent / DOM nodes, never innerHTML.

// ------------------------------------------------------------------ helpers
const $ = (s) => document.querySelector(s);
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(e.dataset, v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) e.append(k instanceof Node ? k : String(k));
  return e;
};
const SVGNS = 'http://www.w3.org/2000/svg';
function icon(name, cls = '') {                       // <svg><use href="#i-name"></svg> from the sprite in index.html
  const s = document.createElementNS(SVGNS, 'svg');
  s.setAttribute('class', `ic ${cls}`.trim()); s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS(SVGNS, 'use'); u.setAttribute('href', `#i-${name}`);
  s.append(u); return s;
}
const monogram = (name, color, big) => h('span', { class: `mono${big ? ' mono-lg' : ''}`, style: `--app:${color}`, 'aria-hidden': 'true' },
  name === 'Conversation' ? icon('mic') : name.charAt(0));
const ms = (t) => (typeof t === 'number' ? t : Date.parse(t));
const fmtTime = (t) => new Date(ms(t)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtTimeS = (t) => new Date(ms(t)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const fmtDay = (t) => {
  const d = new Date(ms(t)), today = new Date(), y = new Date(Date.now() - 864e5);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
};
function fmtDur(msd) {
  const s = Math.round(msd / 1000);
  if (s < 60) return `${Math.max(s, 1)}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
function ago(t) {
  const s = Math.round((Date.now() - ms(t)) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${fmtDur(s * 1000)} ago`;
}
const truncate = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
const motionOK = () => !matchMedia('(prefers-reduced-motion: reduce)').matches;

// ------------------------------------------------------------------ theme
// Two choices, kept apart: the mode (sp.theme: "dark" = Deep, "light" = Paper; unset = follow the operating
// system) flipped by the app bar button, and the Patina palette (sp.palette: teal, black, burgundy, ink, neon) picked in
// Settings › Appearance. data-theme on <html> names the theme: teal is "dark" | "light", the others are
// "<palette>" | "<palette>-light". Teal with no saved mode leaves data-theme unset so the stylesheet follows the OS.
const THEME_KEY = 'sp.theme', PALETTE_KEY = 'sp.palette', PALETTES = ['teal', 'black', 'burgundy', 'ink', 'neon'];
const lightMQ = matchMedia('(prefers-color-scheme: light)');
const stored = (k, ok) => { try { const v = localStorage.getItem(k); return ok.includes(v) ? v : null; } catch { return null; } };
const savedTheme = () => stored(THEME_KEY, ['dark', 'light']);
const savedPalette = () => stored(PALETTE_KEY, PALETTES) || 'teal';
const modeOf = (name) => (name === 'light' || /-light$/.test(name) ? 'light' : 'dark');
const currentTheme = () => { const t = document.documentElement.dataset.theme; return t ? modeOf(t) : lightMQ.matches ? 'light' : 'dark'; };
const themeName = (palette, mode) => (palette === 'teal' ? mode : mode === 'dark' ? palette : `${palette}-light`);
function applyTheme(mode = savedTheme(), palette = savedPalette()) {
  const root = document.documentElement;
  if (mode || palette !== 'teal') root.dataset.theme = themeName(palette, mode || (lightMQ.matches ? 'light' : 'dark'));
  else delete root.dataset.theme;
  const next = currentTheme() === 'dark' ? 'light' : 'dark', btn = $('#themeBtn');
  btn.setAttribute('aria-label', `Switch to ${next} theme`); btn.title = `Switch to ${next} theme`;
  btn.querySelector('use').setAttribute('href', next === 'light' ? '#i-sun' : '#i-moon');
  // the installed app's title bar (and the browser's, where it uses theme-color) follows the page
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', getComputedStyle(root).getPropertyValue('--ground').trim());
  syncLook();
}
// Settings › Appearance shows what is in force
function syncLook() {
  const pal = document.querySelector(`input[name="lookPalette"][value="${savedPalette()}"]`);
  const mode = document.querySelector(`input[name="lookMode"][value="${savedTheme() || 'system'}"]`);
  if (pal) pal.checked = true;
  if (mode) mode.checked = true;
}
function themeSwitch(fn) {
  const root = document.documentElement;
  if (motionOK()) { root.classList.add('theme-switching'); setTimeout(() => root.classList.remove('theme-switching'), 320); }
  fn(); applyTheme();
}
const PALETTE_NAMES = { teal: 'Teal', black: 'Black', burgundy: 'Burgundy', ink: 'Ink', neon: 'Neon' };
applyTheme();
lightMQ.addEventListener('change', () => applyTheme());
$('#themeBtn').addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  themeSwitch(() => { try { localStorage.setItem(THEME_KEY, next); } catch {} });
  announce(`${next === 'light' ? 'Light' : 'Dark'} theme`);
});
$('#lookPalette').addEventListener('change', (e) => {
  const v = e.target.value;
  if (!PALETTES.includes(v)) return;
  themeSwitch(() => { try { if (v === 'teal') localStorage.removeItem(PALETTE_KEY); else localStorage.setItem(PALETTE_KEY, v); } catch {} });
  announce(`${PALETTE_NAMES[v]} palette`);
});
$('#lookMode').addEventListener('change', (e) => {
  const v = e.target.value;
  if (!['dark', 'light', 'system'].includes(v)) return;
  themeSwitch(() => { try { if (v === 'system') localStorage.removeItem(THEME_KEY); else localStorage.setItem(THEME_KEY, v); } catch {} });
  announce(v === 'system' ? 'Theme follows the system' : `${v === 'light' ? 'Light' : 'Dark'} theme`);
});
// Every request goes through net(): a server that signs people in (the web container) answers 401
// "not signed in" once a sign-in has expired. That shows one clear prompt instead of a broken page.
// Servers without sign-in never send it, so nothing changes for them.
async function net(path, opts) {
  const r = await fetch(path, opts);
  if (r.status === 401 && (await r.clone().json().catch(() => null))?.error === 'not signed in') signedOut();
  if (r.status === 404) gone404(path);
  return r;
}
// Backstop for a missed live notice: a 404 for a session this page shows means it was deleted (or is no longer
// shared with us). Only the session's own record and its per-session routes count, never a missing screenshot.
function gone404(path) {
  let u; try { u = new URL(path, location.href); } catch { return; }
  const m = u.pathname.match(/^\/api\/sessions\/([\w-]+)(?:\.json|\.txt|\/(?:engagement|build|sharing))?$/);
  const id = m ? m[1] : /^\/api\/(engagement|actions)$/.test(u.pathname) ? u.searchParams.get('session') : null;
  if (id && id !== 'import' && (S.openSession === id || EG.id === id || SS.list.some((s) => s.id === id))) sessionGone(id, { why: 'gone' });
}
function signedOut() {
  if (S.signedOut) return;
  S.signedOut = true;
  $('#authAlert').hidden = false;
  $('#account').hidden = true;
  // whichever request saw the 401 first, the status pill says so now, not at the next status poll
  S.status = { ...(S.status || {}), signedOut: true };
  renderRecControl();
  if (SHARE.stream) stopShare();
}
function signedIn() {
  if (!S.signedOut) return;
  S.signedOut = false; $('#authAlert').hidden = true;
}
$('#authSignIn').addEventListener('click', () => {
  const to = S.account?.signIn;
  if (to) location.assign(`${to}?return=${encodeURIComponent(location.pathname + location.search)}`);
  else location.reload();
});
const api = async (path, opts) => {
  const r = await net(path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
  return j;
};
// Feed pages: the server says how far back its answer really reaches (X-Feed-More-Before) when
// older data exists. In focus mode the list itself can be short even though there is more.
const feedApi = async (path) => {
  const r = await net(path);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
  const more = r.headers.get('X-Feed-More-Before');
  return { list: j, cursor: more ? new Date(more) : null };
};
const post = (path, body) => net(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify(body) });

// Screen readers hear status changes through one polite live region (the toast itself is visual only).
function announce(msg) {
  const a = $('#announcer'); if (!a || !msg) return;
  a.textContent = ''; clearTimeout(announce.t); announce.t = setTimeout(() => (a.textContent = msg), 60);
}
function toast(msg, ms_ = 2600) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false; announce(msg);
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms_);
}
// Backstop: a request or step that failed where nothing caught it says so once, in general words (its own text may be
// a server or browser detail); the browser still logs it for whoever is debugging.
window.addEventListener('unhandledrejection', () => toast('Something went wrong. Please try again.', 5000));

// ------------------------------------------------------------------ app naming & colour
const APPS = {
  'chrome.exe': 'Chrome', 'msedge.exe': 'Edge', 'firefox.exe': 'Firefox', 'brave.exe': 'Brave', 'opera.exe': 'Opera',
  'windowsterminal.exe': 'Terminal', 'cmd.exe': 'Command Prompt', 'powershell.exe': 'PowerShell', 'code.exe': 'VS Code',
  'cursor.exe': 'Cursor', 'explorer.exe': 'File Explorer', 'vmconnect.exe': 'Hyper-V', 'virtualboxvm.exe': 'VirtualBox', 'vmware.exe': 'VMware', 'remote-viewer.exe': 'QEMU/KVM', 'virt-viewer.exe': 'QEMU/KVM', 'mstsc.exe': 'Remote Desktop', 'msrdc.exe': 'Remote Desktop', 'notepad.exe': 'Notepad', 'discord.exe': 'Discord',
  'telegram.exe': 'Telegram', 'slack.exe': 'Slack', 'spotify.exe': 'Spotify', 'steam.exe': 'Steam', 'steamwebhelper.exe': 'Steam',
  'mstsc.exe': 'Remote Desktop', 'winword.exe': 'Word', 'excel.exe': 'Excel', 'powerpnt.exe': 'PowerPoint',
  'outlook.exe': 'Outlook', 'olk.exe': 'Outlook', 'ms-teams.exe': 'Teams', 'teams.exe': 'Teams', 'zoom.exe': 'Zoom',
  'obsidian.exe': 'Obsidian', 'notion.exe': 'Notion', 'docker desktop.exe': 'Docker Desktop', 'taskmgr.exe': 'Task Manager',
  'applicationframehost.exe': 'Windows app', 'systemsettings.exe': 'Settings', 'vlc.exe': 'VLC', 'claude.exe': 'Claude',
  '__audio': 'Conversation',
};
const COLORS = { Chrome: '#e3a008', Edge: '#0ea5e9', Firefox: '#f97316', 'VS Code': '#3b82f6', Cursor: '#6b7280',
  Terminal: '#475569', Discord: '#6366f1', Spotify: '#16a34a', Notepad: '#0891b2', Steam: '#1e3a8a', Telegram: '#0ea5e9',
  Slack: '#9333ea', Outlook: '#2563eb', Word: '#1d4ed8', Excel: '#15803d', Conversation: '#3fbf8f', 'File Explorer': '#ca8a04' };
function appName(a) {
  if (!a) return 'Unknown app';
  const k = a.toLowerCase();
  if (APPS[k]) return APPS[k];
  const s = a.replace(/\.exe$/i, '');
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function appColor(name) {
  if (COLORS[name]) return COLORS[name];
  let x = 0; for (const c of name) x = (x * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${x % 360} 55% 45%)`;
}
const BROWSER_SUFFIX = /\s+[-–—]\s+(Google Chrome|Microsoft​? Edge|Mozilla Firefox|Brave|Opera|Discord|Visual Studio Code|Cursor|Notepad|Spotify Premium)$/i;
function winName(w, app) {
  if (!w) return '';
  const s = w.replace(/^[^\p{L}\p{N}(\[#*]+/u, '').replace(BROWSER_SUFFIX, '').replace(/^\*/, '').trim();
  return s.toLowerCase() === appName(app).toLowerCase() || s.toLowerCase() === (app || '').toLowerCase() ? '' : s;
}
function deviceName(d) {
  return (d || '').replace(/\s*\((input|output)\)\s*$/i, '').replace(/^Desktop Microphone\s*/i, '').replace(/^\((.*)\)$/, '$1') || 'audio device';
}
const frameSrc = (f) => f.frameUrl ?? `/api/frame/${f.frame}`;    // saved session screenshots carry their own URL
function host(u) { try { return new URL(u).host.replace(/^www\./, ''); } catch { return ''; } }

// ------------------------------------------------------------------ state
const ALL_KINDS = ['saw', 'in', 'voice', 'typed', 'nav', 'act', 'seen'];   // the Event types facets (Received and Seen in passing: two-sided capture)
const S = {
  mode: 'live',            // live | day | search | session
  openSession: null,       // id of the one saved session open (mode 'session'): everything shown comes from it alone
  day: null,               // yyyy-mm-dd for day mode
  query: '',               // server-side search (search mode)
  filter: '',              // instant client-side filter
  app: new URLSearchParams(location.search).get('app') || localStorage.getItem('sp.app') || null,   // app filter (friendly name), sticky
  kinds: new Set(ALL_KINDS),
  events: new Map(),       // id -> event
  grew: new Map(),         // id of an AI answer / terminal output that just grew -> when (it settles in place once)
  termScroll: new Map(),   // terminal output: where its own scroll region was left
  newest: null, oldest: null, rangeStart: null,
  canLoadMore: true,
  pending: 0,              // live events buffered while scrolled down
  collapsed: new Set(),
  more: new Map(),         // card -> which of its rows show besides the newest few (see cardRows)
  openQuotes: new Set(), openDetails: new Set(),
  status: null,
  statusReq: 0,            // the latest /api/status asked for
  statusMin: 0,            // answers to requests before this one are dropped: the last one applied, or the last one an action asked for
  statusBusy: 0,           // how many are on their way
  captures: [],            // visible screen captures, chronological (for drawer prev/next)
  detailIdx: -1,
  sawTyping: false,
  loading: false,
};
const PAGE = 400;
const GAP_MS = 5 * 60_000;

// ------------------------------------------------------------------ data loading
// Rows this page already shows that the server has since named: a picture is stored before the AI has looked at it, as
// "Shared screen", and gets its app, window and address afterwards.
function renameRows(list) {
  let changed = 0;
  for (const ev of list) {
    const old = S.events.get(ev.id);
    if (!old || (old.app === ev.app && old.window === ev.window && old.url === ev.url && old.in_vm === ev.in_vm)) continue;
    S.events.set(ev.id, ev); changed++;
    // the app being filtered on got its real name: the filter goes with it
    if (S.app && S.app === appName(old.app) && ![...S.events.values()].some((x) => x.app && appName(x.app) === S.app)) S.app = appName(ev.app);
  }
  return changed;
}
function ingest(list) {
  let added = 0;
  for (const ev of list) {
    if (S.events.has(ev.id)) continue;
    // an AI answer / terminal output that grew: one row, updated in place (it settles once). The step it replaces, and
    // any earlier step of the same message (same origin) this tab still shows, even if it missed the one in between.
    const old = typeof ev.replaces === 'string' || typeof ev.origin === 'string'
      ? [...S.events.values()].filter((x) => x.id === ev.replaces || (typeof ev.origin === 'string' && (x.id === ev.origin || x.origin === ev.origin))).map((x) => x.id) : [];
    if (old.length) {
      S.grew.set(ev.id, Date.now());
      for (const id of old) { S.events.delete(id); if (S.openQuotes.delete(id)) S.openQuotes.add(ev.id); }
    }
    S.events.set(ev.id, ev); added++;
    if (ev.kind === 'input' && /^(text|key|keypress|keyboard|type|typing|text_input|clipboard|copy|paste)$/i.test(ev.action || '')) S.sawTyping = true;
    if (!S.newest || ms(ev.time) > ms(S.newest)) S.newest = ev.time;
    if (!S.oldest || ms(ev.time) < ms(S.oldest)) S.oldest = ev.time;
  }
  return added;
}

// The one place the Timeline is emptied (another session, day or search, a session deleted, a new recording): every
// event of every kind, the captures cached for the drawer, the open drawer, what was expanded, the counts, and a new
// generation so that any answer (feed, poll, catch-up, a session's record) still on its way for what was showing is
// dropped when it lands. loading: a reload follows (skeleton, polls wait); otherwise the empty Timeline shows now.
let feedGen = 0;
function resetTimeline({ loading = false } = {}) {
  feedGen++;
  S.events.clear(); S.newest = S.oldest = S.cursor = null; S.canLoadMore = true; S.pending = 0; S.late = false; S.sawTyping = false;
  S.collapsed.clear(); S.more.clear(); S.openQuotes.clear(); S.grew.clear(); S.termScroll.clear(); $('#newPill').hidden = true;
  closeDetail();                     // its screenshot belongs to what was showing
  rulerReset();
  S.captures = []; S.detailIdx = -1;
  S.loading = loading; renderProcessing();
  if (loading) renderSkeleton(); else { $('#timeline').setAttribute('aria-busy', 'false'); render(); }
  return feedGen;
}
// A new session or recording starts unfiltered: an app filter left from another one could hide everything in it.
function clearAppFilter() { S.app = null; localStorage.removeItem('sp.app'); }
// Actions, Engagement and Summary were read for what was showing. When that changes (another session, day or
// search, a new recording) drop them, and any answer still on its way, so the old ones never flash up again.
function flushViews({ actions = true, reload = true } = {}) {
  if (actions) { S.actions = null; S.jumpTo = null; S.openDetails.clear(); actionsReq++; if (S.view === 'actions') renderActions(); }
  EG.data = null; EG.id = null; EG.pick = null; EG.said = null; EG.sig = null; EG.type = ''; EG.req++;   // another session: All again
  netClear();
  if (S.view === 'engagement' || S.view === 'summary') { renderEngagement(); renderSummary(); if (reload) loadEngagement(); }
}
// Live shows the recording going on, from its start (Load earlier activity reaches back); with none, the last hour.
function liveStart() {
  if (S.status?.demo) return new Date(Date.now() - 60 * 60_000);   // the demo's canned activity is timed before its Start
  const t = S.status?.recording ? Date.parse(S.status.session?.started_at ?? '') : NaN;
  return Number.isNaN(t) ? new Date(Date.now() - 60 * 60_000) : new Date(t);
}

function dayBounds(d) {
  const start = new Date(`${d}T00:00:00`), end = new Date(start.getTime() + 864e5);
  return [start, end > new Date() ? new Date() : end];
}

async function loadInitial() {
  if (S.mode === 'session') return loadSessionTimeline();
  const gen = resetTimeline({ loading: true });
  let qs;
  if (S.mode === 'live') { S.rangeStart = liveStart(); qs = `start=${S.rangeStart.toISOString()}`; }
  else if (S.mode === 'day') { const [a, b] = dayBounds(S.day); S.rangeStart = a; qs = `start=${a.toISOString()}&end=${b.toISOString()}`; }
  else { S.rangeStart = new Date(Date.now() - 7 * 864e5); qs = `start=${S.rangeStart.toISOString()}&q=${encodeURIComponent(S.query)}`; }
  try {
    const { list, cursor } = await feedApi(`/api/feed?${qs}&limit=${PAGE}`);
    if (gen !== feedGen) return;
    S.cursor = cursor;
    ingest(list);
    S.canLoadMore = S.mode === 'live' || !!S.cursor;
    setBanner(null);
  } catch (e) { if (gen !== feedGen) return; setBanner(e.message, true); }
  if (gen !== feedGen) return;
  S.loading = false; $('#timeline').setAttribute('aria-busy', 'false'); render();
  if (S.view === 'actions') loadActions();
}

async function loadEarlier() {
  const from = S.mode === 'live' && S.rangeStart ? +S.rangeStart : Infinity;     // a recording just started: nothing in it yet
  if (!S.oldest && !S.cursor && from === Infinity) return;
  const gen = feedGen, btn = $('#moreBtn'); btn.disabled = true; btn.textContent = 'Loading…';
  const end = new Date(Math.min(S.oldest ? ms(S.oldest) : Infinity, S.cursor ? +S.cursor : Infinity, from) - 1);
  const floor = S.mode === 'day' ? S.rangeStart : S.mode === 'search' ? S.rangeStart : new Date(end - 6 * 3600_000);
  try {
    const q = S.mode === 'search' ? `&q=${encodeURIComponent(S.query)}` : '';
    const { list, cursor } = await feedApi(`/api/feed?start=${floor.toISOString()}&end=${end.toISOString()}&limit=${PAGE}${q}`);
    if (gen !== feedGen) { btn.disabled = false; return; }
    S.cursor = cursor;
    const added = ingest(list);
    const serverHasMore = !!S.cursor;
    if (S.mode === 'live') { S.rangeStart = floor; if (!S.cursor) S.cursor = floor; }   // next click: the 6 h before
    S.canLoadMore = serverHasMore || (S.mode === 'live' && added > 0);
    if (!added) toast(S.mode === 'live' ? 'Nothing earlier in the 6 hours before that.' : 'That’s everything in this range.');
  } catch (e) { if (gen !== feedGen) { btn.disabled = false; return; } toast(e.message); }
  btn.disabled = false; if (gen === feedGen) render();
}

// Further down the Timeline with something in it focused or selected: drawing it again would take that away
function inHand() {
  const t = $('#timeline'), sel = getSelection();
  return S.view === 'timeline' && window.scrollY > 250 && (t.contains(document.activeElement) || (!!sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.getRangeAt(0).intersectsNode(t)));
}
// New rows wait behind the pill: drawn when it is pressed, or on the way back up
function showLater(added) {
  S.pending += added; S.late = true;
  if (S.pending) { $('#newCount').textContent = S.pending; $('#newPill').hidden = false; }
  rulerReload();
}
async function poll() {
  if (S.mode !== 'live' || S.loading || document.hidden) return;
  const gen = feedGen;
  try {
    const list = await api(`/api/feed?${S.newest ? `since=${encodeURIComponent(S.newest)}` : `start=${S.rangeStart.toISOString()}`}&limit=${PAGE}`);
    if (gen !== feedGen || S.mode !== 'live') return;
    const added = ingest(list);
    if (!added) return;
    if (window.scrollY > 250) showLater(added); else keepPlace(render);
  } catch { /* status pill reports connectivity */ }
}

// Live, after a stopped session is finished: rows the screen reader wrote late carry times before the newest one
// shown, so poll() (since the newest) misses them. Read the range again and add what's new; what's open stays open.
async function catchUp() {
  if (S.mode !== 'live' || S.loading || !S.rangeStart) return poll();
  const gen = feedGen;
  try {
    const { list } = await feedApi(`/api/feed?start=${S.rangeStart.toISOString()}&limit=${PAGE}`);
    if (gen !== feedGen || S.mode !== 'live') return;
    const named = renameRows(list), added = ingest(list);
    if (added || named) { if (inHand()) showLater(added); else keepPlace(render); }
    return true;
  } catch { /* status pill reports connectivity */ }
}

// ------------------------------------------------------------------ status / recording control
// poll: the timer's. It waits its turn while a request is on its way, so a slow server is asked once at a time and its
// answers still count; one that hangs is given up (the server then shows as unreachable).
const STATUS_WAIT = 20_000;
async function refreshStatus({ poll = false } = {}) {
  if (poll && S.statusBusy) return;
  let st;
  const g = ++S.statusReq;
  if (!poll) S.statusMin = g;                        // something was just done here: what was asked before it is out of date
  S.statusBusy++;
  // unreachable: keep what this version can do (features), so wording and capabilities stay right
  try { st = await api('/api/status', { signal: AbortSignal.timeout(STATUS_WAIT) }); } catch { st = { reachable: false, recording: false, viewerDown: true, signedOut: S.signedOut, features: S.status?.features }; }
  finally { S.statusBusy--; }
  if (g < S.statusMin) return;                     // this answer (or failure) is stale
  S.statusMin = g;
  if (!st.viewerDown) signedIn();
  if (S.status && !st.viewerDown && !!S.status.recording !== !!st.recording && !recAction) announce(st.recording ? 'Recording started' : 'Recording stopped');
  S.status = st;
  if (!st.viewerDown) S.account = st.account ?? null;
  renderAccount();
  renderTrainingNav();
  if (TR.wanted && !st.viewerDown) {                // the page was left on Training data: known now whether it is there
    TR.wanted = false;
    if (TR.on) setView('training'); else localStorage.setItem('sp.view', S.view);
  }
  applyFlavour(st.features);
  renderRecControl();
  $('#askBtn').title = 'Ask the local AI about your activity (A)';
  $('#askModel').textContent = !st.ai || st.ai.local ? 'Answers come from a model on this computer; nothing leaves it.'
    : `Answers come from ${st.ai.model} at ${st.ai.where}: your question and the activity it looks up are sent there.`;
  renderModelBar();
  renderProcessing();
  renderSaved();
  trackProcessing(st);
  trackReader(st);
  if (!S.events.size && !S.loading) render();      // refresh empty-state wording
  if (!st.viewerDown && !recAction) {               // (this tab's own Start handles its switch itself)
    const now = { rec: !!st.recording, id: st.session?.id ?? null }, was = statusSeen;
    statusSeen = now;
    if (was && (was.rec !== now.rec || was.id !== now.id)) {
      // recording started or stopped elsewhere (another tab, the tray, the server ending it): what's shown is stale
      // (live follows the new recording, which starts unfiltered; a day, search or session being looked at stays as it is)
      if (now.rec && S.mode === 'live' && !S.openSession) { if (was.id !== now.id) clearAppFilter(); flushViews(); loadInitial(); }
      else flushViews({ actions: false });
    }
  }
}
let statusSeen = null;                               // { rec, id } last seen by refreshStatus

// While recording, the AI finishes with a picture well after it was taken: what it found is older than the newest row, so
// asking for newer rows only (poll) would miss it. Every time it finishes one, the live feed is read again from its start.
let readerDone = null;                               // reader.done this page has caught up with
function trackReader(st) {
  const done = st.recording || procList().some((x) => x.stage === 'reading') ? st.reader?.done : null;
  if (done == null || done === readerDone || S.mode !== 'live' || S.loading) return;
  catchUp().then((ok) => { if (ok) readerDone = done; });
}

// ---- after Stop: what is still being finished (status.processing) ----------------
// The server lists each session it is still finishing: 'reading' (the last screenshots), 'saving' (its actions),
// 'building' (engagements + AI summary). Until it is done, items keep appearing: the pill, a banner over every
// view and the Sessions row say so, and the views refresh themselves once it is.
const PROC_BADGE = { reading: 'Reading screenshots…', saving: 'Saving actions…', building: 'Building AI…' };
const procList = () => {
  const st = S.status;
  return st && !st.viewerDown && !st.signedOut && Array.isArray(st.processing) ? st.processing.filter((x) => x && x.id && PROC_BADGE[x.stage]) : [];
};
const procOf = (id) => procList().find((x) => x.id === id) ?? null;
const procName = (x) => (x.name ? `“${truncate(x.name, 40)}”` : 'the last session');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function procPill(x) {
  if (x.stage === 'reading') return `Finishing · reading ${x.remaining ? plural(x.remaining, 'screenshot') : 'final screenshots'}`;
  return x.stage === 'saving' ? 'Finishing · saving actions' : 'Finishing · building AI';
}
function procMessage(x) {
  const n = procName(x);
  if (x.stage === 'reading') return `Reading final screenshots for ${n}${x.remaining ? ` (${x.remaining} left)` : ''} — more actions and engagements will appear shortly.`;
  if (x.stage === 'saving') return `Saving final actions for ${n} — updating Timeline and Sessions…`;
  return `Building engagements and AI summary for ${n} — new items will appear automatically when ready.`;
}
// While recording, on the views that show what the AI finds: is it reading, how much is left, or why nothing comes.
// { state: 'busy' | 'idle' | 'off', msg, side } or null when there is nothing to say.
function readerWork() {
  const st = S.status, r = st?.reader;
  if (!st?.recording || st.viewerDown || st.signedOut || !r || S.openSession || S.mode !== 'live' || !['timeline', 'actions', 'engagement', 'summary'].includes(S.view)) return null;
  if (!st.ai) return { state: 'off', msg: 'No AI model is connected, so what you do can’t be turned into actions or engagements. Connect one in Settings › AI model.', side: '' };
  if (!r.looking && !r.waiting) return st.ai.up === false
    ? { state: 'off', msg: 'Can’t reach the AI model, so no new actions or engagements can be found right now.', side: '' }
    : { state: 'idle', msg: 'The AI has read everything so far. New actions appear here a little after you do something.', side: '' };
  const n = r.queued + (r.looking ? 1 : 0), left = r.looks ? (r.busyMs / r.looks) * n - (r.look_ms ?? 0) : null;
  return { state: 'busy', msg: 'The AI is reading your screen. New actions and engagements appear here as it goes.',
    side: `${plural(n, 'picture')} left${left === null ? '' : left < 50_000 ? ' · under a minute' : ` · about ${Math.round(left / 60_000) || 1} min`}` };
}
const clock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const procSince = { key: null, at: 0 };              // the step after Stop that shows, and when this page first saw it
function procTick() { if (procSince.key && !$('#procBanner').hidden) $('#procSide').textContent = clock(performance.now() - procSince.at); }
function renderProcessing() {
  const list = procList(), box = $('#procBanner'), text = $('#procText'), work = list.length ? null : readerWork();
  box.setAttribute('aria-live', work && work.state !== 'off' ? 'off' : 'polite');        // busy and idle take turns all the time: not read out each time
  if (work) {
    procSince.key = null;
    if (text.textContent !== work.msg) text.textContent = work.msg;
    $('#procSide').textContent = work.side;
    box.dataset.stage = work.state; box.hidden = false;
    return;
  }
  if (!list.length) { procSince.key = null; if (!box.hidden) { box.hidden = true; text.textContent = $('#procSide').textContent = ''; delete box.dataset.stage; } return; }
  const key = `${list[0].id} ${list[0].stage}`;
  if (procSince.key !== key) Object.assign(procSince, { key, at: performance.now() });
  procTick();
  const msg = procMessage(list[0]) + (list.length > 1 ? ` Also finishing ${plural(list.length - 1, 'other session')}.` : '');
  if (text.textContent !== msg) text.textContent = msg;              // unchanged: nothing re-announced
  box.dataset.stage = list[0].stage;
  box.hidden = false;
}
// A session leaving 'reading'/'saving' has all its actions; leaving the list altogether, everything is written.
// Refresh what is showing and say so.
const PROC = { seen: null };                         // id -> { id, name, stage } last seen
function trackProcessing(st) {
  if (st.viewerDown || st.signedOut) return;
  const now = new Map(procList().map((x) => [x.id, x])), was = PROC.seen;
  PROC.seen = now;
  if (!was) return;
  for (const [id, before] of was) {
    const cur = now.get(id);
    if (cur?.stage === before.stage) continue;
    if (!cur) processed(id, before, true);
    else if (before.stage !== 'building' && cur.stage === 'building') processed(id, before, false);
  }
}
function processed(id, before, done) {
  // never a full reload under an open screenshot drawer (resetTimeline closes it): the toast says what changed
  if (S.mode === 'session') { if (S.view === 'timeline' && S.openSession === id && !$('#detail').classList.contains('open')) loadInitial(); }
  else catchUp();                                    // whatever view shows: Applications and the Timeline are drawn from the same rows
  if (S.view === 'actions') loadActions();
  if (S.view === 'sessions' && !SS.renaming) loadSessions();
  if (S.view === 'engagement' || S.view === 'summary') loadEngagement();
  const n = before.name ? `“${truncate(before.name, 40)}”` : '';
  toast(!done ? `All actions saved for ${n || 'the last session'} — still building engagements and the AI summary…`
    : before.stage === 'building' ? `Session ${n ? `${n} ` : ''}is ready — all actions, engagements and summary are up to date.`
    : `Session ${n ? `${n} ` : ''}finished — all actions saved.`, 6000);
}

// ---- signed-in person ---------------------------------------------------------
// Only a server that signs people in sends status.account ({ name, signOut, signIn }); every other
// copy leaves it out, so the badge never shows there.
function renderAccount() {
  const a = S.account, box = $('#account');
  box.hidden = !a?.name || S.signedOut;
  if (box.hidden) return;
  $('#accountName').textContent = a.name;
  $('#accountName').title = `Signed in as ${a.name}`;
  $('#accountInitials').textContent = initials(a.name);
  const f = $('#signOutForm');
  f.hidden = !a.signOut;
  if (a.signOut) f.setAttribute('action', a.signOut);
  $('#signOutBtn').setAttribute('aria-label', `Sign out ${a.name}`);
}

// ---- local AI model (Ollama) ----------------------------------------------
let asking = false;
function renderModelBar() {
  const st = S.status ?? {}, bar = $('#modelBar'), btn = $('#modelBtn'), txt = $('#modelText');
  if (st.ai) {                       // a model the backend reaches over the network (LiteLLM, vLLM, Ollama /v1)
    const ai = st.ai, where = ai.local ? 'on this computer' : `at ${ai.where}`;
    bar.dataset.state = ai.up ? 'on' : 'off'; btn.hidden = true;
    txt.replaceChildren(ai.up ? `AI model: ${ai.model}` : 'AI model isn’t answering',
      h('small', {}, ai.up ? (ai.hasModel === false ? `Connected ${where}, but it doesn’t list “${ai.model}”.` : `Connected ${where}.`) : `Tried ${ai.where}: ${ai.error ?? 'no answer'}.`));
    $('#askSend').disabled = asking || !ai.up;
    $('#askInput').placeholder = ai.up ? 'e.g. what was I working on this morning?' : 'The AI model isn’t answering';
    return;
  }
  bar.dataset.state = 'off'; btn.hidden = false; btn.textContent = 'Settings';
  txt.replaceChildren('No AI model connected', h('small', {}, 'Connect one in Settings › AI model.'));
  $('#askSend').disabled = true;
  $('#askInput').placeholder = 'Connect an AI model in Settings to ask questions';
}
$('#modelBtn').addEventListener('click', () => { closeAll(); openSettings('ai'); });

// ---- recording control ----------------------------------------------------
let recAction = null;                       // 'start' | 'stop' while in flight (this tab)
// "Chrome, ha - hands up - Notepad +2": app names are prettified, window titles shortened
const onlyLabel = (pats) => {
  const nice = pats.map((p) => APPS[(p + '.exe').toLowerCase()] || APPS[p.toLowerCase()] || (/\s/.test(p) ? `“${truncate(p, 28)}”` : appName(p)));
  return nice.length > 2 ? `${nice.slice(0, 2).join(', ')} +${nice.length - 2}` : nice.join(', ');
};

function renderRecControl() {
  const st = S.status || {};
  $('#demoTag').hidden = !st.demo;
  const rec = $('#rec'), text = $('#recText'), stop = $('#stopBtn'), start = $('#startBtn');
  const busy = recAction || st.busy;          // st.busy: another tab/window is starting/stopping
  const only = st.active?.only || [];
  if (SHARE.stream && st.recording && st.session?.id) sessionStorage.setItem('sp.shareSession', st.session.id);   // this tab shares into it
  const proc = procList(), finishing = !busy && !st.recording && !st.viewerDown && !st.signedOut && proc.length > 0;
  rec.className = 'rec ' + (busy ? 'err' : st.recording ? 'on' : st.viewerDown ? 'err' : finishing ? 'proc' : 'off');

  if (st.signedOut) text.textContent = 'Signed out';
  else if (st.viewerDown) text.textContent = T('serverDown', 'Can’t reach the server — trying again');
  else if (busy === 'start') text.textContent = 'Starting recorder…';
  else if (busy === 'stop') text.textContent = 'Stopping…';
  else if (busy === 'restart') text.textContent = 'Switching windows…';
  else if (st.recording) {
    const what = only.length ? `${onlyLabel(only)} only` : 'everything';
    text.textContent = `Recording ${what}${st.last_capture ? ' · ' + ago(st.last_capture) : ''}${st.active?.typing ? ' · typing on' : ''}`;
    if (st.session?.name) text.prepend(h('span', { class: 'sess-name' }, `${truncate(st.session.name, 30)} · `));
    text.title = (only.length ? `Only windows matching: ${only.join(', ')}${st.active.audio_off ? ' · audio off' : ''}` : 'All apps, plus mic & speaker audio')
      + (st.active?.typing ? ' · typed text is recorded' : '');
  } else if (finishing) { text.textContent = procPill(proc[0]); text.title = procMessage(proc[0]); }
  else { text.textContent = 'Not recording'; text.title = ''; }
  // st.sharing counts this tab's own share from before a reload (its last frames are still recent): that isn't another window
  const elsewhere = !!st.sharing && sessionStorage.getItem('sp.shareSession') !== (st.session?.id ?? '');
  if (st.recording && sharesScreen() && !SHARE.stream && !busy)
    text.textContent += elsewhere ? ' · shared from another window' : ' · waiting for the screen share';
  // after a reload the page has lost its share: offer to share again into the same session before the server ends it
  $('#reshareBtn').hidden = !(st.recording && sharesScreen() && !SHARE.stream && !elsewhere && !busy && !st.viewerDown);

  const controllable = (st.demo || st.can_control) && !st.viewerDown;
  stop.hidden = !controllable || !st.recording || !!busy;
  $('#editBtn').hidden = stop.hidden || !only.length;                 // add/remove windows: only in focus mode
  $('#editCount').textContent = only.length > 1 ? String(only.length) : '';
  start.hidden = !controllable || st.recording || !!busy;
  if (!controllable && !st.viewerDown && !st.recording) text.textContent += ' · start it from Windows';

  // the highlighted (and first-focused) choice: the last one used, if this version offers it
  const offered = [...document.querySelectorAll('#startMenu [data-mode]')].filter((b) => !b.hidden && !b.classList.contains('cap-off')).map((b) => b.dataset.mode);
  let def = localStorage.getItem('sp.recMode') === 'all' ? 'all' : 'pick';
  if (!offered.includes(def)) def = offered[0];
  document.querySelectorAll('#startMenu [data-mode]').forEach((b) => b.classList.toggle('default', b.dataset.mode === def));
  renderTrainingNotice(st);
  if (start.hidden) closeMenu();
}
// Training telemetry: only a server that feeds a training dataset sends status.training ({ enabled, notice }); the start
// menu then says so before anything is recorded (and the Record choices point to it). Never shown otherwise.
function renderTrainingNotice(st) {
  const n = $('#trainNotice'), tr = st?.training;
  const on = !!(tr && tr.enabled === true && typeof tr.notice === 'string' && tr.notice.trim());
  n.hidden = !on;
  n.textContent = on ? tr.notice.trim().slice(0, 300) : '';
  document.querySelectorAll('#startMenu [data-mode]').forEach((b) => (on ? b.setAttribute('aria-describedby', 'trainNotice') : b.removeAttribute('aria-describedby')));
}

// ---- after Stop: the operator's own JSON at once ------------------------------------------------
// The session file (same as Sessions › JSON: no screenshots, nothing only admins get) for the session just stopped,
// offered until dismissed or the next recording starts.
const SAVED = { id: null, name: '' };
function showSaved(id, name) {
  if (!id) return;
  Object.assign(SAVED, { id, name: name || '' });
  renderSaved();
}
function renderSaved() {
  const box = $('#savedBanner'), a = $('#procJson');
  const show = !!SAVED.id && !S.status?.recording;
  box.hidden = !show; a.hidden = !show;
  if (!show) return;
  const n = SAVED.name ? `“${truncate(SAVED.name, 40)}”` : 'This session';
  $('#savedText').textContent = `${n} is saved. Its file is ready now; engagements and the summary are added when they finish.`;
  a.setAttribute('href', `/api/sessions/${encodeURIComponent(SAVED.id)}.json`);
  a.setAttribute('aria-label', `Download ${SAVED.name ? truncate(SAVED.name, 40) : 'session'} as JSON`);
}
$('#procJson').addEventListener('click', (e) => saveFile(e));
$('#savedClose').addEventListener('click', () => { SAVED.id = null; renderSaved(); $('#startBtn').hidden ? $('#main').focus() : $('#startBtn').focus(); });

function openMenu() {
  const m = $('#startMenu');
  m.hidden = false; $('#startBtn').setAttribute('aria-expanded', 'true');
  const items = [...m.querySelectorAll('[data-mode]')].filter((b) => b.getClientRects().length);
  (items.find((b) => b.classList.contains('default')) ?? items[0])?.focus();
}
function closeMenu() { $('#startMenu').hidden = true; $('#startBtn').setAttribute('aria-expanded', 'false'); }

async function setRecording(action, mode, apps) {
  if (recAction) return;
  closeMenu();
  recAction = action; renderRecControl();
  if (mode) localStorage.setItem('sp.recMode', mode);
  let waiting = false;                               // the Timeline was emptied for a start that hasn't been confirmed
  try {
    const typing = $('#typingOpt').checked;
    if (action === 'start') localStorage.setItem('sp.typing', typing ? '1' : '');
    const name = action === 'start' ? (S.pendingName ?? $('#sessionName').value).trim() : '';
    S.pendingName = null;
    const screenshots = $('#shotsOpt').checked;
    if (action === 'start') localStorage.setItem('sp.shots', screenshots ? '1' : '');
    if (action === 'start' && sharesScreen()) { SHARE.endedDuringStart = false; await startShare(); }      // throws if the share dialog is cancelled
    const r = await post('/api/recording', { action, mode, ...(action === 'restart' ? {} : { typing }), ...(action === 'start' ? { screenshots } : {}),
      ...(apps ? { apps } : {}), ...(name ? { name } : {}) });
    if (action === 'start') { $('#sessionName').value = ''; clearAppFilter(); SAVED.id = null; renderSaved(); }
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    if (action === 'start') { goLive({ load: false }); waiting = true; }   // nothing of what was showing stays while it starts
    if (action === 'start' || action === 'restart') {   // first frame can take a few seconds (longer on first ever run)
      let ok = false;
      for (let i = 0; i < 40 && !ok; i++) { await new Promise((res) => setTimeout(res, 1500)); recAction = action; await refreshStatus(); ok = S.status?.recording; }
      if (!ok) throw new Error('the recording didn’t start within a minute — try again');
      const only = S.status.active?.only || [];
      if (action === 'start') statusSeen = { rec: true, id: S.status.session?.id ?? null };
      recAction = null; renderRecControl();       // it's recording: say so, and offer Stop, now (not after one more status round trip)
      toast(action === 'restart' ? `Now recording ${onlyLabel(only)}` : only.length ? `Recording ${onlyLabel(only)} only — other apps and audio are ignored` : 'Recording everything');
      if (action === 'start') {        // show the new recording only: leave any session, day or search, drop what was read for them
        waiting = false; goLive();
        if (S.view === 'sessions') loadSessions();
        if (SHARE.endedDuringStart) { SHARE.endedDuringStart = false; return setRecording('stop'); }
      }
    } else {
      const ended = SHARE.ended; SHARE.ended = false;
      const stopped = S.status?.session ?? null;                  // the session this Stop ends (status before it)
      stopShare();
      recAction = null;
      if (stopped?.id) showSaved(stopped.id, stopped.name);
      await refreshStatus();                       // single status refresh: shows #rec.proc if finishing, never cancels the Stop announcement
      const st = S.status ?? {}, working = procList().length > 0 || !!st.ai?.up || !!(st.reader?.waiting || st.reader?.draining);
      toast(!working ? `${ended ? 'Screen share ended' : 'Recording stopped'} — session saved (see Sessions)`
        : ended ? 'Screen share ended — finishing final screenshots and engagements…' : 'Recording stopped — finishing final actions and engagements…', working ? 6000 : 2600);
      if (S.view === 'sessions') loadSessions();
      if (S.mode === 'live') render();
      return;
    }
  } catch (e) {
    if (action === 'start') stopShare();
    toast(`Couldn’t ${action} recording: ${e.message}`, 6000);
  }
  recAction = null;
  await refreshStatus();
  if (waiting && S.mode === 'live') loadInitial();   // the start failed: show what there is again
  else if (S.mode === 'live' && !S.loading) render();   // (never over a load in progress: it paints when it lands)
}

// ---- screen-share recorder (backends whose features.capture is 'screen-share') ---------------
// The page records what you share: every 2 s it looks at a small copy of the picture and, when it
// has changed (or the shared window's title has), sends a full frame to /api/capture. The server
// reads its text and keeps the picture only if "Keep screenshots" is on. A heartbeat every 15 s
// tells the server the share is still live; without it the server ends the session.
const SHARE = { stream: null, video: null, timer: null, last: null, label: '', sentAt: 0, beatAt: 0, sending: false, endedDuringStart: false, ended: false, settle: false };
const sharesScreen = () => S.status?.features?.capture === 'screen-share';
async function startShare() {
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('this browser can’t share its screen');
  let stream;
  // cursor: 'always' puts the pointer in the picture (where supported; browsers that don't know it ignore it)
  try { stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 2, cursor: 'always' }, audio: false, selfBrowserSurface: 'exclude', surfaceSwitching: 'include' }); }
  catch (e) { throw new Error(e.name === 'NotAllowedError' ? 'choose a screen, window or tab to share' : e.message); }
  stopShare();
  const track = stream.getVideoTracks()[0];
  const video = Object.assign(document.createElement('video'), { muted: true, playsInline: true, srcObject: stream });
  await video.play().catch(() => {});
  Object.assign(SHARE, { stream, video, last: null, label: '', sentAt: 0, beatAt: 0, settle: false });
  if (S.status?.recording && S.status.session?.id) sessionStorage.setItem('sp.shareSession', S.status.session.id);   // (a new one: renderRecControl)
  track.addEventListener('ended', () => {
    if (SHARE.stream !== stream) return;
    stopShare();
    if (recAction === 'start') { SHARE.endedDuringStart = true; return; }
    if (S.status?.recording && !recAction) { SHARE.ended = true; setRecording('stop'); }   // the stop toast says the share ended
    else renderRecControl();
  });
  SHARE.timer = setInterval(shareTick, 2000);
  setTimeout(shareTick, 600);
}
function stopShare() {
  clearInterval(SHARE.timer); SHARE.timer = null;
  sessionStorage.removeItem('sp.shareSession');
  SHARE.stream?.getTracks().forEach((t) => t.stop());
  SHARE.stream = null; SHARE.video = null;
}
async function reshare() {
  const b = $('#reshareBtn');
  if (SHARE.stream || b.disabled) return;
  b.disabled = true;
  try {
    await startShare();                          // on this click: the browser asks what to share
    renderRecControl();
    toast('Sharing again — still recording into the same session');
  } catch (e) { toast(`Couldn’t share the screen: ${e.message}`, 6000); }
  finally { b.disabled = false; refreshStatus(); }
}
$('#reshareBtn').addEventListener('click', reshare);
function shareLabel(track) {
  const kind = track.getSettings?.().displaySurface;
  const raw = (track.label || '').trim();
  // Chrome labels a whole screen "screen:0:0"; a window or tab by its title
  const title = /^(screen|window|web-contents-media-stream):/i.test(raw) || /^[\w+/=-]{16,}$/.test(raw) || !raw ? '' : raw;   // ids aren't titles
  return { surface: kind || 'monitor', title: kind === 'monitor' ? 'Entire screen' : title || (kind === 'browser' ? 'Browser tab' : 'Shared window') };
}
async function shareTick() {
  const v = SHARE.video, track = SHARE.stream?.getVideoTracks()[0];
  if (track && track.readyState === 'ended') { stopShare(); renderRecControl(); return; }
  if (!v || !track || SHARE.sending || !v.videoWidth) return;
  const { surface, title } = shareLabel(track);
  // a 96x54 grey copy is enough to tell whether anything visible changed: a few words typed
  // change a handful of its cells clearly, video noise changes many cells a little
  const W = 96, H = 54, small = new OffscreenCanvas(W, H), sx = small.getContext('2d', { willReadFrequently: true });
  sx.drawImage(v, 0, 0, W, H);
  const px = sx.getImageData(0, 0, W, H).data, grey = new Uint8Array(W * H);
  for (let i = 0; i < grey.length; i++) grey[i] = (px[i * 4] * 3 + px[i * 4 + 1] * 6 + px[i * 4 + 2]) / 10;
  let cells = 0;
  if (SHARE.last) for (let i = 0; i < grey.length; i++) if (Math.abs(grey[i] - SHARE.last[i]) > 24) cells++;
  const now = Date.now();
  const changed = !SHARE.last || title !== SHARE.label || cells >= 4 || now - SHARE.sentAt > 5 * 60_000;
  // after a change, the first tick with the screen still: one more (settled) picture, so every step has a before
  // and an after (the change may have been caught mid-way)
  const settled = !changed && SHARE.settle && cells === 0;
  if (!changed && !settled && now - SHARE.beatAt < 15_000) return;
  SHARE.sending = true;
  try {
    let body = null;
    if (changed || settled) {
      // up to 1920 px wide at JPEG 0.8: one upload for the screen reader, OCR and the training dataset
      const scale = Math.min(1, 1920 / v.videoWidth), c = new OffscreenCanvas(Math.round(v.videoWidth * scale), Math.round(v.videoHeight * scale));
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      body = await c.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    }
    const r = await net('/api/capture', { method: 'POST', body, headers: { 'X-SP-Viewer': '1', 'Content-Type': body ? 'image/jpeg' : 'text/plain',
      'X-AL-Title': encodeURIComponent(title), 'X-AL-Surface': surface } });
    if (r.status === 409) { stopShare(); refreshStatus(); return; }          // the session ended on the server
    SHARE.beatAt = now;
    if (changed && r.ok) { SHARE.settle = !!SHARE.last; SHARE.last = grey; SHARE.label = title; SHARE.sentAt = now; }   // (the first picture is no change)
    else if (settled && r.ok) SHARE.settle = false;
  } catch { /* offline for a moment: the next tick retries */ }
  finally { SHARE.sending = false; }
}

// ---- window picker ("choose what to record", like Teams' share-a-window) ----
// (Needs a recorder that can list windows: pick_scope true. The Windows recorder at tag archive/multi-flavour
// matched its include list as "case-insensitive contains on app name OR window title", so:)
//  - a WINDOW is selected by its title (e.g. "ha - hands up - Notepad"); it's recorded while its
//    title still contains that text (renaming the file / switching channel stops it),
//  - a WHOLE APP is selected by its process name (all its windows, current and future),
//  - browser windows can only be selected as the whole browser: their title changes with every tab.
// Multi-select: any mix of windows and apps. While recording, "Windows" reopens this to add or
// remove some; the recorder restarts with the new list (a few seconds' gap).
const procKey = (p) => (p || '').replace(/\.exe$/i, '');
const BROWSERS = /^(chrome|msedge|firefox|brave|opera|vivaldi|arc)$/i;
const PK = { sel: new Map(), wins: [], mode: 'start', lastFocus: null };   // sel: lowercased pattern -> pattern
// A window's include pattern: its title minus unsaved/status markers, cut at characters the
// recorder's command line can't carry (server rejects the same set).
function titlePattern(title) {
  const t = (title || '').replace(/^[\s*●◑•]+/u, '').trim();
  const parts = t.split(/[",#%^`\r\n\t]|::/).map((x) => x.trim()).filter((x) => x.length >= 3);
  const best = parts.sort((a, b) => b.length - a.length)[0] || '';
  return best.slice(0, 120).trim();
}
const winPattern = (w) => (BROWSERS.test(procKey(w.process)) ? procKey(w.process) : titlePattern(w.title) || procKey(w.process));
const pkHas = (pat) => PK.sel.has(pat.toLowerCase());
const pkLabel = (pat) => { const w = PK.wins.find((x) => winPattern(x).toLowerCase() === pat.toLowerCase());
  return APPS[(pat + '.exe').toLowerCase()] || (w ? truncate(w.title, 40) : truncate(pat, 40)); };

function pickerRender() {
  const body = $('#pickerBody'), list = PK.wins;
  const appIconFor = (w) => w.icon ? h('img', { src: w.icon, alt: '' }) : monogram(appName(w.process), appColor(appName(w.process)));
  const nameOf = (w) => APPS[(w.process || '').toLowerCase()] || (w.name && !/\.exe$/i.test(w.name) ? w.name : appName(w.process));
  if (!list.length) { body.replaceChildren(h('div', { class: 'picker-state' }, icon('inbox'), 'No application windows are open.')); pickerCount(); return; }
  // whole-app chips, one per app with an open window
  const apps = new Map();
  for (const w of list) { const k = procKey(w.process); if (!apps.has(k.toLowerCase())) apps.set(k.toLowerCase(), { k, w }); }
  const chips = [...apps.values()].map(({ k, w }) => h('button', { class: 'pick-chip', type: 'button', 'aria-pressed': String(pkHas(k)),
    title: BROWSERS.test(k) ? `Every ${nameOf(w)} window and tab` : T('pickWholeTitle', `Every ${nameOf(w)} window, including ones opened later`, { name: nameOf(w) }),
    onclick: () => pickerToggle(k) }, appIconFor(w), `All ${nameOf(w)}`));
  // selected things that aren't open right now (kept unless removed)
  const openPats = new Set([...list.map((w) => winPattern(w).toLowerCase()), ...apps.keys()]);
  const gone = [...PK.sel.values()].filter((p) => !openPats.has(p.toLowerCase()));
  const tiles = list.map((w) => {
    const k = procKey(w.process), pat = winPattern(w), browser = BROWSERS.test(k);
    // a window titled just like its app ("Claude" in claude.exe) IS the app pattern: the tile
    // toggles it directly instead of being "covered" by the All-app chip
    const viaApp = !browser && pat.toLowerCase() !== k.toLowerCase() && pkHas(k);
    const on = pkHas(pat) || viaApp;
    return h('button', { class: 'pick-tile' + (viaApp ? ' covered' : ''), type: 'button', 'data-proc': k, 'data-pat': pat,
      'aria-pressed': String(on), title: browser ? `${nameOf(w)}: selecting this records every ${nameOf(w)} tab` : `${nameOf(w)} — ${w.title}`,
      onclick: () => (viaApp ? toast(`Covered by “All ${nameOf(w)}”. Untick that to choose single windows.`) : pickerToggle(pat)) },
      h('div', { class: 'pick-thumb' },
        w.thumb && !w.self ? h('img', { class: 'shot', src: w.thumb, alt: '' }) : h('div', { class: 'min' }, w.icon ? h('img', { src: w.icon, alt: '' }) : '', w.self ? 'Activity Log' : w.minimized ? 'Minimised' : 'No preview'),
        viaApp ? h('span', { class: 'via' }, `All ${nameOf(w)}`) : browser ? h('span', { class: 'via' }, 'Whole browser') : '',
        h('span', { class: 'pick-check', 'aria-hidden': 'true' }, icon('check'))),
      h('div', { class: 'pick-meta' }, appIconFor(w), h('span', {}, h('b', {}, nameOf(w)),
        h('small', {}, w.self ? 'Showing this Activity Log — never recorded itself' : w.title))));
  });
  body.replaceChildren(
    PK.mode === 'edit' ? h('p', { class: 'pick-warn' }, 'Recording pauses for a few seconds while it switches to the new selection.') : '',
    h('p', { class: 'pick-section-label' }, T('pickWholeApps', 'Whole apps')), h('div', { class: 'pick-chips' }, chips),
    gone.length ? h('p', { class: 'pick-section-label' }, 'Selected, but not open right now') : '',
    gone.length ? h('div', { class: 'pick-chips' }, gone.map((p) => h('button', { class: 'pick-chip gone', type: 'button', 'aria-pressed': 'true',
      title: `Recorded whenever a window or app matching “${p}” is focused. Click to remove.`, onclick: () => pickerToggle(p) }, truncate(p, 50), icon('x')))) : '',
    h('p', { class: 'pick-section-label' }, T('pickWindows', 'Windows')), h('div', { class: 'pick-grid' }, tiles));
  pickerCount();
}
function pickerToggle(pat) {
  const key = pat.toLowerCase();
  if (PK.sel.has(key)) PK.sel.delete(key);
  else {
    PK.sel.set(key, pat);
    // choosing a whole app makes its single-window entries redundant
    for (const w of PK.wins) if (procKey(w.process).toLowerCase() === key && winPattern(w).toLowerCase() !== key) PK.sel.delete(winPattern(w).toLowerCase());
  }
  const scroll = $('#pickerBody').scrollTop; pickerRender(); $('#pickerBody').scrollTop = scroll;
}
function pickerCount() {
  const n = PK.sel.size;
  $('#pickCount').textContent = n ? `${n} selected` : T('pickNone', 'Select at least one window');
  $('#pickerStart').disabled = !n || (PK.mode === 'edit' && sameSet([...PK.sel.keys()], PK.initial));
}
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
async function openPicker(mode = 'start') {
  PK.mode = mode; PK.lastFocus = document.activeElement;
  $('#pickerScrim').hidden = false;
  $('#pickerTitle').textContent = mode === 'edit' ? 'Change what’s being recorded' : 'Choose what to record';
  $('#pickerStart').textContent = mode === 'edit' ? 'Update recording' : 'Start recording';
  $('#pickTyping').closest('label').hidden = mode === 'edit';            // typing stays as it is mid-recording
  $('#pickShots').closest('label').hidden = mode === 'edit';
  $('#pickShots').checked = $('#shotsOpt').checked;
  $('#pickName').hidden = mode === 'edit';
  if (mode !== 'edit') $('#pickName').value = $('#sessionName').value;
  $('#pickTyping').checked = $('#typingOpt').checked;
  $('#pickerBody').replaceChildren(h('div', { class: 'picker-state' }, h('span', { class: 'typing' }, h('i'), h('i'), h('i')), T('pickFinding', 'Finding open windows…')));
  $('#pickerStart').disabled = true; $('#pickCount').textContent = '';
  $('#pickerClose').focus();
  try {
    const j = await api('/api/windows');
    PK.wins = j.windows || [];
    // pre-select: what's recording now (edit) or the last choice (start)
    const current = mode === 'edit' ? (S.status?.active?.only || []) : (j.saved || []);
    PK.sel = new Map(current.map((p) => [p.toLowerCase(), p]));
    PK.initial = [...PK.sel.keys()];
    pickerRender();
  } catch (e) {
    $('#pickerBody').replaceChildren(h('div', { class: 'picker-state' }, icon('alert'), `Couldn’t list windows: ${e.message}`));
  }
}
function closePicker() { $('#pickerScrim').hidden = true; PK.lastFocus?.focus?.(); }
$('#pickerClose').addEventListener('click', closePicker);
$('#pickerCancel').addEventListener('click', closePicker);
$('#pickerScrim').addEventListener('click', (e) => { if (e.target === e.currentTarget) closePicker(); });
$('#pickerScrim').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.stopPropagation(); closePicker(); }
});
// Keep Tab inside whichever dialog is on top (storage help, settings, window picker, or a drawer).
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab') return;
  const top = ['#helpScrim', '#settingsScrim', '#pickerScrim', '#trScrim'].map((q) => $(q)).find((x) => x && !x.hidden) ?? document.querySelector('.drawer.open');
  if (!top) return;
  const f = [...top.querySelectorAll(FOCUSABLE)].filter((x) => x.getClientRects().length && !x.closest('[hidden], [inert]'));
  if (!f.length) return;
  const i = f.indexOf(document.activeElement), at = document.activeElement;
  // on a heading or a step that only a script can focus: the browser goes on from there, unless that leaves the dialog
  if (i < 0 && top.contains(at) && f.some((x) => at.compareDocumentPosition(x) & (e.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING))) return;
  if (i < 0) { (e.shiftKey ? f[f.length - 1] : f[0]).focus(); e.preventDefault(); }
  else if (e.shiftKey && i === 0) { f[f.length - 1].focus(); e.preventDefault(); }
  else if (!e.shiftKey && i === f.length - 1) { f[0].focus(); e.preventDefault(); }
}, true);
$('#pickerStart').addEventListener('click', () => {
  const apps = [...PK.sel.values()];
  closePicker();
  if (PK.mode === 'edit') { setRecording('restart', 'focus', apps); return; }
  $('#typingOpt').checked = $('#pickTyping').checked;
  $('#shotsOpt').checked = $('#pickShots').checked;
  S.pendingName = $('#pickName').value; $('#pickName').value = '';
  setRecording('start', 'focus', apps);
});
$('#editBtn').addEventListener('click', () => openPicker('edit'));

// ------------------------------------------------------------------ events -> sessions -> rows
// Classify one raw event into a timeline row type.
function classify(ev) {
  if (ev.kind === 'screen') return 'saw';
  if (ev.kind === 'audio') return ev.direction === 'heard' ? 'heard' : 'said';
  if (ev.kind === 'seen') return 'seen';                             // what else was on screen: background, never an action
  if (ev.kind === 'received') return 'in';                           // what came in for the user (two-sided capture)
  if (ev.kind && ev.kind !== 'input') return 'skip';                // a kind this view doesn't show (yet): never a fake click
  const a = (ev.action || '').toLowerCase();
  if (a === 'app_switch') return 'switch';
  if (a === 'ai_message') return ev.role === 'assistant' ? 'reply' : 'typed';
  if (a === 'ai_reply') return 'reply';
  if (a === 'sent_message') return 'typed';
  if (a === 'window_focus') return 'nav';
  if (a === 'click' || a === 'scroll' || a === 'mouse' || a === 'drag') return 'act';
  if (/^(clipboard|copy|paste)$/.test(a)) return 'clip';
  if (/^(text|key|keypress|keyboard|type|typing|text_input)$/.test(a)) return 'typed';
  return 'act';
}
const KIND_OF = { saw: 'saw', reply: 'in', in: 'in', seen: 'seen', said: 'voice', heard: 'voice', typed: 'typed', clip: 'typed', nav: 'nav', act: 'act', switch: 'nav' };

// Same time (one look): the server's order, by id (its ids ascend in write order: actions, then what came in, then
// seen); a session's own rows (s:<id>:…) keep the order the session lists them in.
function buildSessions(events) {
  const chron = [...events].sort((a, b) => ms(a.time) - ms(b.time) || (a.fromSession && b.fromSession ? 0 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const out = [];
  let cur = null;
  for (const ev of chron) {
    const t = ms(ev.time);
    const app = ev.kind === 'audio' ? null : ev.app || null;
    if (cur && t - cur.end > GAP_MS) { out.push(cur); out.push({ gap: true, from: cur.end, to: t }); cur = null; }
    if (cur && app && cur.app !== app) { out.push(cur); cur = null; }
    if (!cur) cur = { app: app || '__audio', start: t, end: t, events: [], id: null };
    cur.events.push(ev); cur.end = t;
    cur.id ??= `${cur.app}|${ev.id}`;
  }
  if (cur) out.push(cur);
  return out;
}

// Turn a session's events into readable rows, merging noise. Returns chronological rows.
function buildRows(session) {
  const rows = [];
  let lastWindow = null, lastSawText = null, lastTyped = null;
  for (const ev of session.events) {
    const type = classify(ev), t = ms(ev.time), last = rows[rows.length - 1];
    const win = winName(ev.window, ev.app);
    if (type === 'switch' || type === 'skip') continue;                // the session header already says it / not shown here
    if (type === 'nav') {
      if (!win || win === lastWindow) continue;
      lastWindow = win;
      rows.push({ type, t, ev, win }); continue;
    }
    if (type === 'act') {
      const isScroll = (ev.action || '').toLowerCase() === 'scroll';
      if (last && last.type === 'act' && t - last.tEnd < 90_000) {
        last.tEnd = t; (last.ts ??= [last.t]).push(t); isScroll ? last.scrolls++ : (last.clicks += ev.count || 1);
        if (ev.element && !last.targets.includes(ev.element) && last.targets.length < 4) last.targets.push(ev.element);
        continue;
      }
      rows.push({ type, t, tEnd: t, ev, clicks: isScroll ? 0 : ev.count || 1, scrolls: isScroll ? 1 : 0, targets: ev.element ? [ev.element] : [] });
      continue;
    }
    if (type === 'saw') {
      session.frames.push(ev);
      if (win && win !== lastWindow) { lastWindow = win; }
      if (ev.text === lastSawText) continue;
      lastSawText = ev.text;
      // "primary" = first capture since landing on this window; later ones live in the thumbnail strip
      const prevSaw = [...rows].reverse().find((r) => r.type === 'saw' || r.type === 'nav');
      rows.push({ type, t, ev, win, primary: !prevSaw || prevSaw.type === 'nav' || prevSaw.win !== win }); continue;
    }
    if (type === 'said' || type === 'heard') {
      if (!ev.text) continue;
      if (last && last.type === type && t - last.tEnd < 60_000) {
        if (!last.text.endsWith(ev.text)) last.text += ' ' + ev.text;   // same chunk re-transcribed: don't repeat it
        last.tEnd = t; (last.ts ??= [last.t]).push(t); continue;
      }
      rows.push({ type, t, tEnd: t, ev, text: ev.text }); continue;
    }
    if (type === 'reply' || type === 'in') { if (ev.text) rows.push({ type, t, ev, win }); continue; }
    if (type === 'seen') {                                             // shown under the step its look also logged (same moment)
      if (!ev.gist && !ev.items?.length) continue;
      let at = rows.length;
      while (at > 0 && rows[at - 1].t >= t - 1000) at--;
      rows.splice(at, 0, { type, t, ev }); continue;
    }
    if (type === 'typed' || type === 'clip') {
      if (ev.text && ev.text === lastTyped) continue;
      lastTyped = ev.text;
      rows.push({ type, t, ev }); continue;
    }
  }
  return rows;
}

// ------------------------------------------------------------------ filtering & highlighting
const rowText = (r) => [r.win, r.ev.text, r.text, r.ev.url, r.ev.element, r.ev.speaker, r.ev.channel, r.ev.gist, ...(r.ev.items || []), ...(r.targets || [])].filter(Boolean).join(' \n ');
function rowVisible(r, needle) {
  if (!S.kinds.has(KIND_OF[r.type])) return false;
  if (needle) return rowText(r).toLowerCase().includes(needle);
  if (r.type === 'saw' && !r.primary) return false;      // later captures of the same window live in the strip
  return true;
}
const shownRows = (s, needle) => (s.shown ??= s.rows.filter((r) => rowVisible(r, needle)));   // (sessions are built anew for every render)
function hl(text, needle) {
  if (!needle || !text) return text || '';
  const frag = document.createDocumentFragment(), lower = text.toLowerCase();
  let i = 0, j;
  while ((j = lower.indexOf(needle, i)) >= 0) {
    frag.append(text.slice(i, j), h('mark', {}, text.slice(j, j + needle.length)));
    i = j + needle.length;
  }
  frag.append(text.slice(i));
  return frag;
}
// For long screen text, show the part around the match rather than the start.
function snippet(text, needle, n = 260) {
  if (!text) return '';
  if (!needle) return truncate(text, n);
  const i = text.toLowerCase().indexOf(needle);
  if (i < 0) return truncate(text, n);
  const a = Math.max(0, i - 80);
  return (a ? '…' : '') + truncate(text.slice(a), n);
}

// ------------------------------------------------------------------ rendering
// done inside a virtual machine or remote desktop (the screen reader saw its guest window)
const vmTag = (vm) => h('span', { class: 'vm-tag', title: `Done inside the virtual machine or remote desktop “${vm}”` }, icon('monitor'), `in ${truncate(vm, 32)}`);
// ---- what came in (two-sided capture) and what was only seen: helpers for rowEl
const lc = (v) => String(v ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
const domId = (p, id) => `${p}-${String(id).replace(/[^\w-]/g, '_')}`;
// terminal / console output: named after a shell or terminal app, or text that starts with a prompt (kept simple, data-driven)
const TERMINAL_NAME = /^(bash|zsh|sh|fish|ksh|git bash|powershell|windows powershell|pwsh|cmd(\.exe)?|command prompt|terminal|windows terminal|console|iterm2?|konsole|gnome terminal|wsl|ubuntu)$/i;
const TERMINAL_TEXT = /^(PS [A-Za-z]:\\[^>\n]*>|[A-Za-z]:\\[^>\n]*>|\$ |[\w.-]+@[\w.-]+:[^\n]*[$#] )/m;
const isTerminal = (ev) => TERMINAL_NAME.test(lc(ev.speaker)) || TERMINAL_NAME.test(lc(appName(ev.app ?? ''))) || TERMINAL_TEXT.test(ev.text ?? '');
const ALERTING = /\b(threats?|blocked|quarantined?|errors?|failed|failure|denied|warning|malware|virus|expired|unable)\b/i;
const IN_VERB = { reply: 'replied to you', comment: 'commented', mention: 'mentioned you', reaction: 'reacted' };
const speakerInitials = (n) => (String(n).match(/\p{L}[\p{L}'’-]*/gu) ?? ['?']).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
// whoever wrote: their initials on a small cut plate, tinted by a hue taken from the name (same in every theme)
function personNode(name) {
  let x = 0; for (const c of name) x = (x * 31 + c.charCodeAt(0)) >>> 0;
  return h('span', { class: 'i av', style: `--hue:${x % 360}`, 'aria-hidden': 'true' }, speakerInitials(name));
}
// a run of messages from one person in one conversation shares one label (newest first, each keeps its own time)
const sameSender = (a, b) => a && b && a.type === 'in' && b.type === 'in' && a.ev.from === 'person' && b.ev.from === 'person'
  && lc(a.ev.speaker) && lc(a.ev.speaker) === lc(b.ev.speaker) && lc(a.ev.channel || a.win) === lc(b.ev.channel || b.win)
  && (a.ev.message_kind ?? 'message') === (b.ev.message_kind ?? 'message') && Math.abs(a.t - b.t) < 10 * 60_000;
// after a render: a clamped answer shows its button only when it doesn't fit; terminal output opens at its newest line
function fitTimeline(root = $('#timeline')) {
  for (const w of root.querySelectorAll('.q-clamp')) {
    const b = w.nextElementSibling, body = w.querySelector('.q-body');
    if (!b?.classList.contains('q-more') || !body) continue;
    const open = w.classList.contains('open');
    if (open) w.classList.remove('open');
    const long = body.scrollHeight > body.clientHeight + 1;
    if (open) w.classList.add('open');
    b.hidden = !long;
  }
  for (const t of root.querySelectorAll('pre.term:not([data-fit])')) {
    t.dataset.fit = '1';
    t.scrollTop = S.termScroll.get(t.dataset.tid) ?? t.scrollHeight;
    t.addEventListener('scroll', () => S.termScroll.set(t.dataset.tid, t.scrollTop), { passive: true });
  }
}
let fitT;
addEventListener('resize', () => { clearTimeout(fitT); fitT = setTimeout(() => fitTimeline(), 120); });
function rowEl(r, needle) {
  const ev = r.ev;
  const time = h('span', { class: 't', title: new Date(r.t).toLocaleString() }, fmtTimeS(r.t));
  const toggle = (el) => {
    const open = el.classList.toggle('open');
    el.setAttribute('aria-expanded', String(open));
    if (ev?.id) { open ? S.openQuotes.add(ev.id) : S.openQuotes.delete(ev.id); }
  };
  const isOpen = !!ev?.id && S.openQuotes.has(ev.id);
  const quote = (txt, { cls: qc = '', ...opts } = {}) => h('span', { class: 'q' + (qc ? ` ${qc}` : '') + (opts.onclick !== null && isOpen ? ' open' : ''), title: 'Click to expand',
    ...(opts.onclick === null ? {} : { role: 'button', tabindex: '0', 'aria-expanded': String(isOpen),
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); toggle(e.currentTarget); } } }),
    onclick: (e) => { e.stopPropagation(); toggle(e.currentTarget); }, ...opts }, hl(txt, needle));
  // what came in reads as inbound: a tinted well with a small incoming glyph (the user's own quotes stay plain wells)
  const inbound = (well) => { well.prepend(icon('incoming', 'q-dir')); return well; };
  // what came in is clamped on whole lines (six) with its own Show full / Show less button (fitTimeline hides it when it fits):
  // never a well cut mid-line with nothing to open it
  const clamped = (txt, more = 'Show full reply') => {
    const id = domId('q', ev.id);
    const well = inbound(h('span', { class: `q q-in q-clamp${isOpen ? ' open' : ''}`, id }, h('span', { class: 'q-body' }, hl(txt, needle))));
    const btn = h('button', { class: 'q-more', type: 'button', 'aria-expanded': String(isOpen), 'aria-controls': id,
      onclick: (e) => {
        e.stopPropagation();
        const open = !well.classList.contains('open');
        well.classList.toggle('open', open); btn.setAttribute('aria-expanded', String(open)); btn.textContent = open ? 'Show less' : more;
        open ? S.openQuotes.add(ev.id) : S.openQuotes.delete(ev.id);
      } }, isOpen ? 'Show less' : more);
    return [well, btn];
  };
  let ic, body, cls = r.type, node = null;
  switch (r.type) {
    case 'nav':
      ic = 'window'; body = [h('span', { class: 'v' }, 'Opened '), h('b', {}, hl(r.win, needle))]; break;
    case 'saw': {
      ic = 'eye';
      const where = r.win ? [' in ', h('b', {}, hl(truncate(r.win, 90), needle))] : '';
      body = [h('span', { class: 'v' }, 'Saw'), where,
        ev.url ? [' ', h('a', { class: 'u', href: ev.url, target: '_blank', rel: 'noopener noreferrer', onclick: (e) => e.stopPropagation() }, host(ev.url) || ev.url)] : '',
        ev.text ? quote(snippet(ev.text, needle), { onclick: null }) : ''];
      break;
    }
    case 'reply':                                    // an AI assistant answered (a saved ai_reply action, or an answer that came in)
    case 'in': {
      if (r.type === 'reply' || ev.from === 'ai') {
        const agent = (r.type === 'in' && ev.speaker) || appName(ev.app) || 'The AI';
        ic = 'sparkle'; cls = 'reply';
        body = [h('span', { class: 'v' }, `${agent} replied`), clamped(ev.text)];
      } else if (ev.from === 'system') {
        const who = ev.speaker || appName(ev.app) || 'The system';
        if (isTerminal(ev)) {                        // console output: monospace, its own scroll region (newest at the bottom)
          ic = 'terminal'; cls = 'in sys term';
          body = [h('span', { class: 'v' }, `${who} output`),
            h('pre', { class: 'term', tabindex: '0', role: 'region', 'aria-label': `${who} output, scrollable`, dataset: { tid: ev.id } }, hl(ev.text, needle))];
        } else {
          ic = ALERTING.test(ev.text) ? 'alert' : 'info'; cls = `in sys${ic === 'alert' ? ' alerting' : ''}`;
          body = [h('span', { class: 'v' }, `${who} said`), clamped(ev.text, 'Show full message')];
        }
      } else {                                       // a person: their monogram on the rail; a run of theirs shares one label
        const who = ev.speaker || 'Someone', verb = IN_VERB[ev.message_kind] ?? 'wrote';
        const chan = ev.channel && ![lc(r.win), lc(who)].includes(lc(ev.channel)) ? ev.channel : null;
        cls = `in from-person${r.cont ? ' cont' : ''}`;
        node = r.cont ? h('span', { class: 'i cont-node', 'aria-hidden': 'true' }) : personNode(who);
        body = [r.cont ? h('span', { class: 'sr-only' }, `${who} ${verb}: `) : [h('span', { class: 'v' }, hl(`${who} ${verb}`, needle)),
          chan ? h('span', { class: 'x' }, hl(`in ${truncate(chan, 60)}`, needle)) : ''], clamped(ev.text, 'Show full message')];
      }
      if (S.grew.has(ev.id)) { S.grew.delete(ev.id); cls += ' grew'; }
      if (ev.first_seen && ev.first_seen !== ev.time) time.title = `Began ${new Date(ev.first_seen).toLocaleString()}, last grew ${new Date(r.t).toLocaleString()}`;
      break;
    }
    case 'seen': {                                   // what else was on screen: one muted line, its items behind a disclosure
      const id = domId('seen', ev.id), items = ev.items ?? [];
      ic = 'glance';
      const btn = h('button', { class: 'seen-btn', type: 'button', 'aria-expanded': String(isOpen), 'aria-controls': id,
        title: isOpen ? 'Hide what was seen' : 'Show what was seen',
        onclick: (e) => {
          e.stopPropagation();
          const open = btn.getAttribute('aria-expanded') !== 'true', row = btn.closest('.ev');
          btn.setAttribute('aria-expanded', String(open)); btn.title = open ? 'Hide what was seen' : 'Show what was seen';
          row.classList.toggle('open', open); row.querySelector('.seen-more').hidden = !open;
          open ? S.openQuotes.add(ev.id) : S.openQuotes.delete(ev.id);
        } },
        h('span', { class: 'seen-v' }, 'Seen'), h('span', { class: 'seen-gist' }, hl(ev.gist || items.join(' · '), needle)), icon('chevron-down', 'seen-chev'));
      body = [btn, h('div', { class: 'seen-more', id, hidden: !isOpen },
        ev.gist ? h('p', {}, hl(ev.gist, needle)) : '',
        items.length ? h('ul', {}, items.map((x) => h('li', {}, hl(x, needle)))) : '')];
      if (isOpen) cls += ' open';
      break;
    }
    case 'said':
      ic = 'mic'; body = [h('span', { class: 'v' }, ev.speaker ? `${ev.speaker} said` : 'You said'), quote(r.text)]; break;
    case 'heard':
      ic = 'speaker'; body = [h('span', { class: 'v' }, 'Heard'), h('span', { class: 'x' }, `from ${deviceName(ev.device)}`), quote(r.text)]; break;
    case 'typed':
      ic = 'keyboard'; body = [h('span', { class: 'v' }, /^(ai_message|sent_message)$/.test(ev.action) ? `Sent to ${appName(ev.app)}` : 'Typed'), ev.text === '[redacted]' ? h('span', { class: 'x', title: 'This text never appeared on screen (e.g. a password box), so it is hidden' }, 'something hidden (likely a password)') : ev.text ? quote(ev.text) : h('span', { class: 'x' }, '(keystrokes)')]; break;
    case 'clip': {
      const a = (ev.action || '').toLowerCase();
      ic = 'clipboard'; body = [h('span', { class: 'v' }, a === 'paste' ? 'Pasted' : 'Copied'), ev.text ? quote(ev.text) : '']; break;
    }
    case 'act': {
      ic = r.clicks ? 'cursor' : 'scroll';
      const parts = [];
      if (r.clicks) parts.push(r.targets.length ? `Clicked ${r.targets.map((x) => `“${truncate(x, 40)}”`).join(', ')}` : `Clicked ${r.clicks === 1 ? 'once' : r.clicks + ' times'}`);
      if (r.scrolls) parts.push(parts.length ? 'scrolled' : 'Scrolled');
      body = [h('span', { class: 'v' }, hl(parts.join(' · '), needle))];
      if (r.targets.length && r.clicks > r.targets.length) body.push(h('span', { class: 'x' }, `${r.clicks} clicks`));
      break;
    }
  }
  if (ev?.in_vm) body.push(vmTag(ev.in_vm));
  const el = h('div', { class: `ev ${cls}` }, time, node ?? h('span', { class: 'i' }, icon(ic)), h('span', { class: 's' }, body));
  if (r.type === 'saw' && ev.frame != null) {
    el.classList.add('clickable'); el.title = 'Open capture';
    el.addEventListener('click', () => openDetail(ev.id));
  }
  return placed(el, `ev:${ev.id}`, r.t);
}

// Which rows of a card show (`shown`: newest first): its newest few and, in a long one, the part around the row the time
// ruler went to. Always a bounded number, whatever the card holds; the buttons beside a part bring CARD_MORE more each.
//   more.head { id, t, n }          down to this row: “Show … earlier” was pressed when n showed
//   more.spot { id, t, up, down }   the row gone to, with so many above it and from it down
// Returns [head, a, b]: rows 0 to head, then a to b (a === head: nothing in between is left out).
const CARD_ROWS = 6, CARD_FOUND = 50, CARD_MORE = 200, CARD_UP = 12;
function cardRows(shown, more, needle) {
  const at = ({ id, t }) => { const i = shown.findIndex((r) => r.ev.id === id); return i < 0 ? shown.findIndex((r) => r.t <= t) : i; };   // (filtered out, or it grew: what is there at its time)
  let head = Math.min(shown.length, needle ? CARD_FOUND : CARD_ROWS);
  if (more?.head) head = Math.max(head, Math.min(at(more.head) + 1, more.head.n + CARD_MORE));
  const i = more?.spot ? at(more.spot) : -1;
  if (i < 0) return [head, head, head];
  const a = Math.max(0, i - more.spot.up), b = Math.min(shown.length, i + more.spot.down);
  if (a > head + CARD_ROWS) return [head, a, b];
  head = Math.max(head, b);
  return [head, head, head];
}
function sessionEl(s, rows, needle, isNow) {
  const name = appName(s.app), color = appColor(name);
  const wins = [...new Set(rows.filter((r) => r.win).map((r) => r.win))];
  const counts = [];
  const nFrames = s.frames.length, nClicks = rows.reduce((n, r) => n + (r.clicks || 0), 0);
  const nSpeech = rows.filter((r) => r.type === 'said' || r.type === 'heard').length;
  const nIn = rows.filter((r) => r.type === 'in' || r.type === 'reply').length;     // what came in: messages, answers, dialogs, output
  if (nFrames) counts.push(`${nFrames} capture${nFrames > 1 ? 's' : ''}`);
  if (nClicks) counts.push(`${nClicks} click${nClicks > 1 ? 's' : ''}`);
  if (nSpeech) counts.push(`${nSpeech} speech`);
  const received = nIn ? `${nIn} received` : null;
  if (received && !wins.length) counts.push(received);
  const sub = wins.length ? truncate(wins.slice(-3).reverse().join(' · '), 120) + (wins.length > 3 ? ` +${wins.length - 3} more` : '') : counts.join(' · ');
  const collapsed = S.collapsed.has(s.id);

  const head = h('button', { class: 's-head', 'aria-expanded': String(!collapsed),
    onclick: () => { collapsed ? S.collapsed.delete(s.id) : S.collapsed.add(s.id); render(); } },
    monogram(name, color, true),
    h('span', { style: 'min-width:0' }, h('div', { class: 's-title' }, name, isNow ? h('span', { class: 'badge-live' }, 'Live') : ''),
      h('div', { class: 's-sub', title: wins.join('\n') }, hl(sub, needle))),
    h('span', { class: 's-time' }, h('b', {}, s.end - s.start < 60_000 ? fmtTime(s.start) : `${fmtTime(s.start)} – ${isNow ? 'now' : fmtTime(s.end)}`),
      fmtDur(Math.max(s.end - s.start, 1000)) + (counts.length && wins.length ? ` · ${counts[0]}` : '') + (received && wins.length ? ` · ${received}` : '')),
    icon('chevron-down'));

  placed(head, `card:${s.id}`, rows.length ? rows[rows.length - 1].t : s.end);
  const wrap = h('section', { class: 'session' + (collapsed ? ' collapsed' : '') + (isNow ? ' is-now' : ''), dataset: { id: s.id } }, head);
  if (collapsed) return wrap;

  const body = h('div', { class: 's-body' });
  if (S.kinds.has('saw') && s.frames.length) {
    const uniq = []; let lastText = null;
    for (const f of s.frames) { if (f.frame == null || f.text === lastText) continue; lastText = f.text; uniq.push(f); }
    if (uniq.length) {
      body.append(h('div', { class: 'strip' }, uniq.slice(-24).reverse().map((f) =>
        h('img', { src: frameSrc(f), loading: 'lazy', alt: `Capture at ${fmtTimeS(f.time)}`, title: `${fmtTimeS(f.time)} · ${winName(f.window, f.app) || name}`,
          role: 'button', tabindex: '0', onclick: () => openDetail(f.id), onerror: (e) => e.currentTarget.classList.add('broken'),
          onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(f.id); } } }))));
    }
  }
  const shown = rows.slice().reverse();                 // newest first
  const more = S.more.get(s.id), [top, a, b] = cardRows(shown, more, needle);
  const part = (from, to) => { for (let i = from; i < to; i++) { shown[i].cont = i > from && sameSender(shown[i - 1], shown[i]); body.append(rowEl(shown[i], needle)); } };
  // a button for the n rows left out from shown[i]; the rows it brings come in where it is: `stay` doesn't move, `next` gets the focus
  const button = (key, word, i, n, stay, next, set) => body.append(placed(h('button', { class: 'show-more', onclick: () => {
    S.more.set(s.id, { ...more, ...set() });
    keepPlace(render, RULER.els.get(`ev:${stay.ev.id}`));
    const el = RULER.els.get(`ev:${next.ev.id}`);
    if (el) { el.tabIndex = -1; el.focus({ preventScroll: true }); }
  } }, `Show ${n > CARD_MORE ? `${CARD_MORE} of ${n.toLocaleString()}` : n} ${word} in this session`), `${key}:${s.id}`, shown[i].t));
  part(0, top);
  if (a > top) {
    button('later', 'later', top, a - top, shown[a], shown[a - 1], () => ({ spot: { ...more.spot, up: more.spot.up + CARD_MORE } }));
    part(a, b);
  }
  if (b < shown.length) {
    button('more', 'earlier', b, shown.length - b, shown[b - 1], shown[b], () => {
      if (a > top) return { spot: { ...more.spot, down: more.spot.down + CARD_MORE } };
      const n = Math.min(shown.length, b + CARD_MORE), r = shown[n - 1];
      return { head: { id: r.ev.id, t: r.t, n } };
    });
  }
  wrap.append(body);
  return wrap;
}

const skeletons = (n, tag = 'div') => Array.from({ length: n }, () => h(tag, { class: 'skeleton', 'aria-hidden': 'true' }));
function renderSkeleton() {
  $('#timeline').replaceChildren(...skeletons(5)); $('#timeline').setAttribute('aria-busy', 'true');
  $('#moreBtn').hidden = true;
  $('#statActive').textContent = $('#statApps').textContent = $('#statCaptures').textContent = '–';   // nothing of what was showing
  $('#apps').replaceChildren(...skeletons(2, 'li'));
}

function emptyState() {
  const st = S.status || {};
  const big = (name) => h('div', { class: 'empty-ic' }, icon(name));
  if (S.mode === 'search') return h('div', { class: 'empty-state' }, big('search'),
    h('h3', {}, `No matches for “${S.query}”`), h('p', {}, 'Searched the last 7 days of screen text, speech and window titles.'),
    h('button', { class: 'btn', onclick: () => goLive() }, 'Back to live'));
  if (S.filter || S.app || S.kinds.size < ALL_KINDS.length) return h('div', { class: 'empty-state' }, big('filter'),
    h('h3', {}, 'Nothing matches your filters'), h('p', {}, 'Try clearing the filter box, the application filter, or turning event types back on.'),
    h('button', { class: 'btn', onclick: clearFilters }, 'Clear filters'));
  if (S.mode === 'session') return h('div', { class: 'empty-state' }, big('inbox'),
    h('h3', {}, 'Nothing was recorded in this session'), h('p', {}, 'The session file has no actions.'),
    h('button', { class: 'btn', onclick: () => closeSession() }, 'Back to live'));
  // only servers with sign-in ever send the 401 that sets this; starting a recording can't work until then
  if (S.mode === 'live' && st.signedOut) return h('div', { class: 'empty-state' }, big('lock'),
    h('h3', {}, 'Sign in to see your activity'), h('p', {}, 'Your sign-in has expired. Nothing recorded so far is lost.'),
    h('button', { class: 'btn btn-primary', onclick: () => $('#authSignIn').click() }, 'Sign in again'));
  if (S.mode === 'live' && !st.recording) return h('div', { class: 'empty-state' }, big('pause'),
    h('h3', {}, 'Recording is off'), h('p', {}, 'Nothing has been captured in the last hour. Start recording and your activity will appear here within a few seconds.'),
    h('div', { class: 'empty-actions' },
      (st.demo || st.can_control) ? h('button', { class: 'btn btn-start', onclick: (e) => { e.stopPropagation(); window.scrollTo({ top: 0 }); openMenu(); } },
        h('span', { class: 'start-dot' }), 'Start recording…')
        : h('p', {}, 'Recording can’t be started from this page.'),
      h('button', { class: 'btn', onclick: () => openLastSession() }, icon('inbox'), 'Open last session')));
  return h('div', { class: 'empty-state' }, big('inbox'),
    h('h3', {}, S.mode === 'day' ? 'No activity recorded that day' : 'Waiting for activity…'),
    h('p', {}, S.mode === 'day' ? 'Pick another day, or go back to live.' : 'Use your PC as normal; new activity shows up here automatically.'));
}

// A browser is only where the work happened: its row in Applications also says on which page ("Chrome – Gemini").
const BROWSER_APPS = new Set(['Chrome', 'Edge', 'Firefox', 'Brave', 'Opera', 'Vivaldi', 'Chromium', 'Safari', 'Arc']);
const NO_PAGE = /^(browser tab|shared (window|screen|tab)|entire screen|screen \d+|window|new tab|untitled)?$/i;      // the share's own labels
const noTurn = (s) => s.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');      // text direction marks: they would turn the words around them round
const pageOf = (w) => { const t = noTurn(String(w ?? '').slice(0, 300)).replace(/\s[-–—]\s(google chrome|chrome|microsoft\u200b? ?edge|mozilla firefox|firefox|brave|opera|vivaldi|chromium)$/i, '').trim(); return NO_PAGE.test(t) || BROWSER_APPS.has(t) ? '' : t; };
function countPages(pages, s) {
  const app = appName(s.app);
  if (!BROWSER_APPS.has(app)) return;
  const n = pages.get(app) ?? new Map();
  for (const ev of s.events) { const t = pageOf(ev.window); if (t) n.set(t, (n.get(t) ?? 0) + 1); }
  if (n.size) pages.set(app, n);
}
const byUse = (n) => [...n].sort((a, b) => b[1] - a[1]).map(([t]) => t);
const pagesLabel = (n) => (n ? h('span', { class: 'a-page' }, ` – ${byUse(n)[0]}${n.size > 1 ? ` +${n.size - 1}` : ''}`) : '');
const pagesTitle = (n) => (n ? `\n${byUse(n).slice(0, 8).join('\n')}${n.size > 8 ? `\nand ${n.size - 8} more` : ''}` : '');

function render() {
  const needle = S.filter.trim().toLowerCase();
  const sessions = buildSessions(S.events.values());
  const nodes = [];
  const appTime = new Map(), appPages = new Map();
  let active = 0, captures = 0, apps = new Set();
  S.captures = [];
  const newestSession = [...sessions].reverse().find((x) => !x.gap);

  // build rows first (needed for stats + filtering)
  for (const s of sessions) {
    if (s.gap) continue;
    s.frames = [];
    s.rows = buildRows(s);
    const dur = Math.max(s.end - s.start, 5000);
    if (s.app !== '__audio') { apps.add(appName(s.app)); appTime.set(appName(s.app), (appTime.get(appName(s.app)) || 0) + dur); countPages(appPages, s); }
    active += dur; captures += s.frames.length;
  }

  rulerForget();
  let lastDay = null, prevWasGap = false;
  for (let i = sessions.length - 1; i >= 0; i--) {
    const s = sessions[i];
    if (s.gap) {
      if (!needle && !S.app && nodes.length && !prevWasGap) nodes.push(placed(h('div', { class: 'gap' }, `No activity for ${fmtDur(s.to - s.from)}`), null, s.to));
      prevWasGap = true; continue;
    }
    if (S.app && appName(s.app) !== S.app) continue;
    const rows = shownRows(s, needle);
    const appMatches = needle && (appName(s.app).toLowerCase().includes(needle));
    if (!rows.length && !(appMatches && !needle.length) && !(S.kinds.has('saw') && s.frames.length && !needle)) continue;
    const day = fmtDay(s.end);
    if (day !== lastDay) { nodes.push(h('div', { class: 'day' }, day)); lastDay = day; }
    // brief blips (alt-tab flicks) become a one-liner instead of a card
    const meaningful = s.rows.some((r) => ['saw', 'said', 'heard', 'typed', 'clip', 'in', 'reply'].includes(r.type));
    if (!needle && !meaningful && s.end - s.start < 15_000 && s.events.length <= 4) {
      nodes.push(placed(h('div', { class: 'gap' }, `Briefly switched to ${appName(s.app)} · ${fmtTime(s.start)}`), `card:${s.id}`, rows.length ? rows[rows.length - 1].t : s.end));
    } else {
      const isNow = S.mode === 'live' && s === newestSession && S.status?.recording && Date.now() - s.end < 120_000;
      const card = () => sessionEl(s, rows, needle, isNow);
      RULER.cards.set(s.id, { rows, card });
      nodes.push(card());
    }
    prevWasGap = false;
    for (const f of s.frames) if (f.frame != null) S.captures.push(f);
  }
  S.captures.sort((a, b) => ms(a.time) - ms(b.time));

  $('#timeline').replaceChildren(...(nodes.length ? nodes : [emptyState()]));
  fitTimeline();
  rulerLoad(sessions, needle); rulerRendered();
  $('#moreBtn').hidden = !S.canLoadMore || !S.events.size;
  $('#moreBtn').textContent = 'Load earlier activity';
  S.pending = 0; S.late = false; $('#newPill').hidden = true;

  // sidebar
  $('#rangeTitle').textContent = S.mode === 'live' ? `Since ${fmtTime(S.rangeStart)}`
    : S.mode === 'day' ? fmtDay(dayBounds(S.day)[0]) : S.mode === 'session' ? sessionRangeText() : `Search: “${truncate(S.query, 24)}”`;
  $('#statActive').textContent = active ? fmtDur(active) : '–';
  $('#statApps').textContent = apps.size || '–';
  // a session rebuilt from its saved actions has no screenshots: count actions instead
  const fromActions = S.mode === 'session' && S.sessionSource === 'actions';
  $('#statCapturesLabel').textContent = fromActions ? 'Actions' : 'Screen captures';
  $('#statCaptures').textContent = (fromActions ? S.events.size : captures) || '–';
  const max = Math.max(1, ...appTime.values());
  const list = [...appTime].sort((a, b) => b[1] - a[1]).slice(0, 10);
  $('#apps').replaceChildren(...(list.length ? list.map(([name, t]) => h('li', {}, h('button', {
      'aria-pressed': String(S.app === name), style: `--app:${appColor(name)}`, title: `${S.app === name ? 'Show all applications' : `Show only ${name}`}${pagesTitle(appPages.get(name))}`,
      onclick: () => { S.app = S.app === name ? null : name; render(); } },
    monogram(name, appColor(name)),
    h('span', { class: 'a-name' }, name, pagesLabel(appPages.get(name))), h('span', { class: 't' }, fmtDur(t)),
    h('span', { class: 'bar' }, h('i', { style: `width:${(t / max) * 100}%` }))))) : [h('li', { class: 'empty' }, 'No applications yet')]));
  $('#clearApp').hidden = !S.app;
  S.app ? localStorage.setItem('sp.app', S.app) : localStorage.removeItem('sp.app');
  $('#focusNote').hidden = !S.app;
  $('#focusNote').textContent = S.app ? `Showing only ${S.app}. Click it again (or “show all”) to see everything.` : '';
  $('#typingHint').hidden = S.sawTyping || !S.events.size;
  if (S.view === 'actions') renderActions();
}

// ------------------------------------------------------------------ time ruler
// A strip above the Timeline: clock ticks, where activity happened (one track per kind, in the order of Event types)
// and a playhead. The markers come from the passage of time alone, so there is nothing to add, store or share.
// Everything it shows is worked out from what the Timeline has loaded; resetTimeline() empties both.
//
// Times are epoch ms. The strip is not a wide scrolling element: it draws the part from RULER.a to RULER.b, so what it
// costs depends on its width, never on the zoom or the number of events.
const DAY_S = 86400, MONTH_S = 2_629_800;                             // (a month's step is a name for “every month”: ticks go by the calendar)
const RULER_STEPS = [[5, 1], [15, 5], [30, 5], [60, 15], [300, 60], [600, 120], [900, 300], [1800, 300], [3600, 900], [7200, 1800], [10800, 3600], [21600, 3600],
  [43200, 10800], [DAY_S, 21600], [2 * DAY_S, DAY_S], [7 * DAY_S, DAY_S],                               // [labelled, minor] in seconds
  ...[[1, 0], [3, 1], [6, 1], [12, 3], [24, 6], [60, 12]].map(([a, b]) => [a * MONTH_S, b * MONTH_S || 7 * DAY_S]),
  ...[1, 10, 100, 1000].flatMap((x) => [[10, 2], [20, 5], [50, 10]].map(([a, b]) => [a * x * 12 * MONTH_S, b * x * 12 * MONTH_S]))];
const RULER_MAX_TICKS = 2000, RULER_END = 8.64e15;                    // (the last moment a Date can hold)
const RULER_PAD = 10, RULER_TICKS = 24, RULER_LANES = 37, RULER_BUCKET = 4, RULER_MIN_VIEW = 20_000;    // px, px, px, px, ms
const RULER_WORDS = { saw: ['screen', 'screens'], in: ['received', 'received'], voice: ['speech', 'speech'], typed: ['typed', 'typed'],
  nav: ['window opened', 'windows opened'], act: ['click or scroll', 'clicks and scrolls'], seen: ['seen in passing', 'seen in passing'] };

// ---- maths (pure)
// the smallest step whose labels have room at msPerPx; need(seconds) is the room a label of that step takes, in px
const rulerStep = (msPerPx, need) => RULER_STEPS.find(([s]) => (s * 1000) / msPerPx >= need(s)) ?? RULER_STEPS[RULER_STEPS.length - 1];
// Every round local clock time from `from` to `to`: :00, :15… of the wall clock, whatever the zone or the season.
// At most RULER_MAX_TICKS of them.
function rulerDate(y, m, d = 1, hr = 0) { const t = new Date(2000, 0, 1); t.setFullYear(y, m, d); t.setHours(hr, 0, 0, 0); return t; }      // (new Date(50, …) would be 1950)
function rulerTicks(from, to, step) {
  from = Math.max(from, -RULER_END); to = Math.min(to, RULER_END);
  if (!(to >= from)) return [];
  const out = [], push = (t) => { if (t >= from && t <= to && out.length < RULER_MAX_TICKS) out.push(t); };
  if (step <= 3600) {                                  // real time: an hour the clocks repeat shows twice, one they skip not at all
    const size = step * 1000, off = (t) => -new Date(t).getTimezoneOffset() * 60_000;
    const up = (t, o) => Math.ceil((t + o) / size) * size - o;
    for (let t = from - 1; ;) {
      let n = up(t + 1, off(t + 1));
      if (off(n) !== off(t + 1)) n = up(n, off(n));    // the clocks changed in between, by less than a step
      if (n > to || out.length >= RULER_MAX_TICKS) return out;
      push(n); t = n;
    }
  }
  const d = new Date(from), [y, m, dd] = [d.getFullYear(), d.getMonth(), d.getDate()];
  if (step >= MONTH_S) {                               // the 1st of every so many months, counted from January of year 0
    const every = Math.round(step / MONTH_S);
    for (let n = Math.floor((y * 12 + m) / every) * every, t; (t = +rulerDate(0, n)) <= to && out.length < RULER_MAX_TICKS; n += every) push(t);
    return out;
  }
  const days = Math.max(1, step / DAY_S), utc = new Date(0);
  utc.setUTCFullYear(y, m, dd);
  const back = (((utc / 864e5 + 3) % days) + days) % days;                                             // several days: from a Monday
  for (let i = -back, day; +(day = rulerDate(y, m, dd + i)) <= to && out.length < RULER_MAX_TICKS; i += days) {
    push(+day);
    for (let hr = step / 3600; hr < 24; hr += step / 3600) { const t = rulerDate(y, m, dd + i, hr); if (t.getHours() === hr) push(+t); }
  }
  return out;
}
const rulerSpare = (step) => step * 2000 + 2 * 3600_000;                                                // surely holds a tick
const rulerFloor = (t, step) => rulerTicks(t - rulerSpare(step), t, step).pop();
const rulerNext = (t, step) => rulerTicks(Math.floor(t) + 1, t + rulerSpare(step), step)[0];
const rulerPrev = (t, step) => rulerTicks(t - rulerSpare(step), Math.ceil(t) - 1, step).pop();
// first index in ascending `ts` at or after t
function atOrAfter(ts, t) { let a = 0, b = ts.length; while (a < b) { const m = (a + b) >> 1; if (ts[m] < t) a = m + 1; else b = m; } return a; }
// Activity from `from` to `to` in buckets of `size` ms: per kind, [bucket, how many] for those with something in them.
// Buckets are counted from the epoch, so they stay put while the strip pans.
function rulerBuckets(ts, ks, from, to, size) {
  const out = {};
  for (let i = atOrAfter(ts, Math.floor(from / size) * size); i < ts.length && ts[i] <= to; i++) {
    const n = Math.floor(ts[i] / size), of = (out[ks[i]] ??= []), last = of[of.length - 1];
    if (last?.[0] === n) last[1]++; else of.push([n, 1]);
  }
  return out;
}

// ---- state
const RULER = {
  t: [], k: [],                    // when each thing the Timeline shows happened (ascending), and its kind
  rows: [], rowT: [],              // the Timeline's rows in time order { id, card }, and their times
  tracks: [],                      // the kinds loaded, in ALL_KINDS order (filtered out or not, so tracks don't jump)
  lo: 0, hi: 0,                    // first and last event (up to now while recording live)
  a: 0, b: 0, fit: true,           // what is in view
  step: RULER_STEPS[0], w: 0,
  at: null,                        // the playhead
  hold: null,                      // the playhead was put there: { key, el, top, end }; it stays until the Timeline scrolls
  drag: null, hover: null,
  said: null,                      // what the slider last told a screen reader
  into: null,                      // the row the keyboard went into from the ruler: Shift+Tab there comes back
  peak: null,                      // the fullest bucket of the whole span at one bucket size: marks keep their height while panning
  els: new Map(), cards: new Map(), // what is rendered, by key; the cards, to bring out one folded row
  info: new WeakMap(), anchors: [], top: 0,
};
const rulerOn = () => !$('#ruler').hidden;
// a rendered piece of the Timeline: its time, and a key to find it again after a render
function placed(el, key, t) { RULER.info.set(el, { key, t }); if (key) RULER.els.set(key, el); return el; }
// where a piece starts, from the top of the window (its entrance animation left out)
function placeOf(el) { let y = -window.scrollY; for (let n = el; n; n = n.offsetParent) y += n.offsetTop; return y; }
function rulerForget() { RULER.els.clear(); RULER.cards.clear(); }

function rulerReset() {
  Object.assign(RULER, { t: [], k: [], rows: [], rowT: [], tracks: [], lo: 0, hi: 0, a: 0, b: 0, fit: true, at: null, hold: null, drag: null, hover: null, said: null, into: null, peak: null, anchors: [], top: 0 });
  rulerForget();
  $('#ruler').hidden = true; $('#rulerTip').hidden = $('#rulerHover').hidden = true;
  for (const p of $('#rulerStrip').querySelectorAll('path')) p.removeAttribute('d');
  $('#rulerLabels').replaceChildren();
  $('#rulerNow').textContent = $('#rulerDay').textContent = $('#rulerWhat').textContent = $('#rulerDesc').textContent = '';
  for (const x of ['valuemin', 'valuemax', 'valuenow', 'valuetext']) $('#rulerStrip').removeAttribute(`aria-${x}`);
}

// ---- what is loaded
// Everything the filters leave, from the cards render() built (screenshots count one by one, as in a card's strip).
function rulerLoad(sessions, needle) {
  const acts = [], rows = [], kinds = new Set();
  let lo = Infinity, hi = -Infinity;
  for (const s of sessions) {
    if (s.gap || !Number.isFinite(s.start) || !Number.isFinite(s.end)) continue;
    lo = Math.min(lo, s.start); hi = Math.max(hi, s.end);
    for (const r of s.rows) kinds.add(KIND_OF[r.type]);
    if (S.app && appName(s.app) !== S.app) continue;
    const strip = !needle && S.kinds.has('saw');
    for (const r of shownRows(s, needle)) {
      if (!Number.isFinite(r.t)) continue;                                  // no usable time: nowhere to put it
      rows.push([r.t, { id: r.ev.id, card: s.id }]);
      if (r.type === 'saw' && strip) continue;
      for (const t of r.ts ?? [r.t]) acts.push([t, KIND_OF[r.type]]);
    }
    if (strip) for (const f of s.frames) { const t = ms(f.time); if (Number.isFinite(t)) acts.push([t, 'saw']); }
  }
  const byT = (a, b) => a[0] - b[0];
  acts.sort(byT); rows.sort(byT);
  RULER.t = acts.map((x) => x[0]); RULER.k = acts.map((x) => x[1]);
  RULER.rowT = rows.map((x) => x[0]); RULER.rows = rows.map((x) => x[1]);
  RULER.tracks = ALL_KINDS.filter((k) => kinds.has(k)); RULER.peak = null;
  if (lo > hi) return rulerReset();
  const total = rulerCount(-Infinity, Infinity);
  $('#rulerDesc').textContent = `Activity shown: ${total || 'none'}. Left and Right move by one small tick, Page Up and Page Down by one labelled tick, Home and End to either end; plus and minus zoom, 0 fits. Enter or Tab goes to the row it shows in the Timeline.`;
  rulerSpan(lo, hi);
  rulerShow();
}
// new activity while the Timeline waits behind the “new events” pill: the ruler has it already
function rulerReload() {
  const needle = S.filter.trim().toLowerCase(), sessions = buildSessions(S.events.values());
  for (const s of sessions) if (!s.gap) { s.frames = []; s.rows = buildRows(s); }
  rulerLoad(sessions, needle);
}
const rulerLive = () => S.mode === 'live' && !!S.status?.recording;
// The span changed (more loaded, or time went by): what is in view stays, unless that is all of it or the live end.
function rulerSpan(lo = RULER.lo, last = RULER.last) {
  RULER.last = last;
  const hi = rulerLive() ? Math.max(last, Date.now()) : last, was = rulerWhole();
  if (lo === RULER.lo && hi === RULER.hi) return rulerPaint();
  const atEnd = RULER.hold ? RULER.hold.end : RULER.top <= 0, follow = !RULER.fit && RULER.b >= was[1] - 1 && atEnd;
  Object.assign(RULER, { lo, hi });
  if (RULER.hold?.end) RULER.at = hi;
  if (RULER.at != null) RULER.at = Math.min(Math.max(RULER.at, lo), hi);
  const now = rulerWhole();
  if (RULER.fit) [RULER.a, RULER.b] = now; else rulerView(RULER.a + (follow ? now[1] - RULER.b : 0), RULER.b - RULER.a);
  rulerPaint();
}
// all there is to see: the span, at least 10 seconds of it
function rulerWhole() { const short = Math.max(0, 10_000 - (RULER.hi - RULER.lo)) / 2; return [RULER.lo - short, RULER.hi + short]; }
// show `span` ms from a (kept inside the whole)
function rulerView(a, span) {
  const [lo, hi] = rulerWhole();
  RULER.fit = span >= (hi - lo) * 0.999;
  if (RULER.fit) { RULER.a = lo; RULER.b = hi; } else { RULER.a = Math.min(Math.max(a, lo), hi - span); RULER.b = RULER.a + span; }
}
const rulerX = (t) => RULER_PAD + ((t - RULER.a) / (RULER.b - RULER.a)) * (RULER.w - 2 * RULER_PAD);
const rulerT = (x) => RULER.a + ((x - RULER_PAD) / (RULER.w - 2 * RULER_PAD)) * (RULER.b - RULER.a);
// “2 typed, 1 received” in [from, to)
function rulerCounts(from, to) {
  const n = {};
  for (let i = atOrAfter(RULER.t, from); i < RULER.t.length && RULER.t[i] < to; i++) n[RULER.k[i]] = (n[RULER.k[i]] ?? 0) + 1;
  return ALL_KINDS.filter((k) => n[k]).map((k) => [k, n[k], RULER_WORDS[k][n[k] === 1 ? 0 : 1]]);
}
const rulerCount = (from, to) => rulerCounts(from, to).map(([, n, w]) => `${n.toLocaleString()} ${w}`).join(', ');
// the small tick a time falls in
function rulerCell(t) { const a = rulerFloor(t, RULER.step[1]); return [a, rulerNext(a, RULER.step[1])]; }

// ---- drawing
const shortDay = (t) => new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
const rulerPen = document.createElement('canvas').getContext('2d');
const rulerWidth = (text) => Math.ceil(rulerPen.measureText(text).width);
const rulerLabel = (t, step) => (step >= 12 * MONTH_S ? new Date(t).toLocaleDateString([], { year: 'numeric' }) : step >= MONTH_S ? new Date(t).toLocaleDateString([], { month: 'short', year: 'numeric' })
  : step >= DAY_S ? shortDay(t) : step < 60 ? fmtTimeS(t) : fmtTime(t));
// from a up to b: two clock times, or the days, months or years from the first to the last of them
function rulerRange(a, b) {
  const step = RULER.step[1], from = rulerLabel(a, step), to = rulerLabel(step >= DAY_S ? b - 1 : b, step);
  return from === to ? from : `${from} – ${to}`;
}
// the playhead's day, with its year when the span has several
const rulerDay = (t) => { const y = (x) => new Date(x).getFullYear(); return fmtDay(t) + (y(RULER.lo) === y(RULER.hi) || y(t) === y(Date.now()) ? '' : ` ${y(t)}`); };
let rulerRaf = 0;
function rulerPaint() { if (!rulerRaf) rulerRaf = requestAnimationFrame(() => { rulerRaf = 0; rulerDraw(); }); }
function rulerDraw() {
  if (!rulerOn()) return;
  const strip = $('#rulerStrip'), w = RULER.w || (RULER.w = strip.clientWidth);
  if (w < 60) return;
  const mpp = (RULER.b - RULER.a) / (w - 2 * RULER_PAD), from = rulerT(0), to = rulerT(w);
  const type = getComputedStyle($('#rulerLabels'));
  rulerPen.font = `600 ${type.fontSize} ${type.fontFamily}`;                 // (the date's weight, the widest)
  const wide = new Date(2026, 10, 25, 22, 58, 58);
  const [major, minor] = RULER.step = rulerStep(mpp, (s) => rulerWidth(rulerLabel(wide, s)) + 18);
  const line = (ts, y, len) => ts.map((t) => `M${Math.round(rulerX(t)) + 0.5} ${y}v${len}`).join('');
  const days = major <= DAY_S ? rulerTicks(from, to, DAY_S) : [], majors = rulerTicks(from, to, major);
  strip.querySelector('.ruler-minor').setAttribute('d', (minor * 1000) / mpp >= 4 ? line(rulerTicks(from, to, minor), RULER_TICKS - 6, 6) : '');
  strip.querySelector('.ruler-major').setAttribute('d', line(majors, 6, RULER_TICKS - 6));
  strip.querySelector('.ruler-midnight').setAttribute('d', line(days, 4, RULER_TICKS + RULER_LANES - 4));
  // labels: the date at midnight first, then every time that has room beside what is there
  const put = [];
  for (const [t, day] of [...days.map((t) => [t, true]), ...majors.filter((t) => !days.includes(t)).map((t) => [t, major >= DAY_S])]) {
    const text = day && major <= DAY_S ? shortDay(t) : rulerLabel(t, major), l = rulerX(t) + 5, r = l + rulerWidth(text);
    if (l < 0 || r > w || put.some((p) => l < p.r + 12 && r + 12 > p.l)) continue;
    put.push({ t, l, r, text, day });
  }
  put.sort((a, b) => a.t - b.t);
  $('#rulerLabels').replaceChildren(...put.map((p) => h('span', { class: `ruler-label${p.day ? ' is-day' : ''}`, 'data-t': p.t, style: `left:${p.l.toFixed(1)}px` }, p.text)));
  // activity: a track per kind, a mark per bucket, taller where more happened
  const size = RULER_BUCKET * mpp, n = Math.max(RULER.tracks.length, 1), marks = rulerBuckets(RULER.t, RULER.k, from, to, size);
  if (RULER.peak?.size !== size) RULER.peak = { size, n: Object.values(rulerBuckets(RULER.t, RULER.k, -Infinity, Infinity, size)).reduce((m, l) => l.reduce((x, [, c]) => Math.max(x, c), m), 1) };
  const pitch = Math.min(10, Math.floor((RULER_LANES - 2) / n)), tall = pitch - (pitch > 5 ? 2 : 1), y0 = RULER_TICKS + Math.round((RULER_LANES - pitch * n) / 2);
  strip.querySelector('.ruler-track').setAttribute('d', RULER.tracks.map((_, i) => `M0 ${y0 + i * pitch + tall - 0.5}h${w}`).join(''));
  for (const el of strip.querySelectorAll('.ruler-lane')) {
    const base = y0 + RULER.tracks.indexOf(el.dataset.kind) * pitch + tall;
    el.setAttribute('d', (marks[el.dataset.kind] ?? []).map(([i, c]) => {
      const up = Math.max(2, Math.round(tall * Math.sqrt(c / RULER.peak.n)));
      return `M${Math.round(rulerX(i * size))} ${base}v${-up}h${RULER_BUCKET - 1}v${up}z`;
    }).join(''));
  }
  // zoom: which part is in view, and what is left to do
  const [lo, hi] = rulerWhole(), part = (RULER.b - RULER.a) / (hi - lo), thumb = $('#rulerThumb');
  $('#rulerRail').classList.toggle('on', !RULER.fit);
  if (!RULER.fit) {
    const tw = Math.max(28, part * w);
    thumb.style.width = `${tw.toFixed(1)}px`; thumb.style.transform = `translateX(${(((RULER.a - lo) / (hi - lo - (RULER.b - RULER.a))) * (w - tw)).toFixed(1)}px)`;
  }
  for (const [b, off] of [['#rulerOut', RULER.fit], ['#rulerFit', RULER.fit], ['#rulerIn', RULER.b - RULER.a <= RULER_MIN_VIEW * 1.001]]) $(b).setAttribute('aria-disabled', String(off));
  rulerDrawHead(); rulerDrawTip();
}
function rulerDrawHead() {
  const el = $('#rulerHead'), t = RULER.at, strip = $('#rulerStrip');
  el.hidden = t == null || t < RULER.a - 1 || t > RULER.b + 1;
  if (t == null) return;
  el.style.transform = `translateX(${rulerX(t).toFixed(1)}px)`;
  const now = fmtTimeS(t), day = rulerDay(t), cell = rulerCell(t), what = rulerCount(...cell);
  $('#rulerNow').textContent = now; $('#rulerDay').textContent = day; $('#rulerWhat').textContent = what || 'No activity'; $('#rulerWhat').title = rulerRange(...cell);
  // a screen reader reads every change of these: only when it was moved or something came in, not as time goes by
  const live = rulerLive() && t >= RULER.hi, text = live ? 'Now' : `${now}, ${day}: ${what || 'no activity'}`;
  const said = `${live || t} ${RULER.lo} ${RULER.last} ${text}`;
  if (said === RULER.said) return;
  RULER.said = said;
  for (const [k, v] of [['min', 0], ['max', Math.round((RULER.hi - RULER.lo) / 1000)], ['now', Math.round((t - RULER.lo) / 1000)], ['text', text]]) strip.setAttribute(`aria-value${k}`, String(v));
}
// under the pointer: from when to when, and how much of what
function rulerDrawTip() {
  const tip = $('#rulerTip'), hov = $('#rulerHover'), x = RULER.hover;                // (x: px from the strip's left edge)
  tip.hidden = hov.hidden = x == null || !!RULER.drag;
  if (tip.hidden) return;
  const t = rulerT(x), [a, b] = rulerCell(t), counts = rulerCounts(a, b), xa = Math.max(0, rulerX(a)), xb = Math.min(RULER.w, rulerX(b));
  hov.style.left = `${xa.toFixed(1)}px`; hov.style.width = `${Math.max(1, xb - xa).toFixed(1)}px`;
  tip.replaceChildren(h('div', { class: 'ruler-tip-t' }, rulerRange(a, b)),
    ...(counts.length ? counts.map(([k, n, word]) => h('div', { class: `ruler-tip-k k-${k}` }, h('i', { 'aria-hidden': 'true' }), h('b', {}, n.toLocaleString()), ` ${word}`)) : [h('div', { class: 'ruler-tip-k none' }, 'No activity')]));
  const off = $('#rulerStrip').offsetLeft;
  tip.style.left = `${Math.max(0, Math.min(off + (xa + xb) / 2 - tip.offsetWidth / 2, off + RULER.w - tip.offsetWidth)).toFixed(1)}px`;
}
function rulerShow() {
  const on = S.view === 'timeline' && !S.loading && RULER.hi > 0, was = rulerOn();
  $('#ruler').hidden = !on;
  if (on && !was) { RULER.hover = null; rulerDraw(); rulerSync(); }
}

// ---- the Timeline and the playhead
// The first row below the ruler, by position (rows are in one column, so their edges only ever grow).
function rulerTopIndex() {
  const line = $('#ruler').getBoundingClientRect().bottom + 10, as = RULER.anchors;
  let a = 0, b = as.length;
  while (a < b) { const m = (a + b) >> 1; if (as[m].getBoundingClientRect().bottom <= line) a = m + 1; else b = m; }
  return Math.min(a, as.length - 1);
}
// The playhead follows the row on top, except where it was put by hand: then it stays until that row has moved.
function rulerSync() {
  if (!rulerOn() || RULER.drag) return;
  const hold = RULER.hold;
  if (hold) { if (hold.el.isConnected && Math.abs(placeOf(hold.el) - hold.top) <= 2) return; RULER.hold = null; }
  RULER.top = rulerTopIndex();
  const t = RULER.info.get(RULER.anchors[RULER.top])?.t;
  if (t == null) { RULER.at ??= RULER.hi; return rulerPaint(); }
  RULER.at = Math.min(Math.max(t, RULER.lo), RULER.hi);
  rulerReveal(); rulerPaint();
}
// zoomed in: pan just enough to keep the playhead in view
function rulerReveal() {
  if (RULER.fit) return;
  const span = RULER.b - RULER.a, m = span * 0.06;
  if (RULER.at < RULER.a + m) rulerView(RULER.at - m, span); else if (RULER.at > RULER.b - m) rulerView(RULER.at + m - span, span);
}
function rulerAnchors() { RULER.anchors = [...$('#timeline').querySelectorAll('.s-head, .ev, .gap, .show-more')]; }
function rulerRendered() {
  rulerAnchors();
  const hold = RULER.hold;
  if (hold) { const el = RULER.els.get(hold.key); if (el) hold.el = el; }
  rulerSync();
}
// Re-render without moving the row being looked at (new rows came in above it); at the live end the new ones show.
// stay: the piece to keep in its place, when it isn't the one on top.
function keepPlace(draw, stay = null) {
  const hold = RULER.hold, at = RULER.at, i = rulerOn() ? rulerTopIndex() : 0;
  if (!stay && (i <= 0 || window.scrollY <= 0 || hold?.end)) return draw();
  const near = (stay ? [stay] : hold?.el.isConnected ? [hold.el] : []).concat(RULER.anchors.slice(i, i + 40)).map((el) => [RULER.info.get(el).key, placeOf(el)]);
  draw();
  const [key, top] = near.find(([k]) => RULER.els.has(k)) ?? [];             // (a row can fold away when its card grows: the next one then)
  if (!key) return;
  const el = RULER.els.get(key);
  window.scrollBy(0, placeOf(el) - top);
  const held = hold && RULER.els.get(hold.key);
  if (held && (hold.key === key || (stay && Math.abs(placeOf(held) - hold.top) <= 2))) Object.assign(RULER, { at, hold: { ...hold, el: held, top: placeOf(held) } });
  rulerSync(); rulerPaint();
}
// Put the playhead at t and bring the first row at or after it (the last one when there is none) to the top.
// final: a row folded away in its card is brought out too (not while dragging: its card would keep growing).
function rulerSeek(t, { final = false } = {}) {
  t = Math.min(Math.max(t, RULER.lo), RULER.hi);
  const end = t === RULER.hi;
  let i = atOrAfter(RULER.rowT, t);
  if (i === RULER.rowT.length) i--;
  while (i >= 0 && RULER.rowT[i + 1] === RULER.rowT[i]) i++;             // of one moment: the one shown first
  const row = RULER.rows[i];
  let el = row && rulerRowEl(row, final);
  if (row && !el && S.pending) { render(); el = rulerRowEl(row, final); }
  RULER.at = t = end ? RULER.hi : t;
  if (el) {
    const first = RULER.anchors[0] === el, r = $('#ruler');
    window.scrollTo(0, first ? 0 : window.scrollY + placeOf(el) - (parseFloat(getComputedStyle(r).top) || 0) - r.offsetHeight - 8);
    RULER.hold = { key: RULER.info.get(el).key, el, top: placeOf(el), end };
    RULER.top = RULER.anchors.indexOf(el);
    if (final) rulerFlash(el);
  }
  if (!RULER.drag) rulerReveal();
  rulerPaint();
}
function rulerRowEl({ id, card }, final) {
  const c = RULER.cards.get(card), head = RULER.els.get(`card:${card}`);
  if (c && S.pending && !c.rows.some((r) => r.ev.id === id)) return null;      // it has come in, but isn't shown yet
  if (!head || !c || c.rows[c.rows.length - 1]?.ev.id === id) return head;   // a one-line card, or its newest row: with its heading
  let el = RULER.els.get(`ev:${id}`);
  if (el) return el;
  const more = RULER.els.get(`more:${card}`), later = RULER.els.get(`later:${card}`), r = c.rows.find((x) => x.ev.id === id);
  if (!final) return (later && r.t > S.more.get(card).spot.t ? later : more) ?? later ?? head;       // the button it is behind
  if (!more && !later) return head;                                          // (a collapsed card stays collapsed)
  S.more.set(card, { ...S.more.get(card), spot: { id, t: r.t, up: CARD_UP, down: Math.max(40, Math.ceil(innerHeight / 24)) } });
  const old = head.closest('.session');
  for (const x of old.querySelectorAll('.s-head, .ev, .show-more')) RULER.els.delete(RULER.info.get(x)?.key);       // (some of its rows won't be there any more)
  const next = c.card();
  next.style.animation = 'none';                                             // the same card, with more in it
  old.replaceWith(next); fitTimeline(next); rulerAnchors();
  return RULER.els.get(`ev:${id}`) ?? RULER.els.get(`card:${card}`);
}
let rulerFlashT;
function rulerFlash(el) {
  clearTimeout(rulerFlashT); document.querySelector('.ev.here')?.classList.remove('here');
  if (!el.classList.contains('ev')) return;
  el.classList.add('here'); rulerFlashT = setTimeout(() => el.classList.remove('here'), 1400);
}

// ---- zoom and pan
function rulerZoom(f, t = RULER.at >= RULER.a && RULER.at <= RULER.b ? RULER.at : (RULER.a + RULER.b) / 2) {
  const [lo, hi] = rulerWhole(), was = RULER.b - RULER.a, span = Math.min(hi - lo, Math.max(was / f, Math.min(RULER_MIN_VIEW, hi - lo)));
  rulerView(t - ((t - RULER.a) / was) * span, span);
  rulerPaint();
}
function rulerPan(d) { if (!RULER.fit) { rulerView(RULER.a + d, RULER.b - RULER.a); rulerPaint(); } }
$('#rulerIn').addEventListener('click', () => rulerZoom(2));
$('#rulerOut').addEventListener('click', () => rulerZoom(0.5));
$('#rulerFit').addEventListener('click', () => rulerZoom(0));
$('#rulerStrip').addEventListener('wheel', (e) => {
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
  if (e.ctrlKey || e.metaKey) {                                             // (also a pinch on a touchpad)
    e.preventDefault();
    rulerZoom(Math.exp(-Math.max(-240, Math.min(240, e.deltaY * unit)) * 0.0025), rulerT(e.clientX - $('#rulerStrip').getBoundingClientRect().left));
    return;
  }
  const dx = (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * unit;
  if (RULER.fit || Math.abs(dx) <= (e.shiftKey ? 0 : Math.abs(e.deltaY))) return;             // the page's
  e.preventDefault(); rulerPan((dx * (RULER.b - RULER.a)) / RULER.w);
}, { passive: false });

// ---- pointer: press and drag to move the playhead. On a touch screen it waits to see whether the finger goes along the
// strip or scrolls the page (touch-action: pan-y; the browser then takes the pointer away).
{
  const strip = $('#rulerStrip'), xIn = (e) => e.clientX - strip.getBoundingClientRect().left;
  let raf = 0;
  const step = () => {
    raf = 0;
    const d = RULER.drag;
    if (!d?.on) return;
    const edge = d.x < 24 ? d.x - 24 : d.x > RULER.w - 24 ? d.x - RULER.w + 24 : 0;             // held at an end while zoomed in: pan on
    if (edge && !RULER.fit) { rulerPan((Math.max(-48, Math.min(48, edge)) / 48) * (RULER.b - RULER.a) * 0.03); raf = requestAnimationFrame(step); }
    rulerSeek(rulerT(d.x));
  };
  const go = () => { if (!raf) raf = requestAnimationFrame(step); };
  strip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !e.isPrimary) return;
    strip.setPointerCapture(e.pointerId);
    RULER.drag = { x: xIn(e), x0: xIn(e), on: e.pointerType !== 'touch' };
    strip.classList.add('dragging');
    if (RULER.drag.on) rulerSeek(rulerT(RULER.drag.x));
  });
  strip.addEventListener('pointermove', (e) => {
    const d = RULER.drag;
    if (!d) { if (e.pointerType !== 'touch') { RULER.hover = xIn(e); rulerDrawTip(); } return; }
    d.x = xIn(e);
    if (!d.on && Math.abs(d.x - d.x0) > 6) d.on = true;
    if (d.on) go();
  });
  const end = (seek) => {
    const d = RULER.drag;
    strip.classList.remove('dragging');
    if (!d) return;
    RULER.drag = null;
    if (seek) rulerSeek(rulerT(d.x), { final: true }); else rulerPaint();
  };
  strip.addEventListener('pointerup', () => end(true));
  strip.addEventListener('pointercancel', () => end(false));
  strip.addEventListener('lostpointercapture', () => end(false));
  strip.addEventListener('pointerleave', () => { RULER.hover = null; rulerDrawTip(); });

  // the rail under a zoomed strip: drag it, or press beside it
  const rail = $('#rulerRail'), thumb = $('#rulerThumb');
  let grab = null;
  const slide = (e) => {
    const [lo, hi] = rulerWhole(), span = RULER.b - RULER.a, free = rail.clientWidth - thumb.offsetWidth;
    if (free > 0) { rulerView(lo + ((e.clientX - rail.getBoundingClientRect().left - grab) / free) * (hi - lo - span), span); rulerPaint(); }
  };
  rail.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || RULER.fit) return;
    const r = thumb.getBoundingClientRect(), inside = e.clientX >= r.left && e.clientX <= r.right;
    grab = inside ? e.clientX - r.left : r.width / 2;
    rail.setPointerCapture(e.pointerId); if (!inside) slide(e);
  });
  rail.addEventListener('pointermove', (e) => { if (grab != null) slide(e); });
  for (const x of ['pointerup', 'pointercancel']) rail.addEventListener(x, () => { grab = null; });

  // The Timeline follows the ruler in the tab order, but its first card may be far above the row the ruler went to: Tab
  // (and Enter) go into that row, or the one on top, without scrolling; Shift+Tab there comes back.
  const pill = $('#newPill'), tab = (e, shift) => e.key === 'Tab' && e.shiftKey === shift && !e.ctrlKey && !e.metaKey && !e.altKey;
  const into = (e) => {
    const el = RULER.hold?.el.isConnected ? RULER.hold.el : RULER.anchors[RULER.top];
    if (!rulerOn() || !el?.isConnected) return;
    if (!el.matches('button')) el.tabIndex = -1;
    e.preventDefault(); RULER.into = el; el.focus({ preventScroll: true });
  };
  pill.addEventListener('keydown', (e) => { if (tab(e, false)) into(e); });
  $('#timeline').addEventListener('keydown', (e) => {
    if (!tab(e, true) || e.target !== RULER.into || !rulerOn()) return;
    e.preventDefault(); (pill.hidden ? strip : pill).focus({ preventScroll: true });
  });
  strip.addEventListener('keydown', (e) => {
    if (tab(e, false)) { if (pill.hidden) into(e); return; }                 // (“new events” comes before the Timeline)
    if (e.ctrlKey || e.metaKey || e.altKey || RULER.at == null) return;
    if (e.key === 'Enter') { into(e); return; }
    const [major, minor] = RULER.step, to = (t) => rulerSeek(t, { final: true });
    const keys = {
      ArrowRight: () => to(rulerNext(RULER.at, minor)), ArrowLeft: () => to(rulerPrev(RULER.at, minor)),
      PageUp: () => to(rulerNext(RULER.at, major)), PageDown: () => to(rulerPrev(RULER.at, major)),
      Home: () => to(RULER.lo), End: () => to(RULER.hi),
      '+': () => rulerZoom(2), '=': () => rulerZoom(2), '-': () => rulerZoom(0.5), _: () => rulerZoom(0.5), 0: () => rulerZoom(0),
    };
    if (!Object.hasOwn(keys, e.key)) return;
    e.preventDefault(); e.stopPropagation(); keys[e.key]();
  });

  const rulerStuck = () => { const r = $('#ruler'); r.classList.toggle('stuck', window.scrollY > 0 && r.getBoundingClientRect().top <= (parseFloat(getComputedStyle(r).top) || 0) + 0.5); };
  let sync = 0;
  window.addEventListener('scroll', () => { if (!sync) sync = requestAnimationFrame(() => { sync = 0; rulerStuck(); rulerSync(); }); }, { passive: true });
  new ResizeObserver(() => { const w = strip.clientWidth; if (w && w !== RULER.w) { RULER.w = w; rulerPaint(); } }).observe(strip);
  // it sticks below the app bar, whose height depends on the window (and on a phone scrolls away)
  const bar = document.querySelector('.appbar');
  const root = document.documentElement, stick = () => root.style.setProperty('--ruler-top', `${getComputedStyle(bar).position === 'sticky' ? bar.offsetHeight : 0}px`);
  const size = () => { stick(); root.style.setProperty('--ruler-h', `${$('#ruler').offsetHeight}px`); };
  const ro = new ResizeObserver(size); ro.observe(bar); ro.observe($('#ruler'));
  addEventListener('resize', stick);
  document.fonts?.ready.then(rulerPaint);                                   // labels are measured in the real face
  setInterval(() => { if (rulerOn() && !RULER.drag && !document.hidden && (rulerLive() || RULER.hi !== RULER.last)) rulerSpan(); }, 2000);
}

// ------------------------------------------------------------------ actions view (sanitised JSON)
// The server (actions.mjs) reduces raw captures to things the user did: opened an app, navigated
// to a site, clicked, typed, said. Screen content is not included.
const ACTION_KIND = { opened_app: 'nav', switched_app: 'nav', switched_away: 'nav', navigated: 'nav', viewed: 'nav', clicked: 'act', scrolled: 'act',
  typed: 'typed', copied: 'typed', pasted: 'typed', sent_message: 'typed', ai_reply: 'in', said: 'voice' };
const ACTION_ICON = { opened_app: 'window', switched_app: 'window', switched_away: 'monitor', navigated: 'arrow-up', viewed: 'eye', clicked: 'cursor', scrolled: 'scroll',
  typed: 'keyboard', copied: 'clipboard', pasted: 'clipboard', sent_message: 'arrow-up', ai_reply: 'sparkle', said: 'mic' };
const ACTION_CLS = { opened_app: 'nav', switched_app: 'nav', switched_away: 'nav', navigated: 'nav', viewed: 'saw', clicked: 'act', scrolled: 'act', typed: 'typed',
  copied: 'clip', pasted: 'clip', sent_message: 'typed', ai_reply: 'said', said: 'said' };
let actionsReq = 0;

function actionsRange() {
  if (S.mode === 'day') { const [a, b] = dayBounds(S.day); return [a, b]; }
  return [S.rangeStart ?? (S.mode === 'live' ? liveStart() : new Date(Date.now() - 3600_000)), new Date()];
}
async function loadActions() {
  const id = ++actionsReq;
  if (S.openSession) return loadSessionActions(id);
  const [a, b] = actionsRange();
  try {
    const j = await api(`/api/actions?start=${a.toISOString()}&end=${b.toISOString()}`);
    if (id !== actionsReq) return;
    S.actions = j; renderActions(); renderSessionBanner();
  } catch (e) {
    if (id !== actionsReq) return;
    // Recorder stopped: its API is gone, but the last session was saved to disk. Show that
    // instead of an error; the 5 s live poll switches back as soon as recording starts again.
    if (e.status === 503 && S.mode === 'live') {
      try {
        const latest = (await api('/api/sessions')).sessions?.[0];
        if (latest) {
          const sess = await api(`/api/sessions/${latest.id}`);
          if (id !== actionsReq) return;
          S.actions = { generated_at: new Date().toISOString(), start: sess.started_at, end: sess.ended_at, scope: 'saved session',
            sessions: [{ id: sess.id, name: sess.name, started_at: sess.started_at, ended_at: sess.ended_at }],
            count: sess.actions.length, actions: sess.actions, loaded: [sess], fallback: true };
          renderActions(); renderSessionBanner();
          return;
        }
      } catch { /* fall through to the error */ }
      if (id !== actionsReq) return;                  // a newer load started while the fallback looked for the last session
    }
    S.actions = { error: e.message, actions: [] }; renderActions(); renderSessionBanner();
  }
}
function visibleActions() {
  const needle = S.filter.trim().toLowerCase();
  return (S.actions?.actions ?? []).filter((x) =>
    (!S.app || x.app === S.app) && S.kinds.has(ACTION_KIND[x.action] ?? 'act') &&
    (!needle || [x.summary, x.url, x.app, x.text].some((v) => v && v.toLowerCase().includes(needle))));
}
// An empty view that something is still on its way to: a spinner, and what is being waited for.
const workNotice = (title, text, tag = 'div') => h(tag, { class: 'empty-state', 'data-work': title }, h('div', { class: 'empty-ic' }, h('span', { class: 'spin-ring', 'aria-hidden': 'true' })), h('h3', {}, title), h('p', {}, text));
function actionJson() {
  const list = visibleActions();
  const { generated_at, start, end, scope, sessions } = S.actions ?? {};
  return JSON.stringify({ generated_at, start, end, scope, ...(sessions ? { sessions } : {}), count: list.length, actions: list }, null, 2);
}
function renderActions() {
  const box = $('#actionList'), pre = $('#actionJson');
  const needle = S.filter.trim().toLowerCase();
  box.setAttribute('aria-busy', String(!S.actions));
  if (!S.actions) { box.replaceChildren(...skeletons(4, 'li')); return; }
  const list = visibleActions();
  $('#actionCount').textContent = S.actions.error ? '' : `${list.length} action${list.length === 1 ? '' : 's'}`;
  if (S.jsonView) { pre.textContent = actionJson(); }
  if (S.actions.error) { box.replaceChildren(h('li', { class: 'empty-state' }, h('div', { class: 'empty-ic' }, icon('alert')), h('h3', {}, 'Couldn’t load actions'), h('p', {}, S.actions.error))); return; }
  if (!S.actions.actions.length && (readerWork()?.state === 'busy' || (S.mode === 'live' && !S.openSession && procList().some((x) => x.stage !== 'building')))) {
    const title = 'Reading your screen…';               // (the same notice stays: its spinner doesn't start over at every poll)
    if (box.firstElementChild?.dataset.work !== title) box.replaceChildren(workNotice(title, 'The AI is working out what you did, picture by picture. The first actions can take a minute or two.', 'li'));
    showJump(); return;
  }
  if (!list.length) { box.replaceChildren(h('li', { class: 'empty-state' }, h('div', { class: 'empty-ic' }, icon('inbox')), h('h3', {}, 'No actions in this range'), h('p', {}, S.actions.actions.length ? 'Your filters hide everything — try clearing them.' : 'Nothing you did has been recorded here yet.'))); showJump(); return; }
  let lastDay = null;
  const rows = [];
  for (const x of list.slice().reverse()) {                    // newest first
    const day = fmtDay(x.time);
    if (day !== lastDay) { rows.push(h('li', { class: 'day' }, day)); lastDay = day; }
    const verb = x.action === 'switched_away' ? 'Switched' : (x.summary.match(/^(Sent to \S+?:|\S+ replied:|\S+( to)?)/) || [''])[0];
    const flash = S.flash && S.flash.time === x.time && Date.now() < S.flash.until ? ' flash' : '';   // survives a re-render (live refresh)
    rows.push(h('li', { class: `ev act-row ${ACTION_CLS[x.action] ?? 'act'}${flash}`, 'data-time': x.time, tabindex: '-1' },
      h('span', { class: 't', title: new Date(x.time).toLocaleString() }, fmtTimeS(x.time)),
      h('span', { class: 'i' }, icon(ACTION_ICON[x.action] ?? 'cursor')),
      h('span', { class: 's' }, h('span', { class: 'v' }, verb), hl(x.summary.slice(verb.length), needle),
        x.seen ? h('span', { class: 'act-seen', title: 'Read off the shared screen by the AI model, not recorded keystrokes or clicks. Check the screenshot if it matters.' }, 'seen on screen') : '',
        x.in_vm ? vmTag(x.in_vm) : '',
        x.url && x.action === 'navigated' ? h('span', { class: 'x' }, hl(x.url, needle)) : '',
        (x.action === 'ai_reply' || x.action === 'sent_message') && x.text && x.text.length > 240
          ? (() => { const dk = `${x.time}|${x.action}`; return h('details', { class: 'act-more', open: S.openDetails.has(dk) || undefined,
              ontoggle: (e) => { e.currentTarget.open ? S.openDetails.add(dk) : S.openDetails.delete(dk); } }, h('summary', {}, 'Show full message'), h('div', { class: 'act-full' }, hl(x.text, needle))); })() : ''),
      x.app ? h('span', { class: 'act-app', style: `--app:${appColor(x.app)}` }, monogram(x.app, appColor(x.app)), x.app,
        '') : h('span')));
  }
  box.replaceChildren(...rows);
  showJump();
}
// Engagement → "Show in Actions": once the actions it asked for are in (renderActions), bring the nearest one into
// view and flash it. Only within 2 minutes: further away, it isn't the action the engagement came from.
function showJump() {
  if (S.jumpTo == null) return;
  const t = S.jumpTo; S.jumpTo = null;
  let best = null, bd = Infinity;
  for (const li of $('#actionList').querySelectorAll('li[data-time]')) { const d = Math.abs(Date.parse(li.dataset.time) - t); if (d < bd) { bd = d; best = li; } }
  if (!best || bd > 120_000) { toast('Action is outside the current range'); return; }
  S.flash = { time: best.dataset.time, until: Date.now() + 1600 };
  best.classList.add('flash');
  best.scrollIntoView({ block: 'center' });
  best.focus({ preventScroll: true });
  setTimeout(() => { if (S.flash?.time === best.dataset.time) S.flash = null; $('#actionList').querySelectorAll('li.flash').forEach((li) => li.classList.remove('flash')); }, 1600);
}
function setView(v, { load = true } = {}) {
  S.view = v; localStorage.setItem('sp.view', v); TR.wanted = false;
  if (v !== 'training' && !trDialogOpen()) TR.previewSeq++;      // a preview still on its way has nowhere to open
  document.querySelectorAll('#viewSeg [data-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === v)));
  $('#viewTitle').textContent = document.querySelector(`#viewSeg [data-view="${v}"] .nav-label`)?.textContent ?? 'Timeline';
  renderProcessing();
  $('#main').classList.toggle('view-actions', v === 'actions');
  $('#main').classList.toggle('view-sessions', v === 'sessions');
  $('#main').classList.toggle('view-engagement', v === 'engagement');
  $('#main').classList.toggle('view-summary', v === 'summary');
  $('#actionsView').hidden = v !== 'actions';
  $('#sessionsView').hidden = v !== 'sessions';
  $('#engageView').hidden = v !== 'engagement';
  if (v !== 'engagement') NET.map?.rest();
  $('#summaryView').hidden = v !== 'summary';
  $('#main').classList.toggle('view-training', v === 'training');
  if ($('#trainingView')) $('#trainingView').hidden = v !== 'training';
  if (v === 'timeline') fitTimeline();                    // clamps measured while the Timeline was hidden
  rulerShow();
  const filters = document.querySelector('.side-filters');
  if (filters) filters.hidden = v !== 'timeline' && v !== 'actions';
  if (v === 'actions') { renderActions(); if (load) loadActions(); }
  if (v === 'sessions' && load) loadSessions();
  if (v === 'engagement' || v === 'summary') { renderEngagement(); renderSummary(); if (load) loadEngagement(); }
  if (v === 'training' && load) loadTraining();
  if (S.mode === 'session') setBanner();
}

// ------------------------------------------------------------------ sessions
// Saved recordings (one per Start → Stop). Opening sessions shows their saved actions in the
// Actions view (from the files, so it works for imported sessions and with the recorder off).
const SS = { list: [], current: null, folder: '', sharing: null, shareOpen: null, req: 0 };
const fmtSpan = (a, b) => { const m = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 60000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const sessLabel = (s) => s.name || `Session ${new Date(s.started_at).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}`;
async function loadSessions() {
  if (!SS.loaded) { SS.loaded = true; $('#sessionList').setAttribute('aria-busy', 'true'); $('#sessionList').replaceChildren(...skeletons(3, 'li')); }
  const req = ++SS.req;
  try {
    const j = await api('/api/sessions');
    if (req !== SS.req) return;                       // superseded (or a session went meanwhile): the newer answer counts
    const had = SS.listed ? SS.list.map((s) => s.id) : [];
    SS.list = j.sessions || []; SS.listed = true;
    for (const s of SS.list) GONE.delete(s.id);       // an id can come back (a session imported again)
    for (const id of had) if (!GONE.has(id) && !SS.list.some((s) => s.id === id)) sessionGone(id, { why: 'remote', reload: false }); SS.current = j.current; SS.folder = j.folder; SS.sharing = j.sharing ?? null;
    if (S.account?.name && SS.sharing?.groups?.length) $('#accountName').title = `Signed in as ${S.account.name} · Groups: ${SS.sharing.groups.join(', ')}`;
    if (SS.shareOpen && !SS.list.some((s) => s.id === SS.shareOpen)) SS.shareOpen = null;
    renderSessions();
  } catch (e) {
    if (req !== SS.req) return;                       // (nor does a late failure replace it)
    $('#sessionList').replaceChildren(h('li', { class: 'empty-state' }, h('div', { class: 'empty-ic' }, icon('alert')), h('h3', {}, 'Couldn’t load sessions'), h('p', {}, e.message),
    h('button', { class: 'btn', type: 'button', onclick: loadSessions }, 'Try again')));
  }
  $('#sessionList').setAttribute('aria-busy', 'false');
}
function accessBadge(s) {
  if (!s.access) return '';
  const gs = Array.isArray(s.shared_groups) ? s.shared_groups : [];
  if (s.access === 'owner') {
    return s.visibility === 'group' && gs.length
      ? h('span', { class: 'badge-share', title: `Shared read-only with: ${gs.join(', ')}` }, gs.length === 1 ? `Shared · ${truncate(gs[0], 24)}` : `Shared · ${gs.length} groups`)
      : h('span', { class: 'badge-priv', title: 'Private — only you can view this session' }, 'Private');
  }
  if (s.access === 'shared') return h('span', { class: 'badge-shared-in', title: `Shared read-only via: ${gs.join(', ')}` }, `Shared by ${truncate(s.owner_name || 'colleague', 24)} · read-only`);
  return h('span', { class: 'badge-shared-in', title: `Owner: ${s.owner_name || s.owner}${gs.length ? ` · Shared with: ${gs.join(', ')}` : ' · Private'}` }, `Owner: ${truncate(s.owner_name || s.owner || 'user', 24)}`);
}
function sharePanelEl(s) {
  const cur = new Set(Array.isArray(s.shared_groups) ? s.shared_groups : []);
  const choices = SS.sharing?.admin ? [...new Set([...(SS.sharing?.groups ?? []), ...cur])].sort() : (SS.sharing?.groups ?? []);
  const boxes = choices.map((g) => {
    const cb = h('input', { type: 'checkbox', value: g, checked: cur.has(g) || undefined });
    return { g, cb, el: h('label', { class: 'share-opt' }, cb, h('span', {}, g)) };
  });
  const save = h('button', { class: 'btn btn-sm btn-primary', type: 'button', onclick: async () => {
    save.disabled = true;
    const picked = boxes.filter((x) => x.cb.checked).map((x) => x.g);
    try {
      const r = await post(`/api/sessions/${encodeURIComponent(s.id)}/sharing`, { shared_groups: picked });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      SS.shareOpen = null;
      toast(picked.length ? `Shared with ${picked.join(', ')} (read-only)` : 'Session is now private');
      await loadSessions();
    } catch (e) { toast(`Couldn’t update sharing: ${e.message}`, 6000); save.disabled = false; }
  } }, 'Save sharing');
  const cancel = h('button', { class: 'btn btn-sm', type: 'button', onclick: () => { SS.shareOpen = null; renderSessions(); } }, 'Cancel');
  return h('div', { class: 'share-panel', role: 'region', 'aria-label': `Share ${sessLabel(s)}` },
    h('p', { class: 'share-note' }, 'Choose which Ping security groups can view this session (read-only). Untick all to keep it private.'),
    h('div', { class: 'share-opts' }, ...boxes.map((x) => x.el)),
    h('div', { class: 'share-actions' }, save, cancel));
}
function renderSessions() {
  const box = $('#sessionList');
  $('#sessionCount').textContent = `${SS.list.length} session${SS.list.length === 1 ? '' : 's'}`;
  $('#sessionsFolder').replaceChildren('Saved in ', h('code', {}, SS.folder), ' as .json (to load or share) and .txt (to read). ',
    ...(can('choose_folder') ? [h('a', { href: '#', onclick: (e) => { e.preventDefault(); openSettings('storage'); } }, 'Change folder'), ' · '] : []),
    h('a', { href: '#', 'data-help': 'storage' }, 'How much space?'));
  if (!SS.list.length) { box.replaceChildren(h('li', { class: 'empty-state' }, h('div', { class: 'empty-ic' }, icon('inbox')), h('h3', {}, 'No sessions yet'), h('p', {}, 'Start recording to create one, or import a session file someone shared with you.'))); return; }
  box.replaceChildren(...SS.list.map((s) => {
    const rec = s.id === SS.current;
    const ro = s.access === 'shared';
    const canShare = !rec && (s.access === 'owner' || s.access === 'admin') && ((SS.sharing?.groups?.length ?? 0) > 0 || (SS.sharing?.admin && (s.shared_groups?.length ?? 0) > 0));
    const nm = h('span', { class: 'nm' + (s.name ? '' : ' unnamed') }, sessLabel(s));
    const scope = s.scope?.only_apps?.length ? s.scope.only_apps.map((p) => onlyLabel([p])).join(', ') : 'Everything';
    const lbl = sessLabel(s);                // row buttons say which session they act on (screen readers hear only the button)
    const pr = rec ? null : s.processing ?? procOf(s.id);                     // still being finished after Stop
    return h('li', { class: 'sess' + (rec ? ' is-rec' : '') },
      h('div', { class: 'sess-main' },
        h('div', { class: 'sess-title' }, nm, rec ? h('span', { class: 'badge-rec' }, 'Recording') : '', s.imported ? h('span', { class: 'badge-imp' }, 'Imported') : '',
          accessBadge(s),
          pr ? h('span', { class: 'badge-proc', title: procMessage({ ...pr, name: s.name }) }, PROC_BADGE[pr.stage]) : ''),
        h('div', { class: 'sess-sub', title: s.file },
          `${fmtDay(s.started_at)} ${fmtTime(Date.parse(s.started_at))}${s.ended_at ? ` · ${fmtSpan(s.started_at, s.ended_at)}` : rec ? ` · ${fmtSpan(s.started_at, new Date().toISOString())} so far` : ''}`,
          ` · ${s.count} action${s.count === 1 ? '' : 's'} · ${scope}${s.typing ? ' · typing' : ''}`,
          s.screenshot_count ? ` · ${s.screenshot_count} screenshot${s.screenshot_count === 1 ? '' : 's'}${s.captures_bytes ? ` (${fmtBytes(s.captures_bytes)})` : ''}`
            : s.screenshots && rec ? ' · keeping screenshots' : '',
          ' · ', h('code', {}, s.id)),
        canShare && SS.shareOpen === s.id ? sharePanelEl(s) : ''),
      h('div', { class: 'sess-tools' },
        h('button', { class: 'btn btn-sm', 'aria-label': `Open ${lbl}`, onclick: () => openSession(s.id) }, icon('eye'), 'Open'),
        ro ? '' : h('button', { class: 'btn btn-sm', 'aria-label': `Rename ${lbl}`, onclick: () => renameSession(s, nm) }, 'Rename'),
        canShare ? h('button', { class: 'btn btn-sm', type: 'button', 'aria-expanded': String(SS.shareOpen === s.id), 'aria-label': `Share ${lbl}`,
          onclick: () => { SS.shareOpen = SS.shareOpen === s.id ? null : s.id; renderSessions(); } }, icon('users'), 'Share') : '',
        !s.imported && can('save_shots_later') && (!s.screenshots || (s.ended_at && Date.parse(s.captures_until ?? 0) < Date.parse(s.ended_at) - 60_000))
          ? h('button', { class: 'btn btn-sm', 'aria-label': `Save screenshots of ${lbl}`, title: 'Copy this session’s screenshots out of the recorder’s database into the session folder, so they stay viewable after recording stops',
            onclick: (e) => saveSessionShots(s, e.currentTarget) }, icon('image'), 'Save screenshots') : '',
        h('a', { class: 'btn btn-sm', href: `/api/sessions/${s.id}.json`, download: '', title: 'Download to share (load it with Import)', 'aria-label': `Download ${lbl} as JSON`, onclick: saveFile }, icon('download'), 'JSON'),
        h('a', { class: 'btn btn-sm', href: `/api/sessions/${s.id}.txt`, download: '', title: 'Plain-text log', 'aria-label': `Download ${lbl} as TXT`, onclick: saveFile }, 'TXT'),
        rec || ro ? '' : h('button', { class: 'btn btn-sm', title: 'Delete this session for good', 'aria-label': `Delete ${lbl}`, onclick: () => deleteSession(s) }, icon('x'))));
  }));
}
// Download through fetch: the browser extension answers /api from its worker, and Chrome cancels
// plain download links that only a worker can answer. Works the same in the Windows app.
async function saveFile(e) {
  e.preventDefault();
  try {
    let href = e.currentTarget.getAttribute('href');
    if (/\.json$/.test(href) && $('#noAvatars')?.checked) href += '?avatars=0';     // "Leave out profile pictures"
    const r = await net(href);
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    const cd = r.headers.get('Content-Disposition') ?? '';
    const name = decodeURIComponent(cd.match(/filename\*=UTF-8''([^;]+)/)?.[1] ?? cd.match(/filename="([^"]+)"/)?.[1] ?? 'activity-log.json');
    const url = URL.createObjectURL(await r.blob());
    const sid = href.match(/^\/api\/sessions\/([\w-]+)\./)?.[1];
    if (sid) OBJ_URLS.set(sid, new Set([...(OBJ_URLS.get(sid) ?? []), url]));
    const a = h('a', { href: url, download: name }); document.body.append(a); a.click(); a.remove();
    setTimeout(() => { URL.revokeObjectURL(url); OBJ_URLS.get(sid)?.delete(url); }, 10_000);
  } catch (err) { toast(`Couldn’t download: ${err.message}`, 5000); }
}
const fmtBytes = (n) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : n < 1e9 ? `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB` : `${(n / 1e9).toFixed(1)} GB`);
async function saveSessionShots(s, btn) {
  btn.disabled = true; btn.lastChild.textContent = 'Saving…';
  try {
    const r = await post(`/api/sessions/${s.id}/screenshots`, {});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    toast(j.saved ? `Saved ${j.saved} screenshot${j.saved === 1 ? '' : 's'} (${fmtBytes(j.bytes || 0)}) with this session` : 'The recorder has no screenshots for this session’s time and apps.', 4500);
  } catch (e) { toast(`Couldn’t save screenshots: ${e.message}`, 6000); }
  loadSessions();
}
function renameSession(s, nm) {
  SS.renaming = true;
  const input = h('input', { class: 's-name-input', value: s.name || '', maxlength: 80, placeholder: 'Session name', 'aria-label': 'Session name' });
  nm.replaceWith(input); input.focus(); input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true; SS.renaming = false;
    try {
      if (save && input.value.trim() !== (s.name || '')) {
        const r = await post(`/api/sessions/${s.id}`, { name: input.value }), j = await r.json().catch(() => ({}));
        if (!r.ok) toast(`Couldn’t rename: ${j.error || r.status}`);
        else { toast('Session renamed'); renamed(s.id, j.name ?? input.value.trim()); refreshStatus(); }
      }
    } catch { toast('Couldn’t rename: the server can’t be reached'); }
    finally { loadSessions(); }                      // the row again, whatever happened: never a stuck input
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') { e.stopPropagation(); finish(false); } });
  input.addEventListener('blur', () => finish(true));
}
// The session open in the other views was renamed: their banners say the new name at once.
function renamed(id, name) {
  for (const x of [S.sessionMeta, ...(S.actions?.loaded ?? []), ...(S.actions?.sessions ?? [])]) if (x?.id === id) x.name = name;
  if (S.mode === 'session') setBanner();
  renderSessionBanner();
}
async function deleteSession(s) {
  if (!confirm(`Delete “${sessLabel(s)}”? ${T('deleteSession', 'This permanently deletes the session, its activity and screenshots, for everyone it is shared with.')}`)) return;
  try {
    const r = await net(`/api/sessions/${s.id}`, { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } });
    if (r.ok) { sessionGone(s.id, { why: 'local' }); return; }
    toast(`Couldn’t delete: ${(await r.json().catch(() => ({}))).error || r.status}`);
  } catch { toast('Couldn’t delete: the server can’t be reached'); }
  loadSessions();
}
// A session is gone (deleted here, in another tab, by its owner or an admin, or no longer shared with us): nothing on
// this page may go on showing, caching or asking for it. why: 'local' (this tab deleted it) | 'remote' (live notice) |
// 'gone' (a 404 for it). Safe to call twice: the second call finds nothing left.
const GONE = new Set();
function sessionGone(id, { why = 'remote', reload = true } = {}) {
  if (typeof id !== 'string' || !id) return;
  const wasOpen = S.openSession === id, first = !GONE.has(id), meta = SS.list.find((s) => s.id === id);
  const shown = wasOpen || EG.id === id || !!meta || S.actions?.loaded?.some((x) => x.id === id);
  GONE.add(id); SS.req++;                                            // a Sessions answer on its way may still list it
  if (why === 'local' && first) LIVE.tell(id);                      // the other tabs of this browser, even without the stream
  SS.list = SS.list.filter((s) => s.id !== id);
  if (SS.shareOpen === id) SS.shareOpen = null;
  // screenshots of it anywhere on the page (drawer, timeline strips), and any object URLs made for it
  if (wasOpen || (S.detailIdx >= 0 && S.captures[S.detailIdx]?.frameUrl?.includes(`/api/sessions/${id}/`))) closeDetail();
  for (const img of document.querySelectorAll(`img[src*="/api/sessions/${CSS.escape(id)}/"]`)) img.removeAttribute('src');
  for (const u of OBJ_URLS.get(id) ?? []) URL.revokeObjectURL(u);
  OBJ_URLS.delete(id);
  // remembered state that names it (this tab's share target, a hash or query pointing at it)
  for (const store of [localStorage, sessionStorage]) {
    try { for (const k of Object.keys(store)) if (k.includes(id) || store.getItem(k) === id) store.removeItem(k); } catch { /* storage off */ }
  }
  if (location.hash.includes(id) || new URLSearchParams(location.search).has('session')) {
    const q = new URLSearchParams(location.search); if (q.get('session') === id) q.delete('session');
    history.replaceState(null, '', location.pathname + (q.size ? `?${q}` : '') + (location.hash.includes(id) ? '' : location.hash));
  }
  if (wasOpen) {                                                     // back to the Sessions list, nothing of it cached
    S.openSession = null; S.sessionMeta = null; S.sessionSource = null;
    S.mode = 'live'; S.query = ''; $('#search').value = S.filter = ''; $('#liveBtn').setAttribute('aria-pressed', 'true');
    resetTimeline({ loading: true }); flushViews({ reload: false }); renderSessionBanner(); setBanner(null);
    setView('sessions');
    loadInitial();
  } else if (S.mode !== 'session' && timelineMayHold(meta)) {          // live, a day or a search showing its activity
    flushViews(); loadInitial();                                      // (the server deleted its activity before telling us)
  } else if (EG.id === id || S.actions?.loaded?.some((x) => x.id === id)) flushViews();
  if (S.view === 'sessions') renderSessions();
  if (reload) loadSessions();
  if (first && (why === 'local' || shown)) toast(why === 'local' ? 'Session deleted' : 'This session was deleted', why === 'local' ? 2600 : 5000);
}
// Whether the live / day / search Timeline may show a gone session's activity: its recorded window overlaps what is
// loaded, or is still loading. Unknown (deleted elsewhere, never listed here): assume it does. Imported sessions were
// never in the activity feed.
function timelineMayHold(meta) {
  if (S.loading) return true;
  if (!S.events.size) return false;
  if (!meta) return true;
  if (meta.imported) return false;
  const a = ms(meta.started_at), b = meta.ended_at ? ms(meta.ended_at) : Date.now();
  if (Number.isNaN(a)) return true;
  for (const e of S.events.values()) { const t = ms(e.time); if (t >= a && t <= b) return true; }
  return false;
}
// object URLs made for a session's files (downloads), revoked as soon as the session goes
const OBJ_URLS = new Map();
// Opening a session scopes the whole viewer to it, and to it alone: Timeline, stats, Applications, Actions,
// Engagement, Summary, screenshots and Ask AI all come from that session's own saved record.
function openSession(id) {
  if (typeof id !== 'string' || !id || GONE.has(id)) return;
  S.openSession = id; S.sessionMeta = null; S.sessionSource = null;
  flushViews({ reload: false });     // loaded for this session just below
  clearAppFilter(); closeDetail();
  S.mode = 'session'; S.query = ''; $('#search').value = S.filter = ''; $('#dayPick').value = '';
  $('#liveBtn').setAttribute('aria-pressed', 'false');
  if (S.view === 'sessions') setView('actions'); else { setBanner(); if (S.view === 'actions') loadActions(); if (S.view === 'engagement' || S.view === 'summary') loadEngagement(); }
  loadSessionTimeline();
}
async function openLastSession() {
  try { const j = await api('/api/sessions'); if (j.sessions?.length) openSession(j.sessions[0].id); else toast('No saved sessions yet.'); }
  catch (e) { toast(e.message); }
}
const sessionRangeText = () => {
  const x = S.sessionMeta;
  if (!x) return 'Loading session…';
  return `${fmtDay(x.started_at)} · ${fmtTime(Date.parse(x.started_at))}${x.ended_at ? ' – ' + fmtTime(Date.parse(x.ended_at)) : ' – now'}`;
};
const sessionBannerText = () => {
  const x = S.sessionMeta;
  if (!x) return 'Loading session…';
  return `Viewing session “${sessLabel(x)}”${x.imported ? ' · imported' : ''}${x.access === 'shared' ? ' · shared read-only' : ''}`
    + (S.sessionSource === 'saved' ? ' · with its saved screenshots' : ' · rebuilt from the saved actions (no screenshots were kept)');
};
// A saved action back into the event shape the timeline groups and renders.
const SESSION_EV = { switched_app: 'app_switch', opened_app: 'app_switch', viewed: 'window_focus', navigated: 'window_focus',
  clicked: 'click', scrolled: 'scroll', typed: 'text', copied: 'copy', pasted: 'paste', ai_reply: 'ai_reply', sent_message: 'sent_message' };
function actionToEvent(a, s, i) {
  const ev = { id: `s:${s.id}:${i}`, time: a.time, kind: 'input', app: a.app, fromSession: true, ...(a.in_vm ? { in_vm: a.in_vm } : {}) };
  if (a.action === 'said') return { ...ev, kind: 'audio', direction: 'said', text: a.text, app: null };
  if (a.action === 'switched_away') return { ...ev, action: 'app_switch', app: 'Other apps' };
  ev.action = SESSION_EV[a.action] ?? 'click';
  if (a.action === 'clicked' || a.action === 'scrolled') { ev.element = a.target; ev.count = a.count; }
  else if (a.action === 'navigated') { ev.window = a.target || host(a.url) || a.url; ev.url = a.url; }
  else ev.window = a.target || a.window;
  if (a.text) ev.text = a.text;
  return ev;
}
// The open session's own saved record and nothing else: its actions, and its saved screenshots when it kept them.
// (Never the live activity feed for its time window: that may hold other activity, e.g. around an imported session.)
async function loadSessionTimeline() {
  const id = S.openSession;
  const gen = resetTimeline({ loading: true }); S.canLoadMore = false;
  let s;
  try { s = await api(`/api/sessions/${id}${id === SS.current ? '?fresh=1' : ''}`); }
  catch (e) { if (gen === feedGen && e.status !== 404) { S.loading = false; setBanner(e.message, true); render(); } return; }
  if (gen !== feedGen || S.openSession !== id) return;
  S.sessionMeta = s;
  ingest((s.actions ?? []).map((a, i) => actionToEvent(a, s, i)));
  ingest((s.captures ?? []).map((c, i) => ({ id: `s:${s.id}:c${i}`, kind: 'screen', time: c.time, app: c.app, window: c.window, url: c.url, text: c.text,
    frame: `${s.id}/${c.file}`, frameUrl: `/api/sessions/${s.id}/frame/${c.file}`, fromSession: true })));
  // what came in for the user and what was only seen (two-sided capture), as the session kept them
  ingest((s.received ?? []).map((x, i) => ({ ...x, replaces: undefined, origin: undefined, id: `s:${s.id}:r${i}`, kind: 'received', fromSession: true })));
  ingest((s.seen ?? []).map((x, i) => ({ ...x, id: `s:${s.id}:n${i}`, kind: 'seen', fromSession: true })));
  S.sessionSource = s.captures?.length ? 'saved' : 'actions';
  S.cursor = null; S.loading = false; setBanner(); render();
}
async function loadSessionActions(reqId) {
  const id = S.openSession;
  S.actions = null; renderActions(); renderSessionBanner();
  try {
    const s = await api(`/api/sessions/${id}${id === SS.current ? '?fresh=1' : ''}`);
    if (reqId !== actionsReq || S.openSession !== id) return;
    const acts = [...(s.actions ?? [])].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    S.actions = { generated_at: new Date().toISOString(), start: s.started_at, end: s.ended_at || new Date().toISOString(), scope: 'saved session',
      sessions: [{ id: s.id, name: s.name, started_at: s.started_at, ended_at: s.ended_at }], count: acts.length, actions: acts, loaded: [s] };
    renderActions(); renderSessionBanner();
  } catch (e) { if (reqId === actionsReq && e.status !== 404) { S.actions = { error: e.message, actions: [] }; renderActions(); } }
}
function renderSessionBanner() {
  const b = $('#sessionBanner');
  const fb = !S.openSession && S.actions?.fallback;
  b.hidden = !S.openSession && !fb;
  $('#sessionBack').hidden = !!fb;
  if (fb) {
    const x = S.actions.loaded[0];
    $('#sessionBannerText').textContent = `Recording is off — showing your last session “${sessLabel(x)}” · ${fmtDay(x.started_at)} ${fmtTime(Date.parse(x.started_at))}${x.ended_at ? '–' + fmtTime(Date.parse(x.ended_at)) : ''}. Older sessions are under Sessions.`;
    return;
  }
  if (!S.openSession) return;
  const x = S.actions?.loaded?.[0];
  $('#sessionBannerText').textContent = !x ? 'Loading session…'
    : `Viewing session “${sessLabel(x)}” · ${fmtDay(x.started_at)}${x.imported ? ' · imported' : ''}${x.access === 'shared' ? ' · shared read-only' : ''}`;
}
function closeSession() { S.openSession = null; S.sessionMeta = null; renderSessionBanner(); goLive(); }   // goLive reloads Engagement and Summary
$('#sessionBack').addEventListener('click', closeSession);
$('#importBtn').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#importFile').click(); } });
$('#importFile').addEventListener('change', async (e) => {
  const files = [...e.target.files]; e.target.value = '';
  let ok = 0; const errs = [];
  for (const f of files) {
    try {
      const r = await net('/api/sessions/import', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: await f.text() });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      ok++;
    } catch (err) { errs.push(`${f.name}: ${err.message}`); }
  }
  toast(errs.length ? `Imported ${ok}; couldn’t import ${errs.join('; ')}` : `Imported ${ok} session${ok === 1 ? '' : 's'}`, errs.length ? 7000 : 2600);
  loadSessions();
});

function setBanner(msg, warn) {
  const b = $('#banner');
  if (!msg && S.mode === 'live') { b.hidden = true; return; }
  b.className = 'banner' + (warn ? ' warn' : '');
  if (warn) {
    b.replaceChildren(h('span', {}, icon('alert'), msg),
      h('button', { class: 'btn btn-sm', onclick: loadInitial }, 'Try again'));
    announce(b.textContent.replace(/Try again$/, ''));
  } else if (S.mode === 'day') {
    b.replaceChildren(h('span', {}, `Showing ${fmtDay(dayBounds(S.day)[0])}`), h('button', { class: 'btn btn-sm', onclick: goLive }, 'Back to live'));
  } else if (S.mode === 'session') {
    if (S.view === 'actions') { b.hidden = true; return; }        // the Actions view has its own session banner
    b.replaceChildren(h('span', {}, icon('inbox'), sessionBannerText()), h('button', { class: 'btn btn-sm', onclick: closeSession }, 'Back to live'));
  } else if (S.mode === 'search') {
    b.replaceChildren(h('span', {}, `Results for “${S.query}” across the last 7 days`), h('button', { class: 'btn btn-sm', onclick: goLive }, 'Clear search'));
  }
  b.hidden = false;
}

// ------------------------------------------------------------------ capture detail drawer
function openDetail(id) {
  const i = S.captures.findIndex((c) => c.id === id);
  if (i < 0) return;
  S.detailIdx = i; showDetail(); openDrawer('#detail');
}
function showDetail() {
  const c = S.captures[S.detailIdx];
  if (!c) return;
  $('#dApp').textContent = appName(c.app);
  $('#dTime').textContent = `${new Date(ms(c.time)).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', second: '2-digit' })} · ${ago(c.time)}`;
  const img = $('#dImg'), link = $('#dImgLink'), miss = $('#dImgMissing'), src = frameSrc(c);
  link.hidden = false; miss.hidden = true;
  img.onerror = () => { link.hidden = true; miss.hidden = false; };
  img.removeAttribute('src');
  img.src = src;
  link.href = src;
  $('#dWindow').textContent = winName(c.window, c.app) || appName(c.app);
  const u = $('#dUrl'); $('#dUrlLabel').hidden = $('#dUrlRow').hidden = !c.url; u.href = c.url || '#'; u.textContent = c.url || '';
  $('#dText').textContent = c.text || '(no text detected)';
  $('#dPrev').disabled = S.detailIdx <= 0;
  $('#dNext').disabled = S.detailIdx >= S.captures.length - 1;
}
const stepDetail = (d) => { const n = S.detailIdx + d; if (n >= 0 && n < S.captures.length) { S.detailIdx = n; showDetail(); } };

// ------------------------------------------------------------------ drawers
let lastFocus = null;
function openDrawer(sel) {
  lastFocus = document.activeElement;
  document.querySelectorAll('.drawer.open').forEach((d) => d.id !== sel.slice(1) && closeDrawer(d));
  const d = $(sel); d.inert = false; d.classList.add('open'); d.setAttribute('aria-hidden', 'false'); $('#scrim').hidden = false;
  (d.querySelector('textarea') || d.querySelector('[data-close]')).focus();
}
function closeDrawer(d) { d.classList.remove('open'); d.setAttribute('aria-hidden', 'true'); d.inert = true; }
// The screenshot drawer, when what it shows is going away (another session, live, a deleted session); other drawers stay.
function closeDetail() {
  const d = $('#detail');
  if (!d?.classList.contains('open')) return;
  const focused = d.contains(document.activeElement);
  closeDrawer(d); S.detailIdx = -1;
  if (!document.querySelector('.drawer.open')) $('#scrim').hidden = true;
  if (focused) $('#main').focus?.({ preventScroll: true });
}
function closeAll() {
  document.querySelectorAll('.drawer.open').forEach(closeDrawer);
  $('#scrim').hidden = true;
  (lastFocus && lastFocus !== document.body && lastFocus.isConnected ? lastFocus : $('#main')).focus?.({ preventScroll: true });
}

// ------------------------------------------------------------------ ask (local LLM)
function friendlyStep(s) {
  const m = s.match(/^(\w+)\((.*)\)$/);
  if (!m) return s;
  let a = {}; try { a = JSON.parse(m[2]); } catch {}
  const win = a.minutes_ago ? ` (last ${a.minutes_ago >= 120 ? Math.round(a.minutes_ago / 60) + ' h' : a.minutes_ago + ' min'})` : '';
  if (m[1] === 'my_actions') return `Reading what you did${a.kind && a.kind !== 'all' ? ` (${a.kind})` : ''}${win}`;
  if (m[1] === 'activity_summary') return `Getting an activity overview${win}${a.app_name ? ' for ' + appName(a.app_name) : ''}`;
  if (m[1] === 'my_engagements') return a.person ? `Looking up your engagements with ${a.person}${win}` : `Looking up who you engaged with${win}`;
  if (m[1] === 'search_screen_text') return a.query ? `Searching the screen for “${a.query}”${win}` : `Looking at what was on screen${win}`;
  if (m[1] === 'search_screen_history') {
    const what = a.query ? `searching for “${a.query}”` : 'looking at recent activity';
    const kind = a.content_type && a.content_type !== 'all' ? ` in ${a.content_type}` : '';
    return `${what.charAt(0).toUpperCase() + what.slice(1)}${kind}${a.app_name ? ' in ' + appName(a.app_name) : ''}${win}`;
  }
  return s;
}

// Tiny, safe markdown: paragraphs, - lists, > quotes, **bold**, `code`.
// Small markdown renderer for model answers: paragraphs, **bold**, `code`, headings, quotes,
// bullet / numbered lists, --- rules and pipe tables. Builds DOM nodes (never innerHTML), so
// model output can't inject markup. Local models are sloppy with tables (blank lines between
// rows, "\|" inside cells, missing outer pipes), so the table reader is forgiving.
function md(text) {
  const frag = document.createDocumentFragment();
  const inline = (s) => {
    const out = document.createDocumentFragment();
    for (const part of s.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)) {
      if (/^\*\*[^*]+\*\*$/.test(part)) out.append(h('b', {}, part.slice(2, -2)));
      else if (/^`[^`]+`$/.test(part)) out.append(h('code', {}, part.slice(1, -1)));
      else if (part) out.append(part.replace(/\*([^*]+)\*/g, '$1'));
    }
    return out;
  };
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l) || (/^\s*\|/.test(l) && (l.match(/(?<!\\)\|/g) || []).length >= 2);
  const cells = (l) => l.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  const isSep = (cs) => cs.length && cs.every((c) => /^:?-{2,}:?$/.test(c));
  const lines = text.replace(/\r/g, '').split('\n');
  let list = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    if (isRow(line)) {                                   // ---- table
      const rows = [];
      let j = i;
      for (; j < lines.length; j++) {
        const l = lines[j];
        if (isRow(l)) { rows.push(cells(l)); continue; }
        if (!l.trim()) {                                 // blank line: keep going only if the table continues
          let k = j + 1; while (k < lines.length && !lines[k].trim()) k++;
          if (k < lines.length && isRow(lines[k])) { j = k - 1; continue; }
        }
        break;
      }
      i = j - 1; list = null;
      const sepAt = rows.findIndex(isSep);
      const align = sepAt >= 0 ? rows[sepAt].map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : '')) : [];
      const head = sepAt === 1 ? rows[0] : null;
      const body = rows.filter((r, n) => n !== sepAt && !(head && n === 0));
      const width = Math.max(...rows.map((r) => r.length));
      const cell = (tag, c, n) => h(tag, align[n] ? { style: `text-align:${align[n]}` } : {}, inline(c ?? ''));
      const pad = (r) => Array.from({ length: width }, (_, n) => r[n]);
      frag.append(h('div', { class: 'table-wrap' }, h('table', {},
        head ? h('thead', {}, h('tr', {}, pad(head).map((c, n) => cell('th', c, n)))) : '',
        h('tbody', {}, body.map((r) => h('tr', {}, pad(r).map((c, n) => cell('td', c, n))))))));
      continue;
    }
    const li = line.match(/^\s*([-*•]|\d+[.)])\s+(.*)$/);
    if (li) {
      const tag = /\d/.test(li[1]) ? 'ol' : 'ul';
      if (!list || list.tagName.toLowerCase() !== tag) frag.append(list = h(tag));
      list.append(h('li', {}, inline(li[2])));
      continue;
    }
    if (!line.trim()) { if (list && i + 1 < lines.length && /^\s*([-*•]|\d+[.)])\s+/.test(lines[i + 1])) continue; list = null; continue; }
    list = null;
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) frag.append(h('hr'));
    else if (/^\s*>/.test(line)) frag.append(h('blockquote', {}, inline(line.replace(/^\s*>\s?/, ''))));
    else if (/^#{1,6}\s/.test(line)) frag.append(h('p', { class: 'md-h' }, inline(line.replace(/^#+\s/, ''))));
    else frag.append(h('p', {}, inline(line)));
  }
  return frag;
}

async function ask(question) {
  question = question.trim();
  if (!question || asking) return;
  asking = true; $('#askSend').disabled = true; $('#suggest').hidden = true;
  const thread = $('#thread');
  const steps = h('ul', { class: 'steps' });
  const body = h('div', {}, h('span', { class: 'typing' }, h('i'), h('i'), h('i')));
  const meta = h('div', { class: 'meta' });
  const a = h('div', { class: 'msg-a', 'aria-busy': 'true' }, steps, body, meta);
  thread.append(h('div', { class: 'msg-q' }, question), a);
  a.scrollIntoView({ block: 'end' });
  const t0 = Date.now();
  const slow = setTimeout(() => { if (!steps.children.length) steps.append(h('li', {}, 'Loading the model into GPU memory (first question can take a minute or two)…')); }, 6000);
  try {
    const r = await post('/api/ask', { question, ...(S.openSession ? { session: S.openSession } : {}) });
    if (!r.ok || !r.body) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = '', gotAnswer = false;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.step) steps.append(h('li', {}, friendlyStep(m.step)));
        if (m.result && steps.lastChild) steps.lastChild.append(h('span', { style: 'color:var(--text-3)' }, ` →${m.result.replace(/\(of (\d+)\)/, 'of $1')}`));
        if (m.answer) { body.replaceChildren(md(m.answer)); gotAnswer = true; }
        if (m.error) { body.replaceChildren(h('span', { class: 'err' }, m.error)); if (m.code === 'ai_off') refreshStatus(); }
        if (m.meta) meta.textContent = m.meta;
        a.scrollIntoView({ block: 'end' });
      }
    }
    if (!gotAnswer && body.querySelector('.typing')) body.replaceChildren(h('span', { class: 'err' }, 'No answer came back.'));
    if (!meta.textContent) meta.textContent = `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  } catch (e) {
    body.replaceChildren(h('span', { class: 'err' }, `Couldn’t get an answer: ${e.message}`));
  }
  clearTimeout(slow);
  a.setAttribute('aria-busy', 'false');
  announce(body.querySelector('.err') ? body.textContent : `Answer: ${truncate(body.textContent.replace(/\s+/g, ' ').trim(), 600)}`);
  asking = false; renderModelBar();
}

// ------------------------------------------------------------------ modes & filters
// load false: a new recording is starting; the Timeline empties now and loads once the server says it records.
function goLive({ load = true } = {}) {
  closeDetail(); S.openSession = null; S.sessionMeta = null; renderSessionBanner(); flushViews({ reload: load });
  S.mode = 'live'; S.query = ''; $('#search').value = S.filter = ''; $('#dayPick').value = ''; $('#liveBtn').setAttribute('aria-pressed', 'true'); setBanner(null);
  if (load) loadInitial(); else resetTimeline({ loading: true });
}
function goDay(d) { if (!d) return goLive(); S.openSession = null; S.sessionMeta = null; renderSessionBanner(); flushViews(); S.mode = 'day'; S.day = d; S.query = ''; $('#liveBtn').setAttribute('aria-pressed', 'false'); setBanner(); loadInitial(); }
function goSearch(q) { S.openSession = null; S.sessionMeta = null; renderSessionBanner(); flushViews(); S.mode = 'search'; S.query = q; S.filter = q; $('#liveBtn').setAttribute('aria-pressed', 'false'); setBanner(); loadInitial(); }
function clearFilters() {
  S.filter = ''; $('#search').value = ''; S.app = null; S.kinds = new Set(ALL_KINDS);
  document.querySelectorAll('#kinds input').forEach((c) => (c.checked = true));
  render();
}

let filterT;
$('#search').addEventListener('input', (e) => { clearTimeout(filterT); filterT = setTimeout(() => { S.filter = e.target.value; render(); }, 120); });
$('#searchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#search').value.trim();
  q ? goSearch(q) : goLive();
});
$('#kinds').addEventListener('change', (e) => { e.target.checked ? S.kinds.add(e.target.value) : S.kinds.delete(e.target.value); render(); });
$('#clearApp').addEventListener('click', () => { S.app = null; render(); });
$('#liveBtn').addEventListener('click', goLive);
$('#dayPick').max = new Date().toLocaleDateString('en-CA');
$('#dayPick').addEventListener('change', (e) => goDay(e.target.value));
$('#moreBtn').addEventListener('click', loadEarlier);
$('#newPill').addEventListener('click', () => { window.scrollTo({ top: 0, behavior: motionOK() ? 'smooth' : 'auto' }); render(); $('#main').focus({ preventScroll: true }); });
window.addEventListener('scroll', () => { if (S.late && window.scrollY < 80) render(); }, { passive: true });
$('#viewSeg').addEventListener('click', (e) => {
  const b = e.target.closest('[data-view]'); if (!b) return;
  setView(b.dataset.view);
  closeSideDrawer();                     // on a phone, choosing a view also closes the navigation drawer
});

// ------------------------------------------------------------------ sidebar: collapse (desktop) and drawer (phone)
// Wider than 860px the sidebar is a column you can shrink to a 60px icon rail (#sideToggle, kept in
// sp.sideCollapsed). At 860px and below it is a slide-over drawer opened from the app bar (#sideDrawerBtn):
// a scrim behind it, focus moves in, and Escape, the scrim or choosing a view closes it and returns focus.
const SIDE_KEY = 'sp.sideCollapsed', narrowMQ = matchMedia('(max-width: 860px)');
const sideOpen = () => $('#layout').classList.contains('side-open');
function setCollapsed(on, save = false) {
  $('#layout').classList.toggle('side-collapsed', on);
  const b = $('#sideToggle'), label = on ? 'Expand sidebar' : 'Collapse sidebar';
  b.setAttribute('aria-expanded', String(!on)); b.setAttribute('aria-label', label); b.title = label;
  if (save) { try { if (on) localStorage.setItem(SIDE_KEY, '1'); else localStorage.removeItem(SIDE_KEY); } catch {} }
}
function openSideDrawer() {
  $('#layout').classList.add('side-open'); $('#sideScrim').hidden = false;
  $('#sideDrawerBtn').setAttribute('aria-expanded', 'true');
  ($('#viewSeg [aria-pressed="true"]') ?? $('#viewSeg [data-view]')).focus();
}
function closeSideDrawer({ focus = true } = {}) {
  if (!sideOpen()) return;
  $('#layout').classList.remove('side-open'); $('#sideScrim').hidden = true;
  $('#sideDrawerBtn').setAttribute('aria-expanded', 'false');
  if (focus) $('#sideDrawerBtn').focus();
}
setCollapsed((() => { try { return localStorage.getItem(SIDE_KEY) === '1'; } catch { return false; } })());
$('#sideToggle').addEventListener('click', () => { $('#layout').classList.add('side-anim'); setCollapsed(!$('#layout').classList.contains('side-collapsed'), true); });
$('#sideDrawerBtn').addEventListener('click', () => (sideOpen() ? closeSideDrawer() : openSideDrawer()));
$('#sideScrim').addEventListener('click', () => closeSideDrawer());
narrowMQ.addEventListener('change', () => closeSideDrawer({ focus: false }));
// while the drawer is open, Tab stays inside it
$('#sidebar').addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || !sideOpen()) return;
  const f = [...$('#sidebar').querySelectorAll('button, a[href], input, select, [tabindex]:not([tabindex="-1"])')].filter((x) => !x.disabled && x.getClientRects().length);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});
$('#jsonBtn').addEventListener('click', () => {
  S.jsonView = !S.jsonView; $('#jsonBtn').setAttribute('aria-pressed', String(S.jsonView));
  $('#actionJson').hidden = !S.jsonView; $('#actionList').hidden = S.jsonView; renderActions();
});
$('#copyJsonBtn').addEventListener('click', async () => { try { await navigator.clipboard.writeText(actionJson()); toast('JSON copied'); } catch { toast('Copy failed'); } });
$('#dlJsonBtn').addEventListener('click', () => {
  const a = h('a', { href: URL.createObjectURL(new Blob([actionJson()], { type: 'application/json' })),
    download: `activity-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json` });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$('#typingOpt').checked = localStorage.getItem('sp.typing') === '1';
$('#shotsOpt').checked = localStorage.getItem('sp.shots') === '1';
$('#stopBtn').addEventListener('click', () => setRecording('stop'));
$('#startBtn').addEventListener('click', (e) => { e.stopPropagation(); $('#startMenu').hidden ? openMenu() : closeMenu(); });
$('#startMenu').addEventListener('click', (e) => {
  const b = e.target.closest('[data-mode]'); if (!b) return;
  if (b.dataset.mode === 'pick') { closeMenu(); localStorage.setItem('sp.recMode', 'pick'); openPicker(); } else setRecording('start', b.dataset.mode);
});
$('#startMenu').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const items = [...$('#startMenu').querySelectorAll('[data-mode]:not([hidden])')];
  const i = items.indexOf(document.activeElement);
  items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus(); e.preventDefault();
});
document.addEventListener('click', (e) => { if (!e.target.closest('.rec-ctl')) closeMenu(); });
$('#askBtn').addEventListener('click', () => openDrawer('#ask'));
$('#suggest').addEventListener('click', (e) => { if (e.target.tagName === 'BUTTON') ask(e.target.textContent); });
$('#askForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (asking) return;
  const v = $('#askInput').value.trim();
  if (!v) return;
  $('#askInput').value = ''; ask(v);
});
$('#askInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#askForm').requestSubmit(); } });
$('#dPrev').addEventListener('click', () => stepDetail(-1));
$('#dNext').addEventListener('click', () => stepDetail(1));
$('#dCopy').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('#dText').textContent); toast('Copied'); } catch { toast('Copy failed'); } });
$('#scrim').addEventListener('click', closeAll);
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeAll));
document.addEventListener('keydown', (e) => {
  if (trDialogOpen()) { if (e.key === 'Escape') { e.preventDefault(); trClose(); } return; }        // (focus outside it: Escape still closes it)
  if (!$('#pickerScrim').hidden || !$('#settingsScrim').hidden || !$('#helpScrim').hidden) return;   // dialogs handle their own keys
  const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName);
  if (e.key === 'Escape' && sideOpen()) { e.preventDefault(); closeSideDrawer(); return; }
  if (e.key === 'Escape') { if (!$('#startMenu').hidden) { closeMenu(); $('#startBtn').focus(); } else if (document.querySelector('.drawer.open')) closeAll(); else if (typing) document.activeElement.blur(); return; }
  if ($('#detail').classList.contains('open') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { stepDetail(e.key === 'ArrowLeft' ? -1 : 1); e.preventDefault(); return; }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); $('#search').focus(); }
  if ((e.key === 'a' || e.key === 'A') && can('ask')) { e.preventDefault(); openDrawer('#ask'); }
});

// ------------------------------------------------------------------ settings
const ST = { cur: null, lastFocus: null };
// Settings: four tabs (AI model, Storage, Sites & apps, Capabilities). Which one opens:
//   openSettings('ai')       from an AI prompt ("Connect an AI model", Ask AI's model bar)
//   openSettings('storage')  from Sessions › Change folder
//   openSettings()           Storage where sessions are a folder you choose, else AI model
const SET_TABS = ['ai', 'storage', 'plat', 'caps', 'look'];
const tabBtn = (t) => document.querySelector(`#setTabs [data-tab="${t}"]`);
function setTab(t, { focusTab = false } = {}) {
  if (!SET_TABS.includes(t)) t = 'ai';
  ST.tab = t;
  for (const x of SET_TABS) {
    const b = tabBtn(x), on = x === t;
    b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1;
    $('#' + b.getAttribute('aria-controls')).hidden = !on;
  }
  setFoot();
  if (focusTab) tabBtn(t).focus();
}
// the folder buttons (Use default / Save) belong to the Storage tab where there is a folder to choose
function setFoot() {
  const folder = ST.cur ? ST.cur.storage === 'folder' : can('choose_folder');
  const show = folder && ST.tab === 'storage';
  $('#setSave').hidden = $('#setReset').hidden = !show;
  $('#setCancel').textContent = show ? 'Cancel' : 'Close';
}
$('#setTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) setTab(b.dataset.tab); });
$('#setTabs').addEventListener('keydown', (e) => {
  const i = SET_TABS.indexOf(ST.tab), n = SET_TABS.length;
  const to = { ArrowDown: i + 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowLeft: i - 1, Home: 0, End: n - 1 }[e.key];
  if (to == null) return;
  e.preventDefault(); setTab(SET_TABS[(to + n) % n], { focusTab: true });
});
async function openSettings(tab) {
  ST.lastFocus = document.activeElement;
  $('#settingsScrim').hidden = false;
  $('#setWarn').hidden = true;
  setTab(tab ?? (can('choose_folder') ? 'storage' : 'ai'));
  loadAiSettings();
  try {
    ST.cur = await api('/api/settings');
    const browser = ST.cur.storage !== 'folder';            // kept by the app itself: nothing to choose
    $('#setBrowser').hidden = !browser; $('#setFolder').hidden = browser;
    setFoot();
    if (browser) {
      const { usage, quota, s3 } = ST.cur, known = usage != null;
      const s3Note = s3 ? ` Durable backup: ${s3.label || 'Oracle Object Storage'} (${s3.bucket}, ${s3.region}).` : '';
      $('#setUsage').textContent = (known ? `Using ${fmtBytes(usage)} for ${ST.cur.sessions} session${ST.cur.sessions === 1 ? '' : 's'} and recent activity${quota ? ` · ${fmtBytes(Math.max(quota - usage, 0))} free` : ''}.` : '') + s3Note;
      const pct = known && quota ? Math.min(100, Math.max(1, Math.round((usage / quota) * 100))) : null;
      $('#setUsageBar').hidden = pct == null;
      if (pct != null) { $('#setUsageBar').setAttribute('aria-valuenow', String(pct)); $('#setUsageBar').setAttribute('aria-valuetext', `${pct}% used`); $('#setUsageFill').style.width = `${pct}%`; }
    } else {
      $('#setDir').value = ST.cur.sessionsDir;
      $('#setDefault').textContent = ST.cur.isDefault ? 'Using the default folder.' : `Default: ${ST.cur.defaultSessionsDir}`;
      $('#setBrowse').hidden = !ST.cur.canPick;
      setRecWarn();
    }
  } catch (e) { $('#setWarn').hidden = false; $('#setWarn').textContent = `Couldn’t load settings: ${e.message}`; }
  // first field of the open tab (the folder, the AI address), else the tab itself
  [$('#setDir'), $('#aiUrl'), tabBtn(ST.tab)].find((x) => x.getClientRects().length)?.focus();
}
function setRecWarn() {
  const rec = ST.cur?.recording;
  $('#setSave').disabled = !!rec; $('#setReset').disabled = !!rec;
  if (rec) { $('#setWarn').hidden = false; $('#setWarn').textContent = 'Stop recording before changing where sessions are saved.'; }
}
function closeSettings() { $('#settingsScrim').hidden = true; ST.lastFocus?.focus?.(); }
async function saveSettings(dir) {
  $('#setSave').disabled = true;
  try {
    const r = await post('/api/settings', { sessionsDir: dir, move: $('#setMove').checked });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    closeSettings();
    toast(`Sessions will be saved in ${j.sessionsDir}${j.moved ? ` · moved ${j.moved} session${j.moved === 1 ? '' : 's'}` : ''}`, 4500);
    if (S.view === 'sessions') loadSessions();
  } catch (e) { $('#setWarn').hidden = false; $('#setWarn').textContent = e.message; }
  $('#setSave').disabled = false; setRecWarn();
}
$('#settingsBtn').addEventListener('click', () => openSettings());
$('#settingsClose').addEventListener('click', closeSettings);
$('#setCancel').addEventListener('click', closeSettings);
$('#settingsScrim').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeSettings(); });
document.addEventListener('keydown', (e) => {
  if ($('#settingsScrim').hidden) return;
  if (e.key === 'Escape') { e.preventDefault(); closeSettings(); }
  else if (e.key === 'Enter' && e.target.id === 'setDir') $('#setSave').click();
  else if (e.key === 'Enter' && e.target.id === 'aiUrl') { e.preventDefault(); fetchModels(); }
});
$('#setSave').addEventListener('click', () => {
  const v = $('#setDir').value.trim();
  if (v === ST.cur?.sessionsDir) { closeSettings(); return; }
  saveSettings(v);
});
$('#setReset').addEventListener('click', () => saveSettings(null));
$('#setBrowse').addEventListener('click', async () => {
  const b = $('#setBrowse'); b.disabled = true; b.lastChild.textContent = 'Choose in the window…';
  try {
    const r = await post('/api/pick-folder', { start: $('#setDir').value });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    if (j.path) $('#setDir').value = j.path;
  } catch (e) { toast(`Couldn’t open the folder picker: ${e.message}`); }
  b.disabled = false; b.lastChild.textContent = 'Browse…';
});

// ------------------------------------------------------------------ storage help ("?")
let helpReturn = null;
async function openStorageHelp() {
  helpReturn = document.activeElement;
  $('#helpScrim').hidden = false; $('#helpOk').focus();
  $('#helpYours').textContent = '';
  try {   // real numbers from this PC's sessions, once there are any
    const j = await api('/api/sessions');
    const done = j.sessions.filter((x) => x.ended_at && Date.parse(x.ended_at) > Date.parse(x.started_at));
    const hours = (l) => l.reduce((n, x) => n + (Date.parse(x.ended_at) - Date.parse(x.started_at)) / 36e5, 0);
    const withShots = done.filter((x) => x.screenshot_count && x.captures_bytes);
    const parts = [];
    if (done.length) parts.push(`You have ${j.sessions.length} saved session${j.sessions.length === 1 ? '' : 's'}.`);
    if (withShots.length && hours(withShots) > 0.05)
      parts.push(`Yours with screenshots have averaged ${fmtBytes(withShots.reduce((n, x) => n + x.captures_bytes, 0) / hours(withShots))} per hour.`);
    $('#helpYours').textContent = parts.join(' ');
  } catch { /* estimates only */ }
}
function closeStorageHelp() { $('#helpScrim').hidden = true; helpReturn?.focus?.(); }
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-help="storage"]');
  if (!t) return;
  e.preventDefault(); e.stopPropagation();          // don't tick the checkbox the ? sits in
  openStorageHelp();
}, true);
$('#helpClose').addEventListener('click', closeStorageHelp);
$('#helpOk').addEventListener('click', closeStorageHelp);
$('#helpScrim').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeStorageHelp(); });
document.addEventListener('keydown', (e) => { if (!$('#helpScrim').hidden && e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeStorageHelp(); } }, true);

// ------------------------------------------------------------------ flavours
// The UI never branches on the flavour (today only the web container; others may be added again,
// see features.mjs): status.features (built by features.mjs) says what this copy can do (caps),
// why not (why), and the few words that depend on it (text). Elements that need a capability carry
// data-needs="<cap>"; build/build.mjs refuses a comparison of the flavour by name.
let flavourDone = null;
function applyFlavour(f) {
  if (!f || flavourDone === JSON.stringify(f)) return;
  flavourDone = JSON.stringify(f);
  const root = document.documentElement;
  root.dataset.flavour = f.flavour || 'dev';
  for (const el of document.querySelectorAll('[data-needs]')) el.classList.toggle('cap-off', f.caps?.[el.dataset.needs] !== true);
  if (f.caps?.ask !== true && $('#ask').classList.contains('open')) closeDrawer($('#ask'));
  for (const [key, val] of Object.entries(f.text ?? {})) {
    if (key.startsWith('msg:')) continue;
    const [sel, attr] = key.split('@');
    const el = $(sel);
    if (!el) { console.warn('features.mjs TEXT: no element for', sel); continue; }
    attr ? el.setAttribute(attr, val) : (el.textContent = val);
  }
  renderCapabilities();
  if (SS.folder) renderSessions();          // the list may have drawn before this version's capabilities were known
}
const can = (cap) => S.status?.features?.caps?.[cap] === true;
// A message app.js builds itself, with this flavour's wording if features.mjs has one.
const T = (id, fallback, vars = {}) => (S.status?.features?.text?.[`msg:${id}`] ?? fallback).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
// Settings > "What this version can do": the same list, in the same order, in every flavour.
function renderCapabilities() {
  const f = S.status?.features, box = $('#setCaps');
  if (!f?.list || !box) return;
  box.replaceChildren(...f.list.map(({ key, label }) => {
    const v = f.caps[key];
    return h('li', { class: v === true ? 'yes' : v ? 'part' : 'no' },
      h('span', { class: 'cap-mark', role: 'img', 'aria-label': v === true ? 'Yes' : v ? 'Partly' : 'No' }, icon(v === true ? 'check' : v ? 'alert' : 'x')),
      h('span', {}, label, f.why?.[key] ? h('small', {}, f.why[key]) : ''));
  }));
}

// ------------------------------------------------------------------ Engagement + AI summary
// Both read /api/engagement for one session: the one open (first, if several), else the one
// recording, else the newest. Everything in them is found by the AI, so it's marked as such.
const EG = { data: null, id: null, req: 0, pick: null, sig: null, type: '', cards: new Map() };   // type: the All / People / AI assistants filter ('' | person | ai_agent)
const KIND_LABEL = { message_sent: 'Message', post: 'Post', comment: 'Comment', reply: 'Reply', reaction: 'Reaction', follow: 'Followed',
  connect: 'Connection request', profile_view: 'Viewed profile', message_received: 'Received message', reply_received: 'Replied to you',
  comment_received: 'Commented on your post', mention: 'Mentioned you', reaction_received: 'Reacted to your post' };
// with an AI assistant the user asks and it answers
const AGENT_LABEL = { message_sent: 'Asked', message_received: 'Answered' };
const IN_KINDS_UI = new Set(['message_received', 'reply_received', 'comment_received', 'mention', 'reaction_received']);
const dirOf = (e) => (e?.direction === 'in' || e?.direction === 'out' ? e.direction : IN_KINDS_UI.has(e?.kind) ? 'in' : 'out');
// a kind this viewer doesn't know yet still reads as words, never "undefined"
const kindLabel = (k) => KIND_LABEL[k] ?? (String(k ?? '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) || 'Activity');
const isAgent = (p) => p?.type === 'ai_agent';
async function engSessionId() {
  if (S.openSession) return S.openSession;
  if (S.status?.session?.id) return S.status.session.id;
  try { return (await api('/api/sessions')).sessions?.[0]?.id ?? null; } catch { return null; }
}
async function loadEngagement() {
  const req = ++EG.req;
  let changed = true;
  try {
    const id = await engSessionId();
    const qs = [id ? `session=${encodeURIComponent(id)}` : '', EG.type ? `type=${EG.type}` : ''].filter(Boolean).join('&');
    const d = await api(`/api/engagement${qs ? `?${qs}` : ''}`);
    if (req !== EG.req) return;
    d.type = EG.type;
    const sig = JSON.stringify(d);
    changed = EG.id !== id || EG.sig !== sig;
    EG.id = id; EG.data = d; EG.sig = sig;
  } catch (e) { if (req === EG.req) { EG.data = { error: e.message }; EG.sig = null; } }
  if (!changed && $('#engBody').getAttribute('aria-busy') !== 'true' && $('#sumBody').getAttribute('aria-busy') !== 'true') return;
  if (document.activeElement?.closest('#engBody select') && EG.id && !EG.data?.error) return;
  renderEngagement(); renderSummary();
}
const initials = (n) => (n.match(/\p{L}[\p{L}'’-]*/gu) ?? ['?']).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
function avatarEl(name, a, opts = {}) {
  return h(opts.sm ? 'span' : 'button', { class: 'avatar' + (opts.sm ? ' sm' : '') + (opts.on ? ' on' : '') + (opts.agent && !a ? ' agent' : ''), type: opts.sm ? undefined : 'button',
    style: a || opts.agent ? '' : `background:${appColor(name)}`, title: opts.title ?? (a ? 'Profile picture found by the AI: click to change' : name), onclick: opts.onclick,
    'aria-label': opts.label ?? `${name}: profile picture` },
    a ? h('img', { src: `data:image/jpeg;base64,${a.jpeg_base64}`, alt: '' }) : opts.agent ? icon('sparkle') : initials(name));
}
const platName = (d, key) => d.platforms?.find((p) => p.key === key)?.name ?? key.replace(/^(app|title):/, '');
function engNotice(title, text, btn) {
  return h('div', { class: 'empty-state' }, h('div', { class: 'empty-ic' }, icon('sparkle')), h('h3', {}, title), h('p', {}, text), btn ?? '');
}
const retryEngBtn = () => h('button', { class: 'btn', type: 'button', onclick: () => { EG.data = null; renderEngagement(); renderSummary(); loadEngagement(); } }, 'Try again');
const settingsBtn = () => h('button', { class: 'btn', type: 'button', onclick: () => openSettings('ai') }, 'Open Settings');
const buildBtn = (what = 'all', label = 'Build summary and engagements') => h('button', { class: 'btn btn-primary', type: 'button', onclick: () => buildEngagement(what) }, icon('sparkle'), label);
async function buildEngagement(what = 'all') {
  if (!EG.id) return;
  let r;
  try { r = await post(`/api/sessions/${encodeURIComponent(EG.id)}/build`, { what }); } catch { toast('Couldn’t start the build: the server can’t be reached', 5000); return; }
  if (!r.ok) { toast((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`, 5000); return; }
  toast(what === 'summary' ? 'Writing the summary…' : 'Building the summary and engagements…');
  loadEngagement();
}
async function engEdit(body) {
  try {
    const r = await post(`/api/sessions/${encodeURIComponent(EG.id)}/engagement`, body);
    if (!r.ok) toast((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`, 5000);
  } catch { toast('Couldn’t save the change: the server can’t be reached', 5000); }
  await loadEngagement();
}
// "Show in Actions": Actions for the session the engagement came from (kept as it is when that session is already
// open, alone or with others), then renderActions → showJump() flashes the action once those actions are in.
function jumpTo(time) {
  const id = EG.id;
  if (id && S.openSession !== id) {
    const recordingIt = !!S.status?.recording && id === S.status?.session?.id;
    if (!recordingIt) openSession(id);
    else if (S.mode !== 'live' || S.openSession) goLive();       // day or search mode: back to the recording
  }
  S.actions = null; actionsReq++;    // what was loaded before may not reach that far: wait for the fresh load
  S.jumpTo = Date.parse(time);
  setView('actions');
}
function engRow(d, e, showPlatform = true, { inGroupCard = false } = {}) {
  // a message that came in in a group chat: on the group's card, who wrote it; on the writer's card, which group (a chip)
  const sender = inGroupCard && isGroupChat(e) && e.person ? d.people?.find((p) => p.id === e.person)?.name : null;
  const where = !inGroupCard && isGroupChat(e) && e.person ? h('span', { class: 'thread-chip', title: 'A group chat' }, icon('users'), `in ${e.group || e.thread || 'a group chat'}`) : '';
  const dir = dirOf(e), agent = isAgent(d.people?.find((p) => p.id === e.person));
  const label = (agent && AGENT_LABEL[e.kind]) || kindLabel(e.kind);
  return h('li', { class: `eng-${dir}` },
    h('button', { class: 't', type: 'button', title: 'Show in Actions', onclick: () => jumpTo(e.time) }, fmtTime(Date.parse(e.time))),
    h('span', { class: 'k' }, h('span', { class: `eng-dir ${dir}`, title: dir === 'in' ? 'Came in for you' : 'You did this' }, icon(dir === 'in' ? 'incoming' : 'outgoing')), label),
    h('span', { class: 'x' }, where, sender ? `${sender}: ` : '', e.text ? (dir === 'in' ? h('span', { class: 'eng-q' }, `“${e.text}”`) : `“${e.text}”`) : '', e.source !== 'analyst' ? h('span', { class: 'ai-tag', title: `Found by the AI${e.confidence != null ? ` (${Math.round(e.confidence * 100)}% sure)` : ''}` }, 'AI') : '',
      e.chat_type === 'direct' ? h('span', { class: 'chat-tag', title: 'A private conversation with one person' }, '1-on-1') : ''),
    h('span', { class: 'p' }, showPlatform ? platName(d, e.platform) : ''));
}
function roNotice(d) {
  if (d?.access !== 'shared') return '';
  const via = d.shared_groups?.length ? ` via ${d.shared_groups.join(', ')}` : '';
  return h('p', { class: 'ro-notice' }, icon('lock'), `Shared read-only${d.owner_name ? ` by ${d.owner_name}` : ''}${via} — only the owner can edit or rebuild.`);
}
const inOut = (evs) => { const n = evs.filter((e) => dirOf(e) === 'in').length; return n ? ` · ${n} in · ${evs.length - n} out` : ''; };
function personCard(d, p, ro = false) {
  const evs = d.engagements.filter((e) => e.person === p.id);
  const main = p.identities.find((i) => i.avatar)?.avatar ?? null;
  const open = !ro && EG.pick === p.id;
  const others = d.people.filter((x) => x.id !== p.id && isAgent(x) === isAgent(p));
  const cands = p.identities.flatMap((i, ii) => (i.avatar_candidates ?? []).map((c, ci) => ({ c, ii, ci, on: i.avatar?.jpeg_base64 === c.jpeg_base64 })));
  return h('article', { class: 'person' },
    h('div', { class: 'person-head' },
      avatarEl(p.name, main, { ...(ro ? {} : { onclick: () => { EG.pick = open ? null : p.id; renderEngagement(); } }), agent: isAgent(p) }),
      h('div', { style: 'min-width:0' },
        isAgent(p) ? h('div', { class: 'group-title' }, h('span', { class: 'person-name' }, p.name), h('span', { class: 'badge-agent', title: 'An AI assistant you used, not a person' }, icon('sparkle'), 'Agent'))
          : h('div', { class: 'person-name' }, p.name),
        // in / out only once something came in from them (a person you only messaged reads as before)
        h('div', { class: 'person-sub' }, `${evs.length} engagement${evs.length === 1 ? '' : 's'}${inOut(evs)} · ${[...new Set(p.identities.map((i) => platName(d, i.platform)))].join(', ')}`,
          p.merged_by === 'name' ? ' · joined by matching name' : p.merged_by === 'analyst' ? ' · joined by you' : '')),
      h('div', { class: 'person-tools' },
        !ro && others.length ? h('select', { 'aria-label': `Join ${p.name} with another person`, onchange: (e) => e.target.value && engEdit({ op: 'merge', keep: p.id, other: e.target.value }) },
          h('option', { value: '' }, 'Same person as…'), ...others.map((o) => h('option', { value: o.id }, o.name))) : '')),
    h('div', { class: 'chips' }, ...p.identities.map((i, ii) => h('span', { class: 'chip' },
      avatarEl(i.display_name, i.avatar, { sm: true }),
      i.profile_url ? h('a', { href: i.profile_url, target: '_blank', rel: 'noopener noreferrer' }, platName(d, i.platform)) : platName(d, i.platform),
      i.handle ? ` ${i.handle}` : '', i.display_name !== p.name ? ` (${i.display_name})` : '',
      !ro && p.identities.length > 1 ? h('button', { class: 'chip-x', type: 'button', title: 'Not the same person: split this out', 'aria-label': `Split ${i.display_name} on ${platName(d, i.platform)} out`,
        onclick: () => engEdit({ op: 'split', person: p.id, identity: ii }) }, '×') : ''))),
    open ? h('div', { class: 'avatar-pick' },
      cands.length ? 'Pick the right picture:' : 'No profile pictures found yet. They are cut from screenshots of the conversation or profile.',
      ...cands.map(({ c, ii, on }) => avatarEl(p.name, c, { on, title: on ? 'In use' : 'Use this picture', label: 'Use this picture',
        onclick: () => engEdit({ op: 'avatar', person: p.id, identity: ii, candidate: (p.identities[ii].avatar_candidates ?? []).indexOf(c) }) })),
      main ? h('button', { class: 'btn btn-sm', type: 'button', onclick: () => engEdit({ op: 'avatar', person: p.id, identity: p.identities.findIndex((i) => i.avatar), candidate: null }) }, 'Remove picture') : '') : '',
    evs.length ? h('ol', { class: 'eng-list' }, ...evs.map((e) => engRow(d, e))) : '');
}
// Group chats and channels (chat_type 'group'): one card per platform + group name, never a person. No profile picture,
// no "Same person as…": a group isn't someone to join with anyone.
const isGroupChat = (e) => e.chat_type === 'group';
const groupKey = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
function groupChats(d) {
  const by = new Map();
  for (const e of d.engagements ?? []) {
    if (!isGroupChat(e)) continue;
    const name = e.group || e.thread || 'Group chat', k = `${e.platform}|${groupKey(name)}`;
    if (!by.has(k)) by.set(k, { key: k, name, platform: e.platform, list: [], members: new Map() });
    const g = by.get(k);
    g.list.push(e);
    for (const m of e.participants ?? []) if (!g.members.has(groupKey(m))) g.members.set(groupKey(m), m);
  }
  return [...by.values()].map((g) => ({ ...g, participants: [...g.members.values()].slice(0, 20) }))
    .sort((a, b) => (a.list.at(-1).time < b.list.at(-1).time ? 1 : -1));
}
function groupCard(d, g) {
  const n = g.list.length, plat = platName(d, g.platform);
  return h('article', { class: 'person is-group', 'aria-label': `Group chat ${g.name} on ${plat}` },
    h('div', { class: 'person-head' },
      h('span', { class: 'group-avatar', 'aria-hidden': 'true' }, icon('users')),
      h('div', { style: 'min-width:0' },
        h('div', { class: 'group-title' }, h('span', { class: 'person-name' }, g.name), h('span', { class: 'badge-group' }, 'Group chat')),
        h('div', { class: 'person-sub' }, `${plat} · ${n} engagement${n === 1 ? '' : 's'}${inOut(g.list)}${g.participants.length ? ` · ${g.participants.length} member${g.participants.length === 1 ? '' : 's'} seen` : ''}`))),
    g.participants.length ? h('div', { class: 'chips group-members', role: 'list', 'aria-label': `Members of ${g.name}` },
      ...g.participants.map((m) => h('span', { class: 'chip', role: 'listitem' }, m))) : '',
    h('ol', { class: 'eng-list' }, ...g.list.map((e) => engRow(d, e, false, { inGroupCard: true }))));
}
function renderEngagement() {
  if (S.view !== 'engagement') return;
  const d = EG.data, body = $('#engBody');
  const at = [...EG.cards].find(([, c]) => c === document.activeElement)?.[0];       // focus came to this card from the network
  EG.cards.clear(); syncEngMode();
  $('#engBuild').hidden = true; $('#engCount').textContent = '';
  body.setAttribute('aria-busy', String(!d));
  if (!d) { body.replaceChildren(...skeletons(3)); return; }
  if (d.error) { body.replaceChildren(engNotice('Couldn’t load engagements', d.error, retryEngBtn())); return; }
  if (!d.ai && !d.engagements?.length) { body.replaceChildren(engNotice('Connect an AI model', T('no_ai', 'The AI finds who you talked to and what you posted. Connect a model in Settings › AI model.'), settingsBtn())); return; }
  if (!d.session) { body.replaceChildren(engNotice('No sessions yet', 'Start recording. Messages, posts and profiles you look at show up here, grouped by person.')); return; }
  const people = (d.people ?? []).filter((p) => !isAgent(p)), agents = (d.people ?? []).filter(isAgent);
  const posts = (d.engagements ?? []).filter((e) => !e.person && !isGroupChat(e)), groups = groupChats(d);
  $('#engCount').textContent = `${people.length || !agents.length ? `${people.length} ${people.length === 1 ? 'person' : 'people'} · ` : ''}${agents.length ? `${agents.length} AI assistant${agents.length === 1 ? '' : 's'} · ` : ''}${groups.length ? `${groups.length} group chat${groups.length === 1 ? '' : 's'} · ` : ''}${d.engagements.length} engagement${d.engagements.length === 1 ? '' : 's'}`;
  if (EG.said !== $('#engCount').textContent) { if (EG.said != null) announce(`Engagement updated: ${$('#engCount').textContent}`); EG.said = $('#engCount').textContent; }
  const built = d.version > 0 || d.summary, ro = d.access === 'shared';
  if (d.ai && !d.recording && !d.building && !ro) { $('#engBuild').hidden = false; $('#engBuild').lastChild.textContent = built ? 'Look again' : 'Build summary and engagements'; }
  syncEngType(d);
  if (d.type && !people.length && !agents.length && !posts.length && !groups.length) {
    const what = d.type === 'ai_agent' ? 'AI assistants' : 'people';
    body.replaceChildren(roNotice(d), engNotice(`No ${what} in this session`, d.type === 'ai_agent' ? 'Nothing here was asked of or answered by an AI assistant. All shows everything the AI found.' : 'Everything found in this session involves AI assistants. All shows everything the AI found.',
      h('button', { class: 'btn', type: 'button', onclick: () => setEngType('') }, 'Show all')));
    return;
  }
  if (!people.length && !agents.length && !posts.length && !groups.length) {
    body.replaceChildren(roNotice(d), d.building?.error ? engNotice('The AI couldn’t finish', d.building.error, ro ? '' : buildBtn())
      : d.building ? workNotice('Finding engagements…', 'The AI is reading the session. This takes a minute or two.')
      : d.recording ? engNotice('Nothing yet', 'Engagements appear here every couple of minutes while you record.')
      : built ? engNotice('No engagements in this session', 'The AI found no messages, posts, follows or profile views.')
      : engNotice('Not built yet', ro ? 'This shared session has no engagements built yet.' : 'This session was recorded or imported before engagements existed, or the AI hasn’t looked at it yet.', ro ? '' : d.ai ? buildBtn() : settingsBtn()));
    return;
  }
  if (NET.mode === 'network') { renderNetwork(d, { people, agents, posts, groups }); return; }
  const sugg = [], card = (id, el) => { EG.cards.set(id, el); return el; };      // (the network's “Show in list” goes to one)
  if (!ro) for (const p of people) for (const m of p.suggested_matches ?? []) {
    const q = people.find((x) => x.id === m.person);
    if (q) sugg.push(h('div', { class: 'suggestion' }, avatarEl(p.name, p.identities.find((i) => i.avatar)?.avatar, { sm: true }), avatarEl(q.name, q.identities.find((i) => i.avatar)?.avatar, { sm: true }),
      h('div', { style: 'min-width:0;flex:1' }, h('div', {}, h('b', {}, p.name), ' may be the same person as ', h('b', {}, q.name)), m.reason ? h('div', { class: 'why' }, `${m.reason}${m.confidence != null ? ` · ${Math.round(m.confidence * 100)}% sure` : ''}`) : ''),
      h('div', { class: 'person-tools' },
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => engEdit({ op: 'merge', keep: q.id, other: p.id }) }, 'Same person'),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => engEdit({ op: 'dismiss', person: p.id, other: q.id }) }, 'Not the same'))));
  }
  const byPlat = new Map();
  for (const e of posts) { if (!byPlat.has(e.platform)) byPlat.set(e.platform, []); byPlat.get(e.platform).push(e); }
  body.replaceChildren(
    roNotice(d),
    engProgress(d),
    sugg.length ? h('section', { class: 'eng-sec' }, h('span', { class: 'label' }, 'Suggested matches'), h('div', { class: 'eng-people' }, ...sugg)) : '',
    people.length ? h('section', { class: 'eng-sec' }, h('span', { class: 'label' }, 'People'),
      h('div', { class: 'eng-people' }, ...[...people].sort((a, b) => (lastEng(d, b) < lastEng(d, a) ? -1 : 1)).map((p) => card(`p|${p.id}`, personCard(d, p, ro))))) : '',
    agents.length ? h('section', { class: 'eng-sec', 'aria-label': 'AI assistants' }, h('span', { class: 'label' }, 'AI assistants'),
      h('div', { class: 'eng-people' }, ...[...agents].sort((a, b) => (lastEng(d, b) < lastEng(d, a) ? -1 : 1)).map((p) => card(`p|${p.id}`, personCard(d, p, ro))))) : '',
    groups.length ? h('section', { class: 'eng-sec', 'aria-label': 'Group chats' }, h('span', { class: 'label' }, 'Group chats'),
      h('div', { class: 'eng-people' }, ...groups.map((g) => card(`g|${g.key}`, groupCard(d, g))))) : '',
    byPlat.size ? h('section', { class: 'eng-sec' }, h('span', { class: 'label' }, 'Your posts and comments'),
      ...[...byPlat].map(([pl, list]) => h('article', { class: 'person' }, h('div', { class: 'person-name' }, platName(d, pl)), h('ol', { class: 'eng-list' }, ...list.map((e) => engRow(d, e, false)))))) : '');
  const kept = EG.cards.get(at); if (kept) { kept.tabIndex = -1; kept.classList.add('is-target'); kept.focus({ preventScroll: true }); }
}
function engProgress(d) {
  if (d.building?.error) return h('p', { class: 'sum-meta' }, `The AI couldn’t finish: ${d.building.error}`);
  return d.building ? h('p', { class: 'proc-inline' }, h('span', { class: 'spin-ring', 'aria-hidden': 'true' }),
    d.building.waiting ? 'Reading the final screenshots of this session — more engagements will appear once its actions are saved.'
      : 'Building engagements and the AI summary from the whole session — new people and posts appear here automatically.') : '';
}
// All / People / AI assistants: shown once the session has an AI assistant (or a filter is on); kept while the view refreshes
function syncEngType(d) {
  const seg = $('#engType');
  seg.hidden = !EG.type && !(d?.people ?? []).some(isAgent);
  for (const b of seg.querySelectorAll('[data-type]')) b.setAttribute('aria-pressed', String(b.dataset.type === EG.type));
}
function setEngType(t) {
  if (!['', 'person', 'ai_agent'].includes(t) || (t === EG.type && EG.data)) return;
  EG.type = t; EG.data = null; EG.sig = null; EG.req++;
  syncEngType(null); $('#engType').hidden = false;
  renderEngagement(); loadEngagement();
}
$('#engType').addEventListener('click', (e) => { const b = e.target.closest('[data-type]'); if (b) setEngType(b.dataset.type); });
// arrow keys move along the choices (and choose), like a segmented control
const segKeys = (seg, choose) => seg.addEventListener('keydown', (e) => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  const bs = [...seg.querySelectorAll('.seg-btn')], i = bs.indexOf(document.activeElement);
  if (i < 0) return;
  e.preventDefault();
  const j = e.key === 'Home' ? 0 : e.key === 'End' ? bs.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + bs.length) % bs.length;
  bs[j].focus(); choose(bs[j]);
});
segKeys($('#engType'), (b) => setEngType(b.dataset.type));
// ---- Engagement as a network (viewer/network.js draws it): this session only, from the same answer as the list. You in
// the middle, a line to everyone you dealt with directly, each group chat with the members seen in it.
const NET = { mode: stored('sp.engView', ['list', 'network']) || 'list', as: 'map', map: null, el: null, id: null, type: null, model: null, top: '', said: '', rows: null };
const NET_MAX = 150;                                       // drawn at once, busiest first; the table always has everybody
const NET_KIND = { you: 'The middle of the map', person: 'Person', agent: 'AI assistant', group: 'Group chat' };
const netKind = (n) => (n.seenOnly ? 'Person seen in a group chat' : NET_KIND[n.kind]);
const netName = (s) => noTurn(String(s ?? '').slice(0, 160)).trim() || 'Unknown';   // (a direction override would turn the words after it round)
const netLast = (t) => (t ? `${shortDay(t)}, ${fmtTime(t)}` : '–');
function syncEngMode() { for (const b of $('#engMode').querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === NET.mode)); }
function setEngMode(m) {
  if (!['list', 'network'].includes(m) || m === NET.mode) return;
  NET.mode = m; try { localStorage.setItem('sp.engView', m); } catch {}
  NET.map?.rest();
  renderEngagement();
}
$('#engMode').addEventListener('click', (e) => { const b = e.target.closest('[data-mode]'); if (b) setEngMode(b.dataset.mode); });
segKeys($('#engMode'), (b) => setEngMode(b.dataset.mode));
// Another session, a deleted one or a new recording: nothing of the old map may stay
function netClear() { NET.map?.destroy(); NET.el?.remove(); NET.map = NET.el = NET.id = NET.type = NET.model = NET.rows = null; NET.top = ''; }

function netModel(d, { people, agents, groups }) {
  const all = new Map(), links = new Map();
  const node = (id, kind, name, more = {}) => { const n = { id, kind, name: netName(name), in: 0, out: 0, last: '', plats: new Set(), groups: [], members: 0, ...more }; all.set(id, n); return n; };
  const link = (a, b) => { const k = `${a.id}\n${b.id}`; if (!links.has(k)) links.set(k, { a: a.id, b: b.id, in: 0, out: 0 }); return links.get(k); };
  const count = (n, e) => { n[dirOf(e)]++; if (e.time > n.last) n.last = e.time; n.plats.add(e.platform); };
  const mine = !d.access || d.access === 'owner', you = node('you', 'you', mine ? 'You' : d.owner_name || 'The owner');
  for (const p of [...people, ...agents]) {
    const n = node(`p|${p.id}`, isAgent(p) ? 'agent' : 'person', p.name, { list: `p|${p.id}`, initials: initials(p.name) });
    const a = p.identities.find((i) => i.avatar)?.avatar;
    if (a) n.picture = `data:image/jpeg;base64,${a.jpeg_base64}`;
    for (const i of p.identities) n.plats.add(i.platform);
  }
  for (const g of groups) node(`g|${g.key}`, 'group', g.name, { list: `g|${g.key}` });
  for (const e of d.engagements) {
    const group = isGroupChat(e) ? all.get(`g|${e.platform}|${groupKey(e.group || e.thread || 'Group chat')}`) : null, p = e.person ? all.get(`p|${e.person}`) : null;
    if (group || p) count(you, e);
    if (group) { count(group, e); link(you, group)[dirOf(e)]++; }
    if (p) { count(p, e); link(group ?? you, p)[dirOf(e)]++; }
  }
  // Who a member is: a person with that name on the group's platform, else the one person with that name (as the server
  // joins people). Two people of one name, kept apart by the analyst: not guessed, the member stays a name.
  const named = new Map(), add = (k, p) => { if (!named.has(k)) named.set(k, new Set()); named.get(k).add(p.id); };
  for (const p of people) { add(groupKey(p.name), p); for (const i of p.identities) add(`${i.platform}|${groupKey(i.display_name)}`, p); }
  const only = (k) => { const s = named.get(k); return s?.size === 1 ? all.get(`p|${[...s][0]}`) : null; };
  for (const g of groups) {
    const group = all.get(`g|${g.key}`);
    for (const m of g.participants) {
      const key = groupKey(m), p = only(named.has(`${g.platform}|${key}`) ? `${g.platform}|${key}` : key) ?? all.get(`m|${key}`) ?? node(`m|${key}`, 'person', m, { seenOnly: true, list: group.list });
      link(group, p);
      if (p.seenOnly) { p.plats.add(g.platform); if (group.last > p.last) p.last = group.last; }
    }
  }
  for (const n of all.values()) if (n.kind === 'person' && !n.seenOnly) { const k = `m|${groupKey(n.name)}`; if (!all.has(k)) n.was = k; }   // (seen first, met later: one place on the map)
  for (const l of links.values()) if (l.a !== 'you') { const g = all.get(l.a); g.members++; all.get(l.b).groups.push(g.name); }
  for (const n of all.values()) {
    n.total = n.in + n.out; n.apps = [...new Set([...n.plats].map((k) => netName(platName(d, k))))];
    if (n.kind !== 'you' && n.kind !== 'group' && !n.groups.length && !links.has(`you\n${n.id}`)) link(you, n);    // found, but nothing counted yet
    const io = `${n.in} in, ${n.out} out`, one = n.apps.length === 1 && groupKey(n.apps[0]) === groupKey(n.name);
    n.sub = n.seenOnly || (n.kind === 'you' && mine) ? [] : [...(one || n.kind === 'you' ? [] : [n.apps.join(', ')]), `${n.in} in · ${n.out} out`];
    n.aria = [n.name, n.kind === 'you' ? 'the middle of the map' : n.kind === 'agent' ? 'AI assistant' : netKind(n).toLowerCase(), n.seenOnly ? '' : io, n.apps.join(', '),
      n.kind === 'group' ? plural(n.members, 'member') : n.groups.length ? `in ${n.groups.slice(0, 3).join(', ')}${n.groups.length > 3 ? ` and ${n.groups.length - 3} more` : ''}` : ''].filter(Boolean).join(', ');
  }
  if (mine) you.initials = 'You'; else you.initials = initials(you.name);
  const rest = [...all.values()].filter((n) => n !== you).sort((a, b) => b.total - a.total || (b.kind === 'group') - (a.kind === 'group') || (a.last < b.last ? 1 : a.last > b.last ? -1 : 0) || (a.id < b.id ? -1 : 1));
  // the busiest that fit, each with something to hang on: a member brings its group along
  const drawn = new Set([you]), from = new Map();
  for (const l of links.values()) { if (!from.has(l.b)) from.set(l.b, []); from.get(l.b).push(all.get(l.a)); }
  for (const n of rest) {
    if (drawn.size > NET_MAX) break;
    if (drawn.has(n)) continue;
    const by = from.get(n.id) ?? [];
    if (!by.some((a) => drawn.has(a))) { if (drawn.size + 2 > NET_MAX + 1 || !by.length) continue; drawn.add(by[0]); }
    drawn.add(n);
  }
  return { rest, nodes: [you, ...rest.filter((n) => drawn.has(n))], links: [...links.values()].filter((l) => drawn.has(all.get(l.a)) && drawn.has(all.get(l.b))) };
}

function netBuild() {
  const btn = (id, ic, label, key, go) => h('button', { class: 'icon-btn', id, type: 'button', 'aria-label': label, title: `${label} (${key})`, onclick: go }, icon(ic));
  const as = h('div', { class: 'seg net-as', role: 'group', 'aria-label': 'Show the network as' },
    ...[['map', 'Map'], ['table', 'Table']].map(([k, t]) => h('button', { class: 'seg-btn', type: 'button', 'data-as': k, onclick: () => netAs(k) }, t)));
  segKeys(as, (b) => netAs(b.dataset.as));
  const zoom = h('div', { class: 'net-zoom', role: 'group', 'aria-label': 'Zoom' }, btn('netOut', 'minus', 'Zoom out', '−', () => NET.map.zoom(1 / 1.3)), btn('netIn', 'plus', 'Zoom in', '+', () => NET.map.zoom(1.3)),
    h('button', { class: 'net-fit', id: 'netFit', type: 'button', 'aria-label': 'Fit the whole network', title: 'Fit the whole network (0)', onclick: () => NET.map.fit() }, 'Fit'));
  const row = (k) => h('div', { 'data-fact': k }, h('dt', {}, k), h('dd', {}));
  const card = h('div', { class: 'net-card', id: 'netCard', role: 'group', 'aria-labelledby': 'netCardName', hidden: true },
    h('div', { class: 'net-card-head' }, h('div', {}, h('span', { class: 'net-card-name', id: 'netCardName' }), h('span', { class: 'net-card-kind' })),
      h('button', { class: 'icon-btn', type: 'button', 'data-act': 'close', 'aria-label': 'Close details', title: 'Close (Esc)', onclick: () => NET.map.close({ back: true }) }, icon('x'))),
    h('dl', {}, ...['In', 'Out', 'Apps', 'Group chats', 'Members', 'Last'].map(row)),
    h('div', { class: 'net-card-acts' }, h('button', { class: 'btn btn-sm', type: 'button', 'data-act': 'list', onclick: () => netToList(NET.map.card()) }, 'Show in list'),
      h('button', { class: 'btn btn-sm', type: 'button', 'data-act': 'fold', onclick: () => NET.map.fold(NET.map.card()) })));
  const touch = matchMedia('(pointer: coarse)').matches;
  const view = h('div', { class: 'net-view' }), key = (kind, words, seen) => h('span', {}, PatinaNetwork.mark(kind, seen), words);
  NET.el = h('div', { class: 'net' },
    h('div', { class: 'net-bar' }, as, zoom), view,
    h('div', { class: 'net-table-wrap', role: 'region', tabindex: '0', 'aria-label': 'The network as a table', hidden: true }),
    h('p', { class: 'net-key' }, key('person', 'Person'), key('person', 'Seen in a group chat', true), key('agent', 'AI assistant'), key('group', 'Group chat'),
      h('span', {}, 'Arrow towards You or a group: came in. Arrow away: went out. Thicker line: more.')),
    h('p', { class: 'net-note' }),
    h('p', { class: 'sr-only', id: 'netHelp' }, 'Arrow keys move between people, assistants and groups; Page Up and Page Down step through all of them. Enter opens the details, Escape closes them. Shift and an arrow key moves the one you are on. Plus and minus zoom, 0 fits everything. The Table button shows the same as a table.'));
  NET.el.dataset.hint = touch ? 'Tap someone for details, then drag to move them. Two fingers zoom.' : 'Drag to move someone. Ctrl + wheel zooms.';
  NET.map = PatinaNetwork(view, { label: 'Network map of this session', describedBy: 'netHelp', card, fill: netFill, say: announce });
  view.append(card);
}
const setText = (e, t) => { if (e.textContent !== t) e.textContent = t; };
const setHidden = (e, v) => { if (e.hidden !== v) e.hidden = v; };
function netFill(n) {
  const c = $('#netCard') ?? NET.el.querySelector('.net-card'), f = NET.map.foldable(n.id), mem = n.kind === 'group' ? NET.model.links.filter((l) => l.a === n.id).map((l) => NET.model.nodes.find((x) => x.id === l.b).name) : [];
  setText(c.querySelector('.net-card-name'), n.name); setText(c.querySelector('.net-card-kind'), netKind(n));
  const facts = { In: n.seenOnly ? '' : String(n.in), Out: n.seenOnly ? '' : String(n.out), Apps: n.apps.join(', '), 'Group chats': n.groups.join(', '), Last: netLast(n.last),
    Members: mem.length ? `${n.members}: ${mem.slice(0, 8).join(', ')}${n.members > 8 ? ` and ${n.members - Math.min(8, mem.length)} more` : ''}` : n.kind === 'group' && n.members ? String(n.members) : '' };
  for (const r of c.querySelectorAll('[data-fact]')) { const v = facts[r.dataset.fact]; setHidden(r, !v); setText(r.querySelector('dd'), v); }
  setHidden(c.querySelector('[data-act="list"]'), n.kind === 'you');
  const b = c.querySelector('[data-act="fold"]'); setHidden(b, !f.n); setText(b, `${f.folded ? 'Show' : 'Fold'} ${plural(f.n, 'member')}`);
}
function netAs(k) { if (NET.as === k) return; NET.as = k; NET.map.rest(); netShow(); }
function netShow() {
  const el = NET.el, table = NET.as === 'table', m = NET.model;
  for (const b of el.querySelectorAll('[data-as]')) { const v = String(b.dataset.as === NET.as); if (b.getAttribute('aria-pressed') !== v) b.setAttribute('aria-pressed', v); }
  for (const q of ['.net-view', '.net-zoom', '.net-key']) setHidden(el.querySelector(q), table);
  const wrap = el.querySelector('.net-table-wrap'), note = el.querySelector('.net-note'); setHidden(wrap, !table);
  setText(note, `${NET.said} ${table ? '' : el.dataset.hint}`.trim()); setHidden(note, !note.textContent);
  if (!table) { NET.map.update(m); return; }
  const rows = m.rest.map((n) => [n.name, n.kind === 'group' ? `Group chat, ${plural(n.members, 'member')}` : netKind(n), String(n.in), String(n.out), n.apps.join(', '), n.groups.join(', ') || '–', netLast(n.last)]);
  const sig = JSON.stringify(rows); if (NET.rows === sig) return;      // nothing new: a text selection and the scroll place stay
  NET.rows = sig;
  const th = (t) => h('th', { scope: 'col' }, t);
  wrap.replaceChildren(h('table', { class: 'net-table' }, h('caption', { class: 'sr-only' }, 'Everyone in this session\'s network, busiest first'),
    h('thead', {}, h('tr', {}, ...['Name', 'Kind', 'In', 'Out', 'Apps', 'Group chats', 'Last'].map(th))),
    h('tbody', {}, ...rows.map(([name, ...more]) => h('tr', {}, h('th', { scope: 'row' }, name), ...more.map((t) => h('td', {}, t)))))));
}
function renderNetwork(d, { people, agents, posts, groups }) {
  const body = $('#engBody');
  if (NET.id !== EG.id) netClear();
  if (!people.length && !agents.length && !groups.length) {
    body.replaceChildren(roNotice(d), engProgress(d), engNotice('Nobody to draw yet', 'This session has only posts and comments so far. The list shows them.', h('button', { class: 'btn', type: 'button', onclick: () => { setEngMode('list'); $('#engMode [data-mode="list"]').focus(); } }, 'Show the list')));
    NET.top = null;
    return;
  }
  NET.id = EG.id; NET.model = netModel(d, { people, agents, groups });
  if (!NET.el) netBuild();
  // the notices above change now and then; the map under them stays the same element, so focus and places survive
  const top = [roNotice(d), engProgress(d)].filter(Boolean), said = top.map((x) => x.className + x.textContent).join('\n');
  if (NET.el.parentNode !== body || NET.top !== said) {
    if (NET.el.parentNode !== body) body.replaceChildren(NET.el); else while (body.firstChild !== NET.el) body.firstChild.remove();
    body.prepend(...top); NET.top = said;
  }
  const m = NET.model, left = m.rest.length - (m.nodes.length - 1), sugg = d.access === 'shared' ? 0 : people.reduce((n, p) => n + (p.suggested_matches ?? []).filter((x) => people.some((q) => q.id === x.person)).length, 0);
  NET.said = [left ? `The ${m.nodes.length - 1} busiest are drawn; the other ${left.toLocaleString()} are only in the table.` : '',
    posts.length ? `${posts.length} ${posts.length === 1 ? 'post or comment is' : 'posts and comments are'} only in the list.` : '', sugg ? `${plural(sugg, 'suggested match').replace('matchs', 'matches')} to check in the list.` : ''].filter(Boolean).join(' ');
  netShow();
  if (NET.type !== d.type) { if (NET.type != null) NET.map.refit(); NET.type = d.type; }
}
// from the details to that person's or group's full card in the list (someone only seen in a group: the group's)
function netToList(id) {
  const to = NET.model.nodes.find((n) => n.id === id)?.list;
  NET.map.close(); setEngMode('list');
  const c = EG.cards.get(to); if (!c) return;
  c.tabIndex = -1; c.classList.add('is-target'); c.focus({ preventScroll: true }); c.scrollIntoView({ block: 'center' });
}
const lastEng = (d, p) => d.engagements.filter((e) => e.person === p.id).at(-1)?.time ?? '';
function renderSummary() {
  if (S.view !== 'summary') return;
  const d = EG.data, body = $('#sumBody');
  $('#sumBuild').hidden = true; $('#sumCopy').hidden = true;
  body.setAttribute('aria-busy', String(!d));
  if (!d) { body.replaceChildren(...skeletons(2)); return; }
  if (d.error) { body.replaceChildren(engNotice('Couldn’t load the summary', d.error, retryEngBtn())); return; }
  if (!d.ai && !d.summary) { body.replaceChildren(engNotice('Connect an AI model', T('no_ai', 'The AI writes a short account of each session when recording stops. Connect a model in Settings › AI model.'), settingsBtn())); return; }
  if (!d.session) { body.replaceChildren(engNotice('No sessions yet', 'Record a session. Its summary appears here when you stop.')); return; }
  if (d.recording) { body.replaceChildren(engNotice('Still recording', 'The summary is written when recording stops.')); return; }
  if (d.building && !d.building.error) { body.replaceChildren(workNotice('Writing the summary…', 'The AI is reading the session. This takes a minute or two.')); return; }
  const sm = d.summary, ro = d.access === 'shared';
  if (!sm) { body.replaceChildren(roNotice(d), d.building?.error ? engNotice('The AI couldn’t finish', d.building.error, ro ? '' : buildBtn()) : engNotice('No summary yet', ro ? 'No summary has been written for this shared session yet.' : 'This session has no summary yet.', ro ? '' : d.ai ? buildBtn() : settingsBtn())); return; }
  $('#sumBuild').hidden = !d.ai || ro;
  $('#sumCopy').hidden = false;
  body.replaceChildren(
    roNotice(d),
    h('p', { class: 'sum-text' }, sm.text),
    sm.bullets?.length ? h('ol', { class: 'sum-bullets' }, ...sm.bullets.map((b) => h('li', {}, h('span', { class: 't' }, b.time ? fmtTime(Date.parse(b.time)) : ''), h('span', {}, b.text)))) : '',
    sm.engagements ? h('p', { class: 'sum-eng' }, h('b', {}, 'Engagement: '), sm.engagements) : '',
    h('p', { class: 'sum-meta' }, `Written by ${sm.model || 'the AI'}${sm.generated_at ? `, ${fmtDay(sm.generated_at)} ${fmtTime(Date.parse(sm.generated_at))}` : ''}. AI-written: check it against the Actions.`));
}
$('#engBuild').addEventListener('click', () => buildEngagement('all'));
$('#sumBuild').addEventListener('click', () => buildEngagement('summary'));
// the summary as plain text: paragraph, timed bullets, engagement line
$('#sumCopy').addEventListener('click', async () => {
  const sm = EG.data?.summary; if (!sm) return;
  const text = [sm.text, ...(sm.bullets ?? []).map((b) => `- ${b.time ? `${fmtTime(Date.parse(b.time))} ` : ''}${b.text}`), sm.engagements ? `Engagement: ${sm.engagements}` : ''].filter(Boolean).join('\n');
  try { await navigator.clipboard.writeText(text); toast('Summary copied'); } catch { toast('Copy failed'); }
});

// Settings › AI model: status card, endpoint + key, model pickers filled from the endpoint's GET /models.
// #aiModel / #aiVision hold the chosen ids (what is tested and saved); the pickers set them, and show them
// as text boxes only for "Custom…" or when the endpoint doesn't list its models.
const CUSTOM = '__custom__';
const AIM = { models: [], fetchedFor: null, state: 'idle', saved: { model: '', visionModel: '' }, seq: 0 };
function fillPicker(sel, input, { first, customLabel, value, saved }) {
  const ids = AIM.models, opts = [h('option', { value: '' }, first)];
  for (const id of ids) opts.push(h('option', { value: id }, id));
  for (const v of new Set([value, saved].filter(Boolean))) if (!ids.includes(v)) opts.push(h('option', { value: v }, `${v} (${v === saved ? 'saved' : 'typed'}, not listed)`));
  opts.push(h('option', { value: CUSTOM }, customLabel));
  sel.replaceChildren(...opts);
  const custom = input.dataset.custom === '1';
  sel.value = custom ? CUSTOM : value || '';
  input.hidden = !custom;
}
function renderPickers() {
  const first = AIM.state === 'loading' ? 'Fetching models…' : AIM.models.length ? 'Choose a model…'
    : AIM.state === 'empty' ? 'No models listed: choose Custom model ID' : AIM.state === 'failed' ? 'Couldn’t list models: choose Custom model ID' : 'Fetch models from endpoint…';
  fillPicker($('#aiModelSelect'), $('#aiModel'), { first, customLabel: 'Custom model ID…', value: $('#aiModel').value.trim(), saved: AIM.saved.model });
  fillPicker($('#aiVisionSelect'), $('#aiVision'), { first: 'Same as primary model', customLabel: 'Custom vision model…', value: $('#aiVision').value.trim(), saved: AIM.saved.visionModel });
  $('#aiModelHint').textContent = AIM.models.length ? `${AIM.models.length} model${AIM.models.length === 1 ? '' : 's'} at this endpoint. Used by Ask AI, Engagement and AI summary.`
    : 'Used by Ask AI, Engagement and AI summary.';
}
function pick(sel, input) {
  const custom = sel.value === CUSTOM;
  input.dataset.custom = custom ? '1' : '';
  input.hidden = !custom;
  if (custom) input.focus(); else input.value = sel.value;
}
$('#aiModelSelect').addEventListener('change', () => pick($('#aiModelSelect'), $('#aiModel')));
$('#aiVisionSelect').addEventListener('change', () => pick($('#aiVisionSelect'), $('#aiVision')));
function setModels(list, state) {
  AIM.models = Array.isArray(list) ? list.filter((x) => typeof x === 'string').slice(0, 200) : [];
  AIM.state = state ?? (AIM.models.length ? 'listed' : 'empty');
  // nothing to pick from: the chosen id is typed
  if (!AIM.models.length && (AIM.state === 'empty' || AIM.state === 'failed')) $('#aiModel').dataset.custom = '1';
  else if ($('#aiModel').dataset.custom === '1' && AIM.models.includes($('#aiModel').value.trim())) $('#aiModel').dataset.custom = '';
  renderPickers();
}
function fetchBusy(on) {
  const b = $('#aiFetchModels');
  // stays clickable: a click while a quiet fetch (from leaving the field) runs simply asks again, and reports it
  b.classList.toggle('is-loading', on); b.setAttribute('aria-busy', String(on));
  b.querySelector('.lbl').textContent = on ? 'Fetching…' : 'Fetch models';
}
function egressRefused(j, focus = true) {          // this deployment only allows its own AI endpoints
  $('#aiUrl').setAttribute('aria-invalid', 'true'); if (focus) $('#aiUrl').focus();
  return new Error(`${j.error} Use the AI address your administrator gave you for this region.`);
}
// GET /models through the server (it applies the egress policy); quiet: no message unless it fails
async function fetchModels({ quiet = false } = {}) {
  const baseUrl = $('#aiUrl').value.trim();
  if (!baseUrl) { if (!quiet) { aiNote('Enter the endpoint URL first.', 'bad'); $('#aiUrl').focus(); } return; }
  const seq = ++AIM.seq;
  AIM.fetchedFor = baseUrl; AIM.state = 'loading'; renderPickers(); fetchBusy(true);
  try {
    const r = await post('/api/ai', { listModels: true, baseUrl, ...($('#aiKey').value ? { apiKey: $('#aiKey').value } : {}) });
    const j = await r.json().catch(() => ({}));
    if (seq !== AIM.seq) return;
    if (j.code === 'ai_egress') throw egressRefused(j, !quiet);     // leaving the field doesn't pull focus back
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    if (!j.up) { setModels([], 'failed'); aiNote(`Couldn’t list models: ${j.error ?? 'no reply'}. Type the model ID instead.`, 'bad'); return; }
    setModels(j.models);
    if (!quiet || !j.models.length) aiNote(j.models.length ? `Found ${j.models.length} model${j.models.length === 1 ? '' : 's'}.` : 'The endpoint answers but lists no models. Type the model ID.', j.models.length ? 'ok' : '');
  } catch (e) {
    if (seq !== AIM.seq) return;
    AIM.fetchedFor = null; setModels([], 'failed'); aiNote(e.message, 'bad');
  } finally { if (seq === AIM.seq) fetchBusy(false); }
}
$('#aiFetchModels').addEventListener('click', () => fetchModels());
$('#aiUrl').addEventListener('blur', (e) => {
  const u = $('#aiUrl').value.trim();
  // leaving the field for Fetch models / Test / Save: that button does the call itself (and says what happened)
  if (e.relatedTarget && ['aiFetchModels', 'aiTest', 'aiSave'].includes(e.relatedTarget.id)) return;
  if (/^https?:\/\/\S+$/i.test(u) && u !== AIM.fetchedFor && !$('#settingsScrim').hidden) fetchModels({ quiet: true });
});
$('#aiKeyToggle').addEventListener('click', () => {
  const b = $('#aiKeyToggle'), show = b.getAttribute('aria-pressed') !== 'true';
  $('#aiKey').type = show ? 'text' : 'password';
  b.setAttribute('aria-pressed', String(show));
  b.setAttribute('aria-label', show ? 'Hide key' : 'Show key'); b.title = show ? 'Hide key' : 'Show key';
  b.querySelector('use').setAttribute('href', show ? '#i-eye-off' : '#i-eye');
});
function keyNote(hasKey) {
  $('#aiKey').placeholder = hasKey ? '•••••••• saved' : 'none';
  $('#aiKeyNote').textContent = hasKey ? 'Saved — leave blank to keep it.' : 'Optional. Sent only to this endpoint, never shown again.';
  $('#aiKeyNote').classList.toggle('ok', !!hasKey);
}
function aiNote(text, cls = '') { const m = $('#aiMsg'); m.textContent = text; m.className = 'set-ai-msg' + (cls ? ` ${cls}` : ''); }
// The card says what is saved and whether it answers; the tab dot says the same at a glance.
function aiCard(c) {
  const st = c?.status, configured = !!(c?.baseUrl && c?.model);
  const state = !configured ? 'off' : !st ? 'off' : st.up && st.hasModel !== false ? 'on' : 'err';
  $('#aiCard').dataset.state = state; $('#aiDot').dataset.state = state;
  const host = st?.where ?? (() => { try { return new URL(c.baseUrl).host; } catch { return c?.baseUrl ?? ''; } })();
  $('#aiCardTitle').textContent = !configured ? 'Not connected' : state === 'on' ? 'Connected' : !st?.up ? 'Not answering' : 'Model not listed';
  $('#aiCardSub').textContent = !configured ? 'Connect an OpenAI-compatible endpoint to turn on Ask AI, Engagement and AI summary.'
    : state === 'on' ? `${c.model} on ${host}${c.visionModel && c.visionModel !== c.model ? ` · pictures: ${c.visionModel}` : ''}`
    : !st?.up ? `${host}: ${st?.error ?? 'no reply'}` : `${host} answers, but doesn’t list ${c.model}.`;
  $('#tabAi').setAttribute('aria-label', `AI model, ${$('#aiCardTitle').textContent.toLowerCase()}`);
}
async function loadAiSettings() {
  aiNote('');
  try {
    const c = await api('/api/ai');
    $('#aiUrl').value = c.baseUrl ?? ''; $('#aiModel').value = c.model ?? ''; $('#aiVision').value = c.visionModel ?? '';
    $('#aiModel').dataset.custom = $('#aiVision').dataset.custom = '';
    AIM.saved = { model: c.model ?? '', visionModel: c.visionModel ?? '' };
    $('#aiKey').value = ''; keyNote(c.hasKey);
    if ($('#aiKeyToggle').getAttribute('aria-pressed') === 'true') $('#aiKeyToggle').click();
    $('#aiLocal').checked = c.local !== false;
    // a managed deployment (egress policy) never runs the model on your computer: nothing to choose
    $('#aiLocalRow').hidden = !!c.managed;
    $('#aiClear').hidden = !c.baseUrl;
    aiCard(c);
    if (c.status?.up && c.status.models?.length) { AIM.fetchedFor = c.baseUrl; setModels(c.status.models); }
    else { AIM.fetchedFor = null; setModels([], 'idle'); if (c.baseUrl) fetchModels({ quiet: true }); }
  } catch (e) { aiNote(`Couldn’t load: ${e.message}`, 'bad'); }
  loadPlatforms();
}
function aiMsg(st, tested = false) {
  if (!st) return aiNote('Not connected.');
  const ok = st.up && st.hasModel !== false;
  aiNote(!st.up ? `Not answering: ${st.error ?? 'no reply'}` : st.hasModel === false ? 'Answers, but doesn’t list that model.'
    : `${tested ? 'Works' : 'Connected'}${st.hasVision === false ? ' (the picture model isn’t listed: profile pictures are off)' : ''}.`, ok ? 'ok' : 'bad');
}
const aiBody = () => ({ baseUrl: $('#aiUrl').value.trim(), model: $('#aiModel').value.trim(), visionModel: $('#aiVision').value.trim(),
  ...($('#aiLocalRow').hidden ? { local: false } : { local: $('#aiLocal').checked }), ...($('#aiKey').value ? { apiKey: $('#aiKey').value } : {}) });
async function aiPost(body, tested) {
  aiNote(tested ? 'Trying…' : 'Saving…');
  try {
    const r = await post('/api/ai', body), j = await r.json().catch(() => ({}));
    if (j.code === 'ai_egress') throw egressRefused(j);
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    if (tested) {
      if (j.up && Array.isArray(j.models)) { AIM.fetchedFor = body.baseUrl; setModels(j.models); }
      return aiMsg(j, true);
    }
    $('#aiKey').value = ''; aiMsg(j.status); $('#aiClear').hidden = !j.baseUrl;
    keyNote(j.hasKey); aiCard(j);
    AIM.saved = { model: j.model ?? '', visionModel: j.visionModel ?? '' }; renderPickers();
    toast(j.baseUrl ? 'AI model saved' : 'AI model disconnected'); refreshStatus();
    flushViews({ actions: false });   // Engagement and Summary say at once whether the AI can write them
  } catch (e) { aiNote(e.message, 'bad'); announce(e.message); }
}
$('#aiUrl').addEventListener('input', () => $('#aiUrl').removeAttribute('aria-invalid'));
$('#aiTest').addEventListener('click', () => aiPost({ ...aiBody(), test: true }, true));
$('#aiSave').addEventListener('click', () => aiPost(aiBody()));
$('#aiClear').addEventListener('click', () => {
  $('#aiUrl').value = $('#aiModel').value = $('#aiVision').value = '';
  $('#aiModel').dataset.custom = $('#aiVision').dataset.custom = '';
  AIM.fetchedFor = null; setModels([], 'idle');
  aiPost({ baseUrl: '', model: '', visionModel: '', apiKey: '' });
});
async function loadPlatforms() {
  try {
    const { platforms } = await api('/api/platforms');
    $('#platList').hidden = !platforms.length; $('#platEmpty').hidden = !!platforms.length;
    $('#platList').replaceChildren(...platforms.map((p) => {
      const srcEl = h('span', { class: 'src' }, p.source === 'analyst' ? 'set by you' : 'AI');
      const cb = h('input', { type: 'checkbox', checked: p.social || undefined, 'aria-label': `${p.name} is social`,
        onchange: async () => {
          const want = cb.checked; cb.disabled = true;
          try {
            const r = await post('/api/platforms', { key: p.key, social: want });
            if (!r.ok) throw new Error();
            srcEl.textContent = 'set by you';
          } catch { cb.checked = !want; toast('Couldn’t save'); }
          finally { cb.disabled = false; }
        } });
      return h('li', {}, h('span', { class: 'nm', title: p.key }, p.name), srcEl, h('label', { class: 'set-check' }, cb, ' Social'));
    }));
  } catch { $('#platList').hidden = true; $('#platEmpty').hidden = false; }
}

// ------------------------------------------------------------------ training data (training admins only)
// The web container marks people in TRAINING_ADMIN_GROUPS with status.account.trainingAdmin (no other person and no
// other flavour is ever sent it). Only then is this view built: its nav button, section and dialog exist only while
// that flag does, so nobody else has any of its DOM. Everything shown is pseudonymous (op- operators, ts- trajectory
// ids); identity export appears only with status.account.trainingIdentity. Dates are shown in UTC, as recorded.
const TR_API = '/api/admin/training';
const TR = { on: false, wanted: false, identity: false, f: { since: '', until: '', operator: '', outcome: '', checked: '' }, cursors: [null], page: 0, limit: 25,
  list: null, sum: null, operators: [], seq: 0, previewSeq: 0, open: null, lastFocus: null, reloadT: null,
  lab: null, hold: null };                       // the open preview's labels; hold(): a dialog's say before the user closes it (true = stay)
const TR_OUTCOMES = { done: 'Done', partial: 'Partial', abandoned: 'Abandoned', unknown: 'Unknown' };
const TR_CHECKED = { yes: 'Checked', no: 'Not checked' };
const trUtc = (t) => (typeof t === 'string' && t.length >= 16 ? `${t.slice(0, 10)} ${t.slice(11, 16)} UTC` : '–');
const trBytes = (n) => (!Number.isFinite(n) ? '–' : n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`);
const trNum = (n) => (Number.isFinite(n) ? n.toLocaleString('en') : '–');
const trDialogOpen = () => !!$('#trScrim') && !$('#trScrim').hidden;
function trQuery(extra = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...TR.f, ...extra })) if (v !== '' && v != null) q.set(k, String(v));
  return q.toString();
}
async function trFetch(path, opts) {
  const r = await net(path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
  return j;
}
function renderTrainingNav() {
  const on = S.account?.trainingAdmin === true;
  TR.identity = on && S.account?.trainingIdentity === true;
  if (on === TR.on) return;
  TR.on = on;
  if (on) buildTraining();
  else {
    trClose({ restore: false });
    for (const q of ['#viewSeg [data-view="training"]', '#trainingView', '#trScrim']) $(q)?.remove();
    if (S.view === 'training') setView('timeline');
  }
}
function buildTraining() {
  $('#viewSeg').append(h('button', { class: 'nav-btn', type: 'button', 'data-view': 'training', 'aria-pressed': String(S.view === 'training'), title: 'Training data' },
    icon('target'), h('span', { class: 'nav-label' }, 'Training data')));
  const field = (id, label, control) => h('div', { class: 'field tr-field' }, h('label', { for: id }, label), control);
  const kpi = (id, label) => h('div', { class: 'kpi' }, h('dt', {}, label), h('dd', { id }, '–'));
  const sec = h('section', { id: 'trainingView', class: 'actions-view tr-view', hidden: S.view !== 'training', 'aria-labelledby': 'trTitle' },
    h('div', { class: 'actions-bar' },
      h('h2', { class: 'label tr-title', id: 'trTitle', tabindex: '-1' }, 'Training data'),
      h('span', { class: 'actions-note' }, 'Trajectories recorded for fine-tuning. Operators appear only as pseudonyms; every export and purge is audited.'),
      h('div', { class: 'actions-tools' },
        h('button', { class: 'btn btn-sm', id: 'trExport', type: 'button', onclick: () => trExportDialog() }, icon('download'), 'Export'),
        h('button', { class: 'btn btn-sm', id: 'trPrivacy', type: 'button', onclick: () => trPrivacyDialog() }, icon('lock'), 'Privacy purge'))),
    h('div', { class: 'tr-body' },
      h('dl', { class: 'kpis tr-kpis', 'aria-label': 'Training data totals for these filters' },
        kpi('trKTraj', 'Trajectories'), kpi('trKSteps', 'Steps'), kpi('trKFrames', 'Frames'), kpi('trKSize', 'Stored size'), kpi('trKWeek', 'Last 7 days'), kpi('trKChecked', 'Labels checked')),
      h('form', { class: 'tr-filters', id: 'trFilters', role: 'search', 'aria-label': 'Filter trajectories', onsubmit: (e) => { e.preventDefault(); trApplyFilters(); } },
        field('trSince', 'From (UTC)', h('input', { type: 'date', id: 'trSince' })),
        field('trUntil', 'To (UTC)', h('input', { type: 'date', id: 'trUntil' })),
        field('trOperator', 'Operator', h('select', { class: 'select', id: 'trOperator' }, h('option', { value: '' }, 'All operators'))),
        field('trOutcome', 'Outcome', h('select', { class: 'select', id: 'trOutcome' }, h('option', { value: '' }, 'All outcomes'),
          Object.entries(TR_OUTCOMES).map(([v, l]) => h('option', { value: v }, l)))),
        field('trChecked', 'Labels', h('select', { class: 'select', id: 'trChecked' }, h('option', { value: '' }, 'All labels'),
          Object.entries(TR_CHECKED).map(([v, l]) => h('option', { value: v }, l)))),
        h('div', { class: 'tr-filter-btns' },
          h('button', { class: 'btn btn-sm btn-primary', type: 'submit' }, icon('filter'), 'Apply'),
          h('button', { class: 'btn btn-sm', type: 'button', id: 'trReset', onclick: () => trResetFilters() }, 'Reset'))),
      h('p', { class: 'tr-error', id: 'trError', role: 'alert', hidden: true }),
      h('div', { class: 'tr-table-wrap' },
        h('table', { class: 'tr-table', id: 'trTable', role: 'table' },          // explicit roles: the phone layout (cards) keeps table semantics
          h('caption', { class: 'sr-only' }, 'Trajectories, most recently written first'),
          h('thead', { role: 'rowgroup' }, h('tr', { role: 'row' }, ['Started', 'Duration', 'Operator', 'Steps', 'Outcome', 'Instruction', 'Labels', 'Actions'].map((c) => h('th', { scope: 'col', role: 'columnheader' }, c)))),
          h('tbody', { id: 'trRows', role: 'rowgroup' }))),
      h('div', { class: 'tr-pager' },
        h('span', { class: 'tr-range', id: 'trRange', 'aria-live': 'polite' }),
        h('button', { class: 'btn btn-sm', type: 'button', id: 'trPrev', disabled: true, onclick: () => trPage(-1) }, icon('chevron-left'), 'Newer'),
        h('button', { class: 'btn btn-sm', type: 'button', id: 'trNext', disabled: true, onclick: () => trPage(1) }, 'Older', icon('chevron-right')))));
  $('#summaryView').after(sec);
  const scrim = h('div', { class: 'picker-scrim tr-scrim', id: 'trScrim', hidden: true });
  scrim.addEventListener('click', (e) => { if (e.target === e.currentTarget) trDismiss(); });
  scrim.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); trDismiss(); } });
  document.body.append(scrim);
}
function trApplyFilters() {
  const since = $('#trSince').value, until = $('#trUntil').value;
  if (since && until && since > until) { trError('“From” must be on or before “To”.'); $('#trSince').setAttribute('aria-invalid', 'true'); $('#trSince').focus(); return; }
  $('#trSince').removeAttribute('aria-invalid');
  TR.f = { since, until, operator: $('#trOperator').value, outcome: $('#trOutcome').value, checked: $('#trChecked').value };
  TR.cursors = [null]; TR.page = 0;
  loadTraining();
}
function trResetFilters() {
  for (const q of ['#trSince', '#trUntil', '#trOperator', '#trOutcome', '#trChecked']) $(q).value = '';
  trApplyFilters();
}
function trPage(d) {
  if (d > 0 && TR.list?.next_cursor) { TR.cursors[TR.page + 1] = TR.list.next_cursor; TR.page++; }
  else if (d < 0 && TR.page > 0) TR.page--;
  else return;
  loadTraining({ focus: d > 0 ? '#trNext' : '#trPrev' });
}
function trError(msg) { const e = $('#trError'); if (!e) return; e.hidden = !msg; e.textContent = msg || ''; }
async function loadTraining({ focus = null } = {}) {
  if (!TR.on) return;
  const seq = ++TR.seq;
  $('#trTable')?.setAttribute('aria-busy', 'true');
  try {
    const [sum, list] = await Promise.all([trFetch(`${TR_API}/summary?${trQuery()}`),
      trFetch(`${TR_API}/trajectories?${trQuery({ limit: TR.limit, cursor: TR.cursors[TR.page] ?? '' })}`)]);
    if (seq !== TR.seq || !TR.on) return;
    TR.sum = sum; TR.list = list;
    if (!TR.f.operator) TR.operators = sum.by_operator.map((o) => o.operator);
    trError('');
    renderTraining();
    if (focus && $(focus) && !$(focus).disabled) $(focus).focus();
    else if (focus) $('#trTitle')?.focus();
  } catch (e) {
    if (seq === TR.seq) trError(`Couldn’t load training data: ${e.message}`);
  } finally { if (seq === TR.seq) $('#trTable')?.removeAttribute('aria-busy'); }
}
function renderTraining() {
  const s = TR.sum, l = TR.list;
  if (!s || !l || !$('#trainingView')) return;
  $('#trKTraj').textContent = trNum(s.totals.trajectories);
  $('#trKSteps').textContent = trNum(s.totals.steps);
  $('#trKFrames').textContent = trNum(s.totals.frames);
  $('#trKSize').textContent = trBytes(s.totals.bytes.stored);
  $('#trKWeek').textContent = trNum(s.last_7_days.trajectories);
  $('#trKChecked').textContent = trNum(s.totals.labels_checked);
  const sel = $('#trOperator'), cur = TR.f.operator;
  const ops = [...new Set([...TR.operators, ...(cur ? [cur] : [])])];
  sel.replaceChildren(h('option', { value: '' }, 'All operators'), ...ops.map((o) => h('option', { value: o }, o)));
  sel.value = cur;
  const rows = l.trajectories.map((t) => h('tr', { 'data-tid': t.trajectory_id, role: 'row' },
    h('td', { class: 'tr-when', 'data-label': 'Started', role: 'cell' }, h('time', { datetime: t.started_at }, trUtc(t.started_at))),
    h('td', { class: 'tr-num', 'data-label': 'Duration', role: 'cell' }, t.duration_ms == null ? '–' : fmtDur(t.duration_ms)),
    h('td', { 'data-label': 'Operator', role: 'cell' }, h('code', { class: 'tr-op' }, t.operator)),
    h('td', { class: 'tr-num', 'data-label': 'Steps', role: 'cell' }, trNum(t.steps)),
    h('td', { 'data-label': 'Outcome', role: 'cell' }, h('span', { class: `tr-outcome tr-o-${t.outcome}` }, TR_OUTCOMES[t.outcome] ?? t.outcome)),
    h('td', { class: 'tr-instr', title: t.instruction || null, 'data-label': 'Instruction', role: 'cell' }, t.instruction ? truncate(t.instruction, 90) : h('span', { class: 'tr-none' }, 'Not inferred')),
    h('td', { 'data-label': 'Labels', role: 'cell' }, trCheckedMark(t.labels_checked)),
    h('td', { class: 'tr-acts', role: 'cell' },
      h('button', { class: 'btn btn-sm', type: 'button', 'aria-label': `Preview trajectory started ${trUtc(t.started_at)}`, onclick: (e) => trPreview(t.trajectory_id, e.currentTarget) }, icon('eye'), 'Preview'),
      h('button', { class: 'btn btn-sm tr-purge', type: 'button', 'aria-label': `Purge trajectory started ${trUtc(t.started_at)}`, onclick: (e) => trPurgeDialog(t, e.currentTarget) }, icon('x'), 'Purge'))));
  $('#trRows').replaceChildren(...(rows.length ? rows
    : [h('tr', { role: 'row' }, h('td', { class: 'tr-empty', colspan: '8', role: 'cell' }, s.totals.trajectories || TR.page ? 'No trajectories on this page.' : 'No trajectories match these filters.'))]));
  const from = TR.page * TR.limit;
  $('#trRange').textContent = l.total ? `${from + 1}–${from + l.trajectories.length} of ${trNum(l.total)}` : '0 trajectories';
  $('#trPrev').disabled = TR.page === 0;
  $('#trNext').disabled = !l.next_cursor;
}
const trCheckedMark = (yes) => h('span', { class: `tr-check${yes ? ' is-checked' : ''}` }, yes ? icon('check') : null, TR_CHECKED[yes ? 'yes' : 'no']);
const trRowButton = (tid) => (tid ? document.querySelector(`#trRows tr[data-tid="${CSS.escape(tid)}"] .tr-acts .btn`) : null);
// ---- dialogs: one at a time in #trScrim; focus moves in, Tab stays in, Escape / Close / the scrim close it and
// focus returns to what opened it
function trDialog({ title, sub = null, body, foot = null, cls = '' }) {
  if (!trDialogOpen()) TR.lastFocus = document.activeElement;
  if (cls !== 'tr-preview') TR.previewSeq++;        // a preview still on its way doesn't open over this one
  const scrim = $('#trScrim');
  const dlg = h('div', { class: `picker tr-dialog ${cls}`.trim(), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'trDlgTitle', 'aria-describedby': sub ? 'trDlgSub' : null },
    h('div', { class: 'picker-head' },
      h('div', {}, h('h2', { id: 'trDlgTitle' }, title), sub ? h('p', { id: 'trDlgSub' }, sub) : null),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', onclick: () => trDismiss() }, icon('x'))),
    h('div', { class: 'picker-body' }, body),
    foot ? h('div', { class: 'picker-foot tr-foot' }, foot) : null);
  scrim.replaceChildren(dlg);
  scrim.hidden = false; TR.hold = null;
  const shown = (x) => x.getClientRects().length && !x.closest('[hidden]');
  const first = dlg.querySelector('[data-autofocus]') ?? [...dlg.querySelectorAll(FOCUSABLE)].find((x) => shown(x) && !x.closest('.picker-head'));
  (first ?? dlg.querySelector('.icon-btn')).focus();
  return dlg;
}
function trClose({ restore = true } = {}) {
  const scrim = $('#trScrim');
  if (!scrim || scrim.hidden) return;
  const tid = TR.open;
  TR.previewSeq++;                                 // whatever was still loading for it, or to open after it, is dropped
  scrim.hidden = true; scrim.replaceChildren(); TR.open = null; TR.lab = null; TR.hold = null;
  const back = TR.lastFocus; TR.lastFocus = null;
  if (restore) (back?.isConnected ? back : trRowButton(tid) ?? $('#trTitle'))?.focus();   // (the list may have been drawn again)
}
// the user closes the dialog (Escape, Close, the scrim): text typed and not saved holds it open
function trDismiss() { if (!TR.hold?.()) trClose(); }
// ---- preview: header facts, the task labels, then each step with its before / after screenshots (the action point marked)
// from: the preview it takes over from (the next unchecked one, or the same one again): that stays open until this one is here
async function trPreview(tid, opener, { from = null } = {}) {
  const seq = ++TR.previewSeq;                     // the latest Preview asked for: a slower earlier answer never opens over it
  if (!from) TR.lastFocus = opener ?? document.activeElement;
  let j;
  try { j = await trFetch(`${TR_API}/trajectories/${encodeURIComponent(tid)}?limit=50`); } catch (e) {
    if (seq !== TR.previewSeq) return;
    if (from) TR.previewSeq = from.seq;             // nothing newer was asked for: the open one goes on
    toast(`Couldn’t open the trajectory: ${e.message}`);
    return;
  }
  if (seq !== TR.previewSeq || !TR.on || (from && TR.open !== from.tid)) return;
  if (from && from.tid !== tid) TR.lastFocus = null;   // closing goes back to the row of the one that shows
  const t = j.trajectory, frames = new Map(j.frames.map((f) => [f.frame, f]));
  const facts = [['Operator', h('code', { class: 'tr-op' }, t.operator)], ['Started', trUtc(t.started_at)], ['Ended', trUtc(t.ended_at)], ['Steps', trNum(j.total_steps)],
    ['Outcome', TR_OUTCOMES[t.outcome] ?? t.outcome], ['Source', t.source ?? '–'], ['Region', t.region ?? '–']];
  const list = h('ol', { class: 'tr-steps', 'aria-label': 'Steps' });
  const more = h('button', { class: 'btn btn-sm', type: 'button', hidden: j.next_offset == null }, 'Show more steps');
  let next = j.next_offset;
  const add = (steps) => list.append(...steps.map((s) => trStep(s, frames, tid)));
  add(j.steps);
  more.addEventListener('click', async () => {
    if (more.disabled) return;
    more.disabled = true;                          // one page at a time: a second click while it loads adds nothing twice
    try {
      const n = await trFetch(`${TR_API}/trajectories/${encodeURIComponent(tid)}?offset=${next}&limit=50`);
      if (seq !== TR.previewSeq || TR.open !== tid) return;   // closed, or another preview opened meanwhile
      const firstNew = list.children.length;
      add(n.steps); next = n.next_offset; more.hidden = next == null;
      list.children[firstNew]?.focus();
    } catch (e) { if (seq === TR.previewSeq) toast(`Couldn’t load more steps: ${e.message}`); }
    finally { more.disabled = false; }
  });
  const lab = { tid, seq, version: j.version, pos: j.seq, t, editing: false, busy: false,
    root: h('section', { class: 'tr-labels', id: 'trLabels', 'aria-labelledby': 'trLabTitle' }),
    say: h('span', { class: 'pick-count', id: 'trNextMsg', role: 'status' }),
    next: h('button', { class: 'btn', type: 'button', id: 'trNextUnchecked', onclick: () => trNextUnchecked(lab) }, 'Next unchecked', icon('chevron-right')) };
  trLabels(lab);
  TR.open = tid; TR.lab = lab;
  trDialog({ title: 'Trajectory', sub: `${tid} · ${t.schema}`, cls: 'tr-preview',
    body: [h('dl', { class: 'tr-facts' }, facts.map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, v)))), lab.root, list, more],
    foot: [lab.say, h('button', { class: 'btn', type: 'button', onclick: () => trDismiss() }, 'Close'), lab.next] });
  TR.hold = () => trLabelsHold(lab);
}
// ---- task labels: what the AI model suggested at Stop, for a training admin to confirm or correct. The focus starts on
// the heading, not on "Looks good": a held or repeated Enter must never confirm something nobody read.
const trRange = (e) => (e.start_step === e.end_step ? `Step ${e.start_step + 1}` : `Steps ${e.start_step + 1}–${e.end_step + 1}`);
const trLabHere = (lab) => TR.on && lab.seq === TR.previewSeq && TR.open === lab.tid;
const trLabList = (rows) => h('dl', { class: 'tr-lab-list' }, rows.map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, v ?? h('span', { class: 'tr-none' }, 'No suggestion')))));
function trLabels(lab, { focus = null } = {}) {
  const t = lab.t, eps = Array.isArray(t.episodes) ? t.episodes : [], checked = t.labels_checked === true, any = !!t.instruction || eps.length > 0;
  const state = checked ? h('span', { class: 'tr-check is-checked' }, icon('check'), `Checked, ${t.labels_edited ? 'edited' : 'unchanged'}`)
    : h('span', { class: 'tr-check' }, any ? icon('sparkle') : null, any ? 'AI-suggested, not checked' : 'No AI suggestion, not checked');
  const head = h('div', { class: 'tr-lab-head' }, h('h3', { id: 'trLabTitle', class: 'tr-title', tabindex: '-1', 'data-autofocus': '' }, 'Task labels'), state,
    checked ? h('time', { class: 'tr-lab-when', datetime: t.labels_checked_at }, trUtc(t.labels_checked_at)) : null);
  lab.err = h('div', { class: 'tr-lab-err', id: 'trLabErr', role: 'alert' });
  lab.next.hidden = lab.editing;
  lab.next.classList.toggle('btn-primary', checked);        // one main action at a time: check this one, then go on
  if (lab.editing) lab.root.replaceChildren(head, trLabelsForm(lab, eps));
  else {
    const was = t.labels_original, diff = !was ? [] : [...(was.instruction !== t.instruction ? [['Whole task', was.instruction]] : []),
      ...eps.map((e, i) => [trRange(e), was.episodes?.[i]?.instruction, e.instruction]).filter(([, a, b]) => a !== b)];
    lab.root.replaceChildren(...[head,
      any ? trLabList([['Whole task', t.instruction], ...eps.map((e) => [trRange(e), e.instruction])])
        : h('p', { class: 'tr-lab-note' }, 'The AI model suggested no task: it was off or didn’t answer when this recording stopped.'),
      any && !t.instruction ? h('p', { class: 'tr-lab-note' }, 'Add the whole task to check these labels.') : null,
      diff.length ? h('details', { class: 'tr-lab-was' }, h('summary', {}, 'The AI’s original text'), trLabList(diff)) : null,
      h('div', { class: 'tr-lab-acts' },
        t.instruction && !checked ? h('button', { class: 'btn btn-sm btn-primary', type: 'button', id: 'trLabGood', onclick: () => trSaveLabels(lab, { instruction: t.instruction, episodes: eps }) }, icon('check'), 'Looks good') : null,
        h('button', { class: 'btn btn-sm', type: 'button', id: 'trLabEdit', onclick: () => { if (lab.busy) return; lab.editing = true; trLabels(lab, { focus: '#trLabTask' }); } }, any ? 'Edit' : 'Write the task')),
      lab.err].filter(Boolean));
  }
  if (focus) $(focus)?.focus();
}
function trLabelsForm(lab, eps) {
  const box = (id, label, value) => {
    const area = h('textarea', { id, rows: '2', maxlength: '300', required: true, 'aria-describedby': 'trLabHint' });
    area.value = value ?? ''; area.defaultValue = area.value;
    area.addEventListener('input', () => area.removeAttribute('aria-invalid'));
    return [area, h('div', { class: 'field' }, h('label', { for: id }, label), area)];
  };
  const [task, taskField] = box('trLabTask', 'Whole task', lab.t.instruction);
  const parts = eps.map((e, i) => box(`trLabPart${i}`, trRange(e), e.instruction));
  lab.areas = [task, ...parts.map(([a]) => a)];
  return h('form', { class: 'tr-lab-form', novalidate: true, onsubmit: (e) => {
    e.preventDefault();
    if (lab.busy) return;
    const empty = lab.areas.filter((a) => !a.value.trim());
    for (const a of empty) a.setAttribute('aria-invalid', 'true');
    if (empty.length) { trLabelsError(lab, 'Every label needs a text.'); empty[0].focus(); return; }
    const now = (a, was) => (a.value === a.defaultValue && was ? was : a.value);      // untouched: exactly as stored (a textarea rewrites line ends)
    trSaveLabels(lab, { instruction: now(task, lab.t.instruction), episodes: eps.map((x, i) => ({ ...x, instruction: now(parts[i][0], x.instruction) })) });
  } }, taskField, parts.map(([, f]) => f),
  h('p', { class: 'field-hint', id: 'trLabHint' }, 'At most 300 characters each. Keys and passwords are redacted when you save. The step ranges can’t change.'),
  lab.err,
  h('div', { class: 'tr-lab-acts' }, h('button', { class: 'btn btn-sm btn-primary', type: 'submit', id: 'trLabSave' }, 'Save labels'),
    h('button', { class: 'btn btn-sm', type: 'button', id: 'trLabCancel', onclick: () => { if (!lab.busy) trLabelsView(lab); } }, 'Cancel')));
}
function trLabelsView(lab) { lab.editing = false; trLabels(lab, { focus: '#trLabEdit' }); }
const trLabelsDirty = (lab) => lab.editing && lab.areas.some((a) => a.value !== a.defaultValue);
function trLabelsHold(lab) {
  if (!lab.editing) return false;
  if (trLabelsDirty(lab)) trLabelsError(lab, lab.busy ? 'Still saving.' : 'Your changes aren’t saved: save them, or cancel to discard them.');
  else if (!lab.busy) trLabelsView(lab);
  return true;
}
function trLabelsError(lab, msg, { reload = false } = {}) {
  lab.err.replaceChildren(...(msg ? [h('p', { class: 'tr-error' }, msg)] : []),
    ...(reload ? [h('button', { class: 'btn btn-sm', type: 'button', id: 'trLabReload', onclick: () => trPreview(lab.tid, null, { from: lab }) }, icon('refresh'), 'Reload')] : []));
}
function trLabelsBusy(lab, on) {                   // (aria-disabled, not disabled: the focus stays on the button pressed)
  lab.busy = on;
  lab.root.setAttribute('aria-busy', String(on));
  for (const b of [...lab.root.querySelectorAll('.tr-lab-acts .btn'), lab.next]) { if (on) b.setAttribute('aria-disabled', 'true'); else b.removeAttribute('aria-disabled'); }
}
const trLabelsChanged = (lab, msg) => trLabelsError(lab, `${msg}${trLabelsDirty(lab) ? ' Copy what you typed if you need it, then reload.' : ' Reload to see it as it is now.'}`, { reload: true });
async function trSaveLabels(lab, { instruction, episodes }) {
  if (lab.busy) return;                            // a double click saves once
  trLabelsError(lab, ''); lab.say.textContent = '';
  trLabelsBusy(lab, true);
  let r = null, err = null;
  try {
    r = await trFetch(`${TR_API}/trajectories/${encodeURIComponent(lab.tid)}/labels`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' },
      body: JSON.stringify({ version: lab.version, instruction, episodes: episodes.map((e) => ({ start_step: e.start_step, end_step: e.end_step, instruction: e.instruction })) }) });
  } catch (e) { err = e; }
  trLabelsBusy(lab, false);
  if (r || err.status === 404) trReloadSoon();
  if (!trLabHere(lab)) { if (err) toast(`Couldn’t save the labels: ${err.message}`); return; }   // closed meanwhile
  if (err?.status === 404) { trClose(); toast('This trajectory was purged: its labels weren’t saved.', 4500); return; }
  if (err?.status === 409) { trLabelsChanged(lab, 'This recording was changed since you opened it: nothing was saved.'); $('#trLabReload')?.focus(); return; }
  if (err) { trLabelsError(lab, `Couldn’t save the labels: ${err.message}. Try again.`); return; }   // (what was typed stays)
  Object.assign(lab, { version: r.version, t: r.trajectory, editing: false });
  trLabels(lab, { focus: null });
  lab.next.focus();
  announce(r.trajectory.labels_edited ? 'Labels saved and checked.' : 'Labels checked.');
}
// the next one down the list (these filters) whose labels nobody checked yet, then from the top again
async function trNextUnchecked(lab) {
  if (lab.busy || lab.editing) return;
  trLabelsBusy(lab, true);
  lab.say.textContent = 'Looking for the next one…';
  try {
    let found = null;
    for (const cursor of [lab.pos, '']) {
      const l = await trFetch(`${TR_API}/trajectories?${trQuery({ checked: 'no', limit: 2, cursor })}`);
      found = l.trajectories.find((x) => x.trajectory_id !== lab.tid);
      if (found || !trLabHere(lab)) break;
    }
    if (!trLabHere(lab)) return;
    lab.say.textContent = found ? '' : 'No other unchecked labels with these filters.';
    if (found) await trPreview(found.trajectory_id, null, { from: lab });
  } catch (e) { lab.say.textContent = `Couldn’t look for the next one: ${e.message}`; }
  finally { trLabelsBusy(lab, false); }
}
function trStep(s, frames, tid) {
  const a = s.action ?? {}, o = s.observation ?? {};
  const pt = a.point ?? (a.bbox ? [(a.bbox[0] + a.bbox[2]) / 2, (a.bbox[1] + a.bbox[3]) / 2] : null);
  const shot = (n, label, mark) => {
    const f = n == null ? null : frames.get(n);
    if (!f?.image_url) return h('figure', { class: 'tr-shot' }, h('div', { class: 'tr-noimg' }, 'No screenshot kept'), h('figcaption', {}, label));
    return h('figure', { class: 'tr-shot' },
      h('div', { class: 'tr-img' }, h('img', { src: f.image_url, alt: `${label}: screen ${n} of the trajectory`, loading: 'lazy', width: f.w ?? null, height: f.h ?? null }),
        mark && pt ? h('span', { class: 'tr-marker', style: `left:${pt[0] / 10}%;top:${pt[1] / 10}%`, role: 'img', 'aria-label': `Action point at ${pt[0]}, ${pt[1]} of 1000` }) : null),
      h('figcaption', {}, label));
  };
  const what = [a.target && `“${a.target}”`, a.role && `(${a.role})`, a.text && `typed “${a.text}”`, a.keys && `keys ${a.keys.join(' + ')}`,
    a.scroll && `scrolled ${a.scroll.dx}, ${a.scroll.dy}`, a.duration_ms && `${Math.round(a.duration_ms / 1000)} s`].filter(Boolean).join(' ');
  return h('li', { class: 'tr-step', tabindex: '-1' },
    h('div', { class: 'tr-step-head' }, h('span', { class: 'tr-step-n' }, `Step ${s.step + 1}`), h('span', { class: 'tr-act' }, a.type ?? '?'), h('span', { class: 'tr-what' }, what),
      h('span', { class: 'tr-app' }, [o.app, o.window].filter(Boolean).join(' · '))),
    s.thought ? h('p', { class: 'tr-thought' }, `Reason: ${s.thought}`) : null,
    h('div', { class: 'tr-shots' }, shot(o.frame_before, 'Before', true), shot(o.frame_after, 'After', false)));
}
// ---- export: format and screenshots; the estimate comes from the server (dry run); the browser downloads the stream
function trExportDialog() {
  const radio = (name, value, label, hint, checked) => h('label', { class: 'tr-radio' }, h('input', { type: 'radio', name, value, checked }),
    h('span', {}, h('strong', {}, label), h('small', {}, hint)));
  const est = h('p', { class: 'tr-estimate', id: 'trEstimate', 'aria-live': 'polite' }, 'Estimating…');
  const filt = [TR.f.since && `from ${TR.f.since}`, TR.f.until && `to ${TR.f.until}`, TR.f.operator && `operator ${TR.f.operator}`, TR.f.outcome && `outcome ${TR_OUTCOMES[TR.f.outcome]}`,
    TR.f.checked && `labels ${TR_CHECKED[TR.f.checked].toLowerCase()}`].filter(Boolean);
  const idBox = TR.identity ? h('label', { class: 'set-check tr-identity' }, h('input', { type: 'checkbox', id: 'trIdentity' }),
    h('span', {}, 'Include identities (operator sub, name and session id). Audited: only with a recorded need.')) : null;
  const dlg = trDialog({ title: 'Export training data', sub: `${filt.length ? `Filtered: ${filt.join(', ')}` : 'Everything'}. A gzip JSON Lines file; its last line says where to resume if it stops early.`, cls: 'tr-export',
    body: [
      h('fieldset', { class: 'set-group' }, h('legend', {}, 'Format'),
        radio('trFormat', 'raw', 'Raw trajectories', 'al-trajectory/1 records as stored: header, frames, steps.', true),
        radio('trFormat', 'chat', 'Chat fine-tuning', 'One OpenAI-compatible chat example per step, with the action as a tool call.', false)),
      h('fieldset', { class: 'set-group' }, h('legend', {}, 'Screenshots'),
        radio('trFrames', 'none', 'None', 'Text only (screen text, actions, reasons).', true),
        radio('trFrames', 'refs', 'Links', 'Links to this server: open them signed in as a training admin.', false),
        radio('trFrames', 'inline', 'Embedded', 'Each image in the file (base64): much larger.', false)),
      idBox, est],
    foot: [h('span', { class: 'pick-count' }), h('button', { class: 'btn', type: 'button', onclick: () => trClose() }, 'Cancel'),
      h('button', { class: 'btn btn-primary', type: 'button', id: 'trExportGo' }, icon('download'), 'Export')] });
  const opts = () => ({ format: dlg.querySelector('input[name=trFormat]:checked').value, frames: dlg.querySelector('input[name=trFrames]:checked').value,
    identity: $('#trIdentity')?.checked ? 'true' : '' });
  let n = 0;
  const estimate = async () => {
    const me = ++n, o = opts();
    est.textContent = 'Estimating…';
    try {
      const r = await trFetch(`${TR_API}/export?${trQuery({ format: o.format, frames: o.frames, dry_run: 1 })}`);
      if (me !== n) return;
      est.textContent = `${trNum(r.trajectories)} trajectories, about ${trBytes(r.estimated_bytes)} before compression${o.format === 'chat' ? ' (chat lines repeat the prompt per step: expect more)' : ''}.`
        + (r.over_max ? ` Over the ${trBytes(r.max_bytes)} limit of one export: it stops there and gives a resume point.` : '');
    } catch (e) { if (me === n) est.textContent = `Couldn’t estimate: ${e.message}`; }
  };
  dlg.addEventListener('change', estimate);
  estimate();
  $('#trExportGo').addEventListener('click', () => {
    const o = opts();
    const a = h('a', { href: `${TR_API}/export?${trQuery({ format: o.format, frames: o.frames, identity: o.identity })}`, download: '', hidden: true });
    document.body.append(a); a.click(); a.remove();
    trClose();
    toast(`Export started (${o.format === 'chat' ? 'chat fine-tuning' : 'raw trajectories'}): your browser saves the file.`, 4500);
  });
}
// ---- purge one: says what goes; Cancel has the focus
function trPurgeDialog(t, opener) {
  TR.lastFocus = opener ?? document.activeElement;
  const go = h('button', { class: 'btn btn-danger', type: 'button' }, 'Purge permanently');
  const dlg = trDialog({ title: 'Purge this trajectory?', sub: `${t.trajectory_id} · started ${trUtc(t.started_at)} · ${t.operator}`, cls: 'tr-confirm',
    body: h('p', { class: 'tr-warn' }, `This deletes the trajectory, its ${trNum(t.images ?? t.frames ?? 0)} screenshots and every stored copy (database and object storage). It can’t be undone.`),
    foot: [h('span', { class: 'pick-count' }), h('button', { class: 'btn', type: 'button', 'data-autofocus': '', onclick: () => trClose() }, 'Cancel'), go] });
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const r = await trFetch(`${TR_API}/trajectories/${encodeURIComponent(t.trajectory_id)}`, { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } });
      const here = dlg.isConnected;                  // (closed meanwhile, and maybe another opened: that one is left alone)
      if (here) trClose({ restore: false });
      toast(`Purged: ${trNum(r.purged.trajectories)} trajectory, ${trNum(r.purged.frames)} screenshots.`, 4500);
      await loadTraining(here ? { focus: '#trTitle' } : {});
    } catch (e) { go.disabled = false; toast(`Couldn’t purge: ${e.message}`); }
  });
}
// ---- privacy purge: by operator (pseudonym or sub) or by session; a reason and a typed confirmation are required
function trPrivacyDialog() {
  const by = h('select', { class: 'select', id: 'trPBy' }, h('option', { value: 'operator' }, 'Operator pseudonym (op-…)'), h('option', { value: 'operator_sub' }, 'Operator sign-in id (sub)'),
    h('option', { value: 'session_id' }, 'Session id'));
  const val = h('input', { type: 'text', id: 'trPVal', autocomplete: 'off', spellcheck: 'false', list: 'trPOps', required: true, 'aria-describedby': 'trPValHint' });
  const reason = h('textarea', { id: 'trPReason', rows: '3', maxlength: '500', required: true, 'aria-describedby': 'trPReasonHint' });
  const confirm = h('input', { type: 'text', id: 'trPConfirm', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'trPConfirmHint' });
  const go = h('button', { class: 'btn btn-danger', type: 'button', id: 'trPGo', disabled: true }, 'Purge permanently');
  const err = h('p', { class: 'tr-error', id: 'trPErr', role: 'alert', hidden: true });
  const count = h('span', { class: 'field-hint', id: 'trPReasonHint' }, 'Required: why (a ticket or request reference). 0 / 500');
  const dlg = trDialog({ title: 'Privacy purge', sub: 'Deletes every trajectory, screenshot and stored copy of one operator or one session, at once. It can’t be undone and it is audited.', cls: 'tr-privacy',
    body: [h('div', { class: 'field' }, h('label', { for: 'trPBy' }, 'Purge by'), by),
      h('div', { class: 'field' }, h('label', { for: 'trPVal' }, 'Operator or session'), val, h('datalist', { id: 'trPOps' }, TR.operators.map((o) => h('option', { value: o }))),
        h('span', { class: 'field-hint', id: 'trPValHint' }, 'Exactly as it appears: op- and 16 characters, the sign-in id, or the session id.')),
      h('div', { class: 'field' }, h('label', { for: 'trPReason' }, 'Reason'), reason, count),
      h('div', { class: 'field' }, h('label', { for: 'trPConfirm' }, 'Type PURGE to confirm'), confirm, h('span', { class: 'field-hint', id: 'trPConfirmHint' }, 'In capitals.')),
      err],
    foot: [h('span', { class: 'pick-count' }), h('button', { class: 'btn', type: 'button', onclick: () => trClose() }, 'Cancel'), go] });
  const check = () => {
    count.textContent = `Required: why (a ticket or request reference). ${reason.value.trim().length} / 500`;
    go.disabled = !(val.value.trim() && reason.value.trim() && confirm.value === 'PURGE');
  };
  for (const x of [by, val, reason, confirm]) x.addEventListener('input', check);
  go.addEventListener('click', async () => {
    if (go.disabled) return;
    go.disabled = true; err.hidden = true;
    try {
      const ask = { [by.value]: val.value.trim(), reason: reason.value.trim() };
      const post = (more) => trFetch(`${TR_API}/purge`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify({ ...ask, ...more }) });
      const p = (await post({})).purged;
      // object storage is scanned in parts (copies only it still holds): continue until the server says it is complete
      let scan = p.object_scan, rounds = 0;
      if (scan && !scan.complete) go.textContent = 'Purging…';
      while (scan && !scan.complete && scan.next && rounds++ < 200) {
        const q = (await post({ continue_after: scan.next })).purged;
        for (const k of ['objects', 'object_only_trajectories', 'failed']) p[k] += q[k];
        scan = q.object_scan;
      }
      const here = dlg.isConnected;
      if (here) trClose({ restore: false });
      const n = p.trajectories + p.object_only_trajectories;
      toast(`${n ? `Purged ${trNum(n)} trajectories and ${trNum(p.frames)} screenshots.` : 'Nothing matched: nothing was purged.'}${scan && !scan.complete ? ' Object storage was not fully checked: run the same purge again to finish.' : ''}`, 6000);
      if (here) $('#trPrivacy').focus();
      await loadTraining();
    } catch (e) { go.textContent = 'Purge permanently'; err.textContent = e.message; err.hidden = false; check(); }
  });
}
// live: a training admin purged something or checked labels (here or in another tab): refresh what shows; an open preview
// of a purged trajectory closes, one whose labels someone else just saved says so (what is typed there stays)
function trainingChanged(data) {
  if (!TR.on) return;
  let j = null; try { j = JSON.parse(data); } catch { return; }
  const ids = Array.isArray(j?.trajectories) ? j.trajectories.filter((x) => typeof x === 'string') : [];
  if (TR.open && ids.includes(TR.open)) { trClose(); announce('This trajectory was purged.'); toast('This trajectory was purged.'); }
  const c = j?.action === 'labels_checked' ? j.checked : null, lab = TR.lab;
  if (c && lab && c.id === lab.tid && c.version > lab.version && !lab.busy && trLabHere(lab)) trLabelsChanged(lab, 'Someone else just checked these labels.');
  trReloadSoon();
}
function trReloadSoon() {
  if (S.view !== 'training') return;
  clearTimeout(TR.reloadT);
  TR.reloadT = setTimeout(() => loadTraining(), 300);
}

// ------------------------------------------------------------------ live push (GET /api/stream)
// The server tells every open tab when a session it can read was deleted or changed. Without the stream (blocked,
// over the per-person limit, signed out) the page falls back to polling: the Sessions list notices rows that went,
// and an open session is checked every few seconds (a 404 clears it). Tabs of this browser also tell each other.
const LIVE = {
  es: null, ok: false, wait: 1000, timer: null,
  bc: 'BroadcastChannel' in window ? new BroadcastChannel('activity-log') : null,
  start() {
    if (!('EventSource' in window) || this.es) return;
    clearTimeout(this.timer);
    const es = this.es = new EventSource('/api/stream');
    es.addEventListener('open', () => { this.ok = true; this.wait = 1000; });
    es.addEventListener('session.deleted', (e) => { const id = liveId(e.data); if (id) sessionGone(id, { why: 'remote' }); });
    es.addEventListener('session.changed', (e) => { const id = liveId(e.data); if (id) sessionChanged(id); });
    es.addEventListener('training.changed', (e) => trainingChanged(e.data));     // sent to training admins only
    es.addEventListener('error', () => {
      this.ok = false;
      if (es.readyState !== EventSource.CLOSED) return;              // the browser reconnects by itself
      es.close(); this.es = null;                                    // refused (401, 429, 5xx): try again later, backing off
      this.timer = setTimeout(() => this.start(), this.wait);
      this.wait = Math.min(this.wait * 2, 60_000);
    });
  },
  tell(id) { try { this.bc?.postMessage({ type: 'session.deleted', id }); } catch { /* channel closed */ } },
};
LIVE.bc?.addEventListener('message', (e) => { const id = e.data?.type === 'session.deleted' ? liveId(JSON.stringify({ id: e.data.id })) : null; if (id) sessionGone(id, { why: 'remote' }); });
function liveId(data) {
  try { const j = JSON.parse(data); return typeof j?.id === 'string' && /^[\w-]{1,80}$/.test(j.id) ? j.id : null; } catch { return null; }
}
// renamed, shared or unshared, finished, or new: the list, and the open session's banner (a 404 now = we lost it)
function sessionChanged(id) {
  if (GONE.has(id)) return;
  if (S.view === 'sessions' && !SS.renaming && !SS.shareOpen) loadSessions();
  if (S.openSession !== id) return;
  api(`/api/sessions/${id}`).then((s) => {
    if (S.openSession !== id) return;
    for (const x of [S.sessionMeta, ...(S.actions?.loaded ?? [])]) if (x?.id === id) { x.name = s.name; x.access = s.access; }
    if (S.mode === 'session') setBanner();
    renderSessionBanner();
  }).catch(() => {});
}

// ------------------------------------------------------------------ installable app (PWA)
if (location.protocol.startsWith('http') && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/pwa-sw.js').catch(() => {});
  let installEvt = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('#installBtn').hidden = false; });   // data-needs=install_app also applies
  window.addEventListener('appinstalled', () => { installEvt = null; $('#installBtn').hidden = true; toast('Installed. Open Activity Log from the Start menu or taskbar.', 4500); });
  $('#installBtn').addEventListener('click', async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice.catch(() => {}); installEvt = null; $('#installBtn').hidden = true; });
}

// ------------------------------------------------------------------ boot
{ const q = new URLSearchParams(location.search).get('view'); if (q) localStorage.setItem('sp.view', q); }
// (Training data only exists once the status says this person is a training admin: it is chosen then)
const cameTo = localStorage.getItem('sp.view');
S.view = ['actions', 'sessions', 'engagement', 'summary'].includes(cameTo) ? cameTo : 'timeline';
setView(S.view, { load: false });       // what shows now; what's in it once the status says what's recording
if (cameTo === 'training') { TR.wanted = true; localStorage.setItem('sp.view', cameTo); }      // (until a status has arrived: refreshStatus)
refreshStatus().then(() => {
  loadInitial();                         // (loads Actions too)
  if (S.view === 'sessions') loadSessions();
  if (S.view === 'engagement' || S.view === 'summary') loadEngagement();
});
setInterval(() => { if (S.view === 'actions' && S.mode === 'live' && !S.openSession && !document.hidden) loadActions(); }, 5000);
setTimeout(() => LIVE.start(), 1000);
// no live stream: check the open session is still there (net() clears it on a 404)
setInterval(() => { if (!LIVE.ok && S.openSession && !document.hidden) net(`/api/sessions/${S.openSession}`, { method: 'HEAD' }).catch(() => {}); }, 5000);
// Sessions: every 10 s, every 3.5 s while a session is still being finished after Stop (its badge, count and actions change)
let sessTick = 0;
setInterval(() => {
  sessTick++;
  if (S.view !== 'sessions' || SS.renaming || SS.shareOpen || document.hidden) return;
  if (sessTick % 3 === 0 || procList().length || SS.list.some((s) => s.processing)) loadSessions();
}, 3500);
setInterval(() => { if ((S.view === 'engagement' || S.view === 'summary') && !document.hidden && (EG.data?.building || EG.data?.recording)) loadEngagement(); }, 5000);
setInterval(poll, 3000);
setInterval(procTick, 1000);
setInterval(() => refreshStatus({ poll: true }), 4000);
setInterval(() => { if (S.mode === 'live' && !S.pending && !inHand()) document.querySelectorAll('.s-title .badge-live').length && render(); }, 30_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { refreshStatus({ poll: true }); poll(); } });
