// SQLite store for the web container. It implements the store interface event-api.mjs expects (the
// browser extension's IndexedDB store at tag archive/multi-flavour implemented the same one).
// Stores: events (by time), frames (screenshots), sessions; plus recording state.
//
// Multi-tenant: every row has an owner. openDb(file) returns the single-user store (owner "local"), which
// behaves exactly as before; store.forActor({ sub, name, holdingGroups, admin }) returns the same interface
// scoped to one signed-in user, with access control enforced here (not in the routes):
//   events, frames, recording state   only the actor's own
//   sessions                          read: owner, admins (OIDC_ADMIN_GROUPS), or members of a security group
//                                     the owner shared it with; write/delete/share: owner or admin only (403)
//   frames by id                      the actor's own, or one a readable session of the frame's owner shows
// Sessions are private to their owner until shared (updateSharing). Not readable = undefined (no existence leak).
// deleteSession(id) is the hard delete: the session, its owner's activity and screenshots in its window (never anyone
// else's), its Object Storage copy; audienceOf(id) (root store) says who may read a session, for the live push.
//
// Hybrid storage: with { s3 } (web/s3-store.mjs) ended, finalized or shared sessions are copied, with their kept
// frames, to S3-compatible object storage (Ceph RGW or Oracle Object Storage) in the background (flushS3() waits for
// that), encrypted into the session's virtual bucket; deleting deletes there too; hydrateFromS3() restores sessions
// into a fresh database on start-up (frames are fetched when first opened); migrateLegacyS3() moves the v0.1.0
// plaintext layout into the encrypted one once.
//
// Virtual buckets: every session row has a `vb` (personal | g-<16 hex> | training, web/vb-crypto.mjs), chosen when the
// session is created from its owner's holding groups (VB_GROUP_PRIORITY, else the lexicographically first; none =
// personal) and never changed afterwards (not by group changes, edits, sharing or admins). Access control stays here
// (forActor) and is independent of the vb: a member of a group the session is shared with reads it from whichever vb
// it lives in (the server decrypts; keys never leave it). The vb is server-side only: never in API answers.
import { DatabaseSync } from 'node:sqlite';
import { vbForGroups, isVbId, PERSONAL_VB } from './vb-crypto.mjs';

export const LOCAL_OWNER = 'local';
const MIGRATION_KV = 'sys:s3-legacy-migration';         // not a kv:/state: key: no API reaches it
const MIGRATION_MARKER = 'legacy-migration';
const LOCAL_ACTOR = Object.freeze({ sub: LOCAL_OWNER, name: '', holdingGroups: Object.freeze([]), admin: false });
const ANNOTATIONS = ['owner', 'owner_name', 'visibility', 'shared_groups', 'access'];
const MAX_SHARED_GROUPS = 32;
const SILENT = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

const httpError = (status, message) => Object.assign(new Error(message), { status });
const groupOk = (g) => typeof g === 'string' && g.length > 0 && g.length <= 256 && !/[\x00-\x1f\x7f,]/.test(g);
const parseGroups = (v) => {
  if (Array.isArray(v)) return v.filter(groupOk);
  try { const a = JSON.parse(v ?? '[]'); return Array.isArray(a) ? a.filter(groupOk) : []; } catch { return []; }
};
// frame ids a session shows (integers, as the web container stores them)
const frameIdsOf = (s) => [...new Set((s?.captures ?? []).map((c) => c?.frame)
  .map((f) => (typeof f === 'string' && /^\d{1,17}$/.test(f) ? Number(f) : f)).filter((f) => Number.isSafeInteger(f) && f >= 0))];

export function normalizeActor(actor) {
  if (!actor || actor === LOCAL_ACTOR) return LOCAL_ACTOR;
  if (typeof actor.sub !== 'string' || !actor.sub || actor.sub.length > 512 || /[\x00-\x1f\x7f]/.test(actor.sub)) throw new TypeError('actor.sub must be a non-empty string');
  return Object.freeze({
    sub: actor.sub,
    name: typeof actor.name === 'string' ? actor.name.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 200) : '',
    holdingGroups: Object.freeze([...new Set(Array.isArray(actor.holdingGroups) ? actor.holdingGroups.filter(groupOk) : [])].sort()),
    admin: actor.admin === true,
  });
}

// row = { owner, visibility, shared_groups (array or JSON text) }
export function canReadSession(actor, row) {
  if (!row) return false;
  const a = normalizeActor(actor);
  if (row.owner === a.sub || a.admin) return true;
  if (row.visibility !== 'group' || !a.holdingGroups.length) return false;
  const mine = new Set(a.holdingGroups);
  return parseGroups(row.shared_groups).some((g) => mine.has(g));
}
export function canWriteSession(actor, row) {
  if (!row) return false;
  const a = normalizeActor(actor);
  return row.owner === a.sub || a.admin;
}

export function openDb(file, { s3 = null, log = SILENT, vbGroupPriority = [] } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, time TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS events_time ON events(time);
    CREATE TABLE IF NOT EXISTS frames (id INTEGER PRIMARY KEY, time TEXT NOT NULL, size INTEGER, type TEXT, blob BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw e; }
  };

  // ---------------------------------------------------------------- migration (idempotent; old rows become "local")
  tx(() => {
    const cols = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));   // fixed table names
    const add = (t, col, def) => { if (!cols(t).has(col)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${col} ${def}`); };
    add('events', 'owner', "TEXT NOT NULL DEFAULT 'local'");
    add('frames', 'owner', "TEXT NOT NULL DEFAULT 'local'");
    add('sessions', 'owner', "TEXT NOT NULL DEFAULT 'local'");
    add('sessions', 'owner_name', "TEXT NOT NULL DEFAULT ''");
    add('sessions', 'visibility', "TEXT NOT NULL DEFAULT 'private'");
    add('sessions', 'shared_groups', "TEXT NOT NULL DEFAULT '[]'");
    add('sessions', 'vb', "TEXT NOT NULL DEFAULT 'personal'");        // sessions from before virtual buckets: personal
    const fresh = !db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'session_frames'").get();
    db.exec(`
      CREATE INDEX IF NOT EXISTS events_owner_time ON events(owner, time);
      CREATE INDEX IF NOT EXISTS frames_owner ON frames(owner);
      CREATE INDEX IF NOT EXISTS sessions_owner ON sessions(owner);
      CREATE TABLE IF NOT EXISTS session_frames (frame INTEGER NOT NULL, session TEXT NOT NULL, PRIMARY KEY (frame, session));
      CREATE INDEX IF NOT EXISTS session_frames_session ON session_frames(session);
    `);
    if (fresh) {                                      // which session shows which frame, for existing sessions
      const ins = db.prepare('INSERT OR IGNORE INTO session_frames (frame, session) VALUES (?, ?)');
      for (const r of db.prepare('SELECT id, data FROM sessions').all()) {
        let s; try { s = JSON.parse(r.data); } catch { continue; }
        for (const f of frameIdsOf(s)) ins.run(f, r.id);
      }
    }
    // imported sessions expire by when they were imported (retention): one imported before imported_at was kept
    // counts from now (never earlier than its owner could expect)
    db.prepare(`UPDATE sessions SET data = json_set(data, '$.imported_at', ?) WHERE json_valid(data) AND json_extract(data, '$.imported')
      AND json_type(data, '$.imported_at') IS NOT 'text'`).run(new Date().toISOString());
  });

  const q = (sql) => db.prepare(sql);
  const S = {
    evPut: q('INSERT INTO events (id, time, data, owner) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET time = excluded.time, data = excluded.data WHERE events.owner = excluded.owner'),
    evGet: q('SELECT data FROM events WHERE id = ? AND owner = ?'),
    evDel: q('DELETE FROM events WHERE id = ? AND owner = ?'),
    evAll: q('SELECT data FROM events WHERE owner = ? ORDER BY time'),
    evCount: q('SELECT COUNT(*) AS n FROM events WHERE owner = ?'),
    evAsc: q('SELECT data FROM events WHERE owner = ? AND time >= ? AND time <= ? ORDER BY time ASC, id ASC'),
    evDesc: q('SELECT data FROM events WHERE owner = ? AND time >= ? AND time <= ? ORDER BY time DESC, id DESC'),
    evBefore: q('DELETE FROM events WHERE owner = ? AND time < ?'),
    evWindowDel: q('DELETE FROM events WHERE owner = ? AND time >= ? AND time <= ?'),
    frPut: q('INSERT INTO frames (id, time, size, type, blob, owner) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET time = excluded.time, size = excluded.size, type = excluded.type, blob = excluded.blob WHERE frames.owner = excluded.owner'),
    frInsertIgnore: q('INSERT OR IGNORE INTO frames (id, time, size, type, blob, owner) VALUES (?, ?, ?, ?, ?, ?)'),
    frGet: q('SELECT id, time, size, type, blob, owner FROM frames WHERE id = ?'),
    frDel: q('DELETE FROM frames WHERE id = ? AND owner = ?'),
    frDelAny: q('DELETE FROM frames WHERE id = ?'),
    // a deleted session's frame, unless another session still shows it
    frDelUnshown: q('DELETE FROM frames WHERE id = ? AND owner = ? AND id NOT IN (SELECT frame FROM session_frames)'),
    frAll: q('SELECT id, time, size FROM frames WHERE owner = ?'),
    frCount: q('SELECT COUNT(*) AS n FROM frames WHERE owner = ?'),
    // sessions of the frame's own owner that show this frame (a session can't lend someone else's frame)
    frSessions: q('SELECT s.id, s.owner, s.visibility, s.shared_groups FROM session_frames sf JOIN sessions s ON s.id = sf.session WHERE sf.frame = ? AND s.owner = ?'),
    frSessionsAny: q('SELECT s.id, s.owner, s.visibility, s.shared_groups, s.data, s.vb FROM session_frames sf JOIN sessions s ON s.id = sf.session WHERE sf.frame = ?'),
    // the vb is set when the row is created and never updated (no vb in the DO UPDATE)
    seUpsert: q(`INSERT INTO sessions (id, data, owner, owner_name, visibility, shared_groups, vb) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data, owner_name = excluded.owner_name WHERE sessions.owner = excluded.owner`),
    seRow: q('SELECT id, data, owner, owner_name, visibility, shared_groups, vb FROM sessions WHERE id = ?'),
    seExists: q('SELECT 1 AS x FROM sessions WHERE id = ?'),
    seDel: q('DELETE FROM sessions WHERE id = ?'),
    seReadable: q("SELECT id, data, owner, owner_name, visibility, shared_groups FROM sessions WHERE owner = ? OR visibility = 'group'"),
    seAllRows: q('SELECT id, data, owner, owner_name, visibility, shared_groups FROM sessions'),
    seSharing: q('UPDATE sessions SET visibility = ?, shared_groups = ? WHERE id = ?'),
    seVb: q('SELECT vb FROM sessions WHERE id = ?'),
    // sessions older than a cutoff (retention): an imported one by when it was imported (imported_at: an old recording
    // imported today is not deleted at the next sweep); any other by its window, ended_at, else saved_at, else
    // started_at. Never undated ones.
    seExpired: q(`SELECT id, owner, vb FROM sessions WHERE (CASE WHEN json_valid(data) THEN (CASE WHEN json_extract(data, '$.imported')
        THEN (CASE WHEN json_type(data, '$.imported_at') = 'text' THEN json_extract(data, '$.imported_at') END)
        ELSE COALESCE(json_extract(data, '$.ended_at'), json_extract(data, '$.saved_at'), json_extract(data, '$.started_at')) END) END) < ? ORDER BY id`),
    sfDel: q('DELETE FROM session_frames WHERE session = ?'),
    sfPut: q('INSERT OR IGNORE INTO session_frames (frame, session) VALUES (?, ?)'),
    kvGet: q('SELECT v FROM kv WHERE k = ?'),
    kvPut: q('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)'),
    kvStates: q("SELECT k, v FROM kv WHERE k LIKE 'state:%'"),
    // retention across every user (the root store only)
    evPruneAll: q('DELETE FROM events WHERE time < ?'),
    frPruneAll: q('DELETE FROM frames WHERE time < ? AND id NOT IN (SELECT frame FROM session_frames)'),
  };
  const parse = (row) => (row ? JSON.parse(row.data) : undefined);
  const frame = (r) => (r ? { id: r.id, time: r.time, size: r.size, blob: new Blob([r.blob], { type: r.type || 'image/jpeg' }) } : undefined);
  const strip = (s) => { const c = { ...s }; for (const k of ANNOTATIONS) delete c[k]; return c; };
  const setSessionFrames = (id, s) => { S.sfDel.run(id); for (const f of frameIdsOf(s)) S.sfPut.run(f, id); };
  const vbOfRow = (row) => (isVbId(row?.vb) ? row.vb : PERSONAL_VB);
  // an imported session without its import time gets one now (retention counts imports from when they were imported)
  const stampImport = (s) => { if (s.imported && typeof s.imported_at !== 'string') s.imported_at = new Date().toISOString(); return s; };
  const priority = Array.isArray(vbGroupPriority) ? vbGroupPriority.filter((g) => typeof g === 'string' && g) : [];

  // ---------------------------------------------------------------- object storage sync (background, per session in order)
  const queues = new Map(), pending = new Map();
  const enqueue = (id, job) => {
    const p = (queues.get(id) ?? Promise.resolve()).then(job)
      .catch((e) => log.warn('object storage sync failed (the session is safe in SQLite and is retried on its next save)', { session: id, err: e?.message }))
      .finally(() => { if (queues.get(id) === p) queues.delete(id); });
    queues.set(id, p);
    return p;
  };
  // Copy the session as it is when the job runs (later saves coalesce into one upload).
  function scheduleSync(id, { force = false, refreshFrames = false } = {}) {
    if (!s3) return;
    const want = pending.get(id);
    if (want) { want.force ||= force; want.refreshFrames ||= refreshFrames; return; }
    const flags = { force, refreshFrames };
    pending.set(id, flags);
    enqueue(id, async () => {
      pending.delete(id);
      const row = S.seRow.get(id);
      if (!row) return;
      const session = JSON.parse(row.data);
      if (!flags.force && !(session.ended_at || session.finalized || row.visibility === 'group')) return;
      const frames = new Map();
      for (const fid of frameIdsOf(session)) {
        const fr = S.frGet.get(fid);
        if (fr && fr.owner === row.owner) frames.set(fid, { blob: fr.blob, type: fr.type || 'image/jpeg' });
      }
      await s3.saveSession(row.owner, session, frames, { vb: vbOfRow(row), ownerName: row.owner_name, visibility: row.visibility, sharedGroups: parseGroups(row.shared_groups), refreshFrames: flags.refreshFrames });
    });
  }
  function scheduleDelete(row) {
    if (!s3) return;
    pending.delete(row.id);
    let frameIds = [];
    try { frameIds = frameIdsOf(JSON.parse(row.data)); } catch { /* still delete the folder */ }
    enqueue(row.id, () => s3.deleteSession(row.owner, row.id, frameIds, { vb: vbOfRow(row) }));
  }
  // A frame that isn't in SQLite (e.g. after hydrateFromS3), fetched from its session's owner folder and cached.
  async function frameFromS3(id, readable) {
    if (!s3 || !Number.isSafeInteger(id)) return undefined;
    for (const r of S.frSessionsAny.all(id)) {
      if (!readable(r)) continue;
      let s; try { s = JSON.parse(r.data); } catch { continue; }
      const obj = await s3.loadFrame(r.owner, r.id, id, { vb: vbOfRow(r) }).catch((e) => { log.warn('object storage frame read failed', { session: r.id, err: e?.message }); return null; });
      if (!obj) continue;
      const time = (s.captures ?? []).find((c) => Number(c?.frame) === id)?.time ?? s.started_at ?? new Date(0).toISOString();
      S.frInsertIgnore.run(id, String(time), obj.body.length, obj.contentType || 'image/jpeg', new Uint8Array(obj.body), r.owner);
      return frame(S.frGet.get(id));
    }
    return undefined;
  }

  // ---------------------------------------------------------------- one actor's view
  function scoped(actorIn, { plain }) {
    const actor = normalizeActor(actorIn);
    const me = actor.sub;
    const stateKey = me === LOCAL_OWNER ? 'state' : `state:${me}`;
    const canRead = (row) => canReadSession(actor, row);
    const canWrite = (row) => canWriteSession(actor, row);
    const annotate = (row) => ({
      owner: row.owner, owner_name: row.owner_name, visibility: row.visibility, shared_groups: parseGroups(row.shared_groups),
      access: row.owner === me ? 'owner' : actor.admin ? 'admin' : 'shared',
    });
    const readableRows = () => (actor.admin ? S.seAllRows : S.seReadable).all(...(actor.admin ? [] : [me])).filter(canRead);
    const conflict = (what) => httpError(409, `${what} id is already in use`);

    const view = {
      // put(name, value, { update }): update = only change a session that is still there (404 otherwise). Writers that
      // read a session, await, then save it (autosave, Stop, the post-Stop refresh, rename, engagements) pass it, so a
      // session deleted in between (by its owner, an admin or the retention sweeper) is never brought back.
      async put(name, v, { update = false } = {}) {
        if (name === 'events') {
          if (S.evPut.run(v.id, v.time, JSON.stringify(v), me).changes === 0) throw conflict('event');
        } else if (name === 'sessions') {
          const row = S.seRow.get(v.id);                   // check and write with no await between them
          if (!row && update) throw httpError(404, 'no such session');
          if (row && !canWrite(row)) throw httpError(403, 'only the owner of this session can change it');
          const owner = row ? row.owner : me;
          const ownerName = row ? (row.owner === me && actor.name ? actor.name : row.owner_name) : actor.name;
          const clean = row ? strip(v) : stampImport(strip(v));
          const vb = row ? vbOfRow(row) : vbForGroups(actor.holdingGroups, priority);   // chosen once, at creation
          tx(() => {
            S.seUpsert.run(v.id, JSON.stringify(clean), owner, ownerName, row?.visibility ?? 'private', row?.shared_groups ?? '[]', vb);
            setSessionFrames(v.id, clean);
          });
          scheduleSync(v.id);
        } else if (name === 'frames') {
          const bytes = new Uint8Array(await v.blob.arrayBuffer());
          if (S.frPut.run(v.id, v.time, v.size ?? v.blob.size, v.blob.type || 'image/jpeg', bytes, me).changes === 0) throw conflict('frame');
        } else throw new Error(`no store ${name}`);
      },
      async get(name, k) {
        if (name === 'events') return parse(S.evGet.get(k, me));
        if (name === 'sessions') { const row = S.seRow.get(k); return row && canRead(row) ? parse(row) : undefined; }
        if (name === 'frames') {
          const r = S.frGet.get(k);
          if (r) return r.owner === me || S.frSessions.all(r.id, r.owner).some(canRead) ? frame(r) : undefined;
          return frameFromS3(typeof k === 'string' && /^\d{1,17}$/.test(k) ? Number(k) : k, canRead);
        }
      },
      async del(name, k) {
        if (name === 'events') S.evDel.run(k, me);
        else if (name === 'frames') (actor.admin ? S.frDelAny.run(k) : S.frDel.run(k, me));
        else if (name === 'sessions') {
          const row = S.seRow.get(k);
          if (!row) return;
          if (!canWrite(row)) throw httpError(403, 'only the owner of this session can delete it');
          tx(() => { S.seDel.run(k); S.sfDel.run(k); });
          scheduleDelete(row);
        }
      },
      // Hard delete (owner or admin): the session, its owner's activity in its window (screen rows too: a session is
      // what was recorded between its Start and Stop), their screenshots no other session shows, and its Object
      // Storage copy. Never another person's rows, nothing outside the window, and for an imported session none of
      // the owner's own live activity (it wasn't recorded into it). undefined = not readable (404, no hint),
      // 403 = read-only, 409 = its owner is still recording it.
      // Answers { counts: { events, frames }, audience: { owner, visibility, shared_groups }, window, vb } — who could
      // read it, taken before it went (for the live push), the virtual bucket it lived in (for the audit), no content.
      async deleteSession(id) {
        const row = S.seRow.get(id);
        if (!row || !canRead(row)) return undefined;
        if (!canWrite(row)) throw httpError(403, 'only the owner of this session can delete it');
        const st = S.kvGet.get(row.owner === LOCAL_OWNER ? 'state' : `state:${row.owner}`);
        let cur = null; try { cur = st ? JSON.parse(st.v).current : null; } catch { /* no state */ }
        if (cur === id) throw httpError(409, 'this session is still recording');
        let s = {}; try { s = JSON.parse(row.data); } catch { /* a broken row still goes */ }
        const start = typeof s.started_at === 'string' ? s.started_at : null;
        const end = [s.ended_at, s.saved_at, s.started_at].find((x) => typeof x === 'string') ?? null;
        const counts = tx(() => {
          const frames = new Set(frameIdsOf(s));
          let events = 0;
          if (!s.imported && start && end) {
            for (const r of S.evAsc.all(row.owner, start, end)) {
              let e; try { e = JSON.parse(r.data); } catch { continue; }
              const f = typeof e.frame === 'string' && /^\d{1,17}$/.test(e.frame) ? Number(e.frame) : e.frame;
              if (Number.isSafeInteger(f) && f >= 0) frames.add(f);
            }
            events = S.evWindowDel.run(row.owner, start, end).changes;
          }
          S.seDel.run(id); S.sfDel.run(id);
          let gone = 0;
          for (const f of frames) gone += S.frDelUnshown.run(f, row.owner).changes;
          return { events, frames: gone };
        });
        scheduleDelete(row);
        return { counts, audience: { owner: row.owner, visibility: row.visibility, shared_groups: parseGroups(row.shared_groups) },
          window: s.imported ? null : { start, end, owner: row.owner }, vb: vbOfRow(row) };
      },
      async all(name) {
        if (name === 'events') return S.evAll.all(me).map(parse);
        if (name === 'sessions') return readableRows().map((row) => (plain ? parse(row) : { ...parse(row), ...annotate(row) }));
        if (name === 'frames') return S.frAll.all(me);                    // listing only: no picture data
      },
      async count(name) {
        if (name === 'events') return S.evCount.get(me).n;
        if (name === 'frames') return S.frCount.get(me).n;
        if (name === 'sessions') return readableRows().length;
      },
      // Events with start <= time <= end, newest first by default; stops after `limit` matches.
      async range(start, end, { limit = Infinity, filter = null, newestFirst = true } = {}) {
        const out = [];
        for (const row of (newestFirst ? S.evDesc : S.evAsc).iterate(me, start, end)) {
          const e = JSON.parse(row.data);
          if (filter && !filter(e)) continue;
          if (out.length >= limit) return { list: out, more: true };
          out.push(e);
        }
        return { list: out, more: false };
      },
      async deleteBefore(time) { return S.evBefore.run(me, time).changes; },
      // recording state (what the extension keeps in chrome.storage), one per user
      getState(defaults) { const r = S.kvGet.get(stateKey); return { ...defaults, ...(r ? JSON.parse(r.v) : {}) }; },
      setState(defaults, x) { S.kvPut.run(stateKey, JSON.stringify({ ...view.getState(defaults), ...x })); },
      // per-install settings (AI model, platform list)
      kv: { get: async (k) => { const r = S.kvGet.get(`kv:${k}`); return r ? JSON.parse(r.v) : undefined; }, set: async (k, v) => { S.kvPut.run(`kv:${k}`, JSON.stringify(v)); } },
      // readiness probe: can we still run a query? (false once closed or if the file is unusable)
      ping() { try { return db.prepare('SELECT 1 AS ok').get()?.ok === 1; } catch { return false; } },

      // ---- multi-tenant additions
      actor,
      // { owner, owner_name, visibility, shared_groups, access } of a readable session, else undefined
      access(id) { const row = S.seRow.get(id); return row && canRead(row) ? annotate(row) : undefined; },
      // Is this session id used by anyone (readable or not)? For picking a fresh id only: reveals no content.
      sessionIdTaken(id) { return !!S.seExists.get(id); },
      // Share a session with security groups (empty = private again). Owner or admin only; a non-admin can only
      // share with groups they are in. undefined if the session isn't readable (404); 403 if not writable.
      async updateSharing(id, sharedGroups) {
        const row = S.seRow.get(id);
        if (!row || !canRead(row)) return undefined;
        if (!canWrite(row)) throw httpError(403, 'only the owner of this session can change who it is shared with');
        if (!Array.isArray(sharedGroups) || sharedGroups.length > MAX_SHARED_GROUPS || !sharedGroups.every(groupOk)) {
          throw httpError(400, `share with a list of up to ${MAX_SHARED_GROUPS} security group names`);
        }
        const groups = [...new Set(sharedGroups)].sort();
        if (!actor.admin) {
          const mine = new Set(actor.holdingGroups);
          if (groups.some((g) => !mine.has(g))) throw httpError(403, 'you can only share with security groups you are a member of');
        }
        S.seSharing.run(groups.length ? 'group' : 'private', JSON.stringify(groups), id);
        scheduleSync(id, { force: true, refreshFrames: true });
        return annotate(S.seRow.get(id));
      },
    };
    return Object.freeze(view);
  }

  // The single-user store: exactly the interface it always had. Sharing is a multi-user feature, so the
  // single-user store has no access()/updateSharing() (event-api.mjs then answers as every other flavour does).
  const { access: _access, updateSharing: _updateSharing, actor: _actor, ...base } = scoped(LOCAL_ACTOR, { plain: true });
  const store = {
    ...base,
    // Who may read a session ({ owner, visibility, shared_groups }), for the live push; no content. undefined = no such session.
    audienceOf(id) {
      const row = typeof id === 'string' ? S.seRow.get(id) : undefined;
      return row ? { owner: row.owner, visibility: row.visibility, shared_groups: parseGroups(row.shared_groups) } : undefined;
    },
    // Retention for every user at once: raw activity older than `cutoffIso`, and screenshots older than
    // `framesBeforeIso` (default: two days ago) that no saved session shows. Returns { events, frames } deleted.
    async pruneAll(cutoffIso, { framesBeforeIso = new Date(Date.now() - 2 * 864e5).toISOString() } = {}) {
      return tx(() => ({ events: S.evPruneAll.run(String(cutoffIso)).changes, frames: S.frPruneAll.run(String(framesBeforeIso)).changes }));
    },
    // Signed-in users whose recording state says they are recording (after a restart nobody is sharing any more).
    recordingOwners() {
      const out = [];
      for (const r of S.kvStates.all()) {
        try { if (JSON.parse(r.v)?.recording === true) out.push(r.k.slice('state:'.length)); } catch { /* unreadable state: skip */ }
      }
      return out;
    },
    // the same store, seen as one signed-in user
    forActor: (actor) => scoped(actor, { plain: false }),
    // The virtual bucket a session lives in (server-side only: audit, retention), or undefined.
    vbOf(id) { const r = typeof id === 'string' ? S.seVb.get(id) : undefined; return r ? vbOfRow(r) : undefined; },
    // Sessions whose window ended before `cutoffIso` (retention): [{ id, owner, vb }]. No content.
    expiredSessions(cutoffIso) { return S.seExpired.all(String(cutoffIso)).map((r) => ({ id: r.id, owner: r.owner, vb: vbOfRow(r) })); },
    // Load durable sessions from object storage into SQLite (sessions already here are kept as they are).
    async hydrateFromS3() {
      if (!s3) return { loaded: 0, skipped: 0 };
      let loaded = 0, skipped = 0;
      for (const it of await s3.loadAllSessions()) {
        const id = it.session?.id, row = S.seRow.get(id);
        if (row) {
          if (row.owner !== it.owner) log.warn('object storage session not restored: its id is taken by another owner', { session: id });
          skipped++;
          continue;
        }
        const clean = stampImport(strip(it.session)), groups = it.visibility === 'group' ? parseGroups(it.shared_groups) : [];
        tx(() => {
          S.seUpsert.run(id, JSON.stringify(clean), it.owner, it.owner_name ?? '', groups.length ? 'group' : 'private', JSON.stringify(groups), isVbId(it.vb) ? it.vb : PERSONAL_VB);
          setSessionFrames(id, clean);
        });
        loaded++;
      }
      if (loaded || skipped) log.info('sessions restored from object storage', { loaded, skipped });
      return { loaded, skipped };
    },
    // Move the v0.1.0 plaintext object layout into the encrypted virtual buckets ONCE. Anyone who can write to the
    // bucket can write a plaintext object, so nothing about access is taken from one: a session SQLite already has
    // keeps its row's vb and sharing; any other is migrated private to its owner (who must re-share it) into the vb
    // its earlier copies are in, else personal. One time: when a run has nothing left that failed, a done marker is
    // kept here and, sealed, in object storage (a fresh volume sees it); later starts skip it unless S3_MIGRATE_LEGACY=1
    // (force). A run that failed part-way is retried at the next start, but only for objects from before the first
    // run started (a legacy object written since then is not one from before the upgrade).
    // Answers { ran, started_at, done_at, sessions, frames, skipped, failed, newer, reshare }.
    async migrateLegacyS3({ force = false } = {}) {
      const none = { ran: false, sessions: 0, frames: 0, skipped: 0, failed: 0, newer: 0, reshare: 0 };
      if (!s3?.migrateLegacy) return none;
      const readKv = () => { try { const r = S.kvGet.get(MIGRATION_KV); return r ? JSON.parse(r.v) : null; } catch { return null; } };
      const saveKv = (m) => S.kvPut.run(MIGRATION_KV, JSON.stringify(m));
      let mark = readKv();
      if (!force && mark?.done_at) return { ...none, started_at: mark.started_at ?? null, done_at: mark.done_at };
      if (!force && !mark?.started_at) {
        const remote = await s3.readMarker(MIGRATION_MARKER);
        if (remote?.unreadable) {                       // there but not readable with the loaded keys: never rerun on a guess
          log.error('the legacy migration marker in object storage cannot be read: the migration is not run (set S3_MIGRATE_LEGACY=1 to run it on purpose)');
          return { ...none, started_at: null, done_at: null };
        }
        if (remote?.done_at) { saveKv(remote); return { ...none, started_at: remote.started_at ?? null, done_at: remote.done_at }; }
        if (remote?.started_at) mark = { started_at: remote.started_at };
      }
      const isTime = (t) => typeof t === 'string' && Number.isFinite(Date.parse(t));
      const startedAt = (!force && isTime(mark?.started_at) && mark.started_at) || new Date().toISOString();
      if (mark?.started_at !== startedAt) {
        mark = { started_at: startedAt };
        saveKv(mark);
        await s3.writeMarker(MIGRATION_MARKER, mark);
      }
      const counts = await s3.migrateLegacy({
        notAfter: Date.parse(startedAt),
        planFor: ({ owner, sessionId }) => {
          const row = S.seRow.get(sessionId);
          return row && row.owner === owner ? { vb: vbOfRow(row), visibility: row.visibility === 'group' ? 'group' : 'private', sharedGroups: parseGroups(row.shared_groups) } : null;
        },
      });
      let doneAt = null;
      if (counts.failed === 0) {
        doneAt = new Date().toISOString();
        const done = { started_at: startedAt, done_at: doneAt, counts };
        saveKv(done);
        await s3.writeMarker(MIGRATION_MARKER, done);
      }
      return { ran: true, started_at: startedAt, done_at: doneAt, ...counts };
    },
    // wait for background object storage copies/deletes (tests, graceful shutdown)
    async flushS3() { while (queues.size) await Promise.allSettled([...queues.values()]); },
    s3Enabled: !!s3,
    close: () => db.close(),
  };
  return store;
}
