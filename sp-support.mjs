// Windows app (sp-viewer.mjs) helpers kept out of the server script so they can be tested on their own:
//   createScreenSource  screen text across a whole session, and pictures for the AI (same rules as event-api.mjs)
//   createRecorderHealth  is screenpipe gone, or did it just answer slowly once?
//   mergeCaptures       screenshots copied outside the session lock, merged into the session as it is now
// Node only (Windows app); the shared modules (event-api.mjs, engage.mjs, ...) stay browser-safe.
import { platformKeys, isOwnFrame, OWN_PLATFORM } from './engage.mjs';

// feed({ start, end, limit }) → screenpipe events (newest first); screenpipeFrame(event) → JPEG bytes or null;
// session(id) → saved session or null; savedFrame(id, file) → bytes of a saved screenshot or null.
export function createScreenSource({ feed, screenpipeFrame, session, savedFrame, enabled = () => true }) {
  // Screen text across [start, end], newest first, at most `limit` (as event-api's host.screens). The span is cut
  // into up to 12 slices read separately, so a long session (a VM, where the screen is all there is) is read from
  // start to end, not just its last few minutes.
  async function screens(start, end, { limit = 60 } = {}) {
    const max = Math.min(Math.max(1, Number(limit) || 60), 400);
    const a = Date.parse(start), b = Date.parse(end);
    if (Number.isNaN(a) || Number.isNaN(b) || b <= a) return [];
    const slices = Math.max(1, Math.min(12, Math.ceil((b - a) / (5 * 60_000)), max));
    const per = Math.ceil(max / slices), out = [], seen = new Set();
    for (let i = 0; i < slices; i++) {
      const s = new Date(a + ((b - a) * i) / slices).toISOString(), e = new Date(a + ((b - a) * (i + 1)) / slices).toISOString();
      const rows = (await Promise.resolve(feed({ start: s, end: e, limit: Math.max(per * 2, 20) })).catch(() => []))
        .filter((x) => x.kind === 'screen' && x.text && !seen.has(x.id)).slice(0, per);
      for (const x of rows) { seen.add(x.id); out.push(x); }
    }
    return out.sort((x, y) => Date.parse(y.time) - Date.parse(x.time)).slice(0, max);
  }

  // Pictures for the AI (profile pictures, sent messages read off chat bubbles), as event-api.mjs frames():
  // - with a time and a session: the pictures within 30 s of it (one just after preferred), from the session's saved
  //   screenshots and screenpipe's; that platform's (or thread's) first, else the newest of the platform, else the
  //   nearest of anything (inside a VM the platform is often unknown). At most `max` (BEFORE/AFTER pairs).
  // - otherwise: the newest picture of the platform near the moment.
  // Activity Log's own screens never count (unless Activity Log is the platform asked for).
  const keyOf = (f) => platformKeys([{ app: f.app, url: f.url, target: f.window, window: f.window }])[0];
  const frameOf = (m, buf) => (buf ? { buf, time: m.time, app: m.app, window: m.window, url: m.url, text: m.text, frame: m.frame } : null);
  const fromSaved = async (id, c) => (c?.file && /\.jpe?g$/i.test(c.file) ? frameOf(c, await savedFrame(id, c.file)) : null);   // JPEGs only
  const fromPipe = async (e) => frameOf(e, await screenpipeFrame(e));
  async function frames({ platform = null, thread = null, time = null, sessionId = null, max = 2 } = {}) {
    if (!enabled()) return [];
    const ownOk = OWN_PLATFORM.test(String(platform ?? ''));
    const okFrame = (m) => ownOk || !isOwnFrame(m);
    const hit = (m) => (platform && keyOf(m) === platform) || (thread && m.window?.includes(thread));
    const t = Date.parse(time ?? new Date().toISOString());
    if (Number.isNaN(t)) return [];
    const s = sessionId ? await session(sessionId) : null;
    const caps = s?.captures ?? [];
    const pipe = async (from, to) => ((await Promise.resolve(feed({ start: new Date(from).toISOString(), end: new Date(to).toISOString(), limit: 200 })).catch(() => [])) ?? [])
      .filter((e) => e.kind === 'screen' && e.frame != null);
    async function newest() {
      if (!platform && !thread) return null;
      for (const e of (await pipe(t - 3 * 60_000, t + 60_000)).slice(0, 40)) if (okFrame(e) && hit(e)) { const f = await fromPipe(e); if (f) return f; }
      for (let i = caps.length - 1; i >= 0; i--) if (okFrame(caps[i]) && hit(caps[i])) { const f = await fromSaved(s.id, caps[i]); if (f) return f; }
      return null;
    }
    if (!time || !s) { const f = await newest(); return f ? [f] : []; }
    const near = (x) => Math.abs(Date.parse(x.time) - t) <= 30_000;
    const score = (x) => { const d = Date.parse(x.time) - t; return Math.abs(d) + (d < 0 ? 1000 : 0); };   // just after: the bubble is there
    const mine = caps.filter(near), had = new Set(mine.map((c) => c.time));
    const cands = [...mine.map((c) => ({ m: c, get: () => fromSaved(s.id, c) })),
      ...(await pipe(t - 30_000, t + 30_000)).filter((e) => near(e) && !had.has(e.time)).map((e) => ({ m: e, get: () => fromPipe(e) }))]
      .filter((x) => okFrame(x.m)).sort((a, b) => score(a.m) - score(b.m));
    const take = async (list) => {
      const out = [], seen = new Set();
      for (const x of list) {
        if (out.length >= max) break;
        const f = await x.get();
        if (!f || seen.has(f.time)) continue;
        seen.add(f.time); out.push(f);
      }
      return out;
    };
    if (!platform && !thread) return take(cands);
    const same = await take(cands.filter((x) => hit(x.m)));
    if (same.length) return same;
    const f = await newest();
    return f ? [f] : take(cands);
  }
  return { screens, frames };
}

// The recorder counts as gone only after `downAfter` health checks in a row fail: one slow answer from a busy
// screenpipe must not end a named session (and its "Keep screenshots") and start an unnamed one.
// check(answered) → 'up' (it answered) | 'unsure' (no answer, but too soon to say) | 'down'.
export function createRecorderHealth({ downAfter = 3 } = {}) {
  let missed = 0;
  return {
    check(answered) { missed = answered ? 0 : missed + 1; return answered ? 'up' : missed >= downAfter ? 'down' : 'unsure'; },
    missed: () => missed,
  };
}

// Screenshots copied (outside the session lock) into `copy`, merged into the session as saved now (`fresh`): its
// own screenshots and everything else in it (a new name, engagements) stay; new frames are added in time order.
export function mergeCaptures(fresh, copy) {
  const byFrame = new Map((fresh.captures ?? []).map((c) => [c.frame, c]));
  for (const c of copy.captures ?? []) if (!byFrame.has(c.frame)) byFrame.set(c.frame, c);
  fresh.captures = [...byFrame.values()].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  fresh.captures_bytes = Math.max(fresh.captures_bytes ?? 0, copy.captures_bytes ?? 0);
  fresh.captures_until = [fresh.captures_until, copy.captures_until].filter(Boolean).sort().at(-1);
  fresh.screenshots = true;
  return fresh;
}
