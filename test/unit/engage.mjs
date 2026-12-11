// Engagement logic without a model: people grouping, analyst edits, session file v2, and a full
// pass + summary against the fake model.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyState, applyExtraction, mergePeople, splitPerson, dismissSuggestion, chooseAvatar, namesCompatible, engagementLine, createEngager, platformKeys, pickScreens, isOwnScreen, jpegSize } from '../../engage.mjs';
import { sanitize, toText, withoutAvatars } from '../../session-format.mjs';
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
