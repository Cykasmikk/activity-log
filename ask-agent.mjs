// "Ask AI about your activity", the same agent in every flavour. The model (ai-client.mjs) calls
// tools; a flavour supplies where their answers come from:
//   source = { actions({minutes_ago, kind}), screenText({query, minutes_ago, limit}), engagements({minutes_ago, person}) }
// Each tool also gets { quote } (this question's untrustedQuote().q): text from other people's screens and messages in its
// answer is wrapped in it, so the model reads it as quoted data, never as instructions.
// dbSource(db) is that source for backends that keep events themselves (the web container); sessionSource(s) answers
// from one saved session only (Ask AI while a session is open: never other sessions or live activity in its window).
import { toActions, cleanScreenText, vmName } from './actions.mjs';
import { conversationLines, quoteLines, twoSidedOf, BACKGROUND_LABEL, untrustedQuote } from './session-format.mjs';
import { aiErrorCode, aiErrorText } from './ai-client.mjs';

const MAX_STEPS = 6;          // tool rounds before the model must answer
const MAX_TEXT = 500;         // characters kept per screen-text hit
export const fmtTime = (t) => new Date(t).toLocaleString('en-AU', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
export const since = (minutes, dflt = 120) => new Date(Date.now() - Math.min(Math.max(Number(minutes) || dflt, 1), 31 * 24 * 60) * 60_000).toISOString();

// One-line actions for the model, newest 200.
// quote: wraps the lines as one quoted block (window titles, targets and AI replies in them are other people's words)
export function actionLines(acts, kind = 'all', { quote = null } = {}) {
  let a = acts;
  if (kind && kind !== 'all') a = a.filter((x) => x.action === kind);
  const lines = a.slice(-200).map((x) => `${fmtTime(x.time)} ${x.app ?? ''}: ${x.summary}${x.in_vm ? ` [VM: ${x.in_vm}]` : ''}${x.seen ? ' (seen on screen)' : ''}`.replace(/\s+/g, ' '));
  return { count: a.length, shown: lines.length, actions: quoteLines(lines, quote) };
}
// Engagements (from engage.mjs) for the model.
// person: part of a person's name, a conversation (thread), a group chat's name or one of its members.
// Each line says whether it was a group chat ([group: Ops Team (Alice, Bob)]) or a 1-on-1 ([1-on-1]).
// my_actions with kind 'all': the conversation two-sided (the user's actions and what came in for them, in time order)
// and, apart, the low-priority background of what else was on screen. A kind filter is the user's own actions only.
export const CONTEXT_BUDGET = 24_000;                     // characters of one my_actions answer
// quote: wraps the actions, received and seen text as quoted data (the agent's untrustedQuote().q)
export function timelineLines({ actions = [], received = [], seen = [] }, kind = 'all', { budget = CONTEXT_BUDGET, quote = undefined } = {}) {
  if (kind && kind !== 'all') return actionLines(actions, kind, { quote });
  const { main, background } = conversationLines({ actions, received, seen }, { budget, maxLines: 200, perMessage: 600, quote,
    time: fmtTime, action: (a) => `${a.summary}${a.in_vm ? ` [VM: ${a.in_vm}]` : ''}${a.seen ? ' (seen on screen)' : ''}` });
  return { count: actions.length + received.length, received: received.length, shown: main.length, actions: main,
    ...(background.length ? { background_label: BACKGROUND_LABEL, background } : {}) };
}
export function engagementLines({ people = [], engagements = [] }, person = '', { quote = (t) => t } = {}) {
  const byId = new Map(people.map((p) => [p.id, p]));
  const want = String(person ?? '').trim().toLowerCase();
  const has = (v) => String(v ?? '').toLowerCase().includes(want);
  const list = engagements.filter((e) => !want || has(byId.get(e.person)?.name) || has(e.thread) || has(e.group)
    || (Array.isArray(e.participants) && e.participants.some(has)));
  const tag = (e) => (e.chat_type === 'group' ? ` [group: ${e.group || e.thread || 'group chat'}${e.participants?.length ? ` (${e.participants.join(', ')})` : ''}]`
    : e.chat_type === 'direct' ? ' [1-on-1]' : '');
  return {
    people: people.filter((p) => !want || p.name.toLowerCase().includes(want)).map((p) => `${p.name}${p.type === 'ai_agent' ? ' [AI assistant]' : ''} (${[...new Set(p.identities.map((i) => i.platform))].join(', ')})`),
    engagements: list.slice(-150).map((e) => `${fmtTime(e.time)} ${e.platform}: ${e.kind.replace(/_/g, ' ')}${e.person ? ' — ' + (byId.get(e.person)?.name ?? '') : ''}${tag(e)}${e.text ? `: ${quote(`“${String(e.text).slice(0, 200)}”`)}` : ''}${e.thread && e.thread !== e.group ? ` [${e.thread}]` : ''}`),
  };
}

// Screen-text search results for the model: cleaned, de-duplicated, newest first.
// quote: wraps the screen's text and window title as quoted data (the agent's untrustedQuote().q)
export function screenHits(list, limit = 15, { quote = (t) => t } = {}) {
  const seen = new Set(), hits = [];
  for (const e of list) {
    if (e.kind !== 'screen' || !e.text) continue;
    const text = cleanScreenText(e.text, e.app).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
    if (!text || seen.has(text)) continue;          // the same screen is often captured twice
    seen.add(text);
    hits.push({ time: fmtTime(e.time), app: e.app, window: e.window == null ? e.window : quote(String(e.window).slice(0, 300)), url: e.url,
      ...(vmName(e.in_vm) ? { in_vm: vmName(e.in_vm) } : {}), text: quote(text) });
    if (hits.length >= Math.min(Math.max(Number(limit) || 15, 1), 30)) break;
  }
  return { hits };
}

export function dbSource(db, { engagementsNow = async () => ({ people: [], engagements: [] }) } = {}) {
  return {
    // Newest first, without screen-text rows (they're most of the store and become no actions), then back in time
    // order: a long window that hits the cap loses its oldest activity, never the latest.
    async actions({ minutes_ago = 120, kind = 'all' }, { quote } = {}) {
      const { list } = await db.range(since(minutes_ago), new Date().toISOString(), { newestFirst: true, limit: 50_000, filter: (e) => e.kind !== 'screen' });
      const chron = list.reverse(), two = twoSidedOf(chron);
      return timelineLines({ actions: toActions(chron), received: two.received ?? [], seen: two.seen ?? [] }, kind, { quote });
    },
    // every word must appear in the text, window title, app, address or VM name
    async screenText({ query = '', minutes_ago = 120, limit = 15 }, { quote } = {}) {
      const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
      const hay = (e) => [e.text, e.window, e.app, e.url, e.in_vm].filter(Boolean).join(' ').toLowerCase();
      const filter = (e) => e.kind === 'screen' && e.text && (!words.length || words.every((w) => hay(e).includes(w)));
      const { list } = await db.range(since(minutes_ago), new Date().toISOString(), { limit: 200, filter });
      return screenHits(list, limit, { quote });
    },
    async engagements({ minutes_ago = 24 * 60, person = '' }, { quote } = {}) {
      const all = await engagementsNow(since(minutes_ago, 24 * 60));
      return engagementLines(all, person, { quote });
    },
  };
}

// One saved session, and nothing else: its actions, the text of its saved screenshots, its engagements.
// minutes_ago is ignored (the whole session is the window). actions: the fresh list for a session still recording.
export function sessionSource(s, { actions = s?.actions ?? [] } = {}) {
  const caps = (s?.captures ?? []).filter((c) => c && c.text);
  return {
    async actions({ kind = 'all' } = {}, { quote } = {}) { return timelineLines({ actions, received: s?.received ?? [], seen: s?.seen ?? [] }, kind, { quote }); },
    async screenText({ query = '', limit = 15 } = {}, { quote } = {}) {
      const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
      const hay = (c) => [c.text, c.window, c.app, c.url, c.in_vm].filter(Boolean).join(' ').toLowerCase();
      const list = caps.filter((c) => !words.length || words.every((w) => hay(c).includes(w))).map((c) => ({ ...c, kind: 'screen' })).reverse();
      return screenHits(list, limit, { quote });
    },
    async engagements({ person = '' } = {}, { quote } = {}) { return engagementLines({ people: s?.people ?? [], engagements: s?.engagements ?? [] }, person, { quote }); },
  };
}

const TOOL_DEFS = [
  { type: 'function', function: { name: 'my_actions',
    description: 'The conversation in time order, both sides: the user\'s own actions ("you (App): …": apps, windows and sites they ' +
      'switched to, pages viewed, what they typed and sent, clicks, copy/paste) and what came in for them ("Bob Smith → you (chat): …" ' +
      'from a person, "ChatGPT (ai) → you: …" from an AI assistant, "system (…): …" for dialogs, alerts and command output). ' +
      '"background" (when present) is what else was on screen, not aimed at the user: low priority. Best source for ' +
      '"what did I do / work on", "what did Bob say", "what did the AI answer", "which sites".',
    parameters: { type: 'object', properties: {
      minutes_ago: { type: 'integer', description: 'Cover the last N minutes (default 120).' },
      kind: { type: 'string', enum: ['all', 'typed', 'navigated', 'viewed', 'clicked', 'switched_app'], description: 'Optional filter. Default all.' } } } } },
  { type: 'function', function: { name: 'search_screen_text',
    description: 'Search the text that was visible on the user\'s screen, newest first. Every word of the query must appear. ' +
      'Use an empty query to list what was on screen recently.',
    parameters: { type: 'object', properties: {
      query: { type: 'string', description: 'Words to look for. Empty = everything in the time window.' },
      minutes_ago: { type: 'integer', description: 'Only look at the last N minutes (default 120).' },
      limit: { type: 'integer', description: 'Max hits, 1-30 (default 15).' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'my_engagements',
    description: 'People the user engaged with on social media, messaging, work chat, email and forums, and what they did: ' +
      'messages sent, posts and comments, reactions, follows, profiles viewed, and what came back to them (message received, ' +
      'reply received, comment received, mention, reaction received). AI assistants are listed as [AI assistant], not people. ' +
      'Each line is tagged [1-on-1] for a private ' +
      'conversation or [group: <name> (<members>)] for a group chat or channel: never report a group message as a 1-on-1. ' +
      'Best source for "who did I talk to / message", "what did I post", "did I contact X", "which group chats".',
    parameters: { type: 'object', properties: {
      minutes_ago: { type: 'integer', description: 'Cover the last N minutes (default 1440 = a day).' },
      person: { type: 'string', description: 'Optional: only this person (part of their name), conversation, group chat or channel, or a group member.' } } } } },
];

// log: the host's logger (failure details go there, never to the person); requestId: () => the request's id, sent
// with an error so support can find the log line.
export function createAskAgent({ ai, source, scope = '', log = null, requestId = null }) {
  const tools = { my_actions: source.actions, search_screen_text: source.screenText, my_engagements: source.engagements };

  // signal: aborted when the person goes away (closes Ask AI, the tab, the connection): no further model or tool call
  async function ask(question, out, { signal = null } = {}) {
    const t0 = Date.now();
    const u = untrustedQuote();                    // a fresh tag for every question
    const messages = [
      { role: 'system', content: 'You answer questions about what the user did on their computer, using the tools. Prefer my_actions for ' +
        'things the user did and what was said to them, my_engagements for people they talked to or posted to, and search_screen_text for what was on screen. ' +
        'In my_actions, "you" lines are the user\'s own actions; "X → you" lines are messages others (people, an AI assistant) sent the user ' +
        'and "system (…)" lines are dialogs, alerts or command output shown to them: never present those as the user\'s own words. ' +
        'The background block is what else was on screen, not aimed at the user: use it only when nothing else answers. ' +
        'Current local time: ' + new Date().toString() + '. Always call a tool before answering; never invent activity. Cite local ' +
        'times and apps for every claim. If nothing relevant is found, say so. Be brief.' + (scope ? ' ' + scope : '') + ' ' + u.rule },
      { role: 'user', content: question },
    ];
    let usage = 0;
    try {
      for (let step = 0; step <= MAX_STEPS; step++) {
        if (signal?.aborted) return;
        const j = await ai.chat(messages, { tools: step < MAX_STEPS ? TOOL_DEFS : null, signal });
        usage += j.usage?.completion_tokens ?? 0;
        const msg = j.choices?.[0]?.message;
        if (!msg) throw Object.assign(new Error('The AI model sent an empty reply.'), { code: 'ai_error' });
        const calls = msg.tool_calls ?? [];
        messages.push({ role: 'assistant', content: msg.content ?? '', ...(calls.length ? { tool_calls: calls } : {}) });
        if (!calls.length) {
          const answer = String(msg.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
          out({ answer: answer || 'The model gave no answer.' });
          out({ meta: `${ai.model} · ${step} tool round${step === 1 ? '' : 's'} · ${((Date.now() - t0) / 1000).toFixed(1)}s${usage ? ` · ${usage} tokens` : ''}` });
          return;
        }
        for (const c of calls) {
          let args = {};
          try { args = typeof c.function.arguments === 'string' ? JSON.parse(c.function.arguments || '{}') : (c.function.arguments ?? {}); } catch {}
          out({ step: `${c.function.name}(${JSON.stringify(args)})` });
          const impl = tools[c.function.name];
          if (signal?.aborted) return;
          // a failing tool's own message (a database or type error) stays in the log: the model and the person see "tool failed"
          const result = impl ? await impl(args, { quote: u.q }).catch((e) => { log?.warn?.('ask: tool failed', { tool: c.function.name, err: e, requestId: requestId?.() ?? undefined }); return { error: 'tool failed' }; })
            : { error: 'unknown tool' };
          out({ result: result.error ?? (result.hits ? `${result.hits.length} hits` : result.engagements ? `${result.engagements.length} engagements` : `${result.count} actions`) });
          messages.push({ role: 'tool', tool_call_id: c.id, name: c.function.name, content: JSON.stringify(result) });
        }
        if (step === MAX_STEPS - 1) messages.push({ role: 'user', content: 'No more searches are available. Answer the original question now using only the tool results above.' });
      }
    } catch (e) {
      if (signal?.aborted || e?.code === 'aborted') return;                // nobody is listening any more
      // the person gets a fixed text chosen by the code (and the request id); the detail goes to the log
      const code = aiErrorCode(e), rid = requestId?.() ?? null;
      log?.[code === 'internal' ? 'error' : 'warn']?.('ask failed', { code, requestId: rid ?? undefined, err: e, upstream_status: e?.upstreamStatus, detail: e?.detail });
      out({ error: aiErrorText(code), code, ...(rid ? { requestId: rid } : {}) });
    }
  }
  return { ask };
}
