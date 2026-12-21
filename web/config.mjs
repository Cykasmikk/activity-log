// Validated settings for the web container, read once from the environment. No dependencies.
//
//   import { loadConfig, ConfigError } from './config.mjs';
//   const cfg = loadConfig();          // throws ConfigError listing every problem (never echoing secret values)
//
// With no OIDC_* / REGION variables set this gives exactly what web/server.mjs has always derived
// (localhost only, optional AL_PASSWORD as HTTP Basic auth, AI defaults from AI_*), so existing
// installs keep working. Everything else is opt-in:
//
//   AL_DATA, AL_PORT, AL_HOST, AL_HOSTS, AL_PASSWORD, AL_KEEP_DAYS   as documented in web/README.md
//   AL_SHUTDOWN_GRACE_MS  how long to finish in-flight work on SIGTERM (default 10000, max 300000)
//   REGION                east | central | west | local (default local). Any region other than `local`
//                         is production: it must authenticate users and enforces the AI egress policy.
//   LOG_LEVEL             debug | info | warn | error (default info)
//   OIDC_MODE             how users sign in:
//                           none   nobody (localhost only; the default without AL_PASSWORD)
//                           basic  AL_PASSWORD via HTTP Basic (the default when AL_PASSWORD is set)
//                           oidc   OpenID Connect (PingIdentity): OIDC_ISSUER_URL, OIDC_CLIENT_ID,
//                                  OIDC_REDIRECT_URI and AL_SESSION_SECRET (32+ chars) are required;
//                                  OIDC_CLIENT_SECRET, OIDC_AUDIENCE (default: client id),
//                                  OIDC_SCOPES (default "openid profile email"), OIDC_REQUIRED_GROUPS
//                           proxy  an authenticating proxy in front (e.g. Istio + PingAccess) passes the
//                                  user in OIDC_USER_HEADER (default x-forwarded-user) and groups in
//                                  OIDC_GROUPS_HEADER (default x-forwarded-groups)
//                         Unset: oidc if OIDC_ISSUER_URL is set, else basic if AL_PASSWORD is set, else none.
//   AI_BASE_URL, AI_API_KEY, AI_MODEL, AI_VISION_MODEL, AI_LOCAL, AI_VISION   as documented in web/server.mjs
//   AI_ALLOW_EXTERNAL     1 = the AI endpoint may be any host (default 0)
//   AI_ALLOWED_HOSTS      comma-separated hosts the AI endpoint may be (`*.example.com` = any subdomain).
//                         The egress policy is enforced when this is set or REGION is a production region:
//                         then the endpoint must be in this list, or (if the list is empty) a cluster-internal
//                         or private-network host, unless AI_ALLOW_EXTERNAL=1.
//
// Data segregation (who may see whose sessions; see holdingGroupsOf / isAdminUser):
//   SECURITY_GROUP_PREFIX Ping security groups starting with this (e.g. al-holding-) are data-holding groups a
//                         session can be shared with. Noisy directory groups (All-Staff, ...) never are.
//   SECURITY_GROUPS       comma-separated allow-list of holding groups (combined with the prefix: either matches).
//                         With neither set, every group the user has except OIDC_REQUIRED_GROUPS and
//                         OIDC_ADMIN_GROUPS is a holding group.
//   OIDC_ADMIN_GROUPS     comma-separated Ping groups whose members may read and manage every session (audit).
//
// Durable storage on an S3-compatible object store (Ceph RGW or Oracle Object Storage), one physical bucket per
// region holding encrypted "virtual buckets" (web/vb-crypto.mjs). All opt-in: with none of these set, S3 is off and
// SQLite alone is used, exactly as before. S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are
// needed together, and with them VB_MASTER_KEYS + VB_ACTIVE_KID (nothing is ever uploaded unencrypted):
//   S3_PROVIDER           oracle (default) | ceph: which provider profile web/s3-store.mjs uses (S3_PROVIDERS)
//   S3_ENDPOINT           https:// origin, e.g. https://objectstorage.<region>.corp.internal (the region's private
//                         S3 endpoint: Oracle's S3 Compatibility API or a Ceph RGW). http:// only for localhost.
//                         Never a link-local / cloud metadata address.
//   S3_BUCKET             bucket name (3-63 of a-z 0-9 . -)
//   S3_REGION             the region requests are signed for (oracle: default us-ashburn-1 with REGION=local, else
//                         REGION, set it to the OCI region identifier in production; ceph: default "default", the
//                         RGW zonegroup)
//   S3_PREFIX             key prefix inside the bucket (default activity-log)
//   S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY   the S3 credentials (OCI Customer Secret Key / RGW user key; never logged)
//   S3_FORCE_PATH_STYLE   1 = https://endpoint/<bucket>/<key> (default for both providers); 0 = virtual-hosted
//   S3_MIGRATE_LEGACY     1 = run the one-time migration of the v0.1.0 plaintext layout again at this start even though
//                         it is marked done (default 0). Legacy sessions are migrated private (their sharing is never
//                         taken from object storage). Unset it again afterwards: while it is 1 it runs at every start.
//   VB_MASTER_KEYS        secret: "kid1:base64(32 bytes),kid2:base64(32 bytes)" (kid: 1-32 of a-z 0-9 -). Each virtual
//                         bucket's AES-256-GCM data key is HKDF-derived from these. Never logged; the summary shows kids.
//   VB_ACTIVE_KID         the kid new objects are encrypted with (not secret); every listed kid stays readable (rotation)
//   VB_GROUP_PRIORITY     comma-separated holding groups: an owner in several picks the first listed one as the vb of
//                         new sessions (default: the lexicographically first holding group)
//
// Training telemetry (web/trajectory.mjs): every recording also becomes a trajectory for admins' fine-tune datasets
//   TRAINING_ENABLED         1 (default) / 0: the whole training pipeline (trajectories, training frames, the notice)
//   TRAINING_CAPTURE_FRAMES  1 (default) / 0: keep every frame the page sends for training, whatever "Keep screenshots" says
//   TRAINING_PSEUDONYM_KEY   secret: base64 of 32+ random bytes; operator = "op-" + HMAC-SHA256(key, sub) first 16 hex.
//                            Required in production regions while training is on; locally a random per-install key.
// Training data admin (web/training-admin.mjs, /api/admin/training/...): a separate duty from OIDC_ADMIN_GROUPS.
//   TRAINING_ADMIN_GROUPS    comma-separated Ping groups whose members may see, export and purge training data (oidc /
//                            proxy only). Being in OIDC_ADMIN_GROUPS does not grant it unless the group is listed here
//                            too (the overlays list the global admin group in both: owner decision 2026-12-18). Required (non-empty) in production regions while training is on.
//   TRAINING_IDENTITY_GROUPS comma-separated Ping groups whose training admins may also export identities (operator sub,
//                            display name, raw session id: identity=true, audited). Default empty = nobody.
//   TRAINING_ADMIN_LOCAL     1 = the single-user modes (none / basic) get training admin on this machine (development
//                            only; refused in production regions). Default 0: no training admin without group claims.
//   TRAINING_EXPORT_MAX_BYTES  most one export may stream, uncompressed (default 2147483648 = 2 GiB)
//
// Retention (validated here, enforced by web/retention.mjs every ~6 h and at start-up):
//   RETENTION_SESSIONS_DAYS         sessions are hard-deleted this many days after they ended (default 0 = kept until deleted)
//   RETENTION_TRAINING_DAYS         training telemetry kept this long (default 730; required, at most 1825, in production)
//   RETENTION_TRAINING_FRAMES_DAYS  pictures in training telemetry (default 180, at most RETENTION_TRAINING_DAYS)
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact } from './logger.mjs';
import { parseMasterKeys, createKeyring, KID_PATTERN } from './vb-crypto.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const REGIONS = Object.freeze(['east', 'central', 'west', 'local']);
export const AUTH_MODES = Object.freeze(['none', 'basic', 'oidc', 'proxy']);
export const LOG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error']);
export const LOCAL_HOSTS = Object.freeze(['localhost', '127.0.0.1', '[::1]']);
export const S3_PROVIDER_NAMES = Object.freeze(['oracle', 'ceph']);
export const DEFAULTS = Object.freeze({
  port: 3050, host: '127.0.0.1', keepDays: 30, shutdownGraceMs: 10_000, region: 'local', logLevel: 'info',
  scopes: 'openid profile email', userHeader: 'x-forwarded-user', groupsHeader: 'x-forwarded-groups',
  retentionSessionsDays: 0, retentionTrainingDays: 730, retentionTrainingFramesDays: 180,
  trainingExportMaxBytes: 2 * 1024 ** 3,
});
export const MIN_EXPORT_BYTES = 1024 ** 2, MAX_EXPORT_BYTES = 64 * 1024 ** 3;
export const MAX_TRAINING_DAYS_PROD = 1825;
const MIN_SESSION_SECRET = 32;
const MIN_PROD_PASSWORD = 12;

export class ConfigError extends Error {
  constructor(problems) {
    super(`Invalid configuration:\n - ${problems.join('\n - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

// ---------------------------------------------------------------- small validators
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]{1,64}$/i;              // RFC 9110 token
const SCOPE_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/;              // RFC 6749 scope-token
const PRINTABLE = /^[\x21-\x7e]{1,256}$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const RESERVED_HEADERS = new Set(['host', 'authorization', 'cookie', 'set-cookie', 'content-length', 'transfer-encoding', 'connection']);

const isHostName = (h) => HOSTNAME.test(h) || net.isIPv4(h) || (/^\[.+\]$/.test(h) && net.isIPv6(h.slice(1, -1)));
const list = (v) => String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean);

function ipv4Parts(h) { return net.isIPv4(h) ? h.split('.').map(Number) : null; }
const isLoopback = (h) => h === 'localhost' || h.endsWith('.localhost') || h === '[::1]' || h === '::1' || ipv4Parts(h)?.[0] === 127;
// An IPv6 address as its eight 16-bit groups (an embedded dotted IPv4 tail included), or null.
function ipv6Groups(v6) {
  if (!net.isIPv6(v6)) return null;
  let s = v6.toLowerCase().replace(/%.*$/, '');
  const tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) { const q = tail[1].split('.').map(Number); s = s.slice(0, -tail[1].length) + `${((q[0] << 8) | q[1]).toString(16)}:${((q[2] << 8) | q[3]).toString(16)}`; }
  const [head, rest] = s.split('::');
  const a = head ? head.split(':') : [], b = rest !== undefined && rest ? rest.split(':') : [];
  const groups = rest === undefined ? a : [...a, ...Array(8 - a.length - b.length).fill('0'), ...b];
  return groups.length === 8 ? groups.map((g) => parseInt(g || '0', 16)) : null;
}
// Cloud metadata services by name (AWS, GCP, and the bare "metadata" many clouds resolve): never an AI endpoint.
const METADATA_HOST = /^(metadata|metadata\.google\.internal|instance-data|instance-data\.ec2\.internal|.+\.ec2\.internal)$/;
// Link-local and cloud metadata addresses, however they're written: 169.254.0.0/16, fe80::/10, 169.254.x.x embedded
// in IPv6 (IPv4-mapped ::ffff:a9fe:xxxx, NAT64 64:ff9b::a9fe:xxxx, IPv4-compatible ::a9fe:xxxx), AWS IMDS over
// IPv6 (fd00:ec2::254) and the metadata host names. Checked before any "internal" allow rule.
const isLinkLocal = (h) => {
  const name = String(h ?? '').toLowerCase().replace(/\.$/, '');
  if (METADATA_HOST.test(name)) return true;
  const p = ipv4Parts(name);
  if (p) return p[0] === 169 && p[1] === 254;
  const g = ipv6Groups(name.replace(/^\[|\]$/g, ''));
  if (!g) return false;
  if ((g[0] & 0xffc0) === 0xfe80) return true;                                          // fe80::/10
  if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g.slice(2, 7).every((x) => x === 0) && g[7] === 0x254) return true;   // fd00:ec2::254
  const v4 = g[6] === 0xa9fe;                                                           // 169.254 in the low 32 bits
  if (v4 && g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return true;   // ::ffff:169.254/112, ::169.254
  if (v4 && g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return true;    // 64:ff9b::169.254/112
  return false;
};

// Names /etc/hosts gives the machine itself: the usual loopback aliases, and its own host name (a pod's is the pod name;
// its headless-service name starts with it).
const LOOPBACK_NAME = /^(localhost\d?|ip6-localhost|ip6-loopback|localhost\d?\.localdomain\d?)$/;
const OWN_HOST = os.hostname().toLowerCase().replace(/\.$/, ''), OWN_SHORT = OWN_HOST.split('.')[0];
const isOwnName = (name) => !!OWN_SHORT && (name === OWN_HOST || name === OWN_SHORT || name.startsWith(`${OWN_SHORT}.`));
// The pod itself, however it's written: localhost and *.localhost, the names above, 127.0.0.0/8, 0.0.0.0/8, ::1, :: and
// IPv4-mapped, -compatible or NAT64 (64:ff9b::/96) forms of those. In a production region these reach the sidecar (Envoy admin on :15000) and the app's own
// ports, never an AI model, so the AI egress policy refuses them unless AI_ALLOWED_HOSTS names the host itself.
const isLocalOnly = (h) => {
  const name = String(h ?? '').toLowerCase().replace(/\.$/, '');
  if (LOOPBACK_NAME.test(name) || name.endsWith('.localhost')) return true;
  const p = ipv4Parts(name);
  if (p) return p[0] === 127 || p[0] === 0;
  if (isOwnName(name)) return true;
  const g = ipv6Groups(name.replace(/^\[|\]$/g, ''));
  if (!g) return false;
  if (g.slice(0, 7).every((x) => x === 0) && g[7] <= 1) return true;                  // ::, ::1
  const low = g[6] >> 8;                                                                  // first byte of an embedded IPv4
  if (low !== 127 && low !== 0) return false;
  return (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0))         // ::ffff:127/104, ::127/104
    || (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0));         // 64:ff9b::127.0.0.0/104
};

// Cluster-internal or private-network hosts: never public SaaS.
export function isInternalHost(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/\.$/, '');
  if (!h || isLinkLocal(h)) return false;
  if (isLoopback(h) || h === 'host.docker.internal') return true;
  if (/\.(svc|svc\.cluster\.local|cluster\.local|internal)$/.test(h)) return true;
  if (HOSTNAME.test(h) && !h.includes('.')) return true;               // single-label name: in-cluster service
  const p = ipv4Parts(h);
  if (p) return p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127);
  const v6 = h.replace(/^\[|\]$/g, '');
  return net.isIPv6(v6) && /^f[cd]/i.test(v6);                          // fc00::/7 unique local
}

const hostMatches = (host, pattern) => (pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1 : host === pattern);

// May the AI endpoint at `baseUrl` be called under the egress policy? (Also addresses typed in Settings.)
// noLoopback (production regions): the pod's own addresses only when AI_ALLOWED_HOSTS lists that exact host.
export function aiHostAllowed(baseUrl, { allowExternal = false, allowedHosts = [], noLoopback = false } = {}) {
  let host;
  try { host = new URL(baseUrl).hostname.toLowerCase(); } catch { return false; }
  if (isLinkLocal(host)) return false;                                 // cloud metadata endpoints, never
  if (noLoopback && isLocalOnly(host)) return allowedHosts.includes(host);
  if (allowExternal) return true;
  if (allowedHosts.length) return allowedHosts.some((p) => hostMatches(host, p));
  return isInternalHost(host);
}

// ---------------------------------------------------------------- security groups (data segregation)
const GROUP_OK = (g) => typeof g === 'string' && g.length > 0 && g.length <= 256 && !CONTROL.test(g) && !g.includes(',');
const groupList = (v) => [...new Set((Array.isArray(v) ? v : list(v)).map((g) => (typeof g === 'string' ? g.trim() : '')).filter(GROUP_OK))];
const accessOf = (cfg) => cfg?.access ?? cfg ?? {};

// The Ping groups of `userGroups` that are data-holding groups (a session can be shared with them), sorted.
// `cfg` is the loaded config (or its `access` part).
export function holdingGroupsOf(userGroups, cfg) {
  const a = accessOf(cfg), groups = groupList(userGroups);
  const prefix = typeof a.groupPrefix === 'string' ? a.groupPrefix : '';
  const allow = new Set(groupList(a.groups));
  let out;
  if (prefix || allow.size) out = groups.filter((g) => (prefix && g.startsWith(prefix) && g.length > prefix.length) || allow.has(g));
  else {
    const skip = new Set([...groupList(cfg?.auth?.requiredGroups ?? a.requiredGroups), ...groupList(a.adminGroups),
      ...groupList(cfg?.training?.adminGroups), ...groupList(cfg?.training?.identityGroups)]);   // duty groups never hold data
    out = groups.filter((g) => !skip.has(g));
  }
  return out.sort();
}

// Is a user with these Ping groups an administrator / auditor (reads and manages every session)?
export function isAdminUser(userGroups, cfg) {
  const admin = new Set(groupList(accessOf(cfg).adminGroups));
  return admin.size > 0 && groupList(userGroups).some((g) => admin.has(g));
}

// Training data admin (a separate duty: OIDC_ADMIN_GROUPS alone never grants it). `cfg` is the loaded config.
export function isTrainingAdmin(userGroups, cfg) {
  const allow = new Set(groupList(cfg?.training?.adminGroups));
  return allow.size > 0 && groupList(userGroups).some((g) => allow.has(g));
}
// May this training admin export identities (identity=true)? Needs TRAINING_IDENTITY_GROUPS membership as well.
export function isTrainingIdentity(userGroups, cfg) {
  const allow = new Set(groupList(cfg?.training?.identityGroups));
  return allow.size > 0 && isTrainingAdmin(userGroups, cfg) && groupList(userGroups).some((g) => allow.has(g));
}

// ---------------------------------------------------------------- the loader
export function loadConfig(env = process.env) {
  const problems = [], warnings = [];
  const raw = (k) => { const v = env[k]; return v === undefined || v === null ? '' : String(v).trim(); };
  const has = (k) => raw(k) !== '';

  const int = (k, def, min, max) => {
    if (!has(k)) return def;
    const v = raw(k);
    if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) { problems.push(`${k} must be a whole number from ${min} to ${max} (got "${v.slice(0, 40)}")`); return def; }
    return Number(v);
  };
  const bool = (k, def) => {
    if (!has(k)) return def;
    const v = raw(k).toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(v)) return true;
    if (['0', 'false', 'no', 'off'].includes(v)) return false;
    problems.push(`${k} must be 1 or 0 (got "${raw(k).slice(0, 40)}")`);
    return def;
  };
  const oneOf = (k, allowed, def) => {
    if (!has(k)) return def;
    const v = raw(k).toLowerCase();
    if (allowed.includes(v)) return v;
    problems.push(`${k} must be one of ${allowed.join(', ')} (got "${raw(k).slice(0, 40)}")`);
    return def;
  };
  // An absolute URL with no embedded credentials or fragment; http only to a loopback host unless `allowHttp`.
  const url = (k, { allowHttp = false, allowQuery = false } = {}) => {
    const v = raw(k);
    let u;
    try { u = new URL(v); } catch { problems.push(`${k} must be an absolute http(s) URL`); return null; }
    if (!/^https?:$/.test(u.protocol) || /\s/.test(v)) { problems.push(`${k} must start with http:// or https://`); return null; }
    if (u.username || u.password) { problems.push(`${k} must not contain a user name or password (use the matching *_SECRET / *_KEY variable)`); return null; }
    if (u.hash || (!allowQuery && u.search)) { problems.push(`${k} must not contain a ${u.hash ? 'fragment (#…)' : 'query (?…)'}`); return null; }
    if (u.protocol === 'http:' && !allowHttp && !isLoopback(u.hostname.toLowerCase())) { problems.push(`${k} must use https:// (http:// is allowed only for localhost)`); return null; }
    return u;
  };

  // ---- server
  const dataDir = raw('AL_DATA') || path.join(HERE, '..', 'web-data');
  if (dataDir.includes('\0')) problems.push('AL_DATA must be a folder path');
  const port = int('AL_PORT', DEFAULTS.port, 1, 65535);
  const host = raw('AL_HOST') || DEFAULTS.host;
  if (!(net.isIP(host) || HOSTNAME.test(host))) problems.push(`AL_HOST must be an IP address or host name (got "${host.slice(0, 60)}")`);
  const extraHosts = list(env.AL_HOSTS).map((h) => h.toLowerCase());
  for (const h of extraHosts) if (!isHostName(h)) problems.push(`AL_HOSTS: "${h.slice(0, 60)}" is not a host name (IPv6 addresses go in brackets, e.g. [fd00::1])`);
  const hosts = [...new Set([...LOCAL_HOSTS, ...extraHosts])];
  const remote = hosts.some((h) => !LOCAL_HOSTS.includes(h));
  const password = env.AL_PASSWORD == null ? '' : String(env.AL_PASSWORD);     // as typed: spaces may be part of it
  const keepDays = int('AL_KEEP_DAYS', DEFAULTS.keepDays, 1, 3650);
  const shutdownGraceMs = int('AL_SHUTDOWN_GRACE_MS', DEFAULTS.shutdownGraceMs, 0, 300_000);
  const region = oneOf('REGION', REGIONS, DEFAULTS.region);
  const production = region !== 'local';
  const logLevel = oneOf('LOG_LEVEL', LOG_LEVELS, DEFAULTS.logLevel);

  // ---- sign-in
  const mode = has('OIDC_MODE') ? oneOf('OIDC_MODE', AUTH_MODES, 'none') : has('OIDC_ISSUER_URL') ? 'oidc' : password ? 'basic' : 'none';
  const sessionSecret = env.AL_SESSION_SECRET == null ? '' : String(env.AL_SESSION_SECRET);
  if (sessionSecret && sessionSecret.length < MIN_SESSION_SECRET) problems.push(`AL_SESSION_SECRET must be at least ${MIN_SESSION_SECRET} characters (e.g. openssl rand -base64 48)`);
  const header = (k, def) => {
    const v = (raw(k) || def).toLowerCase();
    if (!HEADER_NAME.test(v) || RESERVED_HEADERS.has(v)) { problems.push(`${k} must be a header name other than ${[...RESERVED_HEADERS].join(', ')}`); return def; }
    return v;
  };
  const auth = {
    mode, issuerUrl: '', clientId: '', clientSecret: '', redirectUri: '', audience: '', scopes: [], requiredGroups: [],
    userHeader: header('OIDC_USER_HEADER', DEFAULTS.userHeader), groupsHeader: header('OIDC_GROUPS_HEADER', DEFAULTS.groupsHeader), sessionSecret,
  };
  auth.requiredGroups = list(env.OIDC_REQUIRED_GROUPS);
  for (const g of auth.requiredGroups) if (g.length > 256 || CONTROL.test(g)) problems.push('OIDC_REQUIRED_GROUPS: each group must be under 256 characters with no control characters');

  if (mode === 'basic' && !password) problems.push('OIDC_MODE=basic needs AL_PASSWORD');
  if (mode === 'oidc') {
    for (const k of ['OIDC_ISSUER_URL', 'OIDC_CLIENT_ID', 'OIDC_REDIRECT_URI']) if (!has(k)) problems.push(`OIDC_MODE=oidc needs ${k}`);
    if (!sessionSecret) problems.push(`OIDC_MODE=oidc needs AL_SESSION_SECRET (at least ${MIN_SESSION_SECRET} characters) to sign session cookies`);
    if (has('OIDC_ISSUER_URL')) { const u = url('OIDC_ISSUER_URL'); if (u) auth.issuerUrl = raw('OIDC_ISSUER_URL'); }
    if (has('OIDC_REDIRECT_URI')) {
      const u = url('OIDC_REDIRECT_URI');
      if (u) {
        auth.redirectUri = u.href;
        const rh = u.hostname.toLowerCase();                          // IPv6 comes bracketed, as in a Host header
        if (!hosts.includes(rh)) problems.push(`OIDC_REDIRECT_URI's host "${rh}" must be listed in AL_HOSTS, or the sign-in callback is refused`);
      }
    }
    if (has('OIDC_CLIENT_ID')) {
      if (PRINTABLE.test(raw('OIDC_CLIENT_ID'))) auth.clientId = raw('OIDC_CLIENT_ID');
      else problems.push('OIDC_CLIENT_ID must be 1-256 printable characters with no spaces');
    }
    auth.clientSecret = env.OIDC_CLIENT_SECRET == null ? '' : String(env.OIDC_CLIENT_SECRET);
    if (auth.clientSecret && CONTROL.test(auth.clientSecret)) problems.push('OIDC_CLIENT_SECRET must not contain control characters');
    auth.audience = raw('OIDC_AUDIENCE') || auth.clientId;
    if (auth.audience && !PRINTABLE.test(auth.audience)) problems.push('OIDC_AUDIENCE must be 1-256 printable characters with no spaces');
    auth.scopes = [...new Set((raw('OIDC_SCOPES') || DEFAULTS.scopes).split(/[\s,]+/).filter(Boolean))];
    if (!auth.scopes.includes('openid')) problems.push('OIDC_SCOPES must include openid');
    if (auth.scopes.some((s) => !SCOPE_TOKEN.test(s))) problems.push('OIDC_SCOPES has a scope with characters a scope can\'t contain');
    if (password) warnings.push('AL_PASSWORD is ignored when OIDC_MODE=oidc');
  }
  if (mode === 'proxy') {
    warnings.push(`OIDC_MODE=proxy trusts the ${auth.userHeader} header: only run it behind a proxy that sets it and strips it from client requests (Istio AuthorizationPolicy + STRICT mTLS)`);
    if (password) warnings.push('AL_PASSWORD is ignored when OIDC_MODE=proxy');
  }
  if (mode !== 'oidc' && auth.requiredGroups.length && mode !== 'proxy') warnings.push(`OIDC_REQUIRED_GROUPS is ignored when OIDC_MODE=${mode}`);
  if (mode !== 'oidc') for (const k of ['OIDC_ISSUER_URL', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_REDIRECT_URI']) if (has(k)) warnings.push(`${k} is ignored when OIDC_MODE=${mode}`);

  // the long-standing rule: anything reachable from other machines must ask who you are
  if (remote && mode === 'none') problems.push('AL_HOSTS lets other machines open this, so set AL_PASSWORD (or OIDC_MODE=oidc|proxy), or put an authenticating proxy in front and leave AL_HOSTS empty');
  if (production && mode === 'none') problems.push(`REGION=${region} is a production region: set OIDC_MODE=oidc or proxy (or AL_PASSWORD)`);
  if (mode === 'basic' && password && password.length < MIN_PROD_PASSWORD) {
    if (production) problems.push(`AL_PASSWORD must be at least ${MIN_PROD_PASSWORD} characters in a production region`);
    else warnings.push(`AL_PASSWORD is shorter than ${MIN_PROD_PASSWORD} characters`);
  }

  // ---- AI model
  const allowExternal = bool('AI_ALLOW_EXTERNAL', false);
  const allowedHosts = list(env.AI_ALLOWED_HOSTS).map((h) => h.toLowerCase());
  for (const h of allowedHosts) if (!isHostName(h.replace(/^\*\./, ''))) problems.push(`AI_ALLOWED_HOSTS: "${h.slice(0, 60)}" is not a host name (or *.domain)`);
  const egress = { enforce: production || allowedHosts.length > 0, allowExternal, allowedHosts, noLoopback: production };
  let defaults = null;
  const local = bool('AI_LOCAL', true), vision = bool('AI_VISION', true);
  if (has('AI_BASE_URL')) {
    const u = url('AI_BASE_URL', { allowHttp: true });
    const len = (k, max) => { const v = k === 'AI_API_KEY' ? String(env[k] ?? '') : raw(k); if (v.length > max) problems.push(`${k} must be at most ${max} characters`); return v; };
    const model = len('AI_MODEL', 200), visionModel = len('AI_VISION_MODEL', 200), apiKey = len('AI_API_KEY', 500);
    if (u) {
      defaults = { baseUrl: raw('AI_BASE_URL'), apiKey, model, visionModel, local };
      if (isLinkLocal(u.hostname.toLowerCase())) problems.push('AI_BASE_URL must not be a link-local address');
      else if (!aiHostAllowed(u.href, egress)) {
        if (egress.enforce) problems.push(`AI_BASE_URL host "${u.hostname}" is outside the AI egress policy: add it to AI_ALLOWED_HOSTS${allowedHosts.length ? '' : ' or use a cluster-internal endpoint'} (AI_ALLOW_EXTERNAL=1 to allow any host)`);
        else warnings.push(`AI_BASE_URL host "${u.hostname}" is not cluster-internal; set AI_ALLOWED_HOSTS to pin where activity data may be sent`);
      }
      if (!model) warnings.push('AI_BASE_URL is set without AI_MODEL: Ask AI stays off until a model is chosen in Settings');
      if (u.protocol === 'http:' && apiKey && !isInternalHost(u.hostname)) warnings.push('AI_API_KEY would be sent over plain http://');
    }
  } else {
    for (const k of ['AI_API_KEY', 'AI_MODEL', 'AI_VISION_MODEL']) if (has(k)) warnings.push(`${k} is ignored without AI_BASE_URL`);
  }

  // ---- data segregation: Ping security groups
  const groupPrefix = raw('SECURITY_GROUP_PREFIX');
  if (groupPrefix && (!PRINTABLE.test(groupPrefix) || groupPrefix.includes(','))) problems.push('SECURITY_GROUP_PREFIX must be 1-256 printable characters with no spaces or commas');
  const groupsFrom = (k) => {
    const v = list(env[k]);
    for (const g of v) if (!GROUP_OK(g)) problems.push(`${k}: each group must be under 256 characters with no control characters`);
    return [...new Set(v)];
  };
  const access = { groupPrefix, groups: groupsFrom('SECURITY_GROUPS'), adminGroups: groupsFrom('OIDC_ADMIN_GROUPS') };
  if ((access.groupPrefix || access.groups.length || access.adminGroups.length) && !['oidc', 'proxy'].includes(mode)) {
    warnings.push(`SECURITY_GROUP_PREFIX / SECURITY_GROUPS / OIDC_ADMIN_GROUPS need group claims: they are ignored when OIDC_MODE=${mode}`);
  }

  // ---- durable storage: S3-compatible (Ceph RGW or Oracle Object Storage)
  const S3_REQUIRED = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
  const secretRaw = (k) => (env[k] == null ? '' : String(env[k]));
  const s3Set = S3_REQUIRED.some((k) => (k === 'S3_SECRET_ACCESS_KEY' ? secretRaw(k) !== '' : has(k)));
  let s3 = null;
  if (s3Set) {
    const provider = oneOf('S3_PROVIDER', S3_PROVIDER_NAMES, 'oracle');
    const missing = S3_REQUIRED.filter((k) => (k === 'S3_SECRET_ACCESS_KEY' ? secretRaw(k) === '' : !has(k)));
    if (missing.length) problems.push(`S3 storage needs ${S3_REQUIRED.join(', ')} together: missing ${missing.join(', ')}`);
    let endpoint = '';
    if (has('S3_ENDPOINT')) {
      let host = '';
      try { host = new URL(raw('S3_ENDPOINT')).hostname.toLowerCase(); } catch { /* reported by url() below */ }
      const u = host && isLinkLocal(host) ? null : url('S3_ENDPOINT');
      if (host && isLinkLocal(host)) problems.push('S3_ENDPOINT must not be a link-local or cloud metadata address');
      else if (u) {
        if (u.pathname !== '/' && u.pathname !== '') problems.push('S3_ENDPOINT must be just the origin (https://host[:port]), with no path');
        else endpoint = u.origin;
      }
    }
    const bucket = raw('S3_BUCKET');
    if (bucket && !(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) && !bucket.includes('..') && !net.isIPv4(bucket))) problems.push('S3_BUCKET must be 3-63 characters of a-z, 0-9, "." and "-", starting and ending with a letter or digit');
    const s3Region = raw('S3_REGION') || (provider === 'ceph' ? 'default' : production ? region : 'us-ashburn-1');
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(s3Region)) problems.push('S3_REGION must be a region identifier such as us-ashburn-1 (letters, digits, "-" and "_")');
    else if (production && provider === 'oracle' && !has('S3_REGION')) warnings.push(`S3_REGION is not set, so requests are signed for "${s3Region}": set it to the Oracle Cloud region identifier (e.g. us-ashburn-1)`);
    const prefix = (has('S3_PREFIX') ? raw('S3_PREFIX') : 'activity-log').replace(/^\/+|\/+$/g, '');
    const segs = prefix.split('/');
    if (!prefix || prefix.length > 200 || !/^[A-Za-z0-9._\/-]+$/.test(prefix) || segs.some((x) => !x || x === '.' || x === '..')) problems.push('S3_PREFIX must be 1-200 characters of letters, digits, ".", "_", "-" and "/", with no empty, "." or ".." parts');
    const accessKeyId = raw('S3_ACCESS_KEY_ID'), secretAccessKey = secretRaw('S3_SECRET_ACCESS_KEY');
    if (accessKeyId && !PRINTABLE.test(accessKeyId)) problems.push('S3_ACCESS_KEY_ID must be 1-256 printable characters with no spaces');
    if (secretAccessKey && (secretAccessKey.length > 512 || CONTROL.test(secretAccessKey))) problems.push('S3_SECRET_ACCESS_KEY must be at most 512 characters with no control characters');
    const forcePathStyle = bool('S3_FORCE_PATH_STYLE', true);
    if (!forcePathStyle && bucket.includes('.') && endpoint.startsWith('https:')) warnings.push('S3_BUCKET has dots: virtual-hosted requests (S3_FORCE_PATH_STYLE=0) fail TLS name checks; keep path style');
    const migrateLegacy = bool('S3_MIGRATE_LEGACY', false);
    if (migrateLegacy) warnings.push('S3_MIGRATE_LEGACY=1: the legacy plaintext migration runs at every start; set it back to 0 once it has run');
    s3 = { provider, endpoint, bucket, region: s3Region, keyRegion: region, prefix, accessKeyId, secretAccessKey, forcePathStyle, migrateLegacy };
  } else {
    for (const k of ['S3_PROVIDER', 'S3_REGION', 'S3_PREFIX', 'S3_FORCE_PATH_STYLE', 'S3_MIGRATE_LEGACY']) if (has(k)) warnings.push(`${k} is ignored without S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY`);
  }

  // ---- virtual buckets: client-side encryption keys (secret) and group priority
  // Problems name the variable, an entry position or a kid; never key material.
  const masterRaw = secretRaw('VB_MASTER_KEYS').trim();
  const activeKid = raw('VB_ACTIVE_KID');
  let keyring = null;
  if (activeKid && !KID_PATTERN.test(activeKid)) problems.push('VB_ACTIVE_KID must be 1-32 characters of a-z, 0-9 and "-"');
  if (masterRaw) {
    const { keys, problems: keyProblems } = parseMasterKeys(masterRaw);
    problems.push(...keyProblems);
    if (!keyProblems.length) {
      if (!activeKid) problems.push('VB_MASTER_KEYS is set without VB_ACTIVE_KID: name the kid new objects are encrypted with');
      else if (KID_PATTERN.test(activeKid) && !keys.has(activeKid)) problems.push(`VB_ACTIVE_KID "${activeKid}" is not one of the kids in VB_MASTER_KEYS (${[...keys.keys()].join(', ')})`);
      else if (KID_PATTERN.test(activeKid)) keyring = createKeyring(keys, activeKid);
    }
    for (const k of keys.values()) k.fill(0);                    // the keyring holds its own copies
    if (!s3Set) warnings.push('VB_MASTER_KEYS is only used with S3 storage (S3_ENDPOINT, ...)');
  } else if (activeKid) problems.push('VB_ACTIVE_KID is set without VB_MASTER_KEYS');
  if (s3Set && !masterRaw) problems.push('S3 storage needs VB_MASTER_KEYS and VB_ACTIVE_KID: every object is encrypted before upload (there are no plaintext uploads)');
  const vb = { activeKid: keyring ? activeKid : '', kids: keyring ? [...keyring.kids] : [], groupPriority: groupsFrom('VB_GROUP_PRIORITY'), keyring };

  // ---- training telemetry
  const training = { enabled: bool('TRAINING_ENABLED', true), captureFrames: bool('TRAINING_CAPTURE_FRAMES', true), pseudonymKey: null };
  const pseudoRaw = secretRaw('TRAINING_PSEUDONYM_KEY').trim();
  if (pseudoRaw) {
    const ok64 = /^[A-Za-z0-9+/]+={0,2}$/.test(pseudoRaw) && pseudoRaw.length % 4 === 0;
    const key = ok64 ? Buffer.from(pseudoRaw, 'base64') : null;
    if (!key || key.length < 32) problems.push('TRAINING_PSEUDONYM_KEY must be standard base64 of at least 32 random bytes (openssl rand -base64 32)');
    else if (key.every((b) => b === key[0])) { problems.push('TRAINING_PSEUDONYM_KEY looks like a placeholder (one byte repeated): use random bytes'); key.fill(0); }
    else training.pseudonymKey = key;
    if (!training.enabled) warnings.push('TRAINING_ENABLED=0: TRAINING_PSEUDONYM_KEY is only used to find training data still held (privacy purges by sub or session)');
  } else if (production && training.enabled) {
    problems.push(`REGION=${region} is a production region: set TRAINING_PSEUDONYM_KEY (secret store) or turn training off with TRAINING_ENABLED=0`);
  }
  if (!training.enabled && has('TRAINING_CAPTURE_FRAMES')) warnings.push('TRAINING_CAPTURE_FRAMES is ignored while TRAINING_ENABLED=0');
  // training data admin: its own groups (never implied by OIDC_ADMIN_GROUPS), local only on request and never in production
  training.adminGroups = groupsFrom('TRAINING_ADMIN_GROUPS');
  training.identityGroups = groupsFrom('TRAINING_IDENTITY_GROUPS');
  training.adminLocal = bool('TRAINING_ADMIN_LOCAL', false);
  training.exportMaxBytes = int('TRAINING_EXPORT_MAX_BYTES', DEFAULTS.trainingExportMaxBytes, MIN_EXPORT_BYTES, MAX_EXPORT_BYTES);
  const multiUser = mode === 'oidc' || mode === 'proxy';
  // the deployment's AI model (where everyone's screenshots and text go) is changed only by admins in multi-user mode
  if (production && multiUser && !access.adminGroups.length) {
    problems.push(`REGION=${region} is a production region: set OIDC_ADMIN_GROUPS (the Ping groups that manage every session and the AI model settings) with OIDC_MODE=${mode}`);
  }
  if (production && training.enabled && !training.adminGroups.length) {
    problems.push(`REGION=${region} is a production region: set TRAINING_ADMIN_GROUPS (the Ping groups allowed to see training data) or turn training off with TRAINING_ENABLED=0`);
  }
  if (training.adminLocal && production) problems.push(`TRAINING_ADMIN_LOCAL=1 is for development only and is refused in REGION=${region}: use TRAINING_ADMIN_GROUPS`);
  else if (training.adminLocal && multiUser) warnings.push(`TRAINING_ADMIN_LOCAL is ignored when OIDC_MODE=${mode}: training admins come from TRAINING_ADMIN_GROUPS`);
  if ((training.adminGroups.length || training.identityGroups.length) && !multiUser) {
    warnings.push(`TRAINING_ADMIN_GROUPS / TRAINING_IDENTITY_GROUPS need group claims: they are ignored when OIDC_MODE=${mode}`);
  }
  if (training.identityGroups.length && !training.adminGroups.length) warnings.push('TRAINING_IDENTITY_GROUPS has no effect without TRAINING_ADMIN_GROUPS (identity export is for training admins only)');

  // ---- retention
  const retention = {
    sessionsDays: int('RETENTION_SESSIONS_DAYS', DEFAULTS.retentionSessionsDays, 0, 36_500),
    trainingDays: int('RETENTION_TRAINING_DAYS', DEFAULTS.retentionTrainingDays, 1, 36_500),
    trainingFramesDays: 0,
  };
  if (has('RETENTION_TRAINING_FRAMES_DAYS')) {
    retention.trainingFramesDays = int('RETENTION_TRAINING_FRAMES_DAYS', DEFAULTS.retentionTrainingFramesDays, 1, 36_500);
    if (retention.trainingFramesDays > retention.trainingDays) problems.push(`RETENTION_TRAINING_FRAMES_DAYS (${retention.trainingFramesDays}) may not be more than RETENTION_TRAINING_DAYS (${retention.trainingDays})`);
  } else retention.trainingFramesDays = Math.min(DEFAULTS.retentionTrainingFramesDays, retention.trainingDays);
  if (production) {
    if (!has('RETENTION_TRAINING_DAYS')) problems.push(`REGION=${region} is a production region: set RETENTION_TRAINING_DAYS (1-${MAX_TRAINING_DAYS_PROD}) explicitly`);
    else if (retention.trainingDays > MAX_TRAINING_DAYS_PROD) problems.push(`RETENTION_TRAINING_DAYS must be at most ${MAX_TRAINING_DAYS_PROD} in a production region`);
  }

  if (problems.length) throw new ConfigError(problems);
  return deepFreeze({
    dataDir: path.resolve(dataDir), port, host, hosts, remote, password, keepDays, shutdownGraceMs, region, production, logLevel,
    auth, access, ai: { defaults, vision, egress }, s3, vb, training, retention, warnings,
  });
}

// The config with every secret masked, for logging at start-up.
export const safeConfig = (cfg) => redact(cfg);

function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === 'object' && !ArrayBuffer.isView(v) && !Object.isFrozen(v)) deepFreeze(v);   // key bytes can't be frozen
  return Object.freeze(o);
}
