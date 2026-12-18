// Two-sided capture in the shared UI (viewer/), clicked through in a real browser against the real web container:
//   Timeline   what came in reads as inbound (tinted well + incoming glyph; the user's own quotes stay plain), people get
//              their initials on the rail and a run of one sender's messages shares one label, an AI answer is a
//              "replied" row clamped with Show full reply / Show less (and grows in place, once, without a duplicate),
//              a system dialog "said", console output sits in its own keyboard-focusable scroll region, Seen is one
//              muted collapsed line with a disclosure, the card header counts what was received, Received and Seen in
//              passing are Event types
//   Engagement direction glyph + words on every row, in / out counts, a group thread chip, an Agent plate (not the
//              dashed "AI" tag), All / People / AI assistants (aria-pressed, arrow keys, ?type=, kept across refreshes),
//              outbound-only sessions read as before
//   Craft      WCAG AA (4.5:1) for every new piece of text in Deep and Paper, visible focus, no horizontal overflow at
//              390 px, the settle animation only without prefers-reduced-motion
//   node test/ui/two-sided.mjs          (needs Chromium: npx playwright-core install chromium-headless-shell)
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessShell } from '../lib/browser.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'test', '.out', 'two-sided');
fs.mkdirSync(OUT, { recursive: true });
const FX = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'two-sided-session.json'), 'utf8');
const PARITY = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'parity-session-v2.json'), 'utf8');

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const cleanups = [];
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) return null; await sleep(200); } };

const port = await freePort();
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'al-two-sided-'));
const srv = spawn(process.execPath, ['web/server.mjs'], { cwd: ROOT,
  env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_NO_WARNINGS: '1', AL_DATA: data, AL_PORT: String(port), LOG_LEVEL: 'warn', AI_VISION: '0' } });
let srvLog = ''; srv.stdout.on('data', (d) => { srvLog += d; }); srv.stderr.on('data', (d) => { srvLog += d; });
cleanups.push(async () => { await new Promise((r) => { if (srv.exitCode != null) return r(); srv.once('exit', r); srv.kill('SIGTERM'); setTimeout(() => srv.kill('SIGKILL'), 5000); }); fs.rmSync(data, { recursive: true, force: true }); });
const BASE = `http://localhost:${port}/`;
if (!(await until(async () => (await fetch(`http://127.0.0.1:${port}/readyz`)).ok, 20000))) throw new Error(`web/server.mjs didn't become ready:\n${srvLog}`);
const imported = async (body) => { const r = await fetch(`${BASE}api/sessions/import`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SP-Viewer': '1' }, body }); return (await r.json()).id; };
const twoId = await imported(FX), parityId = await imported(PARITY);

const browser = await chromium.launch({ executablePath: headlessShell() });
cleanups.push(() => browser.close());
const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark', locale: 'en-AU', timezoneId: 'Australia/Sydney' });
const p = await ctx.newPage();
const errors = [];
p.on('pageerror', (e) => errors.push(e.message));
p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
const engRequests = [];
p.on('request', (r) => { if (/\/api\/engagement\?/.test(r.url())) engRequests.push(new URL(r.url()).searchParams.get('type')); });

// WCAG contrast of each matched element's text over what is really behind it (backgrounds composited up the tree;
// a cut plate's gradient counts by its colour). Colours of any syntax (oklab from color-mix…) go through a canvas.
const CONTRAST = () => {
  const cv = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }), cx = cv.getContext('2d', { willReadFrequently: true });
  const rgba = (c) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (f, b) => [0, 1, 2].map((i) => f[i] * f[3] + b[i] * (1 - f[3])).concat(1);
  const layer = (n) => {
    const cs = getComputedStyle(n);
    // only a cut plate's gradient (315deg: the plate's colour) is a background; hairlines and sheens are not
    const plate = /315deg/.test(cs.backgroundImage) ? cs.backgroundImage.slice(cs.backgroundImage.lastIndexOf('315deg')) : '';
    const cols = (plate.match(/(rgba?|oklab|oklch|color|lab|lch|hsla?)\([^()]*\)/g) ?? []).map(rgba).filter((c) => c[3] > 0);
    const bg = rgba(cs.backgroundColor);
    return cols.length ? cols[cols.length - 1] : bg;
  };
  const bgOf = (el) => { const ls = []; for (let n = el; n && n.nodeType === 1; n = n.parentElement) ls.push(layer(n)); return ls.reverse().reduce((a, c) => (c[3] > 0 ? over(c, a) : a), [0, 0, 0, 1]); };
  const lum = (c) => { const [r, g, b] = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  return (sel) => {
    const out = {};
    for (const el of document.querySelectorAll(sel)) {
      if (!el.getClientRects().length || !el.textContent.trim()) continue;
      const bg = bgOf(el), fg = over(rgba(getComputedStyle(el).color), bg);
      const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x), r = Math.round(((a + 0.05) / (b + 0.05)) * 100) / 100;
      const key = `${el.tagName.toLowerCase()}.${[...el.classList].join('.')}`;
      out[key] = Math.min(out[key] ?? Infinity, r);
    }
    return out;
  };
};
const contrast = (sel) => p.evaluate(([fn, sel]) => (0, eval)(`(${fn})`)()(sel), [CONTRAST.toString(), sel]);
const theme = async (t) => { await p.evaluate((t) => { localStorage.setItem('sp.theme', t); applyTheme(); }, t); await sleep(250); };
// every well of what came in (not console output) shows its text whole, or ends on a whole line with a visible Show full button
const wellsUnclipped = () => p.evaluate(() => [...document.querySelectorAll('#timeline .ev.in .q, #timeline .ev.reply .q')].map((w) => {
  const body = w.querySelector('.q-body') ?? w, btn = w.nextElementSibling?.classList.contains('q-more') ? w.nextElementSibling : null;
  const clipped = [w, body].some((e) => e.scrollHeight > e.clientHeight + 1);
  const lh = parseFloat(getComputedStyle(body).lineHeight), lines = body.clientHeight / lh;
  return { text: w.textContent.slice(0, 40), clipped, button: !!btn && !btn.hidden && btn.getClientRects().length > 0, wholeLines: Math.abs(lines - Math.round(lines)) < 0.05 };
}).filter((x) => x.clipped && !(x.button && x.wholeLines)));
// the Engagement description and its caveat are on screen in full (no ellipsis, nothing hidden or past the edge)
const caveatShown = () => p.evaluate(() => {
  const n = $('#engNote'), r = n.getBoundingClientRect(), cs = getComputedStyle(n);
  return { shown: n.getClientRects().length > 0 && cs.visibility !== 'hidden', caveat: /Found by the AI: check before relying on it\.$/.test(n.textContent.trim()),
    fitsX: n.scrollWidth <= n.clientWidth + 1, fitsY: n.scrollHeight <= n.clientHeight + 1, inView: r.left >= 0 && r.right <= innerWidth + 0.5, ellipsis: cs.textOverflow === 'ellipsis' && cs.whiteSpace === 'nowrap',
    filter: !$('#engType').hidden };
});
const caveatOk = (c) => c.shown && c.caveat && c.fitsX && c.fitsY && c.inView && !c.ellipsis;
const focusRing = () => p.evaluate(() => { const a = document.activeElement, cs = getComputedStyle(a); return { cls: a.className, tag: a.tagName, ring: a.matches(':focus-visible') && cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2 }; });

try {
  await p.goto(BASE);
  await p.waitForFunction(() => typeof S !== 'undefined' && S.status?.features && !S.loading, null, { timeout: 20000 });
  await p.addStyleTag({ content: '*, *::before, *::after { transition: none !important }' });
  await p.evaluate((id) => { setView('timeline'); openSession(id); }, twoId);
  await p.waitForSelector('#timeline .ev.in', { timeout: 15000 });
  await p.waitForFunction(() => !S.loading);

  // ======================================================================= Timeline: people and group chats
  const tl = await p.evaluate(() => {
    const rows = [...document.querySelectorAll('#timeline .ev.in.from-person')];
    const slack = [...document.querySelectorAll('#timeline .session')].find((s) => s.querySelector('.s-title')?.textContent.startsWith('Slack'));
    const teams = [...document.querySelectorAll('#timeline .session')].find((s) => s.querySelector('.s-title')?.textContent.startsWith('Teams'));
    return {
      labels: rows.map((r) => r.querySelector('.v')?.textContent ?? null),
      conts: rows.filter((r) => r.classList.contains('cont')).map((r) => r.querySelector('.sr-only')?.textContent),
      monos: rows.filter((r) => !r.classList.contains('cont')).map((r) => r.querySelector('.i.av')?.textContent),
      hues: new Set(rows.map((r) => r.querySelector('.i.av')?.style.getPropertyValue('--hue')).filter(Boolean)).size,
      chans: [...(slack?.querySelectorAll('.ev.in .x') ?? [])].map((x) => x.textContent),
      teamsChan: teams?.querySelector('.ev.in .x')?.textContent ?? null,
      slackHead: slack?.querySelector('.s-time')?.textContent,
      inbound: rows.every((r) => r.querySelector('.q.q-in > svg.q-dir')),
      ownPlain: [...document.querySelectorAll('#timeline .ev.typed .q')].every((q) => !q.classList.contains('q-in') && !q.querySelector('.q-dir')),
      wash: (() => { const a = document.querySelector('#timeline .ev.in .q-in'), b = document.querySelector('#timeline .ev.typed .q'); return a && b && getComputedStyle(a).backgroundColor !== getComputedStyle(b).backgroundColor; })(),
      ring: /inset/.test(getComputedStyle(document.querySelector('#timeline .ev.in .q-in')).boxShadow),
      borderLeft: Math.max(...[...document.querySelectorAll('#timeline .q-in, #timeline .ev.in .i')].map((e) => parseFloat(getComputedStyle(e).borderLeftWidth) || 0)),
    };
  });
  ok(JSON.stringify(tl.labels) === JSON.stringify(['Bob Smith wrote', 'Priya Shah mentioned you', 'Dan Wu wrote', 'Carol King wrote', null]),
    `people: “<Speaker> wrote” (a mention says so); a run of one sender shares one label (${JSON.stringify(tl.labels)})`);
  ok(tl.conts.length === 1 && /^Carol King wrote/.test(tl.conts[0]), `the second message of the run keeps its own time and says who wrote it to screen readers (${tl.conts})`);
  ok(JSON.stringify(tl.monos) === JSON.stringify(['BS', 'PS', 'DW', 'CK']) && tl.hues >= 3, `every sender gets their own monogram on the rail, coloured from the name (${tl.monos}, ${tl.hues} hues)`);
  ok(tl.chans.length === 3 && tl.chans.every((c) => c === 'in Ops Team (5)') && tl.teamsChan === null,
    `the channel shows only when it differs from the card's window (${tl.chans} | Teams: ${tl.teamsChan})`);
  ok(/4 received/.test(tl.slackHead), `card header counts what came in (“${tl.slackHead}”)`);
  ok(tl.inbound && tl.ownPlain && tl.wash && tl.ring, 'inbound quotes: tinted well, inset ring and incoming glyph; the user’s own typed quotes stay plain wells');
  ok(tl.borderLeft <= 1, `no coloured border-left wider than 1px on inbound rows (${tl.borderLeft}px)`);

  // ======================================================================= Timeline: AI answer (clamp, show full / less, keyboard)
  {
    const more = p.locator('#timeline .ev.reply .q-more');
    ok(await p.locator('#timeline .ev.reply .v', { hasText: 'ChatGPT replied' }).count() === 1 && await more.count() === 1, 'AI: “ChatGPT replied” with the sparkle, one row');
    const well = await more.getAttribute('aria-controls');
    const h0 = await p.locator(`#${well}`).evaluate((e) => e.getBoundingClientRect().height);
    ok(await more.isVisible() && await more.getAttribute('aria-expanded') === 'false' && await more.textContent() === 'Show full reply', 'AI: a long answer is clamped with “Show full reply” (aria-expanded=false)');
    await more.click();
    const h1 = await p.locator(`#${well}`).evaluate((e) => e.getBoundingClientRect().height);
    ok(await more.getAttribute('aria-expanded') === 'true' && await more.textContent() === 'Show less' && h1 > h0 + 40, `AI: Show full reply opens it (${Math.round(h0)} → ${Math.round(h1)} px, aria-expanded=true, “Show less”)`);
    await more.focus(); await p.keyboard.press('Enter');
    ok(await more.getAttribute('aria-expanded') === 'false' && await more.textContent() === 'Show full reply', 'AI: Enter on Show less closes it again');
    await p.keyboard.press('Shift+Tab'); await p.keyboard.press('Tab');
    const f = await focusRing();
    ok(f.cls === 'q-more' && f.ring, `AI: the button has a visible focus ring from the keyboard (${JSON.stringify(f)})`);
    const short = await p.evaluate(() => [...document.querySelectorAll('#timeline .q-clamp')].filter((w) => w.textContent.length < 120).every((w) => w.nextElementSibling.hidden));
    ok(short, 'AI: an answer that fits shows no button');
  }

  // ======================================================================= Timeline: system dialog and terminal output
  {
    const sys = await p.evaluate(() => { const r = [...document.querySelectorAll('#timeline .ev.sys:not(.term)')][0]; return r && { v: r.querySelector('.v').textContent, ic: r.querySelector('.i use').getAttribute('href'), q: !!r.querySelector('.q-in .q-dir') }; });
    ok(sys?.v === 'Windows Security said' && sys.ic === '#i-alert' && sys.q, `system: “Windows Security said” with the alert icon and an inbound well (${JSON.stringify(sys)})`);
    const term = p.locator('#timeline .ev.term pre.term');
    const t = await term.evaluate((e) => ({ v: e.closest('.ev').querySelector('.v').textContent, ti: e.tabIndex, role: e.getAttribute('role'), label: e.getAttribute('aria-label'),
      font: getComputedStyle(e).fontFamily, scroll: e.scrollHeight > e.clientHeight, bottom: Math.abs(e.scrollTop + e.clientHeight - e.scrollHeight) <= 2 }));
    ok(t.v === 'PowerShell output' && t.ti === 0 && t.role === 'region' && /PowerShell output/.test(t.label) && /mono/i.test(t.font + (await p.evaluate(() => getComputedStyle(document.body).getPropertyValue('--font-mono')))),
      `terminal: monospace region “PowerShell output”, tabindex=0, labelled (${JSON.stringify({ ...t, font: undefined })})`);
    ok(t.scroll && t.bottom, 'terminal: its own scroll region, opened at the newest line');
    await p.locator('#timeline .session', { hasText: 'Windows Terminal' }).locator('.s-head').focus();
    await p.keyboard.press('Tab');
    const f = await focusRing();
    ok(f.tag === 'PRE' && f.ring, `terminal: Tab from the card header reaches the output, with a visible focus ring (${JSON.stringify(f)})`);
    const top0 = await term.evaluate((e) => e.scrollTop);
    await p.keyboard.press('PageUp'); await sleep(200);
    ok(await term.evaluate((e) => e.scrollTop) < top0, 'terminal: PageUp scrolls the output from the keyboard');
  }

  {
    const bad = await wellsUnclipped();
    ok(!bad.length && await p.locator('#timeline .ev.sys .q-more').count() === 1, `1280 px: no received well hides text without a visible Show full button, and clamps end on a whole line (${JSON.stringify(bad)})`);
  }

  // ======================================================================= Timeline: Seen in passing
  {
    const seen = p.locator('#timeline .ev.seen').first();
    const btn = seen.locator('.seen-btn');
    const s0 = await seen.evaluate((r) => ({ exp: r.querySelector('.seen-btn').getAttribute('aria-expanded'), hidden: r.querySelector('.seen-more').hidden,
      lines: Math.round(r.querySelector('.seen-btn').getBoundingClientRect().height / 22), node: getComputedStyle(r.querySelector('.i')).borderTopStyle,
      w: getComputedStyle(r.querySelector('.seen-v')).fontWeight, vw: getComputedStyle(document.querySelector('#timeline .ev.typed .v')).fontWeight,
      size: parseFloat(getComputedStyle(r.querySelector('.seen-btn')).fontSize), vsize: parseFloat(getComputedStyle(document.querySelector('#timeline .ev.typed .v')).fontSize) }));
    ok(s0.exp === 'false' && s0.hidden && s0.lines === 1 && s0.node === 'dashed', `seen: one collapsed line on a dashed, hollow node (${JSON.stringify(s0)})`);
    ok(s0.size < s0.vsize, `seen: never louder than an action (${s0.size}px vs ${s0.vsize}px)`);
    await btn.click();
    const s1 = await seen.evaluate((r) => ({ exp: r.querySelector('.seen-btn').getAttribute('aria-expanded'), shown: !r.querySelector('.seen-more').hidden, items: r.querySelectorAll('.seen-more li').length,
      ctl: document.getElementById(r.querySelector('.seen-btn').getAttribute('aria-controls')) === r.querySelector('.seen-more') }));
    ok(s1.exp === 'true' && s1.shown && s1.items >= 3 && s1.ctl, `seen: the disclosure shows its items (aria-expanded=true, aria-controls) (${JSON.stringify(s1)})`);
    await btn.focus(); await p.keyboard.press('Enter');
    ok(await btn.getAttribute('aria-expanded') === 'false' && await seen.locator('.seen-more').isHidden(), 'seen: Enter collapses it again');
    await p.keyboard.press('Shift+Tab'); await p.keyboard.press('Tab');
    const f = await focusRing();
    ok(/seen-btn/.test(f.cls) && f.ring, 'seen: visible focus ring from the keyboard');
  }

  // ======================================================================= Timeline: Event types
  {
    ok(await p.locator('#kinds input[value="in"]').isChecked() && await p.locator('#kinds input[value="seen"]').isChecked(), 'Event types: Received and Seen in passing are there, on');
    await p.uncheck('#kinds input[value="in"]');
    ok(await p.locator('#timeline .ev.in, #timeline .ev.reply').count() === 0 && await p.locator('#timeline .ev.seen').count() > 0, 'Event types: Received off hides what came in (and AI replies), keeps the rest');
    await p.check('#kinds input[value="in"]'); await p.uncheck('#kinds input[value="seen"]');
    ok(await p.locator('#timeline .ev.seen').count() === 0 && await p.locator('#timeline .ev.in').count() > 0, 'Event types: Seen in passing off hides only the seen lines');
    await p.check('#kinds input[value="seen"]');
  }

  // ======================================================================= Timeline: a grown answer updates in place (once), motion only when allowed
  {
    const grow = () => p.evaluate(() => {
      const t = (s) => new Date(Date.parse('2026-11-19T23:30:00Z') + s * 1000).toISOString();
      resetTimeline();
      ingest([{ id: 'g-1', time: t(1), kind: 'received', from: 'ai', speaker: 'Copilot', text: 'Checking the logs', app: 'Edge', window: 'Copilot' }]);
      render();
      ingest([{ id: 'g-2', time: t(9), kind: 'received', from: 'ai', speaker: 'Copilot', text: 'Checking the logs… found 3 failed sign-ins from one address.', app: 'Edge', window: 'Copilot', replaces: 'g-1', first_seen: t(1) }]);
      render();
      const rows = [...document.querySelectorAll('#timeline .ev.reply')];
      const out = { n: rows.length, grew: rows[0]?.classList.contains('grew'), anim: rows[0] && getComputedStyle(rows[0].querySelector('.q')).animationName, text: rows[0]?.textContent };
      render();
      out.again = document.querySelector('#timeline .ev.reply')?.classList.contains('grew');
      return out;
    });
    const g = await grow();
    ok(g.n === 1 && /found 3 failed/.test(g.text) && g.grew && !g.again, `AI: a grown answer is one row, updated in place, marked to settle once (${JSON.stringify({ ...g, text: undefined })})`);
    ok(g.anim === 'al-settle', `AI: it settles with a short animation (${g.anim})`);
    await p.emulateMedia({ reducedMotion: 'reduce' });
    const r = await grow();
    ok(r.grew && r.anim === 'none', `AI: no animation with prefers-reduced-motion (${r.anim})`);
    await p.emulateMedia({ reducedMotion: 'no-preference' });
    await p.evaluate((id) => { closeSession?.(); openSession(id); }, twoId);
    await p.waitForSelector('#timeline .ev.in.from-person', { timeout: 15000 });
  }

  // ======================================================================= Engagement
  await p.click('#viewSeg [data-view="engagement"]');
  await p.waitForSelector('#engBody .person .eng-dir', { timeout: 15000 });
  {
    const e = await p.evaluate(() => {
      const card = (n) => [...document.querySelectorAll('#engBody .person')].find((c) => c.querySelector('.person-name')?.textContent === n);
      const rows = (c) => [...(c?.querySelectorAll('.eng-list li') ?? [])].map((li) => ({ dir: li.querySelector('.eng-dir')?.classList.contains('in') ? 'in' : 'out', k: li.querySelector('.k').textContent, q: !!li.querySelector('.eng-q') }));
      const agentSec = [...document.querySelectorAll('#engBody .eng-sec')].find((s) => s.querySelector('.label')?.textContent === 'AI assistants');
      return { bob: rows(card('Bob Smith')), bobSub: card('Bob Smith')?.querySelector('.person-sub').textContent, alice: rows(card('Alice Nguyen')),
        carolChip: [...(card('Carol King')?.querySelectorAll('.thread-chip') ?? [])].map((x) => x.textContent), gpt: rows(card('ChatGPT')),
        badge: agentSec?.querySelector('.badge-agent')?.textContent, badgeIcon: !!agentSec?.querySelector('.badge-agent svg use[href="#i-sparkle"]'),
        badgeBorder: agentSec && getComputedStyle(agentSec.querySelector('.badge-agent')).borderTopStyle, aiTagBorder: getComputedStyle(document.querySelector('#engBody .ai-tag')).borderTopStyle,
        agentJoin: [...(agentSec?.querySelectorAll('select option') ?? [])].length, peopleJoin: [...document.querySelectorAll('#engBody .eng-sec:first-of-type select option')].map((o) => o.textContent),
        note: $('#engNote').textContent, seg: !$('#engType').hidden };
    });
    ok(JSON.stringify(e.bob) === JSON.stringify([{ dir: 'in', k: 'Received message', q: true }, { dir: 'out', k: 'Message', q: false }]),
      `rows: an in/out glyph and words, the received quote in the inbound wash (${JSON.stringify(e.bob)})`);
    ok(e.bobSub === '2 engagements · 1 in · 1 out · Microsoft Teams', `person summary: “${e.bobSub}”`);
    ok(e.alice.map((x) => x.k).join() === 'Commented on your post,Reacted to your post', `plain labels for what came in (${e.alice.map((x) => x.k)})`);
    ok(e.carolChip.length === 2 && e.carolChip.every((c) => c === 'in Ops Team (5)'), `a group message on a person’s card names its thread in a chip (${e.carolChip})`);
    ok(e.gpt.map((x) => `${x.dir}:${x.k}`).join() === 'out:Asked,in:Answered' && e.badge === 'Agent' && e.badgeIcon && e.badgeBorder !== 'dashed' && e.aiTagBorder === 'dashed',
      `AI assistants: asked / answered, an “Agent” plate with the sparkle, unlike the dashed “AI” tag (${e.badgeBorder} vs ${e.aiTagBorder})`);
    ok(e.agentJoin === 0 && !e.peopleJoin.includes('ChatGPT'), 'agents are never offered in “Same person as…”');
    ok(/who messaged you/.test(e.note) && /Found by the AI: check before relying on it\./.test(e.note) && e.seg, 'header says who messaged you and keeps the AI caveat; the filter shows');
  }
  {
    const c = await caveatShown();
    ok(caveatOk(c) && c.filter, `1280 px, filter shown: the description and its caveat are visible in full (${JSON.stringify(c)})`);
  }
  // ---- All / People / AI assistants
  {
    const seg = p.locator('#engType');
    const pressed = () => p.evaluate(() => [...document.querySelectorAll('#engType [data-type]')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.type));
    const secs = () => p.evaluate(() => [...document.querySelectorAll('#engBody .eng-sec > .label')].map((x) => x.textContent));
    ok(JSON.stringify(await pressed()) === '[""]' && await seg.getAttribute('role') === 'group' && await seg.getAttribute('aria-label') === 'Show', 'filter: All pressed first, a labelled group');
    engRequests.length = 0;
    await seg.locator('[data-type="person"]').click();
    await p.waitForFunction(() => EG.data?.type === 'person' && document.querySelector('#engBody .person'));
    ok(JSON.stringify(await pressed()) === '["person"]' && engRequests.includes('person') && !(await secs()).includes('AI assistants'), `filter: People asks for ?type=person and hides AI assistants (${await secs()})`);
    await seg.locator('[data-type="ai_agent"]').click();
    await p.waitForFunction(() => EG.data?.type === 'ai_agent' && document.querySelector('#engBody .person'));
    const only = await p.evaluate(() => [...document.querySelectorAll('#engBody .person .person-name')].map((x) => x.textContent));
    ok(JSON.stringify(only) === '["ChatGPT"]' && engRequests.includes('ai_agent'), `filter: AI assistants shows only ChatGPT (${only})`);
    await p.evaluate(() => loadEngagement());                        // a refresh (the view polls) keeps the choice
    await sleep(600);
    ok(JSON.stringify(await pressed()) === '["ai_agent"]' && engRequests.filter((x) => x === 'ai_agent').length >= 2 && await p.evaluate(() => EG.type) === 'ai_agent', 'filter: kept across refreshes within the view');
    await seg.locator('[data-type="ai_agent"]').focus();
    await p.keyboard.press('ArrowLeft');
    await p.waitForFunction(() => EG.data?.type === 'person');
    ok(JSON.stringify(await pressed()) === '["person"]' && await p.evaluate(() => document.activeElement.dataset.type) === 'person', 'filter: ArrowLeft moves to People and chooses it');
    await p.keyboard.press('Home');
    await p.waitForFunction(() => EG.data?.type === '' && document.querySelectorAll('#engBody .person').length > 3);
    ok(JSON.stringify(await pressed()) === '[""]', 'filter: Home goes back to All');
    const f = await focusRing();
    ok(/seg-btn/.test(f.cls) && f.ring, `filter: visible focus ring (${JSON.stringify(f)})`);
    await p.keyboard.press('End');
    await p.waitForFunction(() => EG.data?.type === 'ai_agent');
    ok(JSON.stringify(await pressed()) === '["ai_agent"]', 'filter: End chooses AI assistants');
    await seg.locator('[data-type=""]').click();
    await p.waitForFunction(() => EG.data?.type === '' && document.querySelectorAll('#engBody .person').length > 3);
  }

  // ======================================================================= contrast (Deep and Paper) and overflow at 390 px
  const TL_TEXT = '#timeline .ev.in .v, #timeline .ev.in .x, #timeline .ev .q-in, #timeline .ev.reply .v, #timeline .q-more, #timeline pre.term, #timeline .seen-btn, #timeline .seen-more, #timeline .ev .i.av, #timeline .s-time';
  const ENG_TEXT = '#engBody .eng-list .k, #engBody .eng-q, #engBody .thread-chip, #engBody .badge-agent, #engType .seg-btn, #engNote, #engBody .person-sub, #engBody .avatar.agent';
  for (const t of ['dark', 'light']) {
    await theme(t);
    const ce = await contrast(ENG_TEXT);
    await p.click('#viewSeg [data-view="timeline"]');
    await p.waitForSelector('#timeline .ev.seen');
    await p.locator('#timeline .ev.seen .seen-btn').first().click();
    await p.locator('#timeline .q-more:visible').first().click();
    const ct = await contrast(TL_TEXT);
    await p.locator('#timeline .ev.seen .seen-btn').first().click();
    await p.locator('#timeline .q-more:visible').first().click();
    const worstT = Math.min(...Object.values(ct)), worstE = Math.min(...Object.values(ce));
    ok(Object.keys(ct).length >= 9 && worstT >= 4.5, `contrast ${t}: Timeline’s new text ≥ 4.5:1 (worst ${worstT}: ${JSON.stringify(ct)})`);
    ok(Object.keys(ce).length >= 7 && worstE >= 4.5, `contrast ${t}: Engagement’s new text ≥ 4.5:1 (worst ${worstE}: ${JSON.stringify(ce)})`);
    await p.click('#viewSeg [data-view="engagement"]');
    await p.waitForSelector('#engBody .person .eng-dir');
  }
  await theme('dark');
  await p.setViewportSize({ width: 390, height: 844 });
  await sleep(300);
  const over = async () => p.evaluate(() => ({ doc: document.documentElement.scrollWidth - innerWidth,
    wide: [...document.querySelectorAll('#main *')].filter((e) => e.getClientRects().length && !e.closest('pre.term, .strip, .seg') && e.getBoundingClientRect().right > innerWidth + 1).map((e) => e.className).slice(0, 5) }));
  const oe = await over();
  await p.screenshot({ path: path.join(OUT, 'engagement-390.png'), fullPage: true });
  ok(oe.doc <= 0 && !oe.wide.length, `390 px: Engagement has no horizontal overflow (${JSON.stringify(oe)})`);
  {
    const c = await caveatShown();
    ok(caveatOk(c) && c.filter, `390 px, filter shown: the description and its caveat are visible in full (${JSON.stringify(c)})`);
  }
  ok(await p.locator('#engType').isVisible() && await p.evaluate(() => { const b = document.querySelector('#engType [data-type="ai_agent"]'); return b.scrollWidth <= b.clientWidth + 1 && b.getBoundingClientRect().height <= 40; }), '390 px: the filter fits on one line');
  await p.evaluate(() => setView('timeline'));                 // (the side navigation is folded away at this width)
  await p.waitForSelector('#timeline .ev.seen');
  await p.locator('#timeline .ev.seen .seen-btn').first().click();
  await p.locator('#timeline .q-more:visible').first().click();
  const ot = await over();
  await p.screenshot({ path: path.join(OUT, 'timeline-390.png'), fullPage: true });
  ok(ot.doc <= 0 && !ot.wide.length, `390 px: Timeline has no horizontal overflow, long words and paths wrap (${JSON.stringify(ot)})`);
  await p.locator('#timeline .q-more[aria-expanded="true"]').first().click();
  {
    const bad = await wellsUnclipped();
    const sys = await p.evaluate(() => { const w = document.querySelector('#timeline .ev.sys:not(.term) .q'); const b = w.querySelector('.q-body'); return b.scrollHeight <= b.clientHeight + 1 && /invoice_4471\.js/.test(w.textContent); });
    ok(!bad.length && sys, `390 px: no received well hides text without a visible Show full button; the Windows Security message shows whole (${JSON.stringify(bad)})`);
  }
  await p.setViewportSize({ width: 1360, height: 900 });

  // ======================================================================= [C1] a tab that missed a growth step; [C4] one look's order
  {
    const c1 = await p.evaluate(() => {
      const t = (s) => new Date(Date.parse('2026-11-19T23:40:00Z') + s * 1000).toISOString();
      resetTimeline();
      ingest([{ id: 'o-1', time: t(1), kind: 'received', from: 'ai', speaker: 'Copilot', text: 'Reading the audit log', app: 'Edge', window: 'Copilot' }]);
      render();
      // B (o-2) never reached this tab: C replaces B, and names A as the message's origin
      ingest([{ id: 'o-3', time: t(20), kind: 'received', from: 'ai', speaker: 'Copilot', text: 'Reading the audit log… two sign-ins were blocked.', app: 'Edge', window: 'Copilot', replaces: 'o-2', origin: 'o-1', first_seen: t(1) }]);
      render();
      return { n: document.querySelectorAll('#timeline .ev.reply').length, ids: [...S.events.keys()], text: document.querySelector('#timeline .ev.reply')?.textContent ?? '' };
    });
    ok(c1.n === 1 && /two sign-ins were blocked/.test(c1.text) && JSON.stringify(c1.ids) === '["o-3"]', `[C1] a grown answer whose middle step this tab missed is still one row, with the newest text (${JSON.stringify({ ...c1, text: undefined })})`);

    // one look: the user sends a message, then three messages come in (same time). Live: the feed hands them newest
    // first; opened from Sessions: the session's own record. Both read in the same order.
    const at = '2026-11-19T23:50:00.000Z';
    const marks = ['sent-c4 alpha', 'm1-c4 first', 'm2-c4 second', 'm3-c4 third'];
    const orderOf = () => p.evaluate((m) => [...document.querySelectorAll('#timeline .ev')].map((r) => m.find((x) => r.textContent.includes(x))).filter(Boolean), marks);
    await p.evaluate(({ at, marks }) => {
      resetTimeline();
      const ev = (n, x) => ({ id: `1766188200000-0000${n}`, time: at, app: 'Chrome', window: 'Messenger | Bob Smith', ...x });
      const feed = [ev(1, { kind: 'input', action: 'text', text: marks[0], entered: true }),
        ...[1, 2, 3].map((i) => ev(i + 1, { kind: 'received', from: 'person', speaker: 'Bob Smith', channel: 'Bob Smith', text: marks[i] }))];
      ingest([...feed].reverse());                       // /api/feed: newest first
      render();
    }, { at, marks });
    const live = await orderOf();
    const sid = await imported(JSON.stringify({ format: 'activity-log-session', version: 2, name: 'C4 order', started_at: at, ended_at: '2026-11-19T23:51:00.000Z',
      actions: [{ time: at, app: 'Chrome', window: 'Messenger | Bob Smith', action: 'typed', text: marks[0], entered: true, summary: `Typed '${marks[0]}' and pressed Enter` }],
      received: [1, 2, 3].map((i) => ({ time: at, from: 'person', speaker: 'Bob Smith', channel: 'Bob Smith', text: marks[i], app: 'Chrome', window: 'Messenger | Bob Smith' })) }));
    await p.evaluate((id) => openSession(id), sid);
    await p.waitForFunction(() => !S.loading && document.querySelectorAll('#timeline .ev.in').length >= 3, null, { timeout: 15000 });
    const opened = await orderOf();
    const want = [...marks].reverse();                   // the Timeline is newest first: m3, m2, m1, then the sent message
    ok(JSON.stringify(live) === JSON.stringify(want) && JSON.stringify(opened) === JSON.stringify(want),
      `[C4] one look reads the same live and opened from Sessions, in the server's (time, id) order: the sent message, then m1, m2, m3 (newest first; live ${JSON.stringify(live)} | opened ${JSON.stringify(opened)})`);
  }

  // ======================================================================= an outbound-only session reads as before
  await p.evaluate((id) => openSession(id), parityId);
  await p.click('#viewSeg [data-view="engagement"]');
  await p.waitForFunction(() => EG.data?.session && document.querySelector('#engBody .person'));
  const o = await p.evaluate(() => ({ subs: [...document.querySelectorAll('#engBody .person-sub')].map((x) => x.textContent), ins: document.querySelectorAll('#engBody .eng-dir.in').length,
    outs: document.querySelectorAll('#engBody .eng-dir.out').length, seg: $('#engType').hidden, type: EG.type }));
  ok(!o.subs.some((s) => / in · /.test(s)) && o.ins === 0 && o.outs > 0 && o.seg && o.type === '', `outbound only: no “0 in”, every row marked as yours, no filter (no AI assistants) (${o.subs.join(' | ')})`);
  {
    const c1 = await caveatShown();
    await p.setViewportSize({ width: 390, height: 844 }); await sleep(300);
    const c2 = await caveatShown();
    await p.setViewportSize({ width: 1360, height: 900 });
    ok(caveatOk(c1) && !c1.filter && caveatOk(c2) && !c2.filter, `no filter: the description and its caveat are visible in full at 1280 and 390 px (${JSON.stringify([c1, c2])})`);
  }

  ok(!errors.length, `no page or console errors (${errors.join(' | ')})`);
} catch (e) {
  ok(false, `crashed: ${e.stack ?? e.message}`);
  await p.screenshot({ path: path.join(OUT, 'crash.png'), fullPage: true }).catch(() => {});
} finally {
  for (const c of cleanups.reverse()) await Promise.resolve().then(c).catch(() => {});
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
