// Works out what the user DID from what they share: when the shared screen settles after a
// change, the "before" and "after" pictures go to the vision model (ai-client.mjs: LiteLLM /
// vLLM in production, Ollama for testing), which says which app and window are in front and what
// happened between the two (typed, clicked, switched, opened…). Those become ordinary activity
// events marked `seen: true`, so Actions, Timeline, Sessions and Ask AI use them like any other,
// and the UI labels them "seen on screen": they are read off pictures, not recorded keystrokes.
//
// Works inside a shared VM window too: the model reads the guest's apps and windows.
const SETTLE_MS = 3000;          // screen unchanged this long = a step finished
const MAX_WAIT_MS = 20_000;      // constantly changing (video, scrolling): look anyway
const SECRET = /pass(word|code|phrase)?|pwd|\bpin\b|one[- ]?time|otp|2fa|mfa|verification|security code|cvv|cvc|secret|api[ _-]?key|token/i;

const PROMPT = `You watch screenshots of a computer that an analyst shared, and log what THEY did, for their own work notes.
You get the screen BEFORE and AFTER a change (or one screenshot for the first look).
The shared picture may be one app, a browser tab, a whole desktop, or a virtual machine window with its own apps inside: name the app the user is working in (inside the VM if it is one).
Reply with JSON only:
{"app": "app in front, e.g. Excel, Chrome, Outlook, File Explorer, Terminal",
 "window": "its window or tab title as shown, or the document/page name",
 "vm": "the virtual machine's name if the picture is a VM window, else null",
 "url": "the page address if a browser address bar is visible, else null",
 "actions": [ {"type": "typed|clicked|switched_app|opened|navigated|scrolled|closed",
               "target": "the field, button, link or item (as labelled on screen)",
               "text": "for typed: exactly the text that was entered (only what is new in AFTER)",
               "entered": true if they evidently submitted it (search ran, message sent) } ],
 "confidence": 0.0-1.0}
Rules: list only what the user evidently did between BEFORE and AFTER, in order; [] if nothing (e.g. a page just loaded or a video played).
Typed text is new text in an input, document, chat box or terminal; text that appeared because a page loaded is NOT typed.
Never copy text from password, PIN or one-time-code fields: use "text": "[hidden]".
Do not describe what is on screen, only the user's actions. Be literal; do not guess beyond the pictures.`;

export function createScreenReader({ ai, record, relabel = null, log = console }) {
  let pending = null, firstPendingAt = 0, timer = null;
  let settled = null;                 // last picture the model has looked at
  let current = { app: null, window: null, url: null };
  const stats = { looks: 0, actions: 0, failures: 0, lastError: null, busyMs: 0 };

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

  const str = (v, n = 200) => (typeof v === 'string' && v.trim() && !/^(null|none|n\/a|unknown)$/i.test(v.trim()) ? v.trim().slice(0, n) : null);
  // Turn the model's description into activity events (same shapes the other recorders produce).
  function toEvents(d, time, shareTitle) {
    const evs = [];
    const app = str(d.app, 60), win = str(d.window, 160), vm = str(d.vm, 80), url = str(d.url, 300);
    const base = (x) => ({ time, seen: true, app: app ?? current.app ?? 'Shared screen', window: win ?? current.window ?? shareTitle, ...(vm ? { in_vm: vm } : {}), ...x });
    if (app && app !== current.app) evs.push(base({ action: 'app_switch' }));
    if ((win && win !== current.window) || (url && url !== current.url)) evs.push(base({ action: 'window_focus', ...(url ? { url } : {}) }));
    for (const a of Array.isArray(d.actions) ? d.actions.slice(0, 12) : []) {
      const type = String(a?.type ?? '').toLowerCase(), target = str(a?.target, 120);
      if (type === 'typed') {
        const hidden = SECRET.test(target ?? '') || /^\[?hidden\]?$/i.test(a.text ?? '');
        const text = hidden ? '[redacted]' : str(a?.text, 2000);
        if (text) evs.push(base({ action: 'text', element: target ?? undefined, role: hidden ? 'password' : undefined, text, entered: a.entered === true }));
      } else if (type === 'clicked') {
        if (target) evs.push(base({ action: 'click', element: target }));
      } else if (type === 'opened') {             // a new window/tab/file shows as a switch; log it only if it didn't
        if (target && !evs.some((e) => e.action === 'window_focus' || e.action === 'app_switch')) evs.push(base({ action: 'window_focus', window: target }));
      } else if (type === 'scrolled') evs.push(base({ action: 'scroll' }));
      else if (type === 'navigated' && (url || target)) { if (!evs.some((e) => e.action === 'window_focus')) evs.push(base({ action: 'window_focus', ...(url ? { url } : {}), window: win ?? target })); }
      // switched_app is covered by the app comparison above
    }
    if (app) current.app = app;
    if (win) current.window = win;
    if (url) current.url = url;
    return evs;
  }

  // One look at a time. If the screen settles again while the model is busy, the next look
  // compares the last picture the model saw with the newest one, so a backlog merges steps
  // instead of losing any.
  let next = null, working = false, done = Promise.resolve(), finish = () => {};
  function settle() {
    clearTimeout(timer); timer = null;
    if (!pending) return;
    next = pending; pending = null;
    if (!working) { working = true; done = new Promise((r) => { finish = r; }); work(); }
  }
  async function work() {
    while (next) {
      const after = next; next = null;
      const before = settled;
      try {
        const d = await look(before, after);
        settled = after;
        stats.looks++;
        if (typeof d.confidence === 'number' && d.confidence < 0.3) continue;
        const evs = toEvents(d, after.time, after.title);
        for (const e of evs) await record(e);
        if (relabel && current.app) await relabel(before?.time ?? null, after.time, current.app).catch(() => {});
        stats.actions += evs.filter((e) => e.action === 'text' || e.action === 'click').length;
      } catch (e) {
        settled = after;                           // don't retry the same pair forever
        stats.failures++; stats.lastError = e.message;
        log.warn(`screen reader: ${e.message}`);
      }
    }
    working = false; finish();
  }

  return {
    // every picture the page sends (already only when the screen changed)
    frame(buf, time, title) {
      if (!pending) firstPendingAt = Date.now();
      pending = { buf, time, title };
      clearTimeout(timer);
      if (Date.now() - firstPendingAt > MAX_WAIT_MS) settle();
      else timer = setTimeout(settle, SETTLE_MS);
    },
    // the app currently in front, for labelling screen-text rows
    app: () => current.app,
    window: () => current.window,
    url: () => current.url,
    reset() { clearTimeout(timer); timer = null; pending = null; next = null; settled = null; current = { app: null, window: null, url: null }; },
    stats: () => ({ ...stats, waiting: !!next || !!pending }),
    idle: () => done,
  };
}
