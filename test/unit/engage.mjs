// Engagement logic without a model: people grouping, analyst edits, session file v2, and a full
// pass + summary against the fake model.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyState, stateOf, applyExtraction, mergePeople, splitPerson, dismissSuggestion, chooseAvatar, namesCompatible, engagementLine, createEngager, platformKeys, pickScreens, isOwnScreen, jpegSize, isVmAction } from '../../engage.mjs';
import { sanitize, toText, withoutAvatars, shareable } from '../../session-format.mjs';
import { chatOf, cleanParticipants } from '../../engage.mjs';
import { engagementLines } from '../../ask-agent.mjs';
import { createAiClient } from '../../ai-client.mjs';
import { startFakeAi } from '../lib/fake-ai.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ok = (c, m) => console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`);

// platforms: browser sites by address, apps by name; nothing is hard-coded per platform
const keys = platformKeys([{ app: 'Chrome', url: 'https://www.facebook.com/messages/t/1' }, { app: 'Outlook', target: 'Inbox' }, { app: 'Chrome' }]);
ok(keys[0] === 'facebook.com' && keys[1] === 'app:outlook', `platform keys: ${JSON.stringify(keys)}`);

// grouping by person
const st = emptyState();
const kindOf = () => 'social';
applyExtraction(st, { engagements: [
  { time: '2026-12-10T01:00:00Z', platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith', text: 'hi' },
  { time: '2026-12-10T01:05:00Z', platform: 'linkedin.com', kind: 'connect', person: 'Bob Smith' },
  { time: '2026-12-10T01:06:00Z', platform: 'linkedin.com', kind: 'post', text: 'hello all' },
  { time: '2026-12-10T01:07:00Z', platform: 'x.com', kind: 'teleport', person: 'Nobody' },              // not a kind: dropped
  { time: '2026-12-10T01:00:30Z', platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith', text: 'hi' },   // duplicate
] }, { source: 'ai_final', kindOf });
ok(st.people.length === 1 && st.people[0].identities.length === 2 && st.people[0].merged_by === 'name', 'same name on two platforms = one person');
ok(st.engagements.length === 3, `unknown kinds and duplicates dropped (${st.engagements.length})`);
ok(engagementLine(st) === 'Bob Smith: messaged on facebook.com, connected on linkedin.com; posted once on linkedin.com', `engagement line: ${engagementLine(st)}`);
// split keeps them apart in later passes
const bob = st.people[0];
const q = splitPerson(st, bob.id, 1);
applyExtraction(st, { engagements: [{ time: '2026-12-10T01:20:00Z', platform: 'linkedin.com', kind: 'message_sent', person: 'Bob Smith', text: 'later' }] }, { source: 'ai_live', kindOf });
ok(st.people.length === 2 && st.engagements.find((e) => e.text === 'later').person === q.id, 'after a split, the split identity keeps its own engagements');
mergePeople(st, bob.id, q.id);
ok(st.people.length === 1 && st.people[0].merged_by === 'analyst' && st.engagements.every((e) => !e.person || e.person === bob.id), 'merge by hand');
dismissSuggestion(st, bob.id, 'pzzz');
ok(st.engage.dismissed.length === 1, 'dismissed suggestions remembered');
bob.identities[0].avatar_candidates = [{ jpeg_base64: '/9j/AAAA', source: 'ai' }];
chooseAvatar(st, bob.id, 0, 0); ok(bob.identities[0].avatar?.jpeg_base64 === '/9j/AAAA', 'choose a profile picture');
chooseAvatar(st, bob.id, 0, null); ok(!bob.identities[0].avatar && bob.identities[0].avatar_removed, 'remove a profile picture');

// the guard on the model's "same person?" suggestions
const P = (name, ...ids) => ({ name, identities: ids.length ? ids : [{ display_name: name }] });
const cases = [[P('Alice'), P('Alice Nguyen'), true], [P('Bob S.'), P('Bob Smith'), true], [P('Bob Smith'), P('Bob Jones'), false],
  [P('bsmith', { display_name: 'bsmith', handle: '@bsmith' }), P('Bob Smith'), true], [P('Ann Lee'), P('Annabel Lee'), false], [P('Alice'), P('Bob Smith'), false]];
ok(cases.every(([a, b, want]) => namesCompatible(a, b) === want), 'name/handle check for suggested matches');

// session file v2: imported files are cleaned, pictures can be left out, the TXT has the summary
const raw = JSON.parse(fs.readFileSync(path.join(HERE, '../fixtures/parity-session-v2.json'), 'utf8'));
const s = sanitize({ ...raw, people: [...raw.people, { id: 'pbad', name: 'X', identities: [{ platform: 'x', display_name: 'X', avatar: { jpeg_base64: '<svg onload=alert(1)>' }, profile_url: 'javascript:alert(1)' }] }] });
const bad = s.people.find((p) => p.id === 'pbad');
ok(s.version === 2 && s.people.length === 4 && !bad.identities[0].avatar && !bad.identities[0].profile_url, 'import keeps people, drops non-JPEG pictures and non-web links');
ok(s.engagements.length === raw.engagements.length && s.summary?.text === raw.summary.text, 'import keeps engagements and summary');
const lean = withoutAvatars(s);
ok(!JSON.stringify(lean).includes('jpeg_base64') && JSON.stringify(s).includes('jpeg_base64'), '"leave out profile pictures" strips every picture');
const txt = toText(s);
ok(/SUMMARY/.test(txt) && /ENGAGEMENTS/.test(txt) && /Bob Smith/.test(txt) && !/jpeg_base64|\/9j\//.test(txt), 'TXT export has the summary and engagements, no pictures');

// a full pass + summary against the fake model
const fake = await startFakeAi();
try {
  const ai = createAiClient({ baseUrl: fake.url, model: 'fake-model' });
  const plat = {};
  const host = { ai, platforms: { get: (k) => plat[k], set: async (k, v) => { plat[k] = v; }, all: () => Object.values(plat) }, log: { warn() {} } };
  const e = createEngager(host);
  const fx = JSON.parse(fs.readFileSync(path.join(HERE, '../fixtures/engagement-session.json'), 'utf8'));
  const st2 = emptyState();
  await e.pass(st2, fx.actions.slice(0, 10), { source: 'ai_live' });
  const liveCount = st2.engagements.length;
  await e.pass(st2, fx.actions, { source: 'ai_final', final: true });
  ok(liveCount >= 2 && st2.engagements.filter((x) => x.source === 'ai_live').length === liveCount, `live pass found ${liveCount}, kept after the final pass`);
  ok(plat['seek.com.au']?.social === false && plat['facebook.com']?.social === true && !st2.engagements.some((x) => x.platform === 'seek.com.au'), 'the model decides what is social (seek: no)');
  ok(!st2.engagements.some((x) => /claude/.test(x.platform)), 'AI assistant chats are not engagements');
  const bobs = st2.people.filter((p) => p.name === 'Bob Smith');
  ok(bobs.length === 1 && bobs[0].identities.map((i) => i.platform).sort().join() === 'facebook.com,linkedin.com', 'Bob on Facebook and LinkedIn grouped');
  ok(st2.people.find((p) => p.name === 'Alice')?.suggested_matches?.length === 1, 'Alice / Alice Nguyen suggested, not merged');
  const sm = await e.summarise(st2, fx.actions);
  ok(sm.text && sm.bullets.length === 2 && sm.model === 'fake-model' && /Bob Smith/.test(sm.engagements), 'summary written with model name and engagement line');
} finally { fake.close(); }

// ---- screen text when the screen reader missed or lagged behind a shared screen (web container)
{
  const T = (m, sec = 0) => new Date(Date.UTC(2026, 11, 11, 0, 31 + m, sec)).toISOString();
  const AL = 'Activity Log Start recording Not recording Timeline Actions Sessions Engagement AI summary';
  const shared = [
    { time: T(0), app: 'Shared screen', window: 'Shared window', text: AL },
    { time: T(1), app: 'Shared screen', window: 'Shared window', text: 'Messenger Facebook Bob Smith Active now Bob: are we still on for Friday? You: Yes, see you at 10 Type a message' },
    { time: T(2), app: 'Shared screen', window: 'Shared window', text: 'Facebook Marketplace Weather forecast Sydney 24 sunny' },
    { time: T(3), app: 'Shared screen', window: 'Shared window', text: 'Messenger Facebook Bob Smith You: Yes, see you at 10 You: bringing the case notes' },
    { time: T(4), app: 'Shared screen', window: 'Shared window', text: AL + ' Recording everything' },
  ];
  const picked = pickScreens(shared, [], { withTime: true });
  ok(picked.length === 3 && /are we still on for Friday/.test(picked[0]) && /Marketplace/.test(picked[1]) && /case notes/.test(picked[2]) && !picked.some((x) => /Start recording/.test(x)),
    `pickScreens: distinct pictures under one generic "Shared window" title are all kept, in order; Activity Log itself left out (${picked.length})`);
  const specific = [
    { time: T(0), app: 'Chrome', window: 'Inbox | Outlook', text: 'Inbox Alice CASE-48213 benign closing note today' },
    { time: T(0, 30), app: 'Chrome', window: 'Inbox | Outlook', text: 'Inbox Alice CASE-48213 benign closing note today' },
    { time: T(1), app: 'Chrome', window: 'Inbox | Outlook', text: 'Sent Items Alice re CASE-48213 closed as benign' },
  ];
  ok(pickScreens(specific).length === 2, 'pickScreens: the same specific window with near-identical text is merged, different text kept');
  const many = Array.from({ length: 30 }, (_, i) => ({ time: T(i), app: 'Shared screen', window: 'Shared window', text: `page number ${i} distinct words ${'x'.repeat(i % 7)}${i}` }));
  const spread = pickScreens(many);
  ok(spread.length === 10 && /page number 0 /.test(spread[0]) && /page number 29 /.test(spread[9]), 'pickScreens: at most 10, spread over the session, first and last kept');
  ok(isOwnScreen({ window: 'Activity Log · sp-viewer', text: '' }) && !isOwnScreen(shared[1])
    && isOwnScreen({ window: 'Shared window', text: 'Messenger reddit gmail Activity Log Timeline Sessions Engagement Event types' }),
    'isOwnScreen: the Activity Log tab is recognised even with social bookmarks in the bar, a Messenger chat is not');

  // a scripted model: says what each prompt was given
  const seen = [];
  const plat = {};
  const scripted = { model: 'scripted', async json(system, content) {
    seen.push({ system, content });
    if (/^Classify each app/.test(system)) return { platforms: [...String(content).matchAll(/key: (\S+)/g)].map((m) => ({ key: m[1], name: m[1], social: false, kind: 'other' })) };
    if (/^You read an analyst's activity log/.test(system)) {
      if (!/THIS TIME THERE ARE NO ACTIONS/.test(system) || !/Bob Smith/.test(content)) return { engagements: [] };
      return { engagements: [
        { time: T(1), platform: 'https://www.facebook.com/messages/t/42', kind: 'message_sent', person: 'Bob Smith', text: 'Yes, see you at 10', confidence: 0.8 },
        { time: T(3), platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith', text: 'bringing the case notes', confidence: 0.8 },
        { time: T(2), platform: 'weather.com', kind: 'post', text: 'nope', confidence: 0.2 },
      ] };
    }
    if (/^Write a short, plain summary/.test(system)) return /SCREEN TEXT/.test(content) && /Bob Smith/.test(content)
      ? { text: 'Messaged Bob Smith on Facebook Messenger about Friday and checked the weather.', bullets: [{ time: T(1), text: 'Messaged Bob Smith on Messenger' }] }
      : { text: 'No activity was recorded.', bullets: [] };
    return {};
  } };
  plat['weather.com'] = { key: 'weather.com', name: 'Weather', social: false, kind: 'other', source: 'analyst' };
  const host = { ai: scripted, platforms: { get: (k) => plat[k], set: async (k, v) => { plat[k] = v; }, all: () => Object.values(plat) },
    screens: async (start, end) => shared.filter((x) => x.time >= start && x.time <= end), log: { warn() {} } };
  const e = createEngager(host);
  const range = { start: T(0), end: T(5) };
  const st3 = emptyState();
  const added = await e.pass(st3, [], { source: 'ai_final', final: true, range });
  const fb = st3.engagements.filter((x) => x.platform === 'facebook.com');
  ok(added === 2 && fb.length === 2 && fb.every((x) => x.kind === 'message_sent' && st3.people.find((p) => p.id === x.person)?.name === 'Bob Smith') && fb[0].source === 'ai_final',
    `no actions at all: the Messenger chat is read from the screen text (${added} engagements: ${fb.map((x) => x.text).join(' | ')})`);
  ok(plat['facebook.com']?.social === true && st3.platforms.some((p) => p.key === 'facebook.com') && !st3.engagements.some((x) => x.platform === 'weather.com'),
    'screen-text fallback registers facebook.com as social, respects a place marked not social');
  const extractCall = seen.find((x) => /THIS TIME THERE ARE NO ACTIONS/.test(x.system));
  ok(extractCall && !/Start recording/.test(extractCall.content) && /2026-12-11T00:32:00/.test(extractCall.content), 'the model gets timed screen entries, without the Activity Log app');
  const st4 = emptyState();
  await e.pass(st4, [], { source: 'ai_live', range });
  ok(st4.engagements.length === 0, 'live passes do not read screen text (only the final pass or a rescan)');
  seen.length = 0;
  const sum = await e.summarise(st3, [], { range });
  ok(/Messenger/.test(sum.text) && seen.some((x) => /^Write a short/.test(x.system) && /SCREEN TEXT/.test(x.content)), `no actions: the summary is written from the screen text ("${sum.text}")`);
  seen.length = 0;
  const ownOnly = [
    { time: T(0), app: 'Chrome', action: 'switched_app', summary: 'Switched to Chrome' },
    { time: T(0), app: 'Chrome', action: 'navigated', url: 'http://localhost:3050/', summary: 'Navigated to localhost' },
    { time: T(0), app: 'Chrome', action: 'viewed', target: 'Activity Log', summary: "Viewed 'Activity Log'" },
  ];
  const sumOwn = await e.summarise(st3, ownOnly, { range });
  ok(/Messenger/.test(sumOwn.text) && seen.some((x) => /^Write a short/.test(x.system) && /SCREEN TEXT/.test(x.content)),
    'only Activity Log / localhost actions: summary still falls back to screen text');
  seen.length = 0;
  const lots = Array.from({ length: 5 }, (_, i) => ({ time: T(i), app: 'Excel', summary: `Typed 'row ${i}'` }));
  await e.summarise(st3, lots, { range });
  ok(!seen.some((x) => /SCREEN TEXT/.test(x.content)), 'with enough actions the summary does not add screen text');
}

// ---- verbatim sent messages: a half-typed prefix never blocks the complete message
{
  const T = (s) => new Date(Date.UTC(2026, 11, 11, 0, 32, s)).toISOString();
  const st5 = emptyState();
  applyExtraction(st5, { engagements: [{ time: T(12), platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith', text: 'all good man', confidence: 0.5 }] }, { source: 'ai_final', kindOf: () => 'messaging' });
  const n = applyExtraction(st5, { engagements: [{ time: T(14), platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith', text: 'all good man i was drunk', thread: 'Bob Smith', confidence: 0.9 }] }, { source: 'ai_final', kindOf: () => 'messaging' });
  const m = st5.engagements.filter((x) => x.kind === 'message_sent');
  ok(n === 1 && m.length === 1 && m[0].text === 'all good man i was drunk' && m[0].confidence === 0.9 && m[0].thread === 'Bob Smith',
    `prefix upgraded to the complete message, not dropped (${JSON.stringify(m.map((x) => x.text))})`);
  const back = applyExtraction(st5, { engagements: [{ time: T(15), platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith', text: 'all good man' }] }, { source: 'ai_final', kindOf: () => 'messaging' });
  ok(back === 0 && st5.engagements[0].text === 'all good man i was drunk', 'a shorter prefix found later never shortens the complete message');
  applyExtraction(st5, { engagements: [{ time: T(40), platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith' }] }, { source: 'ai_final', kindOf: () => 'messaging' });
  applyExtraction(st5, { engagements: [{ time: T(41), platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith', text: 'see you friday' }] }, { source: 'ai_final', kindOf: () => 'messaging' });
  ok(st5.engagements.some((x) => x.text === 'see you friday') && st5.engagements.filter((x) => x.kind === 'message_sent').length === 2,
    'a message first found without text gets its text when it is found again');
}

// ---- screen text that missed a chat bubble: the saved screenshot is read by the vision model
{
  const T = (s) => new Date(Date.UTC(2026, 11, 11, 0, 32, s)).toISOString();
  const screens = [
    { time: T(12), app: 'Shared screen', window: 'Shared window', text: 'Messenger Facebook Bob Smith Active now Chats all good man Type a message' },
    { time: T(14), app: 'Shared screen', window: 'Shared window', text: 'Messenger Facebook Bob Smith Active now Chats Sending.' },   // OCR blind to the bubble
  ];
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const frameCalls = [], visionCalls = [];
  const plat = {};
  const ai = { model: 'scripted', async json(system, content, opts) {
    if (/^You read an analyst's activity log/.test(system)) return { engagements: [{ time: T(12), platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith', text: 'all good man', confidence: 0.5 }] };
    if (/BEFORE and AFTER screenshots/.test(system)) {
      visionCalls.push({ system, opts, img: content.find((c) => c.type === 'image_url')?.image_url.url });
      return { platform: 'https://www.facebook.com/messages/t/42', person: 'Bob Smith', thread: 'Bob Smith', messages: [{ text: 'all good man i was drunk', confidence: 0.95 }] };
    }
    return {};
  } };
  const host = { ai, platforms: { get: (k) => plat[k], set: async (k, v) => { plat[k] = v; }, all: () => Object.values(plat) },
    screens: async (a, b) => screens.filter((x) => x.time >= a && x.time <= b), log: { warn() {} },
    frames: async (q) => { frameCalls.push(q); return q.sessionId === 'sess-1' ? [{ buf: jpegBytes, time: T(14), frame: 7 }] : []; } };
  const e = createEngager(host);
  const st6 = emptyState();
  await e.pass(st6, [], { source: 'ai_final', final: true, range: { start: T(0), end: T(30) }, sessionId: 'sess-1' });
  const m = st6.engagements.filter((x) => x.kind === 'message_sent');
  ok(m.length === 1 && m[0].text === 'all good man i was drunk' && st6.people.find((p) => p.id === m[0].person)?.name === 'Bob Smith',
    `saved screenshot read by the vision model upgrades OCR's "all good man" to the verbatim message (${JSON.stringify(m.map((x) => x.text))})`);
  ok(visionCalls.length === 1 && visionCalls[0].opts?.vision === true && visionCalls[0].img === 'data:image/jpeg;base64,/9j/4AECAwQ=' && frameCalls[0].time === T(12) && frameCalls[0].sessionId === 'sess-1',
    'the screenshot nearest the message is sent to the vision model as a JPEG data URL, asked by time and session');
  // bounded, and safe without saved screenshots or a vision model
  const many = Array.from({ length: 9 }, (_, i) => ({ time: T(i * 3), platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith', text: `msg ${i}` }));
  visionCalls.length = 0;
  const host2 = { ...host, ai: { ...ai, json: async (sys, c, o) => (/^You read/.test(sys) ? { engagements: many } : ai.json(sys, c, o)) },
    frames: async (q) => [{ buf: jpegBytes, time: q.time, frame: q.time }] };
  await createEngager(host2).pass(emptyState(), [], { source: 'ai_final', final: true, range: { start: T(0), end: T(59) }, sessionId: 'sess-1' });
  ok(visionCalls.length === 4, `at most 4 screenshots are read per pass (${visionCalls.length})`);
  const host3 = { ...host, ai: { ...ai, json: async (sys, c, o) => { if (o?.vision) throw new Error('model has no vision'); return ai.json(sys, c, o); } } };
  const st7 = emptyState();
  await createEngager(host3).pass(st7, [], { source: 'ai_final', final: true, range: { start: T(0), end: T(30) }, sessionId: 'sess-1' });
  ok(st7.engagements.length === 1 && st7.engagements[0].text === 'all good man', 'a model without vision: the screen-text engagement is kept, no error');
  const st8 = emptyState();
  await createEngager({ ...host, frames: undefined }).pass(st8, [], { source: 'ai_final', final: true, range: { start: T(0), end: T(30) } });
  ok(st8.engagements.length === 1, 'no saved screenshots: screen text alone, as before');
}

// ---- profile pictures: asked for the session's pictures, cropped once from the best box
{
  const T = (s) => new Date(Date.UTC(2026, 11, 11, 0, 40, s)).toISOString();
  // a 1600 x 900 JPEG header (APP0, then the frame header with the size)
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x84, 0x06, 0x40, 0x03, 0, 0, 0, 0]);
  const sz = jpegSize(jpeg);
  ok(sz?.w === 1600 && sz?.h === 900 && jpegSize(new Uint8Array([1, 2, 3])) === null, `jpegSize reads the picture size from its header (${JSON.stringify(sz)})`);
  const st9 = emptyState();
  applyExtraction(st9, { engagements: [{ time: T(5), platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith', thread: 'Bob Smith', text: 'hi' }] }, { source: 'ai_live', kindOf: () => 'messaging' });
  const frameAsks = [], crops = [];
  const host = {
    log: { warn() {} }, platforms: { get: () => undefined, set: async () => {}, all: () => [] },
    ai: { json: async (sys) => (/profile picture/.test(sys) ? { avatars: [
      { name: 'Bob Smith', box: [0.30, 0.02, 0.33, 0.0733] },            // chat header, 48 x 48
      { name: 'Bob Smith', box: [0.80, 0.10, 0.86, 0.2067] },            // side panel, 96 x 96: the sharpest
      { name: 'Bob Smith', box: [0.50, 0.50, 0.75, 0.60] },              // bigger but a 400 x 90 strip: not a profile picture shape
      { name: 'Bob Smith', box: [0, 0, 2000, 10] },                      // out of range
      { name: 'Bob Smith', box: [0.01, 0.10, 0.03, 0.1356] },            // chat list, 32 x 32, last
    ] } : {}) },
    frames: async (q) => { frameAsks.push(q); return [{ buf: jpeg, time: T(6), frame: 11 }]; },
    crop: async (buf, box) => { crops.push(box); return new Uint8Array([0xff, 0xd8, crops.length]); },
  };
  await createEngager(host).pass(st9, [], { source: 'ai_live', sessionId: 'sess-9' });
  const id = st9.people.find((p) => p.name === 'Bob Smith')?.identities[0];
  ok(frameAsks.length === 1 && frameAsks[0].sessionId === 'sess-9' && frameAsks[0].platform === 'facebook.com' && frameAsks[0].time === T(5),
    `profile pictures: frames are asked for with the session id (${JSON.stringify(frameAsks[0] ?? null)})`);
  ok(crops.length === 1 && crops[0].l === 0.80 && crops[0].r === 0.86 && id?.avatar?.frame === 11 && id.avatar_candidates.length === 1,
    `profile pictures: several boxes for one person crop once, from the biggest square one (${JSON.stringify(crops)})`);
}

// ---- Slice 2A: shared export file, analyst decisions round trip, VM and browser-tab visibility
{
  const { shareable, sanitize: clean, toText: text } = await import('../../session-format.mjs');
  const { keptApart } = await import('../../engage.mjs');
  const { toActions } = await import('../../actions.mjs');
  const { actionLines, screenHits } = await import('../../ask-agent.mjs');
  const raw2 = JSON.parse(fs.readFileSync(path.join(HERE, '../fixtures/parity-session-v2.json'), 'utf8'));
  const ids = raw2.people.map((p) => p.id);
  const full = { ...raw2, captures: [{ time: raw2.started_at, frame: 1, file: '1.jpg' }], captures_bytes: 1234, captures_until: raw2.started_at, finalized: true,
    engage: { cursor: '2026-12-10T01:00:00.000Z', avatar_tries: { x: 1 }, dismissed: [[ids[0], ids[1]]], keep_apart: [['facebook.com|bob smith', 'linkedin.com|bob smith']] } };

  // DD-05: one export shape for every flavour
  const a = shareable(full), b = shareable(full, { avatars: false });
  const banned = ['captures', 'captures_bytes', 'captures_until', 'finalized'];
  ok(banned.every((k) => !(k in a) && !(k in b)) && !('cursor' in a.engage) && !('avatar_tries' in a.engage),
    'DD-05 shareable(): no screenshots, finalized flag or internal engage state in the shared file');
  ok(JSON.stringify(Object.keys(a)) === JSON.stringify(Object.keys(b)) && !JSON.stringify(b).includes('jpeg_base64') && JSON.stringify(a).includes('jpeg_base64'),
    'DD-05 shareable(): same keys with and without profile pictures; avatars: false strips every picture');
  ok(!('engage' in shareable({ ...raw2, engage: { cursor: 'x', dismissed: [], keep_apart: [] } })), 'DD-05 shareable(): no engage key when the analyst made no decisions');
  ok(full.captures.length === 1 && full.engage.cursor, 'DD-05 shareable(): the session itself is not modified');

  // DD-10: dismissed / keep_apart survive export -> import, invalid entries dropped
  const back = clean(JSON.parse(JSON.stringify({ ...a, engage: { ...a.engage,
    dismissed: [...a.engage.dismissed, [ids[0], 'p-not-in-file'], ['x'], 'junk', [ids[0], 42]],
    keep_apart: [...a.engage.keep_apart, ['no-pipe', 'linkedin.com|x'], ['a|'.repeat(200), 'b|c']] } })));
  ok(JSON.stringify(back.engage?.dismissed) === JSON.stringify([[ids[0], ids[1]]]) && JSON.stringify(back.engage?.keep_apart) === JSON.stringify([['facebook.com|bob smith', 'linkedin.com|bob smith']]),
    `DD-10: dismissed and keep_apart round trip; invalid pairs dropped (${JSON.stringify(back.engage)})`);
  const many = clean({ ...a, engage: { keep_apart: Array.from({ length: 5000 }, (_, i) => [`x.com|${i}`, `y.com|${i}`]) } });
  ok(many.engage.keep_apart.length === 2000, `DD-10: decisions capped (${many.engage.keep_apart.length})`);
  const st10 = stateOf(back);
  ok(Array.isArray(st10.engage.keep_apart) && st10.engage.keep_apart.length === 1 && Array.isArray(st10.engage.dismissed), 'DD-10: an imported session\'s decisions load into the engagement state');

  // suggest() skips a split pair even when the model proposes it again
  const stS = emptyState();
  applyExtraction(stS, { engagements: [
    { time: '2026-12-10T01:00:00Z', platform: 'facebook.com', kind: 'message_sent', person: 'Alice', text: 'hi' },
    { time: '2026-12-10T01:05:00Z', platform: 'linkedin.com', kind: 'connect', person: 'Alice Nguyen' },
  ] }, { source: 'ai_final', kindOf: () => 'social' });
  const [pa, pb] = stS.people;
  const keyOf = (p) => `${p.identities[0].platform}|${p.identities[0].display_name.toLowerCase()}`;
  stS.engage.keep_apart.push([keyOf(pa), keyOf(pb)]);
  ok(keptApart(stS, pa, pb) && keptApart(stS, pb, pa), 'DD-10 keptApart(): a split pair is recognised either way round');
  const fakeM = await startFakeAi();
  try {
    const ai = createAiClient({ baseUrl: fakeM.url, model: 'fake-model' });
    const plat = { 'facebook.com': { key: 'facebook.com', name: 'Facebook', social: true, kind: 'social' }, 'linkedin.com': { key: 'linkedin.com', name: 'LinkedIn', social: true, kind: 'social' } };
    const e = createEngager({ ai, platforms: { get: (k) => plat[k], set: async (k, v) => { plat[k] = v; }, all: () => Object.values(plat) }, log: { warn() {} } });
    await e.pass(stS, [], { source: 'ai_final', final: true });
    ok(stS.people.every((p) => !(p.suggested_matches ?? []).length), 'DD-10 suggest(): people the analyst split are not suggested again');
    const stT = emptyState();
    applyExtraction(stT, { engagements: [
      { time: '2026-12-10T01:00:00Z', platform: 'facebook.com', kind: 'message_sent', person: 'Alice', text: 'hi' },
      { time: '2026-12-10T01:05:00Z', platform: 'linkedin.com', kind: 'connect', person: 'Alice Nguyen' },
    ] }, { source: 'ai_final', kindOf: () => 'social' });
    await e.pass(stT, [], { source: 'ai_final', final: true });
    ok(stT.people.some((p) => (p.suggested_matches ?? []).length), 'DD-10 suggest(): the same pair is still suggested when not split (control)');
  } finally { fakeM.close(); }

  // VM-3: a URL-less tab change drops the sticky site; title-based web apps are recognised
  const k3 = platformKeys([
    { app: 'Chrome', action: 'navigate', url: 'https://github.com/pulls', target: 'Pull requests · GitHub' },
    { app: 'Chrome', action: 'viewed', target: 'Messenger | Emily Mettrick' },
    { app: 'Chrome', action: 'typed', target: 'Message' },
    { app: 'Chrome', action: 'viewed', target: 'Pull requests · GitHub' },
    { app: 'Chrome', action: 'viewed', target: '#general - Acme - Slack' },
    { app: 'Chrome', action: 'navigate', url: 'https://www.facebook.com/messages/t/9', target: 'Messenger | Bob' },
    { app: 'Chrome', action: 'viewed', target: 'Messenger | Bob Smith' },
  ]);
  ok(k3[0] === 'github.com' && k3[1] === 'title:messenger' && k3[2] === 'title:messenger' && k3[3] === 'title:github' && k3[4] === 'title:slack' && k3[5] === 'facebook.com' && k3[6] === 'facebook.com',
    `VM-3 platformKeys(): a new tab without an address isn't the previous site; Messenger on facebook.com stays facebook.com (${JSON.stringify(k3)})`);
  ok(isVmAction({ app: 'VMware Workstation' }) && isVmAction({ app: 'Firefox', in_vm: 'Lab' }) && isVmAction({ app: 'vmconnect' }) && !isVmAction({ app: 'Chrome' }),
    'VM-3 isVmAction(): VM host apps and actions done inside a VM are recognised');

  // VM-3: with VM actions, pass() and summarise() still read the screens even when there are actions
  const T3 = (s) => new Date(Date.UTC(2026, 11, 11, 3, 0, s)).toISOString();
  const vmActs = [0, 1, 2, 3].map((i) => ({ time: T3(i * 5), app: 'VMware Workstation', action: 'viewed', target: 'Win11-Lab - VMware Workstation', summary: 'Looked at Win11-Lab', in_vm: 'Win11-Lab' }));
  const plainActs = vmActs.map(({ in_vm, ...x }) => ({ ...x, app: 'Notepad', target: 'notes.txt', summary: 'Looked at notes' }));
  const screenCalls = [], prompts = [];
  const scripted3 = { model: 's', async json(system, content) {
    prompts.push({ system, content: String(content) });
    // every app counts as social here, so both passes have actions to read (todo is not empty)
    if (/^Classify each app/.test(system)) return { platforms: [...String(content).matchAll(/key: (\S+)/g)].map((m) => ({ key: m[1], name: m[1], social: true, kind: 'social' })) };
    if (/^Write a short/.test(system)) return { text: 'ok', bullets: [] };
    return { engagements: [] };
  } };
  const plat3 = {};
  const host3 = { ai: scripted3, platforms: { get: (k) => plat3[k], set: async (k, v) => { plat3[k] = v; }, all: () => Object.values(plat3) }, log: { warn() {} },
    screens: async (s, e2, o) => { screenCalls.push(o?.limit ?? 0); return [{ time: T3(3), app: 'Firefox', window: 'Teams - Chat with Dana', in_vm: 'Win11-Lab', text: 'Dana: can you check the alert? You: on it' }]; } };
  const e3 = createEngager(host3);
  const range3 = { start: T3(0), end: T3(30) };
  await e3.pass(emptyState(), vmActs, { source: 'ai_final', final: true, range: range3 });
  ok(screenCalls.includes(240), 'VM-3 pass(): a final pass with VM actions also reads the screen text (the guest is only on screen)');
  screenCalls.length = 0;
  await e3.pass(emptyState(), plainActs, { source: 'ai_final', final: true, range: range3 });
  ok(!screenCalls.includes(240), 'VM-3 pass(): without VM actions and with actions to read, the screens are not re-read (control)');
  prompts.length = 0;
  await e3.summarise(emptyState(), vmActs, { range: range3 });
  const sumVm = prompts.find((p) => /^Write a short/.test(p.system))?.content ?? '';
  prompts.length = 0;
  await e3.summarise(emptyState(), plainActs, { range: range3 });
  const sumPlain = prompts.find((p) => /^Write a short/.test(p.system))?.content ?? '';
  ok(/SCREEN TEXT/.test(sumVm) && /Chat with Dana/.test(sumVm) && /\[VM: Win11-Lab\]/.test(sumVm) && !/SCREEN TEXT/.test(sumPlain),
    'VM-3 summarise(): with VM actions the summary is given the screen text and the VM name; without, it is not');

  // VM-4: in_vm survives toActions -> sanitize -> toText and reaches Ask AI
  const evs = [
    { time: T3(0), app: 'Firefox', kind: 'ui', action: 'window_focus', window: 'Jira - Board', url: 'https://jira.example/board', seen: true, in_vm: '  Win11-Lab  ' },
    { time: T3(2), app: 'Firefox', kind: 'ui', action: 'text', element: 'Comment', text: 'triaged', entered: true, seen: true, in_vm: 'Win11-Lab' },
    { time: T3(4), app: 'Excel', kind: 'ui', action: 'window_focus', window: 'Budget.xlsx', seen: true },
  ];
  const acts4 = toActions(evs);
  ok(acts4.some((x) => x.in_vm === 'Win11-Lab') && acts4.filter((x) => x.app === 'Excel').every((x) => !('in_vm' in x)), `VM-4 toActions(): in_vm kept (trimmed) only on actions done in the VM (${acts4.map((x) => x.in_vm ?? '-').join(', ')})`);
  const long = 'V'.repeat(200);
  const s4 = clean({ format: raw2.format, version: 2, id: raw2.id, started_at: T3(0), ended_at: T3(9), actions: [...acts4, { ...acts4[0], time: T3(5), in_vm: long }, { ...acts4[0], time: T3(6), in_vm: 42 }] });
  ok(s4.actions.some((x) => x.in_vm === 'Win11-Lab') && s4.actions.some((x) => x.in_vm === 'V'.repeat(80)) && !s4.actions.some((x) => typeof x.in_vm !== 'string' && 'in_vm' in x),
    'VM-4 sanitize(): in_vm kept as a trimmed string of at most 80 characters, anything else dropped');
  ok(/\[VM: Win11-Lab\]/.test(text(s4)) && !/Budget\.xlsx[^\n]*\[VM:/.test(text(s4)), 'VM-4 toText(): actions done in a VM are marked [VM: name]');
  const lines = actionLines(acts4).actions;
  ok(lines.some((l) => /\[VM: Win11-Lab\]/.test(l)) && !lines.some((l) => /Excel[^\n]*\[VM:/.test(l)), 'VM-4 Ask AI actionLines(): VM actions are marked');
  const hits = screenHits([{ time: T3(1), kind: 'screen', app: 'Firefox', window: 'Jira', text: 'Board TODO triage', in_vm: ' Win11-Lab ' }, { time: T3(2), kind: 'screen', app: 'Excel', window: 'Budget', text: 'Totals Q3' }]).hits;
  ok(hits[0]?.in_vm === 'Win11-Lab' && !('in_vm' in (hits[1] ?? {})), 'VM-4 Ask AI screenHits(): screen text from inside a VM says which VM');

  // Sweep #2: A2-01 (.exe normalisation in platformKeys), A2-04 (browser VM consoles & VNC/Citrix/VMRC),
  // A2-09/A2-10 (dbSource newest-first + in_vm/app/url search), A2-12 (cropJpeg shifts edge squares), sp-support.mjs.
  {
    const { vmOf } = await import('../../actions.mjs');
    const { dbSource } = await import('../../ask-agent.mjs');
    const { cropJpeg } = await import('../../crop.mjs');
    const { createScreenSource, createRecorderHealth, mergeCaptures } = await import('../../sp-support.mjs');
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const encodeJpeg = req('../../vendor/jpeg-js/encoder.js');
    const decodeJpeg = req('../../vendor/jpeg-js/decoder.js');

    const kExe = platformKeys([
      { app: 'slack.exe', action: 'viewed', target: 'Acme - Slack' },
      { app: 'chrome.exe', action: 'viewed', target: 'Messenger | Emily M' },
      { app: 'vmconnect.exe', action: 'viewed', target: 'Lab on HOST - Virtual Machine Connection' },
    ]);
    ok(kExe[0] === 'app:slack' && kExe[1] === 'title:messenger' && kExe[2] === 'app:hyper-v',
      `A2-01 platformKeys(): raw Windows .exe names key identically to display names (${JSON.stringify(kExe)})`);

    ok(isVmAction({ app: 'Chrome', target: 'Proxmox VE', url: 'https://pve.lan:8006/?console=kvm&novnc=1' })
      && isVmAction({ app: 'Chrome', target: 'Ubuntu — Apache Guacamole', url: 'https://guac.corp/guacamole/#/client/1' })
      && isVmAction({ app: 'vncviewer.exe' }) && isVmAction({ app: 'wfica32.exe' }) && isVmAction({ app: 'vmrc.exe' }),
      'A2-04 isVmAction(): browser-hosted VM consoles (noVNC/Guacamole/Proxmox) and VNC/Citrix/VMRC clients detected');
    ok(vmOf('vncviewer.exe', 'ProdBox - RealVNC Viewer')?.kind === 'VNC'
      && vmOf('wfica32.exe', 'CorpDesktop - Citrix Viewer')?.kind === 'Citrix'
      && vmOf('vmrc.exe', 'Win11 - VMware Remote Console')?.kind === 'VMware',
      'A2-04 vmOf(): VNC, Citrix, and VMware Remote Console recognised');

    // A2-09 & A2-10: dbSource newest-first excluding screen rows + screenText matches app/url/in_vm
    let gotOpts = null;
    const fakeDb = {
      async range(s, e, opts) {
        gotOpts = opts;
        const rows = [
          { time: T3(20), kind: 'input', app: 'Chrome', action: 'click', element: 'Send' },
          { time: T3(10), kind: 'screen', app: 'Firefox', window: 'Board', url: 'https://jira.corp/board', in_vm: 'Win11-Lab', text: 'sprint backlog' },
          { time: T3(5), kind: 'input', app: 'Chrome', action: 'window_focus', window: 'Messenger', url: 'https://messenger.com/t/1' },
        ];
        const filtered = opts.filter ? rows.filter(opts.filter) : rows;
        return { list: opts.newestFirst ? filtered : [...filtered].reverse() };
      },
    };
    const src = dbSource(fakeDb);
    const actRes = await src.actions({ minutes_ago: 120 });
    ok(gotOpts?.newestFirst === true && actRes.count >= 1, 'A2-09 dbSource.actions(): reads newest-first excluding screen rows');
    const hitVm = await src.screenText({ query: 'Win11-Lab', minutes_ago: 120 });
    const hitUrl = await src.screenText({ query: 'jira.corp', minutes_ago: 120 });
    ok(hitVm.hits.length === 1 && hitUrl.hits.length === 1, 'A2-10 dbSource.screenText(): matches VM name, app, and site URL');

    // A2-12: cropJpeg shifts an edge box inside image bounds so a square marker stays circular/square (not squashed)
    const W = 200, H = 100, rgba = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, nearTop = y < 20 && x >= 80 && x < 100;
      rgba[i] = nearTop ? 240 : 20; rgba[i + 1] = nearTop ? 40 : 20; rgba[i + 2] = nearTop ? 40 : 20; rgba[i + 3] = 255;
    }
    const sampleJpg = Buffer.from(encodeJpeg({ data: rgba, width: W, height: H }, 95).data);
    // edge box at very top (t=0, b=0.1 -> 20x10 px box near y=0): side = round(20*1.1)=22, shifted to y0=0..22, x0=79..101
    const cropped = await cropJpeg(sampleJpg, { l: 0.4, t: 0, r: 0.5, b: 0.1 }, 44);
    const dec = decodeJpeg(cropped, { useTArray: true });
    // red block (20x20 px inside 22x22 square) should fill ~90% of height (y < 40) AND not stretch vertically past ~95%
    let redRows = 0;
    for (let y = 0; y < dec.height; y++) { const idx = (y * dec.width + Math.floor(dec.width / 2)) * 4; if (dec.data[idx] > 150 && dec.data[idx + 1] < 100) redRows++; }
    ok(dec.width === 44 && dec.height === 44 && redRows >= 34 && redRows <= 42,
      `A2-12 cropJpeg(): edge box shifts square inside bounds without distorting aspect ratio (redRows=${redRows}/44)`);

    // A2-02/03/06/11: sp-support.mjs helpers
    const health = createRecorderHealth({ downAfter: 3 });
    ok(health.check(false) === 'unsure' && health.check(false) === 'unsure' && health.check(false) === 'down' && health.check(true) === 'up',
      'A2-11 createRecorderHealth(): requires 3 consecutive missed checks before declaring down');
    const merged = mergeCaptures({ name: 'Renamed', captures: [{ frame: 1, time: T3(1) }], captures_bytes: 100, captures_until: T3(1) },
      { name: 'Old', captures: [{ frame: 1, time: T3(1) }, { frame: 2, time: T3(2) }], captures_bytes: 250, captures_until: T3(2) });
    ok(merged.name === 'Renamed' && merged.captures.length === 2 && merged.captures_bytes === 250,
      'A2-06 mergeCaptures(): preserves rename while merging newly copied captures');
    const sliceStarts = [];
    const spSrc = createScreenSource({
      feed: async ({ start, end }) => { sliceStarts.push(start); return [{ id: `e-${start}`, kind: 'screen', time: start, app: 'vmconnect.exe', window: 'Lab', text: `screen ${start}`, frame: 9 }]; },
      screenpipeFrame: async () => sampleJpg,
      session: async () => ({ id: 's1', captures: [{ time: T3(5), app: 'Chrome', window: 'Messenger', url: 'https://messenger.com/t/1', file: '1.jpg', frame: 1 }] }),
      savedFrame: async () => sampleJpg,
    });
    const sc = await spSrc.screens(T3(0), new Date(Date.parse(T3(0)) + 30 * 60_000).toISOString(), { limit: 120 });
    ok(sliceStarts.length >= 4 && sc.length >= 4, `A2-03 sp-support screens(): slices across the whole session (${sliceStarts.length} slices)`);
    const fr = await spSrc.frames({ platform: 'messenger.com', time: T3(5), sessionId: 's1', max: 2 });
    ok(fr.length === 1 && fr[0].frame === 1, 'A2-02 sp-support frames(): returns saved session capture matching platform');
  }
}

// ---- GRP: group chats and channels are told apart from 1-on-1 conversations, everywhere
{
  const T = (m) => new Date(Date.UTC(2026, 11, 11, 3, m, 0)).toISOString();
  const kindOf = (k) => (k === 'slack.com' ? 'work_chat' : 'messaging');
  const st = emptyState();
  st.platforms = [{ key: 'slack.com', name: 'Slack', social: true, source: 'ai' }, { key: 'facebook.com', name: 'Facebook', social: true, source: 'ai' }];
  applyExtraction(st, { engagements: [
    { time: T(1), platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith', text: 'see you at 10', confidence: 0.9 },
    { time: T(2), platform: 'slack.com', kind: 'message_sent', person: null, chat_type: 'group', group: 'Ops Team', participants: ['Alice Nguyen', 'Carol King', 'alice nguyen', ' '], text: 'deploying now' },
    { time: T(3), platform: 'slack.com', kind: 'message_sent', person: '#incident-42', text: 'on it' },                       // channel put in person
    { time: T(4), platform: 'facebook.com', kind: 'message_sent', person: 'Alice, Bob, Charlie', text: 'hi all' },              // a list of people
    { time: T(5), platform: 'facebook.com', kind: 'message_sent', person: 'Dan, Erin & 2 others', text: 'lunch?' },
    { time: T(6), platform: 'facebook.com', kind: 'message_sent', person: 'Frank Ocean', participants: ['Frank Ocean', 'Gina Lee'], text: 'thanks both' },
    { time: T(7), platform: 'app:outlook', kind: 'message_sent', person: 'Smith, Bob', text: 'report attached' },               // Lastname, Firstname: a person
  ] }, { source: 'ai_final', kindOf });
  const names = st.people.map((p) => p.name).sort();
  ok(JSON.stringify(names) === JSON.stringify(['Bob Smith', 'Smith, Bob']),
    `GRP: group chats and channels never become people (people: ${JSON.stringify(names)})`);
  const by = (t) => st.engagements.find((e) => e.text === t);
  const g = by('deploying now');
  ok(g.chat_type === 'group' && g.group === 'Ops Team' && !g.person && JSON.stringify(g.participants) === JSON.stringify(['Alice Nguyen', 'Carol King']),
    `GRP: a group keeps chat_type, group and distinct participants, and no person (${JSON.stringify(g)})`);
  ok(by('on it').chat_type === 'group' && by('on it').group === '#incident-42' && !by('on it').person, 'GRP: a #channel the model put in person is a group');
  ok(by('hi all').chat_type === 'group' && JSON.stringify(by('hi all').participants) === JSON.stringify(['Alice', 'Bob', 'Charlie']) && by('hi all').group === 'Alice, Bob, Charlie',
    `GRP: "Alice, Bob, Charlie" is a group, its names become participants (${JSON.stringify(by('hi all'))})`);
  ok(by('lunch?').chat_type === 'group' && JSON.stringify(by('lunch?').participants) === JSON.stringify(['Dan', 'Erin']), `GRP: "Dan, Erin & 2 others" is a group (${JSON.stringify(by('lunch?').participants)})`);
  ok(by('thanks both').chat_type === 'group' && !by('thanks both').person && by('thanks both').group === 'Frank Ocean, Gina Lee' && by('thanks both').participants.includes('Gina Lee'),
    `GRP: two or more participants make it a group even with a person named; an unnamed group is named by its members (${by('thanks both').group})`);
  ok(by('see you at 10').chat_type === 'direct' && by('see you at 10').person && by('report attached').chat_type === 'direct', 'GRP: a message to one person is a 1-on-1 (chat_type direct)');
  // long names and member lists are capped
  const big = chatOf({ chat_type: 'group', group: 'G'.repeat(400), participants: Array.from({ length: 40 }, (_, i) => `Member ${i} ${'x'.repeat(100)}`) });
  ok(big.name.length === 160 && big.participants.length === 20 && big.participants.every((x) => x.length <= 80), 'GRP: group name ≤ 160, at most 20 participants of ≤ 80 characters');
  ok(chatOf({}, 'Bob Smith').group === false && chatOf({}, 'Ops Team (5)').group === true && cleanParticipants(['Me', 'you', 'Al', 'al']).join() === 'Al',
    'GRP: one name is a person; a member count is a group; "me"/"you" and repeats are not participants');
  // the same group message seen again: one entry, members merged; a new group with the same text stays apart
  const before = st.engagements.length;
  const added = applyExtraction(st, { engagements: [
    { time: T(2), platform: 'slack.com', kind: 'message_sent', chat_type: 'group', group: 'ops team', participants: ['Carol King', 'Hank Hill'], text: 'deploying now' },
    { time: T(2), platform: 'slack.com', kind: 'message_sent', chat_type: 'group', group: 'Dev Team', text: 'deploying now' },
  ] }, { source: 'ai_final', kindOf });
  ok(st.engagements.length === before + 1 && added === 2 && JSON.stringify(g.participants) === JSON.stringify(['Alice Nguyen', 'Carol King', 'Hank Hill']),
    `GRP: dedupe by (kind, platform, group, text): members merged, another group kept apart (${JSON.stringify(g.participants)})`);
  // an older 1-on-1 entry with no chat_type is the same message, now known to be direct
  const old = emptyState();
  applyExtraction(old, { engagements: [{ time: T(1), platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith', text: 'hi' }] }, { source: 'ai_live', kindOf });
  delete old.engagements[0].chat_type;
  applyExtraction(old, { engagements: [{ time: T(1), platform: 'facebook.com', kind: 'message_sent', person: 'Bob Smith', text: 'hi' }] }, { source: 'ai_final', kindOf });
  ok(old.engagements.length === 1 && old.engagements[0].chat_type === 'direct', 'GRP: an entry from before chat_type existed is upgraded, not duplicated');
  // the engagement line (and so the summary) keeps groups apart from people
  const line = engagementLine(st);
  ok(/^Bob Smith: messaged on Facebook; Smith, Bob: messaged on outlook; /.test(line) && line.includes('Group "Ops Team" on Slack: messaged') && line.includes('Group "#incident-42" on Slack: messaged')
    && !/posted/.test(line), `GRP: engagementLine lists group chats apart (${line})`);
  const two = emptyState();
  applyExtraction(two, { engagements: [1, 3].map((m) => ({ time: T(m), platform: 'slack.com', kind: 'message_sent', chat_type: 'group', group: 'Ops Team', text: `msg ${m}` })) }, { source: 'ai_final', kindOf });
  two.platforms = st.platforms;
  ok(engagementLine(two) === 'Group "Ops Team" on Slack: messaged (2×)', `GRP: repeated group messages are counted (${engagementLine(two)})`);

  // verifyScreens: what the picture says about the conversation (group, members) is kept
  const Ts = (sec) => new Date(Date.UTC(2026, 11, 11, 4, 0, sec)).toISOString();
  const plat = {};
  const vision = { model: 'scripted', async json(system) {
    if (/^You read an analyst's activity log/.test(system)) return { engagements: [{ time: Ts(10), platform: 'messenger.com', kind: 'message_sent', person: 'Ops Team', chat_type: 'group', group: 'Ops Team', text: 'shipping it' }] };
    if (/BEFORE and AFTER screenshots/.test(system)) return { platform: 'messenger.com', person: null, chat_type: 'group', group: 'Ops Team', participants: ['Alice Nguyen', 'Bob Smith'],
      messages: [{ text: 'shipping it today', confidence: 0.95 }] };
    return {};
  } };
  const screens = [{ time: Ts(10), app: 'Shared screen', window: 'Ops Team (3) | Messenger', text: 'Messenger Ops Team 3 members Alice Nguyen Bob Smith Sending.' }];
  const host = { ai: vision, platforms: { get: (k) => plat[k], set: async (k, v) => { plat[k] = v; }, all: () => Object.values(plat) }, log: { warn() {} },
    screens: async () => screens, frames: async (q) => [{ buf: new Uint8Array([0xff, 0xd8, 1]), time: q.time, frame: 1 }] };
  const sv = emptyState();
  await createEngager(host).fromScreens(sv, { start: Ts(0), end: Ts(30) }, { source: 'ai_final', sessionId: 's' });
  const v = sv.engagements.find((e) => e.kind === 'message_sent');
  ok(sv.engagements.length === 1 && v.text === 'shipping it today' && v.chat_type === 'group' && v.group === 'Ops Team' && JSON.stringify(v.participants) === JSON.stringify(['Alice Nguyen', 'Bob Smith']) && !sv.people.length,
    `GRP: verifyScreens passes chat_type, group and participants through; no person is made (${JSON.stringify(sv.engagements)})`);

  // session file: sanitize, shareable and toText keep and cap the group fields
  const file = sanitize({ format: 'activity-log-session', started_at: T(0), actions: [], people: st.people,
    engagements: [...st.engagements, { time: T(9), platform: 'slack.com', kind: 'message_sent', chat_type: 'party', group: 'X', participants: ['a'], text: 'bad type' },
      { time: T(9), platform: 'slack.com', kind: 'message_sent', chat_type: 'group', group: 'Y'.repeat(300), participants: [...Array(30).keys()].map((i) => `P${i}${'z'.repeat(90)}`).concat([5, null]), text: 'big' }] });
  const fg = file.engagements.find((e) => e.text === 'deploying now'), bad = file.engagements.find((e) => e.text === 'bad type'), bg = file.engagements.find((e) => e.text === 'big');
  ok(fg.chat_type === 'group' && fg.group === 'Ops Team' && fg.participants.length === 3 && file.engagements.find((e) => e.text === 'see you at 10').chat_type === 'direct',
    'GRP: sanitize keeps chat_type, group and participants');
  ok(!('chat_type' in bad) && !('group' in bad) && !('participants' in bad) && bg.group.length === 160 && bg.participants.length === 20 && bg.participants.every((x) => typeof x === 'string' && x.length <= 80),
    'GRP: sanitize drops an unknown chat_type and caps group (160) and participants (20 × 80)');
  const round = sanitize(JSON.parse(JSON.stringify(shareable({ ...file, id: 'x', engage: { cursor: 'c' } }))));
  ok(JSON.stringify(round.engagements) === JSON.stringify(file.engagements), 'GRP: export (shareable) → import (sanitize) round-trips group chats unchanged');
  const sh = shareable({ engagements: [{ time: T(1), platform: 'p', kind: 'message_sent', chat_type: 'group', group: '  G  ', participants: ['A', 'a', 7] }, { time: T(1), platform: 'p', kind: 'post' }] });
  ok(JSON.stringify(sh.engagements[0]) === JSON.stringify({ time: T(1), platform: 'p', kind: 'message_sent', chat_type: 'group', group: 'G', participants: ['A'] }) && !('chat_type' in sh.engagements[1]),
    `GRP: shareable cleans the group fields and leaves other engagements alone (${JSON.stringify(sh.engagements)})`);
  const text = toText({ ...file, actions: [] });
  ok(/message sent: “deploying now”/.test(text) === false && text.includes('[group: Ops Team (Alice Nguyen, Carol King, Hank Hill)]: “deploying now”') && text.includes('— Bob Smith [1-on-1]: “see you at 10”'),
    'GRP: toText tags [group: …] and [1-on-1]');
  ok(!toText({ ...file, actions: [], engagements: [{ time: T(1), platform: 'p', kind: 'post', text: 'plain' }] }).includes('[1-on-1]'), 'GRP: toText adds no tag when chat_type is unknown');

  // Ask AI: filter by group name or member, and every line says group or 1-on-1
  const all = engagementLines({ people: st.people, engagements: st.engagements });
  ok(all.engagements.some((l) => /message sent \[group: Ops Team \(Alice Nguyen, Carol King, Hank Hill\)\]: “deploying now”$/.test(l))
    && all.engagements.some((l) => /message sent — Bob Smith \[1-on-1\]: “see you at 10”$/.test(l)), `GRP: Ask AI lines tag [group: …] vs [1-on-1] (${all.engagements.join(' | ')})`);
  const ops = engagementLines({ people: st.people, engagements: st.engagements }, 'ops team');
  const hank = engagementLines({ people: st.people, engagements: st.engagements }, 'hank');
  const bobL = engagementLines({ people: st.people, engagements: st.engagements }, 'bob smith');
  ok(ops.engagements.length === 1 && hank.engagements.length === 1 && /deploying now/.test(hank.engagements[0]) && bobL.engagements.length === 1 && /\[1-on-1\]/.test(bobL.engagements[0]),
    `GRP: Ask AI's filter matches a group's name and members as well as a person (${ops.engagements.length}, ${hank.engagements.length}, ${bobL.engagements.length})`);
}
