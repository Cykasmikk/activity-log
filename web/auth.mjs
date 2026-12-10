// Who may use the web container. One interface, four modes (cfg.auth.mode, see config.mjs):
//
//   none   nobody is asked (this machine only; what the parity tests run)
//   basic  AL_PASSWORD over HTTP Basic, any user name (the long-standing behaviour)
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
//   auth.handles(pathname) / await auth.handle(req, url)   // /auth/login|callback|logout|me → { status, headers, body }
//
// `req` only needs `headers` (Node's lower-cased IncomingHttpHeaders). No dependencies: node:crypto only.
import crypto from 'node:crypto';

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
  const forbidden = () => ({ ok: false, status: 403, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify({ error: 'your account is not in a group allowed to use Activity Log' }) });
  const fail = (r) => ({ ok: false, ...r });

  // ---------------------------------------------------------------- none / basic / proxy
  if (mode === 'none') {
    const user = Object.freeze({ sub: 'local', name: 'local', groups: [], via: 'none' });
    return base({ authenticate: async () => ({ ok: true, user }) });
  }
  if (mode === 'basic') {
    const want = cfg.password;
    return base({
      async authenticate(req) {
        const [scheme, b64] = String(header(req, 'authorization') ?? '').split(' ');
        const pass = /^basic$/i.test(scheme ?? '') ? Buffer.from(b64 ?? '', 'base64').toString().split(':').slice(1).join(':') : '';
        if (pass && sameSecret(pass, want, compareKey)) return { ok: true, user: { sub: 'password', name: 'password user', groups: [], via: 'basic' } };
        return fail({ status: 401, headers: { 'WWW-Authenticate': BASIC_CHALLENGE }, body: '' });
      },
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
  const seal = (key, obj) => { const p = b64u(JSON.stringify(obj)); return `${p}.${b64u(hmac(key, p))}`; };
  function unseal(key, value) {
    const [p, mac, extra] = String(value ?? '').split('.');
    if (!p || !mac || extra !== undefined || !B64URL.test(p) || !B64URL.test(mac)) return null;
    const want = hmac(key, p), got = Buffer.from(mac, 'base64url');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o && typeof o === 'object' && typeof o.exp === 'number' && o.exp > now() ? o : null; } catch { return null; }
  }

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

  async function login(url) {
    if (!ready) return json(503, { error: 'sign-in is not available yet' }, { 'Retry-After': '5' });
    const state = random(), nonce = random(), verifier = random(48);
    const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
    const tx = seal(txKey, { state, nonce, verifier, ret: safeReturn(url.searchParams.get('return')), exp: now() + 10 * 60_000 });
    const to = new URL(disco.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: a.clientId, redirect_uri: a.redirectUri, scope: a.scopes.join(' '),
      state, nonce, code_challenge: challenge, code_challenge_method: 'S256' })) to.searchParams.set(k, v);
    return redirect(to.href, [cookie(LOGIN, tx, 600)]);
  }

  async function callback(req, url) {
    const clear = cookie(LOGIN, '', 0);
    const tx = unseal(txKey, parseCookies(header(req, 'cookie'))[LOGIN]);
    const err = (status, msg) => ({ ...json(status, { error: msg }), headers: { ...json(status, {}).headers, 'Set-Cookie': [clear] } });
    if (!tx) return err(400, 'sign-in expired or was started elsewhere: try again');
    if (url.searchParams.has('error')) {
      log.warn('oidc sign-in refused by the IdP', { idp_error: String(url.searchParams.get('error')).replace(/[^\w.-]/g, '').slice(0, 64) });
      return err(401, 'sign-in was refused');
    }
    const state = url.searchParams.get('state') ?? '', code = url.searchParams.get('code') ?? '';
    if (!state || !sameSecret(state, tx.state, compareKey)) return err(400, 'sign-in state mismatch: try again');
    if (!code || code.length > 4096) return err(400, 'no authorization code');
    if (!ready) return err(503, 'sign-in is not available yet');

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
      const r = await fetchImpl(disco.token_endpoint, { method: 'POST', headers, body: form.toString(), signal: AbortSignal.timeout(httpTimeoutMs) });
      if (!r.ok) { log.warn('oidc token exchange failed', { status: r.status }); return err(502, 'sign-in failed'); }
      tokens = await r.json();
    } catch (e) {
      log.warn('oidc token exchange failed', { reason: e.name === 'TimeoutError' ? 'timed out' : 'unreachable or not JSON' });
      return err(502, 'sign-in failed');
    }
    let claims;
    try { claims = await verify(tokens?.id_token, { audience: a.clientId, nonce: tx.nonce }); }
    catch (e) { if (!(e instanceof AuthError)) throw e; log.warn('oidc id token rejected', { reason: e.message }); return err(401, 'sign-in failed'); }
    let groups = groupsOf(claims);
    if (!groups.length && typeof tokens.access_token === 'string' && tokens.access_token.split('.').length === 3) {
      try { groups = groupsOf(await verify(tokens.access_token, { audience: a.audience })); } catch { /* opaque or other audience: no groups from it */ }
    }
    if (!inGroups(groups)) { log.warn('oidc user not in a required group', { sub: claims.sub }); return { ...forbidden(), headers: { ...forbidden().headers, 'Set-Cookie': [clear] } }; }
    const user = userFrom(claims, 'session', required.length ? groups.filter((g) => required.includes(g)) : groups.slice(0, 50));
    let sess = seal(sessKey, { v: 1, sub: user.sub, name: user.name, groups: user.groups, iat: now(), exp: now() + sessionTtlMs });
    if (sess.length > 3800) sess = seal(sessKey, { v: 1, sub: user.sub, name: user.name, groups: required.length ? user.groups.slice(0, 1) : [], iat: now(), exp: now() + sessionTtlMs });
    log.info('signed in', { sub: user.sub });
    return redirect(tx.ret, [clear, cookie(SESSION, sess, Math.floor(sessionTtlMs / 1000))]);
  }

  function logout() {
    let to = '/';
    if (disco?.end_session_endpoint) {
      const u = new URL(disco.end_session_endpoint);
      u.searchParams.set('client_id', a.clientId);
      u.searchParams.set('post_logout_redirect_uri', new URL('/', a.redirectUri).href);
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
    routes: { '/auth/login': (req, url) => login(url), '/auth/callback': callback, '/auth/logout': () => logout() },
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
        const allowed = url.pathname === '/auth/logout' ? ['GET', 'POST'] : ['GET'];
        if (!allowed.includes(req.method)) return json(405, { error: 'method not allowed' }, { Allow: allowed.join(', ') });
        return fn(req, url);
      },
    });
  }
}
