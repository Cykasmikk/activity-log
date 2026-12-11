// Activity Log page script: runs in each web page, frames included (a VM console or web app embedded in a page is
// an iframe), and tells the extension what you did there. Only active while recording. Never reads password, card or one-time-code fields:
// for those it reports only that something was typed.
(() => {
  if (window.__activityLog) return;
  window.__activityLog = true;

  let on = false, typing = false;
  const load = () => chrome.storage.local.get({ recording: false, typing: false }).then((s) => {
    const was = on; on = s.recording; typing = s.typing;
    if (on && !was) screenSoon(800);
  }).catch(() => {});
  load();
  chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && (c.recording || c.typing)) load(); });

  const send = (m) => {
    if (!on) return;
    try { chrome.runtime.sendMessage(m).catch(() => {}); } catch { on = false; }   // extension reloaded: stop
  };
  const clean = (s, n = 80) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);

  // ---- what is this element called?
  const CLICKABLE = 'a,button,summary,label,select,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],input[type=submit],input[type=button],input[type=checkbox],input[type=radio],[onclick]';
  function labelOf(el) {
    if (!el) return '';
    const byId = (ids) => ids.split(/\s+/).map((i) => document.getElementById(i)?.innerText ?? '').join(' ');
    return clean(el.getAttribute('aria-label')
      || (el.getAttribute('aria-labelledby') && byId(el.getAttribute('aria-labelledby')))
      || (el.labels && el.labels[0]?.innerText)
      || (el.tagName === 'INPUT' && /^(submit|button)$/i.test(el.type) && el.value)
      || (!/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !el.isContentEditable && el.innerText?.split('\n').find((l) => l.trim()))
      || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt')
      || el.querySelector?.('img[alt]')?.getAttribute('alt') || el.getAttribute('name') || '');
  }
  const fieldOf = (t) => {
    const el = t?.closest?.('input,textarea,[contenteditable=""],[contenteditable=true],[role=textbox]');
    if (!el) return null;
    if (el.tagName === 'INPUT' && !/^(text|search|email|url|tel|password|number|)$/i.test(el.type)) return null;
    return el;
  };
  const SECRET = /pass(word|code|phrase)?|pwd|\bpin\b|one[- ]?time|otp|2fa|mfa|verification|security code|cvv|cvc|card ?number|secret|api[ _-]?key|token/i;
  const isSecret = (el) => el.type === 'password'
    || /^(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp.*)$/i.test(el.getAttribute('autocomplete') || '')
    || SECRET.test(`${labelOf(el)} ${el.getAttribute('name') || ''} ${el.id || ''}`);
  const valueOf = (el) => (el.isContentEditable || el.getAttribute('role') === 'textbox' ? el.innerText : el.value) || '';

  // ---- clicks
  document.addEventListener('click', (e) => {
    if (fieldOf(e.target) || e.target?.closest?.('select')) return;     // clicking into a field: the typing says it
    const t = e.target?.closest?.(CLICKABLE);
    if (!t) return;
    const label = labelOf(t);
    if (label) send({ t: 'click', element: label, role: t.getAttribute('role') || t.tagName.toLowerCase() });
  }, true);

  // ---- typing: one entry per field, sent when you pause, leave the field or press Enter
  const timers = new Map(), sent = new WeakMap();
  function flush(el, entered = false) {
    clearTimeout(timers.get(el)); timers.delete(el);
    if (!typing || !el.isConnected) return;
    const secret = isSecret(el), val = valueOf(el);
    if (!val.trim()) return;
    if (!entered && sent.get(el) === val) return;
    sent.set(el, val);
    send({ t: 'text', element: labelOf(el) || 'text field', role: secret ? 'password' : el.getAttribute('role') || el.type || 'textbox',
      text: secret ? '•' : val.slice(0, 2000), entered });
  }
  document.addEventListener('input', (e) => {
    if (!typing) return;
    const el = fieldOf(e.target);
    if (!el) return;
    clearTimeout(timers.get(el));
    timers.set(el, setTimeout(() => flush(el), 4000));
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || !typing) return;
    const el = fieldOf(e.target);
    if (el && el.tagName !== 'TEXTAREA') flush(el, true);        // read before the page clears it
  }, true);
  document.addEventListener('focusout', (e) => { const el = fieldOf(e.target); if (el && timers.has(el)) flush(el); }, true);
  addEventListener('pagehide', () => { for (const el of [...timers.keys()]) flush(el); });

  // ---- clipboard (part of "typing")
  document.addEventListener('copy', () => {
    if (!typing) return;
    const a = document.activeElement;
    if (a && fieldOf(a) && isSecret(fieldOf(a))) return;
    const sel = String(getSelection() || '').trim();
    if (sel) send({ t: 'copy', text: sel.slice(0, 500) });
  }, true);
  document.addEventListener('paste', (e) => {
    if (!typing) return;
    const el = fieldOf(e.target);
    if (el && isSecret(el)) return;
    const txt = e.clipboardData?.getData('text/plain');
    if (txt) send({ t: 'paste', text: txt.slice(0, 500), element: el ? labelOf(el) : '' });
  }, true);

  // ---- scrolling
  let lastScroll = 0;
  addEventListener('scroll', () => {
    const n = Date.now();
    if (n - lastScroll > 5000) { lastScroll = n; send({ t: 'scroll' }); }
    screenSoon(2500);
  }, { passive: true, capture: true });

  // ---- what's on screen: the text visible in the window (for the Timeline and search)
  const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|CANVAS|IFRAME)$/;
  function visibleText() {
    const out = [], vh = innerHeight, vw = innerWidth;
    let n = 0, len = 0;
    const w = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, {
      acceptNode: (t) => (!t.data.trim() || SKIP.test(t.parentElement?.tagName ?? '') || t.parentElement?.closest('[aria-hidden=true],input[type=password]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const r = document.createRange();
    while (w.nextNode() && n++ < 6000 && len < 1500) {
      r.selectNodeContents(w.currentNode);
      const b = r.getBoundingClientRect();
      if (!b.width || !b.height || b.bottom < 0 || b.top > vh || b.right < 0 || b.left > vw) continue;
      const s = clean(w.currentNode.data, 300);
      if (s && s !== out[out.length - 1]) { out.push(s); len += s.length + 3; }
    }
    return out.join(' · ').slice(0, 1500);
  }
  // At most one capture every 8 s; a change inside that window is captured when it ends.
  const GAP = 8000;
  const TOP = window === window.top;
  let lastText = '', screenTimer = null, sentAt = 0;
  function screenSoon(ms) { if (screenTimer) return; screenTimer = setTimeout(() => { screenTimer = null; screenNow(); }, ms); }
  function screenNow() {
    if (!on || document.hidden || !TOP) return;        // a frame's text is part of its page: only the top frame reports it
    const wait = sentAt + GAP - Date.now();
    if (wait > 0) return screenSoon(wait);
    const t = visibleText();
    if (!t || t === lastText) return;
    lastText = t; sentAt = Date.now();
    send({ t: 'screen', text: t });
  }
  // A VM or remote desktop console in the page (noVNC, Guacamole, Kasm, Proxmox, vSphere) draws on a <canvas> or
  // plays a <video>: no DOM text changes while the user works in it. While one fills a good part of the view
  // (35 %+), report the screen every GAP anyway, so the extension takes its picture (and a screen row).
  const bigCanvas = () => {
    const area = innerWidth * innerHeight;
    if (!area) return false;
    for (const el of document.querySelectorAll('canvas, video')) {
      const b = el.getBoundingClientRect();
      const w = Math.max(0, Math.min(b.right, innerWidth) - Math.max(b.left, 0)), h = Math.max(0, Math.min(b.bottom, innerHeight) - Math.max(b.top, 0));
      if (w * h >= 0.35 * area && getComputedStyle(el).visibility !== 'hidden') return true;
    }
    return false;
  };
  setInterval(() => {
    if (!on || document.visibilityState !== 'visible' || Date.now() - sentAt < GAP || !bigCanvas()) return;
    const t = visibleText();
    lastText = t; sentAt = Date.now();
    send({ t: 'screen', text: t || '', canvas: true });
  }, GAP);
  new MutationObserver(() => { if (on && !document.hidden) screenSoon(4000); })
    .observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { lastText = ''; screenSoon(700); } });
})();
