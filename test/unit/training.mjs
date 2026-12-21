// Training telemetry (slice 4): rich capture for admins' fine-tune datasets, the operator's own JSON, redaction.
//   node test/unit/training.mjs
// (a) redact.mjs: the shared redactor (JWTs, bearer tokens, cloud keys, PEM private keys, high-entropy secrets, Luhn
//     card numbers, passwords in URLs, secret query parameters), never names or e-mail addresses;
// (b) web/vision.mjs: strict validation of the model's richer look (enum, 0-1000 grid clamps, caps, garbage) and the
//     user-facing events kept exactly as before (no training-only field ever reaches them);
// (c) OCR lines with boxes normalised to 0-1000 and JPEG sizes (web/trajectory.mjs);
// (d) web/config.mjs: TRAINING_ENABLED / TRAINING_CAPTURE_FRAMES / TRAINING_PSEUDONYM_KEY;
// (e) the trajectory builder: before/after pairs, dt/dwell, idle wait steps, schema fields, JSONL + gzip, pseudonyms,
//     the stop-time inference (validated);
// (e2) the training admin's check of the AI-suggested labels: additive header fields, the AI's original text, ranges fixed;
// (f) the training pipeline over SQLite + a mock S3 (encrypted into the `training` virtual bucket): survives the
//     session's delete, inference with a stub AI / no AI / a failing AI, retention of trajectories and frames, recovery;
// (g) web/sqlite-db.mjs: frame reads are owner-correct (another owner's session listing the same id neither fills nor
//     shadows the cache);
// (h) web/server.mjs end to end: status.training notice, every frame kept for training without "Keep screenshots",
//     vision-inferred steps, inference at Stop, joinable exact UTC times, the operator's JSON without training fields,
//     the trajectory kept after the session is deleted, TRAINING_ENABLED=0.
// Prints PASS/FAIL lines (counted by test/run.mjs); exit code 1 if anything failed.
// (r) REFINE 1 regressions are tagged [R1]-[R8] (card prefixes, keys allow-list, bounded size, stale rows + upload
//     retries, per-recording flush + detached finish, URL fragments / "@" passwords, redact-then-cap, trajectory ids).
// Every key, token and credential here is a throwaway value generated at run time.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { redactText, redactCap, luhnValid, REDACTION_KINDS } from '../../redact.mjs';
import { validateLook, ACTION_TYPES, createScreenReader } from '../../web/vision.mjs';
import {
  SCHEMA, IDLE_GAP_MS, OUTCOMES, pseudonym, trajectoryId, operatorGroups, jpegSize, ocrLines, buildTrajectory, toJsonl, gzipTrajectory, readTrajectory,
  inferenceText, validateInference, INFERENCE_PROMPT, createTrainingPipeline, trainingLook,
  headerMeta, applyLabels, labelText,
} from '../../web/trajectory.mjs';
import { loadConfig, safeConfig, ConfigError } from '../../web/config.mjs';
import { groupVbId, createKeyring } from '../../web/vb-crypto.mjs';
import { createS3Store } from '../../web/s3-store.mjs';
import { openDb } from '../../web/sqlite-db.mjs';
import { startServer, TRAINING_NOTICE, shareTitle, cleanOcr } from '../../web/server.mjs';
import { startMockS3 } from '../lib/mock-s3.mjs';
import { freePort } from '../lib/server.mjs';

const req = createRequire(import.meta.url);
const encodeJpeg = req('../../vendor/jpeg-js/encoder.js');

let failed = 0;
const ok = (c, m) => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'al-train-'));
const cleanups = [];
const configError = (env) => { try { loadConfig(env); return null; } catch (e) { return e instanceof ConfigError ? e : Object.assign(new ConfigError([`not a ConfigError: ${e.message}`]), { wrong: true }); } };
const iso = (ms) => new Date(ms).toISOString();
const DAY = 864e5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (n, abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') => Array.from(crypto.randomBytes(n), (b) => abc[b % abc.length]).join('');
const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const capture = () => {
  const lines = [];
  const l = Object.fromEntries(['debug', 'info', 'warn', 'error', 'log'].map((k) => [k, (m, f) => lines.push({ level: k, msg: m, f })]));
  l.child = () => l;
  l.lines = lines;
  l.text = () => JSON.stringify(lines, (_k, v) => (v instanceof Error ? { message: v.message } : Buffer.isBuffer(v) ? v.toString('hex') : v));
  return l;
};
const jpeg = (w, h, seed = 0) => {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) { data[i * 4] = (i * 7 + seed * 31) & 255; data[i * 4 + 1] = (i * 3 + seed * 17) & 255; data[i * 4 + 2] = seed * 50 & 255; data[i * 4 + 3] = 255; }
  return Buffer.from(encodeJpeg({ data, width: w, height: h }, 80).data);
};
const call = async (port, p, opts = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, opts);
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, j, text };
};
const TRAINING_FIELDS = /"(thought|bbox|point|operator|operator_groups|frame_before|frame_after|dwell_ms|dt_ms)"|\bop-[0-9a-f]{16}\b/;

// throwaway secrets, made now
const PSEUDO_KEY = crypto.randomBytes(32);
const ACCESS_KEY = `ak-test-${crypto.randomBytes(6).toString('hex')}`;
const SECRET_KEY = crypto.randomBytes(30).toString('base64');
const BUCKET = 'al-train-bucket';
const K1 = crypto.randomBytes(32);
const VB_KEYS = `kid-1:${K1.toString('base64')}`;
const isCipher = (b) => Buffer.isBuffer(b) && b.subarray(0, 4).toString('latin1') === 'ALVB';

try {
  // ====================================================================== (a) redact.mjs
  {
    const jwt = `eyJ${b64url({ alg: 'RS256' }).slice(3)}.${b64url({ sub: 'alice', n: rnd(8) })}.${crypto.randomBytes(24).toString('base64url')}`;
    const aws = `AKIA${rnd(16)}`;
    const gcp = `AIza${rnd(35, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-')}`;
    const gh = `ghp_${rnd(36, 'abcdefghijklmnopqrstuvwxyz0123456789')}`;
    const highEntropy = `${crypto.randomBytes(30).toString('base64url')}Aa1`;          // 43 chars, mixed case and digits
    const pemType = 'PRIVATE KEY';
    const pem = `-----BEGIN ${pemType}-----\n${crypto.randomBytes(48).toString('base64')}\n${crypto.randomBytes(48).toString('base64')}\n-----END ${pemType}-----`;
    const rows = [
      [`token ${jwt} here`, 'token [redacted:jwt] here', 'a JWT'],
      [`Authorization: Bearer ${rnd(24)}7`, 'Authorization: Bearer [redacted:bearer]', 'a bearer token'],
      [`key ${aws} used`, 'key [redacted:aws_key] used', 'an AWS-style access key id'],
      [`maps ${gcp}`, 'maps [redacted:gcp_key]', 'a GCP-style API key'],
      [`gh ${gh}`, 'gh [redacted:api_token]', 'a GitHub-style token'],
      [`ocid1.user.oc1..${rnd(60, 'abcdefghijklmnopqrstuvwxyz0123456789')} signed in`, '[redacted:oci_ocid] signed in', 'an OCI OCID'],
      [`config:\n${pem}\nend`, 'config:\n[redacted:private_key]\nend', 'a PEM private key'],
      [`secret=${highEntropy}`, 'secret=[redacted:secret]', 'a generic high-entropy secret (>= 32 chars)'],
      [`aws_secret ${highEntropy} done`, 'aws_secret [redacted:secret] done', 'a high-entropy secret in free text'],
      ['card 4111 1111 1111 1111 exp 12/29', 'card [redacted:card] exp 12/29', 'a Luhn-valid card number'],
      ['card 4111-1111-1111-1111', 'card [redacted:card]', 'a dashed card number'],
      ['order 4111 1111 1111 1112 ref', 'order 4111 1111 1111 1112 ref', 'a Luhn-invalid number is kept'],
      ['https://bob:hunter2pass@git.corp.internal/repo.git', 'https://bob:[redacted:url_password]@git.corp.internal/repo.git', 'a password in a URL'],
      ['https://app.corp.internal/cb?code=abc123&state=xyz&access_token=t0k3n&keyword=cats&sig=zz9&X-Amz-Signature=f00',
        'https://app.corp.internal/cb?code=[redacted:url_param]&state=xyz&access_token=[redacted:url_param]&keyword=cats&sig=[redacted:url_param]&X-Amz-Signature=[redacted:url_param]',
        'secret query parameters (code, access_token, sig, X-Amz-Signature); others kept'],
      ['https://x.corp.internal/?api_key=K1&client_secret=S2&password=P3&page=2', 'https://x.corp.internal/?api_key=[redacted:url_param]&client_secret=[redacted:url_param]&password=[redacted:url_param]&page=2', 'api_key / client_secret / password parameters'],
      // [R1] a card followed by more digits (expiry, CVC, a reference) is still found: shorter prefixes are tried
      ['card 4242 4242 4242 4242 12 / 34 123', 'card [redacted:card] 12 / 34 123', '[R1] a spaced card followed by expiry digits'],
      ['4242-4242-4242-4242-99 exp', '[redacted:card]-99 exp', '[R1] a dashed card followed by more digits'],
      ['pay 4242424242424242 123 now', 'pay [redacted:card] 123 now', '[R1] a card then its CVC'],
      ['ocr 424242424242424212 end', 'ocr [redacted:card]12 end', '[R1] a card with trailing digits glued on (OCR)'],
      ['ref 12 4111 1111 1111 1111 ok', 'ref 12 [redacted:card] ok', '[R1] a card after a short number in the same run'],
      ['4111 1111 1111 1111 4242 4242 4242 4242', '[redacted:card] [redacted:card]', '[R1] two cards in one run of digits'],
      ['epoch 1765432100123 and 2026-12-11', 'epoch 1765432100123 and 2026-12-11', '[R1] timestamps and dates are kept'],
      // [R6] secrets in URL fragments, and passwords that contain "@"
      ['https://x.corp.internal/cb#access_token=abcdefghijklmnop&state=ok', 'https://x.corp.internal/cb#access_token=[redacted:url_param]&state=ok', '[R6] a token in the URL fragment'],
      ['https://x.corp.internal/#/done?id_token=abc&page=1', 'https://x.corp.internal/#/done?id_token=[redacted:url_param]&page=1', '[R6] a token after a hash route'],
      ['https://bob:p@ss@w0rd@git.corp.internal/r.git', 'https://bob:[redacted:url_password]@git.corp.internal/r.git', '[R6] a URL password containing "@" (nothing of it left)'],
      ['https://bob:pw9@host.corp.internal:8443/x?q=1', 'https://bob:[redacted:url_password]@host.corp.internal:8443/x?q=1', '[R6] a URL password before a host with a port'],
      ['mail alice@example.com about https://host.corp.internal/a@b', 'mail alice@example.com about https://host.corp.internal/a@b', '[R6] "@" in an e-mail or a path is not a password'],
      ['Alice Nguyen <alice.nguyen@example.com> wrote to Bob Smith', 'Alice Nguyen <alice.nguyen@example.com> wrote to Bob Smith', 'names and e-mail addresses are NOT redacted (owner decision)'],
      ['id 3f2b8c1e-9d4a-4b7e-8f21-6a5c0d9e1b2f opened', 'id 3f2b8c1e-9d4a-4b7e-8f21-6a5c0d9e1b2f opened', 'a UUID is kept'],
      ['/api/sessions/2026-12-11_10-00-00/frame/176543210012345.jpg', '/api/sessions/2026-12-11_10-00-00/frame/176543210012345.jpg', 'ordinary paths and ids are kept'],
      ['Pneumonoultramicroscopicsilicovolcanoconiosis is a long word', 'Pneumonoultramicroscopicsilicovolcanoconiosis is a long word', 'a long ordinary word is kept'],
      ['Quarterly report draft', 'Quarterly report draft', 'plain text is untouched'],
    ];
    for (const [input, want, what] of rows) {
      const got = redactText(input);
      ok(got === want, `redact: ${what}${got === want ? '' : ` (got ${JSON.stringify(got).slice(0, 160)})`}`);
    }
    ok(rows.every(([input]) => redactText(redactText(input)) === redactText(input)), 'redact: idempotent (redacting twice changes nothing more)');
    ok(redactText(null) === null && redactText(undefined) === undefined && redactText(42) === 42 && redactText('') === '', 'redact: non-strings are returned as they are');
    ok(luhnValid('4111111111111111') && !luhnValid('4111111111111112') && !luhnValid('12'), 'redact: Luhn check');
    ok(REDACTION_KINDS.includes('jwt') && REDACTION_KINDS.includes('card') && REDACTION_KINDS.includes('url_param') && !REDACTION_KINDS.includes('email'), 'redact: kinds list (no e-mail kind)');
    const big = `${'a1b2 '.repeat(20_000)}${'x'.repeat(50_000)}${'=&?:@'.repeat(10_000)}`;
    const t0 = Date.now(); redactText(big);
    ok(Date.now() - t0 < 1500, `redact: 200 KB of awkward input in ${Date.now() - t0} ms (no catastrophic backtracking)`);
    // the JWT pattern on a long run of "eyJ-" (no dots) must stay linear
    const jwtBomb = 'eyJ-'.repeat(12_000);
    const t1 = Date.now(); const jb = redactText(jwtBomb);
    ok(Date.now() - t1 < 250 && jb === jwtBomb, `redact: 48 KB of "eyJ-" without dots in ${Date.now() - t1} ms (JWT search is linear)`);
    ok(redactText(`a ${jwt}.${jwt} b`).startsWith('a [redacted:jwt]') && !redactText(`x-${jwt}`).includes('eyJ'), 'redact: JWTs are still found after the linear rewrite (glued, after a dash)');
    // [R7] redaction happens before the length cap: a secret at the cut is never left as a fragment
    const capped = redactCap(`${'w '.repeat(70)}${jwt}`, 160);
    ok(!capped.includes(jwt.slice(0, 8)) && capped.length <= 160 && !/\[redac[^\]]*$/.test(capped), `[R7] redactCap: redacts, then caps (no fragment of the secret, no half marker) (${JSON.stringify(capped.slice(-24))})`);
    ok(redactCap('short', 100) === 'short' && redactCap(null, 5) === null, '[R7] redactCap: short text and non-strings pass through');
    // [S1] credentials as people type or paste them: HTTP Basic, NAME=value / name: value pairs (with prefixes and
    // camelCase), curl -u user:password, --password=x / --password x; ordinary prose around the same words is kept.
    // Every credential below is made at run time.
    {
      const pw = `${rnd(6, 'abcdefghijkmnpqrstuvwxyz')}${rnd(4, '0123456789')}!`, pw2 = rnd(12, 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789~');
      const basic = Buffer.from(`user:${pw}`).toString('base64');
      let basicPlain = '';                                     // base64 of user:password with no digit, +, / or = in it
      for (let i = 0; i < 5000 && !/^[A-Za-z]{8,}$/.test(basicPlain); i++) basicPlain = Buffer.from(`${rnd(3, 'abcdefghijklmnopqrstuvwxyz')}:${rnd(11, 'abcdefghijklmnopqrstuvwxyz')}`).toString('base64');
      const s1 = [
        [`Authorization: Basic ${basic}`, 'Authorization: Basic [redacted:basic]', 'HTTP Basic credentials (alongside Bearer)'],
        [`curl -H "Authorization: Basic ${basic}" https://api.corp.internal`, 'curl -H "Authorization: Basic [redacted:basic]" https://api.corp.internal', 'HTTP Basic credentials inside a quoted header'],
        [`DB_PASSWORD=${pw}`, 'DB_PASSWORD=[redacted:key_value]', 'an environment variable named like a password (DB_PASSWORD=…)'],
        [`password=${pw}`, 'password=[redacted:key_value]', 'password=… in free text'],
        [`client_secret: ${pw2}`, 'client_secret: [redacted:key_value]', 'client_secret: … (YAML style)'],
        [`export AWS_SECRET_ACCESS_KEY=${pw2}/x+y`, 'export AWS_SECRET_ACCESS_KEY=[redacted:key_value]', 'AWS_SECRET_ACCESS_KEY=… (a prefixed key name)'],
        [`{"password":"${pw}","user":"bob"}`, '{"password":"[redacted:key_value]","user":"bob"}', 'a JSON "password" value (the other fields kept)'],
        [`password = '${pw} two'`, "password = '[redacted:key_value]'", 'a quoted value with spaces'],
        [`apiKey: ${pw2} ok`, 'apiKey: [redacted:key_value] ok', 'a camelCase key name (apiKey)'],
        [`Authorization: Token ${pw2}`, 'Authorization: Token [redacted:key_value]', 'Authorization: <scheme> <credential> (the scheme word kept)'],
        [`curl -u admin:${pw} https://api.corp.internal`, 'curl -u admin:[redacted:cli_credential] https://api.corp.internal', 'curl -u user:password (the user kept)'],
        [`wget --user=admin:${pw} x`, 'wget --user=admin:[redacted:cli_credential] x', '--user=user:password'],
        [`mysql --password=${pw} -h db`, 'mysql --password=[redacted:cli_credential] -h db', '--password=x'],
        [`tool --password ${pw} --verbose`, 'tool --password [redacted:cli_credential] --verbose', '--password x'],
        [`az login --client-secret "${pw} x" -t corp`, 'az login --client-secret "[redacted:cli_credential]" -t corp', '--client-secret "quoted value"'],
        // prose and look-alikes are kept
        ['password reset email sent', 'password reset email sent', 'prose: "password reset email sent" is kept'],
        ['token count 5', 'token count 5', 'prose: "token count 5" is kept'],
        ['Basic training starts Monday', 'Basic training starts Monday', 'prose: "Basic training" is not a credential'],
        ['Primary key: customer_id', 'Primary key: customer_id', 'a bare "key: …" is kept (only api/access/secret/… keys)'],
        ['tokens: 1500, token_count: 5', 'tokens: 1500, token_count: 5', 'token counts are kept'],
        ['Password: required', 'Password: required', 'a form label with a placeholder value is kept'],
        ['git --password-file /tmp/pw.txt; docker login --password-stdin -u bob', 'git --password-file /tmp/pw.txt; docker login --password-stdin -u bob', '--password-file / --password-stdin name a file or stdin, not a password'],
        ['Status code: 404 at 10:30', 'Status code: 404 at 10:30', 'ordinary "name: value" text is kept'],
      ];
      ok(/^[A-Za-z]{8,}$/.test(basicPlain) && redactText(`Basic ${basicPlain}`) === 'Basic [redacted:basic]',
        `[S1] redact: a Basic credential without a digit, + or = is still found (it decodes to user:password) (${basicPlain.length} chars)`);
      for (const [input, want, what] of s1) {
        const got = redactText(input);
        ok(got === want && redactText(got) === got, `[S1] redact: ${what}${got === want ? '' : ` (got ${JSON.stringify(got).slice(0, 160)})`}`);
      }
      ok(['basic', 'key_value', 'cli_credential'].every((k) => REDACTION_KINDS.includes(k)), '[S1] redact: the new kinds are listed (basic, key_value, cli_credential)');
      // linear time on the new patterns: 200 KB built to make a backtracking pattern slow
      const part = (unit, n = 40_000) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
      const bomb = part(`${'a'.repeat(60)}password:`) + part(' -u a:') + part(` --password "${'y'.repeat(30)}`) + part('Basic ') + part(`api_key="${'x'.repeat(40)} `);
      redactText('warm up: password=x -u a:b --token y');
      const t2 = performance.now(); redactText(bomb);
      const took = performance.now() - t2;
      ok(bomb.length === 200_000 && took < 50, `[S1] redact: 200 KB of adversarial name=value / -u / --flag / Basic input in ${took.toFixed(1)} ms (< 50 ms: linear)`);
    }
    const shared = fs.readFileSync(new URL('../../redact.mjs', import.meta.url), 'utf8');
    ok(!/from\s*['"]node:|\bprocess\.|\bBuffer\b|require\(/.test(shared.replace(/\/\/.*$/gm, '')), 'redact.mjs is node:-free (a shared module)');
  }

  // ====================================================================== (b) web/vision.mjs
  {
    ok(JSON.stringify(ACTION_TYPES) === JSON.stringify(['click', 'double_click', 'right_click', 'type', 'key', 'hotkey', 'scroll', 'drag', 'switch_app', 'navigate', 'wait']), 'vision: the action vocabulary');
    const garbage = [null, undefined, 'text', 42, [], [1, 2], { actions: 'no' }, { actions: [null, 'x', 7, []] }];
    ok(garbage.every((g) => { const v = validateLook(g); return v.app === null && v.window === null && v.url === null && v.vm === null && Array.isArray(v.actions) && v.actions.length === 0; }),
      'vision: garbage answers validate to an empty look (nothing trusted)');
    const v = validateLook({
      app: '  Chrome  ', window: 'W'.repeat(400), url: 'https://mail.corp.internal/inbox?token=abc123&folder=2', vm: 'null', confidence: 0.8, extra: 'ignored', __proto__x: 1,
      actions: [
        { type: 'CLICK', target: 'Compose', role: 'button', point: [500, 250], bbox: [480, 240, 520, 260], thought: 'start a new mail', confidence: 0.9 },
        { type: 'clicked', target: 'Inbox', point: [1000.4, -0.4] },                   // legacy word, tiny overshoot: clamped
        { type: 'double_click', target: 'file.txt', point: [2000, 10], bbox: [300, 100, 200, 150] },   // far out / inverted: dropped
        { type: 'right_click', target: 'Row', point: ['a', 1], bbox: [0, 0, 1000, 1000, 5] },          // wrong shapes: dropped
        { type: 'typed', target: 'Password', text: 'hunter2', entered: true },          // password field
        { type: 'type', target: 'Search', text: 'x'.repeat(5000) },                     // capped
        { type: 'key', keys: ['Enter', 7, 'k'.repeat(40), 'Ctrl+Shift+T'] },
        { type: 'hotkey', keys: Array.from({ length: 20 }, (_, i) => `F${i}`) },
        { type: 'scroll', scroll: { dx: 0, dy: 600 }, role: 'not a role!!' },
        { type: 'scroll', scroll: { dx: 'x', dy: 1 } },
        { type: 'scroll', scroll: { dx: 1e9, dy: -1e9 } },
        { type: 'explode', target: 'Boom' },
      ],
    });
    const [w1, t3] = validateLook({ actions: [{ type: 'wait', confidence: 1.5, thought: 42 },
      { type: 'type', target: 'Notes', text: `my key ${'eyJ' + b64url({ a: 1 }).slice(3)}.${b64url({ s: rnd(6) })}.${crypto.randomBytes(20).toString('base64url')}` }] }).actions;
    ok(v.app === 'Chrome' && v.window.length === 160 && v.vm === null && v.confidence === 0.8 && JSON.stringify(Object.keys(v).sort()) === '["actions","app","confidence","incoming","seen","url","vm","window"]',
      'vision: top-level fields trimmed, capped, "null" read as null, unknown keys dropped');
    ok(v.url === 'https://mail.corp.internal/inbox?token=[redacted:url_param]&folder=2', `vision: URLs are redacted (${v.url})`);
    const [c1, c2, c3, c4, t1, t2, k1, h1, s1, s2, s3] = v.actions;
    ok(v.actions.length === 11 && !v.actions.some((a) => a.type === 'explode'), `vision: an unknown action type is dropped (${v.actions.length} kept)`);
    ok(c1.type === 'click' && c1.point.join() === '500,250' && c1.bbox.join() === '480,240,520,260' && c1.role === 'button' && c1.thought === 'start a new mail' && c1.confidence === 0.9, 'vision: a full click validates');
    ok(c2.type === 'click' && c2.point.join() === '1000,0', `vision: legacy "clicked" maps to click; a small overshoot is clamped onto the 0-1000 grid (${c2.point})`);
    ok(c3.type === 'double_click' && c3.point === undefined && c3.bbox === undefined, 'vision: out-of-range points and inverted boxes are dropped, not trusted');
    ok(c4.type === 'right_click' && c4.point === undefined && c4.bbox === undefined, 'vision: wrong-shaped points and boxes are dropped');
    ok(t1.type === 'type' && t1.text === '[redacted]' && t1.entered === true && t1.role === 'password', 'vision: a password field\'s text stays [redacted]');
    ok(t2.text.length === 2000, 'vision: typed text capped at 2000');
    ok(JSON.stringify(k1.keys) === '["Enter","Ctrl+Shift+T"]' && h1.keys.length === 8, 'vision: keys are short key names only, at most 8');
    ok(JSON.stringify(s1.scroll) === '{"dx":0,"dy":600}' && s1.role === undefined && s2.scroll === undefined && JSON.stringify(s3.scroll) === '{"dx":10000,"dy":-10000}', 'vision: scroll validated and clamped; a bad role dropped');
    ok(w1.type === 'wait' && w1.confidence === undefined && w1.thought === undefined, 'vision: out-of-range confidence and non-string thought dropped');
    ok(/\[redacted:jwt\]/.test(t3.text), 'vision: secrets in typed text are redacted at capture');
    ok(validateLook({ actions: Array.from({ length: 40 }, () => ({ type: 'click', target: 'x' })) }).actions.length === 12, 'vision: at most 12 actions per look');
    ok(validateLook({ confidence: 'high', actions: [] }).confidence === null && validateLook({ confidence: -0.1 }).confidence === null, 'vision: a bad look confidence is null');
    // [R2] keys: only on key / hotkey actions, only allow-listed names (named keys, modifiers, one printable character);
    // nothing typed (text, keys, thought) is kept when the target is a secret field
    const kv = validateLook({ actions: [
      { type: 'click', target: 'Login', keys: ['Ctrl', 'C'] },
      { type: 'type', target: 'Search', text: 'cats', keys: ['c', 'a'] },
      { type: 'key', keys: ['enter', 'hunter2', 'Ctrl+Shift+T', 'a', 'F13', 'F25', 'ArrowDown', 'pageup', 'Ctrl++', 'Shift+hunter2', ' ', 'é'] },
      { type: 'hotkey', target: 'Password', keys: ['Ctrl', 'V'], thought: 'paste the password hunter2' },
      { type: 'key', target: 'One-time code', keys: ['4'], text: '4' },
      { type: 'type', target: 'PIN', text: '1234', keys: ['1', '2'], thought: 'enter 1234' },
    ] }).actions;
    ok(kv[0].keys === undefined && kv[1].keys === undefined && kv[1].text === 'cats', `[R2] keys only on key/hotkey actions (${JSON.stringify([kv[0].keys, kv[1].keys])})`);
    ok(JSON.stringify(kv[2].keys) === '["Enter","Ctrl+Shift+T","a","F13","ArrowDown","PageUp"]', `[R2] keys: allow-listed names (canonical spelling) and single characters only (${JSON.stringify(kv[2].keys)})`);
    ok(kv[3].keys === undefined && kv[3].thought === undefined && kv[4].keys === undefined && kv[4].text === undefined, '[R2] a secret target (password, one-time code): no keys, no text, no thought');
    ok(kv[5].text === '[redacted]' && kv[5].role === 'password' && kv[5].keys === undefined && kv[5].thought === undefined, '[R2] typing into a PIN field: [redacted], nothing else of it');
    // [R7] redact first, then cap: a secret at the length limit is never left as a fragment
    const jwt7 = `eyJ${b64url({ alg: 'RS256' }).slice(3)}.${b64url({ sub: rnd(12) })}.${crypto.randomBytes(30).toString('base64url')}`;
    const v7 = validateLook({ window: `${'Mail '.repeat(28)}${jwt7}`, url: `https://h.corp.internal/${'p/'.repeat(130)}?x=${jwt7}`,
      actions: [{ type: 'type', target: 'Notes', text: `${'a '.repeat(995)}${jwt7}`, thought: `${'t '.repeat(95)}${jwt7}` }] });
    const frag = jwt7.slice(0, 10);
    ok(![v7.window, v7.url, v7.actions[0].text, v7.actions[0].thought].some((x) => String(x).includes(frag)) && v7.window.length <= 160 && v7.actions[0].text.length <= 2000,
      '[R7] vision: window, URL, typed text and thought are redacted before their caps (no fragment of a secret at the cut)');
    const title = shareTitle(encodeURIComponent(`${'T'.repeat(180)} ${jwt7}`), redactText);
    const ocrTsv = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      ...Array.from({ length: 1330 }, (_, i) => `5\t1\t1\t1\t${i}\t1\t1\t1\t5\t5\t99\tok`), `5\t1\t1\t1\t9999\t1\t1\t1\t5\t5\t99\t${jwt7}`].join('\n');
    const ocrText = cleanOcr(ocrTsv, redactText);
    ok(!title.includes(frag) && title.length <= 200 && !ocrText.includes(frag) && ocrText.length <= 4000 && cleanOcr(ocrTsv).length <= 4000,
      `[R7] server: share titles and OCR text are redacted before their caps (${JSON.stringify(title.slice(-20))})`);

    // the reader: user-facing events exactly as before, plus the training look through onLook
    const looks = [], recorded = [];
    const answers = [
      { app: 'Chrome', window: 'Search', url: 'https://search.corp.internal/?q=x&sig=abc', actions: [
        { type: 'click', target: 'Search box', point: [400, 60], bbox: [300, 50, 700, 70], thought: 'to search', confidence: 0.9 },
        { type: 'type', target: 'Search box', text: 'cats' }, { type: 'key', keys: ['Enter'] }, { type: 'drag', point: [1, 1] }, { type: 'wait' }], confidence: 0.9 },
    ];
    const client = { json: async () => answers.shift() ?? { actions: [] } };
    const r = createScreenReader({ ai: async () => client, record: async (e) => recorded.push(e), log: { warn() {} }, settleMs: 1, maxWaitMs: 1000,
      onLook: (x) => looks.push(x) });
    r.frame(Buffer.from('A'), '2026-12-16T10:00:00.000Z', 'Shared window', 'one two three four five', { frame: 11, w: 1920, h: 1080, ocr: [] });
    await sleep(20);
    await r.flush();
    ok(recorded.length === 4 && recorded.every((e) => e.seen === true) && recorded.map((e) => e.action).join() === 'app_switch,window_focus,click,text',
      `vision: new-vocabulary answers give the same kinds of user events (${recorded.map((e) => e.action).join()})`);
    const txt = recorded.find((e) => e.action === 'text');
    ok(txt?.text === 'cats' && txt.entered === true, 'vision: "type" then "key Enter" is one typed event, entered');
    ok(!recorded.map((e) => JSON.parse(JSON.stringify(e))).some((e) => TRAINING_FIELDS.test(JSON.stringify(e)) || 'confidence' in e || 'keys' in e || 'scroll' in e || ('role' in e && e.role !== 'password')),
      'vision: no training-only field (point, bbox, thought, keys, confidence) reaches user events');
    ok(recorded.find((e) => e.action === 'window_focus')?.url === 'https://search.corp.internal/?q=x&sig=[redacted:url_param]', 'vision: user events carry the redacted URL');
    ok(looks.length === 1 && looks[0].after.frame === 11 && looks[0].before === null && looks[0].look.actions.length === 5 && looks[0].context.app === 'Chrome' && looks[0].time === '2026-12-16T10:00:00.000Z',
      'vision: onLook hands the validated look, its frames and context to the trainer');
  }

  // ====================================================================== (c) OCR boxes, JPEG size
  {
    const TSV = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      '1\t1\t0\t0\t0\t0\t0\t0\t2000\t1000\t-1\t',
      '5\t1\t1\t1\t1\t1\t200\t100\t100\t20\t95\tHello',
      '5\t1\t1\t1\t1\t2\t320\t102\t180\t22\t91\tworld',
      '5\t1\t1\t1\t2\t1\t200\t300\t400\t30\t30\tblurry',                           // low confidence
      '5\t1\t2\t1\t1\t1\t1000\t500\t600\t40\t96\t' + `ghp_${rnd(36, 'abcdefghijklmnopqrstuvwxyz0123456789')}`,
      'garbage row'].join('\n');
    const lines = ocrLines(TSV);
    ok(lines.length === 2 && lines[0].text === 'Hello world' && lines[0].bbox.join() === '100,100,250,124', `OCR: a line's words joined, box normalised to 0-1000 (${JSON.stringify(lines[0])})`);
    ok(lines[1].text === '[redacted:api_token]' && lines[1].bbox.join() === '500,500,800,540', 'OCR: line text redacted, second block kept');
    ok(ocrLines('').length === 0 && ocrLines(null).length === 0 && ocrLines('level\n5\t1').length === 0, 'OCR: empty / broken TSV gives no lines');
    ok(ocrLines(TSV.replace('0\t0\t2000\t1000', '0\t0\t0\t0'), { w: 4000, h: 2000 })[0].bbox.join() === '50,50,125,62', 'OCR: page size from the image when the TSV has none');
    const many = ['level\tp\tb\tpa\tl\tw\tleft\ttop\twidth\theight\tconf\ttext', '1\t1\t0\t0\t0\t0\t0\t0\t100\t100\t-1\t',
      ...Array.from({ length: 500 }, (_, i) => `5\t1\t${i}\t1\t1\t1\t1\t1\t5\t5\t99\tword${i}`)].join('\n');
    ok(ocrLines(many).length === 300, 'OCR: at most 300 lines per picture');
    const j = jpeg(64, 48, 1);
    ok(JSON.stringify(jpegSize(j)) === '{"w":64,"h":48}' && jpegSize(Buffer.from([0xff, 0xd8, 1, 2])) === null && jpegSize(Buffer.from('nope')) === null, 'JPEG size read from its SOF marker; junk → null');
  }

  // ====================================================================== (d) web/config.mjs
  {
    const d = loadConfig({});
    ok(d.training.enabled === true && d.training.captureFrames === true && d.training.pseudonymKey === null, 'config: training on and frames captured by default (local: no key needed)');
    ok(loadConfig({ TRAINING_ENABLED: '0' }).training.enabled === false && loadConfig({ TRAINING_CAPTURE_FRAMES: '0' }).training.captureFrames === false, 'config: TRAINING_ENABLED / TRAINING_CAPTURE_FRAMES 0 turn them off');
    ok(/TRAINING_ENABLED must be 1 or 0/.test(configError({ TRAINING_ENABLED: 'maybe' })?.message ?? ''), 'config: TRAINING_ENABLED is validated');
    const keyB64 = PSEUDO_KEY.toString('base64');
    const withKey = loadConfig({ TRAINING_PSEUDONYM_KEY: keyB64 });
    ok(Buffer.isBuffer(withKey.training.pseudonymKey) && withKey.training.pseudonymKey.equals(PSEUDO_KEY), 'config: TRAINING_PSEUDONYM_KEY decoded (base64, 32+ bytes)');
    const short = crypto.randomBytes(16).toString('base64');
    for (const [val, what] of [[short, 'shorter than 32 bytes'], ['not base64 !!', 'not base64'], [Buffer.alloc(32, 7).toString('base64'), 'one byte repeated (placeholder)']]) {
      const e = configError({ TRAINING_PSEUDONYM_KEY: val });
      ok(e && !e.wrong && /TRAINING_PSEUDONYM_KEY/.test(e.message) && !e.message.includes(val), `config: TRAINING_PSEUDONYM_KEY ${what} is refused without echoing it`);
    }
    const PROD = { REGION: 'east', OIDC_MODE: 'proxy', OIDC_ADMIN_GROUPS: 'al-admins', RETENTION_TRAINING_DAYS: '730', TRAINING_ADMIN_GROUPS: 'al-training-admins' };
    ok(/TRAINING_PSEUDONYM_KEY/.test(configError(PROD)?.message ?? ''), 'config: a production region with training on needs TRAINING_PSEUDONYM_KEY');
    ok(loadConfig({ ...PROD, TRAINING_ENABLED: '0' }).training.enabled === false && loadConfig({ ...PROD, TRAINING_PSEUDONYM_KEY: keyB64 }).training.enabled === true, 'config: ... unless training is off, or the key is set');
    const shown = JSON.stringify(safeConfig(withKey)) + JSON.stringify(withKey, (k, val) => (Buffer.isBuffer(val) ? val.toString('base64') : val));
    ok(!JSON.stringify(safeConfig(withKey)).includes(keyB64) && !JSON.stringify(safeConfig(withKey)).includes(PSEUDO_KEY.toString('hex')) && shown.length > 0, 'config: the pseudonym key never appears in the logged config');
  }

  // ====================================================================== (e) the trajectory builder
  const T0 = Date.parse('2026-12-16T09:00:00.000Z');
  const at = (s) => iso(T0 + s * 1000);
  // the pictures of a recording (one row each; OCR stored once, with its picture) and the looks comparing them (by id)
  const OBS = [[101, 2, 1], [102, 5, 2], [103, 6, 3], [104, 30, 4]].map(([id, sec, image]) => ({ id, time: at(sec), w: id === 104 ? 1280 : 1920, h: id === 104 ? 720 : 1080,
    image, ocr: [{ text: `frame ${image}`, bbox: [0, 0, 100, 20] }] }));
  const ob = (id) => ({ obs: id, time: OBS.find((o) => o.id === id).time });
  const LOOKS = [
    { time: at(2), before: null, after: ob(101), look: validateLook({ app: 'Chrome', window: 'Inbox', actions: [] }), context: { app: 'Chrome', window: 'Inbox', url: null } },
    { time: at(5), before: ob(101), after: ob(102), look: validateLook({ app: 'Chrome', window: 'Inbox', actions: [{ type: 'click', target: 'Compose', role: 'button', point: [100, 200], bbox: [80, 190, 120, 210], thought: 'start a mail', confidence: 0.9 }], confidence: 0.8 }), context: { app: 'Chrome', window: 'Inbox', url: null } },
    { time: at(6), before: ob(102), after: ob(103), look: validateLook({ app: 'Chrome', window: 'New message', actions: [{ type: 'type', target: 'To', text: 'bob@example.com' }, { type: 'key', keys: ['Tab'] }], confidence: 0.7 }), context: { app: 'Chrome', window: 'New message', url: null } },
    { time: at(30), before: ob(103), after: ob(104), look: validateLook({ app: 'Chrome', window: 'Inbox', actions: [{ type: 'hotkey', keys: ['Ctrl', 'Enter'], target: 'Send' }], confidence: 0.6 }), context: { app: 'Chrome', window: 'Inbox', url: null } },
  ];
  const SESSION = { id: '2026-12-16_09-00-00', started_at: iso(T0), ended_at: at(40) };
  let TOKX = null;                                        // a token-looking string (set below; the pipeline reuses it)
  {
    const op = pseudonym(PSEUDO_KEY, 'alice@example.com');
    ok(/^op-[0-9a-f]{16}$/.test(op) && op === pseudonym(PSEUDO_KEY, 'alice@example.com') && op !== pseudonym(PSEUDO_KEY, 'bob') && op !== pseudonym(crypto.randomBytes(32), 'alice@example.com'),
      'pseudonym: op- + 16 hex, stable per key, different per person and per key');
    ok(!op.includes('alice') && op.slice(3) !== crypto.createHash('sha256').update('alice@example.com').digest('hex').slice(0, 16), 'pseudonym: keyed (HMAC), not a plain hash of the sub');
    ok(JSON.stringify(operatorGroups(['al-holding-beta', 'al-holding-alpha', 'al-holding-beta'])) === JSON.stringify([groupVbId('al-holding-alpha'), groupVbId('al-holding-beta')].sort()), 'operator_groups: the holding groups as vb ids (sorted, unique)');
    const TID = trajectoryId(PSEUDO_KEY, SESSION.id);
    ok(/^ts-[0-9a-f]{24}$/.test(TID) && TID === trajectoryId(PSEUDO_KEY, SESSION.id) && TID !== trajectoryId(crypto.randomBytes(32), SESSION.id) && TID !== trajectoryId(PSEUDO_KEY, `${SESSION.id}-1`)
      && TID.slice(3) !== crypto.createHmac('sha256', PSEUDO_KEY).update(SESSION.id).digest('hex').slice(0, 24), '[R8] trajectory id: ts- + 24 hex of a keyed HMAC of the session id (stable; not the session id; separate from the operator pseudonym)');

    const meta = { appVersion: '0.1.0', region: 'east', operator: op, operatorGroups: operatorGroups(['al-holding-alpha']), trajectoryId: TID };
    const t = buildTrajectory({ session: SESSION, looks: LOOKS, frames: OBS, meta, inference: null });
    const h = t.header;
    ok(h.record === 'header' && h.schema === SCHEMA && SCHEMA === 'al-trajectory/1' && h.trajectory_id === TID && !('session_id' in h) && h.started_at === SESSION.started_at && h.ended_at === SESSION.ended_at && h.source === 'vision-inferred',
      'trajectory header: schema, trajectory id (never the session id), exact UTC start/end, source');
    ok(h.operator === op && h.operator_groups.join() === groupVbId('al-holding-alpha') && h.app_version === '0.1.0' && h.region === 'east' && h.screen.w === 1920 && h.screen.h === 1080,
      'trajectory header: pseudonymous operator and groups, app version, region, screen size (most frames)');
    ok(h.instruction === null && h.instruction_source === null && Array.isArray(h.episodes) && h.episodes.length === 0 && h.outcome === 'unknown' && h.steps === 5 && h.frames === 4 && h.images === 4
      && h.truncated === false && h.steps_dropped === 0 && h.ocr_dropped === false, 'trajectory header: no inference → nulls / unknown; step, frame and image counts; not truncated');
    ok(!JSON.stringify(h).includes('alice') && !JSON.stringify(t).includes(SESSION.id), 'trajectory: never the real sub, never the session id');
    const s = t.steps;
    ok(s.map((x) => x.action.type).join() === 'click,type,key,wait,hotkey' && s.map((x) => x.step).join() === '0,1,2,3,4' && s.every((x) => x.record === 'step'), `trajectory: one step per action, numbered, idle gap → wait (${s.map((x) => x.action.type)})`);
    ok(s[0].t === at(5) && s[0].dt_ms === 5000 && s[1].dt_ms === 1000 && s[2].dt_ms === 0 && s[3].dt_ms === 24000 && s[3].action.duration_ms === 24000 && s[4].dt_ms === 0,
      `trajectory: dt_ms since the previous step (the first since the start); the wait carries the gap (${s.map((x) => x.dt_ms)})`);
    ok(s[0].dwell_ms === 3000 && s[1].dwell_ms === 4000 && s[4].dwell_ms === 24000, `trajectory: dwell_ms on the app/window the operator was in (${s.map((x) => x.dwell_ms)})`);
    ok(s[0].observation.frame_before === 0 && s[0].observation.frame_after === 1 && s[0].observation.app === 'Chrome' && s[0].observation.window === 'Inbox' && s[0].observation.w === 1920
      && !('ocr' in s[0].observation) && s[4].observation.frame_before === 2 && s[4].observation.frame_after === 3 && s[4].observation.window === 'New message',
      'trajectory: observation = the screen before the action (its frame, app/window) with the frame after it');
    const f = t.frames;
    ok(f.length === 4 && f.every((x, i) => x.record === 'frame' && x.frame === i) && f[0].image === 1 && f[0].t === at(2) && f[0].ocr[0].text === 'frame 1' && f[3].w === 1280 && f[3].image === 4,
      '[R3] frame records: one per picture the steps refer to, with its image id and its OCR (once)');
    ok(s.filter((x) => x.action.type !== 'wait').every((x) => x.observation.frame_before != null && x.observation.frame_after != null), 'trajectory: every action has a before/after frame pair');
    ok(JSON.stringify(s[0].action) === JSON.stringify({ type: 'click', point: [100, 200], bbox: [80, 190, 120, 210], target: 'Compose', role: 'button', text: null, keys: null, scroll: null, entered: null })
      && s[0].thought === 'start a mail' && s[0].confidence === 0.9 && s[1].confidence === 0.7 && s.every((x) => x.source === 'vision-inferred'),
      'trajectory step: action fields (nulls where unknown), thought, confidence (action, else the look\'s), source');
    ok(s[3].observation.frame_before === 2 && s[3].observation.frame_after === 2 && s[3].thought === null, 'trajectory: the wait step stays on the screen it waited on');
    const jsonl = toJsonl(t), lines = jsonl.trim().split('\n');
    ok(lines.length === 10 && JSON.parse(lines[0]).schema === SCHEMA && JSON.parse(lines[1]).record === 'frame' && JSON.parse(lines[9]).step === 4, 'trajectory: JSONL = the header, the frame records, then one line per step');
    ok((jsonl.match(/"frame 3"/g) ?? []).length === 1, '[R3] OCR is serialised once per picture, however many steps show it');
    const gz = await gzipTrajectory(t);
    ok(gz[0] === 0x1f && gz[1] === 0x8b && zlib.gunzipSync(gz).toString('utf8') === jsonl && JSON.stringify(await readTrajectory(gz)) === JSON.stringify(t), 'trajectory: gzip round-trips');
    ok(buildTrajectory({ session: SESSION, looks: [], frames: OBS, meta, inference: null }).steps.length === 0, 'trajectory: no looks → no steps (vision off)');

    // two-sided capture (rule 29): what came in is redacted for training; the user's own events keep it verbatim
    TOKX = `ghp_${'Qw3Er4Ty5Ui6Op7As8Df9Gh0Jk1Lz2Xc3Vb4'.slice(0, 36)}`;
    const tl = trainingLook({ actions: [], incoming: [{ from: 'person', speaker: 'Bob Smith', text: `key ${TOKX}`, channel: 'Bob Smith', kind: 'message', extra: 'x' },
      { from: 'ai', speaker: 'Copilot', text: 'z'.repeat(9000), continues: true }, { from: 'alien', text: 'x' }, { from: 'person', text: '   ' }],
      seen: { gist: `wiki lists ${TOKX}`, items: ['a', 3] } });
    ok(tl.incoming.length === 2 && tl.incoming[0].text === 'key [redacted:api_token]' && tl.incoming[0].kind === 'message' && !('extra' in tl.incoming[0])
      && tl.incoming[1].text.length <= 4000 && tl.incoming[1].continues === true && tl.seen === 'wiki lists [redacted:api_token] · a' && JSON.stringify(trainingLook(tl)) === JSON.stringify(tl),
      `trainingLook: incoming and seen redacted then capped, junk dropped, idempotent (${JSON.stringify(tl).slice(0, 160)})`);
    const { incoming: _i, seen: _s, ...plainLook } = LOOKS[1].look;
    ok(JSON.stringify(trainingLook(LOOKS[1].look)) === JSON.stringify(plainLook), 'trainingLook: a look with nothing that came in keeps its actions and no incoming / seen key');
    const L2 = LOOKS.map((l, i) => (i === 0 ? { ...l, look: { ...l.look, incoming: [{ from: 'person', speaker: 'Bob Smith', text: `ping ${TOKX}` }], seen: 'Inbox, 3 unread' } }
      : i === 3 ? { ...l, look: { ...l.look, incoming: [{ from: 'system', speaker: 'Outlook', text: 'Message sent' }] } } : l));
    const t2s = buildTrajectory({ session: SESSION, looks: L2, frames: OBS, meta, inference: null });
    const firstStep = t2s.steps[0], hotkey = t2s.steps.find((x) => x.action.type === 'hotkey');
    ok(firstStep.observation.incoming?.[0]?.text === 'ping [redacted:api_token]' && firstStep.observation.seen === 'Inbox, 3 unread' && !('incoming' in t2s.steps[1].observation)
      && hotkey.observation.incoming?.[0]?.text === 'Message sent' && !JSON.stringify(t2s).includes(TOKX) && t2s.steps.length === t.steps.length,
      'trajectory: what came in (a look without actions too) goes on the next step\'s observation, once, redacted; the steps are the same');
    const late = buildTrajectory({ session: { ...SESSION, ended_at: at(31) }, looks: [...LOOKS, { time: at(31), before: ob(104), after: ob(104), look: { actions: [], incoming: [{ from: 'ai', speaker: 'Copilot', text: 'Done.' }] }, context: null }], frames: OBS, meta, inference: null });
    ok(late.steps.at(-1).action.type === 'wait' && late.steps.at(-1).observation.incoming?.[0]?.text === 'Done.', 'trajectory: what came in after the last action closes the trajectory with a wait step carrying it');

    // stop-time inference: strictly validated
    const good = validateInference({ instruction: 'Send Bob the report', episodes: [{ start_step: 0, end_step: 2, instruction: 'Write the mail' }, { start_step: 3, end_step: 4, instruction: 'Send it' }], outcome: 'done' }, 5);
    ok(good.instruction === 'Send Bob the report' && good.instruction_source === 'inferred' && good.episodes.length === 2 && good.outcome === 'done', 'inference: a valid answer is kept');
    const bad = validateInference({ instruction: 7, episodes: [{ start_step: 3, end_step: 1, instruction: 'x' }, { start_step: 0, end_step: 99 }, 'junk', { start_step: 0.5, end_step: 1, instruction: 'y' }], outcome: 'great' }, 5);
    ok(bad.instruction === null && bad.instruction_source === null && bad.episodes.length === 0 && bad.outcome === 'unknown', 'inference: wrong types, ranges and outcomes are dropped');
    ok(JSON.stringify(validateInference('garbage', 3)) === JSON.stringify({ instruction: null, instruction_source: null, episodes: [], outcome: 'unknown' }) && OUTCOMES.join() === 'done,partial,abandoned,unknown', 'inference: garbage → nulls');
    ok(validateInference({ instruction: 'x'.repeat(900), outcome: 'partial' }, 2).instruction.length === 300, 'inference: instruction capped');
    const t2 = buildTrajectory({ session: SESSION, looks: LOOKS, frames: OBS, meta, inference: good });
    ok(t2.header.instruction === 'Send Bob the report' && t2.header.episodes[1].start_step === 3 && t2.header.outcome === 'done', 'trajectory header carries the inference');
    const text = inferenceText(t.steps);
    ok(/^You read the steps/.test(INFERENCE_PROMPT) && text.split('\n').length === 5 && /^0 .*click 'Compose'/.test(text) && !/frame|bbox|\[100/.test(text), `inference input: one compact line per step, no frames or boxes (${text.split('\n')[0]})`);
    ok(IDLE_GAP_MS === 10_000, 'idle gap is 10 s');
  }

  // ====================================================================== (e2) a training admin's check of the suggested labels (pure)
  {
    const at0 = '2026-12-21T09:00:00.000Z';
    const t = buildTrajectory({ session: SESSION, looks: LOOKS, frames: OBS, meta: { trajectoryId: 'ts-0123456789abcdef01234567', operator: 'op-0123456789abcdef' },
      inference: validateInference({ instruction: 'Send Bob the report', episodes: [{ start_step: 0, end_step: 2, instruction: 'Write the mail' }, { start_step: 3, end_step: 4, instruction: 'Send it' }], outcome: 'done' }, 5) });
    const eps = (a, b) => [{ start_step: 0, end_step: 2, instruction: a }, { start_step: 3, end_step: 4, instruction: b }];
    const before = JSON.stringify(t);
    ok(!Object.keys(t.header).some((k) => k.startsWith('labels_')) && headerMeta(t).checked === false, 'labels: a new trajectory has no labels_* field and counts as not checked');
    const same = applyLabels(t, { instruction: 'Send Bob the report', episodes: eps('Write the mail', 'Send it') }, at0);
    ok(same.changed === 0 && same.edited === false && same.trajectory.header.labels_checked === true && same.trajectory.header.labels_checked_at === at0 && same.trajectory.header.labels_edited === false
      && !('labels_original' in same.trajectory.header) && headerMeta(same.trajectory).checked === true, 'labels: "looks good" records that and when they were checked, not edited, no original kept');
    const { labels_checked, labels_checked_at, labels_edited, ...rest } = same.trajectory.header;
    ok(JSON.stringify({ header: rest, frames: same.trajectory.frames, steps: same.trajectory.steps }) === before && JSON.stringify(t) === before, 'labels: nothing else of the trajectory changes (additive header fields), the input is not modified');
    const ed = applyLabels(t, { instruction: 'Mail Bob the Q3 report', episodes: eps('Write the mail', 'Send the mail') }, at0);
    ok(ed.changed === 2 && ed.edited === true && ed.trajectory.header.instruction === 'Mail Bob the Q3 report' && ed.trajectory.header.episodes[1].instruction === 'Send the mail' && ed.trajectory.header.labels_edited === true
      && JSON.stringify(ed.trajectory.header.labels_original) === JSON.stringify({ instruction: 'Send Bob the report', episodes: eps('Write the mail', 'Send it') })
      && ed.trajectory.header.outcome === 'done' && ed.trajectory.header.instruction_source === 'inferred', 'labels: an edit keeps the AI\'s original text; ranges, outcome and source stay');
    const ed2 = applyLabels(ed.trajectory, { instruction: 'Mail Bob the final Q3 report', episodes: eps('Write the mail', 'Send the mail') }, at0);
    ok(ed2.changed === 1 && ed2.trajectory.header.labels_original.instruction === 'Send Bob the report', 'labels: a second edit still keeps the AI\'s original, not the first edit');
    const back = applyLabels(ed2.trajectory, { instruction: 'Send Bob the report', episodes: eps('Write the mail', 'Send it') }, at0);
    ok(back.changed === 2 && back.edited === false && back.trajectory.header.labels_edited === false && !('labels_original' in back.trajectory.header), 'labels: put back to the AI\'s text → no longer edited');
    const none = buildTrajectory({ session: SESSION, looks: LOOKS, frames: OBS, meta: {}, inference: null });
    const wrote = applyLabels(none, { instruction: 'Send Bob the report', episodes: [] }, at0);
    ok(wrote.edited === true && wrote.trajectory.header.labels_original.instruction === null && wrote.trajectory.header.instruction_source === null, 'labels: no suggestion → what the admin wrote, original null, instruction_source still null');
    const bad = (l) => { try { applyLabels(t, l, at0); return null; } catch (e) { return e.status; } };
    ok([{ instruction: 'x', episodes: [] }, { instruction: 'x', episodes: eps('a', 'b').slice(1) }, { instruction: 'x', episodes: [...eps('a', 'b'), { start_step: 0, end_step: 2, instruction: 'c' }] },
      { instruction: 'x', episodes: [{ start_step: 0, end_step: 3, instruction: 'a' }, { start_step: 3, end_step: 4, instruction: 'b' }] }, { instruction: 'x', episodes: [eps('a', 'b')[0], eps('a', 'b')[0]] }].every((l) => bad(l) === 400),
      'labels: episodes must be exactly the stored step ranges (missing, extra, moved, repeated → 400)');
    ok(bad({ instruction: '  ', episodes: eps('a', 'b') }) === 400 && bad({ instruction: 'x', episodes: eps('a', ' \n ') }) === 400 && bad({ instruction: null, episodes: eps('a', 'b') }) === 400, 'labels: empty texts → 400');
    ok(labelText('  one\n\ttwo   three ') === 'one two three' && labelText(`use ${TOKX} now`) === 'use [redacted:api_token] now' && labelText('x'.repeat(301)) === null && labelText(7) === null && labelText(' ') === null,
      'labelText: one line, redacted, at most 300 characters');
    // the model's own text may hold control characters: as stored it can be confirmed, but nobody can put new ones in
    const odd = { ...t, header: { ...t.header, instruction: 'Send\u0001 Bob\r\nthe report' } };
    const kept = applyLabels(odd, { instruction: 'Send\u0001 Bob\r\nthe report', episodes: eps('Write the mail', 'Send it') }, at0);
    ok(kept.changed === 0 && kept.edited === false && labelText('a\u0001b') === null && labelText('a\u007fb') === null && bad({ instruction: 'a\u0001b', episodes: eps('Write the mail', 'Send it') }) === 400,
      'applyLabels: a suggestion with a control character can be confirmed as it is; a new text with one is refused');
  }

  // ====================================================================== (f) the pipeline: SQLite + training vb in S3
  const mock = await startMockS3({ accessKey: ACCESS_KEY, secretKey: SECRET_KEY, bucket: BUCKET });
  cleanups.push(() => mock.close());
  const S3_ENV = { S3_ENDPOINT: mock.endpoint, S3_BUCKET: BUCKET, S3_ACCESS_KEY_ID: ACCESS_KEY, S3_SECRET_ACCESS_KEY: SECRET_KEY, VB_MASTER_KEYS: VB_KEYS, VB_ACTIVE_KID: 'kid-1' };
  const cfg = loadConfig(S3_ENV);
  const TRAJ_KEY = (tid) => `activity-log/local/vb/training/trajectories/${tid}.jsonl.gz.alvb`;
  const FRAME_KEY = (id) => `activity-log/local/vb/training/frames/${id}.jpg.alvb`;
  {
    const s3 = createS3Store(cfg, { log: capture(), sleep: async () => {} });
    const db = openDb(path.join(TMP, 'pipe.db'), { s3 });
    const plog = capture();
    const aiCalls = [];
    const ai = { json: async (system, content, opts) => { aiCalls.push({ system, content, opts }); return { instruction: 'Send Bob the report', episodes: [{ start_step: 0, end_step: 4, instruction: 'Mail Bob' }], outcome: 'done' }; } };
    const P = createTrainingPipeline({ db, s3, training: { enabled: true, captureFrames: true }, pseudonymKey: PSEUDO_KEY, region: 'local', appVersion: '0.1.0', log: plog });
    const TID = trajectoryId(PSEUDO_KEY, SESSION.id);
    // the user's own session (to delete later)
    const A = db.forActor({ sub: 'alice@example.com', name: 'Alice', holdingGroups: ['al-holding-alpha'] });
    await A.put('sessions', { id: SESSION.id, name: 'Mail', started_at: SESSION.started_at, ended_at: SESSION.ended_at, captures: [] });
    await P.begin({ session: SESSION.id, startedAt: SESSION.started_at, sub: 'alice@example.com', holdingGroups: ['al-holding-alpha'] });
    const pics = new Map(), kept = new Map();
    for (const o of OBS) {
      const buf = jpeg(32, 24, o.image);
      pics.set(o.id, buf);
      kept.set(o.id, await P.frame({ session: SESSION.id, id: o.id, time: o.time, buf, ocr: o.ocr }));
    }
    const r1 = kept.get(101), IMG = OBS.map((o) => kept.get(o.id)?.image);
    ok(r1?.obs === 101 && Number.isSafeInteger(r1.image) && r1.w === 32 && r1.h === 24 && !OBS.some((o) => IMG.includes(o.id)),
      '[R8] pipeline: a picture is recorded once (with its OCR) and its image kept under its own id, never the user\'s frame id');
    for (const l of LOOKS) await P.look(SESSION.id, l === LOOKS[0] ? { ...l, look: { ...l.look, incoming: [{ from: 'person', speaker: 'Bob Smith', text: `see ${TOKX}` }] } } : l);
    ok(db.training.looksOf(SESSION.id)[0].look.incoming[0].text === 'see [redacted:api_token]' && !JSON.stringify(db.training.looksOf(SESSION.id)).includes(TOKX),
      'pipeline: what came in is redacted before the look is kept in SQLite (rule 29)');
    ok(db.training.looksOf(SESSION.id).length === 4 && db.training.obsOf(SESSION.id).length === 4 && db.training.meta(SESSION.id)?.status === 'recording', 'pipeline: looks and pictures are kept in SQLite as they come (survive a restart)');
    ok(!db.training.looksOf(SESSION.id).some((l) => JSON.stringify(l).includes('frame ')) && db.training.obsOf(SESSION.id)[0].ocr[0].text === 'frame 1', '[R3] looks refer to pictures by id: OCR is stored once, with the picture');
    const hdr = await P.finalize(SESSION.id, { endedAt: SESSION.ended_at, ai });
    ok(hdr?.steps === 5 && hdr.instruction === 'Send Bob the report' && hdr.instruction_source === 'inferred' && hdr.outcome === 'done', 'pipeline: finalize builds the trajectory with the stop-time inference');
    ok(aiCalls.length === 1 && /^You read the steps/.test(aiCalls[0].system) && typeof aiCalls[0].content === 'string' && !aiCalls[0].opts?.vision, 'pipeline: inference is one text-only call');
    const row = db.training.meta(SESSION.id);
    ok(row.status === 'done' && row.owner_sub === 'alice@example.com' && row.operator === pseudonym(PSEUDO_KEY, 'alice@example.com') && row.trajectory_id === TID && row.steps === 5 && row.uploaded === 1
      && db.training.looksOf(SESSION.id).length === 0 && db.training.obsOf(SESSION.id).length === 0,
      'pipeline: SQLite row done and uploaded; the real sub and session id kept server-side on the row only (purge / audited export)');
    const stored = await readTrajectory(db.training.trajectory(SESSION.id).gz);
    ok(stored.header.trajectory_id === TID && stored.steps.length === 5 && stored.frames.length === 4 && !JSON.stringify(stored).includes('alice@example.com') && !JSON.stringify(stored).includes(SESSION.id),
      '[R8] pipeline: the stored JSONL.gz holds neither the real sub nor the session id');
    ok(stored.frames.map((x) => x.image).join() === IMG.join() && stored.frames[0].ocr[0].text === 'frame 1', 'pipeline: frame records point at the training images and carry the OCR');
    const keys = [...mock.objects.keys()], tk = TRAJ_KEY(TID);
    ok(mock.objects.has(tk) && isCipher(mock.objects.get(tk).body) && IMG.every((id) => mock.objects.has(FRAME_KEY(id))), 'pipeline: trajectory and frames uploaded into the training vb, encrypted');
    ok(!keys.some((k) => k.includes('/vb/training/') && (k.includes(SESSION.id) || OBS.some((o) => k.endsWith(`/${o.id}.jpg.alvb`)))), '[R8] training object keys hold neither the session id nor the user\'s frame ids');
    const fromS3 = await s3.getTraining('trajectory', TID);
    ok(fromS3 && JSON.stringify(await readTrajectory(fromS3)) === JSON.stringify(stored) && (await s3.getTraining('frame', IMG[1])).equals(pics.get(102)), 'pipeline: the S3 copies decrypt to the same trajectory and frame bytes');
    const trainingObjs = [...mock.objects.entries()].filter(([k]) => k.includes('/vb/training/'));
    ok(trainingObjs.length === 5 && !trainingObjs.some(([k, o]) => k.includes('alice') || o.body.includes('alice@example.com') || !isCipher(o.body)), 'pipeline: no training object key or body (all ciphertext) holds the sub');
    ok(!/Send Bob|Compose|bob@example|frame 1/.test(plog.text()), 'pipeline: no content in any log line');
    // the session's delete leaves the training data (owner decision)
    const del = await A.deleteSession(SESSION.id);
    await db.flushS3();
    ok(del && !(await A.get('sessions', SESSION.id)) && db.training.meta(SESSION.id)?.status === 'done' && db.training.frame(IMG[1])?.blob && mock.objects.has(tk) && IMG.every((id) => mock.objects.has(FRAME_KEY(id))),
      'pipeline: deleting the session keeps its trajectory and training frames (SQLite and S3)');
    // training frames are not the user's frames: no user read path reaches them
    ok(!(await A.get('frames', IMG[1])) && !(await db.get('frames', IMG[1])) && !(await A.get('frames', 102)), 'pipeline: training frames are not in the user frames table');

    // AI off / AI failing: nulls, no content logged
    for (const [name, aiArg] of [['no AI', null], ['a failing AI', { json: async () => { throw new Error('model down: Send Bob the report secret text'); } }], ['garbage from the AI', { json: async () => 'nonsense' }]]) {
      const id = `S-${name.replace(/\W/g, '')}`;
      const lg = capture();
      const P2 = createTrainingPipeline({ db, s3: null, training: { enabled: true, captureFrames: true }, pseudonymKey: PSEUDO_KEY, region: 'local', appVersion: '0.1.0', log: lg });
      await P2.begin({ session: id, startedAt: SESSION.started_at, sub: 'bob', holdingGroups: [] });
      for (const l of LOOKS) await P2.look(id, l);
      const h2 = await P2.finalize(id, { endedAt: SESSION.ended_at, ai: aiArg });
      ok(h2?.steps === 5 && h2.instruction === null && h2.instruction_source === null && h2.outcome === 'unknown' && !/Send Bob|secret text|Compose/.test(lg.text()),
        `pipeline: with ${name}, finalize still writes the trajectory (nulls) and logs no content`);
    }
    // capture frames off / training off
    const P3 = createTrainingPipeline({ db, s3: null, training: { enabled: true, captureFrames: false }, pseudonymKey: PSEUDO_KEY, region: 'local', appVersion: '0.1.0', log: capture() });
    await P3.begin({ session: 'S-noframes', startedAt: SESSION.started_at, sub: 'bob', holdingGroups: [] });
    const nf = await P3.frame({ session: 'S-noframes', id: 77, time: at(1), buf: jpeg(8, 8), ocr: [{ text: 'still read', bbox: [0, 0, 1, 1] }] });
    ok(nf?.obs === 77 && nf.image === null && db.training.framesOf('S-noframes').length === 0 && db.training.obsOf('S-noframes')[0].ocr[0].text === 'still read',
      'pipeline: TRAINING_CAPTURE_FRAMES=0 keeps no picture (its OCR and size still go with the steps)');
    const P4 = createTrainingPipeline({ db, s3: null, training: { enabled: false, captureFrames: true }, pseudonymKey: PSEUDO_KEY, region: 'local', appVersion: '0.1.0', log: capture() });
    await P4.begin({ session: 'S-off', startedAt: SESSION.started_at, sub: 'bob', holdingGroups: [] });
    await P4.frame({ session: 'S-off', id: 78, time: at(1), buf: jpeg(8, 8) });
    ok(!db.training.meta('S-off') && db.training.framesOf('S-off').length === 0 && (await P4.finalize('S-off', { endedAt: at(2), ai })) === null, 'pipeline: TRAINING_ENABLED=0 records nothing');

    // recovery: a trajectory left open by a restart is finished at the next start (no AI)
    await P.begin({ session: 'S-open', startedAt: SESSION.started_at, sub: 'carol', holdingGroups: [] });
    for (const l of LOOKS.slice(0, 3)) await P.look('S-open', l);
    const rec = await P.recover({ isRecording: (sub, id) => sub === 'carol' && id === 'S-still' });
    ok(rec.finished === 2 && db.training.meta('S-open')?.status === 'done' && db.training.meta('S-open').steps === 3 && db.training.meta('S-noframes')?.status === 'done',
      `pipeline: recovery finishes every open trajectory whose recording is over (${JSON.stringify(rec)})`);

    // retention: images past RETENTION_TRAINING_FRAMES_DAYS go (image refs become null, OCR and structure stay);
    // trajectories past RETENTION_TRAINING_DAYS go
    const NOW = T0 + 200 * DAY;
    const sw1 = await P.sweep({ cutoffIso: iso(NOW - 730 * DAY), framesCutoffIso: iso(NOW - 180 * DAY), now: NOW });
    const after1 = await readTrajectory(db.training.trajectory(SESSION.id).gz);
    const s3After = await readTrajectory(await s3.getTraining('trajectory', TID));
    ok(sw1.byVb.training.frames === 4 && sw1.byVb.training.trajectories === 0 && !db.training.frame(IMG[1]) && ![...mock.objects.keys()].some((k) => k.includes('/vb/training/frames/')),
      `retention: training frames past their days are deleted in SQLite and S3 (${JSON.stringify(sw1.byVb)})`);
    ok(after1.steps.length === 5 && after1.frames.every((x) => x.image === null) && after1.header.images === 0 && after1.frames[0].ocr[0].text === 'frame 1' && after1.steps[0].observation.frame_before === 0
      && after1.steps[0].action.target === 'Compose' && JSON.stringify(s3After) === JSON.stringify(after1) && db.training.meta(SESSION.id).frames_pruned === 1,
      'retention: the trajectory keeps its text, OCR and structure; image refs become null (SQLite and S3)');
    const sw2 = await P.sweep({ cutoffIso: iso(T0 + 800 * DAY), framesCutoffIso: iso(T0 + 800 * DAY), now: T0 + 801 * DAY });
    ok(sw2.byVb.training.trajectories >= 1 && !db.training.meta(SESSION.id) && !mock.objects.has(tk), `retention: trajectories past RETENTION_TRAINING_DAYS are deleted (SQLite and S3) (${JSON.stringify(sw2.byVb)})`);

    // [C4] images no stored step refers to go when the trajectory is stored (SQLite and object storage); a failed
    // object delete is queued and retried
    const C4 = '2026-12-16_11-00-00', c4at = (sec) => iso(T0 + 3600_000 + sec * 1000);
    await P.begin({ session: C4, startedAt: c4at(0), sub: 'alice@example.com' });
    const c4img = [];
    for (let i = 0; i < 4; i++) c4img.push((await P.frame({ session: C4, id: 500 + i, time: c4at(2 + i), buf: jpeg(24, 16, 20 + i), ocr: [] }))?.image);
    await P.look(C4, { time: c4at(4), before: { obs: 500 }, after: { obs: 501 }, context: { app: 'Chrome', window: 'A', url: null }, look: validateLook({ app: 'Chrome', window: 'A', actions: [{ type: 'click', target: 'Go' }] }) });
    await P.settled(C4);
    const objBefore = c4img.filter((id) => mock.objects.has(FRAME_KEY(id))).length;
    mock.hooks.before = (e) => (e.method === 'DELETE' && e.path.endsWith(`/frames/${c4img[3]}.jpg.alvb`) ? 503 : undefined);   // one delete fails
    const hc4 = await P.finalize(C4, { endedAt: c4at(10), ai: null });
    mock.hooks.before = null;
    const st4 = await readTrajectory(db.training.trajectory(C4).gz);
    const keptImgs = db.training.framesOf(C4);
    ok(objBefore === 4 && hc4?.steps === 1 && st4.frames.map((x) => x.image).sort().join() === [c4img[0], c4img[1]].sort().join() && keptImgs.sort().join() === [c4img[0], c4img[1]].sort().join(),
      `[C4] finish: only the images the stored trajectory refers to stay (${keptImgs.length} of 4; the 2 no look compared are deleted from SQLite)`);
    ok(!mock.objects.has(FRAME_KEY(c4img[2])) && mock.objects.has(FRAME_KEY(c4img[0])) && db.training.pendingDeletes().some((d) => d.kind === 'frame' && d.id === c4img[3]),
      '[C4] finish: their object storage copies are deleted too; one that fails is queued (training_deletes) for the next sweep');
    const sw3 = await P.sweep({ cutoffIso: iso(T0 - DAY), framesCutoffIso: iso(T0 - DAY), now: Date.now() });
    ok(!mock.objects.has(FRAME_KEY(c4img[3])) && !db.training.pendingDeletes().some((d) => d.id === c4img[3]), `[C4] the queued delete goes at the next sweep (${JSON.stringify(sw3.byVb)})`);
    // a recording with pictures but no look at all (no screen reader): nothing is kept for training
    const C5 = '2026-12-16_12-00-00';
    await P.begin({ session: C5, startedAt: c4at(100), sub: 'alice@example.com' });
    const c5img = [];
    for (let i = 0; i < 3; i++) c5img.push((await P.frame({ session: C5, id: 600 + i, time: c4at(101 + i), buf: jpeg(24, 16, 30 + i), ocr: [] }))?.image);
    await P.settled(C5);
    const hc5 = await P.finalize(C5, { endedAt: c4at(110), ai: null });
    ok(hc5?.steps === 0 && hc5.images === 0 && db.training.framesOf(C5).length === 0 && !c5img.some((id) => mock.objects.has(FRAME_KEY(id))),
      '[C4] finish: a recording without looks keeps no training image (SQLite and object storage)');
    db.close();
  }

  // ====================================================================== (r) REFINE 1: size, robustness, isolation
  {
    const meta = { appVersion: '0.1.0', region: 'local', operator: 'op-0000000000000000', operatorGroups: [], trajectoryId: 'ts-000000000000000000000000' };
    // [R3] the serialised trajectory is bounded: OCR goes first, then the oldest steps (step numbers kept), truncated: true
    const bigOcr = Array.from({ length: 300 }, (_, i) => ({ text: `line ${i} ${'x'.repeat(250)}`, bbox: [0, 0, 10, 10] }));     // ~80 KB a picture
    const N = 60;
    const OB = Array.from({ length: N + 1 }, (_, i) => ({ id: 1000 + i, time: at(100 + i), w: 1920, h: 1080, image: null, ocr: bigOcr }));
    const LK = Array.from({ length: N }, (_, i) => ({ time: at(101 + i), before: { obs: 1000 + i }, after: { obs: 1001 + i }, context: { app: 'Chrome', window: 'W', url: null },
      look: validateLook({ app: 'Chrome', window: 'W', actions: [{ type: 'type', target: 'Notes', text: `${'n'.repeat(1500)} ${i}` }] }) }));
    const sess = { id: 'S-big', started_at: at(100), ended_at: at(100 + N) };
    const inf = validateInference({ instruction: 'Write notes', episodes: [{ start_step: 0, end_step: 29, instruction: 'First half' }, { start_step: 30, end_step: 59, instruction: 'Second half' }], outcome: 'done' }, N);
    const t0 = Date.now();
    const full = buildTrajectory({ session: sess, looks: LK, frames: OB, meta, inference: inf, maxBytes: 10 * 1024 * 1024 });
    ok(full.header.truncated === false && full.frames[0].ocr.length === 300 && full.steps.length === N, '[R3] under the byte cap nothing is dropped');
    const ocrOnly = buildTrajectory({ session: sess, looks: LK, frames: OB, meta, inference: inf, maxBytes: 200 * 1024 });
    ok(ocrOnly.header.truncated === true && ocrOnly.header.ocr_dropped === true && ocrOnly.header.steps_dropped === 0 && ocrOnly.steps.length === N && ocrOnly.frames.every((x) => x.ocr.length === 0)
      && Buffer.byteLength(toJsonl(ocrOnly)) <= 200 * 1024, `[R3] over the byte cap, OCR is dropped first (${Buffer.byteLength(toJsonl(ocrOnly))} bytes)`);
    const both = buildTrajectory({ session: sess, looks: LK, frames: OB, meta, inference: inf, maxBytes: 40 * 1024 });
    const k = both.header.steps_dropped;
    ok(both.header.truncated && k > 0 && both.steps.length + k === N && both.steps[0].step === k && both.steps.at(-1).step === N - 1 && Buffer.byteLength(toJsonl(both)) <= 40 * 1024,
      `[R3] still over: the oldest steps go (numbers kept), the newest stay (${k} dropped, ${Buffer.byteLength(toJsonl(both))} bytes)`);
    ok(both.frames.every((x) => both.steps.some((st) => st.observation.frame_before === x.frame || st.observation.frame_after === x.frame))
      && both.header.episodes.length === 1 && both.header.episodes[0].start_step === Math.max(30, k) && both.header.episodes[0].end_step === N - 1, '[R3] frames and episodes of dropped steps go with them (episodes clipped)');
    ok(Date.now() - t0 < 3000, `[R3] building big trajectories stays fast (${Date.now() - t0} ms)`);
    const gzP = gzipTrajectory(both);
    ok(gzP instanceof Promise && JSON.stringify(await readTrajectory(await gzP)) === JSON.stringify(both), '[R3] gzip is asynchronous and round-trips');
    // a valid trajectory that inflates to 8 MB: refused past maxOutputLength, read when under it
    const bomb = zlib.gzipSync(Buffer.from(`${JSON.stringify({ record: 'header', schema: SCHEMA, pad: 'a'.repeat(8 * 1024 * 1024) })}\n`));
    let refused = null; try { await readTrajectory(bomb, { maxOutputLength: 1024 * 1024 }); } catch (e) { refused = e; }
    ok(refused?.code === 'ERR_BUFFER_TOO_LARGE' && bomb.length < 100_000 && (await readTrajectory(bomb, { maxOutputLength: 16 * 1024 * 1024 })).header.pad.length === 8 * 1024 * 1024,
      `[R3] gunzip is bounded (maxOutputLength): a gzip bomb is refused (${refused?.code})`);

    // [R3] looks are capped per recording at add time (logged once, without content); the trajectory says truncated
    const dbR = openDb(path.join(TMP, 'refine.db'));
    const lg = capture();
    const click = (i) => validateLook({ actions: [{ type: 'click', target: `Btn${i}` }] });
    const PL = createTrainingPipeline({ db: dbR, s3: null, training: { enabled: true, captureFrames: true }, pseudonymKey: PSEUDO_KEY, log: lg, maxLooks: 5,
      isRecording: (_sub, id) => id === 'S-live' || id === 'S-ancient' });
    await PL.begin({ session: 'S-cap', startedAt: at(0), sub: 'bob' });
    for (let i = 0; i < 9; i++) await PL.look('S-cap', { time: at(1 + i), before: null, after: null, look: click(i), context: null });
    ok(dbR.training.looksOf('S-cap').length === 5 && lg.lines.filter((l) => /capped/.test(l.msg)).length === 1 && !/Btn\d/.test(lg.text()), '[R3] looks capped per recording at add time (logged once, no content)');
    const hc = await PL.finalize('S-cap', { endedAt: at(6) });
    ok(hc?.truncated === true && hc.steps === 5, '[R3] a capped recording\'s trajectory says truncated');

    // [R4] stale 'recording' rows: finished by the sweep after 24 h without activity (unless still recording); rows of
    // any status past RETENTION_TRAINING_DAYS (by their last activity) are deleted
    const NOW = T0 + 30 * DAY;
    await PL.begin({ session: 'S-stale', startedAt: iso(NOW - 10 * DAY), sub: 'carol' });
    await PL.look('S-stale', { time: iso(NOW - 10 * DAY + 5000), before: null, after: null, look: click('s'), context: null });
    await PL.begin({ session: 'S-live', startedAt: iso(NOW - 2 * DAY), sub: 'erin' });
    await PL.begin({ session: 'S-ancient', startedAt: iso(NOW - 900 * DAY), sub: 'fay' });
    const sw = await PL.sweep({ cutoffIso: iso(NOW - 730 * DAY), framesCutoffIso: iso(NOW - 180 * DAY), now: NOW });
    const stale = await PL.read('S-stale');
    ok(dbR.training.meta('S-stale')?.status === 'done' && stale?.header.ended_at === iso(NOW - 10 * DAY + 5000) && stale.steps.length === 1 && sw.byVb.training.stale_finished === 1,
      `[R4] a recording row idle for 24 h is finished by the sweep, ended at its last activity (${JSON.stringify(sw.byVb.training)})`);
    ok(dbR.training.meta('S-live')?.status === 'recording', '[R4] a row whose recording is still going is left alone');
    ok(!dbR.training.meta('S-ancient') && sw.byVb.training.trajectories >= 1, '[R4] a row that never finished is deleted once past RETENTION_TRAINING_DAYS');
    dbR.close();

    // [R4] uploads: a failed upload stays pending (uploaded = 0) and is retried by recover() and by the sweep
    let down = true;
    const s3r = createS3Store(cfg, { log: capture(), sleep: async () => {} });
    const flaky = { ...s3r, putTraining: async (...a) => { if (down) throw new Error('object storage unavailable'); return s3r.putTraining(...a); } };
    const dbU = openDb(path.join(TMP, 'uploads.db'));
    const PU = createTrainingPipeline({ db: dbU, s3: flaky, training: { enabled: true, captureFrames: true }, pseudonymKey: PSEUDO_KEY, log: capture() });
    const upOne = async (id) => {
      await PU.begin({ session: id, startedAt: at(0), sub: 'dan' });
      const fu = await PU.frame({ session: id, id: 5001, time: at(1), buf: jpeg(16, 16, 3), ocr: [] });
      await PU.look(id, { time: at(2), before: { obs: 5001 }, after: { obs: 5001 }, look: click('u'), context: null });
      await PU.finalize(id, { endedAt: at(3) });
      return fu.image;
    };
    const imgU = await upOne('S-up');
    ok(dbU.training.meta('S-up').status === 'done' && dbU.training.meta('S-up').uploaded === 0 && !mock.objects.has(TRAJ_KEY(trajectoryId(PSEUDO_KEY, 'S-up'))) && !mock.objects.has(FRAME_KEY(imgU)),
      '[R4] a failed upload leaves the trajectory done but marked not uploaded');
    down = false;
    const rc = await PU.recover({});
    ok(rc.uploaded === 2 && dbU.training.meta('S-up').uploaded === 1 && mock.objects.has(TRAJ_KEY(trajectoryId(PSEUDO_KEY, 'S-up'))) && mock.objects.has(FRAME_KEY(imgU)),
      `[R4] recover() retries the pending uploads (trajectory and frame) (${JSON.stringify(rc)})`);
    down = true;
    const imgU2 = await upOne('S-up2');
    down = false;
    const swU = await PU.sweep({ cutoffIso: iso(T0 - 730 * DAY), framesCutoffIso: iso(T0 - 180 * DAY), now: T0 });
    ok(swU.byVb.training.uploads_retried === 2 && dbU.training.meta('S-up2').uploaded === 1 && mock.objects.has(TRAJ_KEY(trajectoryId(PSEUDO_KEY, 'S-up2'))) && mock.objects.has(FRAME_KEY(imgU2)),
      '[R4] the retention sweep retries pending uploads too');
    dbU.close();

    // [R5] one recording's slow object storage never holds up another's finish; the finish runs outside the caller's chain
    let release; const gate = new Promise((r) => { release = r; });
    let hold = false;
    const s3s = createS3Store(cfg, { log: capture(), sleep: async () => {} });
    const slow = { ...s3s, putTraining: async (kind, id, body) => { if (kind === 'frame' && hold) await gate; return s3s.putTraining(kind, id, body); } };
    const dbS = openDb(path.join(TMP, 'slow.db'));
    const PS = createTrainingPipeline({ db: dbS, s3: slow, training: { enabled: true, captureFrames: true }, pseudonymKey: PSEUDO_KEY, log: capture() });
    for (const [id, who] of [['S-A', 'alice'], ['S-B', 'bob'], ['S-C', 'carol']]) await PS.begin({ session: id, startedAt: at(0), sub: who });
    hold = true;
    await PS.frame({ session: 'S-A', id: 6001, time: at(1), buf: jpeg(16, 16, 4), ocr: [] });      // its upload hangs
    hold = false;
    await PS.frame({ session: 'S-B', id: 6002, time: at(1), buf: jpeg(16, 16, 5), ocr: [] });
    for (const [id, obs] of [['S-A', 6001], ['S-B', 6002]]) await PS.look(id, { time: at(2), before: { obs }, after: { obs }, look: click(id), context: null });
    const tB = Date.now();
    const finB = await Promise.race([PS.finalize('S-B', { endedAt: at(3) }), sleep(3000).then(() => 'timed out')]);
    ok(finB !== 'timed out' && finB?.steps === 1 && dbS.training.meta('S-B').uploaded === 1 && dbS.training.meta('S-A').status === 'recording',
      `[R5] another recording's stuck frame upload does not delay this finish (${Date.now() - tB} ms)`);
    let releaseAi; const aiGate = new Promise((r) => { releaseAi = r; });
    const slowAi = { json: async () => { await aiGate; return { instruction: 'Do the thing', episodes: [], outcome: 'done' }; } };
    await PS.look('S-C', { time: at(2), before: null, after: null, look: click('c'), context: null });
    const tC = Date.now();
    const ret = PS.finalizeLater('S-C', { endedAt: at(3), ai: slowAi });
    ok(ret === undefined && Date.now() - tC < 100 && dbS.training.meta('S-C').status === 'recording', '[R5] finalizeLater returns at once (the inference runs outside the caller\'s chain)');
    releaseAi(); release();
    await PS.settled('S-C');
    ok(dbS.training.meta('S-C').status === 'done' && (await PS.read('S-C')).header.instruction === 'Do the thing', '[R5] ... and is tracked: settled() waits for it');
    await PS.finalize('S-A', { endedAt: at(3) });
    await PS.settled();
    ok(dbS.training.meta('S-A').uploaded === 1, '[R5] the slow recording finishes once its upload is through');
    dbS.close();
  }

  // ====================================================================== (g) frame reads are owner-correct
  {
    const s3 = createS3Store(cfg, { log: capture(), sleep: async () => {} });
    const gA = groupVbId('al-holding-alpha');
    const ALICE_PIC = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from('alice-real-picture')]);
    const MAL_PIC = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from('mallory-picture')]);
    const FID = 9_001;
    const ses = (id, extra = {}) => ({ id, name: id, started_at: '2026-12-11T10:00:00.000Z', ended_at: '2026-12-11T10:05:00.000Z', captures: [{ frame: FID, time: '2026-12-11T10:00:01.000Z' }], ...extra });
    // Mallory's session (shared with alpha) lists the same frame id as Alice's, with her own picture under it
    await s3.saveSession('mallory', ses('2026-12-11_10-00-00-1'), new Map([[FID, { blob: MAL_PIC }]]), { vb: gA, visibility: 'group', sharedGroups: ['al-holding-alpha'] });
    const db = openDb(path.join(TMP, 'frames.db'), { s3, log: capture() });
    await db.hydrateFromS3();
    const BOB = db.forActor({ sub: 'bob', name: 'Bob', holdingGroups: ['al-holding-alpha'] });
    const ALICE = db.forActor({ sub: 'alice', name: 'Alice', holdingGroups: ['al-holding-alpha'] });
    const bytes = async (f) => (f ? Buffer.from(await f.blob.arrayBuffer()) : null);
    ok((await bytes(await BOB.get('frames', FID, { session: '2026-12-11_10-00-00-1' })))?.equals(MAL_PIC), 'frames: Bob reads Mallory\'s picture through her session (cached as hers)');
    // later Alice's own session with the same frame id arrives
    await s3.saveSession('alice', ses('2026-12-11_10-00-00'), new Map([[FID, { blob: ALICE_PIC }]]), { vb: gA, visibility: 'group', sharedGroups: ['al-holding-alpha'] });
    await db.hydrateFromS3();
    ok((await bytes(await ALICE.get('frames', FID)))?.equals(ALICE_PIC), 'frames: Alice reading her own frame id gets HER picture (another owner\'s cached copy never shadows it)');
    ok((await bytes(await ALICE.get('frames', FID, { session: '2026-12-11_10-00-00' })))?.equals(ALICE_PIC) && (await bytes(await BOB.get('frames', FID, { session: '2026-12-11_10-00-00' })))?.equals(ALICE_PIC),
      'frames: through Alice\'s session, Alice and Bob get Alice\'s picture');
    ok((await bytes(await BOB.get('frames', FID, { session: '2026-12-11_10-00-00-1' })))?.equals(MAL_PIC), 'frames: through Mallory\'s session, Mallory\'s picture (each session its owner\'s)');
    const DAVE = db.forActor({ sub: 'dave', name: 'Dave', holdingGroups: [] });
    ok(!(await DAVE.get('frames', FID)) && !(await DAVE.get('frames', FID, { session: '2026-12-11_10-00-00' })) && !(await BOB.get('frames', FID, { session: 'NOPE' })), 'frames: no access stays no access');
    // a fresh store where both sessions are there before any read: the cache is never filled from an ambiguous id
    const db2 = openDb(path.join(TMP, 'frames2.db'), { s3, log: capture() });
    await db2.hydrateFromS3();
    const B2 = db2.forActor({ sub: 'bob', name: 'Bob', holdingGroups: ['al-holding-alpha'] });
    const viaSM = await bytes(await B2.get('frames', FID, { session: '2026-12-11_10-00-00-1' }));
    const A2 = db2.forActor({ sub: 'alice', name: 'Alice', holdingGroups: ['al-holding-alpha'] });
    ok(viaSM?.equals(MAL_PIC) && (await bytes(await A2.get('frames', FID)))?.equals(ALICE_PIC) && (await bytes(await B2.get('frames', FID, { session: '2026-12-11_10-00-00' })))?.equals(ALICE_PIC),
      'frames: with two owners listing one id, reads through one owner\'s session never fill the cache for the other');
    // the HTTP route a session's screenshot is read through passes its session: each session shows its owner's picture
    const { createEventApi, STATE_DEFAULTS } = await import('../../event-api.mjs');
    const B3 = db2.forActor({ sub: 'bob', name: 'Bob', holdingGroups: ['al-holding-alpha'] });
    const ev = createEventApi({ db: B3, state: { get: async () => B3.getState(STATE_DEFAULTS), set: async (x) => B3.setState(STATE_DEFAULTS, x) }, flavour: 'web', kv: B3.kv,
      recorder: { name: 'web-container', async started() {}, async stopped() {}, async restarted() {}, async windows() { return []; }, async storage() { return { kind: 'server', label: 't', usage: 0 }; }, sharing: () => true, reader: () => null },
      log: capture(), featureOpts: () => ({ screenReader: false }) });
    const viaRoute = async (sid) => { const r = await ev.api(new Request(`http://local/api/sessions/${sid}/frame/${FID}.jpg`)); return r.status === 200 ? Buffer.from(await r.arrayBuffer()) : r.status; };
    const rA = await viaRoute('2026-12-11_10-00-00'), rM = await viaRoute('2026-12-11_10-00-00-1');
    ok(Buffer.isBuffer(rA) && rA.equals(ALICE_PIC) && Buffer.isBuffer(rM) && rM.equals(MAL_PIC), 'frames: /api/sessions/<id>/frame/<f>.jpg serves that session\'s own picture for a shared id');
    db.close(); db2.close();
  }

  // ====================================================================== (h) web/server.mjs end to end
  {
    const vlooks = [], inferCalls = [];
    let lookN = 0, releaseInfer;
    const inferGate = new Promise((r) => { releaseInfer = r; });        // the stop-time inference answers only when the test says so
    const ai = http.createServer(async (rq, rs) => {
      const send = (b) => { rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(b)); };
      if (rq.url === '/v1/models') return send({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] });
      let b = ''; for await (const x of rq) b += x;
      const j = JSON.parse(b), sys = j.messages.find((m) => m.role === 'system')?.content ?? '';
      const answer = (o) => send({ choices: [{ message: { role: 'assistant', content: JSON.stringify(o) } }] });
      if (/^You watch screenshots/.test(sys)) {
        lookN++; vlooks.push(sys);
        return answer({ app: 'Chrome', window: `Inbox ${lookN}`, url: 'https://mail.corp.internal/?token=abc123', confidence: 0.9,
          actions: lookN === 1 ? [] : [{ type: 'click', target: `Button ${lookN}`, role: 'button', point: [100 * lookN, 50], bbox: [90 * lookN, 40, 110 * lookN, 60], thought: 'next step', confidence: 0.8 }] });
      }
      if (/^You read the steps/.test(sys)) { inferCalls.push(j.messages.find((m) => m.role === 'user')?.content); await inferGate; return answer({ instruction: 'Work through the inbox', episodes: [], outcome: 'done' }); }
      answer({});
    });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    cleanups.push(() => ai.close());
    const env = async (dir, extra = {}) => loadConfig({ AL_DATA: dir, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'error',
      AI_BASE_URL: `http://127.0.0.1:${ai.address().port}/v1`, AI_MODEL: 'fake-model', AI_VISION_MODEL: 'fake-model', ...extra });
    const logs = capture();
    const app = await startServer(await env(fs.mkdtempSync(path.join(TMP, 'srv-'))), { log: logs, drainDelayMs: 0 });
    cleanups.push(() => app.shutdown('test').catch(() => {}));
    const H = { host: `localhost:${app.port}`, 'x-sp-viewer': '1' };
    const st0 = (await call(app.port, '/api/status', { headers: H })).j;
    ok(st0.training?.enabled === true && st0.training.notice === TRAINING_NOTICE && /feeds a training dataset managed by your administrators/.test(TRAINING_NOTICE) && /kept even if you delete the session/.test(TRAINING_NOTICE),
      'server: status.training says training is on, with the recording notice');
    await call(app.port, '/api/recording', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'start', name: 'Inbox work' }) });   // screenshots off
    const sess = (await call(app.port, '/api/status', { headers: H })).j.session;
    const caps = [];
    for (let i = 0; i < 3; i++) {
      caps.push(await call(app.port, '/api/capture', { method: 'POST', headers: { ...H, 'content-type': 'image/jpeg', 'x-al-title': encodeURIComponent(`Page ${i} ?token=abc`) }, body: jpeg(64, 36, i + 3) }));
      await sleep(150);
    }
    ok(caps.every((c) => c.status === 200), 'server: pictures captured');
    const big = Buffer.concat([jpeg(16, 16), Buffer.alloc(4.2 * 1024 * 1024)]);
    const bigR = await call(app.port, '/api/capture', { method: 'POST', headers: { ...H, 'content-type': 'image/jpeg' }, body: big });
    ok(bigR.status === 400 && /4 MB/.test(bigR.j?.error ?? ''), `server: a frame over 4 MB is refused (${bigR.status})`);
    await call(app.port, '/api/recording', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop' }) });
    // [R5] the session's finishing chain (engagements, summary, the next Stop) never waits for the training inference
    const chain = await Promise.race([app.runtimeOf(null).finished().then(() => 'done'), sleep(8000).then(() => 'blocked')]);
    for (let i = 0; i < 200 && !inferCalls.length; i++) await sleep(25);
    ok(chain === 'done' && inferCalls.length === 1 && !(await app.training.read(sess.id)), `[R5] server: Stop's finishing chain is done while the stop-time inference is still running (${chain})`);
    releaseInfer();
    await app.training.settled();
    const full = (await call(app.port, `/api/sessions/${sess.id}`, { headers: H })).j;
    const tj = await app.training.read(sess.id);
    ok(tj && /^ts-[0-9a-f]{24}$/.test(tj.header.trajectory_id) && !JSON.stringify(tj).includes(sess.id) && tj.header.started_at === full.started_at && tj.header.ended_at === full.ended_at && /^op-[0-9a-f]{16}$/.test(tj.header.operator),
      `[R8] server: one trajectory per recording, under a pseudonymous id, joinable by exact UTC start/end (${tj?.header.started_at} – ${tj?.header.ended_at})`);
    const frameOf = (i) => tj.frames.find((x) => x.frame === i);
    ok(tj.steps.length >= 2 && tj.steps.filter((x) => x.action.type === 'click').every((x) => x.observation.frame_before != null && x.observation.frame_after != null && app.training.hasImage(frameOf(x.observation.frame_after)?.image)),
      `server: vision-inferred click steps with before/after frames kept for training (${tj.steps.map((x) => x.action.type)})`);
    ok(tj.header.instruction === 'Work through the inbox' && tj.header.outcome === 'done' && inferCalls.length === 1 && !/token=abc123/.test(inferCalls[0]), 'server: the stop-time inference ran (text only, redacted)');
    ok(tj.steps.every((x) => !x.observation.url || x.observation.url.includes('[redacted:url_param]')) && !JSON.stringify(tj).includes('token=abc'), 'server: URLs and titles redacted in the trajectory');
    ok(full.screenshots === false && !(full.captures ?? []).length && app.training.framesOf(sess.id).length === 3, 'server: "Keep screenshots" off → the user keeps none; training kept every frame (3)');
    const userJson = (await call(app.port, `/api/sessions/${sess.id}.json`, { headers: H })).text;
    const feed = (await call(app.port, '/api/feed?start=2000-01-01T00:00:00Z&limit=500', { headers: H })).text;
    ok(!TRAINING_FIELDS.test(userJson) && !TRAINING_FIELDS.test(JSON.stringify(full)) && !TRAINING_FIELDS.test(feed) && JSON.parse(userJson).format === 'activity-log-session',
      'server: the operator\'s JSON, session and events carry no training-only field (thought, bbox, point, pseudonym)');
    ok(!feed.includes('token=abc'), 'server: titles and URLs in the user\'s events are redacted too');
    ok((await call(app.port, `/api/sessions/${sess.id}`, { method: 'DELETE', headers: H })).status === 200 && (await app.training.read(sess.id))?.header.trajectory_id === tj.header.trajectory_id && app.training.framesOf(sess.id).length === 3,
      'server: deleting the session keeps its trajectory and training frames');
    ok(!logs.lines.some((l) => /Button 2|Work through the inbox|token=abc123/.test(JSON.stringify(l))), 'server: no training content in any log line');
    await app.shutdown('test');

    // TRAINING_ENABLED=0: no notice, nothing recorded
    const off = await startServer(await env(fs.mkdtempSync(path.join(TMP, 'srv-off-')), { TRAINING_ENABLED: '0' }), { log: capture(), drainDelayMs: 0 });
    cleanups.push(() => off.shutdown('test').catch(() => {}));
    const HO = { host: `localhost:${off.port}`, 'x-sp-viewer': '1' };
    const so = (await call(off.port, '/api/status', { headers: HO })).j;
    await call(off.port, '/api/recording', { method: 'POST', headers: { ...HO, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'start' }) });
    const sid = (await call(off.port, '/api/status', { headers: HO })).j.session.id;
    await call(off.port, '/api/capture', { method: 'POST', headers: { ...HO, 'content-type': 'image/jpeg' }, body: jpeg(32, 32, 9) });
    await call(off.port, '/api/recording', { method: 'POST', headers: { ...HO, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop' }) });
    await off.runtimeOf(null).finished();
    await off.training.settled();
    ok(!('training' in so) && !(await off.training.read(sid)) && off.training.framesOf(sid).length === 0, 'server: TRAINING_ENABLED=0 → no notice in status, no trajectory, no training frames');
    await off.shutdown('test');

    // [C4] training on but no screen reader (AI_VISION=0, or no AI model): steps come only from its looks, so no
    // picture is kept for training (it used to pile up: "Stored size 242.5 KB, Frames 0, Steps 0")
    for (const [what, extra] of [['AI_VISION=0', { AI_VISION: '0' }], ['no AI model', { AI_BASE_URL: '', AI_MODEL: '', AI_VISION_MODEL: '' }]]) {
      const nr = await startServer(await env(fs.mkdtempSync(path.join(TMP, 'srv-noreader-')), extra), { log: capture(), drainDelayMs: 0 });
      cleanups.push(() => nr.shutdown('test').catch(() => {}));
      const HN = { host: `localhost:${nr.port}`, 'x-sp-viewer': '1' };
      await call(nr.port, '/api/recording', { method: 'POST', headers: { ...HN, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'start' }) });
      const nsid = (await call(nr.port, '/api/status', { headers: HN })).j.session.id;
      for (let i = 0; i < 3; i++) await call(nr.port, '/api/capture', { method: 'POST', headers: { ...HN, 'content-type': 'image/jpeg' }, body: jpeg(48, 32, 40 + i) });
      await call(nr.port, '/api/recording', { method: 'POST', headers: { ...HN, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop' }) });
      await nr.runtimeOf(null).finished();
      await nr.training.settled();
      const ntj = await nr.training.read(nsid);
      ok(nr.training.enabled && ntj?.header.steps === 0 && ntj.header.images === 0 && nr.training.framesOf(nsid).length === 0,
        `[C4] server, training on, ${what}: the trajectory is written (0 steps) and no picture is kept for training (${nr.training.framesOf(nsid).length})`);
      await nr.shutdown('test');
    }
  }
} catch (e) {
  failed++;
  console.log(`FAIL  crashed: ${e.stack}`);
} finally {
  for (const c of cleanups.reverse()) { try { await c(); } catch { /* best effort */ } }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exitCode = failed ? 1 : 0;
