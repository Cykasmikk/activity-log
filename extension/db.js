// IndexedDB for the extension: raw events (by time), screenshots, saved sessions.
const NAME = 'activity-log', VERSION = 1;
let dbp = null;
export function open() {
  return (dbp ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(NAME, VERSION);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('events', { keyPath: 'id' }).createIndex('time', 'time');
      d.createObjectStore('frames', { keyPath: 'id' });
      d.createObjectStore('sessions', { keyPath: 'id' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => { dbp = null; reject(r.error); };
  }));
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const store = async (name, mode = 'readonly') => (await open()).transaction(name, mode).objectStore(name);
export const put = async (name, v) => req((await store(name, 'readwrite')).put(v));
export const get = async (name, k) => req((await store(name)).get(k));
export const del = async (name, k) => req((await store(name, 'readwrite')).delete(k));
export const all = async (name) => req((await store(name)).getAll());
export const count = async (name) => req((await store(name)).count());

// Events with start <= time <= end (ISO strings sort correctly). Newest first by default.
// Stops after `limit` matches and says whether more exist.
export async function range(start, end, { limit = Infinity, filter = null, newestFirst = true } = {}) {
  const idx = (await store('events')).index('time');
  return new Promise((resolve, reject) => {
    const out = [];
    const c = idx.openCursor(IDBKeyRange.bound(start, end), newestFirst ? 'prev' : 'next');
    c.onerror = () => reject(c.error);
    c.onsuccess = () => {
      const cur = c.result;
      if (!cur) return resolve({ list: out, more: false });
      if (!filter || filter(cur.value)) {
        if (out.length >= limit) return resolve({ list: out, more: true });
        out.push(cur.value);
      }
      cur.continue();
    };
  });
}
export async function deleteBefore(time) {
  const idx = (await store('events', 'readwrite')).index('time');
  return new Promise((resolve, reject) => {
    let n = 0;
    const c = idx.openCursor(IDBKeyRange.upperBound(time, true));
    c.onerror = () => reject(c.error);
    c.onsuccess = () => { const cur = c.result; if (!cur) return resolve(n); cur.delete(); n++; cur.continue(); };
  });
}
