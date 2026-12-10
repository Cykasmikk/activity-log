// Sign-in (web/auth.mjs), the hardened web server (web/server.mjs) and the AI client's retry,
// trace and egress guards (ai-client.mjs).
//   node test/unit/auth-and-ai.mjs
// A local mock PingIdentity (PingFederate) server publishes discovery + JWKS and signs tokens with real
// RSA and EC keys from node:crypto. Prints PASS/FAIL lines (counted by test/run.mjs); exit code 1 on failure.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createAuthProvider, safeReturn, parseCookies, groupsOf } from '../../web/auth.mjs';
import { loadConfig } from '../../web/config.mjs';
import { createAiClient, traceOnly, RETRY_STATUS } from '../../ai-client.mjs';
import { createEventApi, STATE_DEFAULTS } from '../../event-api.mjs';
import { openDb } from '../../web/sqlite-db.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
let failed = 0;
const ok = (c, m) => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'al-auth-ai-'));
const cleanups = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64u = (x) => Buffer.from(x).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const listen = (server) => new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));
const memLog = () => { const lines = []; const mk = (level) => (msg, extra) => lines.push({ level, msg, ...(extra ?? {}) }); return { lines, debug: mk('debug'), info: mk('info'), warn: mk('warn'), error: mk('error') }; };

// ---------------------------------------------------------------- mock PingIdentity
const CLIENT_ID = 'activity-log', CLIENT_SECRET = 'idp-client-secret', AUDIENCE = 'activity-log-api', GROUP = 'SOC-Analysts';
function newKey(kid, type, curve) {
  const { publicKey, privateKey } = type === 'rsa' ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }) : crypto.generateKeyPairSync('ec', { namedCurve: curve });
  return { kid, kty: type === 'rsa' ? 'RSA' : 'EC', priv: privateKey, pub: publicKey, jwk: publicKey.export({ format: 'jwk' }) };
}
async function startIdp() {
  const keys = { rsa1: newKey('rsa1', 'rsa'), ec1: newKey('ec1', 'ec', 'P-256'), ec384: newKey('ec384', 'ec', 'P-384') };
  const st = { published: ['rsa1', 'ec1', 'ec384'], badIssuer: false, jwksFetches: 0, tokenCalls: 0, lastTokenAuth: null };
  const codes = new Map();
  let issuer = '';
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/.well-known/openid-configuration') {
      return send(200, { issuer: st.badIssuer ? 'https://evil.example' : issuer, authorization_endpoint: `${issuer}/as/authorization.oauth2`, token_endpoint: `${issuer}/as/token.oauth2`,
        jwks_uri: `${issuer}/pf/JWKS`, end_session_endpoint: `${issuer}/idp/startSLO.ping`, code_challenge_methods_supported: ['plain', 'S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'], id_token_signing_alg_values_supported: ['RS256', 'ES256'] });
    }
    if (u.pathname === '/pf/JWKS') {
      st.jwksFetches++;
      return send(200, { keys: st.published.map((k) => ({ ...keys[k].jwk, kid: k, use: 'sig', ...(keys[k].kty === 'EC' ? { alg: keys[k].jwk.crv === 'P-256' ? 'ES256' : 'ES384' } : {}) })) });
    }
    if (u.pathname === '/as/token.oauth2' && req.method === 'POST') {
      st.tokenCalls++;
      let body = ''; for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      st.lastTokenAuth = req.headers.authorization ?? null;
      const [id, secret] = Buffer.from(String(req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString().split(':').map(decodeURIComponent);
      if (id !== CLIENT_ID || secret !== CLIENT_SECRET) return send(401, { error: 'invalid_client' });
      const c = codes.get(f.get('code'));
      codes.delete(f.get('code'));                                            // single use
      if (!c || f.get('grant_type') !== 'authorization_code' || f.get('redirect_uri') !== c.redirect_uri) return send(400, { error: 'invalid_grant' });
      if (b64u(crypto.createHash('sha256').update(f.get('code_verifier') ?? '').digest()) !== c.challenge) return send(400, { error: 'invalid_grant', error_description: 'PKCE' });
      const t = nowS();
      return send(200, { token_type: 'Bearer', expires_in: 300,
        id_token: sign({ iss: issuer, aud: CLIENT_ID, sub: c.sub, name: c.name, nonce: c.nonce, groups: c.groups, iat: t, exp: t + 300 }, 'rsa1'),
        access_token: sign({ iss: issuer, aud: AUDIENCE, sub: c.sub, groups: c.groups, iat: t, exp: t + 300 }, 'rsa1') });
    }
    send(404, { error: 'not found' });
  });
  const port = await listen(server);
  issuer = `http://127.0.0.1:${port}`;
  function sign(payload, kid, { alg, header = {}, key = kid } = {}) {
    const k = keys[key];
    const a = alg ?? (k.kty === 'RSA' ? 'RS256' : k.jwk.crv === 'P-256' ? 'ES256' : 'ES384');
    const h = b64u(JSON.stringify({ alg: a, typ: 'JWT', kid, ...header }));
    const p = b64u(JSON.stringify(payload));
    const hash = { RS256: 'sha256', RS384: 'sha384', RS512: 'sha512', ES256: 'sha256', ES384: 'sha384' }[a] ?? 'sha256';
    const data = Buffer.from(`${h}.${p}`);
    const sig = k.kty === 'EC' ? crypto.sign(hash, data, { key: k.priv, dsaEncoding: 'ieee-p1363' }) : crypto.sign(hash, data, k.priv);
    return `${h}.${p}.${b64u(sig)}`;
  }
  return {
    issuer, st, keys, sign, close: () => server.close(),
    addKey(kid, type, curve) { keys[kid] = newKey(kid, type, curve); },
    issueCode(c) { const code = b64u(crypto.randomBytes(16)); codes.set(code, c); return code; },
    claims: (over = {}) => ({ iss: issuer, aud: AUDIENCE, sub: 'ana', name: 'Ana Analyst', groups: [GROUP], iat: nowS(), exp: nowS() + 300, ...over }),
  };
}

try {
  const idp = await startIdp();
  cleanups.push(() => idp.close());
  const SESSION_SECRET = crypto.randomBytes(36).toString('base64');
  const oidcEnv = (over = {}) => ({ OIDC_MODE: 'oidc', OIDC_ISSUER_URL: idp.issuer, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: CLIENT_SECRET,
    OIDC_REDIRECT_URI: 'http://localhost:3999/auth/callback', OIDC_AUDIENCE: AUDIENCE, AL_SESSION_SECRET: SESSION_SECRET, OIDC_REQUIRED_GROUPS: GROUP, ...over });
  const bearer = (t) => ({ headers: { authorization: `Bearer ${t}` } });

  // ====================================================================== auth.mjs: oidc, bearer tokens
  {
    const log = memLog();
    const auth = createAuthProvider(loadConfig(oidcEnv()), { log, jwksCooldownMs: 0 });
    cleanups.push(() => auth.close());
    ok(auth.isReady() === false, 'oidc: not ready before discovery');
    const early = await auth.authenticate(bearer(idp.sign(idp.claims(), 'rsa1')));
    ok(early.ok === false && early.status === 503, 'oidc: requests before discovery are 503, not let in');
    ok(await auth.start() === true && auth.isReady() && idp.st.jwksFetches === 1, 'oidc: discovery + JWKS loaded, ready');

    const accept = async (tok, label) => { const r = await auth.authenticate(bearer(tok)); ok(r.ok === true && r.user.sub === 'ana' && r.user.via === 'bearer', `bearer accepted: ${label}`); return r; };
    const reject = async (tok, label, status = 401) => { const r = await auth.authenticate(bearer(tok)); ok(r.ok === false && r.status === status, `bearer rejected (${status}): ${label}${r.ok ? ' — WAS ACCEPTED' : ''}`); return r; };

    const r1 = await accept(idp.sign(idp.claims(), 'rsa1'), 'RS256');
    ok(r1.user.name === 'Ana Analyst' && JSON.stringify(r1.user.groups) === `["${GROUP}"]`, 'bearer: name and groups from the claims');
    await accept(idp.sign(idp.claims(), 'ec1'), 'ES256 (P-256, IEEE P1363 signature)');
    await accept(idp.sign(idp.claims(), 'ec384'), 'ES384 (P-384)');
    await accept(idp.sign(idp.claims(), 'rsa1', { alg: 'RS512' }), 'RS512 with the same RSA key');
    await accept(idp.sign(idp.claims({ aud: ['other', AUDIENCE] }), 'rsa1'), 'audience in an array');
    await accept(idp.sign(idp.claims({ groups: `Other,${GROUP}` }), 'rsa1'), 'groups as a comma-separated string');
    await accept(idp.sign(idp.claims({ exp: nowS() - 30 }), 'rsa1'), 'expired 30 s ago (within 60 s clock skew)');
    const r = await auth.authenticate({ headers: { authorization: `bearer ${idp.sign(idp.claims(), 'rsa1')}` } });
    ok(r.ok, 'bearer: scheme is case-insensitive');

    const bad = await reject(idp.sign(idp.claims({ exp: nowS() - 120 }), 'rsa1'), 'expired');
    ok(/invalid_token/.test(bad.headers['WWW-Authenticate']) && JSON.parse(bad.body).error === 'invalid token', 'bearer: rejection says invalid_token and nothing more');
    ok(log.lines.some((l) => l.msg === 'bearer token rejected' && l.reason === 'expired'), 'bearer: the reason is logged server-side');
    await reject(idp.sign(idp.claims({ exp: undefined }), 'rsa1'), 'no exp');
    await reject(idp.sign(idp.claims({ nbf: nowS() + 600 }), 'rsa1'), 'not yet valid (nbf)');
    await reject(idp.sign(idp.claims({ iat: nowS() + 600 }), 'rsa1'), 'issued in the future (iat)');
    await reject(idp.sign(idp.claims({ iss: 'https://evil.example' }), 'rsa1'), 'wrong issuer');
    await reject(idp.sign(idp.claims({ iss: `${idp.issuer}/` }), 'rsa1'), 'issuer with a trailing slash (exact match only)');
    await reject(idp.sign(idp.claims({ aud: 'some-other-api' }), 'rsa1'), 'wrong audience');
    await reject(idp.sign(idp.claims({ aud: CLIENT_ID }), 'rsa1'), 'an ID token (aud = client id) used as an API token');
    await reject(idp.sign(idp.claims({ sub: '' }), 'rsa1'), 'no subject');
    await reject(idp.sign(idp.claims({ groups: ['Other'] }), 'rsa1'), 'not in the required group', 403);
    await reject(idp.sign(idp.claims({ groups: undefined }), 'rsa1'), 'no groups claim', 403);

    const [h, p] = idp.sign(idp.claims(), 'rsa1').split('.');
    const noneHeader = b64u(JSON.stringify({ alg: 'none', typ: 'JWT', kid: 'rsa1' }));
    await reject(`${noneHeader}.${p}.`, 'alg=none, empty signature');
    await reject(`${noneHeader}.${p}.${b64u('x')}`, 'alg=none with a signature');
    const hsHeader = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: 'rsa1' }));
    const pem = idp.keys.rsa1.pub.export({ type: 'spki', format: 'pem' });
    await reject(`${hsHeader}.${p}.${b64u(crypto.createHmac('sha256', pem).update(`${hsHeader}.${p}`).digest())}`, 'HS256 signed with the public key (alg confusion)');
    const forged = b64u(JSON.stringify(idp.claims({ sub: 'mallory' })));
    await reject(`${h}.${forged}.${idp.sign(idp.claims(), 'rsa1').split('.')[2]}`, 'claims changed after signing');
    await reject(idp.sign(idp.claims(), 'rsa1', { alg: 'ES256' }).replace(/\.[^.]+$/, `.${b64u(crypto.randomBytes(64))}`), 'ES256 header on an RSA key (kty mismatch)');
    await reject(idp.sign(idp.claims(), 'ec1', { alg: 'ES384', key: 'ec384' }), 'ES384 signature on the P-256 key (curve/alg mismatch)');
    await reject(idp.sign(idp.claims(), 'ec1', { alg: 'RS256', key: 'rsa1' }), 'RS256 claiming the EC key id (kty mismatch)');
    await reject(idp.sign(idp.claims(), 'rsa1', { header: { crit: ['exp'] } }), 'unknown critical header');
    await reject('not-a-jwt', 'garbage');
    await reject(`${h}.${p}`, 'two parts');
    await reject('a'.repeat(17_000), 'oversized token');

    // key rotation: a new key appears, the old one is withdrawn
    idp.addKey('rsa2', 'rsa');
    idp.st.published = ['rsa2', 'ec1'];
    const before = idp.st.jwksFetches;
    await accept(idp.sign(idp.claims(), 'rsa2'), 'a token from a rotated-in key (unknown kid → JWKS refetched)');
    ok(idp.st.jwksFetches === before + 1, 'rotation: exactly one JWKS refetch');
    await reject(idp.sign(idp.claims(), 'rsa1'), 'a token from the rotated-out key');
    await reject(idp.sign(idp.claims(), 'nobody', { key: 'rsa2' }), 'an unknown kid');
    idp.st.published = ['rsa1', 'rsa2', 'ec1', 'ec384'];
    await accept(idp.sign(idp.claims(), 'rsa1'), 'the old key again once it is re-published');

    const verified = await auth.verify(idp.sign(idp.claims({ aud: CLIENT_ID, nonce: 'n1' }), 'rsa1'), { audience: CLIENT_ID, nonce: 'n1' });
    ok(verified.sub === 'ana', 'verify(): ID token with nonce');
    let nonceErr = null; try { await auth.verify(idp.sign(idp.claims({ aud: CLIENT_ID, nonce: 'n1' }), 'rsa1'), { audience: CLIENT_ID, nonce: 'n2' }); } catch (e) { nonceErr = e; }
    ok(nonceErr?.status === 401, 'verify(): wrong nonce rejected');
    let azpErr = null; try { await auth.verify(idp.sign(idp.claims({ aud: [CLIENT_ID, 'x'], azp: 'x' }), 'rsa1'), { audience: CLIENT_ID }); } catch (e) { azpErr = e; }
    ok(azpErr?.status === 401, 'verify(): ID token for several audiences must be authorised for this client (azp)');
  }
  {
    // a cooldown stops unknown kids from hammering the IdP
    const auth = createAuthProvider(loadConfig(oidcEnv()), { jwksCooldownMs: 60_000 });
    await auth.start();
    const n = idp.st.jwksFetches;
    for (let i = 0; i < 5; i++) await auth.authenticate(bearer(idp.sign(idp.claims(), `ghost${i}`, { key: 'rsa1' })));
    ok(idp.st.jwksFetches === n, 'rotation: unknown kids within the cooldown don\'t refetch the JWKS');
    auth.close();
  }
  {
    const port = await freePort();                       // nothing listening
    const log = memLog();
    const down = createAuthProvider(loadConfig(oidcEnv({ OIDC_ISSUER_URL: `http://127.0.0.1:${port}` })), { log, retryMs: 60_000 });
    ok(await down.start() === false && !down.isReady(), 'oidc: IdP down → not ready (retries in the background)');
    const r = await down.authenticate({ headers: {} });
    ok(r.status === 503 && log.lines.some((l) => l.msg === 'oidc not ready, retrying'), 'oidc: IdP down → 503 and a warning');
    down.close();
    idp.st.badIssuer = true;
    const wrong = createAuthProvider(loadConfig(oidcEnv()), { log, retryMs: 60_000 });
    ok(await wrong.start() === false && log.lines.some((l) => /issuer in the document/.test(l.reason ?? '')), 'oidc: discovery document for another issuer is refused');
    wrong.close();
    idp.st.badIssuer = false;
  }

  // ====================================================================== auth.mjs: other modes + helpers
  {
    const proxy = createAuthProvider(loadConfig({ OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: `${GROUP},SOC-Leads` }));
    ok((await proxy.authenticate({ headers: {} })).status === 401, 'proxy: no user header → 401');
    ok((await proxy.authenticate({ headers: { 'x-forwarded-user': 'ana' } })).status === 403, 'proxy: user without a required group → 403');
    const pr = await proxy.authenticate({ headers: { 'x-forwarded-user': 'ana', 'x-forwarded-groups': `Other, ${GROUP}` } });
    ok(pr.ok && pr.user.sub === 'ana' && pr.user.groups.includes(GROUP) && pr.user.via === 'proxy', 'proxy: user in a required group is let in');
    ok((await proxy.authenticate({ headers: { 'x-forwarded-user': 'ana\r\nx: y', 'x-forwarded-groups': GROUP } })).status === 401, 'proxy: user header with control characters → 401');
    const open = createAuthProvider(loadConfig({ OIDC_MODE: 'proxy', OIDC_USER_HEADER: 'x-auth-request-email' }));
    ok((await open.authenticate({ headers: { 'x-auth-request-email': 'ana@corp.example' } })).ok, 'proxy: custom header, no groups required');
    const me = await open.handle({ method: 'GET', headers: { 'x-auth-request-email': 'ana@corp.example' } }, new URL('http://x/auth/me'));
    ok(me.status === 200 && JSON.parse(me.body).user.sub === 'ana@corp.example' && JSON.parse(me.body).mode === 'proxy', 'proxy: /auth/me');
    ok((await open.handle({ method: 'GET', headers: {} }, new URL('http://x/auth/login'))).status === 404, 'proxy: no /auth/login');

    const basic = createAuthProvider(loadConfig({ AL_PASSWORD: 'correct horse battery' }));
    const hdr = (u, p, s = 'Basic') => ({ headers: { authorization: `${s} ${Buffer.from(`${u}:${p}`).toString('base64')}` } });
    ok((await basic.authenticate(hdr('anyone', 'correct horse battery'))).ok && (await basic.authenticate(hdr('x', 'correct horse battery'))).ok, 'basic: any user name with the password');
    const br = await basic.authenticate(hdr('anyone', 'wrong'));
    ok(br.status === 401 && br.headers['WWW-Authenticate'] === 'Basic realm="Activity Log", charset="UTF-8"', 'basic: wrong password → 401 with the same challenge as before');
    ok(!(await basic.authenticate(hdr('anyone', 'correct horse battery', 'Bearer'))).ok && !(await basic.authenticate({ headers: {} })).ok, 'basic: other schemes and no header refused');
    ok((await basic.authenticate(hdr('a', 'correct horse battery:with:colons'))).ok === false && (await createAuthProvider(loadConfig({ AL_PASSWORD: 'p:a:ss-long-enough' })).authenticate(hdr('u', 'p:a:ss-long-enough'))).ok,
      'basic: passwords may contain colons');

    const none = createAuthProvider(loadConfig({}));
    ok((await none.authenticate({ headers: {} })).ok && none.isReady() && none.mode === 'none', 'none: everyone (localhost only)');

    ok(safeReturn('/x?y=1') === '/x?y=1' && ['//evil.com', '/\\evil.com', 'https://evil.com', 'javascript:alert(1)', '/auth/login', '/a\nb', null].every((x) => safeReturn(x) === '/'), 'safeReturn: same-site paths only (no open redirect)');
    ok(JSON.stringify(parseCookies('a=1; b=x=y; a=2;bad; c=')) === '{"a":"1","b":"x=y","c":""}', 'parseCookies');
    ok(JSON.stringify(groupsOf({ groups: [' A ', 'A', 5, 'B\nC', 'D\n'] })) === '["A","D"]', 'groupsOf: trimmed, de-duplicated, strings only, no control characters');
  }

  // ====================================================================== ai-client.mjs
  {
    const calls = [];
    let script = [];
    const okBody = { choices: [{ message: { role: 'assistant', content: '{"ok":true}' } }] };
    const fake = http.createServer(async (req, res) => {
      let body = ''; for await (const c of req) body += c;
      calls.push({ url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
      if (req.url === '/v1/models') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":[{"id":"m"}]}'); }
      const s = script.shift() ?? { status: 200, body: okBody };
      res.writeHead(s.status, { 'Content-Type': 'application/json', ...(s.headers ?? {}) });
      res.end(JSON.stringify(s.body ?? { error: `status ${s.status}` }));
    });
    const port = await listen(fake);
    cleanups.push(() => fake.close());
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const client = (o = {}) => createAiClient({ baseUrl, apiKey: 'sk-real-key', model: 'm', retryBaseMs: 1, ...o });
    const run = async (steps, o, fn = (c) => c.chat([{ role: 'user', content: 'hi' }])) => {
      calls.length = 0; script = steps.map((s) => (typeof s === 'number' ? { status: s, ...(s === 200 ? { body: okBody } : {}) } : s));
      try { return { value: await fn(client(o)), n: calls.length }; } catch (e) { return { error: e, n: calls.length }; }
    };
    ok(JSON.stringify(RETRY_STATUS) === '[429,502,503,504]', 'retry: only 429/502/503/504 are transient');
    let r = await run([503, 503, 200]);
    ok(!r.error && r.n === 3 && r.value.choices, `retry: 503, 503, then success (2 retries) ${r.error?.message ?? ''} n=${r.n}`);
    r = await run([{ status: 429, headers: { 'Retry-After': '0' } }, 200]);
    ok(!r.error && r.n === 2, 'retry: 429 with Retry-After');
    r = await run([502, 504, 200]);
    ok(!r.error && r.n === 3, 'retry: 502 and 504');
    r = await run([503, 503, 503, 200]);
    ok(r.error && r.n === 3 && /503/.test(r.error.message) && r.error.code === 'ai_error', 'retry: gives up after 2 retries (3 calls)');
    r = await run([401]);
    ok(r.error?.code === 'ai_auth' && r.n === 1, 'retry: never on 401');
    r = await run([403]);
    ok(r.error?.code === 'ai_auth' && r.n === 1, 'retry: never on 403');
    r = await run([400, 200]);
    ok(r.error && r.n === 1, 'retry: never on 400');
    r = await run([{ status: 404, body: { error: 'model not found' } }]);
    ok(r.error && r.n === 1 && /isn’t available/.test(r.error.message), 'retry: never on 404 (model missing)');
    r = await run([500, 200]);
    ok(r.error && r.n === 1, 'retry: never on a plain 500');
    r = await run([503, 200], { retries: 0 });
    ok(r.error && r.n === 1, 'retry: retries:0 turns it off');
    r = await run([503, 503, 503, 503, 200], { retries: 10 });
    ok(r.error && r.n === 3, 'retry: at most 2 retries even if asked for more');
    r = await run([{ status: 400, body: { error: 'unknown parameter reasoning_effort' } }, 200], {}, (c) => c.json('sys', 'user'));
    ok(!r.error && r.value.ok === true && r.n === 2 && calls[0].body.reasoning_effort === 'none' && !('reasoning_effort' in calls[1].body), 'json(): the no-reasoning fallback still works');

    r = await run([200], { traceHeaders: () => ({ traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', 'X-Request-Id': 'req-9', authorization: 'Bearer stolen', 'x-custom': '1', 'x-b3-sampled': 'bad\r\nvalue' }) },
      (c) => c.chat([{ role: 'user', content: 'hi' }], { traceHeaders: { 'x-b3-traceid': '80f198ee56343ba864fe8b2a57d3eff7', cookie: 'sid=1' } }));
    const hd = calls[0]?.headers ?? {};
    ok(hd.traceparent?.startsWith('00-4bf9') && hd['x-request-id'] === 'req-9' && hd['x-b3-traceid'] === '80f198ee56343ba864fe8b2a57d3eff7', 'trace: client-level and per-call trace headers forwarded');
    ok(hd.authorization === 'Bearer sk-real-key' && !('x-custom' in hd) && !('cookie' in hd) && !('x-b3-sampled' in hd), 'trace: only allow-listed trace headers; can\'t override the key or inject headers');
    r = await run([200], { traceHeaders: { traceparent: '00-11111111111111111111111111111111-2222222222222222-01' } }, (c) => c.json('s', 'u', { traceHeaders: { 'x-request-id': 'per-call' } }));
    ok(calls[0].headers.traceparent?.startsWith('00-1111') && calls[0].headers['x-request-id'] === 'per-call', 'trace: json() forwards trace headers too');
    r = await run([], { traceHeaders: () => ({ 'x-request-id': 'check-1' }) }, (c) => c.check());
    ok(r.value?.up === true && calls[0].headers['x-request-id'] === 'check-1', 'trace: check() forwards trace headers');
    ok(JSON.stringify(traceOnly({ TraceParent: 'x', Host: 'y' })) === '{"traceparent":"x"}', 'traceOnly() filters and lower-cases');

    r = await run([200], { validateUrl: () => false });
    ok(r.error?.code === 'ai_blocked' && r.n === 0 && /allowed AI endpoints/.test(r.error.message), 'egress: a blocked address is never called');
    r = await run([], { validateUrl: () => false }, (c) => c.check());
    ok(r.value?.up === false && /allowed/.test(r.value.error) && r.n === 0, 'egress: check() reports a blocked address without calling it');
    r = await run([200], { validateUrl: () => { throw new Error('boom'); } });
    ok(r.error?.code === 'ai_blocked' && r.n === 0, 'egress: a failing validator blocks (fails closed)');
    let seenUrl = null;
    r = await run([200], { validateUrl: (u) => { seenUrl = u; return true; } });
    ok(!r.error && seenUrl === baseUrl, 'egress: the validator sees the endpoint address');
    ok(!/^\s*import\s/m.test(fs.readFileSync(path.join(ROOT, 'ai-client.mjs'), 'utf8')), 'ai-client.mjs still has no imports (runs in the extension and the page)');

    // ai-service: Settings › AI model refuses addresses outside the policy (400) and keeps the old settings
    const db = openDb(path.join(TMP, 'svc.db'));
    cleanups.push(() => db.close());
    const state = { get: async () => db.getState(STATE_DEFAULTS), set: async (x) => db.setState(STATE_DEFAULTS, x) };
    const recorder = { name: 'web-container', started() {}, stopped() {}, restarted() {}, windows: async () => [], storage: async () => ({ kind: 'server', label: 'vol' }) };
    const { api } = createEventApi({ db, state, flavour: 'web', kv: db.kv, recorder, log: memLog(), aiClientOptions: { validateUrl: (u) => new URL(u).hostname === '127.0.0.1' } });
    const post = async (b) => { const x = await api(new Request('http://local/api/ai', { method: 'POST', body: JSON.stringify(b) })); return { status: x.status, j: await x.json() }; };
    let s = await post({ baseUrl: 'https://api.openai.com/v1', model: 'gpt' });
    ok(s.status === 400 && /allowed AI endpoints/.test(s.j.error) && (await db.kv.get('ai')) === undefined, 'egress: saving an address outside the policy is 400 and nothing is saved');
    s = await post({ baseUrl: 'https://api.openai.com/v1', model: 'gpt', test: true });
    ok(s.status === 400, 'egress: testing an address outside the policy is 400 too');
    s = await post({ baseUrl, model: 'm' });
    ok(s.status === 200 && s.j.baseUrl === baseUrl && s.j.status?.up === true, 'egress: an allowed address saves and connects');
  }

  // ====================================================================== the hardened web/server.mjs over HTTP
  function req(port, p, { method = 'GET', host = 'localhost', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: p, method, agent: false, headers: { Host: `${host}:${port}`, ...headers } }, (res) => {
        const chunks = []; res.on('data', (c) => chunks.push(c));
        res.on('end', () => { const text = Buffer.concat(chunks).toString(); let j = null; try { j = JSON.parse(text); } catch {} resolve({ status: res.statusCode, headers: res.headers, text, j }); });
      });
      r.on('error', reject);
      r.end(body);
    });
  }
  const baseEnv = () => ({ PATH: process.env.PATH, HOME: process.env.HOME ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', NODE_NO_WARNINGS: '1' });
  async function startServer(name, extra, port) {
    port ??= await freePort();
    const data = path.join(TMP, name);
    const p = spawn(process.execPath, ['web/server.mjs'], { cwd: ROOT, env: { ...baseEnv(), AL_DATA: data, AL_PORT: String(port), ...extra } });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    let exitCode; const exited = new Promise((res) => p.on('exit', (c) => { exitCode = c; res(c); }));
    cleanups.push(() => p.kill('SIGKILL'));
    for (let i = 0; i < 100; i++) {
      if (exitCode !== undefined) return { exitCode, out };
      try { if ((await req(port, '/healthz')).status === 200) break; } catch {}
      await sleep(100);
    }
    const logs = () => out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { unparsed: l }; } });
    return { port, data, proc: p, exited, out: () => out, logs, exitCode: () => exitCode };
  }

  // a tiny AI endpoint that records the headers it is sent
  const aiSeen = [];
  const ai = http.createServer((q, s) => { aiSeen.push({ url: q.url, headers: q.headers }); s.writeHead(200, { 'Content-Type': 'application/json' }); s.end('{"data":[{"id":"fake-model"}]}'); });
  const aiPort = await listen(ai);
  cleanups.push(() => ai.close());

  {
    const port = await freePort();
    const s = await startServer('oidc', { ...oidcEnv({ OIDC_REDIRECT_URI: `http://localhost:${port}/auth/callback` }), AL_SHUTDOWN_GRACE_MS: '3000',
      AI_BASE_URL: `http://127.0.0.1:${aiPort}/v1`, AI_MODEL: 'fake-model', AI_VISION: '0' }, port);
    ok(s.exitCode() === undefined, `server (oidc) started${s.exitCode() !== undefined ? `: ${s.out?.() ?? s.out}` : ''}`);
    let r = await req(port, '/healthz', { host: 'kubelet.internal' });
    ok(r.status === 200 && r.j?.ok === true && r.j.region === 'local', '/healthz: 200 { ok, region } without Host check or sign-in');
    for (let i = 0; i < 50 && (r = await req(port, '/readyz')).status !== 200; i++) await sleep(100);
    ok(r.status === 200 && r.j?.ok === true && r.j.checks?.db === true && r.j.checks.auth === true && r.j.checks.draining === false, '/readyz: 200 once the database answers and OIDC is ready');
    r = await req(port, '/api/status');
    ok(r.status === 401 && r.j?.error === 'not signed in' && !!r.headers['x-request-id'], 'oidc: API without credentials → 401 (with a request id)');
    r = await req(port, '/', { headers: { accept: 'text/html,application/xhtml+xml' } });
    ok(r.status === 302 && r.headers.location === '/auth/login?return=%2F', 'oidc: a browser opening the page is sent to sign in');
    r = await req(port, '/manifest.webmanifest');
    ok(r.status === 200, 'oidc: the web app manifest stays public (browsers fetch it without cookies)');
    const tok = idp.sign(idp.claims(), 'rsa1');
    r = await req(port, '/api/status', { headers: { authorization: `Bearer ${tok}`, 'x-request-id': 'test-req-42' } });
    ok(r.status === 200 && r.j?.features && r.headers['x-request-id'] === 'test-req-42', 'oidc: valid Bearer token → 200, x-request-id echoed');
    ok(r.j && !('account' in r.j), 'status.account: not sent to API clients with a Bearer token (no browser badge)');
    r = await req(port, '/api/status', { headers: { authorization: `Bearer ${idp.sign(idp.claims({ aud: 'nope' }), 'rsa1')}` } });
    ok(r.status === 401 && /invalid_token/.test(r.headers['www-authenticate'] ?? ''), 'oidc: wrong-audience token → 401 invalid_token');
    r = await req(port, '/api/status', { headers: { authorization: `Bearer ${idp.sign(idp.claims({ groups: [] }), 'ec1')}` } });
    ok(r.status === 403, 'oidc: token without the required group → 403');
    r = await req(port, '/api/status', { host: 'evil.example', headers: { authorization: `Bearer ${tok}` } });
    ok(r.status === 403, 'oidc: Host check still applies to the app');

    // trace headers reach the AI model
    aiSeen.length = 0;
    // (Settings › AI model › Test: always calls the model, unlike the cached status check)
    r = await req(port, '/api/ai', { method: 'POST', body: JSON.stringify({ baseUrl: `http://127.0.0.1:${aiPort}/v1`, model: 'fake-model', test: true }), headers: { authorization: `Bearer ${tok}`, 'x-sp-viewer': '1', 'content-type': 'application/json', 'x-request-id': 'trace-req-1', traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', 'x-b3-traceid': '80f198ee56343ba864fe8b2a57d3eff7' } });
    const seen = aiSeen.find((x) => x.url === '/v1/models')?.headers ?? {};
    ok(r.status === 200 && r.j?.up === true && seen['x-request-id'] === 'trace-req-1' && seen.traceparent?.startsWith('00-4bf9') && seen['x-b3-traceid'] === '80f198ee56343ba864fe8b2a57d3eff7',
      'trace: x-request-id, traceparent and x-b3-* are forwarded to the AI model');
    ok(!('authorization' in seen) || !seen.authorization.includes(tok), 'trace: the user\'s token is never forwarded to the AI model');

    // browser sign-in: Authorization Code + PKCE
    const cookieOf = (res, name) => (res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`));
    async function signIn({ groups = [GROUP], ret = '/', tamperState = false } = {}) {
      const login = await req(port, `/auth/login?return=${encodeURIComponent(ret)}`);
      const loc = new URL(login.headers.location ?? 'http://none/');
      const q = loc.searchParams;
      const tx = cookieOf(login, 'al_login');
      const code = idp.issueCode({ challenge: q.get('code_challenge'), nonce: q.get('nonce'), redirect_uri: q.get('redirect_uri'), sub: 'ana', name: 'Ana Analyst', groups });
      const cb = await req(port, `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(tamperState ? 'x' + q.get('state') : q.get('state'))}`, { headers: { cookie: tx ?? '' } });
      return { login, loc, q, tx, code, cb, session: cookieOf(cb, 'al_session') };
    }
    const f = await signIn({ ret: '/?view=sessions' });
    ok(f.login.status === 302 && f.loc.origin === idp.issuer && f.loc.pathname === '/as/authorization.oauth2', '/auth/login → the IdP\'s authorization endpoint');
    ok(f.q.get('response_type') === 'code' && f.q.get('client_id') === CLIENT_ID && f.q.get('code_challenge_method') === 'S256' && /^[\w-]{43}$/.test(f.q.get('code_challenge'))
      && f.q.get('scope').split(' ').includes('openid') && f.q.get('state')?.length >= 43 && f.q.get('nonce')?.length >= 43, 'login request: code flow, PKCE S256, openid scope, random state + nonce');
    const txLine = (f.login.headers['set-cookie'] ?? []).find((c) => c.startsWith('al_login=')) ?? '';
    ok(/HttpOnly/.test(txLine) && /SameSite=Lax/.test(txLine) && /Max-Age=600/.test(txLine), 'login cookie: HttpOnly, SameSite=Lax, 10 minutes');
    ok(f.cb.status === 302 && f.cb.headers.location === '/?view=sessions' && !!f.session, '/auth/callback → back where the user started, with a session cookie');
    ok(/^Basic /.test(idp.st.lastTokenAuth ?? ''), 'token exchange authenticates the client (client_secret_basic) and passes PKCE');
    const sessLine = (f.cb.headers['set-cookie'] ?? []).find((c) => c.startsWith('al_session=')) ?? '';
    ok(/HttpOnly/.test(sessLine) && /SameSite=Lax/.test(sessLine) && /Path=\//.test(sessLine) && !/Secure/.test(sessLine), 'session cookie: HttpOnly, SameSite=Lax (Secure only on https)');
    ok((f.cb.headers['set-cookie'] ?? []).some((c) => /^al_login=;/.test(c) && /Max-Age=0/.test(c)), 'callback clears the login cookie');
    r = await req(port, '/auth/me', { headers: { cookie: f.session } });
    ok(r.status === 200 && r.j?.user?.sub === 'ana' && r.j.user.name === 'Ana Analyst' && r.j.via === 'session' && r.j.mode === 'oidc', '/auth/me with the session cookie');
    r = await req(port, '/api/sessions', { headers: { cookie: f.session } });
    ok(r.status === 200 && Array.isArray(r.j?.sessions), 'the session cookie opens the API');
    r = await req(port, '/api/status', { headers: { cookie: f.session } });
    ok(r.status === 200 && r.j?.features && r.j.account?.name === 'Ana Analyst' && r.j.account.signOut === '/auth/logout' && r.j.account.signIn === '/auth/login'
      && Object.keys(r.j.account).sort().join() === 'name,signIn,signOut', 'status.account: signed-in browser gets its name + sign-out/sign-in paths only (no sub, no groups)');
    const [payload, mac] = f.session.slice('al_session='.length).split('.');
    const evil = b64u(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), sub: 'mallory' }));
    r = await req(port, '/auth/me', { headers: { cookie: `al_session=${evil}.${mac}` } });
    ok(r.status === 401, 'a tampered session cookie is refused');
    r = await req(port, `/auth/callback?code=${encodeURIComponent(f.code)}&state=${encodeURIComponent(f.q.get('state'))}`, { headers: { cookie: f.tx } });
    ok(r.status === 502 && r.j?.error === 'sign-in failed', 'replaying a used code fails (the IdP refuses it)');
    const st = await signIn({ tamperState: true });
    ok(st.cb.status === 400 && !st.session, 'callback with the wrong state → 400, no session');
    r = await req(port, `/auth/callback?code=x&state=y`);
    ok(r.status === 400, 'callback without the login cookie → 400');
    r = await req(port, `/auth/callback?error=access_denied&state=y`, { headers: { cookie: (await signIn()).tx } });
    ok(r.status === 401 && r.j?.error === 'sign-in was refused', 'callback with an IdP error → 401');
    const ng = await signIn({ groups: ['Other'] });
    ok(ng.cb.status === 403 && !ng.session, 'sign-in by someone outside the required group → 403, no session');
    const evilRet = await signIn({ ret: '//evil.example/x' });
    ok(evilRet.cb.headers.location === '/', 'return address is same-site only (no open redirect)');
    r = await req(port, '/auth/logout', { headers: { cookie: f.session } });
    const out = new URL(r.headers.location ?? 'http://none/');
    ok(r.status === 302 && out.pathname === '/idp/startSLO.ping' && out.searchParams.get('client_id') === CLIENT_ID
      && (r.headers['set-cookie'] ?? []).some((c) => /^al_session=;/.test(c) && /Max-Age=0/.test(c)), '/auth/logout clears the session and goes to the IdP\'s logout');
    r = await req(port, '/auth/me');
    ok(r.status === 401, '/auth/me without a session → 401');

    // HTTP 500: no internal detail leaves the server
    const raw = new DatabaseSync(path.join(s.data, 'activity-log.db'));
    raw.exec('PRAGMA busy_timeout = 2000');
    raw.prepare('INSERT INTO sessions (id, data) VALUES (?, ?)').run('2026-12-10_00-00-00', '{not json');
    raw.close();
    r = await req(port, '/api/sessions', { headers: { authorization: `Bearer ${tok}`, 'x-request-id': 'req-500' } });
    ok(r.status === 500 && JSON.stringify(r.j) === '{"error":"internal server error","requestId":"req-500"}' && r.headers['x-request-id'] === 'req-500',
      `500: generic body with the request id, nothing else (${r.text.slice(0, 120)})`);
    ok(!/JSON|position|at |\.mjs/.test(r.text), '500: no message or stack trace in the response');
    await sleep(100);
    const errLine = s.logs().find((l) => l.request_id === 'req-500' && l.level === 'error' && l.err);
    ok(errLine && /JSON/.test(errLine.err.message) && typeof errLine.err.stack === 'string', '500: the full error is logged server-side with the request id');

    // logs: JSON lines with region, request ids and no secrets
    const logs = s.logs();
    ok(logs.length > 5 && logs.every((l) => !l.unparsed && l.service === 'activity-log' && l.region === 'local' && l.ts), 'logs: every line is JSON with service, region, ts');
    ok(logs.some((l) => l.msg === 'request' && l.request_id === 'trace-req-1' && l.status === 200 && l.user === 'ana' && l.method === 'POST' && l.path === '/api/ai' && typeof l.duration_ms === 'number'), 'logs: one access line per request with request id, status and user');
    ok(!s.out().includes(SESSION_SECRET) && !s.out().includes(CLIENT_SECRET) && !s.out().includes(tok), 'logs: no secrets or tokens');

    // graceful shutdown: /readyz 503 while draining, in-flight requests finish, SQLite closed cleanly
    const slow = new Promise((resolve) => {
      const q = http.request({ host: '127.0.0.1', port, path: '/api/capture', method: 'POST', agent: false,
        headers: { Host: `localhost:${port}`, authorization: `Bearer ${tok}`, 'x-sp-viewer': '1', 'content-length': '4' } }, (res) => {
        let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
      });
      q.on('error', (e) => resolve({ error: e.message }));
      q.write(Buffer.from([0xff, 0xd8]));
      setTimeout(() => q.end(Buffer.from([0xff, 0xd9])), 600);         // finishes after SIGTERM
    });
    await sleep(100);
    s.proc.kill('SIGTERM');
    await sleep(150);
    r = await req(port, '/readyz');
    ok(r.status === 503 && r.j?.checks?.draining === true, '/readyz: 503 while draining');
    r = await req(port, '/healthz');
    ok(r.status === 200, '/healthz: still alive while draining');
    const done = await slow;
    ok(done.status === 409 && /not recording/.test(done.body ?? ''), `shutdown: an in-flight request still gets its answer (${JSON.stringify(done)})`);
    const code = await Promise.race([s.exited, sleep(8000).then(() => 'timeout')]);
    ok(code === 0, `shutdown: exits 0 within the grace period (${code})`);
    ok(s.logs().some((l) => l.msg === 'shutdown complete' && l.signal === 'SIGTERM'), 'shutdown: logged');
    ok(!fs.existsSync(path.join(s.data, 'activity-log.db-wal')) || fs.statSync(path.join(s.data, 'activity-log.db-wal')).size === 0, 'shutdown: SQLite closed cleanly (WAL checkpointed)');
  }

  // ---------------------------------------------------------------- production region: proxy sign-in + AI egress
  {
    const s = await startServer('prod', { REGION: 'east', OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: GROUP, AI_VISION: '0' });
    ok(s.exitCode() === undefined, 'server (REGION=east, proxy) started');
    const who = { 'x-forwarded-user': 'ana', 'x-forwarded-groups': GROUP };
    let r = await req(s.port, '/readyz');
    ok(r.status === 200 && r.j.region === 'east', '/readyz: proxy mode is ready at once; region reported');
    r = await req(s.port, '/api/status');
    ok(r.status === 401, 'proxy: no user header → 401');
    r = await req(s.port, '/api/status', { headers: { 'x-forwarded-user': 'ana' } });
    ok(r.status === 403, 'proxy: user outside the required group → 403');
    r = await req(s.port, '/api/status', { headers: who });
    ok(r.status === 200, 'proxy: user in the group → 200');
    ok(r.j?.account?.name === 'ana' && r.j.account.signOut === null && r.j.account.signIn === null, 'status.account (proxy): the name, no sign-out link (the proxy owns sign-out)');
    r = await req(s.port, '/auth/me', { headers: who });
    ok(r.status === 200 && r.j.user.sub === 'ana' && r.j.mode === 'proxy', 'proxy: /auth/me');
    const post = (b) => req(s.port, '/api/ai', { method: 'POST', headers: { ...who, 'x-sp-viewer': '1', 'content-type': 'application/json' }, body: JSON.stringify(b) });
    r = await post({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' });
    ok(r.status === 400 && /allowed AI endpoints/.test(r.j?.error) && r.j.code === 'ai_egress', 'egress: Settings can\'t point a production region at public SaaS AI (400, code ai_egress for the UI)');
    r = await post({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', test: true });
    ok(r.status === 400, 'egress: not even to test it');
    r = await post({ baseUrl: 'http://169.254.169.254/latest', model: 'x' });
    ok(r.status === 400, 'egress: cloud metadata address refused');
    r = await post({ baseUrl: `http://127.0.0.1:${aiPort}/v1`, model: 'fake-model' });
    ok(r.status === 200 && r.j?.status?.up === true, 'egress: an in-cluster/private endpoint is accepted');
    r = await req(s.port, '/api/ai', { headers: who });
    ok(r.status === 200 && r.j.baseUrl === `http://127.0.0.1:${aiPort}/v1`, 'egress: the allowed address was saved');
    s.proc.kill('SIGTERM');
    await Promise.race([s.exited, sleep(8000)]);
  }
  {
    const s = await startServer('prod-bad', { REGION: 'west', OIDC_MODE: 'proxy', AI_BASE_URL: 'https://api.openai.com/v1', AI_MODEL: 'gpt-4o' });
    ok(s.exitCode === 1 && /egress/.test(s.out) && s.out.trim().split('\n').every((l) => { try { return JSON.parse(l).level; } catch { return false; } }),
      'startup: a public AI_BASE_URL in a production region refuses to start (logged as JSON)');
  }
} catch (e) {
  failed++;
  console.log(`FAIL  crashed: ${e.stack}`);
} finally {
  for (const c of cleanups.reverse()) { try { c(); } catch {} }
  await sleep(200);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exitCode = failed ? 1 : 0;
