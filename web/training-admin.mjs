// Training data admin: /api/admin/training/... on the web container (web/server.mjs routes it here after sign-in).
// Training data (web/trajectory.mjs: one al-trajectory/1 trajectory per recording, its frames) is a separate duty from
// session admin: only members of TRAINING_ADMIN_GROUPS reach it (OIDC_ADMIN_GROUPS alone never does), in oidc / proxy;
// the single-user modes only with TRAINING_ADMIN_LOCAL=1 outside production (web/config.mjs). Everyone else gets the
// same 404 any unknown /api route gets, so the area's existence is not revealed.
//
//   GET    /api/admin/training/summary?since&until&operator&outcome&checked         counts (totals, checked labels, last 7 days, by day / operator / outcome)
//   GET    /api/admin/training/trajectories?since&until&operator&outcome&checked&cursor&limit(<=200)   headers, newest written first
//   GET    /api/admin/training/trajectories/<ts-id>?offset&limit(<=500)    one trajectory: header, frame records, steps (paged)
//   GET    /api/admin/training/trajectories/<ts-id>/frames/<n>.jpg          frame n's training image (private, no-store, nosniff)
//   GET    /api/admin/training/export?format=raw|chat&frames=none|refs|inline&identity=false|true&since&until&operator&outcome&checked&cursor&limit[&dry_run=1]
//   PUT    /api/admin/training/trajectories/<ts-id>/labels {version, instruction, episodes}   the AI-suggested labels were checked
//   DELETE /api/admin/training/trajectories/<ts-id>                         purge one (SQLite rows, training images, objects)
//   POST   /api/admin/training/purge {operator_sub | operator | session_id, reason}   privacy purge of every match
//
// Every answer is pseudonymous (op- operators, ts- trajectory ids): no sub, display name or raw session id, except an
// export with identity=true, which needs TRAINING_IDENTITY_GROUPS as well and is audited prominently. Every export,
// preview, frame read, label check, purge and denied attempt writes an audit line { event: 'audit', action: 'training.*', actor,
// filters (no content), counts, bytes, identity, requestId }. Nothing of the training content is ever logged.
//
// Labels: the task texts the AI model suggested at Stop (header instruction, episodes[].instruction) are what the chat
// export gives as the task. PUT .../labels records that a training admin checked them, as they are ("looks good": the
// same texts sent back) or corrected: only the texts can change, the step ranges and the outcome can't. `version` is the
// one the preview answered; 409 { conflict: "version" } when it was stored again since (another admin, retention), 409
// { conflict: "recording" } while it is still recording; nothing is written then. checked=yes|no filters on it.
// The trajectory keeps its place in the export order (done_seq), so cursors stay valid: a consumer who had already
// exported it does NOT get it again by resuming, and must export it again to pick up a corrected label.
//
// Export: streamed gzip JSONL (chunked, waits for the client: never the whole export in memory; one trajectory at a time),
// oldest written first. format=raw: the stored al-trajectory/1 records (header, frames, steps) as they are, per trajectory;
// format=chat: one OpenAI-compatible chat SFT line per step (see chatLines). The last line is always the trailer
// { record: "export_end", ..., next_cursor }: pass next_cursor back as cursor to resume. At most
// TRAINING_EXPORT_MAX_BYTES (uncompressed) per export: whole trajectories only; past the cap the export stops with
// truncated: true, reason: "max_bytes" (413 at the start when not even the first trajectory fits). At most 2 exports
// at a time per person (429 beyond).
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream';
import { OUTCOMES, readTrajectory, SCHEMA, ORPHAN_SCAN_LIMIT, MAX_EPISODES, MAX_LABEL } from './trajectory.mjs';
import { ACTION_TYPES } from './vision.mjs';
import { redactCap } from '../redact.mjs';

export const PREFIX = '/api/admin/training';
export const EXPORT_SCHEMA = 'al-training-export/1';
export const CHAT_SCHEMA = 'al-chat/1';
export const MAX_LIST = 200, MAX_STEPS_PAGE = 500, EXPORTS_PER_ACTOR = 2, HISTORY_STEPS = 5;
// whole trajectories read and parsed at once (a stored one is up to ~72 MB as text), whatever arrives together
export const LOADS_AT_ONCE = 2;
// a browser's own requests say where they come from: only the viewer's page (same-origin) or an address typed in or
// bookmarked (none) may use a cookie-signed training route; a link, image or form on another site may not
const FETCH_SITES_OK = new Set(['same-origin', 'none']);
const MAX_OCR_LINES = 60, MAX_OCR_CHARS = 4000, MAX_IN_CHARS = 1500, MAX_BODY = 4096, MAX_EXPORT_LIMIT = 100_000, FLUSH_EVERY = 256 * 1024;
// PUT .../labels: MAX_EPISODES + 1 texts of MAX_LABEL characters, each escaped as \uXXXX (6 bytes), plus the JSON around them
const MAX_LABELS_BODY = (MAX_EPISODES + 1) * (MAX_LABEL * 6 + 100) + 1024;
const TID = /^ts-[0-9a-f]{24}$/, OPERATOR = /^op-[0-9a-f]{16}$/, SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, CURSOR = /^\d{1,15}$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/;
const SILENT = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });
const DAY = 864e5;
const NOT_FOUND = '{"error":"not found"}';

// The system prompt of every chat line: replicate how the operator works, one tool call per turn.
export const CHAT_SYSTEM_PROMPT = 'You operate a computer the way a skilled analyst does, to complete the task you are given. '
  + 'Each turn you get the task, your most recent actions and the current screen: a screenshot when one was kept, and the text read off it. '
  + 'Reply with exactly one tool call: the next action. Coordinates (point, bbox) are integers on a 0-1000 grid of the screenshot, '
  + 'x to the right and y down. Put a short reason in your message content when you have one.';

// Function schemas of the 11 action types (web/vision.mjs ACTION_TYPES); arguments carry only the fields a step has.
const P = {
  point: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 1000 }, minItems: 2, maxItems: 2, description: '[x, y] on the 0-1000 grid of the screenshot' },
  bbox: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 1000 }, minItems: 4, maxItems: 4, description: '[x1, y1, x2, y2] of the element acted on, 0-1000 grid' },
  target: { type: 'string', description: 'the element, app or page acted on, as it reads on screen' },
  role: { type: 'string', description: 'the element\'s role (button, link, textbox, ...)' },
  text: { type: 'string', description: 'the text typed ("[redacted]" for a password field)' },
  entered: { type: 'boolean', description: 'true when Enter was pressed after typing' },
  keys: { type: 'array', items: { type: 'string' }, maxItems: 8, description: 'keys or a combination such as "Ctrl+C"' },
  scroll: { type: 'object', properties: { dx: { type: 'integer' }, dy: { type: 'integer' } }, required: ['dx', 'dy'], description: 'pixels scrolled' },
  duration_ms: { type: 'integer', minimum: 0, description: 'how long to wait' },
};
const TOOL_FIELDS = {
  click: ['point', 'bbox', 'target', 'role'], double_click: ['point', 'bbox', 'target', 'role'], right_click: ['point', 'bbox', 'target', 'role'],
  type: ['text', 'entered', 'point', 'bbox', 'target', 'role'], key: ['keys', 'target'], hotkey: ['keys', 'target'],
  scroll: ['scroll', 'point', 'target'], drag: ['point', 'bbox', 'target', 'role'], switch_app: ['target'], navigate: ['target', 'text'], wait: ['duration_ms'],
};
const TOOL_TEXT = {
  click: 'Click an element.', double_click: 'Double-click an element.', right_click: 'Right-click an element.', type: 'Type text into the focused or given field.',
  key: 'Press a key.', hotkey: 'Press a key combination.', scroll: 'Scroll the view.', drag: 'Drag from a point.', switch_app: 'Switch to another application or window.',
  navigate: 'Go to a page or address.', wait: 'Wait for the screen to change.',
};
export const CHAT_TOOLS = Object.freeze(ACTION_TYPES.map((name) => ({
  type: 'function',
  function: { name, description: TOOL_TEXT[name], parameters: { type: 'object', properties: Object.fromEntries(TOOL_FIELDS[name].map((f) => [f, P[f]])), required: [], additionalProperties: false } },
})));

// ---------------------------------------------------------------- input validation
const bad = (message) => Object.assign(new Error(message), { status: 400 });
function isoParam(v, name, { end = false } = {}) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || v.length > 40 || !(DATE_ONLY.test(v) || ISO_TIME.test(v))) throw bad(`${name} must be an ISO date (YYYY-MM-DD) or time (YYYY-MM-DDTHH:MM:SSZ)`);
  let t = Date.parse(DATE_ONLY.test(v) ? `${v}T00:00:00Z` : v);
  if (!Number.isFinite(t)) throw bad(`${name} is not a valid date`);
  if (end && DATE_ONLY.test(v)) t += DAY;                    // until=YYYY-MM-DD: up to the end of that day (UTC)
  return new Date(t).toISOString();
}
function filtersOf(sp) {
  const f = { since: isoParam(sp.get('since'), 'since'), until: isoParam(sp.get('until'), 'until', { end: true }), operator: null, outcome: null, checked: oneOf(sp, 'checked', ['yes', 'no'], null) };
  if (f.since && f.until && f.since >= f.until) throw bad('since must be before until');
  const op = sp.get('operator');
  if (op != null && op !== '') { if (!OPERATOR.test(op)) throw bad('operator must be an operator pseudonym (op- and 16 hex)'); f.operator = op; }
  const oc = sp.get('outcome');
  if (oc != null && oc !== '') { if (!OUTCOMES.includes(oc)) throw bad(`outcome must be one of ${OUTCOMES.join(', ')}`); f.outcome = oc; }
  return f;
}
function intParam(sp, name, def, min, max) {
  const v = sp.get(name);
  if (v == null || v === '') return def;
  if (!/^\d{1,9}$/.test(v) || Number(v) < min || Number(v) > max) throw bad(`${name} must be a whole number from ${min} to ${max}`);
  return Number(v);
}
function cursorParam(sp) {
  const v = sp.get('cursor');
  if (v == null || v === '') return null;
  if (!CURSOR.test(v)) throw bad('cursor must be a next_cursor this API gave');
  return Number(v);
}
function oneOf(sp, name, allowed, def) {
  const v = sp.get(name);
  if (v == null || v === '') return def;
  if (!allowed.includes(v)) throw bad(`${name} must be one of ${allowed.join(', ')}`);
  return v;
}
// A typo in a filter must never silently widen an export: unknown parameters are refused.
function onlyParams(sp, allowed) {
  for (const k of new Set(sp.keys())) if (!allowed.includes(k)) throw bad(`unknown parameter "${String(k).slice(0, 40)}" (allowed: ${allowed.join(', ')})`);
  for (const k of allowed) if (sp.getAll(k).length > 1) throw bad(`${k} given more than once`);
}
const FILTER_PARAMS = ['since', 'until', 'operator', 'outcome', 'checked'];
const auditFilters = (f, extra = {}) => ({ since: f.since ?? undefined, until: f.until ?? undefined, operator: f.operator ?? undefined, outcome: f.outcome ?? undefined, checked: f.checked ?? undefined, ...extra });
// The body of PUT .../labels, strictly: known fields only, whole numbers, texts of 1-MAX_LABEL characters. The rest is checked
// against the trajectory (applyLabels): the episodes are its own, a new text has no control characters (the model's may:
// it can still be confirmed as it is). Never echoes a text.
function labelsOf(body) {
  const only = (o, keys, what) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw bad(`${what} must be a JSON object`);
    for (const k of Object.keys(o)) if (!keys.includes(k)) throw bad(`unknown field in ${what} (allowed: ${keys.join(', ')})`);
  };
  const int = (v, what) => { if (!Number.isSafeInteger(v) || v < 0) throw bad(`${what} must be a whole number`); return v; };
  const str = (v, what) => { if (typeof v !== 'string' || v.length > MAX_LABEL || !v.trim()) throw bad(`${what} must be 1-${MAX_LABEL} characters`); return v; };
  only(body, ['version', 'instruction', 'episodes'], 'the body');
  const version = int(body.version, 'version'), instruction = str(body.instruction, 'instruction');
  if (!Array.isArray(body.episodes) || body.episodes.length > MAX_EPISODES) throw bad(`episodes must be a list of at most ${MAX_EPISODES}`);
  const episodes = body.episodes.map((e) => {
    only(e, ['start_step', 'end_step', 'instruction'], 'an episode');
    return { start_step: int(e.start_step, 'start_step'), end_step: int(e.end_step, 'end_step'), instruction: str(e.instruction, 'an episode\'s instruction') };
  });
  return { version, instruction, episodes };
}

// ---------------------------------------------------------------- export lines (pure)
// A placeholder for a frame's image URL, replaced after JSON.stringify. Its nonce is random per export, so text in a
// trajectory can never pose as one.
const IMG = (nonce, n) => `\u0000img:${nonce}:${n}\u0000`;
const IMG_JSON = (nonce, n) => JSON.stringify(IMG(nonce, n)).slice(1, -1);
const imgPattern = (nonce) => new RegExp(`\\\\u0000img:${nonce}:(\\d+)\\\\u0000`, 'g');
const dataUrlLength = (bytes) => 'data:image/jpeg;base64,'.length + 4 * Math.ceil(bytes / 3);
export const frameRef = (tid, n) => `${PREFIX}/trajectories/${tid}/frames/${n}.jpg`;
const quote = (v, n = 80) => `"${String(v).replace(/\s+/g, ' ').slice(0, n)}"`;
function actionLine(s) {
  const a = s.action ?? {};
  const parts = [a.type];
  if (a.type === 'type' && a.text) parts.push(quote(a.text), a.target ? `into ${quote(a.target)}` : '');
  else if (a.target) parts.push(quote(a.target));
  if (a.role && a.type !== 'type') parts.push(`(${a.role})`);
  if (a.keys) parts.push(a.keys.join(' '));
  if (a.scroll) parts.push(`dx ${a.scroll.dx} dy ${a.scroll.dy}`);
  if (a.point) parts.push(`at ${a.point.join(',')}`);
  if (a.duration_ms) parts.push(`${Math.round(a.duration_ms / 1000)} s`);
  if (a.entered) parts.push('then Enter');
  return parts.filter(Boolean).join(' ');
}
function argsOf(a) {
  const out = {};
  for (const f of TOOL_FIELDS[a.type] ?? []) if (a[f] !== null && a[f] !== undefined) out[f] = a[f];
  return out;
}
// One chat SFT example per step: the task, the recent actions and the screen before the action → the action as a tool
// call (the vision model's reason as content). Steps whose type is unknown are skipped.
export function* chatLines(t, { frames = 'none', identity = null, imageOf = () => null, nonce = 'x' } = {}) {
  const h = t.header ?? {};
  const fr = new Map((t.frames ?? []).map((f) => [f.frame, f]));
  const steps = t.steps ?? [];
  const episodeOf = (n) => (h.episodes ?? []).find((e) => n >= e.start_step && n <= e.end_step);
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i], a = s.action ?? {};
    if (!ACTION_TYPES.includes(a.type)) continue;
    const ep = episodeOf(s.step);
    const task = ep?.instruction ?? h.instruction ?? 'Not recorded: continue what the operator was doing.';
    const hist = steps.slice(Math.max(0, i - HISTORY_STEPS), i).map((p) => `- ${actionLine(p)}`);
    const o = s.observation ?? {};
    const screen = [o.app && `app ${o.app}`, o.window && `window ${o.window}`, o.url && `url ${o.url}`].filter(Boolean).join(' · ');
    const before = o.frame_before != null ? fr.get(o.frame_before) : null;
    let ocr = '';
    for (const l of (before?.ocr ?? []).slice(0, MAX_OCR_LINES)) { if (ocr.length + l.text.length > MAX_OCR_CHARS) break; ocr += `${l.text}\n`; }
    // what came in for the operator since the previous step (already redacted in the trajectory), and the background note
    const came = (Array.isArray(o.incoming) ? o.incoming : []).filter((x) => x && typeof x.text === 'string')
      .map((x) => `- ${x.from === 'system' ? `system (${x.speaker ?? 'notification'})` : `${x.speaker ?? (x.from === 'ai' ? 'AI assistant' : 'someone')}${x.from === 'ai' ? ' (ai)' : ''} → operator`}${x.channel && x.channel !== x.speaker ? ` [${x.channel}]` : ''}: ${x.text.slice(0, MAX_IN_CHARS)}`);
    const text = [`Task: ${task}`, `Recent actions (oldest first):\n${hist.length ? hist.join('\n') : '- none yet'}`,
      ...(came.length ? [`Received since the last action:\n${came.join('\n')}`] : []),
      `Screen: ${screen || 'unknown'}${o.w && o.h ? ` (${o.w}x${o.h})` : ''}`, ...(ocr ? [`Screen text:\n${ocr.trimEnd()}`] : []),
      ...(typeof o.seen === 'string' && o.seen ? [`Background (seen, not aimed at the operator): ${o.seen}`] : [])].join('\n');
    const content = [{ type: 'text', text }];
    if (frames !== 'none' && before && before.image !== null && before.image !== undefined && imageOf(before.frame) !== null) {
      content.push({ type: 'image_url', image_url: { url: IMG(nonce, before.frame) } });
    }
    yield {
      messages: [
        { role: 'system', content: CHAT_SYSTEM_PROMPT },
        { role: 'user', content },
        { role: 'assistant', content: s.thought ?? null, tool_calls: [{ id: `call_${s.step}`, type: 'function', function: { name: a.type, arguments: JSON.stringify(argsOf(a)) } }] },
      ],
      tools: CHAT_TOOLS,
      metadata: { schema: CHAT_SCHEMA, trajectory_id: h.trajectory_id, step: s.step, t: s.t, operator: h.operator, outcome: h.outcome, source: s.source ?? h.source,
        confidence: s.confidence ?? null, ...(identity ?? {}) },
    };
  }
}
// The stored records of one trajectory (raw format), with image refs / inline images on frame records when asked and
// the identity on the header when asked.
export function* rawLines(t, { frames = 'none', identity = null, imageOf = () => null, nonce = 'x' } = {}) {
  yield identity ? { ...t.header, identity } : t.header;
  for (const f of t.frames ?? []) {
    if (frames !== 'none' && f.image !== null && f.image !== undefined && imageOf(f.frame) !== null) {
      yield frames === 'refs' ? { ...f, image_url: IMG(nonce, f.frame) } : { ...f, image_data: IMG(nonce, f.frame) };
    } else yield f;
  }
  for (const s of t.steps ?? []) yield s;
}

// ---------------------------------------------------------------- the admin API
// db: the SQLite store (db.training); training: the pipeline (web/trajectory.mjs: purge, purgeOrphans, operatorOf, ...);
// notify(data): live push to training admins (training.changed); headers: the server's security headers.
export function createTrainingAdmin({ db, training, log = SILENT, maxExportBytes = 2 * 1024 ** 3, exportsPerActor = EXPORTS_PER_ACTOR, notify = null, headers = {}, now = () => Date.now(),
  orphanScanLimit = ORPHAN_SCAN_LIMIT, loadsAtOnce = LOADS_AT_ONCE }) {
  const T = db.training, A = T.admin;
  const running = new Map();            // actor sub → exports in progress
  const live = new Set();               // { abort } of every running export (graceful shutdown ends them)
  const stats = { exportsStarted: 0, trajectoriesRead: 0, loadsPeak: 0 };
  const frameMaps = new Map();          // `${tid}:${version}` → Promise<Map(frame index → image id)> (small LRU: frame reads)

  // header facts for rows written before they were stored as columns (bounded per call)
  let filling = null;
  async function backfill(limit = 200) {
    filling ??= (async () => {
      for (const r of T.headerless(limit)) {
        try {
          const t = await readTrajectory(r.gz);
          T.setHeader(r.session, { outcome: t.header?.outcome ?? 'unknown', instruction: t.header?.instruction ?? null, frames: t.frames.length,
            images: t.frames.filter((f) => f.image !== null).length, checked: t.header?.labels_checked === true, rawBytes: [t.header, ...t.frames, ...t.steps].reduce((n, x) => n + Buffer.byteLength(JSON.stringify(x)) + 1, 0) }, r.gz);
        } catch (e) { log.warn('training admin: a stored trajectory could not be read (left out of lists)', { err: e?.name ?? 'error' }); T.setHeader(r.session, { outcome: 'unknown', rawBytes: 0 }, r.gz); }
      }
    })().finally(() => { filling = null; });
    return filling;
  }

  const send = (res, code, body, extra = {}) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers, ...extra });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const listItem = (r) => ({
    trajectory_id: r.trajectory_id, started_at: r.started_at, ended_at: r.ended_at,
    duration_ms: r.ended_at && r.started_at ? Math.max(0, Date.parse(r.ended_at) - Date.parse(r.started_at)) : null,
    operator: r.operator, operator_groups: r.operator_groups, steps: r.steps, frames: r.frames, images: r.images, outcome: r.outcome,
    instruction: r.instruction, truncated: r.truncated, frames_pruned: r.frames_pruned, bytes: r.gz_bytes,
    labels_checked: r.labels_checked,
  });
  // whole trajectories gunzipped and parsed: at most loadsAtOnce at a time (a slot passes straight to the next waiter)
  let loading = 0;
  const loadQueue = [];
  async function inSlot(fn) {
    if (loading >= loadsAtOnce) await new Promise((r) => loadQueue.push(r)); else loading++;
    stats.loadsPeak = Math.max(stats.loadsPeak, loading);
    try { return await fn(); } finally {
      const next = loadQueue.shift();
      if (next) next(); else loading--;
    }
  }
  // one trajectory, with the version of what was read (it may have been stored again since `row` was)
  const load = (row) => inSlot(async () => {
    const got = T.trajectory(row.session);
    if (!got?.gz) return null;
    stats.trajectoriesRead++;
    return { ...await readTrajectory(got.gz), version: got.version };
  });
  // frame index → training image id of one trajectory (cached per stored version). The promise is what is cached, so
  // the many <img> requests of one preview share a single read; a failed read is not kept.
  function frameMap(row) {
    const key = `${row.trajectory_id}:${row.version}`;
    let p = frameMaps.get(key);
    if (p) { frameMaps.delete(key); frameMaps.set(key, p); return p; }
    p = load(row).then((t) => new Map((t?.frames ?? []).filter((f) => Number.isSafeInteger(f.image)).map((f) => [f.frame, f.image])));
    p.catch(() => { if (frameMaps.get(key) === p) frameMaps.delete(key); });
    frameMaps.set(key, p);
    while (frameMaps.size > 16) frameMaps.delete(frameMaps.keys().next().value);
    return p;
  }

  // ---- GET summary
  async function summary(sp, ctx) {
    onlyParams(sp, FILTER_PARAMS);
    const f = filtersOf(sp);
    await backfill();
    const s = A.summary(f);
    const weekAgo = new Date(now() - 7 * DAY).toISOString();
    const week = A.summary({ ...f, since: f.since && f.since > weekAgo ? f.since : weekAgo });
    const body = {
      filters: f,
      totals: { trajectories: s.totals.trajectories, steps: s.totals.steps, frames: s.totals.frames, images: s.images.n,
        bytes: { stored: s.totals.gz_bytes + s.images.bytes, trajectories: s.totals.gz_bytes, uncompressed: s.totals.raw_bytes, images: s.images.bytes },
        labels_checked: s.totals.labels_checked },
      last_7_days: { trajectories: week.totals.trajectories, steps: week.totals.steps },
      by_day: s.byDay, by_operator: s.byOperator, operators: s.operators,
      by_outcome: Object.fromEntries(OUTCOMES.map((o) => [o, s.byOutcome.find((x) => x.outcome === o)?.trajectories ?? 0])),
      recording: s.open,
    };
    ctx.audit('training.summary', { filters: auditFilters(f), counts: { trajectories: s.totals.trajectories } });
    return send(ctx.res, 200, body);
  }
  // ---- GET list
  async function list(sp, ctx) {
    onlyParams(sp, [...FILTER_PARAMS, 'cursor', 'limit']);
    const f = filtersOf(sp), before = cursorParam(sp), limit = intParam(sp, 'limit', 50, 1, MAX_LIST);
    await backfill();
    const rows = A.list(f, { before, limit: limit + 1 });
    const page = rows.slice(0, limit);
    const body = { trajectories: page.map(listItem), next_cursor: rows.length > limit ? String(page.at(-1).seq) : null, limit, total: A.count(f) };
    ctx.audit('training.list', { filters: auditFilters(f, { cursor: before ?? undefined }), counts: { trajectories: page.length } });
    return send(ctx.res, 200, body);
  }
  // ---- GET one (preview)
  async function preview(tid, sp, ctx) {
    onlyParams(sp, ['offset', 'limit']);
    const offset = intParam(sp, 'offset', 0, 0, 10_000_000), limit = intParam(sp, 'limit', 200, 1, MAX_STEPS_PAGE);
    const row = A.byTid(tid);
    if (!row) return send(ctx.res, 404, NOT_FOUND);
    const t = await load(row);
    if (!t) return send(ctx.res, 404, NOT_FOUND);
    const steps = t.steps.slice(offset, offset + limit);
    const body = {
      trajectory: t.header, version: t.version, seq: row.seq, bytes: row.gz_bytes,
      frames: t.frames.map(({ ocr, image, ...f }) => {
        const held = Number.isSafeInteger(image) && T.hasFrame(image);
        return { ...f, image: held, image_url: held ? frameRef(tid, f.frame) : null, ocr_lines: Array.isArray(ocr) ? ocr.length : 0 };
      }),
      steps, total_steps: t.steps.length, offset, limit, next_offset: offset + steps.length < t.steps.length ? offset + steps.length : null,
    };
    ctx.audit('training.preview', { trajectory: tid, counts: { steps: steps.length } });
    return send(ctx.res, 200, body);
  }
  // ---- PUT labels (see "Labels" above: a consumer who already exported this trajectory must export it again)
  async function labels(tid, body, ctx) {
    const given = labelsOf(body);
    const refuse = (code, reason, answer) => { ctx.audit('training.labels_checked', { trajectory: tid, refused: reason }); return send(ctx.res, code, answer); };
    const row = A.select({ trajectoryId: tid })[0];
    const r = row ? await inSlot(() => training.checkLabels(row.session, given, { at: new Date(now()).toISOString() })) : { state: 'gone' };
    if (r.state === 'gone') return refuse(404, 'not_found', NOT_FOUND);
    if (r.state === 'recording') return refuse(409, 'recording', { error: 'this trajectory is still being recorded', conflict: 'recording' });
    if (r.state === 'stale') return refuse(409, 'version', { error: 'this trajectory was changed since you opened it: nothing was saved', conflict: 'version' });
    ctx.audit('training.labels_checked', { trajectory: tid, changed: r.changed > 0, edited: r.edited, counts: { labels: r.labels, changed: r.changed } });
    // (not `trajectories`: an open page from before this would take that for a purge)
    try { notify?.({ action: 'labels_checked', checked: { id: tid, version: r.version }, count: 1 }); } catch (e) { log.warn('training admin: live notice failed', { err: e?.message }); }
    return send(ctx.res, 200, { trajectory_id: tid, version: r.version, changed: r.changed, trajectory: r.header });
  }
  // ---- GET frame image
  async function frame(tid, n, ctx) {
    const row = A.byTid(tid);
    const id = row ? (await frameMap(row)).get(n) : undefined;
    const img = id !== undefined ? A.image(id) : undefined;
    if (!img || img.session !== row.session) { ctx.audit('training.frame', { trajectory: tid, frame: n, found: false }); return send(ctx.res, 404, NOT_FOUND); }
    ctx.audit('training.frame', { trajectory: tid, frame: n, bytes: img.bytes.length });
    ctx.res.writeHead(200, { ...headers, 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `inline; filename="${tid}-${n}.jpg"`, 'Content-Length': String(img.bytes.length) });
    return ctx.res.end(img.bytes);
  }

  // ---- purges
  // orphans: { operator | trajectoryId, after? }: object-only copies, at most orphanScanLimit read per request; the
  // answer's object_scan says whether the scan reached the end (if not, the caller continues with continue_after = next)
  async function purgeSessions(sessions, orphans, ctx, action, extra) {
    const counts = await training.purge(sessions.map((r) => r.session));
    const o = orphans ? await training.purgeOrphans({ ...orphans, limit: orphanScanLimit }).catch((e) => {
      log.warn('training admin: object storage purge scan failed (rows were purged)', { err: e?.message });
      return { trajectories: 0, objects: 0, failed: 1, scanned: 0, complete: false, next: orphans.after ?? undefined };
    }) : null;
    frameMaps.clear();
    const out = { trajectories: counts.trajectories, frames: counts.frames, objects: counts.objects + (o?.objects ?? 0), object_only_trajectories: o?.trajectories ?? 0,
      failed: counts.failed + (o?.failed ?? 0), ...(o ? { object_scan: { scanned: o.scanned, complete: o.complete, ...(o.complete || !o.next ? {} : { next: o.next }) } } : {}) };
    ctx.audit(action, { ...extra, counts: out }, 'warn');
    if (out.trajectories + out.object_only_trajectories > 0) {
      const ids = sessions.map((r) => r.trajectory_id).filter(Boolean);
      try { notify?.({ action: 'purged', trajectories: ids.length <= 100 ? ids : [], count: out.trajectories + out.object_only_trajectories }); } catch (e) { log.warn('training admin: live notice failed', { err: e?.message }); }
    }
    return out;
  }
  async function purgeOne(tid, ctx) {
    const rows = A.select({ trajectoryId: tid });
    if (!rows.length) {
      const o = await training.purgeOrphans({ trajectoryId: tid, limit: 1 }).catch(() => ({ trajectories: 0 }));
      if (!o.trajectories) { ctx.audit('training.purge', { trajectory: tid, found: false }); return send(ctx.res, 404, NOT_FOUND); }
      ctx.audit('training.purge', { trajectory: tid, counts: { trajectories: 0, object_only_trajectories: o.trajectories, objects: o.objects, failed: o.failed } }, 'warn');
      try { notify?.({ action: 'purged', trajectories: [tid], count: 1 }); } catch { /* best effort */ }
      return send(ctx.res, 200, { purged: { trajectories: 0, frames: 0, objects: o.objects, object_only_trajectories: o.trajectories, failed: o.failed } });
    }
    const out = await purgeSessions(rows, null, ctx, 'training.purge', { trajectory: tid });
    return send(ctx.res, 200, { purged: out });
  }
  async function privacyPurge(body, ctx) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('send a JSON object');
    const keys = Object.keys(body);
    for (const k of keys) if (!['operator_sub', 'operator', 'session_id', 'reason', 'continue_after'].includes(k)) throw bad(`unknown field "${String(k).slice(0, 40)}"`);
    const sel = ['operator_sub', 'operator', 'session_id'].filter((k) => body[k] !== undefined && body[k] !== null && body[k] !== '');
    if (sel.length !== 1) throw bad('name exactly one of operator_sub, operator or session_id');
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!reason || reason.length > 500 || CONTROL.test(reason)) throw bad('reason is required: 1-500 characters, no control characters');
    const k = sel[0], v = body[k];
    if (typeof v !== 'string') throw bad(`${k} must be a string`);
    // continuing an object storage scan an earlier answer said was not complete (by operator only: a session is one id)
    const cont = body.continue_after ?? null;
    if (cont !== null && (typeof cont !== 'string' || !TID.test(cont) || k === 'session_id')) throw bad('continue_after must be the object_scan.next of an earlier purge by operator_sub or operator');
    let rows, orphans, target;
    if (k === 'operator_sub') {
      if (!v.trim() || v.length > 512 || CONTROL.test(v)) throw bad('operator_sub must be 1-512 characters with no control characters');
      const op = training.operatorOf(v);
      rows = A.select({ ownerSub: v });
      orphans = op ? { operator: op, after: cont } : null;
      target = { kind: 'operator_sub', operator: op ?? undefined };            // the audit names the pseudonym, never the sub
    } else if (k === 'operator') {
      if (!OPERATOR.test(v)) throw bad('operator must be an operator pseudonym (op- and 16 hex)');
      rows = A.select({ operator: v });
      orphans = { operator: v, after: cont };
      target = { kind: 'operator', operator: v };
    } else {
      if (!SESSION_ID.test(v)) throw bad('session_id must be a session id');
      rows = A.select({ session: v });
      const tid = rows[0]?.trajectory_id ?? training.trajectoryIdOf(v);
      orphans = tid ? { trajectoryId: tid } : null;
      target = { kind: 'session_id', trajectory: tid ?? undefined };
    }
    const out = await purgeSessions(rows, orphans, ctx, 'training.privacy_purge', { target, reason: redactCap(reason, 500), ...(cont ? { continued: true } : {}) });
    return send(ctx.res, 200, { purged: out });
  }

  // ---- export
  function exportOptions(sp, rights) {
    onlyParams(sp, [...FILTER_PARAMS, 'format', 'frames', 'identity', 'cursor', 'limit', 'dry_run']);
    const opts = {
      filters: filtersOf(sp), format: oneOf(sp, 'format', ['raw', 'chat'], 'raw'), frames: oneOf(sp, 'frames', ['none', 'refs', 'inline'], 'none'),
      identity: oneOf(sp, 'identity', ['false', 'true'], 'false') === 'true', after: cursorParam(sp) ?? 0, limit: intParam(sp, 'limit', null, 1, MAX_EXPORT_LIMIT),
      dryRun: oneOf(sp, 'dry_run', ['0', '1'], '0') === '1', nonce: crypto.randomBytes(8).toString('hex'),
    };
    if (opts.identity && !rights.identity) throw Object.assign(new Error('identity export needs TRAINING_IDENTITY_GROUPS'), { status: 403, identityDenied: true });
    return opts;
  }
  // lines of one trajectory as text, with its exact size (inline images counted from their stored size)
  function prepare(t, row, opts) {
    const sizes = opts.frames === 'none' ? new Map() : A.imageSizes(row.session);
    const imgId = new Map((t.frames ?? []).filter((f) => Number.isSafeInteger(f.image) && sizes.has(f.image)).map((f) => [f.frame, f.image]));
    const imageOf = (n) => (imgId.has(n) ? imgId.get(n) : null);
    const identity = opts.identity ? A.identity(row.session) : null;
    const nonce = opts.nonce, pattern = imgPattern(nonce);
    const gen = () => (opts.format === 'chat' ? chatLines : rawLines)(t, { frames: opts.frames, identity, imageOf, nonce });
    let bytes = 0, lines = 0;
    for (const o of gen()) {
      const s = JSON.stringify(o);
      bytes += Buffer.byteLength(s) + 1;
      lines++;
      if (opts.frames !== 'none') for (const m of s.matchAll(pattern)) {
        const n = Number(m[1]);
        bytes += (opts.frames === 'inline' ? dataUrlLength(sizes.get(imgId.get(n))) : frameRef(row.trajectory_id, n).length) - IMG_JSON(nonce, n).length;
      }
    }
    // (an image that went meanwhile, by retention or a purge, becomes an empty data URL: the line stays valid JSON)
    const url = (n) => (opts.frames === 'inline' ? `data:image/jpeg;base64,${A.image(imgId.get(n))?.bytes.toString('base64') ?? ''}` : frameRef(row.trajectory_id, n));
    return { bytes, lines, *text() {
      for (const o of gen()) {
        const s = JSON.stringify(o);
        yield `${opts.frames === 'none' ? s : s.replace(pattern, (_, n) => url(Number(n)))}\n`;
      }
    } };
  }
  async function exportStream(sp, ctx) {
    const opts = exportOptions(sp, ctx.rights);
    const f = opts.filters;
    const auditBase = { filters: auditFilters(f, { format: opts.format, frames: opts.frames, cursor: opts.after || undefined, limit: opts.limit ?? undefined }), identity: opts.identity };
    await backfill();
    if (opts.dryRun) {                         // an estimate from the stored sizes: reads no trajectory, takes no slot
      const est = A.estimate(f, { after: opts.after, limit: opts.limit ?? -1 });
      const bytes = est.raw + (opts.frames === 'inline' ? Math.ceil(est.images * 4 / 3) : 0);
      ctx.audit('training.export_estimate', { ...auditBase, counts: { trajectories: est.trajectories }, bytes });
      return send(ctx.res, 200, { trajectories: est.trajectories, estimated_bytes: bytes, max_bytes: maxExportBytes, over_max: bytes > maxExportBytes,
        note: opts.format === 'chat' ? 'chat lines repeat the prompt and tools per step: expect several times the estimate' : null });
    }
    // the per-person limit first: a refused export reads nothing
    const who = ctx.actorSub;
    if ((running.get(who) ?? 0) >= exportsPerActor) {
      ctx.audit('training.export', { ...auditBase, refused: 'too_many' });
      return send(ctx.res, 429, { error: `at most ${exportsPerActor} exports at a time per person: wait for one to finish` }, { 'Retry-After': '30' });
    }
    running.set(who, (running.get(who) ?? 0) + 1);
    let released = false;
    const release = () => { if (released) return; released = true; const n = (running.get(who) ?? 1) - 1; if (n > 0) running.set(who, n); else running.delete(who); };
    // the first trajectory decides whether anything fits (413 now, with a clear error, rather than an empty file)
    let firstPrep = null;
    try {
      const first = A.next(f, { after: opts.after, limit: 1 })[0];
      const t = first ? await load(first).catch(() => null) : null;
      if (t) {
        firstPrep = { row: first, t, p: prepare(t, first, opts) };
        if (firstPrep.p.bytes > maxExportBytes) {
          release();
          ctx.audit('training.export', { ...auditBase, refused: 'max_bytes', bytes: firstPrep.p.bytes });
          return send(ctx.res, 413, { error: `this export is more than the ${maxExportBytes} bytes one export may hold (TRAINING_EXPORT_MAX_BYTES): its first trajectory alone is ${firstPrep.p.bytes} bytes. Export with frames=refs or frames=none, or narrow the filters.` });
        }
      }
    } catch (e) { release(); throw e; }
    stats.exportsStarted++;
    if (opts.identity) ctx.audit('training.export_identity', { ...auditBase, started: true }, 'warn');   // even if it is cut short
    const res = ctx.res;
    const gz = zlib.createGzip({ level: 6 });
    let aborted = false, done = false;
    const waiters = new Set();
    const wake = () => { for (const w of [...waiters]) w(); waiters.clear(); };
    // (a response also emits 'close' after it finished normally: only an unfinished one was cut short)
    const abort = () => { if (!done && !res.writableFinished) { aborted = true; wake(); } };
    const handle = { abort: () => { abort(); res.destroy(); } };
    live.add(handle);
    res.on('close', abort);
    const stamp = new Date(now()).toISOString().slice(0, 19).replace(/[:T]/g, '-');
    res.writeHead(200, { ...headers, 'Content-Type': 'application/gzip', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `attachment; filename="training-${opts.format}-${stamp}.jsonl.gz"` });
    res.flushHeaders?.();
    const piped = new Promise((resolve) => pipeline(gz, res, (e) => { if (e) abort(); resolve(); }));
    gz.on('drain', wake);
    const write = async (s) => {
      if (aborted) return false;
      if (!gz.write(s)) await new Promise((r) => { waiters.add(r); if (aborted) wake(); });
      return !aborted;
    };
    const flush = () => new Promise((r) => { if (aborted) return r(); waiters.add(r); gz.flush(() => r()); });
    let bytes = 0, lines = 0, count = 0, skipped = 0, lastSeq = opts.after, reason = null, sinceFlush = 0;
    try {
      let after = opts.after, pending = firstPrep;
      firstPrep = null;                          // (only the loop holds it: let go once it was written)
      outer: for (;;) {
        const batch = pending ? [pending.row] : A.next(f, { after, limit: 20 });
        if (!batch.length) break;
        for (const row of batch) {
          if (aborted) break outer;
          if (opts.limit && count >= opts.limit) { reason = 'limit'; break outer; }
          let prep = pending?.row === row ? pending : null;
          pending = null;
          if (!prep) {
            let t = null;
            try { t = await load(row); } catch (e) { log.warn('training export: a stored trajectory could not be read (skipped)', { err: e?.name ?? 'error' }); }
            if (!t) { skipped++; after = lastSeq = row.seq; continue; }
            prep = { row, t, p: prepare(t, row, opts) };
          }
          if (bytes + prep.p.bytes > maxExportBytes) { reason = 'max_bytes'; break outer; }
          for (const line of prep.p.text()) { if (!(await write(line))) break outer; }
          bytes += prep.p.bytes; lines += prep.p.lines; sinceFlush += prep.p.bytes; count++;
          after = lastSeq = row.seq;
          if (count === 1 || sinceFlush >= FLUSH_EVERY) { sinceFlush = 0; await flush(); }
        }
      }
      if (!aborted) {
        const more = reason === 'max_bytes' || A.next(f, { after: lastSeq, limit: 1 }).length > 0;
        const trailer = { record: 'export_end', schema: EXPORT_SCHEMA, format: opts.format, frames: opts.frames, identity: opts.identity, trajectories: count, lines, bytes, skipped,
          truncated: reason === 'max_bytes', reason, next_cursor: more ? String(lastSeq) : null, max_bytes: maxExportBytes, generated_at: new Date(now()).toISOString() };
        await write(`${JSON.stringify(trailer)}\n`);
        gz.end();
      } else gz.destroy();
      await piped;
    } catch (e) {
      log.error('training export failed', { err: e?.message });
      aborted = true;
      gz.destroy(); res.destroy();
    } finally {
      done = true;
      live.delete(handle);
      release();
      ctx.audit(opts.identity ? 'training.export_identity' : 'training.export', { ...auditBase, counts: { trajectories: count, lines, skipped }, bytes,
        truncated: reason === 'max_bytes', aborted: aborted || undefined, next_cursor: reason ? String(lastSeq) : undefined }, opts.identity ? 'warn' : 'info');
    }
    return undefined;
  }

  // ---- the router: rights first (everyone else: the same 404 as any unknown route), then the CSRF header
  async function readJson(req, max = MAX_BODY) {
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > max) throw Object.assign(new Error('too large'), { status: 413 }); chunks.push(c); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { throw bad('the body must be JSON'); }
  }
  function routeOf(method, p) {
    const rest = p.slice(PREFIX.length);
    let m;
    if (rest === '/summary') return { kind: 'summary', method: 'GET' };
    if (rest === '/trajectories') return { kind: 'list', method: 'GET' };
    if (rest === '/export') return { kind: 'export', method: 'GET' };
    if (rest === '/purge') return { kind: 'privacy_purge', method: 'POST' };
    if ((m = rest.match(/^\/trajectories\/([^/]+)$/))) return { kind: method === 'DELETE' ? 'purge' : 'preview', method: method === 'DELETE' ? 'DELETE' : 'GET', tid: m[1] };
    if ((m = rest.match(/^\/trajectories\/([^/]+)\/frames\/(\d{1,6})\.jpg$/))) return { kind: 'frame', method: 'GET', tid: m[1], n: Number(m[2]) };
    if ((m = rest.match(/^\/trajectories\/([^/]+)\/labels$/))) return { kind: 'labels', method: 'PUT', tid: m[1] };
    return { kind: 'unknown', method: null };
  }
  // ctx: { actorSub, rights: { admin, identity }, rlog, requestId }
  async function handle(req, res, url, { actorSub, rights, rlog = log, requestId, draining = false }) {
    const r = routeOf(req.method, url.pathname);
    const audit = (action, fields = {}, level = 'info') => rlog[level]('audit', { event: 'audit', action, actor: actorSub, route: r.kind, ...fields, identity: fields.identity === true, requestId });
    const ctx = { res, rights, actorSub, audit };
    const stateChanging = req.method !== 'GET' && req.method !== 'HEAD';
    // the CSRF header first, exactly as for every other /api route (so a missing one never tells this area apart)
    if (stateChanging && req.headers['x-sp-viewer'] !== '1') { audit('training.denied', { reason: 'csrf', method: req.method }, 'warn'); return send(res, 403, '{"error":"forbidden"}'); }
    if (!rights?.admin) { audit('training.denied', { reason: 'not_training_admin', method: req.method }, 'warn'); return send(res, 404, NOT_FOUND); }
    // a signed-in browser (cookie, or the proxy's sign-in) sends its credentials with any request, also one a page on
    // another site starts (a link, an <img>, a form): only the viewer's own page or an address typed in may use these
    // routes. A bearer client's token can't ride along like that (and API clients send no Sec-Fetch-Site).
    if (!rights.bearer) {
      const site = String(req.headers['sec-fetch-site'] ?? '');
      if (!FETCH_SITES_OK.has(site)) {
        audit('training.denied', { reason: 'cross_site', method: req.method, fetch_site: ['cross-site', 'same-site'].includes(site) ? site : site ? 'other' : 'absent' }, 'warn');
        return send(res, 403, '{"error":"forbidden"}');
      }
    }
    if (r.kind === 'unknown') return send(res, 404, NOT_FOUND);
    if (req.method !== r.method) return send(res, 405, '{"error":"method not allowed"}', { Allow: r.method });
    if (r.tid !== undefined && !TID.test(r.tid)) return send(res, 404, NOT_FOUND);
    try {
      switch (r.kind) {
        case 'summary': return await summary(url.searchParams, ctx);
        case 'list': return await list(url.searchParams, ctx);
        case 'preview': return await preview(r.tid, url.searchParams, ctx);
        case 'frame': onlyParams(url.searchParams, []); return await frame(r.tid, r.n, ctx);
        case 'export':
          if (draining) return send(res, 503, '{"error":"shutting down"}', { 'Retry-After': '30' });
          return await exportStream(url.searchParams, ctx);
        case 'labels': onlyParams(url.searchParams, []); return await labels(r.tid, await readJson(req, MAX_LABELS_BODY), ctx);
        case 'purge': onlyParams(url.searchParams, []); return await purgeOne(r.tid, ctx);
        case 'privacy_purge': onlyParams(url.searchParams, []); return await privacyPurge(await readJson(req), ctx);
        default: return send(res, 404, NOT_FOUND);
      }
    } catch (e) {
      if (e?.identityDenied) { audit('training.denied', { reason: 'identity_not_allowed' }, 'warn'); return send(res, 403, { error: e.message }); }
      // (a body cut short leaves its connection unusable: say so, or the client's next request on it fails)
      if ([400, 413].includes(e?.status) && !res.headersSent) return send(res, e.status, { error: e.message }, e.status === 413 ? { Connection: 'close' } : {});
      throw e;
    }
  }

  return {
    handles: (p) => p === PREFIX || p.startsWith(`${PREFIX}/`),
    handle,
    backfill,
    // graceful shutdown: running exports end now (they are resumable from their last next_cursor)
    abortAll() { for (const h of [...live]) h.abort(); },
    stats: () => ({ ...stats, running: [...running.values()].reduce((a, b) => a + b, 0) }),
  };
}
