// Durable, per-owner storage on Oracle Cloud Object Storage through its Amazon S3 Compatibility API.
// Pure Node.js 22 (node:crypto + fetch), no dependencies.
//
//   import { createS3Store } from './s3-store.mjs';
//   const s3 = createS3Store(cfg, { log });           // cfg = loadConfig() (uses cfg.s3 + cfg.region), or cfg.s3 itself
//   await s3.headBucket();                            // true when the bucket answers (for /readyz)
//   await s3.saveSession(ownerSub, session, frames, { ownerName, visibility, sharedGroups });
//
// Oracle's S3 API, as this module relies on it:
//   - Requests are AWS Signature Version 4 signed (Customer Secret Keys). Every header we send is signed,
//     including each x-amz-meta-* (Oracle answers 403 SignatureDoesNotMatch for unsigned metadata).
//   - x-amz-content-sha256 is always the real SHA-256 of the body (never UNSIGNED-PAYLOAD).
//   - Path-style addressing (https://endpoint/<bucket>/<key>) by default; keys are RFC 3986 encoded per segment.
//   - Object tagging (x-amz-tagging / PutObjectTagging) is NOT supported by Oracle: it is never sent. Who owns an
//     object and who it is shared with travel as user metadata (x-amz-meta-*, stored by Oracle as opc-meta-*) and,
//     authoritatively, inside session.json.
//
// Key layout (no raw user ids, slashes or ".." from user data ever reach a key):
//   <prefix>/<region>/users/<owner>/sessions/<sessionId>/session.json
//   <prefix>/<region>/users/<owner>/sessions/<sessionId>/frames/<frameId>.jpg
// where <owner> = ownerPrefix(sub) = "<slug>-<first 12 hex of sha256(sub)>" and <region> is the app REGION.
import crypto from 'node:crypto';
import { createLogger } from './logger.mjs';

export const ENVELOPE_FORMAT = 'activity-log-s3/1';
export const RETRY_STATUS = Object.freeze([429, 500, 502, 503, 504]);
const MAX_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 10_000;
const MAX_LIST_PAGES = 10_000;
const MAX_META_BYTES = 2048;                          // S3's limit for all user metadata together
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const META_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;
const META_VALUE = /^[\x20-\x7e]*$/;
const EMPTY_SHA256 = crypto.createHash('sha256').update('').digest('hex');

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
  if ('x-amz-tagging' in h) throw new S3Error('x-amz-tagging is not supported by Oracle Object Storage');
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
// Holding groups as one ASCII metadata value: each group percent-encoded, sorted, comma-joined, capped.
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

// ---------------------------------------------------------------- the client
// `cfg` is the loaded config ({ s3, region }) or the s3 settings themselves.
// Options: log (web/logger.mjs logger), fetch, sleep(ms), timeoutMs (per attempt), retryBaseMs, now().
export function createS3Store(cfg, { log, fetch: fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), timeoutMs = 30_000, retryBaseMs = 250, now = () => new Date() } = {}) {
  const s = cfg?.s3 ?? cfg;
  if (!s?.endpoint || !s.bucket || !s.accessKeyId || !s.secretAccessKey) throw new TypeError('S3 storage needs endpoint, bucket and credentials');
  const logger = log ?? createLogger({ level: 'warn' });
  const region = s.region || 'us-ashburn-1';
  const keyRegion = safeId('region', String(s.keyRegion ?? cfg?.region ?? 'local'));
  const prefix = String(s.prefix ?? 'activity-log').replace(/^\/+|\/+$/g, '');
  const endpoint = new URL(s.endpoint);
  const pathStyle = s.forcePathStyle !== false;
  const usersRoot = `${prefix}/${keyRegion}/users/`;

  const urlFor = (key = '', query = null) => {
    const encKey = key ? key.split('/').map(rfc3986).join('/') : '';
    const u = pathStyle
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

  // ---------------------------------------------------------------- low-level operations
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
      const m = k.toLowerCase().match(/^(?:x-amz-meta-|opc-meta-)(.+)$/);
      if (m && !(m[1] in metadata)) metadata[m[1]] = v;
    }
    return { body: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? '', metadata };
  }
  async function deleteObject(key) {
    const res = await send('DELETE', key);
    if (!res.ok && res.status !== 404) throw await fail(res, 'DELETE');
    await res.body?.cancel?.().catch(() => {});
  }
  async function listObjects(listPrefix) {
    const keys = [];
    let token;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = await send('GET', '', { query: { 'list-type': 2, prefix: listPrefix, 'continuation-token': token } });
      if (!res.ok) throw await fail(res, 'LIST');
      const xml = await res.text();
      for (const c of xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? []) { const k = tag(c, 'Key'); if (k !== undefined) keys.push(k); }
      const truncated = tag(xml, 'IsTruncated') === 'true';
      token = tag(xml, 'NextContinuationToken');
      if (!truncated || !token) return keys;
    }
    throw new S3Error('S3 LIST failed: too many pages');
  }

  // ---------------------------------------------------------------- segregated layout
  const sessionDir = (ownerSub, sessionId) => `${usersRoot}${ownerPrefix(ownerSub)}/sessions/${safeId('session', sessionId)}/`;
  const sessionKey = (ownerSub, sessionId) => `${sessionDir(ownerSub, sessionId)}session.json`;
  const frameKey = (ownerSub, sessionId, frameId) => `${sessionDir(ownerSub, sessionId)}frames/${safeId('frame', frameId)}.jpg`;
  const accessMeta = (ownerSub, { visibility = 'private', sharedGroups = [] } = {}) => ({
    owner: ownerPrefix(ownerSub),
    visibility: visibility === 'group' ? 'group' : 'private',
    'security-groups': encodeGroups(visibility === 'group' ? sharedGroups : []),
    region: keyRegion,
  });
  const toBuffer = async (f) => {
    const v = f?.blob ?? f?.body ?? f;
    if (Buffer.isBuffer(v)) return v;
    if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    if (v && typeof v.arrayBuffer === 'function') return Buffer.from(await v.arrayBuffer());
    throw new TypeError('frame data must be a Buffer, Uint8Array or Blob');
  };

  // Upload a session's frames (only those not already stored, unless refreshFrames) and then its session.json
  // envelope { format, owner, owner_name, visibility, shared_groups, saved_at, session }: once session.json is
  // there, its frames are too. `frames` maps frame id -> Blob | Buffer | { blob, type }.
  async function saveSession(ownerSub, session, frames = new Map(), { ownerName = '', visibility = 'private', sharedGroups = [], refreshFrames = false } = {}) {
    const sid = safeId('session', session?.id);
    const meta = accessMeta(ownerSub, { visibility, sharedGroups });
    const entries = frames instanceof Map ? [...frames] : Object.entries(frames ?? {});
    if (entries.length) {
      const have = refreshFrames ? new Set() : new Set(await listObjects(`${sessionDir(ownerSub, sid)}frames/`));
      for (const [fid, f] of entries) {
        const key = frameKey(ownerSub, sid, fid);
        if (have.has(key)) continue;
        await putObject(key, await toBuffer(f), { contentType: f?.type || f?.blob?.type || 'image/jpeg', metadata: meta });
      }
    }
    const envelope = {
      format: ENVELOPE_FORMAT, owner: ownerSub, owner_name: String(ownerName ?? ''), visibility: meta.visibility,
      shared_groups: meta.visibility === 'group' ? [...new Set(sharedGroups)].sort() : [], saved_at: now().toISOString(), session,
    };
    await putObject(sessionKey(ownerSub, sid), Buffer.from(JSON.stringify(envelope)), { contentType: 'application/json', metadata: meta });
  }
  // Every session.json under this region: [{ owner, owner_name, visibility, shared_groups, session, frameIds }].
  // Objects that don't parse or don't match their own key (owner segment, session id) are skipped with a warning.
  async function loadAllSessions() {
    const out = [];
    for (const key of await listObjects(usersRoot)) {
      const m = key.slice(usersRoot.length).match(/^([a-z0-9-]+)\/sessions\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/session\.json$/);
      if (!m) continue;
      try {
        const obj = await getObject(key);
        if (!obj) continue;
        const env = JSON.parse(obj.body.toString('utf8'));
        const ok = env?.format === ENVELOPE_FORMAT && typeof env.owner === 'string' && env.owner && env.owner.length <= 512
          && ownerPrefix(env.owner) === m[1] && env.session?.id === m[2] && ['private', 'group'].includes(env.visibility)
          && Array.isArray(env.shared_groups) && env.shared_groups.every((g) => typeof g === 'string');
        if (!ok) { logger.warn('object storage session skipped: it does not match its key', { key }); continue; }
        const frameIds = [...new Set((env.session.captures ?? []).map((c) => c?.frame).filter((f) => f !== undefined && f !== null))];
        out.push({ owner: env.owner, owner_name: typeof env.owner_name === 'string' ? env.owner_name : '', visibility: env.visibility,
          shared_groups: env.visibility === 'group' ? env.shared_groups : [], session: env.session, frameIds });
      } catch (e) { logger.warn('object storage session skipped: unreadable', { key, err: e.message }); }
    }
    return out;
  }
  const loadFrame = async (ownerSub, sessionId, frameId) => getObject(frameKey(ownerSub, sessionId, frameId));
  // Remove a session's frames, anything else under its folder, then its session.json.
  async function deleteSession(ownerSub, sessionId, frameIds = []) {
    const dir = sessionDir(ownerSub, sessionId), last = sessionKey(ownerSub, sessionId);
    const keys = new Set(frameIds.map((f) => frameKey(ownerSub, sessionId, f)));
    for (const k of await listObjects(dir)) if (k.startsWith(dir)) keys.add(k);
    keys.delete(last);
    for (const k of keys) await deleteObject(k);
    await deleteObject(last);
  }

  return Object.freeze({
    headBucket, putObject, getObject, deleteObject, listObjects,
    ownerPrefix, sessionKey, frameKey, saveSession, loadAllSessions, loadFrame, deleteSession,
    region: keyRegion,
  });
}
