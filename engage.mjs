// Engagements and session summaries, shared by every flavour (see docs/engagement-plan.md).
//
// No rules per platform: the AI model decides whether an app or site is somewhere people talk to
// or publish to people (classified once per site, remembered; the analyst can override), then reads
// the user's actions there and lists engagements: messages sent, posts / comments / replies,
// reactions, follows / connects, profiles viewed. People with the same display name merge
// automatically; the analyst merges and splits by hand; the model only *suggests* other matches.
// Profile pictures are cropped from screenshots where the vision model finds them.
//
// Pure state helpers (mergePeople, applyExtraction, …) are separate from the AI calls so they can
// be tested without a model. The state lives in the session (format 2):
//   { people, engagements, platforms, summary, engage: { cursor, keep_apart, dismissed } }
import { appName, cleanUrl } from './actions.mjs';

export const KINDS = ['message_sent', 'post', 'comment', 'reply', 'reaction', 'follow', 'connect', 'profile_view'];
export const PLATFORM_KINDS = ['social', 'messaging', 'work_chat', 'email', 'forum', 'other'];
const BROWSERS = /^(chrome|edge|microsoft edge|firefox|brave|opera|chromium|safari|vivaldi|arc)$/i;
const MAX_LINES = 150;             // actions per model call
const MAX_PEOPLE = 200;
const MAX_ENGAGEMENTS = 2000;

// ---------------------------------------------------------------- where an action happened
// A key per site (web) or app (desktop). Browsers: the site of the tab, from the last address
// seen in that browser; failing that, the last part of the window title ("Messenger | Facebook").
const titleTail = (t) => (t ?? '').split(/\s+[|·•–—-]\s+/).map((x) => x.trim()).filter(Boolean).pop() ?? '';
export function platformKeys(actions) {
  const site = new Map();                     // browser app -> current site
  return actions.map((a) => {
    const app = a.app ?? '';
    if (a.url) { const u = cleanUrl(a.url); if (u) site.set(app, u.site); }
    if (BROWSERS.test(app) || a.url) {
      const s = site.get(app);
      if (s) return s;
      const tail = titleTail(a.target ?? a.window);
      return tail ? `title:${tail.toLowerCase()}` : null;
    }
    return app ? `app:${app.toLowerCase()}` : null;
  });
}
const keyName = (k) => (k.startsWith('app:') || k.startsWith('title:') ? k.slice(k.indexOf(':') + 1) : k);

// ---------------------------------------------------------------- people
const norm = (s) => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const idKey = (i) => `${i.platform}|${norm(i.handle || i.display_name)}`;
let n = 0;
const newId = (p) => `${p}${Date.now().toString(36)}${(n++ % 1296).toString(36)}`;

export function emptyState() {
  return { people: [], engagements: [], platforms: [], summary: null, engage: { cursor: null, keep_apart: [], dismissed: [], avatar_tries: {} } };
}
export function stateOf(s) {
  const e = emptyState();
  return { people: s.people ?? e.people, engagements: s.engagements ?? e.engagements, platforms: s.platforms ?? e.platforms,
    summary: s.summary ?? null, engage: { ...e.engage, ...(s.engage ?? {}) } };
}

// Find or create the person for an identity: same platform + handle (or display name) first, then
// the same display name on any platform (automatic merge) unless the analyst split them.
export function resolvePerson(st, ident) {
  const k = idKey(ident);
  for (const p of st.people) {
    const i = p.identities.find((x) => idKey(x) === k);
    if (i) { // fill in what we learnt
      if (!i.handle && ident.handle) i.handle = ident.handle;
      if (!i.profile_url && ident.profile_url) i.profile_url = ident.profile_url;
      return p;
    }
  }
  const apart = new Set(st.engage.keep_apart.flat());
  const name = norm(ident.display_name);
  const same = name && !apart.has(k) && st.people.find((p) => norm(p.name) === name && !p.identities.some((x) => apart.has(idKey(x))));
  const clean = { platform: ident.platform, display_name: ident.display_name, ...(ident.handle ? { handle: ident.handle } : {}), ...(ident.profile_url ? { profile_url: ident.profile_url } : {}) };
  if (same) { same.identities.push(clean); same.merged_by ??= 'name'; return same; }
  if (st.people.length >= MAX_PEOPLE) return null;
  const p = { id: newId('p'), name: ident.display_name, identities: [clean], merged_by: null, suggested_matches: [] };
  st.people.push(p);
  return p;
}

// Merge the model's findings into the state. `found` = { engagements: [...] } as the prompt asks.
export function applyExtraction(st, found, { source, platformOf, kindOf }) {
  let added = 0;
  for (const f of Array.isArray(found?.engagements) ? found.engagements : []) {
    const kind = String(f.kind ?? '').toLowerCase();
    if (!KINDS.includes(kind) || !f.time || Number.isNaN(Date.parse(f.time))) continue;
    const platform = String(f.platform ?? '').trim().toLowerCase().slice(0, 100);
    if (!platform) continue;
    const name = typeof f.person === 'string' ? f.person.trim().slice(0, 120) : '';
    const person = name && !/^(me|you|the user|unknown|null)$/i.test(name)
      ? resolvePerson(st, { platform, display_name: name, handle: str(f.handle, 120), profile_url: httpUrl(f.profile_url) }) : null;
    const e = { id: newId('e'), time: new Date(f.time).toISOString(), platform, platform_kind: kindOf(platform),
      kind, ...(person ? { person: person.id } : {}), ...(str(f.text, 2000) ? { text: str(f.text, 2000) } : {}),
      ...(httpUrl(f.url) ? { url: httpUrl(f.url) } : {}), ...(str(f.thread, 160) ? { thread: str(f.thread, 160) } : {}),
      source, confidence: typeof f.confidence === 'number' ? Math.max(0, Math.min(1, f.confidence)) : null };
    if (isDuplicate(st.engagements, e)) continue;
    if (st.engagements.length >= MAX_ENGAGEMENTS) break;
    st.engagements.push(e); added++;
  }
  st.engagements.sort((a, b) => (a.time < b.time ? -1 : 1));
  return added;
}
const str = (v, max) => (typeof v === 'string' && v.trim() && !/^(null|none|n\/a|unknown)$/i.test(v.trim()) ? v.trim().slice(0, max) : undefined);
const httpUrl = (v) => (typeof v === 'string' && /^https?:\/\/\S+$/i.test(v.trim()) ? cleanUrl(v.trim())?.url : undefined);
// the same thing found twice (two passes, or a message typed in two steps)
function isDuplicate(list, e) {
  const t = Date.parse(e.time);
  return list.some((x) => x.kind === e.kind && x.platform === e.platform && (x.person ?? null) === (e.person ?? null)
    && Math.abs(Date.parse(x.time) - t) < (e.kind === 'profile_view' ? 10 * 60_000 : 3 * 60_000)
    && (e.kind === 'profile_view' || e.kind === 'follow' || e.kind === 'connect' || norm(x.text) === norm(e.text) || norm(x.text).startsWith(norm(e.text)) || norm(e.text).startsWith(norm(x.text))));
}

// Could these two plausibly be one person, by name or handle? ("Bob S." ~ "Bob Smith", "A. Nguyen" ~ "Alice Nguyen",
// "@bsmith" ~ "Bob Smith"). Guards the model's suggestions; it never merges anything by itself.
export function namesCompatible(p, q) {
  const toks = (x) => norm(x).replace(/[^a-z0-9 ]+/g, ' ').split(' ').filter(Boolean);
  const names = (x) => [x.name, ...x.identities.map((i) => i.display_name)].map(toks).filter((t) => t.length);
  const handles = (x) => x.identities.flatMap((i) => [i.handle, i.profile_url?.split('/').filter(Boolean).pop()]).filter(Boolean).map((h) => norm(h).replace(/[^a-z0-9]+/g, ''));
  const tokMatch = (a, b) => a === b || (a.length === 1 && b.startsWith(a)) || (b.length === 1 && a.startsWith(b));
  for (const a of names(p)) for (const b of names(q)) {
    if (!tokMatch(a[0], b[0])) continue;                                   // first names (or initials) must agree
    if (a.length === 1 || b.length === 1) return true;                     // "Alice" ~ "Alice Nguyen"
    if (tokMatch(a[a.length - 1], b[b.length - 1])) return true;           // "Bob S." ~ "Bob Smith"
  }
  for (const h of [...handles(p), ...handles(q)]) {
    const other = handles(p).includes(h) ? q : p;
    // "@bsmith", "bob-smith-sec", "smithbob" ~ "Bob Smith": the surname plus the first name or its initial
    if (h.length >= 4 && names(other).some((t) => t.length > 1 && t[t.length - 1].length >= 3 && h.includes(t[t.length - 1]) && (h.includes(t[0]) || h.startsWith(t[0][0])))) return true;
  }
  return handles(p).some((h) => handles(q).includes(h));
}

// ---------------------------------------------------------------- analyst edits
export function mergePeople(st, keepId, otherId) {
  const keep = st.people.find((p) => p.id === keepId), other = st.people.find((p) => p.id === otherId);
  if (!keep || !other || keep === other) throw Object.assign(new Error('no such people'), { status: 404 });
  keep.identities.push(...other.identities);
  keep.merged_by = 'analyst';
  for (const e of st.engagements) if (e.person === otherId) e.person = keepId;
  st.people = st.people.filter((p) => p !== other);
  for (const p of st.people) p.suggested_matches = (p.suggested_matches ?? []).filter((m) => m.person !== otherId);
  const keys = new Set(keep.identities.map(idKey));
  st.engage.keep_apart = st.engage.keep_apart.filter(([a, b]) => !(keys.has(a) && keys.has(b)));
  return keep;
}
// Move one identity (index) out of a person into a new person, and keep them apart from now on.
export function splitPerson(st, personId, index) {
  const p = st.people.find((x) => x.id === personId);
  if (!p || !p.identities[index] || p.identities.length < 2) throw Object.assign(new Error('nothing to split'), { status: 400 });
  const [ident] = p.identities.splice(index, 1);
  const q = { id: newId('p'), name: ident.display_name, identities: [ident], merged_by: null, suggested_matches: [] };
  st.people.push(q);
  for (const i of p.identities) st.engage.keep_apart.push([idKey(i), idKey(ident)]);
  // engagements on that platform under that identity move with it
  for (const e of st.engagements) if (e.person === p.id && e.platform === ident.platform && !p.identities.some((i) => i.platform === ident.platform)) e.person = q.id;
  if (p.identities.length === 1 && p.merged_by) p.merged_by = null;
  return q;
}
export function dismissSuggestion(st, personId, otherId) {
  const p = st.people.find((x) => x.id === personId);
  if (p) p.suggested_matches = (p.suggested_matches ?? []).filter((m) => m.person !== otherId);
  st.engage.dismissed.push([personId, otherId]);
}
// Profile picture choice: index into the identity's candidates, or null to remove it.
export function chooseAvatar(st, personId, identIndex, candIndex) {
  const i = st.people.find((x) => x.id === personId)?.identities[identIndex];
  if (!i) throw Object.assign(new Error('no such person'), { status: 404 });
  if (candIndex == null) { i.avatar_removed = true; delete i.avatar; return; }
  const c = i.avatar_candidates?.[candIndex];
  if (!c) throw Object.assign(new Error('no such picture'), { status: 404 });
  i.avatar = c; delete i.avatar_removed;
}

// ---------------------------------------------------------------- prompts
const SOCIAL_DEF = 'A place where a person talks to, messages, or publishes to OTHER PEOPLE: social networks, messaging apps, ' +
  'work chat (Teams, Slack), email, forums and comment sections, dating apps. NOT social: job boards, shopping, news, search ' +
  'engines, banking, maps, office documents, developer tools, and AI assistants or chatbots (ChatGPT, Claude, Copilot, Gemini) — ' +
  'talking to an AI is not talking to a person.';
const CLASSIFY_PROMPT = `Classify each app or website the user used. ${SOCIAL_DEF}
Reply with JSON only: {"platforms": [{"key": "<as given>", "name": "<its usual name, e.g. LinkedIn>", "social": true|false,
"kind": "social|messaging|work_chat|email|forum|other"}]}. Judge by what the place is for, not by whether it has a chat button.`;
const EXTRACT_PROMPT = `You read an analyst's activity log from places where people talk to people, and list their ENGAGEMENTS for their work notes.
An engagement is something the USER did towards other people:
- message_sent: they sent a message (typed text and pressed Enter / sent) in a chat, DM or email
- post / comment / reply: they published something
- reaction: like, react, share, retweet
- follow: they followed someone; connect: "Connect", "Add friend", a connection or friend request
- profile_view: they opened a specific person's profile page (not a feed, not a group). Opening a profile and then acting on it
  (e.g. connecting) are TWO engagements: a profile_view and the action.
NOT engagements: messages they received or read (use them only to understand who a conversation is with), scrolling a feed,
searching, logging in, talking to AI assistants.
For each engagement give the PERSON it was with (the other party's display name as shown: from the chat or window title, the
conversation header, the email recipient or the profile), or null for public posts. Use names exactly as they appear; never invent.
A profile address (e.g. https://www.linkedin.com/in/…) or handle in the log identifies the person: copy it to profile_url / handle.
Reply with JSON only:
{"engagements": [{"time": "<ISO time of the action>", "platform": "<site or app key as given>", "kind": "...",
  "person": "name or null", "handle": "@handle or username if visible, else null", "profile_url": "profile address if known, else null",
  "text": "what they sent or posted, verbatim from the log, or null", "url": "page address if known, else null",
  "thread": "chat, email subject or post title, else null", "confidence": 0.0-1.0}]}
List each engagement once. [] if there are none.`;
const MATCH_PROMPT = `These are people one analyst engaged with in one work session, across platforms. Suggest which entries are probably
the SAME person (e.g. "Bob S." on LinkedIn and "Bob Smith" on Facebook, or a matching handle). Suggest only with real evidence: matching
names, initials or handles, or a first name alone when exactly one person has that first name and the context links them (same case,
topic or conversation; give a lower confidence). Each entry lists what the analyst sent to that person, for context only: names
MENTIONED inside a message are other people and are never evidence of identity. Reply with JSON only:
{"matches": [{"a": "<id>", "b": "<id>", "reason": "short reason", "confidence": 0.0-1.0}]}  ([] if none)`;
const SUMMARY_PROMPT = `Write a short, plain summary of an analyst's recorded work session for their own notes, from the activity log.
Say what the session was about and what the analyst did, in plain past tense (e.g. "Researched a case on the intranet and posted on LinkedIn").
No judgements, no advice, nothing that isn't in the log (don't say they logged in unless the log shows a sign-in).
Keep platforms exact: say where each thing happened as the log and ENGAGEMENTS show it. Use people's names exactly as
ENGAGEMENTS gives them, and never assume two different names are the same person.
Reply with JSON only: {"text": "1-3 sentences", "bullets": [{"time": "<ISO time>", "text": "one key thing they did"}] (3-8 bullets, in order)}`;
const AVATAR_PROMPT = `This is a screenshot from {platform}. Find the profile picture (avatar photo or icon) belonging to each of these people,
as shown next to their name in a chat header, message, profile page or list: {names}.
Reply with JSON only: {"avatars": [{"name": "<as given>", "box": [left, top, right, bottom]}]} with the box in fractions (0-1) of the
image width and height, tight around the round or square picture only. Leave a person out unless you can clearly see THEIR picture.`;

// ---------------------------------------------------------------- the engine
// host = {
//   ai,                                   ai-client.mjs client (null = no model)
//   platforms: { get(key), set(key, rec), all() }   remembered classifications (per install)
//   screens(start, end) → [{time, app, window, url, text}]  screen text, for context (optional)
//   frames({platform, thread, names, time}) → [{buf, time, frame?}]  recent pictures (optional)
//   crop(buf, box) → jpeg bytes (optional)
// }
export function createEngager(host) {
  const log = host.log ?? console;
  const kindOf = (key) => host.platforms.get(key)?.kind ?? 'social';

  async function classify(keys, samples) {
    const todo = [...new Set(keys)].filter((k) => k && !host.platforms.get(k));
    if (!todo.length || !host.ai) return;
    for (let i = 0; i < todo.length; i += 30) {
      const batch = todo.slice(i, i + 30);
      const listing = batch.map((k) => `- key: ${k} | seen as: ${samples.get(k) ?? keyName(k)}`).join('\n');
      const j = await host.ai.json(CLASSIFY_PROMPT, listing, { timeoutMs: 120_000 });
      for (const p of Array.isArray(j.platforms) ? j.platforms : []) {
        if (!batch.includes(p.key)) continue;
        await host.platforms.set(p.key, { key: p.key, name: str(p.name, 60) ?? keyName(p.key), social: p.social === true,
          kind: PLATFORM_KINDS.includes(p.kind) ? p.kind : (p.social ? 'social' : 'other'), source: 'ai' });
      }
      for (const k of batch) if (!host.platforms.get(k)) await host.platforms.set(k, { key: k, name: keyName(k), social: false, kind: 'other', source: 'ai' });
    }
  }

  // One pass over actions (oldest first) after the state's cursor. Returns engagements added.
  async function pass(st, actions, { source, final = false } = {}) {
    if (!host.ai) return 0;
    const keys = platformKeys(actions);
    const samples = new Map();
    actions.forEach((a, i) => { if (keys[i] && !samples.has(keys[i])) samples.set(keys[i], `${a.app ?? ''} ${a.target ?? a.window ?? ''}`.trim().slice(0, 120)); });
    await classify(keys, samples);
    const cursor = st.engage.cursor;
    const todo = actions.map((a, i) => ({ a, key: keys[i] })).filter(({ a, key }) => key && host.platforms.get(key)?.social && (!cursor || a.time > cursor));
    const seenKeys = new Set(keys.filter(Boolean));
    st.platforms = [...seenKeys].map((k) => host.platforms.get(k)).filter(Boolean).map(({ key, name, social, source: s }) => ({ key, name, social, source: s }));
    let added = 0;
    for (let i = 0; i < todo.length; i += MAX_LINES) {
      const chunk = todo.slice(i, i + MAX_LINES);
      const start = chunk[0].a.time, end = chunk[chunk.length - 1].a.time;
      const lines = chunk.map(({ a, key }) => `${a.time} [${key}] ${a.app ?? ''}: ${a.summary}${a.url && !a.summary.includes(a.url) ? ` <${a.url}>` : ''}${a.target && !a.summary.includes(a.target) ? ` (in “${a.target}”)` : ''}${a.window ? ` (window “${a.window}”)` : ''}`);
      const screens = host.screens ? await host.screens(new Date(Date.parse(start) - 60_000).toISOString(), new Date(Date.parse(end) + 30_000).toISOString()).catch(() => []) : [];
      const ctx = pickScreens(screens, chunk.map((c) => c.key));
      const known = st.people.slice(0, 60).map((p) => `${p.name} (${p.identities.map((x) => x.platform + (x.handle ? ' ' + x.handle : '')).join(', ')})`);
      const content = `ACTIONS (time [platform key] app: what they did):\n${lines.join('\n')}` +
        (ctx.length ? `\n\nSCREEN TEXT at the time (for context: names, handles, who a chat is with):\n${ctx.join('\n---\n')}` : '') +
        (known.length ? `\n\nPEOPLE ALREADY KNOWN this session (reuse these exact names):\n${known.join('\n')}` : '');
      const j = await host.ai.json(EXTRACT_PROMPT, content);
      added += applyExtraction(st, j, { source, kindOf });
      st.engage.cursor = end;
    }
    if (!todo.length && actions.length) st.engage.cursor = actions[actions.length - 1].time;
    if (final) await suggest(st).catch((e) => log.warn(`engagements: matching people failed: ${e.message}`));
    await avatars(st).catch((e) => log.warn(`engagements: profile pictures failed: ${e.message}`));
    return added;
  }

  async function suggest(st) {
    if (!host.ai || st.people.length < 2) return;
    const did = (id) => st.engagements.filter((e) => e.person === id).slice(-4).map((e) => `${e.kind.replace(/_/g, ' ')}${e.text ? ` “${e.text.slice(0, 120)}”` : ''}${e.thread ? ` [${e.thread}]` : ''}`).join('; ');
    const list = st.people.map((p) => `${p.id}: ${p.name} — ${p.identities.map((i) => `${i.platform}${i.handle ? ' ' + i.handle : ''}${i.profile_url ? ' ' + i.profile_url : ''}`).join('; ')} — did: ${did(p.id) || 'nothing recorded'}`);
    const j = await host.ai.json(MATCH_PROMPT, list.join('\n'), { timeoutMs: 120_000 });
    const ids = new Set(st.people.map((p) => p.id));
    const dismissed = new Set(st.engage.dismissed.map(([a, b]) => `${a}|${b}`));
    for (const m of Array.isArray(j.matches) ? j.matches : []) {
      if (!ids.has(m.a) || !ids.has(m.b) || m.a === m.b || dismissed.has(`${m.a}|${m.b}`) || dismissed.has(`${m.b}|${m.a}`)) continue;
      const p = st.people.find((x) => x.id === m.a), q = st.people.find((x) => x.id === m.b);
      if (!namesCompatible(p, q)) continue;                    // the model's guess must at least share a name, initial or handle
      p.suggested_matches = (p.suggested_matches ?? []).filter((x) => x.person !== m.b);
      p.suggested_matches.push({ person: m.b, reason: str(m.reason, 200) ?? '', confidence: typeof m.confidence === 'number' ? m.confidence : null });
    }
  }

  // Profile pictures for identities that have none yet (a few per pass; each identity tried at most 3 times).
  async function avatars(st, { max = 3 } = {}) {
    if (!host.ai || !host.frames || !host.crop) return;
    const want = [];
    for (const p of st.people) for (const i of p.identities) {
      const k = idKey(i), tries = st.engage.avatar_tries[k] ?? 0;
      if (!i.avatar && !i.avatar_removed && tries < 3) want.push({ p, i, k });
    }
    const byPlatform = new Map();
    for (const w of want) { if (!byPlatform.has(w.i.platform)) byPlatform.set(w.i.platform, []); byPlatform.get(w.i.platform).push(w); }
    let calls = 0;
    for (const [platform, ws] of byPlatform) {
      if (calls >= max) break;
      const last = st.engagements.filter((e) => e.platform === platform).at(-1);
      const frames = await host.frames({ platform, thread: last?.thread, names: ws.map((w) => w.i.display_name), time: last?.time }).catch(() => []);
      if (!frames?.length) continue;
      const f = frames[0];
      calls++;
      for (const w of ws) st.engage.avatar_tries[w.k] = (st.engage.avatar_tries[w.k] ?? 0) + 1;
      const prompt = AVATAR_PROMPT.replace('{platform}', platform).replace('{names}', ws.map((w) => `“${w.i.display_name}”`).join(', '));
      const j = await host.ai.json(prompt, [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64(f.buf)}` } }], { vision: true });
      for (const a of Array.isArray(j.avatars) ? j.avatars : []) {
        const w = ws.find((x) => norm(x.i.display_name) === norm(a.name));
        const box = Array.isArray(a.box) && a.box.length === 4 ? a.box.map(Number) : null;
        if (!w || !box || box.some((v) => !(v >= 0 && v <= 1000))) continue;
        const frac = box.some((v) => v > 1) ? box.map((v) => v / 1000) : box;      // some models answer 0-1000
        const [l, t, r, b] = frac;
        if (r - l < 0.005 || b - t < 0.005 || r - l > 0.3 || b - t > 0.4) continue;    // not a profile picture
        const jpeg = await host.crop(f.buf, { l, t, r, b }).catch(() => null);
        if (!jpeg) continue;
        const cand = { jpeg_base64: b64(jpeg), time: f.time, ...(f.frame != null ? { frame: f.frame } : {}), source: 'ai' };
        w.i.avatar_candidates = [cand, ...(w.i.avatar_candidates ?? [])].slice(0, 4);
        w.i.avatar = cand;
      }
    }
  }

  async function summarise(st, actions) {
    if (!host.ai) throw Object.assign(new Error('No AI model is connected.'), { status: 409 });
    const lines = actions.slice(-400).map((a) => `${a.time} ${a.app ?? ''}: ${a.summary}${a.seen ? ' (seen on screen)' : ''}`);
    const eng = engagementLine(st);
    const j = await host.ai.json(SUMMARY_PROMPT, `ACTIONS:\n${lines.join('\n') || '(nothing recorded)'}${eng ? `\n\nENGAGEMENTS: ${eng}` : ''}`);
    const bullets = (Array.isArray(j.bullets) ? j.bullets : []).filter((b) => b && str(b.text, 300)).slice(0, 8)
      .map((b) => ({ ...(b.time && !Number.isNaN(Date.parse(b.time)) ? { time: new Date(b.time).toISOString() } : {}), text: str(b.text, 300) }));
    st.summary = { text: str(j.text, 1200) ?? '', bullets, engagements: eng, model: host.ai.model, generated_at: new Date().toISOString() };
    return st.summary;
  }

  return { pass, summarise, classify, avatars, suggest };
}

// "Bob Smith: messaged on Facebook, connected on LinkedIn; Alice Nguyen: viewed profile on LinkedIn; posted once on LinkedIn"
const VERB = { message_sent: 'messaged', comment: 'commented', reply: 'replied', reaction: 'reacted', follow: 'followed', connect: 'connected',
  profile_view: 'viewed profile', post: 'posted' };
export function engagementLine(st) {
  const name = (k) => st.platforms.find((p) => p.key === k)?.name ?? k.replace(/^(app|title):/, '');
  const byPerson = new Map(), posts = new Map();
  for (const e of st.engagements) {
    if (e.person) {
      const p = st.people.find((x) => x.id === e.person);
      if (!p) continue;
      if (!byPerson.has(p.name)) byPerson.set(p.name, new Map());
      const m = byPerson.get(p.name), k = `${VERB[e.kind]} on ${name(e.platform)}`;
      m.set(k, (m.get(k) ?? 0) + 1);
    } else if (e.kind === 'post' || e.kind === 'comment' || e.kind === 'reply') posts.set(name(e.platform), (posts.get(name(e.platform)) ?? 0) + 1);
  }
  const parts = [...byPerson].slice(0, 8).map(([n, m]) => `${n}: ${[...m].map(([k, c]) => (c > 1 ? `${k} (${c}×)` : k)).join(', ')}`);
  if (byPerson.size > 8) parts.push(`and ${byPerson.size - 8} more people`);
  for (const [pl, c] of posts) parts.push(`posted ${c === 1 ? 'once' : c + ' times'} on ${pl}`);
  return parts.join('; ');
}

// Screen text from the social windows in the chunk, newest per window, for context.
function pickScreens(screens, keys) {
  const out = new Map();
  for (const s of [...screens].reverse()) {
    if (!s.text) continue;
    const k = `${s.app}|${s.window}`;
    if (out.has(k) || out.size >= 6) continue;
    out.set(k, `[${appName(s.app) ?? ''} — ${s.window ?? ''}]\n${String(s.text).replace(/\s+/g, ' ').slice(0, 800)}`);
  }
  return [...out.values()];
}

const b64 = (bytes) => {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let s = ''; const u = new Uint8Array(bytes);
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
