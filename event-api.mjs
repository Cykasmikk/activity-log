// The /api the shared viewer UI talks to, answered from a store of recorded events.
// Used by the web container (SQLite, inside web/server.mjs). It stays free of Node-only APIs so another
// flavour (e.g. a browser extension on IndexedDB, as at tag archive/multi-flavour) can host it again.
// build/build.mjs fails if a route the UI calls is missing.
//
// A host supplies:
//   db        put/get/del/all/count(store, …), range(start, end, {limit, filter, newestFirst}),
//             deleteBefore(time). Stores: events (by time), frames (screenshots), sessions.
//             Optional (the web container's per-user store, web/sqlite-db.mjs forActor): sessionIdTaken(id),
//             access(id) → { owner, owner_name, visibility, shared_groups, access }, updateSharing(id, groups).
//             Without them (single user) sessions are answered exactly as before and sharing is 501.
//             Store errors carrying a status (400/403/404/409) are answered with it.
//   state     async get() / set(partial) of { recording, only, saved, typing, screenshots, current }
//   flavour   'web' (a key of FLAVOURS in features.mjs)
//   kv        { get(name), set(name, value) }: per-install settings (AI model, platform list)
//   recorder  { name, started(st), stopped(), restarted(st), windows(), storage() } — the parts
//             that depend on how this flavour records. Optional: capture(request, state, api) answers
//             /api/capture (pictures sent by a page sharing its screen), sharing(), reader() for status.
//   crop      optional (buf, box) → jpeg: cuts profile pictures out of screenshots
//   aiDefaults, featureOpts   optional, passed to ai-service.mjs
// AI (Ask AI, Engagement, AI summary, settings) is ai-service.mjs.
import { toActions } from './actions.mjs';
import { FORMAT, idFor, validId, cleanName, toText, sanitize, fileBase, shareable, twoSidedOf } from './session-format.mjs';
import { createAiService, withProcessing, createSessionShared, keyedChain, HDR, json } from './ai-service.mjs';
import { dbSource } from './ask-agent.mjs';
import { platformKeys, isOwnScreen, isOwnFrame, OWN_PLATFORM } from './engage.mjs';

export const STATE_DEFAULTS = { recording: false, only: [], saved: [], typing: false, screenshots: false, current: null };

let seq = 0;
// (time, id) orders the feed: within one millisecond the 2-character counter keeps the order the events were written in
// (what the screen reader saw the user do, then what came in, then what was seen)
export const newEventId = () => `${Date.now().toString(36)}-${(seq++ % 1296).toString(36).padStart(2, '0')}-${Math.random().toString(36).slice(2, 6)}`;

export { json };                                         // (web/server.mjs imports it from here)
const iso = (v, fb) => (v && !Number.isNaN(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : fb);
const attach = (name) => ({ 'Content-Disposition': `attachment; filename="${encodeURIComponent(name)}"; filename*=UTF-8''${encodeURIComponent(name)}` });

// Activity Log's own screens (its window, chrome, or served from this machine): never a picture of someone else's chat.
// (isOwnFrame / OWN_PLATFORM live in engage.mjs)
export { isOwnFrame };
// Window titles that say nothing about what the user is looking at, so the screen reader's reading replaces them
// (same rule as the web container's relabelScreens): the share's own labels, a bare browser or new tab, and the
// host window of a virtual machine or remote desktop (the guest window inside it is what the user works in).
const GENERIC_WINDOW = /^(browser tab|shared (window|screen|tab)|(chrome|edge|firefox|browser)\s*[-–—]\s*shared (window|screen|tab)|entire screen|screen \d+|window)$/i;
const BROWSER_ONLY = /^(?=.)((new tab|untitled)(\s*[-–—]\s*)?)?((google )?chrome|microsoft\u200b? ?edge|(mozilla )?firefox|brave|opera|vivaldi|chromium)?$/i;
const VM_HOST_TITLE = /\b(virtual machine connection|virtualbox|vmware|hyper-?v|remote desktop|qemu|virt-viewer|remote viewer|citrix|parallels|no?vnc|tightvnc|realvnc|guacamole|kasm|proxmox|vsphere)\b/i;
export const replaceableWindow = (w) => { const t = String(w ?? '').trim(); return !t || t === 'Shared screen' || GENERIC_WINDOW.test(t) || BROWSER_ONLY.test(t) || VM_HOST_TITLE.test(t); };
const genericWindow = replaceableWindow;

// notify(type, id, info): optional, told when a session changed ('changed': started, imported, renamed, shared,
// finished; info.before = who could read it before a sharing change) or was deleted ('deleted'; info = the store's
// answer, with who could read it). The web container pushes these to open tabs (web/live.mjs).
// isRecording(id): optional, multi-user hosts: is this session being recorded right now, by whoever owns it.
// liveCacheMax: most bytes of the recording session's events kept in memory between autosaves.
export function createEventApi({ db, state, flavour, kv, recorder, crop = null, aiDefaults = null, aiClientOptions = null, aiManaged = false, mayChangeAi = null, isRecording = null, featureOpts = null, log = console, notify = null, requestId = null, shared = null, liveCacheMax = 32 * 1024 * 1024 }) {
  const emit = (type, id, info) => { try { notify?.(type, id, info); } catch (e) { log.warn(`session ${type} notice failed: ${e.message}`); } };
  const getState = () => state.get();
  const setState = (x) => state.set(x);

  // ---------------------------------------------------------------- sessions
  let chain = Promise.resolve();
  const locked = (fn) => (chain = chain.then(fn, fn));
  // A session's own read-modify-write saves, keyed by its id and shared with every other person's runtime on the server
  // (`shared`: ai-service createSessionShared()): an admin's rename never overwrites, nor is overwritten by, the owner's
  // refresh or engagement save. Always taken inside `locked`, never the other way round (no lock-order deadlock).
  const sh = shared ?? createSessionShared();
  const sessionWrite = keyedChain(sh.writes);
  const lockedSession = (id, fn) => locked(() => sessionWrite(id, fn));
  // ids are start times: with several people on one store, an id someone else holds (unreadable here) is taken too
  const taken = async (id) => (db.sessionIdTaken ? db.sessionIdTaken(id) : !!(await db.get('sessions', id)));
  async function freeId(d) {
    const base = idFor(d);
    if (!(await taken(base))) return base;
    for (let i = 2; i < 1000; i++) if (!(await taken(`${base}-${i}`))) return `${base}-${i}`;
    throw new Error('too many sessions with the same start time');
  }
  // Who may do what with a session (multi-user store only; otherwise the one user owns everything).
  const accessOf = async (id) => (db.access ? (await db.access(id)) ?? null : null);
  const canWrite = async (id) => { if (!db.access) return true; const a = await accessOf(id); return !!a && (a.access === 'owner' || a.access === 'admin'); };
  // only the owner's own activity may rebuild a session (an admin's events are not the owner's)
  const isOwn = async (id) => { if (!db.access) return true; return (await accessOf(id))?.access === 'owner'; };
  const ACCESS_FIELDS = ['owner', 'owner_name', 'visibility', 'shared_groups', 'access'];
  const unannotated = (s) => { if (!s || !ACCESS_FIELDS.some((k) => k in s)) return s; const c = { ...s }; for (const k of ACCESS_FIELDS) delete c[k]; return c; };
  const readOnly = () => json(403, { error: 'This session is shared with you read-only: only its owner can change it.' });
  async function beginSession({ name = '', typing = false, apps = [], screenshots = false }) {
    const now = new Date();
    const s = { format: FORMAT, version: 2, id: await freeId(now), name: cleanName(name), started_at: now.toISOString(), ended_at: null,
      scope: apps.length ? { only_apps: apps } : 'all apps', typing, screenshots, actions: [], recorder: recorder.name };
    await db.put('sessions', s);
    emit('changed', s.id);
    return s;
  }
  // Rebuild the current session from the events recorded so far (also the autosave).
  // The live session's events are kept between autosaves: with a store that can watch its events (db.watchEvents), the
  // next one reads only what came in or changed since (from the earliest event written or removed), not every event
  // from the start again. Any other session (refinish) is read whole, as is the live one when it changes.
  // Bounded: screen text (most of the bytes) is kept only for the captures of a session with screenshots, the one reader
  // that needs it, and only while everything fits in liveCacheMax; past it the texts go and that reader (text: true)
  // reads the session whole; when not even the rest fits, nothing is kept and every read is a whole one.
  const MAX_EVENTS = 200_000;
  let live = null;                                 // { id, start, until, list, bytes, noText, watch, sizes }
  const bytesOf = (e) => { let n = 64; for (const v of Object.values(e)) n += 16 + (typeof v === 'string' ? v.length * 2 : Array.isArray(v) ? v.reduce((k, x) => k + 16 + String(x).length * 2, 0) : 0); return n; };
  const withoutText = (e) => { if (e.kind !== 'screen' || e.text === undefined) return e; const { text, ...rest } = e; return rest; };
  // one reader of the cache at a time (the autosave and the engagement pass both use it): a second caller never sees a
  // half-updated cache or misses a change the first one took
  let reading = Promise.resolve();
  const eventsOf = (s, end, o) => { const p = reading.then(() => readEvents(s, end, o)); reading = p.catch(() => {}); return p; };
  async function readEvents(s, end, { text = false } = {}) {
    const whole = async () => (await db.range(s.started_at, end, { newestFirst: false, limit: MAX_EVENTS })).list;
    if (!s.id || typeof db.watchEvents !== 'function') return whole();
    if (live?.id !== s.id || live.start !== s.started_at) live = { id: s.id, start: s.started_at, until: null, list: null, bytes: 0, noText: false, watch: db.watchEvents(), sizes: new Map() };
    const c = live;                                // (a Stop or a delete may drop `live` while this reads)
    const changed = c.watch.take();                // taken and read with no await between them: nothing slips through
    const slim = (e) => (!c.noText && s.screenshots && e.frame != null ? e : withoutText(e));
    let list, kept = [], more, bytes = 0;
    try {
      if (!c.list || (text && c.noText)) more = list = await whole();
      else {
        const cut = changed !== null && changed < c.until ? changed : c.until;
        let i = c.list.length;
        bytes = c.bytes;
        while (i > 0 && c.list[i - 1].time >= cut) bytes -= bytesOf(c.list[--i]);   // the list is in (time, id) order, as the store reads it
        kept = c.list.slice(0, i);
        more = (await db.range(cut > s.started_at ? cut : s.started_at, end, { newestFirst: false, limit: MAX_EVENTS - kept.length })).list;
        list = kept.concat(more);
      }
    } catch (e) { if (live === c) live = null; throw e; }     // the change it took would be lost: the next read is a whole one
    const add = more.map(slim);
    for (const e of add) bytes += bytesOf(e);
    c.list = kept.concat(add);
    if (bytes > liveCacheMax && !c.noText && s.screenshots) { c.noText = true; c.list = c.list.map(withoutText); bytes = c.list.reduce((n, e) => n + bytesOf(e), 0); }
    if (bytes > liveCacheMax) { c.list = null; bytes = 0; }
    c.bytes = bytes; c.until = end;
    return list;
  }
  // a kept picture's size: the store's size-only lookup (never the picture itself), else the picture as before
  async function frameSizeOf(f, cache) {
    if (cache?.has(f)) return cache.get(f);
    let n = typeof db.frameSize === 'function' ? db.frameSize(f) : undefined;
    if (n === undefined) { const fr = await db.get('frames', f); n = fr ? (fr.size ?? 0) : undefined; }
    if (n !== undefined) cache?.set(f, n);
    return n;
  }
  // a session's actions (and kept screenshots) from the activity between its start and `end`
  async function fill(s, end) {
    const list = await eventsOf(s, end, { text: s.screenshots === true });
    s.actions = toActions(list);
    // what came in for the user and what else was seen (two-sided capture): kept on the session, verbatim (session-format.mjs)
    const two = twoSidedOf(list);
    if (two.received) s.received = two.received; else delete s.received;
    if (two.seen) s.seen = two.seen; else delete s.seen;
    if (s.screenshots) {
      s.captures = [];
      let bytes = 0;
      const cache = s.id && live?.id === s.id ? live.sizes : null;
      for (const e of list) if (e.kind === 'screen' && e.frame != null) {
        const size = await frameSizeOf(e.frame, cache);
        if (size === undefined) continue;
        bytes += size; s._sizes?.set(e.frame, size);
        s.captures.push({ time: e.time, app: e.app, window: e.window, url: e.url, text: e.text, frame: e.frame, file: `${e.frame}.jpg` });
      }
      s.captures_bytes = bytes; s.captures_until = end;
    }
    s.count = s.actions.length;
    return s;
  }
  const snapshot = ({ final = false, apps = null } = {}) => locked(async () => {
    const st = await getState();
    if (!st.current) return null;
    return sessionWrite(st.current, () => saveCurrent(st, { final, apps }));
  });
  async function saveCurrent(st, { final, apps }) {
    const s = await db.get('sessions', st.current);
    if (!s) { await setState({ current: null }); return null; }
    const end = new Date().toISOString();
    await fill(s, end);
    if (apps?.length) {
      s.scope = { only_apps: [...new Set([...(s.scope?.only_apps ?? []), ...apps])] };
      s.changes = [...(s.changes ?? []), { time: end, only_apps: apps }];
    }
    if (final) s.ended_at = end;
    s.saved_at = end;
    // update-only: a session deleted since it was read is not brought back. On Stop it is still the current
    // recording while this final save runs (nothing deletes a session that is recording); only then is it not.
    try { await db.put('sessions', s, { update: true }); } catch (e) { if (e?.status === 404) return null; throw e; }   // gone: as above
    finally { if (final) { await setState({ current: null }); if (live?.id === s.id) live = null; } }
    if (final) emit('changed', s.id);
    return s;
  }
  // A finished session again from the activity store: actions the screen reader wrote after Stop (it reads
  // pictures well behind real time) and screen rows it relabelled. Keeps everything else (name, engagements…).
  // Never destructive: raw activity older than keepDays is pruned, so rebuilding an old session finds less than it
  // has. Its actions are replaced only by at least as many; its screenshots are merged by frame, never dropped.
  // finalize: the post-Stop refresh (finishLater) is done, so a later rebuild ("Look again") doesn't refresh it again.
  const refinish = (id, { finalize = false } = {}) => lockedSession(id, async () => {
    const s = await db.get('sessions', id);
    if (!s?.ended_at || s.imported || !(await isOwn(id))) return s ?? null;
    const fresh = await fill({ started_at: s.started_at, screenshots: s.screenshots, _sizes: new Map() }, s.ended_at);
    if (fresh.actions.length >= (s.actions?.length ?? 0)) { s.actions = fresh.actions; s.count = fresh.actions.length; }
    // (never destructive either: pruned activity leaves what the session already holds)
    if ((fresh.received?.length ?? 0) >= (s.received?.length ?? 0) && fresh.received) s.received = fresh.received;
    if ((fresh.seen?.length ?? 0) >= (s.seen?.length ?? 0) && fresh.seen) s.seen = fresh.seen;
    if (s.screenshots) {
      const byFrame = new Map((s.captures ?? []).map((c) => [c.frame, c]));
      let added = 0;
      for (const c of fresh.captures) { if (!byFrame.has(c.frame)) added += fresh._sizes.get(c.frame) ?? 0; byFrame.set(c.frame, c); }   // relabelled rows win
      const kept = byFrame.size > fresh.captures.length;                     // some screenshots' activity is gone
      s.captures = [...byFrame.values()].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
      s.captures_bytes = kept ? (s.captures_bytes ?? 0) + added : fresh.captures_bytes;
      s.captures_until = [s.captures_until, fresh.captures_until].filter(Boolean).sort().at(-1);
    }
    if (finalize) s.finalized = true;
    s.saved_at = new Date().toISOString();
    try { await db.put('sessions', s, { update: true }); } catch (e) { if (e?.status === 404) return null; throw e; }   // deleted meanwhile (owner, admin, retention): stays deleted
    if (finalize) emit('changed', id);
    return s;
  });
  // After Stop, in the background and one session at a time: let the recorder finish what it still has
  // (the web container's screen reader drains its queue), refresh the saved session, THEN write
  // engagements and the summary, so they see everything that was recorded.
  // finishingNow: session id -> 'reading' (the recorder drains: the screen reader reads its last pictures) |
  // 'saving' (the session is refreshed from the activity store), for GET /api/status `processing`.
  let finishing = Promise.resolve();
  const finishingNow = new Map();
  // endedAt: the session's exact end (Stop's final save), for the recorder's own finishing (training trajectory)
  const finishLater = (id, endedAt = null) => {
    if (!id) return finishing;
    finishingNow.set(id, 'reading');                               // at once: Stop's answer already shows it
    finishing = finishing.then(async () => {
      try {
        finishingNow.set(id, 'reading');
        try { await svc.pending?.(id); } catch { /* stopped() builds (or clears it) regardless */ }   // Engagement / Summary say "Writing…" while it drains
        try { await recorder.drain?.(); } catch (e) { log.warn(`finishing session ${id}: recorder drain failed: ${e.message}`); }
        finishingNow.set(id, 'saving');
        try { await refinish(id, { finalize: true }); } catch (e) { log.warn(`finishing session ${id}: refresh failed: ${e.message}`); }
      } finally { finishingNow.delete(id); }
      svc.stopped(id);                                            // engagements + summary, in the background
      try { await recorder.finished?.(id, { ended_at: endedAt }); } catch (e) { log.warn(`finishing session ${id}: recorder finish failed: ${e?.name ?? 'error'}`); }
    });
    return finishing;
  };
  // what is still being finished after Stop: null when idle, else [{ id, name, stage, remaining }]
  const processing = () => {
    const queued = () => { try { return recorder.reader?.()?.queued || 0; } catch { return 0; } };
    return svc.processing([...finishingNow].map(([id, stage]) => ({ id, stage, remaining: stage === 'reading' ? queued() : 0 })));
  };
  const meta = (s) => {
    const { actions, captures, ...m } = s;
    return { ...m, count: actions?.length ?? 0, screenshot_count: captures?.length ?? 0, file: `${fileBase(s)}.json`,
      apps: [...new Set((actions ?? []).map((a) => a.app).filter(Boolean))].slice(0, 8), last_action: actions?.length ? actions[actions.length - 1].time : null };
  };
  // Delete a session for good: with a store that cascades (web container: deleteSession), its activity and screenshots
  // too. Answers the counts, or null when there is no such (readable) session.
  async function removeSession(id) {
    if (db.deleteSession) {
      const r = await lockedSession(id, () => db.deleteSession(id));
      if (!r) return null;
      forgetSession(id, r.window);
      emit('deleted', id, r);
      return r.counts;
    }
    const s = await db.get('sessions', id);
    if (!s) return null;
    let frames = 0;
    for (const c of s.captures ?? []) { await db.del('frames', c.frame); frames++; }
    await db.del('sessions', id);
    svc.forget?.(id);
    emit('deleted', id, { audience: null });
    return { events: 0, frames };
  }

  // ---------------------------------------------------------------- start / stop
  // One Start / Stop / Restart at a time per person (another tab, the stale-share watchdog): each reads the state the
  // previous one left, so a session is finished once and a Stop never ends the recording a concurrent Start began.
  // Its own chain: setRecording takes `locked` (snapshot) inside, so sharing that chain would deadlock.
  let recChain = Promise.resolve();
  const setRecording = (...a) => { const p = recChain.then(() => changeRecording(...a)); recChain = p.catch(() => {}); return p; };
  async function changeRecording(action, { mode = 'all', apps = null, typing = false, screenshots = false, name = '' } = {}) {
    const st = await getState();
    if (action === 'stop') {
      const id = st.current;
      const fin = st.recording ? await snapshot({ final: true }) : null;   // saved at once: Stop answers promptly
      await setState({ recording: false, current: null });
      await recorder.stopped();
      finishLater(id, fin?.ended_at ?? null);                      // drain, refresh, then engagements + summary
      return;
    }
    if (action === 'restart') {
      if (!st.recording) throw Object.assign(new Error('not recording'), { status: 409 });
      await snapshot({ apps });
      await setState({ only: apps, saved: apps });
      return recorder.restarted(await getState());
    }
    if (st.recording) { const prev = st.current, fin = await snapshot({ final: true }); finishLater(prev, fin?.ended_at ?? null); }   // start while recording = new session
    const only = apps ?? (mode === 'focus' ? st.saved : []);
    const s = await beginSession({ name, typing, screenshots, apps: only });
    recent.length = 0;
    await setState({ recording: true, only, typing, screenshots, current: s.id, ...(apps ? { saved: apps } : {}) });
    return recorder.started(await getState());
  }

  // Raw activity older than keepDays goes; sessions stay until deleted. Screenshots no saved
  // session refers to (e.g. its session was deleted mid-way) go after two days.
  async function prune(keepDays = 30) {
    await db.deleteBefore(new Date(Date.now() - keepDays * 864e5).toISOString());
    const keep = new Set((await db.all('sessions')).flatMap((s) => (s.captures ?? []).map((c) => c.frame)));
    const cutoff = new Date(Date.now() - 2 * 864e5).toISOString();
    for (const f of await db.all('frames')) if (!keep.has(f.id) && f.time < cutoff) await db.del('frames', f.id);
  }

  // ---------------------------------------------------------------- AI (ai-service.mjs)
  // Recent pictures (not kept unless "Keep screenshots" is on), for profile pictures.
  const recent = [];
  // Pictures for the AI to look at (profile pictures, sent messages read off chat bubbles):
  // - with a time and a session: the pictures closest to it (within 30 s, a picture just after preferred), from the
  //   session's saved screenshots and the recent ones in memory (saved wins for the same moment: it was relabelled
  //   after the screen reader caught up). Pictures of that platform (or thread) come first; with none of it in the
  //   window, the newest picture of the platform anywhere, and only then the nearest pictures of anything.
  // - otherwise: the newest recent picture of that platform (by the same site/app key the engagements use),
  //   then the session's saved screenshots.
  // Activity Log's own screens never count (unless the platform asked for is Activity Log itself).
  // Picture bytes are a plain Uint8Array: this module also runs in the browser extension.
  const recentFrames = recent;
  const keyOf = (f) => platformKeys([{ app: f.app, url: f.url, target: f.window, window: f.window }])[0];
  async function saved(sessionId) {
    const s = sessionId && validId(sessionId) ? await db.get('sessions', sessionId) : null;
    return s?.captures ?? [];
  }
  async function load(c, sessionId = null) {
    const fr = c.frame != null ? await db.get('frames', c.frame, sessionId ? { session: sessionId } : undefined) : null;
    return fr?.blob ? { buf: new Uint8Array(await fr.blob.arrayBuffer()), time: c.time, app: c.app, window: c.window, url: c.url, text: c.text, frame: c.frame } : null;
  }
  async function newestOf({ platform, thread, sessionId, ownOk, savedOnly = false, within = null }) {
    if (!platform && !thread) return null;
    const hit = (x) => (ownOk || !isOwnFrame(x)) && ((platform && keyOf(x) === platform) || (thread && x.window?.includes(thread)));
    if (!savedOnly) for (let i = recentFrames.length - 1; i >= 0; i--) if (hit(recentFrames[i]) && (!within || (recentFrames[i].time >= within.start && recentFrames[i].time <= within.end))) return recentFrames[i];
    const caps = await saved(sessionId);
    for (let i = caps.length - 1; i >= 0; i--) if (hit(caps[i])) { const f = await load(caps[i], sessionId); if (f) return f; }
    return null;
  }
  // savedOnly: only the session's saved screenshots, never this recorder's recent pictures (rebuilding someone else's session)
  // within: { start, end } — only in-memory pictures taken inside that window (a session's own; never the next one's)
  async function frames({ platform = null, thread = null, time = null, sessionId = null, max = 2, savedOnly = false, within = null } = {}) {
    const ownOk = OWN_PLATFORM.test(String(platform ?? ''));
    const recent = savedOnly ? [] : within ? recentFrames.filter((f) => f.time >= within.start && f.time <= within.end) : recentFrames;
    if (time && sessionId && !Number.isNaN(Date.parse(time))) {
      const t = Date.parse(time), near = (x) => Math.abs(Date.parse(x.time) - t) <= 30_000;
      const score = (x) => { const d = Date.parse(x.time) - t; return Math.abs(d) + (d < 0 ? 1000 : 0); };   // just after: the bubble is there
      const caps = (await saved(sessionId)).filter(near), had = new Set(caps.map((c) => c.time));
      const cands = [...caps.map((c) => ({ c, m: c })), ...recent.filter((f) => near(f) && !had.has(f.time)).map((f) => ({ f, m: f }))]
        .filter((x) => ownOk || !isOwnFrame(x.m)).sort((a, b) => score(a.m) - score(b.m));
      const take = async (list) => {
        const out = [], seen = new Set();
        for (const x of list) {
          if (out.length >= max) break;
          const f = x.f ?? await load(x.c, sessionId);
          if (!f || seen.has(f.time)) continue;
          seen.add(f.time); out.push(f);
        }
        return out;
      };
      if (!platform && !thread) return take(cands);
      const same = await take(cands.filter((x) => (platform && keyOf(x.m) === platform) || (thread && x.m.window?.includes(thread))));
      if (same.length) return same;
      const newest = await newestOf({ platform, thread, sessionId, ownOk, savedOnly, within });
      return newest ? [newest] : take(cands);
    }
    const newest = await newestOf({ platform, thread, sessionId, ownOk, savedOnly, within });
    return newest ? [newest] : [];
  }
  // The screen reader names the app only after it looked: recent pictures taken before then get the app it
  // named (and its address, where they have only the share's generic title), like relabelScreens does for rows.
  // vm: the virtual machine / remote desktop the reader saw the user working inside (stamped as in_vm); its host
  // window titles are generic (genericWindow), so the guest window replaces them. null when not in one.
  function relabelFrames(from, to, { app, window, url, vm = null } = {}) {
    if (!app || !to) return 0;
    const lo = from ?? new Date(Date.parse(to) - 30_000).toISOString();
    let n = 0;
    for (const f of recent) {
      if (f.time < lo || f.time > to) continue;
      const w = window && f.window !== window && genericWindow(f.window), u = url && !f.url, v = !!vm && f.in_vm !== vm;
      if (f.app === app && !w && !u && !v) continue;
      f.app = app;
      if (w) f.window = window;
      if (u) f.url = url;
      if (v) f.in_vm = vm;
      n++;
    }
    return n;
  }
  // a session's actions: saved, or for the one recording, fresh from its own activity so far (the live events cache: a
  // pass while recording reads only what came in or changed since the last one)
  async function svcActionsOf(s, st = null) {
    if (s.id !== (st ?? await getState()).current) return s.actions ?? [];
    return toActions(await eventsOf(s, new Date().toISOString()));
  }
  // what came in for the user in a session: saved, or for the one recording, fresh from its received events so far
  async function svcReceivedOf(s) {
    if (s.id !== (await getState()).current) return s.received ?? [];
    return twoSidedOf((await eventsOf(s, new Date().toISOString())).filter((e) => e.kind === 'received')).received ?? [];
  }
  const noteFrame = (f) => { recent.push(f); if (recent.length > 40) recent.shift(); };
  // a deleted session's pictures still in memory go too
  const forgetRecent = (start, end) => { for (let i = recent.length - 1; i >= 0; i--) if (recent[i].time >= start && recent[i].time <= end) recent.splice(i, 1); };
  // a deleted session: its build state, and the pictures still in memory from its window (window: { start, end } or null)
  function forgetSession(id, window) {
    svc.forget?.(id);
    if (live?.id === id) live = null;
    if (window?.start && window?.end) forgetRecent(window.start, window.end);
  }
  const svc = createAiService({
    flavour, kv, log, shared: sh, requestId: requestId ?? undefined, aiDefaults: aiDefaults ?? undefined, aiClientOptions: aiClientOptions ?? undefined, aiManaged: aiManaged === true, mayChangeAi: mayChangeAi ?? undefined, isRecording: isRecording ?? undefined, featureOpts: featureOpts ?? undefined, crop: crop ?? undefined,
    sessions: {
      get: (id) => db.get('sessions', id),
      update: (id, fn) => lockedSession(id, async () => { const s = await db.get('sessions', id); if (s) { fn(s); await db.put('sessions', s, { update: true }); } }),
      currentId: async () => (await getState()).current,
      ...(db.access ? { canWrite, isOwn, access: accessOf } : {}),
    },
    actionsOf: (s) => svcActionsOf(s),
    receivedOf: (s) => svcReceivedOf(s),
    screens: async (start, end, { limit = 60 } = {}) => (await db.range(start, end, { limit: Math.min(Math.max(1, Number(limit) || 60), 400), filter: (e) => e.kind === 'screen' && !!e.text })).list,
    frames,
    askSource: () => dbSource(db, { engagementsNow: (start) => svc.engagementsSince(start) }),
  });

  // ---------------------------------------------------------------- the routes
  async function status() {
    const st = await getState();
    const cur = st.current && await db.get('sessions', st.current);
    const last = (await db.range('2000-01-01', new Date().toISOString(), { limit: 1 })).list[0];
    return {
      demo: false, can_control: true, features: await svc.features(), ai: await svc.aiStatus(),
      recording: st.recording, reachable: true, last_capture: last?.time ?? null, audio: null, ollama: false, ollama_busy: null,
      session: cur ? { id: cur.id, name: cur.name, started_at: cur.started_at } : null,
      focus: st.saved, active: { only: st.recording ? st.only : [], typing: st.typing, audio_off: true }, busy: null,
      sharing: recorder.sharing ? recorder.sharing() : null,
      reader: recorder.reader ? recorder.reader() : null,
      processing: await processing(),
    };
  }
  async function feed(sp) {
    if (sp.has('session')) return json(400, { error: 'The activity feed is not a session’s data: open the session (/api/sessions/<id>) instead.' });
    const end = iso(sp.get('end'), new Date().toISOString());
    const since = sp.get('since');
    const start = since ? new Date(Date.parse(iso(since, end)) + 1).toISOString() : iso(sp.get('start'), new Date(Date.now() - 15 * 60_000).toISOString());
    const limit = Math.min(Number(sp.get('limit')) || 200, 500);
    const q = (sp.get('q') ?? '').trim().toLowerCase();
    const filter = q ? (e) => [e.text, e.window, e.url, e.element].some((x) => x && String(x).toLowerCase().includes(q)) : null;
    const { list, more } = await db.range(start, end, { limit, filter });
    return json(200, list, more && list.length ? { 'X-Feed-More-Before': list[list.length - 1].time } : {});
  }
  const frameResponse = (fr) => (fr
    ? new Response(fr.blob, { headers: { 'Content-Type': fr.blob.type || 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' } })
    : json(404, { error: 'screenshot not found' }));

  // A store error with a status (403 not yours to change, 404, 409 id in use, 400) is the answer; anything else is a 500.
  async function api(request) {
    try { return await route(request); } catch (e) {
      if ([400, 403, 404, 409].includes(e?.status)) return json(e.status, { error: e.message });
      throw e;
    }
  }
  async function route(request) {
    const url = new URL(request.url), p = url.pathname, sp = url.searchParams, method = request.method;
    const bm = method === 'POST' && p.match(/^\/api\/sessions\/([\w-]+)\/build$/);
    // a finalized session was already refreshed after Stop; its activity may since have been pruned
    if (bm && validId(bm[1]) && bm[1] !== (await getState()).current && (await canWrite(bm[1])) && !(await db.get('sessions', bm[1]))?.finalized) await refinish(bm[1]).catch((e) => log.warn(`refreshing session ${bm[1]} before rebuilding failed: ${e.message}`));
    if (/^\/api\/(ai|platforms|engagement|ask)$|^\/api\/sessions\/[\w-]+\/(engagement|build)$/.test(p)) {
      const mine = await svc.api(request);
      if (mine) return mine;
    }
    if (p === '/api/status') return json(200, await status());
    if (p === '/api/feed') return feed(sp);
    if (p === '/api/actions' && sp.has('session')) {
      // one session's actions and nothing else (the one recording: fresh from its own activity so far)
      const id = sp.get('session'), st = await getState();
      const s = validId(id) ? await db.get('sessions', id) : null;
      if (!s) return json(404, { error: 'no such session' });
      const actions = await svcActionsOf(s, st);
      const body = JSON.stringify({ generated_at: new Date().toISOString(), start: s.started_at, end: s.ended_at ?? new Date().toISOString(), scope: s.scope ?? 'all apps',
        session: { id: s.id, name: s.name ?? '' }, count: actions.length, actions }, null, 2);
      return new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', ...HDR,
        ...(sp.get('download') === '1' ? attach(`${fileBase(unannotated(s))}-actions.json`) : {}) } });
    }
    if (p === '/api/actions') {
      const end = iso(sp.get('end'), new Date().toISOString());
      const minutes = Math.min(Number(sp.get('minutes')) || 60, 31 * 24 * 60);
      const start = iso(sp.get('start'), new Date(Date.parse(end) - minutes * 60_000).toISOString());
      const { list } = await db.range(start, end, { newestFirst: false, limit: 200_000 });
      const st = await getState();
      const actions = toActions(list);
      const body = JSON.stringify({ generated_at: new Date().toISOString(), start, end, scope: st.recording && st.only.length ? { only_apps: st.only } : 'all apps',
        count: actions.length, actions }, null, 2);
      return new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', ...HDR,
        ...(sp.get('download') === '1' ? attach(`activity-${start.slice(0, 16).replace(/[:T]/g, '-')}.json`) : {}) } });
    }
    const fm = p.match(/^\/api\/frame\/(\d+)$/);
    if (fm) return frameResponse(await db.get('frames', Number(fm[1])));
    if (p === '/api/capture' && method === 'POST') return recorder.capture ? recorder.capture(request, await getState(), { snapshot, noteFrame }) : json(501, { error: 'this version records by itself' });
    if (p === '/api/windows') return json(200, { windows: await recorder.windows(), saved: (await getState()).saved });
    if (p === '/api/settings') {
      const where = await recorder.storage();
      if (method !== 'GET') return json(400, { error: `Sessions are kept in ${where.label}; there is no folder to choose.` });
      return json(200, { storage: where.kind, sessionsDir: where.label, usage: where.usage ?? null, quota: where.quota ?? null, sessions: await db.count('sessions'),
        isDefault: true, canPick: false, recording: (await getState()).recording });
    }
    if (p === '/api/recording' && method === 'POST') {
      const b = await request.json().catch(() => ({}));
      if (!['start', 'stop', 'restart'].includes(b.action)) return json(400, { error: 'action must be start|stop|restart' });
      const apps = b.apps == null ? null : Array.isArray(b.apps) ? [...new Set(b.apps.filter((x) => typeof x === 'string' && x.length >= 2 && x.length <= 120))].slice(0, 30) : [];
      if (apps && !apps.length) return json(400, { error: 'choose at least one site or tab' });
      if (b.action === 'restart' && !apps) return json(400, { error: 'restart needs apps' });
      try { await setRecording(b.action, { mode: b.mode, apps, typing: b.typing === true && (await svc.features()).caps.typing === true, screenshots: b.screenshots === true, name: b.name }); }
      catch (e) { return json(e.status ?? 500, { error: e.message }); }
      return json(200, { ok: true });
    }
    if (p === '/api/sessions') {
      const st = await getState();
      const list = withProcessing((await db.all('sessions')).map(meta).sort((a, b) => (a.id < b.id ? 1 : -1)), await processing());
      return json(200, { current: st.current, folder: (await recorder.storage()).label, sessions: list });
    }
    if (p === '/api/sessions/import' && method === 'POST') {
      let raw; try { raw = await request.json(); } catch { return json(400, { error: 'not a JSON file' }); }
      let s; try { s = sanitize(raw); } catch (e) { return json(400, { error: e.message }); }
      const id = await freeId(new Date(s.started_at));
      const saved = { ...s, id, imported: true, imported_at: new Date().toISOString(), ended_at: s.ended_at ?? s.actions.at(-1)?.time ?? s.started_at };
      await db.put('sessions', saved);
      emit('changed', id);
      return json(200, meta(saved));
    }
    const sf = p.match(/^\/api\/sessions\/([\w-]+)\/frame\/(\d+)\.jpg$/);
    if (sf && validId(sf[1])) {
      // only a screenshot this session itself shows (never another session's, even the same person's)
      const s = await db.get('sessions', sf[1]);
      if (!s || !(s.captures ?? []).some((c) => String(c?.frame) === sf[2])) return frameResponse(null);
      return frameResponse(await db.get('frames', Number(sf[2]), { session: sf[1] }));      // that session's (its owner's) picture
    }
    // Share a session with security groups (multi-user web container only): { shared_groups: [...] }, [] = private
    const sh = p.match(/^\/api\/sessions\/([\w-]+)\/sharing$/);
    if (sh && method === 'POST') {
      if (!validId(sh[1])) return json(404, { error: 'no such session' });
      if (!db.updateSharing) return json(501, { error: 'sharing requires the enterprise web deployment' });
      const b = await request.json().catch(() => null);
      if (!b || !Array.isArray(b.shared_groups)) return json(400, { error: 'shared_groups must be a list of security groups' });
      const before = await accessOf(sh[1]);
      const r = await db.updateSharing(sh[1], b.shared_groups);
      if (r) emit('changed', sh[1], { before });
      return r ? json(200, { ok: true, ...r }) : json(404, { error: 'no such session' });
    }
    const ss = p.match(/^\/api\/sessions\/([\w-]+)\/screenshots$/);
    if (ss) return json(409, { error: 'Screenshots are kept only when “Keep screenshots” is ticked before recording starts.' });
    const sg = p.match(/^\/api\/sessions\/([\w-]+)(\.json|\.txt)?$/);
    if (sg && validId(sg[1])) {
      const id = sg[1], st = await getState();
      if (method === 'DELETE') {
        if (id === st.current) return json(409, { error: 'this session is still recording' });
        // after Stop the recorder may still be reading its last pictures into it: deleting now would leave them behind
        if (finishingNow.has(id)) return json(409, { error: 'this session is still being finished' });
        if (db.access && (await accessOf(id)) && !(await canWrite(id))) return readOnly();
        const counts = await removeSession(id);
        return counts ? json(200, { ok: true, deleted: counts }) : json(404, { error: 'no such session' });
      }
      if (method === 'POST') {
        const b = await request.json().catch(() => ({}));
        if (db.access && (await accessOf(id)) && !(await canWrite(id))) return readOnly();
        // read-modify-write under the session lock: an autosave or engagement save in flight would otherwise put the old name back
        const name = await lockedSession(id, async () => {
          const s = await db.get('sessions', id);
          if (!s) return null;
          s.name = cleanName(b.name); await db.put('sessions', s, { update: true });
          return s.name;
        });
        if (name == null) return json(404, { error: 'no such session' });
        emit('changed', id);
        return json(200, { ok: true, name });
      }
      if (id === st.current && sp.get('fresh') === '1') await snapshot().catch(() => {});
      const s = await db.get('sessions', id);
      if (!s) return json(404, { error: 'no such session' });
      if (sg[2]) {
        // the same file in every flavour (session-format.mjs shareable): no screenshots, the analyst's decisions kept,
        // and never who owns it or who it is shared with
        const f = unannotated(s);
        return new Response(sg[2] === '.txt' ? toText(f) : JSON.stringify(shareable(f, { avatars: sp.get('avatars') !== '0' }), null, 2), { headers: {
          'Content-Type': sg[2] === '.txt' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', ...HDR, ...attach(fileBase(f) + sg[2]) } });
      }
      const acc = db.access ? await accessOf(id) : null;
      return json(200, acc ? { ...s, ...acc } : s);
    }
    // the folder picker belongs to choose_folder (features.mjs: false here; the viewer's folder pane is its seam)
    if (p === '/api/pick-folder') return json(501, { error: 'not available in this version' });
    return json(404, { error: 'not found' });
  }

  return { api, snapshot, prune, setRecording, status, live: () => svc.live(), noteFrame, relabelFrames, ai: () => svc.ai(), finished: () => finishing, frames,
    // engagements / summaries still being written (after Stop, or asked for): resolves when none is left
    builds: () => svc.settled(), activeBuilds: () => svc.activeBuilds().length,
    // the live events cache's size (rows, bytes), for tests and diagnostics
    liveCache: () => ({ rows: live?.list?.length ?? 0, bytes: live?.list ? live.bytes : 0 }),
    // the web container's per-user runtimes: Settings › AI model changed by another user; nothing left to finish
    reloadAi: () => svc.reloadAi(), forgetSession, idle: () => finishingNow.size === 0 && !svc.activeBuilds().length && !svc.asking(),
    // is this session still being finished after Stop (the host's store refuses to delete it meanwhile, 409)
    isFinishing: (id) => finishingNow.has(id) };
}
