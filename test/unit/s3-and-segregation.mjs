// Data segregation + Oracle Object Storage (S3 Compatibility API) persistence.
//   node test/unit/s3-and-segregation.mjs
// (a) web/config.mjs: security-group settings, S3_* validation (required together, SSRF, no secret echo) and
//     web/logger.mjs redaction of S3 credentials;
// (b) web/s3-store.mjs against a local mock S3 server that verifies every AWS SigV4 signature itself
//     (independently of the signer under test), requires a real x-amz-content-sha256, requires every x-amz-meta-*
//     header to be signed and refuses x-amz-tagging like Oracle does; plus published AWS SigV4 test vectors;
// (c) web/sqlite-db.mjs: legacy migration, per-user isolation, sharing with Ping security groups, admin override
//     and hybrid sync to / hydration from object storage.
// Prints PASS/FAIL lines (counted by test/run.mjs); exit code 1 if anything failed.
// Credentials here are throwaway values generated at run time.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { loadConfig, safeConfig, ConfigError, holdingGroupsOf, isAdminUser } from '../../web/config.mjs';
import { createLogger, REDACTED } from '../../web/logger.mjs';
import { createS3Store, signS3Request, ownerPrefix, rfc3986, encodeGroups, decodeGroups, S3Error } from '../../web/s3-store.mjs';
import { openDb, canReadSession, canWriteSession, LOCAL_OWNER } from '../../web/sqlite-db.mjs';
import { startServer } from '../../web/server.mjs';
import { STATE_DEFAULTS } from '../../event-api.mjs';

let failed = 0;
const ok = (c, m) => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'al-s3-seg-'));
const cleanups = [];
const configError = (env) => { try { loadConfig(env); return null; } catch (e) { return e instanceof ConfigError ? e : Object.assign(new ConfigError([`not a ConfigError: ${e.message}`]), { wrong: true }); } };
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };
const ACCESS_KEY = `ocid-test-${crypto.randomBytes(6).toString('hex')}`;
const SECRET_KEY = crypto.randomBytes(30).toString('base64');
const BUCKET = 'al-test-bucket';
const S3_ENV = { S3_ENDPOINT: 'http://127.0.0.1:1', S3_BUCKET: BUCKET, S3_ACCESS_KEY_ID: ACCESS_KEY, S3_SECRET_ACCESS_KEY: SECRET_KEY };

// ---------------------------------------------------------------- mock Oracle S3 (independent SigV4 verifier)
const strictEnc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
function startMockS3({ accessKey, secretKey, bucket, pageSize = 2 }) {
  const objects = new Map();                       // key -> { body, contentType, meta }
  const log = [];                                  // { method, path, query, status, signed, metaHeaders }
  const faults = [];                               // statuses to answer next, before checking anything
  const xmlErr = (res, status, code) => { res.writeHead(status, { 'content-type': 'application/xml' }); res.end(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`); return status; };
  const verify = (req, body) => {
    if (req.headers['x-amz-tagging'] !== undefined) return 'NotImplemented';                 // Oracle: no object tagging
    const m = /^AWS4-HMAC-SHA256 Credential=([^/,\s]+)\/(\d{8})\/([A-Za-z0-9_-]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(req.headers.authorization ?? '');
    if (!m) return 'AccessDenied';
    const [, ak, day, region, signedList, sig] = m;
    if (ak !== accessKey) return 'InvalidAccessKeyId';
    const date = req.headers['x-amz-date'] ?? '';
    if (!/^\d{8}T\d{6}Z$/.test(date) || date.slice(0, 8) !== day) return 'AccessDenied';
    const t = Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`);
    if (Math.abs(Date.now() - t) > 15 * 60_000) return 'RequestTimeTooSkewed';
    const hash = req.headers['x-amz-content-sha256'] ?? '';
    if (!/^[0-9a-f]{64}$/.test(hash)) return 'InvalidRequest';                               // never UNSIGNED-PAYLOAD
    if (crypto.createHash('sha256').update(body).digest('hex') !== hash) return 'XAmzContentSHA256Mismatch';
    const signed = signedList.split(';');
    if (signed.join(';') !== [...signed].sort().join(';')) return 'AccessDenied';
    for (const need of ['host', 'x-amz-date', 'x-amz-content-sha256']) if (!signed.includes(need)) return 'AccessDenied';
    for (const h of Object.keys(req.headers)) if (h.startsWith('x-amz-') && !signed.includes(h)) return 'SignatureDoesNotMatch';   // OCI: unsigned meta = 403
    const [rawPath, rawQuery = ''] = req.url.split('?');
    const rePath = rawPath.split('/').map((seg) => strictEnc(decodeURIComponent(seg))).join('/');
    if (rePath !== rawPath) return 'InvalidURI';                                             // strictly RFC 3986 encoded
    const query = rawQuery ? rawQuery.split('&').map((p) => p.split('=')).map(([k, v = '']) => [strictEnc(decodeURIComponent(k)), strictEnc(decodeURIComponent(v))])
      .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&') : '';
    const headerLines = signed.map((h) => `${h}:${String(req.headers[h] ?? '').trim().replace(/\s+/g, ' ')}\n`).join('');
    const canonical = [req.method, rawPath, query, headerLines, signedList, hash].join('\n');
    const scope = `${day}/${region}/s3/aws4_request`;
    const sts = ['AWS4-HMAC-SHA256', date, scope, crypto.createHash('sha256').update(canonical).digest('hex')].join('\n');
    let k = crypto.createHmac('sha256', `AWS4${secretKey}`).update(day).digest();
    for (const part of [region, 's3', 'aws4_request']) k = crypto.createHmac('sha256', k).update(part).digest();
    const expect = crypto.createHmac('sha256', k).update(sts).digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(sig))) return 'SignatureDoesNotMatch';
    return { signed, region };
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const entry = { method: req.method, path: req.url.split('?')[0], query: new URLSearchParams(req.url.split('?')[1] ?? ''), headers: req.headers };
      log.push(entry);
      if (faults.length) {
        const st = faults.shift();
        res.setHeader('retry-after', st === 429 ? '1' : '0');
        entry.status = xmlErr(res, st, st === 429 ? 'TooManyRequests' : 'ServiceUnavailable');
        return;
      }
      const v = verify(req, body);
      if (typeof v === 'string') { entry.status = xmlErr(res, v === 'NotImplemented' ? 501 : v === 'InvalidURI' || v === 'InvalidRequest' || v === 'XAmzContentSHA256Mismatch' ? 400 : 403, v); entry.code = v; return; }
      entry.signed = v.signed;
      const parts = entry.path.split('/').slice(1).map(decodeURIComponent);
      if (parts[0] !== bucket) { entry.status = 404; res.writeHead(404); res.end(); return; }
      const key = parts.slice(1).join('/');
      if (!key) {
        if (req.method === 'HEAD') { entry.status = 200; res.writeHead(200); res.end(); return; }
        if (req.method === 'GET' && entry.query.get('list-type') === '2') {
          const pre = entry.query.get('prefix') ?? '', all = [...objects.keys()].filter((x) => x.startsWith(pre)).sort();
          const start = Number(entry.query.get('continuation-token')?.replace(/^tok-/, '') ?? 0);
          const page = all.slice(start, start + pageSize), more = start + pageSize < all.length;
          const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          res.writeHead(200, { 'content-type': 'application/xml' });
          res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><Prefix>${esc(pre)}</Prefix><KeyCount>${page.length}</KeyCount>`
            + page.map((x) => `<Contents><Key>${esc(x)}</Key><Size>${objects.get(x).body.length}</Size></Contents>`).join('')
            + `<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>tok-${start + pageSize}</NextContinuationToken>` : ''}</ListBucketResult>`);
          entry.status = 200;
          return;
        }
        entry.status = xmlErr(res, 400, 'InvalidRequest'); return;
      }
      if (req.method === 'PUT') {
        const meta = Object.fromEntries(Object.entries(req.headers).filter(([h]) => h.startsWith('x-amz-meta-')).map(([h, x]) => [h.slice(11), x]));
        entry.meta = meta;
        objects.set(key, { body, contentType: req.headers['content-type'] ?? '', meta });
        entry.status = 200; res.writeHead(200, { etag: '"x"' }); res.end(); return;
      }
      const obj = objects.get(key);
      if (req.method === 'GET') {
        if (!obj) { entry.status = xmlErr(res, 404, 'NoSuchKey'); return; }
        const h = { 'content-type': obj.contentType };
        for (const [mk, mv] of Object.entries(obj.meta)) h[`opc-meta-${mk}`] = mv;            // Oracle answers with opc-meta-*
        entry.status = 200; res.writeHead(200, h); res.end(obj.body); return;
      }
      if (req.method === 'DELETE') { objects.delete(key); entry.status = 204; res.writeHead(204); res.end(); return; }
      entry.status = xmlErr(res, 405, 'MethodNotAllowed');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    endpoint: `http://127.0.0.1:${server.address().port}`, objects, log, faults, close: () => new Promise((r) => server.close(r)),
  })));
}

try {
  // ====================================================================== (a) config + logger
  {
    const base = loadConfig({});
    ok(base.s3 === null && base.access.groupPrefix === '' && base.access.groups.length === 0 && base.access.adminGroups.length === 0, 'config: S3 and security groups are off by default (SQLite only, as before)');

    const proxy = { OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'activity-log-users' };
    const pre = loadConfig({ ...proxy, SECURITY_GROUP_PREFIX: 'al-holding-', OIDC_ADMIN_GROUPS: 'al-auditors' });
    const userGroups = ['All-Staff', 'activity-log-users', 'al-holding-beta', 'al-holding-alpha', 'al-holding-', 'al-auditors'];
    ok(JSON.stringify(holdingGroupsOf(userGroups, pre)) === '["al-holding-alpha","al-holding-beta"]', `holdingGroupsOf with SECURITY_GROUP_PREFIX strips All-Staff, required, admin and the bare prefix: ${JSON.stringify(holdingGroupsOf(userGroups, pre))}`);
    const allow = loadConfig({ ...proxy, SECURITY_GROUPS: 'Team-Red, al-holding-alpha ,Team-Red' });
    ok(JSON.stringify(allow.access.groups) === '["Team-Red","al-holding-alpha"]', 'SECURITY_GROUPS is a trimmed, de-duplicated allow-list');
    ok(JSON.stringify(holdingGroupsOf(['All-Staff', 'Team-Red', 'al-holding-beta'], allow)) === '["Team-Red"]', 'holdingGroupsOf with SECURITY_GROUPS keeps only listed groups (All-Staff stripped)');
    const both = loadConfig({ ...proxy, SECURITY_GROUP_PREFIX: 'al-holding-', SECURITY_GROUPS: 'Team-Red' });
    ok(JSON.stringify(holdingGroupsOf(['All-Staff', 'Team-Red', 'al-holding-beta'], both)) === '["Team-Red","al-holding-beta"]', 'holdingGroupsOf: prefix OR allow-list');
    const neither = loadConfig({ ...proxy, OIDC_ADMIN_GROUPS: 'al-auditors' });
    ok(JSON.stringify(holdingGroupsOf(['All-Staff', 'activity-log-users', 'al-auditors', 'x'], neither)) === '["All-Staff","x"]', 'holdingGroupsOf with neither set: every group except OIDC_REQUIRED_GROUPS and OIDC_ADMIN_GROUPS');
    ok(holdingGroupsOf(['bad\ngroup', '', 42, 'a,b', 'al-holding-ok'], pre).join() === 'al-holding-ok', 'holdingGroupsOf ignores non-strings, empty, control characters and commas');
    ok(holdingGroupsOf(undefined, pre).length === 0 && holdingGroupsOf('al-holding-x', pre).join() === 'al-holding-x', 'holdingGroupsOf accepts a missing list or a comma string');
    ok(isAdminUser(['All-Staff', 'al-auditors'], pre) && !isAdminUser(['All-Staff'], pre) && !isAdminUser(['al-auditors'], base), 'isAdminUser: only members of OIDC_ADMIN_GROUPS, never when it is unset');
    ok(Object.isFrozen(pre.access) && Object.isFrozen(pre.access.adminGroups), 'access settings are frozen');
    ok(/SECURITY_GROUP_PREFIX \/ SECURITY_GROUPS \/ OIDC_ADMIN_GROUPS need group claims/.test(loadConfig({ SECURITY_GROUP_PREFIX: 'al-' }).warnings.join()), 'security-group settings warn when the sign-in mode carries no groups');
    ok(/SECURITY_GROUP_PREFIX/.test(configError({ ...proxy, SECURITY_GROUP_PREFIX: 'al holding' })?.message ?? ''), 'SECURITY_GROUP_PREFIX with spaces is refused');
    ok(/OIDC_ADMIN_GROUPS/.test(configError({ ...proxy, OIDC_ADMIN_GROUPS: `x${'y'.repeat(300)}` })?.message ?? ''), 'an over-long OIDC_ADMIN_GROUPS entry is refused');

    const s3 = loadConfig({ ...S3_ENV, S3_ENDPOINT: 'https://ns.compat.objectstorage.us-ashburn-1.oraclecloud.com', S3_PREFIX: '/team/al/' });
    ok(s3.s3?.endpoint === 'https://ns.compat.objectstorage.us-ashburn-1.oraclecloud.com' && s3.s3.bucket === BUCKET && s3.s3.prefix === 'team/al' && s3.s3.region === 'us-ashburn-1' && s3.s3.forcePathStyle === true && s3.s3.keyRegion === 'local',
      `S3 settings: origin, bucket, prefix normalised, region us-ashburn-1 locally, path style by default (${JSON.stringify(safeConfig(s3).s3)})`);
    ok(loadConfig({ ...S3_ENV, S3_ENDPOINT: 'http://localhost:9000' }).s3.prefix === 'activity-log', 'S3_PREFIX defaults to activity-log; http:// allowed for localhost');
    ok(loadConfig({ ...S3_ENV, S3_FORCE_PATH_STYLE: '0' }).s3.forcePathStyle === false, 'S3_FORCE_PATH_STYLE=0 turns path style off');
    const prod = loadConfig({ ...S3_ENV, S3_ENDPOINT: 'https://objectstorage.example', REGION: 'east', OIDC_MODE: 'proxy' });
    ok(prod.s3.region === 'east' && prod.s3.keyRegion === 'east' && /S3_REGION is not set/.test(prod.warnings.join()), 'production: S3_REGION defaults to REGION, with a warning to set the OCI region');
    ok(loadConfig({ ...S3_ENV, S3_ENDPOINT: 'https://objectstorage.example', REGION: 'east', OIDC_MODE: 'proxy', S3_REGION: 'us-phoenix-1' }).s3.region === 'us-phoenix-1', 'S3_REGION is used as given');

    for (const missing of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) {
      const e = configError({ ...S3_ENV, [missing]: '' });
      ok(e && !e.wrong && e.message.includes(`missing ${missing}`), `S3 settings are required together: missing ${missing} fails closed`);
    }
    const leak = configError({ S3_SECRET_ACCESS_KEY: SECRET_KEY, S3_ACCESS_KEY_ID: ACCESS_KEY, S3_BUCKET: 'Bad_Bucket!' });
    ok(leak && !leak.message.includes(SECRET_KEY) && !leak.message.includes(ACCESS_KEY) && /S3_BUCKET/.test(leak.message), 'ConfigError never echoes the S3 access key or secret');
    for (const ep of ['http://169.254.169.254', 'https://169.254.169.254/', 'https://[fd00:ec2::254]', 'https://metadata.google.internal', 'https://[::ffff:169.254.169.254]', 'https://[fe80::1]']) {
      ok(/link-local or cloud metadata/.test(configError({ ...S3_ENV, S3_ENDPOINT: ep })?.message ?? ''), `S3_ENDPOINT ${ep} is refused (SSRF to cloud metadata)`);
    }
    const urlSafe = crypto.randomBytes(16).toString('hex');
    const creds = configError({ ...S3_ENV, S3_ENDPOINT: `https://user:${urlSafe}@objectstorage.example` });
    ok(creds && /user name or password/.test(creds.message) && !creds.message.includes(urlSafe), 'S3_ENDPOINT with embedded credentials is refused, without echoing them');
    const creds2 = configError({ ...S3_ENV, S3_ENDPOINT: 'https://user:ab/cd+ef=@objectstorage.example' });
    ok(creds2 && !creds2.message.includes('ab/cd+ef='), 'S3_ENDPOINT with a credential that breaks URL parsing is refused, without echoing it');
    ok(/https:\/\//.test(configError({ ...S3_ENV, S3_ENDPOINT: 'http://objectstorage.example' })?.message ?? ''), 'S3_ENDPOINT must be https:// unless localhost');
    ok(/no path/.test(configError({ ...S3_ENV, S3_ENDPOINT: 'https://objectstorage.example/bucket' })?.message ?? ''), 'S3_ENDPOINT must be just the origin');
    ok(/query/.test(configError({ ...S3_ENV, S3_ENDPOINT: 'https://objectstorage.example/?x=1' })?.message ?? ''), 'S3_ENDPOINT with a query is refused');
    for (const b of ['ab', 'UPPER', 'a..b', '-ab', 'a'.repeat(64), '192.168.1.1', 'a/b']) ok(/S3_BUCKET/.test(configError({ ...S3_ENV, S3_BUCKET: b })?.message ?? ''), `S3_BUCKET "${b.slice(0, 20)}" is refused`);
    for (const p of ['a/../b', '..', 'a//b', 'a b', './x']) ok(/S3_PREFIX/.test(configError({ ...S3_ENV, S3_PREFIX: p })?.message ?? ''), `S3_PREFIX "${p}" is refused (no traversal or empty parts)`);
    ok(/S3_REGION/.test(configError({ ...S3_ENV, S3_REGION: 'us east/1' })?.message ?? ''), 'S3_REGION must be a region identifier');
    ok(/ignored without S3_ENDPOINT/.test(loadConfig({ S3_PREFIX: 'x' }).warnings.join()), 'S3_PREFIX alone is ignored with a warning');

    const safe = JSON.stringify(safeConfig(s3));
    ok(!safe.includes(SECRET_KEY) && !safe.includes(ACCESS_KEY) && safe.includes(REDACTED), 'safeConfig masks S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY');
    let out = '';
    const sink = new Writable({ write(c, _e, cb) { out += c; cb(); } });
    const lg = createLogger({ stream: sink, level: 'debug' });
    lg.info('config', { s3: s3.s3, accessKeyId: ACCESS_KEY, secret_access_key: SECRET_KEY });
    lg.warn(`request failed: Authorization: AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/20260101/us-ashburn-1/s3/aws4_request, SignedHeaders=host, Signature=${'ab'.repeat(32)}`);
    lg.warn(`presigned https://x/b/k?X-Amz-Credential=${ACCESS_KEY}%2F20260101&X-Amz-Signature=${'cd'.repeat(32)}`);
    ok(!out.includes(SECRET_KEY) && !out.includes(ACCESS_KEY) && !out.includes('ab'.repeat(32)) && !out.includes('cd'.repeat(32)), 'logger redacts S3 keys by field name and SigV4 Credential/Signature inside text');
  }

  // ====================================================================== (b) web/s3-store.mjs
  {
    // published AWS SigV4 examples for S3 (docs: "Examples: Signature Calculations in AWS Signature Version 4")
    const AWS = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', now: new Date('2013-05-24T00:00:00Z') };
    const sigOf = (h) => h.authorization.match(/Signature=([0-9a-f]+)/)[1];
    const get = signS3Request({ ...AWS, method: 'GET', url: 'https://examplebucket.s3.amazonaws.com/test.txt', headers: { range: 'bytes=0-9' } });
    ok(sigOf(get) === 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41' && /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,/.test(get.authorization), 'signS3Request matches the AWS GET Object test vector');
    const body = 'Welcome to Amazon S3.';
    const put = signS3Request({ ...AWS, method: 'PUT', url: `https://examplebucket.s3.amazonaws.com/${rfc3986('test$file.text')}`, payloadHash: crypto.createHash('sha256').update(body).digest('hex'),
      headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' } });
    ok(sigOf(put) === '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd', 'signS3Request matches the AWS PUT Object test vector (RFC 3986 "$" in the key)');
    const list = signS3Request({ ...AWS, method: 'GET', url: 'https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J' });
    ok(sigOf(list) === '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7', 'signS3Request matches the AWS ListObjects test vector (sorted query)');
    ok(rfc3986("a b/ü+(x)!*'~._-") === 'a%20b%2F%C3%BC%2B%28x%29%21%2A%27~._-', 'rfc3986 encodes everything but unreserved characters');
    ok(await rejects(Promise.resolve().then(() => signS3Request({ ...AWS, method: 'PUT', url: 'https://x/b/k', headers: { 'x-amz-tagging': 'a=b' } }))) instanceof S3Error, 'signS3Request refuses x-amz-tagging (unsupported by Oracle)');

    const op = ownerPrefix('alice@example.com');
    ok(/^alice-example-com-[0-9a-f]{12}$/.test(op) && op === ownerPrefix('alice@example.com') && op !== ownerPrefix('Alice@example.com'), `ownerPrefix is a deterministic slug + 12 hex of SHA-256: ${op}`);
    for (const sub of ['../../etc/passwd', '/', 'a/b', '..', '😀', ' ']) { const p = ownerPrefix(sub); ok(/^[a-z0-9-]+$/.test(p) && !p.includes('..'), `ownerPrefix(${JSON.stringify(sub)}) is a safe segment: ${p}`); }
    ok(ownerPrefix('x'.repeat(500)).length <= 45, 'ownerPrefix is bounded');
    ok(JSON.stringify(decodeGroups(encodeGroups(['b grp', 'a,é', 'b grp']))) === '["a,é","b grp"]' && /^[\x21-\x7e]*$/.test(encodeGroups(['a,é', 'b grp'])), 'security groups travel as sorted, ASCII-safe metadata and decode back');
    ok(encodeGroups(Array.from({ length: 200 }, (_, i) => `group-${i}`), 100).length <= 100, 'the security-groups metadata value is capped');

    const mock = await startMockS3({ accessKey: ACCESS_KEY, secretKey: SECRET_KEY, bucket: BUCKET });
    cleanups.push(() => mock.close());
    const cfg = loadConfig({ ...S3_ENV, S3_ENDPOINT: mock.endpoint, S3_PREFIX: 'activity-log' });
    const sleeps = [];
    const s3 = createS3Store(cfg, { sleep: async (ms) => { sleeps.push(ms); }, retryBaseMs: 1 });
    ok(await s3.headBucket() === true && mock.log.at(-1).method === 'HEAD' && mock.log.at(-1).path === `/${BUCKET}`, 'headBucket: signed path-style HEAD /<bucket> is accepted');
    const wrongBucket = createS3Store({ ...cfg.s3, bucket: 'other-bucket' });
    ok(await wrongBucket.headBucket() === false, 'headBucket is false for a bucket that does not answer');
    const badKey = createS3Store({ ...cfg.s3, secretAccessKey: 'not-the-secret' });
    ok(await badKey.headBucket() === false && mock.log.at(-1).code === 'SignatureDoesNotMatch', 'the mock server really verifies signatures (wrong secret → SignatureDoesNotMatch)');

    const key = 'activity-log/local/test/a b/ü+(x)!.txt';
    await s3.putObject(key, Buffer.from('hello'), { contentType: 'text/plain', metadata: { owner: 'alice-0123', visibility: 'group', 'Security-Groups': 'al-holding-alpha' } });
    const putReq = mock.log.at(-1);
    ok(putReq.status === 200 && putReq.path === `/${BUCKET}/activity-log/local/test/a%20b/%C3%BC%2B%28x%29%21.txt`, `putObject: path-style, strict RFC 3986 key (${putReq.path})`);
    ok(['x-amz-meta-owner', 'x-amz-meta-visibility', 'x-amz-meta-security-groups'].every((h) => putReq.signed.includes(h)) && putReq.signed.includes('content-type'), `putObject signs every x-amz-meta-* header (${putReq.signed.join(';')})`);
    ok(putReq.headers['x-amz-content-sha256'] === crypto.createHash('sha256').update('hello').digest('hex') && !('x-amz-tagging' in putReq.headers), 'putObject sends the real SHA-256 payload digest and never x-amz-tagging');
    const got = await s3.getObject(key);
    ok(got?.body.toString() === 'hello' && got.contentType === 'text/plain' && got.metadata.owner === 'alice-0123' && got.metadata['security-groups'] === 'al-holding-alpha', 'getObject returns body, content type and metadata (from opc-meta-*)');
    ok(await s3.getObject('activity-log/missing') === null, 'getObject of a missing key is null');
    ok(await rejects(s3.putObject('k', 'x', { metadata: { bad_key: '1' } })) instanceof TypeError, 'metadata keys must be lowercase letters, digits and "-"');
    ok(await rejects(s3.putObject('k', 'x', { metadata: { owner: 'naïve' } })) instanceof TypeError, 'metadata values must be ASCII');
    await s3.deleteObject(key);
    ok(!mock.objects.has(key.replace(/^/, '')) && await rejects(s3.deleteObject(key)) === null, 'deleteObject removes the object and ignores 404');

    // what Oracle does with tagging: the mock refuses it (proves the check above means something)
    const tagged = signS3Request({ method: 'PUT', url: `${mock.endpoint}/${BUCKET}/t`, headers: {}, accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY, region: 'us-ashburn-1', payloadHash: crypto.createHash('sha256').update('').digest('hex') });
    const r = await fetch(`${mock.endpoint}/${BUCKET}/t`, { method: 'PUT', headers: { ...tagged, host: undefined, 'x-amz-tagging': 'a=b' }, body: '' }).catch(() => null);
    ok(r && r.status === 501, 'mock (like Oracle) rejects requests carrying x-amz-tagging');
    const unsignedMeta = await fetch(`${mock.endpoint}/${BUCKET}/t`, { method: 'PUT', headers: { ...tagged, host: undefined, 'x-amz-meta-extra': '1' }, body: '' }).catch(() => null);
    ok(unsignedMeta && unsignedMeta.status === 403, 'mock (like Oracle) answers 403 for an unsigned x-amz-meta-* header');

    for (let i = 0; i < 5; i++) await s3.putObject(`activity-log/page/${i}`, `v${i}`);
    const before = mock.log.length;
    const keys = await s3.listObjects('activity-log/page/');
    const lists = mock.log.slice(before);
    ok(keys.join() === [0, 1, 2, 3, 4].map((i) => `activity-log/page/${i}`).join() && lists.length === 3 && lists[1].query.get('continuation-token') === 'tok-2', `listObjects follows NextContinuationToken across pages (${lists.length} requests)`);

    mock.faults.push(503, 502);
    const n0 = mock.log.length;
    await s3.putObject('activity-log/retry', 'r');
    ok(mock.log.length - n0 === 3 && mock.objects.has('activity-log/retry'), 'retries 503 and 502, then succeeds (3 attempts)');
    mock.faults.push(500, 504, 503);
    const n1 = mock.log.length;
    const e = await rejects(s3.putObject('activity-log/retry2', 'r'));
    ok(e instanceof S3Error && e.status === 503 && mock.log.length - n1 === 3, 'gives up after 2 retries (3 attempts) with an S3Error');
    sleeps.length = 0;
    mock.faults.push(429);
    await s3.putObject('activity-log/retry3', 'r');
    ok(sleeps[0] === 1000, `429 waits for Retry-After (${sleeps.join()} ms)`);
    mock.faults.push(403);
    const n2 = mock.log.length;
    ok((await rejects(s3.putObject('activity-log/no', 'r')))?.status === 403 && mock.log.length - n2 === 1, '403 is not retried');
    const flaky = createS3Store(cfg, { fetch: async () => { throw new TypeError(`fetch failed ${SECRET_KEY}`); }, sleep: async () => {} });
    const ne = await rejects(flaky.putObject('k', 'x'));
    ok(ne instanceof S3Error && !ne.message.includes(SECRET_KEY), 'network failures become an S3Error after retries, without echoing details');

    // high-level layout
    const frames = new Map([[1700000000001, Buffer.from('jpeg-1')], [1700000000002, new Blob([Buffer.from('jpeg-2')], { type: 'image/jpeg' })]]);
    const sess = { id: '2026-12-11_09-00-00', name: 'Layout', started_at: '2026-12-11T09:00:00.000Z', ended_at: '2026-12-11T09:10:00.000Z', captures: [{ frame: 1700000000001 }, { frame: 1700000000002 }] };
    await s3.saveSession('alice@example.com', sess, frames, { ownerName: 'Alice', visibility: 'group', sharedGroups: ['al-holding-alpha'] });
    const dir = `activity-log/local/users/${ownerPrefix('alice@example.com')}/sessions/2026-12-11_09-00-00/`;
    ok(s3.sessionKey('alice@example.com', sess.id) === `${dir}session.json` && mock.objects.has(`${dir}session.json`) && mock.objects.has(`${dir}frames/1700000000001.jpg`) && mock.objects.has(`${dir}frames/1700000000002.jpg`),
      `saveSession writes <prefix>/<region>/users/<owner>/sessions/<id>/session.json and frames/<frame>.jpg`);
    const m = mock.objects.get(`${dir}session.json`).meta;
    ok(m.owner === ownerPrefix('alice@example.com') && m.visibility === 'group' && m['security-groups'] === 'al-holding-alpha' && m.region === 'local', `session metadata: owner, visibility, security-groups, region (${JSON.stringify(m)})`);
    ok(![...mock.objects.keys()].some((k) => k.includes('alice@example.com')), 'no raw user id appears in any key');
    ok(await rejects(s3.saveSession('a', { ...sess, id: '../x' })) instanceof TypeError && await rejects(s3.loadFrame('a', sess.id, '../../x')) instanceof TypeError, 'session and frame ids that could traverse are refused');
    const puts0 = mock.log.filter((x) => x.method === 'PUT').length;
    await s3.saveSession('alice@example.com', sess, frames, { ownerName: 'Alice', visibility: 'group', sharedGroups: ['al-holding-alpha'] });
    ok(mock.log.filter((x) => x.method === 'PUT').length - puts0 === 1, 'saving again uploads only session.json (frames already stored are skipped)');
    const all = await s3.loadAllSessions();
    const mine = all.find((x) => x.session.id === sess.id);
    ok(mine && mine.owner === 'alice@example.com' && mine.owner_name === 'Alice' && mine.visibility === 'group' && mine.shared_groups.join() === 'al-holding-alpha' && mine.frameIds.length === 2, 'loadAllSessions returns owner, visibility, groups and frame ids');
    // an object whose envelope claims another owner than its folder is ignored
    const forged = `activity-log/local/users/${ownerPrefix('mallory')}/sessions/2026-12-11_09-30-00/session.json`;
    await s3.putObject(forged, JSON.stringify({ format: 'activity-log-s3/1', owner: 'alice@example.com', visibility: 'private', shared_groups: [], session: { id: '2026-12-11_09-30-00' } }));
    ok(!(await s3.loadAllSessions()).some((x) => x.session.id === '2026-12-11_09-30-00'), 'loadAllSessions skips a session.json whose owner does not match its folder');
    await s3.deleteObject(forged);
    ok((await s3.loadFrame('alice@example.com', sess.id, 1700000000002))?.body.toString() === 'jpeg-2', 'loadFrame reads a frame back');
    await s3.deleteSession('alice@example.com', sess.id, [1700000000001, 1700000000002]);
    ok(![...mock.objects.keys()].some((k) => k.startsWith(dir)), 'deleteSession removes the session folder');
  }

  // ====================================================================== (c) web/sqlite-db.mjs
  // ---------------------------------------------------------------- legacy migration
  {
    const file = path.join(TMP, 'legacy.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE events (id TEXT PRIMARY KEY, time TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX events_time ON events(time);
      CREATE TABLE frames (id INTEGER PRIMARY KEY, time TEXT NOT NULL, size INTEGER, type TEXT, blob BLOB NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
    old.prepare('INSERT INTO events VALUES (?, ?, ?)').run('e1', '2026-01-01T00:00:00.000Z', JSON.stringify({ id: 'e1', time: '2026-01-01T00:00:00.000Z', kind: 'app', app: 'Excel' }));
    old.prepare('INSERT INTO frames VALUES (?, ?, ?, ?, ?)').run(42, '2026-01-01T00:00:00.000Z', 3, 'image/jpeg', new Uint8Array([1, 2, 3]));
    old.prepare('INSERT INTO sessions VALUES (?, ?)').run('2026-01-01_00-00-00', JSON.stringify({ id: '2026-01-01_00-00-00', name: 'Old', captures: [{ frame: 42 }] }));
    old.prepare('INSERT INTO kv VALUES (?, ?)').run('state', JSON.stringify({ recording: true, current: '2026-01-01_00-00-00' }));
    old.close();
    const db = openDb(file);
    const ro = new DatabaseSync(file, { readOnly: true });
    const cols = (t) => ro.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    ok(cols('events').includes('owner') && cols('frames').includes('owner') && ['owner', 'owner_name', 'visibility', 'shared_groups'].every((c) => cols('sessions').includes(c)), 'migration adds owner columns (and owner_name, visibility, shared_groups to sessions)');
    const idx = ro.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((x) => x.name);
    ro.close();
    ok(['events_owner_time', 'frames_owner', 'sessions_owner'].every((i) => idx.includes(i)), 'migration adds indexes on events(owner, time), frames(owner), sessions(owner)');
    ok((await db.get('events', 'e1'))?.app === 'Excel' && (await db.count('events')) === 1, 'legacy events are kept, as owner local');
    ok((await db.get('frames', 42))?.size === 3 && (await db.all('frames')).length === 1, 'legacy frames are kept, as owner local');
    const ss = await db.all('sessions');
    ok(ss.length === 1 && ss[0].name === 'Old' && !('owner' in ss[0]) && !('access' in ss[0]), 'legacy sessions are kept, and the single-user store returns them unannotated (same API as before)');
    ok(db.getState(STATE_DEFAULTS).recording === true && db.getState(STATE_DEFAULTS).current === '2026-01-01_00-00-00', 'legacy recording state is kept');
    const local = db.forActor({ sub: LOCAL_OWNER });
    ok((await local.get('events', 'e1'))?.app === 'Excel' && (await local.all('sessions'))[0]?.access === 'owner', 'forActor("local") sees the same data');
    ok(!(await db.forActor({ sub: 'alice' }).get('sessions', '2026-01-01_00-00-00')) && !(await db.forActor({ sub: 'alice' }).get('frames', 42)), 'a signed-in user does not see the legacy local data');
    db.close();
    const again = openDb(file);
    ok((await again.count('events')) === 1 && (await again.count('sessions')) === 1, 'opening a migrated database again is a no-op');
    again.close();
  }

  // ---------------------------------------------------------------- isolation, sharing, admin
  const cfg = loadConfig({ OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'activity-log-users', SECURITY_GROUP_PREFIX: 'al-holding-', OIDC_ADMIN_GROUPS: 'al-auditors' });
  const actor = (sub, name, groups) => ({ sub, name, holdingGroups: holdingGroupsOf(groups, cfg), admin: isAdminUser(groups, cfg) });
  const ALICE = actor('alice-sub', 'Alice', ['All-Staff', 'activity-log-users', 'al-holding-alpha']);
  const BOB = actor('bob-sub', 'Bob', ['All-Staff', 'activity-log-users', 'al-holding-alpha']);
  const CHARLIE = actor('charlie-sub', 'Charlie', ['All-Staff', 'activity-log-users', 'al-holding-beta']);
  const ADMIN = actor('audit-sub', 'Auditor', ['All-Staff', 'al-auditors']);
  ok(ALICE.holdingGroups.join() === 'al-holding-alpha' && !ALICE.admin && ADMIN.admin && ADMIN.holdingGroups.length === 0, 'Ping groups → holding groups: All-Staff never becomes a data-holding tag');

  const mock = await startMockS3({ accessKey: ACCESS_KEY, secretKey: SECRET_KEY, bucket: BUCKET, pageSize: 3 });
  cleanups.push(() => mock.close());
  const s3cfg = loadConfig({ ...S3_ENV, S3_ENDPOINT: mock.endpoint });
  const s3 = createS3Store(s3cfg, { sleep: async () => {}, retryBaseMs: 1 });
  const db = openDb(path.join(TMP, 'tenants.db'), { s3 });
  const A = db.forActor(ALICE), B = db.forActor(BOB), C = db.forActor(CHARLIE), ADM = db.forActor(ADMIN);
  const jpeg = (s) => new Blob([Buffer.from(s)], { type: 'image/jpeg' });
  const SID = '2026-12-11_10-00-00';
  {
    await A.put('events', { id: 'a-ev', time: '2026-12-11T10:00:01.000Z', kind: 'app', app: 'Outlook' });
    await B.put('events', { id: 'b-ev', time: '2026-12-11T10:00:02.000Z', kind: 'app', app: 'Teams' });
    ok((await A.all('events')).map((e) => e.id).join() === 'a-ev' && (await B.all('events')).map((e) => e.id).join() === 'b-ev', 'events: each user lists only their own');
    ok(!(await B.get('events', 'a-ev')) && (await B.range('2026-01-01', '2027-01-01')).list.every((e) => e.id === 'b-ev') && (await A.count('events')) === 1, 'events: get/range/count are per user');
    ok((await rejects(B.put('events', { id: 'a-ev', time: '2026-12-11T10:00:09.000Z', app: 'Evil' })))?.status === 409 && (await A.get('events', 'a-ev')).app === 'Outlook', 'events: another user cannot overwrite an event id they do not own');
    await B.del('events', 'a-ev');
    ok((await A.get('events', 'a-ev'))?.app === 'Outlook', 'events: another user cannot delete it');
    await B.deleteBefore('2030-01-01');
    ok((await A.count('events')) === 1 && (await B.count('events')) === 0, 'events: deleteBefore only touches the caller\'s own');

    A.setState(STATE_DEFAULTS, { recording: true, current: SID });
    ok(A.getState(STATE_DEFAULTS).recording === true && B.getState(STATE_DEFAULTS).recording === false && db.getState(STATE_DEFAULTS).current !== SID, 'live recording state is per user (and separate from the local state)');

    await A.put('frames', { id: 1700000001001, time: '2026-12-11T10:00:03.000Z', blob: jpeg('alice-frame-1'), size: 13 });
    await A.put('frames', { id: 1700000001002, time: '2026-12-11T10:00:04.000Z', blob: jpeg('alice-frame-2'), size: 13 });
    await A.put('frames', { id: 1700000001003, time: '2026-12-11T10:00:05.000Z', blob: jpeg('alice-unshown'), size: 13 });
    ok(!(await B.get('frames', 1700000001001)) && (await B.all('frames')).length === 0 && (await A.all('frames')).length === 3, 'frames: private to their owner');
    ok((await rejects(B.put('frames', { id: 1700000001001, time: 't', blob: jpeg('evil') })))?.status === 409, 'frames: another user cannot overwrite a frame id');

    await A.put('sessions', { id: SID, name: 'Alpha deal', started_at: '2026-12-11T10:00:00.000Z', ended_at: null, captures: [{ frame: 1700000001001 }, { frame: 1700000001002 }] });
    ok(!(await B.get('sessions', SID)) && !(await C.get('sessions', SID)) && (await B.all('sessions')).length === 0, 'sessions: private to the owner by default (others get undefined → 404)');
    const mineList = await A.all('sessions');
    ok(mineList.length === 1 && mineList[0].owner === 'alice-sub' && mineList[0].owner_name === 'Alice' && mineList[0].visibility === 'private' && JSON.stringify(mineList[0].shared_groups) === '[]' && mineList[0].access === 'owner', 'all("sessions") annotates owner, owner_name, visibility, shared_groups, access');
    ok((await rejects(B.put('sessions', { id: SID, name: 'Hijack' })))?.status === 403 && (await A.get('sessions', SID)).name === 'Alpha deal', 'sessions: another user cannot overwrite a session (403), not even blindly by id');
    ok((await rejects(B.del('sessions', SID)))?.status === 403, 'sessions: another user cannot delete it (403)');
    ok(B.sessionIdTaken(SID) && !B.sessionIdTaken('2026-12-11_10-00-00-2'), 'sessionIdTaken tells id allocation an id is in use without revealing it');
    ok(await db.flushS3() === undefined && mock.objects.size === 0, 'an in-progress private session stays in SQLite only (no object storage copy yet)');

    // share with al-holding-alpha
    ok((await rejects(B.updateSharing(SID, ['al-holding-alpha']))) === null && (await B.updateSharing(SID, ['al-holding-alpha'])) === undefined, 'updateSharing by a non-reader is undefined (404, no existence leak)');
    ok((await rejects(A.updateSharing(SID, ['al-holding-beta'])))?.status === 403, 'the owner can only share with holding groups they are in');
    ok((await rejects(A.updateSharing(SID, 'al-holding-alpha')))?.status === 400 && (await rejects(A.updateSharing(SID, ['bad\ngroup'])))?.status === 400, 'updateSharing validates the group list');
    const shared = await A.updateSharing(SID, ['al-holding-alpha']);
    ok(shared?.visibility === 'group' && shared.shared_groups.join() === 'al-holding-alpha', 'the owner shares the session with al-holding-alpha');
    const bobView = await B.get('sessions', SID);
    ok(bobView?.name === 'Alpha deal' && (await B.all('sessions'))[0]?.access === 'shared' && B.access(SID)?.owner_name === 'Alice', 'Bob (al-holding-alpha) can read the shared session, marked access "shared"');
    ok((await B.get('frames', 1700000001001)) && (await B.get('frames', 1700000001002)) && !(await B.get('frames', 1700000001003)), 'Bob can open the shared session\'s frames, but not Alice\'s other frames');
    ok((await rejects(B.put('sessions', { ...bobView, name: 'Renamed by Bob' })))?.status === 403, 'Bob cannot rename/write the shared session (403)');
    ok((await rejects(B.del('sessions', SID)))?.status === 403 && (await A.get('sessions', SID)), 'Bob cannot delete the shared session (403)');
    ok((await rejects(B.updateSharing(SID, [])))?.status === 403, 'Bob cannot change who it is shared with (403)');
    ok(!(await C.get('sessions', SID)) && !(await C.get('frames', 1700000001001)) && (await C.all('sessions')).length === 0 && !C.access(SID), 'Charlie (al-holding-beta) still gets undefined/404 for the session and its frames');
    ok(canReadSession(BOB, { owner: 'alice-sub', visibility: 'group', shared_groups: '["al-holding-alpha"]' }) && !canWriteSession(BOB, { owner: 'alice-sub' }) && !canReadSession(BOB, { owner: 'alice-sub', visibility: 'private', shared_groups: '["al-holding-alpha"]' }), 'canReadSession/canWriteSession rules');

    // admin
    ok((await ADM.get('sessions', SID))?.name === 'Alpha deal' && (await ADM.all('sessions'))[0]?.access === 'admin' && (await ADM.get('frames', 1700000001001)), 'admin (OIDC_ADMIN_GROUPS) reads across holdings');
    await ADM.put('sessions', { ...(await ADM.get('sessions', SID)), name: 'Renamed by audit' });
    ok((await A.get('sessions', SID)).name === 'Renamed by audit' && A.access(SID).owner === 'alice-sub' && A.access(SID).owner_name === 'Alice', 'admin can write; the session keeps its owner');
    const admShare = await ADM.updateSharing(SID, ['al-holding-alpha', 'al-holding-beta']);
    ok(admShare?.shared_groups.join() === 'al-holding-alpha,al-holding-beta' && (await C.get('sessions', SID)), 'admin can share with any holding group (Charlie can now read)');
    await A.updateSharing(SID, ['al-holding-alpha']);
    ok(!(await C.get('sessions', SID)), 'unsharing takes the access away again');

    // ended + shared session goes to object storage with its frames and metadata
    await A.put('sessions', { ...(await A.get('sessions', SID)), ended_at: '2026-12-11T10:30:00.000Z' });
    await db.flushS3();
    const dir = `activity-log/local/users/${ownerPrefix('alice-sub')}/sessions/${SID}/`;
    const sj = mock.objects.get(`${dir}session.json`);
    ok(sj && mock.objects.has(`${dir}frames/1700000001001.jpg`) && mock.objects.has(`${dir}frames/1700000001002.jpg`) && !mock.objects.has(`${dir}frames/1700000001003.jpg`), 'an ended session is copied to object storage with its kept frames only');
    ok(sj.meta.owner === ownerPrefix('alice-sub') && sj.meta.visibility === 'group' && sj.meta['security-groups'] === 'al-holding-alpha' && sj.meta.region === 'local', `object metadata carries owner, visibility, security groups, region (${JSON.stringify(sj.meta)})`);
    ok(mock.objects.get(`${dir}frames/1700000001001.jpg`).meta.visibility === 'group', 'frames carry the same access metadata');
    ok(mock.log.every((x) => !('x-amz-tagging' in x.headers)) && mock.log.every((x) => !x.code), 'no request carried x-amz-tagging, and every signature verified');
    const env = JSON.parse(sj.body);
    ok(env.owner === 'alice-sub' && env.owner_name === 'Alice' && env.session.name === 'Renamed by audit' && !('access' in env.session) && !('owner' in env.session), 'session.json holds the owner and the clean session');

    // Bob's own ended session, private: synced, and never readable by Alice
    const BSID = '2026-12-11_11-00-00';
    await B.put('sessions', { id: BSID, name: 'Bob private', started_at: '2026-12-11T11:00:00.000Z', ended_at: '2026-12-11T11:05:00.000Z', captures: [] });
    await db.flushS3();
    ok(!(await A.get('sessions', BSID)) && (await A.all('sessions')).every((s) => s.id !== BSID), 'Alice cannot see Bob\'s private session');

    // fresh database restored from object storage
    const fresh = openDb(path.join(TMP, 'fresh.db'), { s3 });
    const h = await fresh.hydrateFromS3();
    ok(h.loaded === 2, `hydrateFromS3 restores durable sessions into a fresh SQLite database (${JSON.stringify(h)})`);
    const FA = fresh.forActor(ALICE), FB = fresh.forActor(BOB), FC = fresh.forActor(CHARLIE);
    const restored = (await FA.all('sessions')).find((s) => s.id === SID);
    ok(restored?.name === 'Renamed by audit' && restored.owner === 'alice-sub' && restored.owner_name === 'Alice' && restored.visibility === 'group' && restored.shared_groups.join() === 'al-holding-alpha' && restored.access === 'owner', 'restored session keeps owner, owner_name, visibility and shared_groups');
    const fr = await FB.get('frames', 1700000001001);
    ok(fr && Buffer.from(await fr.blob.arrayBuffer()).toString() === 'alice-frame-1', 'Bob opens a restored shared frame (fetched from object storage on demand)');
    ok(!(await FC.get('sessions', SID)) && !(await FC.get('frames', 1700000001002)) && !(await FA.get('sessions', BSID)), 'after restore Charlie still sees nothing and Alice still cannot see Bob\'s private session');
    ok((await fresh.hydrateFromS3()).loaded === 0, 'hydrating again keeps what is there (no duplicates)');
    fresh.close();

    // deleting removes the object storage copy
    ok((await rejects(B.del('sessions', SID)))?.status === 403, 'Bob still cannot delete it');
    await A.del('sessions', SID);
    await db.flushS3();
    ok(![...mock.objects.keys()].some((k) => k.startsWith(dir)) && !(await A.get('sessions', SID)), 'the owner deleting a session deletes it from object storage too');
    await ADM.del('sessions', BSID);
    await db.flushS3();
    ok(!(await B.get('sessions', BSID)) && ![...mock.objects.keys()].some((k) => k.includes(BSID)), 'admin can delete any session');

    // a failing object store never breaks the SQLite write
    const broken = openDb(path.join(TMP, 'broken.db'), { s3: createS3Store({ ...s3cfg.s3, secretAccessKey: 'wrong' }, { sleep: async () => {} }) });
    const BA = broken.forActor(ALICE);
    await BA.put('sessions', { id: SID, name: 'Kept locally', ended_at: '2026-12-11T12:00:00.000Z', captures: [] });
    await broken.flushS3();
    ok((await BA.get('sessions', SID))?.name === 'Kept locally', 'when object storage refuses, the session is still saved in SQLite');
    broken.close();
  }
  db.close();

  // ========================================================================= 4. end-to-end web/server.mjs (proxy multi-user + Oracle S3)
  {
    const mock2 = await startMockS3({ accessKey: ACCESS_KEY, secretKey: SECRET_KEY, bucket: BUCKET });
    cleanups.push(() => mock2.close());
    const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
    const data1 = fs.mkdtempSync(path.join(TMP, 'srv1-'));
    const mkCfg = async (dir) => loadConfig({
      AL_DATA: dir, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'info', AI_VISION: '0',
      OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', SECURITY_GROUP_PREFIX: 'al-holding-', OIDC_ADMIN_GROUPS: 'al-admins',
      S3_ENDPOINT: mock2.endpoint, S3_BUCKET: BUCKET, S3_REGION: 'us-ashburn-1', S3_ACCESS_KEY_ID: ACCESS_KEY, S3_SECRET_ACCESS_KEY: SECRET_KEY,
    });
    const logs = [];
    const lg = Object.fromEntries(['debug', 'info', 'warn', 'error', 'log'].map((k) => [k, (m, f) => logs.push([k, m, f])]));
    lg.child = () => lg;
    const srv1 = await startServer(await mkCfg(data1), { log: lg, drainDelayMs: 0 });
    cleanups.push(() => srv1.shutdown('test').catch(() => {}));

    const as = (sub, groups, extra = {}) => ({
      host: `localhost:${srv1.port}`, 'x-sp-viewer': '1',
      'x-forwarded-user': sub, 'x-forwarded-groups': groups, ...extra,
    });
    const ALICE_H = as('alice', 'al-users,All-Staff,al-holding-alpha');
    const BOB_H = as('bob', 'al-users,al-holding-alpha');
    const CHARLIE_H = as('charlie', 'al-users,al-holding-beta');
    const ADMIN_H = as('audit-admin', 'al-users,al-admins');
    const call = async (port, p, opts = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, opts);
      const text = await r.text();
      let j = null; try { j = JSON.parse(text); } catch {}
      return { status: r.status, j, text, headers: r.headers };
    };

    // /readyz checks Oracle S3 headBucket()
    let r = await call(srv1.port, '/readyz');
    ok(r.status === 200 && r.j?.ok === true && r.j?.checks?.s3 === true, 'e2e /readyz: 200 with checks.s3 === true');

    // Settings reports S3 bucket & region (never credentials)
    r = await call(srv1.port, '/api/settings', { headers: ALICE_H });
    ok(r.status === 200 && r.j?.s3?.bucket === BUCKET && r.j?.s3?.region === 'us-ashburn-1' && !r.text.includes(ACCESS_KEY) && !r.text.includes(SECRET_KEY),
      'e2e /api/settings: reports Oracle Object Storage bucket/region with zero secrets');

    // Concurrent Alice & Bob recordings: zero session ID collision, isolated live state, feeds, and frames
    r = await call(srv1.port, '/api/recording', { method: 'POST', headers: { ...ALICE_H, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'start', name: 'Alice Case', screenshots: true }) });
    const r2 = await call(srv1.port, '/api/recording', { method: 'POST', headers: { ...BOB_H, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'start', name: 'Bob Case', screenshots: true }) });
    ok(r.status === 200 && r2.status === 200, 'e2e concurrent recording: Alice and Bob start simultaneously');
    const jpgA = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('ALICE-PIC')]);
    const jpgB = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('BOB-PIC')]);
    await call(srv1.port, '/api/capture', { method: 'POST', headers: { ...ALICE_H, 'content-type': 'image/jpeg', 'x-al-title': 'Alice%20Window' }, body: jpgA });
    await call(srv1.port, '/api/capture', { method: 'POST', headers: { ...BOB_H, 'content-type': 'image/jpeg', 'x-al-title': 'Bob%20Window' }, body: jpgB });
    const stA = (await call(srv1.port, '/api/status', { headers: ALICE_H })).j;
    const stB = (await call(srv1.port, '/api/status', { headers: BOB_H })).j;
    ok(stA.recording && stB.recording && stA.session.id !== stB.session.id, `e2e concurrent recording: distinct session IDs (${stA.session.id} vs ${stB.session.id})`);
    const feedA = (await call(srv1.port, '/api/feed?limit=50', { headers: ALICE_H })).j;
    const feedB = (await call(srv1.port, '/api/feed?limit=50', { headers: BOB_H })).j;
    ok(feedA.some((e) => e.window === 'Alice Window') && !feedA.some((e) => e.window === 'Bob Window')
      && feedB.some((e) => e.window === 'Bob Window') && !feedB.some((e) => e.window === 'Alice Window'), 'e2e /api/feed: strict per-user isolation');

    // Stop both sessions
    await call(srv1.port, '/api/recording', { method: 'POST', headers: { ...ALICE_H, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop' }) });
    await call(srv1.port, '/api/recording', { method: 'POST', headers: { ...BOB_H, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop' }) });
    await new Promise((res) => setTimeout(res, 150));

    const aliceId = stA.session.id, bobId = stB.session.id;
    const aliceSess = (await call(srv1.port, `/api/sessions/${aliceId}`, { headers: ALICE_H })).j;
    const aliceFrame = aliceSess?.captures?.[0]?.frame;
    ok(aliceSess?.access === 'owner' && aliceSess.visibility === 'private' && !!aliceFrame, `e2e private by default: owner sees session and frame (${aliceFrame})`);
    ok((await call(srv1.port, `/api/sessions/${aliceId}`, { headers: BOB_H })).status === 404, 'e2e private session: Bob gets 404 before sharing');
    ok((await call(srv1.port, `/api/frame/${aliceFrame}`, { headers: BOB_H })).status === 404, 'e2e private frame: Bob gets 404 before sharing');

    // Sharing API: Ping group filtering & read-only enforcement
    const sessListA = (await call(srv1.port, '/api/sessions', { headers: ALICE_H })).j;
    ok(JSON.stringify(sessListA?.sharing?.groups) === '["al-holding-alpha"]', `e2e /api/sessions: sharing.groups filters out All-Staff (${JSON.stringify(sessListA?.sharing)})`);
    ok((await call(srv1.port, `/api/sessions/${aliceId}/sharing`, { method: 'POST', headers: { ...ALICE_H, 'content-type': 'application/json' }, body: JSON.stringify({ shared_groups: ['All-Staff'] }) })).status === 403,
      'e2e sharing: sharing with All-Staff is refused (403)');
    r = await call(srv1.port, `/api/sessions/${aliceId}/sharing`, { method: 'POST', headers: { ...ALICE_H, 'content-type': 'application/json' }, body: JSON.stringify({ shared_groups: ['al-holding-alpha'] }) });
    ok(r.status === 200 && r.j?.visibility === 'group' && r.j.shared_groups.join() === 'al-holding-alpha', 'e2e sharing: Alice shares with al-holding-alpha (200)');
    ok(logs.some(([, m, f]) => m === 'session_sharing_updated' && f?.user === 'alice' && f?.session === aliceId), 'e2e audit log: session_sharing_updated recorded');

    // Bob sees shared session read-only, can export & view frame, gets 403 on all mutations
    const bobRead = await call(srv1.port, `/api/sessions/${aliceId}`, { headers: BOB_H });
    ok(bobRead.status === 200 && bobRead.j?.access === 'shared' && bobRead.j?.shared_groups?.includes('al-holding-alpha'), 'e2e shared read: Bob sees Alice\'s session with access "shared"');
    ok((await call(srv1.port, `/api/frame/${aliceFrame}`, { headers: BOB_H })).status === 200, 'e2e shared frame: Bob can view frame of shared session');
    const expJson = await call(srv1.port, `/api/sessions/${aliceId}.json`, { headers: BOB_H });
    ok(expJson.status === 200 && expJson.j && !('owner' in expJson.j) && !('access' in expJson.j) && !('shared_groups' in expJson.j), 'e2e shared export: JSON download strips internal owner/access annotations');
    ok((await call(srv1.port, `/api/sessions/${aliceId}`, { method: 'POST', headers: { ...BOB_H, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Hijacked' }) })).status === 403, 'e2e read-only: Bob cannot rename (403)');
    ok((await call(srv1.port, `/api/sessions/${aliceId}`, { method: 'DELETE', headers: BOB_H })).status === 403, 'e2e read-only: Bob cannot delete (403)');
    ok((await call(srv1.port, `/api/sessions/${aliceId}/sharing`, { method: 'POST', headers: { ...BOB_H, 'content-type': 'application/json' }, body: JSON.stringify({ shared_groups: [] }) })).status === 403, 'e2e read-only: Bob cannot change sharing (403)');
    ok((await call(srv1.port, `/api/sessions/${aliceId}/build`, { method: 'POST', headers: { ...BOB_H, 'content-type': 'application/json' }, body: JSON.stringify({ what: 'all' }) })).status === 403, 'e2e read-only: Bob cannot trigger AI rebuild (403)');
    ok((await call(srv1.port, `/api/sessions/${aliceId}/engagement`, { method: 'POST', headers: { ...BOB_H, 'content-type': 'application/json' }, body: JSON.stringify({ op: 'dismiss', person: 'a', other: 'b' }) })).status === 403, 'e2e read-only: Bob cannot edit engagements (403)');

    // Charlie (different holding group) still gets 404
    ok((await call(srv1.port, `/api/sessions/${aliceId}`, { headers: CHARLIE_H })).status === 404 && (await call(srv1.port, `/api/frame/${aliceFrame}`, { headers: CHARLIE_H })).status === 404,
      'e2e cross-holding isolation: Charlie gets 404 on Alice\'s session and frame');

    // Admin override & admin-only AI settings guard
    ok((await call(srv1.port, '/api/ai', { method: 'POST', headers: { ...ALICE_H, 'content-type': 'application/json' }, body: JSON.stringify({ baseUrl: '' }) })).status === 403,
      'e2e admin guard: non-admin cannot change deployment AI settings (403)');
    ok((await call(srv1.port, '/api/ai', { method: 'POST', headers: { ...ADMIN_H, 'content-type': 'application/json' }, body: JSON.stringify({ baseUrl: '' }) })).status === 200,
      'e2e admin guard: OIDC_ADMIN_GROUPS member can update AI settings (200)');
    ok((await call(srv1.port, `/api/sessions/${bobId}`, { headers: ADMIN_H })).status === 200, 'e2e admin: can inspect Bob\'s private session');

    // Graceful shutdown flushes S3, then fresh server on empty dataDir hydrates from Oracle S3!
    await srv1.shutdown('test');
    const data2 = fs.mkdtempSync(path.join(TMP, 'srv2-'));
    const srv2 = await startServer(await mkCfg(data2), { log: lg, drainDelayMs: 0 });
    cleanups.push(() => srv2.shutdown('test').catch(() => {}));
    const reReadBob = await call(srv2.port, `/api/sessions/${aliceId}`, { headers: { ...BOB_H, host: `localhost:${srv2.port}` } });
    const reFrameBob = await call(srv2.port, `/api/frame/${aliceFrame}`, { headers: { ...BOB_H, host: `localhost:${srv2.port}` } });
    const reReadCharlie = await call(srv2.port, `/api/sessions/${aliceId}`, { headers: { ...CHARLIE_H, host: `localhost:${srv2.port}` } });
    ok(reReadBob.status === 200 && reReadBob.j?.access === 'shared' && reFrameBob.status === 200 && reReadCharlie.status === 404,
      'e2e restart hydration: fresh container restores sessions, sharing tags, and lazy frames from Oracle S3');
    await srv2.shutdown('test');
  }
} catch (e) {
  failed++;
  console.log(`FAIL  crashed: ${e.stack}`);
} finally {
  for (const c of cleanups.reverse()) { try { await c(); } catch {} }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exitCode = failed ? 1 : 0;
