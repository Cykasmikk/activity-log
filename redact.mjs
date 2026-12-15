// Secrets that show up on a shared screen or in what an operator types: replaced at capture, before anything is kept
// (the user's events and the training telemetry alike). Shared module: no node: imports, no process, no Buffer.
//
//   redactText('Authorization: Bearer abc123…')  → 'Authorization: Bearer [redacted:bearer]'
//
// What is replaced, each with "[redacted:<kind>]":
//   private_key   PEM private keys (-----BEGIN … PRIVATE KEY----- … -----END …-----, or to the end of the text)
//   jwt           JSON Web Tokens (eyJ… three base64url parts)
//   bearer        the credential after "Bearer"
//   aws_key       AWS-style access key ids (AKIA…, ASIA…)
//   gcp_key       Google API keys (AIza…), OAuth client secrets (GOCSPX-…), access tokens (ya29.…)
//   api_token     GitHub / GitLab / Slack style tokens, sk-… keys
//   oci_ocid      Oracle Cloud OCIDs (account identifiers)
//   url_password  the password in scheme://user:password@host (up to the last "@" before the host)
//   url_param     values of query or fragment (#) parameters named like token, key, secret, password, sig, code, credential, auth
//   card          payment card numbers (known prefixes, 13-19 digits, Luhn check), also when more digits follow
//                 (expiry, CVC): shorter prefixes of a run of digits are tried, at its groups first
//   secret        other high-entropy strings of 32+ characters (mixed-case base64, hex, base32)
// Names and e-mail addresses are NOT redacted (owner decision: training needs the context). Already redacted text is
// left alone, so redacting twice changes nothing. Every search is linear in the text's length.
// redactCap(text, n) redacts first and then cuts to n characters, so a secret at the cut is never left as a fragment
// shorter than its pattern (and never half a "[redacted:...]" marker).
export const REDACTION_KINDS = Object.freeze(['private_key', 'jwt', 'bearer', 'aws_key', 'gcp_key', 'api_token', 'oci_ocid', 'url_password', 'url_param', 'card', 'secret']);
const mark = (kind) => `[redacted:${kind}]`;

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
const JWT_RUN = /[\w.-]{11,}/g;                          // runs a JWT can sit in (checked part by part: jwtIn)
const BEARER = /\b(Bearer)(\s+)([A-Za-z0-9._~+/=-]{8,})/g;
const AWS = /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA|ABIA|ACCA)[A-Z0-9]{16}\b/g;
const GCP = /\b(?:AIza[0-9A-Za-z_-]{35}|GOCSPX-[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]{20,})/g;
const API_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,})/g;
const OCID = /\bocid1\.[a-z0-9]+\.[a-z0-9-]*\.[a-z0-9-]*\.[a-z0-9]{20,}/g;
// the password runs to the LAST "@" before the host (a password may contain "@"); bounded, so backtracking is too
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@?#]{1,256}):([^\s/?#]{1,256})@/gi;
const URL_PARAM = /([?&;#])([A-Za-z0-9_.\-[\]]{1,64})=([^&#\s;]*)/g;
const DIGIT_RUN = /(?<!\w)\d(?:[ -]?\d)*/g;                  // digits with single spaces or dashes between groups
const LONG = /[A-Za-z0-9+/_-]{32,}={0,2}/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORDY = /^[A-Z]?[a-z]{3,}\d{0,4}$/;                  // a path segment that is a word (two of them: a path, not a random string)

// query parameter names whose values are secrets (access_token, client_secret, X-Amz-Signature, code, sig, …)
function secretParam(name) {
  const n = name.toLowerCase().replace(/[[\]]/g, '');
  return /token|secret|passw|pwd|signature|credential|apikey|api[_-]key|private[_-]?key|session[_-]?id|authorization/.test(n)
    || /(^|[_.-])(key|sig|code|pass|otp|auth)$/.test(n) || /^(key|sig|code)([_.-]|$)/.test(n);
}

export function luhnValid(digits) {
  const d = String(digits ?? '');
  if (!/^\d{13,19}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let x = d.charCodeAt(d.length - 1 - i) - 48;
    if (i % 2 === 1) { x *= 2; if (x > 9) x -= 9; }
    sum += x;
  }
  return sum % 10 === 0;
}
const CARD_PREFIX = /^(?:4|5[1-5]|2[2-7]|3[47]|3[0568]|35|6011|65)/;
const isCard = (d) => CARD_PREFIX.test(d) && luhnValid(d);

// A run of digits (groups split by one space or dash) may hold a card number with more digits around it: an expiry,
// a CVC, a reference. Cards are looked for from each group start, ending at a group end first (longest first), then,
// from the run's start only, at any length 13-19 (digits glued together, e.g. by OCR). Found cards are replaced; what
// is around them stays. `glued`: the run is followed by a letter (no word boundary), so it may not end a card.
function cardsIn(run, glued) {
  const pos = [], groups = [];                                 // groups: [first digit, end digit) indices
  for (let i = 0; i < run.length; i++) {
    if (run[i] < '0' || run[i] > '9') continue;
    if (!pos.length || i !== pos[pos.length - 1] + 1) groups.push([pos.length, pos.length + 1]);
    else groups[groups.length - 1][1] = pos.length + 1;
    pos.push(i);
  }
  const n = pos.length;
  if (n < 13) return run;
  const digits = pos.map((p) => run[p]).join('');
  const ok = (a, b) => b - a >= 13 && b - a <= 19 && !(glued && b === n) && isCard(digits.slice(a, b));
  const found = [];
  let g = 0;
  while (g < groups.length && n - groups[g][0] >= 13) {
    const a = groups[g][0];
    let end = -1, next = g + 1;
    // group ends within 19 digits, longest first (at most 19 groups: the scan is linear)
    let last = g;
    while (last + 1 < groups.length && groups[last + 1][1] - a <= 19) last++;
    for (let j = last; j >= g && end < 0; j--) if (ok(a, groups[j][1])) { end = groups[j][1]; next = j + 1; }
    if (end < 0 && g === 0) {
      for (let len = Math.min(19, n); len >= 13 && end < 0; len--) if (ok(0, len)) end = len;
      if (end > 0) { next = 0; while (next < groups.length && groups[next][0] < end) next++; }
    }
    if (end > 0) found.push([a, end]);
    g = next;
  }
  if (!found.length) return run;
  let out = '', from = 0;
  for (const [x, y] of found) { out += run.slice(from, pos[x]) + mark('card'); from = pos[y - 1] + 1; }
  return out + run.slice(from);
}

// JSON Web Tokens: eyJ<header>.<payload>.<signature>, each part 4+ base64url characters after "eyJ". Found by splitting
// a run on "." (linear; a regex over a long dot-less "eyJ-eyJ-..." run would rescan it from every "eyJ").
function jwtIn(run) {
  if (!run.includes('eyJ') || !run.includes('.')) return run;
  const parts = run.split('.');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const m = /(?:^|-)eyJ/.exec(parts[i]);
    const at = m ? m.index + (m[0][0] === '-' ? 1 : 0) : -1;
    if (at >= 0 && parts[i].length - at >= 7 && i + 2 < parts.length && parts[i + 1].length >= 4 && parts[i + 2].length >= 4 && !/[^\w-]/.test(parts[i + 1] + parts[i + 2])) {
      out.push(parts[i].slice(0, at) + mark('jwt'));
      i += 2;
    } else out.push(parts[i]);
  }
  return out.join('.');
}

function entropy(s) {
  const n = new Map();
  for (const c of s) n.set(c, (n.get(c) ?? 0) + 1);
  let e = 0;
  for (const k of n.values()) { const p = k / s.length; e -= p * Math.log2(p); }
  return e;
}
function secretToken(t) {
  const core = t.replace(/=+$/, '');
  if (core.length < 32 || UUID.test(core)) return false;
  const upper = /[A-Z]/.test(core), lower = /[a-z]/.test(core), digit = /\d/.test(core);
  if (upper && lower && digit) return entropy(core) >= 3.5;                      // base64 / base64url
  if (/^[0-9a-f]+$/i.test(core) && digit && /[a-f]/i.test(core) && !(upper && lower)) return entropy(core) >= 3;   // hex
  if (/^[A-Z2-7]+$/.test(core) && digit) return entropy(core) >= 3.5;           // base32
  return false;
}
function longToken(t) {
  if (t.includes('/')) {
    const segs = t.split('/');
    if (segs.filter((s) => WORDY.test(s)).length >= 2) return segs.map((s) => (secretToken(s) ? mark('secret') : s)).join('/');   // a path: only its random parts
  }
  return secretToken(t) ? mark('secret') : t;
}

function redactPem(s) {
  let out = s;
  for (let guard = 0; guard < 50; guard++) {
    const b = PEM_BEGIN.exec(out);
    if (!b) break;
    const rest = out.slice(b.index + b[0].length), e = PEM_END.exec(rest);
    out = out.slice(0, b.index) + mark('private_key') + (e ? rest.slice(e.index + e[0].length) : '');
  }
  return out;
}

export function redactText(value) {
  if (typeof value !== 'string' || !value) return value;
  let s = redactPem(value);
  s = s.replace(JWT_RUN, jwtIn);
  s = s.replace(BEARER, (m, word, sp, tok) => (/[\d._~+/=-]/.test(tok) ? `${word}${sp}${mark('bearer')}` : m));
  s = s.replace(AWS, mark('aws_key'));
  s = s.replace(GCP, mark('gcp_key'));
  s = s.replace(API_TOKEN, mark('api_token'));
  s = s.replace(OCID, mark('oci_ocid'));
  s = s.replace(URL_PASSWORD, (m, head, pw) => (pw === mark('url_password') ? m : `${head}:${mark('url_password')}@`));
  s = s.replace(URL_PARAM, (m, sep, name, val) => (val && val !== mark('url_param') && secretParam(name) ? `${sep}${name}=${mark('url_param')}` : m));
  s = s.replace(DIGIT_RUN, (m, at, all) => cardsIn(m, /[A-Za-z_]/.test(all[at + m.length] ?? '')));
  s = s.replace(LONG, longToken);
  return s;
}

// Redact, then cut to n characters (never the other way round: a secret cut first could fall under its pattern's
// minimum length and survive). Text far longer than n is first cut at a whitespace before `raw` characters, so no
// token is split before it is redacted. A "[redacted:..." marker cut in half at the end is dropped.
const HALF_MARK = /\[(?:r(?:e(?:d(?:a(?:c(?:t(?:e(?:d(?::[a-z_]*)?)?)?)?)?)?)?)?)?$/;
export function redactCap(value, n, { raw = Math.max(20_000, n * 8) } = {}) {
  if (typeof value !== 'string' || !value) return value;
  let s = value;
  if (s.length > raw) {
    let cut = raw;
    while (cut > 0 && !/\s/.test(s[cut])) cut--;
    s = s.slice(0, cut);
  }
  s = redactText(s);
  return s.length > n ? s.slice(0, n).replace(HALF_MARK, '') : s;
}
