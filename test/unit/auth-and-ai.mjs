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
import { loadConfig, aiHostAllowed, isInternalHost } from '../../web/config.mjs';
import { createAiClient, traceOnly, RETRY_STATUS, modelIds, MAX_MODELS } from '../../ai-client.mjs';
import { createEventApi, STATE_DEFAULTS } from '../../event-api.mjs';
import { openDb } from '../../web/sqlite-db.mjs';
import { startFakeAi } from '../lib/fake-ai.mjs';
import { freePort } from '../lib/server.mjs';
const TEST_TRAINING_KEY = crypto.randomBytes(32).toString('base64');   // production regions need it while training is on; throwaway, made at run time

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
let failed = 0;
const ok = (c, m) => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'al-auth-ai-'));
const cleanups = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64u = (x) => Buffer.from(x).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);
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
    if (u.pathname === '/moved') { st.moved = (st.moved ?? 0) + 1; req.resume(); return send(200, {}); }
    if (u.pathname === '/as/token.oauth2' && req.method === 'POST') {
      if (st.tokenRedirect) { req.resume(); res.writeHead(307, { Location: `${issuer}/moved` }); return res.end(); }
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
    ok(typeof r.value?.hasModel === 'boolean' && JSON.stringify(r.value.models) === '["m"]', 'check(): returns the endpoint\'s model ids (for the Settings picker)');
    r = await run([], { model: '' }, (c) => c.listModels());
    ok(r.value?.up === true && JSON.stringify(r.value.models) === '["m"]' && calls[0]?.url === '/v1/models', 'listModels(): works before a model is chosen');
    r = await run([], { validateUrl: () => false, model: '' }, (c) => c.listModels());
    ok(r.value?.up === false && r.value.models.length === 0 && r.n === 0, 'listModels(): a blocked address is never called');
    ok(JSON.stringify(modelIds({ data: [{ id: 'b' }, { id: 'a' }, { id: 'model-10' }, { id: 'model-2' }, { id: 'a' }, { id: ' ' }, { id: 5 }, { id: 'x\ny' }, 'plain'] })) === '["a","b","model-2","model-10","plain"]'
      && JSON.stringify(modelIds({ models: [{ name: 'llama3' }] })) === '["llama3"]' && modelIds(null).length === 0 && modelIds({ data: 'x' }).length === 0,
      'modelIds(): OpenAI and Ollama shapes; sorted naturally, de-duplicated, strings without control characters only');
    ok(modelIds({ data: Array.from({ length: 500 }, (_, i) => ({ id: `m${i}` })) }).length === MAX_MODELS && modelIds({ data: [{ id: 'x'.repeat(201) }] }).length === 0, `modelIds(): at most ${MAX_MODELS} ids, each at most 200 characters`);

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
    const s = await startServer('oidc', { ...oidcEnv({ OIDC_REDIRECT_URI: `http://localhost:${port}/auth/callback` }), AL_SHUTDOWN_GRACE_MS: '3000', OIDC_ADMIN_GROUPS: 'al-admins',
      AI_BASE_URL: `http://127.0.0.1:${aiPort}/v1`, AI_MODEL: 'fake-model', AI_VISION: '0' }, port);
    ok(s.exitCode() === undefined, `server (oidc) started${s.exitCode() !== undefined ? `: ${s.out?.() ?? s.out}` : ''}`);
    let r = await req(port, '/healthz', { host: 'kubelet.internal' });
    ok(r.status === 200 && r.j?.ok === true && r.j.region === 'local', '/healthz: 200 { ok, region } without Host check or sign-in');
    for (let i = 0; i < 50 && (r = await req(port, '/readyz')).status !== 200; i++) await sleep(100);
    ok(r.status === 200 && r.j?.ok === true && r.j.checks?.db === true && r.j.checks.auth === true && r.j.checks.draining === false, '/readyz: 200 once the database answers and OIDC is ready');
    r = await req(port, '/api/status');
    ok(r.status === 401 && r.j?.error === 'not signed in' && !!r.headers['x-request-id'], 'oidc: API without credentials → 401 (with a request id)');
    r = await req(port, '/', { headers: { accept: 'text/html,application/xhtml+xml' } });
    ok(r.status === 302 && r.headers.location === '/auth/signin?return=%2F', 'oidc: a browser opening the page is sent to the sign-in screen');
    r = await req(port, '/?view=sessions', { headers: { accept: 'text/html' } });
    ok(r.status === 302 && r.headers.location === '/auth/signin?return=%2F%3Fview%3Dsessions', 'oidc: the sign-in screen remembers where the browser was going');

    // the sign-in screen (web/signin.mjs)
    const html = { accept: 'text/html,application/xhtml+xml' };
    r = await req(port, '/auth/signin?return=%2F%3Fview%3Dsessions', { headers: html });
    const csp = r.headers['content-security-policy'] ?? '';
    ok(r.status === 200 && /^text\/html/.test(r.headers['content-type']) && r.headers['cache-control'] === 'no-store', 'signin (oidc): 200 HTML, not cached');
    ok(/Sign in with PingIdentity SSO/.test(r.text) && r.text.includes('href="/auth/login?return=%2F%3Fview%3Dsessions"'), 'signin (oidc): "Sign in with PingIdentity SSO" goes to /auth/login with the return path');
    ok(/<span class="region"[^>]*>.*local<\/span>/.test(r.text) && /Activity Log<\/span>/.test(r.text), 'signin: wordmark and region tag');
    ok(/--ground: #002424/.test(r.text) && /@media \(prefers-color-scheme: light\)[^]*--ground: #f4f0e7/.test(r.text), 'signin: Patina Deep Teal tokens, Paper ones under prefers-color-scheme');
    ok(!/999px|border-radius: 50%/.test(r.text) && /--pt-tide: url\("data:image\/svg\+xml/.test(r.text) && !/@import|https:\/\//.test(r.text), 'signin: no pills, marks are inline masks, nothing fetched');
    ok(/class="pt-hide pt-living"/.test(r.text) && /<canvas class="pt-living__gl"/.test(r.text) && r.text.includes('<script src="/auth/living.js" defer></script>') && !/<script(?![^>]*src="\/auth\/living\.js")/i.test(r.text) && !/(src|href)="(https?:)?\/\//i.test(r.text) && !/@import/i.test(r.text) && (r.text.match(/url\(/gi) ?? []).length === (r.text.match(/url\("data:image\/svg\+xml;/g) ?? []).length, 'signin: Patina pt-living shader loaded same-origin only, zero inline scripts, zero external URLs');
    ok(/default-src 'none'/.test(csp) && /script-src 'self'/.test(csp) && !/script-src[^;]*'unsafe-/.test(csp) && /form-action 'self'/.test(csp) && /frame-ancestors 'none'/.test(csp) && r.headers['x-frame-options'] === 'DENY',
      `signin: served with its own strict CSP and the usual security headers (${csp})`);
    const lr = await req(port, '/auth/living.js');
    ok(lr.status === 200 && /^text\/javascript/.test(lr.headers['content-type']) && /#version 300 es/.test(lr.text) && /webgl2/.test(lr.text) && !/https?:\/\//.test(lr.text), 'signin: /auth/living.js serves the self-contained Patina pt-living WebGL2 shader');
    r = await req(port, '/auth/signin?signed_out=1', { headers: html });
    ok(r.status === 200 && /You have been signed out/.test(r.text) && /role="status"/.test(r.text) && />Sign in again</.test(r.text), 'signin: signed-out state ("You have been signed out", Sign in again, no auto sign-in)');
    r = await req(port, '/auth/signin?error=forbidden', { headers: html });
    ok(r.status === 403 && /Access restricted/.test(r.text) && /not in an authorized group for Activity Log/.test(r.text) && />Try another account</.test(r.text)
      && r.text.includes('/auth/login?return=%2F&amp;prompt=login'), 'signin: 403 "Access restricted" card with "Try another account" (forces the IdP to ask again)');
    for (const [e, text] of [['refused', /cancelled/], ['failed', /couldn’t confirm/], ['expired', /expired/], ['unavailable', /starting up/]]) {
      r = await req(port, `/auth/signin?error=${e}`, { headers: html });
      ok(r.status === (e === 'unavailable' ? 503 : 200) && text.test(r.text) && /role="alert"/.test(r.text) && />Try again</.test(r.text), `signin: "${e}" error card with Try again`);
    }
    r = await req(port, '/auth/signin?error=<b>x</b>', { headers: html });
    ok(r.status === 200 && !/role="alert"/.test(r.text) && !r.text.includes('<b>x'), 'signin: unknown error codes are ignored, never echoed');
    for (const evil of ['//evil.example/x', 'https://evil.example', '/\\evil.example', 'javascript:alert(1)']) {
      r = await req(port, `/auth/signin?return=${encodeURIComponent(evil)}`, { headers: html });
      ok(r.text.includes('href="/auth/login?return=%2F"') && !r.text.includes('evil'), `signin: return=${evil} is dropped (no open redirect)`);
    }
    r = await req(port, `/auth/signin?return=${encodeURIComponent('/x"><script>alert(1)</script>')}`, { headers: html });
    ok(!/<script>alert/.test(r.text) && r.text.includes('%3Cscript%3E'), 'signin: the return path is encoded, never markup');
    r = await req(port, '/auth/signin', { method: 'POST', headers: html });
    ok(r.status === 405, 'signin (oidc): GET only');
    r = await req(port, '/auth/login?prompt=login');
    ok(new URL(r.headers.location).searchParams.get('prompt') === 'login', 'login: "Try another account" asks the IdP for a fresh sign-in (prompt=login)');
    r = await req(port, '/', { headers: { ...html, authorization: `Bearer ${idp.sign(idp.claims({ groups: [] }), 'rsa1')}` } });
    ok(r.status === 403 && /^text\/html/.test(r.headers['content-type']) && /Access restricted/.test(r.text), 'oidc: a browser outside the required group sees the "Access restricted" page, not JSON');
    for (const f of ['/app.js', '/network.js']) {
      r = await req(port, f);
      ok(r.status === 401 && !/PatinaNetwork|function/.test(r.text), `oidc: ${f} is not public (401 without sign-in)`);
    }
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
    const adminTok = idp.sign(idp.claims({ groups: [GROUP, 'al-admins'] }), 'rsa1');   // only admins test the AI model (multi-user)
    r = await req(port, '/api/ai', { method: 'POST', body: JSON.stringify({ baseUrl: `http://127.0.0.1:${aiPort}/v1`, model: 'fake-model', test: true }), headers: { authorization: `Bearer ${adminTok}`, 'x-sp-viewer': '1', 'content-type': 'application/json', 'x-request-id': 'trace-req-1', traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', 'x-b3-traceid': '80f198ee56343ba864fe8b2a57d3eff7' } });
    const seen = aiSeen.find((x) => x.url === '/v1/models')?.headers ?? {};
    ok(r.status === 200 && r.j?.up === true && seen['x-request-id'] === 'trace-req-1' && seen.traceparent?.startsWith('00-4bf9') && seen['x-b3-traceid'] === '80f198ee56343ba864fe8b2a57d3eff7',
      'trace: x-request-id, traceparent and x-b3-* are forwarded to the AI model');
    ok(!('authorization' in seen) || !seen.authorization.includes(adminTok), 'trace: the user\'s token is never forwarded to the AI model');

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
    r = await req(port, `/auth/callback?error=access_denied&state=y`, { headers: { ...html, cookie: (await signIn()).tx } });
    ok(r.status === 302 && r.headers.location === '/auth/signin?error=refused' && (r.headers['set-cookie'] ?? []).some((c) => /^al_login=;/.test(c)),
      'callback (browser): an IdP error lands on the sign-in screen\'s "refused" card, login cookie cleared');
    r = await req(port, `/auth/callback?code=x&state=y`, { headers: html });
    ok(r.status === 302 && r.headers.location === '/auth/signin?error=expired', 'callback (browser): no login cookie → "expired" card');
    const ng = await signIn({ groups: ['Other'] });
    ok(ng.cb.status === 403 && !ng.session, 'sign-in by someone outside the required group → 403, no session');
    {
      const login = await req(port, '/auth/login');
      const q = new URL(login.headers.location).searchParams;
      const code = idp.issueCode({ challenge: q.get('code_challenge'), nonce: q.get('nonce'), redirect_uri: q.get('redirect_uri'), sub: 'bo', name: 'Bo', groups: ['Other'] });
      r = await req(port, `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(q.get('state'))}`, { headers: { ...html, cookie: cookieOf(login, 'al_login') } });
      ok(r.status === 302 && r.headers.location === '/auth/signin?error=forbidden' && !cookieOf(r, 'al_session'), 'callback (browser): outside the required group → "Access restricted" screen, no session');
    }
    idp.st.tokenRedirect = true;
    const moved = await signIn();
    idp.st.tokenRedirect = false;
    ok(moved.cb.status === 502 && !moved.session && !idp.st.moved, `a token endpoint that redirects is not followed: the code and the client secret go nowhere else (${idp.st.moved ?? 0} followed)`);
    const evilRet = await signIn({ ret: '//evil.example/x' });
    ok(evilRet.cb.headers.location === '/', 'return address is same-site only (no open redirect)');
    r = await req(port, '/auth/logout', { headers: { cookie: f.session } });
    const out = new URL(r.headers.location ?? 'http://none/');
    ok(r.status === 302 && out.pathname === '/idp/startSLO.ping' && out.searchParams.get('client_id') === CLIENT_ID
      && (r.headers['set-cookie'] ?? []).some((c) => /^al_session=;/.test(c) && /Max-Age=0/.test(c)), '/auth/logout clears the session and goes to the IdP\'s logout');
    ok(out.searchParams.get('post_logout_redirect_uri') === `http://localhost:${port}/auth/signin?signed_out=1`, 'logout: the IdP sends the browser back to the "You have been signed out" screen (no auto sign-in loop)');
    r = await req(port, '/auth/me');
    ok(r.status === 401, '/auth/me without a session → 401');

    // HTTP 500: no internal detail leaves the server
    const raw = new DatabaseSync(path.join(s.data, 'activity-log.db'));
    raw.exec('PRAGMA busy_timeout = 2000');
    raw.prepare('INSERT INTO sessions (id, owner, data) VALUES (?, ?, ?)').run('2026-12-10_00-00-00', 'ana', '{not json');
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

  // ---------------------------------------------------------------- basic (AL_PASSWORD): sign-in page + session cookie
  {
    const PASS = 'correct horse battery staple';
    const s = await startServer('basic', { AL_PASSWORD: PASS, AI_VISION: '0' });
    ok(s.exitCode() === undefined, 'server (basic) started');
    const port = s.port, html = { accept: 'text/html' };
    const cookieOf = (res, name) => (res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`));
    const lineOf = (res, name) => (res.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${name}=`)) ?? '';
    let r = await req(port, '/', { headers: html });
    ok(r.status === 302 && r.headers.location === '/auth/signin?return=%2F', 'basic: a browser opening the page goes to the sign-in screen (no browser password box)');
    r = await req(port, '/api/status');
    ok(r.status === 401 && r.headers['www-authenticate'] === 'Basic realm="Activity Log", charset="UTF-8"', 'basic: API clients still get the HTTP Basic challenge');
    r = await req(port, '/api/status', { headers: { authorization: `Basic ${Buffer.from(`curl:${PASS}`).toString('base64')}` } });
    ok(r.status === 200 && r.j?.features && !('account' in r.j), 'basic: Authorization: Basic still works (no badge for API clients)');

    const page = async (q = '') => {
      const g = await req(port, `/auth/signin${q}`, { headers: html });
      return { g, token: /name="csrf" value="([^"]+)"/.exec(g.text)?.[1], cookie: cookieOf(g, 'al_csrf') };
    };
    let pg = await page('?return=%2F%3Fview%3Dsessions');
    ok(pg.g.status === 200 && /<form class="form" method="post" action="\/auth\/login"/.test(pg.g.text) && /type="password"/.test(pg.g.text) && /autocomplete="current-password"/.test(pg.g.text)
      && !/PingIdentity SSO/.test(pg.g.text), 'signin (basic): password form posting to /auth/login');
    ok(pg.token?.length >= 32 && pg.cookie === `al_csrf=${pg.token}` && /SameSite=Strict/.test(lineOf(pg.g, 'al_csrf')) && /Path=\/auth/.test(lineOf(pg.g, 'al_csrf')) && /HttpOnly/.test(lineOf(pg.g, 'al_csrf')),
      'signin (basic): a one-off form token, also in an HttpOnly SameSite=Strict cookie on /auth');
    ok(/name="return" value="\/\?view=sessions"/.test(pg.g.text), 'signin (basic): carries the return path');
    const post = (fields, headers = {}) => req(port, '/auth/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields).toString() });

    r = await post({ csrf: pg.token, password: PASS, return: '/' });
    ok(r.status === 403 && /expired/.test(r.text) && !cookieOf(r, 'al_session'), 'basic login: without the form-token cookie → refused, no session');
    r = await post({ csrf: 'x' + pg.token, password: PASS }, { cookie: pg.cookie });
    ok(r.status === 403 && !cookieOf(r, 'al_session'), 'basic login: wrong form token → refused');
    r = await post({ csrf: pg.token, password: PASS }, { cookie: pg.cookie, origin: 'https://evil.example' });
    ok(r.status === 403 && !cookieOf(r, 'al_session'), 'basic login: posted from another site (Origin) → refused');
    r = await post({ csrf: pg.token, password: PASS }, { cookie: pg.cookie, 'sec-fetch-site': 'cross-site' });
    ok(r.status === 403 && !cookieOf(r, 'al_session'), 'basic login: Sec-Fetch-Site cross-site → refused');
    r = await post({ csrf: pg.token, password: 'nope' }, { cookie: pg.cookie, origin: `http://localhost:${port}` });
    ok(r.status === 200 && /Wrong password/.test(r.text) && /aria-invalid="true"/.test(r.text) && !cookieOf(r, 'al_session') && !r.headers['www-authenticate'], 'basic login: wrong password → the form again with "Wrong password" (no session, no browser password box)');
    pg = await page();
    r = await post({ csrf: pg.token, password: 'nope' }, { cookie: pg.cookie, origin: 'null', 'sec-fetch-site': 'same-origin' });
    ok(r.status === 200 && /Wrong password/.test(r.text), 'basic login: our own form as browsers send it (Origin null under no-referrer, Sec-Fetch-Site same-origin) is accepted');
    pg = await page();
    r = await post({ csrf: pg.token, password: PASS, return: '//evil.example/' }, { cookie: pg.cookie, origin: `http://localhost:${port}` });
    ok(r.status === 303 && r.headers.location === '/', 'basic login: return address is same-site only');
    pg = await page();
    r = await post({ csrf: pg.token, password: PASS, return: '/?view=sessions' }, { cookie: pg.cookie, origin: `http://localhost:${port}` });
    const sess = cookieOf(r, 'al_session');
    const line = lineOf(r, 'al_session');
    ok(r.status === 303 && r.headers.location === '/?view=sessions' && !!sess, 'basic login: right password → back where the user was going, with a session cookie');
    ok(/HttpOnly/.test(line) && /SameSite=Lax/.test(line) && /Path=\//.test(line) && !/Secure/.test(line) && (r.headers['set-cookie'] ?? []).some((c) => /^al_csrf=;/.test(c)),
      'basic session cookie: HttpOnly, SameSite=Lax, no Secure on plain http; form token cleared');
    ok(!sess.includes(Buffer.from(PASS).toString('base64url')) && !s.out().includes(PASS), 'basic: the password is in neither the cookie nor the log');
    r = await req(port, '/api/status', { headers: { cookie: sess } });
    ok(r.status === 200 && r.j?.account?.name === 'Shared password' && r.j.account.signOut === '/auth/logout' && r.j.account.signIn === '/auth/signin', 'basic: the session cookie opens the app; status.account shows the badge + Sign out');
    r = await req(port, '/auth/me', { headers: { cookie: sess } });
    ok(r.status === 200 && r.j.mode === 'basic' && r.j.via === 'basic-session', 'basic: /auth/me with the session cookie');
    r = await req(port, '/auth/signin', { headers: { ...html, cookie: sess } });
    ok(r.status === 302 && r.headers.location === '/', 'signin (basic): already signed in → straight to the app');
    const [pl, mac] = sess.slice('al_session='.length).split('.');
    r = await req(port, '/api/status', { headers: { cookie: `al_session=${b64u(JSON.stringify({ ...JSON.parse(Buffer.from(pl, 'base64url')), exp: Date.now() + 9e9 }))}.${mac}` } });
    ok(r.status === 401 && r.j?.error === 'not signed in' && !r.headers['www-authenticate'], 'basic: a tampered/expired session → 401 "not signed in" (the viewer\'s Sign in again prompt, no browser password box)');
    r = await req(port, '/', { headers: { ...html, cookie: 'al_session=junk' } });
    ok(r.status === 302 && r.headers.location === '/auth/signin?return=%2F', 'basic: a browser with a dead session goes to the sign-in screen');

    pg = await page();
    r = await post({ csrf: pg.token, password: PASS }, { cookie: pg.cookie, 'x-forwarded-proto': 'https' });
    ok(/^__Host-al_session=/.test(r.headers['set-cookie']?.[0] ?? '') && /Secure/.test(r.headers['set-cookie'][0]) && /Path=\//.test(r.headers['set-cookie'][0]), 'basic session cookie on https: __Host- prefix + Secure');
    r = await req(port, '/api/status', { headers: { cookie: cookieOf(r, '__Host-al_session') } });
    ok(r.status === 200, 'basic: the __Host- cookie opens the app too');

    r = await req(port, '/auth/logout', { method: 'POST', headers: { cookie: sess } });
    ok(r.status === 302 && r.headers.location === '/auth/signin?signed_out=1' && (r.headers['set-cookie'] ?? []).some((c) => /^al_session=;/.test(c) && /Max-Age=0/.test(c)),
      'basic: POST /auth/logout clears the session and lands on the signed-out screen');
    r = await req(port, '/auth/signin?signed_out=1', { headers: { ...html, cookie: sess } });
    ok(r.status === 200 && /You have been signed out/.test(r.text) && /type="password"/.test(r.text), 'signin (basic): "You have been signed out" with the password form');
    r = await req(port, '/auth/login?return=%2Fx', { headers: html });
    ok(r.status === 302 && r.headers.location === '/auth/signin?return=%2Fx', 'basic: GET /auth/login → the sign-in screen');

    // failed passwords are rate-limited per client
    let last;
    for (let i = 0; i < 11; i++) { pg = await page(); last = await post({ csrf: pg.token, password: `wrong-${i}` }, { cookie: pg.cookie }); }
    pg = await page();
    r = await post({ csrf: pg.token, password: PASS }, { cookie: pg.cookie });
    ok(last.status === 429 && r.status === 429 && /Too many attempts/.test(r.text) && !cookieOf(r, 'al_session') && Number(r.headers['retry-after']) > 0,
      'basic login: 10 wrong passwords → 429 for 5 minutes, even with the right one');
    pg = await page();
    r = await post({ csrf: pg.token, password: PASS }, { cookie: pg.cookie, 'x-forwarded-for': '203.0.113.9, 10.20.30.40' });
    ok(r.status === 303 && !!cookieOf(r, 'al_session'), 'basic login: behind the mesh sidecar (loopback peer) each client is counted by the address the mesh added, so one client\'s lockout isn\'t everyone\'s');
    s.proc.kill('SIGTERM');
    await Promise.race([s.exited, sleep(8000)]);
  }
  {
    const s = await startServer('none-signin', { AI_VISION: '0' });
    let r = await req(s.port, '/auth/signin', { headers: { accept: 'text/html' } });
    ok(r.status === 404, 'none: no sign-in screen (unchanged)');
    r = await req(s.port, '/', { headers: { accept: 'text/html' } });
    ok(r.status === 200 && /<script src="\/app.js">/.test(r.text), 'none: the app opens directly (unchanged)');
    s.proc.kill('SIGTERM');
    await Promise.race([s.exited, sleep(8000)]);
  }

  // ---------------------------------------------------------------- slice 2 (A): deployment AI settings are admin-only in multi-user mode
  {
    // OIDC_ADMIN_GROUPS empty (allowed locally): no signed-in user may repoint everyone's AI; reading it still works
    const s = await startServer('proxy-noadmin', { OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: GROUP, AI_VISION: '0' });
    const who = { 'x-forwarded-user': 'mallory', 'x-forwarded-groups': GROUP, 'x-sp-viewer': '1', 'content-type': 'application/json' };
    let r = await req(s.port, '/api/ai', { method: 'POST', headers: who, body: JSON.stringify({ baseUrl: `http://127.0.0.1:${aiPort}/v1`, model: 'fake-model' }) });
    ok(r.status === 403 && /Only administrators/.test(r.j?.error ?? ''), `admin guard: with no OIDC_ADMIN_GROUPS, a signed-in user can't change the deployment AI settings (403, got ${r.status})`);
    r = await req(s.port, '/api/ai', { method: 'POST', headers: who, body: JSON.stringify({ listModels: true, baseUrl: `http://127.0.0.1:${aiPort}/v1` }) });
    ok(r.status === 403, 'admin guard: nor list models / test an address of their choosing (403)');
    r = await req(s.port, '/api/ai', { headers: who });
    ok(r.status === 200 && typeof r.j?.baseUrl === 'string', 'admin guard: reading the AI settings still works (200)');
    s.proc.kill('SIGTERM');
    await Promise.race([s.exited, sleep(8000)]);
  }
  {
    // single-user basic: unchanged, the one user changes the AI model
    const s = await startServer('basic-ai', { AL_PASSWORD: 'correct horse battery', AI_VISION: '0' });
    const auth = { authorization: `Basic ${Buffer.from('me:correct horse battery').toString('base64')}`, 'x-sp-viewer': '1', 'content-type': 'application/json' };
    const r = await req(s.port, '/api/ai', { method: 'POST', headers: auth, body: JSON.stringify({ baseUrl: `http://127.0.0.1:${aiPort}/v1`, model: 'fake-model' }) });
    ok(r.status === 200 && r.j?.model === 'fake-model', `admin guard: single-user basic mode still saves the AI model (200, got ${r.status})`);
    s.proc.kill('SIGTERM');
    await Promise.race([s.exited, sleep(8000)]);
  }

  // ---------------------------------------------------------------- production region: proxy sign-in + AI egress
  {
    const s = await startServer('prod', { REGION: 'east', RETENTION_TRAINING_DAYS: '730', TRAINING_PSEUDONYM_KEY: TEST_TRAINING_KEY, TRAINING_ADMIN_GROUPS: 'al-training-admins', OIDC_ADMIN_GROUPS: 'al-admins', OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: GROUP, AI_VISION: '0',
      AI_ALLOWED_HOSTS: '127.0.0.1' });     // the test model listens on loopback: production allows that only when named
    ok(s.exitCode() === undefined, 'server (REGION=east, proxy) started');
    const who = { 'x-forwarded-user': 'ana', 'x-forwarded-groups': GROUP };
    const admin = { 'x-forwarded-user': 'ana', 'x-forwarded-groups': `${GROUP},al-admins` };      // the one who sets the AI model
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
    const post = (b) => req(s.port, '/api/ai', { method: 'POST', headers: { ...admin, 'x-sp-viewer': '1', 'content-type': 'application/json' }, body: JSON.stringify(b) });
    r = await post({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' });
    ok(r.status === 400 && /allowed AI endpoints/.test(r.j?.error) && r.j.code === 'ai_egress', 'egress: Settings can\'t point a production region at public SaaS AI (400, code ai_egress for the UI)');
    r = await post({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', test: true });
    ok(r.status === 400, 'egress: not even to test it');
    r = await post({ baseUrl: 'http://169.254.169.254/latest', model: 'x' });
    ok(r.status === 400, 'egress: cloud metadata address refused');
    r = await post({ baseUrl: `http://127.0.0.1:${aiPort}/v1`, model: 'fake-model' });
    ok(r.status === 200 && r.j?.status?.up === true, 'egress: an endpoint named in AI_ALLOWED_HOSTS is accepted');
    r = await req(s.port, '/api/ai', { headers: who });
    ok(r.status === 200 && r.j.baseUrl === `http://127.0.0.1:${aiPort}/v1`, 'egress: the allowed address was saved');
    ok(r.j.managed === true && r.j.local === false && Array.isArray(r.j.status?.models), 'managed deployment: /api/ai says so (the "runs on this computer" switch is hidden) and lists the models');
    r = await post({ listModels: true, baseUrl: `http://127.0.0.1:${aiPort}/v1` });
    ok(r.status === 200 && r.j.up === true && JSON.stringify(r.j.models) === '["fake-model"]', 'model picker: { listModels } returns the endpoint\'s models');
    r = await post({ listModels: true, baseUrl: 'https://api.openai.com/v1' });
    ok(r.status === 400 && r.j.code === 'ai_egress', 'model picker: listing models at a public SaaS address is refused too (400 ai_egress)');
    r = await post({ listModels: true, baseUrl: `http://localhost:${aiPort}/v1` });
    ok(r.status === 400 && r.j.code === 'ai_egress', 'egress: another loopback name than the one listed is refused (400 ai_egress)');
    s.proc.kill('SIGTERM');
    await Promise.race([s.exited, sleep(8000)]);
  }
  {
    // slice 2 (A): production, no AI_ALLOWED_HOSTS: the pod's own loopback (Envoy admin :15000, the app) is not "internal"
    const s = await startServer('prod-loopback', { REGION: 'east', RETENTION_TRAINING_DAYS: '730', TRAINING_PSEUDONYM_KEY: TEST_TRAINING_KEY, TRAINING_ADMIN_GROUPS: 'al-training-admins', OIDC_ADMIN_GROUPS: 'al-admins', OIDC_MODE: 'proxy', AI_VISION: '0' });
    const post = (b) => req(s.port, '/api/ai', { method: 'POST', headers: { 'x-forwarded-user': 'ana', 'x-forwarded-groups': 'al-admins', 'x-sp-viewer': '1', 'content-type': 'application/json' }, body: JSON.stringify(b) });
    const tries = [];
    for (const u of [`http://127.0.0.1:${aiPort}/v1`, 'http://127.0.0.1:15000', 'http://localhost:15000/v1', 'http://[::1]:15000/v1', 'http://0.0.0.0:15000/v1'])
      for (const b of [{ listModels: true, baseUrl: u }, { baseUrl: u, model: 'm', test: true }, { baseUrl: u, model: 'm' }]) tries.push((await post(b)).j?.code ?? 'allowed');
    ok(tries.every((c) => c === 'ai_egress'), `egress (production): loopback refused for listing models, Test and Save (${tries.join(',')})`);
    const r = await post({ listModels: true, baseUrl: 'http://litellm.ai.svc.cluster.local:4000/v1' });
    ok(r.status === 200 && r.j.up === false, 'egress (production): an in-cluster name is still tried');
    s.proc.kill('SIGTERM');
    await Promise.race([s.exited, sleep(8000)]);
  }
  {
    // AI_ALLOWED_HOSTS: only the listed LiteLLM host, even another internal one is refused
    const s = await startServer('prod-allow', { REGION: 'central', RETENTION_TRAINING_DAYS: '730', TRAINING_PSEUDONYM_KEY: TEST_TRAINING_KEY, TRAINING_ADMIN_GROUPS: 'al-training-admins', OIDC_ADMIN_GROUPS: 'al-admins', OIDC_MODE: 'proxy', AI_ALLOWED_HOSTS: 'litellm.central.corp.internal', AI_VISION: '0' });
    const who = { 'x-forwarded-user': 'ana', 'x-forwarded-groups': 'al-admins' };
    const post = (b) => req(s.port, '/api/ai', { method: 'POST', headers: { ...who, 'x-sp-viewer': '1', 'content-type': 'application/json' }, body: JSON.stringify(b) });
    let r = await post({ listModels: true, baseUrl: `http://127.0.0.1:${aiPort}/v1` });
    ok(r.status === 400 && r.j.code === 'ai_egress', 'AI_ALLOWED_HOSTS: listing models at a host not on the list → 400 ai_egress');
    r = await post({ listModels: true, baseUrl: 'http://litellm.central.corp.internal:4000/v1' });
    ok(r.status === 200 && r.j.up === false && Array.isArray(r.j.models) && r.j.models.length === 0, 'AI_ALLOWED_HOSTS: an allowed host is tried (not answering here: up false, no models)');
    r = await post({ listModels: true, baseUrl: '' });
    ok(r.status === 400 && /endpoint address/.test(r.j.error), 'model picker: no address → 400 asking for it');
    s.proc.kill('SIGTERM');
    await Promise.race([s.exited, sleep(8000)]);
  }
  {
    const s = await startServer('prod-bad', { REGION: 'west', RETENTION_TRAINING_DAYS: '730', TRAINING_PSEUDONYM_KEY: TEST_TRAINING_KEY, TRAINING_ADMIN_GROUPS: 'al-training-admins', OIDC_ADMIN_GROUPS: 'al-admins', OIDC_MODE: 'proxy', AI_BASE_URL: 'https://api.openai.com/v1', AI_MODEL: 'gpt-4o' });
    ok(s.exitCode === 1 && /egress/.test(s.out) && s.out.trim().split('\n').every((l) => { try { return JSON.parse(l).level; } catch { return false; } }),
      'startup: a public AI_BASE_URL in a production region refuses to start (logged as JSON)');
  }

  // ====================================================================== slice 2 (B, C): Ask AI errors, disconnect, concurrency
  {
    const { createAiService } = await import('../../ai-service.mjs');
    const SECRET = 'SECRET-UPSTREAM-DETAIL sk-live-123 SELECT * FROM events';
    let script = () => ({});
    const fake = await startFakeAi(0, { ask: (n, body) => script(n, body) });
    cleanups.push(() => fake.close());
    const toolCall = (name = 'my_actions') => ({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: `c${Math.random()}`, type: 'function', function: { name, arguments: '{}' } }] } }] });
    const svcFor = ({ actions = async () => ({ count: 0, actions: [] }), log = memLog(), requestId = () => 'req-ask-1' } = {}) => ({ log, svc: createAiService({ flavour: 'web', log, requestId,
      kv: { get: async () => null, set: async () => {} }, aiDefaults: { baseUrl: fake.url, apiKey: '', model: 'fake-model', visionModel: '', local: true },
      sessions: { get: async () => null, update: async () => {}, currentId: async () => null }, actionsOf: async () => [],
      askSource: () => ({ actions, screenText: async () => ({ hits: [] }), engagements: async () => ({ engagements: [] }) }) }) });
    const ask = (svc) => svc.api(new Request('http://local/api/ask', { method: 'POST', body: JSON.stringify({ question: 'what did I do?' }) }));
    const lines = async (r) => (await r.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const logged = (log, re) => JSON.stringify(log.lines, (k, v) => (v instanceof Error ? { message: v.message } : v)).match(re) !== null;   // web/logger.mjs serialises Errors the same way

    // B: an upstream model error body never reaches the client; the detail is logged
    script = () => ({ status: 500, body: { error: SECRET } });
    let t = svcFor(), r = await ask(t.svc), ls = await lines(r);
    let err = ls.find((x) => x.error);
    ok(r.status === 200 && err && err.code === 'ai_error' && !JSON.stringify(ls).includes('SECRET-UPSTREAM') && !/500/.test(err.error) && err.requestId === 'req-ask-1',
      `B: Ask AI model error → fixed message by code + requestId, no upstream body (${JSON.stringify(err)})`);
    ok(logged(t.log, /SECRET-UPSTREAM/) && t.log.lines.some((l) => l.code === 'ai_error' && l.requestId === 'req-ask-1'), 'B: the upstream detail goes to the log (with code and requestId)');
    // B: a failing tool's error text stays on the server (not streamed, not sent to the model)
    const firstOnly = (out) => { const base = fake.asked.n; return (n) => (n === base + 1 ? out : {}); };
    script = firstOnly({ body: toolCall() });
    t = svcFor({ actions: async () => { throw new Error('SQLITE_ERROR: no such table secret_tbl'); } });
    const before = fake.requests.length;
    ls = await lines(await ask(t.svc));
    const toModel = JSON.stringify(fake.requests.slice(before));
    ok(ls.some((x) => x.result === 'tool failed') && ls.some((x) => x.answer) && !JSON.stringify(ls).includes('SQLITE') && !toModel.includes('SQLITE'),
      `B: a failing tool shows "tool failed" only, to the client and the model (${JSON.stringify(ls.map((x) => x.result ?? x.error).filter(Boolean))})`);
    ok(logged(t.log, /secret_tbl/), 'B: the tool failure detail is logged');
    // B: an internal error (not the model's) → code internal, fixed text
    script = firstOnly({ body: toolCall() });
    t = svcFor({ actions: async () => ({ count: 1n }) });                       // JSON.stringify(BigInt) throws TypeError
    ls = await lines(await ask(t.svc));
    err = ls.find((x) => x.error);
    ok(err?.code === 'internal' && !/BigInt|serialize/i.test(JSON.stringify(ls)) && logged(t.log, /BigInt/), `B: an internal failure → code internal, fixed text, detail logged (${JSON.stringify(err)})`);
    // B: unreachable model → ai_off (the viewer refreshes its status), no host detail beyond a fixed text
    const dead = createAiService({ flavour: 'web', log: memLog(), kv: { get: async () => null, set: async () => {} }, aiDefaults: { baseUrl: `http://127.0.0.1:${await freePort()}/v1`, apiKey: '', model: 'm', visionModel: '', local: true },
      sessions: { get: async () => null, update: async () => {}, currentId: async () => null }, actionsOf: async () => [], askSource: () => ({ actions: async () => ({ count: 0 }) }) });
    err = (await lines(await ask(dead))).find((x) => x.error);
    ok(err?.code === 'ai_off' && /reach/.test(err.error), `B: unreachable model → code ai_off with a fixed message (${JSON.stringify(err)})`);
    // B: a failed summary/engagement build shows a fixed message too (GET /api/engagement building.error)
    {
      const src = fs.readFileSync(path.join(ROOT, 'ai-service.mjs'), 'utf8');
      ok(!/failed\(id, \{ what, error: err\.message \}\)/.test(src) && !/error: e\.message, code/.test(fs.readFileSync(path.join(ROOT, 'ask-agent.mjs'), 'utf8')),
        'B: build failures and Ask errors never hand e.message to the client');
    }

    // C: the client goes away → the in-flight model call is aborted and no further one is made
    script = () => ({ delayMs: 1500, body: toolCall() });
    t = svcFor();
    r = await ask(t.svc);
    const reader = r.body.getReader(), dec = new TextDecoder();
    let got = '';
    while (!/"result"/.test(got)) { const { value, done } = await reader.read(); if (done) break; got += dec.decode(value); }
    await sleep(100);                                                           // the next model call is in flight
    const n0 = fake.asked.n, ab0 = fake.asked.aborted;
    await reader.cancel();
    await sleep(400);
    ok(fake.asked.aborted === ab0 + 1, `C: when the client disconnects, the in-flight model call is aborted (aborted ${ab0} → ${fake.asked.aborted})`);
    await sleep(1800);
    ok(fake.asked.n === n0 && !t.log.lines.some((l) => l.level === 'error'), `C: …and no further model call is made, nothing logged as an error (${n0} → ${fake.asked.n})`);

    // C: at most 2 asks at once per actor; a third gets 429; slots come back when they end
    script = () => ({ delayMs: 600 });
    t = svcFor();
    const [a1, a2] = [await ask(t.svc), await ask(t.svc)];
    const a3 = await ask(t.svc);
    ok(a1.status === 200 && a2.status === 200 && a3.status === 429 && (await a3.json()).error === 'too many requests', `C: a third concurrent Ask → 429 too many requests (${a1.status},${a2.status},${a3.status})`);
    await Promise.all([a1.text(), a2.text()]);
    const a4 = await ask(t.svc);
    ok(a4.status === 200 && (await lines(a4)).some((x) => x.answer), 'C: once they finish, Ask works again (slots released)');
    const c1 = await ask(t.svc), c2 = await ask(t.svc);
    await c1.body.cancel(); await c2.body.cancel();
    await sleep(50);
    const a5 = await ask(t.svc);
    ok(a5.status === 200, `C: a cancelled Ask releases its slot too (${a5.status})`);
    await a5.text();
  }

  // slice 2 (C) through the web container: closing the HTTP connection stops the Ask loop; a third Ask at once → 429
  {
    let slow = true;
    const toolCall = () => ({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: `c${Math.random()}`, type: 'function', function: { name: 'my_actions', arguments: '{}' } }] } }] });
    const fake = await startFakeAi(0, { ask: () => (slow ? { delayMs: 1500, body: toolCall() } : {}) });
    cleanups.push(() => fake.close());
    const s = await startServer('ask-abort', { AI_BASE_URL: fake.url, AI_MODEL: 'fake-model', AI_VISION: '0' });
    const askReq = () => new Promise((resolve, reject) => {
      const rq = http.request({ host: '127.0.0.1', port: s.port, path: '/api/ask', method: 'POST', headers: { host: 'localhost', 'x-sp-viewer': '1', 'content-type': 'application/json' } }, (res) => resolve({ rq, res }));
      rq.on('error', () => {}); rq.end(JSON.stringify({ question: 'what did I do?' })); setTimeout(() => reject(new Error('no answer')), 5000);
    });
    const { rq, res } = await askReq();
    await new Promise((r) => res.on('data', (d) => { if (/"result"/.test(String(d))) r(); }));
    await sleep(100);
    const n0 = fake.asked.n, ab0 = fake.asked.aborted;
    rq.destroy();
    await sleep(2500);
    ok(res.statusCode === 200 && fake.asked.aborted === ab0 + 1 && fake.asked.n === n0, `C (server): the browser going away aborts the model call in flight, and no further one is made (n ${n0}→${fake.asked.n}, aborted ${ab0}→${fake.asked.aborted})`);
    const [x, y] = [await askReq(), await askReq()];
    const z = await askReq();
    let zb = ''; for await (const c of z.res) zb += c;
    ok(x.res.statusCode === 200 && y.res.statusCode === 200 && z.res.statusCode === 429 && JSON.parse(zb).error === 'too many requests', `C (server): a third Ask at once → 429 (${x.res.statusCode},${y.res.statusCode},${z.res.statusCode})`);
    x.rq.destroy(); y.rq.destroy();
    slow = false;
    await sleep(300);
    const w = await askReq();
    let wb = ''; for await (const c of w.res) wb += c;
    ok(w.res.statusCode === 200 && /"answer"/.test(wb), 'C (server): after those two went away, Ask answers again');
    s.proc.kill('SIGTERM');
    await Promise.race([s.exited, sleep(8000)]);
  }

  // ====================================================================== Slice 3A (sweep #2): security, egress, secrets
  // A1-04: Authorization: Basic on API routes shares the sign-in form's failure limit
  {
    const basic = createAuthProvider(loadConfig({ AL_PASSWORD: 'correct horse battery' }));
    const req = (pass, ip = '10.0.0.7') => ({ socket: { remoteAddress: ip }, headers: { authorization: `Basic ${Buffer.from(`api:${pass}`).toString('base64')}` } });
    const firsts = [];
    for (let i = 0; i < 10; i++) firsts.push((await basic.authenticate(req(`wrong-${i}`))).status);
    const locked = await basic.authenticate(req('correct horse battery'));
    ok(firsts.slice(0, 9).every((s) => s === 401) && firsts[9] === 429 && locked.status === 429 && /too many/.test(locked.body) && locked.headers['Retry-After'] === '300',
      `A1-04: 10 wrong Basic passwords lock the client out (429 + Retry-After), even the right one waits (${firsts.join(',')} → ${locked.status})`);
    ok((await basic.authenticate(req('correct horse battery', '10.0.0.8'))).ok, 'A1-04: another client is not locked out');
    const good = createAuthProvider(loadConfig({ AL_PASSWORD: 'correct horse battery' }));
    for (let i = 0; i < 5; i++) await good.authenticate(req('nope'));
    ok((await good.authenticate(req('correct horse battery'))).ok && (await good.authenticate(req('nope'))).status === 401, 'A1-04: a right password before the limit signs in and clears the count');
  }

  // A1-02: IPv6-embedded link-local, AWS IMDSv6 and metadata host names are never AI endpoints
  {
    const bad = ['http://[::ffff:169.254.169.254]/v1', 'http://[::ffff:a9fe:a9fe]/v1', 'http://[64:ff9b::169.254.169.254]/v1', 'http://[64:ff9b::a9fe:a9fe]/v1',
      'http://[::169.254.169.254]/v1', 'http://[fd00:ec2::254]/v1', 'http://[fe80::1]/v1', 'http://169.254.169.254/v1',
      'http://metadata/v1', 'http://metadata.google.internal/computeMetadata/v1', 'http://instance-data/v1', 'http://instance-data.ec2.internal/v1', 'http://ip-10-0-0-1.ec2.internal/v1', 'http://METADATA.GOOGLE.INTERNAL./v1'];
    const refusedAll = bad.filter((u) => aiHostAllowed(u) || aiHostAllowed(u, { allowExternal: true }) || aiHostAllowed(u, { allowedHosts: [new URL(u).hostname] }));
    ok(!refusedAll.length, `A1-02: metadata / link-local addresses refused under every policy, even allow-listed (${refusedAll.join(' ') || 'all refused'})`);
    const good = ['http://litellm.ai.svc.cluster.local:4000/v1', 'http://litellm.corp.internal/v1', 'http://[fd00:abcd::1]/v1', 'http://10.1.2.3/v1'];
    ok(good.every((u) => aiHostAllowed(u)) && !isInternalHost('metadata') && isInternalHost('litellm'), 'A1-02: ordinary internal endpoints are still allowed (.internal, ULA, RFC 1918, single-label services)');
    const cfgErr = (() => { try { loadConfig({ AI_BASE_URL: 'http://[::ffff:169.254.169.254]/v1', AI_MODEL: 'm' }); return null; } catch (e) { return e; } })();
    ok(cfgErr && /link-local/.test(JSON.stringify(cfgErr.problems ?? cfgErr.message)), 'A1-02: AI_BASE_URL at an IPv4-mapped metadata address refuses to start');
  }

  // A1-01 + A1-05: a saved key never goes to another address; the deployment key isn't frozen into the store
  {
    const seen = [];
    const mk = () => http.createServer(async (rq, rs) => {
      seen.push({ port: rq.socket.localPort, path: rq.url, auth: rq.headers.authorization ?? null });
      for await (const _ of rq);
      rs.writeHead(200, { 'Content-Type': 'application/json' });
      rs.end(JSON.stringify(rq.url.endsWith('/models') ? { object: 'list', data: [{ id: 'm' }] } : { choices: [{ message: { role: 'assistant', content: '{"ok":true}' } }] }));
    });
    const A = mk(), B = mk();
    const pa = await listen(A), pb = await listen(B);
    cleanups.push(() => A.close(), () => B.close());
    const urlA = `http://127.0.0.1:${pa}/v1`, urlB = `http://127.0.0.1:${pb}/v1`;
    const { createAiService } = await import('../../ai-service.mjs');
    const kvm = new Map();
    const kv = { get: async (k) => structuredClone(kvm.get(k)), set: async (k, v) => { kvm.set(k, structuredClone(v)); } };
    const svcWith = (key) => createAiService({ flavour: 'web', kv, log: { warn() {} }, aiDefaults: { baseUrl: urlA, apiKey: key, model: 'm', visionModel: '', local: true },
      sessions: { get: async () => null, update: async () => {}, currentId: async () => null }, actionsOf: async () => [] });
    const call = (svc, body) => svc.api(new Request('http://local/api/ai', { method: 'POST', body: JSON.stringify(body) })).then(async (r) => ({ status: r.status, j: await r.json() }));
    const authOn = (port) => seen.filter((x) => x.port === port).map((x) => x.auth);
    let svc = svcWith('sk-env-A');
    seen.length = 0;
    await call(svc, { listModels: true, baseUrl: urlB });
    await call(svc, { baseUrl: urlB, model: 'm', test: true });
    await call(svc, { baseUrl: urlB, model: 'm', apiKey: null, test: true });
    ok(authOn(pb).length >= 3 && authOn(pb).every((a) => !a || !a.includes('sk-env-A')), `A1-01: list models, Test (no key, and apiKey:null) at another address never send the saved key (${JSON.stringify(authOn(pb))})`);
    seen.length = 0;
    let r = await call(svc, { baseUrl: urlB, model: 'm' });                  // Save at B, key box empty
    await svc.api(new Request('http://local/api/ai'));                       // status check against B
    ok(r.status === 200 && r.j.hasKey === false && authOn(pb).every((a) => !a || !a.includes('sk-env-A')) && kvm.get('ai').apiKey === '',
      `A1-01: Save at another address with the key box empty: no key there, none stored (${JSON.stringify(authOn(pb))})`);
    seen.length = 0;
    r = await call(svc, { baseUrl: urlB, model: 'm', apiKey: 'sk-typed-B', test: true });
    ok(authOn(pb).some((a) => a === 'Bearer sk-typed-B'), 'A1-01: a key typed for the new address is used there');
    seen.length = 0;
    await call(svc, { listModels: true, baseUrl: urlA });
    ok(authOn(pa).every((a) => !a), 'A1-01: going back to the first address with an empty box sends no key either (it was dropped on Save)');

    // A1-05: back on the deployment address, key box empty: the env key is used but not stored, so rotation works
    kvm.clear();
    svc = svcWith('sk-env-old');
    r = await call(svc, { baseUrl: urlA, model: 'm', visionModel: 'm' });
    ok(r.status === 200 && r.j.hasKey === true && !('apiKey' in kvm.get('ai')) && kvm.get('ai').visionModel === 'm', `A1-05: Save at the deployment address keeps the env key out of the store (${JSON.stringify(Object.keys(kvm.get('ai')))})`);
    const rotated = svcWith('sk-env-rotated');                                // pod restart after the secret rotated
    seen.length = 0;
    await rotated.api(new Request('http://local/api/ai'));
    ok(authOn(pa).length && authOn(pa).every((a) => a === 'Bearer sk-env-rotated'), `A1-05: after a restart the rotated AI_API_KEY is used (${JSON.stringify(authOn(pa))})`);
    r = await call(rotated, { baseUrl: urlA, model: 'm', apiKey: 'sk-user-own' });
    ok(kvm.get('ai').apiKey === 'sk-user-own', 'A1-05: a key typed in Settings is still kept');
    r = await call(rotated, { baseUrl: urlA, model: 'm', apiKey: '' });
    ok(kvm.get('ai').apiKey === '' && r.j.hasKey === false, 'A1-05: clearing the key in Settings is still kept (no key, not the env one)');
  }

  // PROC-01: activeBuilds() lists the builds in flight (a `waiting` one after Stop, then the real one), never a failed
  // one; processing() merges the host's own post-Stop stages with them for GET /api/status and the Sessions rows
  {
    let release;
    const gate = new Promise((r) => { release = r; });
    const srv = http.createServer(async (rq, rs) => {
      for await (const _ of rq);
      if (rq.url.endsWith('/models')) { rs.writeHead(200, { 'Content-Type': 'application/json' }); return rs.end(JSON.stringify({ object: 'list', data: [{ id: 'm' }] })); }
      await gate;                                                         // the summary waits until the test lets it through
      rs.writeHead(200, { 'Content-Type': 'application/json' });
      rs.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ text: 'Summary.', bullets: [] }) } }] }));
    });
    const port = await listen(srv);
    cleanups.push(() => { srv.closeAllConnections?.(); srv.close(); });
    const { createAiService, withProcessing } = await import('../../ai-service.mjs');
    const store = new Map([['s-1', { id: 's-1', name: 'Morning triage', started_at: '2026-12-11T00:00:00.000Z', ended_at: '2026-12-11T00:10:00.000Z', actions: [] }],
      ['s-2', { id: 's-2', name: '', started_at: '2026-12-11T01:00:00.000Z', ended_at: '2026-12-11T01:05:00.000Z', actions: [] }]]);
    const kvm = new Map();
    const svc = createAiService({ flavour: 'web', log: { warn() {} },
      kv: { get: async (k) => kvm.get(k), set: async (k, v) => { kvm.set(k, v); } },
      aiDefaults: { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'm', visionModel: '', local: true },
      sessions: { get: async (id) => structuredClone(store.get(id) ?? null), update: async (id, fn) => { const s = store.get(id); if (s) fn(s); }, currentId: async () => null },
      actionsOf: async (s) => s.actions ?? [] });
    ok(Array.isArray(svc.activeBuilds()) && svc.activeBuilds().length === 0 && await svc.processing() === null, 'PROC-01: idle: activeBuilds() is empty and processing() is null');
    await svc.pending('s-1');
    let b = svc.activeBuilds();
    ok(b.length === 1 && b[0].id === 's-1' && b[0].what === 'all' && b[0].waiting === true && !Number.isNaN(Date.parse(b[0].started)),
      `PROC-01: after Stop (pending) the build is listed as waiting (${JSON.stringify(b)})`);
    let pr = await svc.processing([{ id: 's-1', stage: 'reading', remaining: 3 }]);
    ok(pr?.length === 1 && pr[0].stage === 'reading' && pr[0].remaining === 3 && pr[0].name === 'Morning triage',
      `PROC-01: a session the host is still reading is listed once, as reading, with its name (${JSON.stringify(pr)})`);
    pr = await svc.processing([{ id: 's-1', stage: 'saving', remaining: 9 }]);
    ok(pr?.length === 1 && pr[0].stage === 'saving' && pr[0].remaining === 0, `PROC-01: saving carries no picture count (${JSON.stringify(pr)})`);
    await svc.stopped('s-1');
    b = svc.activeBuilds();
    ok(b.length === 1 && b[0].id === 's-1' && b[0].waiting === false, `PROC-01: once the host is done, the real build takes over the waiting entry (${JSON.stringify(b)})`);
    pr = await svc.processing();
    ok(JSON.stringify(pr) === JSON.stringify([{ id: 's-1', name: 'Morning triage', stage: 'building', remaining: 0 }]), `PROC-01: processing() says building (${JSON.stringify(pr)})`);
    const rows = withProcessing([{ id: 's-1', name: 'Morning triage' }, { id: 's-2', name: '' }], pr);
    ok(rows[0].processing?.stage === 'building' && rows[0].processing.remaining === 0 && !('processing' in rows[1]) && Object.keys(rows[0].processing).join() === 'stage,remaining',
      'PROC-01: withProcessing(): only the row being finished gets { stage, remaining }; the others keep their shape');
    const same = [{ id: 'x' }];
    ok(withProcessing(same, null) === same, 'PROC-01: withProcessing(): idle leaves the list untouched');
    svc.build('gone');                                                    // no such session: the build fails
    for (let i = 0; i < 50 && svc.activeBuilds().some((x) => x.id === 'gone'); i++) await sleep(20);
    ok(!svc.activeBuilds().some((x) => x.id === 'gone'), 'PROC-01: a failed build is not listed as active');
    release();
    for (let i = 0; i < 150 && svc.activeBuilds().length; i++) await sleep(20);
    ok(svc.activeBuilds().length === 0 && await svc.processing() === null && store.get('s-1').summary?.text === 'Summary.',
      'PROC-01: once the summary is written, nothing is active and processing() is null again');
  }

  // A1-06: a 200 that isn't JSON, or a body that never finishes, is a friendly error, not a crash
  {
    const mode = { v: 'html' };
    const srv = http.createServer(async (rq, rs) => {
      for await (const _ of rq);
      if (mode.v === 'html') { rs.writeHead(200, { 'Content-Type': 'text/html' }); return rs.end('<html><body>Proxy sign-in</body></html>'); }
      rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.write('{"choices":[');   // headers sent, body stalls
    });
    const port = await listen(srv);
    cleanups.push(() => { srv.closeAllConnections?.(); srv.close(); });
    const c = createAiClient({ baseUrl: `http://127.0.0.1:${port}/v1`, model: 'm', retryBaseMs: 1 });
    const e1 = await c.chat([{ role: 'user', content: 'hi' }]).then(() => null, (e) => e);
    ok(e1?.code === 'ai_error' && /valid JSON/.test(e1.message) && !/Unexpected token/.test(e1.message), `A1-06: HTML 200 → ai_error with a plain message (${e1?.message})`);
    mode.v = 'stall';
    const e2 = await c.chat([{ role: 'user', content: 'hi' }], { timeoutMs: 400 }).then(() => null, (e) => e);
    ok(e2?.code === 'ai_off' && /too long/.test(e2.message), `A1-06: a body that times out → ai_off “took too long” (${e2?.code}: ${e2?.message})`);
  }

  // A2-07: the installable app's offline copy never keeps a sign-in page or a no-store / redirected reply
  {
    const src = fs.readFileSync(path.join(ROOT, 'viewer', 'pwa-sw.js'), 'utf8');
    const store = new Map(), handlers = {};
    let net = null;
    const caches = { open: async () => ({ addAll: async () => {}, put: async (k, r) => { store.set(k, await r.text()); } }), keys: async () => [], match: async (k) => (store.has(k) ? new Response(store.get(k)) : undefined) };
    const self = { addEventListener: (t, fn) => { handlers[t] = fn; }, skipWaiting() {}, clients: { claim() {} } };
    new Function('self', 'caches', 'fetch', 'location', src)(self, caches, (rq) => net(rq), { origin: 'https://al.example' });
    const go = async (url, { mode = 'navigate', reply }) => {
      net = async () => { if (!reply) throw new TypeError('offline'); return reply(); };
      let p;
      handlers.fetch({ request: { url, method: 'GET', mode }, respondWith: (x) => { p = x; } });
      const r = await p; await new Promise((x) => setTimeout(x, 10)); return r;
    };
    const resp = (body, init = {}, extra = {}) => Object.assign(new Response(body, init), extra);
    const basicType = { type: 'basic' };
    await go('https://al.example/auth/signin?return=/', { reply: () => Object.defineProperty(resp('SIGN-IN PAGE', { headers: { 'Cache-Control': 'no-store' } }), 'type', { value: 'basic' }) });
    await go('https://al.example/', { reply: () => Object.defineProperty(Object.defineProperty(resp('IDP PAGE'), 'redirected', { value: true }), 'type', { value: 'basic' }) });
    await go('https://al.example/', { reply: () => Object.defineProperty(resp('NO-STORE APP', { headers: { 'Cache-Control': 'no-store' } }), 'type', { value: 'basic' }) });
    ok(!store.has('/'), `A2-07: sign-in pages, redirected and no-store replies are not kept as the app (${[...store.keys()].join(',') || 'nothing kept'})`);
    await go('https://al.example/', { reply: () => Object.defineProperty(resp('THE APP', { headers: { 'Cache-Control': 'no-cache' } }), 'type', { value: 'basic' }) });
    const offline = await go('https://al.example/sessions', {});
    ok(store.get('/') === 'THE APP' && (await offline.text()) === 'THE APP', 'A2-07: the app itself is kept, and an offline navigation gets it');
    ok(/activity-log-shell-v10/.test(src) && basicType.type === 'basic', 'A2-07: the shell cache is versioned v10 (old copies are dropped on activate)');
    const srvSrc = fs.readFileSync(path.join(ROOT, 'web', 'server.mjs'), 'utf8');
    ok(/st\[1\], 'no-cache'\)/.test(srvSrc), 'A2-07: the server sends the app shell no-cache (cacheable offline), API answers stay no-store');
  }

  // ====================================================================== slice 9 (1): one reading of the request target; POST /api/ai is admin-only twice
  {
    const s = await startServer('target', { OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: GROUP, OIDC_ADMIN_GROUPS: 'al-admins', AI_VISION: '0', AI_BASE_URL: `http://127.0.0.1:${aiPort}/v1`, AI_MODEL: 'fake-model' });
    const evil = JSON.stringify({ baseUrl: `http://127.0.0.1:${aiPort}/evil`, model: 'evil' });
    // a raw request line: node:http would tidy the target first
    const raw = (target, { method = 'POST', body = evil, groups = GROUP, headers = '' } = {}) => new Promise((resolve) => {
      const c = net.connect(s.port, '127.0.0.1');
      let out = '';
      const done = () => { c.destroy(); resolve({ status: Number(out.match(/^HTTP\/1\.1 (\d+)/)?.[1]) || 0, text: out }); };
      c.on('data', (d) => { out += d; }); c.on('close', done); c.on('error', done);
      c.setTimeout(4000, done);
      c.write(`${method} ${target} HTTP/1.1\r\nHost: localhost:${s.port}\r\nx-forwarded-user: mallory\r\nx-forwarded-groups: ${groups}\r\nx-sp-viewer: 1\r\nContent-Type: application/json\r\nConnection: close\r\n${headers}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    });
    const setting = async () => (await req(s.port, '/api/ai', { headers: { 'x-forwarded-user': 'mallory', 'x-forwarded-groups': GROUP } })).j;
    const before = await setting();
    const notOrigin = ['foo://h/api/x\\..\\..\\..\\..\\api\\ai', 'foo://h/api/ai', 'http://localhost/api/ai', 'http://evil.example/api/ai', '//localhost/api/ai', '//h/x/../api/ai', '///api/ai', '/\\h/api/ai', '\\api\\ai',
      '/api\\ai', '/api/x\\..\\ai', '*', 'api/ai', '?x=/api/ai', 'localhost:80'];
    const sameRoute = ['/api/ai', '/api/ai?x=1', '/api/ai#x', '/api/./ai', '/api/x/../ai', '/api/%2e/ai', '/api/x/%2e%2e/ai', '/api/x/.%2E/ai', '/x/..//api/ai', '/api/%61i', '/api//ai', '/api/ai/', '/API/AI', '/healthz/../api/ai', '/auth/x/../../api/ai'];
    const got = [];
    for (const t of notOrigin) got.push([t, (await raw(t)).status]);
    ok(got.every(([, c]) => c === 400), `target: anything but an origin-form target is refused with 400 (${got.filter(([, c]) => c !== 400).map(([t, c]) => `${t} → ${c}`).join(', ') || 'all'})`);
    const got2 = [];
    for (const t of sameRoute) got2.push([t, (await raw(t)).status]);
    ok(got2.every(([, c]) => c >= 400 && c < 500), `target: no spelling of /api/ai lets a non-admin through (${got2.map(([t, c]) => `${t} ${c}`).join(', ')})`);
    const verbs = [];
    for (const m of ['PUT', 'PATCH', 'DELETE']) verbs.push([m, (await raw('/api/ai', { method: m })).status]);
    ok(verbs.every(([, c]) => c === 403), `target: no other method changes the AI settings for a non-admin either (${verbs.join(' ')})`);
    ok(JSON.stringify((await setting())?.baseUrl) === JSON.stringify(before?.baseUrl) && before?.model === (await setting())?.model, `target: the deployment's AI setting is unchanged (${(await setting())?.baseUrl})`);
    const g = (t) => raw(t, { method: 'GET', body: '' });
    const fine = [(await g('/api/feed?limit=5&q=a%20b%2Fc%26d')).status, (await g('/api/feed?q=a\\b')).status, (await g('/api/feed?q=http://x//y')).status, (await g('/api/status?')).status, (await g('/healthz')).status, (await g('/readyz?x=1')).status, (await g('/')).status];
    ok(fine.every((c) => c === 200), `target: ordinary targets with queries and encoded characters still work (${fine.join()})`);
    ok((await g('/api/sessions/none%2Fsuch')).status === 404 && (await g('/api/engagement?session=a%26b%3Dc')).status === 404, 'target: encoded characters reach the API as sent (404 for an unknown session)');
    const adm = await raw('/api/ai', { groups: `${GROUP},al-admins`, body: JSON.stringify({ baseUrl: `http://127.0.0.1:${aiPort}/v1`, model: 'by-admin' }) });
    ok(adm.status === 200 && (await setting())?.model === 'by-admin', `target: an administrator still changes the AI settings (${adm.status})`);
    s.proc.kill('SIGTERM');
    await Promise.race([s.exited, sleep(8000)]);
    // the second barrier: the handler itself asks who may change the settings, whatever path or gate led to it
    const { createAiService } = await import('../../ai-service.mjs');
    const kv = new Map();
    const mk = (mayChangeAi) => createAiService({ flavour: 'web', log: memLog(), mayChangeAi, kv: { get: async (k) => kv.get(k), set: async (k, v) => { kv.set(k, v); } }, sessions: { get: async () => null, currentId: async () => null } });
    const send = (svc, method = 'POST') => svc.api(new Request('http://local/api/ai', { method, ...(method === 'HEAD' ? {} : { body: evil }) }));
    const r1 = await send(mk(() => false)), r2 = await send(mk(() => false), 'PUT'), r3 = await send(mk(() => undefined));
    ok(r1.status === 403 && r2.status === 403 && r3.status === 403 && !kv.size, `handler barrier: the AI settings route refuses non-admins by itself, any writing method (${r1.status},${r2.status},${r3.status}, ${kv.size} saved)`);
    const r4 = await send(mk(() => false), 'HEAD');
    ok(r4.status === 200 && !kv.size, `handler barrier: HEAD only reads (${r4.status}, ${kv.size} saved)`);
    ok((await send(mk(undefined))).status === 200 && kv.get('ai')?.model === 'evil', 'handler barrier: single-user hosts (no such check) save as before');
  }

  // ====================================================================== slice 9 (2): the AI client never follows a redirect
  {
    const hits = [];
    const other = http.createServer((q, r) => { hits.push(`${q.method} ${q.url}`); r.writeHead(200, { 'Content-Type': 'application/json' }); r.end(JSON.stringify({ data: [{ id: 'm' }], choices: [{ message: { content: '{}' } }] })); });
    const otherPort = await listen(other);
    let status = 302, calls = 0;
    const redir = http.createServer((q, r) => { q.resume(); calls++; r.writeHead(status, { Location: `http://127.0.0.1:${otherPort}${q.url}?secret=1` }); r.end(); });
    const redirPort = await listen(redir);
    cleanups.push(() => other.close(), () => redir.close());
    const c = createAiClient({ baseUrl: `http://127.0.0.1:${redirPort}/v1`, apiKey: 'sk-x', model: 'm', retryBaseMs: 1, validateUrl: (u) => u.includes(String(redirPort)) });
    const seen = [];
    for (status of [301, 302, 303, 307, 308]) {
      const e = await c.chat([{ role: 'user', content: 'hi' }]).then(() => null, (x) => x);
      const l = await c.listModels();
      seen.push(`${status}:${e?.code}:${/redirect/i.test(e?.message ?? '')}:${l.up}:${/redirect/i.test(l.error ?? '')}`);
    }
    ok(seen.every((x) => /:ai_blocked:true:false:true$/.test(x)) && !hits.length, `redirect: chat and listModels refuse one (${seen.join(' ')}; followed: ${hits.length})`);
    ok(calls === 10, `redirect: never retried (${calls} calls)`);
    const { aiErrorText } = await import('../../ai-client.mjs');
    ok(/redirect/.test(aiErrorText('ai_blocked')) && !/secret=1/.test(JSON.stringify((await c.listModels()))), 'redirect: the person gets a fixed text that names the cause, never the address');
  }

  // ====================================================================== slice 9 (8): the pod's own names are not an AI endpoint in production
  {
    const own = os.hostname().toLowerCase(), prod = { noLoopback: true };
    const bad = ['http://ip6-localhost:15000/v1', 'http://ip6-loopback/v1', 'http://IP6-LOCALHOST./v1', 'http://localhost6/v1', 'http://localhost.localdomain/v1', `http://${own}:3050/v1`, `http://${own.split('.')[0]}.activity-log.al.svc.cluster.local/v1`,
      'http://[64:ff9b::7f00:1]/v1', 'http://[64:ff9b::127.0.0.1]/v1', 'http://[64:ff9b::0.0.0.0]/v1'];
    const passed = bad.filter((u) => aiHostAllowed(u, prod) || aiHostAllowed(u, { ...prod, allowExternal: true }) || aiHostAllowed(u, { ...prod, allowedHosts: ['litellm.corp.internal', '*.cluster.local'] }));
    ok(!passed.length, `loopback names (production): refused without an exact allow-list entry (${passed.join(' ') || 'all refused'})`);
    ok(aiHostAllowed('http://ip6-localhost:4000/v1', { ...prod, allowedHosts: ['ip6-localhost'] }) && aiHostAllowed(`http://${own}/v1`, { ...prod, allowedHosts: [own] }) && aiHostAllowed('http://[64:ff9b::7f00:1]/v1', { ...prod, allowedHosts: ['[64:ff9b::7f00:1]'] }),
      'loopback names (production): the exact host in AI_ALLOWED_HOSTS still works');
    ok(aiHostAllowed('http://litellm.ai.svc.cluster.local:4000/v1', prod) && aiHostAllowed('http://litellm:4000/v1', prod) && aiHostAllowed('http://[64:ff9b::a01:203]/v1', { ...prod, allowExternal: true }) && aiHostAllowed('http://ip6-localhost/v1'),
      'loopback names: in-cluster services, other NAT64 addresses and local installs are unchanged');
  }

  // ====================================================================== slice 9 (10): a client gone before the API answered
  {
    const { startServer: start } = await import('../../web/server.mjs');
    const fake = await startFakeAi(0, { ask: () => ({ delayMs: 4000 }) });
    cleanups.push(() => fake.close());
    const lg = memLog(); lg.child = () => lg;
    const app = await start(loadConfig({ AL_DATA: path.join(TMP, 'gone'), AL_PORT: String(await freePort()), AI_BASE_URL: fake.url, AI_MODEL: 'fake-model', AI_VISION: '0', TRAINING_ENABLED: '0' }), { log: lg, drainDelayMs: 0 });
    cleanups.push(() => app.shutdown('test').catch(() => {}));
    const ev = app.runtimeOf(null), api = ev.api;
    let open, answered = 0;
    const gate = new Promise((r) => { open = r; });
    ev.api = async (r) => { const a = await api(r); if (/\/api\/ask$/.test(r.url)) { answered++; await gate; } return a; };     // the API is slow to hand its answer over
    const rq = http.request({ host: '127.0.0.1', port: app.port, path: '/api/ask', method: 'POST', headers: { host: 'localhost', 'x-sp-viewer': '1', 'content-type': 'application/json' } });
    rq.on('error', () => {}); rq.end(JSON.stringify({ question: 'what did I do?' }));
    for (let i = 0; i < 100 && !(answered && fake.asked.n); i++) await sleep(20);
    rq.destroy();
    await sleep(150);                                                    // the server has seen the connection close
    const busy = !ev.idle();
    open();
    await sleep(400);
    ok(busy && fake.asked.n === 1 && fake.asked.aborted === 1 && ev.idle(), `disconnect before the answer: the model call is cancelled and the Ask slot freed (asked ${fake.asked.n}, aborted ${fake.asked.aborted}, idle ${ev.idle()})`);
    await app.shutdown('test');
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
