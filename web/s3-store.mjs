// Durable storage on an S3-compatible object store (Ceph RGW or Oracle Object Storage), per region, with
// client-side encryption into virtual buckets (web/vb-crypto.mjs). Pure Node.js 22 (node:crypto + fetch), no SDK.
//
//   import { createS3Store } from './s3-store.mjs';
//   const s3 = createS3Store(cfg, { log });   // cfg = loadConfig() (uses cfg.s3, cfg.region, cfg.vb.keyring)
//   await s3.headBucket();                    // true when the bucket answers (for /readyz); s3.keysReady() for the active kid
//   await s3.saveSession(ownerSub, session, frames, { vb, ownerName, visibility, sharedGroups });
//
// One SigV4 client (createS3Client) for both providers; what differs lives only in S3_PROVIDERS below. For both:
//   - Requests are AWS Signature Version 4 signed. Every header we send is signed, including each x-amz-meta-*
//     (Oracle answers 403 SignatureDoesNotMatch for unsigned metadata). Metadata keys/values are ASCII.
//   - x-amz-content-sha256 is always the real SHA-256 of the body (never UNSIGNED-PAYLOAD).
//   - Path-style addressing (https://endpoint/<bucket>/<key>) by default; keys are RFC 3986 encoded per segment.
//   - Object tagging (x-amz-tagging) is never sent (Oracle does not support it).
//
// Nothing is uploaded in plaintext: every object (session, frame, later trajectories) is sealed with AES-256-GCM
// under its virtual bucket's data key before upload (envelope "ALVB", see vb-crypto.mjs), sent as
// application/octet-stream with signed x-amz-meta-al-kid / x-amz-meta-al-vb. Who owns a session and who it is shared
// with live only inside the encrypted envelope. An object that does not decrypt (unknown kid, tampered, copied to
// another key or vb) is logged loudly (no content) and skipped: never served, never a crash.
//
// Key layout (no raw user ids, group names, slashes or ".." from user data ever reach a key):
//   <prefix>/<region>/vb/<vbId>/<owner>/sessions/<sessionId>/session.alvb
//   <prefix>/<region>/vb/<vbId>/<owner>/sessions/<sessionId>/frames/<frameId>.alvb
// where <vbId> is personal | g-<16 hex> | training, <owner> = ownerPrefix(sub) = "<slug>-<12 hex of sha256(sub)>".
// Start-up reads (loadAllSessions, the legacy migration's look for earlier copies) walk this layout one level at a time
// (ListObjectsV2 with delimiter "/"): vb ids, then owners, then session folders, then each session.alvb by its key. So
// the training vb (millions of frames and trajectories) and the sessions' frames are never listed at start-up.
// The v0.1.0 plaintext layout (<prefix>/<region>/users/<owner>/sessions/<id>/session.json + frames/<f>.jpg) is only
// read by migrateLegacy(), which moves it into the encrypted layout once (verified, then the old object is deleted).
import crypto from 'node:crypto';
import { createLogger } from './logger.mjs';
import { isVbId, envelopeKid, TRAINING_VB, PERSONAL_VB } from './vb-crypto.mjs';

export const ENVELOPE_FORMAT = 'activity-log-vb/1';           // the JSON inside a sealed session.alvb
export const LEGACY_ENVELOPE_FORMAT = 'activity-log-s3/1';    // v0.1.0 plaintext session.json (migration only)
export const RETRY_STATUS = Object.freeze([429, 500, 502, 503, 504]);
const MAX_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 10_000;
const MAX_LIST_PAGES = 10_000;
const MAX_META_BYTES = 2048;                          // S3's limit for all user metadata together
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const META_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;
const META_VALUE = /^[\x20-\x7e]*$/;
const EMPTY_SHA256 = crypto.createHash('sha256').update('').digest('hex');
const OWNER_SEG = /^[a-z0-9-]{1,64}$/;                 // ownerPrefix(); "_system" and anything else are not owners
const COPY_FRAME_RE = /^frames\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.alvb$/;
const LEGACY_SESSION_RE = /^([a-z0-9-]+)\/sessions\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/session\.json$/;
const LEGACY_FRAME_RE = /\/frames\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\.jpg$/;

// ---------------------------------------------------------------- provider profiles (the ONLY place they differ)
//   label            what operators and Settings call it
//   pathStyle        default addressing (both: path style; S3_FORCE_PATH_STYLE=0 switches to virtual-hosted)
//   tagging          object tagging may be sent (never: Oracle rejects it; Ceph would accept it, we don't need it)
//   metaHeaders      response header prefixes user metadata comes back under (Oracle: opc-meta-*, also x-amz-meta-*)
//   defaultRegion    the SigV4 region when S3_REGION is unset (Oracle: an OCI region id; Ceph: the zonegroup "default")
export const S3_PROVIDERS = Object.freeze({
  oracle: Object.freeze({ label: 'Oracle Object Storage', pathStyle: true, tagging: false, metaHeaders: Object.freeze(['x-amz-meta-', 'opc-meta-']), defaultRegion: 'us-ashburn-1' }),
  ceph: Object.freeze({ label: 'Ceph RGW', pathStyle: true, tagging: false, metaHeaders: Object.freeze(['x-amz-meta-']), defaultRegion: 'default' }),
});
export const providerOf = (name) => S3_PROVIDERS[name ?? 'oracle'] ?? null;

export class S3Error extends Error {
  constructor(message, { status = 0, code = '' } = {}) {
    super(message);
    this.name = 'S3Error';
    this.status = status;
    this.code = code;
  }
}

// ---------------------------------------------------------------- SigV4
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hmac = (key, s) => crypto.createHmac('sha256', key).update(s, 'utf8').digest();
// RFC 3986: everything except unreserved characters (A-Z a-z 0-9 - . _ ~) percent-encoded, UTF-8.
export const rfc3986 = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const amzDate = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

// Sign a request with AWS Signature Version 4. `url` is the full request URL (path already RFC 3986 encoded,
// as built by this module); `headers` are the headers to send (all of them are signed). Returns a new header
// object including host, x-amz-date, x-amz-content-sha256 and authorization.
export function signS3Request({ method, url, headers = {}, payloadHash, accessKeyId, secretAccessKey, region, service = 's3', now = new Date() }) {
  const u = url instanceof URL ? url : new URL(url);
  const date = amzDate(now), day = date.slice(0, 8);
  const h = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined && v !== null) h[k.toLowerCase()] = String(v);
  if ('x-amz-tagging' in h) throw new S3Error('x-amz-tagging is never sent (Oracle Object Storage does not support object tagging)');
  h.host = u.host;
  h['x-amz-date'] = date;
  h['x-amz-content-sha256'] = payloadHash ?? EMPTY_SHA256;
  delete h.authorization;
  const names = Object.keys(h).sort();
  const canonicalHeaders = names.map((n) => `${n}:${h[n].trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const query = [...u.searchParams].map(([k, v]) => [rfc3986(k), rfc3986(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join('&');
  const canonicalRequest = [method.toUpperCase(), u.pathname || '/', query, canonicalHeaders, signedHeaders, h['x-amz-content-sha256']].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', date, scope, sha256Hex(canonicalRequest)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(stringToSign, 'utf8').digest('hex');
  h.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return h;
}

// ---------------------------------------------------------------- keys
// A deterministic, safe key segment for a user: readable slug + 12 hex of SHA-256(sub). Never contains "/" or "..".
export function ownerPrefix(ownerSub) {
  if (typeof ownerSub !== 'string' || !ownerSub) throw new TypeError('owner is required');
  const slug = ownerSub.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '') || 'user';
  return `${slug}-${sha256Hex(ownerSub).slice(0, 12)}`;
}
const safeId = (what, id) => {
  const s = typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? String(id) : id;
  if (typeof s !== 'string' || !SAFE_ID.test(s)) throw new TypeError(`invalid ${what} id`);
  return s;
};
const needVb = (vb) => { if (!isVbId(vb)) throw new TypeError('a valid virtual bucket id is required'); return vb; };
// Holding groups as one ASCII value: each group percent-encoded, sorted, comma-joined, capped. (No longer sent as
// object metadata, which carries no group names; kept for callers that need an ASCII-safe group list.)
export function encodeGroups(groups, max = 1024) {
  const enc = [...new Set((groups ?? []).filter((g) => typeof g === 'string' && g))].sort().map(rfc3986);
  let out = '';
  for (const g of enc) { const next = out ? `${out},${g}` : g; if (next.length > max) break; out = next; }
  return out;
}
export const decodeGroups = (v) => String(v ?? '').split(',').filter(Boolean).map((g) => { try { return decodeURIComponent(g); } catch { return null; } }).filter(Boolean);

// ---------------------------------------------------------------- tiny XML reader (ListObjectsV2 / errors only)
const XML_ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unxml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e) => (e[0] === '#'
  ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : XML_ENTITY[e.toLowerCase()]));
const tags = (xml, name) => [...xml.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, 'g'))].map((m) => unxml(m[1]));
const tag = (xml, name) => tags(xml, name)[0];

// ---------------------------------------------------------------- the signed client (raw objects)
// `s` is the s3 settings ({ endpoint, bucket, region, accessKeyId, secretAccessKey, forcePathStyle, provider }) or a
// loaded config. Options: log, fetch, sleep(ms), timeoutMs (per attempt), retryBaseMs, now().
// The raw client moves bytes as given: the store below only ever hands it sealed envelopes (and reads the legacy
// plaintext layout once, to migrate it).
export function createS3Client(cfgOrS3, { log, fetch: fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), timeoutMs = 30_000, retryBaseMs = 250, now = () => new Date() } = {}) {
  const s = cfgOrS3?.s3 ?? cfgOrS3;
  if (!s?.endpoint || !s.bucket || !s.accessKeyId || !s.secretAccessKey) throw new TypeError('S3 storage needs endpoint, bucket and credentials');
  const providerName = s.provider ?? 'oracle';
  const profile = providerOf(providerName);
  if (!profile) throw new TypeError('S3 provider must be ceph or oracle');
  const logger = log ?? createLogger({ level: 'warn' });
  const region = s.region || profile.defaultRegion;
  const endpoint = new URL(s.endpoint);
  const pathStyle = s.forcePathStyle ?? profile.pathStyle;

  const urlFor = (key = '', query = null) => {
    const encKey = key ? key.split('/').map(rfc3986).join('/') : '';
    const u = pathStyle !== false
      ? new URL(`${endpoint.origin}/${rfc3986(s.bucket)}${key ? `/${encKey}` : ''}`)
      : new URL(`${endpoint.protocol}//${s.bucket}.${endpoint.host}/${encKey}`);
    if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) u.searchParams.append(k, String(v));
    return u;
  };
  const retryWait = (res, attempt) => {
    const ra = res?.headers?.get?.('retry-after');
    if (ra) {
      const secs = /^\d+$/.test(ra) ? Number(ra) * 1000 : Date.parse(ra) - Date.now();
      if (Number.isFinite(secs)) return Math.max(0, Math.min(MAX_RETRY_WAIT_MS, secs));
    }
    return Math.min(MAX_RETRY_WAIT_MS, retryBaseMs * 2 ** attempt + Math.floor(Math.random() * retryBaseMs));
  };

  // One signed request with bounded retries. Returns the Response (any status); throws S3Error on network failure.
  async function send(method, key, { query = null, body = null, headers = {} } = {}) {
    const url = urlFor(key, query);
    const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(body);
    const payloadHash = payload ? sha256Hex(payload) : EMPTY_SHA256;
    if (!profile.tagging && Object.keys(headers).some((h) => h.toLowerCase() === 'x-amz-tagging')) throw new S3Error('x-amz-tagging is never sent');
    for (let attempt = 0; ; attempt++) {
      const signed = signS3Request({ method, url, headers, payloadHash, accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey, region, now: now() });
      delete signed.host;                                          // fetch sets Host from the URL (same value)
      let res = null, netErr = null;
      try { res = await fetchImpl(url, { method, headers: signed, body: payload, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }); } catch (e) { netErr = e; }
      const retryable = netErr || RETRY_STATUS.includes(res.status);
      if (!retryable || attempt >= MAX_RETRIES) {
        if (netErr) throw new S3Error(`S3 ${method} failed: ${netErr.name === 'TimeoutError' ? 'timed out' : 'network error'}`, { code: netErr.name || 'NetworkError' });
        return res;
      }
      const wait = retryWait(res, attempt);
      logger.warn('object storage request will be retried', { method, status: res?.status ?? 0, attempt: attempt + 1, wait_ms: wait });
      await res?.body?.cancel?.().catch(() => {});
      await sleep(wait);
    }
  }
  const fail = async (res, what) => {
    const text = await res.text().catch(() => '');
    const code = tag(text, 'Code') ?? '';
    return new S3Error(`S3 ${what} failed: ${res.status}${code ? ` ${code}` : ''}`, { status: res.status, code });
  };
  const metaHeaders = (metadata = {}) => {
    const h = {};
    let bytes = 0;
    for (const [k0, v0] of Object.entries(metadata)) {
      const k = String(k0).toLowerCase().replace(/^x-amz-meta-/, ''), v = String(v0 ?? '');
      if (!META_KEY.test(k)) throw new TypeError(`metadata key "${k.slice(0, 40)}" must be lowercase letters, digits and "-"`);
      if (!META_VALUE.test(v)) throw new TypeError(`metadata "${k}" must be printable ASCII`);
      bytes += k.length + v.length;
      h[`x-amz-meta-${k}`] = v;
    }
    if (bytes > MAX_META_BYTES) throw new TypeError(`metadata is over ${MAX_META_BYTES} bytes`);
    return h;
  };

  async function headBucket() {
    try {
      const res = await send('HEAD', '');
      await res.body?.cancel?.().catch(() => {});
      if (!res.ok) logger.warn('object storage bucket check failed', { status: res.status });
      return res.ok;
    } catch (e) { logger.warn('object storage bucket check failed', { err: e.message }); return false; }
  }
  async function putObject(key, body, { contentType = 'application/octet-stream', metadata = {} } = {}) {
    const res = await send('PUT', key, { body, headers: { 'content-type': contentType, ...metaHeaders(metadata) } });
    if (!res.ok) throw await fail(res, 'PUT');
    await res.body?.cancel?.().catch(() => {});
  }
  async function getObject(key) {
    const res = await send('GET', key);
    if (res.status === 404) { await res.body?.cancel?.().catch(() => {}); return null; }
    if (!res.ok) throw await fail(res, 'GET');
    const metadata = {};
    for (const [k, v] of res.headers) {
      const lk = k.toLowerCase(), pre = profile.metaHeaders.find((p) => lk.startsWith(p));
      if (pre && lk.length > pre.length && !(lk.slice(pre.length) in metadata)) metadata[lk.slice(pre.length)] = v;
    }
    return { body: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? '', metadata };
  }
  async function deleteObject(key) {
    const res = await send('DELETE', key);
    if (!res.ok && res.status !== 404) throw await fail(res, 'DELETE');
    await res.body?.cancel?.().catch(() => {});
  }
  // [{ key, lastModified }] under a prefix; lastModified is ms since the epoch (NaN when the answer has none)
  async function listEntries(listPrefix) {
    const out = [];
    let token;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = await send('GET', '', { query: { 'list-type': 2, prefix: listPrefix, 'continuation-token': token } });
      if (!res.ok) throw await fail(res, 'LIST');
      const xml = await res.text();
      for (const c of xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? []) {
        const k = tag(c, 'Key');
        if (k !== undefined) out.push({ key: k, lastModified: Date.parse(tag(c, 'LastModified') ?? '') });
      }
      const truncated = tag(xml, 'IsTruncated') === 'true';
      token = tag(xml, 'NextContinuationToken');
      if (!truncated || !token) return out;
    }
    throw new S3Error('S3 LIST failed: too many pages');
  }
  const listObjects = async (listPrefix) => (await listEntries(listPrefix)).map((e) => e.key);
  // One level under a prefix (ListObjectsV2, delimiter "/"): { prefixes: ['<prefix><name>/', …] sorted, keys: [the
  // objects right there] }. What is deeper is never listed. (A server that ignored the delimiter would still be read
  // right: its deeper keys are folded into their first-level folder here, only less cheaply.)
  async function listLevel(listPrefix) {
    const prefixes = new Set(), keys = [];
    let token;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = await send('GET', '', { query: { 'list-type': 2, prefix: listPrefix, delimiter: '/', 'continuation-token': token } });
      if (!res.ok) throw await fail(res, 'LIST');
      const xml = await res.text();
      for (const c of xml.match(/<CommonPrefixes>[\s\S]*?<\/CommonPrefixes>/g) ?? []) {
        const p = tag(c, 'Prefix');
        if (p !== undefined && p.startsWith(listPrefix) && p.length > listPrefix.length && p.endsWith('/')) prefixes.add(p);
      }
      for (const c of xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? []) {
        const k = tag(c, 'Key');
        if (k === undefined || !k.startsWith(listPrefix)) continue;
        const slash = k.indexOf('/', listPrefix.length);
        if (slash >= 0) prefixes.add(k.slice(0, slash + 1)); else keys.push(k);
      }
      const truncated = tag(xml, 'IsTruncated') === 'true';
      token = tag(xml, 'NextContinuationToken');
      if (!truncated || !token) return { prefixes: [...prefixes].sort(), keys };
    }
    throw new S3Error('S3 LIST failed: too many pages');
  }
  return Object.freeze({ headBucket, putObject, getObject, deleteObject, listObjects, listEntries, listLevel, provider: providerName, label: profile.label, region });
}

// ---------------------------------------------------------------- the encrypted, virtual-bucket store
// `cfg` is the loaded config ({ s3, region, vb: { keyring } }) or the s3 settings with `keyring` in the options.
// Refuses to start without a keyring: there is no plaintext upload path.
export function createS3Store(cfg, { keyring = cfg?.vb?.keyring, log, ...clientOpts } = {}) {
  if (!keyring || typeof keyring.seal !== 'function' || typeof keyring.open !== 'function') throw new TypeError('S3 storage needs the virtual-bucket keys (VB_MASTER_KEYS + VB_ACTIVE_KID): nothing is uploaded unencrypted');
  const s = cfg?.s3 ?? cfg;
  const logger = log ?? createLogger({ level: 'warn' });
  const client = createS3Client(s, { log: logger, ...clientOpts });
  const now = clientOpts.now ?? (() => new Date());
  const keyRegion = safeId('region', String(s.keyRegion ?? cfg?.region ?? 'local'));
  const prefix = String(s.prefix ?? 'activity-log').replace(/^\/+|\/+$/g, '');
  const vbsRoot = `${prefix}/${keyRegion}/vb/`;
  const legacyRoot = `${prefix}/${keyRegion}/users/`;
  const vbRoot = (vb) => `${vbsRoot}${needVb(vb)}/`;

  // ---- sealed objects (any vb, including training): the key must lie inside its own vb
  async function putSealed(vb, key, plaintext, { contentType = 'application/octet-stream' } = {}) {
    if (typeof key !== 'string' || !key.startsWith(vbRoot(vb)) || key.split('/').some((seg) => !seg || seg === '.' || seg === '..')) throw new TypeError('the object key must lie inside its virtual bucket');
    const body = keyring.seal({ vbId: vb, key, plaintext });
    await client.putObject(key, body, { contentType, metadata: { 'al-kid': keyring.activeKid, 'al-vb': vb } });
  }
  // { status: 'missing' } | { status: 'ok', body, kid } | { status: 'bad', reason, kid }; 'bad' is logged loudly (no content).
  async function readSealed(vb, key, { quiet = false } = {}) {
    needVb(vb);
    const obj = await client.getObject(key);
    if (!obj) return { status: 'missing' };
    const kid = envelopeKid(obj.body);
    try {
      return { status: 'ok', body: keyring.open({ vbId: vb, key, data: obj.body }), kid };
    } catch (e) {
      const reason = e?.code ?? 'error';
      if (!quiet) logger.error('object storage object could not be decrypted: skipped, never served', { vb, key, kid: kid ?? undefined, reason });
      return { status: 'bad', reason, kid };
    }
  }
  async function getSealed(vb, key) { const r = await readSealed(vb, key); return r.status === 'ok' ? r : null; }
  const listVb = (vb, sub = '') => client.listObjects(`${vbRoot(vb)}${sub}`);
  const deleteKey = (key) => {
    if (typeof key !== 'string' || !key.startsWith(vbsRoot)) throw new TypeError('only virtual-bucket objects are deleted here');
    return client.deleteObject(key);
  };

  // ---- sessions
  const sessionDir = (vb, ownerSub, sessionId) => `${vbRoot(vb)}${ownerPrefix(ownerSub)}/sessions/${safeId('session', sessionId)}/`;
  const sessionKey = (vb, ownerSub, sessionId) => `${sessionDir(vb, ownerSub, sessionId)}session.alvb`;
  const frameKey = (vb, ownerSub, sessionId, frameId) => `${sessionDir(vb, ownerSub, sessionId)}frames/${safeId('frame', frameId)}.alvb`;
  const toBuffer = async (f) => {
    const v = f?.blob ?? f?.body ?? f;
    if (Buffer.isBuffer(v)) return v;
    if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    if (v && typeof v.arrayBuffer === 'function') return Buffer.from(await v.arrayBuffer());
    throw new TypeError('frame data must be a Buffer, Uint8Array or Blob');
  };
  const envelopeOf = (vb, ownerSub, session, { ownerName = '', visibility = 'private', sharedGroups = [] } = {}) => {
    const vis = visibility === 'group' ? 'group' : 'private';
    return { format: ENVELOPE_FORMAT, vb, owner: ownerSub, owner_name: String(ownerName ?? ''), visibility: vis,
      shared_groups: vis === 'group' ? [...new Set(sharedGroups)].sort() : [], saved_at: now().toISOString(), session };
  };

  // Seal and upload a session's frames (only those not already stored, unless refreshFrames) and then its session.alvb:
  // once session.alvb is there, its frames are too. `frames` maps frame id -> Blob | Buffer | { blob, type }.
  async function saveSession(ownerSub, session, frames = new Map(), { vb, ownerName = '', visibility = 'private', sharedGroups = [], refreshFrames = false } = {}) {
    needVb(vb);
    if (vb === TRAINING_VB) throw new TypeError('sessions never go to the training virtual bucket');
    const sid = safeId('session', session?.id);
    const entries = frames instanceof Map ? [...frames] : Object.entries(frames ?? {});
    if (entries.length) {
      const have = refreshFrames ? new Set() : new Set(await client.listObjects(`${sessionDir(vb, ownerSub, sid)}frames/`));
      for (const [fid, f] of entries) {
        const key = frameKey(vb, ownerSub, sid, fid);
        if (have.has(key)) continue;
        await putSealed(vb, key, await toBuffer(f));
      }
    }
    const env = envelopeOf(vb, ownerSub, session, { ownerName, visibility, sharedGroups });
    await putSealed(vb, sessionKey(vb, ownerSub, sid), Buffer.from(JSON.stringify(env)));
  }
  const envelopeOk = (env, vb, ownerSeg, sid) => env?.format === ENVELOPE_FORMAT && env.vb === vb && typeof env.owner === 'string' && env.owner && env.owner.length <= 512
    && ownerPrefix(env.owner) === ownerSeg && env.session?.id === sid && ['private', 'group'].includes(env.visibility)
    && Array.isArray(env.shared_groups) && env.shared_groups.every((g) => typeof g === 'string');
  // The vbs sessions live in (every vb id under <prefix>/<region>/vb/ but training), one listing level: nothing inside
  // a vb is listed here.
  async function sessionVbs() {
    const { prefixes } = await client.listLevel(vbsRoot);
    return prefixes.map((p) => p.slice(vbsRoot.length, -1)).filter((vb) => isVbId(vb) && vb !== TRAINING_VB);
  }
  // A vb's session folders [{ ownerSeg, sid, dir }]: its owner folders, then each one's sessions/ folder, one level
  // each (a session's frames are below its folder and never listed; _system is not an owner).
  async function sessionDirs(vb) {
    const root = vbRoot(vb), out = [];
    for (const ownerDir of (await client.listLevel(root)).prefixes) {
      const ownerSeg = ownerDir.slice(root.length, -1);
      if (!OWNER_SEG.test(ownerSeg)) continue;
      const sessions = `${ownerDir}sessions/`;
      for (const dir of (await client.listLevel(sessions)).prefixes) {
        const sid = dir.slice(sessions.length, -1);
        if (SAFE_ID.test(sid)) out.push({ ownerSeg, sid, dir });
      }
    }
    return out;
  }
  // Every session in every vb of this region: [{ vb, owner, owner_name, visibility, shared_groups, session, frameIds }].
  // Objects that don't decrypt or don't match their own key (vb, owner segment, session id) are skipped (logged).
  // A session folder without a session.alvb (frames of an upload cut short) has nothing to restore.
  async function loadAllSessions() {
    const out = [];
    for (const vb of await sessionVbs()) {
      for (const { ownerSeg, sid, dir } of await sessionDirs(vb)) {
        const key = `${dir}session.alvb`;
        try {
          const got = await getSealed(vb, key);
          if (!got) continue;
          const env = JSON.parse(got.body.toString('utf8'));
          if (!envelopeOk(env, vb, ownerSeg, sid)) { logger.error('object storage session skipped: it does not match its key', { vb, key }); continue; }
          const frameIds = [...new Set((env.session.captures ?? []).map((c) => c?.frame).filter((f) => f !== undefined && f !== null))];
          out.push({ vb, owner: env.owner, owner_name: typeof env.owner_name === 'string' ? env.owner_name : '', visibility: env.visibility,
            shared_groups: env.visibility === 'group' ? env.shared_groups : [], session: env.session, frameIds });
        } catch (e) { logger.warn('object storage session skipped: unreadable', { vb, key, err: e.message }); }
      }
    }
    return out;
  }
  // A frame's bytes ({ body, contentType }), or null when missing or not decryptable.
  async function loadFrame(ownerSub, sessionId, frameId, { vb } = {}) {
    const got = await getSealed(vb, frameKey(vb, ownerSub, sessionId, frameId));
    return got ? { body: got.body, contentType: 'image/jpeg', kid: got.kid } : null;
  }
  // Remove a session's frames, anything else under its folder, then its session.alvb.
  async function deleteSession(ownerSub, sessionId, frameIds = [], { vb } = {}) {
    const dir = sessionDir(vb, ownerSub, sessionId), last = sessionKey(vb, ownerSub, sessionId);
    const keys = new Set(frameIds.map((f) => { try { return frameKey(vb, ownerSub, sessionId, f); } catch { return null; } }).filter(Boolean));
    for (const k of await client.listObjects(dir)) if (k.startsWith(dir)) keys.add(k);
    keys.delete(last);
    for (const k of keys) await client.deleteObject(k);
    await client.deleteObject(last);
  }

  // ---- training telemetry (web/trajectory.mjs): the `training` vb, never read as sessions
  //   <prefix>/<region>/vb/training/trajectories/<session id>.jsonl.gz.alvb   one gzip'd JSONL trajectory per recording
  //   <prefix>/<region>/vb/training/frames/<frame id>.jpg.alvb                 the frames it refers to
  const TRAINING_KINDS = { trajectory: ['trajectories/', '.jsonl.gz.alvb', 'application/gzip'], frame: ['frames/', '.jpg.alvb', 'image/jpeg'] };
  const trainingKey = (kind, id) => {
    const k = TRAINING_KINDS[kind];
    if (!k) throw new TypeError('unknown training object kind');
    return `${vbRoot(TRAINING_VB)}${k[0]}${safeId(kind, id)}${k[1]}`;
  };
  const putTraining = (kind, id, body) => putSealed(TRAINING_VB, trainingKey(kind, id), body, { contentType: TRAINING_KINDS[kind][2] });
  async function getTraining(kind, id) { const r = await getSealed(TRAINING_VB, trainingKey(kind, id)); return r ? r.body : null; }
  const deleteTraining = (kind, id) => client.deleteObject(trainingKey(kind, id));
  // [{ id, lastModified (ms) }] of one kind (retention of objects the local store no longer knows)
  async function listTraining(kind) {
    const k = TRAINING_KINDS[kind];
    if (!k) throw new TypeError('unknown training object kind');
    const dir = `${vbRoot(TRAINING_VB)}${k[0]}`, out = [];
    for (const e of await client.listEntries(dir)) {
      const name = e.key.slice(dir.length);
      if (!name.endsWith(k[1])) continue;
      const raw = name.slice(0, -k[1].length);
      if (!SAFE_ID.test(raw)) continue;
      out.push({ id: kind === 'frame' && /^\d{1,17}$/.test(raw) ? Number(raw) : raw, lastModified: e.lastModified });
    }
    return out;
  }

  // ---- small sealed system records (the one-time migration marker): <vb root of personal>/_system/<name>.alvb.
  // "_system" can't be an owner segment (ownerPrefix is [a-z0-9-]) and isn't a session key, so no listing reads it as one.
  const markerKey = (name) => {
    if (typeof name !== 'string' || !/^[a-z0-9-]{1,64}$/.test(name)) throw new TypeError('invalid marker name');
    return `${vbRoot(PERSONAL_VB)}_system/${name}.alvb`;
  };
  // null = none; the stored object; or { unreadable: true } when it is there but doesn't open with the loaded keys
  async function readMarker(name) {
    const r = await readSealed(PERSONAL_VB, markerKey(name));
    if (r.status === 'missing') return null;
    if (r.status !== 'ok') return { unreadable: true };
    try { const v = JSON.parse(r.body.toString('utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : { unreadable: true }; } catch { return { unreadable: true }; }
  }
  const writeMarker = (name, value) => putSealed(PERSONAL_VB, markerKey(name), Buffer.from(JSON.stringify(value)), { contentType: 'application/json' });

  // ---- migration of the v0.1.0 plaintext layout (run once: sqlite-db.mjs migrateLegacyS3 keeps the done marker)
  // Anyone who can write to the bucket can write a plaintext object, so a legacy object is never trusted for ACCESS:
  //   planFor({ owner, sessionId }) -> { vb, visibility, sharedGroups } from the local store (a session it already
  //   has), or null: then the session is migrated private, with no groups, into the vb its earlier encrypted copies
  //   are in (a partial earlier run; else personal), and a warning says its owner must re-share it if it claimed to
  //   be shared. Its owner must still match the owner segment of its key.
  //   notAfter (ms): legacy objects modified after it (written since the migration first started, so not from
  //   before the upgrade) are left alone and counted as `newer`.
  // Per session: frames first, then session.alvb; a new object is written only where there is none ('missing'), read
  // back and compared before the old one is deleted; session.json goes last. A readable encrypted copy already there
  // (a partial earlier run, or newer edits) is kept; one that is there but doesn't open (unknown or retired kid,
  // tampered) is never overwritten: the session counts as failed and its legacy objects stay (logged, no content).
  // Returns { sessions, frames, skipped, failed, newer, reshare }.
  async function migrateLegacy({ planFor = () => null, notAfter = null } = {}) {
    const counts = { sessions: 0, frames: 0, skipped: 0, failed: 0, newer: 0, reshare: 0 };
    const legacy = await client.listEntries(legacyRoot);
    const cutoff = Number.isFinite(notAfter) ? notAfter : null;
    const tooNew = (e) => cutoff !== null && !(e.lastModified <= cutoff);          // unknown age counts as too new
    class KeepLegacy extends Error {}
    const writeVerified = async (vb, key, plaintext) => {
      const have = await readSealed(vb, key, { quiet: true });
      if (have.status === 'ok') return false;                                   // already migrated: keep it
      if (have.status !== 'missing') {
        logger.error('legacy object storage object not migrated: an encrypted copy is there but cannot be read (both are kept)', { vb, key, kid: have.kid ?? undefined, reason: have.reason });
        throw new KeepLegacy('an encrypted copy is there but cannot be read');
      }
      await putSealed(vb, key, plaintext);
      const back = await readSealed(vb, key);
      if (back.status !== 'ok' || !back.body.equals(plaintext)) throw new S3Error('the migrated object did not read back intact');
      return true;
    };
    // the vb an earlier (partial) run already put this owner's session in, from the encrypted copies there: in each
    // session vb (one listing level; never the training vb), only this one session's folder is listed
    let vbs = null;
    async function vbOfCopies(ownerSeg, sid) {
      vbs ??= await sessionVbs();
      const byVb = new Map();
      for (const vb of vbs) {
        const dir = `${vbRoot(vb)}${ownerSeg}/sessions/${sid}/`;
        const c = { session: null, keys: [] };
        for (const key of await client.listObjects(dir)) {
          const rest = key.slice(dir.length);
          if (rest === 'session.alvb') c.session = key; else if (COPY_FRAME_RE.test(rest)) c.keys.push(key);
        }
        if (c.session || c.keys.length) byVb.set(vb, c);
      }
      if (!byVb.size) return null;
      const ranked = [...byVb.entries()].sort(([va, a], [vb2, b]) => (!!b.session - !!a.session) || (b.keys.length - a.keys.length) || (va < vb2 ? -1 : 1));
      for (const [vb, c] of ranked) if ((await readSealed(vb, c.session ?? c.keys[0], { quiet: true })).status === 'ok') return vb;
      return null;                                     // only copies that don't open: nothing to follow
    }
    for (const entry of legacy) {
      const key = entry.key;
      const m = key.slice(legacyRoot.length).match(LEGACY_SESSION_RE);
      if (!m) continue;
      if (tooNew(entry)) { counts.newer++; logger.warn('legacy object storage session not migrated: written after the migration started (not from before the upgrade)', { key }); continue; }
      try {
        const obj = await client.getObject(key);
        if (!obj) continue;
        let env = null; try { env = JSON.parse(obj.body.toString('utf8')); } catch { /* not JSON */ }
        const valid = env?.format === LEGACY_ENVELOPE_FORMAT && typeof env.owner === 'string' && env.owner && env.owner.length <= 512
          && ownerPrefix(env.owner) === m[1] && env.session?.id === m[2] && env.session && typeof env.session === 'object' && !Array.isArray(env.session);
        if (!valid) { counts.skipped++; logger.warn('legacy object storage session not migrated: it does not match its key', { key }); continue; }
        const plan = await planFor({ owner: env.owner, sessionId: m[2] });
        let vb, visibility = 'private', sharedGroups = [];
        if (plan && isVbId(plan.vb) && plan.vb !== TRAINING_VB) {
          vb = plan.vb;
          const groups = Array.isArray(plan.sharedGroups) ? plan.sharedGroups.filter((g) => typeof g === 'string' && g) : [];
          if (plan.visibility === 'group' && groups.length) { visibility = 'group'; sharedGroups = groups; }
        } else {
          vb = (await vbOfCopies(m[1], m[2])) ?? PERSONAL_VB;
          if (env.visibility === 'group' || (Array.isArray(env.shared_groups) && env.shared_groups.length)) {
            counts.reshare++;
            logger.warn('legacy object storage session migrated private: sharing is never taken from object storage, its owner must re-share it', { session: m[2], key });
          }
        }
        const oldDir = key.slice(0, -'session.json'.length);
        for (const fe of legacy.filter((e) => e.key.startsWith(`${oldDir}frames/`))) {
          const fm = fe.key.match(LEGACY_FRAME_RE);
          if (!fm) continue;
          if (tooNew(fe)) { counts.newer++; logger.warn('legacy object storage frame not migrated: written after the migration started (not from before the upgrade)', { key: fe.key }); continue; }
          const f = await client.getObject(fe.key);
          if (f) { if (await writeVerified(vb, frameKey(vb, env.owner, m[2], fm[1]), f.body)) counts.frames++; }
          await client.deleteObject(fe.key);
        }
        const sealed = envelopeOf(vb, env.owner, env.session, { ownerName: typeof env.owner_name === 'string' ? env.owner_name : '', visibility, sharedGroups });
        await writeVerified(vb, sessionKey(vb, env.owner, m[2]), Buffer.from(JSON.stringify(sealed)));
        await client.deleteObject(key);
        counts.sessions++;
      } catch (e) {
        counts.failed++;
        logger.error('legacy object storage session could not be migrated (left in place, retried at the next start)', { key, err: e instanceof KeepLegacy ? e.message : e?.message });
      }
    }
    if (Object.values(counts).some(Boolean)) logger.info('legacy plaintext objects migrated to encrypted virtual buckets', { ...counts });
    return counts;
  }

  return Object.freeze({
    headBucket: client.headBucket, keysReady: () => keyring.ready(),
    putSealed, getSealed, listVb, deleteKey, vbRoot,
    ownerPrefix, sessionKey, frameKey, saveSession, loadAllSessions, loadFrame, deleteSession, migrateLegacy, readMarker, writeMarker,
    putTraining, getTraining, deleteTraining, listTraining,
    region: keyRegion, provider: client.provider, label: client.label,
  });
}
