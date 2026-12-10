// Engagement logic without a model: people grouping, analyst edits, session file v2, and a full
// pass + summary against the fake model.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyState, applyExtraction, mergePeople, splitPerson, dismissSuggestion, chooseAvatar, namesCompatible, engagementLine, createEngager, platformKeys } from '../../engage.mjs';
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
