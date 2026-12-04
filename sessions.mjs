// Recording sessions: one pair of files per Start → Stop, in a folder next to the app:
//   sessions/2026-12-04_09-31-05_job-applications.json   (load / share / import)
//   sessions/2026-12-04_09-31-05_job-applications.txt    (plain text, one line per action)
//   sessions/2026-12-04_09-31-05.frames/                 (only if "Keep screenshots" was on)
// The id is the local start date-time; the optional name is in the file and its filename.
// Files hold the sanitised action list only (what the Actions tab shows: no screen text, password
// fields hidden), so they are reasonable to share. They are still personal: they say what you did.
import { readFile, writeFile, rename, readdir, unlink, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { validId, idFor, toText, sanitize, fileBase } from './session-format.mjs';
export * from './session-format.mjs';

export function createStore(dir) {
  const ensure = () => mkdir(dir, { recursive: true });
  const framesDir = (id) => path.join(dir, `${id}.frames`);     // saved screenshots for one session
  async function files() { await ensure(); return (await readdir(dir)).filter((f) => f.endsWith('.json') && validId(f.slice(0, -5).split('_').slice(0, 2).join('_'))); }
  const idOf = (f) => f.slice(0, -5).split('_').slice(0, 2).join('_');
  async function fileFor(id) { return (await files()).find((f) => idOf(f) === id) ?? null; }

  async function get(id) {
    if (!validId(id)) return null;
    const f = await fileFor(id);
    return f ? JSON.parse(await readFile(path.join(dir, f), 'utf8')) : null;
  }
  async function save(s) {
    await ensure();
    s.count = s.actions.length;
    s.saved_at = new Date().toISOString();
    const base = fileBase(s);
    const old = await fileFor(s.id);
    for (const [ext, body] of [['.json', JSON.stringify(s, null, 2)], ['.txt', toText(s)]]) {
      const p = path.join(dir, base + ext);
      await writeFile(p + '.tmp', body); await rename(p + '.tmp', p);
    }
    if (old && old !== base + '.json') {                 // renamed: drop the old pair
      await unlink(path.join(dir, old)).catch(() => {});
      await unlink(path.join(dir, old.slice(0, -5) + '.txt')).catch(() => {});
    }
    return s;
  }
  async function list() {
    const out = [];
    for (const f of await files()) {
      try {
        const s = JSON.parse(await readFile(path.join(dir, f), 'utf8'));
        const { actions, captures, ...meta } = s;
        out.push({ ...meta, count: actions?.length ?? 0, screenshot_count: captures?.length ?? 0, apps: [...new Set((actions ?? []).map((a) => a.app).filter(Boolean))].slice(0, 8),
          file: f, last_action: actions?.length ? actions[actions.length - 1].time : null });
      } catch { /* unreadable file: skip */ }
    }
    return out.sort((a, b) => (a.id < b.id ? 1 : -1));
  }
  async function remove(id) {
    const f = await fileFor(id);
    if (!f) return false;
    await unlink(path.join(dir, f)).catch(() => {});
    await unlink(path.join(dir, f.slice(0, -5) + '.txt')).catch(() => {});
    await rm(framesDir(id), { recursive: true, force: true }).catch(() => {});
    return true;
  }
  async function freeId(d) {
    const taken = new Set((await files()).map(idOf));
    const base = idFor(d);
    if (!taken.has(base)) return base;
    for (let i = 2; i < 1000; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
    throw new Error('too many sessions with the same start time');
  }
  async function importSession(raw) {
    const s = sanitize(raw);
    const id = await freeId(new Date(s.started_at));
    return save({ ...s, id, imported: true, imported_at: new Date().toISOString(), ended_at: s.ended_at ?? s.actions.at(-1)?.time ?? s.started_at });
  }
  // the session being recorded right now (survives a viewer restart)
  const curFile = path.join(dir, '.current');
  const getCurrent = () => readFile(curFile, 'utf8').then((s) => (validId(s.trim()) ? s.trim() : null)).catch(() => null);
  const setCurrent = async (id) => { await ensure(); if (id) await writeFile(curFile, id); else await unlink(curFile).catch(() => {}); };
  return { dir, get, save, list, remove, freeId, importSession, getCurrent, setCurrent, framesDir };
}
