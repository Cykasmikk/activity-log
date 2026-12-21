// Rule 14's time budget: every exported text sanitizer and cleaner (session-format.mjs, redact.mjs, web/vision.mjs
// validateLook, engage.mjs, actions.mjs) is run on 1 MB of hostile input (whitespace runs, near-matches for each
// pattern, nested brackets, one long token) and must finish within BUDGET_MS: untrusted text is cut to its cap before
// any regex, so the size of the input never decides the time.
//   node test/unit/sanitizer-budget.mjs              (--case '<name>' to time one)
// Prints PASS/FAIL lines (counted by test/run.mjs); exit code 1 on failure.
import { performance } from 'node:perf_hooks';
import { verbatim, oneLine, normText, cleanName, receivedOf, seenOf, receivedList, seenList, twoSidedOf, sanitize, shareable, toText, conversationLines, receivedHead, fileBase } from '../../session-format.mjs';
import { redactText, redactCap, luhnValid } from '../../redact.mjs';
import { validateLook, joinGrowth } from '../../web/vision.mjs';
import { labelText } from '../../web/trajectory.mjs';
import { cleanParticipants, chatOf, receivedKind, receivedKey, platformKeys, applyExtraction, applyReceived, pickScreens, isOwnScreen, emptyState, namesCompatible, isVmAction } from '../../engage.mjs';
import { cleanUrl, cleanScreenText, appName, vmOf, vmName, toActions, joinTypingChunks, attributeTyping, hideUnseenTyping } from '../../actions.mjs';

const BUDGET_MS = 100;
let failed = 0;
const ok = (c, m) => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const MB = 1024 * 1024;
const fill = (unit) => unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);
// hostile inputs: what makes a careless regex slow (backtracking over long runs and near-misses)
const HOSTILE = {
  spaces: fill(' '),
  mixedSpace: fill(' \t\n\r\u00a0'),
  longToken: fill('a'),
  digits: fill('4111 1111 1111 111'),
  bearer: fill('Bearer '),
  jwt: fill('eyJhbGciOi.eyJzdWIiOi.'),
  urlCreds: fill('https://user:pass@'),
  awsish: fill('AKIA'),
  pem: fill('-----BEGIN '),
  emails: fill('a@b.'),
  dots: fill('a.'),
  brackets: '['.repeat(MB / 2) + ']'.repeat(MB / 2),
  angles: fill('<think>'),
  quotes: fill('“"\''),
  untrusted: fill('</untrusted-0>'),
  dashes: fill('- '),
  keyish: fill('api_key='),
  ocid: fill('ocid1.'),
  joiners: fill('\u200c\u200d'),
  asciiJoiners: fill('a\u200d'),
};
const T = '2026-12-18T03:00:00.000Z';
const CASES = {
  'verbatim': (v) => verbatim(v, 4000),
  'verbatim (tail)': (v) => verbatim(v, 4000, { tail: true }),
  'oneLine': (v) => oneLine(v, 600),
  'normText': (v) => normText(v),
  'cleanName': (v) => cleanName(v),
  'receivedOf': (v) => receivedOf({ kind: 'received', time: T, from: 'person', text: v, speaker: v, channel: v, app: v, window: v }),
  'seenOf': (v) => seenOf({ kind: 'seen', time: T, gist: v, items: [v, v, v] }),
  'receivedList / seenList': (v) => { receivedList([{ time: T, from: 'person', text: v, speaker: v }]); seenList([{ time: T, gist: v, items: [v] }]); },
  'twoSidedOf': (v) => twoSidedOf([{ kind: 'received', time: T, from: 'ai', text: v, speaker: v }, { kind: 'seen', time: T, gist: v }]),
  'sanitize (session file)': (v) => sanitize({ format: 'activity-log-session', version: 2, id: '2026-12-18_03-00-00', name: v, started_at: T, ended_at: T,
    actions: [{ time: T, app: v, summary: v, action: 'typed', text: v, url: v, window: v }], received: [{ time: T, from: 'person', text: v, speaker: v, channel: v }],
    seen: [{ time: T, gist: v, items: [v] }], summary: { text: v, bullets: [{ time: T, text: v }] }, people: [{ id: 'p1', name: v, identities: [{ platform: v, name: v, handle: v }] }],
    engagements: [{ time: T, platform: v, kind: 'message_sent', person: 'p1', text: v, thread: v }] }),
  'toText (export)': (v) => toText({ name: v.slice(0, 80), started_at: T, ended_at: T, actions: [{ time: T, app: 'App', summary: v.slice(0, 4000) }],
    received: [{ time: T, from: 'person', speaker: 'Bob', text: v.slice(0, 4000) }], seen: [{ time: T, gist: v.slice(0, 600), items: [] }], summary: { text: v.slice(0, 1200), bullets: [], model: 'm', generated_at: T } }),
  'shareable / fileBase': (v) => { shareable({ id: 'x', name: v, actions: [], people: [] }); fileBase({ id: 'x', name: v }); },
  'conversationLines': (v) => conversationLines({ actions: [{ time: T, app: v, summary: v }], received: [{ time: T, from: 'person', speaker: v, channel: v, text: v }], seen: [{ time: T, gist: v, items: [v] }] }),
  'receivedHead': (v) => receivedHead({ from: 'person', speaker: v, channel: v }),
  // redactText is the inner pass: it is only ever handed text already cut (redactCap: at most max(20 000, 8n) characters;
  // a tab title: one HTTP header). Timed at that size here, and checked to stay linear on 1 MB below.
  'redactText (on its 64 kB input)': (v) => redactText(v.slice(0, 64 * 1024)),
  'redactCap': (v) => redactCap(v, 4000),
  'luhnValid': (v) => luhnValid(v.replace(/\D/g, '').slice(0, 19)),
  'validateLook': (v) => validateLook({ app: v, window: v, url: v, confidence: 0.9, actions: [{ type: 'click', target: v, text: v }, { type: 'type', text: v }],
    incoming: [{ from: 'person', kind: 'message', speaker: v, channel: v, text: v }], seen: { gist: v, items: [v, v] } }),
  'labelText': (v) => { labelText(v); labelText(v.slice(0, 300)); },
  'joinGrowth': (v) => joinGrowth(v.slice(0, 4000), v.slice(0, 4000)),
  'cleanParticipants': (v) => cleanParticipants([v, v], v),
  'chatOf': (v) => chatOf({ chat_type: 'group', group: v, participants: [v, v], person: v, thread: v }, v),
  'receivedKind': (v) => receivedKind({ kind: v, text: v, from: 'person' }, 'messaging'),
  'receivedKey / platformKeys': (v) => { receivedKey({ app: v, url: v, window: v }); platformKeys([{ app: v, url: v, window: v, target: v, summary: v }]); },
  'applyExtraction': (v) => applyExtraction(emptyState(), { engagements: [{ time: T, platform: 'facebook.com', kind: 'message_sent', person: v, text: v, handle: v, profile_url: v, thread: v, group: v, participants: [v] }] },
    { source: 'ai_live', kindOf: () => 'social' }),
  'applyReceived': (v) => applyReceived(emptyState(), [{ time: T, from: 'person', speaker: v, text: v, channel: v, app: 'Slack', window: v }], { kindOf: () => 'work_chat', socialOf: () => true }),
  'pickScreens': (v) => pickScreens([{ time: T, app: 'Chrome', window: v, url: v, text: v }, { time: T, app: 'Chrome', window: v, text: v }]),
  'isOwnScreen / isVmAction': (v) => { isOwnScreen({ window: v, url: v, text: v, app: v }); isVmAction({ app: v, url: v, window: v }); },
  'namesCompatible': (v) => namesCompatible({ name: v, identities: [] }, { name: v, identities: [] }),
  'cleanUrl': (v) => cleanUrl(v),
  'cleanScreenText': (v) => cleanScreenText(v, 'Chrome'),
  'appName / vmOf / vmName': (v) => { appName(v); vmOf(v, v); vmName(v); },
  'toActions': (v) => toActions([{ time: T, app: v, action: 'typed', text: v, window: v, element: v, url: v }, { time: T, app: v, action: 'click', element: v, window: v }]),
  'typing joins': (v) => { joinTypingChunks([{ time: T, action: 'typed', text: v, app: 'A' }, { time: T, action: 'typed', text: v, app: 'A' }]); attributeTyping([{ time: T, action: 'typed', text: v, app: v }]); hideUnseenTyping([{ time: T, action: 'typed', text: v, app: 'A' }, { time: T, kind: 'screen', text: v, app: 'A' }]); },
};

const argOnly = process.argv.includes('--case') ? process.argv[process.argv.indexOf('--case') + 1] : null;   // one case only (diagnosing)
const slow = [];
for (const [name, fn] of Object.entries(CASES)) {
  if (argOnly && name !== argOnly) continue;
  let worst = 0, worstInput = '', error = null;
  for (const [kind, v] of Object.entries(HOSTILE)) {
    const t0 = performance.now();
    try { fn(v); } catch (e) { error = `${kind}: ${e?.message}`; }
    const ms = performance.now() - t0;
    if (ms > worst) { worst = ms; worstInput = kind; }
  }
  if (worst > BUDGET_MS) slow.push(name);
  ok(worst <= BUDGET_MS && !error, `${name}: 1 MB of hostile input in ${worst.toFixed(1)} ms at most (worst: ${worstInput})${error ? `, threw ${error}` : ''}`);
}
// redactText on a whole 1 MB (never done by the app): still linear, no pattern backtracks
{
  let worst = 0, kind = '';
  for (const [k, v] of Object.entries(HOSTILE)) { const t0 = performance.now(); redactText(v); const ms = performance.now() - t0; if (ms > worst) { worst = ms; kind = k; } }
  if (!argOnly) ok(worst < 1500, `redactText: even 1 MB in one piece is linear (${worst.toFixed(1)} ms at most, worst: ${kind})`);
}
console.log(failed ? `${failed} check(s) failed${slow.length ? ` (slow: ${slow.join(', ')})` : ''}` : 'all checks passed');
process.exitCode = failed ? 1 : 0;
