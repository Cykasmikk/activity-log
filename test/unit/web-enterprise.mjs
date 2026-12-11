// Web container: characterization safety net + enterprise modules.
//   node test/unit/web-enterprise.mjs
// (a) locks in what the web container and the shared AI code do today (the behavioural oracle the
//     production hardening must keep): the shared /api (event-api.mjs) on SQLite, the real
//     web/server.mjs over HTTP, AI settings handling (publicAi, mergeAiSettings) and cleanOcr;
// (b) unit tests for web/logger.mjs and web/config.mjs.
// Prints PASS/FAIL lines (counted by test/run.mjs); exit code 1 if anything failed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../../web/sqlite-db.mjs';
import { createEventApi, STATE_DEFAULTS, newEventId } from '../../event-api.mjs';
import { publicAi, mergeAiSettings, aiConfigured, AI_DEFAULTS } from '../../ai-client.mjs';
import { createLogger, requestContext, traceIdFrom, redact, REDACTED, LEVELS } from '../../web/logger.mjs';
import { loadConfig, safeConfig, ConfigError, aiHostAllowed, isInternalHost, DEFAULTS } from '../../web/config.mjs';
import { startFakeAi } from '../lib/fake-ai.mjs';
import { createScreenReader, MAX_QUEUE, isTransition } from '../../web/vision.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
let failed = 0;
const ok = (c, m) => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const throwsConfig = (env) => { try { loadConfig(env); return null; } catch (e) { return e instanceof ConfigError ? e : Object.assign(new ConfigError([`not a ConfigError: ${e.message}`]), { wrong: true }); } };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'al-web-enterprise-'));
const cleanups = [];
const freePortEarly = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });

try {
  // ====================================================================== (a) characterization
  // ---------------------------------------------------------------- cleanOcr (web/server.mjs)
  // importing server.mjs has no side effects (it only starts when run as `node web/server.mjs`)
  {
    const { cleanOcr, startServer } = await import('../../web/server.mjs');
    ok(typeof cleanOcr === 'function' && typeof startServer === 'function', 'web/server.mjs imports cleanly (no server started)');
    const row = (block, par, line, conf, word) => ['5', '1', block, par, line, '1', '0', '0', '10', '10', String(conf), word].join('\t');
    const tsv = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      '4\t1\t1\t1\t1\t0\t0\t0\t10\t10\t-1\t',                   // a line row, not a word
      row(1, 1, 1, 95, 'Inbox'), row(1, 1, 1, 91, '(3)'), row(1, 1, 1, 40, 'blurry'),
      row(1, 1, 2, 90, '€'), row(1, 1, 2, 90, '>'), row(1, 1, 2, 90, 'G'),     // browser chrome icons
      row(2, 1, 1, 88, 'I'), row(2, 1, 1, 88, 'a'), row(2, 1, 1, 88, '7'), row(2, 1, 1, 88, 'x'),
      row(3, 1, 1, 99, 'Q'), row(3, 1, 1, 99, '!!'),             // nothing left with 2+ letters/digits
      row(4, 1, 1, 80, 'Bob Smith'), 'garbage'].join('\n');
    const out = cleanOcr(tsv);
    ok(out === 'Inbox (3)\nI a 7\nBob Smith', `cleanOcr keeps confident words, drops icons, groups by line: ${JSON.stringify(out)}`);
    ok(cleanOcr('') === '' && cleanOcr('header only') === '', 'cleanOcr of empty output is empty');
    const long = ['h', ...Array.from({ length: 2000 }, (_, i) => row(i, 1, 1, 99, 'word'))].join('\n');
    ok(cleanOcr(long).length === 4000, 'cleanOcr caps text at 4000 characters');
  }

  // ---------------------------------------------------------------- AI settings (ai-client.mjs)
  {
    const pub = publicAi({ baseUrl: 'https://litellm.example.com/v1', apiKey: 'sk-very-secret', model: 'm', visionModel: 'v', local: false });
    ok(!JSON.stringify(pub).includes('sk-very-secret') && pub.hasKey === true && !('apiKey' in pub), 'publicAi never returns the API key, only hasKey');
    ok(JSON.stringify(Object.keys(pub)) === JSON.stringify(['baseUrl', 'model', 'visionModel', 'local', 'hasKey']), `publicAi shape: ${Object.keys(pub)}`);
    ok(publicAi({}).hasKey === false && publicAi({}).local === true && publicAi({}).baseUrl === '', 'publicAi defaults: no key, local, empty address');
    ok(publicAi({ local: false }).local === false, 'publicAi keeps local=false');

    const err = (fn) => { try { fn(); return null; } catch (e) { return e; } };
    const e1 = err(() => mergeAiSettings(AI_DEFAULTS, { baseUrl: 'ftp://x', model: 'm' }));
    ok(e1?.status === 400 && /http:\/\/ or https:\/\//.test(e1.message), 'mergeAiSettings rejects non-http(s) addresses with 400');
    const e2 = err(() => mergeAiSettings(AI_DEFAULTS, { baseUrl: 'https://x.example/v1' }));
    ok(e2?.status === 400 && /model/.test(e2.message), 'mergeAiSettings needs a model with an address');
    ok(err(() => mergeAiSettings(AI_DEFAULTS, { baseUrl: 'http://a b/v1', model: 'm' }))?.status === 400, 'mergeAiSettings rejects addresses with spaces');
    const m = mergeAiSettings({ ...AI_DEFAULTS, apiKey: 'keep-me' }, { baseUrl: '  https://x.example/v1///  ', model: ` ${'m'.repeat(300)} `, apiKey: null, local: false });
    ok(m.baseUrl === 'https://x.example/v1' && m.model.length === 200 && m.apiKey === 'keep-me' && m.local === false, 'mergeAiSettings trims, strips trailing slashes, caps lengths, apiKey:null keeps the key');
    const m2 = mergeAiSettings({ ...AI_DEFAULTS, apiKey: 'old' }, { apiKey: 'x'.repeat(600), model: 42 });
    ok(m2.apiKey.length === 500 && m2.model === '', 'mergeAiSettings caps keys at 500 and treats non-strings as empty');
    ok(mergeAiSettings(AI_DEFAULTS, { baseUrl: '', model: '' }).baseUrl === '', 'mergeAiSettings allows clearing the address');
    ok(aiConfigured({ baseUrl: 'u', model: 'm' }) && !aiConfigured({ baseUrl: 'u' }) && !aiConfigured(null), 'aiConfigured needs address and model');
  }

  // ---------------------------------------------------------------- shared /api on SQLite (event-api.mjs)
  {
    const db = openDb(path.join(TMP, 'api.db'));
    cleanups.push(() => db.close());
    const state = { get: async () => db.getState(STATE_DEFAULTS), set: async (x) => db.setState(STATE_DEFAULTS, x) };
    const calls = [];
    const recorder = {
      name: 'web-container',
      async started(st) { calls.push(['started', st.current]); },
      async stopped() { calls.push(['stopped']); },
      async restarted(st) { calls.push(['restarted', st.only]); },
      async windows() { return []; },
      async storage() { return { kind: 'server', label: 'the container’s data volume', usage: 123 }; },
      async capture(request, st, helpers) { calls.push(['capture', st.recording, typeof helpers.snapshot, typeof helpers.noteFrame, await request.text()]); return new Response('{"ok":true}', { status: 200 }); },
      sharing: () => true,
      reader: () => null,
    };
    const quiet = { warn() {}, error() {}, info() {}, log() {} };
    const { api } = createEventApi({ db, state, flavour: 'web', kv: db.kv, recorder, log: quiet, featureOpts: () => ({ screenReader: false }) });
    const call = async (p, { method = 'GET', body } = {}) => {
      const r = await api(new Request(`http://local${p}`, { method, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }));
      const text = await r.text();
      let j = null; try { j = JSON.parse(text); } catch {}
      return { status: r.status, headers: r.headers, text, j };
    };

    let r = await call('/api/status');
    const want = ['demo', 'can_control', 'features', 'ai', 'recording', 'reachable', 'last_capture', 'audio', 'ollama', 'ollama_busy', 'session', 'focus', 'active', 'busy', 'sharing', 'reader', 'processing'];
    ok(r.status === 200 && JSON.stringify(Object.keys(r.j)) === JSON.stringify(want), `status shape: ${Object.keys(r.j ?? {})}`);
    ok(r.j.recording === false && r.j.session === null && r.j.ai === null && r.j.can_control === true && r.j.demo === false && r.j.sharing === true && r.j.processing === null, 'status: idle, no AI, sharing from the recorder, nothing being finished');
    ok(r.headers.get('cache-control') === 'no-store' && r.headers.get('x-content-type-options') === 'nosniff', 'API responses are no-store + nosniff');

    r = await call('/api/recording', { method: 'POST', body: { action: 'explode' } });
    ok(r.status === 400 && r.j.error === 'action must be start|stop|restart', 'recording: unknown action is 400');
    r = await call('/api/recording', { method: 'POST', body: { action: 'start', apps: [] } });
    ok(r.status === 400 && /at least one/.test(r.j.error), 'recording: empty app list is 400');
    r = await call('/api/recording', { method: 'POST', body: { action: 'restart' } });
    ok(r.status === 400 && r.j.error === 'restart needs apps', 'recording: restart without apps is 400');
    r = await call('/api/recording', { method: 'POST', body: { action: 'restart', apps: ['Chrome'] } });
    ok(r.status === 409 && r.j.error === 'not recording', 'recording: restart when idle is 409');
    r = await call('/api/recording', { method: 'POST', body: 'not json' });
    ok(r.status === 400, 'recording: a body that isn’t JSON is 400');

    r = await call('/api/capture', { method: 'POST', body: 'x' });
    ok(r.status === 200 && calls.at(-1)[0] === 'capture' && calls.at(-1)[1] === false && calls.at(-1)[2] === 'function' && calls.at(-1)[3] === 'function' && calls.at(-1)[4] === 'x',
      'capture is handed to the recorder with state, snapshot and noteFrame');

    r = await call('/api/recording', { method: 'POST', body: { action: 'start', name: '  Case <b>review</b>  ', typing: true, screenshots: false } });
    ok(r.status === 200 && r.j.ok === true && calls.some((c) => c[0] === 'started'), 'recording: start');
    r = await call('/api/status');
    const sid = r.j.session?.id;
    ok(r.j.recording === true && !!sid && r.j.active.typing === false, 'status while recording has the session; typing stays off when the flavour can’t record it');
    const t0 = Date.now();
    await db.put('events', { id: newEventId(), time: new Date(t0).toISOString(), app: 'Shared screen', action: 'app_switch', window: 'Inbox - Outlook' });
    await db.put('events', { id: newEventId(), time: new Date(t0 + 5).toISOString(), app: 'Shared screen', kind: 'screen', window: 'Inbox - Outlook', text: 'Quarterly report CASE-48213' });
    await new Promise((res) => setTimeout(res, 25));                // the feed ends at "now": let both events be in the past

    r = await call('/api/feed?limit=10');
    ok(r.status === 200 && Array.isArray(r.j) && r.j.length === 2 && r.j[0].kind === 'screen', 'feed: newest first');
    r = await call('/api/feed?q=case-48213');
    ok(r.j.length === 1 && r.j[0].text.includes('CASE-48213'), 'feed: case-insensitive search over text/window/url');
    r = await call('/api/feed?q=nothing-matches-this');
    ok(r.j.length === 0, 'feed: search with no match is empty');
    r = await call('/api/actions?minutes=5');
    ok(r.status === 200 && r.j.count >= 1 && r.j.scope === 'all apps' && Array.isArray(r.j.actions), `actions: ${r.j?.count} action(s), scope all apps`);
    r = await call('/api/actions?minutes=5&download=1');
    ok(/attachment; filename="activity-/.test(r.headers.get('content-disposition') ?? ''), 'actions download has an attachment name');

    r = await call(`/api/sessions/${sid}`, { method: 'DELETE' });
    ok(r.status === 409 && /still recording/.test(r.j.error), 'a recording session can’t be deleted');
    r = await call(`/api/sessions/${sid}?fresh=1`);
    ok(r.status === 200 && r.j.id === sid && r.j.ended_at === null && r.j.actions.length >= 1, 'fresh=1 snapshots the live session');

    r = await call('/api/recording', { method: 'POST', body: { action: 'stop' } });
    ok(r.status === 200 && calls.some((c) => c[0] === 'stopped'), 'recording: stop');
    r = await call('/api/sessions');
    const meta = r.j.sessions.find((s) => s.id === sid);
    ok(r.status === 200 && r.j.current === null && r.j.folder === 'the container’s data volume', 'sessions list: no current session, folder label from the recorder');
    ok(meta && meta.ended_at && meta.count >= 1 && meta.file.endsWith('.json') && Array.isArray(meta.apps) && !('actions' in meta) && !('captures' in meta), 'session meta: ended, counted, file name, no bulky fields');
    ok(meta.name === 'Case <b>review</b>', `session names: whitespace collapsed and trimmed, markup left for the UI to escape (${JSON.stringify(meta?.name)})`);

    r = await call(`/api/sessions/${sid}`, { method: 'POST', body: { name: 'Renamed' } });
    ok(r.status === 200 && r.j.name === 'Renamed', 'rename a session');
    r = await call(`/api/sessions/${sid}.json`);
    ok(r.status === 200 && /attachment/.test(r.headers.get('content-disposition')) && r.j.name === 'Renamed' && !('captures' in r.j), 'session .json download without screenshots');
    r = await call(`/api/sessions/${sid}.txt`);
    ok(r.status === 200 && /text\/plain/.test(r.headers.get('content-type')), 'session .txt download');
    r = await call('/api/sessions/no-such-session');
    ok(r.status === 404, 'unknown session is 404');
    r = await call('/api/sessions/..%2f..%2fetc');
    ok(r.status === 404, 'session ids outside [\\w-] are not routed');

    r = await call('/api/sessions/import', { method: 'POST', body: '{nope' });
    ok(r.status === 400 && r.j.error === 'not a JSON file', 'import: not JSON is 400');
    r = await call('/api/sessions/import', { method: 'POST', body: { hello: 'world' } });
    ok(r.status === 400, 'import: not a session is 400');
    const fixture = fs.readFileSync(path.join(ROOT, 'test/fixtures/parity-session-v2.json'), 'utf8');
    r = await call('/api/sessions/import', { method: 'POST', body: fixture });
    ok(r.status === 200 && r.j.imported === true && r.j.id && r.j.count > 0, 'import: a v2 session file');
    const imported = r.j.id;
    r = await call('/api/sessions/import', { method: 'POST', body: fixture });
    ok(r.status === 200 && r.j.id !== imported && r.j.id.startsWith(imported), 'import twice: second copy gets a free id');

    r = await call(`/api/sessions/${sid}`, { method: 'DELETE' });
    ok(r.status === 200 && r.j.ok === true, 'delete a finished session');
    r = await call(`/api/sessions/${sid}`, { method: 'DELETE' });
    ok(r.status === 404, 'delete again is 404');

    r = await call('/api/settings');
    ok(r.status === 200 && r.j.storage === 'server' && r.j.canPick === false && r.j.usage === 123, 'settings: server storage, no folder picker');
    r = await call('/api/settings', { method: 'POST', body: {} });
    ok(r.status === 400, 'settings: choosing a folder is 400');
    r = await call('/api/windows');
    ok(r.status === 200 && Array.isArray(r.j.windows), 'windows list');
    r = await call('/api/frame/123');
    ok(r.status === 404, 'unknown screenshot is 404');
    r = await call('/api/ollama');
    ok(r.status === 501, 'ollama route is 501 in this flavour');
    r = await call('/api/nope');
    ok(r.status === 404 && r.j.error === 'not found', 'unknown API route is 404');
    r = await call('/api/engagement');
    ok(r.status === 200 && r.j.session === null && r.j.ai === false, 'engagement with no session and no AI');
    r = await call('/api/ask', { method: 'POST', body: { question: 'hi' } });
    ok(r.status === 409, 'Ask AI without a model is 409');

    const bare = createEventApi({ db, state, flavour: 'web', kv: db.kv, log: quiet, recorder: { ...recorder, capture: undefined } });
    const b = await bare.api(new Request('http://local/api/capture', { method: 'POST', body: 'x' }));
    ok(b.status === 501, 'capture without a recorder that takes pictures is 501');
  }

  // ---------------------------------------------------------------- screen reader queue (web/vision.mjs)
  // A slow vision model (e.g. ~35 s a look) must not lose pages visited while it is busy, and Stop must wait for it.
  {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const jpeg = (tag) => Buffer.from(`\xff\xd8${tag}`, 'latin1');
    const tagOf = (u) => Buffer.from(u.slice(u.indexOf(',') + 1), 'base64').toString('latin1').slice(2);
    const PAGES = { al1: ['Chrome', 'Activity Log'], fb: ['Chrome', 'Messenger | Facebook', 'https://www.facebook.com/messages/t/42'],
      wx: ['Chrome', 'Weather forecast - Sydney', 'https://weather.example/sydney'], al2: ['Chrome', 'Activity Log'] };
    const makeAi = (delay) => {
      const looks = [];
      let release = null;
      const client = { json: async (_p, content) => {
        const imgs = content.filter((c) => c.type === 'image_url').map((c) => tagOf(c.image_url.url));
        looks.push(imgs.join('->'));
        if (delay === 'gate') await new Promise((r) => { release = r; }); else await sleep(delay);
        const [app, window, url] = PAGES[imgs.at(-1)] ?? ['Chrome', imgs.at(-1)];
        return { app, window, url: url ?? null, actions: imgs.at(-1) === 'fb' ? [{ type: 'typed', target: 'Message', text: 'see you at 10', entered: true }] : [], confidence: 0.9 };
      } };
      return { client, looks, open: () => release?.() };
    };
    const t = (i) => new Date(Date.UTC(2026, 11, 11, 0, 31, 36 + i)).toISOString();

    // slow model: all four pages arrive while the first look is still running
    let m = makeAi(150);
    let recorded = [], relabels = [];
    let r = createScreenReader({ ai: async () => m.client, record: async (e) => recorded.push(e), relabel: async (f, to, x) => relabels.push(x), log: { warn() {} }, settleMs: 5, maxWaitMs: 1000 });
    for (const [i, k] of ['al1', 'fb', 'wx', 'al2'].entries()) { r.frame(jpeg(k), t(i * 10), 'Shared window'); await sleep(20); }
    ok(r.stats().queued >= 2, `vision queue: pictures wait in order while the model is busy (${r.stats().queued} queued)`);
    await r.flush();
    ok(JSON.stringify(m.looks) === JSON.stringify(['al1', 'al1->fb', 'fb->wx', 'wx->al2']),
      `vision queue: every page is looked at in order, Facebook kept between the two Activity Log pictures (${m.looks.join(' | ')})`);
    ok(recorded.some((e) => e.action === 'text' && e.text === 'see you at 10' && e.time === t(10)) && recorded.some((e) => e.window === 'Messenger | Facebook'),
      'vision queue: the Messenger message is recorded at the time of its picture');
    ok(relabels.some((x) => x.app === 'Chrome' && x.window === 'Messenger | Facebook' && x.url === 'https://www.facebook.com/messages/t/42'),
      `relabel gets app, window and url (${JSON.stringify(relabels[1])})`);
    ok(r.stats().draining === false && r.stats().looks === 4 && r.stats().queued === 0, 'flush(): resolves once the queue is drained');

    // flush() takes the picture that has not settled yet, and reports draining meanwhile
    m = makeAi('gate'); recorded = [];
    r = createScreenReader({ ai: async () => m.client, record: async (e) => recorded.push(e), log: { warn() {} }, settleMs: 60_000, maxWaitMs: 120_000 });
    r.frame(jpeg('fb'), t(0), 'Shared window');
    ok(r.stats().queued === 1 && m.looks.length === 0, 'a picture still settling is pending, not looked at yet');
    const f = r.flush();
    await sleep(10);
    ok(m.looks.length === 1 && r.stats().draining === true, 'flush(): looks at the unsettled last picture at once and reports draining');
    m.open(); await f;
    ok(recorded.some((e) => e.text === 'see you at 10') && r.stats().draining === false, 'flush(): done after the last look');

    // bounded: a long backlog thins interior pictures, never the first or the latest
    m = makeAi('gate');
    r = createScreenReader({ ai: async () => m.client, record: async () => {}, log: { warn() {} }, settleMs: 1, maxWaitMs: 1000, maxQueue: 4 });
    r.frame(jpeg('p0'), t(0), 'w'); await sleep(10);                // the model is now busy with p0
    for (let i = 1; i <= 9; i++) { r.frame(jpeg(`p${i}`), t(i * (i === 9 ? 30 : 3)), 'w'); await sleep(8); }
    ok(r.stats().queued === 4 && r.stats().thinned === 5, `queue bounded at its limit (${r.stats().queued} queued, ${r.stats().thinned} thinned; default limit ${MAX_QUEUE})`);
    const order = [];
    const drained = r.flush();
    for (let i = 0; i < 6 && r.stats().draining; i++) { m.open(); await sleep(5); }
    await drained;
    for (const l of m.looks) order.push(l.split('->').at(-1));
    ok(order[0] === 'p0' && order[1] === 'p1' && order.at(-1) === 'p9', `thinning keeps the first and latest transitions (${order.join(', ')})`);

    // reset() (a new recording) cancels the drain and drops late answers for the old session
    m = makeAi('gate'); recorded = [];
    r = createScreenReader({ ai: async () => m.client, record: async (e) => recorded.push(e), log: { warn() {} }, settleMs: 1, maxWaitMs: 1000 });
    r.frame(jpeg('fb'), t(0), 'w'); await sleep(10);
    const old = r.flush();
    r.reset();
    await old;
    m.open(); await sleep(20);
    ok(recorded.length === 0 && r.app() === null, 'reset(): ends a pending flush, and the old session’s late answer is thrown away');
  }

  // ---------------------------------------------------------------- Enter, then a quick tab switch: the sent message's picture is kept
  {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const jpeg = (tag) => Buffer.from(`\xff\xd8${tag}`, 'latin1');
    const tagOf = (u) => Buffer.from(u.slice(u.indexOf(',') + 1), 'base64').toString('latin1').slice(2);
    const looks = [], recorded = [];
    const client = { json: async (prompt, content) => {
      const imgs = content.filter((c) => c.type === 'image_url').map((c) => tagOf(c.image_url.url));
      looks.push({ imgs: imgs.join('->'), prompt });
      await sleep(20);
      const last = imgs.at(-1);
      if (last === 'sent') return { app: 'Chrome', window: 'Messenger | Facebook', url: 'https://www.facebook.com/messages/t/42', actions: [{ type: 'typed', target: 'Message', text: 'all good man i was drunk', entered: true }], confidence: 0.95 };
      return { app: 'Chrome', window: last === 'al' ? 'Activity Log' : 'Messenger | Facebook', actions: [], confidence: 0.9 };
    } };
    const r = createScreenReader({ ai: async () => client, record: async (e) => recorded.push(e), log: { warn() {} } });   // real 3 s settle
    const draft = 'Messenger Facebook Bob Smith Active now Chats all good man Type a message';
    const sent = 'Messenger Facebook Bob Smith Active now Chats Sending.';
    const al = 'Activity Log Timeline Actions Sessions Engagement AI summary Recording everything just now Stop';
    const t = (s) => new Date(Date.UTC(2026, 11, 11, 0, 32, s)).toISOString();
    r.frame(jpeg('draft'), t(12), 'Shared window', draft); await sleep(30);
    r.frame(jpeg('sent'), t(14), 'Shared window', sent); await sleep(30);       // Enter: 2 s later, well inside the 3 s settle
    ok(r.stats().queued === 1 && r.stats().committed === 0, 'typing then Enter in the same chat: still one picture settling (the draft is replaced)');
    r.frame(jpeg('al'), t(16), 'Shared window', al);                             // 2.4 s later: back to Activity Log
    ok(r.stats().committed === 1, 'switching page within the settle time queues the sent-message picture at once');
    await r.flush();
    ok(looks.map((x) => x.imgs).join(' | ') === 'sent | sent->al' && recorded.some((e) => e.action === 'text' && e.text === 'all good man i was drunk' && e.time === t(14) && e.entered === true),
      `the sent-message picture is read, not overwritten (${looks.map((x) => x.imgs).join(' | ')})`);
    ok(/COMPLETE message exactly as sent/.test(looks[0].prompt) && /coloured or dark chat bubbles/.test(looks[0].prompt), 'the prompt asks for the complete sent message, read inside chat bubbles');
    const F = (title, text) => ({ title, text, words: new Set(text.toLowerCase().split(/\W+/).filter((w) => w.length > 1)) });
    ok(!isTransition(F('Shared window', draft), F('Shared window', draft + ' extra')) && isTransition(F('Inbox | Outlook', 'a'), F('Messenger | Facebook', 'a'))
      && !isTransition(F('Shared window', 'a'), F('Chrome - Shared window', 'b')) && isTransition(F('Shared window', 'Sent'), F('Shared window', 'Sent ok')),
      'isTransition: different page text, a specific title change or a sent marker; not generic-title churn');
  }

  // ---------------------------------------------------------------- pictures for the AI after a restart: the session's saved screenshots
  {
    const db = openDb(path.join(TMP, 'frames.db'));
    cleanups.push(() => db.close());
    const state = { get: async () => db.getState(STATE_DEFAULTS), set: async (x) => db.setState(STATE_DEFAULTS, x) };
    const recorder = { name: 'web-container', async started() {}, async stopped() {}, async restarted() {}, async windows() { return []; }, async storage() { return { kind: 'server', label: 'x' }; } };
    const ev = createEventApi({ db, state, flavour: 'web', kv: db.kv, recorder, log: { warn() {}, error() {}, info() {}, log() {} }, featureOpts: () => ({ screenReader: true }) });
    const post = (p, b) => ev.api(new Request(`http://local${p}`, { method: 'POST', body: JSON.stringify(b) }));
    await post('/api/recording', { action: 'start', screenshots: true });
    const id = (await state.get()).current, s0 = await db.get('sessions', id);
    const at = (ms) => new Date(Date.parse(s0.started_at) + ms).toISOString();
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7]);
    await db.put('frames', { id: 501, blob: new Blob([bytes], { type: 'image/jpeg' }), size: bytes.length, time: at(40) });
    await db.put('events', { id: newEventId(), time: at(40), kind: 'screen', app: 'Chrome', window: 'Messenger | Facebook', url: 'https://www.facebook.com/messages/t/42', text: 'Sending.', frame: 501 });
    await db.put('frames', { id: 502, blob: new Blob([new Uint8Array([0xff, 0xd8, 1])], { type: 'image/jpeg' }), size: 3, time: at(70) });
    await db.put('events', { id: newEventId(), time: at(70), kind: 'screen', app: 'Chrome', window: 'Activity Log', text: 'Activity Log', frame: 502 });
    await new Promise((r) => setTimeout(r, 120));
    await post('/api/recording', { action: 'stop' });
    await ev.finished();
    const saved = await db.get('sessions', id);
    ok(saved.captures?.length === 2, `the finished session keeps its screenshots (${saved.captures?.length})`);
    let f = await ev.frames({ time: at(38), sessionId: id });
    ok(f.length >= 1 && f[0].frame === 501 && f[0].buf instanceof Uint8Array && !Buffer.isBuffer(f[0].buf) && [...f[0].buf].join() === [...bytes].join(),
      'frames(): with no recent pictures, the saved screenshot closest to the time comes back as plain Uint8Array bytes');
    f = await ev.frames({ platform: 'facebook.com', sessionId: id });
    ok(f.length === 1 && f[0].frame === 501, 'frames(): by platform, from the saved screenshots when nothing is in memory');
    ok((await ev.frames({ time: at(38) })).length === 0 && (await ev.frames({ time: at(120_000), sessionId: id })).length === 0 && (await ev.frames({ time: at(38), sessionId: '../x' })).length === 0,
      'frames(): nothing without a session, outside 30 s, or for an invalid session id');
  }

  // ---------------------------------------------------------------- pictures for profile pictures: never Activity Log, the platform's own first
  {
    const db = openDb(path.join(TMP, 'frames-own.db'));
    cleanups.push(() => db.close());
    const state = { get: async () => db.getState(STATE_DEFAULTS), set: async (x) => db.setState(STATE_DEFAULTS, x) };
    const recorder = { name: 'web-container', async started() {}, async stopped() {}, async restarted() {}, async windows() { return []; }, async storage() { return { kind: 'server', label: 'x' }; } };
    const ev = createEventApi({ db, state, flavour: 'web', kv: db.kv, recorder, log: { warn() {}, error() {}, info() {}, log() {} }, featureOpts: () => ({ screenReader: true }) });
    const post = (p, b) => ev.api(new Request(`http://local${p}`, { method: 'POST', body: JSON.stringify(b) }));
    await post('/api/recording', { action: 'start', screenshots: true });
    const id = (await state.get()).current, s0 = await db.get('sessions', id);
    const at = (ms) => new Date(Date.parse(s0.started_at) + ms).toISOString();
    const jpg = (n) => new Blob([new Uint8Array([0xff, 0xd8, n])], { type: 'image/jpeg' });
    const shot = async (frame, ms, e) => { await db.put('frames', { id: frame, blob: jpg(frame % 256), size: 3, time: at(ms) }); await db.put('events', { id: newEventId(), time: at(ms), kind: 'screen', frame, ...e }); };
    await shot(601, 40, { app: 'Chrome', window: 'Messenger | Facebook', url: 'https://www.facebook.com/messages/t/42', text: 'Bob Smith Active now' });
    await shot(602, 42, { app: 'Chrome', window: 'Activity Log', url: 'http://localhost:8080/', text: 'Activity Log Start recording' });
    await shot(603, 44, { app: 'Outlook', window: 'Inbox - Outlook', text: 'Quarterly report' });
    await new Promise((r) => setTimeout(r, 120));
    await post('/api/recording', { action: 'stop' });
    await ev.finished();
    const mem = (ms, e) => ev.noteFrame({ buf: new Uint8Array([0xff, 0xd8, 0]), time: at(ms), ...e });
    mem(40, { app: 'Shared screen', window: 'Shared window', text: 'Bob Smith Active now' });         // same moment as 601, not relabelled
    mem(41, { app: 'Shared screen', window: 'Shared window', text: 'Activity Log Load earlier activity' });
    mem(41.5, { app: 'Chrome', window: 'Shared window', url: 'localhost:3050', text: 'Timeline' });   // scheme-less localhost from vision
    mem(43, { app: 'Shared screen', window: 'Shared window', text: 'Activity Log  x  Messenger\nSearch Messenger\nBob Smith\nActive now' });
    let f = await ev.frames({ time: at(42), sessionId: id, max: 5 });
    ok(f.length && !f.some((x) => x.time === at(41) || x.time === at(41.5) || x.frame === 602),
      `frames(): Activity Log's own screens (including scheme-less localhost) are never sent to the AI (${f.map((x) => x.frame ?? x.time.slice(20, 23)).join(', ')})`);
    ok(f.some((x) => x.time === at(43)), 'frames(): a Messenger screenshot whose browser tab bar mentions Activity Log is kept');
    ok(f.filter((x) => x.time === at(40)).length === 1 && f.find((x) => x.time === at(40))?.frame === 601,
      'frames(): for the same moment the saved (relabelled) screenshot wins over the picture in memory');
    f = await ev.frames({ platform: 'facebook.com', time: at(43), sessionId: id });
    ok(f[0]?.frame === 601 && f.every((x) => x.frame === 601 || x.app === 'Chrome'),
      `frames(): the platform's own screenshot comes before nearer pictures of anything else (${f.map((x) => x.frame ?? x.app).join(', ')})`);
    f = await ev.frames({ platform: 'facebook.com', sessionId: id });
    ok(f.length === 1 && f[0].frame === 601, 'frames(): no recent picture of the platform: falls back to the saved screenshots even with pictures in memory');
    ok((await ev.frames({ platform: 'app:outlook', sessionId: null })).length === 0, 'frames(): no match and no session: nothing');
    const n = ev.relabelFrames(at(42), at(43), { app: 'Chrome', window: 'Messenger | Facebook', url: 'https://www.facebook.com/messages/t/42' });
    f = await ev.frames({ platform: 'facebook.com', sessionId: id });
    ok(n === 1 && f.length === 1 && f[0].time === at(43) && f[0].window === 'Messenger | Facebook' && f[0].url === 'https://www.facebook.com/messages/t/42',
      `relabelFrames(): pictures in memory get the app, window and address the screen reader named (${n})`);
    ok(ev.relabelFrames(at(42), at(43), { app: 'Chrome', window: 'Messenger | Facebook', url: 'https://www.facebook.com/messages/t/42' }) === 0
      && ev.relabelFrames(null, null, { app: 'Chrome' }) === 0, 'relabelFrames(): running it again, or without a range, changes nothing');
  }

  // ---------------------------------------------------------------- Stop drains the screen reader, then rebuilds the session
  {
    const db = openDb(path.join(TMP, 'drain.db'));
    cleanups.push(() => db.close());
    const state = { get: async () => db.getState(STATE_DEFAULTS), set: async (x) => db.setState(STATE_DEFAULTS, x) };
    const fake = await startFakeAi();
    cleanups.push(() => fake.close());
    let releaseDrain, drainCalls = 0;
    const order = [];
    const recorder = { name: 'web-container', async started() {}, async stopped() { order.push('stopped'); }, async restarted() {}, async windows() { return []; },
      async storage() { return { kind: 'server', label: 'x' }; },
      drain: () => { drainCalls++; order.push('drain'); return new Promise((r) => { releaseDrain = r; }); } };
    const quiet = { warn() {}, error() {}, info() {}, log() {} };
    const ev = createEventApi({ db, state, flavour: 'web', kv: db.kv, recorder, log: quiet, featureOpts: () => ({ screenReader: true }),
      aiDefaults: { baseUrl: fake.url, model: 'fake-model', visionModel: 'fake-model', local: true } });
    const call = async (p, body) => { const r = await ev.api(new Request(`http://local${p}`, { method: 'POST', body: JSON.stringify(body) })); return { status: r.status, j: await r.json().catch(() => null) }; };
    await call('/api/recording', { action: 'start', name: 'Share test' });
    const id = (await state.get()).current;
    const s0 = await db.get('sessions', id);
    const at = (ms) => new Date(Date.parse(s0.started_at) + ms).toISOString();
    await db.put('events', { id: newEventId(), time: at(5), kind: 'screen', app: 'Shared screen', window: 'Shared window', text: 'Activity Log Start recording' });
    await new Promise((r) => setTimeout(r, 200));               // the share ran for a moment (the screen reader's actions are timed within it)
    const t0 = Date.now();
    const stop = await call('/api/recording', { action: 'stop' });
    const took = Date.now() - t0;
    let s1 = await db.get('sessions', id);
    ok(stop.status === 200 && took < 2000 && s1.ended_at && s1.count === 0 && drainCalls === 1 && (await state.get()).recording === false,
      `Stop answers at once (${took} ms) with the session saved, while the screen reader still drains`);
    // the screen reader catches up after Stop: its actions are timed during the session
    await db.put('events', { id: newEventId(), time: at(20), seen: true, app: 'Chrome', window: 'Messenger | Facebook', action: 'window_focus', url: 'https://www.facebook.com/messages/t/42' });
    await db.put('events', { id: newEventId(), time: at(25), seen: true, app: 'Chrome', window: 'Messenger | Facebook', action: 'text', element: 'Message', text: 'see you at 10', entered: true });
    await new Promise((r) => setTimeout(r, 50));
    ok(!fake.calls.some((c) => /^Write a short/.test(c)), 'no summary is written while the screen reader is still draining');
    releaseDrain();
    await ev.finished();
    for (let i = 0; i < 100 && !(await db.get('sessions', id)).summary; i++) await new Promise((r) => setTimeout(r, 50));
    s1 = await db.get('sessions', id);
    ok(s1.count >= 2 && s1.actions.some((a) => a.text === 'see you at 10') && order.join() === 'stopped,drain',
      `after the drain the session is rebuilt from the store (${s1.count} actions) before engagements run`);
    ok(s1.summary?.text && s1.engagements.some((e) => e.platform === 'facebook.com' && e.kind === 'message_sent'),
      `then engagements and the summary are written from the full session (${s1.engagements.length} engagements)`);

    ok(s1.finalized === true, 'DD-01: the post-Stop refresh marks the session finalized');
    // a finalized session isn't refreshed again by "Look again" (its raw activity may have been pruned since)
    await db.put('events', { id: newEventId(), time: at(30), seen: true, app: 'Chrome', window: 'Messenger | Facebook', action: 'text', element: 'Message', text: 'bringing the notes', entered: true });
    await call(`/api/sessions/${id}/build`, { what: 'all' });
    let s2 = await db.get('sessions', id);
    ok(s2.count === s1.count && !s2.actions.some((a) => a.text === 'bringing the notes'), `DD-01: Look again on a finalized session doesn't refresh it (${s2.count})`);
    // one whose post-Stop refresh never finished (e.g. the server restarted) is refreshed first
    const buildingNow = async () => (await (await ev.api(new Request(`http://local/api/sessions/${id}/engagement`))).json()).building;
    for (let i = 0; i < 200 && (await buildingNow()); i++) await new Promise((r) => setTimeout(r, 50));
    s2 = await db.get('sessions', id); delete s2.finalized; await db.put('sessions', s2);
    const b = await call(`/api/sessions/${id}/build`, { what: 'all' });
    s2 = await db.get('sessions', id);
    ok(b.status === 202 && s2.actions.some((a) => a.text === 'bringing the notes') && s2.count === s1.count + 1, `Build summary and engagements refreshes an unfinalized finished session's actions first (${s2.count})`);
  }

  // ---------------------------------------------------------------- PROC-02: what is still being finished after Stop (/api/status, /api/sessions)
  // reading (the screen reader drains) → saving (the session is refreshed) → building (engagements + summary) → null
  {
    const raw = openDb(path.join(TMP, 'proc.db'));
    cleanups.push(() => raw.close());
    let releaseSave = null;
    const saveGate = new Promise((r) => { releaseSave = r; });
    // the post-Stop refresh writes the session with finalized: true; hold that write so 'saving' can be seen
    const db = { ...raw, put: async (store, v) => { if (store === 'sessions' && v?.finalized) await saveGate; return raw.put(store, v); } };
    const state = { get: async () => raw.getState(STATE_DEFAULTS), set: async (x) => raw.setState(STATE_DEFAULTS, x) };
    let releaseAi = null;
    const aiGate = new Promise((r) => { releaseAi = r; });
    const aiSrv = http.createServer(async (rq, rs) => {
      for await (const _ of rq);
      if (rq.url.endsWith('/models')) { rs.writeHead(200, { 'Content-Type': 'application/json' }); return rs.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model' }] })); }
      await aiGate;
      rs.writeHead(200, { 'Content-Type': 'application/json' });
      rs.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ text: 'Done.', bullets: [] }) } }] }));
    });
    await new Promise((r) => aiSrv.listen(0, '127.0.0.1', r));
    cleanups.push(() => { aiSrv.closeAllConnections?.(); aiSrv.close(); });
    let releaseDrain = null, queued = 3;
    const recorder = { name: 'web-container', async started() {}, async stopped() {}, async restarted() {}, async windows() { return []; },
      async storage() { return { kind: 'server', label: 'x' }; },
      drain: () => new Promise((r) => { releaseDrain = r; }), reader: () => ({ queued }) };
    const quiet = { warn() {}, error() {}, info() {}, log() {} };
    const ev = createEventApi({ db, state, flavour: 'web', kv: raw.kv, recorder, log: quiet, featureOpts: () => ({ screenReader: true }),
      aiDefaults: { baseUrl: `http://127.0.0.1:${aiSrv.address().port}/v1`, model: 'fake-model', visionModel: '', local: true } });
    const get = async (p) => (await ev.api(new Request(`http://local${p}`))).json();
    const post = async (p, b) => (await ev.api(new Request(`http://local${p}`, { method: 'POST', body: JSON.stringify(b) }))).status;
    await raw.put('sessions', { id: '2026-12-10_09-00-00', name: 'Older', started_at: '2026-12-10T09:00:00.000Z', ended_at: '2026-12-10T09:30:00.000Z', actions: [], finalized: true });
    const idle = await get('/api/status');
    ok('processing' in idle && idle.processing === null, 'PROC-02: idle: /api/status says processing: null');
    const idleRows = (await get('/api/sessions')).sessions;
    ok(idleRows.every((r) => !('processing' in r)), 'PROC-02: idle: no Sessions row carries a processing field (shapes unchanged)');
    await post('/api/recording', { action: 'start', name: 'Proc test' });
    const id = (await state.get()).current;
    ok((await get('/api/status')).processing === null, 'PROC-02: recording: nothing is being finished yet');
    await raw.put('events', { id: newEventId(), time: new Date().toISOString(), kind: 'screen', app: 'Shared screen', window: 'Shared window', text: 'Case notes' });
    ok(await post('/api/recording', { action: 'stop' }) === 200, 'PROC-02: Stop answers');
    const stageOf = async () => (await get('/api/status')).processing;
    const waitStage = async (want) => { for (let i = 0; i < 200; i++) { const p = await stageOf(); if (want === null ? p === null : p?.[0]?.stage === want) return p; await new Promise((r) => setTimeout(r, 25)); } return 'timeout'; };
    let p = await stageOf();
    ok(JSON.stringify(p) === JSON.stringify([{ id, name: 'Proc test', stage: 'reading', remaining: 3 }]), `PROC-02: right after Stop: reading, with the screen reader's pictures left (${JSON.stringify(p)})`);
    let rows = (await get('/api/sessions')).sessions;
    ok(JSON.stringify(rows.find((r) => r.id === id)?.processing) === JSON.stringify({ stage: 'reading', remaining: 3 }) && !('processing' in rows.find((r) => r.name === 'Older')),
      'PROC-02: Sessions: the stopped session\'s row says reading (3 left); the older row is unchanged');
    queued = 1;
    ok((await stageOf())?.[0]?.remaining === 1, 'PROC-02: remaining follows the screen reader\'s queue');
    for (let i = 0; i < 100 && !releaseDrain; i++) await new Promise((r) => setTimeout(r, 10));
    releaseDrain();
    p = await waitStage('saving');
    ok(p !== 'timeout' && p.length === 1 && p[0].id === id && p[0].remaining === 0, `PROC-02: then saving (${JSON.stringify(p)})`);
    rows = (await get('/api/sessions')).sessions;
    ok(rows.find((r) => r.id === id)?.processing?.stage === 'saving', 'PROC-02: Sessions row says saving');
    releaseSave();
    p = await waitStage('building');
    ok(p !== 'timeout' && p.length === 1 && p[0].id === id && p[0].name === 'Proc test', `PROC-02: then building (engagements + summary) (${JSON.stringify(p)})`);
    rows = (await get('/api/sessions')).sessions;
    ok(rows.find((r) => r.id === id)?.processing?.stage === 'building' && (await raw.get('sessions', id)).finalized === true, 'PROC-02: Sessions row says building, the session is finalized');
    releaseAi();
    p = await waitStage(null);
    rows = (await get('/api/sessions')).sessions;
    ok(p === null && rows.every((r) => !('processing' in r)) && (await raw.get('sessions', id)).summary?.text === 'Done.',
      'PROC-02: once the summary is written: processing is null again and no row carries it');
  }

  // ---------------------------------------------------------------- relabel (web/server.mjs): app, window and url on screen rows
  {
    const { relabelScreens } = await import('../../web/server.mjs');
    const db = openDb(path.join(TMP, 'relabel.db'));
    cleanups.push(() => db.close());
    const T = (s) => new Date(Date.UTC(2026, 11, 11, 0, 32, s)).toISOString();
    await db.put('events', { id: 'r1', time: T(1), kind: 'screen', app: 'Shared screen', window: 'Shared window', text: 'Messenger Bob' });
    await db.put('events', { id: 'r2', time: T(2), kind: 'screen', app: 'Shared screen', window: 'Chrome - Shared window', text: 'Messenger Bob' });
    await db.put('events', { id: 'r3', time: T(3), kind: 'screen', app: 'Shared screen', window: 'Quarterly report.xlsx', text: 'cells' });
    await db.put('events', { id: 'r4', time: T(9), kind: 'screen', app: 'Shared screen', window: 'Shared window', text: 'later' });
    const n = await relabelScreens(db, T(0), T(5), { app: 'Chrome', window: 'Messenger | Facebook', url: 'https://www.facebook.com/messages/t/42' });
    const [r1, r2, r3, r4] = await Promise.all(['r1', 'r2', 'r3', 'r4'].map(async (id) => (await db.range(T(0), T(10), { limit: 10, filter: (e) => e.id === id })).list[0]));
    ok(n === 3 && r1.app === 'Chrome' && r1.window === 'Messenger | Facebook' && r1.url === 'https://www.facebook.com/messages/t/42' && r2.window === 'Messenger | Facebook',
      `relabel: generic screen rows get the app, window and address the screen reader named (${n} rows)`);
    ok(r3.app === 'Chrome' && r3.window === 'Quarterly report.xlsx' && r4.app === 'Shared screen', 'relabel: a specific window title is kept; rows outside the range are untouched');
    ok(await relabelScreens(db, T(0), T(5), { app: 'Chrome', window: 'Messenger | Facebook', url: 'https://www.facebook.com/messages/t/42' }) === 0, 'relabel: running it again changes nothing');
    const src = fs.readFileSync(path.join(ROOT, 'web', 'server.mjs'), 'utf8');
    ok(/relabel: async \(from, to, seen\) => \{ events\?\.relabelFrames\(from, to, seen\); return relabelScreens\((proxyDb|db), from, to, seen\); \}/.test(src) && /(VISION|vision)\.flush\(\)/.test(src) && /DRAIN_MAX_MS = 180_000/.test(src),
      'web/server.mjs wires relabelScreens and relabelFrames into the screen reader; recorder.drain() flushes it within 180 s');
    ok(/noteFrame\(\{ buf, time: now, app: APP, window: title, text \}\)/.test(src) && /const ev = \{ id: newEventId\(\), time: now, app: APP, kind: 'screen'/.test(src) && !/reader\?\.(url|app)\(\)/.test(src),
      'web/server.mjs: a new picture is not stamped with the address the screen reader named for an earlier one, and carries its text');
  }

  // ---------------------------------------------------------------- Slice 2A: persistence after prune, pending builds, locked rename
  // DD-01: rebuilding a session whose raw activity was pruned keeps its actions and screenshots
  {
    const db = openDb(path.join(TMP, 'dd01.db'));
    cleanups.push(() => db.close());
    const state = { get: async () => db.getState(STATE_DEFAULTS), set: async (x) => db.setState(STATE_DEFAULTS, x) };
    const quiet = { warn() {}, error() {}, info() {}, log() {} };
    const recorder = { name: 'web-container', async started() {}, async stopped() {}, async restarted() {}, async windows() { return []; }, async storage() { return { kind: 'server', label: 'x' }; } };
    const ev = createEventApi({ db, state, flavour: 'web', kv: db.kv, recorder, log: quiet });
    const old = Date.now() - 60 * 864e5, at = (s) => new Date(old + s * 1000).toISOString();
    for (const [i, t] of ['standup notes', 'ticket CASE-1', 'reply sent'].entries())
      await db.put('events', { id: newEventId(), time: at(10 + i * 10), app: 'Notepad', window: 'notes.txt', action: 'text', text: t, entered: true });
    for (const f of [101, 102]) {
      await db.put('frames', { id: f, blob: new Blob([new Uint8Array([0xff, 0xd8, f])], { type: 'image/jpeg' }), size: 1000, time: at(f - 90) });
      await db.put('events', { id: newEventId(), time: at(f - 90), kind: 'screen', app: 'Notepad', window: 'notes.txt', text: 'notes', frame: f });
    }
    const id = '2026-10-01_09-00-00';
    await db.put('sessions', { format: 'activity-log-session', version: 2, id, name: 'Old', started_at: at(0), ended_at: at(60), screenshots: true, actions: [] });
    const build = () => ev.api(new Request(`http://local/api/sessions/${id}/build`, { method: 'POST', body: '{"what":"all"}' }));
    await build();
    const s1 = await db.get('sessions', id);
    await ev.prune(30);
    ok((await db.range(at(0), at(60), { limit: 10 })).list.length === 0 && (await db.get('frames', 101)), 'DD-01 setup: prune deleted the raw activity, kept the session\'s screenshots');
    await build();
    const s2 = await db.get('sessions', id);
    ok(s1.count >= 3 && s2.count === s1.count && s2.actions.length === s1.actions.length && s2.actions.some((a) => a.text === 'reply sent'),
      `DD-01: Build after prune keeps the session's actions (${s1.count} -> ${s2.count})`);
    ok(s1.captures?.length === 2 && s2.captures?.length === 2 && s2.captures_bytes === 2000 && s2.captures.map((x) => x.frame).join() === '101,102',
      `DD-01: Build after prune keeps the screenshots, merged by frame (${s2.captures?.map((x) => x.frame).join()}, ${s2.captures_bytes} bytes)`);
    // a newer screen row relabelled since replaces its capture's labels, the other is kept
    await db.put('events', { id: newEventId(), time: new Date(Date.now() - 1000).toISOString(), kind: 'screen', app: 'x', text: 'y', frame: 999 });
    await db.put('sessions', { ...s2, ended_at: new Date().toISOString() });
    await build();
    const s3 = await db.get('sessions', id);
    ok(s3.captures.length === 2 && s3.actions.length === s1.actions.length, 'DD-01: frames without a saved picture are not added; nothing is dropped');
    // rename under the lock: an engagement save racing with it doesn't put the old name back (DD-04)
    const rename = ev.api(new Request(`http://local/api/sessions/${id}`, { method: 'POST', body: JSON.stringify({ name: 'Renamed' }) }));
    const slow = ev.api(new Request(`http://local/api/sessions/${id}/build`, { method: 'POST', body: '{"what":"all"}' }));
    const [rr] = await Promise.all([rename, slow]);
    ok(rr.status === 200 && (await rr.json()).name === 'Renamed' && (await db.get('sessions', id)).name === 'Renamed', 'DD-04: rename is saved under the session lock and survives a concurrent rebuild');
    const r404 = await ev.api(new Request('http://local/api/sessions/2020-01-01_00-00-00', { method: 'POST', body: '{"name":"x"}' }));
    ok(r404.status === 404, 'DD-04: renaming a missing session is 404');
    const src = fs.readFileSync(path.join(ROOT, 'event-api.mjs'), 'utf8'), win = fs.readFileSync(path.join(ROOT, 'sp-viewer.mjs'), 'utf8');
    ok(/const name = await locked\(async \(\) => \{\s*const s = await db\.get\('sessions', id\);/.test(src) && /const name = await locked\(async \(\) => \{\s*const s = await sessions\.get\(sm\[1\]\);/.test(win),
      'DD-04: event-api.mjs and sp-viewer.mjs both rename inside locked()');
    ok(/shareable\([sf], \{ avatars: /.test(src) && /shareable\(s, \{ avatars: /.test(win) && /const base = fileBase\(s\);/.test(win) && !/withoutAvatars/.test(win.split('/api/sessions/')[0] + src),
      'DD-05: both servers export through session-format shareable() with fileBase() names');
  }

  // DD-02: Stop says a build is on its way while the recorder drains; a build running then runs again afterwards
  {
    const { createAiService } = await import('../../ai-service.mjs');
    const fake = await startFakeAi();
    cleanups.push(() => fake.close());
    const store = new Map([['s1', { id: 's1', started_at: '2026-12-11T00:00:00.000Z', ended_at: '2026-12-11T00:10:00.000Z', actions: [] }]]);
    const kvm = new Map();
    let gate = null, calls = 0;
    const svc = createAiService({ flavour: 'web', log: { warn() {}, error() {}, info() {}, log() {} },
      kv: { get: async (k) => kvm.get(k), set: async (k, v) => { kvm.set(k, v); } },
      aiDefaults: { baseUrl: fake.url, model: 'fake-model', visionModel: 'fake-model', local: true },
      sessions: { get: async (id) => structuredClone(store.get(id)), update: async (id, fn) => { const s = store.get(id); if (s) fn(s); }, currentId: async () => null },
      actionsOf: async () => { calls++; if (gate) await gate.p; return []; },
      screens: async () => [], frames: async () => [] });
    const engagement = async () => (await (await svc.api(new Request('http://local/api/engagement?session=s1'))).json()).building;
    const hold = () => { let r; gate = { p: new Promise((x) => { r = x; }) }; gate.open = () => { const g = gate; gate = null; r(); return g; }; };
    ok(await svc.pending('s1') === true && (await engagement())?.waiting === true, 'DD-02: pending() shows a build on its way (waiting) while Stop drains');
    hold();
    ok(svc.build('s1', 'all', { rescan: true }) === true && !(await engagement())?.waiting, 'DD-02: a build takes over a waiting entry');
    for (let i = 0; i < 50 && calls < 1; i++) await new Promise((r) => setTimeout(r, 10));
    ok(await svc.pending('s1') === false && !(await engagement())?.waiting, 'DD-02: pending() does not replace a build that is running');
    ok(svc.build('s1', 'all') === false, 'DD-02: a second build is not started while one runs');
    await svc.stopped('s1');                                   // the post-drain build arrives while the first is still running
    gate.open();
    for (let i = 0; i < 200 && (calls < 2 || (await engagement())); i++) await new Promise((r) => setTimeout(r, 20));
    ok(calls === 2 && (await engagement()) === null, `DD-02: the post-drain build reruns after the one in flight (${calls} builds)`);
    const src = fs.readFileSync(path.join(ROOT, 'event-api.mjs'), 'utf8');
    ok(/svc\.pending\?\.\(id\)[^\n]*\n\s*try \{ await recorder\.drain/.test(src), 'DD-02: finishLater() marks the build pending before draining');
  }

  // DD-11: shutdown lets the screen reader read its queued pictures before the final snapshot
  {
    const { startServer: start } = await import('../../web/server.mjs');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let looks = 0;
    const ai = http.createServer(async (rq, rs) => {
      const send = (b) => { rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(b)); };
      if (rq.url === '/v1/models') return send({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] });
      let b = ''; for await (const x of rq) b += x;
      const sys = JSON.parse(b).messages.find((m) => m.role === 'system')?.content ?? '';
      if (/^You watch screenshots/.test(sys)) {
        looks++; await sleep(400);
        return send({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ app: 'Chrome', window: 'Messenger | Bob', url: 'https://www.facebook.com/messages/t/9',
          actions: [{ type: 'typed', target: 'Message', text: 'read before shutdown', entered: true }], confidence: 0.9 }) } }] });
      }
      send({ choices: [{ message: { role: 'assistant', content: '{}' } }] });
    });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    cleanups.push(() => ai.close());
    const data = path.join(TMP, 'dd11');
    const cfg = loadConfig({ AL_DATA: data, AL_PORT: String(await freePortEarly()), AL_SHUTDOWN_GRACE_MS: '8000', AI_BASE_URL: `http://127.0.0.1:${ai.address().port}/v1`, AI_MODEL: 'fake-model', AI_VISION_MODEL: 'fake-model' });
    const logs = [];
    const lg = Object.fromEntries(['debug', 'info', 'warn', 'error'].map((k) => [k, (m, f) => logs.push([k, m, f])]));
    lg.child = () => lg;
    const app = await start(cfg, { log: lg, drainDelayMs: 0 }).catch((e) => ({ error: e }));
    if (app.error) ok(false, `DD-11: server starts (${app.error.message})`);
    else {
      const H = { 'x-sp-viewer': '1', host: `localhost:${app.port}` };
      const post = (p, body, h = {}) => fetch(`http://127.0.0.1:${app.port}${p}`, { method: 'POST', headers: { ...H, ...h }, body });
      ok((await post('/api/recording', '{"action":"start","name":"Shutdown"}', { 'content-type': 'application/json' })).status === 200, 'DD-11 setup: recording');
      const cap = await post('/api/capture', new Uint8Array([0xff, 0xd8, 1, 2, 3]), { 'content-type': 'image/jpeg', 'x-al-title': 'Shared%20window' });
      ok(cap.status === 200, `DD-11 setup: a picture is captured (${cap.status})`);
      await app.shutdown('test');
      const db2 = openDb(path.join(data, 'activity-log.db'));
      const st = await db2.getState(STATE_DEFAULTS), s = st.current && await db2.get('sessions', st.current);
      db2.close();
      ok(looks === 1 && s?.actions?.some((a) => a.text === 'read before shutdown'),
        `DD-11: the queued picture is read before the final snapshot (${looks} looks, ${s?.actions?.length ?? 0} actions)`);
      ok(!logs.some(([, m]) => /screen reader did not finish/.test(m)), 'DD-11: no timeout logged when the reader finishes in time');
    }
    const src = fs.readFileSync(path.join(ROOT, 'web', 'server.mjs'), 'utf8');
    ok(/Promise\.race\(\[(?:VISION|rt\.vision)\.flush\(\)/.test(src) && /queued_pictures: (?:VISION|rt\.vision)\.stats\(\)\.queued/.test(src) && /Math\.max\((?:500|1000), deadline - Date\.now\(\) - 1000\)/.test(src),
      'DD-11: the flush is bounded by the grace period and logs the pictures left on timeout');
  }

  // ---------------------------------------------------------------- Slice 3A (sweep #2): backend reliability
  // A1-03: shutdown waits for a just-stopped session's post-Stop refresh (drain → refinish → finalized)
  {
    const { startServer: start } = await import('../../web/server.mjs');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let looks = 0;
    const ai = http.createServer(async (rq, rs) => {
      const send = (b) => { rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(b)); };
      if (rq.url === '/v1/models') return send({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] });
      let b = ''; for await (const x of rq) b += x;
      const sys = JSON.parse(b).messages.find((m) => m.role === 'system')?.content ?? '';
      if (/^You watch screenshots/.test(sys)) { looks++; await sleep(600); return send({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ app: 'Chrome', window: 'Teams | Dana', actions: [{ type: 'typed', target: 'Message', text: 'stopped then shut down', entered: true }] }) } }] }); }
      send({ choices: [{ message: { role: 'assistant', content: '{}' } }] });
    });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    cleanups.push(() => ai.close());
    const data = path.join(TMP, 'a103');
    const cfg = loadConfig({ AL_DATA: data, AL_PORT: String(await freePortEarly()), AL_SHUTDOWN_GRACE_MS: '8000', AI_BASE_URL: `http://127.0.0.1:${ai.address().port}/v1`, AI_MODEL: 'fake-model', AI_VISION_MODEL: 'fake-model' });
    const lg = Object.fromEntries(['debug', 'info', 'warn', 'error'].map((k) => [k, () => {}])); lg.child = () => lg;
    const app = await start(cfg, { log: lg, drainDelayMs: 0 });
    const H = { 'x-sp-viewer': '1', host: `localhost:${app.port}` };
    const post = (p, body, h = {}) => fetch(`http://127.0.0.1:${app.port}${p}`, { method: 'POST', headers: { ...H, ...h }, body });
    await post('/api/recording', '{"action":"start","name":"Stop then shutdown"}', { 'content-type': 'application/json' });
    await post('/api/capture', new Uint8Array([0xff, 0xd8, 9, 9]), { 'content-type': 'image/jpeg', 'x-al-title': 'Shared%20window' });
    const stop = await post('/api/recording', '{"action":"stop"}', { 'content-type': 'application/json' });
    await app.shutdown('test');                                  // right after Stop, while the reader is still draining
    const db2 = openDb(path.join(data, 'activity-log.db'));
    const s = (await db2.all('sessions')).find((x) => x.name === 'Stop then shutdown');
    db2.close();
    ok(stop.status === 200 && looks === 1 && s?.finalized === true && s.actions.some((a) => a.text === 'stopped then shut down'),
      `A1-03: shutdown right after Stop lets the session finish refreshing (finalized=${s?.finalized}, ${s?.actions?.length ?? 0} actions)`);
  }

  // A1-08: the shared window's title header: bad encodings, control characters, emoji at the cut
  {
    const { shareTitle } = await import('../../web/server.mjs');
    const long = '😀'.repeat(250);
    ok(shareTitle('%E0%A4%A') === '%E0%A4%A' && shareTitle('100%') === '100%', 'A1-08: a malformed X-AL-Title is kept as sent, not a 500');
    ok(shareTitle(encodeURIComponent('Inbox\u0000\u001b[31m\u007f - Outlook')) === 'Inbox [31m - Outlook' && !/[\u0000-\u001f\u007f]/.test(shareTitle('%0D%0AInjected: x')), 'A1-08: control characters are dropped');
    const t = shareTitle(encodeURIComponent(long));
    ok(Array.from(t).length === 200 && !/[\ud800-\udfff](?![\udc00-\udfff])/.test(t.replace(/[\ud800-\udbff][\udc00-\udfff]/g, '')), 'A1-08: cut at 200 characters without splitting an emoji');
    ok(shareTitle(null) === 'Shared window' && shareTitle('%20%20') === 'Shared window', 'A1-08: empty or blank → "Shared window"');
  }

  // A1-07: building an unknown session is a 404; build bookkeeping doesn't grow without bound
  {
    const { createAiService } = await import('../../ai-service.mjs');
    const fake = await startFakeAi();
    cleanups.push(() => fake.close());
    const store = new Map([['2026-12-11_10-00-00', { id: '2026-12-11_10-00-00', started_at: '2026-12-11T00:00:00.000Z', ended_at: '2026-12-11T00:10:00.000Z', actions: [] }]]);
    let boom = false;
    const svc = createAiService({ flavour: 'web', log: { warn() {}, error() {}, info() {}, log() {} },
      kv: { get: async () => undefined, set: async () => {} }, aiDefaults: { baseUrl: fake.url, model: 'fake-model', local: true },
      sessions: { get: async (id) => structuredClone(store.get(id)), update: async (id, fn) => { const s = store.get(id); if (s) fn(s); }, currentId: async () => null },
      actionsOf: async () => { if (boom) throw new Error('boom'); return []; }, screens: async () => [], frames: async () => [] });
    const build = (id) => svc.api(new Request(`http://local/api/sessions/${id}/build`, { method: 'POST', body: '{"what":"all"}' }));
    const r404 = await build('2020-01-01_00-00-00');
    ok(r404.status === 404 && (await r404.json()).error === 'no such session', 'A1-07: building a session that doesn\'t exist is 404 “no such session”');
    const eng = async (id) => (await (await svc.api(new Request(`http://local/api/engagement?session=${id}`))).json()).building;
    ok((await build('2026-12-11_10-00-00')).status === 202, 'A1-07: building a real one starts (202)');
    for (let i = 0; i < 100 && (await eng('2026-12-11_10-00-00')); i++) await new Promise((r) => setTimeout(r, 20));
    boom = true;
    for (let i = 0; i < 230; i++) store.set(`e-${i}`, { id: `e-${i}`, started_at: '2026-12-11T00:00:00.000Z', ended_at: '2026-12-11T00:10:00.000Z', actions: [] });
    for (let i = 0; i < 230; i++) { svc.build(`e-${i}`); await new Promise((r) => setTimeout(r, 2)); }   // 230 sessions whose build fails
    for (let i = 0; i < 100 && !(await eng('e-229'))?.error; i++) await new Promise((r) => setTimeout(r, 20));
    const src = fs.readFileSync(path.join(ROOT, 'ai-service.mjs'), 'utf8');
    ok(/MAX_ERRORS = 200/.test(src) && /chains\.delete\(id\)/.test(src) && /forget = \(id\)/.test(src), 'A1-07: failed builds are capped (200) and expire; finished per-session chains are dropped; deleting a session forgets it');
    const errs = await Promise.all([0, 100, 229].map((i) => eng(`e-${i}`).catch(() => 'n/a')));
    ok(errs[0] == null && errs[2]?.error, `A1-07: only the newest 200 failed builds are remembered (oldest gone: ${JSON.stringify(errs[0])}, newest: ${errs[2]?.error ? 'error kept' : JSON.stringify(errs[2])})`);
    svc.forget('e-229');
    ok((await eng('e-229')) == null, 'A1-07: forget(id) (session deleted) drops its build state');
  }

  // A2-03 / A2-06 / A2-11 / A2-01 (Windows app helpers, sp-support.mjs)
  {
    const { createScreenSource, createRecorderHealth, mergeCaptures } = await import('../../sp-support.mjs');
    // A2-03: screen text across the whole session, not its last minutes
    const start = Date.UTC(2026, 11, 11, 0, 0), hour = 3600_000;
    const rows = Array.from({ length: 240 }, (_, i) => ({ id: `f${i}`, kind: 'screen', time: new Date(start + i * 15_000).toISOString(), app: 'VMware', window: 'Lab', text: `t${i}` }));
    const asked = [];
    const feed = async ({ start: s, end: e, limit }) => { asked.push(limit); return rows.filter((x) => x.time >= s && x.time <= e).reverse().slice(0, limit); };
    const src = createScreenSource({ feed, screenpipeFrame: async () => null, session: async () => null, savedFrame: async () => null });
    const got = await src.screens(new Date(start).toISOString(), new Date(start + hour).toISOString(), { limit: 60 });
    const first = Math.min(...got.map((x) => Date.parse(x.time))), last = Math.max(...got.map((x) => Date.parse(x.time)));
    ok(got.length === 60 && first - start < 6 * 60_000 && start + hour - last < 6 * 60_000 && asked.length === 12 && got[0].time > got.at(-1).time,
      `A2-03: Windows screen text spans the whole session in 12 slices, newest first (${got.length} rows, ${Math.round((first - start) / 60_000)}–${Math.round((last - start) / 60_000)} min)`);
    ok((await src.screens(new Date(start).toISOString(), new Date(start + hour).toISOString(), { limit: 10 })).length === 10, 'A2-03: limit is honoured');
    // A2-01: frames() with a session: saved JPEGs, ±30 s, just-after first, max, own screens skipped, null platform OK
    const T = (s) => new Date(start + s * 1000).toISOString();
    const sess = { id: '2026-12-11_00-00-00', captures: [
      { time: T(95), app: 'Chrome', window: 'Messenger | Bob', url: 'https://www.facebook.com/messages/t/1', file: '1.jpg', frame: 1 },
      { time: T(101), app: 'Chrome', window: 'Messenger | Bob', url: 'https://www.facebook.com/messages/t/1', file: '2.jpg', frame: 2 },
      { time: T(100), app: 'Chrome', window: 'Activity Log', url: 'http://localhost:3040/', file: '3.jpg', frame: 3 },
      { time: T(103), app: 'VMware', window: 'Win11-Lab - VMware Workstation', file: '4.jpg', frame: 4 },
      { time: T(400), app: 'Chrome', window: 'Messenger | Bob', url: 'https://www.facebook.com/messages/t/1', file: '5.svg', frame: 5 },
    ] };
    const read = [];
    const fsrc = createScreenSource({ feed: async () => [], screenpipeFrame: async () => null, session: async (id) => (id === sess.id ? sess : null),
      savedFrame: async (id, file) => { read.push(file); return new Uint8Array([0xff, 0xd8, Number(file[0])]); } });
    let f = await fsrc.frames({ platform: 'facebook.com', time: T(100), sessionId: sess.id, max: 2 });
    ok(f.length === 2 && f[0].frame === 2 && f[1].frame === 1 && !read.includes('3.jpg'), `A2-01: Windows frames(): that platform's pictures within 30 s, just after first, max 2, own screens skipped (${f.map((x) => x.frame)})`);
    f = await fsrc.frames({ platform: null, time: T(102), sessionId: sess.id, max: 2 });
    ok(f.length === 2 && f.map((x) => x.frame).join() === '4,2', `A2-01: no platform (inside a VM): the nearest pictures of anything (${f.map((x) => x.frame)})`);
    f = await fsrc.frames({ platform: 'linkedin.com', time: T(100), sessionId: sess.id, max: 2 });
    ok(f.length === 2 && f.every((x) => x.frame !== 3), 'A2-01: platform not seen near then: the nearest non-own pictures');
    ok(!(await fsrc.frames({ platform: 'facebook.com', time: T(400), sessionId: sess.id })).some((x) => x.frame === 5), 'A2-01: only JPEG screenshots go to the AI');
    // A2-11: three missed health checks in a row before the recorder counts as gone
    const h = createRecorderHealth({ downAfter: 3 });
    ok([h.check(false), h.check(false), h.check(true), h.check(false), h.check(false), h.check(false)].join() === 'unsure,unsure,up,unsure,unsure,down',
      'A2-11: one or two slow health checks keep the session; the third in a row ends it');
    const win = fs.readFileSync(path.join(ROOT, 'sp-viewer.mjs'), 'utf8');
    ok(/spUp\(3000\)/.test(win) && /createRecorderHealth\(\{ downAfter: 3 \}\)/.test(win) && /said === 'unsure'\) return/.test(win), 'A2-11: sessionTick waits 3 s per check and uses the 3-strike rule');
    // A2-06: screenshots copied outside the lock merge into the session as it is now
    const fresh = { id: 'x', name: 'Renamed meanwhile', people: [{ id: 'p1' }], captures: [{ time: T(5), frame: 10, file: '10.jpg' }], captures_bytes: 100, captures_until: T(10) };
    const copy = { captures: [{ time: T(5), frame: 10, file: '10.jpg' }, { time: T(1), frame: 9, file: '9.jpg' }, { time: T(20), frame: 11, file: '11.jpg' }], captures_bytes: 300, captures_until: T(30) };
    const m = mergeCaptures(fresh, copy);
    ok(m.name === 'Renamed meanwhile' && m.people.length === 1 && m.captures.map((x) => x.frame).join() === '9,10,11' && m.captures_bytes === 300 && m.captures_until === T(30) && m.screenshots === true,
      'A2-06: “Keep screenshots” on a finished session merges into the fresh copy (a rename or engagements saved meanwhile stay)');
    ok(/const merged = await locked\(async \(\) => \{\s*const fresh = await sessions\.get\(ss\[1\]\);\s*if \(!fresh\) return null;/.test(win) && /const on = await locked\(/.test(win),
      'A2-06: sp-viewer saves screenshots under the session lock (404 if deleted meanwhile)');
  }

  // VM-1: the screen reader drops a stale address on a tab/app change and passes the VM to relabel
  {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const jpeg = (tag) => Buffer.from(`\xff\xd8${tag}`, 'latin1');
    const tagOf = (u) => Buffer.from(u.slice(u.indexOf(',') + 1), 'base64').toString('latin1').slice(2);
    const SEEN = {
      gh: { app: 'Chrome', window: 'Pull requests · GitHub', url: 'https://github.com/pulls' },
      ms: { app: 'Chrome', window: 'Messenger | Emily', url: null },                       // tab switch, address bar not visible
      vm: { app: 'Firefox', window: 'Jira - Board', url: 'https://jira.example/board', vm: 'Win11-Lab' },
      vm2: { app: 'Firefox', window: 'Jira - Board', url: null, vm: null, noapp: true },     // nothing new named: still in the VM
      out: { app: 'Excel', window: 'Budget.xlsx', url: null, vm: null },
    };
    const client = { json: async (_p, content) => {
      const k = content.filter((c) => c.type === 'image_url').map((c) => tagOf(c.image_url.url)).at(-1);
      const x = SEEN[k];
      return { app: x.noapp ? null : x.app, window: x.noapp ? null : x.window, url: x.url, vm: x.vm ?? null, actions: [], confidence: 0.9 };
    } };
    const relabels = [], recorded = [];
    const r = createScreenReader({ ai: async () => client, record: async (e) => recorded.push(e), relabel: async (f, to, x) => relabels.push({ ...x }), log: { warn() {} }, settleMs: 5, maxWaitMs: 1000 });
    const t = (i) => new Date(Date.UTC(2026, 11, 11, 1, 0, i)).toISOString();
    for (const [i, k] of ['gh', 'ms', 'vm', 'vm2', 'out'].entries()) { r.frame(jpeg(k), t(i * 10), 'Shared window'); await sleep(15); }
    await r.flush();
    ok(relabels.length === 5 && relabels[0].url === 'https://github.com/pulls' && relabels[1].window === 'Messenger | Emily' && relabels[1].url === null,
      `VM-1: a new tab without a visible address doesn't keep the previous site's address (${JSON.stringify(relabels[1])})`);
    ok(relabels[2].vm === 'Win11-Lab' && relabels[2].app === 'Firefox' && relabels[3].vm === 'Win11-Lab' && relabels[4].vm === null && relabels[4].url === null,
      `VM-1: relabel gets the VM while the user is in it, and null after leaving (${relabels.map((x) => x.vm).join(', ')})`);
    ok(recorded.some((e) => e.window === 'Jira - Board' && e.in_vm === 'Win11-Lab') && !recorded.some((e) => e.window === 'Budget.xlsx' && e.in_vm),
      'VM-1: events seen inside the VM carry in_vm; events after leaving it do not');
    ok(r.vm === undefined && r.url() === null, 'VM-1: the reader\'s current address is cleared after an app change without one');
    r.reset();
    const src = fs.readFileSync(path.join(ROOT, 'web', 'vision.mjs'), 'utf8');
    ok(/VMware, VirtualBox, Hyper-V/.test(src) && /noVNC, Guacamole, Kasm, Proxmox or vSphere/.test(src) && /Messenger, Slack, Teams, Outlook Web, Discord, WhatsApp Web, Jira, GitHub, Google Docs/.test(src)
      && /never the browser's name alone/.test(src), 'VM-1: the prompt tells the model to look inside VMs and to name browser tabs by their title');
  }

  // VM-2: VM / remote-desktop host titles and bare browser titles are replaced by the window seen inside; in_vm stamped
  {
    const { relabelScreens } = await import('../../web/server.mjs');
    const db = openDb(path.join(TMP, 'relabel-vm.db'));
    cleanups.push(() => db.close());
    const T = (s) => new Date(Date.UTC(2026, 11, 11, 2, 0, s)).toISOString();
    const rows = { v1: 'Win11-Lab - VMware Workstation', v2: 'Win11-Lab on HOST - Virtual Machine Connection', v3: 'lab01 - Remote Desktop Connection', v4: 'Google Chrome',
      v5: 'New Tab - Google Chrome', v6: 'Microsoft Edge', v7: 'noVNC', v8: 'Quarterly report.xlsx' };
    for (const [id, w] of Object.entries(rows)) await db.put('events', { id, time: T(Object.keys(rows).indexOf(id) + 1), kind: 'screen', app: 'Shared screen', window: w, text: 'x' });
    const seen = { app: 'Firefox', window: 'Jira - Board', url: 'https://jira.example/board', vm: 'Win11-Lab' };
    const n = await relabelScreens(db, T(0), T(20), seen);
    const got = Object.fromEntries(await Promise.all(Object.keys(rows).map(async (id) => [id, (await db.range(T(0), T(20), { limit: 20, filter: (e) => e.id === id })).list[0]])));
    ok(n === 8 && ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'].every((k) => got[k].window === 'Jira - Board' && got[k].app === 'Firefox'),
      `VM-2: relabelScreens replaces VM host and bare browser titles with the window seen inside (${n} rows)`);
    ok(got.v8.window === 'Quarterly report.xlsx' && Object.values(got).every((e) => e.in_vm === 'Win11-Lab'), 'VM-2: a specific title is kept; every row gets in_vm');
    ok(await relabelScreens(db, T(0), T(20), seen) === 0, 'VM-2: running it again changes nothing');
    // relabelFrames: the pictures in memory get the same treatment
    const mdb = openDb(path.join(TMP, 'relabel-vm-frames.db'));
    cleanups.push(() => mdb.close());
    const st = { get: async () => mdb.getState(STATE_DEFAULTS), set: async (x) => mdb.setState(STATE_DEFAULTS, x) };
    const ev = createEventApi({ db: mdb, state: st, flavour: 'web', kv: mdb.kv, log: { warn() {}, error() {}, info() {}, log() {} },
      recorder: { name: 'web-container', async started() {}, async stopped() {}, async restarted() {}, async windows() { return []; }, async storage() { return { kind: 'server', label: 'x' }; } } });
    const now = Date.now(), at = (ms) => new Date(now - 10_000 + ms).toISOString();
    ev.noteFrame({ buf: new Uint8Array([0xff, 0xd8, 1]), time: at(1000), app: 'Shared screen', window: 'Win11-Lab - VMware Workstation', text: 'a' });
    ev.noteFrame({ buf: new Uint8Array([0xff, 0xd8, 2]), time: at(2000), app: 'Shared screen', window: 'Google Chrome', text: 'b' });
    ev.noteFrame({ buf: new Uint8Array([0xff, 0xd8, 3]), time: at(3000), app: 'Shared screen', window: 'Budget.xlsx', text: 'c' });
    const m = ev.relabelFrames(at(0), at(4000), seen);
    const fr = await ev.frames({ time: at(2000), sessionId: 'none', max: 5 });
    ok(m === 3 && fr.filter((f) => f.window === 'Jira - Board').length === 2 && fr.find((f) => f.text === 'c')?.window === 'Budget.xlsx' && fr.every((f) => f.in_vm === 'Win11-Lab' || f.in_vm === undefined),
      `VM-2: relabelFrames replaces VM host and bare browser titles in memory (${m}; ${fr.map((f) => f.window).join(' | ')})`);
    ok(ev.relabelFrames(at(0), at(4000), seen) === 0, 'VM-2: relabelFrames again changes nothing');
  }

  // ---------------------------------------------------------------- /api/ai never leaks the key (ai-service.mjs)
  {
    const fake = await startFakeAi();
    cleanups.push(() => fake.close());
    const db = openDb(path.join(TMP, 'ai.db'));
    cleanups.push(() => db.close());
    const state = { get: async () => db.getState(STATE_DEFAULTS), set: async (x) => db.setState(STATE_DEFAULTS, x) };
    const recorder = { name: 'web-container', started() {}, stopped() {}, restarted() {}, windows: async () => [], storage: async () => ({ kind: 'server', label: 'vol' }) };
    const SECRET = 'sk-characterization-secret-123';
    const { api } = createEventApi({ db, state, flavour: 'web', kv: db.kv, recorder, log: { warn() {} },
      aiDefaults: { baseUrl: fake.url, apiKey: SECRET, model: 'fake-model', visionModel: '', local: true } });
    const call = async (p, method = 'GET', body) => { const r = await api(new Request(`http://local${p}`, { method, body: body && JSON.stringify(body) })); return { status: r.status, text: await r.text() }; };
    let r = await call('/api/ai');
    let j = JSON.parse(r.text);
    ok(r.status === 200 && !r.text.includes(SECRET) && j.hasKey === true && j.model === 'fake-model' && j.status?.up === true, 'GET /api/ai: settings + status, key masked as hasKey');
    r = await call('/api/status');
    ok(!r.text.includes(SECRET) && JSON.parse(r.text).ai?.model === 'fake-model', 'status reports the model, never the key');
    r = await call('/api/ai', 'POST', { baseUrl: 'javascript:alert(1)', model: 'm' });
    ok(r.status === 400, 'POST /api/ai rejects a bad address');
    r = await call('/api/ai', 'POST', { baseUrl: fake.url, model: 'fake-model', test: true });
    ok(r.status === 200 && JSON.parse(r.text).up === true, 'POST /api/ai test:true checks without saving');
    r = await call('/api/ai', 'POST', { model: 'other-model', apiKey: null });
    j = JSON.parse(r.text);
    ok(r.status === 200 && j.model === 'other-model' && j.hasKey === true && !r.text.includes(SECRET), 'POST /api/ai saves; apiKey:null keeps the key, still masked');
    // A1-05: the deployment's own key (AI_API_KEY) isn't copied into the store, so a rotated secret wins after a restart
    ok(!JSON.stringify(await db.kv.get('ai')).includes('undefined') && !('apiKey' in (await db.kv.get('ai'))) && !JSON.stringify(await db.kv.get('ai')).includes(SECRET),
      'the deployment key is used server-side but not frozen into the settings store');
  }

  // ---------------------------------------------------------------- the real web/server.mjs over HTTP
  const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
  const baseEnv = () => ({ PATH: process.env.PATH, HOME: process.env.HOME ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', NODE_NO_WARNINGS: '1' });
  async function startServer(extra, name) {
    const port = await freePort();
    const data = path.join(TMP, name);
    const p = spawn(process.execPath, ['web/server.mjs'], { cwd: ROOT, env: { ...baseEnv(), AL_DATA: data, AL_PORT: String(port), ...extra } });
    let log = ''; p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
    const exited = new Promise((res) => p.on('exit', (code) => res(code)));
    cleanups.push(() => p.kill());
    for (let i = 0; i < 80; i++) {
      const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r(undefined), 100))]);
      if (code !== undefined) return { exitCode: code, log };
      try { const r = await req(port, '/api/status'); if (r.status === 200 || r.status === 401) return { port, log: () => log, stop: () => p.kill() }; } catch {}
    }
    p.kill();
    throw new Error(`web/server.mjs didn't start:\n${log}`);
  }
  function req(port, p, { method = 'GET', host = 'localhost', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { Host: `${host}:${port}`, ...headers } }, (res) => {
        const chunks = []; res.on('data', (c) => chunks.push(c));
        res.on('end', () => { const text = Buffer.concat(chunks).toString(); let j = null; try { j = JSON.parse(text); } catch {} resolve({ status: res.statusCode, headers: res.headers, text, j }); });
      });
      r.on('error', reject);
      r.end(body);
    });
  }
  {
    const s = await startServer({}, 'srv-plain');
    const V = { 'x-sp-viewer': '1', 'content-type': 'application/json' };
    let r = await req(s.port, '/');
    ok(r.status === 200 && /text\/html/.test(r.headers['content-type']), 'server: serves the shared viewer');
    ok(r.headers['x-frame-options'] === 'DENY' && r.headers['x-content-type-options'] === 'nosniff' && r.headers['referrer-policy'] === 'no-referrer'
      && /frame-ancestors 'none'/.test(r.headers['content-security-policy'] ?? '') && /default-src 'self'/.test(r.headers['content-security-policy'] ?? ''), 'server: security headers on pages');
    r = await req(s.port, '/api/status');
    ok(r.status === 200 && r.headers['x-frame-options'] === 'DENY' && r.j?.features && r.j.recording === false, 'server: /api/status with security headers');
    ok(!('account' in (r.j ?? {})), 'server: no sign-in (localhost) → status has no account, so the viewer shows no badge (parity with the other flavours)');
    r = await req(s.port, '/api/status', { host: 'evil.example' });
    ok(r.status === 403, 'server: unknown Host header is 403 (DNS-rebinding guard)');
    r = await req(s.port, '/api/status', { host: '127.0.0.1' });
    ok(r.status === 200, 'server: 127.0.0.1 is a local host');
    r = await req(s.port, '/api/recording', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"action":"start"}' });
    ok(r.status === 403, 'server: state-changing API calls need the x-sp-viewer header');
    r = await req(s.port, '/api/recording', { method: 'POST', headers: V, body: 'x'.repeat(70 * 1024) });
    ok(r.status === 413, 'server: API bodies over 64 KB are 413');
    r = await req(s.port, '/api/capture', { method: 'POST', headers: { ...V, 'content-type': 'image/jpeg' }, body: Buffer.from([0xff, 0xd8, 0xff]) });
    ok(r.status === 409 && r.j?.error === 'not recording', 'server: capture when not recording is 409');
    r = await req(s.port, '/api/recording', { method: 'POST', headers: V, body: '{"action":"start"}' });
    ok(r.status === 200, 'server: start recording');
    const title = encodeURIComponent('Inbox – Outlook');
    r = await req(s.port, '/api/capture', { method: 'POST', headers: { ...V, 'x-al-title': title }, body: '' });
    ok(r.status === 200 && r.j?.ok === true && r.j.text === undefined, 'server: empty capture is a heartbeat');
    r = await req(s.port, '/api/status');
    ok(r.j?.sharing === true && r.j.recording === true, 'server: a heartbeat marks the screen as shared');
    r = await req(s.port, '/api/capture', { method: 'POST', headers: { ...V, 'x-al-title': title }, body: Buffer.from('not a jpeg') });
    ok(r.status === 400 && /JPEG/.test(r.j?.error), 'server: a capture that isn’t a JPEG is 400');
    const big = Buffer.alloc(6 * 1024 * 1024 + 10); big[0] = 0xff; big[1] = 0xd8;
    r = await req(s.port, '/api/capture', { method: 'POST', headers: { ...V, 'x-al-title': title }, body: big });
    ok(r.status === 400 && /6 MB/.test(r.j?.error), 'server: a JPEG over 6 MB is 400');
    r = await req(s.port, '/api/capture', { method: 'POST', headers: { ...V, 'x-al-title': title }, body: Buffer.alloc(7 * 1024 * 1024 + 10) });
    ok(r.status === 413, 'server: a capture body over 7 MB is 413');
    r = await req(s.port, '/api/capture', { method: 'POST', headers: { ...V, 'x-al-title': title }, body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
    ok(r.status === 200 && r.j?.ok === true && typeof r.j.text === 'number', 'server: a JPEG capture is recorded (text length returned)');
    r = await req(s.port, '/api/feed?limit=10');
    ok(Array.isArray(r.j) && r.j.some((e) => e.action === 'app_switch' && e.window === 'Inbox – Outlook' && e.app === 'Shared screen') && r.j.some((e) => e.kind === 'screen'),
      'server: captures become a window switch + screen events titled from x-al-title');
    r = await req(s.port, '/api/recording', { method: 'POST', headers: V, body: '{"action":"stop"}' });
    ok(r.status === 200, 'server: stop recording');
    r = await req(s.port, '/api/sessions');
    ok(r.j?.sessions?.length === 1 && r.j.sessions[0].ended_at && r.j.sessions[0].recorder === 'web-container', 'server: the session is saved, recorder web-container');
    r = await req(s.port, '/nope');
    ok(r.status === 404 && r.j?.error === 'not found', 'server: unknown page is a JSON 404');
    r = await req(s.port, '/app.js', { method: 'POST' });
    ok(r.status === 404, 'server: static files are GET only');
    s.stop();
  }
  {
    const PASS = 'correct horse battery staple';
    const s = await startServer({ AL_PASSWORD: PASS, AL_HOSTS: 'activity.example.com' }, 'srv-pass');
    const basic = (u, p) => ({ authorization: `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}` });
    let r = await req(s.port, '/api/status', { host: 'activity.example.com' });
    ok(r.status === 401 && /^Basic realm="Activity Log"/.test(r.headers['www-authenticate'] ?? ''), 'server+AL_PASSWORD: no credentials is 401 with a Basic challenge');
    r = await req(s.port, '/api/status', { host: 'activity.example.com', headers: basic('anyone', 'wrong') });
    ok(r.status === 401, 'server+AL_PASSWORD: wrong password is 401');
    r = await req(s.port, '/api/status', { host: 'activity.example.com', headers: basic('anyone', PASS) });
    ok(r.status === 200, 'server+AL_PASSWORD: any user name with the password is let in');
    r = await req(s.port, '/api/status', { host: 'other.example.com', headers: basic('anyone', PASS) });
    ok(r.status === 403, 'server+AL_HOSTS: hosts not listed are still 403');
    ok(!s.log().includes(PASS), 'server: the password never appears in its output');
    s.stop();
  }
  {
    const s = await startServer({ AL_HOSTS: 'activity.example.com' }, 'srv-open');
    ok(s.exitCode === 1 && /AL_PASSWORD/.test(s.log), 'server: AL_HOSTS without AL_PASSWORD refuses to start');
    ok(!!throwsConfig({ AL_HOSTS: 'activity.example.com' }), 'config agrees: AL_HOSTS without AL_PASSWORD is invalid');
  }

  // ====================================================================== (b) web/logger.mjs
  {
    const lines = [];
    const stream = { write: (s) => { lines.push(s); return true; } };
    const clock = () => new Date('2026-12-10T01:02:03.456Z');
    const log = createLogger({ region: 'east', stream, clock });
    log.info('hello', { port: 3050 });
    ok(lines.length === 1 && lines[0].endsWith('\n') && !lines[0].slice(0, -1).includes('\n'), 'logger: one line per entry (NDJSON)');
    const e = JSON.parse(lines[0]);
    ok(JSON.stringify(Object.keys(e)) === JSON.stringify(['ts', 'level', 'service', 'region', 'request_id', 'trace_id', 'msg', 'port']), `logger: field order ${Object.keys(e)}`);
    ok(e.ts === '2026-12-10T01:02:03.456Z' && e.level === 'info' && e.service === 'activity-log' && e.region === 'east' && e.request_id === null && e.trace_id === null && e.msg === 'hello' && e.port === 3050,
      'logger: ts, level, service, region, ids, msg, extra');

    const prev = process.env.REGION;
    process.env.REGION = 'central';
    createLogger({ stream, clock }).warn('x');
    delete process.env.REGION;
    createLogger({ stream, clock }).warn('y');
    if (prev === undefined) delete process.env.REGION; else process.env.REGION = prev;
    ok(JSON.parse(lines[1]).region === 'central' && JSON.parse(lines[2]).region === 'local', 'logger: region from REGION, else local');

    lines.length = 0;
    log.info('login', {
      user: 'ana', password: 'p@ss', apiKey: 'k1', api_key: 'k2', APIKEY: 'k3', Authorization: 'Bearer abc.def.ghi', cookie: 'sid=1', 'set-cookie': ['a'],
      refresh_token: 'rt', clientSecret: 'cs', nested: { deeper: [{ sessionSecret: 's', ok: 1 }], passphrase: 'pp' }, empty_password: '',
    });
    const red = JSON.parse(lines[0]);
    const raw = lines[0];
    ok(['p@ss', 'k1', 'k2', 'k3', 'abc.def.ghi', 'sid=1', '"rt"', '"cs"', '"pp"'].every((s) => !raw.includes(s)), 'logger: secret values never written');
    ok(red.password === REDACTED && red.apiKey === REDACTED && red.api_key === REDACTED && red.APIKEY === REDACTED && red.Authorization === REDACTED && red.cookie === REDACTED
      && red['set-cookie'] === REDACTED && red.refresh_token === REDACTED && red.clientSecret === REDACTED && red.nested.passphrase === REDACTED && red.nested.deeper[0].sessionSecret === REDACTED,
    'logger: keys matching pass|secret|token|authorization|cookie|api_?key are redacted at any depth');
    ok(red.user === 'ana' && red.nested.deeper[0].ok === 1 && red.empty_password === '', 'logger: other fields untouched; empty secrets stay empty');

    lines.length = 0;
    log.warn('upstream said Bearer eyJhbGciOi.payload.sig and Basic dXNlcjpwYXNz', { detail: 'retry with bearer sk-abcdef123' });
    ok(!lines[0].includes('eyJhbGciOi') && !lines[0].includes('dXNlcjpwYXNz') && !lines[0].includes('sk-abcdef123') && lines[0].includes(`Bearer ${REDACTED}`), 'logger: bearer/basic credentials inside text are masked');

    lines.length = 0;
    log.info('ctx', { level: 'hacked', service: 'other', ts: 'then', msg: 'override' });
    const c = JSON.parse(lines[0]);
    ok(c.level === 'info' && c.service === 'activity-log' && c.ts === '2026-12-10T01:02:03.456Z' && c.msg === 'ctx', 'logger: extra fields cannot overwrite core fields');

    lines.length = 0;
    const quiet = createLogger({ stream, clock, level: 'warn' });
    quiet.debug('d'); quiet.info('i'); quiet.warn('w'); quiet.error('e');
    ok(lines.length === 2 && JSON.parse(lines[0]).level === 'warn' && JSON.parse(lines[1]).level === 'error', 'logger: level threshold');
    ok(createLogger({ stream, level: 'bogus' }).level === 'info' && Object.keys(LEVELS).join() === 'debug,info,warn,error', 'logger: unknown level falls back to info');

    lines.length = 0;
    const headers = new Headers({ traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', 'x-request-id': 'req-123' });
    const rlog = log.child(requestContext(headers));
    rlog.info('in request');
    rlog.child({ user: 'ana' }).error('deeper');
    const [r1, r2] = lines.map((l) => JSON.parse(l));
    ok(r1.request_id === 'req-123' && r1.trace_id === '4bf92f3577b34da6a3ce929d0e0e4736' && r1.region === 'east', 'logger: child binds request_id + trace_id from traceparent');
    ok(r2.request_id === 'req-123' && r2.trace_id === r1.trace_id && r2.user === 'ana' && r2.level === 'error', 'logger: grandchild keeps ids and adds fields');

    ok(traceIdFrom({ 'x-b3-traceid': '80F198EE56343BA864FE8B2A57D3EFF7' }) === '80f198ee56343ba864fe8b2a57d3eff7', 'trace: B3 header (Envoy/Istio) when no traceparent');
    ok(traceIdFrom({ traceparent: '00-00000000000000000000000000000000-00f067aa0ba902b7-01' }) === null, 'trace: all-zero trace id ignored');
    ok(traceIdFrom({ traceparent: 'garbage', 'x-b3-traceid': 'nothex!' }) === null && traceIdFrom(undefined) === null, 'trace: malformed headers give null');
    const gen = requestContext({ 'x-request-id': 'bad id with spaces\n{"level":"error"}' });
    ok(/^[\da-f-]{36}$/.test(gen.request_id) && gen.trace_id === null, 'request id: malformed x-request-id replaced with a fresh UUID (no log injection)');
    ok(requestContext({ 'x-request-id': ['a1', 'a2'] }).request_id === 'a1', 'request id: Node header arrays use the first value');

    lines.length = 0;
    const err = Object.assign(new Error('db failed for token=abc'), { code: 'E_DB', status: 500 });
    log.error('request failed', { err });
    log.error(new Error('thrown directly'));
    const [ea, eb] = lines.map((l) => JSON.parse(l));
    ok(ea.err.name === 'Error' && ea.err.message.startsWith('db failed') && ea.err.code === 'E_DB' && ea.err.status === 500 && typeof ea.err.stack === 'string', 'logger: Errors are serialised with name, message, code, stack');
    ok(eb.msg === 'thrown directly' && eb.err?.message === 'thrown directly', 'logger: an Error as the message');

    lines.length = 0;
    const cyc = { a: 1 }; cyc.self = cyc;
    const shared = { x: 1 };
    log.info('odd', { cyc, n: 10n, f: () => 1, both: [shared, shared], when: new Date(0), buf: Buffer.from('hi'), m: new Map([['token', 't'], ['k', 'v']]) });
    const o = JSON.parse(lines[0]);
    ok(o.cyc.self === '[Circular]' && o.n === '10' && !('f' in o) && o.both[1].x === 1 && o.when === '1970-01-01T00:00:00.000Z' && o.buf === '[2 bytes]' && o.m.token === REDACTED && o.m.k === 'v',
      'logger: cycles, BigInt, functions, repeats, Dates, Buffers and Maps are all JSON-safe');
    lines.length = 0;
    log.info(42, 'not an object');
    ok(JSON.parse(lines[0]).msg === '42' && JSON.parse(lines[0]).extra === 'not an object', 'logger: non-string message and primitive extra');

    const boom = createLogger({ stream: { write() { throw new Error('EPIPE'); } } });
    let threw = false; try { boom.error('x'); } catch { threw = true; }
    ok(!threw, 'logger: a broken stream never throws into the caller');
    ok(['debug', 'info', 'warn', 'error', 'log'].every((k) => typeof log[k] === 'function') && Object.isFrozen(log), 'logger: console-compatible methods, frozen');
    ok(redact({ authorization: 'x', list: ['Bearer abcdefgh'] }).list[0] === `Bearer ${REDACTED}`, 'redact() is usable on its own');
  }

  // ====================================================================== (b) web/config.mjs
  {
    // backwards compatibility: what web/server.mjs derives today
    const d = loadConfig({});
    ok(d.port === 3050 && d.host === '127.0.0.1' && d.keepDays === 30 && d.password === '' && d.region === 'local' && d.production === false
      && JSON.stringify(d.hosts) === '["localhost","127.0.0.1","[::1]"]' && d.remote === false, 'config: defaults match web/server.mjs');
    ok(d.dataDir === path.join(ROOT, 'web-data') && d.auth.mode === 'none' && d.ai.defaults === null && d.ai.vision === true && d.shutdownGraceMs === 10_000 && d.logLevel === 'info',
      'config: data folder, no sign-in, no AI defaults, screen reader on');
    ok(d.warnings.length === 0 && Object.isFrozen(d) && Object.isFrozen(d.auth) && Object.isFrozen(d.hosts) && Object.isFrozen(d.ai.egress), 'config: no warnings, deeply frozen');
    ok(loadConfig({ AL_DATA: '/data', AL_PORT: '8080', AL_HOST: '0.0.0.0', AL_KEEP_DAYS: '7' }).dataDir === path.resolve('/data'), 'config: AL_DATA resolved');
    const c2 = loadConfig({ AL_PORT: '8080', AL_HOST: '0.0.0.0', AL_KEEP_DAYS: '7', AL_SHUTDOWN_GRACE_MS: '25000', LOG_LEVEL: 'DEBUG' });
    ok(c2.port === 8080 && c2.host === '0.0.0.0' && c2.keepDays === 7 && c2.shutdownGraceMs === 25000 && c2.logLevel === 'debug', 'config: numbers and levels parsed');

    const pw = loadConfig({ AL_PASSWORD: 'hunter2', AL_HOSTS: 'Activity.Example.com, ,10.0.0.5,[fd00::1]' });
    ok(pw.auth.mode === 'basic' && pw.password === 'hunter2' && pw.remote === true && pw.hosts.includes('activity.example.com') && pw.hosts.includes('10.0.0.5') && pw.hosts.includes('[fd00::1]'),
      'config: legacy AL_PASSWORD + AL_HOSTS = basic auth, hosts lower-cased');
    ok(pw.warnings.some((w) => /shorter than 12/.test(w)) && !pw.warnings.join().includes('hunter2'), 'config: short password is a warning locally (never echoed)');
    ok(loadConfig({ AL_PASSWORD: ' spaced pass ' }).password === ' spaced pass ', 'config: passwords kept exactly as typed');
    ok(loadConfig({ AL_HOSTS: 'localhost,127.0.0.1' }).auth.mode === 'none', 'config: only local hosts need no password');

    const ai = loadConfig({ AI_BASE_URL: 'http://host.docker.internal:11434/v1', AI_MODEL: 'qwen3.8:27b' });
    ok(JSON.stringify(ai.ai.defaults) === JSON.stringify({ baseUrl: 'http://host.docker.internal:11434/v1', apiKey: '', model: 'qwen3.8:27b', visionModel: '', local: true }),
      'config: AI defaults have the shape web/server.mjs passes to createEventApi');
    ok(loadConfig({ AI_BASE_URL: 'http://litellm:4000/v1', AI_MODEL: 'm', AI_LOCAL: '0', AI_VISION: '0' }).ai.defaults.local === false
      && loadConfig({ AI_VISION: '0' }).ai.vision === false, 'config: AI_LOCAL=0 and AI_VISION=0');
    ok(loadConfig({ AI_BASE_URL: 'http://litellm:4000/v1' }).warnings.some((w) => /AI_MODEL/.test(w)), 'config: address without a model is a warning (Settings can finish it)');
    ok(loadConfig({ AI_MODEL: 'm' }).warnings.some((w) => /ignored without AI_BASE_URL/.test(w)), 'config: AI_MODEL alone is ignored with a warning');

    // invalid values: all reported at once
    const bad = throwsConfig({ AL_PORT: 'abc', AL_KEEP_DAYS: '0', REGION: 'north', OIDC_MODE: 'saml', AI_BASE_URL: 'ftp://x', AI_LOCAL: 'maybe', AL_HOST: 'bad host!', AL_SHUTDOWN_GRACE_MS: '-1', LOG_LEVEL: 'loud' });
    ok(bad && !bad.wrong && bad.problems.length === 9, `config: every invalid value reported together (${bad?.problems.length}): ${bad?.problems.join(' | ')}`);
    ok(throwsConfig({ AL_PORT: '70000' }) && throwsConfig({ AL_PORT: '0' }) && throwsConfig({ AL_PORT: '30.5' }) && throwsConfig({ AL_KEEP_DAYS: '99999' }), 'config: out-of-range numbers rejected');
    ok(throwsConfig({ AL_HOSTS: 'bad_host!', AL_PASSWORD: 'x'.repeat(12) }) && throwsConfig({ AL_HOSTS: 'fd00::1', AL_PASSWORD: 'x'.repeat(12) }), 'config: bad AL_HOSTS entries (IPv6 must be bracketed)');
    ok(throwsConfig({ AI_BASE_URL: 'https://user:pw@litellm.example.com/v1', AI_MODEL: 'm' })?.message.includes('user name or password') === true, 'config: credentials inside AI_BASE_URL rejected');
    ok(throwsConfig({ AI_BASE_URL: 'http://169.254.169.254/latest', AI_MODEL: 'm', AI_ALLOW_EXTERNAL: '1' }), 'config: link-local AI endpoint (cloud metadata) always rejected');
    ok(throwsConfig({ AI_BASE_URL: 'https://x.example/v1', AI_MODEL: 'm'.repeat(201) }), 'config: model names capped at 200 like Settings');

    // regions
    for (const r of ['east', 'central', 'west']) {
      const c = loadConfig({ REGION: r, OIDC_MODE: 'proxy' });
      ok(c.region === r && c.production === true && c.ai.egress.enforce === true, `config: REGION=${r} is production`);
    }
    ok(loadConfig({ REGION: 'LOCAL' }).region === 'local', 'config: region names are case-insensitive');
    ok(throwsConfig({ REGION: 'east' })?.message.includes('production region') === true, 'config: production regions need sign-in');
    ok(throwsConfig({ REGION: 'west', AL_PASSWORD: 'short' }) && loadConfig({ REGION: 'west', AL_PASSWORD: 'long-enough-pass' }).auth.mode === 'basic', 'config: production basic auth needs a 12+ character password');

    // OIDC
    const SECRET = 'S'.repeat(48);
    const oidcEnv = { OIDC_MODE: 'oidc', OIDC_ISSUER_URL: 'https://sso.corp.example.com', OIDC_CLIENT_ID: 'activity-log', OIDC_CLIENT_SECRET: 'ping-client-secret',
      OIDC_REDIRECT_URI: 'https://activity.corp.example.com/auth/callback', AL_HOSTS: 'activity.corp.example.com', AL_SESSION_SECRET: SECRET,
      OIDC_REQUIRED_GROUPS: 'SOC-Analysts, SOC-Leads', REGION: 'east', AI_BASE_URL: 'http://litellm.ai-gateway.svc.cluster.local:4000/v1', AI_MODEL: 'vllm/qwen' };
    const o = loadConfig(oidcEnv);
    ok(o.auth.mode === 'oidc' && o.auth.issuerUrl === 'https://sso.corp.example.com' && o.auth.clientId === 'activity-log' && o.auth.audience === 'activity-log'
      && JSON.stringify(o.auth.scopes) === '["openid","profile","email"]' && JSON.stringify(o.auth.requiredGroups) === '["SOC-Analysts","SOC-Leads"]'
      && o.auth.redirectUri === 'https://activity.corp.example.com/auth/callback' && o.auth.sessionSecret === SECRET, 'config: full OIDC (PingIdentity) settings');
    ok(o.ai.egress.enforce && o.ai.defaults.baseUrl.includes('svc.cluster.local'), 'config: in-cluster LiteLLM passes the production egress policy');
    ok(loadConfig({ ...oidcEnv, OIDC_MODE: '', OIDC_AUDIENCE: 'api://activity', OIDC_SCOPES: 'openid groups' }).auth.mode === 'oidc', 'config: OIDC_ISSUER_URL alone selects oidc mode');
    ok(JSON.stringify(loadConfig({ ...oidcEnv, OIDC_SCOPES: 'openid,groups openid' }).auth.scopes) === '["openid","groups"]', 'config: scopes split on spaces/commas, de-duplicated');
    const missing = throwsConfig({ OIDC_MODE: 'oidc' });
    ok(missing && ['OIDC_ISSUER_URL', 'OIDC_CLIENT_ID', 'OIDC_REDIRECT_URI', 'AL_SESSION_SECRET'].every((k) => missing.message.includes(k)), 'config: oidc mode lists every missing setting');
    ok(throwsConfig({ ...oidcEnv, AL_SESSION_SECRET: 'too-short' }), 'config: session secret must be 32+ characters');
    ok(throwsConfig({ ...oidcEnv, OIDC_ISSUER_URL: 'http://sso.corp.example.com' }), 'config: issuer must be https');
    ok(loadConfig({ ...oidcEnv, OIDC_ISSUER_URL: 'http://localhost:9031', REGION: 'local' }).auth.issuerUrl === 'http://localhost:9031', 'config: http issuer allowed on localhost (testing)');
    ok(throwsConfig({ ...oidcEnv, OIDC_ISSUER_URL: 'https://sso.corp.example.com/?x=1' }) && throwsConfig({ ...oidcEnv, OIDC_REDIRECT_URI: 'https://activity.corp.example.com/cb#frag' }), 'config: no query on the issuer, no fragment on the redirect');
    ok(throwsConfig({ ...oidcEnv, OIDC_SCOPES: 'profile email' })?.message.includes('openid') === true, 'config: scopes must include openid');
    ok(throwsConfig({ ...oidcEnv, AL_HOSTS: 'other.example.com' })?.message.includes('OIDC_REDIRECT_URI') === true, 'config: redirect host must be an allowed host (else the callback is 403)');
    ok(throwsConfig({ ...oidcEnv, OIDC_CLIENT_ID: 'has space' }), 'config: client id must be printable without spaces');
    const leak = throwsConfig({ ...oidcEnv, AL_SESSION_SECRET: 'leaky-secret-value', OIDC_CLIENT_SECRET: 'bad\u0001client-secret-xyz', AL_PASSWORD: 'pw-should-not-appear', AI_API_KEY: 'k'.repeat(501) });
    ok(leak && !/leaky-secret-value|client-secret-xyz|pw-should-not-appear|kkkkk/.test(leak.message), 'config: errors never echo secret values');
    ok(loadConfig({ ...oidcEnv, AL_PASSWORD: 'x'.repeat(20) }).warnings.some((w) => /AL_PASSWORD is ignored/.test(w)), 'config: AL_PASSWORD with oidc is a warning');

    const safe = JSON.stringify(safeConfig(loadConfig({ ...oidcEnv, AI_API_KEY: 'sk-litellm-virtual', AL_PASSWORD: 'p'.repeat(20) })));
    ok(![SECRET, 'ping-client-secret', 'sk-litellm-virtual', 'p'.repeat(20)].some((s) => safe.includes(s)) && safe.includes('"clientId":"activity-log"'), 'config: safeConfig masks every secret, keeps the rest');

    // proxy mode
    const px = loadConfig({ OIDC_MODE: 'proxy', OIDC_USER_HEADER: 'X-Auth-Request-Email', OIDC_GROUPS_HEADER: 'X-Auth-Request-Groups', AL_HOSTS: 'activity.corp.example.com' });
    ok(px.auth.mode === 'proxy' && px.auth.userHeader === 'x-auth-request-email' && px.auth.groupsHeader === 'x-auth-request-groups' && px.remote, 'config: proxy mode with custom headers (lower-cased)');
    ok(px.warnings.some((w) => /strips it/.test(w)), 'config: proxy mode warns about trusting the header');
    ok(loadConfig({ OIDC_MODE: 'proxy' }).auth.userHeader === DEFAULTS.userHeader, 'config: proxy header defaults');
    ok(throwsConfig({ OIDC_MODE: 'proxy', OIDC_USER_HEADER: 'Authorization' }) && throwsConfig({ OIDC_MODE: 'proxy', OIDC_USER_HEADER: 'bad header' }), 'config: proxy headers must be safe header names');
    ok(throwsConfig({ OIDC_MODE: 'basic' })?.message.includes('AL_PASSWORD') === true, 'config: basic mode needs AL_PASSWORD');
    ok(throwsConfig({ OIDC_MODE: 'none', AL_HOSTS: 'activity.example.com', AL_PASSWORD: 'x'.repeat(16) }), 'config: explicit none with remote hosts is invalid');

    // AI egress policy
    ok(throwsConfig({ REGION: 'central', OIDC_MODE: 'proxy', AI_BASE_URL: 'https://api.openai.com/v1', AI_MODEL: 'gpt' })?.message.includes('egress') === true, 'egress: public SaaS AI blocked in production');
    ok(loadConfig({ REGION: 'central', OIDC_MODE: 'proxy', AI_BASE_URL: 'https://api.openai.com/v1', AI_MODEL: 'gpt', AI_ALLOW_EXTERNAL: '1' }).ai.egress.allowExternal, 'egress: AI_ALLOW_EXTERNAL=1 opts out');
    ok(loadConfig({ REGION: 'west', OIDC_MODE: 'proxy', AI_BASE_URL: 'https://litellm.corp.example.com/v1', AI_MODEL: 'm', AI_ALLOWED_HOSTS: '*.corp.example.com' }).ai.egress.allowedHosts[0] === '*.corp.example.com', 'egress: wildcard allow-list');
    ok(throwsConfig({ AI_BASE_URL: 'http://10.1.2.3:4000/v1', AI_MODEL: 'm', AI_ALLOWED_HOSTS: 'litellm.corp.example.com' }), 'egress: an allow-list is strict, even locally and for private IPs');
    ok(loadConfig({ AI_BASE_URL: 'https://api.openai.com/v1', AI_MODEL: 'gpt' }).warnings.some((w) => /AI_ALLOWED_HOSTS/.test(w)), 'egress: locally, a public endpoint is only a warning (backwards compatible)');
    ok(throwsConfig({ AI_ALLOWED_HOSTS: 'not a host' }), 'egress: bad allow-list entries rejected');
    ok(aiHostAllowed('https://litellm.corp.example.com/v1', { allowedHosts: ['*.example.com'] }) && !aiHostAllowed('https://example.com/v1', { allowedHosts: ['*.example.com'] })
      && !aiHostAllowed('https://evil-example.com/v1', { allowedHosts: ['*.example.com'] }) && !aiHostAllowed('not a url'), 'egress: wildcard matches subdomains only');
    ok(['localhost', '127.0.0.1', '[::1]', 'litellm', 'litellm.ai.svc', 'litellm.ai.svc.cluster.local', 'host.docker.internal', '10.0.0.1', '172.20.1.1', '192.168.1.1', '100.64.0.1', '[fd12::1]'].every(isInternalHost)
      && !['api.openai.com', '8.8.8.8', '172.32.0.1', '169.254.169.254', '[fe80::1]', ''].some(isInternalHost), 'egress: internal vs public host detection');
  }
} catch (e) {
  failed++;
  console.log(`FAIL  crashed: ${e.stack}`);
} finally {
  for (const c of cleanups.reverse()) { try { c(); } catch {} }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exitCode = failed ? 1 : 0;
