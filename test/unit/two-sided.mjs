// Two-sided capture: the screen reader's look also records what came in for the user (incoming: person / ai / system)
// and a low-priority Seen note, as events interleaved with the user's own actions.
//   (a) validateLook: strict types, enums and caps for incoming and seen; model junk never throws
//   (b) the reader: dedupe across looks, an AI answer streamed over looks joined into ONE event, terminal output that
//       grows, the user's own sent message never incoming, verbatim text, order after the look's actions, reset/forget,
//       nothing of it handed to the trainer
//   (c) web/server.mjs end to end (fake vision model): /api/feed returns them verbatim, the training trajectory never
//       holds incoming text, deleting the session cascades them
//   (d) multi-user (proxy sign-in): Bob never sees Alice's received events
//   node test/unit/two-sided.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createRequire } from 'node:module';
import { validateLook, createScreenReader, joinGrowth, INCOMING_CAPS, SEEN_CAPS } from '../../web/vision.mjs';
import { loadConfig } from '../../web/config.mjs';
import { startServer } from '../../web/server.mjs';
import { startFakeAi } from '../lib/fake-ai.mjs';

const req = createRequire(import.meta.url);
const encodeJpeg = req('../../vendor/jpeg-js/encoder.js');
let failed = 0;
const ok = (c, m) => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'al-two-sided-'));
const cleanups = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) return null; await sleep(100); } };
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const call = async (port, p, opts = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, opts);
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, j, text };
};
const jpeg = (w, h, seed = 0) => {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) { data[i * 4] = (i * 7 + seed * 31) & 255; data[i * 4 + 1] = (i * 3 + seed * 17) & 255; data[i * 4 + 2] = seed * 50 & 255; data[i * 4 + 3] = 255; }
  return Buffer.from(encodeJpeg({ data, width: w, height: h }, 80).data);
};
const quiet = { debug() {}, info() {}, warn() {}, error() {}, log() {}, child() { return quiet; } };
// a token-looking string: user events keep received text verbatim (owner decision D2), never "[redacted:...]"
const TOKEN = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'.slice(0, 36)}`;

// ====================================================================== (a) validateLook
{
  const junk = [null, undefined, 'text', 42, [], { incoming: 'no' }, { incoming: [null, 7, 'x', [], {}] }, { incoming: [{ from: 'alien', text: 'hi' }] },
    { incoming: [{ from: 'person', text: 42 }] }, { incoming: [{ from: 'person', text: '   ' }] }, { incoming: [{ from: 'person', text: 'null' }] },
    { seen: 7 }, { seen: [] }, { seen: { gist: 42, items: 'x' } }, { incoming: { length: 3, 0: { from: 'person', text: 'x' } } }];
  ok(junk.every((g) => { try { const v = validateLook(g); return Array.isArray(v.incoming) && v.incoming.length === 0 && v.seen === null; } catch { return false; } }),
    'validate: model junk gives no incoming and no seen (never throws)');

  const v = validateLook({
    actions: [{ type: 'type', target: 'Message', text: 'On my way', entered: true }],
    incoming: [
      { from: 'person', speaker: ' Bob Smith ', text: `  Here is the key ${TOKEN}\n  second line `, channel: 'Messenger | Bob Smith', kind: 'reply', confidence: 0.9, extra: 'x', __proto__: { evil: 1 } },
      { from: 'person', speaker: 'You', text: 'something I said' },                    // the user's own message
      { from: 'person', speaker: 'Bob Smith', text: 'On my way' },                      // = what the user typed and sent
      { from: 'Assistant', speaker: 'ChatGPT', text: 'Sure, here you go.' },             // alias → ai
      { from: 'system', speaker: 'bash', text: 'x'.repeat(5000) + 'END' },                // terminal: the newest part
      { from: 'person', speaker: 'Carol', text: 'low', confidence: 0.1 },               // too unsure
      { from: 'person', speaker: 'Dan', text: 'kinds', kind: 'shout' },                 // unknown kind dropped, item kept
      { from: 'person', speaker: 'Eve\u0000\u202e', text: 'ctl\u0007 chars\u200b', channel: 'c'.repeat(500) },
      { from: 'person', speaker: 'Bob Smith', text: `Here is the key ${TOKEN}\nsecond line`, channel: 'Messenger | Bob Smith' },   // the same, again
      { from: 'person', speaker: 'Frank', text: '[hidden]' },
    ],
    seen: { gist: 'A news site with headlines about rates.', items: ['Rates rise', 9, '', 'Markets fall', ...Array.from({ length: 30 }, (_, i) => `Item ${i} ${'z'.repeat(300)}`)] },
  });
  const by = (s) => v.incoming.find((x) => x.speaker === s);
  const bob = by('Bob Smith');
  ok(bob && bob.from === 'person' && bob.text === `Here is the key ${TOKEN}\n  second line` && bob.channel === 'Messenger | Bob Smith' && bob.kind === 'reply' && !('extra' in bob) && !('evil' in bob),
    `validate: a person's message is kept verbatim (token as-is, line breaks kept), with speaker, channel, kind ${JSON.stringify(bob)}`);
  ok(!v.incoming.some((x) => /something I said|On my way/.test(x.text)), 'validate: the user\'s own messages (speaker "You", or what they typed and sent) are never incoming');
  ok(by('ChatGPT')?.from === 'ai', 'validate: "assistant" is read as from: ai');
  const term = by('bash');
  ok(term?.from === 'system' && term.text.length === INCOMING_CAPS.text && term.text.endsWith('END'), `validate: terminal output capped to its LAST ${INCOMING_CAPS.text} characters`);
  ok(!by('Carol') && by('Dan') && !('kind' in by('Dan')), 'validate: low-confidence items dropped; an unknown kind is left out, the item kept');
  const eve = v.incoming.find((x) => x.text.startsWith('ctl'));
  ok(eve && eve.text === 'ctl chars' && eve.speaker === 'Eve' && eve.channel.length === INCOMING_CAPS.channel, `validate: control/bidi characters stripped, channel capped ${JSON.stringify(eve)}`);
  ok(v.incoming.filter((x) => x.speaker === 'Bob Smith').length === 1, 'validate: the same message twice in one look is one item');
  ok(by('Frank')?.text === '[hidden]', 'validate: a hidden field stays "[hidden]"');
  ok(v.seen && v.seen.gist === 'A news site with headlines about rates.' && v.seen.items.length <= SEEN_CAPS.items && v.seen.items[0] === 'Rates rise' && v.seen.items[1] === 'Markets fall'
    && v.seen.gist.length + v.seen.items.join('').length <= SEEN_CAPS.total && v.seen.items.every((x) => typeof x === 'string' && x.length <= SEEN_CAPS.item),
    `validate: seen is a gist + at most ${SEEN_CAPS.items} items, ≤ ${SEEN_CAPS.total} characters in all (${v.seen && v.seen.gist.length + v.seen.items.join('').length})`);
  ok(validateLook({ seen: { gist: 'g'.repeat(5000) } }).seen.gist.length <= SEEN_CAPS.gist, 'validate: a huge seen gist is capped');
  ok(validateLook({ seen: { gist: `see ${TOKEN}` } }).seen.gist.includes('[redacted'), 'validate: seen notes are screen content: redacted like OCR text');
  const many = validateLook({ incoming: Array.from({ length: 500 }, (_, i) => ({ from: 'person', speaker: `P${i}`, text: `m${i} ${'y'.repeat(9000)}` })) });
  ok(many.incoming.length === INCOMING_CAPS.items && many.incoming.every((x) => x.text.length <= INCOMING_CAPS.text), `validate: at most ${INCOMING_CAPS.items} incoming items per look, text ≤ ${INCOMING_CAPS.text}`);
  ok(joinGrowth('The capital of', 'The capital of France is Paris.') === 'The capital of France is Paris.'
    && joinGrowth('Step one: open the settings page and', 'open the settings page and click Save.') === 'Step one: open the settings page and click Save.'
    && joinGrowth('Full answer here.', 'answer here') === 'Full answer here.' && joinGrowth('Hello there', 'Something else entirely') === null,
    'joinGrowth: streamed growth, scrolled overlap, an already-logged part, and a different message');
}

// ====================================================================== (b) the screen reader
{
  const store = new Map(), order = [], toTrainer = [];
  let n = 0;
  const T = (i) => `2026-12-18T10:00:${String(i).padStart(2, '0')}.000Z`;
  const answers = [];
  const client = { json: async () => answers.shift() ?? { actions: [] } };
  const r = createScreenReader({ ai: async () => client, log: quiet, settleMs: 1, maxWaitMs: 1000, newId: () => `ev-${String(++n).padStart(4, '0')}`,
    record: async (e) => { store.set(e.id, e); order.push(e.id); }, drop: async (id) => { store.delete(id); }, onLook: (l) => toTrainer.push(l) });
  const look = async (i, a) => { answers.push({ app: 'Chrome', window: a.window ?? 'Chat', confidence: 0.9, actions: [], ...a }); r.frame(Buffer.from(`f${i}`), T(i), `Title ${i}`); await sleep(30); await r.flush(); };
  r.reset('sess-1');
  const AI1 = 'Paris is the capital', AI2 = 'Paris is the capital of France. It lies', AI3 = 'Paris is the capital of France. It lies on the Seine and has about two million people.';
  await look(1, { window: 'Messenger | Bob Smith', actions: [{ type: 'click', target: 'Chat', role: 'button' }],
    incoming: [{ from: 'person', speaker: 'Bob Smith', text: `Can you check ${TOKEN}?`, channel: 'Bob Smith' }], seen: { gist: 'Chat list with 5 conversations.', items: ['Alice: lunch?'] } });
  await look(2, { window: '#ops-team - Slack', actions: [{ type: 'type', target: 'Message', text: 'Looking now', entered: true }],
    incoming: [
      { from: 'person', speaker: 'Bob Smith', text: `Can you check ${TOKEN}?`, channel: 'Bob Smith' },                        // still on screen
      { from: 'person', speaker: 'Carol King', text: 'Deploy is red', channel: '#ops-team' },
      { from: 'person', speaker: 'Dan Brown', text: 'On it', channel: '#ops-team' },
      { from: 'person', speaker: 'Bob Smith', text: 'Looking now', channel: '#ops-team' }],                                       // the user's own
    seen: { gist: 'Chat list with 5 conversations.', items: ['Alice: lunch?'] } });                                               // same note again
  await look(3, { window: 'ChatGPT', incoming: [{ from: 'ai', speaker: 'ChatGPT', text: AI1, channel: 'Capital of France' }] });
  await look(4, { window: 'ChatGPT', incoming: [{ from: 'ai', speaker: 'ChatGPT', text: AI2, channel: 'Capital of France' }] });
  await look(5, { window: 'ChatGPT', incoming: [{ from: 'ai', speaker: 'ChatGPT', text: AI3, channel: 'Capital of France' }] });
  await look(6, { window: 'Terminal', actions: [{ type: 'type', target: 'Terminal', text: 'make test', entered: true }],
    incoming: [{ from: 'system', speaker: 'bash', text: '$ make test\nrunning 12 tests', channel: 'Terminal' }] });
  await look(7, { window: 'Terminal', incoming: [{ from: 'system', speaker: 'bash', text: '$ make test\nrunning 12 tests\nok 12/12 passed', channel: 'Terminal' }] });
  await look(8, { window: 'Settings', incoming: [{ from: 'system', speaker: 'Windows Security', text: 'Virus & threat protection is off. Your device may be vulnerable.', channel: 'Windows Security' }] });
  await look(9, { window: 'Messenger | Bob Smith', incoming: [{ from: 'person', speaker: 'Bob Smith', text: `can you  check ${TOKEN}? `, channel: 'Bob Smith' }] });   // same, other spacing

  const all = [...store.values()];
  const rec = all.filter((e) => e.kind === 'received');
  const bob = rec.filter((e) => e.speaker === 'Bob Smith');
  ok(bob.length === 1 && bob[0].text === `Can you check ${TOKEN}?` && bob[0].from === 'person' && bob[0].channel === 'Bob Smith' && bob[0].time === T(1),
    `reader: a 1-on-1 message on screen over 3 looks is logged once, verbatim (token kept) ${JSON.stringify(bob)}`);
  const ops = rec.filter((e) => e.channel === '#ops-team');
  ok(ops.length === 2 && ops.map((e) => e.speaker).join() === 'Carol King,Dan Brown', 'reader: a group chat: one event per message, each with its own sender, the channel named');
  ok(!rec.some((e) => e.text === 'Looking now') && all.some((e) => e.action === 'text' && e.text === 'Looking now'), 'reader: the user\'s own sent message is their action, not incoming');
  const ai = rec.filter((e) => e.from === 'ai');
  ok(ai.length === 1 && ai[0].text === AI3 && ai[0].first_seen === T(3) && ai[0].time === T(5), `reader: an AI answer streamed over 3 looks is ONE event, complete (${ai.length}: ${ai.map((e) => e.text).join(' | ')})`);
  const term = rec.filter((e) => e.speaker === 'bash');
  ok(term.length === 1 && term[0].text.endsWith('ok 12/12 passed') && term[0].text.startsWith('$ make test'), 'reader: terminal output that grows is one event, updated');
  ok(rec.some((e) => e.from === 'system' && e.speaker === 'Windows Security' && /Virus/.test(e.text)), 'reader: a system dialog is received from system');
  const seen = all.filter((e) => e.kind === 'seen');
  ok(seen.length === 1 && seen[0].gist === 'Chat list with 5 conversations.' && seen[0].items[0] === 'Alice: lunch?' && seen[0].time === T(1), 'reader: one seen note per look, the same note on the next look not repeated');
  // order: actions of a look, then what came in, then seen (ids ascend in that order; the feed orders by time, id)
  const l1 = order.map((id) => store.get(id)).filter((e) => e && e.time === T(1));
  ok(l1.map((e) => e.kind ?? e.action).join() === 'app_switch,window_focus,click,received,seen', `reader: within a look: its actions, then received, then seen (${l1.map((e) => e.kind ?? e.action).join()})`);
  const sorted = [...l1].sort((a, b) => (a.id < b.id ? -1 : 1));
  ok(sorted.every((e, i) => e === l1[i]), 'reader: event ids ascend in that order');
  ok(rec.every((e) => e.app && !('thought' in e) && !('bbox' in e)), 'reader: received events carry where (app/window) and no training-only field');
  ok(toTrainer.length === 9 && toTrainer.every((l) => !('incoming' in l.look) && !('seen' in l.look)) && !JSON.stringify(toTrainer).includes(TOKEN),
    'reader: the trainer\'s look holds no incoming or seen text (redacted trajectories come later)');
  ok(r.stats().received === rec.length && r.stats().joined === 3, `reader: stats count received (${r.stats().received}) and joined (${r.stats().joined})`);
  // forget (session deleted) / reset (new recording): nothing heard carries over
  r.forget('sess-1');
  await look(10, { window: 'ChatGPT', incoming: [{ from: 'ai', speaker: 'ChatGPT', text: AI3 + ' More.', channel: 'Capital of France' }] });
  ok([...store.values()].filter((e) => e.from === 'ai').length === 2, 'reader: after its session is deleted (forget), nothing is joined into its events');
  r.reset('sess-2');
  await look(11, { window: 'Messenger | Bob Smith', incoming: [{ from: 'person', speaker: 'Bob Smith', text: `Can you check ${TOKEN}?`, channel: 'Bob Smith' }] });
  ok([...store.values()].filter((e) => e.speaker === 'Bob Smith').length === 2, 'reader: a new recording (reset) logs a message seen in the last one again');
  // bounded memory: thousands of distinct messages never grow the dedupe set without limit
  for (let i = 0; i < 120; i++) answers.push({ app: 'Chrome', window: 'Flood', actions: [], incoming: Array.from({ length: 20 }, (_, k) => ({ from: 'person', speaker: `S${k}`, text: `flood ${i}-${k}` })) });
  for (let i = 0; i < 120; i++) { r.frame(Buffer.from(`g${i}`), new Date(Date.parse(T(20)) + i * 1000).toISOString(), `Flood ${i}`); await r.flush(); }   // (one look each: the queue thins a burst)
  const flood = [...store.values()].filter((e) => /^flood /.test(e.text ?? '')).length;
  // 2400 distinct messages: the oldest fall out of the dedupe memory (bounded), so the very first one shown again is new
  answers.push({ app: 'Chrome', window: 'Flood', actions: [], incoming: [{ from: 'person', speaker: 'S0', text: 'flood 0-0' }] });
  r.frame(Buffer.from('h'), new Date(Date.parse(T(20)) + 200_000).toISOString(), 'Flood again'); await sleep(30); await r.flush();
  const again = [...store.values()].filter((e) => e.text === 'flood 0-0').length;
  ok(flood === 2400 && r.stats().failures === 0 && again === 2, `reader: a flood of 2400 messages is recorded; the dedupe memory is bounded (oldest forgotten: ${flood}, ${again})`);
}

// ====================================================================== (c) web/server.mjs end to end
const AI_TEXT = 'To rotate the key, open Vault, choose the secret, then select Rotate. The old key stays valid for 24 hours.';
const script = (who) => (n) => {
  const base = { app: 'Chrome', window: `Chat ${n}`, confidence: 0.9, actions: [] };
  if (n === 1) return { ...base, incoming: [{ from: 'person', speaker: 'Bob Smith', text: `${who}: the key is ${TOKEN}`, channel: 'Bob Smith' }], seen: { gist: 'Inbox with 3 unread.', items: ['Payroll: due Friday'] } };
  if (n === 2) return { ...base, actions: [{ type: 'type', target: 'Message', text: 'thanks', entered: true }], incoming: [{ from: 'person', speaker: 'Bob Smith', text: `${who}: the key is ${TOKEN}`, channel: 'Bob Smith' }, { from: 'ai', speaker: 'Copilot', text: AI_TEXT.slice(0, 40), channel: 'Copilot' }] };
  if (n === 3) return { ...base, incoming: [{ from: 'ai', speaker: 'Copilot', text: AI_TEXT.slice(0, 80), channel: 'Copilot' }] };
  return { ...base, incoming: [{ from: 'ai', speaker: 'Copilot', text: AI_TEXT, channel: 'Copilot' }] };
};
async function captureLooks(port, H, n) {
  for (let i = 0; i < n; i++) {
    const r = await call(port, '/api/capture', { method: 'POST', headers: { ...H, 'content-type': 'image/jpeg', 'x-al-title': encodeURIComponent(`Chat window ${i}`) }, body: jpeg(64, 36, i + 3) });
    if (r.status !== 200) throw new Error(`capture ${r.status} ${r.text}`);
    await sleep(120);
  }
}
const feedOf = async (port, H) => (await call(port, '/api/feed?start=2000-01-01T00:00:00Z&limit=500', { headers: H })).j ?? [];
{
  const fake = await startFakeAi(0, { look: script('alice') });
  cleanups.push(() => fake.close());
  const dir = fs.mkdtempSync(path.join(TMP, 'srv-'));
  const cfg = loadConfig({ AL_DATA: dir, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'error', AI_BASE_URL: fake.url, AI_MODEL: 'fake-model', AI_VISION_MODEL: 'fake-vision' });
  const app = await startServer(cfg, { log: quiet, drainDelayMs: 0 });
  cleanups.push(() => app.shutdown('test').catch(() => {}));
  const H = { host: `localhost:${app.port}`, 'x-sp-viewer': '1' };
  const post = (p, b) => call(app.port, p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(b) });
  await post('/api/recording', { action: 'start', name: 'Two-sided' });
  const sess = (await call(app.port, '/api/status', { headers: H })).j.session;
  await captureLooks(app.port, H, 4);
  await post('/api/recording', { action: 'stop' });
  await app.runtimeOf(null).finished();
  const feed = await feedOf(app.port, H);
  const rec = feed.filter((e) => e.kind === 'received');
  const bob = rec.filter((e) => e.speaker === 'Bob Smith');
  ok(bob.length === 1 && bob[0].text === `alice: the key is ${TOKEN}`, `server: /api/feed returns the received message once, verbatim (${bob.map((e) => e.text).join(' | ')})`);
  const ai = rec.filter((e) => e.from === 'ai');
  ok(ai.length === 1 && ai[0].text === AI_TEXT, `server: the AI answer streamed over 3 looks is one event in the feed (${ai.length})`);
  ok(feed.some((e) => e.kind === 'seen' && e.gist === 'Inbox with 3 unread.'), 'server: the seen note is in the feed');
  const asc = (await call(app.port, `/api/feed?start=2000-01-01T00:00:00Z&limit=500`, { headers: H })).j.slice().reverse();
  const iThanks = asc.findIndex((e) => e.action === 'text' && e.text === 'thanks'), iAi = asc.findIndex((e) => e.from === 'ai');
  ok(iThanks >= 0 && iAi > iThanks, 'server: received events interleave in time order with the user\'s actions');
  const full = (await call(app.port, `/api/sessions/${sess.id}`, { headers: H })).j;
  ok(full && full.format === 'activity-log-session' && !JSON.stringify(full.actions ?? []).includes('Copilot') && (full.actions ?? []).some((a) => a.text === 'thanks'),
    'server: the saved session\'s actions are unchanged (received events are additive)');
  await app.training.settled();
  const tj = await app.training.read(sess.id);
  ok(tj && !JSON.stringify(tj).includes(TOKEN) && !JSON.stringify(tj).includes('Rotate') && !JSON.stringify(tj).includes('Inbox with 3 unread'),
    'server: the training trajectory holds no incoming or seen text');
  const del = await call(app.port, `/api/sessions/${sess.id}`, { method: 'DELETE', headers: H });
  const after = await feedOf(app.port, H);
  ok(del.status === 200 && !after.some((e) => e.kind === 'received' || e.kind === 'seen'), `server: deleting the session cascades its received and seen events (${del.status})`);
  await app.shutdown('test');
}

// ====================================================================== (d) multi-user: Bob never sees Alice's
{
  const fake = await startFakeAi(0, { look: script('alice') });
  cleanups.push(() => fake.close());
  const dir = fs.mkdtempSync(path.join(TMP, 'mu-'));
  const cfg = loadConfig({ AL_DATA: dir, AL_PORT: String(await freePort()), AL_HOSTS: 'localhost', LOG_LEVEL: 'error',
    OIDC_MODE: 'proxy', OIDC_REQUIRED_GROUPS: 'al-users', SECURITY_GROUP_PREFIX: 'al-holding-', OIDC_ADMIN_GROUPS: 'al-admins',
    AI_BASE_URL: fake.url, AI_MODEL: 'fake-model', AI_VISION_MODEL: 'fake-vision' });
  const app = await startServer(cfg, { log: quiet, drainDelayMs: 0 });
  cleanups.push(() => app.shutdown('test').catch(() => {}));
  const as = (sub, groups) => ({ host: `localhost:${app.port}`, 'x-sp-viewer': '1', 'x-forwarded-user': sub, 'x-forwarded-groups': groups });
  const A = as('alice', 'al-users,al-holding-alpha'), B = as('bob', 'al-users,al-holding-alpha');
  const post = (H, p, b) => call(app.port, p, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const st = await post(A, '/api/recording', { action: 'start', name: 'Alice chats' });
  ok(st.status === 200, `multi-user: Alice records (${st.status})`);
  await captureLooks(app.port, A, 2);
  const aliceSees = await until(async () => (await feedOf(app.port, A)).some((e) => e.kind === 'received'));
  await post(A, '/api/recording', { action: 'stop' });
  const bobFeed = await feedOf(app.port, B);
  ok(aliceSees && !bobFeed.some((e) => e.kind === 'received' || e.kind === 'seen') && !JSON.stringify(bobFeed).includes(TOKEN),
    'multi-user: Alice\'s received events are hers; Bob\'s feed has none of them');
  await app.shutdown('test');
}

for (const c of cleanups.reverse()) await Promise.resolve().then(c).catch(() => {});
fs.rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
