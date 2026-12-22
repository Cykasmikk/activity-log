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
import { newEventId } from '../event-api.mjs';
import { RECEIVED_FROM, MESSAGE_KINDS, INCOMING_CAPS, SEEN_CAPS, normText, verbatim, oneLine, present } from '../session-format.mjs';

const SETTLE_MS = 3000;          // screen unchanged this long = a step finished
const MAX_WAIT_MS = 20_000;      // constantly changing (video, scrolling): look anyway
const SECRET = /pass(word|code|phrase)?|pwd|\bpin\b|one[- ]?time|otp|2fa|mfa|verification|security code|cvv|cvc|secret|api[ _-]?key|token/i;

const PROMPT = `You watch screenshots of a computer that an analyst shared, and log what THEY did, and what came in for them, for their own work notes.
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
 "incoming": [ {"from": "person|ai|system",
                "speaker": "who wrote it, as shown: a person's name (e.g. \"Bob Smith\"), the AI assistant (e.g. \"ChatGPT\", \"Copilot\"), or for system the app or tool (e.g. \"Windows Security\", \"Outlook\", \"bash\")",
                "text": "the COMPLETE text exactly as shown, word for word",
                "channel": "the conversation, group, channel, thread, mailbox or window it is in, as shown (full group or channel name)",
                "kind": "message|reply|comment|mention|reaction (reply/comment/mention/reaction: aimed at the user's own post or name)",
                "confidence": 0.0-1.0 } ],
 "seen": {"gist": "1-3 sentences on what else the screen showed (background, not aimed at the user)",
          "items": ["up to 10 key items: headlines, result titles, ticket fields, feed posts as 'Author: text'"]} or null,
 "confidence": 0.0-1.0}
Leave out any field you can't see (no guessed coordinates).
Rules: list only what the user evidently did between BEFORE and AFTER, in order; [] if nothing (e.g. a page just loaded or a video played).
Typed text is new text in an input, document, chat box or terminal; text that appeared because a page loaded is NOT typed.
When a message is sent (entered: true), or a new chat bubble appears in AFTER, give the COMPLETE message exactly as sent, word for
word, never only the part added since BEFORE. Sent messages often sit in coloured or dark chat bubbles with white or light text:
read the text inside the bubble carefully.
Never copy text from password, PIN or one-time-code fields: use "text": "[hidden]".
"actions" are ONLY the user's own actions. What OTHERS said to the user goes in "incoming", never in "actions":
- person: a chat or email message from someone else; in a group chat or channel, one item per message with its own sender.
- ai: an AI assistant's answer, as complete as it is visible (if it is still being written, give what is shown so far).
- system: a dialog, alert, error or confirmation banner, toast or notification, or the output of a terminal command the user ran
  (only output of a command they ran, the newest part if it is long).
List in "incoming" only what is NEW in AFTER (not already in BEFORE); [] if nothing came in. Never put the user's own sent messages or
typing in "incoming". Copy incoming text verbatim (no summary, no correction); from password, PIN or one-time-code fields: "[hidden]".
Other people's feed posts, articles, search results and anything not addressed to the user go in "seen", not "incoming"; "seen" is a
short background note (null if nothing worth noting).
Do not describe the screen in "actions". Be literal; do not guess beyond the pictures.`;

// Settled pictures wait in a first-in-first-out queue while the model looks at earlier ones: a large vision
// model takes ~30 s a look, far longer than a person stays on a page, and keeping only the newest picture
// dropped every page visited in between. When the queue is full an interior picture is thinned (the one
// closest in time to the picture before it), so the first and the latest transitions always survive.
export const MAX_QUEUE = 12;

// A picture still settling is normally replaced by the next one (the screen is still changing). But when the next
// one is a different page, the one before it is a finished step and must be read: pressing Enter in a chat and
// switching tab 0.5-2.5 s later otherwise lost the picture of the sent message. So a transition queues it at once.
const GENERIC_TITLE = /^(|browser tab|shared (window|screen|tab)|(chrome|edge|firefox|browser)\s*[-–—]\s*shared (window|screen|tab)|entire screen|screen \d+|window)$/i;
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
const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
// redacted first, then capped (redact.mjs redactCap): a secret at the cut never survives as a short fragment. present()
// only cuts the model's text far past n first (room for what redaction shortens), so no regex reads megabytes.
const safe = (v, n) => { const t = present(v, n + 4096); return t === null ? null : (redactCap(t, n).trim() || null); };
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
// ---- what came in for the user (incoming) and what else was on screen (seen)
// Incoming text is kept VERBATIM in the user's own events (owner decision: their record of what was said to them): it is
// type-checked, stripped of control characters and length-capped, never redacted here. The reader hands the trainer
// what was logged in that look (incoming verbatim, plus the seen note); web/trajectory.mjs trainingLook() redacts both
// (redactCap) before anything is stored for training (rule 29). Seen notes are screen content, redacted here like OCR.
export const INCOMING_FROM = RECEIVED_FROM, INCOMING_KINDS = MESSAGE_KINDS;
export { INCOMING_CAPS, SEEN_CAPS, normText };
const FROM_ALIAS = { assistant: 'ai', bot: 'ai', chatbot: 'ai', human: 'person', contact: 'person', notification: 'system', dialog: 'system', terminal: 'system', app: 'system', os: 'system' };
const SELF = /^(you|me|myself|me \(you\)|you \(me\)|i|user|the user|analyst)$/i;
const label = oneLine;
function incomingItem(x) {
  if (!plain(x)) return null;
  const rawFrom = String(x.from ?? '').trim().toLowerCase();
  const from = INCOMING_FROM.includes(rawFrom) ? rawFrom : FROM_ALIAS[rawFrom];
  if (!from) return null;
  const hidden = /^\[?hidden\]?$/i.test(String(x.text ?? '').trim());
  const text = hidden ? '[hidden]' : verbatim(x.text, INCOMING_CAPS.text, { tail: from === 'system' });
  if (!text) return null;
  const speaker = label(x.speaker, INCOMING_CAPS.speaker);
  if (speaker && SELF.test(speaker)) return null;                 // the user's own message is an action, never incoming
  const out = { from, text };
  if (speaker) out.speaker = speaker;
  const channel = label(x.channel, INCOMING_CAPS.channel);
  if (channel) out.channel = channel;
  const kind = String(x.kind ?? '').trim().toLowerCase();
  if (INCOMING_KINDS.includes(kind)) out.kind = kind;
  const c = unit(x.confidence);
  if (c !== null) out.confidence = c;
  return out;
}
function incoming(v, actions) {
  if (!Array.isArray(v)) return [];
  // what the user typed and sent in this look is theirs, even if the model also lists it as incoming
  const sent = new Set(actions.filter((a) => a.type === 'type' && a.text && a.text !== '[redacted]').map((a) => normText(a.text)));
  const out = [], keys = new Set();
  for (const x of v.slice(0, INCOMING_CAPS.items * 3)) {
    const it = incomingItem(x);
    if (!it || (it.confidence !== undefined && it.confidence < 0.3) || sent.has(normText(it.text))) continue;
    const k = `${normText(it.channel)}\u0000${normText(it.speaker)}\u0000${normText(it.text)}`;
    if (keys.has(k)) continue;
    keys.add(k); out.push(it);
    if (out.length >= INCOMING_CAPS.items) break;
  }
  return out;
}
function seen(v) {
  const o = typeof v === 'string' ? { gist: v } : v;
  if (!plain(o)) return null;
  const gist = safe(o.gist, SEEN_CAPS.gist);
  let left = SEEN_CAPS.total - (gist?.length ?? 0);
  const items = [];
  for (const x of Array.isArray(o.items) ? o.items.slice(0, SEEN_CAPS.items * 3) : []) {
    if (items.length >= SEEN_CAPS.items || left <= 0) break;
    const t = typeof x === 'string' ? safe(x, Math.min(SEEN_CAPS.item, left)) : null;
    if (!t) continue;
    items.push(t); left -= t.length;
  }
  return gist || items.length ? { ...(gist ? { gist } : {}), items } : null;
}

export function validateLook(d) {
  const o = plain(d) ? d : {};
  const actions = (Array.isArray(o.actions) ? o.actions.slice(0, MAX_ACTIONS) : []).map(action).filter(Boolean);
  return {
    app: safe(o.app, 60), window: safe(o.window, 160), url: safe(o.url, 300), vm: safe(o.vm, 80), confidence: unit(o.confidence),
    actions, incoming: incoming(o.incoming, actions), seen: seen(o.seen),
  };
}

// What came in, across looks (one recording of one person: the reader is per runtime): a message on screen for 50 looks
// is logged once; an AI answer that streams in or scrolls over several looks, and terminal output that grows, stay
// ONE event, updated in place. Bounded; emptied when a recording starts (reset) and when its session is deleted (forget).
const HEARD_MAX = 2000, THREADS_MAX = 200, JOIN_MIN = 12;
const THREAD_MS = 5 * 60_000;           // an answer last seen longer ago than this is never grown into
function createHeard() {
  const keys = new Map();               // channel|speaker|text -> true (insertion order = age)
  const last = new Map();               // from|channel|speaker -> the last ai / system event (to join growth into)
  let seenGist = null;
  const cap = (m, n) => { while (m.size > n) m.delete(m.keys().next().value); };
  const keyOf = (it, text = it.text) => `${normText(it.channel)}\u0000${normText(it.speaker)}\u0000${normText(text)}`;
  return {
    has: (it) => keys.has(keyOf(it)),
    add(it, text) { const k = keyOf(it, text); keys.delete(k); keys.set(k, true); cap(keys, HEARD_MAX); },
    thread: (it) => last.get(`${it.from}\u0000${normText(it.channel)}\u0000${normText(it.speaker)}`),
    setThread(it, ev) { const k = `${it.from}\u0000${normText(it.channel)}\u0000${normText(it.speaker)}`; last.delete(k); last.set(k, ev); cap(last, THREADS_MAX); },
    forgetThread(it) { last.delete(`${it.from}\u0000${normText(it.channel)}\u0000${normText(it.speaker)}`); },
    // the user sent something in this app (a prompt, a command): what comes next there is a new answer, not growth
    endThreads(app) { for (const [k, ev] of last) if (ev.app === app) last.delete(k); },
    seenAgain(g) { const n = normText(g); if (n && n === seenGist) return true; seenGist = n; return false; },
    clear() { keys.clear(); last.clear(); seenGist = null; },
  };
}
// prev and next, one message seen over several looks: next = prev grown (streamed), prev + more (scrolled, overlapping),
// or a part of prev (already logged). Returns the joined text, prev itself (nothing new), or null (another message).
// Short texts are never joined by prefix or containment: "Done." inside an earlier answer, or a new answer that starts
// like an earlier "Yes.", are different messages.
export function joinGrowth(prev, next, cap = INCOMING_CAPS.text, { tail = false } = {}) {
  const p = normText(prev), n = normText(next);
  if (!p || !n || p.length < JOIN_MIN || n.length < JOIN_MIN) return null;
  const fit = (t) => (t.length <= cap ? t : tail ? t.slice(-cap) : t.slice(0, cap));
  if (n.startsWith(p)) return fit(next);
  if (p.includes(n)) return prev;
  for (let k = Math.min(prev.length, next.length) - 1; k >= JOIN_MIN; k--) {     // prev's end is next's start
    if (prev.endsWith(next.slice(0, k))) return fit(prev + next.slice(k));
  }
  return null;
}

export function createScreenReader({ ai, record, relabel = null, onLook = null, log = console, settleMs = SETTLE_MS, maxWaitMs = MAX_WAIT_MS, maxQueue = MAX_QUEUE, newId = newEventId, drop = null }) {
  let pending = null, firstPendingAt = 0, timer = null;
  let settled = null;                 // last picture the model has looked at
  let current = { app: null, window: null, url: null, vm: null };
  let gen = 0;                        // bumped by reset(): answers that arrive for an earlier session are thrown away
  let sessionId = null;               // the recording what was heard belongs to
  const heard = createHeard();
  let queue = [], working = false, draining = false, waiters = [], lookAt = 0;     // lookAt: when the look under way began
  const stats = { looks: 0, actions: 0, failures: 0, lastError: null, busyMs: 0, thinned: 0, committed: 0, received: 0, joined: 0, done: 0 };     // done: pictures finished with, everything they gave already stored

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
  // What came in this look, as events after its actions (new ones; growth of an AI answer or terminal output replaces
  // the event it continues), then the look's seen note. Each is { ev, update } in the order to write.
  function heardEvents(d, time) {
    const out = [];
    const where = { app: current.app ?? 'Shared screen', ...(current.window ? { window: current.window } : {}), ...(current.url ? { url: current.url } : {}), ...(current.vm ? { in_vm: current.vm } : {}) };
    // a message or command the user sent in this app this look: the answers and output after it are new ones
    if ((d.actions ?? []).some((a) => (a.type === 'type' && a.entered) || (a.type === 'key' && (a.keys ?? []).some((k) => /^enter$/i.test(k))))) heard.endThreads(where.app);
    for (const it of d.incoming) {
      if (heard.has(it)) continue;
      if (it.from !== 'person') {                       // ai answers and terminal output grow over looks: join them
        let prev = heard.thread(it);
        if (prev && Date.parse(time) - Date.parse(prev.time) > THREAD_MS) { heard.forgetThread(it); prev = null; }
        const joined = prev ? joinGrowth(prev.text, it.text, INCOMING_CAPS.text, { tail: it.from === 'system' }) : null;
        if (joined === prev?.text) { heard.add(it); continue; }          // a part of what is already logged
        if (joined) {
          // ONE event, as complete as it is now: written afresh at this look (after its actions, and found by a feed
          // reading what is newer), replacing the shorter one (replaces: its id; first_seen: when it began)
          // origin: the first event of the message, the same over every growth (a tab that missed one still finds it)
          const ev = { ...prev, id: newId(), time, text: joined, first_seen: prev.first_seen ?? prev.time, replaces: prev.id, origin: prev.origin ?? prev.id };
          heard.add(it); heard.add(it, joined); heard.setThread(it, ev);
          out.push({ ev, update: true }); continue;
        }
      }
      const ev = { id: newId(), time, kind: 'received', from: it.from, text: it.text, ...(it.speaker ? { speaker: it.speaker } : {}),
        ...(it.channel ? { channel: it.channel } : {}), ...(it.kind ? { message_kind: it.kind } : {}), ...where };
      heard.add(it);
      if (it.from !== 'person') heard.setThread(it, ev);
      out.push({ ev, update: false });
    }
    if (d.seen && !heard.seenAgain(`${d.seen.gist ?? ''}\u0000${d.seen.items.join('\u0000')}`)) {
      out.push({ ev: { id: newId(), time, kind: 'seen', ...(d.seen.gist ? { gist: d.seen.gist } : {}), items: d.seen.items, ...where }, update: false });
    }
    return out;
  }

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
      lookAt = performance.now();
      try {
        const d = validateLook(await look(before, after));
        if (g !== gen) continue;                       // the session was reset meanwhile: not ours any more
        settled = after;
        stats.looks++;
        if (d.confidence !== null && d.confidence < 0.3) continue;
        const evs = toEvents(d, after.time, after.title);
        for (const e of evs) { if (g !== gen) break; await record({ id: newId(), ...e }); }   // (ids ascend: actions, then what came in)
        const heardNow = g === gen ? heardEvents(d, after.time) : [];
        if (g === gen) {
          for (const { ev, update } of heardNow) {
            if (g !== gen) break;
            await record(ev);                          // (the store drops it if its session's window was deleted meanwhile)
            if (update && drop) await drop(ev.replaces);
            if (ev.kind === 'received') update ? stats.joined++ : stats.received++;
          }
        }
        if (g === gen && relabel && current.app) await relabel(before?.time ?? null, after.time, { app: current.app, window: current.window, url: current.url, vm: current.vm }).catch(() => {});
        stats.actions += evs.filter((e) => e.action === 'text' || e.action === 'click').length;
        if (g === gen && onLook) {
          try {
            // the trainer gets what came in during this look as it was logged (once; an AI answer or terminal output that
            // grew: its whole text, continues: true) and the look's new seen note. VERBATIM here: the trainer redacts
            // every text before it keeps anything (web/trajectory.mjs, rule 29)
            const look = { ...d,
              incoming: heardNow.filter((x) => x.ev.kind === 'received').map(({ ev, update }) => ({ from: ev.from, text: ev.text, ...(ev.speaker ? { speaker: ev.speaker } : {}),
                ...(ev.channel ? { channel: ev.channel } : {}), ...(ev.message_kind ? { kind: ev.message_kind } : {}), ...(update ? { continues: true } : {}) })),
              seen: heardNow.some((x) => x.ev.kind === 'seen') ? d.seen : null };
            await onLook({ time: after.time, before: before?.meta ?? null, after: after.meta ?? null, look,
              context: { app: current.app, window: current.window, url: current.url, vm: current.vm } });
          } catch (e) { log.warn('screen reader: the training look could not be kept', { err: e?.name }); }
        }
      } catch (e) {
        if (g !== gen) continue;
        settled = after;                               // don't retry the same pair forever
        stats.failures++; stats.lastError = e.message;
        log.warn(`screen reader: ${e.message}`);
      } finally { stats.done++; }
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
    // a new recording (its session id): nothing heard in the last one carries over
    reset(id = null) {
      gen++;
      clearTimeout(timer); timer = null; pending = null; queue = []; settled = null; current = { app: null, window: null, url: null, vm: null };
      heard.clear(); sessionId = id;
      draining = false; release();
    },
    // a session was deleted (or is finished with): what was heard in it is dropped, so nothing of it is joined into later
    forget(id) { if (id && id === sessionId) heard.clear(); },
    stats: () => ({ ...stats, waiting: queue.length > 0 || !!pending, queued: queue.length + (pending ? 1 : 0), draining,
      looking: working, look_ms: working ? Math.round(performance.now() - lookAt) : 0 }),       // (the page shows that it is busy, and about how long is left)
    idle: () => (working ? new Promise((r) => waiters.push(r)) : Promise.resolve()),
  };
}
