// Synthetic activity for `node sp-viewer.mjs --demo`. Entirely fictional; used to
// develop/test the UI without recording anything. Events keep "happening" in real
// time so live mode can be exercised.

const SCRIPT = [
  { app: 'Code.exe', mins: 14, windows: ['app.ts — dashboard — Visual Studio Code', 'README.md — dashboard — Visual Studio Code'],
    texts: ['export function buildRows(events) { const rows = []; for (const ev of events) { …', '## Dashboard\nRun `npm run dev` then open http://localhost:5173'],
    typed: ['const total = rows.reduce((n, r) => n + r.count, 0);'], said: ['okay, rows are merging properly now'] },
  { app: 'chrome.exe', mins: 6, windows: ['Pull request #42: Add dark mode · acme/dashboard - Google Chrome'],
    url: 'https://github.com/acme/dashboard/pull/42', texts: ['Add dark mode #42 · 3 files changed · All checks have passed · Approve'],
    elements: ['Approve', 'Merge pull request', 'Confirm merge'] },
  { app: 'WindowsTerminal.exe', mins: 4, windows: ['npm run build'],
    texts: ['> dashboard@1.4.0 build\n> vite build\n✓ 412 modules transformed.\n✓ built in 2.31s'], typed: ['npm run build'] },
  { app: 'Discord.exe', mins: 5, windows: ['#general | Weekend Raiders - Discord'],
    texts: ['Sam: anyone up for a match at 9?\nAlex: yeah count me in'], typed: ['in! give me 10 min'], heard: ['you coming tonight or what'] },
  { app: 'chrome.exe', mins: 9, windows: ['Lo-fi beats to code to - YouTube - Google Chrome'], url: 'https://www.youtube.com/watch?v=demo',
    texts: ['Lo-fi beats to code to · 1.2M views · Subscribe'], heard: ['welcome back to the stream, today we have a chill mix'] },
  { app: 'Notepad.exe', mins: 3, windows: ['shopping-list.txt - Notepad'], texts: ['milk\neggs\ncoffee beans'], typed: ['coffee beans'] },
  { app: 'chrome.exe', mins: 4, windows: ['Weather forecast - Sydney - Google Chrome'], url: 'https://weather.example.com/sydney',
    texts: ['Minimise Maximise Restore Close Back Forward Reload Home View site information weather.example.com/sydney Zoom: 125% Demo Blocker Has access to this site Extensions Hidden toolbar buttons Managed bookmarks news recipes travel Menu containing hidden bookmarks All Bookmarks Skip to content Sydney · 27° Sunny · Tomorrow 24° showers'], elements: ['Hourly', '10-day'] },
  { app: 'chrome.exe', mins: 3, windows: ['Messenger | Facebook - Google Chrome'], url: 'https://www.facebook.com/messages/t/1000123?ref=bookmarks#top',
    texts: ['Chats · Mum · Active now'], typed: ['hi mum'], typedEl: 'Message', elements: ['Send'] },
  { app: 'chrome.exe', mins: 2, windows: ['Sign in - Google Accounts - Google Chrome'], url: 'https://accounts.google.com/v3/signin?continue=https%3A%2F%2Fmail.google.com',
    texts: ['Sign in · Welcome · Enter your password'], typed: ['correct-horse-battery'], typedEl: 'Enter your password', elements: ['Next'] },
  // the viewer itself: must never show up (see isSelf in actions.mjs)
  { app: 'chrome.exe', mins: 2, windows: ['Activity Log · sp-viewer - Google Chrome'], url: 'http://localhost:3040/',
    texts: ['Activity · Timeline · Actions'], elements: ['Actions', 'JSON'] },
  { idle: 7 },
  { app: 'Spotify.exe', mins: 2, windows: ['Spotify Premium'], texts: ['Now playing · Midnight Drive · Synthwave Mix'], elements: ['Play', 'Next'] },
];

const COLORS = { 'Code.exe': '#3b82f6', 'chrome.exe': '#eab308', 'WindowsTerminal.exe': '#64748b', 'Discord.exe': '#6366f1',
  'Notepad.exe': '#0ea5e9', 'Spotify.exe': '#22c55e' };

// Deterministic PRNG so the timeline is stable across polls.
function rng(seed) { return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; }; }

const BOOT = Date.now();
const ORIGIN = BOOT - 3 * 3600_000;           // history starts 3h before server start
const HORIZON = BOOT + 4 * 3600_000;          // and keeps going 4h into the future
const ALL = [];
const FRAMES = new Map();

(function generate() {
  const r = rng(42);
  let t = ORIGIN, frameId = 1, n = 0, i = 0;
  const push = (ev) => ALL.push({ id: `${ev.kind[0]}${n++}`, ...ev, time: new Date(t).toISOString() });
  while (t < HORIZON) {
    const s = SCRIPT[i++ % SCRIPT.length];
    if (s.idle) { t += s.idle * 60_000; continue; }
    const end = t + s.mins * 60_000 * (0.7 + r() * 0.6);
    let w = 0;
    push({ kind: 'input', action: 'app_switch', app: s.app, text: s.app });
    t += 400;
    while (t < end) {
      const win = s.windows[w % s.windows.length];
      push({ kind: 'input', action: 'window_focus', app: s.app, window: win, element: '' });
      const steps = 3 + Math.floor(r() * 5);
      for (let k = 0; k < steps && t < end; k++) {
        t += 4_000 + r() * 30_000;
        const roll = r();
        if (roll < 0.35) {
          const id = frameId++;
          const text = s.texts[Math.floor(r() * s.texts.length)];
          FRAMES.set(id, { app: s.app, window: win, text });
          push({ kind: 'screen', app: s.app, window: win, url: s.url, text, frame: id });
        } else if (roll < 0.6) {
          const el = s.elements && r() < 0.6 ? s.elements[Math.floor(r() * s.elements.length)] : '';
          const clicks = 1 + Math.floor(r() * 4);
          for (let c = 0; c < clicks; c++) { push({ kind: 'input', action: 'click', app: s.app, window: win, url: s.url, element: el }); t += 900; }
        } else if (roll < 0.72) {
          push({ kind: 'input', action: 'scroll', app: s.app, window: win });
        } else if (roll < 0.84 && s.typed) {
          push({ kind: 'input', action: 'text', app: s.app, window: win, url: s.url, element: s.typedEl ?? '', text: s.typed[Math.floor(r() * s.typed.length)] });
        } else if (roll < 0.92 && (s.said || s.heard)) {
          const heard = s.heard && (!s.said || r() < 0.5);
          const line = (heard ? s.heard : s.said)[0];
          push({ kind: 'audio', device: heard ? 'Speakers (output)' : 'Desktop Microphone (Demo USB Mic) (input)', text: line, direction: heard ? 'heard' : 'said' });
        }
      }
      w++;
    }
  }
  ALL.sort((a, b) => new Date(b.time) - new Date(a.time));
})();

let recording = true, stoppedAt = null, focusApps = [], savedApps = ['chrome'];
export function status() {
  return { recording, reachable: recording, can_control: true, focus: savedApps, active: { only: focusApps, audio_off: focusApps.length > 0, typing: false } };
}
export function setRecording(on, mode, apps) {
  recording = on; stoppedAt = on ? null : Date.now();
  if (on) { if (apps?.length) savedApps = apps; focusApps = mode === 'focus' ? savedApps : []; }
  return true;
}

// The window picker: a few fake open windows with drawn thumbnails (SVG data URLs, no screenshots).
const thumb = (bg, bar, lines) => 'data:image/svg+xml;base64,' + Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="${bg}"/>` +
  `<rect width="320" height="22" fill="${bar}"/>` + lines.map((w, i) => `<rect x="16" y="${40 + i * 18}" width="${w}" height="8" rx="4" fill="#ffffff" opacity=".35"/>`).join('') + '</svg>').toString('base64');
export function windows() {
  return [
    { process: 'chrome.exe', name: 'Google Chrome', title: 'Inbox (12) - Gmail - Google Chrome', minimized: false, thumb: thumb('#1f2430', '#eab308', [220, 180, 260, 140, 200]) },
    { process: 'chrome.exe', name: 'Google Chrome', title: 'Messenger | Facebook - Google Chrome', minimized: false, thumb: thumb('#1f2430', '#eab308', [120, 240, 160]) },
    { process: 'Notepad.exe', name: 'Notepad', title: '*shopping-list.txt - Notepad', minimized: false, thumb: thumb('#202020', '#14b8a6', [140, 90, 120]) },
    { process: 'Notepad.exe', name: 'Notepad', title: 'notes.txt - Notepad', minimized: true, thumb: null },
    { process: 'Code.exe', name: 'Visual Studio Code', title: 'app.ts - dashboard - Visual Studio Code', minimized: false, thumb: thumb('#1e1e1e', '#3b82f6', [200, 160, 240, 120, 180, 220]) },
    { process: 'Discord.exe', name: 'Discord', title: '#general | Gaming - Discord', minimized: false, thumb: thumb('#313338', '#6366f1', [180, 220, 140]) },
    { process: 'WindowsTerminal.exe', name: 'Windows Terminal', title: 'npm run build', minimized: false, thumb: thumb('#0c0c0c', '#64748b', [160, 100, 220]) },
    { process: 'Spotify.exe', name: 'Spotify', title: 'Spotify', minimized: true, thumb: null },
  ];
}

// Events in [start, end], newest first. While "recording" is off, nothing after the stop shows up.
export function events(start, end, limit, query) {
  const s = Date.parse(start), e = Math.min(Date.parse(end), Date.now(), stoppedAt ?? Infinity);
  const needle = query?.toLowerCase();
  const out = [];
  for (const ev of ALL) {
    const t = Date.parse(ev.time);
    if (t > e) continue;
    if (t < s) break;
    if (needle && ![ev.text, ev.window, ev.app, ev.url, ev.element].some((x) => x && x.toLowerCase().includes(needle))) continue;
    out.push(ev);
    if (out.length >= limit * 2) break;
  }
  return out;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export function frameSvg(id) {
  const f = FRAMES.get(id) ?? { app: 'Unknown', window: 'Unknown window', text: '' };
  const col = COLORS[f.app] ?? '#888';
  const lines = f.text.split('\n').slice(0, 6).map((l, i) =>
    `<text x="40" y="${150 + i * 34}" font-size="22" fill="#d4d4d8" font-family="Consolas,monospace">${esc(l.slice(0, 70))}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800" viewBox="0 0 1280 800">
<rect width="1280" height="800" fill="#18181b"/><rect width="1280" height="56" fill="${col}"/>
<text x="24" y="37" font-size="22" font-family="Segoe UI,sans-serif" fill="#0b0b0c" font-weight="600">${esc(f.window)}</text>
${lines}
<text x="1240" y="770" text-anchor="end" font-size="18" fill="#52525b" font-family="Segoe UI,sans-serif">demo frame #${id}</text></svg>`;
}

export function ask(question, out, done) {
  const steps = [
    ['activity_summary({"minutes_ago":60})', '6 apps, 84 frames'],
    ['search_screen_history({"query":"","minutes_ago":60,"limit":15})', '15 hits (of 212)'],
  ];
  let i = 0;
  const tick = () => {
    if (i < steps.length) { out({ step: steps[i][0] }); out({ result: steps[i][1] }); i++; return setTimeout(tick, 700); }
    out({ answer: `**Demo answer** (no model was called) for: “${question}”\n\n` +
      `In the last hour you mostly worked in **VS Code** on \`app.ts\` (~14 min), reviewed and merged **PR #42** in Chrome, ` +
      `ran \`npm run build\` in the terminal (built in 2.31s), and chatted in **Discord** #general about a 9pm match.\n\n` +
      `- 10:02 · VS Code — app.ts\n- 10:16 · Chrome — Pull request #42\n- 10:22 · Terminal — npm run build\n- 10:26 · Discord — #general` });
    out({ meta: 'demo | 2 tool round(s) | 1.4s total' });
    done();
  };
  setTimeout(tick, 300);
}
