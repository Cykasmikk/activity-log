// Everything AI, the same in every flavour: settings, Ask AI, Engagement, AI summary.
// A flavour plugs in where its data lives; this answers the routes and runs the passes:
//   GET/POST /api/ai                        model settings (the key is never sent back); POST {test:true} tries
//                                           them unsaved, POST {listModels:true, baseUrl, apiKey?} lists the models
//   GET/POST /api/platforms                 sites/apps classified as social or not (analyst can override)
//   GET      /api/engagement?session=<id>   people, engagements, summary of a session (default: the one recording)
//   POST     /api/sessions/<id>/engagement  analyst edits: merge, split, dismiss, avatar
//   POST     /api/sessions/<id>/build       build engagements + summary now ({what: 'all'|'summary'})
//   POST     /api/ask                       Ask AI (streams NDJSON)
//
// host = {
//   flavour, featureOpts?: () => ({ screenReader }),
//   kv: { get(name), set(name, value) }                 per-install storage (settings, platform list)
//   aiDefaults?: {…}                                    e.g. from environment variables
//   aiClientOptions?: { traceHeaders, validateUrl }     extra client options (web container: tracing + egress policy)
//   aiManaged?: boolean                                 the deployment fixes where AI runs (egress policy): never "on this computer"
//   isRecording?: (id) => boolean                       multi-user hosts: is this session being recorded, by whoever owns it
//   mayChangeAi?: () => boolean                         multi-user hosts: may the person asking change, test or probe the AI
//                                                       settings (anything but true = 403); left out: the one user may
//   sessions: { get(id), update(id, fn), currentId() }   update: the host's locked read-modify-write
//             optional, multi-user hosts only (the web container with sign-in):
//             canWrite(id) → may this user change it (else POST engagement/build answer 403: shared read-only)
//             access(id) → { owner, owner_name, visibility, shared_groups, access } added to GET /api/engagement
//             isOwn(id) → is it this user's own session; a rebuild of someone else's (an admin's) then uses only what
//                         the session saved, never this user's own screen text or recent pictures
//   receivedOf?(s) → received messages (session-format.mjs) fresh for the recording session, else s.received
//   actionsOf(s) → actions                              fresh actions (for the recording session) or s.actions
//   screens?(start, end), frames?({platform, thread, names, time}), crop?(buf, box)
//   askSource(ai) → ask-agent source
//   requestId?() → the current request's id (sent with an Ask AI error so support can find the log line)
//   shared?    → createSessionShared(): the per-session chains and build map, shared by every person's service on one
//                server (an admin acting on someone else's session waits for, and never doubles, the owner's own work)
// }
import { createAiClient, publicAi, mergeAiSettings, aiConfigured, AI_DEFAULTS, aiErrorCode, aiErrorText } from './ai-client.mjs';
import { createAskAgent, sessionSource } from './ask-agent.mjs';
import { createEngager, stateOf, mergePeople, splitPerson, dismissSuggestion, chooseAvatar, engagementLine, engagementView, PARTICIPANT_TYPES } from './engage.mjs';
import { featuresFor } from './features.mjs';

// every /api answer's headers, and a JSON answer (shared with event-api.mjs; web/server.mjs re-uses event-api's json)
export const HDR = Object.freeze({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
export const json = (code, body, headers = {}) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json', ...HDR, ...headers } });
export const LIVE_EVERY_MS = 2 * 60_000;

// One chain per key: fn runs once everything queued before it under the same key is done (whether it failed or not).
// The key's entry goes once nothing more is queued behind it (no map growing with every session).
export function keyedChain(map) {
  return (id, fn) => {
    const p = (map.get(id) ?? Promise.resolve()).then(fn, fn);
    const tail = p.catch(() => {}).finally(() => { if (map.get(id) === tail) map.delete(id); });
    map.set(id, tail);
    return p;
  };
}
// What every person's runtime on one server shares, keyed by session id (web/server.mjs makes one and hands it to each
// createEventApi; single-user it is just the one runtime's). Without it, an admin's rename / engagement edit / "Look
// again" on someone else's session ran in the admin's runtime alongside the owner's post-Stop build: lost updates,
// two builds.
//   writes   short read-modify-write saves of a session (event-api: snapshot, refresh, rename, engagement saves, delete)
//   passes   AI passes and engagement edits over a session, one at a time
//   building session id -> { what, started, waiting?, error?, by } (by: the service that started it, for its own
//            "Finishing…" list); reruns: session id -> the build to run once the one in flight is done
export function createSessionShared() {
  return { writes: new Map(), passes: new Map(), building: new Map(), reruns: new Map() };
}

export function createAiService(host) {
  const log = host.log ?? console;
  const MAX_ASKS = 2;                                // Ask AI answers running at once for one user (a third gets 429)
  let asking = 0;
  let cfg = null, client = null, seen = { at: 0, v: null };
  // what Settings sees; a managed deployment's model is never on the user's own computer
  const pub = (c) => ({ ...publicAi(c), ...(host.aiManaged ? { managed: true, local: false } : {}) });
  async function config() {
    if (!cfg) cfg = { ...AI_DEFAULTS, ...(host.aiDefaults ?? {}), ...((await host.kv.get('ai')) ?? {}) };
    return cfg;
  }
  async function ai() {
    const c = await config();
    if (!aiConfigured(c)) return null;
    client ??= createAiClient({ ...c, ...(host.aiClientOptions ?? {}) });
    return client;
  }
  // A key kept for one address is never sent to another: when Settings leaves the key box empty (no apiKey, or
  // null) and the address changes, the new address gets no key (listing models, Test and Save alike).
  const keyGiven = (b) => 'apiKey' in b && b.apiKey !== null;
  function keyFor(cur, next, b) {
    if (!keyGiven(b) && next.baseUrl !== cur.baseUrl) next.apiKey = '';
    return next;
  }
  // What Save keeps. The deployment's own key (AI_API_KEY, from the secret store) is left out while it's the one in
  // use (the deployment's address, no key typed), so a rotated secret still takes effect after a restart instead
  // of the old key being frozen in the store. A key typed in Settings, or one cleared there, is kept as before.
  function stored(next, b) {
    const d = host.aiDefaults;
    if (!keyGiven(b) && d?.baseUrl && next.baseUrl === d.baseUrl && next.apiKey === (d.apiKey ?? '')) { const { apiKey, ...rest } = next; return rest; }
    return next;
  }
  // withModels: also the endpoint's model list (Settings asks for it; /api/status, polled every few seconds, doesn't)
  async function aiStatus({ withModels = false } = {}) {
    const c = await config(), a = await ai();
    if (!a) return null;
    if (Date.now() - seen.at > 10_000) seen = { at: Date.now(), v: await a.check() };
    const { models = [], ...v } = seen.v ?? {};
    return { ...v, ...(withModels ? { models } : {}), model: a.model, visionModel: a.visionModel, where: a.where, local: !host.aiManaged && c.local !== false };
  }
  // The capability list depends on whether a model is connected.
  async function features() {
    const c = await config();
    return featuresFor(host.flavour, { ai: aiConfigured(c), visionAi: aiConfigured(c), ...(host.featureOpts?.() ?? {}) });
  }

  // ---------------------------------------------------------------- platforms (per install)
  let plat = null;
  const platforms = {
    get: (k) => plat?.[k],
    set: async (k, v) => { plat[k] = v; await host.kv.set('platforms', plat); },
    all: () => Object.values(plat ?? {}),
  };
  const loadPlatforms = async () => { plat ??= (await host.kv.get('platforms')) ?? {}; };

  // s: the session being built. Its screen text and pictures come only from inside its own window, and an imported
  // session (nothing was recorded into it here) or someone else's uses only what the session itself saved.
  const engager = async (own = true, s = null) => {
    await loadPlatforms();
    const mine = own && !s?.imported;
    const within = s?.started_at ? { start: s.started_at, end: s.ended_at ?? new Date().toISOString() } : null;
    const frames = host.frames && (mine && !within ? host.frames : (o) => host.frames({ ...o, ...(mine ? {} : { savedOnly: true }), ...(within ? { within } : {}) }));
    return createEngager({ ai: await ai(), platforms, screens: mine ? host.screens : undefined, frames, crop: host.crop, log });
  };
  const isOwn = async (id) => (host.sessions.isOwn ? (await host.sessions.isOwn(id)) === true : true);
  const canWrite = async (id) => (host.sessions.canWrite ? (await host.sessions.canWrite(id)) === true : true);
  const readOnly = () => json(403, { error: 'This session is shared with you read-only: only its owner can change or rebuild it.' });

  // ---------------------------------------------------------------- passes over a session
  // One at a time per session: passes and the analyst's edits never overwrite each other.
  // one chain per session, shared with every other person's service on this server (host.shared)
  const shared = host.shared ?? createSessionShared();
  const chains = shared.passes;
  const queue = keyedChain(chains);
  const building = shared.building;    // session id -> { what, started, waiting?, error?, by }
  const me = {};                       // this service, as `by` in the build entries it starts
  // a failed build's error is shown until a new build (or a day goes by); at most this many sessions remember one
  const MAX_ERRORS = 200, ERROR_TTL_MS = 864e5;
  function failed(id, entry) {
    building.set(id, { ...entry, by: me, at: Date.now() });
    const errs = [...building].filter(([, b]) => b.error);
    for (const [k, b] of errs) if (Date.now() - (b.at ?? 0) > ERROR_TTL_MS) building.delete(k);
    for (const [k] of errs.slice(0, Math.max(0, errs.length - MAX_ERRORS))) building.delete(k);
  }
  const buildingOf = (id) => {
    const b = building.get(id);
    if (b?.error && Date.now() - (b.at ?? 0) > ERROR_TTL_MS) { building.delete(id); return null; }
    if (!b) return null;
    const { at, by, ...shown } = b;
    return shown;
  };
  const reruns = shared.reruns;        // session id -> { what, rescan, run } (run: the asking service's build)

  async function withState(id, fn) {
    const s = await host.sessions.get(id);
    if (!s) throw Object.assign(new Error('no such session'), { status: 404 });
    const st = stateOf(s);
    const r = await fn(st, s);
    await host.sessions.update(id, (fresh) => {             // the host may have saved new actions meanwhile
      Object.assign(fresh, { people: st.people, engagements: st.engagements, platforms: st.platforms, summary: st.summary, engage: st.engage,
        engagement_version: (fresh.engagement_version ?? 0) + 1 });
      linkActions(fresh);
    });
    return r;
  }

  // Live: every couple of minutes while recording, new actions on social sites only.
  // the session's time span, so the engager can read its screen text when actions are thin
  const spanOf = (s) => ({ start: s.started_at, end: s.ended_at ?? new Date().toISOString() });
  // what came in for the user: fresh for the session recording (host.receivedOf), else what the session saved
  const receivedOf = async (s) => (host.receivedOf ? await host.receivedOf(s) : s.received) ?? [];
  async function live() {
    const id = await host.sessions.currentId();
    if (!id || !(await ai())) return;
    const b = building.get(id);
    if (b && !b.error) return;                             // running or on its way (a failed one is only remembered)
    await queue(id, () => withState(id, async (st, s) => {
      const e = await engager();
      await e.pass(st, await host.actionsOf(s), { source: 'ai_live', range: spanOf(s), received: await receivedOf(s) });
    })).catch((e) => log.warn(`engagements (live): ${e.message}`, { code: e?.code, detail: e?.detail }));
  }
  // After recording stops (or on demand): the rest of the session, matches, then the summary.
  // rescan: read the whole session again (analyst asked to "Look again"); found items are de-duplicated.
  // A build that's actually running (not just `waiting` for Stop to finish draining) isn't started twice: build()
  // returns false, unless `again` (the post-Stop build), which runs once more after it so it sees the drained activity.
  const running = (id) => { const b = building.get(id); return !!b && !b.error && !b.waiting; };
  function build(id, what = 'all', { rescan = false, again = false } = {}) {
    if (running(id)) {
      if (again) { const r = reruns.get(id); reruns.set(id, { what: r?.what === 'all' || what === 'all' ? 'all' : what, rescan: !!(r?.rescan || rescan), run: build }); }
      return false;
    }
    building.set(id, { what, started: new Date().toISOString(), by: me });   // takes over a `waiting` entry
    queue(id, async () => {
      try {
        await withState(id, async (st, s) => {
          const e = await engager(await isOwn(id), s);
          const acts = await host.actionsOf(s);
          if (rescan) st.engage.cursor = null;
          if (what !== 'summary') await e.pass(st, acts, { source: 'ai_final', final: true, rescan, range: spanOf(s), sessionId: s.id, received: await receivedOf(s) });
          await e.summarise(st, acts, { range: spanOf(s), received: s.received ?? [], seen: s.seen ?? [] });
        });
        building.delete(id);
      } catch (err) {
        // the viewer shows a fixed text chosen by the error's code; the detail (model error body, database error) is logged
        log.warn(`engagements (build): ${err.message}`, { session: id, code: err?.code, detail: err?.detail });
        failed(id, { what, error: aiErrorText(aiErrorCode(err)) });
      }
      const r = reruns.get(id);
      if (r) { reruns.delete(id); (r.run ?? build)(id, r.what, { rescan: r.rescan }); }
    });
    return true;
  }
  // Stop pressed: the session is still being drained and refreshed (event-api finishLater) before stopped() builds,
  // so say a build is on its way (the viewer shows "Writing…" and keeps polling) unless one is running already.
  async function pending(id) {
    if (!id || running(id) || !(await ai())) return false;
    building.set(id, { what: 'all', started: new Date().toISOString(), waiting: true, by: me });
    return true;
  }
  async function stopped(id) {
    if (!id) return;
    if (await ai()) build(id, 'all', { again: true });
    else if (building.get(id)?.waiting) building.delete(id);        // the AI was switched off meanwhile
  }

  // ---------------------------------------------------------------- routes
  async function api(request) {
    const url = new URL(request.url), p = url.pathname, method = request.method;
    if (p === '/api/ai') {
      if (method === 'GET' || method === 'HEAD') return json(200, { ...pub(await config()), status: await aiStatus({ withModels: true }) });
      if (host.mayChangeAi && host.mayChangeAi() !== true) return json(403, { error: 'Only administrators can change deployment AI settings.' });
      const b = await request.json().catch(() => ({}));
      const okUrl = host.aiClientOptions?.validateUrl;
      const egress = () => json(400, { error: 'That address isn’t one of this deployment’s allowed AI endpoints.', code: 'ai_egress' });
      const cur = await config();
      if (b.listModels === true) {                    // which models does this address offer? (nothing saved; no model needed)
        let probe;
        try { probe = keyFor(cur, mergeAiSettings(cur, { baseUrl: b.baseUrl ?? '', ...('apiKey' in b ? { apiKey: b.apiKey } : {}), model: 'list' }), b); }
        catch (e) { return json(e.status ?? 400, { error: e.message }); }
        if (!probe.baseUrl) return json(400, { error: 'Enter the endpoint address first.' });
        if (okUrl && okUrl(probe.baseUrl) !== true) return egress();
        return json(200, await createAiClient({ baseUrl: probe.baseUrl, apiKey: probe.apiKey, ...(host.aiClientOptions ?? {}) }).listModels());
      }
      let next;
      try { next = keyFor(cur, mergeAiSettings(cur, b), b); } catch (e) { return json(e.status ?? 400, { error: e.message }); }
      if (okUrl && next.baseUrl && okUrl(next.baseUrl) !== true) return egress();
      if (b.test) {                                   // try it without saving
        if (!aiConfigured(next)) return json(400, { error: 'Enter the address and model first.' });
        return json(200, await createAiClient({ ...next, ...(host.aiClientOptions ?? {}) }).check());
      }
      cfg = next; client = null; seen = { at: 0, v: null };
      await host.kv.set('ai', stored(next, b));
      return json(200, { ...pub(cfg), status: await aiStatus({ withModels: true }) });
    }
    if (p === '/api/platforms') {
      await loadPlatforms();
      if (method === 'POST') {
        const b = await request.json().catch(() => ({}));
        const cur = platforms.get(String(b.key ?? ''));
        if (!cur) return json(404, { error: 'no such site or app' });
        await platforms.set(cur.key, { ...cur, social: b.social === true, kind: b.social === true ? (cur.kind === 'other' ? 'social' : cur.kind) : 'other', source: 'analyst' });
      }
      return json(200, { platforms: platforms.all().sort((a, b) => a.name.localeCompare(b.name)) });
    }
    if (p === '/api/engagement') {
      // ?type=person | ai_agent: only those participants and their engagements (default: everyone, each with its type)
      const type = url.searchParams.get('type') || null;
      if (type !== null && !PARTICIPANT_TYPES.includes(type)) return json(400, { error: 'type must be person or ai_agent' });
      const id = url.searchParams.get('session') || await host.sessions.currentId();
      if (!id) return json(200, { session: null, ...stateOf({}), threads: [], counts: { in: 0, out: 0 }, building: null, ai: !!(await ai()) });
      const s = await host.sessions.get(id);
      if (!s) return json(404, { error: 'no such session' });
      const st = stateOf(s);
      const acc = host.sessions.access ? await host.sessions.access(id) : null;
      return json(200, { session: id, recording: id === await host.sessions.currentId(), ended: !!s.ended_at, ...st, ...engagementView(st, { type }),
        line: engagementLine(st), building: buildingOf(id), ai: !!(await ai()), version: s.engagement_version ?? 0,
        ...(acc ? { access: acc.access, owner_name: acc.owner_name, visibility: acc.visibility, shared_groups: acc.shared_groups } : {}) });
    }
    const m = p.match(/^\/api\/sessions\/([\w-]+)\/(engagement|build)$/);
    if (m && method === 'POST') {
      const id = m[1], b = await request.json().catch(() => ({}));
      if (!(await host.sessions.get(id))) return json(404, { error: 'no such session' });
      if (!(await canWrite(id))) return readOnly();
      if (m[2] === 'build') {
        if (!(await ai())) return json(409, { error: 'Connect an AI model in Settings first.' });
        // also someone else's: an admin's build would close the session's books while its owner is still recording it
        if (id === await host.sessions.currentId() || (await host.isRecording?.(id)) === true) return json(409, { error: 'The summary is written when recording stops.' });
        return json(202, { started: build(id, b.what === 'summary' ? 'summary' : 'all', { rescan: b.what !== 'summary' }) });
      }
      try {
        await queue(id, () => withState(id, async (st) => {
          if (b.op === 'merge') mergePeople(st, b.keep, b.other);
          else if (b.op === 'split') splitPerson(st, b.person, Number(b.identity));
          else if (b.op === 'dismiss') dismissSuggestion(st, b.person, b.other);
          else if (b.op === 'avatar') chooseAvatar(st, b.person, Number(b.identity), b.candidate == null ? null : Number(b.candidate));
          else throw Object.assign(new Error('op must be merge|split|dismiss|avatar'), { status: 400 });
        }));
      } catch (e) { return json(e.status ?? 500, { error: e.message }); }
      return json(200, { ok: true });
    }
    if (p === '/api/ask' && method === 'POST') {
      const a = await ai();
      if (!a) return json(409, { error: 'Connect an AI model in Settings first.' });
      const b = await request.json().catch(() => ({}));
      const q = String(b.question ?? '').trim().slice(0, 500);
      if (!q) return json(400, { error: 'empty question' });
      // a session open in the viewer: the answer may use that session and nothing else
      let source = null, scope = '';
      if (b.session != null) {
        const sid = String(b.session);
        const s = /^[\w-]{1,80}$/.test(sid) ? await host.sessions.get(sid) : null;
        if (!s) return json(404, { error: 'no such session' });
        source = sessionSource(s, { actions: await host.actionsOf(s) });
        scope = `The user is asking about one saved session, “${String(s.name || s.id).slice(0, 120)}” (${s.started_at} to ${s.ended_at ?? 'now'}). `
          + 'Every tool answers from that session only (minutes_ago is ignored); never describe activity outside it.';
      }
      // at most MAX_ASKS at once for this user (this service is one user's); a slot is freed when the answer ends or the
      // person goes away, whichever comes first
      if (asking >= MAX_ASKS) return json(429, { error: 'too many requests' });
      const rid = host.requestId?.() ?? null;
      const agent = createAskAgent({ ai: a, source: source ?? host.askSource(a), scope, log, requestId: () => rid });
      const enc = new TextEncoder(), stop = new AbortController();
      asking++;
      let held = true;
      const release = () => { if (held) { held = false; asking--; } };
      const body = new ReadableStream({
        start(c) {
          agent.ask(q, (o) => { if (!stop.signal.aborted) c.enqueue(enc.encode(JSON.stringify(o) + '\n')); }, { signal: stop.signal })
            .catch((e) => log.error('ask failed', { err: e, requestId: rid ?? undefined }))
            .finally(() => { release(); seen.at = 0; if (!stop.signal.aborted) { try { c.close(); } catch { /* already closed */ } } });
        },
        // the person closed Ask AI, the tab or the connection: abort the model call in flight, make no further one
        cancel() { stop.abort(); release(); },
      });
      return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', ...HDR } });
    }
    return null;                                     // not ours
  }

  // Engagements of the current recording since `start`, for Ask AI.
  async function engagementsSince(start) {
    const id = await host.sessions.currentId();
    const s = id && await host.sessions.get(id);
    const st = stateOf(s ?? {});
    return { people: st.people, engagements: st.engagements.filter((e) => e.time >= start) };
  }

  // Settings › AI model was changed elsewhere (another signed-in user's service on the same install): read it again.
  const reloadAi = () => { cfg = null; client = null; seen = { at: 0, v: null }; };
  // a deleted session: forget its build state
  const forget = (id) => { building.delete(id); reruns.delete(id); };
  // Builds in flight (not failed ones), including a `waiting` one (Stop pressed, the host still draining):
  // what the viewer's "Finishing…" pill and banner show after Stop.
  // Only this service's own: the map is shared, and someone else's build is theirs to show (and to wait for).
  const activeBuilds = () => [...building].filter(([, b]) => !b.error && b.by === me).map(([id, b]) => ({ id, what: b.what, waiting: !!b.waiting, started: b.started }));
  // After Stop, what is still being worked on, for GET /api/status (`processing`, null when idle) and the Sessions
  // rows. stages: the host's own post-Stop steps [{ id, stage: 'reading'|'saving', remaining }]; a session in one of
  // those isn't listed again as 'building'. Every flavour answers with this same shape.
  async function processing(stages = []) {
    const own = new Set(stages.map((x) => x.id));
    const list = [...stages.map((x) => ({ id: x.id, stage: x.stage, remaining: x.stage === 'reading' ? Math.max(0, Number(x.remaining) || 0) : 0 })),
      ...activeBuilds().filter((b) => !own.has(b.id)).map((b) => ({ id: b.id, stage: 'building', remaining: 0 }))];
    if (!list.length) return null;
    return Promise.all(list.map(async (x) => ({ id: x.id, name: (await Promise.resolve().then(() => host.sessions.get(x.id)).catch(() => null))?.name || null, stage: x.stage, remaining: x.remaining })));
  }
  // resolves once no pass over any session (build, live pass, edit) is queued or running (shutdown waits for it)
  async function settled() { while (chains.size) await Promise.allSettled([...chains.values()]); }
  return { api, live, pending, stopped, build, forget, reloadAi, activeBuilds, settled, asking: () => asking, processing, features, aiStatus, ai, engagementsSince, platforms: async () => { await loadPlatforms(); return platforms; } };
}

// engagement.actions = indexes of the session actions at the same moment (for linking back).
export function linkActions(s) {
  const acts = s.actions ?? [];
  if (!acts.length || !s.engagements?.length) return;
  const times = acts.map((a) => Date.parse(a.time));
  for (const e of s.engagements) {
    const t = Date.parse(e.time), out = [];
    for (let i = 0; i < times.length; i++) if (Math.abs(times[i] - t) <= 2000) out.push(i);
    if (out.length) e.actions = out.slice(0, 5); else delete e.actions;
  }
}

// Sessions rows (GET /api/sessions): `processing: { stage, remaining }` only on a session still being finished
// after Stop; every other row keeps its usual shape.
export function withProcessing(rows, processing) {
  if (!processing?.length) return rows;
  const by = new Map(processing.map((x) => [x.id, x]));
  return rows.map((r) => (by.has(r.id) ? { ...r, processing: { stage: by.get(r.id).stage, remaining: by.get(r.id).remaining } } : r));
}
