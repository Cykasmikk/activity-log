// Structured logging for the web container: one JSON object per line (NDJSON) on stdout, ready for
// the cluster's log collector. No dependencies.
//
//   import { createLogger, requestContext } from './logger.mjs';
//   const log = createLogger();                                  // service 'activity-log', region from REGION
//   log.info('listening', { port: 3050 });
//   const rlog = log.child(requestContext(req.headers));          // binds request_id + trace_id
//   rlog.error('request failed', { err });
//
// Every line has: ts, level, service, region, request_id, trace_id, msg, then any extra fields.
// Values under keys that look like secrets (password, secret, token, authorization, cookie, api key, access key,
// master / data / private / pseudonym key) are replaced with "[REDACTED]" at any depth, and bearer/basic credentials inside
// strings are masked.
// The logger also has the warn/error/info(message) shape of `console`, so it can be passed anywhere
// the shared modules take `log = console`.
import crypto from 'node:crypto';

export const SERVICE = 'activity-log';
export const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });
export const REDACT_KEY = /pass|secret|token|authorization|cookie|api_?key|access_?key|master_?key|data_?key|private_?key|pseudonym_?key/i;
export const REDACTED = '[REDACTED]';

const CORE = new Set(['ts', 'level', 'service', 'region', 'request_id', 'trace_id', 'msg']);
const CREDENTIAL_IN_TEXT = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
// AWS SigV4 (Oracle Object Storage S3 API): the access key id in Credential=… and the signature, in headers or query strings
const SIGV4_IN_TEXT = /\b((?:X-Amz-)?(?:Credential|Signature))=[^,&\s"]+/gi;
const MAX_DEPTH = 8;
const MAX_STRING = 8192;

// A copy of `value` that is safe to log: secrets masked, cycles cut, Errors and BigInts made JSON-able.
export function redact(value, depth = 0, seen = new WeakSet()) {
  if (typeof value === 'string') return scrubText(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Truncated]';
  seen.add(value);
  try {
    if (value instanceof Error) {
      const out = { name: value.name, message: scrubText(String(value.message ?? '')) };
      if (value.code !== undefined) out.code = redact(value.code, depth + 1, seen);
      if (value.status !== undefined) out.status = redact(value.status, depth + 1, seen);
      if (value.stack) out.stack = scrubText(String(value.stack));
      if (value.cause !== undefined) out.cause = redact(value.cause, depth + 1, seen);
      return out;
    }
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1, seen));
    if (value instanceof Map) return redact(Object.fromEntries(value), depth, seen);
    if (value instanceof Set) return redact([...value], depth, seen);
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `[${value.byteLength} bytes]`;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (REDACT_KEY.test(k)) { out[k] = v === undefined || v === null || v === '' ? v : REDACTED; continue; }
      const r = redact(v, depth + 1, seen);
      if (r !== undefined) out[k] = r;
    }
    return out;
  } finally {
    seen.delete(value);              // the same object twice in one line is fine; only true cycles are cut
  }
}

function scrubText(s) {
  const t = s.length > MAX_STRING ? `${s.slice(0, MAX_STRING)}…[${s.length - MAX_STRING} more chars]` : s;
  return t.replace(CREDENTIAL_IN_TEXT, (_, scheme) => `${scheme} ${REDACTED}`).replace(SIGV4_IN_TEXT, (_, name) => `${name}=${REDACTED}`);
}

// ---------------------------------------------------------------- request / trace ids
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const TRACEPARENT = /^[\da-f]{2}-([\da-f]{32})-[\da-f]{16}-[\da-f]{2}$/;
const B3_TRACE = /^(?:[\da-f]{16}|[\da-f]{32})$/;

const header = (headers, name) => {
  if (!headers) return undefined;
  const v = typeof headers.get === 'function' ? headers.get(name) : headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v ?? undefined;
};

// W3C traceparent first (Istio/Envoy and OpenTelemetry), then B3 (x-b3-traceid). Invalid or all-zero ids are ignored.
export function traceIdFrom(headers) {
  const tp = String(header(headers, 'traceparent') ?? '').trim().toLowerCase();
  const m = tp.match(TRACEPARENT);
  if (m && !/^0+$/.test(m[1])) return m[1];
  const b3 = String(header(headers, 'x-b3-traceid') ?? '').trim().toLowerCase();
  if (B3_TRACE.test(b3) && !/^0+$/.test(b3)) return b3;
  return null;
}

// The ids to bind to a request's logger. Envoy's x-request-id is kept when well-formed, otherwise a new UUID.
export function requestContext(headers) {
  const rid = String(header(headers, 'x-request-id') ?? '').trim();
  return { request_id: REQUEST_ID.test(rid) ? rid : crypto.randomUUID(), trace_id: traceIdFrom(headers) };
}

// ---------------------------------------------------------------- the logger
export function createLogger({
  service = SERVICE,
  region = process.env.REGION || 'local',
  level = process.env.LOG_LEVEL || 'info',
  stream = process.stdout,
  clock = () => new Date(),
  fields = {},
} = {}) {
  const threshold = LEVELS[String(level).toLowerCase()] ?? LEVELS.info;
  const bound = { request_id: null, trace_id: null, ...fields };

  function write(lvl, msg, extra) {
    if (LEVELS[lvl] < threshold) return;
    let text = msg, more = extra;
    if (msg instanceof Error) { text = msg.message; more = { err: msg, ...(extra ?? {}) }; }
    else if (typeof msg !== 'string') text = msg === undefined ? '' : String(msg);
    const merged = { ...bound, ...(more == null ? {} : typeof more === 'object' && !Array.isArray(more) ? more : { extra: more }) };
    const safe = redact(merged);
    const line = {
      ts: clock().toISOString(), level: lvl, service, region,
      request_id: safe.request_id ?? null, trace_id: safe.trace_id ?? null,
      msg: scrubText(text),
    };
    for (const [k, v] of Object.entries(safe)) if (!CORE.has(k)) line[k] = v;
    let out;
    try { out = JSON.stringify(line); } catch { out = JSON.stringify({ ts: line.ts, level: lvl, service, region, request_id: line.request_id, trace_id: line.trace_id, msg: line.msg, log_error: 'unserialisable fields dropped' }); }
    try { stream.write(`${out}\n`); } catch { /* a logger must never take the process down */ }
  }

  const log = {
    debug: (msg, extra) => write('debug', msg, extra),
    info: (msg, extra) => write('info', msg, extra),
    warn: (msg, extra) => write('warn', msg, extra),
    error: (msg, extra) => write('error', msg, extra),
    log: (msg, extra) => write('info', msg, extra),               // console.log-compatible
    child: (more = {}) => createLogger({ service, region, level, stream, clock, fields: { ...bound, ...more } }),
    level: Object.keys(LEVELS).find((k) => LEVELS[k] === threshold),
  };
  return Object.freeze(log);
}
