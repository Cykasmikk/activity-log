// Works out what the user DID from what they share: when the shared screen settles after a
// change, the "before" and "after" pictures go to the vision model (ai-client.mjs: LiteLLM /
// vLLM in production, Ollama for testing), which says which app and window are in front and what
// happened between the two (typed, clicked, switched, opened…). Those become ordinary activity
// events marked `seen: true`, so Actions, Timeline, Sessions and Ask AI use them like any other,
// and the UI labels them "seen on screen": they are read off pictures, not recorded keystrokes.
//
// Works inside a shared VM window too: the model reads the guest's apps and windows.
//
// Training telemetry (web/trajectory.mjs): the model also says, per action, where it happened (point and box on a
// 0-1000 grid of the picture), the target's role, keys, scroll, a one-line "why" and its confidence. Every part of its
// answer is validated here (validateLook: types, the action vocabulary, ranges, lengths) and redacted (redact.mjs);
// what doesn't validate is dropped, never trusted. The user's events are made from the validated look exactly as
// before and never carry the training-only fields; the whole validated look goes to onLook (the trainer).
import { redactCap } from '../redact.mjs';

const SETTLE_MS = 3000;          // screen unchanged this long = a step finished
const MAX_WAIT_MS = 20_000;      // constantly changing (video, scrolling): look anyway
const SECRET = /pass(word|code|phrase)?|pwd|\bpin\b|one[- ]?time|otp|2fa|mfa|verification|security code|cvv|cvc|secret|api[ _-]?key|token/i;

const PROMPT = `You watch screenshots of a computer that an analyst shared, and log what THEY did, for their own work notes.
You get the screen BEFORE and AFTER a change (or one screenshot for the first look).
The shared picture may be one app, a browser tab, a whole desktop, or a virtual machine window with its own apps inside: name the app the user is working in (inside the VM if it is one).
Virtual machines and remote desktops (VMware, VirtualBox, Hyper-V / Virtual Machine Connection, Remote Desktop / RDP, QEMU/KVM, virt-viewer,
Parallels, Citrix, VNC / noVNC, Guacamole, Kasm, Proxmox or vSphere consoles, often inside a browser tab): look INSIDE the guest screen.
Report the guest's app in "app", the guest's window or browser tab title in "window", the guest browser's address in "url", and the
VM or remote machine's name (or the host app's name, e.g. "VMware Workstation", if no name is shown) in "vm". Never report the host window's title.
Web apps in a browser tab (Messenger, Slack, Teams, Outlook Web, Discord, WhatsApp Web, Jira, GitHub, Google Docs and the like): "app" is the
browser, "window" is the tab's title as shown (e.g. "Messenger | Bob Smith", "#general - Slack"), never the browser's name alone, and "url"
is the address bar's address.
Group chats and channels: keep the FULL group or channel name in "window" as shown in the tab or conversation header, with the member
count if one is shown (e.g. "Ops Team (5) | Messenger", "#general - Slack", "Alice, Bob, Charlie | Messenger"). Never shorten a group's
header to one member's name: that would make a group chat look like a 1-on-1 conversation.
Reply with JSON only:
{"app": "app in front, e.g. Excel, Chrome, Outlook, File Explorer, Terminal",
 "window": "its window or tab title as shown, or the document/page name (for a browser: the tab title, not the browser's name)",
 "vm": "the virtual machine's or remote desktop's name if the picture shows one, else null",
 "url": "the page address if a browser address bar is visible (inside the VM if it is one), else null",
 "actions": [ {"type": "click|double_click|right_click|type|key|hotkey|scroll|drag|switch_app|navigate|wait",
               "target": "the field, button, link or item (as labelled on screen)",
               "role": "what the target is: button, link, textbox, menuitem, tab, checkbox, list item, icon, ...",
               "point": [x, y] where the action happened, on a 0-1000 grid of the picture (0,0 top left; 1000,1000 bottom right),
               "bbox": [x1, y1, x2, y2] the target's box on the same 0-1000 grid,
               "text": "for type: exactly the text that was entered (only what is new in AFTER)",
               "entered": true if they evidently submitted it (search ran, message sent),
               "keys": ["Enter"] or ["Ctrl", "C"] for key and hotkey,
               "scroll": {"dx": 0, "dy": 300} if a scroll is visible (pixels, down/right positive),
               "thought": "one short reason the user did this",
               "confidence": 0.0-1.0 } ],
 "confidence": 0.0-1.0}
Leave out any field you can't see (no guessed coordinates).
Rules: list only what the user evidently did between BEFORE and AFTER, in order; [] if nothing (e.g. a page just loaded or a video played).
Typed text is new text in an input, document, chat box or terminal; text that appeared because a page loaded is NOT typed.
When a message is sent (entered: true), or a new chat bubble appears in AFTER, give the COMPLETE message exactly as sent, word for
word, never only the part added since BEFORE. Sent messages often sit in coloured or dark chat bubbles with white or light text:
read the text inside the bubble carefully.
Never copy text from password, PIN or one-time-code fields: use "text": "[hidden]".
Do not describe what is on screen, only the user's actions. Be literal; do not guess beyond the pictures.`;

// Settled pictures wait in a first-in-first-out queue while the model looks at earlier ones: a large vision
// model takes ~30 s a look, far longer than a person stays on a page, and keeping only the newest picture
// dropped every page visited in between. When the queue is full an interior picture is thinned (the one
// closest in time to the picture before it), so the first and the latest transitions always survive.
export const MAX_QUEUE = 12;

// A picture still settling is normally replaced by the next one (the screen is still changing). But when the next
// one is a different page, the one before it is a finished step and must be read: pressing Enter in a chat and
// switching tab 0.5-2.5 s later otherwise lost the picture of the sent message. So a transition queues it at once.
const GENERIC_TITLE = /^(|shared (window|screen|tab)|(chrome|edge|firefox|browser)\s*[-–—]\s*shared (window|screen|tab)|entire screen|screen \d+|window)$/i;
const SENT = /\b(sending\.?|sent|delivered)\b/i;
const wordsOf = (t) => new Set(String(t ?? '').toLowerCase().split(/[^\p{L}\p{N}@.]+/u).filter((w) => w.length > 1));
function overlap(a, b) {
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both || 1);
}
export function isTransition(prev, next) {
  if (!prev || !next) return false;
  if (prev.words.size >= 5 && next.words.size >= 5 && overlap(prev.words, next.words) < 0.35) return true;
  const pt = String(prev.title ?? '').trim(), nt = String(next.title ?? '').trim();
  if (pt !== nt && !GENERIC_TITLE.test(pt) && !GENERIC_TITLE.test(nt)) return true;
  return SENT.test(prev.text ?? '') && (prev.text ?? '') !== (next.text ?? '');
}

// ---------------------------------------------------------------- validating the model's answer
export const ACTION_TYPES = Object.freeze(['click', 'double_click', 'right_click', 'type', 'key', 'hotkey', 'scroll', 'drag', 'switch_app', 'navigate', 'wait']);
const LEGACY_TYPES = { typed: 'type', clicked: 'click', switched_app: 'switch_app', navigated: 'navigate', scrolled: 'scroll', opened: 'navigate' };
const MAX_ACTIONS = 12, GRID = 1000, GRID_SLACK = 5, MAX_SCROLL = 10_000;
const NULLISH = /^(null|none|n\/a|unknown)$/i;
const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v.trim() && !NULLISH.test(v.trim()) ? v.trim() : null);
// redacted first, then capped (redact.mjs redactCap): a secret at the cut never survives as a short fragment
const safe = (v, n) => { const t = str(v); return t === null ? null : (redactCap(t, n).trim() || null); };
const unit = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null);
// a coordinate on the 0-1000 grid: a little overshoot is clamped, anything further off (or not a number) is refused
const coord = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= -GRID_SLACK && v <= GRID + GRID_SLACK ? Math.round(Math.min(GRID, Math.max(0, v))) : null);
function point(v) {
  if (!Array.isArray(v) || v.length !== 2) return undefined;
  const p = v.map(coord);
  return p.every((x) => x !== null) ? p : undefined;
}
function box(v) {
  if (!Array.isArray(v) || v.length !== 4) return undefined;
  const b = v.map(coord);
  return b.every((x) => x !== null) && b[0] <= b[2] && b[1] <= b[3] ? b : undefined;
}
// keys: allow-listed names (canonical spelling), modifiers, F1-F24, or one printable character; "Ctrl+Shift+T" when
// every part is one of those. Only on key / hotkey actions, never when the target is a secret field.
const KEY_NAMES = new Map(['Enter', 'Return', 'Tab', 'Escape', 'Esc', 'Backspace', 'Delete', 'Del', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Up', 'Down', 'Left', 'Right', 'Space', 'CapsLock', 'NumLock', 'ScrollLock', 'PrintScreen',
  'Pause', 'ContextMenu', 'Menu', 'Ctrl', 'Control', 'Shift', 'Alt', 'AltGr', 'Option', 'Meta', 'Cmd', 'Command', 'Win', 'Windows', 'Super', 'Fn',
  ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`)].map((k) => [k.toLowerCase(), k]));
const KEY_TYPES = new Set(['key', 'hotkey']);
function keyName(k) {
  if (typeof k !== 'string') return null;
  const t = k.trim();
  if (t.length === 1) return /^[!-~]$/.test(t) ? t : null;        // one printable ASCII character
  if (t.length > 40) return null;
  const parts = t.split('+');
  if (parts.length > 1) { const p = parts.map(keyName); return p.every(Boolean) ? p.join('+') : null; }   // "Ctrl++": an empty part, refused
  return KEY_NAMES.get(t.toLowerCase()) ?? null;
}
function scroll(v) {
  if (!plain(v) || typeof v.dx !== 'number' || typeof v.dy !== 'number' || !Number.isFinite(v.dx) || !Number.isFinite(v.dy)) return undefined;
  const c = (x) => Math.round(Math.min(MAX_SCROLL, Math.max(-MAX_SCROLL, x)));
  return { dx: c(v.dx), dy: c(v.dy) };
}
const ROLE = /^[A-Za-z][A-Za-z _-]{0,31}$/;
// One action of the model's answer, validated; null when it isn't one we know. Only fields that validate are kept.
function action(a) {
  if (!plain(a)) return null;
  const raw = String(a.type ?? '').trim().toLowerCase();
  const type = ACTION_TYPES.includes(raw) ? raw : LEGACY_TYPES[raw];
  if (!type) return null;
  const out = { type };
  if (raw === 'opened') out.opened = true;               // a new window/tab/file (the user event it makes differs)
  const target = safe(a.target, 120);
  if (target) out.target = target;
  const secretField = SECRET.test(target ?? '');          // a password / PIN / code field: nothing typed into it is kept
  if (typeof a.role === 'string' && ROLE.test(a.role.trim())) out.role = a.role.trim().toLowerCase();
  const p = point(a.point), b = box(a.bbox);
  if (p) out.point = p;
  if (b) out.bbox = b;
  if (type === 'type') {
    const hidden = secretField || /^\[?hidden\]?$/i.test(String(a.text ?? '').trim());
    const text = hidden ? '[redacted]' : safe(a.text, 2000);
    if (text) out.text = text;
    if (hidden) out.role = 'password';
  }
  if (a.entered === true) out.entered = true;
  if (KEY_TYPES.has(type) && !secretField && Array.isArray(a.keys)) {
    const keys = a.keys.slice(0, 32).map(keyName).filter(Boolean).slice(0, 8);
    if (keys.length) out.keys = keys;
  }
  const sc = scroll(a.scroll);
  if (sc) out.scroll = sc;
  const thought = secretField ? null : safe(a.thought, 200);
  if (thought) out.thought = thought;
  const c = unit(a.confidence);
  if (c !== null) out.confidence = c;
  return out;
}
// The model's whole answer, validated: { app, window, url, vm, confidence, actions }. Garbage gives an empty look.
export function validateLook(d) {
  const o = plain(d) ? d : {};
  return {
    app: safe(o.app, 60), window: safe(o.window, 160), url: safe(o.url, 300), vm: safe(o.vm, 80), confidence: unit(o.confidence),
    actions: (Array.isArray(o.actions) ? o.actions.slice(0, MAX_ACTIONS) : []).map(action).filter(Boolean),
  };
}

export function createScreenReader({ ai, record, relabel = null, onLook = null, log = console, settleMs = SETTLE_MS, maxWaitMs = MAX_WAIT_MS, maxQueue = MAX_QUEUE }) {
  let pending = null, firstPendingAt = 0, timer = null;
  let settled = null;                 // last picture the model has looked at
  let current = { app: null, window: null, url: null, vm: null };
  let gen = 0;                        // bumped by reset(): answers that arrive for an earlier session are thrown away
  let queue = [], working = false, draining = false, waiters = [];
  const stats = { looks: 0, actions: 0, failures: 0, lastError: null, busyMs: 0, thinned: 0, committed: 0 };

  const dataUrl = (buf) => `data:image/jpeg;base64,${buf.toString('base64')}`;
  async function look(before, after) {
    const client = await ai();
    if (!client) throw new Error('no AI model connected');
    const content = [{ type: 'text', text: before ? 'BEFORE, then AFTER:' : 'First look (one screenshot):' }];
    if (before) content.push({ type: 'image_url', image_url: { url: dataUrl(before.buf) } });
    content.push({ type: 'image_url', image_url: { url: dataUrl(after.buf) } });
    const t0 = Date.now();
    const d = await client.json(PROMPT, content, { vision: true, timeoutMs: 120_000 });
    stats.busyMs += Date.now() - t0;
    return d;
  }

  // Turn the validated look into activity events (same shapes the other recorders produce, as they always were:
  // the training-only fields - point, box, role, keys, scroll, thought, confidence - never reach them).
  function toEvents(d, time, shareTitle) {
    const evs = [];
    const app = d.app, win = d.window, url = d.url;
    // still in the same VM when the model named nothing this look; an app named without a VM means the user left it
    const vm = d.vm ?? (app ? null : current.vm);
    const base = (x) => ({ time, seen: true, app: app ?? current.app ?? 'Shared screen', window: win ?? current.window ?? shareTitle, ...(vm ? { in_vm: vm } : {}), ...x });
    if (app && app !== current.app) evs.push(base({ action: 'app_switch' }));
    if ((win && win !== current.window) || (url && url !== current.url)) evs.push(base({ action: 'window_focus', ...(url ? { url } : {}) }));
    const acts = d.actions;
    for (let i = 0; i < acts.length; i++) {
      const a = acts[i], target = a.target ?? null;
      if (a.type === 'type') {
        // "type" then "key Enter" (the richer vocabulary) is one typed event that was entered, as "typed, entered" was
        const enter = a.entered === true || (acts[i + 1]?.type === 'key' && acts[i + 1].keys?.length === 1 && /^(enter|return)$/i.test(acts[i + 1].keys[0]));
        if (a.text) evs.push(base({ action: 'text', element: target ?? undefined, role: a.role === 'password' ? 'password' : undefined, text: a.text, entered: enter }));
      } else if (a.type === 'click' || a.type === 'double_click' || a.type === 'right_click') {
        if (target) evs.push(base({ action: 'click', element: target }));
      } else if (a.type === 'navigate' && a.opened) {   // a new window/tab/file shows as a switch; log it only if it didn't
        if (target && !evs.some((e) => e.action === 'window_focus' || e.action === 'app_switch')) evs.push(base({ action: 'window_focus', window: target }));
      } else if (a.type === 'scroll') evs.push(base({ action: 'scroll' }));
      else if (a.type === 'navigate' && (url || target)) { if (!evs.some((e) => e.action === 'window_focus')) evs.push(base({ action: 'window_focus', ...(url ? { url } : {}), window: win ?? target })); }
      // switch_app is covered by the app comparison above; key, hotkey, drag and wait make no user event
    }
    // A new app, or a new window/tab whose address isn't visible, isn't on the old page: keeping its address would
    // label the new tab (and relabel its pictures) with the previous site's.
    if (!url && ((app && app !== current.app) || (win && win !== current.window))) current.url = null;
    if (app) current.app = app;
    if (win) current.window = win;
    if (url) current.url = url;
    current.vm = vm;
    return evs;
  }

  // One look at a time, through the queue in order: each look compares the picture the model saw last
  // with the next one, so the log follows every page the user went to.
  function enqueue(f) {
    queue.push(f);
    while (queue.length > Math.max(2, maxQueue)) {
      let drop = 1, gap = Infinity;                    // never the first or the latest
      for (let i = 1; i < queue.length - 1; i++) {
        const g = Date.parse(queue[i].time) - Date.parse(queue[i - 1].time);
        if (g < gap) { gap = g; drop = i; }
      }
      queue.splice(drop, 1); stats.thinned++;
    }
  }
  function settle() {
    clearTimeout(timer); timer = null;
    if (!pending) return;
    enqueue(pending); pending = null;
    if (!working) { working = true; work(); }
  }
  const release = () => { for (const w of waiters.splice(0)) w(); };
  async function work() {
    while (queue.length) {
      const g = gen, after = queue.shift(), before = settled;
      try {
        const d = validateLook(await look(before, after));
        if (g !== gen) continue;                       // the session was reset meanwhile: not ours any more
        settled = after;
        stats.looks++;
        if (d.confidence !== null && d.confidence < 0.3) continue;
        const evs = toEvents(d, after.time, after.title);
        for (const e of evs) { if (g !== gen) break; await record(e); }
        if (g === gen && relabel && current.app) await relabel(before?.time ?? null, after.time, { app: current.app, window: current.window, url: current.url, vm: current.vm }).catch(() => {});
        stats.actions += evs.filter((e) => e.action === 'text' || e.action === 'click').length;
        if (g === gen && onLook) {
          try {
            await onLook({ time: after.time, before: before?.meta ?? null, after: after.meta ?? null, look: d,
              context: { app: current.app, window: current.window, url: current.url, vm: current.vm } });
          } catch (e) { log.warn('screen reader: the training look could not be kept', { err: e?.name }); }
        }
      } catch (e) {
        if (g !== gen) continue;
        settled = after;                               // don't retry the same pair forever
        stats.failures++; stats.lastError = e.message;
        log.warn(`screen reader: ${e.message}`);
      }
    }
    working = false; draining = false; release();
  }

  return {
    // every picture the page sends (already only when the screen changed, plus one settled picture after a change)
    // text: what OCR read off it, to notice when the next picture is a different page
    // meta: what the trainer knows about this picture ({ session, obs, w, h } + time), handed back in onLook
    frame(buf, time, title, text = '', meta = null) {
      const f = { buf, time, title, text: String(text ?? ''), words: wordsOf(text), meta: meta ? { ...meta, time } : null };
      if (pending && isTransition(pending, f)) {
        stats.committed++;
        enqueue(pending); pending = null;
        if (!working) { working = true; work(); }
      }
      if (!pending) firstPendingAt = Date.now();
      pending = f;
      clearTimeout(timer);
      if (Date.now() - firstPendingAt > maxWaitMs) settle();
      else timer = setTimeout(settle, settleMs);
    },
    // the app currently in front, for labelling screen-text rows
    app: () => current.app,
    window: () => current.window,
    url: () => current.url,
    // Recording stopped: queue the last picture now (don't wait for the screen to settle), then wait until
    // every queued picture has been read. Resolves early if reset() starts a new session meanwhile.
    flush() {
      clearTimeout(timer); timer = null;
      if (pending) settle();
      if (!working) return Promise.resolve();
      draining = true;
      return new Promise((r) => waiters.push(r));
    },
    reset() {
      gen++;
      clearTimeout(timer); timer = null; pending = null; queue = []; settled = null; current = { app: null, window: null, url: null, vm: null };
      draining = false; release();
    },
    stats: () => ({ ...stats, waiting: queue.length > 0 || !!pending, queued: queue.length + (pending ? 1 : 0), draining }),
    idle: () => (working ? new Promise((r) => waiters.push(r)) : Promise.resolve()),
  };
}
