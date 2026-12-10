// A stand-in for PingIdentity (PingFederate) for browser tests: discovery, JWKS (a real RSA key made
// at run time), an authorization endpoint that signs the test user straight in and redirects back
// with a code, a token endpoint that checks PKCE, and an end-session endpoint that shows a page.
//   const idp = await startMockIdp({ clientId, clientSecret, user: { sub, name, groups } });
//   idp.issuer · idp.st (what was called) · idp.close()
import http from 'node:http';
import crypto from 'node:crypto';

const b64u = (b) => Buffer.from(b).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);

export async function startMockIdp({ clientId, clientSecret, audience = clientId, user }) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  const st = { authorize: [], tokenCalls: 0, endSession: [] };
  const codes = new Map();
  let issuer = '';
  const sign = (payload) => {
    const h = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k1' })), p = b64u(JSON.stringify(payload));
    return `${h}.${p}.${b64u(crypto.sign('sha256', Buffer.from(`${h}.${p}`), privateKey))}`;
  };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/.well-known/openid-configuration') {
      return send(200, { issuer, authorization_endpoint: `${issuer}/as/authorization.oauth2`, token_endpoint: `${issuer}/as/token.oauth2`,
        jwks_uri: `${issuer}/pf/JWKS`, end_session_endpoint: `${issuer}/idp/startSLO.ping`, code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic'], id_token_signing_alg_values_supported: ['RS256'] });
    }
    if (u.pathname === '/pf/JWKS') return send(200, { keys: [jwk] });
    if (u.pathname === '/as/authorization.oauth2') {               // "the user signs in": approve at once
      const q = Object.fromEntries(u.searchParams);
      st.authorize.push(q);
      if (q.client_id !== clientId || q.response_type !== 'code' || q.code_challenge_method !== 'S256' || !q.code_challenge) return send(400, { error: 'invalid_request' });
      const code = b64u(crypto.randomBytes(16));
      codes.set(code, { challenge: q.code_challenge, nonce: q.nonce, redirect_uri: q.redirect_uri });
      const back = new URL(q.redirect_uri); back.searchParams.set('code', code); back.searchParams.set('state', q.state);
      res.writeHead(302, { Location: back.href }); return res.end();
    }
    if (u.pathname === '/as/token.oauth2' && req.method === 'POST') {
      st.tokenCalls++;
      let body = ''; for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      const [id, secret] = Buffer.from(String(req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString().split(':').map(decodeURIComponent);
      if (id !== clientId || secret !== clientSecret) return send(401, { error: 'invalid_client' });
      const c = codes.get(f.get('code')); codes.delete(f.get('code'));
      if (!c || f.get('redirect_uri') !== c.redirect_uri || b64u(crypto.createHash('sha256').update(f.get('code_verifier') ?? '').digest()) !== c.challenge) return send(400, { error: 'invalid_grant' });
      const t = nowS();
      return send(200, { token_type: 'Bearer', expires_in: 300,
        id_token: sign({ iss: issuer, aud: clientId, sub: user.sub, name: user.name, nonce: c.nonce, groups: user.groups, iat: t, exp: t + 300 }),
        access_token: sign({ iss: issuer, aud: audience, sub: user.sub, groups: user.groups, iat: t, exp: t + 300 }) });
    }
    if (u.pathname === '/idp/startSLO.ping') {
      st.endSession.push(Object.fromEntries(u.searchParams));
      // like PingFederate: back to the client's post_logout_redirect_uri when one is given
      const back = u.searchParams.get('post_logout_redirect_uri');
      if (back && /^https?:\/\//.test(back)) { res.writeHead(302, { Location: back }); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<!doctype html><title>Signed out</title><h1>You are signed out of PingFederate</h1>');
    }
    send(404, { error: 'not found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${server.address().port}`;
  return { issuer, st, sign, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}
