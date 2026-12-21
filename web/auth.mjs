// Who may use the web container. One interface, four modes (cfg.auth.mode, see config.mjs):
//
//   none   nobody is asked (this machine only; what the parity tests run)
//   basic  AL_PASSWORD: API clients send HTTP Basic (any user name, the long-standing behaviour); browsers get the
//          branded /auth/signin page, POST the password (form token + same-origin check, failures rate-limited)
//          and carry an HMAC-SHA256-signed HttpOnly SameSite=Lax session cookie
//   proxy  an authenticating proxy (Istio + PingAccess, oauth2-proxy) puts the user and groups in headers
//   oidc   OpenID Connect against an on-prem PingIdentity (PingFederate) server:
//            - API clients send `Authorization: Bearer <JWT access token>` (aud = OIDC_AUDIENCE)
//            - browsers sign in with Authorization Code + PKCE (S256): /auth/login → IdP → /auth/callback,
//              then carry an HMAC-SHA256-signed, HttpOnly, SameSite=Lax session cookie (Secure on https)
//          Discovery (/.well-known/openid-configuration) and the JWKS are fetched at start and cached;
//          an unknown `kid` refetches the JWKS (key rotation), at most once per cooldown.
//          Tokens: RS256/384/512 or ES256/384/512 only (never none/HS*), key type must match the alg,
//          iss/aud/exp/nbf/iat checked with 60 s clock skew, optional OIDC_REQUIRED_GROUPS (any one of them).
//
//   const auth = createAuthProvider(cfg, { log, fetch });
//   await auth.start();                      // oidc: discovery + JWKS (retries in the background on failure)
//   auth.isReady()                           // for /readyz
//   await auth.authenticate(req)             // → { ok: true, user } | { ok: false, status, headers, body, login? }
//   auth.handles(pathname) / await auth.handle(req, url)   // /auth/signin|login|callback|logout|me → { status, headers, body }
//   auth.failurePage(r)                                     // a refused browser page view (403/503) → the styled page, or null
//
// Browsers (Accept: text/html) see the sign-in page (web/signin.mjs) for every sign-in state and error; API clients
// keep getting JSON / HTTP challenges exactly as before.
//
// `req` only needs `headers` (Node's lower-cased IncomingHttpHeaders). No dependencies: node:crypto only.
import crypto from 'node:crypto';
import { renderSignin, SIGNIN_CSP, LIVING_JS } from './signin.mjs';
import { holdingGroupsOf } from './config.mjs';

export const ALGS = Object.freeze({
  RS256: { kty: 'RSA', hash: 'sha256' }, RS384: { kty: 'RSA', hash: 'sha384' }, RS512: { kty: 'RSA', hash: 'sha512' },
  ES256: { kty: 'EC', hash: 'sha256', crv: 'P-256', sig: 64 }, ES384: { kty: 'EC', hash: 'sha384', crv: 'P-384', sig: 96 },
  ES512: { kty: 'EC', hash: 'sha512', crv: 'P-521', sig: 132 },
});
const SKEW_S = 60;
const MAX_TOKEN = 16 * 1024;
const B64URL = /^[A-Za-z0-9_-]+$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const BASIC_CHALLENGE = 'Basic realm="Activity Log", charset="UTF-8"';
const SIGNIN_ERRORS = new Set(['forbidden', 'refused', 'expired', 'failed', 'unavailable']);
// a browser session is one sealed cookie: kept well under the 4096 bytes browsers allow for a cookie with its attributes
const MAX_SESSION_COOKIE = 3800, MAX_SESSION_GROUPS = 50;
const SIGNED_OUT = '/auth/signin?signed_out=1';
const silent = { debug() {}, info() {}, warn() {}, error() {} };

export class AuthError extends Error {
  constructor(status, reason, publicMessage) {
    super(reason);
    this.name = 'AuthError';
    this.status = status;
    this.publicMessage = publicMessage;
  }
}
const invalid = (reason) => new AuthError(401, reason, 'invalid token');

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const random = (n = 32) => b64u(crypto.randomBytes(n));
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
// constant-time string comparison that doesn't leak the length either
const sameSecret = (a, b, key) => crypto.timingSafeEqual(hmac(key, String(a)), hmac(key, String(b)));
const header = (req, name) => { const v = req?.headers?.[name]; return Array.isArray(v) ? v[0] : v; };
const json = (status, body, headers = {}) => ({ status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }, body: JSON.stringify(body) });
const wantsHtml = (req) => /text\/html/i.test(String(header(req, 'accept') ?? ''));
// https as the browser sees it: TLS here, or the mesh/ingress said so (a lie only makes this client's cookie unusable)
const isHttps = (req) => req?.socket?.encrypted === true || /^https$/i.test(String(header(req, 'x-forwarded-proto') ?? '').split(',')[0].trim());
const redirect = (location, cookies = []) => ({ status: 302, headers: { Location: location, 'Cache-Control': 'no-store', ...(cookies.length ? { 'Set-Cookie': cookies } : {}) }, body: '' });

export function parseCookies(h) {
  const out = {};
  for (const part of String(h ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { const k = part.slice(0, i).trim(); if (!(k in out)) out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}

// Where to go after signing in: a path on this site only (no //host, no /\host, no scheme).
export function safeReturn(r) {
  const s = typeof r === 'string' ? r : '';
  if (!s.startsWith('/') || s.startsWith('//') || s.startsWith('/\\') || CONTROL.test(s) || s.length > 1000 || s.startsWith('/auth/')) return '/';
  return s;
}

export const groupsOf = (claims) => {
  const g = claims?.groups;
  const list = Array.isArray(g) ? g : typeof g === 'string' ? g.split(',') : [];
  return [...new Set(list.filter((x) => typeof x === 'string').map((x) => x.trim()).filter((x) => x && x.length <= 256 && !CONTROL.test(x)))];
};

export function createAuthProvider(cfg, {
  log = silent, fetch: fetchImpl = globalThis.fetch, now = () => Date.now(),
  jwksCooldownMs = 30_000, jwksMaxAgeMs = 3_600_000, sessionTtlMs = 8 * 3_600_000, retryMs = 5_000, httpTimeoutMs = 5_000,
} = {}) {
  const a = cfg.auth;
  const mode = a.mode;
  const required = a.requiredGroups ?? [];
  const compareKey = crypto.randomBytes(32);
  const inGroups = (groups) => !required.length || required.some((g) => groups.includes(g));
  const dutyGroups = new Set([...required, ...(cfg.access?.adminGroups ?? []), ...(cfg.training?.adminGroups ?? []), ...(cfg.training?.identityGroups ?? [])]);
  // the groups a browser session keeps: duty groups (at most 10), then data-holding groups in the IdP's order
  const sessionGroups = (groups) => {
    const duty = groups.filter((g) => dutyGroups.has(g)).slice(0, 10);
    const holding = new Set(holdingGroupsOf(groups, cfg));
    return { duty, holding: groups.filter((g) => !dutyGroups.has(g) && holding.has(g)) };
  };
  const forbidden = () => ({ ok: false, status: 403, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify({ error: 'your account is not in a group allowed to use Activity Log' }) });
  const fail = (r) => ({ ok: false, ...r });
  const seal = (key, obj) => { const p = b64u(JSON.stringify(obj)); return `${p}.${b64u(hmac(key, p))}`; };
  function unseal(key, value) {
    const [p, mac, extra] = String(value ?? '').split('.');
    if (!p || !mac || extra !== undefined || !B64URL.test(p) || !B64URL.test(mac)) return null;
    const want = hmac(key, p), got = Buffer.from(mac, 'base64url');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o && typeof o === 'object' && typeof o.exp === 'number' && o.exp > now() ? o : null; } catch { return null; }
  }

  // the styled sign-in page (web/signin.mjs) in one of its states, served with its own strict CSP
  const page = (status, state, { returnTo = '/', csrf = '', headers = {} } = {}) => ({
    status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': SIGNIN_CSP, ...headers },
    body: renderSignin({ mode, region: cfg.region ?? 'local', returnTo, state, csrf }),
  });
  const livingAsset = () => ({ status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }, body: LIVING_JS });
  const failurePage = (r) => (r?.status === 403 ? page(403, 'forbidden')
    : r?.status === 503 ? page(503, 'unavailable', { headers: { 'Retry-After': '5' } }) : null);

  // ---------------------------------------------------------------- none / basic / proxy
  if (mode === 'none') {
    const user = Object.freeze({ sub: 'local', name: 'local', groups: [], via: 'none' });
    return base({ authenticate: async () => ({ ok: true, user }) });
  }
  if (mode === 'basic') {
    const want = cfg.password;
    // Session cookies are signed with AL_SESSION_SECRET when set (sessions survive restarts), else a key made at start.
    // The password is mixed in, so changing AL_PASSWORD signs every browser out.
    const sessKey = hmac(a.sessionSecret ? hmac(a.sessionSecret, 'activity-log/basic-session/v1') : crypto.randomBytes(32), want);
    const NAMES = ['__Host-al_session', 'al_session'];
    const CSRF = 'al_csrf';
    const sessName = (req) => (isHttps(req) ? NAMES[0] : NAMES[1]);
    const ck = (req, name, value, maxAgeS, scope = '; Path=/; SameSite=Lax') => `${name}=${value}${scope}; HttpOnly${isHttps(req) ? '; Secure' : ''}; Max-Age=${maxAgeS}`;
    const csrfCookie = (req, v, maxAgeS) => ck(req, CSRF, v, maxAgeS, '; Path=/auth; SameSite=Strict');
    const user = Object.freeze({ sub: 'password', name: 'Password user', groups: [], via: 'basic-session' });

    // failed passwords per client: 10 per 5 minutes, then even the right one waits
    const WINDOW_MS = 5 * 60_000, MAX_TRIES = 10, tries = new Map();
    // the client: the peer address, or, when the peer is this pod's own sidecar (loopback), the address the mesh
    // appended to X-Forwarded-For. A directly connected client can't dodge the limit by inventing the header.
    const clientOf = (req) => {
      const peer = String(req?.socket?.remoteAddress ?? '?');
      if (!/^(127\.|::1$|::ffff:127\.)/.test(peer)) return peer;
      return String(header(req, 'x-forwarded-for') ?? '').split(',').map((x) => x.trim()).filter(Boolean).at(-1) ?? peer;
    };
    const limited = (k) => { const t = tries.get(k); return !!t && now() - t.since < WINDOW_MS && t.n >= MAX_TRIES; };
    const failedTry = (k) => {
      const t = tries.get(k);
      if (t && now() - t.since < WINDOW_MS) { t.n++; return; }
      if (tries.size >= 10_000) for (const [key, v] of tries) if (now() - v.since >= WINDOW_MS) tries.delete(key);
      if (tries.size < 10_000) tries.set(k, { n: 1, since: now() });
    };

    // null = no session cookie, false = one that is no longer valid (expired, forged, password changed)
    function session(req) {
      const c = parseCookies(header(req, 'cookie'));
      for (const n of NAMES) {
        if (c[n] === undefined) continue;
        const s = unseal(sessKey, c[n]);
        return s && s.v === 1 && s.sub === 'password' ? s : false;
      }
      return null;
    }
    // Sec-Fetch-Site is set by the browser itself (pages can't forge it). Without it, Origin must be this host. Origin
    // "null" is what our own form sends under Referrer-Policy: no-referrer, so it is left to the form token (which
    // lives in a SameSite=Strict cookie another site's page can't make the browser send).
    function sameOrigin(req) {
      const site = header(req, 'sec-fetch-site');
      if (site !== undefined) return site === 'same-origin';
      const origin = header(req, 'origin');
      if (origin === undefined || origin === 'null') return true;
      try { return new URL(origin).host === String(header(req, 'host') ?? ''); } catch { return false; }
    }
    async function readForm(req, max = 4096) {
      if (!/^application\/x-www-form-urlencoded\b/i.test(String(header(req, 'content-type') ?? ''))) return null;
      if (typeof req?.[Symbol.asyncIterator] !== 'function') return null;
      const chunks = []; let n = 0;
      for await (const c of req) { n += c.length; if (n > max) return null; chunks.push(c); }
      return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    }
    const signinPage = (req, returnTo, state, status = 200, headers = {}) => {
      const token = random(24);
      return page(status, state, { returnTo, csrf: token, headers: { ...headers, 'Set-Cookie': [csrfCookie(req, token, 600)] } });
    };

    async function passwordLogin(req) {
      const k = clientOf(req);
      const form = await readForm(req);
      const ret = safeReturn(form?.get('return'));
      if (limited(k)) return signinPage(req, ret, 'too_many', 429, { 'Retry-After': String(Math.ceil(WINDOW_MS / 1000)) });
      const token = parseCookies(header(req, 'cookie'))[CSRF];
      const sent = form?.get('csrf');
      if (!form || !token || typeof sent !== 'string' || !sameSecret(sent, token, compareKey) || !sameOrigin(req)) {
        log.info('password sign-in refused', { reason: 'missing or wrong form token, or another site' });
        return signinPage(req, ret, 'expired', 403);
      }
      const pass = form.get('password') ?? '';
      if (!pass || pass.length > 1024 || !sameSecret(pass, want, compareKey)) {
        failedTry(k);
        log.info('password sign-in failed');
        return limited(k) ? signinPage(req, ret, 'too_many', 429, { 'Retry-After': String(Math.ceil(WINDOW_MS / 1000)) }) : signinPage(req, ret, 'wrong_password', 200);   // the form again (a 401 would need a WWW-Authenticate challenge)
      }
      tries.delete(k);
      // the cookie outlives its signed expiry by a day, so an expired session reads as "not signed in" (the viewer's
      // Sign in again prompt) rather than no cookie at all (which would make the browser pop up its own password box)
      const sess = seal(sessKey, { v: 1, sub: 'password', iat: now(), exp: now() + sessionTtlMs });
      log.info('signed in', { sub: 'password', via: 'basic-session' });
      return { status: 303, headers: { Location: ret, 'Cache-Control': 'no-store', 'Set-Cookie': [ck(req, sessName(req), sess, Math.floor(sessionTtlMs / 1000) + 86_400), csrfCookie(req, '', 0)] }, body: '' };
    }

    return base({
      async authenticate(req) {
        const authz = header(req, 'authorization');
        if (authz !== undefined) {                               // API clients and curl: HTTP Basic, as always
          // the same per-client limit as the sign-in form: after 10 wrong passwords in 5 minutes even the right one waits
          const k = clientOf(req), retry = { 'Retry-After': String(Math.ceil(WINDOW_MS / 1000)) };
          if (limited(k)) return fail({ ...json(429, { error: 'too many failed sign-in attempts; try again later' }, retry) });
          const [scheme, b64] = String(authz).split(' ');
          const pass = /^basic$/i.test(scheme ?? '') ? Buffer.from(b64 ?? '', 'base64').toString().split(':').slice(1).join(':') : '';
          if (pass && pass.length <= 1024 && sameSecret(pass, want, compareKey)) { tries.delete(k); return { ok: true, user: { sub: 'password', name: 'password user', groups: [], via: 'basic' } }; }
          failedTry(k);
          log.info('password sign-in failed', { via: 'basic' });
          if (limited(k)) return fail({ ...json(429, { error: 'too many failed sign-in attempts; try again later' }, retry) });
          return fail({ status: 401, headers: { 'WWW-Authenticate': BASIC_CHALLENGE }, body: '' });
        }
        const s = session(req);
        if (s) return { ok: true, user };
        // an expired browser session: a plain 401 (no challenge, so no native password box); the viewer offers "Sign in again"
        if (s === false) return fail({ ...json(401, { error: 'not signed in' }), login: true });
        return fail({ status: 401, headers: { 'WWW-Authenticate': BASIC_CHALLENGE }, body: '', login: true });
      },
      routes: {
        '/auth/signin': (req, url) => {
          const ret = safeReturn(url.searchParams.get('return'));
          const out = url.searchParams.get('signed_out') === '1';
          if (!out && session(req)) return redirect(ret);
          return signinPage(req, ret, out ? 'signed_out' : 'start');
        },
        '/auth/living.js': livingAsset,
        '/auth/login': (req, url) => (req.method === 'POST' ? passwordLogin(req)
          : redirect(`/auth/signin?return=${encodeURIComponent(safeReturn(url.searchParams.get('return')))}`)),
        '/auth/logout': (req) => redirect(SIGNED_OUT, [ck(req, sessName(req), '', 0)]),
      },
      methods: { '/auth/login': ['GET', 'POST'] },
    });
  }
  if (mode === 'proxy') {
    return base({
      async authenticate(req) {
        const user = String(header(req, a.userHeader) ?? '').trim();
        if (!user || user.length > 256 || CONTROL.test(user)) return fail({ ...json(401, { error: 'not signed in' }) });
        const groups = groupsOf({ groups: String(header(req, a.groupsHeader) ?? '') });
        if (!inGroups(groups)) return forbidden();
        return { ok: true, user: { sub: user, name: user, groups, via: 'proxy' } };
      },
    });
  }
  if (mode !== 'oidc') throw new Error(`unknown auth mode ${mode}`);

  // ---------------------------------------------------------------- oidc
  const issuer = a.issuerUrl;
  const issuerLoopbackHttp = (() => { try { const u = new URL(issuer); return u.protocol === 'http:'; } catch { return false; } })();
  const secure = a.redirectUri.startsWith('https:');
  const SESSION = secure ? '__Host-al_session' : 'al_session';
  const LOGIN = secure ? '__Host-al_login' : 'al_login';
  const sessKey = hmac(a.sessionSecret, 'activity-log/session/v1');
  const txKey = hmac(a.sessionSecret, 'activity-log/login/v1');
  const cookie = (name, value, maxAgeS) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=${maxAgeS}`;
  let disco = null, keys = new Map(), keysAt = 0, lastRefresh = -Infinity, refreshing = null;
  let ready = false, closed = false, timer = null, starting = null;

  async function getJson(url, what) {
    let r;
    try { r = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(httpTimeoutMs) }); }
    catch (e) { throw new Error(`${what}: ${e.name === 'TimeoutError' ? 'timed out' : 'unreachable'}`); }
    if (!r.ok) throw new Error(`${what}: HTTP ${r.status}`);
    try { return await r.json(); } catch { throw new Error(`${what}: not JSON`); }
  }
  const endpoint = (doc, k, optional = false) => {
    const v = doc[k];
    if (v == null && optional) return null;
    let u; try { u = new URL(v); } catch { throw new Error(`discovery: ${k} missing or not a URL`); }
    if (!(u.protocol === 'https:' || (u.protocol === 'http:' && issuerLoopbackHttp))) throw new Error(`discovery: ${k} must be https`);
    return u.href;
  };
  async function discover() {
    const doc = await getJson(`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`, 'discovery');
    if (doc.issuer !== issuer) throw new Error('discovery: issuer in the document does not match OIDC_ISSUER_URL');
    const methods = doc.code_challenge_methods_supported;
    if (Array.isArray(methods) && !methods.includes('S256')) throw new Error('discovery: the IdP does not support PKCE S256');
    disco = {
      authorization_endpoint: endpoint(doc, 'authorization_endpoint'), token_endpoint: endpoint(doc, 'token_endpoint'),
      jwks_uri: endpoint(doc, 'jwks_uri'), end_session_endpoint: endpoint(doc, 'end_session_endpoint', true),
      auth_methods: Array.isArray(doc.token_endpoint_auth_methods_supported) ? doc.token_endpoint_auth_methods_supported : ['client_secret_basic'],
    };
  }
  function importKeys(jwks) {
    const out = new Map();
    for (const jwk of Array.isArray(jwks?.keys) ? jwks.keys : []) {
      if (!jwk || (jwk.use && jwk.use !== 'sig') || !['RSA', 'EC'].includes(jwk.kty)) continue;
      if (jwk.alg && !ALGS[jwk.alg]) continue;
      try {
        const pub = { kty: jwk.kty, ...(jwk.kty === 'RSA' ? { n: jwk.n, e: jwk.e } : { crv: jwk.crv, x: jwk.x, y: jwk.y }) };   // public parts only
        const key = crypto.createPublicKey({ key: pub, format: 'jwk' });
        if (jwk.kty === 'RSA' && (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) continue;
        out.set(String(jwk.kid ?? ''), { key, kty: jwk.kty, crv: jwk.crv, alg: jwk.alg });
      } catch { /* malformed key: skip it */ }
    }
    if (!out.size) throw new Error('jwks: no usable signing keys');
    return out;
  }
  function refreshKeys() {
    lastRefresh = now();
    refreshing ??= getJson(disco.jwks_uri, 'jwks').then((j) => { keys = importKeys(j); keysAt = now(); log.info('oidc signing keys loaded', { keys: keys.size }); })
      .finally(() => { refreshing = null; });
    return refreshing;
  }
  async function keyFor(h, spec) {
    const pick = () => {
      if (h.kid != null) return keys.get(String(h.kid));
      const c = [...keys.values()].filter((k) => k.kty === spec.kty);
      return c.length === 1 ? c[0] : undefined;
    };
    let k = pick();
    if ((!k || now() - keysAt > jwksMaxAgeMs) && now() - lastRefresh >= jwksCooldownMs) {
      await refreshKeys().catch((e) => log.warn('oidc signing keys refresh failed', { reason: e.message }));
      k = pick();
    }
    return k;
  }

  // A signed JWT from our IdP, for `audience`; → its claims, or throws AuthError.
  async function verify(token, { audience, nonce = null } = {}) {
    if (!ready) throw new AuthError(503, 'not ready', 'sign-in is not available yet');
    if (typeof token !== 'string' || token.length > MAX_TOKEN) throw invalid('token missing or too long');
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every((p) => B64URL.test(p))) throw invalid('not a compact JWS');
    let h, claims;
    try { h = JSON.parse(Buffer.from(parts[0], 'base64url').toString()); } catch { throw invalid('bad header'); }
    if (!h || typeof h !== 'object' || h.crit !== undefined) throw invalid('unsupported header');
    const spec = Object.hasOwn(ALGS, h.alg) ? ALGS[h.alg] : null;
    if (!spec) throw invalid(`alg ${String(h.alg).slice(0, 10)} not allowed`);
    const k = await keyFor(h, spec);
    if (!k) throw invalid('unknown signing key');
    if (k.kty !== spec.kty || (k.alg && k.alg !== h.alg) || (spec.crv && k.crv !== spec.crv)) throw invalid('key type does not match alg');
    const sig = Buffer.from(parts[2], 'base64url');
    if (spec.sig && sig.length !== spec.sig) throw invalid('bad signature length');
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    const good = crypto.verify(spec.hash, signed, spec.kty === 'EC' ? { key: k.key, dsaEncoding: 'ieee-p1363' } : k.key, sig);
    if (!good) throw invalid('bad signature');
    try { claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString()); } catch { throw invalid('bad claims'); }
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) throw invalid('bad claims');
    const t = now() / 1000;
    if (claims.iss !== issuer) throw invalid('wrong issuer');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(audience)) throw invalid('wrong audience');
    if (audience === a.clientId && aud.length > 1 && claims.azp !== undefined && claims.azp !== a.clientId) throw invalid('wrong azp');
    if (typeof claims.exp !== 'number' || t >= claims.exp + SKEW_S) throw invalid('expired');
    if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || t < claims.nbf - SKEW_S)) throw invalid('not yet valid');
    if (claims.iat !== undefined && (typeof claims.iat !== 'number' || claims.iat > t + SKEW_S)) throw invalid('issued in the future');
    if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255) throw invalid('no subject');
    if (nonce !== null && claims.nonce !== nonce) throw invalid('wrong nonce');
    return claims;
  }

  const userFrom = (claims, via, groups = groupsOf(claims)) => ({
    sub: claims.sub, name: String(claims.name || claims.preferred_username || claims.email || claims.sub).slice(0, 120), groups, via,
  });

  async function authenticate(req) {
    const authz = String(header(req, 'authorization') ?? '');
    if (/^bearer\s/i.test(authz)) {
      try {
        const claims = await verify(authz.replace(/^bearer\s+/i, '').trim(), { audience: a.audience });
        const groups = groupsOf(claims);
        if (!inGroups(groups)) return forbidden();
        return { ok: true, user: userFrom(claims, 'bearer', groups) };
      } catch (e) {
        if (!(e instanceof AuthError)) throw e;
        log.info('bearer token rejected', { reason: e.message });
        if (e.status === 503) return fail({ ...json(503, { error: e.publicMessage }, { 'Retry-After': '5' }) });
        return fail({ ...json(401, { error: 'invalid token' }, { 'WWW-Authenticate': 'Bearer realm="Activity Log", error="invalid_token"' }) });
      }
    }
    const s = unseal(sessKey, parseCookies(header(req, 'cookie'))[SESSION]);
    if (s && s.v === 1 && typeof s.sub === 'string') {
      const groups = Array.isArray(s.groups) ? s.groups : [];
      if (!inGroups(groups)) return forbidden();
      return { ok: true, user: { sub: s.sub, name: s.name ?? s.sub, groups, via: 'session' } };
    }
    if (!ready) return fail({ ...json(503, { error: 'sign-in is not available yet' }, { 'Retry-After': '5' }) });
    return fail({ ...json(401, { error: 'not signed in' }, { 'WWW-Authenticate': 'Bearer realm="Activity Log"' }), login: true });
  }

  async function login(req, url) {
    const ret = safeReturn(url.searchParams.get('return'));
    if (!ready) {
      return wantsHtml(req) ? redirect(`/auth/signin?error=unavailable&return=${encodeURIComponent(ret)}`)
        : json(503, { error: 'sign-in is not available yet' }, { 'Retry-After': '5' });
    }
    const state = random(), nonce = random(), verifier = random(48);
    const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
    const tx = seal(txKey, { state, nonce, verifier, ret, exp: now() + 10 * 60_000 });
    const to = new URL(disco.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: a.clientId, redirect_uri: a.redirectUri, scope: a.scopes.join(' '),
      state, nonce, code_challenge: challenge, code_challenge_method: 'S256' })) to.searchParams.set(k, v);
    if (url.searchParams.get('prompt') === 'login') to.searchParams.set('prompt', 'login');   // "Try another account"

    return redirect(to.href, [cookie(LOGIN, tx, 600)]);
  }

  async function callback(req, url) {
    const clear = cookie(LOGIN, '', 0);
    const tx = unseal(txKey, parseCookies(header(req, 'cookie'))[LOGIN]);
    // browsers land on the sign-in page with a readable message; API clients get JSON as before
    const err = (status, msg, code) => (wantsHtml(req)
      ? redirect(`/auth/signin?error=${code}${tx?.ret && tx.ret !== '/' ? `&return=${encodeURIComponent(tx.ret)}` : ''}`, [clear])
      : { ...json(status, { error: msg }), headers: { ...json(status, {}).headers, 'Set-Cookie': [clear] } });
    if (!tx) return err(400, 'sign-in expired or was started elsewhere: try again', 'expired');
    if (url.searchParams.has('error')) {
      log.warn('oidc sign-in refused by the IdP', { idp_error: String(url.searchParams.get('error')).replace(/[^\w.-]/g, '').slice(0, 64) });
      return err(401, 'sign-in was refused', 'refused');
    }
    const state = url.searchParams.get('state') ?? '', code = url.searchParams.get('code') ?? '';
    if (!state || !sameSecret(state, tx.state, compareKey)) return err(400, 'sign-in state mismatch: try again', 'expired');
    if (!code || code.length > 4096) return err(400, 'no authorization code', 'failed');
    if (!ready) return err(503, 'sign-in is not available yet', 'unavailable');

    const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: a.redirectUri, code_verifier: tx.verifier });
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    if (a.clientSecret && disco.auth_methods.includes('client_secret_basic')) {
      headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(a.clientId)}:${encodeURIComponent(a.clientSecret)}`).toString('base64')}`;
    } else {
      form.set('client_id', a.clientId);
      if (a.clientSecret) form.set('client_secret', a.clientSecret);
    }
    let tokens;
    try {
      const r = await fetchImpl(disco.token_endpoint, { method: 'POST', headers, body: form.toString(), redirect: 'manual', signal: AbortSignal.timeout(httpTimeoutMs) });
      if (!r.ok) { log.warn('oidc token exchange failed', { status: r.status }); return err(502, 'sign-in failed', 'failed'); }
      tokens = await r.json();
    } catch (e) {
      log.warn('oidc token exchange failed', { reason: e.name === 'TimeoutError' ? 'timed out' : 'unreachable or not JSON' });
      return err(502, 'sign-in failed', 'failed');
    }
    let claims;
    try { claims = await verify(tokens?.id_token, { audience: a.clientId, nonce: tx.nonce }); }
    catch (e) { if (!(e instanceof AuthError)) throw e; log.warn('oidc id token rejected', { reason: e.message }); return err(401, 'sign-in failed', 'failed'); }
    let groups = groupsOf(claims);
    if (!groups.length && typeof tokens.access_token === 'string' && tokens.access_token.split('.').length === 3) {
      try { groups = groupsOf(await verify(tokens.access_token, { audience: a.audience })); } catch { /* opaque or other audience: no groups from it */ }
    }
    if (!inGroups(groups)) { log.warn('oidc user not in a required group', { sub: claims.sub }); return wantsHtml(req) ? redirect('/auth/signin?error=forbidden', [clear]) : { ...forbidden(), headers: { ...forbidden().headers, 'Set-Cookie': [clear] } }; }
    // the session keeps the groups that decide access: required, duty (admin, training admin, identity) and data-holding
    // groups (before, only the required groups were kept, so admins and holders signed in with a browser lost them)
    // It must fit one cookie: every duty group, then as many holding groups as fit (in order, at most 50 groups in
    // all); a cut is logged by counts. If the duty groups alone don't fit, the sign-in fails once with a reason
    // (no session: never a loop back through the IdP).
    const { duty, holding } = sessionGroups(groups);
    const user = userFrom(claims, 'session', duty);
    const iat = now();
    const sealFor = (list) => seal(sessKey, { v: 1, sub: user.sub, name: user.name, groups: list, iat, exp: iat + sessionTtlMs });
    let k = Math.min(holding.length, MAX_SESSION_GROUPS - duty.length);
    let sess = sealFor([...duty, ...holding.slice(0, k)]);
    while (sess.length > MAX_SESSION_COOKIE && k > 0) sess = sealFor([...duty, ...holding.slice(0, --k)]);
    if (sess.length > MAX_SESSION_COOKIE) {
      log.warn('oidc session cookie too large for the duty groups alone: sign-in refused', { sub: user.sub, bytes: sess.length, max: MAX_SESSION_COOKIE, duty_groups: duty.length });
      return err(400, 'sign-in failed: your account has too many groups to sign in here', 'failed');
    }
    if (k < holding.length) log.warn('oidc session cookie: data-holding groups cut to fit', { sub: user.sub, kept: k, cut: holding.length - k, duty_groups: duty.length, bytes: sess.length });
    log.info('signed in', { sub: user.sub });
    return redirect(tx.ret, [clear, cookie(SESSION, sess, Math.floor(sessionTtlMs / 1000))]);
  }

  // Ends the session here and at PingFederate, then lands on the sign-in page saying so (not straight back into
  // the IdP, which would sign the person in again). Register <site>/auth/signin?signed_out=1 as the client's
  // post_logout_redirect_uri.
  function logout() {
    let to = SIGNED_OUT;
    if (disco?.end_session_endpoint) {
      const u = new URL(disco.end_session_endpoint);
      u.searchParams.set('client_id', a.clientId);
      u.searchParams.set('post_logout_redirect_uri', new URL(SIGNED_OUT, a.redirectUri).href);
      to = u.href;
    }
    return redirect(to, [cookie(SESSION, '', 0)]);
  }

  async function start() {
    if (ready || closed) return ready;
    starting ??= (async () => {
      try {
        await discover();
        await refreshKeys();
        ready = true;
        log.info('oidc ready', { issuer });
      } catch (e) {
        log.warn('oidc not ready, retrying', { reason: e.message, retry_ms: retryMs });
        if (!closed) { timer = setTimeout(() => { starting = null; start(); }, retryMs); timer.unref?.(); }
      }
      return ready;
    })();
    return starting;
  }

  return base({
    authenticate, start, isReady: () => ready, verify,
    close() { closed = true; clearTimeout(timer); },
    routes: {
      '/auth/signin': (req, url) => {
        const ret = safeReturn(url.searchParams.get('return'));
        const e = url.searchParams.get('error');
        if (url.searchParams.get('signed_out') === '1') return page(200, 'signed_out', { returnTo: ret });
        if (e && SIGNIN_ERRORS.has(e)) return page(e === 'forbidden' ? 403 : e === 'unavailable' ? 503 : 200, e, { returnTo: ret, headers: e === 'unavailable' ? { 'Retry-After': '5' } : {} });
        if (!ready) return page(503, 'unavailable', { returnTo: ret, headers: { 'Retry-After': '5' } });
        return page(200, 'start', { returnTo: ret });
      },
      '/auth/living.js': livingAsset,
      '/auth/login': login, '/auth/callback': callback, '/auth/logout': () => logout(),
    },
    cookieNames: { session: SESSION, login: LOGIN },
  });

  // ---------------------------------------------------------------- shared shape
  function base(p) {
    const routes = p.routes ?? {};
    return Object.freeze({
      mode,
      start: p.start ?? (async () => true),
      isReady: p.isReady ?? (() => true),
      close: p.close ?? (() => {}),
      authenticate: p.authenticate,
      verify: p.verify ?? null,
      cookieNames: p.cookieNames ?? null,
      // a page view refused by authenticate() (403 not in a group, 503 sign-in not ready) as the styled page; null in
      // modes without a sign-in page (none, proxy), where the JSON answer stays as it was
      failurePage: (r) => (mode === 'oidc' || mode === 'basic' ? failurePage(r) : null),
      handles: (pathname) => pathname.startsWith('/auth/'),
      async handle(req, url) {
        if (url.pathname === '/auth/me') {
          if (req.method !== 'GET') return json(405, { error: 'method not allowed' }, { Allow: 'GET' });
          const r = await p.authenticate(req);
          if (!r.ok) return { status: r.status, headers: { 'Cache-Control': 'no-store', ...r.headers }, body: r.body };
          return json(200, { mode, user: { sub: r.user.sub, name: r.user.name, groups: r.user.groups }, via: r.user.via });
        }
        const fn = Object.hasOwn(routes, url.pathname) ? routes[url.pathname] : null;
        if (!fn) return json(404, { error: 'not found' });
        const allowed = p.methods?.[url.pathname] ?? (url.pathname === '/auth/logout' ? ['GET', 'POST'] : ['GET']);
        if (!allowed.includes(req.method)) return json(405, { error: 'method not allowed' }, { Allow: allowed.join(', ') });
        return fn(req, url);
      },
    });
  }
}
