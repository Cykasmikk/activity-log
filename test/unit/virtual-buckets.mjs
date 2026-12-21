// Virtual buckets: client-side envelope encryption, per-vb keys and layout, key rotation, provider profiles
// (Ceph RGW / Oracle Object Storage), legacy plaintext migration, retention sweeper and /readyz.
//   node test/unit/virtual-buckets.mjs
// (a) web/vb-crypto.mjs: HKDF-SHA256 data keys (checked against an independent RFC 5869 implementation), the ALVB
//     envelope (AES-256-GCM, random nonce, AAD = header + vb id + object key), tamper/move/unknown-kid failures,
//     rotation, vb selection, no key material anywhere it could leak;
// (b) web/config.mjs: VB_MASTER_KEYS / VB_ACTIVE_KID / VB_GROUP_PRIORITY / S3_PROVIDER / RETENTION_* validation;
// (c) web/s3-store.mjs against test/lib/mock-s3.mjs (independent SigV4 verifier): only ciphertext is uploaded, layout
//     <prefix>/<region>/vb/<vbId>/<owner>/..., signed al-kid/al-vb metadata, copied/tampered/unknown-kid objects
//     skipped with a loud log, rotation, ceph vs oracle profiles, legacy plaintext → encrypted migration (idempotent);
// (d) web/sqlite-db.mjs: vb column (migrated), vb chosen at creation and never moved, sharing across vbs, hydration;
// (e) web/retention.mjs: old sessions hard-deleted through the cascade (notice + audit per vb), young/recording kept,
//     training hook; (f) web/server.mjs end to end: /readyz keys check, startup migration, retention + live push;
// (g) the OCR child process environment; (h) [C1] start-up reads walk the layout one level at a time (never the
//     training vb or a session's frames) after listen, /readyz 503 until hydration is done; [C2] a hard delete whose
//     object storage delete fails is durable (session_deletes): not restored at the next start, retried, then gone.
// Checks tagged [R1]..[R6] are the regression tests of the slice 3 review (REFINE 1): [R1] the legacy migration is
// one-time and never takes access from a legacy object (planted-object attack), [R2] an unreadable encrypted copy is
// never overwritten, [R3] tesseract gets no secrets, [R4] imports expire by imported_at, [R5] Stop vs a retention
// sweep resurrects nothing, [R6] a partial migration's vb is followed.
// Prints PASS/FAIL lines (counted by test/run.mjs); exit code 1 if anything failed.
// Every key and credential here is a throwaway value generated at run time.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import util from 'node:util';
import crypto from 'node:crypto';
import { Writable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { startMockS3 } from '../lib/mock-s3.mjs';
import { loadConfig, safeConfig, ConfigError } from '../../web/config.mjs';
import { createLogger } from '../../web/logger.mjs';
import {
  VB_SALT, VB_MAGIC, VB_VERSION, PERSONAL_VB, TRAINING_VB, VbCryptoError, isVbId, groupVbId, vbForGroups,
  parseMasterKeys, deriveDataKey, envelopeKid, createKeyring,
} from '../../web/vb-crypto.mjs';
import { createS3Store, createS3Client, ownerPrefix, S3_PROVIDERS, LEGACY_ENVELOPE_FORMAT } from '../../web/s3-store.mjs';
import { openDb } from '../../web/sqlite-db.mjs';
import { createRetentionSweeper } from '../../web/retention.mjs';
import { startServer, ocrEnv } from '../../web/server.mjs';
import { STATE_DEFAULTS, createEventApi } from '../../event-api.mjs';
const TEST_TRAINING_KEY = crypto.randomBytes(32).toString('base64');   // production regions need it while training is on; throwaway, made at run time

let failed = 0;
const ok = (c, m) => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'al-vb-'));
const cleanups = [];
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };
const throws = (fn) => { try { fn(); return null; } catch (e) { return e; } };
const configError = (env) => { try { loadConfig(env); return null; } catch (e) { return e instanceof ConfigError ? e : Object.assign(new ConfigError([`not a ConfigError: ${e.message}`]), { wrong: true }); } };
const iso = (ms) => new Date(ms).toISOString();
const DAY = 864e5;

const ACCESS_KEY = `ak-test-${crypto.randomBytes(6).toString('hex')}`;
const SECRET_KEY = crypto.randomBytes(30).toString('base64');
const BUCKET = 'al-vb-bucket';
const K1 = crypto.randomBytes(32), K2 = crypto.randomBytes(32);
const VB_KEYS = `kid-1:${K1.toString('base64')},kid-2:${K2.toString('base64')}`;
const KEY_TEXTS = [K1.toString('base64'), K2.toString('base64'), K1.toString('hex'), K2.toString('hex'), K1.toString('base64url'), K2.toString('base64url')];
const leaks = (text) => KEY_TEXTS.some((s) => String(text).includes(s));
const keyring1 = () => createKeyring(new Map([['kid-1', K1]]), 'kid-1');
const keyring12 = (active = 'kid-2') => createKeyring(new Map([['kid-1', K1], ['kid-2', K2]]), active);
const capture = () => {
  const lines = [];
  const l = Object.fromEntries(['debug', 'info', 'warn', 'error', 'log'].map((k) => [k, (m, f) => lines.push({ level: k, msg: m, f })]));
  l.child = () => l;
  l.lines = lines;
  l.text = () => JSON.stringify(lines, (_k, v) => (v instanceof Error ? { message: v.message } : Buffer.isBuffer(v) ? v.toString('hex') : v));
  return l;
};
// RFC 5869 HKDF-SHA256, written out independently of node:crypto.hkdfSync
const hkdfRef = (ikm, salt, info, len = 32) => {
  const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
  let t = Buffer.alloc(0), out = Buffer.alloc(0);
  for (let i = 1; out.length < len; i++) { t = crypto.createHmac('sha256', prk).update(Buffer.concat([t, Buffer.from(info), Buffer.from([i])])).digest(); out = Buffer.concat([out, t]); }
  return out.subarray(0, len);
};
// The documented ALVB v1 envelope, opened by hand: "ALVB" | version | kid length | kid | 12-byte nonce | ciphertext | 16-byte tag;
// AAD = header | u16be(len vbId) | vbId | u32be(len key) | key.
function openByHand(master, vbId, key, data) {
  const kidLen = data[5], kid = data.subarray(6, 6 + kidLen).toString('ascii');
  const hdrLen = 6 + kidLen + 12, nonce = data.subarray(6 + kidLen, hdrLen);
  const vb = Buffer.from(vbId), k = Buffer.from(key);
  const aad = Buffer.concat([data.subarray(0, hdrLen), Buffer.from([vb.length >> 8, vb.length & 255]), vb, Buffer.alloc(4), k]);
  aad.writeUInt32BE(k.length, hdrLen + 2 + vb.length);
  const d = crypto.createDecipheriv('aes-256-gcm', hkdfRef(master, VB_SALT, `${vbId}|${kid}`), nonce);
  d.setAAD(aad);
  d.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([d.update(data.subarray(hdrLen, data.length - 16)), d.final()]);
}
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const call = async (port, p, opts = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, opts);
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, j, text };
};

try {
  // ====================================================================== (a) web/vb-crypto.mjs
  {
    const dk = deriveDataKey(K1, 'personal', 'kid-1');
    ok(Buffer.isBuffer(dk) && dk.length === 32 && dk.equals(deriveDataKey(K1, 'personal', 'kid-1')), 'HKDF: a data key is 32 bytes and deterministic');
    ok(dk.equals(hkdfRef(K1, 'activity-log/vb/v1', 'personal|kid-1')) && VB_SALT === 'activity-log/vb/v1', 'HKDF: matches an independent RFC 5869 HKDF-SHA256 (salt "activity-log/vb/v1", info "<vbId>|<kid>")');
    const gA = groupVbId('al-holding-alpha'), gB = groupVbId('al-holding-beta');
    const all = [dk, deriveDataKey(K1, 'training', 'kid-1'), deriveDataKey(K1, gA, 'kid-1'), deriveDataKey(K1, gB, 'kid-1'), deriveDataKey(K1, 'personal', 'kid-2'), deriveDataKey(K2, 'personal', 'kid-1')];
    ok(new Set(all.map((b) => b.toString('hex'))).size === all.length, 'HKDF: different vbs, kids or master keys give different data keys');
    ok(throws(() => deriveDataKey(K1, '../x', 'kid-1')) instanceof TypeError && throws(() => deriveDataKey(Buffer.alloc(16), 'personal', 'kid-1')) instanceof TypeError, 'HKDF: refuses a malformed vb id or a master key that is not 32 bytes');

    ok(/^g-[0-9a-f]{16}$/.test(gA) && gA === groupVbId('al-holding-alpha') && gA !== gB && !gA.includes('alpha'), `groupVbId: "g-" + 16 hex, stable, distinct, no group name (${gA})`);
    ok(gA === `g-${crypto.createHash('sha256').update('activity-log/vb/group/v1\0al-holding-alpha').digest('hex').slice(0, 16)}`, 'groupVbId: first 16 hex of SHA-256 over a domain-separated group name');
    ok(['personal', 'training', gA].every(isVbId) && !['../x', 'g-xyz', 'personal/..', 'Personal', '', 'g-0123456789abcdef0', null].some(isVbId) && PERSONAL_VB === 'personal' && TRAINING_VB === 'training', 'isVbId accepts personal, training and g-<16 hex> only');
    ok(vbForGroups([]) === 'personal' && vbForGroups(undefined) === 'personal', 'vb selection: no holding group → personal');
    ok(vbForGroups(['al-holding-alpha']) === gA, 'vb selection: one holding group → its vb');
    ok(vbForGroups(['al-holding-beta', 'al-holding-alpha']) === gA, 'vb selection: several groups → the lexicographically first');
    ok(vbForGroups(['al-holding-beta', 'al-holding-alpha'], ['al-holding-zeta', 'al-holding-beta']) === gB, 'vb selection: VB_GROUP_PRIORITY picks the first listed group the owner holds');
    ok(vbForGroups(['al-holding-alpha'], ['al-holding-beta']) === gA, 'vb selection: a priority group the owner is not in is ignored');

    const kr = keyring1();
    const key = 'activity-log/local/vb/personal/alice-0123/sessions/s1/session.alvb';
    const plain = Buffer.from(JSON.stringify({ secret: 'customer data' }));
    const env = kr.seal({ vbId: 'personal', key, plaintext: plain });
    ok(env.subarray(0, 4).toString('ascii') === 'ALVB' && VB_MAGIC === 'ALVB' && env[4] === VB_VERSION && VB_VERSION === 1 && env[5] === 5 && env.subarray(6, 11).toString('ascii') === 'kid-1'
      && env.length === 6 + 5 + 12 + plain.length + 16, `envelope: "ALVB" | v1 | kid length | kid | 12-byte nonce | ciphertext | tag (${env.length} bytes)`);
    ok(kr.open({ vbId: 'personal', key, data: env }).equals(plain), 'GCM round trip: open(seal(x)) === x');
    ok(openByHand(K1, 'personal', key, env).equals(plain), 'the envelope opens by hand from the documented format (HKDF data key, AAD = header + vb + key)');
    ok(!env.includes(Buffer.from('customer data')) && envelopeKid(env) === 'kid-1' && envelopeKid(Buffer.from('{"a":1}')) === null, 'ciphertext hides the content; envelopeKid() reads the kid from the header only');
    const env2 = kr.seal({ vbId: 'personal', key, plaintext: plain });
    ok(!env2.subarray(11, 23).equals(env.subarray(11, 23)) && !env2.equals(env), 'a fresh random nonce per object: the same plaintext seals differently');
    const code = (fn) => throws(fn)?.code;
    const flip = (b, i) => { const c = Buffer.from(b); c[i] ^= 1; return c; };
    ok(code(() => kr.open({ vbId: 'personal', key, data: flip(env, env.length - 20) })) === 'auth_failed', 'tamper: a flipped ciphertext byte fails authentication');
    ok(code(() => kr.open({ vbId: 'personal', key, data: flip(env, env.length - 1) })) === 'auth_failed', 'tamper: a flipped tag byte fails authentication');
    ok(code(() => kr.open({ vbId: 'personal', key, data: flip(env, 12) })) === 'auth_failed', 'tamper: a flipped nonce byte fails authentication');
    ok(code(() => kr.open({ vbId: 'personal', key, data: flip(env, 4) })) === 'bad_envelope' && code(() => kr.open({ vbId: 'personal', key, data: env.subarray(0, 20) })) === 'bad_envelope'
      && code(() => kr.open({ vbId: 'personal', key, data: Buffer.from('{"plain":"json"}') })) === 'bad_envelope', 'tamper: wrong version, truncation or a plaintext object is a bad envelope');
    ok(code(() => kr.open({ vbId: 'personal', key: key.replace('s1', 's2'), data: env })) === 'auth_failed', 'AAD: ciphertext moved to another object key fails');
    ok(code(() => kr.open({ vbId: gA, key, data: env })) === 'auth_failed', 'AAD: ciphertext moved to another vb fails');
    ok(code(() => createKeyring(new Map([['kid-2', K2]]), 'kid-2').open({ vbId: 'personal', key, data: env })) === 'unknown_kid', 'unknown kid: a keyring without the kid refuses it (unknown_kid)');
    const err = throws(() => kr.open({ vbId: 'personal', key, data: flip(env, env.length - 20) }));
    ok(err instanceof VbCryptoError && !leaks(err.message) && !err.message.includes('customer') && !leaks(err.stack ?? ''), 'decryption errors carry a code only: no key material or content');

    // rotation: written with kid-1; switch the active key to kid-2: both readable, new writes use kid-2
    const kr12 = keyring12('kid-2');
    ok(kr12.open({ vbId: 'personal', key, data: env }).equals(plain), 'rotation: an object written with kid-1 still opens once kid-2 is active');
    const env3 = kr12.seal({ vbId: 'personal', key, plaintext: plain });
    ok(envelopeKid(env3) === 'kid-2' && kr12.activeKid === 'kid-2' && kr12.kids.join() === 'kid-1,kid-2' && kr12.has('kid-1') && !kr12.has('kid-9'), 'rotation: new writes use the active kid (kid-2)');
    ok(code(() => kr.open({ vbId: 'personal', key, data: env3 })) === 'unknown_kid', 'rotation: an old keyring (kid-1 only) cannot read kid-2 objects');

    const notReady = createKeyring(new Map([['kid-2', K2]]), 'kid-1');
    ok(!notReady.ready() && kr.ready() && throws(() => notReady.seal({ vbId: 'personal', key, plaintext: plain })) instanceof VbCryptoError, 'a keyring whose active kid is not loaded is not ready and refuses to seal');
    ok(throws(() => createKeyring(new Map([['kid-1', Buffer.alloc(31, 7)]]), 'kid-1')) instanceof TypeError && throws(() => createKeyring(new Map([['Bad Kid', K1]]), 'Bad Kid')) instanceof TypeError, 'createKeyring refuses a key that is not 32 bytes or a malformed kid');
    const shown = [JSON.stringify(kr12), util.inspect(kr12, { depth: 9, showHidden: true }), String(kr12), JSON.stringify(Object.entries(kr12))].join('\n');
    ok(!leaks(shown) && !shown.includes(deriveDataKey(K1, 'personal', 'kid-1').toString('hex')), 'the keyring never exposes master or data keys (JSON, inspect, String, entries)');
    const parsed = parseMasterKeys(VB_KEYS);
    ok(parsed.problems.length === 0 && [...parsed.keys.keys()].join() === 'kid-1,kid-2' && parsed.keys.get('kid-1').equals(K1), 'parseMasterKeys reads "kid:base64,kid:base64"');
  }

  // ====================================================================== (b) web/config.mjs
  {
    const S3 = { S3_ENDPOINT: 'https://objectstorage.local.corp.internal', S3_BUCKET: BUCKET, S3_ACCESS_KEY_ID: ACCESS_KEY, S3_SECRET_ACCESS_KEY: SECRET_KEY };
    const VB = { VB_MASTER_KEYS: VB_KEYS, VB_ACTIVE_KID: 'kid-1' };
    const PROD = { REGION: 'east', OIDC_MODE: 'proxy', OIDC_ADMIN_GROUPS: 'al-admins', RETENTION_TRAINING_DAYS: '730', TRAINING_PSEUDONYM_KEY: TEST_TRAINING_KEY, TRAINING_ADMIN_GROUPS: 'al-training-admins' };
    const none = loadConfig({});
    ok(none.s3 === null && none.vb.keyring === null && none.vb.activeKid === '' && none.retention.sessionsDays === 0 && none.retention.trainingDays === 730 && none.retention.trainingFramesDays === 180,
      'config: SQLite-only needs no keys; retention defaults 0 / 730 / 180 days');
    const noKeys = configError(S3);
    ok(noKeys && /VB_MASTER_KEYS/.test(noKeys.message) && /VB_ACTIVE_KID/.test(noKeys.message), 'config: S3 without VB_MASTER_KEYS + VB_ACTIVE_KID refuses to start (no plaintext uploads, also locally)');
    ok(/VB_MASTER_KEYS/.test(configError({ ...S3, ...PROD })?.message ?? ''), 'config: a production region with S3 and no keys refuses to start');
    const good = loadConfig({ ...S3, ...VB });
    ok(good.vb.activeKid === 'kid-1' && good.vb.kids.join() === 'kid-1,kid-2' && good.vb.keyring.ready() && good.s3.provider === 'oracle', 'config: VB_MASTER_KEYS + VB_ACTIVE_KID load a ready keyring; S3_PROVIDER defaults to oracle');
    const summary = [JSON.stringify(safeConfig(good)), JSON.stringify(good), util.inspect(good, { depth: 12 })].join('\n');
    ok(!leaks(summary) && /kid-1/.test(JSON.stringify(safeConfig(good).vb)), 'config: the config and its summary show the kids only, never key material');
    let out = '';
    const lg = createLogger({ stream: new Writable({ write(c, _e, cb) { out += c; cb(); } }), level: 'debug' });
    lg.info('config', { cfg: good, vb: good.vb, VB_MASTER_KEYS: VB_KEYS, vb_master_keys: VB_KEYS, masterKeys: VB_KEYS });
    ok(!leaks(out) && out.includes('kid-1'), 'logger: config, VB_MASTER_KEYS and masterKeys fields never print key material');

    const bad = (v, re, what) => { const e = configError({ ...S3, VB_ACTIVE_KID: 'kid-1', VB_MASTER_KEYS: v }); ok(e && !e.wrong && re.test(e.message) && !leaks(e.message) && !e.message.includes(v.split(':')[1] ?? v), `config: VB_MASTER_KEYS ${what} is refused without echoing it`); };
    bad(`kid-1:${K1.toString('base64').slice(0, 20)}!!${K1.toString('base64').slice(22)}`, /base64/, 'with bad base64');
    bad(`kid-1:${crypto.randomBytes(16).toString('base64')}`, /32 bytes/, 'with a 16-byte key');
    bad(`kid-1:${crypto.randomBytes(33).toString('base64')}`, /32 bytes/, 'with a 33-byte key');
    bad(`kid-1:${K1.toString('base64')},kid-1:${K2.toString('base64')}`, /twice/, 'with a duplicate kid');
    bad(`Kid_1:${K1.toString('base64')}`, /kid/, 'with a malformed kid');
    bad(`kid-1${K1.toString('base64')}`, /kid:base64/, 'without "kid:"');
    bad(`kid-1:${Buffer.alloc(32).toString('base64')}`, /random/, 'with an all-zero placeholder key');
    ok(/VB_ACTIVE_KID/.test(configError({ ...S3, VB_MASTER_KEYS: VB_KEYS, VB_ACTIVE_KID: 'kid-9' })?.message ?? '') && /VB_ACTIVE_KID/.test(configError({ ...S3, VB_MASTER_KEYS: VB_KEYS })?.message ?? ''), 'config: VB_ACTIVE_KID must name a listed kid');
    ok(/VB_MASTER_KEYS/.test(configError({ VB_ACTIVE_KID: 'kid-1' })?.message ?? ''), 'config: VB_ACTIVE_KID without VB_MASTER_KEYS is refused');
    ok(loadConfig({ ...S3, ...VB, ...PROD }).vb.keyring.ready(), 'config: a production region with S3 and keys starts');
    ok(loadConfig({ ...S3, ...VB, S3_PROVIDER: 'ceph' }).s3.provider === 'ceph' && loadConfig({ ...S3, ...VB, S3_PROVIDER: 'ceph' }).s3.region === 'default'
      && /S3_PROVIDER/.test(configError({ ...S3, ...VB, S3_PROVIDER: 'aws' })?.message ?? ''), 'config: S3_PROVIDER is ceph or oracle (ceph signs for the "default" zonegroup unless S3_REGION says otherwise)');
    ok(JSON.stringify(loadConfig({ VB_GROUP_PRIORITY: ' al-holding-zeta,al-holding-beta ,al-holding-zeta' }).vb.groupPriority) === '["al-holding-zeta","al-holding-beta"]', 'config: VB_GROUP_PRIORITY is a trimmed, de-duplicated list');

    ok(/RETENTION_TRAINING_DAYS/.test(configError({ REGION: 'east', OIDC_MODE: 'proxy' })?.message ?? ''), 'config: a production region must set RETENTION_TRAINING_DAYS');
    ok(/RETENTION_TRAINING_DAYS/.test(configError({ ...PROD, RETENTION_TRAINING_DAYS: '1826' })?.message ?? '') && loadConfig({ ...PROD, RETENTION_TRAINING_DAYS: '1825' }).retention.trainingDays === 1825, 'config: production RETENTION_TRAINING_DAYS is at most 1825 (5 years)');
    ok(/RETENTION_TRAINING_FRAMES_DAYS/.test(configError({ RETENTION_TRAINING_DAYS: '90', RETENTION_TRAINING_FRAMES_DAYS: '91' })?.message ?? ''), 'config: RETENTION_TRAINING_FRAMES_DAYS may not exceed RETENTION_TRAINING_DAYS');
    ok(loadConfig({ RETENTION_TRAINING_DAYS: '90' }).retention.trainingFramesDays === 90, 'config: the frames default (180) is capped at the training retention');
    for (const [k, v] of [['RETENTION_SESSIONS_DAYS', '-1'], ['RETENTION_SESSIONS_DAYS', '1.5'], ['RETENTION_TRAINING_DAYS', '0'], ['RETENTION_TRAINING_FRAMES_DAYS', 'x']]) ok(new RegExp(k).test(configError({ [k]: v })?.message ?? ''), `config: ${k}=${v} is refused`);
    ok(loadConfig({ RETENTION_SESSIONS_DAYS: '365' }).retention.sessionsDays === 365, 'config: RETENTION_SESSIONS_DAYS is used as given');
    const mig = loadConfig({ ...S3, ...VB, S3_MIGRATE_LEGACY: '1' });
    ok(loadConfig({ ...S3, ...VB }).s3.migrateLegacy === false && mig.s3.migrateLegacy === true && mig.warnings.some((w) => /S3_MIGRATE_LEGACY=1/.test(w)) && loadConfig({ ...S3, ...VB, S3_MIGRATE_LEGACY: '0' }).s3.migrateLegacy === false,
      '[R1] config: S3_MIGRATE_LEGACY defaults to 0; 1 forces the legacy migration and warns that it runs at every start');
    ok(/S3_MIGRATE_LEGACY must be 1 or 0/.test(configError({ ...S3, ...VB, S3_MIGRATE_LEGACY: 'always' })?.message ?? '') && loadConfig({ S3_MIGRATE_LEGACY: '1' }).warnings.some((w) => /S3_MIGRATE_LEGACY is ignored without S3_ENDPOINT/.test(w)),
      '[R1] config: S3_MIGRATE_LEGACY is validated (1 or 0) and ignored, with a warning, without S3');
  }

  // ====================================================================== (c) web/s3-store.mjs
  const mock = await startMockS3({ accessKey: ACCESS_KEY, secretKey: SECRET_KEY, bucket: BUCKET, pageSize: 3 });
  cleanups.push(() => mock.close());
  const S3_ENV = { S3_ENDPOINT: mock.endpoint, S3_BUCKET: BUCKET, S3_ACCESS_KEY_ID: ACCESS_KEY, S3_SECRET_ACCESS_KEY: SECRET_KEY, VB_MASTER_KEYS: VB_KEYS, VB_ACTIVE_KID: 'kid-1' };
  const cfg = loadConfig(S3_ENV);
  const gA = groupVbId('al-holding-alpha');
  const isCipher = (b) => b.subarray(0, 4).toString('ascii') === 'ALVB' && b[0] !== 0x7b && !(b[0] === 0xff && b[1] === 0xd8);
  {
    ok(throws(() => createS3Store(cfg.s3)) instanceof TypeError, 'createS3Store refuses to start without a keyring (no plaintext path)');
    const slog = capture();
    const s3 = createS3Store(cfg, { log: slog, sleep: async () => {}, retryBaseMs: 1 });
    ok(s3.putObject === undefined && s3.getObject === undefined && typeof s3.putSealed === 'function', 'the store has no raw upload/download: only sealed objects');
    const sess = { id: '2026-12-11_09-00-00', name: 'Confidential Alpha deal', started_at: '2026-12-11T09:00:00.000Z', ended_at: '2026-12-11T09:10:00.000Z', captures: [{ frame: 1700000000001 }] };
    const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('secret-screen-pixels')]);
    await s3.saveSession('alice@example.com', sess, new Map([[1700000000001, { blob: JPEG, type: 'image/jpeg' }]]), { vb: gA, ownerName: 'Alice', visibility: 'group', sharedGroups: ['al-holding-alpha'] });
    const dir = `activity-log/local/vb/${gA}/${ownerPrefix('alice@example.com')}/sessions/${sess.id}/`;
    ok(s3.sessionKey(gA, 'alice@example.com', sess.id) === `${dir}session.alvb` && mock.objects.has(`${dir}session.alvb`) && mock.objects.has(`${dir}frames/1700000000001.alvb`),
      `layout: <prefix>/<region>/vb/<vbId>/<owner>/sessions/<id>/session.alvb and frames/<frame>.alvb (${dir})`);
    const bodies = [...mock.objects.values()];
    ok(bodies.length === 2 && bodies.every((o) => isCipher(o.body)), 'uploads are ciphertext: every body starts with ALVB, never JSON "{" or JPEG FF D8');
    ok(bodies.every((o) => !o.body.includes(Buffer.from('Confidential')) && !o.body.includes(Buffer.from('secret-screen-pixels')) && !o.body.includes(Buffer.from('al-holding-alpha'))), 'uploads hide the session name, picture bytes and group names');
    ok(bodies.every((o) => o.contentType === 'application/octet-stream' && o.meta['al-kid'] === 'kid-1' && o.meta['al-vb'] === gA), 'objects: Content-Type application/octet-stream, x-amz-meta-al-kid / al-vb');
    const puts = mock.log.filter((x) => x.method === 'PUT');
    ok(puts.every((x) => x.signed.includes('x-amz-meta-al-kid') && x.signed.includes('x-amz-meta-al-vb') && /^[0-9a-f]{64}$/.test(x.headers['x-amz-content-sha256']) && !('x-amz-tagging' in x.headers)) && mock.log.every((x) => !x.code),
      'every PUT signs al-kid/al-vb, sends the real payload SHA-256 and no tagging; every signature verified');
    const metaText = JSON.stringify(bodies.map((o) => o.meta)) + [...mock.objects.keys()].join();
    ok(!/alice@example\.com|al-holding-alpha|\.\./.test(metaText), 'no raw user id, group name or ".." in any key or metadata');
    const loaded = (await s3.loadAllSessions()).find((x) => x.session.id === sess.id);
    ok(loaded?.vb === gA && loaded.owner === 'alice@example.com' && loaded.session.name === sess.name && loaded.visibility === 'group' && loaded.shared_groups.join() === 'al-holding-alpha', 'loadAllSessions decrypts: vb, owner, sharing and the session');
    const fr = await s3.loadFrame('alice@example.com', sess.id, 1700000000001, { vb: gA });
    ok(fr?.body.equals(JPEG) && fr.contentType === 'image/jpeg', 'loadFrame decrypts the picture with its vb key');

    // moved or copied ciphertext is refused (AAD binds key + vb); the server logs it loudly and carries on
    const otherDir = `activity-log/local/vb/${gA}/${ownerPrefix('alice@example.com')}/sessions/2026-12-11_09-30-00/`;
    mock.objects.set(`${otherDir}session.alvb`, { ...mock.objects.get(`${dir}session.alvb`) });
    const vbMoved = `activity-log/local/vb/personal/${ownerPrefix('alice@example.com')}/sessions/${sess.id}/`;
    mock.objects.set(`${vbMoved}session.alvb`, { ...mock.objects.get(`${dir}session.alvb`) });
    mock.objects.set(`${vbMoved}frames/1700000000001.alvb`, { ...mock.objects.get(`${dir}frames/1700000000001.alvb`) });
    slog.lines.length = 0;
    const after = await s3.loadAllSessions();
    ok(after.length === 1 && after[0].vb === gA, `a session.alvb copied to another key or vb is skipped (${after.length} loaded)`);
    ok(slog.lines.filter((l) => l.level === 'error' && /could not be decrypted/.test(l.msg)).length === 2 && !/Confidential|secret-screen/.test(slog.text()) && !leaks(slog.text()), 'each refused object is an error log line with no content or keys');
    ok(await s3.loadFrame('alice@example.com', sess.id, 1700000000001, { vb: 'personal' }) === null, 'a frame copied into another vb is never served');
    for (const k of [`${otherDir}session.alvb`, `${vbMoved}session.alvb`, `${vbMoved}frames/1700000000001.alvb`]) mock.objects.delete(k);
    // tampered at rest
    const real = mock.objects.get(`${dir}frames/1700000000001.alvb`);
    const tampered = Buffer.from(real.body); tampered[tampered.length - 30] ^= 0x40;
    mock.objects.set(`${dir}frames/1700000000001.alvb`, { ...real, body: tampered });
    slog.lines.length = 0;
    ok(await s3.loadFrame('alice@example.com', sess.id, 1700000000001, { vb: gA }) === null && slog.lines.some((l) => l.level === 'error' && l.f?.reason === 'auth_failed'), 'a tampered object is refused (auth_failed logged), not served');
    mock.objects.set(`${dir}frames/1700000000001.alvb`, real);
    // unknown kid: a server that only has kid-2 skips kid-1 objects without crashing
    const klog = capture();
    const only2 = createS3Store(cfg, { keyring: createKeyring(new Map([['kid-2', K2]]), 'kid-2'), log: klog, sleep: async () => {} });
    ok((await only2.loadAllSessions()).length === 0 && klog.lines.some((l) => l.level === 'error' && l.f?.reason === 'unknown_kid' && l.f?.kid === 'kid-1'), 'unknown kid: the object is skipped with an error log naming the kid (never the key)');
    // rotation through the store
    const rot = createS3Store(cfg, { keyring: keyring12('kid-2'), sleep: async () => {} });
    ok((await rot.loadAllSessions()).length === 1 && (await rot.loadFrame('alice@example.com', sess.id, 1700000000001, { vb: gA }))?.body.equals(JPEG), 'rotation: with kid-2 active, kid-1 objects still read');
    await rot.saveSession('alice@example.com', { ...sess, name: 'rotated' }, new Map(), { vb: gA });
    const rotated = mock.objects.get(`${dir}session.alvb`);
    const only1 = createS3Store(cfg, { keyring: keyring1(), log: capture(), sleep: async () => {} });
    ok(rotated.meta['al-kid'] === 'kid-2' && envelopeKid(rotated.body) === 'kid-2' && (await only1.loadAllSessions()).length === 0 && (await s3.loadAllSessions()).length === 1,
      'rotation: new writes use kid-2 (metadata + envelope); a kid-1-only server can no longer read them, one with both kids can');
    ok(await rejects(s3.saveSession('a', { ...sess, id: 'x' }, new Map(), { vb: '../evil' })) instanceof TypeError && await rejects(s3.saveSession('a', { ...sess, id: 'x' }, new Map(), {})) instanceof TypeError, 'saveSession refuses a missing or malformed vb');
    ok(await rejects(s3.putSealed(gA, `activity-log/local/vb/personal/x/y.alvb`, Buffer.from('x'))) instanceof TypeError, 'putSealed refuses a key outside its own vb');
    await s3.deleteSession('alice@example.com', sess.id, [1700000000001], { vb: gA });
    ok(![...mock.objects.keys()].some((k) => k.startsWith(dir)), 'deleteSession removes the session folder in its vb');
  }

  // ---------------------------------------------------------------- provider profiles: ceph vs oracle
  {
    ok(S3_PROVIDERS.oracle.label === 'Oracle Object Storage' && S3_PROVIDERS.ceph.label === 'Ceph RGW' && S3_PROVIDERS.oracle.pathStyle && S3_PROVIDERS.ceph.pathStyle
      && !S3_PROVIDERS.oracle.tagging && !S3_PROVIDERS.ceph.tagging && Object.isFrozen(S3_PROVIDERS), 'one frozen profile table: oracle and ceph, both path style, no tagging');
    const cmock = await startMockS3({ accessKey: ACCESS_KEY, secretKey: SECRET_KEY, bucket: BUCKET, provider: 'ceph' });
    cleanups.push(() => cmock.close());
    const ccfg = loadConfig({ ...S3_ENV, S3_ENDPOINT: cmock.endpoint, S3_PROVIDER: 'ceph' });
    const ceph = createS3Store(ccfg, { sleep: async () => {} });
    ok(ceph.provider === 'ceph' && await ceph.headBucket(), 'ceph: headBucket through the same SigV4 client');
    await ceph.saveSession('bob', { id: 's-ceph', name: 'n', captures: [] }, new Map(), { vb: 'personal' });
    const put = cmock.log.find((x) => x.method === 'PUT');
    ok(put.region === 'default' && put.path === `/${BUCKET}/activity-log/local/vb/personal/${ownerPrefix('bob')}/sessions/s-ceph/session.alvb`
      && put.signed.includes('x-amz-meta-al-kid') && /^[0-9a-f]{64}$/.test(put.headers['x-amz-content-sha256']) && !('x-amz-tagging' in put.headers), 'ceph: path style, signed for zonegroup "default", signed metadata, real payload hash, no tagging');
    ok((await ceph.loadAllSessions())[0]?.session.id === 's-ceph', 'ceph: reads its x-amz-meta-* answers and decrypts');
    // oracle answers metadata as opc-meta-*: the oracle profile reads them, the ceph profile only trusts x-amz-meta-*
    const oclient = createS3Client(cfg.s3), cclient = createS3Client({ ...cfg.s3, provider: 'ceph' });
    await oclient.putObject('activity-log/probe', 'x', { metadata: { 'al-vb': 'personal' } });
    ok((await oclient.getObject('activity-log/probe')).metadata['al-vb'] === 'personal' && (await cclient.getObject('activity-log/probe')).metadata['al-vb'] === undefined, 'profiles: oracle reads opc-meta-* answers; ceph reads x-amz-meta-* only');
    await oclient.deleteObject('activity-log/probe');
    const preq = mock.log.filter((x) => x.method === 'PUT').at(-1), creq = cmock.log.filter((x) => x.method === 'PUT').at(-1);
    ok(JSON.stringify(preq.signed.filter((h) => !h.startsWith('x-amz-meta-'))) === JSON.stringify(creq.signed.filter((h) => !h.startsWith('x-amz-meta-'))), `profiles: both send the same signed header set (${creq.signed.join(';')})`);
  }

  // ---------------------------------------------------------------- legacy plaintext (v0.1.0 layout) → encrypted vb layout
  {
    const raw = createS3Client(cfg.s3, { sleep: async () => {} });
    const legacy = (owner, sid) => `activity-log/local/users/${ownerPrefix(owner)}/sessions/${sid}/`;
    const putLegacy = async (owner, sid, extra = {}, frames = []) => {
      for (const [fid, bytes] of frames) await raw.putObject(`${legacy(owner, sid)}frames/${fid}.jpg`, bytes, { contentType: 'image/jpeg', metadata: { owner: ownerPrefix(owner) } });
      await raw.putObject(`${legacy(owner, sid)}session.json`, JSON.stringify({ format: LEGACY_ENVELOPE_FORMAT, owner, owner_name: owner, visibility: 'private', shared_groups: [], saved_at: iso(Date.now()), session: { id: sid, name: `legacy ${sid}`, captures: frames.map(([f]) => ({ frame: f })) }, ...extra }), { contentType: 'application/json' });
    };
    const P1 = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from('legacy-pic-1')]), P2 = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from('legacy-pic-2')]);
    await putLegacy('alice@example.com', 'L-1', {}, [[11, P1], [12, P2]]);
    await putLegacy('bob', 'L-2', { visibility: 'group', shared_groups: ['al-holding-alpha'] });
    await raw.putObject(`${legacy('mallory', 'L-3')}session.json`, JSON.stringify({ format: LEGACY_ENVELOPE_FORMAT, owner: 'alice@example.com', visibility: 'private', shared_groups: [], session: { id: 'L-3' } }));
    const mlog = capture();
    const s3 = createS3Store(cfg, { log: mlog, sleep: async () => {} });
    const asked = [];
    // planFor answers from local SQLite only (L-1 is known there); L-2 is unknown and its legacy object claims group sharing
    const r1 = await s3.migrateLegacy({ planFor: (it) => { asked.push(it); return it.sessionId === 'L-1' ? { vb: gA, visibility: 'private', sharedGroups: [] } : null; } });
    ok(r1.sessions === 2 && r1.frames === 2 && r1.skipped === 1 && r1.failed === 0 && r1.reshare === 1, `legacy migration: 2 sessions + 2 frames moved, the forged one skipped (${JSON.stringify(r1)})`);
    ok(mlog.lines.some((l) => l.level === 'info' && /migrated to encrypted virtual buckets/.test(l.msg) && l.f?.sessions === 2 && l.f?.frames === 2) && mlog.lines.some((l) => l.level === 'warn' && /not migrated/.test(l.msg))
      && !/legacy-pic|legacy L-/.test(mlog.text()), 'legacy migration logs its counts and the skipped object, never content');
    ok(asked.some((a) => a.owner === 'alice@example.com' && a.sessionId === 'L-1') && asked.some((a) => a.owner === 'bob' && a.sessionId === 'L-2') && asked.every((a) => !('visibility' in a) && !('sharedGroups' in a)),
      'legacy migration asks the local store about each session (owner + id only: the legacy object\'s sharing is never passed on)');
    ok(![...mock.objects.keys()].some((k) => k.startsWith(legacy('alice@example.com', 'L-1')) || k.startsWith(legacy('bob', 'L-2'))) && mock.objects.has(`${legacy('mallory', 'L-3')}session.json`), 'legacy migration deletes the old plaintext objects (verified first); the forged one stays untouched');
    const nA = `activity-log/local/vb/${gA}/${ownerPrefix('alice@example.com')}/sessions/L-1/`;
    ok(['session.alvb', 'frames/11.alvb', 'frames/12.alvb'].every((f) => mock.objects.has(nA + f) && isCipher(mock.objects.get(nA + f).body)) && mock.objects.has(`activity-log/local/vb/personal/${ownerPrefix('bob')}/sessions/L-2/session.alvb`), 'legacy migration writes encrypted objects into the vb layout');
    const back = await s3.loadAllSessions();
    ok(back.find((x) => x.session.id === 'L-1')?.vb === gA && (await s3.loadFrame('alice@example.com', 'L-1', 12, { vb: gA }))?.body.equals(P2), 'migrated sessions and frames read back intact');
    const l2 = back.find((x) => x.session.id === 'L-2');
    ok(l2?.visibility === 'private' && l2.shared_groups.length === 0, '[R1] access is never taken from a legacy object: L-2 claimed group sharing, is migrated private');
    ok(mlog.lines.some((l) => l.level === 'warn' && /re-share/.test(l.msg) && l.f?.session === 'L-2') && !/legacy L-2|al-holding-alpha/.test(JSON.stringify(mlog.lines.filter((l) => /re-share/.test(l.msg)))),
      '[R1] a warning names the session that must be re-shared (no content, no group names)');
    const n0 = mock.log.filter((x) => x.method === 'PUT').length;
    const r2 = await s3.migrateLegacy({ planFor: () => null });
    ok(r2.sessions === 0 && r2.frames === 0 && mock.log.filter((x) => x.method === 'PUT').length === n0, `legacy migration is idempotent: a second run moves nothing (${JSON.stringify(r2)})`);
    // a crash after the copy but before the delete: the copy that is already in the vb layout wins (never overwritten)
    await s3.saveSession('alice@example.com', { id: 'L-1', name: 'edited after upgrade', captures: [{ frame: 11 }, { frame: 12 }] }, new Map(), { vb: gA });
    await putLegacy('alice@example.com', 'L-1', {}, [[11, P1]]);
    const r3 = await s3.migrateLegacy({ planFor: () => ({ vb: gA, visibility: 'private', sharedGroups: [] }) });
    ok((await s3.loadAllSessions()).find((x) => x.session.id === 'L-1')?.session.name === 'edited after upgrade' && ![...mock.objects.keys()].some((k) => k.startsWith(legacy('alice@example.com', 'L-1'))) && r3.failed === 0,
      'legacy migration after a partial run keeps the newer vb copy and removes the stale plaintext');

    // [R2] an encrypted copy that is there but cannot be read (unknown/retired kid, tampered) is never overwritten
    const K9 = crypto.randomBytes(32), kr9 = createKeyring(new Map([['kid-9', K9]]), 'kid-9');
    const badKey = s3.frameKey('personal', 'carol', 'L-4', 42);
    const badBody = kr9.seal({ vbId: 'personal', key: badKey, plaintext: Buffer.from('a copy only kid-9 can read') });
    await raw.putObject(badKey, badBody, { metadata: { 'al-kid': 'kid-9', 'al-vb': 'personal' } });
    await putLegacy('carol', 'L-4', {}, [[41, P1], [42, P2]]);
    mlog.lines.length = 0;
    const r4 = await s3.migrateLegacy({ planFor: () => null });
    ok(r4.failed === 1 && r4.sessions === 0 && mock.objects.get(badKey).body.equals(badBody), `[R2] a "bad" existing copy is not overwritten: counted as failed (${JSON.stringify(r4)})`);
    ok(mock.objects.has(`${legacy('carol', 'L-4')}frames/42.jpg`) && mock.objects.has(`${legacy('carol', 'L-4')}session.json`) && !mock.objects.has(s3.sessionKey('personal', 'carol', 'L-4')),
      '[R2] the legacy frame and session.json are kept (retried at the next start); no session.alvb is written');
    ok(mlog.lines.some((l) => l.level === 'error' && l.f?.reason === 'unknown_kid' && l.f?.kid === 'kid-9') && !/legacy-pic|kid-9 can read|legacy L-4/.test(mlog.text()), '[R2] it is logged loudly (vb, key, kid, reason), without content');
    for (const k of [...mock.objects.keys()]) if (k.includes('/L-4/')) mock.objects.delete(k);

    // [R6] a partial earlier run left frames in one vb; the local store no longer knows the session (fresh volume):
    //      the vb is taken from the copies already there, so nothing is stranded
    const P3 = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from('legacy-pic-3')]);
    await s3.putSealed(gA, s3.frameKey(gA, 'dave', 'L-6', 61), P1);
    await putLegacy('dave', 'L-6', {}, [[62, P3]]);
    const r6 = await s3.migrateLegacy({ planFor: () => null });
    const six = (await s3.loadAllSessions()).find((x) => x.session.id === 'L-6');
    ok(r6.sessions === 1 && six?.vb === gA && (await s3.loadFrame('dave', 'L-6', 61, { vb: gA }))?.body.equals(P1) && (await s3.loadFrame('dave', 'L-6', 62, { vb: gA }))?.body.equals(P3)
      && ![...mock.objects.keys()].some((k) => k.includes('/vb/personal/') && k.includes('/L-6/')), `[R6] the session joins the vb its earlier frames are in (${six?.vb}); nothing in personal`);

    // [R1a] legacy objects written after the migration started (planted later) are not migrated
    await putLegacy('erin', 'L-7');
    const l7 = `${legacy('erin', 'L-7')}session.json`;
    const cutoff = Date.now();
    mock.objects.get(l7).mtime = cutoff + 60_000;
    const r7 = await s3.migrateLegacy({ planFor: () => null, notAfter: cutoff });
    ok(r7.newer === 1 && r7.sessions === 0 && mock.objects.has(l7) && !mock.objects.has(s3.sessionKey('personal', 'erin', 'L-7')), `[R1a] a legacy object newer than the cutoff is skipped and left alone (${JSON.stringify(r7)})`);
    mock.objects.get(l7).mtime = cutoff - 60_000;
    ok((await s3.migrateLegacy({ planFor: () => null, notAfter: cutoff })).sessions === 1, '[R1a] the same object from before the cutoff is migrated');

    // the one-time marker: sealed in object storage, so a fresh data volume sees it too
    ok(await s3.readMarker('legacy-migration') === null, 'marker: none yet');
    await s3.writeMarker('legacy-migration', { started_at: iso(cutoff), done_at: iso(cutoff + 1) });
    const mk = [...mock.objects.entries()].find(([k]) => k.includes('/_system/'));
    ok(mk && mk[0] === 'activity-log/local/vb/personal/_system/legacy-migration.alvb' && isCipher(mk[1].body) && (await s3.readMarker('legacy-migration'))?.done_at === iso(cutoff + 1)
      && !(await s3.loadAllSessions()).some((x) => x.session.id === 'legacy-migration'), 'marker: a sealed _system object (never read as a session) round-trips');
    for (const k of [...mock.objects.keys()]) mock.objects.delete(k);
  }

  // ====================================================================== (d) web/sqlite-db.mjs
  {
    // a database from before this change (no vb column): existing sessions become "personal"
    const file = path.join(TMP, 'pre-vb.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL, owner TEXT NOT NULL DEFAULT 'local', owner_name TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL DEFAULT 'private', shared_groups TEXT NOT NULL DEFAULT '[]');`);
    old.prepare('INSERT INTO sessions (id, data, owner, visibility, shared_groups) VALUES (?, ?, ?, ?, ?)').run('old-1', JSON.stringify({ id: 'old-1', name: 'Old' }), 'alice', 'group', '["al-holding-alpha"]');
    old.close();
    const mig = openDb(file);
    const ro = new DatabaseSync(file, { readOnly: true });
    ok(ro.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'vb') && mig.vbOf('old-1') === 'personal', 'SQLite migration: sessions get a vb column; existing rows are "personal"');
    ro.close();
    mig.close();

    const slog = capture();
    const s3 = createS3Store(cfg, { log: slog, sleep: async () => {} });
    const db = openDb(path.join(TMP, 'vb.db'), { s3, vbGroupPriority: ['al-holding-zeta'], log: slog });
    const ALICE = { sub: 'alice@example.com', name: 'Alice', holdingGroups: ['al-holding-alpha'] };
    const BOB = { sub: 'bob', name: 'Bob', holdingGroups: ['al-holding-alpha'] };
    const CAROL = { sub: 'carol', name: 'Carol', holdingGroups: ['al-holding-beta', 'al-holding-zeta'] };
    const DAVE = { sub: 'dave', name: 'Dave', holdingGroups: [] };
    const ERIN = { sub: 'erin', name: 'Erin', holdingGroups: ['al-holding-gamma', 'al-holding-beta'] };
    const ADMIN = { sub: 'audit', name: 'Audit', holdingGroups: [], admin: true };
    const A = db.forActor(ALICE);
    const jpeg = (s) => new Blob([Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(s)])], { type: 'image/jpeg' });
    await A.put('frames', { id: 5001, time: '2026-12-11T10:00:01.000Z', blob: jpeg('alice-pic') });
    await A.put('sessions', { id: 'SA', name: 'Alpha case', started_at: '2026-12-11T10:00:00.000Z', ended_at: '2026-12-11T10:30:00.000Z', captures: [{ frame: 5001 }] });
    for (const [who, id] of [[CAROL, 'SC'], [DAVE, 'SD'], [ERIN, 'SE']]) await db.forActor(who).put('sessions', { id, name: id, started_at: '2026-12-11T10:00:00.000Z', ended_at: '2026-12-11T10:01:00.000Z', captures: [] });
    await db.put('sessions', { id: 'SL', name: 'local', ended_at: '2026-12-11T10:01:00.000Z', captures: [] });
    ok(db.vbOf('SA') === gA && db.vbOf('SC') === groupVbId('al-holding-zeta') && db.vbOf('SD') === 'personal' && db.vbOf('SE') === groupVbId('al-holding-beta') && db.vbOf('SL') === 'personal',
      'vb at creation: one group → its vb; several → VB_GROUP_PRIORITY, else the first; none (or single-user) → personal');
    ok(!('vb' in (await A.get('sessions', 'SA'))) && !('vb' in (await A.all('sessions'))[0]), 'the vb stays server-side (never in API answers)');
    await db.flushS3();
    const objs = [...mock.objects.keys()];
    ok(objs.some((k) => k.startsWith(`activity-log/local/vb/${gA}/${ownerPrefix('alice@example.com')}/sessions/SA/`)) && objs.some((k) => k.startsWith('activity-log/local/vb/personal/')) && [...mock.objects.values()].every((o) => isCipher(o.body)),
      'ended sessions sync encrypted into their own vb');
    // Alice moves to another holding group; an admin edits: the session never moves
    await db.forActor({ ...ALICE, holdingGroups: ['al-holding-beta'] }).put('sessions', { ...(await A.get('sessions', 'SA')), name: 'Alpha case (renamed)' });
    await db.forActor(ADMIN).put('sessions', { ...(await A.get('sessions', 'SA')), name: 'Alpha case (audited)' });
    await db.flushS3();
    ok(db.vbOf('SA') === gA && ![...mock.objects.keys()].some((k) => k.includes('/sessions/SA/') && !k.includes(`/vb/${gA}/`)), 'the vb is stable: owner group changes and admin edits never move a session');
    await A.updateSharing('SA', ['al-holding-alpha']);
    await db.flushS3();
    ok(db.vbOf('SA') === gA, 'sharing does not move it either');
    // fresh database restored from object storage: Bob (shared group) reads Alice's vb through the server's keys
    const fresh = openDb(path.join(TMP, 'vb-fresh.db'), { s3, log: slog });
    const h = await fresh.hydrateFromS3();
    ok(h.loaded === 5 && fresh.vbOf('SA') === gA && fresh.vbOf('SC') === groupVbId('al-holding-zeta') && fresh.vbOf('SD') === 'personal', `hydration restores each session's vb from its key (${JSON.stringify(h)})`);
    const FB = fresh.forActor(BOB);
    const bobSees = await FB.get('sessions', 'SA'), bobFrame = await FB.get('frames', 5001);
    ok(bobSees?.name === 'Alpha case (audited)' && bobFrame && Buffer.from(await bobFrame.blob.arrayBuffer()).toString().endsWith('alice-pic'), 'Bob (shared group) opens Alice\'s session and picture from her group vb, decrypted server-side');
    ok(!(await fresh.forActor(DAVE).get('sessions', 'SA')) && !(await fresh.forActor(DAVE).get('frames', 5001)), 'access control is unchanged: Dave still gets nothing');
    fresh.close();
    // legacy S3 objects for a session SQLite already knows go to that row's vb
    const raw = createS3Client(cfg.s3);
    await raw.putObject(`activity-log/local/users/${ownerPrefix('alice@example.com')}/sessions/SA/session.json`, JSON.stringify({ format: LEGACY_ENVELOPE_FORMAT, owner: 'alice@example.com', visibility: 'private', shared_groups: [], session: { id: 'SA', name: 'stale' } }));
    await raw.putObject(`activity-log/local/users/${ownerPrefix('zed')}/sessions/SZ/session.json`, JSON.stringify({ format: LEGACY_ENVELOPE_FORMAT, owner: 'zed', visibility: 'private', shared_groups: [], session: { id: 'SZ', name: 'zed' } }));
    mock.objects.delete(`activity-log/local/vb/${gA}/${ownerPrefix('alice@example.com')}/sessions/SA/session.alvb`);   // so SA is really migrated from its legacy object
    const m = await db.migrateLegacyS3();
    ok(m.ran === true && m.sessions === 2 && !mock.objects.has(`activity-log/local/vb/personal/${ownerPrefix('alice@example.com')}/sessions/SA/session.alvb`) && mock.objects.has(`activity-log/local/vb/personal/${ownerPrefix('zed')}/sessions/SZ/session.alvb`),
      'store legacy migration: a known session keeps its row\'s vb; an unknown one goes to personal');
    const saGroups = (await s3.loadAllSessions()).find((x) => x.session.id === 'SA');
    ok(saGroups?.session.name === 'stale' && saGroups.vb === gA && saGroups.visibility === 'group' && saGroups.shared_groups.join() === 'al-holding-alpha',
      '[R1b] a known session migrated from its legacy object (which says private) takes its vb and sharing from the local row');

    // [R1] the planted-object attack: a bucket writer WITHOUT the keys plants a legacy session "owned" by Alice that
    //      claims to be shared with their group and lists Alice's screenshot
    const EVE = { sub: 'eve', name: 'Eve', holdingGroups: ['al-holding-evil'] };
    const plantKey = `activity-log/local/users/${ownerPrefix('alice@example.com')}/sessions/PLANT/session.json`;
    await raw.putObject(plantKey, JSON.stringify({ format: LEGACY_ENVELOPE_FORMAT, owner: 'alice@example.com', owner_name: 'Alice', visibility: 'group', shared_groups: ['al-holding-evil'],
      session: { id: 'PLANT', name: 'planted', started_at: '2026-12-11T10:00:00.000Z', ended_at: '2026-12-11T10:30:00.000Z', captures: [{ frame: 5001 }] } }));
    const m2 = await db.migrateLegacyS3();
    ok(m2.ran === false && mock.objects.has(plantKey) && !(await db.forActor(EVE).get('frames', 5001)) && !(await db.forActor(EVE).get('sessions', 'PLANT')),
      '[R1a] the migration is one-time: after a clean run (kv marker) a planted legacy object is not migrated; Eve reads nothing');
    const fresh2 = openDb(path.join(TMP, 'vb-fresh2.db'), { s3, log: slog });
    ok((await fresh2.migrateLegacyS3()).ran === false && mock.objects.has(plantKey), '[R1a] a fresh data volume sees the sealed marker in object storage and does not rerun it');
    const forced = await fresh2.migrateLegacyS3({ force: true });
    ok(forced.ran === true && forced.sessions === 1 && forced.reshare === 1 && !mock.objects.has(plantKey), `[R1a] S3_MIGRATE_LEGACY=1 (force) runs it again on purpose (${JSON.stringify(forced)})`);
    await fresh2.hydrateFromS3();
    const E2 = fresh2.forActor(EVE);
    ok(!(await E2.get('sessions', 'PLANT')) && !(await E2.get('frames', 5001)) && (await E2.all('sessions')).length === 0, '[R1b] even when migrated, the planted session is private: Eve (al-holding-evil) gets neither it nor Alice\'s screenshot');
    ok((await fresh2.forActor(ALICE).all('sessions')).find((x) => x.id === 'PLANT')?.visibility === 'private', '[R1b] it lands private to its claimed owner (who must re-share it deliberately)');
    fresh2.close();
    // [R1a] a run that failed part-way is retried at the next start, but only for objects from before it first started
    {
      const m3 = await startMockS3({ accessKey: ACCESS_KEY, secretKey: SECRET_KEY, bucket: BUCKET, pageSize: 50 });
      cleanups.push(() => m3.close());
      const c3 = loadConfig({ ...S3_ENV, S3_ENDPOINT: m3.endpoint });
      const s33 = createS3Store(c3, { log: capture(), sleep: async () => {} }), raw3 = createS3Client(c3.s3);
      const d3 = openDb(path.join(TMP, 'retry.db'), { s3: s33, log: capture() });
      const leg = (o, sid) => `activity-log/local/users/${ownerPrefix(o)}/sessions/${sid}/session.json`;
      const put3 = (o, sid) => raw3.putObject(leg(o, sid), JSON.stringify({ format: LEGACY_ENVELOPE_FORMAT, owner: o, visibility: 'private', shared_groups: [], session: { id: sid, name: sid } }));
      await put3('fay', 'X1');
      const bad = s33.sessionKey('personal', 'fay', 'X1');
      await raw3.putObject(bad, createKeyring(new Map([['kid-9', crypto.randomBytes(32)]]), 'kid-9').seal({ vbId: 'personal', key: bad, plaintext: Buffer.from('x') }));
      const t1 = await d3.migrateLegacyS3();
      ok(t1.ran && t1.failed === 1 && !t1.done_at, `retry: a run with a failure is not marked done (${JSON.stringify(t1)})`);
      m3.objects.delete(bad);
      await put3('gus', 'X2');
      m3.objects.get(leg('gus', 'X2')).mtime = Date.now() + 60_000;                 // written after the first run started
      const t2 = await d3.migrateLegacyS3();
      ok(t2.ran && t2.sessions === 1 && t2.newer === 1 && t2.failed === 0 && !!t2.done_at && m3.objects.has(leg('gus', 'X2')) && !m3.objects.has(leg('fay', 'X1')),
        `retry: the next start migrates X1 and skips X2, written after the first start (${JSON.stringify(t2)})`);
      ok((await d3.migrateLegacyS3()).ran === false, 'retry: once clean, it is done');
      d3.close();
    }
    // deleting removes it from its vb
    const d = await A.deleteSession('SA');
    await db.flushS3();
    ok(d?.vb === gA && ![...mock.objects.keys()].some((k) => k.includes('/sessions/SA/')), 'the hard delete answers the vb and removes the session from its vb');
    db.close();
    for (const k of [...mock.objects.keys()]) mock.objects.delete(k);
  }

  // ====================================================================== (e) web/retention.mjs
  {
    const deletes = [];
    const fakeS3 = { saveSession: async () => {}, deleteSession: async (owner, id, frames, o) => { deletes.push({ owner, id, vb: o?.vb }); }, loadFrame: async () => null };
    const db = openDb(path.join(TMP, 'retention.db'), { s3: fakeS3 });
    const ALICE = { sub: 'alice', name: 'Alice', holdingGroups: ['al-holding-alpha'] };
    const BOB = { sub: 'bob', name: 'Bob', holdingGroups: [] };
    const A = db.forActor(ALICE), B = db.forActor(BOB);
    const NOW = Date.parse('2026-12-16T12:00:00.000Z');
    const T_OLD = NOW - 100 * DAY;
    await A.put('events', { id: 'a-old-in', time: iso(T_OLD + 1000), app: 'Chrome', action: 'click', element: 'secret click' });
    await A.put('frames', { id: 7001, time: iso(T_OLD + 2000), blob: new Blob([Buffer.from([0xff, 0xd8, 1])], { type: 'image/jpeg' }) });
    await A.put('sessions', { id: 'OLD-A', name: 'Old Alice secret', started_at: iso(T_OLD), ended_at: iso(T_OLD + 60_000), captures: [{ frame: 7001 }] });
    await B.put('sessions', { id: 'OLD-B', name: 'Old Bob', started_at: iso(T_OLD), ended_at: iso(T_OLD + 60_000), captures: [] });
    await B.put('sessions', { id: 'OLD-REC', name: 'Still recording', started_at: iso(T_OLD), ended_at: null, captures: [] });
    db.forActor(BOB).setState(STATE_DEFAULTS, { recording: true, current: 'OLD-REC' });
    await A.put('sessions', { id: 'YOUNG', name: 'Young', started_at: iso(NOW - DAY), ended_at: iso(NOW - DAY + 60_000), captures: [] });
    await A.put('sessions', { id: 'NO-TIME', name: 'No timestamps', captures: [] });
    ok(db.expiredSessions(iso(NOW - 30 * DAY)).map((x) => x.id).sort().join() === 'OLD-A,OLD-B,OLD-REC', 'expiredSessions: sessions whose window ended before the cutoff (never ones without timestamps)');
    const rlog = capture(), notices = [], trainingCalls = [];
    const sweeper = createRetentionSweeper({ db, retention: { sessionsDays: 30, trainingDays: 730, trainingFramesDays: 180 }, log: rlog, now: () => NOW,
      notify: (type, id, info) => notices.push({ type, id, info }),
      training: async (o) => { trainingCalls.push(o); return { byVb: { training: { trajectories: 2, frames: 1 } } }; } });
    const res = await sweeper.sweep();
    await db.flushS3();
    const left = (await db.forActor({ sub: 'x', admin: true }).all('sessions')).map((s) => s.id).sort();
    ok(left.join() === 'NO-TIME,OLD-REC,YOUNG' && res.sessions.deleted === 2 && res.sessions.skipped === 1, `retention: old sessions are hard-deleted; young, recording and undated ones stay (${left})`);
    ok(!(await A.get('events', 'a-old-in')) && !(await A.get('frames', 7001)), 'retention: the cascade removes the owner\'s activity and pictures in the deleted session\'s window');
    ok(deletes.map((d) => `${d.id}@${d.vb}`).sort().join() === `OLD-A@${gA},OLD-B@personal`, 'retention: the Object Storage copies are deleted in their vbs');
    ok(notices.filter((n) => n.type === 'deleted').map((n) => n.id).sort().join() === 'OLD-A,OLD-B' && notices.find((n) => n.id === 'OLD-A').info.audience.owner === 'alice', 'retention: each delete is announced (session.deleted to whoever could read it)');
    const audits = rlog.lines.filter((l) => l.f?.event === 'audit');
    ok(audits.some((l) => l.f.action === 'session.retention_delete' && l.f.session === 'OLD-A' && l.f.vb === gA && l.f.counts.events === 1 && l.f.counts.frames === 1), 'retention: an audit line per deleted session with vb and counts');
    const sum = audits.find((l) => l.f.action === 'retention.sweep' && l.f.scope === 'sessions');
    ok(sum && sum.f.deleted === 2 && sum.f.skipped === 1 && sum.f.by_vb[gA]?.sessions === 1 && sum.f.by_vb.personal?.sessions === 1, `retention: a summary audit line with counts per vb (${JSON.stringify(sum?.f.by_vb)})`);
    ok(!/secret|Old Alice/.test(rlog.text()), 'retention: no session content in any log line');
    ok(trainingCalls.length === 1 && trainingCalls[0].cutoffIso === iso(NOW - 730 * DAY) && trainingCalls[0].framesCutoffIso === iso(NOW - 180 * DAY)
      && audits.some((l) => l.f.action === 'retention.sweep' && l.f.scope === 'training' && l.f.by_vb.training.trajectories === 2), 'retention: the training hook gets its cutoffs and its counts are audited per vb');
    const keep = createRetentionSweeper({ db, retention: { sessionsDays: 0, trainingDays: 730, trainingFramesDays: 180 }, log: capture(), now: () => NOW + 3650 * DAY });
    ok((await keep.sweep()).sessions.deleted === 0 && (await db.forActor({ sub: 'x', admin: true }).all('sessions')).length === 3, 'retention: RETENTION_SESSIONS_DAYS=0 keeps every session');
    let runs = 0;
    const slow = createRetentionSweeper({ db, retention: { sessionsDays: 0, trainingDays: 1, trainingFramesDays: 1 }, log: capture(), everyMs: 60_000, training: async () => { runs++; await new Promise((r) => setTimeout(r, 30)); return null; } });
    await Promise.all([slow.sweep(), slow.sweep()]);
    ok(runs === 1, 'retention: overlapping sweeps run once');
    const t = slow.start();
    await slow.idle();
    ok(runs === 2 && t.hasRef?.() === false, 'retention: start() sweeps at once and schedules an unref\'d timer');
    slow.stop();
    ok(slow.timer === null, 'retention: stop() clears the timer');
    db.close();
  }

  // ---------------------------------------------------------------- slice 3 (A): a big sweep runs in batches and lets the event loop breathe
  {
    const db = openDb(path.join(TMP, 'retention-big.db'));
    const NOW = Date.parse('2026-12-16T12:00:00.000Z'), OLD = NOW - 100 * DAY;
    const A = db.forActor({ sub: 'alice', name: 'Alice', holdingGroups: [] });
    const N = 130;
    for (let i = 0; i < N; i++) {
      const t0 = OLD + i * 120_000;
      await A.put('events', { id: `big-${i}-a`, time: iso(t0 + 1000), app: 'Chrome', action: 'click' });
      await A.put('events', { id: `big-${i}-s`, time: iso(t0 + 2000), app: 'Screen', kind: 'screen', frame: 90000 + i });
      await A.put('events', { id: `big-${i}-q`, time: iso(t0 + 3000), app: 'Screen', kind: 'screen', frame: String(95000 + i) });   // a frame id written as digits
      await A.put('frames', { id: 90000 + i, time: iso(t0 + 2000), blob: new Blob([Buffer.from([0xff, 0xd8, i & 255])], { type: 'image/jpeg' }) });
      await A.put('frames', { id: 95000 + i, time: iso(t0 + 3000), blob: new Blob([Buffer.from([0xff, 0xd8, 1])], { type: 'image/jpeg' }) });
      await A.put('sessions', { id: `BIG-${String(i).padStart(4, '0')}`, name: 'old', started_at: iso(t0), ended_at: iso(t0 + 60_000), captures: [] });
    }
    // the batches the sweeper asked for
    const calls = [];
    const orig = db.expiredSessions.bind(db);
    db.expiredSessions = (cutoff, opts) => { const r = orig(cutoff, opts); calls.push({ limit: opts?.limit, n: r.length }); return r; };
    const sweeper = createRetentionSweeper({ db, retention: { sessionsDays: 30, trainingDays: 730, trainingFramesDays: 180 }, log: capture(), now: () => NOW });
    // the event loop keeps turning while the sweep runs (/healthz answers): count macrotask turns until it resolves
    let turns = 0, done = false;
    const spin = () => { if (!done) { turns++; setImmediate(spin); } };
    setImmediate(spin);
    const res = await sweeper.sweep();
    done = true;
    const left = (await db.forActor({ sub: 'x', admin: true }).all('sessions')).length;
    ok(res.sessions.deleted === N && left === 0, `retention (big): every expired session is deleted (${res.sessions.deleted}/${N}, ${left} left)`);
    ok(calls.length >= 3 && calls.every((c) => Number.isInteger(c.limit) && c.limit > 0 && c.limit <= 50 && c.n <= c.limit), `retention (big): sessions are fetched in batches of at most 50 (${JSON.stringify(calls)})`);
    ok(turns >= N / 2, `retention (big): the event loop gets a turn between sessions (${turns} turns for ${N} sessions)`);
    ok((await A.count('events')) === 0 && (await A.count('frames')) === 0, 'retention (big): the cascade still removes the events and both kinds of frame ids in each window');
    // a per-sweep cap: the rest waits for the next sweep
    for (let i = 0; i < 12; i++) await A.put('sessions', { id: `CAP-${i}`, name: 'old', started_at: iso(OLD + i), ended_at: iso(OLD + i + 1), captures: [] });
    const capped = createRetentionSweeper({ db, retention: { sessionsDays: 30, trainingDays: 730, trainingFramesDays: 180 }, log: capture(), now: () => NOW, maxPerSweep: 5 });
    const r1 = await capped.sweep(), r2 = await capped.sweep(), r3 = await capped.sweep();
    ok(r1.sessions.deleted === 5 && r2.sessions.deleted === 5 && r3.sessions.deleted === 2, `retention (big): at most maxPerSweep deletes per sweep, the rest at the next one (${r1.sessions.deleted},${r2.sessions.deleted},${r3.sessions.deleted})`);
    db.close();
  }

  // ---------------------------------------------------------------- [R4] imported sessions expire by when they were imported
  {
    const NOW = Date.now(), OLD = NOW - 400 * DAY;
    const file = path.join(TMP, 'imports.db');
    const pre = new DatabaseSync(file);                      // a database from before: an imported row without imported_at
    pre.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL, owner TEXT NOT NULL DEFAULT 'local', owner_name TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL DEFAULT 'private', shared_groups TEXT NOT NULL DEFAULT '[]');`);
    pre.prepare('INSERT INTO sessions (id, data) VALUES (?, ?)').run('IMP-PRE', JSON.stringify({ id: 'IMP-PRE', name: 'pre', imported: true, started_at: iso(OLD), ended_at: iso(OLD + 60_000) }));
    pre.close();
    const db = openDb(file);
    const t0 = Date.now();
    const pre1 = await db.get('sessions', 'IMP-PRE');
    ok(Date.parse(pre1?.imported_at) >= t0 - 5_000, `[R4] SQLite migration stamps imported_at on imported rows that lack it (${pre1?.imported_at})`);
    await db.put('sessions', { id: 'IMP-RECENT', name: 'recent import of an old recording', imported: true, imported_at: iso(NOW - DAY), started_at: iso(OLD), ended_at: iso(OLD + 60_000), captures: [] });
    await db.put('sessions', { id: 'IMP-OLD', name: 'imported long ago', imported: true, imported_at: iso(NOW - 100 * DAY), started_at: iso(OLD), ended_at: iso(OLD + 60_000), captures: [] });
    await db.put('sessions', { id: 'IMP-NOSTAMP', name: 'imported, no stamp', imported: true, started_at: iso(OLD), ended_at: iso(OLD + 60_000), captures: [] });
    await db.put('sessions', { id: 'REC-OLD', name: 'recorded long ago', started_at: iso(OLD), ended_at: iso(OLD + 60_000), captures: [] });
    ok(Date.parse((await db.get('sessions', 'IMP-NOSTAMP')).imported_at) >= t0 - 5_000, '[R4] the store stamps imported_at when an imported session without one is created');
    const sw = await createRetentionSweeper({ db, retention: { sessionsDays: 30, trainingDays: 730, trainingFramesDays: 180 }, log: capture(), now: () => NOW }).sweep();
    const left = (await db.all('sessions')).map((x) => x.id).sort().join();
    ok(left === 'IMP-NOSTAMP,IMP-PRE,IMP-RECENT' && sw.sessions.deleted === 2, `[R4] importing an old recording does not get it deleted at the next sweep; imported_at counts for imports (${left})`);
    db.close();
  }

  // ---------------------------------------------------------------- [R5] Stop vs a retention sweep: no deleted session comes back
  {
    const db = openDb(path.join(TMP, 'race.db'));
    const state = { get: async () => db.getState(STATE_DEFAULTS), set: async (x) => db.setState(STATE_DEFAULTS, x) };
    const recorder = { name: 'web-container', async started() {}, async stopped() {}, async restarted() {}, async windows() { return []; },
      async storage() { return { kind: 'server', label: 'test', usage: 0 }; }, sharing: () => true, reader: () => null };
    const sweeper = createRetentionSweeper({ db, retention: { sessionsDays: 30, trainingDays: 730, trainingFramesDays: 180 }, log: capture() });
    const LATER = () => Date.now() + 400 * DAY;              // the clock of a sweep that finds the just-stopped recording old
    const seen = [];
    let hook = null;
    // the event API's store: every session write can let a sweep run first, exactly at the worst moment
    const racing = { ...db, put: async (name, v, o) => { if (name === 'sessions' && hook) { const h = hook; await h(v, o); } return db.put(name, v, o); } };
    const ev = createEventApi({ db: racing, state, flavour: 'web', kv: db.kv, recorder, log: capture(), featureOpts: () => ({ screenReader: false }) });
    const post = (b) => ev.api(new Request('http://local/api/recording', { method: 'POST', body: JSON.stringify(b) }));
    ok((await post({ action: 'start' })).status === 200, 'race: recording started');
    const id = (await state.get()).current;
    hook = async (v) => {
      if (v.id !== id) return;
      if (v.ended_at && !v.finalized && !seen.includes('final')) { seen.push('final'); seen.push(['final', (await sweeper.sweep({ now: LATER() })).sessions]); }
      else if (v.finalized && !seen.includes('refinish')) { seen.push('refinish'); seen.push(['refinish', (await sweeper.sweep({ now: LATER() })).sessions]); }
    };
    const stop = await post({ action: 'stop' });
    const atFinal = seen.find((x) => x[0] === 'final')?.[1];
    ok(stop.status === 200 && atFinal?.skipped === 1 && atFinal.deleted === 0, `[R5] a sweep during Stop's final save finds the session still recording and leaves it (${JSON.stringify(atFinal)})`);
    ok((await db.get('sessions', id))?.ended_at && (await state.get()).current === null, '[R5] after Stop the session is saved with its end, and only then is it no longer current');
    await ev.finished();
    await new Promise((r) => setTimeout(r, 50));
    const atRefinish = seen.find((x) => x[0] === 'refinish')?.[1];
    ok(atRefinish?.deleted === 1 && (await db.get('sessions', id)) === undefined && (await db.all('sessions')).length === 0,
      `[R5] a sweep that deletes it during the post-Stop refresh: the refresh's save does not bring it back (no orphan row) (${JSON.stringify(atRefinish)})`);
    hook = null;
    // a recording whose row went some other way (plain delete): Stop still stops, and nothing comes back
    ok((await post({ action: 'start' })).status === 200, 'race: a second recording started');
    const id2 = (await state.get()).current;
    await db.del('sessions', id2);
    const stop2 = await post({ action: 'stop' });
    await ev.finished();
    ok(stop2.status === 200 && (await state.get()).current === null && (await state.get()).recording === false && (await db.get('sessions', id2)) === undefined,
      `[R5] Stop of a recording whose session is gone stops cleanly and does not recreate it (${stop2.status})`);
    ok(await rejects(db.put('sessions', { id, name: 'stale copy', ended_at: iso(Date.now()) }, { update: true })).then((e) => e?.status === 404)
      && (await db.get('sessions', id)) === undefined, '[R5] an update-only save of a deleted session is refused (404)');
    await db.put('sessions', { id: 'NEW-1', name: 'created', started_at: iso(Date.now()) });
    ok((await db.get('sessions', 'NEW-1'))?.name === 'created', 'creating a session still works');
    db.close();
  }

  // ====================================================================== (f) web/server.mjs end to end
  {
    const mock2 = await startMockS3({ accessKey: ACCESS_KEY, secretKey: SECRET_KEY, bucket: BUCKET, pageSize: 50 });
    cleanups.push(() => mock2.close());
    const env = async (dir, extra = {}) => loadConfig({ AL_DATA: dir, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'info', AI_VISION: '0',
      OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', SECURITY_GROUP_PREFIX: 'al-holding-',
      S3_ENDPOINT: mock2.endpoint, S3_BUCKET: BUCKET, S3_ACCESS_KEY_ID: ACCESS_KEY, S3_SECRET_ACCESS_KEY: SECRET_KEY, VB_MASTER_KEYS: VB_KEYS, VB_ACTIVE_KID: 'kid-2', ...extra });
    const H = (port, sub, groups) => ({ host: `localhost:${port}`, 'x-sp-viewer': '1', 'x-forwarded-user': sub, 'x-forwarded-groups': groups });
    // legacy plaintext from before the upgrade is migrated at startup, then hydrated
    const raw = createS3Client({ endpoint: mock2.endpoint, bucket: BUCKET, accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY, region: 'us-ashburn-1' });
    await raw.putObject(`activity-log/local/users/${ownerPrefix('alice')}/sessions/2026-01-02_00-00-00/session.json`, JSON.stringify({ format: LEGACY_ENVELOPE_FORMAT, owner: 'alice', owner_name: 'Alice', visibility: 'private', shared_groups: [],
      session: { format: 'activity-log-session', version: 2, id: '2026-01-02_00-00-00', name: 'Legacy plaintext', started_at: '2026-01-02T00:00:00.000Z', ended_at: '2026-01-02T00:10:00.000Z', actions: [] } }));
    const logs = [];
    const lg = Object.fromEntries(['debug', 'info', 'warn', 'error', 'log'].map((k) => [k, (m, f) => logs.push({ level: k, msg: m, f })]));
    lg.child = () => lg;
    const app = await startServer(await env(fs.mkdtempSync(path.join(TMP, 'srv-')), { RETENTION_SESSIONS_DAYS: '30' }), { log: lg, drainDelayMs: 0 });
    cleanups.push(() => app.shutdown('test').catch(() => {}));
    await app.started;                                             // migration + hydration (after listen), then the first sweep
    await app.retention.idle();
    const legacyRead = await call(app.port, '/api/sessions/2026-01-02_00-00-00', { headers: H(app.port, 'alice', 'al-users') });
    ok(logs.some((l) => /legacy/.test(l.msg) && l.f?.sessions === 1) && ![...mock2.objects.keys()].some((k) => k.includes('/users/')), 'startup: legacy plaintext objects are migrated (logged with counts) and the old ones removed');
    ok(legacyRead.status === 404 && logs.some((l) => l.f?.action === 'session.retention_delete' && l.f?.session === '2026-01-02_00-00-00'), 'startup: the retention sweep then deletes the migrated session, which is past RETENTION_SESSIONS_DAYS');
    let r = await call(app.port, '/readyz');
    ok(r.status === 200 && r.j.checks.s3 === true && r.j.checks.keys === true, '/readyz: 200 with the bucket answering and the active kid loaded');
    ok(!/kid-|VB_|bucket|endpoint/.test(r.text), '/readyz echoes no details (no kid, bucket or endpoint)');
    // [R4] Alice imports an old recording: the sweep keeps it (imports count from when they were imported)
    const ALICE_AH = H(app.port, 'alice', 'al-users,al-holding-alpha');
    const imp = await call(app.port, '/api/sessions/import', { method: 'POST', headers: { ...ALICE_AH, 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'activity-log-session', version: 2, name: 'Imported long ago', started_at: iso(Date.now() - 90 * DAY), ended_at: iso(Date.now() - 90 * DAY + 60_000), actions: [] }) });
    ok(imp.status === 200 && imp.j?.id, `setup: Alice imports an old recording (${imp.status})`);
    const sw0 = await app.retention.sweep();
    ok(sw0.sessions.deleted === 0 && (await call(app.port, `/api/sessions/${imp.j.id}`, { headers: ALICE_AH })).status === 200, '[R4] e2e: an old recording imported today survives the sweep');
    // live push from the retention sweeper: Alice watches; a session she recorded expires (sweep run as of 60 days later)
    await call(app.port, '/api/recording', { method: 'POST', headers: { ...ALICE_AH, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'start' }) });
    const recId = (await call(app.port, '/api/status', { headers: ALICE_AH })).j?.session?.id;
    await call(app.port, '/api/recording', { method: 'POST', headers: { ...ALICE_AH, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop' }) });
    await app.runtimeOf('alice').finished();
    ok(!!recId && (await call(app.port, `/api/sessions/${recId}`, { headers: ALICE_AH })).status === 200, `setup: Alice recorded and stopped a session (${recId})`);
    const heard = [];
    const stream = http.get({ host: '127.0.0.1', port: app.port, path: '/api/stream', headers: ALICE_AH }, (res) => res.on('data', (c) => heard.push(String(c))));
    cleanups.push(() => stream.destroy());
    await new Promise((res) => setTimeout(res, 200));
    const sw = await app.retention.sweep({ now: Date.now() + 60 * DAY });
    await new Promise((res) => setTimeout(res, 200));
    ok(sw.sessions.deleted >= 1 && heard.join('').includes(`event: session.deleted\ndata: {"id":"${recId}"}`) && (await call(app.port, `/api/sessions/${recId}`, { headers: ALICE_AH })).status === 404,
      'retention: the sweep hard-deletes the expired recording and pushes session.deleted to Alice\'s open tab');
    ok(logs.some((l) => l.f?.action === 'session.retention_delete' && l.f?.session === recId && l.f?.vb === gA), 'retention: the audit line names the session\'s vb (her group vb)');
    // manual delete audit names the vb too
    const imp2 = await call(app.port, '/api/sessions/import', { method: 'POST', headers: { ...H(app.port, 'alice', 'al-users'), 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'activity-log-session', version: 2, name: 'Fresh', started_at: iso(Date.now() - 60_000), ended_at: iso(Date.now()), actions: [] }) });
    await call(app.port, `/api/sessions/${imp2.j.id}`, { method: 'DELETE', headers: H(app.port, 'alice', 'al-users') });
    ok(logs.some((l) => l.f?.action === 'session.delete' && l.f?.session === imp2.j.id && l.f?.vb === 'personal'), 'manual delete: the audit line names the vb (personal)');
    ok(!logs.some((l) => leaks(JSON.stringify(l))), 'no log line carries key material');
    stream.destroy();
    await app.shutdown('test');

    // [R1] e2e planted-object attack across restarts: Alice's screenshot is in object storage; a bucket writer without the
    //      keys plants a legacy session "owned" by Alice, shared with their group, listing her screenshot
    const d1 = fs.mkdtempSync(path.join(TMP, 'srv-victim-'));
    let v = await startServer(await env(d1), { log: lg, drainDelayMs: 0 });
    let AH = H(v.port, 'alice', 'al-users,al-holding-alpha');
    await call(v.port, '/api/recording', { method: 'POST', headers: { ...AH, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'start', screenshots: true }) });
    await call(v.port, '/api/capture', { method: 'POST', headers: { ...AH, 'content-type': 'image/jpeg', 'x-al-title': 'Alice%20secret%20screen' }, body: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('ALICE-SECRET-PIXELS')]) });
    const vid = (await call(v.port, '/api/status', { headers: AH })).j?.session?.id;
    await call(v.port, '/api/recording', { method: 'POST', headers: { ...AH, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop' }) });
    await v.runtimeOf('alice').finished();
    const vFrame = (await call(v.port, `/api/sessions/${vid}`, { headers: AH })).j?.captures?.[0]?.frame;
    ok(!!vFrame, `setup: Alice has a screenshot in her session (${vFrame})`);
    await v.shutdown('test');
    const PLANT_ID = '2026-03-03_00-00-00';
    const plantKey = `activity-log/local/users/${ownerPrefix('alice')}/sessions/${PLANT_ID}/session.json`;
    await raw.putObject(plantKey, JSON.stringify({ format: LEGACY_ENVELOPE_FORMAT, owner: 'alice', owner_name: 'Alice', visibility: 'group', shared_groups: ['al-holding-evil'],
      session: { format: 'activity-log-session', version: 2, id: PLANT_ID, name: 'planted', started_at: '2026-03-03T00:00:00.000Z', ended_at: '2026-03-03T00:10:00.000Z', actions: [], captures: [{ frame: vFrame, time: '2026-03-03T00:00:01.000Z' }] } }));
    const evil = async (port) => {
      const E = H(port, 'bob', 'al-users,al-holding-evil');
      return [(await call(port, `/api/sessions/${PLANT_ID}`, { headers: E })).status, (await call(port, `/api/frame/${vFrame}`, { headers: E })).status, (await call(port, '/api/sessions', { headers: E })).j?.sessions?.length ?? 0];
    };
    v = await startServer(await env(d1), { log: lg, drainDelayMs: 0 });             // same data volume: the kv marker
    let seenBob = await evil(v.port);
    ok(seenBob.join() === '404,404,0' && mock2.objects.has(plantKey), `[R1] e2e restart (same volume): the planted object is not migrated; Bob (al-holding-evil) gets 404 for it and Alice's screenshot (${seenBob})`);
    await v.shutdown('test');
    v = await startServer(await env(fs.mkdtempSync(path.join(TMP, 'srv-fresh-'))), { log: lg, drainDelayMs: 0 });   // fresh volume: the sealed marker
    seenBob = await evil(v.port);
    ok(seenBob.join() === '404,404,0' && mock2.objects.has(plantKey), `[R1] e2e restart (fresh volume): the sealed marker in object storage keeps it from running again (${seenBob})`);
    await v.shutdown('test');
    for (const k of [...mock2.objects.keys()]) if (k.includes('/_system/')) mock2.objects.delete(k);       // the attacker can delete the marker
    logs.length = 0;
    v = await startServer(await env(fs.mkdtempSync(path.join(TMP, 'srv-nomarker-'))), { log: lg, drainDelayMs: 0 });
    seenBob = await evil(v.port);
    AH = H(v.port, 'alice', 'al-users,al-holding-alpha');
    const aliceSees = (await call(v.port, `/api/sessions/${PLANT_ID}`, { headers: AH })).j;
    ok(!mock2.objects.has(plantKey) && seenBob.join() === '404,404,0' && aliceSees?.visibility === 'private',
      `[R1] e2e with the marker deleted too: the planted session is migrated private; Bob still gets 404 for it and the screenshot (${seenBob}; Alice sees it ${aliceSees?.visibility})`);
    ok(logs.some((l) => l.level === 'warn' && /re-share/.test(l.msg) && l.f?.session === PLANT_ID), '[R1] e2e: the forced-private session is logged (re-share needed)');
    await v.shutdown('test');

    // the active kid is not loaded: /readyz 503, no details
    const base = await env(fs.mkdtempSync(path.join(TMP, 'srv-nokid-')));
    const noKid = { ...base, vb: { ...base.vb, keyring: createKeyring(new Map([['kid-1', K1]]), 'kid-2') } };
    const app2 = await startServer(noKid, { log: lg, drainDelayMs: 0 });
    cleanups.push(() => app2.shutdown('test').catch(() => {}));
    r = await call(app2.port, '/readyz');
    ok(r.status === 503 && r.j.ok === false && r.j.checks.keys === false && r.j.checks.s3 === true && !/kid-/.test(r.text), '/readyz: 503 when the active kid is not loaded, without saying which');
    await app2.shutdown('test');
  }
  // ====================================================================== (g) [R3] the OCR child process gets no secrets
  {
    const SECRETS = { VB_MASTER_KEYS: VB_KEYS, S3_SECRET_ACCESS_KEY: SECRET_KEY, S3_ACCESS_KEY_ID: ACCESS_KEY, AI_API_KEY: crypto.randomBytes(18).toString('hex'), AL_SESSION_SECRET: crypto.randomBytes(32).toString('hex'), OIDC_CLIENT_SECRET: crypto.randomBytes(16).toString('hex'), AL_PASSWORD: crypto.randomBytes(12).toString('hex') };   // throwaway, made now
    const base = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TESSDATA_PREFIX: '/opt/tessdata', HOME: '/home/someone', ...SECRETS };
    const childEnv = ocrEnv(base);
    ok(JSON.stringify(Object.keys(childEnv).sort()) === '["HOME","LANG","LC_ALL","PATH","TESSDATA_PREFIX"]' && childEnv.HOME === '/tmp' && childEnv.TESSDATA_PREFIX === '/opt/tessdata',
      `[R3] ocrEnv keeps only PATH, LANG, LC_ALL, TESSDATA_PREFIX and HOME=/tmp (${Object.keys(childEnv).join(',')})`);
    ok(!('TESSDATA_PREFIX' in ocrEnv({ PATH: '/bin' })) && ocrEnv({}).HOME === '/tmp', '[R3] unset variables are left out');
    // source check: every child process started from web/ gets an explicit, minimal env
    //   (child_process only as named imports; every call of an imported name passes the minimal env on that line)
    const calls = [];
    for (const f of fs.readdirSync(path.resolve('web')).filter((x) => x.endsWith('.mjs'))) {
      const code = fs.readFileSync(path.resolve('web', f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
      if (/import\s+(\*\s+as\s+\w+|\w+)\s*(,|from)\s*[^;]*['"](node:)?child_process['"]|require\(\s*['"](node:)?child_process/.test(code)) calls.push({ f, name: 'namespace import', ok: false });
      const names = [...code.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"](?:node:)?child_process['"]/g)].flatMap((m) => m[1].split(',').map((x) => x.trim().split(/\s+as\s+/).pop()).filter(Boolean));
      for (const name of names) {
        for (const m of code.matchAll(new RegExp(`(?<![\\w.])${name}\\(`, 'g'))) calls.push({ f, name, ok: /env: OCR_ENV\b/.test(code.slice(m.index, code.indexOf('\n', m.index))) });
      }
    }
    ok(calls.length >= 2 && calls.every((c) => c.ok), `[R3] every child process started in web/ passes env: OCR_ENV (${calls.map((c) => `${c.f}:${c.name}:${c.ok}`).join(', ')})`);
    // behaviour: a stand-in tesseract on PATH records the environment it was started with
    if (process.platform !== 'win32') {
      const bin = fs.mkdtempSync(path.join(TMP, 'bin-'));
      const dump = path.join(bin, 'env-dump');
      fs.writeFileSync(path.join(bin, 'tesseract'), `#!/bin/sh\nenv >> '${dump}'\necho '--end--' >> '${dump}'\ncat > /dev/null\nexit 0\n`, { mode: 0o755 });
      const saved = { ...process.env };
      Object.assign(process.env, SECRETS, { PATH: `${bin}:${process.env.PATH}`, TESSDATA_PREFIX: '/opt/tessdata' });
      let o;
      try {
        o = await startServer(loadConfig({ AL_DATA: fs.mkdtempSync(path.join(TMP, 'srv-ocr-')), AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'error', AI_VISION: '0' }), { log: capture(), drainDelayMs: 0 });
      } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
      cleanups.push(() => o.shutdown('test').catch(() => {}));
      const LH = { host: `localhost:${o.port}`, 'x-sp-viewer': '1' };
      await call(o.port, '/api/recording', { method: 'POST', headers: { ...LH, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'start' }) });
      const cap = await call(o.port, '/api/capture', { method: 'POST', headers: { ...LH, 'content-type': 'image/jpeg', 'x-al-title': 'x' }, body: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('pixels')]) });
      const seen = fs.existsSync(dump) ? fs.readFileSync(dump, 'utf8') : '';
      const runs = seen.split('--end--').filter((x) => x.trim());
      ok(cap.status === 200 && runs.length >= 2, `[R3] the stand-in tesseract ran for the version probe and for the picture (${runs.length} runs)`);
      ok(runs.every((r) => /^PATH=/m.test(r) && /^HOME=\/tmp$/m.test(r) && /^TESSDATA_PREFIX=\/opt\/tessdata$/m.test(r))
        && !Object.keys(SECRETS).some((k) => seen.includes(`${k}=`)) && !Object.values(SECRETS).some((v) => seen.includes(v)) && !leaks(seen),
        '[R3] tesseract never sees VB_MASTER_KEYS, S3 credentials, AI key, session secret, OIDC secret or password');
      await o.shutdown('test');
    }
  }

  // ====================================================================== (h) [C1] start-up at scale; [C2] durable deletes
  {
    const m3 = await startMockS3({ accessKey: ACCESS_KEY, secretKey: SECRET_KEY, bucket: BUCKET, pageSize: 100 });
    cleanups.push(() => m3.close());
    const c3 = loadConfig({ ...S3_ENV, S3_ENDPOINT: m3.endpoint });
    const ROOT = 'activity-log/local/vb/';
    const lists = () => m3.log.filter((x) => x.method === 'GET' && x.query.get('list-type') === '2');
    const underTraining = (x) => (x.query.get('prefix') ?? '').startsWith(`${ROOT}training/`);
    const s3 = createS3Store(c3, { log: capture(), sleep: async () => {}, retryBaseMs: 1 });
    const pic = (t) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(t)]);
    const frames = (n, tag) => new Map(Array.from({ length: n }, (_, i) => [1_800_000_000_000 + i, { blob: pic(`${tag}-${i}`) }]));
    const sA = { id: '2026-12-14_09-00-00', name: 'Alpha work', started_at: '2026-12-14T09:00:00.000Z', ended_at: '2026-12-14T09:30:00.000Z', captures: [...frames(6, 'a').keys()].map((frame) => ({ frame })) };
    const sB = { id: '2026-12-14_10-00-00', name: 'Bob work', started_at: '2026-12-14T10:00:00.000Z', ended_at: '2026-12-14T10:30:00.000Z', captures: [...frames(6, 'b').keys()].map((frame) => ({ frame })) };
    await s3.saveSession('alice', sA, frames(6, 'a'), { vb: gA, ownerName: 'Alice' });
    await s3.saveSession('bob', sB, frames(6, 'b'), { vb: PERSONAL_VB, ownerName: 'Bob' });
    await s3.putSealed(PERSONAL_VB, s3.frameKey(PERSONAL_VB, 'carol', '2026-12-14_11-00-00', 7), pic('cut-short'));   // frames of an upload cut short: no session.alvb
    await s3.writeMarker('legacy-migration', { started_at: iso(Date.now()), done_at: iso(Date.now()) });
    // the training vb at scale: thousands of trajectories and frames (never read at start-up)
    const junk = Buffer.from('ALVB-not-read');
    for (let i = 0; i < 4000; i++) m3.objects.set(`${ROOT}training/frames/${100000 + i}.jpg.alvb`, { body: junk, contentType: 'image/jpeg', meta: {}, mtime: Date.now() });
    for (let i = 0; i < 500; i++) m3.objects.set(`${ROOT}training/trajectories/ts-${String(i).padStart(24, '0')}.jsonl.gz.alvb`, { body: junk, contentType: 'application/gzip', meta: {}, mtime: Date.now() });
    m3.log.length = 0;
    const all = await s3.loadAllSessions();
    const L = lists();
    ok(all.map((x) => x.session.id).sort().join() === [sA.id, sB.id].join() && all.find((x) => x.session.id === sA.id)?.vb === gA, `[C1] loadAllSessions finds every session (${all.length}) with ${L.length} listings`);
    ok(L.length > 0 && L.every((x) => x.query.get('delimiter') === '/') && !L.some(underTraining), `[C1] start-up listings go one level at a time (delimiter "/") and never under vb/training/ (${L.map((x) => x.query.get('prefix').slice(ROOT.length) || '(root)').join(' | ')})`);
    ok(!L.some((x) => /\/frames\//.test(x.query.get('prefix') ?? '')) && L.length <= 8 && !m3.log.some((x) => x.method === 'GET' && x.path.includes('/training/')),
      '[C1] nor any session\'s frames: a handful of small listings, whatever the training vb and the frames hold');
    // the legacy migration's look for earlier copies also stays out of the training vb
    const raw3 = createS3Client(c3.s3, { sleep: async () => {} });
    await raw3.putObject(`activity-log/local/users/${ownerPrefix('erin')}/sessions/L-9/session.json`, JSON.stringify({ format: LEGACY_ENVELOPE_FORMAT, owner: 'erin', visibility: 'private', shared_groups: [], session: { id: 'L-9', name: 'old' } }));
    m3.log.length = 0;
    const mig = await s3.migrateLegacy({ planFor: () => null });
    ok(mig.sessions === 1 && !lists().some(underTraining) && !lists().some((x) => x.query.get('prefix') === ROOT && !x.query.get('delimiter')),
      `[C1] the legacy migration lists only the session's own folder in each vb, never the training vb or the whole vb tree (${lists().length} listings)`);
    await s3.deleteSession('erin', 'L-9', [], { vb: PERSONAL_VB });

    // /readyz is 503 while the start-up hydration is still running (/healthz 200 all along); an API request waits for it
    const H3 = (port, sub, groups) => ({ host: `localhost:${port}`, 'x-sp-viewer': '1', 'x-forwarded-user': sub, 'x-forwarded-groups': groups });
    const env3 = async (dir, extra = {}) => loadConfig({ AL_DATA: dir, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'info', AI_VISION: '0',
      OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', SECURITY_GROUP_PREFIX: 'al-holding-',
      S3_ENDPOINT: m3.endpoint, S3_BUCKET: BUCKET, S3_ACCESS_KEY_ID: ACCESS_KEY, S3_SECRET_ACCESS_KEY: SECRET_KEY, VB_MASTER_KEYS: VB_KEYS, VB_ACTIVE_KID: 'kid-1', ...extra });
    let release;
    const gate = new Promise((r) => { release = r; });
    m3.hooks.before = async (e) => { if (e.method === 'GET' && e.query.get('delimiter') === '/') await gate; };
    m3.log.length = 0;
    const hlog = capture();
    const app = await startServer(await env3(fs.mkdtempSync(path.join(TMP, 'srv-slow-'))), { log: hlog, drainDelayMs: 0 });
    cleanups.push(() => app.shutdown('test').catch(() => {}));
    const hz = await call(app.port, '/healthz'), rz = await call(app.port, '/readyz');
    ok(hz.status === 200 && rz.status === 503 && rz.j.checks.hydrated === false && rz.j.checks.s3 === true && rz.j.checks.db === true,
      `[C1] server: listening before the start-up hydration is done: /healthz ${hz.status}, /readyz ${rz.status} (checks.hydrated ${rz.j?.checks?.hydrated})`);
    let answered = false;
    const pendingList = call(app.port, '/api/sessions', { headers: H3(app.port, 'alice', 'al-users,al-holding-alpha') }).then((r) => { answered = true; return r; });
    await new Promise((r) => setTimeout(r, 300));
    ok(!answered && !hlog.lines.some((l) => l.msg === 'object storage hydrated'), '[C1] server: an API request during the hydration waits for it (no half-restored session list)');
    release();
    await app.started;
    const startupLists = lists();                    // what start-up listed (the retention sweep runs after it)
    const rz2 = await call(app.port, '/readyz'), got = await pendingList;
    const done = hlog.lines.find((l) => l.msg === 'object storage hydrated');
    ok(rz2.status === 200 && rz2.j.checks.hydrated === true && got.status === 200 && got.j.sessions.some((x) => x.id === sA.id),
      `[C1] server: /readyz turns 200 once hydration is done; the waiting request then lists the restored session (${rz2.status})`);
    ok(done?.level === 'info' && done.f?.restored === 2 && Number.isFinite(done.f?.took_ms) && startupLists.length > 0 && !startupLists.some(underTraining),
      `[C1] server: hydration completion is logged (${JSON.stringify(done?.f)}); no start-up listing under vb/training/ (${startupLists.length} listings)`);
    m3.hooks.before = null;
    await app.shutdown('test');

    // [C2] a hard delete whose object storage delete fails is durable: not restored at the next start, retried, done
    const dataD = fs.mkdtempSync(path.join(TMP, 'srv-del-'));
    const dlog = capture();
    let d1 = await startServer(await env3(dataD), { log: dlog, drainDelayMs: 0 });
    await d1.started;
    const AH3 = (port) => ({ ...H3(port, 'alice', 'al-users,al-holding-alpha'), 'content-type': 'application/json' });
    const imp = await call(d1.port, '/api/sessions/import', { method: 'POST', headers: AH3(d1.port),
      body: JSON.stringify({ format: 'activity-log-session', version: 2, name: 'To delete', started_at: iso(Date.now() - 3_600_000), ended_at: iso(Date.now() - 3_000_000), actions: [] }) });
    const did = imp.j?.id;
    const inS3 = () => [...m3.objects.keys()].some((k) => k.includes(`/sessions/${did}/`));
    for (let i = 0; i < 100 && !inS3(); i++) await new Promise((r) => setTimeout(r, 30));
    ok(imp.status === 200 && inS3(), `[C2] setup: Alice's session is in object storage (${did})`);
    m3.hooks.before = (e) => (e.method === 'DELETE' ? 503 : undefined);           // object storage refuses deletes
    const del = await call(d1.port, `/api/sessions/${did}`, { method: 'DELETE', headers: AH3(d1.port) });
    await d1.shutdown('test');                                                    // flushes the (failing) delete
    ok(del.status === 200 && inS3() && dlog.lines.some((l) => l.level === 'warn' && /object storage delete failed: kept and retried/.test(l.msg) && l.f?.session === did),
      '[C2] the delete answers 200; object storage refused it (the copy is still there), logged as kept and retried');
    dlog.lines.length = 0;
    d1 = await startServer(await env3(dataD), { log: dlog, drainDelayMs: 0 });   // restart on the same volume, deletes still failing
    cleanups.push(() => d1.shutdown('test').catch(() => {}));
    await d1.started;
    const after = await call(d1.port, `/api/sessions/${did}`, { headers: AH3(d1.port) });
    const listed = (await call(d1.port, '/api/sessions', { headers: AH3(d1.port) })).j?.sessions ?? [];
    ok(after.status === 404 && !listed.some((x) => x.id === did) && inS3() && dlog.lines.find((l) => l.msg === 'object storage hydrated')?.f?.deleted === 1,
      `[C2] restart: the deleted session is NOT restored from object storage while its delete is pending (${after.status})`);
    m3.hooks.before = null;                                                       // object storage is back
    await d1.retention.idle();                                                    // the start-up sweep (deletes not due yet)
    const sw = await d1.retention.sweep({ now: Date.now() + DAY });               // the next sweep retries it (backoff is due)
    ok(sw.deletes?.done === 1 && sw.deletes.pending === 0 && !inS3(), `[C2] the retention sweep retries the delete and it succeeds (${JSON.stringify(sw.deletes)}); nothing left in object storage`);
    await d1.shutdown('test');
    d1 = await startServer(await env3(fs.mkdtempSync(path.join(TMP, 'srv-del-fresh-'))), { log: capture(), drainDelayMs: 0 });
    await d1.started;
    ok((await call(d1.port, `/api/sessions/${did}`, { headers: AH3(d1.port) })).status === 404, '[C2] even a fresh volume no longer finds it');
    await d1.shutdown('test');

    // [C2] the store: the row is written with the delete, blocks reuse of the id and hydration, goes once confirmed (404 = gone)
    const sdb = openDb(path.join(TMP, 'del-store.db'), { s3, log: capture() });
    const SA2 = sdb.forActor({ sub: 'alice', name: 'Alice', holdingGroups: ['al-holding-alpha'] });
    const sid2 = '2026-12-14_12-00-00';
    await SA2.put('sessions', { id: sid2, name: 'x', started_at: '2026-12-14T12:00:00.000Z', ended_at: '2026-12-14T12:10:00.000Z', actions: [] });
    await sdb.flushS3();
    m3.hooks.before = (e) => (e.method === 'DELETE' ? 500 : undefined);
    await SA2.deleteSession(sid2);
    await sdb.flushS3();
    const r1 = await sdb.retrySessionDeletes({ all: true });
    ok(r1.failed === 1 && r1.pending === 1 && SA2.sessionIdTaken(sid2) && (await sdb.hydrateFromS3()).deleted === 1 && !(await SA2.get('sessions', sid2)),
      `[C2] store: a failed delete stays pending (${JSON.stringify(r1)}); its id is not handed out again and hydration skips it`);
    ok((await sdb.retrySessionDeletes({ now: Date.now() })).done === 0, '[C2] store: backoff: a sweep right after the failure does not retry it yet');
    m3.hooks.before = null;
    for (const k of [...m3.objects.keys()]) if (k.includes(`/sessions/${sid2}/`)) m3.objects.delete(k);   // already gone there: a 404 counts as done
    const r2 = await sdb.retrySessionDeletes({ now: Date.now() + DAY });
    ok(r2.done === 1 && r2.pending === 0 && !SA2.sessionIdTaken(sid2), `[C2] store: once confirmed (a missing object counts as gone) the row goes (${JSON.stringify(r2)})`);
    sdb.close();
  }
} catch (e) {
  failed++;
  console.log(`FAIL  crashed: ${e.stack}`);
} finally {
  for (const c of cleanups.reverse()) { try { await c(); } catch { /* best effort */ } }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exitCode = failed ? 1 : 0;
