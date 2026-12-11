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
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact } from './logger.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const REGIONS = Object.freeze(['east', 'central', 'west', 'local']);
export const AUTH_MODES = Object.freeze(['none', 'basic', 'oidc', 'proxy']);
export const LOG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error']);
export const LOCAL_HOSTS = Object.freeze(['localhost', '127.0.0.1', '[::1]']);
export const DEFAULTS = Object.freeze({
  port: 3050, host: '127.0.0.1', keepDays: 30, shutdownGraceMs: 10_000, region: 'local', logLevel: 'info',
  scopes: 'openid profile email', userHeader: 'x-forwarded-user', groupsHeader: 'x-forwarded-groups',
});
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

// May the AI endpoint at `baseUrl` be called under this egress policy? (Also for addresses typed in Settings.)
export function aiHostAllowed(baseUrl, { allowExternal = false, allowedHosts = [] } = {}) {
  let host;
  try { host = new URL(baseUrl).hostname.toLowerCase(); } catch { return false; }
  if (isLinkLocal(host)) return false;                                 // cloud metadata endpoints, never
  if (allowExternal) return true;
  if (allowedHosts.length) return allowedHosts.some((p) => hostMatches(host, p));
  return isInternalHost(host);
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
  const egress = { enforce: production || allowedHosts.length > 0, allowExternal, allowedHosts };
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

  if (problems.length) throw new ConfigError(problems);
  return deepFreeze({
    dataDir: path.resolve(dataDir), port, host, hosts, remote, password, keepDays, shutdownGraceMs, region, production, logLevel,
    auth, ai: { defaults, vision, egress }, warnings,
  });
}

// The config with every secret masked, for logging at start-up.
export const safeConfig = (cfg) => redact(cfg);

function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === 'object' && !Object.isFrozen(v)) deepFreeze(v);
  return Object.freeze(o);
}
