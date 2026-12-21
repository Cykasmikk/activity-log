// Turns screenpipe's raw feed (screen captures, UI events, audio) into a short, sanitised
// list of things the USER did: opened an app, navigated to a site, clicked something,
// typed something, said something. What was merely on screen (OCR text, page content,
// speaker audio) is dropped.
//
// Each action:
//   { time, app, action, target?, url?, text?, count?, summary }
//   action: opened_app | navigated | viewed | clicked | scrolled | typed | copied | pasted | said
//
// Sanitising rules:
//   - URLs lose their query string and fragment (they often carry tokens, emails, IDs).
//   - Typed / copied text into anything that looks like a password, PIN or one-time-code field
//     is replaced by "[redacted]"; the action itself is kept.
//   - Text is whitespace-collapsed and capped at 500 characters.
//   - Repeats are merged: consecutive clicks on the same thing, scroll bursts, re-typed text.

const MAX_TEXT = 500;
const MERGE_MS = 90_000;

const APP_NAMES = {
  'chrome.exe': 'Chrome', 'msedge.exe': 'Edge', 'firefox.exe': 'Firefox', 'brave.exe': 'Brave', 'opera.exe': 'Opera',
  'windowsterminal.exe': 'Terminal', 'cmd.exe': 'Command Prompt', 'powershell.exe': 'PowerShell', 'code.exe': 'VS Code',
  'cursor.exe': 'Cursor', 'explorer.exe': 'File Explorer', 'notepad.exe': 'Notepad', 'discord.exe': 'Discord',
  'telegram.exe': 'Telegram', 'slack.exe': 'Slack', 'spotify.exe': 'Spotify', 'steam.exe': 'Steam', 'steamwebhelper.exe': 'Steam',
  'winword.exe': 'Word', 'excel.exe': 'Excel', 'powerpnt.exe': 'PowerPoint', 'outlook.exe': 'Outlook', 'olk.exe': 'Outlook',
  'ms-teams.exe': 'Teams', 'teams.exe': 'Teams', 'zoom.exe': 'Zoom', 'obsidian.exe': 'Obsidian', 'notion.exe': 'Notion',
  'claude.exe': 'Claude', 'systemsettings.exe': 'Settings', 'taskmgr.exe': 'Task Manager',
};
// Virtual machine / remote desktop windows: the host only sees the VM's window, not the apps in
// it. Name the VM from the window title so the log says which machine had focus.
const VM_HOSTS = [
  [/^vmconnect\.exe$/i, 'Hyper-V', (t) => t.match(/^(.+?) on .+ - Virtual Machine Connection$/)?.[1]],
  [/^qemu-system-.*\.exe$/i, 'QEMU', (t) => t.match(/^QEMU \((.+)\)/)?.[1] ?? t.match(/^(.+?) - QEMU/)?.[1]],
  [/^(virtualboxvm|virtualbox)\.exe$/i, 'VirtualBox', (t) => t.match(/^(.+?) \[[^\]]+\]/)?.[1]],
  [/^(vmware|vmware-vmx|vmplayer)\.exe$/i, 'VMware', (t) => t.replace(/ - VMware.*$/, '') || null],
  [/^(remote-viewer|virt-viewer|virt-manager)\.exe$/i, 'QEMU/KVM', (t) => t.replace(/ - (Remote|Virt|Virtual Machine) .*$/i, '').replace(/ on QEMU\/KVM.*$/i, '') || null],
  [/^(mstsc|msrdc)\.exe$/i, 'Remote Desktop', (t) => t.replace(/ - Remote Desktop Connection$/, '') || null],
  [/^(vncviewer|tvnviewer|tightvnc|realvnc-vncviewer|uvnc_viewer)\.exe$/i, 'VNC', (t) => t.replace(/\s+[-–—(]\s*(Tight|Real|Ultra)?VNC.*$/i, '').replace(/^VNC Viewer\s*[-–—]\s*/i, '') || null],
  [/^(wfica32|cdviewer|selfservice)\.exe$/i, 'Citrix', (t) => t.replace(/\s+[-–—]\s+(Desktop Viewer|Citrix.*)$/i, '') || null],
  [/^vmrc\.exe$/i, 'VMware', (t) => t.replace(/ - VMware Remote Console.*$/i, '') || null],
];
export function vmOf(app, title = '') {
  const t = String(title ?? '').slice(0, 400);                  // a window title, cut before any regex
  for (const [re, kind, name] of VM_HOSTS) if (re.test(String(app ?? '').slice(0, 200))) return { kind, name: (name(t) ?? '').trim() || null };
  return null;
}

// a VM's name as the screen reader gave it: short, trimmed, or nothing
export const vmName = (v) => { const t = typeof v === 'string' ? v.trimStart().slice(0, 400).trim() : ''; return t ? t.replace(/\s+/g, ' ').slice(0, 80) : undefined; };   // cut before the regex

// Display name for an app: raw Windows process names ("slack.exe", "vmconnect.exe") and display names ("Slack",
// "Hyper-V") come out the same, so a platform or VM is one key whichever recorder named it.
export function appName(a) {
  if (!a) return null;
  a = String(a).slice(0, 200);                                   // an app name: cut before any regex
  if (APP_NAMES[a.toLowerCase()]) return APP_NAMES[a.toLowerCase()];
  const exe = /\.exe$/i.test(a) ? a : `${a}.exe`;
  for (const [re, kind] of VM_HOSTS) if (re.test(exe)) return kind;
  return APP_NAMES[exe.toLowerCase()] ?? a.replace(/\.exe$/i, '').replace(/^./, (c) => c.toUpperCase());
}

const TITLE_SUFFIX = /\s+[-–—]\s+(Google Chrome|Microsoft​? Edge|Mozilla Firefox|Brave|Opera|Discord|Visual Studio Code|Cursor|Notepad|Spotify Premium|Claude)$/i;
const cleanTitle = (w) => String(w ?? '').slice(0, 1000).replace(TITLE_SUFFIX, '').replace(/^[^\p{L}\p{N}(\[#*]+/u, '').trim();
const cleanText = (s) => String(s ?? '').slice(0, MAX_TEXT * 4).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);

// https://www.facebook.com/messages/t/123?ref=x#y -> { url: 'https://www.facebook.com/messages/t/123', site: 'facebook.com' }
export function cleanUrl(u) {
  if (!u) return null;
  u = String(u).slice(0, 4096);                                   // an address: cut before parsing (browsers stop near 2 MB, we need the site)
  try {
    const x = new URL(/^[a-z][\w+.-]*:\/\//i.test(u) ? u : `https://${u}`);
    if (!/^https?:$/.test(x.protocol)) return null;
    const path = x.pathname === '/' ? '' : x.pathname.replace(/\/$/, '');
    return { url: `${x.protocol}//${x.host}${path}`, site: x.hostname.replace(/^www\./, '') };
  } catch { return null; }
}

const SECRET_FIELD = /pass(word|code|phrase)?|pwd|\bpin\b|one[- ]?time|otp|2fa|mfa|verification code|security code|cvv|cvc|secret|api[ _-]?key|token/i;
export const isSecretField = (ev) => SECRET_FIELD.test(`${String(ev.element ?? '').slice(0, 400)} ${String(ev.role ?? '').slice(0, 100)}`);   // cut before the regex

const TYPING = /^(text|key|keypress|keyboard|type|typing|text_input)$/i;
const kindOf = (ev) => {
  if (ev.kind === 'screen') return 'screen';
  if (ev.kind === 'audio') return ev.direction === 'heard' ? null : 'said';
  const a = (ev.action ?? '').toLowerCase();
  if (a === 'app_switch') return ev.away ? 'switched_away' : 'switched_app';
  if (a === 'ai_message') return ev.role === 'user' ? 'sent_message' : ev.role === 'assistant' ? 'ai_reply' : null;
  if (a === 'window_focus') return 'viewed';
  if (a === 'click' || a === 'mouse') return 'clicked';
  if (a === 'scroll') return 'scrolled';
  if (a === 'copy' || a === 'clipboard') return 'copied';
  if (a === 'paste') return 'pasted';
  if (TYPING.test(a)) return 'typed';
  return null;
};

const titleKey = (t) => t.replace(/[\d.,:%+\-−–▲▼↑↓()$€£¥]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
// Chrome's own short-lived windows and dialogs
const TRANSIENT_TITLE = /^(untitled|new tab|cast tab|restore pages\?|leave site\?|reload site\?|chrome)$/i;

const q = (s) => `'${s}'`;
const short = (t, n = 240) => { const x = (t ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n - 1) + '…' : x; };
function summarise(a) {
  switch (a.action) {
    case 'opened_app': return `Opened ${a.app}`;
    case 'switched_app': return a.vm ? `Switched to virtual machine ${a.vm.name ? q(a.vm.name) + ' ' : ''}(${a.vm.kind})` : `Switched to ${a.app}`;
    case 'switched_away': return 'Switched to an app that isn’t recorded';
    case 'sent_message': return `Sent to ${a.app}: ${q(short(a.text))}`;
    case 'ai_reply': return `${a.app} replied: ${q(short(a.text))}`;
    case 'navigated': return `Navigated to ${a.target}`;
    case 'viewed': return `Viewed ${q(a.target)}`;
    case 'clicked': return `Clicked ${a.target ? q(a.target) : 'in ' + a.app}${a.count > 1 ? ` (${a.count}×)` : ''}`;
    case 'scrolled': return `Scrolled${a.target ? ' ' + q(a.target) : ''}`;
    case 'typed': return a.text === '[redacted]' ? `Typed something hidden${a.target ? ' in ' + q(a.target) : ''} (likely a password)`
      : `Typed ${q(a.text)}${a.target ? ' in ' + q(a.target) : a.window ? ' in ' + q(a.window) : ''}${a.entered ? ' and pressed Enter' : ''}`;
    case 'copied': return `Copied ${q(a.text)}`;
    case 'pasted': return `Pasted ${q(a.text)}`;
    case 'said': return `Said ${q(a.text)}`;
  }
  return a.action;
}

// events: the viewer's feed format, any order. Returns actions oldest-first.
export function toActions(events) {
  const chron = [...events].sort((x, y) => Date.parse(x.time) - Date.parse(y.time));
  const out = [];
  let lastSite = null, lastTitle = null, lastApp = null;
  let focusApp = null;              // app that has focus, or '(away)' for an app that isn't recorded
  const last = () => out[out.length - 1];
  const emit = (ev, action, extra = {}) => {
    const a = { time: ev.time, app: ev.kind === 'audio' ? null : appName(ev.app), action, ...extra,
      seen: ev.seen === true || undefined,                   // read off the screen by a model, not recorded input
      in_vm: vmName(ev.in_vm) };                             // done inside this virtual machine (read off the screen)
    for (const k of Object.keys(a)) if (a[k] == null || a[k] === '') delete a[k];
    out.push(a);
    return a;
  };

  for (const ev of chron) {
    const kind = kindOf(ev);
    if (!kind) continue;
    const t = Date.parse(ev.time);
    const app = appName(ev.app);

    // Navigation is inferred from the URL any event carries (captures included).
    const u = cleanUrl(ev.url);
    if (u && ev.kind !== 'audio' && u.site !== lastSite) {
      lastSite = u.site;
      emit(ev, 'navigated', { target: u.site, url: u.url });
    }
    // Only an explicit app_switch row produces "switched_app"; other rows just track the current app.
    if (kind !== 'switched_app' && kind !== 'switched_away' && ev.kind !== 'audio' && app) lastApp = app;

    switch (kind) {
      case 'screen': break;                                   // what was on screen isn't a user action
      case 'switched_app':                                    // every focus change between apps
        if (app && app !== focusApp) { const vm = vmOf(ev.app, ev.window); emit(ev, 'switched_app', vm ? { vm } : {}); focusApp = app; lastApp = app; lastTitle = null; lastSite = null; }
        break;
      case 'switched_away':
        if (focusApp !== '(away)') { emit(ev, 'switched_away'); focusApp = '(away)'; lastTitle = null; }
        break;
      case 'sent_message': case 'ai_reply': {
        const text = (ev.text ?? '').trim().slice(0, 8000);
        if (!text) break;
        if (kind === 'sent_message') {
          // Already logged as typed text? Keep one entry, with the app's exact copy of the message:
          // the keystroke record can hold deleted letters ("wbut" for "but") and miss the start.
          const norm = (x) => (x ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
          const sub = (a, b) => { let i = 0; for (const ch of b) if (ch === a[i]) i++; return i === a.length; };
          const n = norm(text);
          const p = out.slice(-12).reverse().find((x) => x.action === 'typed' && x.app === app && t - Date.parse(x.time) < 180_000 && x.text !== '[redacted]'
            && (sub(n, norm(x.text)) || sub(norm(x.text), n) || n.startsWith(norm(x.text)) || norm(x.text).startsWith(n)));
          if (p) { p.text = text.slice(0, 2000); p.exact = true; if (!p.target) p.target = cleanTitle(ev.window) || undefined; break; }
        }
        emit(ev, kind, { text, target: cleanTitle(ev.window) || null });
        break;
      }
      case 'viewed': {
        if (app && focusApp === '(away)') focusApp = app;
        const title = cleanTitle(ev.window);
        // Live titles (prices, unread counts, timers) change every second: compare without numbers.
        const key = titleKey(title);
        if (!title || TRANSIENT_TITLE.test(title) || key === lastTitle || title.toLowerCase() === (app ?? '').toLowerCase()) break;
        lastTitle = key;
        const vm = vmOf(ev.app, ev.window);
        if (vm) {                                               // name the VM instead of "Viewed '<title>'"
          const p = last();
          if (p && p.action === 'switched_app' && p.app === app) { p.vm = vm; break; }
          emit(ev, 'switched_app', { vm }); break;
        }
        emit(ev, 'viewed', { target: title });
        break;
      }
      case 'clicked': {
        const target = cleanText(ev.element).slice(0, 80) || null;
        if (!target) break;                                   // screenpipe often can't say what was clicked: "Clicked in Chrome" is noise
        const p = last();
        if (p && p.action === 'clicked' && p.app === app && (p.target ?? null) === target && t - Date.parse(p.time) < MERGE_MS) { p.count = (p.count ?? 1) + 1; break; }
        emit(ev, 'clicked', { target });
        break;
      }
      case 'scrolled': {
        const p = last();
        if (p && p.action === 'scrolled' && p.app === app && t - Date.parse(p.time) < MERGE_MS) break;
        emit(ev, 'scrolled', { target: cleanTitle(ev.window) || null });
        break;
      }
      case 'typed': case 'copied': case 'pasted': {
        const text = isSecretField(ev) ? '[redacted]' : cleanText(ev.text);
        if (!text) break;
        const p = last();
        // keyboard rows can arrive as growing prefixes ("hi", "hi m", "hi mum"): keep the latest
        if (p && p.action === kind && p.app === app && t - Date.parse(p.time) < MERGE_MS && text !== '[redacted]' && text.startsWith(p.text)) { p.text = text; if (ev.entered) p.entered = true; break; }
        if (p && p.action === kind && p.text === text) break;
        emit(ev, kind, { text, target: kind === 'typed' ? cleanText(ev.element).slice(0, 80) || null : null,
          window: kind === 'typed' && !ev.element ? cleanTitle(ev.window).slice(0, 80) || null : null,
          entered: kind === 'typed' && ev.entered ? true : null });
        break;
      }
      case 'said': {
        const text = cleanText(ev.text);
        if (!text) break;
        const p = last();
        if (p && p.action === 'said' && t - Date.parse(p.time) < 60_000) { if (!p.text.endsWith(text)) p.text = cleanText(`${p.text} ${text}`); break; }
        emit(ev, 'said', { text });
        break;
      }
    }
  }
  for (const a of out) a.summary = summarise(a);
  return out;
}

// ---------------------------------------------------------------- typed-text chunks
// screenpipe flushes its typing buffer on every short pause, so "cats" can arrive as "cat" +
// "s\n" 0.7 s apart (seen on real data 2026-12-04). Join consecutive text rows back into one
// entry while it's plausibly the same field:
//   - next piece starts within JOIN_MS of the previous one,
//   - the previous piece didn't end with Enter/Tab (submitted / moved to the next field),
//   - no click, app switch or Ctrl/Alt shortcut in between (any of those can move the cursor).
// rows: input rows in the feed format with `raw` = untouched text_content. Any order in, same order out.
const JOIN_MS = 6_000;
const BREAKS_TYPING = (r) => /^(click|app_switch)$/i.test(r.action ?? '')
  || (/^key$/i.test(r.action ?? '') && (r.mods > 0 || r.keyCode === 9 || r.keyCode === 13));
export function joinTypingChunks(rows) {
  const chron = [...rows].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  const absorbed = new Set();
  const merged = new Map();                                    // id of first piece -> joined row
  let cur = null, lastT = 0;
  for (const r of chron) {
    const t = Date.parse(r.time);
    if (/^text$/i.test(r.action ?? '')) {
      const raw = r.raw ?? '';
      if (cur && t - lastT <= JOIN_MS && !/[\n\t]$/.test(cur.raw)) {
        cur.raw += raw; cur.pieces++; lastT = t; absorbed.add(r.id);
        cur.app ??= r.app; cur.window ??= r.window; cur.url ??= r.url; if (!cur.element) cur.element = r.element;
        continue;
      }
      cur = { ...r, raw, pieces: 1 }; lastT = t; merged.set(r.id, cur);
      continue;
    }
    if (BREAKS_TYPING(r)) cur = null;
  }
  return rows.filter((r) => !absorbed.has(r.id)).map((r) => {
    const m = merged.get(r.id);
    if (!m) return r;
    const out = { ...m, entered: /\n\s*$/.test(m.raw) || undefined };
    if (out.pieces === 1) delete out.pieces;
    return out;
  });
}

// ---------------------------------------------------------------- typed-text attribution
// On Windows screenpipe stores typed text as `text` rows with NO app, window, URL or field:
// the buffer is flushed when typing pauses or focus moves. The context lives on the
// neighbouring rows: the app/window of the last event before it, and the focused text field on
// the nearest window_focus/click row (sometimes logged just AFTER the flush). Without this,
// focus mode drops every typed row (no app = not Chrome) and password fields can't be detected.
const EDITABLE_ROLE = /^(edit|text|combobox|combo ?box|searchbox|textbox|password|document)$/i;
const isTextEvent = (e) => e.kind === 'input' && TYPING.test(e.action ?? '') || (e.kind === 'input' && /^(clipboard|copy|paste)$/i.test(e.action ?? ''));
const movedBetween = (chron, a, b, win) => {
  for (let k = a + 1; k < b; k++) {
    const x = chron[k];
    if (x.kind !== 'input' || isTextEvent(x)) continue;
    if (/^(click|app_switch)$/i.test(x.action ?? '')) return true;
    if (win && x.window && cleanTitle(x.window) !== cleanTitle(win)) return true;
  }
  return false;
};
export function attributeTyping(events) {
  const chron = [...events].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  return events.map((e) => {
    if (!isTextEvent(e) || (e.app && e.element)) return e;
    const t = Date.parse(e.time);
    const i = chron.indexOf(e);
    let ctx = null;                                   // last event with an app, within 2 min before
    for (let j = i - 1; j >= 0 && t - Date.parse(chron[j].time) < 120_000; j--) {
      const c = chron[j];
      if (c.kind !== 'audio' && c.app && !isTextEvent(c)) { ctx = c; break; }
    }
    let field = null, best = Infinity;                // nearest focused text field, -10 s .. +3 s
    for (let j = Math.max(0, i - 60); j < Math.min(chron.length, i + 30); j++) {
      const c = chron[j], d = Date.parse(c.time) - t;
      if (c.kind !== 'input' || !c.element || !EDITABLE_ROLE.test(c.role ?? '') || /^document$/i.test(c.role) || d < -10_000 || d > 3_000) continue;
      // The field name is only trusted if nothing could have moved the cursor between it and the
      // typing. Real case: switching Messenger chats logged "Kirren Horne" with the OLD composer
      // "Write to Mahabharata Chat", then the click into Kirren's box wasn't logged as a field.
      if (movedBetween(chron, Math.min(i, j), Math.max(i, j), c.window)) continue;
      const score = d <= 0 ? -d : d * 2;              // prefer a field focused before the text
      if (score < best) { best = score; field = c; }
    }
    if (!ctx && !field) return e;
    const src = ctx ?? field;
    return { ...e, app: e.app ?? src.app, window: e.window ?? src.window, url: e.url ?? src.url,
      element: e.element || field?.element || undefined, role: e.role ?? field?.role, attributed: true };
  });
}

// ---------------------------------------------------------------- hidden typing (passwords)
// screenpipe can't tell us a field was a password: the text row has no field info and the
// in-page focus change isn't logged. But a password box shows dots, so its text never appears
// in the screen captures, while a normal field's text does ("Message hi mum"). Verified on a
// real recording 2026-12-04. Rule: if captures of the same app exist around the typing and
// none of them contains the typed text, hide it.
const norm = (s) => (s ?? '').toLowerCase().replace(/\[ip_address\]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// OCR confuses 0/o and 1/l/i; compare on a folded alphabet
const fold = (s) => s.replace(/o/g, '0').replace(/[il|]/g, '1');
function seenOnScreen(typed, screenTexts) {
  const toks = [...new Set(norm(typed).split(' ').filter((w) => w.length >= 2))];
  if (!toks.length) return true;                                     // nothing checkable (e.g. "?")
  return screenTexts.some((raw) => {
    const hay = fold(` ${norm(raw)} `);
    // the last word may be cut off in a capture taken mid-typing ("hi mu" for "hi mum")
    const hit = toks.filter((w, i) => hay.includes(fold(w))
      || (i === toks.length - 1 && w.length >= 3 && !(/\p{L}/u.test(w) && /\p{N}/u.test(w)) && hay.includes(' ' + fold(w.slice(0, Math.max(2, Math.ceil(w.length * 0.6))))))).length;
    return hit / toks.length >= 0.6;
  });
}
export function hideUnseenTyping(events, rawScreen = (e) => e.text) {
  const screens = events.filter((e) => e.kind === 'screen' && e.app).map((e) => ({ t: Date.parse(e.time), app: e.app, text: rawScreen(e) }));
  return events.map((e) => {
    if (e.kind !== 'input' || !TYPING.test(e.action ?? '') || !e.text || e.text === '[redacted]') return e;
    const t = Date.parse(e.time);
    // captures taken while typing (keystrokes trigger them) and shortly after the flush
    const near = screens.filter((s) => s.t >= t - 20_000 && s.t <= t + 20_000 && (!e.app || s.app === e.app)).map((s) => s.text);
    if (!near.length) return e;
    const fixed = repairLostBackspaces(e.text, near);
    if (seenOnScreen(fixed, near)) return fixed === e.text ? e : { ...e, text: fixed, corrected: true };
    return { ...e, text: '[redacted]', hidden_reason: 'not shown on screen' };
  });
}

// A Backspace pressed right after screenpipe flushed a piece is lost, so the record keeps the
// deleted letters: typed "tigh", flush, Backspace, "ht" -> recorded "tighht", screen "tight!"
// (real case 2026-12-04). The final text is then a subsequence of the recorded one. For each
// typed word that isn't on screen, use the on-screen word that is that word minus 1-2 letters
// (same first letter). Not applied to password-like tokens (letters mixed with digits/symbols),
// so a hidden password is never "corrected" into something visible.
const isSubseq = (small, big) => { let i = 0; for (const ch of big) if (ch === small[i]) i++; return i === small.length; };
function repairLostBackspaces(text, screenTexts) {
  const words = new Map();
  for (const raw of screenTexts) for (const w of (raw ?? '').match(/[\p{L}\p{N}]+/gu) ?? []) words.set(w.toLowerCase(), w);
  return text.replace(/[\p{L}\p{N}]+/gu, (w, off) => {
    const lw = w.toLowerCase();
    if (w.length < 4 || words.has(lw)) return w;
    if (/\p{L}/u.test(w) && /\p{N}/u.test(w)) return w;                       // password-like
    if (/^[^\s]+$/.test(text) && /[^\p{L}\p{N}!?.,'’]/u.test(text)) return w;  // single token with symbols
    const maxDrop = w.length >= 6 ? 2 : 1;
    let best = null;
    for (const [lc, orig] of words) {
      const drop = lw.length - lc.length;
      if (drop < 1 || drop > maxDrop || lc[0] !== lw[0] || !isSubseq(lc, lw)) continue;
      if (!best || lc.length > best.length) best = orig;
    }
    if (!best) return w;
    return w[0] === w[0].toUpperCase() ? best : best.toLowerCase();
  });
}

// ---------------------------------------------------------------- screen text
// Screen text comes from the accessibility tree, which for a browser starts with the browser's
// own UI: window buttons, tab strip, address bar, extension buttons, the whole bookmarks bar.
// That noise often fills the entire (capped) snippet before any page content. Cut it.
const BROWSER_APP = /^(chrome|msedge|brave|opera|vivaldi|firefox|arc)(\.exe)?$/i;
// Window controls / toolbar the browser UI starts with; used to confirm the text really begins with browser UI.
const BROWSER_START = /\b(Minimi[sz]e|Maximi[sz]e|Back Forward|Reload|Refresh)\b/;
// The last elements of the browser UI, before the page. Cut after the furthest one present.
const BROWSER_UI_END = [
  'All Bookmarks', 'All bookmarks', 'Menu containing hidden bookmarks', 'Other bookmarks', 'Other favorites', 'Mobile bookmarks',
  'Managed bookmarks', 'Hidden toolbar buttons', 'Customise and control Google Chrome', 'Customize and control Google Chrome',
  'Settings and more', 'Browser essentials', 'Close side panel', 'Open application menu', 'Extensions',
];
// Leftover accessibility boilerplate anywhere in the text.
const A11Y_NOISE = [
  /\bSkip to (main )?content\b/gi, /\bSkip to (main )?navigation\b/gi, /\bUsing \w+ with screen readers\b/gi,
  /\bMinimi[sz]e Maximi[sz]e( Restore)? Close\b/g, /\bMinimi[sz]e (Restore|Maximi[sz]e) Close\b/g,
  /\bHas access to this site\b/g, /\bZoom: \d+%/g,
];

export const SCREEN_TEXT_MAX = 20_000;          // characters of one picture's text looked at (cut before any regex)
export function cleanScreenText(text, app = '') {
  let s = String(text ?? '').slice(0, SCREEN_TEXT_MAX).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (BROWSER_APP.test(app ?? '') && BROWSER_START.test(s.slice(0, 300))) {
    let cut = 0;
    for (const a of BROWSER_UI_END) {
      const i = s.indexOf(a);                       // first occurrence = the browser's own one
      if (i >= 0 && i < 4000) cut = Math.max(cut, i + a.length);
    }
    if (cut) s = s.slice(cut);
  }
  for (const re of A11Y_NOISE) s = s.replace(re, ' ');
  // "Inbox Inbox", "Skip to content Skip to content": drop immediate repeats of the same phrase
  s = s.replace(/\s+/g, ' ').replace(/(\b[^ ].{2,80}?)(?: \1\b)+/g, '$1');
  return s.replace(/^[\s·|–—-]+|[\s·|–—-]+$/g, '').trim();
}

// The viewer's own page: its tab title carries the "sp-viewer" marker (older builds were titled
// "Activity log"), and its URL is localhost:<viewer port>. start-screenpipe.ps1 also tells the
// recorder to ignore windows titled "sp-viewer", but UI events (clicks, focus) are stored
// regardless, so this filter is what actually breaks the "logging myself reading my log" loop.
export const SELF_MARKER = 'sp-viewer';
export function isSelf(ev, port = 3040) {
  if (/sp-viewer/i.test(ev.window ?? '') || /^activity log(\s+[-–—]\s+|$)/i.test(ev.window ?? '')) return true;
  if (ev.url) {
    try { const u = new URL(ev.url); if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname) && Number(u.port) === Number(port)) return true; } catch {}
  }
  return false;
}
