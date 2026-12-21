// Retention sweeper for the web container: at start-up and every ~6 hours (an unref'd timer, stopped on shutdown).
//
//   import { createRetentionSweeper } from './retention.mjs';
//   const sweeper = createRetentionSweeper({ db, retention: cfg.retention, log, notify });
//   sweeper.start();  ...  sweeper.stop(); await sweeper.idle();
//
// Sessions: with RETENTION_SESSIONS_DAYS > 0, every session whose window ended (ended_at, else saved_at, else
// started_at) before the cutoff is hard-deleted through the SAME cascade as a person deleting it
// (store.deleteSession: SQLite rows, Object Storage copy in its virtual bucket), and notify('deleted', id, answer)
// pushes session.deleted to whoever could read it (web/live.mjs). A session its owner is still recording (or still
// finishing after Stop) is skipped. Every sweep also retries the Object Storage deletes not yet confirmed (any delete,
// a person's or the sweeper's: store.retrySessionDeletes, with backoff), so a deleted session's copy really goes.
// Training telemetry: a pluggable hook (setTrainingHook / the `training` option) gets { cutoffIso, framesCutoffIso, now }
// from RETENTION_TRAINING_DAYS / RETENTION_TRAINING_FRAMES_DAYS and answers { byVb: { <vbId>: { <what>: count } } }.
// Every deletion writes an audit line ({ event: 'audit', action, session, vb, counts }) and each sweep a summary with
// counts per virtual bucket. No session content is ever logged.
const DAY_MS = 864e5;
export const SWEEP_EVERY_MS = 6 * 3600_000;
export const SWEEP_BATCH = 50;              // expired sessions read per query
export const SWEEP_MAX = 5000;              // sessions looked at per sweep (the rest at the next one)
// one turn of the event loop: probes and requests are answered between two deletes
const yieldLoop = () => new Promise((r) => setImmediate(r));
export const RETENTION_ACTOR = Object.freeze({ sub: 'system:retention', name: 'Retention', holdingGroups: Object.freeze([]), admin: true });
const SILENT = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

export function createRetentionSweeper({ db, retention, log = SILENT, notify = null, training = null, now = () => Date.now(), everyMs = SWEEP_EVERY_MS, maxPerSweep = SWEEP_MAX } = {}) {
  if (!db || typeof db.forActor !== 'function' || typeof db.expiredSessions !== 'function') throw new TypeError('the retention sweeper needs the SQLite store');
  const r = { sessionsDays: 0, trainingDays: 730, trainingFramesDays: 180, ...(retention ?? {}) };
  let trainingHook = typeof training === 'function' ? training : null;
  let running = null, timer = null;

  async function sweepSessions(nowMs) {
    const out = { deleted: 0, skipped: 0, failed: 0, byVb: {} };
    if (!(r.sessionsDays > 0)) return out;
    const cutoffIso = new Date(nowMs - r.sessionsDays * DAY_MS).toISOString();
    const system = db.forActor(RETENTION_ACTOR);
    // in batches by id (a skipped or failed one isn't read again this sweep), at most maxPerSweep, yielding after each
    // session so a big first sweep never holds the event loop (a blocked /healthz gets the pod killed and the sweep restarts)
    let after = '', seen = 0;
    for (;;) {
      const batch = db.expiredSessions(cutoffIso, { limit: Math.min(SWEEP_BATCH, maxPerSweep - seen), after });
      for (const { id, vb } of batch) {
        seen++; after = id;
        try {
          const res = await system.deleteSession(id);
          if (!res) continue;                                                 // gone meanwhile
          const v = res.vb ?? vb ?? 'personal';
          const counts = { events: Number(res.counts?.events) || 0, frames: Number(res.counts?.frames) || 0 };
          out.deleted++;
          const per = (out.byVb[v] ??= { sessions: 0, events: 0, frames: 0 });
          per.sessions++; per.events += counts.events; per.frames += counts.frames;
          log.info('audit', { event: 'audit', action: 'session.retention_delete', actor: RETENTION_ACTOR.sub, session: id, vb: v, counts });
          try { notify?.('deleted', id, res); } catch (e) { log.warn('retention: the delete notice failed', { session: id, err: e?.message }); }
        } catch (e) {
          if (e?.status === 409) { out.skipped++; continue; }                 // its owner is still recording it
          out.failed++;
          log.warn('retention: a session could not be deleted (retried at the next sweep)', { session: id, err: e?.message });
        } finally { await yieldLoop(); }
      }
      if (batch.length < SWEEP_BATCH || seen >= maxPerSweep) break;
    }
    log.info('audit', { event: 'audit', action: 'retention.sweep', scope: 'sessions', actor: RETENTION_ACTOR.sub, days: r.sessionsDays, cutoff: cutoffIso,
      deleted: out.deleted, skipped: out.skipped, failed: out.failed, by_vb: out.byVb });
    return out;
  }

  async function sweepTraining(nowMs) {
    if (!trainingHook) return null;
    const cutoffIso = new Date(nowMs - r.trainingDays * DAY_MS).toISOString();
    const framesCutoffIso = new Date(nowMs - r.trainingFramesDays * DAY_MS).toISOString();
    try {
      const res = await trainingHook({ cutoffIso, framesCutoffIso, now: nowMs });
      if (res === null) return null;                          // the hook had nothing to sweep (no training data held)
      const byVb = res && typeof res.byVb === 'object' && res.byVb ? res.byVb : {};
      log.info('audit', { event: 'audit', action: 'retention.sweep', scope: 'training', actor: RETENTION_ACTOR.sub, days: r.trainingDays, frames_days: r.trainingFramesDays,
        cutoff: cutoffIso, frames_cutoff: framesCutoffIso, by_vb: byVb });
      return res ?? null;
    } catch (e) {
      log.warn('retention: the training telemetry sweep failed (retried at the next sweep)', { err: e?.message });
      return null;
    }
  }

  // One sweep (overlapping calls share the one that is running). Never throws.
  // at: the time to sweep as of (ms; default the sweeper's clock): tests and diagnostics only, never from a request.
  function sweep({ now: at } = {}) {
    running ??= (async () => {
      const nowMs = Number.isFinite(at) ? at : now();
      let sessions = { deleted: 0, skipped: 0, failed: 0, byVb: {} };
      try { sessions = await sweepSessions(nowMs); } catch (e) { log.warn('retention: the session sweep failed (retried at the next sweep)', { err: e?.message }); }
      let deletes = null;
      if (typeof db.retrySessionDeletes === 'function') {
        try { deletes = await db.retrySessionDeletes({ now: nowMs }); } catch (e) { log.warn('retention: retrying object storage deletes failed (retried at the next sweep)', { err: e?.message }); }
      }
      const trainingResult = await sweepTraining(nowMs);
      return { sessions, deletes, training: trainingResult };
    })().finally(() => { running = null; });
    return running;
  }

  return {
    sweep,
    // sweep now, then every `everyMs` (unref'd: it never keeps the process alive). Returns the timer.
    start() {
      if (!timer) { timer = setInterval(() => { sweep(); }, everyMs); timer.unref?.(); }
      sweep();
      return timer;
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
    idle: () => running ?? Promise.resolve(null),
    setTrainingHook(fn) { trainingHook = typeof fn === 'function' ? fn : null; },
    get timer() { return timer; },
  };
}
