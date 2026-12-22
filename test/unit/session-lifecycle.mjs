// Session lifecycle: strict single-session data, hard delete cascade, live push to every tab.
//   node test/unit/session-lifecycle.mjs
// (a) web/sqlite-db.mjs deleteSession(): removes exactly the owner's rows in the session's window (events incl. screen
//     rows, frames, session_frames, the session), never another user's overlapping events, nothing outside the window,
//     nothing for an imported session's window; 403 read-only / 404 unreadable / 409 still recording; Object Storage
//     delete queued.
// (b) web/live.mjs: audience (owner, shared-group member, admin; never an unrelated user), per-person cap, heartbeat,
//     clean-up on disconnect, closeAll.
// (c) ask-agent.mjs sessionSource(): Ask AI about an open session sees only that session.
// (d) web/server.mjs end to end (proxy and none sign-in): GET /api/stream (event-stream, no-store, 401 without sign-in,
//     429 over the cap), session.deleted / session.changed only to readers, audit log line without content, 409 while
//     recording, strict per-session routes (frames, /api/actions?session=, /api/feed refuses session=), Ask scope,
//     streams closed by graceful shutdown.
// (e) [C3] delete right after Stop: 409 "this session is still being finished" while the recorder drains (owner, admin,
//     retention), activity recorded into a deleted window afterwards is dropped.
// (f) races: Start / Stop serialised per person (Stop + Stop finishes once; Stop racing Start keeps the new recording),
//     the stale-share watchdog never overlaps itself, and one session lock + build map shared by every person's
//     runtime (an admin's rename during the owner's refresh / build is kept; an admin's build doesn't start a second).
// Prints PASS/FAIL lines (counted by test/run.mjs); exit code 1 if anything failed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { openDb } from '../../web/sqlite-db.mjs';
import { createLiveHub, liveActor, LOCAL_ACTOR } from '../../web/live.mjs';
import crypto from 'node:crypto';
import { startMockIdp } from '../lib/mock-idp.mjs';
import { loadConfig } from '../../web/config.mjs';
import { startServer } from '../../web/server.mjs';
import { sessionSource, createAskAgent } from '../../ask-agent.mjs';
import { STATE_DEFAULTS, createEventApi } from '../../event-api.mjs';
import { createAiService, createSessionShared } from '../../ai-service.mjs';
import { startMockS3 } from '../lib/mock-s3.mjs';
import { freePort } from '../lib/server.mjs';

let failed = 0;
const ok = (c, m) => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'al-lifecycle-'));
const cleanups = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };
const iso = (ms) => new Date(ms).toISOString();
const jpeg = (tag) => new Blob([Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(tag)])], { type: 'image/jpeg' });

try {
  // ======================================================================= (a) delete cascade in the store
  {
    const deletes = [];
    const fakeS3 = { saveSession: async () => {}, deleteSession: async (owner, id, frames) => { deletes.push({ owner, id, frames }); }, loadFrame: async () => null };
    const db = openDb(path.join(TMP, 'a.sqlite'), { s3: fakeS3 });
    cleanups.push(() => db.close());
    const ALICE = { sub: 'alice', name: 'Alice', holdingGroups: ['al-holding-alpha'], admin: false };
    const BOB = { sub: 'bob', name: 'Bob', holdingGroups: ['al-holding-alpha'], admin: false };
    const CHARLIE = { sub: 'charlie', name: 'Charlie', holdingGroups: ['al-holding-beta'], admin: false };
    const ADMIN = { sub: 'auditor', name: 'Auditor', holdingGroups: [], admin: true };
    const a = db.forActor(ALICE), b = db.forActor(BOB), c = db.forActor(CHARLIE), adm = db.forActor(ADMIN);
    const T0 = Date.parse('2026-12-01T01:00:00.000Z');
    // Alice: before, inside (incl. two screen rows with frames) and after the session's window
    await a.put('events', { id: 'a-before', time: iso(T0 - 60_000), app: 'Chrome', action: 'click', element: 'before' });
    await a.put('events', { id: 'a-in-1', time: iso(T0 + 1_000), app: 'Chrome', action: 'click', element: 'inside' });
    await a.put('frames', { id: 9001, time: iso(T0 + 2_000), blob: jpeg('A1') });
    await a.put('events', { id: 'a-in-2', time: iso(T0 + 2_000), app: 'Chrome', kind: 'screen', text: 'secret on screen', frame: 9001 });
    await a.put('frames', { id: 9002, time: iso(T0 + 3_000), blob: jpeg('A2') });
    await a.put('events', { id: 'a-in-3', time: iso(T0 + 3_000), app: 'Chrome', kind: 'screen', text: 'unsaved picture row', frame: 9002 });
    await a.put('events', { id: 'a-after', time: iso(T0 + 120_000), app: 'Chrome', action: 'click', element: 'after' });
    // Bob's own activity overlaps Alice's window exactly
    await b.put('events', { id: 'b-in', time: iso(T0 + 1_500), app: 'Edge', action: 'click', element: 'bob inside' });
    await b.put('frames', { id: 9101, time: iso(T0 + 1_500), blob: jpeg('B1') });
    await b.put('events', { id: 'b-in-screen', time: iso(T0 + 1_600), app: 'Edge', kind: 'screen', text: 'bob screen', frame: 9101 });
    const SA = { format: 'activity-log-session', version: 2, id: '2026-12-01_1200', name: 'Alice case', started_at: iso(T0), ended_at: iso(T0 + 60_000), screenshots: true,
      actions: [{ time: iso(T0 + 1_000), app: 'Chrome', action: 'clicked', summary: 'Clicked inside' }],
      captures: [{ time: iso(T0 + 2_000), app: 'Chrome', frame: 9001, file: '9001.jpg', text: 'secret on screen' }] };
    await a.put('sessions', SA);
    await a.updateSharing(SA.id, ['al-holding-alpha']);
    await db.flushS3();

    ok(await rejects(b.deleteSession(SA.id)).then((e) => e?.status === 403), 'delete: a shared-group member (read-only) gets 403');
    ok(await c.deleteSession(SA.id) === undefined, 'delete: someone it is not shared with gets nothing (404, no hint it exists)');
    ok(!!(await a.get('sessions', SA.id)), 'delete: refused attempts change nothing');
    // still recording: the owner's recording state names it
    db.forActor(ALICE).setState(STATE_DEFAULTS, { recording: true, current: SA.id });
    ok(await rejects(adm.deleteSession(SA.id)).then((e) => e?.status === 409), 'delete: 409 while the owner is still recording it (even for an admin)');
    db.forActor(ALICE).setState(STATE_DEFAULTS, { recording: false, current: null });

    const r = await a.deleteSession(SA.id);
    const ids = async (v) => (await v.all('events')).map((e) => e.id).sort();
    ok(r && r.counts.events === 3 && r.counts.frames === 2, `delete: counts the owner's rows it removed (${JSON.stringify(r?.counts)})`);
    ok(JSON.stringify(await ids(a)) === JSON.stringify(['a-after', 'a-before']), 'delete: the owner\'s events in the window (incl. screen rows) are gone; before/after stay');
    ok(JSON.stringify(await ids(b)) === JSON.stringify(['b-in', 'b-in-screen']), 'delete: another user\'s events overlapping the window stay');
    ok(!(await a.get('frames', 9001)) && !(await a.get('frames', 9002)), 'delete: the session\'s saved frame and the window\'s screen-row frame are gone');
    ok(!!(await b.get('frames', 9101)), 'delete: another user\'s frame in the window stays');
    ok(await a.get('sessions', SA.id) === undefined && await adm.get('sessions', SA.id) === undefined, 'delete: the session row is gone for everyone');
    ok(r.audience?.owner === 'alice' && r.audience.visibility === 'group' && r.audience.shared_groups.join() === 'al-holding-alpha',
      'delete: answers who could read it (owner, visibility, groups), taken before the row went');
    ok(!JSON.stringify(r).includes('secret on screen') && !JSON.stringify(r).includes('Alice case'), 'delete: the answer carries no session content');
    await db.flushS3();
    ok(deletes.length === 1 && deletes[0].owner === 'alice' && deletes[0].id === SA.id && deletes[0].frames.includes(9001), 'delete: the Object Storage copy is queued for deletion (owner folder, its frames)');
    ok(await a.deleteSession(SA.id) === undefined, 'delete: deleting again finds nothing (404)');
    // [C3] activity stamped inside the deleted window that arrives afterwards (a screen reader still reading the last
    // pictures) is dropped: nothing of the deleted session comes back. Outside the window, and other people's, is kept.
    await a.put('events', { id: 'a-late', time: iso(T0 + 4_000), app: 'Chrome', action: 'click', element: 'read after the delete' });
    await a.put('events', { id: 'a-next', time: iso(T0 + 61_000), app: 'Chrome', action: 'click', element: 'the next recording' });
    await b.put('events', { id: 'b-late', time: iso(T0 + 4_000), app: 'Edge', action: 'click', element: 'bob' });
    ok(!(await ids(a)).includes('a-late') && (await ids(a)).includes('a-next') && (await ids(b)).includes('b-late'),
      '[C3] delete: the owner\'s activity recorded into the deleted window afterwards is dropped; after the window and other people\'s is kept');
    await b.del('events', 'b-late'); await a.del('events', 'a-next');            // (the checks below count the rows as they were)
    // [C3] while its owner's runtime is still finishing it after Stop, nobody can delete it (the owner, an admin, retention)
    const SF = { format: 'activity-log-session', version: 2, id: '2026-12-01_1205', name: 'Finishing', started_at: iso(T0 + 400_000), ended_at: iso(T0 + 460_000), actions: [] };
    await a.put('sessions', SF);
    db.setFinishingCheck((owner, id) => owner === 'alice' && id === SF.id);
    const fin = await rejects(adm.deleteSession(SF.id));
    ok(fin?.status === 409 && fin.message === 'this session is still being finished' && !!(await a.get('sessions', SF.id)), '[C3] delete: 409 "still being finished" while its owner\'s runtime finishes it (even for an admin)');
    db.setFinishingCheck(null);
    ok((await a.deleteSession(SF.id))?.counts, '[C3] delete: once finished it deletes');

    // an imported session: nobody's live activity belongs to it, even inside its window
    await a.put('events', { id: 'a-live', time: iso(T0 + 200_000), app: 'Chrome', action: 'click', element: 'live' });
    const IMP = { format: 'activity-log-session', version: 2, id: '2026-12-01_1203', name: 'Imported', imported: true, started_at: iso(T0 + 190_000), ended_at: iso(T0 + 210_000), actions: [] };
    await a.put('sessions', IMP);
    const ri = await a.deleteSession(IMP.id);
    ok(ri?.counts.events === 0 && (await ids(a)).includes('a-live'), 'delete: an imported session takes none of the owner\'s live activity in its window');

    // an admin deletes Bob's session: Bob's rows go, the admin's own overlapping rows stay
    await adm.put('events', { id: 'adm-in', time: iso(T0 + 1_700), app: 'Admin', action: 'click' });
    const SB = { format: 'activity-log-session', version: 2, id: '2026-12-01_1201', name: 'Bob case', started_at: iso(T0), ended_at: iso(T0 + 60_000), actions: [] };
    await b.put('sessions', SB);
    const rb = await adm.deleteSession(SB.id);
    ok(rb?.counts.events === 2 && (await ids(b)).length === 0 && (await ids(adm)).includes('adm-in'), 'delete by an admin: the owner\'s rows go, never the admin\'s own');

    // single-user store (none/basic): the same cascade, owner "local"
    const one = openDb(path.join(TMP, 'one.sqlite'));
    cleanups.push(() => one.close());
    await one.put('events', { id: 'l-in', time: iso(T0 + 1_000), app: 'Chrome', action: 'click' });
    await one.put('events', { id: 'l-out', time: iso(T0 + 120_000), app: 'Chrome', action: 'click' });
    await one.put('sessions', { ...SA, id: 'local-1', captures: [] });
    const rl = await one.deleteSession('local-1');
    ok(rl?.counts.events === 1 && (await one.all('events')).map((e) => e.id).join() === 'l-out' && rl.audience.owner === 'local', 'single-user store: same cascade, audience is the local owner');
  }

  // ======================================================================= (b) live hub
  {
    const fakeRes = () => {
      const r = new EventEmitter();
      Object.assign(r, { chunks: [], status: null, headers: null, ended: false,
        writeHead(s, h) { this.status = s; this.headers = h; }, write(t) { this.chunks.push(String(t)); return true; }, end() { this.ended = true; this.emit('close'); } });
      r.text = () => r.chunks.join('');
      return r;
    };
    const hub = createLiveHub({ maxPerActor: 3, heartbeatMs: 30 });
    const alice = fakeRes(), bob = fakeRes(), charlie = fakeRes(), admin = fakeRes();
    hub.open(alice, { sub: 'alice', holdingGroups: ['al-holding-alpha'] });
    hub.open(bob, { sub: 'bob', holdingGroups: ['al-holding-alpha'] });
    hub.open(charlie, { sub: 'charlie', holdingGroups: ['al-holding-beta'] });
    hub.open(admin, { sub: 'auditor', admin: true });
    ok(alice.status === 200 && alice.headers['Content-Type'].startsWith('text/event-stream') && alice.headers['Cache-Control'] === 'no-store', 'hub: answers text/event-stream with Cache-Control no-store');
    const row = { owner: 'alice', visibility: 'group', shared_groups: ['al-holding-alpha'] };
    const n = hub.publish('session.deleted', { id: 'S1' }, row);
    const got = (r) => /event: session\.deleted\ndata: \{"id":"S1"\}/.test(r.text());
    ok(n === 3 && got(alice) && got(bob) && got(admin), 'hub audience: owner, shared-group member and admin receive session.deleted');
    ok(!/S1/.test(charlie.text()), 'hub audience: an unrelated user receives nothing about it');
    hub.publish('session.changed', { id: 'S2' }, { owner: 'alice', visibility: 'private', shared_groups: [] });
    ok(/S2/.test(alice.text()) && !/S2/.test(bob.text()) && /S2/.test(admin.text()), 'hub audience: a private session reaches only its owner (and admins)');
    hub.publish('session.changed', { id: 'S3' }, [{ owner: 'alice', visibility: 'group', shared_groups: ['al-holding-alpha'] }, { owner: 'alice', visibility: 'private', shared_groups: [] }]);
    ok(/S3/.test(bob.text()), 'hub audience: unsharing still tells those who could read it before (they then lose it)');
    ok(hub.open(fakeRes(), { sub: 'alice' }) && hub.open(fakeRes(), { sub: 'alice' }) && !hub.open(fakeRes(), { sub: 'alice' }) && hub.countFor('alice') === 3,
      'hub cap: a person\'s streams beyond the cap are refused (caller answers 429)');
    await sleep(80);
    ok(/: heartbeat\n\n/.test(bob.text()), 'hub heartbeat: idle streams get a comment line');
    const before = hub.size();
    bob.emit('close');
    ok(hub.size() === before - 1 && hub.countFor('bob') === 0, 'hub: a closed connection is dropped (and its count freed)');
    const len = bob.chunks.length; await sleep(80);
    ok(bob.chunks.length === len, 'hub: no heartbeat is written after the connection closed');
    // sign-out: closeFor(sub) ends that person's streams only
    const a2 = fakeRes(), a3 = fakeRes(), c2 = fakeRes();
    const hub2 = createLiveHub({ maxPerActor: 6, heartbeatMs: 10_000 });
    hub2.open(a2, { sub: 'alice' }); hub2.open(a3, { sub: 'alice' }); hub2.open(c2, { sub: 'charlie' });
    const closed = hub2.closeFor('alice');
    ok(closed === 2 && a2.ended && a3.ended && !c2.ended && hub2.size() === 1 && hub2.countFor('alice') === 0, 'hub closeFor(sub): sign-out ends that person\'s streams only');
    hub2.closeAll();
    // a stream lives at most maxAgeMs: then it ends (the browser reconnects and is signed in and checked again)
    const old = fakeRes();
    const hub3 = createLiveHub({ maxPerActor: 6, heartbeatMs: 10_000, maxAgeMs: 60 });
    hub3.open(old, { sub: 'bob', holdingGroups: ['al-holding-alpha'] });
    await sleep(150);
    ok(old.ended && hub3.size() === 0 && hub3.countFor('bob') === 0, 'hub maxAgeMs: a stream is ended after its maximum lifetime (and its place freed)');
    // who a stream is for: in multi-user modes only a signed-in person, never the single-user owner
    ok(liveActor(true, null) === null && liveActor(true, undefined) === null && liveActor(true, { sub: '' }) === null,
      'liveActor: multi-user mode without a signed-in person → none (the route answers 401, never the local owner)');
    ok(liveActor(true, { sub: 'alice' })?.sub === 'alice' && liveActor(false, null) === LOCAL_ACTOR && liveActor(false, { sub: 'alice' }) === LOCAL_ACTOR,
      'liveActor: the signed-in person in multi-user modes; the local owner only in single-user modes');
    hub.closeAll();
    ok(hub.size() === 0 && alice.ended && admin.ended, 'hub closeAll: every stream is ended (graceful shutdown)');
    ok(!!(await rejects(Promise.resolve().then(() => hub.publish('bad name\n', {}, row)))), 'hub: event names are validated');
  }

  // ======================================================================= (c) Ask AI about one session
  {
    const s = { id: 'S', name: 'Case', started_at: '2026-12-01T01:00:00.000Z', ended_at: '2026-12-01T02:00:00.000Z',
      actions: [{ time: '2026-12-01T01:05:00.000Z', app: 'Chrome', action: 'clicked', summary: 'Clicked Send' }],
      captures: [{ time: '2026-12-01T01:06:00.000Z', app: 'Chrome', text: 'invoice 4471 overdue', frame: 1 }],
      people: [{ id: 'p1', name: 'Bob Smith', identities: [{ platform: 'facebook.com' }] }], engagements: [{ time: '2026-12-01T01:07:00.000Z', platform: 'facebook.com', kind: 'message_sent', person: 'p1' }] };
    const src = sessionSource(s);
    const acts = await src.actions({ minutes_ago: 5 });
    ok(acts.count === 1 && /Clicked Send/.test(acts.actions[0]), 'sessionSource: actions are the session\'s own, whatever minutes_ago says');
    const hits = await src.screenText({ query: 'invoice' });
    ok(hits.hits.length === 1 && /4471/.test(hits.hits[0].text) && (await src.screenText({ query: 'nothing-like-this' })).hits.length === 0, 'sessionSource: screen text comes from the session\'s saved captures');
    ok((await src.engagements({})).engagements.length === 1, 'sessionSource: engagements are the session\'s own');
    const seen = [];
    const ai = { model: 'm', chat: async (messages) => {
      seen.push(messages);
      if (seen.length === 1) return { choices: [{ message: { content: '', tool_calls: [{ id: 't', function: { name: 'my_actions', arguments: '{}' } }] } }] };
      return { choices: [{ message: { content: 'done' } }] };
    } };
    const out = [];
    await createAskAgent({ ai, source: src, scope: 'Only the saved session “Case”.' }).ask('what did I do?', (o) => out.push(o));
    ok(/Only the saved session “Case”/.test(seen[0][0].content) && JSON.stringify(seen[1]).includes('Clicked Send') && out.some((o) => o.answer === 'done'),
      'Ask agent: the session scope is in the system prompt and the tools answer from it');
  }

  // ======================================================================= (d) end to end
    const memLog = () => {
    const lines = [];
    const lg = Object.fromEntries(['debug', 'info', 'warn', 'error', 'log'].map((k) => [k, (m, f) => lines.push({ level: k, msg: m, ...(f ?? {}) })]));
    lg.child = () => lg;
    return { lg, lines };
  };
  const call = async (port, p, opts = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, opts);
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch {}
    return { status: r.status, j, text, headers: r.headers };
  };
  // an SSE client on node:http: collects the raw stream
  const stream = (port, headers) => new Promise((resolve) => {
    const s = { text: '', status: 0, headers: {}, closed: false };
    const req = http.get({ host: '127.0.0.1', port, path: '/api/stream', headers: { accept: 'text/event-stream', ...headers } }, (res) => {
      s.status = res.statusCode; s.headers = res.headers;
      res.setEncoding('utf8');
      res.on('data', (d) => { s.text += d; });
      res.on('end', () => { s.closed = true; });
      res.on('close', () => { s.closed = true; });
      resolve(s);
    });
    req.on('error', () => { s.closed = true; resolve(s); });
    s.close = () => req.destroy();
  });
  const until = async (fn, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(25); } return false; };

  // ---- [C3] Delete right after Stop: refused (409) while the session is still being finished
  {
    // event-api.mjs on the SQLite store, with a recorder whose drain (the screen reader's last pictures) takes a while
    const store = openDb(path.join(TMP, 'finishing.sqlite'));
    cleanups.push(() => store.close());
    let releaseDrain;
    const drained = new Promise((r) => { releaseDrain = r; });
    const st = { get: async () => store.getState(STATE_DEFAULTS), set: async (x) => store.setState(STATE_DEFAULTS, x) };
    const ev = createEventApi({ db: store, state: st, flavour: 'web', kv: store.kv, log: { debug() {}, info() {}, warn() {}, error() {} }, featureOpts: () => ({ screenReader: true }),
      recorder: { name: 'web-container', async started() {}, async stopped() {}, async restarted() {}, async windows() { return []; }, async storage() { return { kind: 'server', label: 't', usage: 0 }; },
        sharing: () => true, reader: () => ({ queued: 2 }), drain: () => drained } });
    store.setFinishingCheck((owner, id) => ev.isFinishing(id));
    const post = (p, b) => ev.api(new Request(`http://local${p}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sp-viewer': '1' }, body: JSON.stringify(b) }));
    await post('/api/recording', { action: 'start', name: 'Quick one' });
    const fid = (await st.get()).current;
    await store.put('events', { id: 'fin-1', time: new Date().toISOString(), app: 'Chrome', action: 'click', element: 'x' });
    await post('/api/recording', { action: 'stop' });
    const proc = (await (await ev.api(new Request('http://local/api/status'))).json()).processing;
    const d1 = await ev.api(new Request(`http://local/api/sessions/${fid}`, { method: 'DELETE', headers: { 'x-sp-viewer': '1' } }));
    const b1 = await d1.json();
    ok(d1.status === 409 && b1.error === 'this session is still being finished' && Array.isArray(proc) && proc.some((p) => p.id === fid),
      `[C3] DELETE right after Stop (still being finished, shown as processing) → 409 "${b1.error}"`);
    ok(!!(await store.get('sessions', fid)) && (await store.all('events')).some((e) => e.id === 'fin-1'), '[C3] the refused delete changed nothing');
    releaseDrain();
    await ev.finished();
    const d2 = await ev.api(new Request(`http://local/api/sessions/${fid}`, { method: 'DELETE', headers: { 'x-sp-viewer': '1' } }));
    ok(d2.status === 200 && !(await store.get('sessions', fid)) && !(await store.all('events')).some((e) => e.id === 'fin-1'), '[C3] once finished, DELETE → 200 and its activity goes');
  }

  // ---- [C3] end to end: the screen reader is still reading the last pictures after Stop (a slow AI model); the owner
  //      and an admin are both refused until it is done; then the delete leaves nothing of the session behind
  {
    let releaseLook;
    const lookGate = new Promise((r) => { releaseLook = r; });
    let looks = 0;
    const ai = http.createServer(async (rq, rs) => {
      const send = (b) => { rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(b)); };
      if (rq.url === '/v1/models') return send({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] });
      let b = ''; for await (const x of rq) b += x;
      const sys = JSON.parse(b).messages.find((m) => m.role === 'system')?.content ?? '';
      const answer = (o) => send({ choices: [{ message: { role: 'assistant', content: JSON.stringify(o) } }] });
      if (/^You watch screenshots/.test(sys)) { looks++; await lookGate; return answer({ app: 'Chrome', window: 'Late page', confidence: 0.9, actions: [{ type: 'click', target: 'Late button' }] }); }
      answer({});
    });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => ai.close(r)));
    const cfg = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'fin-')), AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn',
      AI_BASE_URL: `http://127.0.0.1:${ai.address().port}/v1`, AI_MODEL: 'fake-model', AI_VISION_MODEL: 'fake-model', TRAINING_ENABLED: '0',
      OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', SECURITY_GROUP_PREFIX: 'al-holding-', OIDC_ADMIN_GROUPS: 'al-admins' });
    const { lg } = memLog();
    const srv = await startServer(cfg, { log: lg, drainDelayMs: 0 });
    cleanups.push(() => srv.shutdown('test').catch(() => {}));
    const as = (sub, groups) => ({ host: `localhost:${srv.port}`, 'x-sp-viewer': '1', 'x-forwarded-user': sub, 'x-forwarded-groups': groups });
    const ALICE = as('alice', 'al-users'), ADMIN = as('audit-admin', 'al-users,al-admins');
    const J = (h) => ({ ...h, 'content-type': 'application/json' });
    const pic = (t) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(t)]);
    await call(srv.port, '/api/recording', { method: 'POST', headers: J(ALICE), body: JSON.stringify({ action: 'start', name: 'Read slowly' }) });
    const id = (await call(srv.port, '/api/status', { headers: ALICE })).j.session.id;
    await call(srv.port, '/api/capture', { method: 'POST', headers: { ...ALICE, 'content-type': 'image/jpeg', 'x-al-title': 'Page' }, body: pic('P1') });
    await call(srv.port, '/api/recording', { method: 'POST', headers: J(ALICE), body: JSON.stringify({ action: 'stop' }) });
    ok(await until(() => looks >= 1, 5000), '[C3] e2e: after Stop the screen reader is still reading the last picture');
    const byOwner = await call(srv.port, `/api/sessions/${id}`, { method: 'DELETE', headers: ALICE });
    const byAdmin = await call(srv.port, `/api/sessions/${id}`, { method: 'DELETE', headers: ADMIN });
    ok(byOwner.status === 409 && byOwner.j?.error === 'this session is still being finished' && byAdmin.status === 409 && byAdmin.j?.error === 'this session is still being finished',
      `[C3] e2e: DELETE while it is being finished → 409 for the owner and for an admin (${byOwner.status}, ${byAdmin.status})`);
    ok((await call(srv.port, `/api/sessions/${id}`, { headers: ALICE })).status === 200, '[C3] e2e: the session is still there');
    releaseLook();
    await srv.runtimeOf('alice').finished();
    const del = await call(srv.port, `/api/sessions/${id}`, { method: 'DELETE', headers: ALICE });
    const s0 = (await call(srv.port, '/api/sessions', { headers: ALICE })).j?.sessions ?? [];
    const feed = (await call(srv.port, '/api/feed?start=2000-01-01T00:00:00Z&limit=500', { headers: ALICE })).j ?? [];
    ok(del.status === 200 && !s0.some((x) => x.id === id) && !feed.some((e) => e.element === 'Late button' || e.window === 'Late page' || e.window === 'Page'),
      `[C3] e2e: once finished the delete succeeds and none of what the reader read is left (${feed.length} events)`);
    await srv.shutdown('test');
  }

  // ---- proxy sign-in (multi-user)
  {
    const { lg, lines } = memLog();
    const cfg = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'srv-')), AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'debug', AI_VISION: '0',
      OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', SECURITY_GROUP_PREFIX: 'al-holding-', OIDC_ADMIN_GROUPS: 'al-admins', AL_SHUTDOWN_GRACE_MS: '20000' });
    const srv = await startServer(cfg, { log: lg, drainDelayMs: 0 });
    let stopped = false;
    cleanups.push(() => (stopped ? null : srv.shutdown('test').catch(() => {})));
    const as = (sub, groups) => ({ host: `localhost:${srv.port}`, 'x-sp-viewer': '1', 'x-forwarded-user': sub, 'x-forwarded-groups': groups });
    const ALICE = as('alice', 'al-users,All-Staff,al-holding-alpha'), BOB = as('bob', 'al-users,al-holding-alpha');
    const CHARLIE = as('charlie', 'al-users,al-holding-beta'), ADMIN = as('audit-admin', 'al-users,al-admins');
    const J = (h) => ({ ...h, 'content-type': 'application/json' });

    let r = await call(srv.port, '/api/stream', { headers: { host: `localhost:${srv.port}` } });
    ok(r.status === 401, 'GET /api/stream: not signed in → 401');
    const srvSrc = fs.readFileSync(new URL('../../web/server.mjs', import.meta.url), 'utf8');
    ok(/const liveFor = liveActor\(multiUser, actorOf\(seen\.who\)\);\s*\n\s*if \(!liveFor\) return send\(res, 401, '\{"error":"not signed in"\}'\);/.test(srvSrc) && !/actorOf\(seen\.who\) \?\? LOCAL_ACTOR/.test(srvSrc),
      'GET /api/stream: the route itself answers 401 without a signed-in person in multi-user modes (no fallback to the local owner)');
    r = await call(srv.port, '/api/stream', { method: 'POST', headers: ALICE });
    ok(r.status === 405, 'POST /api/stream → 405');
    const sA = await stream(srv.port, ALICE), sB = await stream(srv.port, BOB), sC = await stream(srv.port, CHARLIE), sAdm = await stream(srv.port, ADMIN);
    ok(sA.status === 200 && /^text\/event-stream/.test(sA.headers['content-type']) && sA.headers['cache-control'] === 'no-store' && !!sA.headers['x-request-id'],
      'GET /api/stream: 200 text/event-stream, Cache-Control no-store, with a request id');
    ok(await until(() => /: connected/.test(sA.text)), 'GET /api/stream: the stream opens with a comment straight away (no buffering)');

    // Alice records a session with a kept screenshot, then a second one right after
    await call(srv.port, '/api/recording', { method: 'POST', headers: J(ALICE), body: JSON.stringify({ action: 'start', name: 'Alice Case', screenshots: true }) });
    const pic = (t) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(t)]);
    await call(srv.port, '/api/capture', { method: 'POST', headers: { ...ALICE, 'content-type': 'image/jpeg', 'x-al-title': 'Alice%20Window' }, body: pic('A1') });
    await call(srv.port, '/api/recording', { method: 'POST', headers: J(BOB), body: JSON.stringify({ action: 'start', name: 'Bob Case' }) });
    await call(srv.port, '/api/capture', { method: 'POST', headers: { ...BOB, 'content-type': 'image/jpeg', 'x-al-title': 'Bob%20Window' }, body: pic('B1') });
    await call(srv.port, '/api/recording', { method: 'POST', headers: J(BOB), body: JSON.stringify({ action: 'stop' }) });
    const idA = (await call(srv.port, '/api/status', { headers: ALICE })).j.session.id;
    r = await call(srv.port, `/api/sessions/${idA}`, { method: 'DELETE', headers: ALICE });
    ok(r.status === 409, 'DELETE while recording → 409');
    await call(srv.port, '/api/recording', { method: 'POST', headers: J(ALICE), body: JSON.stringify({ action: 'stop' }) });
    ok(await until(() => new RegExp(`event: session\\.changed\\ndata: \\{"id":"${idA}"\\}`).test(sA.text)), 'Stop: the owner\'s stream hears session.changed (finished)');
    const exact = (id) => `"id":"${id}"`;
    ok(!sB.text.includes(exact(idA)) && !sC.text.includes(exact(idA)), 'a private session\'s changes reach nobody else');
    await sleep(1100);                                                            // the next session gets another id (ids are start times)
    await call(srv.port, '/api/recording', { method: 'POST', headers: J(ALICE), body: JSON.stringify({ action: 'start', name: 'Alice Second', screenshots: true }) });
    await call(srv.port, '/api/capture', { method: 'POST', headers: { ...ALICE, 'content-type': 'image/jpeg', 'x-al-title': 'Second%20Window' }, body: pic('A2') });
    const idA2 = (await call(srv.port, '/api/status', { headers: ALICE })).j.session.id;
    await call(srv.port, '/api/recording', { method: 'POST', headers: J(ALICE), body: JSON.stringify({ action: 'stop' }) });
    await sleep(200);
    const s1 = (await call(srv.port, `/api/sessions/${idA}`, { headers: ALICE })).j, s2 = (await call(srv.port, `/api/sessions/${idA2}`, { headers: ALICE })).j;
    const f1 = s1?.captures?.[0]?.frame, f2 = s2?.captures?.[0]?.frame;
    ok(idA !== idA2 && !!f1 && !!f2, `two sessions recorded back to back (${idA}, ${idA2})`);

    // strict single-session routes
    ok((await call(srv.port, `/api/sessions/${idA}/frame/${f1}.jpg`, { headers: ALICE })).status === 200, 'frame route: a session\'s own screenshot → 200');
    ok((await call(srv.port, `/api/sessions/${idA}/frame/${f2}.jpg`, { headers: ALICE })).status === 404, 'frame route: another session\'s screenshot under this session\'s id → 404');
    r = await call(srv.port, `/api/actions?session=${idA}`, { headers: ALICE });
    ok(r.status === 200 && r.j.session?.id === idA && r.j.start === s1.started_at && r.j.actions.every((x) => Date.parse(x.time) <= Date.parse(s1.ended_at)) && !r.text.includes('Second Window'),
      '/api/actions?session=: only that session\'s saved actions');
    ok((await call(srv.port, `/api/actions?session=${idA}`, { headers: CHARLIE })).status === 404, '/api/actions?session=: unreadable → 404');
    r = await call(srv.port, `/api/feed?session=${idA}`, { headers: ALICE });
    ok(r.status === 400, '/api/feed refuses session= (the live feed is never a session\'s data)');
    r = await call(srv.port, '/api/ask', { method: 'POST', headers: J(ALICE), body: JSON.stringify({ question: 'x', session: 'no-such' }) });
    ok(r.status === 409 || r.status === 404, `/api/ask with a session: no model → 409 before anything else (${r.status})`);

    // share with alpha: Bob (alpha) and the admin can read it, Charlie (beta) cannot
    const changedBefore = sB.text.length;
    r = await call(srv.port, `/api/sessions/${idA}/sharing`, { method: 'POST', headers: J(ALICE), body: JSON.stringify({ shared_groups: ['al-holding-alpha'] }) });
    ok(r.status === 200, 'Alice shares her session with al-holding-alpha');
    ok(await until(() => sB.text.slice(changedBefore).includes(`"id":"${idA}"`)) && !sC.text.includes(exact(idA)), 'sharing: session.changed reaches the new group member, not Charlie');
    // rename (owner) → changed to every reader
    r = await call(srv.port, `/api/sessions/${idA}`, { method: 'POST', headers: J(ALICE), body: JSON.stringify({ name: 'Renamed' }) });
    ok(r.status === 200 && await until(() => (sB.text.match(new RegExp(`"id":"${idA}"`, 'g')) ?? []).length >= 2), 'rename: session.changed reaches readers');
    ok((await call(srv.port, `/api/sessions/${idA}`, { method: 'DELETE', headers: BOB })).status === 403, 'DELETE by a read-only reader → 403');
    ok((await call(srv.port, `/api/sessions/${idA}`, { method: 'DELETE', headers: CHARLIE })).status === 404, 'DELETE by someone it isn\'t shared with → 404');

    // delete: Alice's in-window events go, Bob's overlapping events stay; audience told; audit line written
    const feedBobBefore = (await call(srv.port, '/api/feed?start=2000-01-01T00:00:00Z&limit=500', { headers: BOB })).j;
    const mark = lines.length;
    r = await call(srv.port, `/api/sessions/${idA}`, { method: 'DELETE', headers: ALICE });
    ok(r.status === 200 && r.j.ok === true && r.j.deleted?.events >= 1 && r.j.deleted?.frames >= 1, `DELETE by the owner → 200 with counts (${JSON.stringify(r.j?.deleted)})`);
    const del = new RegExp(`event: session\\.deleted\\ndata: \\{"id":"${idA}"\\}`);
    ok(await until(() => del.test(sA.text) && del.test(sB.text) && del.test(sAdm.text)), 'session.deleted reaches the owner, the shared-group member and the admin');
    await sleep(150);
    ok(!sC.text.includes(exact(idA)), 'session.deleted never reaches someone who couldn\'t read it (Charlie)');
    const audit = lines.slice(mark).filter((l) => l.event === 'audit');
    ok(audit.length === 1 && audit[0].action === 'session.delete' && audit[0].actor === 'alice' && audit[0].session === idA && audit[0].counts?.events >= 1 && audit[0].level === 'info',
      `audit: one JSON line {event:'audit', action:'session.delete', actor, session, counts} (${JSON.stringify(audit[0] ?? null)})`);
    ok(!JSON.stringify(audit).match(/Alice Window|Renamed|Alice Case|A1/), 'audit: no session content in the line');
    const feedA = (await call(srv.port, `/api/feed?start=${encodeURIComponent(s1.started_at)}&end=${encodeURIComponent(s1.ended_at)}&limit=500`, { headers: ALICE })).j;
    ok(Array.isArray(feedA) && feedA.length === 0, 'cascade: none of Alice\'s activity in the deleted session\'s window is left');
    const feedBobAfter = (await call(srv.port, '/api/feed?start=2000-01-01T00:00:00Z&limit=500', { headers: BOB })).j;
    ok(feedBobAfter.length === feedBobBefore.length && feedBobAfter.some((e) => e.window === 'Bob Window'), 'cascade: Bob\'s overlapping activity is untouched');
    ok((await call(srv.port, `/api/sessions/${idA}`, { headers: ALICE })).status === 404 && (await call(srv.port, `/api/sessions/${idA}/frame/${f1}.jpg`, { headers: ALICE })).status === 404
      && (await call(srv.port, `/api/frame/${f1}`, { headers: ALICE })).status === 404, 'cascade: the session and its screenshot answer 404');
    ok((await call(srv.port, `/api/sessions/${idA2}`, { headers: ALICE })).status === 200, 'cascade: the session recorded right after is untouched');
    ok(!lines.some((l) => l.msg === 'api error' || l.level === 'error'), 'no errors logged');

    // an admin deletes Alice's session: the pictures Alice's runtime still holds in memory for its window go too
    await call(srv.port, '/api/recording', { method: 'POST', headers: J(ALICE), body: JSON.stringify({ action: 'start', name: 'Memory only' }) });   // screenshots NOT kept
    await call(srv.port, '/api/capture', { method: 'POST', headers: { ...ALICE, 'content-type': 'image/jpeg', 'x-al-title': 'Memory%20Window' }, body: pic('M1') });
    const idM = (await call(srv.port, '/api/status', { headers: ALICE })).j.session.id;
    await call(srv.port, '/api/recording', { method: 'POST', headers: J(ALICE), body: JSON.stringify({ action: 'stop' }) });
    await sleep(200);
    const sM = (await call(srv.port, `/api/sessions/${idM}`, { headers: ALICE })).j;
    const mid = new Date((Date.parse(sM.started_at) + Date.parse(sM.ended_at)) / 2).toISOString();
    const memFrames = () => srv.runtimeOf('alice').frames({ time: mid, sessionId: idM, max: 5 });
    ok((await memFrames()).some((f) => f.window === 'Memory Window'), 'setup: Alice\'s runtime holds the session\'s picture in memory (screenshots not kept)');
    r = await call(srv.port, `/api/sessions/${idM}`, { method: 'DELETE', headers: ADMIN });
    ok(r.status === 200, 'an admin deletes Alice\'s session');
    ok((await memFrames()).length === 0 && (await srv.runtimeOf('alice').frames({ platform: 'app:shared screen', thread: 'Memory', max: 5 })).every((f) => f.window !== 'Memory Window'),
      'admin delete: none of the deleted window\'s pictures is left in the owner\'s memory (nothing can resurface as a profile picture)');
    ok((await call(srv.port, `/api/sessions/${idM}`, { headers: ALICE })).status === 404 && (await call(srv.port, `/api/actions?session=${idM}`, { headers: ALICE })).status === 404,
      'admin delete: the session answers 404 to its owner on every per-session route');

    // per-person cap → 429 (Alice already has one stream open)
    const extra = [];
    for (let i = 0; i < 5; i++) extra.push(await stream(srv.port, ALICE));
    const over = await call(srv.port, '/api/stream', { headers: ALICE });
    ok(extra.every((s) => s.status === 200) && over.status === 429 && Number(over.headers.get('retry-after')) > 0, 'GET /api/stream: a 7th stream for one person → 429 with Retry-After');
    ok((await stream(srv.port, BOB)).status === 200, 'the cap is per person: Bob can still connect');
    extra[0].close();
    ok(await until(async () => (await stream(srv.port, ALICE)).status === 200), 'closing a stream frees its place');

    // graceful shutdown ends the streams at once (they don't hold the drain for the grace period)
    const t0 = Date.now();
    await srv.shutdown('test'); stopped = true;
    ok(Date.now() - t0 < 5000 && sA.closed && sB.closed, `graceful shutdown closes every stream promptly (${Date.now() - t0} ms, grace 20 s)`);
  }

  // ---- stream lifetime: a stream ends after its maximum age; the reconnect is signed in again, with today's groups
  {
    const { lg } = memLog();
    const cfg = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'life-')), AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: '0',
      OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', SECURITY_GROUP_PREFIX: 'al-holding-' });
    const srv = await startServer(cfg, { log: lg, drainDelayMs: 0, liveMaxAgeMs: 400 });
    cleanups.push(() => srv.shutdown('test').catch(() => {}));
    const as = (sub, groups) => ({ host: `localhost:${srv.port}`, 'x-sp-viewer': '1', 'x-forwarded-user': sub, 'x-forwarded-groups': groups });
    const ALICE = as('alice', 'al-users,al-holding-alpha');
    const imp = await call(srv.port, '/api/sessions/import', { method: 'POST', headers: { ...ALICE, 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'activity-log-session', version: 2, name: 'Alpha case', started_at: '2026-11-19T23:17:00.000Z', ended_at: '2026-11-19T23:36:00.000Z', actions: [] }) });
    const id = imp.j.id;
    await call(srv.port, `/api/sessions/${id}/sharing`, { method: 'POST', headers: { ...ALICE, 'content-type': 'application/json' }, body: JSON.stringify({ shared_groups: ['al-holding-alpha'] }) });
    const bob1 = await stream(srv.port, as('bob', 'al-users,al-holding-alpha'));
    ok(bob1.status === 200 && await until(() => bob1.closed, 3000), 'stream lifetime: the server ends a stream after its maximum age');
    // Bob reconnects after he was taken out of al-holding-alpha; Dave (still in it) is connected too
    const bob2 = await stream(srv.port, as('bob', 'al-users'));
    const dave = await stream(srv.port, as('dave', 'al-users,al-holding-alpha'));
    await call(srv.port, `/api/sessions/${id}`, { method: 'DELETE', headers: ALICE });
    ok(await until(() => dave.text.includes(`"id":"${id}"`)), 'stream lifetime: a current group member hears session.deleted');
    await sleep(150);
    ok(bob2.status === 200 && !bob2.text.includes(`"id":"${id}"`), 'stream lifetime: after reconnecting without the group, Bob no longer hears about that group\'s session');
    bob2.close(); dave.close();
  }

  // ---- sign-out (OIDC): that person's open streams are closed, nobody else's
  {
    const CLIENT_ID = 'activity-log', CLIENT_SECRET = crypto.randomBytes(18).toString('base64url');
    const idp = await startMockIdp({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, audience: 'activity-log-api', user: { sub: 'alice', name: 'Alice', groups: ['al-users'] } });
    cleanups.push(() => idp.close());
    const port = await freePort();
    const cfg = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'oidc-')), AL_PORT: String(port), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: '0',
      OIDC_MODE: 'oidc', OIDC_ISSUER_URL: idp.issuer, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: CLIENT_SECRET, OIDC_REDIRECT_URI: `http://localhost:${port}/auth/callback`,
      OIDC_AUDIENCE: 'activity-log-api', OIDC_REQUIRED_GROUPS: 'al-users', AL_SESSION_SECRET: crypto.randomBytes(36).toString('base64') });
    const { lg } = memLog();
    const srv = await startServer(cfg, { log: lg, drainDelayMs: 0 });
    cleanups.push(() => srv.shutdown('test').catch(() => {}));
    await until(async () => (await call(srv.port, '/readyz')).status === 200, 5000);
    const t = Math.floor(Date.now() / 1000);
    const bearer = (sub) => ({ host: `localhost:${srv.port}`, authorization: `Bearer ${idp.sign({ iss: idp.issuer, aud: 'activity-log-api', sub, groups: ['al-users'], iat: t, exp: t + 300 })}` });
    const a1 = await stream(srv.port, bearer('alice')), a2 = await stream(srv.port, bearer('alice')), b1 = await stream(srv.port, bearer('bob'));
    ok(a1.status === 200 && a2.status === 200 && b1.status === 200, 'OIDC: signed-in people open live streams');
    const out = await call(srv.port, '/auth/logout', { headers: bearer('alice'), redirect: 'manual' });
    ok(out.status === 302 && await until(() => a1.closed && a2.closed), `sign-out: every stream of the person signing out is closed (${out.status})`);
    await sleep(150);
    ok(!b1.closed, 'sign-out: other people\'s streams stay open');
    b1.close();
  }

  // ---- no sign-in (single user): the local owner's tabs hear about their sessions
  {
    const { lg } = memLog();
    const cfg = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'one-')), AL_PORT: String(await freePort()), LOG_LEVEL: 'warn', AI_VISION: '0' });
    const srv = await startServer(cfg, { log: lg, drainDelayMs: 0 });
    cleanups.push(() => srv.shutdown('test').catch(() => {}));
    const H = { host: `localhost:${srv.port}`, 'x-sp-viewer': '1' };
    const tab1 = await stream(srv.port, H), tab2 = await stream(srv.port, H);
    ok(tab1.status === 200 && tab2.status === 200, 'single user: /api/stream works without sign-in (localhost)');
    const imp = await call(srv.port, '/api/sessions/import', { method: 'POST', headers: { ...H, 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'activity-log-session', version: 2, name: 'Imported one', started_at: '2026-11-19T23:17:00.000Z', ended_at: '2026-11-19T23:36:00.000Z', actions: [] }) });
    const id = imp.j?.id;
    ok(imp.status === 200 && await until(() => tab1.text.includes(`"id":"${id}"`) && tab2.text.includes(`"id":"${id}"`)), 'single user: an import is announced (session.changed) to every tab');
    await call(srv.port, `/api/sessions/${id}`, { method: 'DELETE', headers: H });
    ok(await until(() => /event: session\.deleted/.test(tab1.text) && /event: session\.deleted/.test(tab2.text)), 'single user: session.deleted reaches every tab');
    tab1.close(); tab2.close();
  }
  // ======================================================================= slice 3 (B): autosave is incremental and never reads pictures
  {
    const store = openDb(path.join(TMP, 'autosave.db'));
    cleanups.push(() => store.close());
    const counts = { events: 0, frameGets: 0 };
    // the store as event-api sees it, counting every event it hands back and every picture it is asked for
    const spy = { ...store,
      range: async (...a) => { const r = await store.range(...a); counts.events += r.list.length; return r; },
      get: async (name, ...a) => { if (name === 'frames') counts.frameGets++; return store.get(name, ...a); } };
    const state = { get: async () => store.getState(STATE_DEFAULTS), set: async (x) => store.setState(STATE_DEFAULTS, x) };
    const recorder = { name: 'web-container', started() {}, stopped() {}, restarted() {}, windows: async () => [], storage: async () => ({ kind: 'server', label: 'vol' }) };
    const mk = (db) => createEventApi({ db, state, flavour: 'web', kv: store.kv, recorder, log: { debug() {}, info() {}, warn() {}, error() {} } });
    const ev = mk(spy);
    await ev.setRecording('start', { screenshots: true });
    const t0 = Date.parse((await store.get('sessions', store.getState(STATE_DEFAULTS).current)).started_at);
    let n = 0;
    const addEvents = async (k) => {
      for (let i = 0; i < k; i++, n++) {
        const time = new Date(t0 + 1 + n).toISOString();
        if (n % 3 === 0) {
          await store.put('frames', { id: 70000 + n, time, blob: new Blob([Buffer.alloc(10 + (n % 7), 1)], { type: 'image/jpeg' }) });
          await store.put('events', { id: `as-${n}`, time, app: 'Chrome', kind: 'screen', window: `Page ${n}`, text: `text ${n}`, frame: 70000 + n });
        } else if (n % 3 === 1) await store.put('events', { id: `as-${n}`, time, app: 'Chrome', action: 'click', element: `Button ${n}`, window: `Page ${n}` });
        else await store.put('events', { id: `as-${n}`, time, kind: 'received', from: 'person', person: 'Bob Smith', platform: 'slack', text: `hello ${n}` });
      }
    };
    await sleep(800);
    await addEvents(300);
    const same = (x, y) => JSON.stringify(['actions', 'received', 'seen', 'captures', 'captures_bytes', 'count'].map((k) => x?.[k])) === JSON.stringify(['actions', 'received', 'seen', 'captures', 'captures_bytes', 'count'].map((k) => y?.[k]));
    const fresh = () => mk(store).snapshot();                       // a full rebuild from scratch (a new event API, no cache)
    const s1 = await ev.snapshot();
    const full1 = await fresh();
    ok(s1?.captures?.length === 100 && s1.captures_bytes > 0 && same(s1, full1), `autosave: the first save equals a full rebuild (${s1?.count} actions, ${s1?.captures?.length} pictures, ${s1?.captures_bytes} bytes)`);
    ok(counts.frameGets === 0, `autosave: picture sizes come from a size-only query, never by loading the picture (${counts.frameGets} picture reads)`);
    counts.events = 0;
    const s2 = await ev.snapshot();
    ok(same(s2, s1) && counts.events <= 2, `autosave: a tick with no new activity reads (almost) nothing again (${counts.events} events read)`);
    await addEvents(30);
    counts.events = 0;
    const s3 = await ev.snapshot();
    ok(same(s3, await fresh()) && counts.events <= 32, `autosave: new activity is added to what was read before (${counts.events} events read, ${s3.count} actions)`);
    // the screen reader relabels an old picture's row and drops an earlier one (both in the past): still a faithful rebuild
    await store.put('events', { ...(await store.get('events', 'as-297')), app: 'Slack', window: 'Relabelled' });
    await store.del('events', 'as-300');
    counts.events = 0;
    const s4 = await ev.snapshot();
    ok(same(s4, await fresh()) && s4.captures.find((c) => c.frame === 70297)?.app === 'Slack' && !s4.captures.some((c) => c.frame === 70300),
      `autosave: an earlier event changed or removed is re-read from there (${counts.events} events read)`);
    ok(counts.events <= 40, `autosave: …from that point only, not from the session start (${counts.events} events read)`);
    ok(counts.frameGets === 0, 'autosave: still no picture loaded to count bytes');
    // a new session starts over
    await ev.setRecording('start', { screenshots: true });
    await ev.finished();
    const s5 = await ev.snapshot();
    ok(s5 && s5.id !== s1.id && same(s5, await fresh()), 'autosave: a new session is rebuilt from its own start');
    await ev.setRecording('stop');
    await ev.finished();
  }

  // ======================================================================= slice 3 (C): the server's loops survive a bad tenant; no overlapping autosave
  {
    const cfg = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'loops-')), AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', TRAINING_ENABLED: '0' });
    const { lg, lines } = memLog();
    const srv = await startServer(cfg, { log: lg, drainDelayMs: 0 });
    cleanups.push(() => srv.shutdown('test').catch(() => {}));
    const seen = [];
    const good = (name) => ({ sub: name, state: { get: async () => { seen.push(name); return { recording: true }; } }, getLastBeat: () => Date.now(),
      events: { snapshot: async () => { seen.push(`${name}:saved`); }, setRecording: async () => {}, live: async () => { seen.push(`${name}:live`); } } });
    const bad = { sub: 'broken', state: { get: async () => { throw new Error('state read failed'); } }, getLastBeat: () => 0,
      events: { snapshot: async () => { throw new Error('x'); }, setRecording: async () => {}, live: () => Promise.reject(new Error('live failed')) } };
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      await srv.ticks.watchdog([bad, good('ann')]);
      await srv.ticks.autosave([bad, good('ben')]);
      await srv.ticks.live([bad, good('cat')]);
      await sleep(50);
      ok(seen.includes('ann') && seen.includes('ben:saved') && seen.includes('cat:live'), `server loops: a tenant whose state read throws doesn't stop the next one (${seen.join(',')})`);
      ok(!unhandled.length && lines.filter((l) => /broken|failed/.test(JSON.stringify(l))).length >= 3, `server loops: each failure is logged, no unhandled rejection (${unhandled.length})`);
      let release;
      const gate = new Promise((r) => { release = r; });
      let runs = 0;
      const slow = { sub: 'slow', state: { get: async () => ({ recording: true }) }, getLastBeat: () => Date.now(), events: { snapshot: async () => { runs++; await gate; } } };
      const p1 = srv.ticks.autosave([slow]), p2 = srv.ticks.autosave([slow]);
      await sleep(30);
      release(); await Promise.all([p1, p2]);
      ok(runs === 1, `server loops: an autosave tick is skipped while the previous one still runs (${runs} run)`);
    } finally { process.off('unhandledRejection', onUnhandled); }
    await srv.shutdown('test');
  }

  // ======================================================================= slice 3 (C): shutdown waits for a summary being written
  {
    let releaseSummary, summaryAsked = false;
    const summaryGate = new Promise((r) => { releaseSummary = r; });
    const ai = http.createServer(async (rq, rs) => {
      const send = (b) => { rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(b)); };
      if (rq.url === '/v1/models') return send({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] });
      let b = ''; for await (const x of rq) b += x;
      const sys = JSON.parse(b).messages.find((m) => m.role === 'system')?.content ?? '';
      const answer = (o) => send({ choices: [{ message: { role: 'assistant', content: JSON.stringify(o) } }] });
      if (/^Write a short, plain summary/.test(sys)) { summaryAsked = true; await summaryGate; return answer({ text: 'Summary written during shutdown.', bullets: [] }); }
      answer({});
    });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => ai.close(r)));
    const dir = fs.mkdtempSync(path.join(TMP, 'sd-'));
    const cfg = loadConfig({ AL_DATA: dir, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', TRAINING_ENABLED: '0', AL_SHUTDOWN_GRACE_MS: '15000',
      AI_BASE_URL: `http://127.0.0.1:${ai.address().port}/v1`, AI_MODEL: 'fake-model', AI_VISION: '0' });
    const { lg } = memLog();
    const srv = await startServer(cfg, { log: lg, drainDelayMs: 0 });
    const H = { host: `localhost:${srv.port}`, 'x-sp-viewer': '1', 'content-type': 'application/json' };
    await call(srv.port, '/api/recording', { method: 'POST', headers: H, body: JSON.stringify({ action: 'start' }) });
    const id = srv.runtimeOf(null) && (await call(srv.port, '/api/status', { headers: H })).j?.current?.id;
    await sleep(300);
    await call(srv.port, '/api/recording', { method: 'POST', headers: H, body: JSON.stringify({ action: 'stop' }) });
    ok(await until(() => summaryAsked, 10000), 'shutdown: the post-Stop summary is being written (slow model)');
    const down = srv.shutdown('test');
    let finished = false; down.then(() => { finished = true; });
    await sleep(600);
    ok(!finished, 'shutdown: waits for the summary being written before closing the database');
    releaseSummary();
    await down;
    const db2 = openDb(path.join(dir, 'activity-log.db'));
    const saved = (await db2.all('sessions')).find((x) => !id || x.id === id);
    db2.close();
    ok(saved?.summary?.text === 'Summary written during shutdown.', `shutdown: the summary finished during shutdown is saved (${JSON.stringify(saved?.summary?.text)})`);
  }

  // ======================================================================= slice 5 (A): Start / Stop are serialised per person
  {
    const store = openDb(path.join(TMP, 'rec-lock.db'));
    cleanups.push(() => store.close());
    const state = { get: async () => store.getState(STATE_DEFAULTS), set: async (x) => store.setState(STATE_DEFAULTS, x) };
    const finishedIds = [], stops = [];
    const recorder = { name: 'web-container', async started() {}, async stopped() { stops.push(1); }, async restarted() {}, async windows() { return []; },
      async storage() { return { kind: 'server', label: 'vol' }; }, async finished(id) { finishedIds.push(id); } };
    const ev = createEventApi({ db: store, state, flavour: 'web', kv: store.kv, recorder, log: { debug() {}, info() {}, warn() {}, error() {} } });
    const times = (id) => finishedIds.filter((x) => x === id).length;
    await ev.setRecording('start', { name: 'One' });
    const a = (await state.get()).current;
    await sleep(5);
    await Promise.all([ev.setRecording('stop'), ev.setRecording('stop')]);
    await ev.finished();
    ok(times(a) === 1 && !(await state.get()).recording, `recording lock: Stop + Stop at once finish the session once (${times(a)} finishes, ${stops.length} recorder stops)`);
    // Stop (this tab) racing Start (another tab): as if one ran after the other, the new session keeps recording
    await sleep(1100);                                                // ids are start times: a new second, a new id
    await ev.setRecording('start', { name: 'Two' });
    const b = (await state.get()).current;
    await sleep(1100);
    await Promise.all([ev.setRecording('stop'), ev.setRecording('start', { name: 'Three' })]);
    await ev.finished();
    const st = await state.get(), c = st.current;
    const sb = await store.get('sessions', b), sc = c ? await store.get('sessions', c) : null;
    ok(st.recording && c && c !== b && sc?.name === 'Three' && !sc.ended_at, `recording lock: Stop racing Start leaves the new session recording (${JSON.stringify({ recording: st.recording, c, b })})`);
    ok(!!sb?.ended_at && times(b) === 1, `recording lock: …and the old one finished exactly once (${times(b)} finishes)`);
    await ev.setRecording('stop');
    await ev.finished();
    ok(times(c) === 1, `recording lock: the new session is finished once when it stops (${times(c)})`);
  }

  // ======================================================================= slice 5 (A): the stale-share watchdog never overlaps itself
  {
    const cfg = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'wd-')), AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', TRAINING_ENABLED: '0' });
    const { lg } = memLog();
    const srv = await startServer(cfg, { log: lg, drainDelayMs: 0 });
    let release, runs = 0;
    const gate = new Promise((r) => { release = r; });
    const stale = { sub: 'stale', state: { get: async () => ({ recording: true }) }, getLastBeat: () => 0, events: { setRecording: async () => { runs++; await gate; } } };
    const p1 = srv.ticks.watchdog([stale]), p2 = srv.ticks.watchdog([stale]);
    await sleep(30);
    release(); await Promise.all([p1, p2]);
    ok(runs === 1, `watchdog: a tick is skipped while the previous one still runs (${runs} stop)`);
    await srv.shutdown('test');
  }

  // ======================================================================= slice 5 (B): one session lock + one build map for every person's runtime
  {
    // event-api level: the owner's post-Stop refresh is saving while an admin renames the session from their own runtime
    const { createSessionShared } = await import('../../ai-service.mjs').catch(() => ({}));
    const store = openDb(path.join(TMP, 'shared-lock.db'));
    cleanups.push(() => store.close());
    const OWNER = { sub: 'olga', name: 'Olga', holdingGroups: [], admin: false }, ADMIN = { sub: 'root-admin', name: 'Admin', holdingGroups: [], admin: true };
    const od = store.forActor(OWNER), ad = store.forActor(ADMIN);
    let releasePut, gated = false;
    const putGate = new Promise((r) => { releasePut = r; });
    const ownerDb = { ...od, put: async (n, v, o) => { if (n === 'sessions' && v?.finalized && !gated) { gated = true; await putGate; } return od.put(n, v, o); } };
    const rec = { name: 'web-container', async started() {}, async stopped() {}, async restarted() {}, async windows() { return []; }, async storage() { return { kind: 'server', label: 'v' }; } };
    const shared = typeof createSessionShared === 'function' ? createSessionShared() : undefined;
    const mk = (d) => createEventApi({ db: d, state: { get: async () => d.getState(STATE_DEFAULTS), set: async (x) => d.setState(STATE_DEFAULTS, x) }, flavour: 'web', kv: store.kv,
      recorder: rec, log: { debug() {}, info() {}, warn() {}, error() {} }, shared });
    const evO = mk(ownerDb), evA = mk(ad);
    ok(typeof createSessionShared === 'function', 'shared lock: ai-service.mjs exports createSessionShared() (injected into every runtime)');
    await evO.setRecording('start', { name: 'Owner name' });
    const sid = (await od.getState(STATE_DEFAULTS)).current;
    await od.put('events', { id: 'sh-1', time: new Date().toISOString(), app: 'Chrome', action: 'click', element: 'x' });
    await evO.setRecording('stop');
    ok(await until(() => gated, 3000), 'shared lock: the owner\'s post-Stop refresh is saving the session');
    const renamed = evA.api(new Request(`http://local/api/sessions/${sid}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sp-viewer': '1' }, body: JSON.stringify({ name: 'Admin name' }) }));
    await sleep(60);
    releasePut();
    const rr = await renamed;
    await evO.finished();
    const saved = await od.get('sessions', sid);
    ok(rr.status === 200 && saved?.name === 'Admin name' && saved?.finalized === true,
      `shared lock: an admin's rename during the owner's refresh is kept, and so is the refresh (${JSON.stringify({ status: rr.status, name: saved?.name, finalized: saved?.finalized })})`);
  }
  {
    // end to end (proxy sign-in): the owner's post-Stop build is writing the summary (slow model) when an admin renames
    // the session and asks for a build of it from their own runtime
    let releaseSummary, summaries = 0;
    const summaryGate = new Promise((r) => { releaseSummary = r; });
    const ai = http.createServer(async (rq, rs) => {
      const send = (b) => { rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(b)); };
      if (rq.url === '/v1/models') return send({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] });
      let b = ''; for await (const x of rq) b += x;
      const sys = JSON.parse(b).messages.find((m) => m.role === 'system')?.content ?? '';
      const answer = (o) => send({ choices: [{ message: { role: 'assistant', content: JSON.stringify(o) } }] });
      if (/^Write a short, plain summary/.test(sys)) { summaries++; await summaryGate; return answer({ text: 'Owner summary.', bullets: [] }); }
      answer({});
    });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => ai.close(r)));
    const cfg = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'shb-')), AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: '0',
      AI_BASE_URL: `http://127.0.0.1:${ai.address().port}/v1`, AI_MODEL: 'fake-model', TRAINING_ENABLED: '0',
      OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', SECURITY_GROUP_PREFIX: 'al-holding-', OIDC_ADMIN_GROUPS: 'al-admins' });
    const { lg } = memLog();
    const srv = await startServer(cfg, { log: lg, drainDelayMs: 0 });
    cleanups.push(() => srv.shutdown('test').catch(() => {}));
    const as = (sub, groups) => ({ host: `localhost:${srv.port}`, 'x-sp-viewer': '1', 'x-forwarded-user': sub, 'x-forwarded-groups': groups, 'content-type': 'application/json' });
    const OLGA = as('olga', 'al-users'), ADMIN = as('audit-admin', 'al-users,al-admins');
    await call(srv.port, '/api/recording', { method: 'POST', headers: OLGA, body: JSON.stringify({ action: 'start', name: 'Before' }) });
    const id = (await call(srv.port, '/api/status', { headers: OLGA })).j.session.id;
    await call(srv.port, '/api/recording', { method: 'POST', headers: OLGA, body: JSON.stringify({ action: 'stop' }) });
    ok(await until(() => summaries >= 1, 8000), 'shared builds: the owner\'s post-Stop build is writing the summary');
    const ren = await call(srv.port, `/api/sessions/${id}`, { method: 'POST', headers: ADMIN, body: JSON.stringify({ name: 'Renamed by admin' }) });
    const bld = await call(srv.port, `/api/sessions/${id}/build`, { method: 'POST', headers: ADMIN, body: JSON.stringify({ what: 'summary' }) });
    const seenByAdmin = (await call(srv.port, `/api/engagement?session=${id}`, { headers: ADMIN })).j?.building;
    ok(bld.status === 202 && bld.j?.started === false, `shared builds: an admin's build while the owner's runs starts no second one (${bld.status} ${JSON.stringify(bld.j)})`);
    ok(!!seenByAdmin && !seenByAdmin.error, `shared builds: the admin sees the owner's build as running (${JSON.stringify(seenByAdmin)})`);
    const adminStatus = (await call(srv.port, '/api/status', { headers: ADMIN })).j;
    ok(!(adminStatus?.processing ?? []).some((x) => x.id === id), 'shared builds: the owner\'s build is not listed in the admin\'s own "Finishing…" (processing)');
    releaseSummary();
    await srv.runtimeOf('olga').finished();
    ok(await until(async () => (await call(srv.port, `/api/engagement?session=${id}`, { headers: OLGA })).j?.building == null, 8000), 'shared builds: the build ends');
    const s = (await call(srv.port, `/api/sessions/${id}`, { headers: OLGA })).j;
    ok(ren.status === 200 && s?.name === 'Renamed by admin' && s?.summary?.text === 'Owner summary.' && summaries === 1,
      `shared builds: the admin's rename and the owner's summary both persist, one summary written (${JSON.stringify({ name: s?.name, summary: s?.summary?.text, summaries })})`);
    await srv.shutdown('test');
  }

  // ======================================================================= slice 9 (6, 7): the live events cache is bounded, and exact
  {
    const store = openDb(path.join(TMP, 'live-cache.db'));
    cleanups.push(() => store.close());
    let failNext = false;
    const spy = { ...store, range: async (...a) => { if (failNext) { failNext = false; throw new Error('disk I/O error'); } return store.range(...a); } };
    const state = { get: async () => store.getState(STATE_DEFAULTS), set: async (x) => store.setState(STATE_DEFAULTS, x) };
    const recorder = { name: 'web-container', started() {}, stopped() {}, restarted() {}, windows: async () => [], storage: async () => ({ kind: 'server', label: 'vol' }) };
    const mk = (db, o = {}) => createEventApi({ db, state, flavour: 'web', kv: store.kv, recorder, log: { debug() {}, info() {}, warn() {}, error() {} }, ...o });
    const FIELDS = ['actions', 'received', 'seen', 'captures', 'captures_bytes', 'count'];
    const pick = (s) => JSON.stringify(FIELDS.map((k) => s?.[k]));
    const actionsOf = async (ev, id) => (await (await ev.api(new Request(`http://local/api/actions?session=${id}`))).json()).actions;
    let seed = 20261222;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (const [what, screenshots, liveCacheMax] of [['no screenshots', false, undefined], ['screenshots', true, undefined], ['screenshots, over the cap', true, 60_000], ['nothing fits', false, 2_000]]) {
      const ev = mk(spy, liveCacheMax ? { liveCacheMax } : {});
      await ev.setRecording('start', { screenshots });
      const id = store.getState(STATE_DEFAULTS).current, t0 = Date.parse((await store.get('sessions', id)).started_at);
      await sleep(400);
      const ids = [];
      let n = 0, wrong = 0, most = 0;
      const put = async (at) => {
        const eid = `lc-${rnd(1000)}-${what.length}-${n++}`, time = new Date(t0 + at).toISOString(), k = rnd(5);
        if (k <= 1) {
          const frame = screenshots && rnd(3) ? 900000 + what.length * 10000 + n : null;
          if (frame) await store.put('frames', { id: frame, time, blob: new Blob([Buffer.alloc(5 + rnd(9), 1)], { type: 'image/jpeg' }) });
          await store.put('events', { id: eid, time, app: 'Chrome', kind: 'screen', window: `Page ${rnd(9)}`, url: `https://s${rnd(4)}.example/p`, text: `screen ${eid} ${'x'.repeat(rnd(3000))}`, ...(frame ? { frame } : {}) });
        } else if (k === 2) await store.put('events', { id: eid, time, app: 'Slack', action: 'click', element: `Button ${rnd(20)}`, window: 'Slack' });
        else if (k === 3) await store.put('events', { id: eid, time, kind: 'received', from: 'person', speaker: 'Bob', text: `hello ${eid}`, app: 'Slack' });
        else await store.put('events', { id: eid, time, kind: 'seen', gist: `note ${eid}`, items: ['a'] });
        ids.push(eid);
      };
      for (let round = 0; round < 40; round++) {
        for (let i = rnd(8); i >= 0; i--) {
          const op = rnd(10);
          if (op < 6 || !ids.length) await put(1 + rnd(12) * 25);                  // few distinct times: late inserts and equal times
          else if (op < 8) { const e = await store.get('events', ids[rnd(ids.length)]); if (e) await store.put('events', { ...e, app: 'Teams', window: `Relabelled ${rnd(5)}`, ...(e.text ? { text: `${e.text} again` } : {}) }); }
          else await store.del('events', ids[rnd(ids.length)]);
        }
        if (rnd(2)) await actionsOf(ev, id);                                       // the other reader of the cache, in between
        const mine = pick(await ev.snapshot()), full = pick(await mk(store).snapshot());
        if (mine !== full || JSON.stringify(await actionsOf(ev, id)) !== JSON.stringify(await actionsOf(mk(store), id))) wrong++;
        most = Math.max(most, ev.liveCache?.().bytes ?? Infinity);
      }
      ok(wrong === 0, `live cache (${what}): 40 rounds of late inserts, relabels, deletes and equal times all equal an uncached read (${wrong} differ)`);
      ok(most <= (liveCacheMax ?? 32 * 1024 * 1024), `live cache (${what}): never over its bound (${most} of ${liveCacheMax ?? 'the default'})`);
      // a failed read loses nothing
      if (!liveCacheMax) {
        await store.put('events', { id: `lost-${what.length}`, time: new Date(t0 + 1).toISOString(), app: 'Slack', action: 'click', element: 'Early and important', window: 'Slack' });
        failNext = true;
        const e = await rejects(ev.snapshot());
        const after = await ev.snapshot();
        ok(/disk I\/O/.test(e?.message ?? '') && after.actions.some((a) => a.target === 'Early and important') && pick(after) === pick(await mk(store).snapshot()), `live cache (${what}): a change whose read failed is in the next one`);
      }
      await ev.setRecording('stop'); await ev.finished();
      await sleep(1100);                                                          // ids are start times
    }
    // 10,000 full screens: their text is not held in memory
    const ev = mk(store);
    await ev.setRecording('start', {});
    const id = store.getState(STATE_DEFAULTS).current, t0 = Date.parse((await store.get('sessions', id)).started_at);
    for (let i = 0; i < 10_000; i++) await store.put('events', { id: `big-${i}`, time: new Date(t0 + 1 + (i % 300)).toISOString(), app: 'Chrome', kind: 'screen', window: 'W', text: 'y'.repeat(4000) });
    await sleep(400);
    await ev.snapshot();
    const c = ev.liveCache?.() ?? {};
    ok(c.rows === 10_000 && c.bytes < 5 * 1024 * 1024, `live cache: 10,000 screens of 4,000 characters take ${Math.round((c.bytes ?? NaN) / 1024)} KB, not 40 MB (${c.rows} rows)`);
    await ev.setRecording('stop'); await ev.finished();
    ok(ev.liveCache?.().rows === 0, 'live cache: gone after Stop');
  }

  // ======================================================================= slice 9 (4): no build on a session still being recorded; a failed build doesn't stop the live pass
  {
    const ai = http.createServer(async (rq, rs) => { rq.resume(); rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(rq.url === '/v1/models' ? { data: [{ id: 'fake-model' }] } : { choices: [{ message: { content: '{}' } }] })); });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => ai.close(r)));
    const AI = { baseUrl: `http://127.0.0.1:${ai.address().port}/v1`, apiKey: '', model: 'fake-model', visionModel: '', local: true };
    const srv = await startServer(loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'rb-')), AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: '0', AI_BASE_URL: AI.baseUrl, AI_MODEL: AI.model, TRAINING_ENABLED: '0',
      OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', OIDC_ADMIN_GROUPS: 'al-admins' }), { log: memLog().lg, drainDelayMs: 0 });
    cleanups.push(() => srv.shutdown('test').catch(() => {}));
    const as = (sub, groups) => ({ host: `localhost:${srv.port}`, 'x-sp-viewer': '1', 'x-forwarded-user': sub, 'x-forwarded-groups': groups, 'content-type': 'application/json' });
    const OLGA = as('olga', 'al-users'), ADMIN = as('root', 'al-users,al-admins');
    const post = (H, p, b) => call(srv.port, p, { method: 'POST', headers: H, body: JSON.stringify(b) });
    await post(OLGA, '/api/recording', { action: 'start', name: 'Live one' });
    const id = (await call(srv.port, '/api/status', { headers: OLGA })).j.session.id;
    const byAdmin = await post(ADMIN, `/api/sessions/${id}/build`, {}), byOwner = await post(OLGA, `/api/sessions/${id}/build`, {});
    ok(byAdmin.status === 409 && byAdmin.j?.error === byOwner.j?.error && /written when recording stops/.test(byAdmin.j?.error ?? ''), `build: refused for an admin too while the owner records (${byAdmin.status} ${JSON.stringify(byAdmin.j)}, owner ${byOwner.status})`);
    ok((await call(srv.port, `/api/engagement?session=${id}`, { headers: OLGA })).j?.building === null, 'build: nothing was started for it');
    await post(OLGA, '/api/recording', { action: 'stop' });
    await srv.runtimeOf('olga').finished(); await srv.runtimeOf('olga').builds();
    ok((await post(ADMIN, `/api/sessions/${id}/build`, {})).status === 202, 'build: once it stopped, the admin may');
    await srv.shutdown('test');
    // live(): only a build running or on its way holds it back
    const shared = createSessionShared(), s = { id: 's-1', started_at: iso(Date.now() - 60_000), actions: [] };
    let passes = 0;
    const svc = createAiService({ flavour: 'web', shared, log: { warn() {}, error() {}, info() {} }, kv: { get: async () => null, set: async () => {} }, aiDefaults: AI,
      sessions: { get: async () => s, update: async (_, fn) => { fn(s); }, currentId: async () => s.id }, actionsOf: async () => { passes++; return []; } });
    const tried = async (b) => { passes = 0; if (b) shared.building.set(s.id, b); else shared.building.delete(s.id); await svc.live(); return passes; };
    const got = [await tried({ what: 'all', error: 'x', at: Date.now() }), await tried({ what: 'all', started: 'x' }), await tried({ what: 'all', started: 'x', waiting: true }), await tried(null)];
    ok(got.join() === '1,0,0,1', `live pass: runs after a failed build, not during a running or queued one (failed, running, queued, none: ${got})`);
  }

  // ======================================================================= slice 9 (3): shutdown is shared out fairly and stays within the grace period
  {
    const never = new Promise(() => {}), sockets = new Set();
    const ai = http.createServer(async (rq, rs) => {
      const send = (b) => { rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(b)); };
      if (rq.url === '/v1/models') return send({ data: [{ id: 'fake-model' }] });
      let b = ''; for await (const x of rq) b += x;
      const sys = JSON.parse(b).messages.find((m) => m.role === 'system')?.content ?? '';
      const answer = (o) => send({ choices: [{ message: { role: 'assistant', content: JSON.stringify(o) } }] });
      if (/^Write a short, plain summary/.test(sys)) return never;                                // a model that never answers
      if (/^You watch screenshots/.test(sys)) { await sleep(1500); return answer({ app: 'Chrome', window: 'Teams | Dana', actions: [{ type: 'typed', target: 'Message', text: 'read at shutdown', entered: true }], confidence: 0.9 }); }
      answer({});
    });
    ai.on('connection', (c) => sockets.add(c));
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    cleanups.push(() => { for (const c of sockets) c.destroy(); ai.close(); });
    const mock = await startMockS3({ accessKey: 'AK', secretKey: 'SK', bucket: 'al-test', pageSize: 100 }), VB = `k1:${crypto.randomBytes(32).toString('base64')}`;
    cleanups.push(() => mock.close?.());
    const GRACE = 5000;
    const run = async ({ vision, users }) => {
      const dir = fs.mkdtempSync(path.join(TMP, 'fair-')), { lg, lines } = memLog();
      const srv = await startServer(loadConfig({ AL_DATA: dir, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: vision ? '1' : '0', AI_BASE_URL: `http://127.0.0.1:${ai.address().port}/v1`, AI_MODEL: 'fake-model', TRAINING_ENABLED: '0',
        AL_SHUTDOWN_GRACE_MS: String(GRACE), OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', SECURITY_GROUP_PREFIX: 'al-holding-',
        S3_ENDPOINT: mock.endpoint, S3_BUCKET: 'al-test', S3_ACCESS_KEY_ID: 'AK', S3_SECRET_ACCESS_KEY: 'SK', VB_MASTER_KEYS: VB, VB_ACTIVE_KID: 'k1' }), { log: lg, drainDelayMs: 0 });
      cleanups.push(() => srv.shutdown('test').catch(() => {}));
      await srv.started;
      const as = (sub) => ({ host: `localhost:${srv.port}`, 'x-sp-viewer': '1', 'x-forwarded-user': sub, 'x-forwarded-groups': 'al-users,al-holding-a', 'content-type': 'application/json' });
      const post = (sub, p, b) => call(srv.port, p, { method: 'POST', headers: as(sub), body: JSON.stringify(b) });
      const ids = {};
      for (const u of users) { await post(u, '/api/recording', { action: 'start', name: u }); ids[u] = (await call(srv.port, '/api/status', { headers: as(u) })).j.session.id; }
      // shared: a recording is copied to object storage at every save only then (a private one once it has ended)
      for (const u of users) await post(u, `/api/sessions/${ids[u]}/sharing`, { shared_groups: ['al-holding-a'] });
      return { srv, dir, lines, post, as, ids };
    };
    const savedOf = async (dir, id) => { const db = openDb(path.join(dir, 'activity-log.db')); const s = await db.forActor({ sub: 'reader', name: '', holdingGroups: ['al-holding-a'], admin: false }).get('sessions', id); db.close(); return s; };
    {
      const { srv, dir, lines, post, ids, as } = await run({ vision: false, users: ['ann', 'ben'] });
      await post('ann', '/api/recording', { action: 'stop' });                       // ann's summary never comes
      await srv.runtimeOf('ann').finished(); await sleep(200);
      await call(srv.port, '/api/capture', { method: 'POST', headers: { ...as('ben'), 'content-type': 'image/jpeg', 'x-al-title': 'Bens%20page' }, body: new Uint8Array([0xff, 0xd8, 1]) });
      await sleep(300);
      const putsAt = [];
      mock.hooks.before = async (e) => { if (e.method === 'PUT') { await sleep(400); putsAt.push(e.path); } };
      const t = performance.now(), wall = Date.now, down = srv.shutdown('test');
      Date.now = () => wall() - 3_000;                                              // the clock is set back once it has begun
      await down;
      Date.now = wall;
      const took = Math.round(performance.now() - t);
      mock.hooks.before = null;
      ok(took <= GRACE + 250, `shutdown: one build that never ends doesn't take it past the grace period, also when the clock is changed meanwhile (${took} of ${GRACE} ms)`);
      ok((await savedOf(dir, ids.ben))?.actions?.some((a) => a.app === 'Shared screen') && putsAt.some((p) => p.includes(ids.ben)) && !lines.some((l) => /object storage sync did not finish/.test(l.msg)),
        `shutdown: the other person's recording is saved and in object storage (${putsAt.length} uploads finished)`);
      ok(lines.filter((l) => /build did not finish/.test(l.msg)).length === 1, 'shutdown: the builds are waited for once, and that is logged');
    }
    {
      const users = ['cat', 'dan', 'eve'], { srv, dir, lines, ids, as } = await run({ vision: true, users });
      for (const u of users) await call(srv.port, '/api/capture', { method: 'POST', headers: { ...as(u), 'content-type': 'image/jpeg', 'x-al-title': 'Shared%20window' }, body: new Uint8Array([0xff, 0xd8, 1, 2]) });
      const t = Date.now();
      await srv.shutdown('test');
      const took = Date.now() - t, got = [];
      for (const u of users) got.push((await savedOf(dir, ids[u]))?.actions?.some((a) => a.text === 'read at shutdown') === true);
      ok(got.every(Boolean) && !lines.some((l) => /screen reader did not finish/.test(l.msg)), `shutdown: everyone's last picture is read, not only the first person's (${got})`);
      ok(took <= GRACE + 250, `shutdown: still within the grace period (${took} of ${GRACE} ms)`);
    }
    {
      // a request that never ends leaves the saving its share of the time
      const { srv, dir, ids, as } = await run({ vision: false, users: ['fay'] });
      const c = http.request({ host: '127.0.0.1', port: srv.port, path: '/api/capture', method: 'POST', headers: { ...as('fay'), 'content-type': 'image/jpeg', 'content-length': '9' } });
      c.on('error', () => {}); c.write(Buffer.from([0xff, 0xd8]));
      await sleep(200);
      let put = false;
      mock.hooks.before = async (e) => { if (e.method === 'PUT' && e.path.includes(ids.fay)) { await sleep(400); put = true; } };
      const t = Date.now();
      await srv.shutdown('test');
      mock.hooks.before = null;
      ok(put && Date.now() - t <= GRACE + 250 && !!(await savedOf(dir, ids.fay)), `shutdown: a request that never ends doesn't use up the time for saving (${Date.now() - t} ms, uploaded ${put})`);
    }
  }
} catch (e) {
  ok(false, `unexpected error: ${e.stack}`);
} finally {
  for (const c of cleanups.reverse()) { try { await c(); } catch { /* best effort */ } }
  fs.rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
