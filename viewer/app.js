'use strict';
// Activity log UI. Talks only to sp-viewer.mjs (same origin). All user data is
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
const api = async (path, opts) => {
  const r = await fetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
  return j;
};
// Feed pages: the server says how far back its answer really reaches (X-Feed-More-Before) when
// older data exists. In focus mode the list itself can be short even though there is more.
const feedApi = async (path) => {
  const r = await fetch(path);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
  const more = r.headers.get('X-Feed-More-Before');
  S.cursor = more ? new Date(more) : null;
  return j;
};
const post = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: JSON.stringify(body) });

function toast(msg, ms_ = 2600) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms_);
}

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
const S = {
  mode: 'live',            // live | day | search
  day: null,               // yyyy-mm-dd for day mode
  query: '',               // server-side search (search mode)
  filter: '',              // instant client-side filter
  app: new URLSearchParams(location.search).get('app') || localStorage.getItem('sp.app') || null,   // app filter (friendly name), sticky
  kinds: new Set(['saw', 'voice', 'typed', 'nav', 'act']),
  events: new Map(),       // id -> event
  newest: null, oldest: null, rangeStart: null,
  canLoadMore: true,
  pending: 0,              // live events buffered while scrolled down
  collapsed: new Set(), expanded: new Set(),
  status: null,
  captures: [],            // visible screen captures, chronological (for drawer prev/next)
  detailIdx: -1,
  sawTyping: false,
  loading: false,
};
const PAGE = 400;
const GAP_MS = 5 * 60_000;

// ------------------------------------------------------------------ data loading
function ingest(list) {
  let added = 0;
  for (const ev of list) {
    if (S.events.has(ev.id)) continue;
    S.events.set(ev.id, ev); added++;
    if (ev.kind === 'input' && /^(text|key|keypress|keyboard|type|typing|text_input|clipboard|copy|paste)$/i.test(ev.action || '')) S.sawTyping = true;
    if (!S.newest || ms(ev.time) > ms(S.newest)) S.newest = ev.time;
    if (!S.oldest || ms(ev.time) < ms(S.oldest)) S.oldest = ev.time;
  }
  return added;
}

function resetData() {
  S.events.clear(); S.newest = S.oldest = null; S.canLoadMore = true; S.pending = 0;
  S.collapsed.clear(); S.expanded.clear(); $('#newPill').hidden = true;
}

function dayBounds(d) {
  const start = new Date(`${d}T00:00:00`), end = new Date(start.getTime() + 864e5);
  return [start, end > new Date() ? new Date() : end];
}

async function loadInitial() {
  if (S.mode === 'session') return loadSessionTimeline();
  resetData(); S.loading = true; renderSkeleton();
  let qs;
  if (S.mode === 'live') { S.rangeStart = new Date(Date.now() - 60 * 60_000); qs = `start=${S.rangeStart.toISOString()}`; }
  else if (S.mode === 'day') { const [a, b] = dayBounds(S.day); S.rangeStart = a; qs = `start=${a.toISOString()}&end=${b.toISOString()}`; }
  else { S.rangeStart = new Date(Date.now() - 7 * 864e5); qs = `start=${S.rangeStart.toISOString()}&q=${encodeURIComponent(S.query)}`; }
  try {
    const list = await feedApi(`/api/feed?${qs}&limit=${PAGE}`);
    ingest(list);
    S.canLoadMore = S.mode === 'live' || !!S.cursor;
    setBanner(null);
  } catch (e) { setBanner(e.message, true); }
  S.loading = false; render();
  if (S.view === 'actions') loadActions();
}

async function loadEarlier() {
  if (!S.oldest && !S.cursor) return;
  const btn = $('#moreBtn'); btn.disabled = true; btn.textContent = 'Loading…';
  const end = new Date(Math.min(S.oldest ? ms(S.oldest) : Infinity, S.cursor ? +S.cursor : Infinity) - 1);
  const floor = S.mode === 'day' ? S.rangeStart : S.mode === 'search' ? S.rangeStart : new Date(end - 6 * 3600_000);
  try {
    const q = S.mode === 'search' ? `&q=${encodeURIComponent(S.query)}` : '';
    const list = await feedApi(`/api/feed?start=${floor.toISOString()}&end=${end.toISOString()}&limit=${PAGE}${q}`);
    const added = ingest(list);
    const serverHasMore = !!S.cursor;
    if (S.mode === 'live') { S.rangeStart = floor; if (!S.cursor) S.cursor = floor; }   // next click: the 6 h before
    S.canLoadMore = serverHasMore || (S.mode === 'live' && added > 0);
    if (!added) toast(S.mode === 'live' ? 'Nothing earlier in the 6 hours before that.' : 'That’s everything in this range.');
  } catch (e) { toast(e.message); }
  btn.disabled = false; render();
}

async function poll() {
  if (S.mode !== 'live' || S.loading || document.hidden) return;
  try {
    const list = await api(`/api/feed?${S.newest ? `since=${encodeURIComponent(S.newest)}` : `start=${S.rangeStart.toISOString()}`}&limit=${PAGE}`);
    const added = ingest(list);
    if (!added) return;
    if (window.scrollY > 250) { S.pending += added; $('#newCount').textContent = S.pending; $('#newPill').hidden = false; return; }
    render();
  } catch { /* status pill reports connectivity */ }
}

// ------------------------------------------------------------------ status / recording control
async function refreshStatus() {
  let st;
  try { st = await api('/api/status'); } catch { st = { reachable: false, recording: false, viewerDown: true }; }
  S.status = st;
  applyFlavour(st.features);
  renderRecControl();
  $('#askBtn').title = 'Ask the local AI about your activity (A)';
  $('#askModel').textContent = 'Answers come from your local model; nothing leaves this PC.';
  renderModelBar();
  if (!S.events.size && !S.loading) render();      // refresh empty-state wording
}

// ---- local AI model (Ollama) ----------------------------------------------
let asking = false;
let modelAction = null;                     // 'start' | 'stop' while in flight (this tab)
function renderModelBar() {
  const st = S.status ?? {}, bar = $('#modelBar'), btn = $('#modelBtn'), txt = $('#modelText');
  const busy = modelAction ?? (st.ollama_busy === 'starting' ? 'start' : st.ollama_busy === 'stopping' ? 'stop' : null);
  const can = st.can_control !== false && !st.viewerDown;
  if (busy) {
    bar.dataset.state = 'busy';
    txt.replaceChildren(busy === 'start' ? 'Starting the local AI model…' : 'Stopping the local AI model…');
    btn.hidden = true;
  } else if (st.ollama) {
    bar.dataset.state = 'on';
    txt.replaceChildren('Local AI model is running', h('small', {}, 'Uses up to ~22 GB of GPU memory while answering. Stop it before gaming.'));
    btn.hidden = !can; btn.textContent = 'Stop';
  } else {
    bar.dataset.state = 'off';
    txt.replaceChildren('Local AI model is off', h('small', {}, 'Starting it uses up to ~22 GB of GPU memory. It runs only on this PC.'));
    btn.hidden = !can; btn.textContent = 'Start';
  }
  $('#askSend').disabled = asking || !st.ollama || !!busy;
  $('#askInput').placeholder = st.ollama ? 'e.g. who did I message this morning?' : 'Start the local AI model to ask questions';
}
async function setModel(action) {
  modelAction = action; renderModelBar();
  try {
    const r = await post('/api/ollama', { action });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    toast(action === 'start' ? 'Local AI model is ready' : 'Local AI model stopped; GPU memory freed');
  } catch (e) {
    toast(`Couldn’t ${action} the AI model: ${e.message}`, 6000);
  }
  modelAction = null;
  await refreshStatus();
}
$('#modelBtn').addEventListener('click', () => setModel(S.status?.ollama ? 'stop' : 'start'));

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
  rec.className = 'rec ' + (busy ? 'err' : st.recording ? 'on' : st.viewerDown ? 'err' : 'off');

  if (st.viewerDown) text.textContent = 'Viewer server stopped — run node sp-viewer.mjs';
  else if (busy === 'start') text.textContent = 'Starting recorder…';
  else if (busy === 'stop') text.textContent = 'Stopping…';
  else if (busy === 'restart') text.textContent = 'Switching windows…';
  else if (st.recording) {
    const what = only.length ? `${onlyLabel(only)} only` : 'everything';
    text.textContent = `Recording ${what}${st.last_capture ? ' · ' + ago(st.last_capture) : ''}${st.active?.typing ? ' · typing on' : ''}`;
    if (st.session?.name) text.prepend(h('span', { class: 'sess-name' }, `${truncate(st.session.name, 30)} · `));
    text.title = (only.length ? `Only windows matching: ${only.join(', ')}${st.active.audio_off ? ' · audio off' : ''}` : 'All apps, plus mic & speaker audio')
      + (st.active?.typing ? ' · typed text is recorded' : '');
  } else { text.textContent = 'Not recording'; text.title = ''; }

  const controllable = (st.demo || st.can_control) && !st.viewerDown;
  stop.hidden = !controllable || !st.recording || !!busy;
  $('#editBtn').hidden = stop.hidden || !only.length;                 // add/remove windows: only in focus mode
  $('#editCount').textContent = only.length > 1 ? String(only.length) : '';
  start.hidden = !controllable || st.recording || !!busy;
  if (!controllable && !st.viewerDown && !st.recording) text.textContent += ' · start it from Windows';

  const def = localStorage.getItem('sp.recMode') === 'all' ? 'all' : 'pick';
  document.querySelectorAll('#startMenu [data-mode]').forEach((b) => b.classList.toggle('default', b.dataset.mode === def));
  if (start.hidden) closeMenu();
}

function openMenu() {
  const m = $('#startMenu');
  m.hidden = false; $('#startBtn').setAttribute('aria-expanded', 'true');
  (m.querySelector('.default:not([hidden])') || m.querySelector('[data-mode]:not([hidden])')).focus();
}
function closeMenu() { $('#startMenu').hidden = true; $('#startBtn').setAttribute('aria-expanded', 'false'); }

async function setRecording(action, mode, apps) {
  if (recAction) return;
  closeMenu();
  recAction = action; renderRecControl();
  if (mode) localStorage.setItem('sp.recMode', mode);
  try {
    const typing = $('#typingOpt').checked;
    if (action === 'start') localStorage.setItem('sp.typing', typing ? '1' : '');
    const name = action === 'start' ? (S.pendingName ?? $('#sessionName').value).trim() : '';
    S.pendingName = null;
    const screenshots = $('#shotsOpt').checked;
    if (action === 'start') localStorage.setItem('sp.shots', screenshots ? '1' : '');
    const r = await post('/api/recording', { action, mode, ...(action === 'restart' ? {} : { typing }), ...(action === 'start' ? { screenshots } : {}),
      ...(apps ? { apps } : {}), ...(name ? { name } : {}) });
    if (action === 'start') $('#sessionName').value = '';
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    if (action === 'start' || action === 'restart') {   // first frame can take a few seconds (longer on first ever run)
      let ok = false;
      for (let i = 0; i < 40 && !ok; i++) { await new Promise((res) => setTimeout(res, 1500)); recAction = action; await refreshStatus(); ok = S.status?.recording; }
      if (!ok) throw new Error('the recorder didn’t report in within a minute — check %USERPROFILE%\\.screenpipe\\recorder.log.err');
      const only = S.status.active?.only || [];
      toast(action === 'restart' ? `Now recording ${onlyLabel(only)}` : only.length ? `Recording ${onlyLabel(only)} only — other apps and audio are ignored` : 'Recording everything');
    } else { toast('Recording stopped — session saved (see Sessions)'); if (S.view === 'sessions') loadSessions(); }
  } catch (e) {
    toast(`Couldn’t ${action} recording: ${e.message}`, 6000);
  }
  recAction = null;
  await refreshStatus();
  if (S.mode === 'live') render();
}

// ---- window picker ("choose what to record", like Teams' share-a-window) ----
// screenpipe's include list is "case-insensitive contains on app name OR window title", so:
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
  if (e.key === 'Tab') {                                 // keep focus inside the dialog
    const f = [...$('#pickerScrim').querySelectorAll('button:not([disabled]), input')].filter((x) => x.offsetParent);
    const i = f.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) { f[f.length - 1].focus(); e.preventDefault(); }
    else if (!e.shiftKey && i === f.length - 1) { f[0].focus(); e.preventDefault(); }
  }
});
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
const KIND_OF = { saw: 'saw', reply: 'saw', said: 'voice', heard: 'voice', typed: 'typed', clip: 'typed', nav: 'nav', act: 'act', switch: 'nav' };

function buildSessions(events) {
  const chron = [...events].sort((a, b) => ms(a.time) - ms(b.time));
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
    if (type === 'switch') continue;                                   // the session header already says it
    if (type === 'nav') {
      if (!win || win === lastWindow) continue;
      lastWindow = win;
      rows.push({ type, t, ev, win }); continue;
    }
    if (type === 'act') {
      const isScroll = (ev.action || '').toLowerCase() === 'scroll';
      if (last && last.type === 'act' && t - last.tEnd < 90_000) {
        last.tEnd = t; isScroll ? last.scrolls++ : (last.clicks += ev.count || 1);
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
        last.tEnd = t; continue;
      }
      rows.push({ type, t, tEnd: t, ev, text: ev.text }); continue;
    }
    if (type === 'reply') { if (ev.text) rows.push({ type, t, ev }); continue; }
    if (type === 'typed' || type === 'clip') {
      if (ev.text && ev.text === lastTyped) continue;
      lastTyped = ev.text;
      rows.push({ type, t, ev }); continue;
    }
  }
  return rows;
}

// ------------------------------------------------------------------ filtering & highlighting
const rowText = (r) => [r.win, r.ev.text, r.text, r.ev.url, r.ev.element, ...(r.targets || [])].filter(Boolean).join(' \n ');
function rowVisible(r, needle) {
  if (!S.kinds.has(KIND_OF[r.type])) return false;
  if (needle) return rowText(r).toLowerCase().includes(needle);
  if (r.type === 'saw' && !r.primary) return false;      // later captures of the same window live in the strip
  return true;
}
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
function rowEl(r, needle) {
  const ev = r.ev;
  const time = h('span', { class: 't', title: new Date(r.t).toLocaleString() }, fmtTimeS(r.t));
  const quote = (txt, opts = {}) => h('span', { class: 'q', title: 'Click to expand',
    onclick: (e) => { e.stopPropagation(); e.currentTarget.classList.toggle('open'); }, ...opts }, hl(txt, needle));
  let ic, body, cls = r.type;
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
    case 'reply':
      ic = 'sparkle'; body = [h('span', { class: 'v' }, `${appName(ev.app)} replied`), quote(ev.text)]; break;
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
  const el = h('div', { class: `ev ${cls}` }, time, h('span', { class: 'i' }, icon(ic)), h('span', { class: 's' }, body));
  if (r.type === 'saw' && ev.frame != null) {
    el.classList.add('clickable'); el.title = 'Open capture';
    el.addEventListener('click', () => openDetail(ev.id));
  }
  return el;
}

function sessionEl(s, rows, needle, isNow) {
  const name = appName(s.app), color = appColor(name);
  const wins = [...new Set(rows.filter((r) => r.win).map((r) => r.win))];
  const counts = [];
  const nFrames = s.frames.length, nClicks = rows.reduce((n, r) => n + (r.clicks || 0), 0);
  const nSpeech = rows.filter((r) => r.type === 'said' || r.type === 'heard').length;
  if (nFrames) counts.push(`${nFrames} capture${nFrames > 1 ? 's' : ''}`);
  if (nClicks) counts.push(`${nClicks} click${nClicks > 1 ? 's' : ''}`);
  if (nSpeech) counts.push(`${nSpeech} speech`);
  const sub = wins.length ? truncate(wins.slice(-3).reverse().join(' · '), 120) + (wins.length > 3 ? ` +${wins.length - 3} more` : '') : counts.join(' · ');
  const collapsed = S.collapsed.has(s.id);

  const head = h('button', { class: 's-head', 'aria-expanded': String(!collapsed),
    onclick: () => { collapsed ? S.collapsed.delete(s.id) : S.collapsed.add(s.id); render(); } },
    monogram(name, color, true),
    h('span', { style: 'min-width:0' }, h('div', { class: 's-title' }, name, isNow ? h('span', { class: 'badge-live' }, 'Live') : ''),
      h('div', { class: 's-sub', title: wins.join('\n') }, hl(sub, needle))),
    h('span', { class: 's-time' }, h('b', {}, s.end - s.start < 60_000 ? fmtTime(s.start) : `${fmtTime(s.start)} – ${isNow ? 'now' : fmtTime(s.end)}`),
      fmtDur(Math.max(s.end - s.start, 1000)) + (counts.length && wins.length ? ` · ${counts[0]}` : '')),
    icon('chevron-down'));

  const wrap = h('section', { class: 'session' + (collapsed ? ' collapsed' : '') + (isNow ? ' is-now' : ''), dataset: { id: s.id } }, head);
  if (collapsed) return wrap;

  const body = h('div', { class: 's-body' });
  if (S.kinds.has('saw') && s.frames.length) {
    const uniq = []; let lastText = null;
    for (const f of s.frames) { if (f.frame == null || f.text === lastText) continue; lastText = f.text; uniq.push(f); }
    if (uniq.length) {
      body.append(h('div', { class: 'strip' }, uniq.slice(-24).reverse().map((f) =>
        h('img', { src: frameSrc(f), loading: 'lazy', alt: `Capture at ${fmtTimeS(f.time)}`, title: `${fmtTimeS(f.time)} · ${winName(f.window, f.app) || name}`,
          onclick: () => openDetail(f.id) }))));
    }
  }
  const shown = rows.slice().reverse();                 // newest first
  const LIMIT = needle ? 50 : 6;
  const all = S.expanded.has(s.id);
  for (const r of (all ? shown : shown.slice(0, LIMIT))) body.append(rowEl(r, needle));
  if (!all && shown.length > LIMIT) {
    body.append(h('button', { class: 'show-more', onclick: () => { S.expanded.add(s.id); render(); } },
      `Show ${shown.length - LIMIT} earlier in this session`));
  }
  wrap.append(body);
  return wrap;
}

function renderSkeleton() {
  $('#timeline').replaceChildren(...Array.from({ length: 5 }, () => h('div', { class: 'skeleton' })));
  $('#moreBtn').hidden = true;
}

function emptyState() {
  const st = S.status || {};
  const big = (name) => h('div', { class: 'empty-ic' }, icon(name));
  if (S.mode === 'search') return h('div', { class: 'empty-state' }, big('search'),
    h('h3', {}, `No matches for “${S.query}”`), h('p', {}, 'Searched the last 7 days of screen text, speech and window titles.'),
    h('button', { class: 'btn', onclick: () => goLive() }, 'Back to live'));
  if (S.filter || S.app || S.kinds.size < 5) return h('div', { class: 'empty-state' }, big('filter'),
    h('h3', {}, 'Nothing matches your filters'), h('p', {}, 'Try clearing the filter box, the application filter, or turning event types back on.'),
    h('button', { class: 'btn', onclick: clearFilters }, 'Clear filters'));
  if (S.mode === 'session') return h('div', { class: 'empty-state' }, big('inbox'),
    h('h3', {}, 'Nothing was recorded in this session'), h('p', {}, 'The session file has no actions.'),
    h('button', { class: 'btn', onclick: () => closeSessions() }, 'Back to live'));
  if (S.mode === 'live' && !st.recording) return h('div', { class: 'empty-state' }, big('pause'),
    h('h3', {}, 'Recording is off'), h('p', {}, 'Nothing has been captured in the last hour. Start recording and your activity will appear here within a few seconds.'),
    h('div', { class: 'empty-actions' },
      (st.demo || st.can_control) ? h('button', { class: 'btn btn-start', onclick: (e) => { e.stopPropagation(); window.scrollTo({ top: 0 }); openMenu(); } },
        h('span', { class: 'start-dot' }), 'Start recording…')
        : h('p', {}, 'Run start-screenpipe.ps1 to begin.'),
      h('button', { class: 'btn', onclick: () => openLastSession() }, icon('inbox'), 'Open last session')));
  return h('div', { class: 'empty-state' }, big('inbox'),
    h('h3', {}, S.mode === 'day' ? 'No activity recorded that day' : 'Waiting for activity…'),
    h('p', {}, S.mode === 'day' ? 'Pick another day, or go back to live.' : 'Use your PC as normal; new activity shows up here automatically.'));
}

function render() {
  const needle = S.filter.trim().toLowerCase();
  const sessions = buildSessions(S.events.values());
  const nodes = [];
  const appTime = new Map();
  let active = 0, captures = 0, apps = new Set();
  S.captures = [];
  const newestSession = [...sessions].reverse().find((x) => !x.gap);

  // build rows first (needed for stats + filtering)
  for (const s of sessions) {
    if (s.gap) continue;
    s.frames = [];
    s.rows = buildRows(s);
    const dur = Math.max(s.end - s.start, 5000);
    if (s.app !== '__audio') { apps.add(appName(s.app)); appTime.set(appName(s.app), (appTime.get(appName(s.app)) || 0) + dur); }
    active += dur; captures += s.frames.length;
  }

  let lastDay = null, prevWasGap = false;
  for (let i = sessions.length - 1; i >= 0; i--) {
    const s = sessions[i];
    if (s.gap) {
      if (!needle && !S.app && nodes.length && !prevWasGap) nodes.push(h('div', { class: 'gap' }, `No activity for ${fmtDur(s.to - s.from)}`));
      prevWasGap = true; continue;
    }
    if (S.app && appName(s.app) !== S.app) continue;
    const rows = s.rows.filter((r) => rowVisible(r, needle));
    const appMatches = needle && (appName(s.app).toLowerCase().includes(needle));
    if (!rows.length && !(appMatches && !needle.length) && !(S.kinds.has('saw') && s.frames.length && !needle)) continue;
    const day = fmtDay(s.end);
    if (day !== lastDay) { nodes.push(h('div', { class: 'day' }, day)); lastDay = day; }
    // brief blips (alt-tab flicks) become a one-liner instead of a card
    const meaningful = s.rows.some((r) => ['saw', 'said', 'heard', 'typed', 'clip'].includes(r.type));
    if (!needle && !meaningful && s.end - s.start < 15_000 && s.events.length <= 4) {
      nodes.push(h('div', { class: 'gap' }, `Briefly switched to ${appName(s.app)} · ${fmtTime(s.start)}`));
    } else {
      const isNow = S.mode === 'live' && s === newestSession && S.status?.recording && Date.now() - s.end < 120_000;
      nodes.push(sessionEl(s, rows, needle, isNow));
    }
    prevWasGap = false;
    for (const f of s.frames) if (f.frame != null) S.captures.push(f);
  }
  S.captures.sort((a, b) => ms(a.time) - ms(b.time));

  $('#timeline').replaceChildren(...(nodes.length ? nodes : [emptyState()]));
  $('#moreBtn').hidden = !S.canLoadMore || !S.events.size;
  $('#moreBtn').textContent = 'Load earlier activity';
  S.pending = 0; $('#newPill').hidden = true;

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
      'aria-pressed': String(S.app === name), style: `--app:${appColor(name)}`, title: S.app === name ? 'Show all applications' : `Show only ${name}`,
      onclick: () => { S.app = S.app === name ? null : name; render(); } },
    monogram(name, appColor(name)),
    h('span', { class: 'a-name' }, name), h('span', { class: 't' }, fmtDur(t)),
    h('span', { class: 'bar' }, h('i', { style: `width:${(t / max) * 100}%` }))))) : [h('li', { class: 'empty' }, 'No applications yet')]));
  $('#clearApp').hidden = !S.app;
  S.app ? localStorage.setItem('sp.app', S.app) : localStorage.removeItem('sp.app');
  $('#focusNote').hidden = !S.app;
  $('#focusNote').textContent = S.app ? `Showing only ${S.app}. Click it again (or “show all”) to see everything.` : '';
  $('#typingHint').hidden = S.sawTyping || !S.events.size;
  if (S.view === 'actions') renderActions();
}

// ------------------------------------------------------------------ actions view (sanitised JSON)
// The server (actions.mjs) reduces raw captures to things the user did: opened an app, navigated
// to a site, clicked, typed, said. Screen content is not included.
const ACTION_KIND = { opened_app: 'nav', switched_app: 'nav', switched_away: 'nav', navigated: 'nav', viewed: 'nav', clicked: 'act', scrolled: 'act',
  typed: 'typed', copied: 'typed', pasted: 'typed', sent_message: 'typed', ai_reply: 'saw', said: 'voice' };
const ACTION_ICON = { opened_app: 'window', switched_app: 'window', switched_away: 'monitor', navigated: 'arrow-up', viewed: 'eye', clicked: 'cursor', scrolled: 'scroll',
  typed: 'keyboard', copied: 'clipboard', pasted: 'clipboard', sent_message: 'arrow-up', ai_reply: 'sparkle', said: 'mic' };
const ACTION_CLS = { opened_app: 'nav', switched_app: 'nav', switched_away: 'nav', navigated: 'nav', viewed: 'saw', clicked: 'act', scrolled: 'act', typed: 'typed',
  copied: 'clip', pasted: 'clip', sent_message: 'typed', ai_reply: 'said', said: 'said' };
let actionsReq = 0;

function actionsRange() {
  if (S.mode === 'day') { const [a, b] = dayBounds(S.day); return [a, b]; }
  return [S.rangeStart ?? new Date(Date.now() - 3600_000), new Date()];
}
async function loadActions() {
  const id = ++actionsReq;
  if (S.openSessions) return loadSessionActions(id);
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
function actionJson() {
  const list = visibleActions().map(({ _session, ...a }) => a);
  const { generated_at, start, end, scope, sessions } = S.actions ?? {};
  return JSON.stringify({ generated_at, start, end, scope, ...(sessions ? { sessions } : {}), count: list.length, actions: list }, null, 2);
}
function renderActions() {
  const box = $('#actionList'), pre = $('#actionJson');
  const needle = S.filter.trim().toLowerCase();
  if (!S.actions) { box.replaceChildren(...Array.from({ length: 4 }, () => h('li', { class: 'skeleton' }))); return; }
  const list = visibleActions();
  $('#actionCount').textContent = S.actions.error ? '' : `${list.length} action${list.length === 1 ? '' : 's'}`;
  if (S.jsonView) { pre.textContent = actionJson(); }
  if (S.actions.error) { box.replaceChildren(h('li', { class: 'empty-state' }, h('div', { class: 'empty-ic' }, icon('alert')), h('h3', {}, 'Couldn’t load actions'), h('p', {}, S.actions.error === 'screenpipe is not running' ? 'The recorder isn’t running, so there’s nothing to read.' : S.actions.error))); return; }
  if (!list.length) { box.replaceChildren(h('li', { class: 'empty-state' }, h('div', { class: 'empty-ic' }, icon('inbox')), h('h3', {}, 'No actions in this range'), h('p', {}, S.actions.actions.length ? 'Your filters hide everything — try clearing them.' : 'Nothing you did has been recorded here yet.'))); return; }
  let lastDay = null;
  const rows = [];
  for (const x of list.slice().reverse()) {                    // newest first
    const day = fmtDay(x.time);
    if (day !== lastDay) { rows.push(h('li', { class: 'day' }, day)); lastDay = day; }
    const verb = x.action === 'switched_away' ? 'Switched' : (x.summary.match(/^(Sent to \S+?:|\S+ replied:|\S+( to)?)/) || [''])[0];
    rows.push(h('li', { class: `ev act-row ${ACTION_CLS[x.action] ?? 'act'}` },
      h('span', { class: 't', title: new Date(x.time).toLocaleString() }, fmtTimeS(x.time)),
      h('span', { class: 'i' }, icon(ACTION_ICON[x.action] ?? 'cursor')),
      h('span', { class: 's' }, h('span', { class: 'v' }, verb), hl(x.summary.slice(verb.length), needle),
        x.url && x.action === 'navigated' ? h('span', { class: 'x' }, hl(x.url, needle)) : '',
        (x.action === 'ai_reply' || x.action === 'sent_message') && x.text && x.text.length > 240
          ? h('details', { class: 'act-more' }, h('summary', {}, 'Show full message'), h('div', { class: 'act-full' }, hl(x.text, needle))) : ''),
      x.app ? h('span', { class: 'act-app', style: `--app:${appColor(x.app)}` }, monogram(x.app, appColor(x.app)), x.app,
        x._session && S.openSessions?.length > 1 ? h('span', { class: 'act-sess', title: 'Session' }, x._session) : '') : h('span')));
  }
  box.replaceChildren(...rows);
}
function setView(v) {
  S.view = v; localStorage.setItem('sp.view', v);
  document.querySelectorAll('#viewSeg [data-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === v)));
  $('#main').classList.toggle('view-actions', v === 'actions');
  $('#main').classList.toggle('view-sessions', v === 'sessions');
  $('#actionsView').hidden = v !== 'actions';
  $('#sessionsView').hidden = v !== 'sessions';
  if (v === 'actions') { renderActions(); loadActions(); }
  if (v === 'sessions') loadSessions();
  if (S.mode === 'session') setBanner();
}

// ------------------------------------------------------------------ sessions
// Saved recordings (one per Start → Stop). Opening sessions shows their saved actions in the
// Actions view (from the files, so it works for imported sessions and with the recorder off).
const SS = { list: [], sel: new Set(), current: null, folder: '' };
const fmtSpan = (a, b) => { const m = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 60000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const sessLabel = (s) => s.name || `Session ${new Date(s.started_at).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}`;
async function loadSessions() {
  try {
    const j = await api('/api/sessions');
    SS.list = j.sessions || []; SS.current = j.current; SS.folder = j.folder;
    for (const id of [...SS.sel]) if (!SS.list.some((s) => s.id === id)) SS.sel.delete(id);
    renderSessions();
  } catch (e) { $('#sessionList').replaceChildren(h('li', { class: 'empty-state' }, h('div', { class: 'empty-ic' }, icon('alert')), h('h3', {}, 'Couldn’t load sessions'), h('p', {}, e.message))); }
}
function renderSessions() {
  const box = $('#sessionList');
  $('#sessionCount').textContent = `${SS.list.length} session${SS.list.length === 1 ? '' : 's'}`;
  $('#sessionsFolder').replaceChildren('Saved in ', h('code', {}, SS.folder), ' as .json (to load or share) and .txt (to read). ',
    h('a', { href: '#', onclick: (e) => { e.preventDefault(); openSettings(); } }, 'Change folder'), ' · ',
    h('a', { href: '#', 'data-help': 'storage' }, 'How much space?'));
  $('#openSelBtn').disabled = !SS.sel.size;
  $('#openSelBtn').lastChild.textContent = SS.sel.size > 1 ? `Open ${SS.sel.size} selected` : 'Open selected';
  $('#openAllBtn').disabled = !SS.list.length;
  if (!SS.list.length) { box.replaceChildren(h('li', { class: 'empty-state' }, h('div', { class: 'empty-ic' }, icon('inbox')), h('h3', {}, 'No sessions yet'), h('p', {}, 'Start recording to create one, or import a session file someone shared with you.'))); return; }
  box.replaceChildren(...SS.list.map((s) => {
    const rec = s.id === SS.current;
    const nm = h('span', { class: 'nm' + (s.name ? '' : ' unnamed') }, sessLabel(s));
    const scope = s.scope?.only_apps?.length ? s.scope.only_apps.map((p) => onlyLabel([p])).join(', ') : 'Everything';
    return h('li', { class: 'sess' + (rec ? ' is-rec' : '') },
      h('input', { type: 'checkbox', 'aria-label': `Select ${sessLabel(s)}`, checked: SS.sel.has(s.id) || undefined,
        onchange: (e) => { e.target.checked ? SS.sel.add(s.id) : SS.sel.delete(s.id); renderSessions(); } }),
      h('div', { class: 'sess-main' },
        h('div', { class: 'sess-title' }, nm, rec ? h('span', { class: 'badge-rec' }, 'Recording') : '', s.imported ? h('span', { class: 'badge-imp' }, 'Imported') : ''),
        h('div', { class: 'sess-sub', title: s.file },
          `${fmtDay(s.started_at)} ${fmtTime(Date.parse(s.started_at))}${s.ended_at ? ` · ${fmtSpan(s.started_at, s.ended_at)}` : rec ? ` · ${fmtSpan(s.started_at, new Date().toISOString())} so far` : ''}`,
          ` · ${s.count} action${s.count === 1 ? '' : 's'} · ${scope}${s.typing ? ' · typing' : ''}`,
          s.screenshot_count ? ` · ${s.screenshot_count} screenshot${s.screenshot_count === 1 ? '' : 's'}${s.captures_bytes ? ` (${fmtBytes(s.captures_bytes)})` : ''}`
            : s.screenshots && rec ? ' · keeping screenshots' : '',
          ' · ', h('code', {}, s.id))),
      h('div', { class: 'sess-tools' },
        h('button', { class: 'btn btn-sm', onclick: () => openSessions([s.id]) }, icon('eye'), 'Open'),
        h('button', { class: 'btn btn-sm', onclick: () => renameSession(s, nm) }, 'Rename'),
        !s.imported && can('save_shots_later') && (!s.screenshots || (s.ended_at && Date.parse(s.captures_until ?? 0) < Date.parse(s.ended_at) - 60_000))
          ? h('button', { class: 'btn btn-sm', title: 'Copy this session’s screenshots out of the recorder’s database into the session folder, so they stay viewable after recording stops',
            onclick: (e) => saveSessionShots(s, e.currentTarget) }, icon('image'), 'Save screenshots') : '',
        h('a', { class: 'btn btn-sm', href: `/api/sessions/${s.id}.json`, download: '', title: 'Download to share (load it with Import)', onclick: saveFile }, icon('download'), 'JSON'),
        h('a', { class: 'btn btn-sm', href: `/api/sessions/${s.id}.txt`, download: '', title: 'Plain-text log', onclick: saveFile }, 'TXT'),
        rec ? '' : h('button', { class: 'btn btn-sm', title: 'Delete this session’s files', onclick: () => deleteSession(s) }, icon('x'))));
  }));
}
// Download through fetch: the browser extension answers /api from its worker, and Chrome cancels
// plain download links that only a worker can answer. Works the same in the Windows app.
async function saveFile(e) {
  e.preventDefault();
  try {
    const r = await fetch(e.currentTarget.href);
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    const cd = r.headers.get('Content-Disposition') ?? '';
    const name = decodeURIComponent(cd.match(/filename\*=UTF-8''([^;]+)/)?.[1] ?? cd.match(/filename="([^"]+)"/)?.[1] ?? 'activity-log.json');
    const url = URL.createObjectURL(await r.blob());
    const a = h('a', { href: url, download: name }); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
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
  const input = h('input', { class: 's-name-input', value: s.name || '', maxlength: 80, placeholder: 'Session name', 'aria-label': 'Session name' });
  nm.replaceWith(input); input.focus(); input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    if (save && input.value.trim() !== (s.name || '')) {
      const r = await post(`/api/sessions/${s.id}`, { name: input.value });
      if (!r.ok) toast(`Couldn’t rename: ${(await r.json().catch(() => ({}))).error || r.status}`);
      else { toast('Session renamed'); refreshStatus(); }
    }
    loadSessions();
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') { e.stopPropagation(); finish(false); } });
  input.addEventListener('blur', () => finish(true));
}
async function deleteSession(s) {
  if (!confirm(`Delete “${sessLabel(s)}”? Its .json and .txt files are removed. The recording itself stays in screenpipe.`)) return;
  const r = await fetch(`/api/sessions/${s.id}`, { method: 'DELETE', headers: { 'X-SP-Viewer': '1' } });
  toast(r.ok ? 'Session deleted' : `Couldn’t delete: ${(await r.json().catch(() => ({}))).error || r.status}`);
  SS.sel.delete(s.id); loadSessions();
}
// Opening sessions scopes the whole viewer to them: Timeline, stats, Applications and Actions.
function openSessions(ids) {
  S.openSessions = ids; S.sessionMeta = null;
  S.mode = 'session'; S.query = ''; $('#search').value = S.filter = ''; $('#dayPick').value = '';
  $('#liveBtn').setAttribute('aria-pressed', 'false');
  if (S.view === 'sessions') setView('actions'); else { setBanner(); if (S.view === 'actions') loadActions(); }
  loadSessionTimeline();
}
async function openLastSession() {
  try { const j = await api('/api/sessions'); if (j.sessions?.length) openSessions([j.sessions[0].id]); else toast('No saved sessions yet.'); }
  catch (e) { toast(e.message); }
}
const sessionRangeText = () => {
  const l = S.sessionMeta;
  if (!l) return 'Loading session…';
  if (l.length > 1) return `${l.length} sessions`;
  const x = l[0];
  return `${fmtDay(x.started_at)} · ${fmtTime(Date.parse(x.started_at))}${x.ended_at ? ' – ' + fmtTime(Date.parse(x.ended_at)) : ' – now'}`;
};
const sessionBannerText = () => {
  const l = S.sessionMeta;
  const what = !l ? 'Loading session…' : l.length === 1 ? `Viewing session “${sessLabel(l[0])}”${l[0].imported ? ' · imported' : ''}` : `Viewing ${l.length} sessions together`;
  return what + (!l ? '' : S.sessionSource === 'actions' ? ' · rebuilt from the saved actions (no screenshots were kept)'
    : S.sessionSource === 'saved' ? ' · with its saved screenshots' : ' · screenshots from the recorder');
};
// A saved action back into the event shape the timeline groups and renders.
const SESSION_EV = { switched_app: 'app_switch', opened_app: 'app_switch', viewed: 'window_focus', navigated: 'window_focus',
  clicked: 'click', scrolled: 'scroll', typed: 'text', copied: 'copy', pasted: 'paste', ai_reply: 'ai_reply', sent_message: 'sent_message' };
function actionToEvent(a, s, i) {
  const ev = { id: `s:${s.id}:${i}`, time: a.time, kind: 'input', app: a.app, fromSession: true };
  if (a.action === 'said') return { ...ev, kind: 'audio', direction: 'said', text: a.text, app: null };
  if (a.action === 'switched_away') return { ...ev, action: 'app_switch', app: 'Other apps' };
  ev.action = SESSION_EV[a.action] ?? 'click';
  if (a.action === 'clicked' || a.action === 'scrolled') { ev.element = a.target; ev.count = a.count; }
  else if (a.action === 'navigated') { ev.window = a.target || host(a.url) || a.url; ev.url = a.url; }
  else ev.window = a.target || a.window;
  if (a.text) ev.text = a.text;
  return ev;
}
let sessionReq = 0;
async function loadSessionTimeline() {
  const ids = S.openSessions, req = ++sessionReq;
  resetData(); S.loading = true; S.canLoadMore = false; renderSkeleton();
  let list;
  try { list = await Promise.all(ids.map((id) => api(`/api/sessions/${id}${id === SS.current ? '?fresh=1' : ''}`))); }
  catch (e) { if (req === sessionReq) { S.loading = false; setBanner(e.message, true); render(); } return; }
  if (req !== sessionReq) return;
  S.sessionMeta = list; setBanner();
  // Prefer the original captures (screenshots, screen text) while screenpipe is running and still
  // has them, limited to the apps that session recorded. Otherwise rebuild from the saved actions.
  // Saved screenshots ("Keep screenshots") win: they're scoped and survive the recorder being off.
  if (list.some((s) => s.captures?.length)) {
    for (const s of list) {
      ingest(s.actions.map((a, i) => actionToEvent(a, s, i)));
      ingest((s.captures ?? []).map((c, i) => ({ id: `s:${s.id}:c${i}`, kind: 'screen', time: c.time, app: c.app, window: c.window, url: c.url, text: c.text,
        frame: `${s.id}/${c.file}`, frameUrl: `/api/sessions/${s.id}/frame/${c.file}`, fromSession: true })));
    }
    S.sessionSource = 'saved'; S.loading = false; setBanner(); render(); return;
  }
  let raw = 0;
  // (skip straight to the saved actions when the recorder is known to be off: asking it would only time out)
  for (const s of S.status?.reachable === false ? [] : list) {
    const only = encodeURIComponent(JSON.stringify(s.scope?.only_apps ?? []));
    let end = s.ended_at || new Date().toISOString();
    for (let page = 0; page < 8; page++) {                  // up to 8 × 500 events per session
      let evs;
      try { evs = await feedApi(`/api/feed?start=${s.started_at}&end=${end}&limit=500&only=${only}`); } catch { break; }
      if (req !== sessionReq) return;
      raw += ingest(evs);
      if (!S.cursor || +S.cursor <= Date.parse(s.started_at)) break;
      end = new Date(+S.cursor - 1).toISOString();
    }
  }
  S.cursor = null;
  S.sessionSource = raw ? 'captures' : 'actions';
  if (!raw) for (const s of list) ingest(s.actions.map((a, i) => actionToEvent(a, s, i)));
  S.loading = false; setBanner(); render();
}
async function loadSessionActions(reqId) {
  const ids = S.openSessions;
  S.actions = null; renderActions(); renderSessionBanner();
  try {
    const list = await Promise.all(ids.map((id) => api(`/api/sessions/${id}${id === SS.current ? '?fresh=1' : ''}`)));
    if (reqId !== actionsReq) return;
    const acts = list.flatMap((s) => s.actions.map((a) => ({ ...a, _session: sessLabel(s) }))).sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    const start = list.map((s) => s.started_at).sort()[0], end = list.map((s) => s.ended_at || new Date().toISOString()).sort().at(-1);
    S.actions = { generated_at: new Date().toISOString(), start, end, scope: 'saved sessions',
      sessions: list.map((s) => ({ id: s.id, name: s.name, started_at: s.started_at, ended_at: s.ended_at })), count: acts.length, actions: acts, loaded: list };
    renderActions(); renderSessionBanner();
  } catch (e) { if (reqId === actionsReq) { S.actions = { error: e.message, actions: [] }; renderActions(); } }
}
function renderSessionBanner() {
  const b = $('#sessionBanner');
  const fb = !S.openSessions && S.actions?.fallback;
  b.hidden = !S.openSessions && !fb;
  $('#sessionBack').hidden = !!fb;
  if (fb) {
    const x = S.actions.loaded[0];
    $('#sessionBannerText').textContent = `Recording is off — showing your last session “${sessLabel(x)}” · ${fmtDay(x.started_at)} ${fmtTime(Date.parse(x.started_at))}${x.ended_at ? '–' + fmtTime(Date.parse(x.ended_at)) : ''}. Older sessions are under Sessions.`;
    return;
  }
  if (!S.openSessions) return;
  const list = S.actions?.loaded;
  $('#sessionBannerText').textContent = !list ? 'Loading session…'
    : list.length === 1 ? `Viewing session “${sessLabel(list[0])}” · ${fmtDay(list[0].started_at)}${list[0].imported ? ' · imported' : ''}`
    : `Viewing ${list.length} sessions together, in time order`;
}
function closeSessions() { S.openSessions = null; S.sessionMeta = null; renderSessionBanner(); goLive(); }
$('#sessionBack').addEventListener('click', closeSessions);
$('#openSelBtn').addEventListener('click', () => openSessions([...SS.sel].sort()));
$('#openAllBtn').addEventListener('click', () => openSessions(SS.list.map((s) => s.id).sort()));
$('#importBtn').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#importFile').click(); } });
$('#importFile').addEventListener('change', async (e) => {
  const files = [...e.target.files]; e.target.value = '';
  let ok = 0; const errs = [];
  for (const f of files) {
    try {
      const r = await fetch('/api/sessions/import', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body: await f.text() });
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
    b.replaceChildren(h('span', {}, icon('alert'), msg === 'screenpipe is not running' ? 'The recorder isn’t running, so there’s nothing to show yet.' : msg),
      h('button', { class: 'btn btn-small', onclick: loadInitial }, 'Retry'));
  } else if (S.mode === 'day') {
    b.replaceChildren(h('span', {}, `Showing ${fmtDay(dayBounds(S.day)[0])}`), h('button', { class: 'btn btn-small', onclick: goLive }, 'Back to live'));
  } else if (S.mode === 'session') {
    if (S.view === 'actions') { b.hidden = true; return; }        // the Actions view has its own session banner
    b.replaceChildren(h('span', {}, icon('inbox'), sessionBannerText()), h('button', { class: 'btn btn-small', onclick: closeSessions }, 'Back to live'));
  } else if (S.mode === 'search') {
    b.replaceChildren(h('span', {}, `Results for “${S.query}” across the last 7 days`), h('button', { class: 'btn btn-small', onclick: goLive }, 'Clear search'));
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
  $('#dImg').src = frameSrc(c);
  $('#dImgLink').href = frameSrc(c);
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
  const d = $(sel); d.classList.add('open'); d.setAttribute('aria-hidden', 'false'); $('#scrim').hidden = false;
  (d.querySelector('textarea') || d.querySelector('[data-close]')).focus();
}
function closeDrawer(d) { d.classList.remove('open'); d.setAttribute('aria-hidden', 'true'); }
function closeAll() {
  document.querySelectorAll('.drawer.open').forEach(closeDrawer);
  $('#scrim').hidden = true;
  lastFocus?.focus?.();
}

// ------------------------------------------------------------------ ask (local LLM)
function friendlyStep(s) {
  const m = s.match(/^(\w+)\((.*)\)$/);
  if (!m) return s;
  let a = {}; try { a = JSON.parse(m[2]); } catch {}
  const win = a.minutes_ago ? ` (last ${a.minutes_ago >= 120 ? Math.round(a.minutes_ago / 60) + ' h' : a.minutes_ago + ' min'})` : '';
  if (m[1] === 'my_actions') return `Reading what you did${a.kind && a.kind !== 'all' ? ` (${a.kind})` : ''}${win}`;
  if (m[1] === 'activity_summary') return `Getting an activity overview${win}${a.app_name ? ' for ' + appName(a.app_name) : ''}`;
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
  const a = h('div', { class: 'msg-a' }, steps, body, meta);
  thread.append(h('div', { class: 'msg-q' }, question), a);
  a.scrollIntoView({ block: 'end' });
  const t0 = Date.now();
  const slow = setTimeout(() => { if (!steps.children.length) steps.append(h('li', {}, 'Loading the model into GPU memory (first question can take a minute or two)…')); }, 6000);
  try {
    const r = await post('/api/ask', { question });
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
        if (m.error) { body.replaceChildren(h('span', { class: 'err' }, m.error)); if (m.code === 'ollama_off') refreshStatus(); }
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
  asking = false; renderModelBar();
}

// ------------------------------------------------------------------ modes & filters
function goLive() { S.openSessions = null; S.sessionMeta = null; renderSessionBanner(); S.mode = 'live'; S.query = ''; $('#search').value = S.filter = ''; $('#dayPick').value = ''; $('#liveBtn').setAttribute('aria-pressed', 'true'); setBanner(null); loadInitial(); }
function goDay(d) { if (!d) return goLive(); S.openSessions = null; S.sessionMeta = null; renderSessionBanner(); S.mode = 'day'; S.day = d; S.query = ''; $('#liveBtn').setAttribute('aria-pressed', 'false'); setBanner(); loadInitial(); }
function goSearch(q) { S.openSessions = null; S.sessionMeta = null; renderSessionBanner(); S.mode = 'search'; S.query = q; S.filter = q; $('#liveBtn').setAttribute('aria-pressed', 'false'); setBanner(); loadInitial(); }
function clearFilters() {
  S.filter = ''; $('#search').value = ''; S.app = null; S.kinds = new Set(['saw', 'voice', 'typed', 'nav', 'act']);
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
$('#newPill').addEventListener('click', () => { window.scrollTo({ top: 0, behavior: 'smooth' }); render(); });
window.addEventListener('scroll', () => { if (S.pending && window.scrollY < 80) render(); }, { passive: true });
$('#viewSeg').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) setView(b.dataset.view); });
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
$('#askForm').addEventListener('submit', (e) => { e.preventDefault(); const v = $('#askInput').value; $('#askInput').value = ''; ask(v); });
$('#askInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#askForm').requestSubmit(); } });
$('#dPrev').addEventListener('click', () => stepDetail(-1));
$('#dNext').addEventListener('click', () => stepDetail(1));
$('#dCopy').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('#dText').textContent); toast('Copied'); } catch { toast('Copy failed'); } });
$('#scrim').addEventListener('click', closeAll);
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeAll));
document.addEventListener('keydown', (e) => {
  if (!$('#pickerScrim').hidden || !$('#settingsScrim').hidden || !$('#helpScrim').hidden) return;   // dialogs handle their own keys
  const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName);
  if (e.key === 'Escape') { if (!$('#startMenu').hidden) { closeMenu(); $('#startBtn').focus(); } else if (document.querySelector('.drawer.open')) closeAll(); else if (typing) document.activeElement.blur(); return; }
  if ($('#detail').classList.contains('open') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { stepDetail(e.key === 'ArrowLeft' ? -1 : 1); e.preventDefault(); return; }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); $('#search').focus(); }
  if ((e.key === 'a' || e.key === 'A') && can('ask')) { e.preventDefault(); openDrawer('#ask'); }
});

// ------------------------------------------------------------------ settings
const ST = { cur: null, lastFocus: null };
async function openSettings() {
  ST.lastFocus = document.activeElement;
  $('#settingsScrim').hidden = false;
  $('#setWarn').hidden = true;
  try {
    ST.cur = await api('/api/settings');
    const browser = ST.cur.storage === 'browser';
    $('#setBrowser').hidden = !browser; $('#setFolder').hidden = browser;
    $('#setSave').hidden = $('#setReset').hidden = browser; $('#setCancel').textContent = browser ? 'Close' : 'Cancel';
    if (browser) { $('#setUsage').textContent = ST.cur.usage != null ? `Using ${fmtBytes(ST.cur.usage)} for ${ST.cur.sessions} session${ST.cur.sessions === 1 ? '' : 's'} and recent activity.` : ''; return; }
    $('#setDir').value = ST.cur.sessionsDir;
    $('#setDefault').textContent = ST.cur.isDefault ? 'Using the default folder.' : `Default: ${ST.cur.defaultSessionsDir}`;
    $('#setBrowse').hidden = !ST.cur.canPick;
    setRecWarn();
  } catch (e) { $('#setWarn').hidden = false; $('#setWarn').textContent = `Couldn’t load settings: ${e.message}`; }
  $('#setDir').focus();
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
$('#settingsBtn').addEventListener('click', openSettings);
$('#settingsClose').addEventListener('click', closeSettings);
$('#setCancel').addEventListener('click', closeSettings);
$('#settingsScrim').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeSettings(); });
document.addEventListener('keydown', (e) => {
  if ($('#settingsScrim').hidden) return;
  if (e.key === 'Escape') { e.preventDefault(); closeSettings(); }
  else if (e.key === 'Enter' && e.target.id === 'setDir') $('#setSave').click();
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
// The same UI runs as the Windows app (served by sp-viewer.mjs, installable as a PWA) and inside
// the browser extension (served by its background worker). It never branches on the flavour:
// status.features (built by features.mjs) says what this copy can do (caps), why not (why), and
// the few words that differ (text). Elements that need a capability carry data-needs="<cap>".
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
      h('span', { class: 'cap-mark', 'aria-label': v === true ? 'Yes' : v ? 'Partly' : 'No' }, icon(v === true ? 'check' : v ? 'alert' : 'x')),
      h('span', {}, label, f.why?.[key] ? h('small', {}, f.why[key]) : ''));
  }));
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
S.view = ['actions', 'sessions'].includes(localStorage.getItem('sp.view')) ? localStorage.getItem('sp.view') : 'timeline';
setView(S.view);
refreshStatus().then(loadInitial);
setInterval(() => { if (S.view === 'actions' && S.mode === 'live' && !S.openSessions && !document.hidden) loadActions(); }, 5000);
setInterval(() => { if (S.view === 'sessions' && !document.hidden) loadSessions(); }, 10_000);
setInterval(poll, 3000);
setInterval(refreshStatus, 4000);
setInterval(() => { if (S.mode === 'live' && !S.pending) document.querySelectorAll('.s-title .badge-live').length && render(); }, 30_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { refreshStatus(); poll(); } });
