// Live push for the web container: GET /api/stream (Server-Sent Events). Every open tab of a signed-in person
// keeps one connection; when a session is deleted or changed (renamed, shared/unshared, finished) the server
// tells exactly the connections whose person could read that session, so their tabs drop or refresh it at once.
//
//   const hub = createLiveHub({ log });
//   hub.open(res, actor, { roles }) → false when that person already has `maxPerActor` streams (caller answers 429).
//                                     roles: duties the stream's person holds now (ROLES: 'training-admin'), fixed per stream
//   hub.publish(type, data, rows)   → delivers to connections that can read ANY of `rows` ({ owner, visibility,
//                                     shared_groups }); compute rows BEFORE deleting (the row is gone afterwards)
//   hub.publishRole(type, data, role) → delivers only to connections opened with that role (training.changed goes to
//                                     training admins only; session audiences are untouched)
//   hub.closeFor(sub)               → ends that person's streams (they signed out)
//   hub.closeAll()                  → ends every stream (graceful shutdown: streams must not hold the drain open)
//
// A stream lives at most `maxAgeMs` (10 min): the server then ends it and the browser's EventSource reconnects, which
// goes through sign-in again. So a tab whose sign-in expired, or whose person left a security group or lost admin,
// stops hearing about sessions it can no longer read within that time (the person and groups are fixed per stream).
//
// Nothing about a session is sent to anyone who could not read it, so a stream never reveals that it exists.
// Messages carry only an event name and the session id. Heartbeat comments keep idle proxies (Envoy) from
// closing a quiet stream.
import { canReadSession, normalizeActor } from './sqlite-db.mjs';

const EVENT_NAME = /^[a-z][a-z.]{0,40}$/;
export const LOCAL_ACTOR = Object.freeze({ sub: 'local', name: '', holdingGroups: Object.freeze([]), admin: false });   // single-user modes
export const ROLES = Object.freeze(['training-admin']);

// Whom a stream is for. Multi-user modes (oidc, proxy): only a signed-in person; none = the route answers 401 (never the
// single-user owner, even if the sign-in gate in front of it ever changed). Single-user modes: the local owner.
export function liveActor(multiUser, actor) {
  if (!multiUser) return LOCAL_ACTOR;
  return actor && typeof actor.sub === 'string' && actor.sub ? actor : null;
}

export function createLiveHub({ maxPerActor = 6, heartbeatMs = 25_000, maxAgeMs = 10 * 60_000, headers = {}, log = null } = {}) {
  const conns = new Set();
  const perActor = new Map();          // sub -> number of open streams

  function drop(c) {
    if (!conns.delete(c)) return;
    clearInterval(c.timer); clearTimeout(c.life);
    const n = (perActor.get(c.actor.sub) ?? 1) - 1;
    if (n > 0) perActor.set(c.actor.sub, n); else perActor.delete(c.actor.sub);
  }
  function write(c, text) {
    try { c.res.write(text); } catch (e) { log?.debug?.('live stream write failed', { err: e }); drop(c); }
  }

  function open(res, actorIn, { roles = [] } = {}) {
    const actor = normalizeActor(actorIn);
    if ((perActor.get(actor.sub) ?? 0) >= maxPerActor) return false;
    res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.flushHeaders?.();
    const c = { res, actor, roles: new Set((Array.isArray(roles) ? roles : []).filter((r) => ROLES.includes(r))), timer: null, life: null };
    conns.add(c);
    perActor.set(actor.sub, (perActor.get(actor.sub) ?? 0) + 1);
    c.timer = setInterval(() => write(c, ': heartbeat\n\n'), heartbeatMs);
    c.timer.unref?.();
    c.life = setTimeout(() => end(c), maxAgeMs);                   // then the browser reconnects, signed in afresh
    c.life.unref?.();
    res.on('close', () => drop(c));
    write(c, 'retry: 3000\n: connected\n\n');
    return true;
  }

  function publish(type, data, rows) {
    if (!EVENT_NAME.test(type)) throw new TypeError('bad event name');
    const audience = (Array.isArray(rows) ? rows : [rows]).filter(Boolean);
    if (!audience.length) return 0;
    const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    let n = 0;
    for (const c of [...conns]) if (audience.some((row) => canReadSession(c.actor, row))) { write(c, msg); n++; }
    return n;
  }

  function publishRole(type, data, role) {
    if (!EVENT_NAME.test(type)) throw new TypeError('bad event name');
    if (!ROLES.includes(role)) return 0;
    const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    let n = 0;
    for (const c of [...conns]) if (c.roles.has(role)) { write(c, msg); n++; }
    return n;
  }

  function end(c) { drop(c); try { c.res.end(); } catch { /* already gone */ } }
  function closeFor(sub) {
    let n = 0;
    for (const c of [...conns]) if (c.actor.sub === sub) { end(c); n++; }
    return n;
  }
  function closeAll() { for (const c of [...conns]) end(c); }

  return { open, publish, publishRole, closeFor, closeAll, size: () => conns.size, countFor: (sub) => perActor.get(sub) ?? 0 };
}
