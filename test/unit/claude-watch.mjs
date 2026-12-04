import { parseMessage, createClaudeWatcher } from '../../appwatch.mjs';
import { toActions } from '../../actions.mjs';
import fs from 'node:fs';
const ok = (c, m) => console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`);
const raw32 = "Claude responded: Right, I can't take your MFA code, and you shouldn't send it in chat.\r\nChecking how the multi-factor login rules apply.\r\n?\r\nRight, I can't take your MFA code, and you shouldn't send it in chat. Anything typed in the conversation is kept there.\r\n Your Chrome session already works.\r\nShow message actions for Claude responded: Right";
const m = parseMessage(raw32);
ok(m.role === 'assistant' && m.text.startsWith("Right, I can't take") && !/Checking how|Show message actions|^\?/m.test(m.text) && /Chrome session/.test(m.text), `assistant parse: ${JSON.stringify(m.text.slice(0, 80))}`);
const u = parseMessage('You said: good work\r\ngood work\r\nShow message actions for You said: good work');
ok(u.role === 'user' && u.text === 'good work', `user parse: ${JSON.stringify(u)}`);
const t = parseMessage("Claude responded: Thanks.\nThanks.\nThanks. Here's where things stand:\nSubmitted today: 23 to 30 Nov");
ok(t.text === "Thanks. Here's where things stand:\nSubmitted today: 23 to 30 Nov", `repeat-prefix lines dropped: ${JSON.stringify(t.text)}`);
ok(parseMessage('Load earlier messages') === null, 'non-message ignored');

// watcher diff logic
const dir = process.argv[2] ?? (await import('node:path')).join((await import('node:os')).tmpdir(), `al-claude-${process.pid}`); fs.rmSync(dir, { recursive: true, force: true });
const w = createClaudeWatcher({ dir, script: 'x', log: () => {} });
const snap = (chat, msgs) => w._onSnapshot({ running: true, chat, messages: msgs.map(([n, raw]) => ({ n, total: 99, raw })) });
await snap('Timesheet', [[31, 'You said: hi\nhi'], [32, 'Claude responded: old reply\nold reply']]);
let ev = await w.events('2000-01-01T00:00:00Z', '2100-01-01T00:00:00Z');
ok(ev.length === 1 && ev[0].action === 'window_focus', `first look: only the chat view, no history (${ev.length})`);
await snap('Timesheet', [[32, 'Claude responded: old reply\nold reply'], [33, 'You said: cats?\ncats?'], [34, 'Claude responded: Cats are\nCats are']]);
await snap('Timesheet', [[33, 'You said: cats?\ncats?'], [34, 'Claude responded: Cats are great.\nCats are great. They purr.']]);
ev = await w.events('2000-01-01T00:00:00Z', '2100-01-01T00:00:00Z');
const msgs = ev.filter((e) => e.action === 'ai_message');
ok(msgs.length === 2 && msgs.find((e) => e.role === 'assistant').text === 'Cats are great. They purr.', `new messages recorded, streaming reply kept final text: ${msgs.map((e) => e.role + '=' + e.text).join(' | ')}`);
await snap('Other chat', [[5, 'Claude responded: x\nx']]);
await snap('Timesheet', [[34, 'Claude responded: Cats are great.\nCats are great. They purr.']]);
ev = await w.events('2000-01-01T00:00:00Z', '2100-01-01T00:00:00Z');
ok(ev.filter((e) => e.action === 'window_focus').map((e) => e.window).join(',') === 'Timesheet - Claude,Other chat - Claude,Timesheet - Claude'.split(',').reverse().join(','), 'chat switches recorded (3)');
ok(ev.filter((e) => e.action === 'ai_message').length === 2, 'no duplicates after switching back');

// app focus switching incl. away + claude in actions
const T = (s) => `2026-12-04T10:${s}+11:00`;
const feed = [
  { kind: 'input', action: 'app_switch', app: 'chrome.exe', time: T('00:00') },
  { kind: 'input', action: 'window_focus', app: 'chrome.exe', window: 'Inbox - Gmail - Google Chrome', time: T('00:01') },
  { kind: 'input', action: 'app_switch', away: true, time: T('01:00') },
  { kind: 'input', action: 'app_switch', away: true, time: T('01:30') },
  { kind: 'input', action: 'app_switch', app: 'claude.exe', time: T('02:00') },
  { kind: 'input', action: 'window_focus', app: 'claude.exe', window: 'Timesheet - Claude', time: T('02:01') },
  { kind: 'input', action: 'text', app: 'claude.exe', window: 'Timesheet - Claude', text: 'cats?', time: T('02:10') },
  { kind: 'input', action: 'ai_message', role: 'user', app: 'claude.exe', window: 'Timesheet - Claude', text: 'cats?', time: T('02:11') },
  { kind: 'input', action: 'ai_message', role: 'assistant', app: 'claude.exe', window: 'Timesheet - Claude', text: 'Cats are great. They purr.', time: T('02:15') },
  { kind: 'input', action: 'app_switch', app: 'chrome.exe', time: T('03:00') },
  { kind: 'input', action: 'app_switch', app: 'chrome.exe', time: T('03:05') },
];
const acts = toActions(feed);
console.log(acts.map((a) => '   ' + a.summary).join('\n'));
ok(acts.filter((a) => a.action === 'switched_app').map((a) => a.app).join(',') === 'Chrome,Claude,Chrome', 'switches: Chrome → (away) → Claude → Chrome');
ok(acts.filter((a) => a.action === 'switched_away').length === 1, 'one away marker for two unrecorded switches');
ok(acts.some((a) => a.summary === "Claude replied: 'Cats are great. They purr.'"), 'Claude reply action');
ok(!acts.some((a) => a.action === 'sent_message'), 'sent message folded into typed text');
const a2 = toActions([
  { kind: 'input', action: 'app_switch', app: 'claude.exe', time: T('05:00') },
  { kind: 'input', action: 'text', app: 'claude.exe', window: 'Timesheet - Claude', text: 'ni wish i could provide you with the login mfa wbut it may be impossible right?', time: T('05:10') },
  { kind: 'input', action: 'ai_message', role: 'user', app: 'claude.exe', window: 'Timesheet - Claude', text: 'i wish i could provide you with the login mfa but it may be impossible right?', time: T('05:12') }]);
ok(a2.filter((a) => a.action === 'typed').length === 1 && a2.find((a) => a.action === 'typed').text === 'i wish i could provide you with the login mfa but it may be impossible right?' && !a2.some((a) => a.action === 'sent_message'),
  `typed text corrected from Claude's copy: ${a2.map((a) => a.summary).join(' | ')}`);
fs.rmSync(dir, { recursive: true, force: true });
