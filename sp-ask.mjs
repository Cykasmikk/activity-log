#!/usr/bin/env node
// Ask a local Ollama model questions about your screenpipe history.
// The model gets one tool, search_screen_history, backed by screenpipe's
// local REST API (http://localhost:3030/search). Run on Windows (the API binds 127.0.0.1):
//
//   node sp-ask.mjs "what was I doing in chrome in the last 30 minutes?"
//   node sp-ask.mjs --model gemma4:26b --think "summarise my afternoon"
//
// Env: OLLAMA_URL (default http://localhost:11434), SP_MODEL (default qwen3.8:27b),
//      SCREENPIPE_URL (default http://localhost:3030), SCREENPIPE_API_KEY (else fetched via npx).

import { execSync } from 'node:child_process';
import { isSelf, cleanScreenText } from './actions.mjs';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return null; const [, v] = args.splice(i, 2); return v; };
const bool = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };

const MODEL = flag('--model') ?? process.env.SP_MODEL ?? 'qwen3.8:27b';
const THINK = bool('--think');
const VERBOSE = bool('--verbose');
const OLLAMA = process.env.OLLAMA_URL ?? 'http://localhost:11434';
const SP = process.env.SCREENPIPE_URL ?? 'http://localhost:3030';
const question = args.join(' ').trim();
if (!question) { console.error('usage: node sp-ask.mjs [--model m] [--think] [--verbose] "question"'); process.exit(2); }

const token = process.env.SCREENPIPE_API_KEY ??
  execSync('npx -y screenpipe@latest auth token', { env: { ...process.env, SCREENPIPE_NO_REMINDERS: '1' }, stdio: ['ignore', 'pipe', 'ignore'] })
    .toString().trim().split(/\r?\n/).pop().trim();

const MAX_TEXT = 500;      // chars kept per hit, keeps the 32K context comfortable
const MAX_STEPS = 6;       // tool-call rounds before forcing an answer

const tools = [{
  type: 'function',
  function: {
    name: 'my_actions',
    description: 'The user\'s own actions in time order: sites they navigated to, windows/chats they viewed, ' +
      'what they typed (and where: chat names, search boxes), clicks, copy/paste. Each has a local time, app ' +
      'and a one-line summary. Best source for "who did I talk to / message", "what did I search for / type", ' +
      '"which sites did I visit". Window titles name the chat or page (e.g. "Kirren Horne | Messenger").',
    parameters: {
      type: 'object',
      properties: {
        minutes_ago: { type: 'integer', description: 'Cover the last N minutes (default 120).' },
        kind: { type: 'string', enum: ['all', 'typed', 'navigated', 'viewed', 'clicked'], description: 'Optional filter. Default all.' },
      },
    },
  },
}, {
  type: 'function',
  function: {
    name: 'search_screen_history',
    description: 'Search the user\'s recorded screen text (OCR/accessibility) and audio transcripts. ' +
      'Returns timestamped hits with app and window names. Use an empty query to list recent activity.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords to full-text search. Empty string = everything in the time window.' },
        minutes_ago: { type: 'integer', description: 'Only look at the last N minutes (default 60).' },
        app_name: { type: 'string', description: 'Optional exact app filter, e.g. "chrome.exe", "Code.exe".' },
        content_type: { type: 'string', enum: ['all', 'ocr', 'audio', 'accessibility'], description: 'Default all.' },
        limit: { type: 'integer', description: 'Max hits, 1-30 (default 15).' },
      },
      required: ['query'],
    },
  },
}, {
  type: 'function',
  function: {
    name: 'activity_summary',
    description: 'Compressed overview of a time range: per-app usage (minutes, first/last seen), recent on-screen ' +
      'texts, and audio/speaker counts. Use this FIRST for "what did I do / timeline / summary" questions, ' +
      'then search_screen_history for details.',
    parameters: {
      type: 'object',
      properties: {
        minutes_ago: { type: 'integer', description: 'Cover the last N minutes (default 60).' },
        app_name: { type: 'string', description: 'Optional app filter.' },
      },
    },
  },
}];

// Focus mode (set by sp-viewer from screenpipe's include list): screenpipe still stores input
// events for every app, so drop anything outside the list. Same rule as --included-windows:
// case-insensitive "contains" on the app name OR window title.
const VIEWER_PORT = Number(process.env.SP_VIEWER_PORT ?? 3040);
const ONLY = (process.env.SP_ONLY ?? '').split('\n').map((s) => s.trim().toLowerCase()).filter(Boolean);
const inFocus = (app, win) => !ONLY.length ||
  ONLY.some((o) => (app ?? '').toLowerCase().includes(o) || (win ?? '').toLowerCase().includes(o));

async function activitySummary({ minutes_ago = 60, app_name }) {
  const p = new URLSearchParams({
    start_time: new Date(Date.now() - minutes_ago * 60_000).toISOString(),
    end_time: new Date().toISOString(),
  });
  if (app_name) p.set('app_name', app_name);
  const r = await fetch(`${SP}/activity-summary?${p}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return { error: `screenpipe ${r.status}: ${(await r.text()).slice(0, 200)}` };
  const j = await r.json();
  for (const t of j.recent_texts ?? []) t.text = cleanScreenText(t.text, t.app_name).slice(0, MAX_TEXT);
  // Keep focus-mode apps only, and never the viewer itself.
  for (const [k, v] of Object.entries(j)) {
    if (!Array.isArray(v)) continue;
    j[k] = v.filter((x) => {
      if (!x || typeof x !== 'object') return true;
      const app = x.app_name ?? x.app ?? x.name, win = x.window_name ?? x.window_title ?? x.window;
      if (app == null && win == null) return !ONLY.length || !/audio|speech|transcri/i.test(k);   // audio: off in focus mode
      return inFocus(app, win) && !isSelf({ window: win, url: x.browser_url }, VIEWER_PORT);
    });
  }
  return j;
}

const TOOL_IMPLS = { my_actions: myActions, search_screen_history: searchScreenHistory, activity_summary: activitySummary };

// Served by sp-viewer (already filtered to focus-mode apps, viewer excluded, passwords hidden).
async function myActions({ minutes_ago = 120, kind = 'all' }) {
  const m = Math.min(Math.max(Number(minutes_ago) || 120, 1), 7 * 24 * 60);
  let r;
  try { r = await fetch(`http://localhost:${VIEWER_PORT}/api/actions?minutes=${m}`); }
  catch { return { error: 'the activity-log viewer is not running, so actions are unavailable; use search_screen_history' }; }
  if (!r.ok) return { error: `viewer ${r.status}: ${(await r.text()).slice(0, 200)}` };
  const j = await r.json();
  let acts = j.actions ?? [];
  if (kind && kind !== 'all') acts = acts.filter((a) => a.action === kind);
  const fmt = (t) => new Date(t).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' });
  // newest 200 keep the context small; one line each
  const lines = acts.slice(-200).map((a) => `${fmt(a.time)} ${a.app ?? ''}: ${a.summary}`);
  return { count: acts.length, shown: lines.length, actions: lines };
}

async function searchScreenHistory({ query = '', minutes_ago = 60, app_name, content_type = 'all', limit = 15 }) {
  const p = new URLSearchParams({
    q: query,
    limit: String(Math.min(Math.max(limit, 1), 30)),
    content_type,
    start_time: new Date(Date.now() - minutes_ago * 60_000).toISOString(),
    end_time: new Date().toISOString(),
  });
  if (app_name) p.set('app_name', app_name);
  if (!query) p.delete('q');
  const r = await fetch(`${SP}/search?${p}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return { error: `screenpipe ${r.status}: ${(await r.text()).slice(0, 200)}` };
  const j = await r.json();
  const seen = new Set();
  const hits = [];
  for (const { type, content: c } of j.data ?? []) {
    const text = (c.transcription ?? cleanScreenText(c.text, c.app_name)).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
    const key = `${c.app_name}|${text}`;
    if (!text || seen.has(key)) continue;   // consecutive frames are often identical
    if (ONLY.length && (type === 'Audio' || !inFocus(c.app_name, c.window_name ?? c.window_title))) continue;
    if (isSelf({ window: c.window_name ?? c.window_title, url: c.browser_url }, VIEWER_PORT)) continue;   // the viewer itself
    seen.add(key);
    hits.push({ type, time: c.timestamp, app: c.app_name, window: c.window_name, url: c.browser_url || undefined, text });
  }
  return { total_matches: j.pagination?.total ?? hits.length, hits };
}

const now = new Date();
const messages = [
  { role: 'system', content:
    `You answer questions about what the user did on their PC, using the tools. Prefer my_actions for anything the ` +
    `user did themselves (messages, searches, sites); use search_screen_history for what was on screen. ` +
    `Current local time: ${now.toString()}. Always call the tool before answering; never invent activity. ` +
    `Cite timestamps (local time) and app names for every claim. If nothing relevant is found, say so.` },
  { role: 'user', content: question },
];

const t0 = Date.now();
for (let step = 0; step <= MAX_STEPS; step++) {
  let r;
  try {
    r = await fetch(`${OLLAMA}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages, tools: step < MAX_STEPS ? tools : undefined, stream: false, think: THINK }),
    });
  } catch {
    console.error(`error: can't reach Ollama at ${OLLAMA}. Start it with: docker compose up -d ollama`); process.exit(1);
  }
  if (!r.ok) {
    const body = (await r.text()).slice(0, 300);
    console.error(r.status === 404 && /model/i.test(body)
      ? `error: the model ${MODEL} isn't downloaded. Run: docker exec ollama ollama pull ${MODEL}`
      : `error: Ollama returned ${r.status}: ${body}`);
    process.exit(1);
  }
  const { message, eval_count, eval_duration } = await r.json();
  messages.push(message);
  const calls = message.tool_calls ?? [];
  if (!calls.length) {
    console.log(message.content.trim());
    console.error(`\n[${MODEL} | ${step} tool round(s) | ${((Date.now() - t0) / 1000).toFixed(1)}s total | ` +
      `${eval_duration ? (eval_count / (eval_duration / 1e9)).toFixed(0) : '?'} tok/s last turn]`);
    process.exit(0);
  }
  for (const call of calls) {
    const a = call.function.arguments ?? {};
    console.error(`-> ${call.function.name}(${JSON.stringify(a)})`);
    const impl = TOOL_IMPLS[call.function.name];
    const result = impl ? await impl(a).catch((e) => ({ error: `tool failed: ${e.cause?.code ?? e.message}` })) : { error: 'unknown tool' };
    if (VERBOSE) console.error(JSON.stringify(result, null, 2).slice(0, 2000));
    else console.error(`   ${result.error ?? (result.hits ? `${result.hits.length} hits (of ${result.total_matches})`
      : result.actions ? `${result.count} actions` : `${result.apps?.length ?? 0} apps, ${result.total_frames ?? 0} frames`)}`);
    messages.push({ role: 'tool', tool_name: call.function.name, content: JSON.stringify(result) });
  }
  // Out of tool rounds: the next turn has no tools, so tell the model to answer with what it has.
  if (step === MAX_STEPS - 1) messages.push({ role: 'user', content:
    'No more searches are available. Answer the original question now using only the tool results above.' });
}
