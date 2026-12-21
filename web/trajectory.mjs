// Training trajectories: every recording also becomes one trajectory for admins' fine-tune datasets (al-trajectory/1).
// Only the web screen-share recorder exists, so every step is read off pictures by the vision model: source is
// "vision-inferred" on the header and on every step, so real-input data (keystrokes, pointer) can be mixed in later.
//
// JSONL, one record per line, each with "record": the header, then the frame records, then the steps.
//   header  { record: "header", schema: "al-trajectory/1", trajectory_id ("ts-" + 24 hex of HMAC-SHA256(TRAINING_PSEUDONYM_KEY,
//             "trajectory:" + session id): never the session id), started_at, ended_at (exact UTC, the session's own:
//             joinable to the task system by time), app_version, region, operator ("op-" + HMAC-SHA256(key, sub) first
//             16 hex), operator_groups (holding groups as virtual-bucket ids), screen { w, h }, instruction,
//             instruction_source ("inferred" | null), episodes [{ start_step, end_step, instruction }], outcome
//             (done | partial | abandoned | unknown), steps, frames, images, truncated, steps_dropped, ocr_dropped,
//             source: "vision-inferred" }
//             instruction and the episodes' instructions are the task labels, suggested by the AI model. Once a training
//             admin has checked them (applyLabels) the header also has labels_checked: true, labels_checked_at (UTC ISO),
//             labels_edited (their text differs from the AI's) and, when it does, labels_original { instruction,
//             episodes }: the AI's text. Never who checked (audit log only). instruction_source stays what the AI gave
//             (null: it suggested nothing). Additive in al-trajectory/1: absent = not checked.
//   frame   { record: "frame", frame (index in this trajectory), t, w, h, image (training image id | null: not kept, or
//             removed by retention), ocr: [{ text, bbox }] }   one per picture the steps refer to: OCR is stored once
//   step    { record: "step", step, t (UTC ISO ms), dt_ms (since the previous step; the first: since the start),
//             dwell_ms (on the app/window the operator was in), observation { frame_before, frame_after (frame
//             indices), w, h, app, window, url [, incoming, seen] }, action { type, point, bbox, target, role, text, keys,
//             scroll, entered [, duration_ms for wait] }, thought, confidence, source: "vision-inferred" }
//             incoming (only when something came in since the previous step): [{ from: person|ai|system, speaker, text,
//             channel, kind, continues }] what others, an AI assistant or the system said to the operator, each text
//             REDACTED then capped like all training text (the operator's own events keep it verbatim); seen (only when
//             there was one): the latest background gist (redacted). Both additive in al-trajectory/1.
// Idle gaps longer than IDLE_GAP_MS become wait steps. Coordinates are on a 0-1000 grid of the picture.
// Bounded: MAX_LOOKS looks and MAX_OBS pictures per recording (at add time), MAX_STEPS steps and MAX_BYTES serialised
// (OCR goes first, then the oldest steps; step numbers are kept; truncated: true). gzip'd asynchronously, gunzip'd with
// a maxOutputLength. Kept in SQLite (training_* tables) and, encrypted, in the `training` virtual bucket under the
// trajectory id. Images get their own random ids (never the user's frame ids); when the trajectory is stored, images
// none of its frame records refers to are removed (SQLite and object storage). Pictures reach training only while the
// screen reader is on (web/server.mjs): steps come only from its looks. A user deleting the session keeps the
// trajectory and its images (owner decision); retention (RETENTION_TRAINING_*_DAYS) removes them.
// The real sub and session id are kept server-side on the trajectory's SQLite row only (purge by user, audited identity
// export) and never in the trajectory or object keys. Text was redacted at capture (redact.mjs); names and e-mail
// addresses are kept. What came in (incoming, seen) arrives verbatim from the screen reader and is redacted in look()
// before it is kept (trainingLook).
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { redactCap } from '../redact.mjs';
import { groupVbId } from './vb-crypto.mjs';

export const SCHEMA = 'al-trajectory/1';
export const SOURCE = 'vision-inferred';
export const APP_VERSION = '0.3.0';                       // kept equal to package.json "version" (the trajectory header's app_version)
export const IDLE_GAP_MS = 10_000;
export const OUTCOMES = Object.freeze(['done', 'partial', 'abandoned', 'unknown']);
export const MAX_LOOKS = 6_000;                           // validated looks kept per recording
export const MAX_OBS = 12_000;                            // pictures recorded per recording
export const MAX_STEPS = 20_000;                          // steps in one trajectory (the oldest go first)
export const MAX_BYTES = 64 * 1024 * 1024;                // one trajectory, serialised, uncompressed
export const STALE_MS = 24 * 3600_000;                    // a recording row without activity this long is finished
export const MAX_EPISODES = 50, MAX_LABEL = 300;           // episodes in one trajectory, characters in one instruction
const MAX_OCR_LINES = 300, MAX_OCR_TEXT = 300, HEADER_SLACK = 256;
const MAX_IN_STEP = 40, IN_TEXT = 4000, IN_SPEAKER = 120, IN_CHANNEL = 200, SEEN_GIST = 600;
const IN_FROM = ['person', 'ai', 'system'], IN_KINDS = ['message', 'reply', 'comment', 'mention', 'reaction'];
const GUNZIP_MAX = MAX_BYTES + 8 * 1024 * 1024;
const gzipAsync = promisify(zlib.gzip), gunzipAsync = promisify(zlib.gunzip);
const SILENT = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

// ---------------------------------------------------------------- identity
const hmac = (key, what) => {
  if (!Buffer.isBuffer(key) || key.length < 32) throw new TypeError('the pseudonym key must be at least 32 bytes');
  return crypto.createHmac('sha256', key).update(what).digest('hex');
};
export const pseudonym = (key, sub) => `op-${hmac(key, String(sub)).slice(0, 16)}`;
// the trajectory's id in its payload and object key: not the session id (which the sessions table and the owner's
// folders join to a person); the session id stays on the SQLite row only
export const trajectoryId = (key, session) => `ts-${hmac(key, `trajectory:${session}`).slice(0, 24)}`;
export const operatorGroups = (holdingGroups) => [...new Set((Array.isArray(holdingGroups) ? holdingGroups : []).filter((g) => typeof g === 'string' && g).map(groupVbId))].sort();

// ---------------------------------------------------------------- pictures
// { w, h } of a baseline or progressive JPEG (its SOF marker), else null
export function jpegSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const m = buf[i + 1];
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    if ((m >= 0xc0 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      const h = buf.readUInt16BE(i + 5), w = buf.readUInt16BE(i + 7);
      return w && h ? { w, h } : null;
    }
    if (len < 2) return null;
    i += 2 + len;
  }
  return null;
}
// tesseract TSV → [{ text, bbox [x1,y1,x2,y2] on 0-1000 }], one entry per line (words of a block.paragraph.line).
// The page size is the TSV's level-1 row, else { w, h } of the picture. Text is redacted; low-confidence words dropped.
export function ocrLines(tsv, { w = 0, h = 0 } = {}) {
  if (typeof tsv !== 'string' || !tsv) return [];
  let pw = w, ph = h;
  const lines = new Map();
  for (const row of tsv.split('\n').slice(1)) {
    const c = row.split('\t');
    if (c.length < 12) continue;
    const [left, top, width, height, conf] = [6, 7, 8, 9, 10].map((i) => Number(c[i]));
    if (c[0] === '1' && width > 0 && height > 0) { pw = width; ph = height; continue; }
    if (c[0] !== '5') continue;
    const word = c[11].trim();
    if (!word || !(conf >= 60) || ![left, top, width, height].every(Number.isFinite)) continue;
    const key = `${c[2]}.${c[3]}.${c[4]}`;
    const l = lines.get(key) ?? { words: [], x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
    l.words.push(word);
    l.x1 = Math.min(l.x1, left); l.y1 = Math.min(l.y1, top); l.x2 = Math.max(l.x2, left + width); l.y2 = Math.max(l.y2, top + height);
    lines.set(key, l);
  }
  if (!(pw > 0 && ph > 0)) return [];
  const g = (v, d) => Math.round(Math.min(1000, Math.max(0, (v / d) * 1000)));
  const out = [];
  for (const l of lines.values()) {
    if (out.length >= MAX_OCR_LINES) break;
    const text = redactCap(l.words.join(' '), MAX_OCR_TEXT);       // redacted, then capped
    if (text.replace(/[^\p{L}\p{N}]/gu, '').length < 2 && !/\[redacted/.test(text)) continue;
    out.push({ text, bbox: [g(l.x1, pw), g(l.y1, ph), g(l.x2, pw), g(l.y2, ph)] });
  }
  return out;
}

// ---------------------------------------------------------------- what came in, for training (redacted)
// The look as the trainer keeps it: incoming texts, speakers, channels and the seen note redacted, then capped (rule 29);
// anything else of them dropped. Looks without them (older ones) pass unchanged. Idempotent (redacting twice is a no-op).
const red = (v, n) => (typeof v === 'string' && v.trim() ? (redactCap(v.trim(), n).trim() || null) : null);
export function trainingLook(look) {
  if (!look || typeof look !== 'object') return look;
  const { incoming, seen, ...rest } = look;
  const inc = (Array.isArray(incoming) ? incoming.slice(0, MAX_IN_STEP) : []).map((x) => {
    if (!x || typeof x !== 'object' || !IN_FROM.includes(x.from)) return null;
    const text = red(x.text, IN_TEXT);
    if (!text) return null;
    const o = { from: x.from, text, speaker: red(x.speaker, IN_SPEAKER), channel: red(x.channel, IN_CHANNEL), kind: IN_KINDS.includes(x.kind) ? x.kind : null };
    for (const k of Object.keys(o)) if (o[k] === null) delete o[k];
    if (x.continues === true) o.continues = true;
    return o;
  }).filter(Boolean);
  const note = typeof seen === 'string' ? seen : seen && typeof seen === 'object'
    ? [seen.gist, ...(Array.isArray(seen.items) ? seen.items : [])].filter((v) => typeof v === 'string').join(' · ') : null;
  const gist = red(note, SEEN_GIST);
  return { ...rest, ...(inc.length ? { incoming: inc } : {}), ...(gist ? { seen: gist } : {}) };
}

// ---------------------------------------------------------------- the builder (pure)
const ms = (t) => Date.parse(t);
const iso = (t) => new Date(t).toISOString();
const obsOf = (m) => (m && Number.isSafeInteger(m.obs) ? m.obs : null);
const size = (o) => Buffer.byteLength(JSON.stringify(o), 'utf8') + 1;
const NULL_ACTION = { point: null, bbox: null, target: null, role: null, text: null, keys: null, scroll: null, entered: null };
function actionOf(a) {
  return { type: a.type, point: a.point ?? null, bbox: a.bbox ?? null, target: a.target ?? null, role: a.role ?? null, text: a.text ?? null,
    keys: a.keys ?? null, scroll: a.scroll ?? null, entered: a.entered === true ? true : null };
}
// looks:  [{ time, before, after ({ obs } picture refs), look (validated, web/vision.mjs), context }] in any order
// frames: [{ id (obs), time, w, h, image, ocr }] the recording's pictures; meta: { appVersion, region, operator,
// operatorGroups, trajectoryId }; inference: validateInference() output or null; hasImage(id): false for an image that
// is gone (retention): its reference becomes null. truncated: the recording was already capped (looks / pictures).
export function buildTrajectory({ session, looks = [], frames = [], meta = {}, inference = null, hasImage = null, maxBytes = MAX_BYTES, maxSteps = MAX_STEPS, truncated: wasCapped = false }) {
  const pics = new Map(frames.filter((f) => f && Number.isSafeInteger(f.id)).map((f) => [f.id, f]));
  const sorted = [...looks].filter((l) => l && Number.isFinite(ms(l.time))).sort((a, b) => ms(a.time) - ms(b.time));
  let steps = [];
  let ctx = { app: null, window: null, url: null }, ctxSince = ms(session.started_at);
  let lastT = ms(session.started_at), lastObs = null;
  const pic = (id) => (id !== null && pics.has(id) ? id : null);
  const obsv = (before, after) => {
    const f = pics.get(before) ?? pics.get(after);
    return { frame_before: pic(before), frame_after: pic(after), w: f?.w ?? null, h: f?.h ?? null, app: ctx.app ?? null, window: ctx.window ?? null, url: ctx.url ?? null };
  };
  // what came in (also in looks without actions) waits for the next step, in its observation
  let inbox = [], seenNote = null;
  const take = (o) => {
    if (inbox.length) o.incoming = inbox.slice(-MAX_IN_STEP);
    if (seenNote) o.seen = seenNote;
    inbox = []; seenNote = null;
    return o;
  };
  const push = (s) => steps.push({ record: 'step', step: steps.length, ...s, observation: take(s.observation), source: SOURCE });
  const wait = (t, gap) => ({ t: iso(t), dt_ms: gap, dwell_ms: t - ctxSince, observation: obsv(lastObs, lastObs),
    action: { type: 'wait', ...NULL_ACTION, duration_ms: gap }, thought: null, confidence: null });
  let lastLook = lastT;
  for (const l of sorted) {
    const t = ms(l.time), before = obsOf(l.before), after = obsOf(l.after);
    lastLook = t;
    const acts = Array.isArray(l.look?.actions) ? l.look.actions : [];
    if (acts.length && t - lastT > IDLE_GAP_MS) {               // an idle gap: a wait on the screen as it was
      if (lastObs === null) lastObs = before ?? after;
      push(wait(t, t - lastT));
      lastT = t;
    }
    // new in this look's AFTER: goes with its first action (or, without one, the next step)
    const came = trainingLook({ incoming: l.look?.incoming, seen: l.look?.seen ?? null });   // (stored redacted; again is a no-op)
    inbox = [...inbox, ...(came.incoming ?? [])].slice(-MAX_IN_STEP);
    if (came.seen) seenNote = came.seen;
    for (const a of acts) {
      push({ t: iso(t), dt_ms: Math.max(0, t - lastT), dwell_ms: Math.max(0, t - ctxSince), observation: obsv(before ?? after, after),
        action: actionOf(a), thought: a.thought ?? null, confidence: a.confidence ?? l.look?.confidence ?? null });
      lastT = t;
    }
    const next = { app: l.context?.app ?? ctx.app, window: l.context?.window ?? ctx.window, url: l.context?.url ?? null };
    if (next.app !== ctx.app || next.window !== ctx.window) ctxSince = t;
    ctx = next;
    if (after !== null) lastObs = after;
  }
  const end = ms(session.ended_at);
  if (Number.isFinite(end) && steps.length && end - lastT > IDLE_GAP_MS) push(wait(end, end - lastT));
  else if (steps.length && (inbox.length || seenNote)) {     // what came in after the last action (an answer read): a last wait
    const t = Math.max(Number.isFinite(end) ? end : lastLook, lastLook, lastT);
    push(wait(t, t - lastT));
  }

  // bounded: at most maxSteps steps (the oldest go first; numbers are kept)
  let truncated = wasCapped === true, stepsDropped = 0, ocrDropped = false;
  if (steps.length > maxSteps) { stepsDropped = steps.length - maxSteps; steps = steps.slice(stepsDropped); truncated = true; }
  // frame records: the pictures the kept steps refer to, numbered in time order; each serialised once
  const used = [...new Set(steps.flatMap((s) => [s.observation.frame_before, s.observation.frame_after]).filter((x) => x !== null))]
    .map((id) => pics.get(id)).sort((a, b) => (ms(a.time) - ms(b.time)) || (a.id - b.id));
  const index = new Map(used.map((f, i) => [f.id, i]));
  steps = steps.map((s) => ({ ...s, observation: { ...s.observation, frame_before: index.get(s.observation.frame_before) ?? null, frame_after: index.get(s.observation.frame_after) ?? null } }));
  let frameRecs = used.map((f, i) => ({ record: 'frame', frame: i, t: f.time ?? null, w: f.w ?? null, h: f.h ?? null,
    image: Number.isSafeInteger(f.image) && (!hasImage || hasImage(f.image)) ? f.image : null, ocr: Array.isArray(f.ocr) ? f.ocr : [] }));
  const inf = inference ?? validateInference(null, 0);
  let episodes = inf.episodes;
  const header = () => {
    const sizes = new Map();
    for (const f of frameRecs) if (f.w && f.h) sizes.set(`${f.w}x${f.h}`, (sizes.get(`${f.w}x${f.h}`) ?? 0) + 1);
    const [screen] = [...sizes.entries()].sort((a, b) => b[1] - a[1]);
    return {
      record: 'header', schema: SCHEMA, trajectory_id: meta.trajectoryId ?? null, started_at: session.started_at, ended_at: session.ended_at ?? null,
      app_version: meta.appVersion ?? APP_VERSION, region: meta.region ?? null, operator: meta.operator ?? null, operator_groups: meta.operatorGroups ?? [],
      screen: screen ? { w: Number(screen[0].split('x')[0]), h: Number(screen[0].split('x')[1]) } : { w: null, h: null },
      instruction: inf.instruction, instruction_source: inf.instruction_source, episodes, outcome: inf.outcome,
      steps: steps.length, frames: frameRecs.length, images: frameRecs.filter((f) => f.image !== null).length,
      truncated, steps_dropped: stepsDropped, ocr_dropped: ocrDropped, source: SOURCE,
    };
  };
  // bounded: at most maxBytes serialised. OCR goes first; then the oldest steps (and the frames only they showed).
  const sum = (list) => list.reduce((n, x) => n + size(x), 0);
  let total = size(header()) + HEADER_SLACK + sum(frameRecs) + sum(steps);
  if (total > maxBytes) {
    truncated = true; ocrDropped = true;
    frameRecs = frameRecs.map((f) => ({ ...f, ocr: [] }));
    total = size(header()) + HEADER_SLACK + sum(frameRecs) + sum(steps);
  }
  if (total > maxBytes) {
    const refs = new Map(), fsize = new Map(frameRecs.map((f) => [f.frame, size(f)]));
    for (const s of steps) for (const i of new Set([s.observation.frame_before, s.observation.frame_after])) if (i !== null) refs.set(i, (refs.get(i) ?? 0) + 1);
    let cut = 0;
    while (cut < steps.length && total > maxBytes) {
      const s = steps[cut++];
      total -= size(s);
      for (const i of new Set([s.observation.frame_before, s.observation.frame_after])) {
        if (i === null) continue;
        refs.set(i, refs.get(i) - 1);
        if (refs.get(i) === 0) total -= fsize.get(i);
      }
    }
    steps = steps.slice(cut);
    stepsDropped += cut;
    frameRecs = frameRecs.filter((f) => (refs.get(f.frame) ?? 0) > 0);
  }
  if (stepsDropped) {                                        // episodes of dropped steps go; one cut in half is clipped
    const first = steps[0]?.step ?? Infinity;
    episodes = episodes.filter((e) => e.end_step >= first).map((e) => ({ ...e, start_step: Math.max(e.start_step, first) }));
  }
  return { header: header(), frames: frameRecs, steps };
}
export const toJsonl = (t) => [t.header, ...(t.frames ?? []), ...t.steps].map((x) => JSON.stringify(x)).join('\n') + '\n';
// asynchronous: a big trajectory never blocks the event loop
export const gzipTrajectory = (t) => gzipAsync(Buffer.from(toJsonl(t), 'utf8'), { level: 6 });
// the header facts the training data admin lists and filters by (stored as columns next to the gzip)
export const headerMeta = (t) => ({ outcome: t.header.outcome ?? 'unknown', instruction: t.header.instruction ?? null, frames: t.header.frames ?? 0,
  images: t.header.images ?? 0, rawBytes: Buffer.byteLength(toJsonl(t), 'utf8'), checked: t.header.labels_checked === true });
// bounded: a stored (or tampered) object can't inflate past maxOutputLength
export async function readTrajectory(gz, { maxOutputLength = GUNZIP_MAX } = {}) {
  const lines = (await gunzipAsync(gz, { maxOutputLength })).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { header: lines.find((x) => x.record === 'header') ?? lines[0], frames: lines.filter((x) => x.record === 'frame'), steps: lines.filter((x) => x.record === 'step') };
}
// the same trajectory with references to images that are gone set to null (text, OCR and structure stay)
export function pruneImageRefs(t, hasImage) {
  const frames = t.frames.map((f) => (f.image !== null && !hasImage(f.image) ? { ...f, image: null } : f));
  return { header: { ...t.header, images: frames.filter((f) => f.image !== null).length }, frames, steps: t.steps };
}

// ---------------------------------------------------------------- inference at Stop (instruction, episodes, outcome)
export const INFERENCE_PROMPT = `You read the steps an analyst took on their computer, as seen on their shared screen (one line per step:
number, time, app, action, target, typed text or keys). Say what they were trying to do.
Reply with JSON only:
{"instruction": "one sentence: the task, as an instruction someone could follow (e.g. 'Reply to Bob's email about the Q3 report')",
 "episodes": [ {"start_step": 0, "end_step": 7, "instruction": "one sentence for this part of the task"} ],
 "outcome": "done | partial | abandoned | unknown"}
Episodes cover the steps in order and do not overlap; [] if the steps are one task. Use only what the steps show.`;
const MAX_LINES = 400;
export function inferenceText(steps) {
  const q = (v) => `'${String(v).replace(/\s+/g, ' ').slice(0, 80)}'`;
  return steps.slice(0, MAX_LINES).map((s) => {
    const a = s.action, o = s.observation;
    const parts = [s.step, String(s.t).slice(11, 19), `[${o.app ?? '?'}${o.window ? ` / ${String(o.window).slice(0, 60)}` : ''}]`, a.type];
    if (a.target) parts.push(q(a.target));
    if (a.text) parts.push(`typed ${q(a.text)}`);
    if (a.keys) parts.push(`keys ${a.keys.join('+')}`);
    if (a.duration_ms) parts.push(`${Math.round(a.duration_ms / 1000)} s`);
    return parts.join(' ').slice(0, 300);
  }).join('\n');
}
const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v, n) => (typeof v === 'string' && v.trim() ? (redactCap(v.trim(), n).trim() || null) : null);   // redacted, then capped
export function validateInference(d, stepCount) {
  const o = plain(d) ? d : {};
  const instruction = text(o.instruction, MAX_LABEL);
  const n = Number.isSafeInteger(stepCount) ? stepCount : 0;
  const episodes = [];
  let prevEnd = -1;
  for (const e of Array.isArray(o.episodes) ? o.episodes.slice(0, MAX_EPISODES) : []) {
    if (!plain(e) || !Number.isSafeInteger(e.start_step) || !Number.isSafeInteger(e.end_step)) continue;
    if (e.start_step < 0 || e.end_step < e.start_step || e.end_step >= n || e.start_step <= prevEnd) continue;
    const ins = text(e.instruction, MAX_LABEL);
    if (!ins) continue;
    episodes.push({ start_step: e.start_step, end_step: e.end_step, instruction: ins });
    prevEnd = e.end_step;
  }
  const outcome = OUTCOMES.includes(o.outcome) ? o.outcome : 'unknown';
  return { instruction, instruction_source: instruction ? 'inferred' : null, episodes, outcome };
}

// ---------------------------------------------------------------- a training admin's check of the suggested labels
// one label as it is stored: one line, redacted, then capped; null when it isn't text, is empty, is over the cap or has
// control characters
export function labelText(v) {
  if (typeof v !== 'string' || v.length > MAX_LABEL) return null;
  const line = v.replace(/\s+/g, ' ');
  return /[\x00-\x1f\x7f]/.test(line) ? null : text(line, MAX_LABEL);
}
const badLabels = (message) => Object.assign(new Error(message), { status: 400 });
const rangeOf = (e) => `${e?.start_step}-${e?.end_step}`;
// The trajectory with its labels checked: { instruction, episodes: [{ start_step, end_step, instruction }] } as the admin
// left them ("looks good" = unchanged). Only instruction texts change: the episodes must be exactly the stored ranges.
// Answers { trajectory, changed (texts that differ from the stored ones), edited (they differ from the AI's) }; throws
// { status: 400 } for labels that don't fit. An unchanged text is kept as stored (never redacted or cut again).
export function applyLabels(t, { instruction, episodes }, at) {
  const { labels_checked: _c, labels_checked_at: _a, labels_edited: _e, labels_original: kept, ...h } = t.header;
  const stored = Array.isArray(h.episodes) ? h.episodes : [];
  const given = new Map((Array.isArray(episodes) ? episodes : []).map((e) => [rangeOf(e), e]));
  if (!Array.isArray(episodes) || episodes.length !== stored.length || given.size !== stored.length || !stored.every((e) => given.has(rangeOf(e)))) {
    throw badLabels('episodes must be the trajectory\'s own, each once, with its start_step and end_step unchanged');
  }
  let changed = 0;
  const pick = (was, now, what) => {
    if (typeof was === 'string' && was && now === was) return was;
    const v = labelText(now);
    if (!v) throw badLabels(`${what} must be 1-${MAX_LABEL} characters, no control characters`);
    if (v !== was) changed++;
    return v;
  };
  const next = { instruction: pick(h.instruction, instruction, 'instruction'), episodes: stored.map((e) => ({ ...e, instruction: pick(e.instruction, given.get(rangeOf(e)).instruction, 'each episode\'s instruction') })) };
  const original = kept ?? { instruction: h.instruction ?? null, episodes: stored };
  const edited = next.instruction !== original.instruction || next.episodes.some((e, i) => e.instruction !== original.episodes?.[i]?.instruction);
  return { changed, edited, trajectory: { ...t, header: { ...h, ...next, labels_checked: true, labels_checked_at: at, labels_edited: edited, ...(edited ? { labels_original: original } : {}) } } };
}

// ---------------------------------------------------------------- the pipeline (SQLite + the training vb)
// stored trajectories one purgeOrphans call reads at most (each is fetched and gunzipped): the caller continues the scan
export const ORPHAN_SCAN_LIMIT = 100;
// db: the SQLite store (db.training); s3: the S3 store (putTraining/getTraining/deleteTraining/listTraining) or null.
// Capture methods are no-ops while training is disabled. Content is never logged.
// isRecording(sub, session): whether that recording is still going (stale rows of live recordings are left alone).
export function createTrainingPipeline({ db, s3 = null, training = { enabled: true, captureFrames: true }, pseudonymKey, region = 'local', appVersion = APP_VERSION,
  log = SILENT, maxLooks = MAX_LOOKS, maxObs = MAX_OBS, maxBytes = MAX_BYTES, staleMs = STALE_MS, isRecording = () => false }) {
  const T = db.training;
  const enabled = training?.enabled === true;
  const uploads = new Map();                 // session → its frame uploads in flight (each recording flushes only its own)
  const finishing = new Map();               // session → its finish in progress (one at a time per recording)
  const track = (session, p) => {
    let set = uploads.get(session);
    if (!set) uploads.set(session, (set = new Set()));
    set.add(p);
    const done = () => { set.delete(p); if (!set.size && uploads.get(session) === set) uploads.delete(session); };
    p.then(done, done);
  };
  async function flush(session) { for (let set = uploads.get(session); set?.size; set = uploads.get(session)) await Promise.allSettled([...set]); }
  const tidOf = (row) => row.trajectory_id ?? (pseudonymKey ? trajectoryId(pseudonymKey, row.session) : null);
  const capped = (session, what, max) => { if (T.markTruncated(session)) log.warn(`training telemetry: ${what} capped for a recording (trajectory marked truncated)`, { session, max }); };

  // the trajectory to object storage; marked uploaded only if it is still the version written (a rewrite re-arms it).
  // One at a time per recording, in order, and a version already replaced is not sent: a slow older upload can never
  // land on top of a newer one. Answers true (uploaded), false (failed: retried later) or null (nothing to keep: purged
  // meanwhile, the object went again; or replaced, whose own upload follows).
  const sending = new Map();                 // session → its last trajectory upload
  function upload(session, tid, gz, version) {
    if (!s3 || !tid) return Promise.resolve(false);
    const p = (sending.get(session) ?? Promise.resolve()).then(() => send(session, tid, gz, version));
    sending.set(session, p);
    const done = () => { if (sending.get(session) === p) sending.delete(session); };
    p.then(done, done);
    return p;
  }
  async function send(session, tid, gz, version) {
    try {
      if (T.meta(session)?.version !== version) return null;
      await s3.putTraining('trajectory', tid, gz);
      // purged while it was uploading: the object goes again (never left behind for a trajectory that no longer exists)
      if (!T.byTrajectoryId(tid)) { await removeObject('trajectory', tid); return null; }
      T.markUploaded(session, version); return true;
    } catch (e) {
      log.warn('training trajectory upload failed (kept in SQLite, retried at the next sweep or start)', { err: e?.message });
      return false;
    }
  }
  // delete one training object; a failure is kept (training_deletes) and retried by the next purge or sweep
  async function removeObject(kind, id) {
    if (!s3) return false;
    try { await s3.deleteTraining(kind, id); T.doneDelete(kind, id); return true; } catch (e) {
      T.queueDelete(kind, id);
      log.warn('training object delete failed (retried at the next sweep)', { kind, err: e?.message });
      return false;
    }
  }
  async function retryDeletes(limit = 500) {
    if (!s3) return 0;
    let n = 0;
    for (const d of T.pendingDeletes(limit)) { if (!(await removeObject(d.kind, d.id))) break; n++; }
    return n;
  }
  async function retryUploads(limit = 500) {
    if (!s3) return 0;
    let n = 0;
    for (const f of T.pendingFrames(limit)) {
      if (uploads.has(f.session)) continue;                   // its recording's own upload is still in flight
      try { await s3.putTraining('frame', f.id, f.blob); } catch (e) {
        log.warn('training frame upload retry failed (retried later)', { err: e?.message });
        return n;
      }
      // purged (or swept) while it was uploading: what was put goes again, as on the live path
      if (T.hasFrame(f.id)) { T.markFrameUploaded(f.id); n++; } else await removeObject('frame', f.id);
    }
    for (const r of T.pendingTrajectories(limit)) {
      if (finishing.has(r.session)) continue;
      const up = await upload(r.session, tidOf(r), r.gz, r.version);
      if (up === false) return n;                             // object storage failing: the rest waits for the next retry
      if (up) n++;
    }
    return n;
  }
  async function infer(ai, draft) {
    if (!ai || !draft.steps.length) return null;
    try {
      return validateInference(await ai.json(INFERENCE_PROMPT, inferenceText(draft.steps), { timeoutMs: 60_000 }), draft.header.steps + draft.header.steps_dropped);
    } catch (e) {
      log.warn('training telemetry: the stop-time inference failed (instruction left empty)', { err: e?.name ?? 'error' });
      return null;
    }
  }
  async function finish(session, { endedAt, ai }) {
    const row = T.meta(session);
    if (!row) return null;
    if (row.status === 'done') { const r = T.trajectory(session); return r?.gz ? (await readTrajectory(r.gz)).header : null; }
    const tid = tidOf(row);
    const ended = typeof endedAt === 'string' && Number.isFinite(Date.parse(endedAt)) ? endedAt : row.last_at ?? row.started_at;
    const opts = { session: { started_at: row.started_at, ended_at: ended }, looks: T.looksOf(session), frames: T.obsOf(session), hasImage: T.hasFrame, maxBytes,
      meta: { appVersion, region, operator: row.operator, operatorGroups: row.operator_groups, trajectoryId: tid }, truncated: row.truncated === 1 };
    let t = buildTrajectory({ ...opts, inference: null });
    const client = typeof ai === 'function' ? await Promise.resolve().then(ai).catch(() => null) : ai;
    const inf = await infer(client, t);
    if (inf) t = buildTrajectory({ ...opts, inference: inf });
    const gz = await gzipTrajectory(t);
    const version = T.store(session, { gz, endedAt: t.header.ended_at, steps: t.header.steps, truncated: t.header.truncated, trajectoryId: tid , meta: headerMeta(t) });
    if (version === null) return null;                           // purged while it was being finished: nothing is written back
    await flush(session);                                      // this recording's frames first (never another's)
    await pruneUnused(session, t);
    await upload(session, tid, gz, version);
    return t.header;
  }
  // The recording's training images that no frame record of its stored trajectory refers to (pictures no look compared,
  // or ones the size caps cut): nothing could ever use them, so they go now, from SQLite and from object storage (a
  // failed object delete is queued in training_deletes and retried, like a purge's).
  async function pruneUnused(session, t) {
    const used = new Set(t.frames.map((f) => f.image).filter((id) => Number.isSafeInteger(id)));
    const unused = T.framesOf(session).filter((id) => !used.has(id));
    if (!unused.length) return 0;
    T.deleteFrames(unused);
    for (const id of unused) await removeObject('frame', id);
    log.debug('training telemetry: images no step refers to removed', { session, images: unused.length });
    return unused.length;
  }
  // one finish per recording at a time; never throws
  function finalize(session, opts = {}) {
    if (!enabled && opts.force !== true) return Promise.resolve(null);
    const running = finishing.get(session);
    if (running) return running;
    const p = finish(session, opts).catch((e) => {
      log.error('training telemetry: the trajectory could not be written (left open, finished at the next start or sweep)', { session, err: e?.message });
      return null;
    }).finally(() => { if (finishing.get(session) === p) finishing.delete(session); });
    finishing.set(session, p);
    return p;
  }

  return {
    enabled,
    // A recording started: its trajectory row (operator pseudonym, trajectory id; the real sub and session id on the row only).
    async begin({ session, startedAt, sub, name = null, holdingGroups = [] }) {
      if (!enabled || !session || !startedAt) return;
      const who = String(sub ?? 'local');
      T.begin({ session, trajectoryId: trajectoryId(pseudonymKey, session), ownerSub: who, ownerName: name, operator: pseudonym(pseudonymKey, who), operatorGroups: operatorGroups(holdingGroups), startedAt });
    },
    // A picture the page sent: recorded once (size, OCR) for the steps, and its image kept for training (independent of
    // "Keep screenshots") when TRAINING_CAPTURE_FRAMES=1, under its own random id. Answers { obs, image, w, h } or null.
    async frame({ session, id, time, buf, ocr = [] }) {
      if (!enabled || !session || !Buffer.isBuffer(buf)) return null;
      const row = T.meta(session);
      if (!row || row.status !== 'recording') return null;
      const size = jpegSize(buf) ?? { w: null, h: null };
      // (the image gets a new random id in the store: never the user's frame id for the same picture)
      const got = T.addObs({ session, id, time, w: size.w, h: size.h, ocr, image: training.captureFrames ? buf : null }, maxObs);
      if (!got) { capped(session, 'pictures', maxObs); return null; }
      if (got.image !== null && s3) {
        track(session, s3.putTraining('frame', got.image, buf).then(() => (T.hasFrame(got.image) ? T.markFrameUploaded(got.image) : removeObject('frame', got.image)),
          (e) => log.warn('training frame upload failed (kept in SQLite, retried at the next sweep or start)', { err: e?.message })));
      }
      return { obs: got.obs, image: got.image, w: size.w, h: size.h };
    },
    // One validated look of the screen reader (web/vision.mjs onLook): kept as it comes (survives a restart), with
    // its pictures by id only (their OCR is stored once, with the picture).
    async look(session, l) {
      if (!enabled || !session || !l) return;
      const row = T.meta(session);
      if (!row || row.status !== 'recording') return;
      const ref = (m) => (m && Number.isSafeInteger(m.obs) ? { obs: m.obs } : null);
      // what came in is redacted here, before anything of it is kept (SQLite, the trajectory, exports)
      if (!T.addLook(session, { time: l.time, before: ref(l.before), after: ref(l.after), look: trainingLook(l.look), context: l.context ?? null }, maxLooks)) capped(session, 'looks', maxLooks);
    },
    // After Stop: build, infer (text only), gzip, store, upload. Awaitable (tests); never throws.
    finalize,
    // The post-stop finalisation calls this: it returns at once (the inference can take a minute) and is tracked.
    // ai: the model client, or a function giving it (resolved inside, not in the caller's chain).
    finalizeLater(session, opts = {}) { void finalize(session, opts); },
    // wait for a recording's (or every) finish and uploads in progress
    async settled(session = null) {
      for (;;) {
        const fins = session ? [finishing.get(session)].filter(Boolean) : [...finishing.values()];
        const ups = session ? [...(uploads.get(session) ?? [])] : [...uploads.values()].flatMap((x) => [...x]);
        if (!fins.length && !ups.length) return;
        await Promise.allSettled([...fins, ...ups]);
      }
    },
    // At start-up: trajectories left open by a restart (their recording is over) are finished without inference, and
    // uploads that failed are retried.
    async recover({ isRecording: rec = isRecording, endedAtOf = () => null } = {}) {
      let finished = 0;
      if (!enabled) return { finished, uploaded: 0 };
      for (const r of T.open()) {
        if (rec(r.owner_sub, r.session)) continue;
        if (await finalize(r.session, { endedAt: endedAtOf(r.session), ai: null })) finished++;
      }
      const uploaded = await retryUploads();
      if (finished || uploaded) log.info('training telemetry: recovered after a restart', { finished, uploaded });
      return { finished, uploaded };
    },
    // Retention (web/retention.mjs training hook; web/server.mjs installs it always: training data that exists is kept
    // only as long as RETENTION_TRAINING_*_DAYS say, even after TRAINING_ENABLED is turned off):
    //  1. recording rows idle for staleMs whose recording is over: finished, ended at their last activity;
    //  2. images older than framesCutoffIso go (trajectories keep text, OCR and structure; image refs become null);
    //  3. rows of any status whose last activity is before cutoffIso go, with their looks, pictures and images;
    //  4. uploads that failed are retried; 5. objects only object storage still has go by their upload time.
    async sweep({ cutoffIso, framesCutoffIso, now = Date.now() }) {
      const counts = { trajectories: 0, frames: 0, stale_finished: 0, uploads_retried: 0 };
      for (const r of T.staleOpen(new Date(now - staleMs).toISOString())) {
        if (finishing.has(r.session) || isRecording(r.owner_sub, r.session)) continue;
        if (await finalize(r.session, { endedAt: r.last_at ?? r.started_at, ai: null, force: true })) counts.stale_finished++;
      }
      const gone = T.expiredFrames(framesCutoffIso);
      const touched = new Set(gone.map((f) => f.session));
      T.deleteFrames(gone.map((f) => f.id));
      counts.frames = gone.length;
      for (const f of gone) if (s3) await s3.deleteTraining('frame', f.id).catch((e) => log.warn('training frame delete failed (retried at the next sweep)', { err: e?.message }));
      for (const session of touched) {
        // read again when an admin's label check was stored meanwhile (false): it must never be undone
        for (let version = false; version === false;) {
          const row = T.meta(session), got = row?.status === 'done' && !finishing.has(session) ? T.trajectory(session) : null;
          if (!got) break;
          const t = pruneImageRefs(await readTrajectory(got.gz), T.hasFrame);
          const gz = await gzipTrajectory(t);
          version = T.store(session, { gz, endedAt: t.header.ended_at, steps: t.header.steps, truncated: t.header.truncated, framesPruned: true, trajectoryId: tidOf(row), meta: headerMeta(t), ifVersion: got.version });
          if (version) await upload(session, tidOf(row), gz, version);
        }
      }
      for (const r of T.expiredTrajectories(cutoffIso)) {
        if (finishing.has(r.session)) continue;
        const fids = T.framesOf(r.session), tid = tidOf(r);
        T.deleteTrajectory(r.session);                          // its looks, pictures and images go with it
        counts.trajectories++;
        counts.frames += fids.length;
        if (s3) {
          if (tid) await removeObject('trajectory', tid);
          for (const id of fids) await removeObject('frame', id);
        }
      }
      counts.uploads_retried = await retryUploads();         // (training off too: label checks and pruning still rewrite)
      await retryDeletes();
      if (s3) {
        for (const o of await s3.listTraining('frame').catch(() => [])) {
          if (o.lastModified < Date.parse(framesCutoffIso) && !T.hasFrame(o.id)) { await s3.deleteTraining('frame', o.id).catch(() => {}); counts.frames++; }
        }
        for (const o of await s3.listTraining('trajectory').catch(() => [])) {
          if (o.lastModified < Date.parse(cutoffIso) && !T.byTrajectoryId(o.id)) { await s3.deleteTraining('trajectory', o.id).catch(() => {}); counts.trajectories++; }
        }
      }
      return { byVb: { training: counts } };
    },
    // A training admin checked the AI-suggested labels of a finished trajectory, `version` being the one they looked at
    // (web/training-admin.mjs). Rewritten like retention does: SQLite first, then object storage in the background (tracked
    // by settled(); a failed upload is retried by the sweep). done_seq stays. Answers { state }: 'saved' (+ version, header,
    // changed, edited, labels), or nothing written: 'gone' (purged or expired, also while saving), 'recording', 'stale'
    // (stored again since). Throws { status: 400 } for labels that don't fit the trajectory.
    async checkLabels(session, { version, instruction, episodes }, { at = new Date().toISOString() } = {}) {
      const row = T.meta(session);
      if (!row) return { state: 'gone' };
      if (row.status !== 'done') return { state: 'recording' };
      const got = row.version === version ? T.trajectory(session) : null;
      if (!got) return { state: 'stale' };
      const { trajectory: t, changed, edited } = applyLabels(await readTrajectory(got.gz), { instruction, episodes }, at);
      const gz = await gzipTrajectory(t);
      const v = T.store(session, { gz, endedAt: t.header.ended_at, steps: t.header.steps, truncated: t.header.truncated, trajectoryId: tidOf(row), meta: headerMeta(t), ifVersion: version });
      if (v === null) return { state: 'gone' };
      if (v === false) return { state: 'stale' };
      track(session, upload(session, tidOf(row), gz, v));
      return { state: 'saved', version: v, header: t.header, changed, edited, labels: 1 + t.header.episodes.length };
    },
    // Privacy / admin purge (web/training-admin.mjs): every trajectory row of these sessions (any status, a recording
    // still going included: it records nothing more) goes at once with its looks, pictures and images, in SQLite and in
    // object storage. A finish or upload still in flight for one of them writes nothing back (store answers null,
    // an upload deletes what it put). Failed object deletes are kept and retried. Answers { trajectories, frames, objects, failed }.
    async purge(sessions) {
      const counts = { trajectories: 0, frames: 0, objects: 0, failed: 0 };
      const objects = [];
      for (const session of new Set(sessions)) {
        const row = T.meta(session);
        if (!row) continue;
        const fids = T.framesOf(session), tid = tidOf(row);
        T.deleteTrajectory(session);
        counts.trajectories++;
        counts.frames += fids.length;
        if (tid) objects.push(['trajectory', tid]);
        for (const id of fids) objects.push(['frame', id]);
      }
      if (s3) {
        for (const [kind, id] of objects) { if (await removeObject(kind, id)) counts.objects++; else counts.failed++; }
        await retryDeletes();
      }
      return counts;
    },
    // Trajectories only object storage still holds (a lost data volume): the one with this id, or every one whose header
    // names this operator pseudonym, goes with the images its frame records name. Bounded: one call reads at most
    // `limit` stored trajectories (in id order, after `after`; copies SQLite still holds are skipped and not counted)
    // and says whether the scan reached the end; if not, call again with after = next.
    // Answers { trajectories, objects, failed, scanned, complete, next? }.
    async purgeOrphans({ operator = null, trajectoryId: wanted = null, limit = ORPHAN_SCAN_LIMIT, after = null } = {}) {
      const counts = { trajectories: 0, objects: 0, failed: 0, scanned: 0, complete: true };
      if (!s3 || (!operator && !wanted)) return counts;
      const ids = wanted ? [String(wanted)] : (await s3.listTraining('trajectory')).map((o) => String(o.id)).filter((id) => after === null || id > after).sort();
      const held = (id) => !!T.byTrajectoryId(id);
      let i = 0;
      for (; i < ids.length && counts.scanned < limit; i++) {
        const id = ids[i];
        if (held(id)) continue;                                // purged with its row (or not this person's to purge here)
        counts.scanned++;
        const body = await s3.getTraining('trajectory', id).catch(() => null);
        if (!body) continue;
        let t = null; try { t = await readTrajectory(body); } catch { /* unreadable: left to retention */ }
        if (!t || (operator && t.header?.operator !== operator)) continue;
        counts.trajectories++;
        for (const f of t.frames) if (Number.isSafeInteger(f.image)) { if (await removeObject('frame', f.image)) counts.objects++; else counts.failed++; }
        if (await removeObject('trajectory', id)) counts.objects++; else counts.failed++;
      }
      while (i < ids.length && held(ids[i])) i++;
      if (i < ids.length) { counts.complete = false; counts.next = ids[i - 1]; }
      return counts;
    },
    // pseudonyms with this install's key (privacy purges by sub or by session); null without a key
    operatorOf: (sub) => (pseudonymKey ? pseudonym(pseudonymKey, String(sub)) : null),
    trajectoryIdOf: (session) => (pseudonymKey ? trajectoryId(pseudonymKey, String(session)) : null),
    // read side (tests, the training data admin)
    async read(session) { const r = T.trajectory(session); return r?.gz ? readTrajectory(r.gz) : null; },
    framesOf: (session) => T.framesOf(session),
    hasImage: (id) => T.hasFrame(id),
    hasFrame: (id) => T.hasFrame(id),
  };
}
