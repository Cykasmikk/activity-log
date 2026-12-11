// Engagement logic without a model: people grouping, analyst edits, session file v2, and a full
// pass + summary against the fake model.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyState, applyExtraction, mergePeople, splitPerson, dismissSuggestion, chooseAvatar, namesCompatible, engagementLine, createEngager, platformKeys, pickScreens, isOwnScreen } from '../../engage.mjs';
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
