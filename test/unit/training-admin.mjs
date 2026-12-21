// Training data admin (web/training-admin.mjs, /api/admin/training/*): config, access matrix, summary / list / cursor,
// preview + frame, raw and chat exports (streamed, bounded memory, byte cap, resumable), identity export, purges
// (SQLite + training images + object storage), audit lines, rate limit, CSRF, live push to training admins only,
// the retention hook while training is off, and the check of the AI-suggested labels (PUT .../labels: access, validation,
// versions, races with purge and retention, re-upload, filters, exports, audit).
//   node test/unit/training-admin.mjs
// Prints PASS/FAIL lines (counted by test/run.mjs); exit code 1 if anything failed.
// Every key, token and credential here is a throwaway value generated at run time.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { validateLook, ACTION_TYPES } from '../../web/vision.mjs';
import { pseudonym, trajectoryId, readTrajectory, buildTrajectory, gzipTrajectory, createTrainingPipeline, applyLabels, headerMeta } from '../../web/trajectory.mjs';
import { loadConfig, ConfigError, isTrainingAdmin, isTrainingIdentity, holdingGroupsOf } from '../../web/config.mjs';
import { createS3Store } from '../../web/s3-store.mjs';
import { openDb } from '../../web/sqlite-db.mjs';
import { startServer } from '../../web/server.mjs';
import { createLiveHub } from '../../web/live.mjs';
import { chatLines, rawLines, CHAT_TOOLS, CHAT_SYSTEM_PROMPT, frameRef, PREFIX } from '../../web/training-admin.mjs';
import { startMockS3 } from '../lib/mock-s3.mjs';
import { startMockIdp } from '../lib/mock-idp.mjs';
import { startFakeAi } from '../lib/fake-ai.mjs';
import { freePort } from '../lib/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const req = createRequire(import.meta.url);
const encodeJpeg = req('../../vendor/jpeg-js/encoder.js');

let failed = 0;
const ok = (c, m) => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'al-tadmin-'));
const cleanups = [];
const iso = (ms) => new Date(ms).toISOString();
const DAY = 864e5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(20); } return false; };
const configError = (env) => { try { loadConfig(env); return null; } catch (e) { return e instanceof ConfigError ? e : Object.assign(new ConfigError([`not a ConfigError: ${e.message}`]), { wrong: true }); } };
const capture = () => {
  const lines = [];
  const l = Object.fromEntries(['debug', 'info', 'warn', 'error', 'log'].map((k) => [k, (m, f) => lines.push({ level: k, msg: m, ...(f ?? {}) })]));
  l.child = () => l;
  l.lines = lines;
  l.audits = (prefix = 'training.') => lines.filter((x) => x.event === 'audit' && String(x.action).startsWith(prefix));
  return l;
};
const silent = capture();
const jpeg = (w, h, seed = 0, noise = false) => {
  const data = Buffer.alloc(w * h * 4);
  const rnd = noise ? crypto.randomBytes(w * h * 3) : null;
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = noise ? rnd[i * 3] : (i * 7 + seed * 31) & 255; data[i * 4 + 1] = noise ? rnd[i * 3 + 1] : (i * 3 + seed * 17) & 255;
    data[i * 4 + 2] = noise ? rnd[i * 3 + 2] : (seed * 50) & 255; data[i * 4 + 3] = 255;
  }
  return Buffer.from(encodeJpeg({ data, width: w, height: h }, 90).data);
};
// as the viewer's own fetch: Sec-Fetch-Site same-origin unless a test says otherwise (null: no such header, a non-browser client)
const call = async (port, p, opts = {}) => {
  const headers = { 'sec-fetch-site': 'same-origin', ...(opts.headers ?? {}) };
  for (const k of Object.keys(headers)) if (headers[k] === null || headers[k] === undefined) delete headers[k];
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...opts, headers });
  const buf = Buffer.from(await r.arrayBuffer());
  const text = buf.toString('utf8');
  let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, j, text, buf, headers: r.headers };
};
// an export: gunzipped JSONL lines (the last is the trailer)
const exportOf = async (port, qs, headers) => {
  const r = await call(port, `${PREFIX}/export?${qs}`, { headers });
  if (r.status !== 200) return { status: r.status, j: r.j, headers: r.headers };
  const text = zlib.gunzipSync(r.buf).toString('utf8');
  const lines = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { status: 200, headers: r.headers, text, lines, records: lines.slice(0, -1), trailer: lines.at(-1) };
};
// an SSE client on node:http: collects the raw stream
const stream = (port, headers) => new Promise((resolve) => {
  const s = { text: '', status: 0, closed: false };
  const rq = http.get({ host: '127.0.0.1', port, path: '/api/stream', headers: { accept: 'text/event-stream', ...headers } }, (res) => {
    s.status = res.statusCode;
    res.setEncoding('utf8');
    res.on('data', (d) => { s.text += d; });
    res.on('close', () => { s.closed = true; });
    resolve(s);
  });
  rq.on('error', () => { s.closed = true; resolve(s); });
  s.close = () => rq.destroy();
});

// throwaway secrets, made now
const PSEUDO_KEY = crypto.randomBytes(32);
const ACCESS_KEY = `ak-test-${crypto.randomBytes(6).toString('hex')}`;
const SECRET_KEY = crypto.randomBytes(30).toString('base64');
const BUCKET = 'al-tadmin-bucket';
const VB_KEYS = `kid-1:${crypto.randomBytes(32).toString('base64')}`;

// one recording's trajectory through the pipeline, as the recorder makes it: begin, pictures, looks, finalize
const STEP_ACTIONS = [
  { type: 'click', target: 'New mail', role: 'button', point: [120, 80], bbox: [100, 70, 140, 90], thought: 'open a new mail', confidence: 0.9 },
  { type: 'type', target: 'Subject', text: 'weekly numbers', thought: 'name the mail' },
  { type: 'hotkey', keys: ['Ctrl', 'Enter'], target: 'Send' },
  { type: 'scroll', scroll: { dx: 0, dy: 300 }, point: [500, 500] },
  { type: 'switch_app', target: 'Excel' },
  { type: 'double_click', target: 'Q3.xlsx', point: [300, 400] },
  { type: 'key', keys: ['Enter'] },
];
let obsSeq = 0;
async function seedTrajectory(P, { session, sub, name = null, groups = [], startMs, nFrames = 3, img, outcome = 'done', instruction = 'Send the weekly report', episodes = [] }) {
  await P.begin({ session, startedAt: iso(startMs), sub, name, holdingGroups: groups });
  const ids = [];
  for (let i = 0; i < nFrames; i++) {
    const id = ++obsSeq;
    ids.push(id);
    await P.frame({ session, id, time: iso(startMs + (i + 1) * 2000), buf: img(i), ocr: [{ text: `ledger line ${i}`, bbox: [0, 0, 100, 20] }] });
  }
  const ob = (i) => ({ obs: ids[i], time: iso(startMs + (i + 1) * 2000) });
  const ctx = { app: 'Outlook', window: 'Inbox', url: null };
  await P.look(session, { time: iso(startMs + 2500), before: null, after: ob(0), look: validateLook({ app: 'Outlook', window: 'Inbox', actions: [] }), context: ctx });
  for (let i = 1; i < nFrames; i++) {
    await P.look(session, { time: iso(startMs + (i + 1) * 2000 + 500), before: ob(i - 1), after: ob(i),
      look: validateLook({ app: 'Outlook', window: 'Inbox', actions: [STEP_ACTIONS[(i - 1) % STEP_ACTIONS.length]], confidence: 0.8 }), context: ctx });
  }
  return P.finalize(session, { endedAt: iso(startMs + (nFrames + 1) * 2000), ai: { json: async () => ({ instruction, episodes, outcome }) } });
}

try {
  // ====================================================================== (a) config
  {
    const c = loadConfig({});
    ok(c.training.adminGroups.length === 0 && c.training.identityGroups.length === 0 && c.training.adminLocal === false && c.training.exportMaxBytes === 2 * 1024 ** 3,
      'config: defaults: no training admins, no identity exporters, no local admin, 2 GiB export cap');
    const m = loadConfig({ OIDC_MODE: 'proxy', TRAINING_ADMIN_GROUPS: ' al-training-admins , al-ml ', TRAINING_IDENTITY_GROUPS: 'al-training-identity', OIDC_ADMIN_GROUPS: 'al-admins' });
    ok(m.training.adminGroups.join() === 'al-training-admins,al-ml' && m.training.identityGroups.join() === 'al-training-identity', 'config: TRAINING_ADMIN_GROUPS / TRAINING_IDENTITY_GROUPS are comma lists, trimmed');
    ok(!m.warnings.some((w) => /TRAINING_/.test(w)), 'config: no training warning in proxy mode with groups set');
    ok(/TRAINING_ADMIN_GROUPS/.test(configError({ OIDC_MODE: 'proxy', TRAINING_ADMIN_GROUPS: 'ok,bad\u0007group' })?.message ?? ''), 'config: a training admin group with control characters is refused');
    ok(/TRAINING_EXPORT_MAX_BYTES/.test(configError({ TRAINING_EXPORT_MAX_BYTES: '1000' })?.message ?? '') && loadConfig({ TRAINING_EXPORT_MAX_BYTES: '1048576' }).training.exportMaxBytes === 1048576,
      'config: TRAINING_EXPORT_MAX_BYTES is bounded (at least 1 MiB)');
    const PROD = { REGION: 'east', OIDC_MODE: 'proxy', OIDC_ADMIN_GROUPS: 'al-admins', TRAINING_PSEUDONYM_KEY: PSEUDO_KEY.toString('base64'), RETENTION_TRAINING_DAYS: '730' };
    ok(/TRAINING_ADMIN_GROUPS/.test(configError(PROD)?.message ?? ''), 'config: a production region with training on refuses to start without TRAINING_ADMIN_GROUPS');
    ok(loadConfig({ ...PROD, TRAINING_ADMIN_GROUPS: 'SG-AL-TrainingAdmins-east' }).training.adminGroups.length === 1 && loadConfig({ ...PROD, TRAINING_ENABLED: '0' }).training.enabled === false,
      'config: ... and starts with the group set, or with training off');
    ok(/TRAINING_ADMIN_LOCAL/.test(configError({ ...PROD, TRAINING_ADMIN_GROUPS: 'g', TRAINING_ADMIN_LOCAL: '1' })?.message ?? ''), 'config: TRAINING_ADMIN_LOCAL=1 is refused in a production region');
    ok(loadConfig({ TRAINING_ADMIN_GROUPS: 'g' }).warnings.some((w) => /TRAINING_ADMIN_GROUPS/.test(w)) && loadConfig({ OIDC_MODE: 'proxy', TRAINING_ADMIN_LOCAL: '1' }).warnings.some((w) => /TRAINING_ADMIN_LOCAL/.test(w)),
      'config: warns when training groups can\'t apply (no group claims) and when TRAINING_ADMIN_LOCAL is ignored (multi-user)');
    ok(isTrainingAdmin(['al-training-admins'], m) && !isTrainingAdmin(['al-admins'], m) && !isTrainingAdmin([], m) && !isTrainingAdmin(['x'], c),
      'isTrainingAdmin: only TRAINING_ADMIN_GROUPS members (OIDC_ADMIN_GROUPS alone never grants it)');
    ok(isTrainingIdentity(['al-training-admins', 'al-training-identity'], m) && !isTrainingIdentity(['al-training-identity'], m) && !isTrainingIdentity(['al-training-admins'], m)
      && !isTrainingIdentity(['al-training-admins', 'x'], loadConfig({ OIDC_MODE: 'proxy', TRAINING_ADMIN_GROUPS: 'al-training-admins' })),
      'isTrainingIdentity: needs TRAINING_IDENTITY_GROUPS and training admin; empty identity groups = nobody');
    const fb = loadConfig({ OIDC_MODE: 'proxy', TRAINING_ADMIN_GROUPS: 'al-training-admins', TRAINING_IDENTITY_GROUPS: 'al-training-identity' });
    ok(holdingGroupsOf(['al-training-admins', 'al-training-identity', 'team-x'], fb).join() === 'team-x', 'holdingGroupsOf: training duty groups never become data-holding groups');
  }

  // ====================================================================== (b) export lines (pure)
  {
    const T0 = Date.UTC(2026, 10, 2, 9);
    const looks = [
      { time: iso(T0 + 2500), before: null, after: { obs: 1, time: iso(T0 + 2000) }, look: validateLook({ app: 'Outlook', window: 'Inbox', actions: [] }), context: { app: 'Outlook', window: 'Inbox', url: null } },
      ...STEP_ACTIONS.slice(0, 4).map((a, i) => ({ time: iso(T0 + (i + 2) * 2000 + 500), before: { obs: i + 1, time: iso(T0 + (i + 1) * 2000) }, after: { obs: i + 2, time: iso(T0 + (i + 2) * 2000) },
        look: validateLook({ app: 'Outlook', window: 'Inbox', url: 'https://mail.corp.internal/', actions: [a], confidence: 0.8 }), context: { app: 'Outlook', window: 'Inbox', url: null } })),
    ];
    const frames = [1, 2, 3, 4, 5].map((n) => ({ id: n, time: iso(T0 + n * 2000), w: 1920, h: 1080, image: 100 + n, ocr: [{ text: `ledger line ${n}`, bbox: [0, 0, 100, 20] }] }));
    const t = buildTrajectory({ session: { id: 'S-pure', started_at: iso(T0), ended_at: iso(T0 + 20000) }, looks, frames,
      meta: { appVersion: '0.1.0', region: 'east', operator: 'op-0123456789abcdef', operatorGroups: [], trajectoryId: 'ts-0123456789abcdef01234567' },
      inference: { instruction: 'Send the weekly report', instruction_source: 'inferred', episodes: [], outcome: 'done' } });
    const chat = [...chatLines(t, { frames: 'refs', imageOf: (n) => n, nonce: 'abc' })];
    ok(chat.length === t.steps.length && chat.length === 4, `chat: one line per step (${chat.length})`);
    const c0 = chat[0];
    ok(c0.messages.length === 3 && c0.messages[0].role === 'system' && c0.messages[0].content === CHAT_SYSTEM_PROMPT && c0.messages[1].role === 'user' && c0.messages[2].role === 'assistant',
      'chat: messages = system (operator replication prompt), user, assistant');
    const u = c0.messages[1].content;
    ok(Array.isArray(u) && u[0].type === 'text' && /^Task: Send the weekly report/.test(u[0].text) && /Recent actions/.test(u[0].text) && /Screen: app Outlook/.test(u[0].text) && /ledger line 1/.test(u[0].text)
      && u[1]?.type === 'image_url' && typeof u[1].image_url.url === 'string', 'chat: user content = task + recent actions + screen text, then the screenshot');
    ok(/- click "New mail"/.test(chat[1].messages[1].content[0].text), 'chat: the next step\'s history names the previous action');
    const a0 = c0.messages[2];
    const args = JSON.parse(a0.tool_calls[0].function.arguments);
    ok(a0.content === 'open a new mail' && a0.tool_calls.length === 1 && a0.tool_calls[0].type === 'function' && a0.tool_calls[0].id === 'call_0' && a0.tool_calls[0].function.name === 'click'
      && JSON.stringify(args.point) === '[120,80]' && args.target === 'New mail' && !('text' in args) && !('keys' in args), 'chat: assistant = thought + one tool call (arguments: a JSON string of the step\'s non-null fields)');
    ok(chat.every((l) => l.messages[2].tool_calls.every((tc) => ACTION_TYPES.includes(tc.function.name) && typeof JSON.parse(tc.function.arguments) === 'object')) && chat[1].messages[2].content === 'name the mail' && chat[2].messages[2].content === null,
      'chat: every tool call names an action type, arguments parse; content null when there is no thought');
    ok(CHAT_TOOLS.length === 11 && CHAT_TOOLS.map((x) => x.function.name).join() === ACTION_TYPES.join() && CHAT_TOOLS.every((x) => x.type === 'function' && x.function.parameters.type === 'object')
      && c0.tools === CHAT_TOOLS, 'chat: tools = one function schema per action type');
    ok(c0.metadata.trajectory_id === 'ts-0123456789abcdef01234567' && c0.metadata.step === 0 && c0.metadata.operator === 'op-0123456789abcdef' && !('operator_sub' in c0.metadata), 'chat: metadata = trajectory id, step, operator pseudonym');
    ok([...chatLines(t, { frames: 'none' })].every((l) => l.messages[1].content.length === 1), 'chat: frames=none → text only');
    const idChat = [...chatLines(t, { identity: { operator_sub: 'ana', operator_name: 'Ana', session_id: 'S-pure' } })][0];
    ok(idChat.metadata.operator_sub === 'ana' && idChat.metadata.session_id === 'S-pure', 'chat: identity fields only when asked');
    const raw = [...rawLines(t, { frames: 'none' })];
    ok(raw.length === 1 + t.frames.length + t.steps.length && JSON.stringify(raw) === JSON.stringify([t.header, ...t.frames, ...t.steps]), 'raw: the stored records, unchanged (frames=none)');
    const rawRefs = [...rawLines(t, { frames: 'refs', imageOf: (n) => (n === 1 ? null : n), nonce: 'abc' })];
    ok(rawRefs.filter((r) => r.record === 'frame' && 'image_url' in r).length === t.frames.length - 1, 'raw: frames=refs adds image_url to frame records that still have an image');
    ok(frameRef('ts-0123456789abcdef01234567', 3) === '/api/admin/training/trajectories/ts-0123456789abcdef01234567/frames/3.jpg', 'frame refs point at the admin frame route');
  }

  // ====================================================================== (c) the API: proxy mode, object storage
  const mock = await startMockS3({ accessKey: ACCESS_KEY, secretKey: SECRET_KEY, bucket: BUCKET });
  cleanups.push(() => mock.close());
  const S3_ENV = { S3_ENDPOINT: mock.endpoint, S3_BUCKET: BUCKET, S3_ACCESS_KEY_ID: ACCESS_KEY, S3_SECRET_ACCESS_KEY: SECRET_KEY, VB_MASTER_KEYS: VB_KEYS, VB_ACTIVE_KID: 'kid-1' };
  const TRAJ_KEY = (tid) => `activity-log/local/vb/training/trajectories/${tid}.jsonl.gz.alvb`;
  const FRAME_KEY = (id) => `activity-log/local/vb/training/frames/${id}.jpg.alvb`;
  {
    const logs = capture();
    const cfg = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'proxy-')), AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'debug', AI_VISION: '0',
      OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', SECURITY_GROUP_PREFIX: 'al-holding-', OIDC_ADMIN_GROUPS: 'al-admins',
      TRAINING_ADMIN_GROUPS: 'al-training-admins', TRAINING_IDENTITY_GROUPS: 'al-training-identity', TRAINING_PSEUDONYM_KEY: PSEUDO_KEY.toString('base64'), ...S3_ENV });
    const app = await startServer(cfg, { log: logs, drainDelayMs: 0 });
    cleanups.push(() => app.shutdown('test').catch(() => {}));
    const port = app.port;
    const as = (sub, groups) => ({ host: `localhost:${port}`, 'x-forwarded-user': sub, 'x-forwarded-groups': groups });
    const OPERATOR = as('olivia@corp.example', 'al-users,al-holding-alpha');
    const SESSION_ADMIN = as('sam@corp.example', 'al-users,al-admins');
    const TRAINER = as('tara@corp.example', 'al-users,al-training-admins');
    const TRAINER2 = as('tom@corp.example', 'al-users,al-training-admins');
    const IDENTITY = as('ivan@corp.example', 'al-users,al-training-admins,al-training-identity');
    const IDENTITY_ONLY = as('iris@corp.example', 'al-users,al-training-identity');
    const W = (h) => ({ ...h, 'x-sp-viewer': '1', 'content-type': 'application/json' });

    // seed: Alice 3 trajectories, Bob 2 (pictures, looks, inference), started 1, 2, 3, 10 and 20 days ago
    const now = Date.now();
    const imgs = [jpeg(64, 48, 1), jpeg(64, 48, 2), jpeg(64, 48, 3)];
    const ALICE = 'alice@corp.example', BOB = 'bob@corp.example';
    const seeds = [
      { session: '2026-12-15_09-00-00', sub: ALICE, name: 'Alice Example', groups: ['al-holding-alpha'], startMs: now - 1 * DAY, outcome: 'done' },
      { session: '2026-12-14_09-00-00', sub: BOB, name: 'Bob Builder', groups: ['al-holding-beta'], startMs: now - 2 * DAY, outcome: 'partial', instruction: 'Reconcile the ledger' },
      { session: '2026-12-13_09-00-00', sub: ALICE, name: 'Alice Example', groups: ['al-holding-alpha'], startMs: now - 3 * DAY, outcome: 'done' },
      { session: '2026-12-06_09-00-00', sub: BOB, name: 'Bob Builder', groups: [], startMs: now - 10 * DAY, outcome: 'abandoned' },
      { session: '2026-11-26_09-00-00', sub: ALICE, name: 'Alice Example', groups: [], startMs: now - 20 * DAY, outcome: 'done', nFrames: 4 },
    ];
    // written in this order (the export's order: oldest written first)
    for (const s of [...seeds].reverse()) await seedTrajectory(app.training, { ...s, img: (i) => imgs[i % 3] });
    await app.training.settled();
    const opA = pseudonym(PSEUDO_KEY, ALICE), opB = pseudonym(PSEUDO_KEY, BOB);
    const tidOf = (s) => trajectoryId(PSEUDO_KEY, s.session);
    const stored = new Map();
    for (const s of seeds) stored.set(tidOf(s), await app.training.read(s.session));
    const totalSteps = [...stored.values()].reduce((n, t) => n + t.steps.length, 0);
    ok(stored.size === 5 && [...stored.values()].every((t) => t && t.steps.length > 0), `seed: 5 trajectories written (${totalSteps} steps)`);

    // ---- access matrix
    const unknown = await call(port, '/api/no-such-route', { headers: OPERATOR });
    for (const [who, h] of [['an operator', OPERATOR], ['an OIDC admin not in TRAINING_ADMIN_GROUPS', SESSION_ADMIN], ['an identity-group member who is not a training admin', IDENTITY_ONLY]]) {
      const rs = await Promise.all([`${PREFIX}/summary`, `${PREFIX}/trajectories`, `${PREFIX}/trajectories/${tidOf(seeds[0])}`, `${PREFIX}/export?format=chat`, `${PREFIX}/trajectories/${tidOf(seeds[0])}/frames/0.jpg`, PREFIX]
        .map((p) => call(port, p, { headers: h })));
      ok(rs.every((r) => r.status === 404 && r.text === unknown.text && r.status === unknown.status), `access: ${who} gets the same 404 as an unknown route on every training route`);
      const del = await call(port, `${PREFIX}/trajectories/${tidOf(seeds[0])}`, { method: 'DELETE', headers: W(h) });
      const pur = await call(port, `${PREFIX}/purge`, { method: 'POST', headers: W(h), body: JSON.stringify({ operator: opA, reason: 'x' }) });
      ok(del.status === 404 && pur.status === 404 && (await app.training.read(seeds[0].session)), `access: ${who} can't purge (404, nothing purged)`);
      const st = (await call(port, '/api/status', { headers: h })).j;
      ok(st && !('trainingAdmin' in (st.account ?? {})) && !('trainingIdentity' in (st.account ?? {})), `access: ${who}'s status has no trainingAdmin`);
    }
    const noCsrf = await call(port, `${PREFIX}/purge`, { method: 'POST', headers: { ...OPERATOR, 'content-type': 'application/json' }, body: '{}' });
    const noCsrfUnknown = await call(port, '/api/no-such-route', { method: 'POST', headers: { ...OPERATOR, 'content-type': 'application/json' }, body: '{}' });
    ok(noCsrf.status === 403 && noCsrf.text === noCsrfUnknown.text, 'access: a write without the viewer header gets the same 403 as any other /api write');
    const denied = logs.audits('training.denied');
    ok(denied.length >= 9 && denied.every((a) => a.level === 'warn' && typeof a.actor === 'string' && a.reason === 'not_training_admin' && a.identity === false && a.requestId) && denied.some((a) => a.actor === 'olivia@corp.example'),
      `audit: every denied attempt is a training.denied line (${denied.length})`);
    const stT = (await call(port, '/api/status', { headers: TRAINER })).j;
    const stI = (await call(port, '/api/status', { headers: IDENTITY })).j;
    ok(stT.account?.trainingAdmin === true && !('trainingIdentity' in stT.account) && stT.account.name === 'tara@corp.example' && stI.account?.trainingAdmin === true && stI.account.trainingIdentity === true,
      'access: training admins get status.account.trainingAdmin (identity exporters also trainingIdentity)');

    // ---- cross-site: a link, image or form on another site opening a training route in an admin's browser (the
    // sign-in rides along) is refused, so it can't start an export, forge an identity-export audit line or take a slot
    const site = (h, v) => ({ ...h, 'sec-fetch-site': v });
    const started0 = app.trainingAdmin.stats().exportsStarted;
    const xs = await Promise.all([
      [TRAINER, 'cross-site', `${PREFIX}/summary`], [TRAINER, 'same-site', `${PREFIX}/summary`], [TRAINER, null, `${PREFIX}/summary`],
      [IDENTITY, 'cross-site', `${PREFIX}/export?format=chat&identity=true`], [IDENTITY, null, `${PREFIX}/export?format=raw&identity=true`],
      [TRAINER, 'cross-site', `${PREFIX}/trajectories/${tidOf(seeds[0])}/frames/0.jpg`], [TRAINER, 'cross-site', `${PREFIX}/trajectories/${tidOf(seeds[0])}`],
    ].map(([h, v, p]) => call(port, p, { headers: site(h, v) })));
    ok(xs.every((r) => r.status === 403 && r.text === '{"error":"forbidden"}'), `cross-site: a training admin's browser request from another site, or without Sec-Fetch-Site, is refused (${xs.map((r) => r.status).join(' ')})`);
    ok(logs.audits('training.export_identity').length === 0 && logs.audits('training.export').length === 0 && app.trainingAdmin.stats().exportsStarted === started0
      && logs.audits('training.denied').filter((a) => a.reason === 'cross_site').length === 7, 'cross-site: audited as training.denied (cross_site); no export, export line, identity-export line or slot');
    ok((await call(port, `${PREFIX}/summary`, { headers: site(TRAINER, 'none') })).status === 200, 'cross-site: an address typed in or bookmarked (Sec-Fetch-Site: none) opens');
    const xo = await call(port, `${PREFIX}/summary`, { headers: site(OPERATOR, 'cross-site') });
    ok(xo.status === 404 && xo.text === unknown.text, 'cross-site: everyone else still gets the plain 404 (nothing tells the area apart)');

    // ---- summary
    const sum = await call(port, `${PREFIX}/summary`, { headers: TRAINER });
    const S = sum.j;
    ok(sum.status === 200 && S.totals.trajectories === 5 && S.totals.steps === totalSteps && S.totals.frames === 16 && S.totals.images === 16 && S.totals.bytes.stored > 0 && S.totals.bytes.images > 0,
      `summary: totals (trajectories, steps, frames, images, bytes) ${JSON.stringify(S.totals)}`);
    ok(S.last_7_days.trajectories === 3 && S.by_day.length === 5 && S.by_day.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.day) && d.trajectories === 1),
      'summary: last 7 days and by day');
    ok(S.by_operator.length === 2 && S.by_operator.find((o) => o.operator === opA)?.trajectories === 3 && S.by_operator.find((o) => o.operator === opB)?.trajectories === 2 && S.operators === 2,
      'summary: by operator pseudonym');
    ok(S.by_outcome.done === 3 && S.by_outcome.partial === 1 && S.by_outcome.abandoned === 1 && S.by_outcome.unknown === 0, 'summary: by outcome');
    ok(!sum.text.includes(ALICE) && !sum.text.includes('Alice') && !seeds.some((s) => sum.text.includes(s.session)), 'summary: pseudonymous (no sub, name or session id)');
    const sumA = (await call(port, `${PREFIX}/summary?operator=${opA}&since=${iso(now - 5 * DAY).slice(0, 10)}`, { headers: TRAINER })).j;
    ok(sumA.totals.trajectories === 2 && sumA.by_operator.length === 1, 'summary: operator + since filters');
    for (const bad of ['since=yesterday', 'until=2026-13-45', 'operator=alice', 'outcome=great', 'since=2026-12-10&until=2026-12-01', 'limit=5', 'since=2026-12-01&since=2026-12-02']) {
      const r = await call(port, `${PREFIX}/summary?${bad}`, { headers: TRAINER });
      ok(r.status === 400 && typeof r.j?.error === 'string', `summary: ${bad} → 400 (${r.j?.error})`);
    }

    // ---- list + stable cursor
    const p1 = (await call(port, `${PREFIX}/trajectories?limit=2`, { headers: TRAINER })).j;
    ok(p1.trajectories.length === 2 && p1.total === 5 && p1.next_cursor && p1.trajectories[0].trajectory_id === tidOf(seeds[0]), 'list: newest written first, limit, total, next_cursor');
    const it = p1.trajectories[0];
    ok(it.operator === opA && it.steps > 0 && it.outcome === 'done' && it.instruction === 'Send the weekly report' && it.duration_ms > 0 && it.frames === 3 && it.started_at === iso(seeds[0].startMs)
      && !('session' in it) && !('owner_sub' in it), 'list: pseudonymous headers (operator, steps, frames, outcome, instruction, duration; no sub or session id)');
    // a new trajectory written between pages does not shift the next page
    await seedTrajectory(app.training, { session: '2026-12-16_08-00-00', sub: BOB, name: 'Bob Builder', startMs: now - 3600_000, img: (i) => imgs[i % 3], outcome: 'done' });
    await app.training.settled();
    const p2 = (await call(port, `${PREFIX}/trajectories?limit=2&cursor=${p1.next_cursor}`, { headers: TRAINER })).j;
    const p3 = (await call(port, `${PREFIX}/trajectories?limit=2&cursor=${p2.next_cursor}`, { headers: TRAINER })).j;
    const ids = [...p1.trajectories, ...p2.trajectories, ...p3.trajectories].map((x) => x.trajectory_id);
    ok(ids.join() === seeds.map(tidOf).join() && p3.next_cursor === null && p2.total === 6, 'list: the cursor is stable (a trajectory written meanwhile shifts nothing), last page has no next_cursor');
    const fl = (await call(port, `${PREFIX}/trajectories?operator=${opB}&outcome=partial`, { headers: TRAINER })).j;
    ok(fl.trajectories.length === 1 && fl.trajectories[0].trajectory_id === tidOf(seeds[1]), 'list: operator + outcome filters');
    const fu = (await call(port, `${PREFIX}/trajectories?until=${iso(now - 5 * DAY)}`, { headers: TRAINER })).j;
    ok(fu.trajectories.map((x) => x.trajectory_id).join() === [seeds[3], seeds[4]].map(tidOf).join(), 'list: until filter');
    ok((await call(port, `${PREFIX}/trajectories?limit=201`, { headers: TRAINER })).status === 400 && (await call(port, `${PREFIX}/trajectories?cursor=abc`, { headers: TRAINER })).status === 400
      && (await call(port, `${PREFIX}/trajectories?opertor=${opA}`, { headers: TRAINER })).status === 400, 'list: limit over 200, a bad cursor, an unknown (misspelt) filter → 400');

    // ---- preview + frame
    const t0 = tidOf(seeds[4]);
    const pv = await call(port, `${PREFIX}/trajectories/${t0}?limit=2`, { headers: TRAINER });
    const st0 = stored.get(t0);
    ok(pv.status === 200 && pv.j.trajectory.trajectory_id === t0 && JSON.stringify(pv.j.steps) === JSON.stringify(st0.steps.slice(0, 2)) && pv.j.total_steps === st0.steps.length && pv.j.next_offset === 2,
      'preview: header + a page of steps');
    const pv2 = (await call(port, `${PREFIX}/trajectories/${t0}?offset=2&limit=500`, { headers: TRAINER })).j;
    ok(JSON.stringify(pv2.steps) === JSON.stringify(st0.steps.slice(2)) && pv2.next_offset === null, 'preview: the next page of steps');
    ok(pv.j.frames.length === 4 && pv.j.frames.every((f) => f.image === true && f.image_url === frameRef(t0, f.frame) && !('ocr' in f) && f.ocr_lines === 1), 'preview: frame records with image URLs, no OCR text');
    ok(!pv.text.includes(ALICE) && !pv.text.includes(seeds[4].session), 'preview: pseudonymous');
    const fr = await call(port, frameRef(t0, 1), { headers: TRAINER });
    ok(fr.status === 200 && fr.headers.get('content-type') === 'image/jpeg' && fr.headers.get('cache-control') === 'private, no-store' && fr.headers.get('x-content-type-options') === 'nosniff' && fr.buf.equals(imgs[1]),
      'frame: the training image (image/jpeg, private no-store, nosniff)');
    ok((await call(port, frameRef(t0, 99), { headers: TRAINER })).status === 404 && (await call(port, `${PREFIX}/trajectories/ts-${'0'.repeat(24)}`, { headers: TRAINER })).status === 404
      && (await call(port, `${PREFIX}/trajectories/not-an-id`, { headers: TRAINER })).status === 404 && (await call(port, `${PREFIX}/trajectories/${t0}?offset=-1`, { headers: TRAINER })).status === 400,
      'preview/frame: unknown frame, unknown or malformed id → 404; a bad offset → 400');

    // ---- raw export round-trip
    const raw = await exportOf(port, 'format=raw', TRAINER);
    ok(raw.status === 200 && raw.headers.get('content-type') === 'application/gzip' && /attachment; filename="training-raw-[\d-]+\.jsonl\.gz"/.test(raw.headers.get('content-disposition') ?? '')
      && raw.headers.get('cache-control') === 'no-store' && !raw.headers.get('content-length'), 'export: gzip JSONL attachment, streamed (no Content-Length), no-store');
    const byTid = new Map();
    let cur = null;
    for (const r of raw.records) { if (r.record === 'header') { cur = []; byTid.set(r.trajectory_id, cur); } cur.push(r); }
    const allStored = new Map([...stored, [trajectoryId(PSEUDO_KEY, '2026-12-16_08-00-00'), await app.training.read('2026-12-16_08-00-00')]]);
    ok(byTid.size === 6 && [...allStored].every(([tid, t]) => JSON.stringify(byTid.get(tid)) === JSON.stringify([t.header, ...t.frames, ...t.steps])), 'export raw: every record exactly as stored');
    ok([...byTid.keys()].join() === [...seeds].reverse().map(tidOf).concat(trajectoryId(PSEUDO_KEY, '2026-12-16_08-00-00')).join(), 'export raw: oldest written first');
    ok(raw.trailer.record === 'export_end' && raw.trailer.schema === 'al-training-export/1' && raw.trailer.trajectories === 6 && raw.trailer.lines === raw.records.length && raw.trailer.next_cursor === null
      && raw.trailer.truncated === false && raw.trailer.bytes === Buffer.byteLength(raw.text) - Buffer.byteLength(`${JSON.stringify(raw.trailer)}\n`), 'export: trailer (counts, exact bytes, no next_cursor)');
    const rawA = await exportOf(port, `format=raw&operator=${opA}&outcome=done`, TRAINER);
    ok(rawA.trailer.trajectories === 3 && rawA.records.filter((r) => r.record === 'header').every((h) => h.operator === opA), 'export: filters apply');
    const rawL = await exportOf(port, 'format=raw&limit=2', TRAINER);
    const rawR = await exportOf(port, `format=raw&cursor=${rawL.trailer.next_cursor}`, TRAINER);
    ok(rawL.trailer.trajectories === 2 && rawL.trailer.next_cursor && rawR.trailer.trajectories === 4 && rawR.trailer.next_cursor === null
      && JSON.stringify([...rawL.records, ...rawR.records]) === JSON.stringify(raw.records), 'export: resumable (limit + next_cursor → the rest, nothing twice)');
    const refs = await exportOf(port, 'format=raw&frames=refs', TRAINER);
    const refFrames = refs.records.filter((r) => r.record === 'frame');
    ok(refFrames.length === 19 && refFrames.every((f) => /^\/api\/admin\/training\/trajectories\/ts-[0-9a-f]{24}\/frames\/\d+\.jpg$/.test(f.image_url)) && refs.trailer.bytes === Buffer.byteLength(refs.text) - Buffer.byteLength(`${JSON.stringify(refs.trailer)}\n`),
      'export raw frames=refs: image_url on every frame record (exact byte count)');
    ok((await call(port, refFrames[0].image_url, { headers: TRAINER })).status === 200, 'export raw frames=refs: the refs open (training admins)');

    // ---- chat export
    const chat = await exportOf(port, 'format=chat&frames=refs', TRAINER);
    ok(chat.status === 200 && chat.records.length === totalSteps + allStored.get(trajectoryId(PSEUDO_KEY, '2026-12-16_08-00-00')).steps.length && chat.trailer.format === 'chat', `export chat: one line per step (${chat.records.length})`);
    ok(chat.records.every((l) => l.messages.length === 3 && l.messages[0].role === 'system' && l.messages[2].tool_calls.length === 1 && typeof JSON.parse(l.messages[2].tool_calls[0].function.arguments) === 'object'
      && ACTION_TYPES.includes(l.messages[2].tool_calls[0].function.name) && l.tools.length === 11 && /^ts-/.test(l.metadata.trajectory_id)), 'export chat: every line valid (messages, tool_calls with parseable arguments, tools, metadata)');
    const imgUrls = chat.records.map((l) => l.messages[1].content.find((c) => c.type === 'image_url')?.image_url.url).filter(Boolean);
    ok(imgUrls.length === chat.records.length && imgUrls.every((u) => u.startsWith(`${PREFIX}/trajectories/`)), 'export chat frames=refs: each line carries its before-screenshot as a ref');
    const inl = await exportOf(port, `format=chat&frames=inline&operator=${opA}&limit=1`, TRAINER);
    const du = inl.records[0].messages[1].content.find((c) => c.type === 'image_url').image_url.url;
    ok(du.startsWith('data:image/jpeg;base64,') && imgs.some((b) => b.equals(Buffer.from(du.slice(23), 'base64'))) && inl.trailer.bytes === Buffer.byteLength(inl.text) - Buffer.byteLength(`${JSON.stringify(inl.trailer)}\n`),
      'export chat frames=inline: base64 data URLs of the stored image (exact byte count)');

    // ---- identity
    const SECRETS = [ALICE, BOB, 'Alice Example', 'Bob Builder', 'alice', 'bob@', ...seeds.map((s) => s.session), '2026-12-16_08-00-00'];
    const exportsNoId = [raw, refs, chat, inl, await exportOf(port, 'format=raw&frames=inline', TRAINER), await exportOf(port, 'format=chat&identity=false', IDENTITY)];
    ok(exportsNoId.every((e) => e.status === 200 && !SECRETS.some((x) => e.text.includes(x))), 'identity=false: no sub, display name, raw session id or email anywhere in any export');
    const denyId = await call(port, `${PREFIX}/export?format=raw&identity=true`, { headers: TRAINER });
    ok(denyId.status === 403 && logs.audits('training.denied').some((a) => a.reason === 'identity_not_allowed' && a.actor === 'tara@corp.example'), 'identity=true: refused (403, audited) without TRAINING_IDENTITY_GROUPS');
    const before = logs.lines.length;
    const idRaw = await exportOf(port, `format=raw&identity=true&operator=${opA}`, IDENTITY);
    const heads = idRaw.records.filter((r) => r.record === 'header');
    ok(idRaw.status === 200 && heads.length === 3 && heads.every((h) => h.identity?.operator_sub === ALICE && h.identity.operator_name === 'Alice Example' && seeds.some((s) => s.session === h.identity.session_id && tidOf(s) === h.trajectory_id)),
      'identity=true: headers carry operator sub, display name and raw session id (identity exporters only)');
    const idChat = await exportOf(port, `format=chat&identity=true&operator=${opA}&limit=1`, IDENTITY);
    ok(idChat.records.every((l) => l.metadata.operator_sub === ALICE && l.metadata.session_id), 'identity=true (chat): identity in each line\'s metadata');
    const idAudits = logs.lines.slice(before).filter((l) => l.action === 'training.export_identity');
    ok(idAudits.length >= 2 && idAudits.every((a) => a.level === 'warn' && a.identity === true && a.actor === 'ivan@corp.example') && idAudits.some((a) => a.started === true) && idAudits.some((a) => a.counts?.trajectories === 3),
      'identity=true: audited prominently (warn, at the start and the end, identity: true)');

    // ---- audit lines: every export, preview, frame read; no content
    const audits = logs.audits();
    const actions = new Set(audits.map((a) => a.action));
    ok(['training.summary', 'training.list', 'training.preview', 'training.frame', 'training.export', 'training.export_identity', 'training.denied'].every((a) => actions.has(a)), `audit: ${[...actions].join(', ')}`);
    const exp = audits.filter((a) => a.action === 'training.export' && a.counts);
    ok(exp.length >= 6 && exp.every((a) => a.requestId && a.identity === false && a.filters?.format && Number.isInteger(a.bytes) && Number.isInteger(a.counts.trajectories)), 'audit: exports log filters, counts, bytes, identity, requestId');
    const CONTENT = /Send the weekly report|Reconcile the ledger|ledger line|open a new mail|weekly numbers|New mail|Alice Example|Bob Builder|alice@corp|bob@corp/;
    ok(!audits.some((a) => CONTENT.test(JSON.stringify(a))), 'audit: no training content, display names or operator subs in any training audit line');
    ok(!logs.lines.some((l) => /Send the weekly report|ledger line|open a new mail|weekly numbers/.test(JSON.stringify(l))), 'logs: no training content in any log line');

    // ---- live: training.changed only to training admins
    const sOp = await stream(port, OPERATOR), sAdm = await stream(port, SESSION_ADMIN), sT1 = await stream(port, TRAINER), sT2 = await stream(port, TRAINER2);
    ok([sOp, sAdm, sT1, sT2].every((s) => s.status === 200), 'live: everyone opens a stream');

    // ---- CSRF + purge one
    const victim = tidOf(seeds[2]);
    const vFrames = app.training.framesOf(seeds[2].session);
    ok(vFrames.length === 3 && mock.objects.has(TRAJ_KEY(victim)) && vFrames.every((id) => mock.objects.has(FRAME_KEY(id))), 'purge: the trajectory and its images are in object storage first');
    const noHdr = await call(port, `${PREFIX}/trajectories/${victim}`, { method: 'DELETE', headers: TRAINER });
    ok(noHdr.status === 403 && (await app.training.read(seeds[2].session)) && logs.audits('training.denied').some((a) => a.reason === 'csrf'), 'CSRF: a training admin\'s DELETE without the viewer header → 403, nothing purged');
    const one = await call(port, `${PREFIX}/trajectories/${victim}`, { method: 'DELETE', headers: W(TRAINER) });
    ok(one.status === 200 && one.j.purged.trajectories === 1 && one.j.purged.frames === 3 && one.j.purged.objects === 4 && one.j.purged.failed === 0, `purge one: ${JSON.stringify(one.j?.purged)}`);
    ok(!(await app.training.read(seeds[2].session)) && app.training.framesOf(seeds[2].session).length === 0 && !mock.objects.has(TRAJ_KEY(victim)) && vFrames.every((id) => !mock.objects.has(FRAME_KEY(id))),
      'purge one: SQLite row, training images and its objects are gone');
    ok((await app.training.read(seeds[0].session)) && mock.objects.has(TRAJ_KEY(tidOf(seeds[0]))) && (await call(port, `${PREFIX}/summary`, { headers: TRAINER })).j.totals.trajectories === 5, 'purge one: every other trajectory stays');
    ok((await call(port, `${PREFIX}/trajectories/${victim}`, { headers: TRAINER })).status === 404 && (await call(port, `${PREFIX}/trajectories/${victim}`, { method: 'DELETE', headers: W(TRAINER) })).status === 404, 'purge one: then 404');
    ok(await until(() => sT1.text.includes('event: training.changed') && sT2.text.includes('event: training.changed')), 'live: both training admins\' streams get training.changed');
    await sleep(150);
    ok(!sOp.text.includes('training.changed') && !sAdm.text.includes('training.changed'), 'live: an operator\'s and a session admin\'s streams never get training.changed');
    const ev = sT1.text.split('\n\n').find((b) => b.includes('training.changed'));
    ok(ev && JSON.parse(ev.split('\n').find((l) => l.startsWith('data: ')).slice(6)).trajectories?.includes(victim) && !ev.includes(seeds[2].session), 'live: training.changed names the trajectory id only');
    ok(logs.audits('training.purge').some((a) => a.level === 'warn' && a.trajectory === victim && a.counts?.trajectories === 1), 'audit: purge one');

    // ---- privacy purge
    const bad = async (body, h = W(TRAINER)) => (await call(port, `${PREFIX}/purge`, { method: 'POST', headers: h, body: typeof body === 'string' ? body : JSON.stringify(body) })).status;
    ok(await bad({ operator: opB }) === 400 && await bad({ operator: opB, reason: '   ' }) === 400 && await bad({ operator: opB, reason: 'x'.repeat(501) }) === 400
      && await bad({ operator: opB, session_id: seeds[1].session, reason: 'r' }) === 400 && await bad({ reason: 'r' }) === 400 && await bad({ operator: 'bob', reason: 'r' }) === 400
      && await bad({ operator: opB, reason: 'r', extra: 1 }) === 400 && await bad('not json') === 400 && await bad({ session_id: '../x', reason: 'r' }) === 400 && await bad([1]) === 400,
      'privacy purge: a reason (1-500), exactly one valid selector and no unknown field are required');
    ok(await bad({ operator: opB, reason: 'r' }, { ...TRAINER, 'content-type': 'application/json' }) === 403, 'privacy purge: CSRF header required');
    // an object-only copy (its SQLite row lost): found by the operator pseudonym in its header and removed too
    const s3 = createS3Store(cfg, { log: silent, sleep: async () => {} });
    const orphanT = buildTrajectory({ session: { id: 'S-orphan', started_at: iso(now - 40 * DAY), ended_at: iso(now - 40 * DAY + 5000) }, looks: [], frames: [],
      meta: { appVersion: '0.1.0', region: 'local', operator: opB, operatorGroups: [], trajectoryId: trajectoryId(PSEUDO_KEY, 'S-orphan') }, inference: null });
    await s3.putTraining('trajectory', trajectoryId(PSEUDO_KEY, 'S-orphan'), await gzipTrajectory(orphanT));
    const bobSessions = ['2026-12-14_09-00-00', '2026-12-06_09-00-00', '2026-12-16_08-00-00'];
    const bobFrames = bobSessions.flatMap((s) => app.training.framesOf(s));
    const pb = await call(port, `${PREFIX}/purge`, { method: 'POST', headers: W(TRAINER), body: JSON.stringify({ operator_sub: BOB, reason: 'privacy request PR-42 (right to erasure)' }) });
    ok(pb.status === 200 && pb.j.purged.trajectories === 3 && pb.j.purged.frames === 9 && pb.j.purged.object_only_trajectories === 1 && pb.j.purged.failed === 0, `privacy purge by sub: ${JSON.stringify(pb.j?.purged)}`);
    ok(bobSessions.every((s) => !mock.objects.has(TRAJ_KEY(trajectoryId(PSEUDO_KEY, s)))) && bobFrames.every((id) => !mock.objects.has(FRAME_KEY(id))) && !mock.objects.has(TRAJ_KEY(trajectoryId(PSEUDO_KEY, 'S-orphan'))),
      'privacy purge by sub: every trajectory, image and object-only copy of that person is gone from object storage');
    const after = (await call(port, `${PREFIX}/summary`, { headers: TRAINER })).j;
    ok(after.totals.trajectories === 2 && after.by_operator.length === 1 && after.by_operator[0].operator === opA, 'privacy purge by sub: Alice\'s trajectories stay');
    const pAudit = logs.audits('training.privacy_purge').at(-1);
    ok(pAudit?.level === 'warn' && pAudit.target?.kind === 'operator_sub' && pAudit.target.operator === opB && !JSON.stringify(pAudit).includes(BOB) && /PR-42/.test(pAudit.reason) && pAudit.counts.trajectories === 3,
      'audit: privacy purge names the pseudonym (never the sub), the reason and the counts');
    const ps = await call(port, `${PREFIX}/purge`, { method: 'POST', headers: W(TRAINER), body: JSON.stringify({ session_id: seeds[0].session, reason: 'recorded the wrong screen' }) });
    ok(ps.status === 200 && ps.j.purged.trajectories === 1 && !(await app.training.read(seeds[0].session)) && (await app.training.read(seeds[4].session)), 'privacy purge by session id: that one only');
    const po = await call(port, `${PREFIX}/purge`, { method: 'POST', headers: W(TRAINER), body: JSON.stringify({ operator: opA, reason: 'left the programme' }) });
    ok(po.status === 200 && po.j.purged.trajectories === 1 && (await call(port, `${PREFIX}/summary`, { headers: TRAINER })).j.totals.trajectories === 0, 'privacy purge by operator pseudonym');
    ok(![...mock.objects.keys()].some((k) => k.includes('/vb/training/')), 'object storage holds no training object any more');
    const none = await call(port, `${PREFIX}/purge`, { method: 'POST', headers: W(TRAINER), body: JSON.stringify({ operator: opA, reason: 'again' }) });
    ok(none.status === 200 && none.j.purged.trajectories === 0, 'privacy purge: nothing left to purge → zero counts');
    for (const s of [sOp, sAdm, sT1, sT2]) s.close();
    await app.shutdown('test');
  }

  // ====================================================================== (d) a bearer client (OIDC JWT) and a browser session keep their groups
  {
    const CLIENT_ID = 'activity-log', CLIENT_SECRET = crypto.randomBytes(18).toString('base64url');
    const USER = { sub: 'tina', name: 'Tina Trainer', groups: ['al-users', 'Other-Group', 'al-training-admins'] };
    const idp = await startMockIdp({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, audience: 'activity-log-api', user: USER });
    cleanups.push(() => idp.close());
    const port = await freePort();
    const cfg = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'oidc-')), AL_PORT: String(port), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: '0',
      OIDC_MODE: 'oidc', OIDC_ISSUER_URL: idp.issuer, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: CLIENT_SECRET, OIDC_REDIRECT_URI: `http://localhost:${port}/auth/callback`,
      OIDC_AUDIENCE: 'activity-log-api', OIDC_REQUIRED_GROUPS: 'al-users', AL_SESSION_SECRET: crypto.randomBytes(36).toString('base64'),
      TRAINING_ADMIN_GROUPS: 'al-training-admins', TRAINING_PSEUDONYM_KEY: PSEUDO_KEY.toString('base64') });
    const logs = capture();
    const app = await startServer(cfg, { log: logs, drainDelayMs: 0 });
    cleanups.push(() => app.shutdown('test').catch(() => {}));
    await until(async () => (await call(port, '/readyz')).status === 200, 5000);
    await seedTrajectory(app.training, { session: 'S-oidc-1', sub: 'olga', startMs: Date.now() - DAY, img: () => jpeg(16, 16, 4) });
    const t = Math.floor(Date.now() / 1000);
    const bearer = (groups) => ({ host: `localhost:${port}`, authorization: `Bearer ${idp.sign({ iss: idp.issuer, aud: 'activity-log-api', sub: 'ml-pipeline', groups, iat: t, exp: t + 300 })}` });
    const B = bearer(['al-users', 'al-training-admins']);
    const s = await call(port, `${PREFIX}/summary`, { headers: B });
    const e = await exportOf(port, 'format=chat', B);
    ok(s.status === 200 && s.j.totals.trajectories === 1 && e.status === 200 && e.records.length > 0, 'bearer: a client-credentials token with the training group reads the summary and exports');
    const nb = await exportOf(port, 'format=raw', { ...B, 'sec-fetch-site': null });
    ok(nb.status === 200 && nb.records.length > 0, 'bearer: a non-browser client (no Sec-Fetch-Site) exports');
    ok((await call(port, `${PREFIX}/summary`, { headers: bearer(['al-users']) })).status === 404, 'bearer: without the group → 404');
    const bd = await call(port, `${PREFIX}/trajectories/${trajectoryId(PSEUDO_KEY, 'S-oidc-1')}`, { method: 'DELETE', headers: { ...B, 'x-sp-viewer': '1' } });
    const bp = await call(port, `${PREFIX}/purge`, { method: 'POST', headers: { ...B, 'x-sp-viewer': '1', 'content-type': 'application/json' }, body: JSON.stringify({ operator_sub: 'olga', reason: 'r' }) });
    ok(bd.status === 403 && bp.status === 403 && (await app.training.read('S-oidc-1')) && logs.audits('training.denied').some((a) => a.reason === 'bearer_write'), 'bearer: purges are refused (403, audited): for people signed in to the viewer');
    const st = (await call(port, '/api/status', { headers: B })).j;
    ok(!st.account, 'bearer: no account (no Training data view) in status');
    // browser sign-in (code + PKCE): the session cookie keeps the duty groups (it used to keep only the required ones)
    const H = { host: `localhost:${port}` };
    const signIn = async (p = port) => {
      const h = { host: `localhost:${p}` };
      const login = await fetch(`http://127.0.0.1:${p}/auth/login`, { headers: h, redirect: 'manual' });
      const tx = login.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('al_login='));
      const authz = await fetch(login.headers.get('location'), { redirect: 'manual' });
      const back = new URL(authz.headers.get('location'));
      const cb = await fetch(`http://127.0.0.1:${p}${back.pathname}${back.search}`, { headers: { ...h, cookie: tx, accept: 'text/html' }, redirect: 'manual' });   // a browser navigation
      return { cb, sess: cb.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('al_session=')) };
    };
    const { cb, sess } = await signIn();
    ok(cb.status === 302 && !!sess, 'browser: signed in through the IdP');
    const bs = (await call(port, '/api/status', { headers: { ...H, cookie: sess } })).j;
    ok(bs.account?.trainingAdmin === true && bs.account.name === 'Tina Trainer' && (await call(port, `${PREFIX}/summary`, { headers: { ...H, cookie: sess } })).status === 200,
      'browser: a signed-in training admin keeps the training group in the session (status.account.trainingAdmin, the API opens)');
    const xc = await Promise.all(['cross-site', 'same-site', null].map((v) => call(port, `${PREFIX}/export?format=raw`, { headers: { ...H, cookie: sess, 'sec-fetch-site': v } })));
    ok(xc.every((r) => r.status === 403), 'browser: a cookie-signed request from another site (or without Sec-Fetch-Site) can\'t export (403)');

    // many long data-holding groups (the ID token stays under the 16 KiB a token may be): the cookie keeps every duty
    // group, then as many holding groups as fit (in the order the IdP sent them); the cut is logged by counts only
    const longGroup = (i) => `Holding-${'x'.repeat(140)}-${String(i).padStart(3, '0')}`;
    USER.groups = ['al-users', ...Array.from({ length: 60 }, (_, i) => longGroup(i)), 'al-training-admins'];
    const before = logs.lines.length;
    const big = await signIn();
    const value = big.sess?.slice('al_session='.length) ?? '';
    const payload = (() => { try { return JSON.parse(Buffer.from(value.split('.')[0], 'base64url').toString()); } catch { return null; } })();
    const holdingKept = payload?.groups?.filter((g) => g.startsWith('Holding-')) ?? [];
    ok(big.cb.status === 302 && value.length > 0 && value.length <= 3800 && payload.groups.includes('al-users') && payload.groups.includes('al-training-admins')
      && holdingKept.length > 0 && holdingKept.length < 60 && holdingKept.every((g, i) => g === longGroup(i)),
      `browser: 60 long holding groups → the cookie (${value.length} chars) keeps the duty groups and the first ${holdingKept.length} holding groups`);
    const cutLine = logs.lines.slice(before).find((l) => /cut/.test(l.msg ?? ''));
    ok(cutLine && cutLine.level === 'warn' && cutLine.kept === holdingKept.length && cutLine.cut === 60 - holdingKept.length && !JSON.stringify(cutLine).includes('xxxxxxxx'),
      'browser: the cut is logged (counts only, never a group name)');
    ok((await call(port, '/api/status', { headers: { ...H, cookie: big.sess } })).j?.account?.trainingAdmin === true, 'browser: still a training admin with a trimmed cookie');
    USER.groups = ['al-users', 'Other-Group', 'al-training-admins'];
    await app.shutdown('test');

    // duty groups alone too big for a cookie: the sign-in fails once, with a reason in the log (no sign-in loop)
    const port2 = await freePort();
    const dutyG = (i) => `Duty-${'d'.repeat(245)}-${i}`;
    const duty = Array.from({ length: 10 }, (_, i) => dutyG(i));
    const cfg2 = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'oidc2-')), AL_PORT: String(port2), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: '0',
      OIDC_MODE: 'oidc', OIDC_ISSUER_URL: idp.issuer, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: CLIENT_SECRET, OIDC_REDIRECT_URI: `http://localhost:${port2}/auth/callback`,
      OIDC_AUDIENCE: 'activity-log-api', OIDC_REQUIRED_GROUPS: duty.join(','), AL_SESSION_SECRET: crypto.randomBytes(36).toString('base64'),
      TRAINING_ADMIN_GROUPS: 'al-training-admins', TRAINING_PSEUDONYM_KEY: PSEUDO_KEY.toString('base64') });
    const logs2 = capture();
    const app2 = await startServer(cfg2, { log: logs2, drainDelayMs: 0 });
    cleanups.push(() => app2.shutdown('test').catch(() => {}));
    await until(async () => (await call(port2, '/readyz')).status === 200, 5000);
    Object.assign(USER, { sub: `s-${'u'.repeat(250)}`, groups: [...duty, 'al-training-admins'] });
    const huge = await signIn(port2);
    const refused = logs2.lines.find((l) => /cookie/.test(l.msg ?? '') && l.level === 'warn');
    ok(!huge.sess && huge.cb.status === 302 && /^\/auth\/signin\?error=failed/.test(huge.cb.headers.get('location') ?? '') && refused && typeof refused.bytes === 'number' && !JSON.stringify(refused).includes('dddddddd'),
      'browser: duty groups too big for any cookie → sign-in fails with a logged reason (no session, no loop back to the IdP)');
    Object.assign(USER, { sub: 'tina', groups: ['al-users', 'Other-Group', 'al-training-admins'] });
    await app2.shutdown('test');
  }

  // ====================================================================== (e) single-user modes
  {
    const env = async (dir, extra = {}) => loadConfig({ AL_DATA: dir, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: '0', ...extra });
    const off = await startServer(await env(fs.mkdtempSync(path.join(TMP, 'none-'))), { log: silent, drainDelayMs: 0 });
    cleanups.push(() => off.shutdown('test').catch(() => {}));
    const H = { host: `localhost:${off.port}` };
    const so = (await call(off.port, '/api/status', { headers: H })).j;
    ok((await call(off.port, `${PREFIX}/summary`, { headers: H })).status === 404 && !so.account, 'none mode: no training admin without TRAINING_ADMIN_LOCAL=1 (404, no account in status)');
    await off.shutdown('test');
    const on = await startServer(await env(fs.mkdtempSync(path.join(TMP, 'local-')), { TRAINING_ADMIN_LOCAL: '1' }), { log: silent, drainDelayMs: 0 });
    cleanups.push(() => on.shutdown('test').catch(() => {}));
    const H2 = { host: `localhost:${on.port}` };
    const sl = (await call(on.port, '/api/status', { headers: H2 })).j;
    ok((await call(on.port, `${PREFIX}/summary`, { headers: H2 })).status === 200 && sl.account?.trainingAdmin === true && !sl.account.trainingIdentity && !sl.account.name,
      'none mode + TRAINING_ADMIN_LOCAL=1 (development): training admin on this machine; never identity export');
    ok((await call(on.port, `${PREFIX}/export?identity=true`, { headers: H2 })).status === 403, 'none mode: identity export refused');
    await on.shutdown('test');
  }

  // ====================================================================== (f) streaming: backpressure, bounded memory, byte cap, rate limit
  {
    const dir = fs.mkdtempSync(path.join(TMP, 'big-'));
    const N = 90, FRAMES = 8;
    const big = [jpeg(400, 300, 0, true), jpeg(400, 300, 1, true)];
    {
      const db = openDb(path.join(dir, 'activity-log.db'), {});
      const P = createTrainingPipeline({ db, s3: null, training: { enabled: true, captureFrames: true }, pseudonymKey: db.training.localKey(), region: 'local', appVersion: '0.1.0', log: silent });
      const t0 = Date.now() - 30 * DAY;
      for (let i = 0; i < N; i++) await seedTrajectory(P, { session: `S-big-${String(i).padStart(3, '0')}`, sub: 'local', startMs: t0 + i * 3600_000, nFrames: FRAMES, img: (k) => big[k % 2] });
      await P.settled();
      db.close();
    }
    const imgBytes = N * FRAMES * Math.round((big[0].length + big[1].length) / 2);
    ok(imgBytes > 60 * 1024 ** 2, `big set: ${N} trajectories, ${N * FRAMES} images, ${(imgBytes / 1024 ** 2).toFixed(0)} MiB of images`);
    const env = async (extra = {}) => loadConfig({ AL_DATA: dir, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: '0', TRAINING_ADMIN_LOCAL: '1', ...extra });
    const logs = capture();
    const app = await startServer(await env(), { log: logs, drainDelayMs: 0 });
    cleanups.push(() => app.shutdown('test').catch(() => {}));
    const H = { host: `localhost:${app.port}`, 'sec-fetch-site': 'same-origin' };
    const open = () => new Promise((resolve) => {
      const rq = http.get({ host: '127.0.0.1', port: app.port, path: `${PREFIX}/export?format=raw&frames=inline`, headers: H }, (res) => {
        const o = { res, status: res.statusCode, first: null, close: () => rq.destroy() };
        if (res.statusCode !== 200) { res.resume(); return resolve(o); }
        res.once('data', (d) => { o.first = d; res.pause(); resolve(o); });
      });
      rq.on('error', () => {});
    });
    const e1 = await open();
    await sleep(600);
    const read1 = app.trainingAdmin.stats().trajectoriesRead;
    ok(e1.status === 200 && e1.first?.length > 0 && read1 < N / 2, `streaming: the export started (first bytes) while only ${read1} of ${N} trajectories were read (backpressure: the paused client holds it)`);
    const e2 = await open();
    // both paused: wait until nothing more is read, then a third export must be refused before it reads anything
    let r0 = -1;
    for (let i = 0; i < 50 && r0 !== app.trainingAdmin.stats().trajectoriesRead; i++) { r0 = app.trainingAdmin.stats().trajectoriesRead; await sleep(150); }
    const e3 = await call(app.port, `${PREFIX}/export?format=raw`, { headers: H });
    ok(e2.status === 200 && e3.status === 429 && e3.headers.get('retry-after') === '30' && /at most 2 exports/.test(e3.j?.error ?? '') && app.trainingAdmin.stats().running === 2,
      'rate limit: a third concurrent export of one person → 429 Retry-After');
    ok(app.trainingAdmin.stats().trajectoriesRead === r0, `rate limit: the refused export read no trajectory (${app.trainingAdmin.stats().trajectoriesRead - r0} read)`);
    ok(logs.audits('training.export').some((a) => a.refused === 'too_many'), 'audit: the refused export is logged');
    e1.close(); e2.close();
    ok(await until(() => app.trainingAdmin.stats().running === 0), 'streaming: a client that goes away ends its export (the slot frees)');
    ok(logs.audits('training.export').filter((a) => a.aborted === true).length === 2, 'audit: aborted exports are logged as aborted');
    // a preview's screenshots arrive as many <img> requests at once: one trajectory read (and parsed) for all of them
    const tid50 = app.training.trajectoryIdOf('S-big-050');
    const readA = app.trainingAdmin.stats().trajectoriesRead;
    const shots = await Promise.all(Array.from({ length: 20 }, (_, i) => call(app.port, `${PREFIX}/trajectories/${tid50}/frames/${i % FRAMES}.jpg`, { headers: H })));
    ok(shots.every((r) => r.status === 200 && r.headers.get('content-type') === 'image/jpeg') && app.trainingAdmin.stats().trajectoriesRead - readA === 1,
      `memory: 20 concurrent screenshot requests of one trajectory read it once (${app.trainingAdmin.stats().trajectoriesRead - readA})`);
    // at most 2 whole trajectories are read and parsed at a time, however many previews arrive together
    const previews = await Promise.all(Array.from({ length: 12 }, (_, i) => call(app.port, `${PREFIX}/trajectories/${app.training.trajectoryIdOf(`S-big-0${60 + i}`)}`, { headers: H })));
    ok(previews.every((r) => r.status === 200 && r.j.steps.length > 0) && app.trainingAdmin.stats().loadsPeak <= 2 && app.trainingAdmin.stats().loadsPeak >= 1,
      `memory: 12 concurrent previews, at most 2 trajectories parsed at once (peak ${app.trainingAdmin.stats().loadsPeak})`);
    const dry = await call(app.port, `${PREFIX}/export?format=raw&frames=inline&dry_run=1`, { headers: H });
    ok(dry.status === 200 && dry.j.trajectories === N && dry.j.estimated_bytes > imgBytes && dry.j.over_max === false, `dry run: the estimate (${dry.j?.estimated_bytes} bytes) without streaming`);
    await app.shutdown('test');

    // the whole export with a capped heap: a server holding the export in memory would run out (64 MiB old space)
    const port = await freePort();
    const child = spawn(process.execPath, ['--max-old-space-size=64', path.join(ROOT, 'web', 'server.mjs')], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME ?? TMP, AL_DATA: dir, AL_PORT: String(port), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: '0', TRAINING_ADMIN_LOCAL: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let childErr = '';
    child.stderr.on('data', (d) => { childErr += d; });
    cleanups.push(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
    ok(await until(async () => (await call(port, '/healthz').catch(() => ({ status: 0 }))).status === 200, 15000), 'bounded memory: the server runs with a 64 MiB heap cap');
    const got = await new Promise((resolve) => {
      const out = { status: 0, bytes: 0, lines: 0, headers: 0, last: '', rssMax: 0 };
      http.get({ host: '127.0.0.1', port, path: `${PREFIX}/export?format=raw&frames=inline`, headers: { host: `localhost:${port}`, 'sec-fetch-site': 'same-origin' } }, (res) => {
        out.status = res.statusCode;
        const gun = zlib.createGunzip();
        let tail = '';
        gun.on('data', (d) => {
          out.bytes += d.length;
          const s = tail + d.toString('latin1');
          const parts = s.split('\n');
          tail = parts.pop();
          for (const l of parts) { out.lines++; if (l.startsWith('{"record":"header"')) out.headers++; out.last = l.length < 2000 ? l : out.last; }
        });
        gun.on('end', () => resolve(out));
        gun.on('error', () => resolve(out));
        res.pipe(gun);
      }).on('error', () => resolve(out));
    });
    const trailer = (() => { try { return JSON.parse(got.last); } catch { return null; } })();
    ok(got.status === 200 && got.headers === N && trailer?.record === 'export_end' && trailer.trajectories === N && trailer.bytes === got.bytes - Buffer.byteLength(`${got.last}\n`) && got.bytes > imgBytes,
      `bounded memory: a ${(got.bytes / 1024 ** 2).toFixed(0)} MiB inline export streamed whole from a server capped at a 64 MiB heap`);
    ok(child.exitCode === null && !/heap out of memory/i.test(childErr), 'bounded memory: the server is still up afterwards');
    child.kill('SIGTERM');
    await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));

    // TRAINING_EXPORT_MAX_BYTES: 413 at the start when the first trajectory alone is over; else whole trajectories
    // up to the cap, then a truncated trailer whose next_cursor resumes
    const capped = await startServer(await env({ TRAINING_EXPORT_MAX_BYTES: String(1024 ** 2) }), { log: logs, drainDelayMs: 0 });
    cleanups.push(() => capped.shutdown('test').catch(() => {}));
    const HC = { host: `localhost:${capped.port}` };
    const r413 = await call(capped.port, `${PREFIX}/export?format=raw&frames=inline`, { headers: HC });
    ok(r413.status === 413 && /TRAINING_EXPORT_MAX_BYTES/.test(r413.j?.error ?? '') && logs.audits('training.export').some((a) => a.refused === 'max_bytes'), 'max bytes: one trajectory over the cap → 413 at the start (audited)');
    const part1 = await exportOf(capped.port, 'format=chat&frames=refs', HC);
    ok(part1.status === 200 && part1.trailer.truncated === true && part1.trailer.reason === 'max_bytes' && part1.trailer.bytes <= 1024 ** 2 && part1.trailer.trajectories > 0 && part1.trailer.trajectories < N
      && part1.trailer.next_cursor, `max bytes: stops at a trajectory boundary under the cap (${part1.trailer.trajectories} trajectories, ${part1.trailer.bytes} bytes), truncated trailer`);
    let all = [...part1.records], c = part1.trailer.next_cursor, rounds = 0;
    while (c && rounds++ < 50) { const p = await exportOf(capped.port, `format=chat&frames=refs&cursor=${c}`, HC); all = all.concat(p.records); c = p.trailer.next_cursor; }
    const tids = new Set(all.map((l) => l.metadata.trajectory_id));
    ok(c === null && tids.size === N && all.length === new Set(all.map((l) => `${l.metadata.trajectory_id}:${l.metadata.step}`)).size, `max bytes: resuming with next_cursor gets every line once (${rounds + 1} parts)`);
    await capped.shutdown('test');
  }

  // ====================================================================== (g) retention runs whenever training data is held (TRAINING_ENABLED=0 too)
  {
    const dir = fs.mkdtempSync(path.join(TMP, 'ret-'));
    {
      const db = openDb(path.join(dir, 'activity-log.db'), {});
      const P = createTrainingPipeline({ db, s3: null, training: { enabled: true, captureFrames: true }, pseudonymKey: db.training.localKey(), region: 'local', appVersion: '0.1.0', log: silent });
      await seedTrajectory(P, { session: 'S-old', sub: 'local', startMs: Date.now() - 800 * DAY, img: () => jpeg(16, 16, 5) });
      await seedTrajectory(P, { session: 'S-new', sub: 'local', startMs: Date.now() - 2 * DAY, img: () => jpeg(16, 16, 6) });
      await P.settled();
      db.close();
    }
    const env = async (d, extra = {}) => loadConfig({ AL_DATA: d, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: '0', TRAINING_ENABLED: '0', ...extra });
    const logs = capture();
    const app = await startServer(await env(dir), { log: logs, drainDelayMs: 0 });
    cleanups.push(() => app.shutdown('test').catch(() => {}));
    await app.retention.idle();
    const r = await app.retention.sweep();
    ok(!(await app.training.read('S-old')) && (await app.training.read('S-new')) && logs.lines.some((l) => l.action === 'retention.sweep' && l.scope === 'training'),
      'retention: with TRAINING_ENABLED=0 the training sweep still removes expired trajectories (data held)');
    ok(r?.training === null || typeof r?.training === 'object', 'retention: the sweep answers');
    await app.shutdown('test');
    const empty = capture();
    const app2 = await startServer(await env(fs.mkdtempSync(path.join(TMP, 'ret-empty-'))), { log: empty, drainDelayMs: 0 });
    cleanups.push(() => app2.shutdown('test').catch(() => {}));
    await app2.retention.idle();
    ok(!empty.lines.some((l) => l.action === 'retention.sweep' && l.scope === 'training'), 'retention: nothing held and training off → no training sweep line');
    await app2.shutdown('test');
  }

  // ====================================================================== (i) upgrade: trajectories written before this slice
  {
    const dir = fs.mkdtempSync(path.join(TMP, 'upgrade-'));
    const file = path.join(dir, 'activity-log.db');
    {
      const db = openDb(file, {});
      const P = createTrainingPipeline({ db, s3: null, training: { enabled: true, captureFrames: true }, pseudonymKey: db.training.localKey(), region: 'local', appVersion: '0.1.0', log: silent });
      for (const [i, outcome] of ['done', 'partial'].entries()) await seedTrajectory(P, { session: `S-up-${i}`, sub: 'local', startMs: Date.now() - (3 - i) * DAY, img: () => jpeg(16, 16, i), outcome });
      await P.settled();
      db.close();
    }
    {
      // as slice 4 left them: no done_seq, no header columns, no counter
      const { DatabaseSync } = await import('node:sqlite');
      const raw = new DatabaseSync(file);
      raw.exec("UPDATE training_trajectories SET done_seq = NULL, outcome = NULL, instruction = NULL, frames_n = NULL, images_n = NULL, gz_bytes = NULL, raw_bytes = NULL; DELETE FROM kv WHERE k = 'sys:training-done-seq'");
      raw.close();
    }
    const env = await (async () => loadConfig({ AL_DATA: dir, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: '0', TRAINING_ADMIN_LOCAL: '1' }))();
    const app = await startServer(env, { log: silent, drainDelayMs: 0 });
    cleanups.push(() => app.shutdown('test').catch(() => {}));
    const H = { host: `localhost:${app.port}` };
    const l = (await call(app.port, `${PREFIX}/trajectories`, { headers: H })).j;
    const s = (await call(app.port, `${PREFIX}/summary`, { headers: H })).j;
    ok(l.trajectories.length === 2 && l.trajectories.map((x) => x.outcome).join() === 'partial,done' && l.trajectories.every((x) => x.instruction === 'Send the weekly report' && x.frames === 3 && x.bytes > 0)
      && s.totals.trajectories === 2 && s.by_outcome.partial === 1 && s.totals.bytes.uncompressed > 0, 'upgrade: trajectories from before are numbered (in the order written) and their header facts filled in');
    await seedTrajectory(app.training, { session: 'S-up-new', sub: 'local', startMs: Date.now() - DAY / 2, img: () => jpeg(16, 16, 3) });
    await app.training.settled();
    const l2 = (await call(app.port, `${PREFIX}/trajectories?limit=1`, { headers: H })).j;
    const rest = (await call(app.port, `${PREFIX}/trajectories?cursor=${l2.next_cursor}`, { headers: H })).j;
    ok(l2.trajectories[0].trajectory_id === app.training.trajectoryIdOf('S-up-new') && rest.trajectories.length === 2, 'upgrade: a new trajectory is numbered after them');
    await app.shutdown('test');
  }

  // ====================================================================== (j) object storage races and bounded orphan scans
  {
    const dir = fs.mkdtempSync(path.join(TMP, 'race-'));
    const cfgR = loadConfig({ AL_DATA: dir, ...S3_ENV });
    const real = createS3Store(cfgR, { log: silent, sleep: async () => {} });
    // object storage that can be down, or hold the next PUT of one kind until released
    const ctl = { down: true, holdKind: null, held: null, gate: null };
    const s3 = { ...real, async putTraining(kind, id, body) {
      if (ctl.down) throw new Error('object storage down');
      if (ctl.holdKind === kind && !ctl.held) { ctl.held = id; await ctl.gate.promise; }
      return real.putTraining(kind, id, body);
    } };
    const hold = (kind) => Object.assign(ctl, { holdKind: kind, held: null, gate: Promise.withResolvers() });
    const db = openDb(path.join(dir, 'activity-log.db'), {});
    const P = createTrainingPipeline({ db, s3, training: { enabled: true, captureFrames: true }, pseudonymKey: db.training.localKey(), region: 'local', appVersion: '0.1.0', log: silent });

    // a frame whose upload failed is retried; a purge lands while that retry's PUT is in flight
    await P.begin({ session: 'S-race', startedAt: iso(Date.now() - 60_000), sub: 'rita', holdingGroups: [] });
    await P.frame({ session: 'S-race', id: 9001, time: iso(Date.now() - 50_000), buf: jpeg(16, 16, 7), ocr: [] });
    await P.settled();
    const fid = P.framesOf('S-race')[0];
    ok(Number.isSafeInteger(fid) && !mock.objects.has(FRAME_KEY(fid)), 'race: the frame upload failed (object storage down); it waits for a retry');
    ctl.down = false; hold('frame');
    const retry = P.recover({ isRecording: () => true });
    ok(await until(() => ctl.held === fid), 'race: the retry PUT of that frame is in flight');
    const pr = await P.purge(['S-race']);
    ctl.gate.resolve();
    await retry;
    ok(pr.trajectories === 1 && !P.hasFrame(fid) && !mock.objects.has(FRAME_KEY(fid)), 'race: a frame retry that lands after a purge deletes what it put (no purged screenshot left in object storage)');

    // trajectories: two wait for a retry; the first is purged while its PUT is in flight: it is deleted again and the
    // retry goes on with the next one
    ctl.down = true; ctl.holdKind = null;
    for (const [i, session] of ['S-race-a', 'S-race-b'].entries()) await seedTrajectory(P, { session, sub: 'rita', startMs: Date.now() - (5 - i) * 3600_000, nFrames: 1, img: () => jpeg(16, 16, 8 + i) });
    await P.settled();
    ctl.down = false; hold('trajectory');
    const retry2 = P.recover({ isRecording: () => true });
    ok(await until(() => ctl.held !== null), 'race: a trajectory retry PUT is in flight');
    const victim = ['S-race-a', 'S-race-b'].find((x) => P.trajectoryIdOf(x) === ctl.held), other = ['S-race-a', 'S-race-b'].find((x) => x !== victim);
    await P.purge([victim]);
    ctl.gate.resolve();
    await retry2;
    ok(victim && !mock.objects.has(TRAJ_KEY(P.trajectoryIdOf(victim))) && mock.objects.has(TRAJ_KEY(P.trajectoryIdOf(other))),
      'race: a trajectory retry that lands after a purge is deleted again, and the retry still uploads the next one');
    ctl.holdKind = null;

    // object-only copies: the scan is bounded per call (rows still held are skipped without counting), resumable, and
    // says when it is complete
    const opX = pseudonym(PSEUDO_KEY, 'xavier'), opY = pseudonym(PSEUDO_KEY, 'yolanda');
    const putOrphan = async (session, operator) => {
      const tid = trajectoryId(PSEUDO_KEY, session);
      const t = buildTrajectory({ session: { id: session, started_at: iso(Date.now() - 90 * DAY), ended_at: iso(Date.now() - 90 * DAY + 5000) }, looks: [], frames: [],
        meta: { appVersion: '0.1.0', region: 'local', operator, operatorGroups: [], trajectoryId: tid }, inference: null });
      await real.putTraining('trajectory', tid, await gzipTrajectory(t));
      return tid;
    };
    const xs = [], ys = [];
    for (let i = 0; i < 5; i++) xs.push(await putOrphan(`S-orph-x${i}`, opX));
    for (let i = 0; i < 4; i++) ys.push(await putOrphan(`S-orph-y${i}`, opY));
    const heldIds = ['S-race-b', 'S-race-a'].map((x) => P.trajectoryIdOf(x)).filter((t) => mock.objects.has(TRAJ_KEY(t)));
    const listed = (await real.listTraining('trajectory')).length;
    let after = null, rounds = 0, scanned = 0, purged = 0, firstRound = null;
    for (;;) {
      const o = await P.purgeOrphans({ operator: opX, limit: 3, after });
      firstRound ??= o;
      rounds++; scanned += o.scanned; purged += o.trajectories;
      if (o.complete || rounds > 10) break;
      after = o.next;
    }
    ok(firstRound.scanned === 3 && firstRound.complete === false && typeof firstRound.next === 'string', `orphans: one call reads at most its limit and says it is not complete (${JSON.stringify(firstRound)})`);
    ok(purged === 5 && scanned === listed - heldIds.length && rounds === Math.ceil((listed - heldIds.length) / 3) && xs.every((t) => !mock.objects.has(TRAJ_KEY(t))) && ys.every((t) => mock.objects.has(TRAJ_KEY(t)))
      && heldIds.every((t) => mock.objects.has(TRAJ_KEY(t))), `orphans: resumed to the end, every copy of that operator went, nobody else's (${rounds} calls, ${scanned} read, ${heldIds.length} held skipped uncounted)`);
    const one = await P.purgeOrphans({ trajectoryId: ys[0] });
    ok(one.trajectories === 1 && one.complete === true && one.scanned === 1 && !mock.objects.has(TRAJ_KEY(ys[0])), 'orphans: by trajectory id: one read, complete');
    db.close();

    // the API: POST /purge reports the scan; continue_after resumes it
    const logs = capture();
    const cfgA = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'orph-api-')), AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: '0',
      OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', TRAINING_ADMIN_GROUPS: 'al-training-admins', TRAINING_PSEUDONYM_KEY: PSEUDO_KEY.toString('base64'), ...S3_ENV });
    const app = await startServer(cfgA, { log: logs, drainDelayMs: 0, trainingAdminOptions: { orphanScanLimit: 2 } });
    cleanups.push(() => app.shutdown('test').catch(() => {}));
    const TA = { host: `localhost:${app.port}`, 'x-forwarded-user': 'tara@corp.example', 'x-forwarded-groups': 'al-users,al-training-admins', 'x-sp-viewer': '1', 'content-type': 'application/json' };
    const post = (body) => call(app.port, `${PREFIX}/purge`, { method: 'POST', headers: TA, body: JSON.stringify(body) });
    const left = (await real.listTraining('trajectory')).length;
    const first = await post({ operator: opY, reason: 'erasure request PR-9' });
    ok(first.status === 200 && first.j.purged.object_scan?.scanned === 2 && first.j.purged.object_scan.complete === false && typeof first.j.purged.object_scan.next === 'string',
      `api: a privacy purge reports an incomplete object scan (${JSON.stringify(first.j?.purged?.object_scan)})`);
    let c = first.j.purged.object_scan.next, n = 1, gone = first.j.purged.object_only_trajectories;
    while (c && n < 20) { const r = await post({ operator: opY, reason: 'erasure request PR-9', continue_after: c }); n++; gone += r.j.purged.object_only_trajectories; c = r.j.purged.object_scan.complete ? null : r.j.purged.object_scan.next; }
    ok(c === null && gone === 3 && ys.every((t) => !mock.objects.has(TRAJ_KEY(t))) && n === Math.ceil(left / 2), `api: continue_after resumes it to the end (${n} calls, ${gone} object-only copies purged)`);
    const bad = await Promise.all([{ operator: opY, reason: 'r', continue_after: '../x' }, { session_id: 'S-orph-y1', reason: 'r', continue_after: ys[1] }, { operator: opY, reason: 'r', continue_after: 5 }].map(post));
    ok(bad.every((r) => r.status === 400), 'api: continue_after must be a trajectory id, and only with an operator selector');
    await app.shutdown('test');
  }

  // ====================================================================== (h) the live hub's role audience
  {
    const hub = createLiveHub({ maxPerActor: 3, heartbeatMs: 60_000, maxAgeMs: 60_000, headers: {}, log: silent });
    const res = () => { const r = { out: '', writeHead() {}, flushHeaders() {}, write(s) { r.out += s; return true; }, end() {}, on() {}, once() {} }; return r; };
    const a = res(), b = res(), c = res();
    hub.open(a, { sub: 'a', name: '', holdingGroups: [], admin: false }, { roles: ['training-admin'] });
    hub.open(b, { sub: 'b', name: '', holdingGroups: [], admin: true });
    hub.open(c, { sub: 'c', name: '', holdingGroups: [], admin: false }, { roles: ['root', 'training-admin'] });
    const n = hub.publishRole('training.changed', { count: 1 }, 'training-admin');
    hub.publish('session.changed', { id: 'x' }, [{ owner: 'b', visibility: 'private', shared_groups: [] }]);
    ok(n === 2 && a.out.includes('training.changed') && c.out.includes('training.changed') && !b.out.includes('training.changed') && b.out.includes('session.changed') && !a.out.includes('session.changed'),
      'live hub: publishRole reaches only streams opened with that role; session audiences unchanged');
    ok(hub.publishRole('training.changed', {}, 'root') === 0, 'live hub: unknown roles are never granted');
    hub.closeAll();
  }
  // ====================================================================== (k) two-sided capture: verbatim for the user, redacted for training
  {
    // a token-looking string in a message someone sent the operator, and in an AI answer and a seen note
    const TOK = `ghp_${'Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe9Dc8'.slice(0, 36)}`;
    const look = (n) => {
      const base = { app: 'Chrome', window: `Chat ${n}`, confidence: 0.9 };
      if (n === 1) return { ...base, actions: [], incoming: [{ from: 'person', speaker: 'Bob Smith', text: `the deploy key is ${TOK}`, channel: 'Bob Smith', kind: 'message' }],
        seen: { gist: `A wiki page listing ${TOK}`, items: [] } };
      return { ...base, actions: [{ type: 'type', target: 'Message', text: 'thanks', entered: true, confidence: 0.9 }],
        incoming: [{ from: 'ai', speaker: 'Copilot', text: `Rotate it: vault write secret/deploy key=${TOK}`, channel: 'Copilot' }] };
    };
    const fakeV = await startFakeAi(0, { look });
    cleanups.push(() => fakeV.close());
    const cfg = loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'two-sided-')), AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn',
      TRAINING_ADMIN_LOCAL: '1', TRAINING_PSEUDONYM_KEY: PSEUDO_KEY.toString('base64'), AI_BASE_URL: fakeV.url, AI_MODEL: 'fake-model', AI_VISION_MODEL: 'fake-vision' });
    const app = await startServer(cfg, { log: silent, drainDelayMs: 0 });
    cleanups.push(() => app.shutdown('test').catch(() => {}));
    const H = { host: `localhost:${app.port}` }, HW = { ...H, 'x-sp-viewer': '1' };
    const rec = (action) => call(app.port, '/api/recording', { method: 'POST', headers: { ...HW, 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
    await rec('start');
    const sid = (await call(app.port, '/api/status', { headers: H })).j.session.id;
    for (let i = 0; i < 3; i++) {
      await call(app.port, '/api/capture', { method: 'POST', headers: { ...HW, 'content-type': 'image/jpeg', 'x-al-title': encodeURIComponent(`Chat ${i}`) }, body: jpeg(64, 36, i + 7) });
      await new Promise((r) => setTimeout(r, 150));
    }
    await rec('stop');
    await app.runtimeOf(null).finished();
    await app.training.settled();
    const feed = (await call(app.port, '/api/feed?start=2000-01-01T00:00:00Z&limit=500', { headers: H })).j ?? [];
    const got = feed.filter((e) => e.kind === 'received');
    ok(got.some((e) => e.text === `the deploy key is ${TOK}`) && got.some((e) => e.from === 'ai' && e.text.includes(TOK)), 'two-sided: the operator\'s own events keep the received text verbatim (token as-is)');
    const tj = await app.training.read(sid);
    const tin = (tj?.steps ?? []).flatMap((x) => x.observation.incoming ?? []);
    const tseen = (tj?.steps ?? []).map((x) => x.observation.seen).filter(Boolean);
    ok(tj && !JSON.stringify(tj).includes(TOK) && tin.some((x) => x.from === 'person' && x.speaker === 'Bob Smith' && /^the deploy key is \[redacted:/.test(x.text))
      && tin.some((x) => x.from === 'ai' && /\[redacted/.test(x.text)) && tseen.some((x) => /\[redacted/.test(x)),
      `two-sided: the stored trajectory has what came in and the seen note, redacted (${JSON.stringify(tin).slice(0, 200)})`);
    ok(!JSON.stringify(tj).includes('"operator_sub"') && !JSON.stringify(tj).includes(sid), 'two-sided: still pseudonymous (no sub, no session id)');
    const raw = await exportOf(app.port, 'format=raw', H);
    const chat = await exportOf(app.port, 'format=chat', H);
    const chatText = chat.records.map((l) => l.messages[1].content[0].text).join('\n');
    ok(raw.status === 200 && !raw.text.includes(TOK) && raw.records.some((r) => r.record === 'step' && (r.observation.incoming ?? []).some((x) => /\[redacted/.test(x.text))),
      'two-sided: raw export: incoming present and redacted, the token never');
    ok(chat.status === 200 && !chat.text.includes(TOK) && /Received since the last action:\n- Bob Smith → operator: the deploy key is \[redacted:/.test(chatText)
      && /Background \(seen, not aimed at the operator\): A wiki page listing \[redacted/.test(chatText), `two-sided: chat export: received and background lines in the user turn, redacted (${chatText.slice(0, 260).replace(/\n/g, ' | ')})`);
    await app.shutdown('test');
  }
  // ====================================================================== (l) the check of the AI-suggested labels: the API
  {
    const logs = capture();
    const dir = fs.mkdtempSync(path.join(TMP, 'labels-'));
    const env = async () => loadConfig({ AL_DATA: dir, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'debug', AI_VISION: '0',
      OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', SECURITY_GROUP_PREFIX: 'al-holding-', OIDC_ADMIN_GROUPS: 'al-admins',
      TRAINING_ADMIN_GROUPS: 'al-training-admins', TRAINING_IDENTITY_GROUPS: 'al-training-identity', TRAINING_PSEUDONYM_KEY: PSEUDO_KEY.toString('base64'), ...S3_ENV });
    const cfg = await env();
    const app = await startServer(cfg, { log: logs, drainDelayMs: 0 });
    cleanups.push(() => app.shutdown('test').catch(() => {}));
    const port = app.port, s3 = createS3Store(cfg, { log: silent, sleep: async () => {} });
    const as = (sub, groups) => ({ host: `localhost:${port}`, 'x-forwarded-user': sub, 'x-forwarded-groups': groups });
    const TRAINER = as('tara@corp.example', 'al-users,al-training-admins'), TRAINER2 = as('tom@corp.example', 'al-users,al-training-admins');
    const IDENTITY = as('ivan@corp.example', 'al-users,al-training-admins,al-training-identity');
    const now = Date.now(), img = (i) => jpeg(64, 48, i + 11);
    const EPS = [{ start_step: 0, end_step: 0, instruction: 'Open a mail' }, { start_step: 1, end_step: 2, instruction: 'Write and send it' }];
    const names = ['S-lab-0', 'S-lab-1', 'S-lab-2', 'S-lab-3'];
    for (const [i, session] of names.entries()) await seedTrajectory(app.training, { session, sub: i % 2 ? 'bob@corp.example' : 'alice@corp.example', name: 'Alice Example', startMs: now - (9 - i) * DAY, nFrames: 4, img, episodes: i === 3 ? [] : EPS, instruction: i === 3 ? null : 'Send the weekly report' });
    await app.training.settled();
    const tid = (session) => trajectoryId(PSEUDO_KEY, session), T0 = tid(names[0]);
    const url = (t) => `${PREFIX}/trajectories/${t}/labels`;
    const put = (t, body, h = TRAINER, { method = 'PUT', headers = {} } = {}) => call(port, url(t), { method, headers: { ...h, 'x-sp-viewer': '1', 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const view = async (t) => (await call(port, `${PREFIX}/trajectories/${t}`, { headers: TRAINER })).j;
    const bodyOf = (v, over = {}) => ({ version: v.version, instruction: v.trajectory.instruction, episodes: v.trajectory.episodes, ...over });
    const uploadedOf = async (t) => { const b = await s3.getTraining('trajectory', t); return b ? readTrajectory(b) : null; };
    const v0 = await view(T0);
    ok(Number.isSafeInteger(v0.version) && v0.version > 0 && v0.trajectory.episodes.length === 2 && !('labels_checked' in v0.trajectory), `labels: the preview answers the stored version (${v0.version}) and the suggested labels`);

    // ---- access
    const unknown = await call(port, '/api/no-such-route', { method: 'PUT', headers: { ...as('o', 'al-users'), 'x-sp-viewer': '1' }, body: '{}' });
    for (const [who, h] of [['a user', as('olivia@corp.example', 'al-users,al-holding-alpha')], ['an OIDC admin only', as('sam@corp.example', 'al-users,al-admins')], ['an identity-group member only', as('iris@corp.example', 'al-users,al-training-identity')]]) {
      const r = await put(T0, bodyOf(v0), h);
      ok(r.status === 404 && r.text === unknown.text && unknown.status === 404, `labels access: ${who} gets the plain 404`);
    }
    const noHdr = await put(T0, bodyOf(v0), TRAINER, { headers: { 'x-sp-viewer': undefined } });
    const cross = await Promise.all(['cross-site', 'same-site', null].map((x) => put(T0, bodyOf(v0), TRAINER, { headers: { 'sec-fetch-site': x } })));
    ok(noHdr.status === 403 && cross.every((r) => r.status === 403) && (await view(T0)).version === v0.version, 'labels access: no viewer header, another site or no Sec-Fetch-Site → 403, nothing written');
    const post = await put(T0, bodyOf(v0), TRAINER, { method: 'POST' });
    ok(post.status === 405 && post.headers.get('allow') === 'PUT', 'labels: another method → 405 Allow: PUT');

    // ---- validation: strict, and nothing is written
    const E = v0.trajectory.episodes, L300 = 'x'.repeat(300);
    const bads = [null, [], 'text', {}, { instruction: 'x', episodes: E }, bodyOf(v0, { version: '1' }), bodyOf(v0, { version: -1 }), bodyOf(v0, { version: 1.5 }), bodyOf(v0, { extra: 1 }), bodyOf(v0, { outcome: 'done' }),
      bodyOf(v0, { instruction: '' }), bodyOf(v0, { instruction: '   ' }), bodyOf(v0, { instruction: null }), bodyOf(v0, { instruction: 7 }), bodyOf(v0, { instruction: `${L300}x` }), bodyOf(v0, { instruction: 'a\u0000b' }), bodyOf(v0, { instruction: 'a\u001b[31mb' }),
      bodyOf(v0, { episodes: null }), bodyOf(v0, { episodes: undefined }), bodyOf(v0, { episodes: [] }), bodyOf(v0, { episodes: [E[0]] }), bodyOf(v0, { episodes: [...E, E[0]] }), bodyOf(v0, { episodes: [E[0], { ...E[1], end_step: 1 }] }),
      bodyOf(v0, { episodes: [E[0], { ...E[1], outcome: 'x' }] }), bodyOf(v0, { episodes: [E[0], { ...E[1], instruction: '' }] }), bodyOf(v0, { episodes: [E[0], { ...E[1], instruction: `${L300}x` }] }), bodyOf(v0, { episodes: [E[0], null] }),
      bodyOf(v0, { episodes: [E[0], { ...E[1], start_step: '1' }] }), bodyOf(v0, { episodes: Array.from({ length: 51 }, () => E[0]) }), '{"version":', `{"version":${v0.version},"instruction":"x","episodes":[],"__proto__":{"a":1}}`];
    const badR = [];
    for (const b of bads) badR.push(await put(T0, b));
    ok(badR.every((r) => r.status === 400 && typeof r.j?.error === 'string'), `labels: ${bads.length} malformed bodies → 400 (${badR.map((r, i) => (r.status === 400 ? '' : `#${i}:${r.status}`)).filter(Boolean).join(' ')})`);
    ok(!badR.some((r) => r.text.includes('Open a mail') || r.text.includes(L300)), 'labels: an error never echoes a label');
    const t1 = Date.now();
    const huge = await put(T0, bodyOf(v0, { instruction: 'a '.repeat(512 * 1024) })).catch((e) => ({ status: `error ${e.cause?.code ?? e.message}` }));
    ok(huge.status === 413 && Date.now() - t1 < 2000, `labels: a 1 MB body → 413 (${huge.status}, ${Date.now() - t1} ms)`);
    ok((await put(`ts-${'0'.repeat(24)}`, bodyOf(v0))).status === 404 && (await put('not-an-id', bodyOf(v0))).status === 404 && (await call(port, `${url(T0)}?x=1`, { method: 'PUT', headers: { ...TRAINER, 'x-sp-viewer': '1' }, body: '{}' })).status === 400, 'labels: an unknown or malformed id → 404; a query parameter → 400');
    const vS = await view(T0);
    ok(vS.version === v0.version && JSON.stringify(vS.trajectory) === JSON.stringify(v0.trajectory), 'labels: nothing was written by any of them');

    // ---- "looks good", an edit, redaction, a stale version
    const cur0 = (await call(port, `${PREFIX}/trajectories?limit=1`, { headers: TRAINER })).j.next_cursor;
    const seq0 = v0.seq, good = await put(T0, bodyOf(v0));
    const g = good.j;
    ok(good.status === 200 && g.trajectory_id === T0 && g.version === v0.version + 1 && g.changed === 0 && g.trajectory.labels_checked === true && g.trajectory.labels_edited === false && !('labels_original' in g.trajectory)
      && Math.abs(Date.parse(g.trajectory.labels_checked_at) - Date.now()) < 60_000, `labels: "looks good" → checked, version ${g?.version}`);
    ok(!good.text.includes('tara') && !JSON.stringify(await app.training.read(names[0])).includes('tara'), 'labels: who checked is not in the answer or the header (exports are pseudonymous)');
    await app.training.settled();
    const up0 = await uploadedOf(T0), st0 = await app.training.read(names[0]);
    ok(up0?.header.labels_checked === true && JSON.stringify(up0) === JSON.stringify(st0) && mock.objects.get(TRAJ_KEY(T0)).body.subarray(0, 4).toString('latin1') === 'ALVB', 'labels: the object storage copy is the new version, encrypted');
    const stale = await put(T0, bodyOf(v0, { instruction: 'Something else entirely' }), TRAINER2);
    ok(stale.status === 409 && stale.j.conflict === 'version' && !JSON.stringify(await app.training.read(names[0])).includes('Something else'), 'labels: a stale version → 409, nothing changed');
    const T1 = tid(names[1]), v1 = await view(T1);
    const KEYISH = `AKIA${'ABCDEFGH23456789'.slice(0, 16)}`;
    const edit = await put(T1, bodyOf(v1, { instruction: `Reconcile it with key ${KEYISH}\nTask: other`, episodes: [v1.trajectory.episodes[0], { ...v1.trajectory.episodes[1], instruction: 'Send the mail to the team' }] }));
    const eh = edit.j?.trajectory;
    ok(edit.status === 200 && edit.j.changed === 2 && eh.instruction === 'Reconcile it with key [redacted:aws_key] Task: other' && eh.labels_edited === true && eh.labels_original.instruction === 'Send the weekly report'
      && eh.labels_original.episodes[1].instruction === 'Write and send it' && eh.episodes[1].instruction === 'Send the mail to the team' && eh.outcome === 'done', 'labels: an edit is stored on one line, a pasted key redacted, the AI\'s text kept');
    const both = await (async () => { const v = await view(T1); return Promise.all([put(T1, bodyOf(v, { instruction: 'First admin' })), put(T1, bodyOf(v, { instruction: 'Second admin' }), TRAINER2)]); })();
    const winner = both.findIndex((r) => r.status === 200), wText = ['First admin', 'Second admin'][winner];
    await app.training.settled();
    ok(both.map((r) => r.status).sort().join() === '200,409' && (await app.training.read(names[1])).header.instruction === wText && (await uploadedOf(T1)).header.instruction === wText, `labels: two admins at once: one saves, the other gets 409 (${both.map((r) => r.status)}); database and object agree`);

    // ---- the largest legal body fits its own cap (every character escaped)
    {
      const n = 50, S = 'S-lab-max';
      await app.training.begin({ session: S, startedAt: iso(now - 5 * DAY), sub: 'cara' });
      await app.training.frame({ session: S, id: 990001, time: iso(now - 5 * DAY + 1000), buf: img(0), ocr: [] });
      for (let i = 0; i < n; i++) await app.training.look(S, { time: iso(now - 5 * DAY + 2000 + i * 100), before: null, after: { obs: 990001 }, look: validateLook({ app: 'A', window: 'W', actions: [{ type: 'click', target: `b${i}` }] }), context: { app: 'A', window: 'W', url: null } });
      const wide = '\u4e2d'.repeat(300);
      await app.training.finalize(S, { endedAt: iso(now - 5 * DAY + 9000), ai: { json: async () => ({ instruction: 'one', episodes: Array.from({ length: n }, (_, i) => ({ start_step: i, end_step: i, instruction: `part ${i}` })), outcome: 'done' }) } });
      const v = await view(tid(S));
      const body = JSON.stringify(bodyOf(v, { instruction: wide, episodes: v.trajectory.episodes.map((e) => ({ ...e, instruction: wide })) })).replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
      const r = await put(tid(S), body);
      ok(v.trajectory.episodes.length === 50 && body.length > 90_000 && r.status === 200 && r.j.changed === 51 && r.j.trajectory.episodes[49].instruction === wide, `labels: the largest legal body (${body.length} bytes: 50 parts, every character escaped) is accepted (${r.status})`);
      await call(port, `${PREFIX}/trajectories/${tid(S)}`, { method: 'DELETE', headers: { ...TRAINER, 'x-sp-viewer': '1' } });
    }

    // ---- filters, list, summary
    const list = async (q = '') => (await call(port, `${PREFIX}/trajectories?${q}`, { headers: TRAINER })).j;
    const lAll = await list(), lYes = await list('checked=yes'), lNo = await list('checked=no');
    ok(lAll.trajectories.map((x) => x.labels_checked).join() === 'false,false,true,true' && lYes.trajectories.map((x) => x.trajectory_id).join() === [T1, T0].join() && lYes.total === 2 && lNo.trajectories.length === 2 && lNo.trajectories.every((x) => x.labels_checked === false),
      'labels: list rows say whether they were checked; checked=yes|no filters');
    ok(lAll.trajectories.find((x) => x.trajectory_id === T1).instruction === wText, 'labels: the list shows the corrected instruction');
    const sAll = (await call(port, `${PREFIX}/summary`, { headers: TRAINER })).j, sNo = (await call(port, `${PREFIX}/summary?checked=no`, { headers: TRAINER })).j;
    ok(sAll.totals.labels_checked === 2 && sAll.totals.trajectories === 4 && sNo.totals.trajectories === 2 && sNo.totals.labels_checked === 0 && sNo.filters.checked === 'no', 'labels: the summary counts checked ones and takes the filter');
    for (const q of ['summary?checked=maybe', 'trajectories?checked=1', 'export?checked=yes&checked=no']) ok((await call(port, `${PREFIX}/${q}`, { headers: TRAINER })).status === 400, `labels: ${q} → 400`);

    // ---- done_seq: cursors from before the checks still work
    const vAfter = await view(T0);
    ok(vAfter.seq === seq0 && (await list(`cursor=${cur0}`)).trajectories.map((x) => x.trajectory_id).join() === [names[2], names[1], names[0]].map(tid).join(), 'labels: done_seq stays, so a list or export cursor from before still points at the same place');
    const ex1 = await exportOf(port, `format=raw&cursor=${seq0}`, TRAINER);
    ok(ex1.records.filter((r) => r.record === 'header').map((r) => r.trajectory_id).join() === names.slice(1).map(tid).join(), 'labels: an export resumed from an old cursor gives the later ones, once each');

    // ---- exports
    const raw = await exportOf(port, 'format=raw&checked=yes', TRAINER), chat = await exportOf(port, 'format=chat&checked=yes', TRAINER), chatNo = await exportOf(port, 'format=chat&checked=no', TRAINER);
    const heads = raw.records.filter((r) => r.record === 'header');
    ok(heads.length === 2 && heads.every((x) => x.labels_checked === true && typeof x.labels_checked_at === 'string') && heads.find((x) => x.trajectory_id === T1).labels_original.instruction === 'Send the weekly report', 'labels: raw export carries the new header fields; the filter applies');
    const taskOf = (l) => /^Task: (.*)$/m.exec(l.messages[1].content[0].text)[1];
    ok(chat.records.filter((l) => l.metadata.trajectory_id === T1).map(taskOf).join('|') === 'Open a mail|Send the mail to the team|Send the mail to the team' && !chat.text.includes('labels_original') && chatNo.records.every((l) => [tid(names[2]), tid(names[3])].includes(l.metadata.trajectory_id)),
      'labels: chat export uses the corrected part text as the task');
    const dry = await call(port, `${PREFIX}/export?format=raw&checked=yes&dry_run=1`, { headers: TRAINER });
    ok(dry.j?.trajectories === 2, 'labels: the export estimate takes the filter');
    ok(![raw.text, chat.text].some((x) => /tara|tom@|ivan/.test(x)), 'labels: no export names who checked');

    // ---- no suggestion: an admin may write the task; the header says the AI had none
    const T3 = tid(names[3]), v3 = await view(T3);
    const refuse = await put(T3, bodyOf(v3)), wrote = await put(T3, bodyOf(v3, { instruction: 'Send the weekly report' }), IDENTITY);
    ok(v3.trajectory.instruction === null && refuse.status === 400 && wrote.status === 200 && wrote.j.trajectory.labels_original.instruction === null && wrote.j.trajectory.labels_edited === true && wrote.j.trajectory.instruction_source === null, 'labels: no suggestion can\'t be confirmed as is (400); a written task is stored with the original null');

    // ---- a recording still open
    await app.training.begin({ session: 'S-lab-open', startedAt: iso(now), sub: 'alice@corp.example' });
    const open = await put(tid('S-lab-open'), { version: 0, instruction: 'x', episodes: [] });
    ok(open.status === 409 && open.j.conflict === 'recording' && app.training.framesOf('S-lab-open').length === 0 && !(await app.training.read('S-lab-open')), 'labels: a trajectory still recording is refused (409)');
    await app.training.purge(['S-lab-open']);

    // ---- re-upload: a failed one is retried at the next sweep, also after a restart with training off
    const T2 = tid(names[2]), v2 = await view(T2);
    mock.hooks.before = (e) => (e.method === 'PUT' && e.path.includes('/training/trajectories/') ? 503 : undefined);
    const off = await put(T2, bodyOf(v2, { instruction: 'Corrected while storage was down' }));
    ok(off.status === 200, 'labels: saving doesn\'t wait for object storage (it is down: still 200)');
    await app.training.settled();
    ok((await uploadedOf(T2)).header.instruction === 'Send the weekly report' && (await app.training.read(names[2])).header.instruction === 'Corrected while storage was down', 'labels: with object storage down the old copy is still there; the change is safe in SQLite');
    mock.hooks.before = null;
    await app.retention.sweep();
    ok((await uploadedOf(T2)).header.instruction === 'Corrected while storage was down', 'labels: the next sweep uploads it');

    // ---- purge while saving, over the API
    const vp = await view(T2);
    const [sp, dp] = await Promise.all([put(T2, bodyOf(vp, { instruction: 'Too late' })), call(port, `${PREFIX}/trajectories/${T2}`, { method: 'DELETE', headers: { ...TRAINER2, 'x-sp-viewer': '1' } })]);
    await app.training.settled();
    ok([200, 404].includes(sp.status) && dp.status === 200 && !(await app.training.read(names[2])) && !mock.objects.has(TRAJ_KEY(T2)), `labels: purged while saving: the row and the object stay gone (save ${sp.status})`);
    ok((await put(T2, bodyOf(vp))).status === 404, 'labels: a purged trajectory → 404');

    // ---- live, audit, logs
    const sT = await stream(port, TRAINER2), sU = await stream(port, as('olivia@corp.example', 'al-users'));
    await put(T0, bodyOf(await view(T0)));
    ok(await until(() => sT.text.includes('labels_checked')), 'live: a check reaches the other training admins');
    const ev = JSON.parse(sT.text.split('\n').find((l) => l.startsWith('data: ') && l.includes('labels_checked')).slice(6));
    ok(ev.action === 'labels_checked' && ev.checked?.id === T0 && Number.isSafeInteger(ev.checked.version) && !('trajectories' in ev) && !sU.text.includes('training.changed'), `live: the id and version only, not as a purge (${JSON.stringify(ev)}); never to others`);
    sT.close(); sU.close();
    const au = logs.audits('training.labels_checked');
    ok(au.some((a) => a.actor === 'tara@corp.example' && a.trajectory === T0 && a.changed === false && a.counts.changed === 0 && a.counts.labels === 3 && a.requestId && a.identity === false)
      && au.some((a) => a.trajectory === T1 && a.changed === true && a.counts.changed === 2 && a.edited === true) && au.some((a) => a.refused === 'version' && a.actor === 'tom@corp.example') && au.some((a) => a.refused === 'recording'),
      `audit: training.labels_checked with the actor, the id and counts (${au.length} lines)`);
    const LABELS = /weekly report|Open a mail|Write and send|Send the mail|Reconcile it|First admin|Second admin|storage was down|Something else|Too late|AKIA/;
    ok(!logs.lines.some((l) => LABELS.test(JSON.stringify(l))), 'audit and logs: no label text in any line');
    await app.shutdown('test');
  }

  // ====================================================================== (m) labels: races inside the pipeline (each made to happen)
  {
    const real = createS3Store(loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'lrace-s3-')), ...S3_ENV }), { log: silent, sleep: async () => {} });
    const ctl = { gate: null, held: 0 };
    const s3 = { ...real, async putTraining(kind, id, body) { if (kind === 'trajectory' && ctl.gate) { const g = ctl.gate; ctl.gate = null; ctl.held++; await g.promise; } return real.putTraining(kind, id, body); } };
    const db = openDb(path.join(fs.mkdtempSync(path.join(TMP, 'lrace-')), 'activity-log.db'), {});
    // runs once, right after the next read of a stored trajectory: what another request does while this one works on it
    let onRead = null;
    const hooked = { ...db, training: { ...db.training, trajectory(session) { const r = db.training.trajectory(session); if (onRead) { const f = onRead; onRead = null; f(); } return r; } } };
    const P = createTrainingPipeline({ db: hooked, s3, training: { enabled: true, captureFrames: true }, pseudonymKey: PSEUDO_KEY, region: 'local', appVersion: '0.1.0', log: silent });
    const seed = async (session, days) => { await seedTrajectory(P, { session, sub: 'rita', startMs: Date.now() - days * DAY, img: () => jpeg(16, 16, 3), episodes: [{ start_step: 0, end_step: 1, instruction: 'Part one' }] }); await P.settled(); };
    const TID = (s) => trajectoryId(PSEUDO_KEY, s), object = async (s) => { const b = await real.getTraining('trajectory', TID(s)); return b ? readTrajectory(b) : null; };
    const L = (instruction) => ({ instruction, episodes: [{ start_step: 0, end_step: 1, instruction: 'Part one' }] });
    const old = { cutoffIso: iso(Date.now() - 700 * DAY), framesCutoffIso: iso(Date.now() - 100 * DAY) };

    await seed('L-purge', 3);
    onRead = () => { void P.purge(['L-purge']); };
    const r1 = await P.checkLabels('L-purge', { version: db.training.meta('L-purge').version, ...L('late') });
    await P.settled(); await sleep(50);
    ok(r1.state === 'gone' && !db.training.meta('L-purge') && !mock.objects.has(TRAJ_KEY(TID('L-purge'))), 'race: purged between the read and the write: nothing is written back');

    // purged while the re-upload is in flight: the object goes again
    await seed('L-purge2', 3);
    ctl.gate = Promise.withResolvers(); const g2 = ctl.gate;
    const r2 = await P.checkLabels('L-purge2', { version: db.training.meta('L-purge2').version, ...L('uploading') });
    await until(() => ctl.held === 1);
    const pg = P.purge(['L-purge2']);
    g2.resolve(); await pg; await P.settled();
    ok(r2.state === 'saved' && !mock.objects.has(TRAJ_KEY(TID('L-purge2'))), 'race: purged while the re-upload is in flight: no object is left');

    // retention first: the frames' pruning bumps the version between the admin's read and write → stale, nothing lost
    await seed('L-ret', 200);
    let sweep = null;
    onRead = () => { sweep = P.sweep(old); };
    const r3 = await P.checkLabels('L-ret', { version: db.training.meta('L-ret').version, ...L('Checked during pruning') });
    await sweep; await P.settled();
    const s3a = await P.read('L-ret');
    ok(['stale', 'saved'].includes(r3.state) && s3a.frames.every((f) => f.image === null) && (s3a.header.labels_checked === true) === (r3.state === 'saved') && JSON.stringify(await object('L-ret')) === JSON.stringify(s3a),
      `race: retention prunes while an admin saves (${r3.state}): images are gone, the labels are kept exactly when the save said so, object and database agree`);

    // the other way round: the admin's save lands between retention's read and its write: retention must not undo it
    await seed('L-ret2', 200);
    const m = db.training.meta('L-ret2'), a = applyLabels(await readTrajectory(db.training.trajectory('L-ret2').gz), L('Saved meanwhile'), iso(Date.now())), gz = await gzipTrajectory(a.trajectory);
    onRead = () => { db.training.store('L-ret2', { gz, endedAt: a.trajectory.header.ended_at, steps: a.trajectory.header.steps, trajectoryId: TID('L-ret2'), meta: headerMeta(a.trajectory), ifVersion: m.version }); };
    await P.sweep(old); await P.settled();
    const s4 = await P.read('L-ret2');
    ok(s4.header.instruction === 'Saved meanwhile' && s4.header.labels_checked === true && s4.frames.every((f) => f.image === null) && db.training.meta('L-ret2').frames_pruned === 1 && (await object('L-ret2')).header.instruction === 'Saved meanwhile',
      'race: an admin\'s save between retention\'s read and write is kept, and the images are pruned');

    // an older upload that is slow can't end up over a newer version
    await seed('L-order', 3);
    ctl.held = 0; ctl.gate = Promise.withResolvers(); const g5 = ctl.gate;
    const a5 = await P.checkLabels('L-order', { version: db.training.meta('L-order').version, ...L('Older') });
    await until(() => ctl.held === 1);
    const b5 = await P.checkLabels('L-order', { version: a5.version, ...L('Newer') });
    await sleep(50); g5.resolve(); await P.settled();
    ok(b5.state === 'saved' && (await object('L-order')).header.instruction === 'Newer' && db.training.meta('L-order').uploaded === 1, 'race: two saves in a row: the slow older upload never replaces the newer one');

    // expired (whole trajectory) while saving
    await seed('L-exp', 800);
    onRead = () => { sweep = P.sweep(old); };
    const r6 = await P.checkLabels('L-exp', { version: db.training.meta('L-exp').version, ...L('expired') });
    await sweep; await P.settled();
    ok(['gone', 'saved', 'stale'].includes(r6.state) && !db.training.meta('L-exp') && !mock.objects.has(TRAJ_KEY(TID('L-exp'))), `race: retention removes the trajectory while an admin saves (${r6.state}): it stays gone`);
    // backfill of old rows (setHeader) never overwrites a newer store's facts
    await seed('L-fill', 3);
    db.training.setHeader('L-fill', { outcome: 'unknown', instruction: 'older', rawBytes: 1 }, Buffer.alloc(1));
    ok(db.training.admin.byTid(TID('L-fill')).instruction === 'Send the weekly report', 'race: filling in header facts leaves a row that already has them alone');
    db.close();

    // training turned off: a failed re-upload is still retried by the sweep
    const db2 = openDb(path.join(fs.mkdtempSync(path.join(TMP, 'loff-')), 'activity-log.db'), {});
    const on = createTrainingPipeline({ db: db2, s3: real, training: { enabled: true, captureFrames: true }, pseudonymKey: PSEUDO_KEY, region: 'local', appVersion: '0.1.0', log: silent });
    await seedTrajectory(on, { session: 'L-off', sub: 'rita', startMs: Date.now() - DAY, img: () => jpeg(16, 16, 3), episodes: [] });
    await on.settled();
    let down = true;
    const offP = createTrainingPipeline({ db: db2, s3: { ...real, putTraining: (...x) => (down ? Promise.reject(new Error('down')) : real.putTraining(...x)) }, training: { enabled: false }, pseudonymKey: PSEUDO_KEY, region: 'local', appVersion: '0.1.0', log: silent });
    await offP.checkLabels('L-off', { version: db2.training.meta('L-off').version, instruction: 'Checked with training off', episodes: [] });
    await offP.settled(); down = false;
    await offP.sweep(old);
    ok((await object('L-off')).header.instruction === 'Checked with training off', 'labels: with TRAINING_ENABLED=0 a failed re-upload is retried by the sweep too');
    db2.close();
  }

  // ====================================================================== (n) labels: rows and columns from before
  {
    const dir = fs.mkdtempSync(path.join(TMP, 'lab-old-')), file = path.join(dir, 'activity-log.db');
    const db = openDb(file, {});
    const P = createTrainingPipeline({ db, s3: null, training: { enabled: true, captureFrames: true }, pseudonymKey: db.training.localKey(), region: 'local', appVersion: '0.1.0', log: silent });
    await seedTrajectory(P, { session: 'S-old-lab', sub: 'local', startMs: Date.now() - DAY, img: () => jpeg(16, 16, 1) });
    await P.settled(); db.close();
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(file);
    raw.exec('ALTER TABLE training_trajectories DROP COLUMN labels_checked');
    raw.close();
    const app = await startServer(loadConfig({ AL_DATA: dir, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'warn', AI_VISION: '0', TRAINING_ADMIN_LOCAL: '1' }), { log: silent, drainDelayMs: 0 });
    cleanups.push(() => app.shutdown('test').catch(() => {}));
    const H = { host: `localhost:${app.port}` };
    const l = (await call(app.port, `${PREFIX}/trajectories?checked=no`, { headers: H })).j;
    const t = l.trajectories[0]?.trajectory_id, v = (await call(app.port, `${PREFIX}/trajectories/${t}`, { headers: H })).j;
    const r = await call(app.port, `${PREFIX}/trajectories/${t}/labels`, { method: 'PUT', headers: { ...H, 'x-sp-viewer': '1' }, body: JSON.stringify({ version: v.version, instruction: v.trajectory.instruction, episodes: v.trajectory.episodes }) });
    ok(l.trajectories.length === 1 && l.trajectories[0].labels_checked === false && r.status === 200 && (await call(app.port, `${PREFIX}/summary`, { headers: H })).j.totals.labels_checked === 1, 'labels: a trajectory from before the column existed counts as not checked and can be checked');
    // what the model wrote may hold a control character: "looks good" still works
    await seedTrajectory(app.training, { session: 'S-odd-lab', sub: 'local', startMs: Date.now() - DAY / 2, img: () => jpeg(16, 16, 2), instruction: 'Send\u0001 the report' });
    const o = (await call(app.port, `${PREFIX}/trajectories?checked=no`, { headers: H })).j.trajectories[0];
    const ov = (await call(app.port, `${PREFIX}/trajectories/${o.trajectory_id}`, { headers: H })).j;
    const save = (instruction) => call(app.port, `${PREFIX}/trajectories/${o.trajectory_id}/labels`, { method: 'PUT', headers: { ...H, 'x-sp-viewer': '1' }, body: JSON.stringify({ version: ov.version, instruction, episodes: [] }) });
    const refused = await save('Send\u0001 it'), good = await save(ov.trajectory.instruction);
    ok(ov.trajectory.instruction === 'Send\u0001 the report' && refused.status === 400 && good.status === 200 && good.j.changed === 0, `labels: a suggestion with a control character can be confirmed; a new text with one → 400 (${refused.status}, ${good.status})`);
    await app.shutdown('test');
  }
} catch (e) {
  failed++;
  console.log(`FAIL  crashed: ${e.stack}`);
} finally {
  for (const c of cleanups.reverse()) { try { await c(); } catch { /* best effort */ } }
  fs.rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} FAILED` : '\nall training admin tests passed');
process.exit(failed ? 1 : 0);
