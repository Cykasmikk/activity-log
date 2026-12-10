// SQLite store for the web container, with the same interface as the extension's IndexedDB
// store (extension/db.js), so event-api.mjs runs on either.
// Stores: events (by time), frames (screenshots), sessions; plus the recording state.
import { DatabaseSync } from 'node:sqlite';

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS events   (id TEXT PRIMARY KEY, time TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS events_time ON events(time);
    CREATE TABLE IF NOT EXISTS frames   (id INTEGER PRIMARY KEY, time TEXT NOT NULL, size INTEGER, type TEXT, blob BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kv       (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);
  const q = (sql) => db.prepare(sql);
  const S = {
    evPut: q('INSERT OR REPLACE INTO events (id, time, data) VALUES (?, ?, ?)'),
    evGet: q('SELECT data FROM events WHERE id = ?'),
    evDel: q('DELETE FROM events WHERE id = ?'),
    evAll: q('SELECT data FROM events ORDER BY time'),
    evCount: q('SELECT COUNT(*) AS n FROM events'),
    evAsc: q('SELECT data FROM events WHERE time >= ? AND time <= ? ORDER BY time ASC, id ASC'),
    evDesc: q('SELECT data FROM events WHERE time >= ? AND time <= ? ORDER BY time DESC, id DESC'),
    evBefore: q('DELETE FROM events WHERE time < ?'),
    frPut: q('INSERT OR REPLACE INTO frames (id, time, size, type, blob) VALUES (?, ?, ?, ?, ?)'),
    frGet: q('SELECT id, time, size, type, blob FROM frames WHERE id = ?'),
    frDel: q('DELETE FROM frames WHERE id = ?'),
    frAll: q('SELECT id, time, size FROM frames'),
    frCount: q('SELECT COUNT(*) AS n FROM frames'),
    sePut: q('INSERT OR REPLACE INTO sessions (id, data) VALUES (?, ?)'),
    seGet: q('SELECT data FROM sessions WHERE id = ?'),
    seDel: q('DELETE FROM sessions WHERE id = ?'),
    seAll: q('SELECT data FROM sessions'),
    seCount: q('SELECT COUNT(*) AS n FROM sessions'),
    kvGet: q('SELECT v FROM kv WHERE k = ?'),
    kvPut: q('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)'),
  };
  const parse = (row) => (row ? JSON.parse(row.data) : undefined);
  const frame = (r) => (r ? { id: r.id, time: r.time, size: r.size, blob: new Blob([r.blob], { type: r.type || 'image/jpeg' }) } : undefined);

  const store = {
    async put(name, v) {
      if (name === 'events') S.evPut.run(v.id, v.time, JSON.stringify(v));
      else if (name === 'sessions') S.sePut.run(v.id, JSON.stringify(v));
      else if (name === 'frames') S.frPut.run(v.id, v.time, v.size ?? v.blob.size, v.blob.type || 'image/jpeg', new Uint8Array(await v.blob.arrayBuffer()));
      else throw new Error(`no store ${name}`);
    },
    async get(name, k) {
      if (name === 'events') return parse(S.evGet.get(k));
      if (name === 'sessions') return parse(S.seGet.get(k));
      if (name === 'frames') return frame(S.frGet.get(k));
    },
    async del(name, k) { ({ events: S.evDel, sessions: S.seDel, frames: S.frDel })[name].run(k); },
    async all(name) {
      if (name === 'events') return S.evAll.all().map(parse);
      if (name === 'sessions') return S.seAll.all().map(parse);
      if (name === 'frames') return S.frAll.all();            // listing only: no picture data
    },
    async count(name) { return ({ events: S.evCount, sessions: S.seCount, frames: S.frCount })[name].get().n; },
    // Events with start <= time <= end, newest first by default; stops after `limit` matches.
    async range(start, end, { limit = Infinity, filter = null, newestFirst = true } = {}) {
      const out = [];
      for (const row of (newestFirst ? S.evDesc : S.evAsc).iterate(start, end)) {
        const e = JSON.parse(row.data);
        if (filter && !filter(e)) continue;
        if (out.length >= limit) return { list: out, more: true };
        out.push(e);
      }
      return { list: out, more: false };
    },
    async deleteBefore(time) { return S.evBefore.run(time).changes; },
    // recording state (what the extension keeps in chrome.storage)
    getState(defaults) { const r = S.kvGet.get('state'); return { ...defaults, ...(r ? JSON.parse(r.v) : {}) }; },
    setState(defaults, x) { S.kvPut.run('state', JSON.stringify({ ...store.getState(defaults), ...x })); },
    // per-install settings (AI model, platform list)
    kv: { get: async (k) => { const r = S.kvGet.get(`kv:${k}`); return r ? JSON.parse(r.v) : undefined; }, set: async (k, v) => { S.kvPut.run(`kv:${k}`, JSON.stringify(v)); } },
    // readiness probe: can we still run a query? (false once closed or if the file is unusable)
    ping() { try { return db.prepare('SELECT 1 AS ok').get()?.ok === 1; } catch { return false; } },
    close: () => db.close(),
  };
  return store;
}
