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
// It is refused (409) while its owner records it or while it is still being finished after Stop (setFinishingCheck);
// activity stamped inside a deleted recording's window that arrives afterwards (a screen reader still reading the last
// pictures) is dropped, so nothing of it comes back.
//
// Hybrid storage: with { s3 } (web/s3-store.mjs) ended, finalized or shared sessions are copied, with their kept
// frames, to S3-compatible object storage (Ceph RGW or Oracle Object Storage) in the background (flushS3() waits for
// that), encrypted into the session's virtual bucket; deleting deletes there too; hydrateFromS3() restores sessions
// into a fresh database on start-up (frames are fetched when first opened); migrateLegacyS3() moves the v0.1.0
// plaintext layout into the encrypted one once.
// An object storage delete is durable: the session_deletes row is written in the same transaction as the delete and
// removed only once object storage confirmed it (a missing object counts as gone). One that fails is retried
// (retrySessionDeletes: every start, and each retention sweep with backoff); meanwhile hydrateFromS3() never restores
// it and its id is not handed out again (sessionIdTaken).
//
// Virtual buckets: every session row has a `vb` (personal | g-<16 hex> | training, web/vb-crypto.mjs), chosen when the
// session is created from its owner's holding groups (VB_GROUP_PRIORITY, else the lexicographically first; none =
// personal) and never changed afterwards (not by group changes, edits, sharing or admins). Access control stays here
// (forActor) and is independent of the vb: a member of a group the session is shared with reads it from whichever vb
// it lives in (the server decrypts; keys never leave it). The vb is server-side only: never in API answers.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { vbForGroups, isVbId, PERSONAL_VB } from './vb-crypto.mjs';

export const LOCAL_OWNER = 'local';
const MIGRATION_KV = 'sys:s3-legacy-migration';         // not a kv:/state: key: no API reaches it
const TRAINING_SEQ_KV = 'sys:training-done-seq';         // last done_seq handed out (never reused)
// training data admin queries: written (done) trajectories with an id; filters are named parameters, NULL = no filter
const TR_DONE = "t.status = 'done' AND t.gz IS NOT NULL AND t.trajectory_id IS NOT NULL AND t.done_seq IS NOT NULL";
const TR_FILTER = `${TR_DONE} AND ($since IS NULL OR t.started_at >= $since) AND ($until IS NULL OR t.started_at < $until)
  AND ($operator IS NULL OR t.operator = $operator) AND ($outcome IS NULL OR COALESCE(t.outcome, 'unknown') = $outcome)
  AND ($checked IS NULL OR t.labels_checked = $checked)`;
const TR_COLS = `t.session AS session, t.trajectory_id AS trajectory_id, t.done_seq AS done_seq, t.operator AS operator, t.operator_groups AS operator_groups,
  t.started_at AS started_at, t.ended_at AS ended_at, t.steps AS steps, t.frames_n AS frames_n, t.images_n AS images_n, COALESCE(t.outcome, 'unknown') AS outcome,
  t.instruction AS instruction, t.truncated AS truncated, t.frames_pruned AS frames_pruned, t.gz_bytes AS gz_bytes, t.raw_bytes AS raw_bytes,
  t.labels_checked AS labels_checked`;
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
    -- training telemetry (web/trajectory.mjs): admins' data, separate from the users' tables so a user deleting a
    -- session keeps it (owner decision); only retention removes it. owner_sub and session: purge by user / audited
    -- identity export only (the trajectory itself and its object keys carry trajectory_id, never these).
    -- (columns added later: trajectory_id, last_at, uploaded, truncated, looks, obs, version; see the migration)
    CREATE TABLE IF NOT EXISTS training_trajectories (session TEXT PRIMARY KEY, owner_sub TEXT NOT NULL, operator TEXT NOT NULL,
      operator_groups TEXT NOT NULL DEFAULT '[]', started_at TEXT NOT NULL, ended_at TEXT, status TEXT NOT NULL DEFAULT 'recording',
      steps INTEGER NOT NULL DEFAULT 0, frames_pruned INTEGER NOT NULL DEFAULT 0, gz BLOB, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS training_trajectories_owner ON training_trajectories(owner_sub);
    CREATE TABLE IF NOT EXISTS training_looks (seq INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, time TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS training_looks_session ON training_looks(session, seq);
    -- the pictures of an open recording, once each (size, OCR lines, its training image id or null); looks refer to them
    CREATE TABLE IF NOT EXISTS training_obs (session TEXT NOT NULL, id INTEGER NOT NULL, time TEXT NOT NULL, w INTEGER, h INTEGER,
      image INTEGER, ocr TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (session, id));
    -- training images (random ids, never the users' frame ids); ocr: unused since the OCR moved to training_obs
    CREATE TABLE IF NOT EXISTS training_frames (id INTEGER PRIMARY KEY, session TEXT NOT NULL, time TEXT NOT NULL, w INTEGER, h INTEGER,
      ocr TEXT NOT NULL DEFAULT '[]', blob BLOB NOT NULL);
    CREATE INDEX IF NOT EXISTS training_frames_session ON training_frames(session);
    CREATE INDEX IF NOT EXISTS training_frames_time ON training_frames(time);
    -- object storage deletes of hard-deleted sessions not yet confirmed (frames: ids of the session's frames, JSON)
    CREATE TABLE IF NOT EXISTS session_deletes (id TEXT NOT NULL, owner TEXT NOT NULL, vb TEXT NOT NULL, frames TEXT NOT NULL DEFAULT '[]',
      attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT, created_at TEXT NOT NULL, PRIMARY KEY (id, owner, vb));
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
    add('training_trajectories', 'trajectory_id', 'TEXT');               // "ts-" + HMAC (web/trajectory.mjs trajectoryId)
    add('training_trajectories', 'last_at', 'TEXT');                     // the last picture / look (stale rows are finished)
    add('training_trajectories', 'uploaded', 'INTEGER NOT NULL DEFAULT 0');   // the stored version is in object storage
    add('training_trajectories', 'truncated', 'INTEGER NOT NULL DEFAULT 0');  // looks or pictures were capped
    add('training_trajectories', 'looks', 'INTEGER NOT NULL DEFAULT 0');
    add('training_trajectories', 'obs', 'INTEGER NOT NULL DEFAULT 0');
    add('training_trajectories', 'version', 'INTEGER NOT NULL DEFAULT 0');    // bumped by every store (uploads mark theirs)
    add('training_frames', 'uploaded', 'INTEGER NOT NULL DEFAULT 0');
    // training data admin (web/training-admin.mjs): the header facts lists and filters need without unzipping every
    // trajectory, the operator's display name (audited identity export only), and done_seq: the order trajectories
    // were first written in (stable export cursors; from a counter in kv, so a purge never makes a number come back)
    add('training_trajectories', 'owner_name', 'TEXT');
    add('training_trajectories', 'outcome', 'TEXT');
    add('training_trajectories', 'instruction', 'TEXT');
    add('training_trajectories', 'frames_n', 'INTEGER');
    add('training_trajectories', 'images_n', 'INTEGER');
    add('training_trajectories', 'gz_bytes', 'INTEGER');
    add('training_trajectories', 'raw_bytes', 'INTEGER');
    add('training_trajectories', 'done_seq', 'INTEGER');
    add('training_trajectories', 'labels_checked', 'INTEGER NOT NULL DEFAULT 0');   // a training admin checked the AI-suggested labels
    db.exec(`
      CREATE INDEX IF NOT EXISTS training_trajectories_tid ON training_trajectories(trajectory_id);
      CREATE INDEX IF NOT EXISTS training_trajectories_status ON training_trajectories(status, uploaded);
      CREATE INDEX IF NOT EXISTS training_frames_uploaded ON training_frames(uploaded);
      CREATE INDEX IF NOT EXISTS training_trajectories_seq ON training_trajectories(done_seq);
      CREATE INDEX IF NOT EXISTS training_trajectories_operator ON training_trajectories(operator);
      -- object storage deletes that failed (a purge or retention): retried until they succeed
      CREATE TABLE IF NOT EXISTS training_deletes (kind TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (kind, id));
    `);
    // trajectories written before done_seq existed: numbered once, in the order they were created
    if (db.prepare("SELECT 1 AS x FROM training_trajectories WHERE status = 'done' AND done_seq IS NULL LIMIT 1").get()) {
      const kvSeq = () => { const r = db.prepare('SELECT v FROM kv WHERE k = ?').get(TRAINING_SEQ_KV); return r ? Number(JSON.parse(r.v)) || 0 : 0; };
      let seq = Math.max(kvSeq(), db.prepare('SELECT COALESCE(MAX(done_seq), 0) AS m FROM training_trajectories').get().m);
      const set = db.prepare('UPDATE training_trajectories SET done_seq = ? WHERE session = ?');
      for (const r of db.prepare("SELECT session FROM training_trajectories WHERE status = 'done' AND done_seq IS NULL ORDER BY created_at, session").all()) set.run(++seq, r.session);
      db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run(TRAINING_SEQ_KV, JSON.stringify(seq));
    }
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
        ELSE COALESCE(json_extract(data, '$.ended_at'), json_extract(data, '$.saved_at'), json_extract(data, '$.started_at')) END) END) < ? AND id > ? ORDER BY id LIMIT ?`),
    // the screenshot ids an owner's events in a window refer to (a session's delete cascade), read in SQL: no event is parsed in JS
    evTimeOf: q('SELECT time FROM events WHERE id = ? AND owner = ?'),
    // a picture's stored size, never its bytes (the autosave's running total)
    frSizeOwn: q('SELECT size FROM frames WHERE id = ? AND owner = ?'),
    evFrameIds: q(`SELECT DISTINCT json_extract(data, '$.frame') AS f FROM events WHERE owner = ? AND time >= ? AND time <= ? AND json_valid(data)
      AND json_type(data, '$.frame') IN ('integer', 'text')`),
    sfDel: q('DELETE FROM session_frames WHERE session = ?'),
    sfPut: q('INSERT OR IGNORE INTO session_frames (frame, session) VALUES (?, ?)'),
    // durable object storage deletes (created_at tells a newer delete of the same id apart from the one that finished)
    sdAdd: q(`INSERT INTO session_deletes (id, owner, vb, frames, attempts, next_at, created_at) VALUES (?, ?, ?, ?, 0, NULL, ?)
      ON CONFLICT(id, owner, vb) DO UPDATE SET frames = excluded.frames, attempts = 0, next_at = NULL, created_at = excluded.created_at`),
    sdDue: q('SELECT id, owner, vb, frames, attempts, created_at FROM session_deletes WHERE next_at IS NULL OR next_at <= ? ORDER BY created_at, id LIMIT ?'),
    sdAll: q('SELECT id, owner, vb, frames, attempts, created_at FROM session_deletes ORDER BY created_at, id LIMIT ?'),
    sdFail: q('UPDATE session_deletes SET attempts = attempts + 1, next_at = ? WHERE id = ? AND owner = ? AND vb = ? AND created_at = ?'),
    sdDone: q('DELETE FROM session_deletes WHERE id = ? AND owner = ? AND vb = ? AND created_at = ?'),
    sdOf: q('SELECT 1 AS x FROM session_deletes WHERE id = ? AND owner = ?'),
    sdId: q('SELECT 1 AS x FROM session_deletes WHERE id = ?'),
    sdCount: q('SELECT COUNT(*) AS n FROM session_deletes'),
    kvGet: q('SELECT v FROM kv WHERE k = ?'),
    kvPut: q('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)'),
    kvStates: q("SELECT k, v FROM kv WHERE k LIKE 'state:%'"),
    // training telemetry
    trBegin: q("INSERT OR IGNORE INTO training_trajectories (session, trajectory_id, owner_sub, owner_name, operator, operator_groups, started_at, last_at, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'recording', ?)"),
    trMeta: q(`SELECT session, trajectory_id, owner_sub, operator, operator_groups, started_at, ended_at, last_at, status, steps, frames_pruned, uploaded,
      truncated, looks, obs, version, done_seq FROM training_trajectories WHERE session = ?`),
    trGz: q('SELECT gz, version FROM training_trajectories WHERE session = ?'),
    trStore: q(`UPDATE training_trajectories SET gz = ?, ended_at = ?, steps = ?, status = 'done', frames_pruned = MAX(frames_pruned, ?),
      truncated = MAX(truncated, ?), trajectory_id = COALESCE(trajectory_id, ?), uploaded = 0, version = version + 1,
      outcome = ?, instruction = ?, frames_n = ?, images_n = ?, gz_bytes = ?, raw_bytes = ?, labels_checked = ? WHERE session = ?`),
    trSeqOf: q('SELECT done_seq FROM training_trajectories WHERE session = ?'),
    trMaxSeq: q('SELECT COALESCE(MAX(done_seq), 0) AS m FROM training_trajectories'),
    trSetSeq: q('UPDATE training_trajectories SET done_seq = ? WHERE session = ? AND done_seq IS NULL'),
    trHeaderless: q("SELECT session, gz FROM training_trajectories WHERE status = 'done' AND gz IS NOT NULL AND (outcome IS NULL OR raw_bytes IS NULL) ORDER BY session LIMIT ?"),
    // (only a row still without them: one stored again meanwhile has its own, newer facts)
    trSetHeader: q(`UPDATE training_trajectories SET outcome = ?, instruction = ?, frames_n = ?, images_n = ?, gz_bytes = ?, raw_bytes = ?, labels_checked = ?
      WHERE session = ? AND (outcome IS NULL OR raw_bytes IS NULL)`),
    trAny: q('SELECT 1 AS x FROM training_trajectories LIMIT 1'),
    tfAny: q('SELECT 1 AS x FROM training_frames LIMIT 1'),
    // training data admin: done trajectories only, filtered (named parameters; NULL = no filter)
    adTotals: q(`SELECT COUNT(*) AS trajectories, COALESCE(SUM(t.steps), 0) AS steps, COALESCE(SUM(t.frames_n), 0) AS frames,
      COALESCE(SUM(t.images_n), 0) AS images, COALESCE(SUM(t.gz_bytes), 0) AS gz_bytes, COALESCE(SUM(t.raw_bytes), 0) AS raw_bytes,
      COALESCE(SUM(t.labels_checked), 0) AS labels_checked
      FROM training_trajectories t WHERE ${TR_FILTER}`),
    adImages: q(`SELECT COUNT(*) AS n, COALESCE(SUM(length(f.blob)), 0) AS bytes FROM training_frames f JOIN training_trajectories t ON t.session = f.session WHERE ${TR_FILTER}`),
    adByDay: q(`SELECT substr(t.started_at, 1, 10) AS day, COUNT(*) AS trajectories, COALESCE(SUM(t.steps), 0) AS steps FROM training_trajectories t
      WHERE ${TR_FILTER} GROUP BY day ORDER BY day DESC LIMIT 400`),
    adByOperator: q(`SELECT t.operator AS operator, COUNT(*) AS trajectories, COALESCE(SUM(t.steps), 0) AS steps FROM training_trajectories t
      WHERE ${TR_FILTER} GROUP BY t.operator ORDER BY trajectories DESC, t.operator LIMIT 200`),
    adOperators: q(`SELECT COUNT(DISTINCT t.operator) AS n FROM training_trajectories t WHERE ${TR_FILTER}`),
    adByOutcome: q(`SELECT COALESCE(t.outcome, 'unknown') AS outcome, COUNT(*) AS trajectories FROM training_trajectories t WHERE ${TR_FILTER} GROUP BY 1`),
    adOpen: q("SELECT COUNT(*) AS n FROM training_trajectories WHERE status = 'recording'"),
    adList: q(`SELECT ${TR_COLS} FROM training_trajectories t WHERE ${TR_FILTER} AND ($before IS NULL OR t.done_seq < $before)
      ORDER BY t.done_seq DESC LIMIT $limit`),
    adNext: q(`SELECT ${TR_COLS} FROM training_trajectories t WHERE ${TR_FILTER} AND t.done_seq > $after ORDER BY t.done_seq ASC LIMIT $limit`),
    adEstimate: q(`SELECT COUNT(*) AS n, COALESCE(SUM(x.raw), 0) AS raw, COALESCE(SUM(x.img), 0) AS images FROM (SELECT t.raw_bytes AS raw,
      (SELECT COALESCE(SUM(length(f.blob)), 0) FROM training_frames f WHERE f.session = t.session) AS img
      FROM training_trajectories t WHERE ${TR_FILTER} AND t.done_seq > $after ORDER BY t.done_seq ASC LIMIT $limit) x`),
    adByTid: q(`SELECT ${TR_COLS}, t.version AS version FROM training_trajectories t WHERE t.trajectory_id = ? AND ${TR_DONE}`),
    adAnyByTid: q('SELECT session, trajectory_id FROM training_trajectories WHERE trajectory_id = ?'),
    adByOwner: q('SELECT session, trajectory_id FROM training_trajectories WHERE owner_sub = ? ORDER BY session'),
    adByOperatorAll: q('SELECT session, trajectory_id FROM training_trajectories WHERE operator = ? ORDER BY session'),
    adBySession: q('SELECT session, trajectory_id FROM training_trajectories WHERE session = ?'),
    adIdentity: q('SELECT t.owner_sub AS owner_sub, COALESCE(t.owner_name, s.owner_name) AS owner_name FROM training_trajectories t LEFT JOIN sessions s ON s.id = t.session WHERE t.session = ?'),
    tfSizes: q('SELECT id, length(blob) AS n FROM training_frames WHERE session = ?'),
    tfBytes: q('SELECT session, blob FROM training_frames WHERE id = ?'),
    tdAdd: q('INSERT OR IGNORE INTO training_deletes (kind, id) VALUES (?, ?)'),
    tdAll: q('SELECT kind, id FROM training_deletes ORDER BY kind, id LIMIT ?'),
    tdDel: q('DELETE FROM training_deletes WHERE kind = ? AND id = ?'),
    trVersion: q('SELECT version FROM training_trajectories WHERE session = ?'),
    trUploaded: q('UPDATE training_trajectories SET uploaded = 1 WHERE session = ? AND version = ?'),
    trPending: q("SELECT session, trajectory_id, gz, version FROM training_trajectories WHERE status = 'done' AND uploaded = 0 AND gz IS NOT NULL ORDER BY session LIMIT ?"),
    trTruncate: q('UPDATE training_trajectories SET truncated = 1 WHERE session = ? AND truncated = 0'),
    trTouch: q('UPDATE training_trajectories SET last_at = ? WHERE session = ? AND (last_at IS NULL OR last_at < ?)'),
    trLookSlot: q('UPDATE training_trajectories SET looks = looks + 1 WHERE session = ? AND looks < ?'),
    trObsSlot: q('UPDATE training_trajectories SET obs = obs + 1 WHERE session = ? AND obs < ?'),
    trOpen: q("SELECT session, owner_sub, started_at, last_at FROM training_trajectories WHERE status = 'recording' ORDER BY started_at"),
    trStale: q("SELECT session, owner_sub, started_at, last_at FROM training_trajectories WHERE status = 'recording' AND COALESCE(last_at, started_at) < ? ORDER BY started_at"),
    // any status: a row that never finished goes too, by its last activity
    trExpired: q('SELECT session, trajectory_id FROM training_trajectories WHERE COALESCE(ended_at, last_at, started_at) < ? ORDER BY session'),
    trByTid: q('SELECT session FROM training_trajectories WHERE trajectory_id = ?'),
    trDel: q('DELETE FROM training_trajectories WHERE session = ?'),
    tlAdd: q('INSERT INTO training_looks (session, time, data) VALUES (?, ?, ?)'),
    tlOf: q('SELECT data FROM training_looks WHERE session = ? ORDER BY seq'),
    tlDel: q('DELETE FROM training_looks WHERE session = ?'),
    toAdd: q('INSERT OR IGNORE INTO training_obs (session, id, time, w, h, image, ocr) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    toGet: q('SELECT id, image FROM training_obs WHERE session = ? AND id = ?'),
    toOf: q('SELECT id, time, w, h, image, ocr FROM training_obs WHERE session = ? ORDER BY time, id'),
    toDel: q('DELETE FROM training_obs WHERE session = ?'),
    tfPut: q("INSERT OR IGNORE INTO training_frames (id, session, time, w, h, ocr, blob, uploaded) VALUES (?, ?, ?, ?, ?, '[]', ?, 0)"),
    tfPending: q('SELECT id, session, blob FROM training_frames WHERE uploaded = 0 ORDER BY id LIMIT ?'),
    tfUploaded: q('UPDATE training_frames SET uploaded = 1 WHERE id = ?'),
    tfGet: q('SELECT id, session, time, w, h, blob FROM training_frames WHERE id = ?'),
    tfHas: q('SELECT 1 AS x FROM training_frames WHERE id = ?'),
    tfOf: q('SELECT id FROM training_frames WHERE session = ? ORDER BY id'),
    tfExpired: q('SELECT id, session FROM training_frames WHERE time < ? ORDER BY id'),
    tfDel: q('DELETE FROM training_frames WHERE id = ?'),
    tfDelOf: q('DELETE FROM training_frames WHERE session = ?'),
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
  // training: the next done_seq (inside a transaction), header facts as columns, admin filters as named parameters
  const nextSeq = () => {
    const r = S.kvGet.get(TRAINING_SEQ_KV);
    let n = 0; try { n = r ? Number(JSON.parse(r.v)) || 0 : 0; } catch { /* restart the count above the highest */ }
    n = Math.max(n, S.trMaxSeq.get().m) + 1;
    S.kvPut.run(TRAINING_SEQ_KV, JSON.stringify(n));
    return n;
  };
  const int0 = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
  const headerCols = (m = {}, gz = null) => [typeof m.outcome === 'string' ? m.outcome.slice(0, 20) : null, typeof m.instruction === 'string' ? m.instruction.slice(0, 400) : null,
    int0(m.frames), int0(m.images), gz ? gz.length : null, int0(m.rawBytes), m.checked === true ? 1 : 0];
  const filterParams = (f = {}) => ({ since: f.since ?? null, until: f.until ?? null, operator: f.operator ?? null, outcome: f.outcome ?? null,
    checked: f.checked === 'yes' ? 1 : f.checked === 'no' ? 0 : null });
  const adminRow = (r) => {
    let groups = []; try { groups = JSON.parse(r.operator_groups); } catch { /* none */ }
    return { session: r.session, trajectory_id: r.trajectory_id, seq: r.done_seq, operator: r.operator, operator_groups: Array.isArray(groups) ? groups : [],
      started_at: r.started_at, ended_at: r.ended_at, steps: r.steps, frames: r.frames_n ?? null, images: r.images_n ?? null, outcome: r.outcome,
      instruction: r.instruction ?? null, truncated: r.truncated === 1, frames_pruned: r.frames_pruned === 1, gz_bytes: r.gz_bytes ?? 0, raw_bytes: r.raw_bytes ?? 0,
      labels_checked: r.labels_checked === 1 };
  };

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
  // The durable record of a session's object storage delete: written inside the delete's own transaction.
  function recordDelete(row) {
    if (!s3) return null;
    let frames = [];
    try { frames = frameIdsOf(JSON.parse(row.data)); } catch { /* still delete the folder */ }
    const d = { id: row.id, owner: row.owner, vb: vbOfRow(row), frames, attempts: 0, created_at: new Date().toISOString() };
    S.sdAdd.run(d.id, d.owner, d.vb, JSON.stringify(frames), d.created_at);
    return d;
  }
  // backoff for a failed delete: 1 min, 2, 4 … up to 6 h
  const retryAt = (attempts, now = Date.now()) => new Date(now + Math.min(6 * 3600_000, 60_000 * 2 ** Math.max(0, attempts - 1))).toISOString();
  // One object storage delete (in the session's own queue, after any copy still in flight). true once object storage
  // confirmed it (its row goes); false when it failed (its row stays, with the next try's time). Never throws.
  async function runDelete(d) {
    try {
      await s3.deleteSession(d.owner, d.id, d.frames, { vb: d.vb });
    } catch (e) {
      const attempts = (d.attempts ?? 0) + 1;
      try { S.sdFail.run(retryAt(attempts), d.id, d.owner, d.vb, d.created_at); } catch { /* closed meanwhile: retried at the next start */ }
      log.warn('object storage delete failed: kept and retried (the session stays deleted here and is never restored)', { session: d.id, attempts, err: e?.message });
      return false;
    }
    try { S.sdDone.run(d.id, d.owner, d.vb, d.created_at); } catch { /* closed meanwhile: retried (a no-op) at the next start */ }
    return true;
  }
  function scheduleDelete(d) {
    if (!s3 || !d) return;
    pending.delete(d.id);
    enqueue(d.id, () => runDelete(d));
  }
  // windows of hard-deleted recordings, per owner, kept for a while (in memory: what could still write into one, the
  // screen reader's queue, doesn't outlive the process). Activity stamped inside one, recorded after the delete, is dropped.
  const deletedWindows = new Map();                             // owner -> [{ start, end, at }]
  const DELETED_WINDOW_MS = 6 * 3600_000, DELETED_WINDOWS_MAX = 200;
  function noteDeletedWindow(owner, start, end) {
    if (typeof start !== 'string' || typeof end !== 'string') return;
    const now = Date.now(), list = (deletedWindows.get(owner) ?? []).filter((w) => now - w.at < DELETED_WINDOW_MS);
    list.push({ start, end, at: now });
    deletedWindows.set(owner, list.slice(-DELETED_WINDOWS_MAX));
  }
  // Event watchers (the autosave's incremental rebuild): each knows the earliest event time written or removed for its
  // owner since it last looked ('' = anything may have changed), so a live session is re-read from there only. Held
  // weakly: a watcher whose runtime is gone just drops out.
  const watchers = new Map();                     // owner -> Set<WeakRef<watcher>>
  function touched(owner, time) {
    const set = watchers.get(owner);
    if (!set) return;
    const t = typeof time === 'string' ? time : '';
    for (const ref of set) {
      const w = ref.deref();
      if (!w) { set.delete(ref); continue; }
      if (w.from === null || t < w.from) w.from = t;
    }
    if (!set.size) watchers.delete(owner);
  }
  const touchedAll = () => { for (const owner of [...watchers.keys()]) touched(owner, ''); };
  function inDeletedWindow(owner, time) {
    const list = deletedWindows.get(owner);
    if (!list || typeof time !== 'string') return false;
    const now = Date.now();
    return list.some((w) => now - w.at < DELETED_WINDOW_MS && time >= w.start && time <= w.end);
  }
  // who is still finishing which session after Stop (web/server.mjs: the owner's runtime), for deleteSession's 409
  let finishingCheck = null;
  // A frame that isn't in SQLite (e.g. after hydrateFromS3), fetched from the folder of a readable session that shows it.
  // Frame ids are global but each session's frame is its OWNER's: the copy is cached under the id only when no frames
  // row has the id yet and every session that lists the id has that same owner, so another owner's session listing the
  // same id can neither fill nor shadow the cache (reads also check the cached row's owner: frameRead below).
  async function frameFromS3(id, readable) {
    if (!s3 || !Number.isSafeInteger(id)) return undefined;
    const listing = S.frSessionsAny.all(id);
    for (const r of listing) {
      if (!readable(r)) continue;
      let s; try { s = JSON.parse(r.data); } catch { continue; }
      const obj = await s3.loadFrame(r.owner, r.id, id, { vb: vbOfRow(r) }).catch((e) => { log.warn('object storage frame read failed', { session: r.id, err: e?.message }); return null; });
      if (!obj) continue;
      const time = String((s.captures ?? []).find((c) => Number(c?.frame) === id)?.time ?? s.started_at ?? new Date(0).toISOString());
      const type = obj.contentType || 'image/jpeg', bytes = new Uint8Array(obj.body);
      if (!S.frGet.get(id) && listing.every((x) => x.owner === r.owner)) S.frInsertIgnore.run(id, time, obj.body.length, type, bytes, r.owner);
      return { id, time, size: obj.body.length, blob: new Blob([bytes], { type }) };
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
          if (inDeletedWindow(me, v.time)) { log.debug('activity for a deleted session dropped (it arrived after the delete)'); return; }
          const before = watchers.has(me) ? S.evTimeOf.get(v.id, me)?.time : undefined;   // an update may move it in time
          if (S.evPut.run(v.id, v.time, JSON.stringify(v), me).changes === 0) throw conflict('event');
          if (watchers.has(me)) touched(me, before !== undefined && before < v.time ? before : v.time);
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
      // get('frames', id, { session }): with a session, the frame as THAT session shows it (its owner's picture; the
      // session must be readable and list the id). Without one: the reader's own picture first, then one a readable
      // session of the cached copy's owner shows, then any other readable session's (never another owner's copy in
      // place of the one a session means).
      async get(name, k, { session = null } = {}) {
        if (name === 'events') return parse(S.evGet.get(k, me));
        if (name === 'sessions') { const row = S.seRow.get(k); return row && canRead(row) ? parse(row) : undefined; }
        if (name === 'frames') {
          const id = typeof k === 'string' && /^\d{1,17}$/.test(k) ? Number(k) : k;
          const r = S.frGet.get(id);
          if (session != null) {
            const row = typeof session === 'string' ? S.seRow.get(session) : undefined;
            if (!row || !canRead(row)) return undefined;
            let shows = false; try { shows = frameIdsOf(JSON.parse(row.data)).includes(id); } catch { /* broken row */ }
            if (!shows) return undefined;
            if (r && r.owner === row.owner) return frame(r);
            return frameFromS3(id, (x) => x.id === row.id);
          }
          if (r && r.owner === me) return frame(r);
          if (S.frSessionsAny.all(id).some((x) => x.owner === me)) return frameFromS3(id, (x) => x.owner === me);
          if (r && S.frSessions.all(r.id, r.owner).some(canRead)) return frame(r);
          return frameFromS3(id, (x) => canRead(x) && (!r || x.owner !== r.owner));
        }
      },
      async del(name, k) {
        if (name === 'events') { const t = watchers.has(me) ? S.evTimeOf.get(k, me)?.time : undefined; if (S.evDel.run(k, me).changes) touched(me, t); }
        else if (name === 'frames') (actor.admin ? S.frDelAny.run(k) : S.frDel.run(k, me));
        else if (name === 'sessions') {
          const row = S.seRow.get(k);
          if (!row) return;
          if (!canWrite(row)) throw httpError(403, 'only the owner of this session can delete it');
          const d = tx(() => { S.seDel.run(k); S.sfDel.run(k); return recordDelete(row); });
          scheduleDelete(d);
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
        if (finishingCheck && finishingCheck(row.owner, id)) throw httpError(409, 'this session is still being finished');
        let s = {}; try { s = JSON.parse(row.data); } catch { /* a broken row still goes */ }
        const start = typeof s.started_at === 'string' ? s.started_at : null;
        const end = [s.ended_at, s.saved_at, s.started_at].find((x) => typeof x === 'string') ?? null;
        const counts = tx(() => {
          const frames = new Set(frameIdsOf(s));
          let events = 0;
          if (!s.imported && start && end) {
            for (const { f: raw } of S.evFrameIds.all(row.owner, start, end)) {
              const f = typeof raw === 'string' && /^\d{1,17}$/.test(raw) ? Number(raw) : raw;
              if (Number.isSafeInteger(f) && f >= 0) frames.add(f);
            }
            events = S.evWindowDel.run(row.owner, start, end).changes;
            if (events) touched(row.owner, start);
          }
          S.seDel.run(id); S.sfDel.run(id);
          let gone = 0;
          for (const f of frames) gone += S.frDelUnshown.run(f, row.owner).changes;
          return { events, frames: gone, d: recordDelete(row) };
        });
        if (!s.imported && start && end) noteDeletedWindow(row.owner, start, end);
        scheduleDelete(counts.d);
        delete counts.d;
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
      async deleteBefore(time) { const n = S.evBefore.run(me, time).changes; if (n) touched(me, ''); return n; },
      // watchEvents(): { take() } → the earliest event time written or removed for this user since the last take ('' =
      // anything), or null when nothing changed. For the autosave's incremental rebuild of the live session.
      watchEvents() {
        const w = { from: null, take() { const f = w.from; w.from = null; return f; } };
        if (!watchers.has(me)) watchers.set(me, new Set());
        watchers.get(me).add(new WeakRef(w));
        return w;
      },
      // a picture of this user's: its stored size (no picture data read), else undefined
      frameSize(k) {
        const id = typeof k === 'string' && /^\d{1,17}$/.test(k) ? Number(k) : k;
        const r = Number.isSafeInteger(id) ? S.frSizeOwn.get(id, me) : undefined;
        return r ? (r.size ?? 0) : undefined;
      },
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
      sessionIdTaken(id) { return !!S.seExists.get(id) || !!S.sdId.get(id); },   // also while its object storage delete is pending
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
      const out = tx(() => ({ events: S.evPruneAll.run(String(cutoffIso)).changes, frames: S.frPruneAll.run(String(framesBeforeIso)).changes }));
      if (out.events) touchedAll();
      return out;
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
    // Sessions whose window ended before `cutoffIso` (retention): [{ id, owner, vb }], by id. No content.
    // limit: at most this many; after: only ids after this one (the next batch). Without them: all of them.
    expiredSessions(cutoffIso, { limit = -1, after = '' } = {}) {
      const n = Number.isSafeInteger(limit) && limit > 0 ? limit : -1;
      return S.seExpired.all(String(cutoffIso), String(after ?? ''), n).map((r) => ({ id: r.id, owner: r.owner, vb: vbOfRow(r) }));
    },
    // Load durable sessions from object storage into SQLite (sessions already here are kept as they are).
    async hydrateFromS3() {
      if (!s3) return { loaded: 0, skipped: 0, deleted: 0 };
      let loaded = 0, skipped = 0, deleted = 0;
      for (const it of await s3.loadAllSessions()) {
        const id = it.session?.id, row = S.seRow.get(id);
        if (S.sdOf.get(id, it.owner)) { deleted++; continue; }        // deleted here, its object storage delete still pending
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
      if (loaded || skipped || deleted) log.info('sessions restored from object storage', { loaded, skipped, deleted });
      return { loaded, skipped, deleted };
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
    // When a session ended (its row's ended_at), or null: training recovery only. No content.
    sessionEndedAt(id) {
      const r = typeof id === 'string' ? S.seRow.get(id) : undefined;
      try { const e = r ? JSON.parse(r.data).ended_at : null; return typeof e === 'string' ? e : null; } catch { return null; }
    },
    // Is this person recording this session right now (their recording state)? For start-up recovery only.
    isRecordingSession(sub, id) {
      const r = S.kvGet.get(!sub || sub === LOCAL_OWNER ? 'state' : `state:${sub}`);
      try { const st = r ? JSON.parse(r.v) : null; return st?.recording === true && st.current === id; } catch { return false; }
    },
    // Training telemetry (web/trajectory.mjs is the only user). Never reachable through an actor's view or the API.
    training: Object.freeze({
      begin({ session, trajectoryId, ownerSub, ownerName = null, operator, operatorGroups, startedAt }) {
        const now = new Date().toISOString();
        const name = typeof ownerName === 'string' && ownerName ? ownerName.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 200) : null;
        S.trBegin.run(String(session), trajectoryId ?? null, String(ownerSub), name, String(operator), JSON.stringify(operatorGroups ?? []), String(startedAt), String(startedAt), now);
      },
      meta(session) {
        const r = typeof session === 'string' ? S.trMeta.get(session) : undefined;
        if (!r) return undefined;
        let groups = []; try { groups = JSON.parse(r.operator_groups); } catch { /* none */ }
        return { ...r, operator_groups: Array.isArray(groups) ? groups : [] };
      },
      trajectory(session) { const r = typeof session === 'string' ? S.trGz.get(session) : undefined; return r?.gz ? { gz: Buffer.from(r.gz), version: r.version } : null; },
      // the trajectory written: done, not yet uploaded; its looks and pictures go. Answers its version (uploads mark it),
      // or null when the row is gone (purged meanwhile: nothing is written back). meta: header facts for the admin API
      // ({ outcome, instruction, frames, images, rawBytes, checked }). The first write numbers it (done_seq, never reused).
      // ifVersion: a rewrite of the version it was made from; answers false, and writes nothing, when another came first.
      store(session, { gz, endedAt, steps, framesPruned = false, truncated = false, trajectoryId = null, meta = {}, ifVersion = null }) {
        return tx(() => {
          if (ifVersion !== null) {
            const now = S.trVersion.get(session);
            if (!now) return null;
            if (now.version !== ifVersion) return false;
          }
          const changed = S.trStore.run(new Uint8Array(gz), endedAt ?? null, Number(steps) || 0, framesPruned ? 1 : 0, truncated ? 1 : 0, trajectoryId,
            ...headerCols(meta, gz), session).changes;
          S.tlDel.run(session); S.toDel.run(session);
          if (!changed) return null;
          if (S.trSeqOf.get(session)?.done_seq == null) S.trSetSeq.run(nextSeq(), session);
          return S.trVersion.get(session)?.version ?? 0;
        });
      },
      markUploaded(session, version) { S.trUploaded.run(session, version); },
      pendingTrajectories: (limit = 500) => S.trPending.all(limit).map((r) => ({ ...r, gz: Buffer.from(r.gz) })),
      // first time this recording was capped: true (the pipeline logs it once)
      markTruncated: (session) => S.trTruncate.run(session).changes === 1,
      open() { return S.trOpen.all(); },
      staleOpen: (beforeIso) => S.trStale.all(String(beforeIso)),
      byTrajectoryId: (tid) => (typeof tid === 'string' ? S.trByTid.get(tid)?.session : undefined),
      // a look, unless the recording already has maxLooks (then false); either way its time is the row's last activity
      addLook(session, look, maxLooks = Infinity) {
        const t = String(look.time);
        return tx(() => {
          S.trTouch.run(t, session, t);
          if (S.trLookSlot.run(session, Number.isFinite(maxLooks) ? maxLooks : Number.MAX_SAFE_INTEGER).changes !== 1) return false;
          S.tlAdd.run(session, t, JSON.stringify(look));
          return true;
        });
      },
      looksOf(session) { return S.tlOf.all(session).map((r) => { try { return JSON.parse(r.data); } catch { return null; } }).filter(Boolean); },
      // a picture of an open recording, once (its OCR with it), and its image under a new random id when given.
      // Answers { obs, image } (image: null when not kept), or null when the recording already has maxObs pictures.
      addObs({ session, id, time, w, h, ocr, image = null }, maxObs = Infinity) {
        const t = String(time);
        return tx(() => {
          S.trTouch.run(t, session, t);
          const had = S.toGet.get(session, id);
          if (had) return { obs: had.id, image: had.image ?? null };
          if (S.trObsSlot.run(session, Number.isFinite(maxObs) ? maxObs : Number.MAX_SAFE_INTEGER).changes !== 1) return null;
          let imageId = null;
          if (image) {
            for (let i = 0; i < 4 && imageId === null; i++) {
              const cand = crypto.randomInt(1, 2 ** 48);           // never the user's frame id for the same picture
              if (S.tfPut.run(cand, session, t, w ?? null, h ?? null, new Uint8Array(image)).changes === 1) imageId = cand;
            }
          }
          S.toAdd.run(session, id, t, w ?? null, h ?? null, imageId, JSON.stringify(ocr ?? []));
          return { obs: id, image: imageId };
        });
      },
      obsOf(session) {
        return S.toOf.all(session).map((r) => { let ocr = []; try { ocr = JSON.parse(r.ocr); } catch { /* none */ } return { ...r, ocr: Array.isArray(ocr) ? ocr : [] }; });
      },
      frame(id) {
        const r = Number.isSafeInteger(id) ? S.tfGet.get(id) : undefined;
        return r ? { id: r.id, session: r.session, time: r.time, w: r.w, h: r.h, blob: new Blob([r.blob], { type: 'image/jpeg' }) } : undefined;
      },
      hasFrame: (id) => Number.isSafeInteger(id) && !!S.tfHas.get(id),
      framesOf: (session) => S.tfOf.all(session).map((r) => r.id),
      pendingFrames: (limit = 500) => S.tfPending.all(limit).map((r) => ({ ...r, blob: Buffer.from(r.blob) })),
      markFrameUploaded(id) { S.tfUploaded.run(id); },
      expiredFrames: (cutoffIso) => S.tfExpired.all(String(cutoffIso)),
      deleteFrames(ids) { tx(() => { for (const id of ids) S.tfDel.run(id); }); },
      expiredTrajectories: (cutoffIso) => S.trExpired.all(String(cutoffIso)),
      deleteTrajectory(session) { tx(() => { S.trDel.run(session); S.tlDel.run(session); S.toDel.run(session); S.tfDelOf.run(session); }); },
      // is any training data held at all (retention runs whenever there is, even with TRAINING_ENABLED=0)
      hasAny: () => !!(S.trAny.get() || S.tfAny.get()),
      // rows written before the header facts existed (the admin API fills them in once)
      headerless: (limit = 200) => S.trHeaderless.all(limit).map((r) => ({ session: r.session, gz: Buffer.from(r.gz) })),
      setHeader(session, meta, gz) { S.trSetHeader.run(...headerCols(meta, gz), session); },
      // ---- training data admin (web/training-admin.mjs): written trajectories only; never a session id or sub in an
      // answer except identity() (audited identity export) and the purge selectors
      admin: Object.freeze({
        summary(f) {
          const p = filterParams(f);
          const ops = S.adByOperator.all(p);
          return { totals: { ...S.adTotals.get(p) }, images: { ...S.adImages.get(p) }, byDay: S.adByDay.all(p).map((r) => ({ ...r })),
            byOperator: ops.map((r) => ({ ...r })), operators: S.adOperators.get(p).n, byOutcome: S.adByOutcome.all(p).map((r) => ({ ...r })), open: S.adOpen.get().n };
        },
        count: (f) => S.adTotals.get(filterParams(f)).trajectories,
        // newest written first; before: a done_seq (exclusive)
        list: (f, { before = null, limit = 50 } = {}) => S.adList.all({ ...filterParams(f), before, limit }).map(adminRow),
        // oldest written first; after: a done_seq (exclusive); limit -1 = all
        next: (f, { after = 0, limit = 50 } = {}) => S.adNext.all({ ...filterParams(f), after, limit }).map(adminRow),
        estimate(f, { after = 0, limit = -1 } = {}) { const r = S.adEstimate.get({ ...filterParams(f), after, limit }); return { trajectories: r.n, raw: r.raw, images: r.images }; },
        byTid(tid) { const r = typeof tid === 'string' ? S.adByTid.get(tid) : undefined; return r ? { ...adminRow(r), version: r.version } : undefined; },
        // a trajectory row (any status) by id, by owner sub, by operator pseudonym or by session: [{ session, trajectory_id }]
        select({ trajectoryId, ownerSub, operator, session } = {}) {
          const rows = trajectoryId != null ? [S.adAnyByTid.get(String(trajectoryId))] : ownerSub != null ? S.adByOwner.all(String(ownerSub))
            : operator != null ? S.adByOperatorAll.all(String(operator)) : session != null ? [S.adBySession.get(String(session))] : [];
          return rows.filter(Boolean).map((r) => ({ session: r.session, trajectory_id: r.trajectory_id }));
        },
        // the operator's sub and display name and the raw session id: identity=true exports only (audited)
        identity(session) { const r = S.adIdentity.get(String(session)); return r ? { operator_sub: r.owner_sub, operator_name: r.owner_name ?? null, session_id: String(session) } : null; },
        imageSizes: (session) => new Map(S.tfSizes.all(String(session)).map((r) => [r.id, r.n])),
        image(id) { const r = Number.isSafeInteger(id) ? S.tfBytes.get(id) : undefined; return r ? { session: r.session, bytes: Buffer.from(r.blob) } : undefined; },
      }),
      // object storage deletes that failed: kept and retried (purge, retention)
      queueDelete(kind, id) { S.tdAdd.run(String(kind), String(id)); },
      pendingDeletes: (limit = 500) => S.tdAll.all(limit).map((r) => ({ kind: r.kind, id: r.kind === 'frame' && /^\d{1,17}$/.test(r.id) ? Number(r.id) : r.id })),
      doneDelete(kind, id) { S.tdDel.run(String(kind), String(id)); },
      // the per-install pseudonym key when TRAINING_PSEUDONYM_KEY isn't set (local / single-user only)
      localKey() {
        const r = S.kvGet.get('sys:training-pseudonym-key');
        if (r) { try { const k = Buffer.from(JSON.parse(r.v), 'base64'); if (k.length >= 32) return k; } catch { /* make a new one */ } }
        const k = crypto.randomBytes(32);
        S.kvPut.run('sys:training-pseudonym-key', JSON.stringify(k.toString('base64')));
        return k;
      },
    }),
    // wait for background object storage copies/deletes (tests, graceful shutdown)
    async flushS3() { while (queues.size) await Promise.allSettled([...queues.values()]); },
    // Retry object storage deletes that haven't been confirmed: those due (backoff) as of `now`, or every one (all: at
    // start-up). Stops early after 3 failures in a row (object storage is down: the rest wait for the next try).
    // Answers { done, failed, pending } (pending: rows left).
    async retrySessionDeletes({ now = Date.now(), all = false, limit = 500 } = {}) {
      if (!s3) return { done: 0, failed: 0, pending: 0 };
      const rows = all ? S.sdAll.all(limit) : S.sdDue.all(new Date(now).toISOString(), limit);
      let done = 0, failed = 0, inRow = 0;
      for (const r of rows) {
        let frames = [];
        try { frames = JSON.parse(r.frames); } catch { /* the folder is listed anyway */ }
        const okDone = await enqueue(r.id, () => runDelete({ id: r.id, owner: r.owner, vb: r.vb, frames: Array.isArray(frames) ? frames : [], attempts: r.attempts, created_at: r.created_at }));
        if (okDone) { done++; inRow = 0; } else { failed++; if (++inRow >= 3) break; }
      }
      const pending = S.sdCount.get().n;
      if (done || failed) log.info('object storage deletes retried', { done, failed, pending });
      return { done, failed, pending };
    },
    // web/server.mjs: (owner, id) => whether that session is still being finished after Stop (deleteSession answers 409)
    setFinishingCheck(fn) { finishingCheck = typeof fn === 'function' ? fn : null; },
    s3Enabled: !!s3,
    close: () => db.close(),
  };
  return store;
}
