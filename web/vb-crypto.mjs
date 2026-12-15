// Virtual buckets: logical + cryptographic separation inside ONE physical S3-compatible bucket (Ceph RGW or Oracle
// Object Storage). Pure Node.js 22 (node:crypto), no dependencies. Used by web/s3-store.mjs and web/sqlite-db.mjs.
//
// Virtual bucket (vb) ids — stable, never derived from anything reversible or user-typed:
//   personal       sessions whose owner has no data-holding security group
//   g-<16 hex>     one per data-holding security group: first 16 hex of SHA-256("activity-log/vb/group/v1" NUL group)
//   training       admin telemetry (trajectories; written from slice 4)
// A session's vb is chosen when it is created (vbForGroups) and never moves.
//
// Data keys (one per vb and master key): HKDF-SHA256(masterKey, salt = "activity-log/vb/v1", info = "<vbId>|<kid>", 32 bytes).
// Master keys come from VB_MASTER_KEYS ("kid:base64(32 bytes),..."); VB_ACTIVE_KID picks the one new objects are
// written with; every listed kid can still be read (rotation). Keys live only inside a keyring's closure: they are
// never returned, logged, serialised or put in an error.
//
// Envelope (every object written to object storage), version 1:
//   "ALVB" (4 bytes) | version 0x01 | kid length (1 byte, 1-32) | kid (ASCII) | nonce (12 random bytes) | ciphertext | GCM tag (16 bytes)
// AES-256-GCM with additional authenticated data
//   AAD = header (everything before the ciphertext) | u16be(len vbId) | vbId | u32be(len objectKey) | objectKey
// so an object copied or moved to another key or another vb fails to decrypt.
import crypto from 'node:crypto';

export const VB_SALT = 'activity-log/vb/v1';
export const VB_MAGIC = 'ALVB';
export const VB_VERSION = 1;
export const PERSONAL_VB = 'personal';
export const TRAINING_VB = 'training';
export const KID_PATTERN = /^[a-z0-9-]{1,32}$/;
export const VB_ID_PATTERN = /^(?:personal|training|g-[0-9a-f]{16})$/;
export const MAX_MASTER_KEYS = 16;
const KEY_BYTES = 32, NONCE_BYTES = 12, TAG_BYTES = 16;
const MAGIC = Buffer.from(VB_MAGIC, 'ascii');
const GROUP_DOMAIN = 'activity-log/vb/group/v1\0';
const MAX_CACHED_DATA_KEYS = 4096;

// A decryption (or sealing) failure. `code`: bad_envelope | unknown_kid | auth_failed | no_active_key. Never key material.
export class VbCryptoError extends Error {
  constructor(code, message = `the object could not be decrypted (${code})`) {
    super(message);
    this.name = 'VbCryptoError';
    this.code = code;
  }
}

export const isVbId = (v) => typeof v === 'string' && VB_ID_PATTERN.test(v);
const needVb = (v) => { if (!isVbId(v)) throw new TypeError('invalid virtual bucket id'); return v; };

// ---------------------------------------------------------------- vb ids and selection
export function groupVbId(group) {
  if (typeof group !== 'string' || !group) throw new TypeError('a security group name is required');
  return `g-${crypto.createHash('sha256').update(GROUP_DOMAIN + group, 'utf8').digest('hex').slice(0, 16)}`;
}

// The vb a new session of an owner with these data-holding groups goes to: personal with none; otherwise the first
// group of `priority` (VB_GROUP_PRIORITY) the owner holds, else the lexicographically first holding group.
export function vbForGroups(holdingGroups, priority = []) {
  const mine = [...new Set((Array.isArray(holdingGroups) ? holdingGroups : []).filter((g) => typeof g === 'string' && g))].sort();
  if (!mine.length) return PERSONAL_VB;
  const held = new Set(mine);
  const pick = (Array.isArray(priority) ? priority : []).find((g) => held.has(g)) ?? mine[0];
  return groupVbId(pick);
}

// ---------------------------------------------------------------- master keys
// Parse VB_MASTER_KEYS. Returns { keys: Map(kid -> Buffer), problems: [...] }. Problems name the entry position or the
// kid (not secret) and never echo key material.
export function parseMasterKeys(text) {
  const keys = new Map(), problems = [];
  const entries = String(text ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!entries.length) problems.push('VB_MASTER_KEYS is empty');
  if (entries.length > MAX_MASTER_KEYS) problems.push(`VB_MASTER_KEYS lists more than ${MAX_MASTER_KEYS} keys`);
  entries.slice(0, MAX_MASTER_KEYS).forEach((entry, i) => {
    const at = `VB_MASTER_KEYS entry ${i + 1}`;
    const colon = entry.indexOf(':');
    if (colon < 0) { problems.push(`${at} must be kid:base64`); return; }
    const kid = entry.slice(0, colon).trim(), b64 = entry.slice(colon + 1).trim();
    if (!KID_PATTERN.test(kid)) { problems.push(`${at}: the kid must be 1-32 characters of a-z, 0-9 and "-"`); return; }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) { problems.push(`${at} (kid "${kid}"): the key must be standard base64 (e.g. openssl rand -base64 32)`); return; }
    const key = Buffer.from(b64, 'base64');
    if (key.length !== KEY_BYTES) { problems.push(`${at} (kid "${kid}"): the key must be base64 of exactly ${KEY_BYTES} bytes (openssl rand -base64 32)`); key.fill(0); return; }
    if (key.every((b) => b === key[0])) { problems.push(`${at} (kid "${kid}"): the key is a placeholder (one repeated byte): use 32 random bytes`); key.fill(0); return; }
    if (keys.has(kid)) { problems.push(`VB_MASTER_KEYS lists kid "${kid}" twice`); key.fill(0); return; }
    keys.set(kid, key);
  });
  return { keys, problems };
}

// HKDF-SHA256(masterKey, VB_SALT, "<vbId>|<kid>") -> 32-byte data key.
export function deriveDataKey(masterKey, vbId, kid) {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== KEY_BYTES) throw new TypeError(`a master key is ${KEY_BYTES} bytes`);
  needVb(vbId);
  if (!KID_PATTERN.test(String(kid))) throw new TypeError('invalid kid');
  return Buffer.from(crypto.hkdfSync('sha256', masterKey, Buffer.from(VB_SALT, 'utf8'), Buffer.from(`${vbId}|${kid}`, 'utf8'), KEY_BYTES));
}

// ---------------------------------------------------------------- envelope
const headerOf = (kid, nonce) => Buffer.concat([MAGIC, Buffer.from([VB_VERSION, kid.length]), Buffer.from(kid, 'ascii'), nonce]);
function aadOf(header, vbId, key) {
  const vb = Buffer.from(vbId, 'utf8'), k = Buffer.from(String(key), 'utf8');
  const lens = Buffer.alloc(6);
  lens.writeUInt16BE(vb.length, 0);
  lens.writeUInt32BE(k.length, 2);
  return Buffer.concat([header, lens.subarray(0, 2), vb, lens.subarray(2), k]);
}
// Parse the header: { kid, header, body } or throws bad_envelope.
function parseEnvelope(data) {
  if (!Buffer.isBuffer(data) || data.length < MAGIC.length + 2 || !data.subarray(0, 4).equals(MAGIC)) throw new VbCryptoError('bad_envelope');
  if (data[4] !== VB_VERSION) throw new VbCryptoError('bad_envelope');
  const kidLen = data[5], hdrLen = 6 + kidLen + NONCE_BYTES;
  if (kidLen < 1 || kidLen > 32 || data.length < hdrLen + TAG_BYTES) throw new VbCryptoError('bad_envelope');
  const kid = data.subarray(6, 6 + kidLen).toString('latin1');
  if (!KID_PATTERN.test(kid)) throw new VbCryptoError('bad_envelope');
  return { kid, header: data.subarray(0, hdrLen), nonce: data.subarray(6 + kidLen, hdrLen), body: data.subarray(hdrLen, data.length - TAG_BYTES), tag: data.subarray(data.length - TAG_BYTES) };
}
// The kid an envelope was written with (from its header only), or null if it isn't one.
export function envelopeKid(data) { try { return parseEnvelope(Buffer.isBuffer(data) ? data : Buffer.from(data ?? '')).kid; } catch { return null; } }

// ---------------------------------------------------------------- keyring
// keys: Map(kid -> 32-byte Buffer) or [[kid, Buffer]] (copied); activeKid: the kid new objects are sealed with.
// A keyring whose active kid isn't loaded is not ready() and refuses to seal (it still opens what it can).
export function createKeyring(keys, activeKid) {
  const masters = new Map();
  for (const [kid, key] of keys instanceof Map ? keys : (keys ?? [])) {
    if (!KID_PATTERN.test(String(kid))) throw new TypeError('invalid kid');
    if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) throw new TypeError(`a master key is ${KEY_BYTES} bytes`);
    masters.set(kid, Buffer.from(key));
  }
  const active = typeof activeKid === 'string' ? activeKid : '';
  const cache = new Map();
  const dataKey = (vbId, kid) => {
    const id = `${vbId}|${kid}`;
    let k = cache.get(id);
    if (!k) {
      if (cache.size >= MAX_CACHED_DATA_KEYS) { for (const v of cache.values()) v.fill(0); cache.clear(); }
      k = deriveDataKey(masters.get(kid), vbId, kid);
      cache.set(id, k);
    }
    return k;
  };
  const ring = {
    activeKid: active,
    kids: Object.freeze([...masters.keys()]),
    ready: () => masters.has(active),
    has: (kid) => masters.has(kid),
    // Encrypt `plaintext` for object `key` in virtual bucket `vbId` with the active key: the envelope (Buffer).
    seal({ vbId, key, plaintext }) {
      needVb(vbId);
      if (typeof key !== 'string' || !key) throw new TypeError('an object key is required');
      if (!masters.has(active)) throw new VbCryptoError('no_active_key', 'no active encryption key is loaded (VB_ACTIVE_KID)');
      const nonce = crypto.randomBytes(NONCE_BYTES);
      const header = headerOf(active, nonce);
      const c = crypto.createCipheriv('aes-256-gcm', dataKey(vbId, active), nonce);
      c.setAAD(aadOf(header, vbId, key));
      const body = Buffer.concat([c.update(Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext ?? '')), c.final()]);
      return Buffer.concat([header, body, c.getAuthTag()]);
    },
    // Decrypt an envelope read from object `key` in `vbId`. Throws VbCryptoError (bad_envelope | unknown_kid | auth_failed).
    open({ vbId, key, data }) {
      needVb(vbId);
      const env = parseEnvelope(data);
      if (!masters.has(env.kid)) throw new VbCryptoError('unknown_kid');
      try {
        const d = crypto.createDecipheriv('aes-256-gcm', dataKey(vbId, env.kid), env.nonce);
        d.setAAD(aadOf(env.header, vbId, key));
        d.setAuthTag(env.tag);
        return Buffer.concat([d.update(env.body), d.final()]);
      } catch { throw new VbCryptoError('auth_failed'); }
    },
    toJSON: () => ({ activeKid: active, kids: [...masters.keys()] }),
    [Symbol.for('nodejs.util.inspect.custom')]: () => `Keyring { activeKid: '${active}', kids: [${[...masters.keys()].map((k) => `'${k}'`).join(', ')}] }`,
    toString: () => '[Keyring]',
  };
  return Object.freeze(ring);
}
