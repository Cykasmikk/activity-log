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
import { conversationLines, present, untrustedQuote, BACKGROUND_LABEL, OUT_KINDS, IN_KINDS, ENGAGEMENT_KINDS, PARTICIPANT_TYPES, directionOf, participantType } from './session-format.mjs';

export const KINDS = ENGAGEMENT_KINDS;                  // what the user did (OUT_KINDS) and what was aimed at them (IN_KINDS)
export { OUT_KINDS, IN_KINDS, PARTICIPANT_TYPES, directionOf, participantType };
export const PLATFORM_KINDS = ['social', 'messaging', 'work_chat', 'email', 'forum', 'other'];
const BROWSERS = /^(chrome|edge|microsoft edge|firefox|brave|opera|chromium|safari|vivaldi|arc)$/i;
const MAX_LINES = 150;             // actions per model call
const MAX_PEOPLE = 200;
const MAX_ENGAGEMENTS = 2000;

// ---------------------------------------------------------------- where an action happened
// A key per site (web) or app (desktop). Browsers: the site of the tab, from the last address
// seen in that browser; failing that, the last part of the window title ("Messenger | Facebook").
// A browser tab whose address isn't known: web apps that name themselves in the tab title ("Messenger - Emily M",
// "Inbox - Outlook") are keyed by that name, so they never borrow the site of the tab before.
// (a title is cut, and its gaps made one space, before the split: a long whitespace run would make it quadratic)
const shortTitle = (t) => String(t ?? '').slice(0, 400).replace(/\s+/g, ' ');
const titleTail = (t) => shortTitle(t).split(/\s+[|·•–—-]\s+/).map((x) => x.trim()).filter(Boolean).pop() ?? '';
const titleParts = (t) => shortTitle(t).replace(/^\(\d+\+?\)\s*/, '').split(/\s+[|·•–—-]\s+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
// web apps that name themselves in their tab titles, and the sites they live on
const WEB_APPS = { messenger: ['facebook.com', 'messenger.com'], facebook: ['facebook.com'], slack: ['slack.com'], 'microsoft teams': ['teams.microsoft.com', 'teams.live.com', 'cloud.microsoft'],
  teams: ['teams.microsoft.com', 'teams.live.com', 'cloud.microsoft'], outlook: ['outlook.office.com', 'outlook.office365.com', 'outlook.live.com', 'outlook.com', 'office.com', 'cloud.microsoft'],
  gmail: ['mail.google.com'], discord: ['discord.com'], whatsapp: ['whatsapp.com'], telegram: ['telegram.org'], linkedin: ['linkedin.com'], instagram: ['instagram.com'],
  jira: ['atlassian.net'], confluence: ['atlassian.net'], github: ['github.com'], gitlab: ['gitlab.com'], 'google docs': ['docs.google.com'], 'google sheets': ['docs.google.com'],
  'google drive': ['drive.google.com'], notion: ['notion.so'], reddit: ['reddit.com'] };
const webAppOf = (t) => { const parts = titleParts(t); return Object.keys(WEB_APPS).find((w) => parts.includes(w)) ?? null; };
const livesOn = (w, s) => WEB_APPS[w].some((d) => s === d || s.endsWith(`.${d}`) || d.endsWith(`.${s}`));
const TAB_CHANGE = /^(navigated|viewed|window_focus)$/;
export function platformKeys(actions) {
  const site = new Map(), tab = new Map();    // browser app -> current site; -> the current address-less tab's key
  return actions.map((a) => {
    const app = appName(a.app) ?? '', title = a.target ?? a.window;
    if (a.url) { const u = cleanUrl(a.url); if (u) { site.set(app, u.site); tab.delete(app); } }
    else if (BROWSERS.test(app) && title && TAB_CHANGE.test(a.action ?? '')) {
      // the tab changed, without an address, to a web app that lives somewhere else (github.com, then a Messenger tab):
      // the old site no longer applies (Messenger on facebook.com keeps it)
      const w = webAppOf(title);
      if (site.has(app) && w && !livesOn(w, site.get(app))) site.delete(app);
      if (!site.has(app)) { const tail = titleTail(title); tab.set(app, w ? `title:${w}` : tail ? `title:${tail.toLowerCase()}` : null); }
    }
    if (BROWSERS.test(app) || a.url) {
      const s = site.get(app);
      if (s) return s;
      if (tab.get(app)) return tab.get(app);  // typing or clicking in that tab: its key, not the field's label
      const w = webAppOf(title);
      if (w) return `title:${w}`;
      const tail = titleTail(title);
      return tail ? `title:${tail.toLowerCase()}` : null;
    }
    return app ? `app:${app.toLowerCase()}` : null;
  });
}
// Virtual machines and remote desktops: the host sees one window; what happened inside is only on screen.
export const VM_APPS = /\b(hyper-?v|virtual machine connection|virtualbox(vm)?|vmware|vmconnect|vmplayer|vmrc|qemu|kvm|remote desktop|parallels|citrix|wfica32|cdviewer|vnc\w*|novnc|tvnviewer|guacamole|kasm|proxmox|vsphere|mstsc|msrdc|virt-viewer|remote-viewer)\b/i;
// a VM console in a browser tab (noVNC, Guacamole, Kasm, Proxmox on :8006, vSphere/ESXi web consoles, VMRC links)
export const VM_CONSOLE_URL = /novnc|vnc\.html|guacamole|kasm|:8006\b|console=kvm|\/ui\/webconsole|vmrc/i;
export const isVmAction = (a) => !!(a?.vm || a?.in_vm || VM_APPS.test(a?.app ?? '') || VM_APPS.test(appName(a?.app) ?? '') || VM_CONSOLE_URL.test(a?.url ?? ''));
const keyName = (k) => (k.startsWith('app:') || k.startsWith('title:') ? k.slice(k.indexOf(':') + 1) : k);

// ---------------------------------------------------------------- people
const norm = (s) => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ\u200c\u200d]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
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
// A person and an AI assistant (type 'ai_agent') are never the same participant, whatever their names.
export function resolvePerson(st, ident) {
  const type = ident.type === 'ai_agent' ? 'ai_agent' : 'person';
  const k = idKey(ident);
  for (const p of st.people) {
    if (participantType(p) !== type) continue;
    const i = p.identities.find((x) => idKey(x) === k);
    if (i) { // fill in what we learnt
      if (!i.handle && ident.handle) i.handle = ident.handle;
      if (!i.profile_url && ident.profile_url) i.profile_url = ident.profile_url;
      return p;
    }
  }
  const apart = new Set(st.engage.keep_apart.flat());
  const name = norm(ident.display_name);
  const same = name && !apart.has(k) && st.people.find((p) => participantType(p) === type && norm(p.name) === name && !p.identities.some((x) => apart.has(idKey(x))));
  const clean = { platform: ident.platform, display_name: ident.display_name, ...(ident.handle ? { handle: ident.handle } : {}), ...(ident.profile_url ? { profile_url: ident.profile_url } : {}) };
  if (same) { same.identities.push(clean); same.merged_by ??= 'name'; return same; }
  if (st.people.length >= MAX_PEOPLE) return null;
  const p = { id: newId('p'), name: ident.display_name, identities: [clean], merged_by: null, suggested_matches: [], ...(type === 'ai_agent' ? { type } : {}) };
  st.people.push(p);
  return p;
}

// Merge the model's findings into the state. `found` = { engagements: [...] } as the prompt asks.
export function applyExtraction(st, found, { source, platformOf, kindOf }) {
  let added = 0;
  for (const f of Array.isArray(found?.engagements) ? found.engagements : []) {
    const kind = String(f.kind ?? '').toLowerCase();
    if (!OUT_KINDS.includes(kind) || !f.time || Number.isNaN(Date.parse(f.time))) continue;   // inbound: applyReceived, never the model
    const platform = String(f.platform ?? '').trim().toLowerCase().slice(0, 100);
    if (!platform) continue;
    const raw = typeof f.person === 'string' ? f.person.trim().slice(0, 120) : '';
    const name = raw && !/^(me|you|the user|unknown|null)$/i.test(raw) ? raw : '';
    // A group chat or channel is never a person: no Person card, no profile picture, no "Same person as…"
    const chat = chatOf(f, name);
    const person = name && !chat.group ? resolvePerson(st, { platform, display_name: name, handle: str(f.handle, 120), profile_url: httpUrl(f.profile_url) }) : null;
    const chatType = chat.group ? 'group' : person && (kind === 'message_sent' || f.chat_type === 'direct') ? 'direct' : null;
    const e = { id: newId('e'), time: new Date(f.time).toISOString(), platform, platform_kind: kindOf(platform),
      kind, direction: 'out', ...(person ? { person: person.id } : {}), ...(str(f.text, 2000) ? { text: str(f.text, 2000) } : {}),
      ...(httpUrl(f.url) ? { url: httpUrl(f.url) } : {}), ...(str(f.thread, 160) ? { thread: str(f.thread, 160) } : {}),
      ...(chatType ? { chat_type: chatType } : {}), ...(chat.group ? { group: chat.name } : {}), ...(chat.group && chat.participants.length ? { participants: chat.participants } : {}),
      source, confidence: typeof f.confidence === 'number' ? Math.max(0, Math.min(1, f.confidence)) : null };
    const dup = findDuplicate(st.engagements, e);
    if (dup) { if (upgrade(dup, e)) added++; continue; }
    if (st.engagements.length >= MAX_ENGAGEMENTS) break;
    st.engagements.push(e); added++;
  }
  st.engagements.sort((a, b) => (a.time < b.time ? -1 : 1));
  return added;
}
// (undefined, not null: a field with nothing in it is left out of the objects built from it)
const str = (v, max) => present(v, max) ?? undefined;
// Up to 20 distinct names (80 characters each), never the analyst themselves.
export function cleanParticipants(...lists) {
  const out = new Map();
  for (const v of lists) for (const x of Array.isArray(v) ? v : []) {
    const n = str(x, 80);
    if (n && !/^(me|you|the user)$/i.test(n) && !out.has(norm(n))) out.set(norm(n), n);
  }
  return [...out.values()].slice(0, 20);
}
// Is this a group chat or channel rather than one person? The model is asked to say so (chat_type, group,
// participants), and in case it doesn't, a name that is a channel ("#general"), a member count ("Ops Team (5)") or a list
// of people ("Alice, Bob, Charlie", "Alice, Bob & 2 others", "Alice Nguyen, Bob Smith") is one too. A single
// "Lastname, Firstname" (an email address book) stays a person.
const OTHERS = /\s*(?:,|&|\+|\band\b)?\s*\+?\d+\s+(?:others?|more)\s*$/i, COUNT = /\s*\(\d+\)\s*$/;
function listedPeople(name) {
  if (!name || /^#\S/.test(name)) return null;
  const more = OTHERS.test(name) || COUNT.test(name);
  const parts = name.replace(OTHERS, '').replace(COUNT, '').split(/\s*(?:,|&|\band\b)\s*/i).map((x) => x.trim()).filter(Boolean);
  const joined = /&|\band\b/i.test(name.replace(OTHERS, ''));
  if (more || parts.length >= 3 || (parts.length === 2 && (joined || parts.every((x) => x.split(/\s+/).length >= 2)))) return parts.length > 1 ? parts : [];
  return null;
}
export function chatOf(f, name = '') {
  name = String(name ?? '').slice(0, 640).replace(/\s+/g, ' ').trim();   // a name is at most 160 characters: cut, and one space per gap, before any regex
  const given = cleanParticipants(f?.participants);
  const listed = listedPeople(name);
  const channel = /^#\S/.test(name);
  const group = f?.chat_type === 'group' || !!str(f?.group, 160) || given.length >= 2 || channel || !!listed;
  if (!group) return { group: false };
  const title = str(f?.group, 160) ?? (channel || listed ? name.slice(0, 160) : undefined) ?? str(f?.thread, 160);
  // the model said group but named one member in "person": a participant (unless it is the group's own name)
  const solo = name && !channel && !listed && norm(name) !== norm(title) ? [name] : [];
  const participants = cleanParticipants(given, listed ?? [], solo).filter((x) => norm(x) !== norm(title));
  return { group: true, name: title ?? (participants.length ? participants.join(', ').slice(0, 160) : 'Group chat'), participants };
}
const isGroup = (x) => x?.chat_type === 'group';
const httpUrl = (v) => (typeof v === 'string' && /^https?:\/\/\S+$/i.test(v.trim()) ? cleanUrl(v.trim())?.url : undefined);
// the same thing found twice (two passes, or a message typed in two steps)
// (group chats: the same kind, platform, group and text; a 1-on-1 and an older entry with no chat_type are the same)
function findDuplicate(list, e) {
  const t = Date.parse(e.time);
  const grp = (x) => (isGroup(x) ? `group|${norm(x.group)}` : '');
  return list.find((x) => x.kind === e.kind && x.platform === e.platform && (x.person ?? null) === (e.person ?? null) && grp(x) === grp(e)
    && Math.abs(Date.parse(x.time) - t) < (e.kind === 'profile_view' ? 10 * 60_000 : 3 * 60_000)
    && (e.kind === 'profile_view' || e.kind === 'follow' || e.kind === 'connect' || norm(x.text) === norm(e.text) || norm(x.text).startsWith(norm(e.text)) || norm(e.text).startsWith(norm(x.text))));
}
// Found again with MORE of the message (half-typed when first seen, complete once sent, or read off the chat
// bubble by the vision model): the complete text replaces the prefix. Returns true if anything changed.
function upgrade(dup, e) {
  let changed = false;
  const a = norm(dup.text), b = norm(e.text);
  if (e.text && (!dup.text || (b.length > a.length && b.startsWith(a)))) { dup.text = e.text; changed = true; }
  if (changed) {
    if (e.confidence != null && (dup.confidence == null || e.confidence > dup.confidence)) dup.confidence = e.confidence;
    if (!dup.thread && e.thread) dup.thread = e.thread;
    if (!dup.url && e.url) dup.url = e.url;
  }
  // what kind of conversation it was: learnt later (an older entry), or more of a group's members seen
  if (!dup.chat_type && e.chat_type) { dup.chat_type = e.chat_type; changed = true; }
  if (isGroup(dup) && isGroup(e)) {
    if (!dup.group && e.group) { dup.group = e.group; changed = true; }
    const merged = cleanParticipants(dup.participants, e.participants);
    if (merged.length > (dup.participants?.length ?? 0)) { dup.participants = merged; changed = true; }
  }
  return changed;
}

// ---------------------------------------------------------------- what came in for the user (two-way engagements)
// Received messages (session-format.mjs receivedOf: from person | ai | system, speaker, text, channel, message_kind, where)
// become inbound engagements deterministically, never by asking the model:
//   messaging / work_chat / email: message_received (the sender is the person; email: thread = subject)
//   forum / social / other: only what is evidently aimed at the user, by the item's kind hint: reply → reply_received,
//     comment → comment_received, mention → mention, reaction → reaction_received, message (a direct message) →
//     message_received; no hint: none (others' feed posts are background, "seen")
//   ai: message_received from the assistant, an `ai_agent` participant; the user's prompt to it is message_sent to it
//   system: never
const IN_OF = { reply: 'reply_received', comment: 'comment_received', mention: 'mention', reaction: 'reaction_received', message: 'message_received' };
const CHAT_PLATFORMS = ['messaging', 'work_chat', 'email'];
const PROMPT_MS = 5 * 60_000;                         // a prompt the user sent this long before an AI answer is to that assistant
const NOT_A_SENDER = /^(me|you|myself|i|the user|user|analyst|unknown|null|none)$/i;
export function receivedKind(r, platformKind) {
  if (r?.from === 'ai') return 'message_received';
  if (r?.from !== 'person') return null;
  if (CHAT_PLATFORMS.includes(platformKind)) return 'message_received';
  return IN_OF[r.message_kind] ?? null;
}
// the site or app a received message came in on (the same keys as the user's actions)
export const receivedKey = (r) => (r && typeof r === 'object' ? platformKeys([{ app: r.app, url: r.url, window: r.window }])[0] ?? null : null);
const isoTime = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
const related = (a, b) => { const x = norm(a), y = norm(b); return !!x && !!y && (x.startsWith(y) || y.startsWith(x)); };

// received: a session's received list (oldest first is not required). kindOf(key) / socialOf(key): the platform's
// remembered kind and social flag (undefined when unknown). actions: the user's actions, for prompts to AI assistants.
// Safe to run again on the same list (each received event is one engagement; a grown AI answer updates its engagement).
export function applyReceived(st, received, { source = 'ai_live', actions = [], kindOf = () => undefined, socialOf = () => undefined } = {}) {
  let added = 0;
  const typeOf = (id) => participantType(st.people.find((p) => p.id === id));
  const list = (Array.isArray(received) ? received : []).filter((r) => r && typeof r === 'object' && !Array.isArray(r) && isoTime(r.time))
    .map((r) => ({ r, time: isoTime(r.first_seen) ?? isoTime(r.time) })).sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  const senderOf = (r) => { const n = str(r.speaker, 120); return n && !NOT_A_SENDER.test(n) ? n : null; };
  // who wrote in each conversation (several senders: a group chat), from this list and what is kept already
  const senders = new Map();
  const chanKey = (platform, ch) => `${platform}\u0000${norm(ch)}`;
  const noteSender = (platform, ch, name) => {
    if (!platform || !ch || !name) return;
    const k = chanKey(platform, ch);
    if (!senders.has(k)) senders.set(k, new Map());
    senders.get(k).set(norm(name), name);
  };
  for (const e of st.engagements) if (directionOf(e) === 'in' && e.thread && e.person && typeOf(e.person) === 'person') noteSender(e.platform, e.thread, st.people.find((p) => p.id === e.person)?.name);
  for (const { r } of list) if (r.from === 'person') noteSender(receivedKey(r), str(r.channel, 160), senderOf(r));
  // several senders in one conversation make it a group, unless it is named after one of them (a 1-on-1 chat's header)
  const manySenders = (platform, ch) => { const m = senders.get(chanKey(platform, ch)); return !!m && m.size >= 2 && !m.has(norm(ch)); };
  const membersOf = (platform, ch) => cleanParticipants([...(senders.get(chanKey(platform, ch))?.values() ?? [])]);

  const ownIds = new Set(list.map(({ r }) => r.id).filter((id) => typeof id === 'string'));
  const claimed = new Set();
  for (const { r, time } of list) {
    const platform = receivedKey(r);
    if (!platform) continue;
    const pk = kindOf(platform);
    if (r.from === 'person' && socialOf(platform) === false) continue;           // marked not social (the analyst or the model)
    const kind = receivedKind(r, pk);
    if (!kind) continue;
    const type = r.from === 'ai' ? 'ai_agent' : 'person';
    const name = senderOf(r) ?? (type === 'ai_agent' ? str(r.app, 120) ?? keyName(platform) : null);
    if (!name) continue;
    const thread = str(r.channel, 160);
    const chatty = type === 'person' && kind === 'message_received' && pk !== 'email';
    const group = chatty && !!thread && (chatOf({}, thread).group || manySenders(platform, thread));
    const person = resolvePerson(st, { platform, display_name: name, type });
    if (!person) continue;
    const text = str(r.text, 2000);
    const e = { id: newId('e'), time, platform, platform_kind: PLATFORM_KINDS.includes(pk) ? pk : 'other', kind, direction: 'in', person: person.id,
      ...(text ? { text } : {}), ...(thread ? { thread } : {}),
      ...(group ? { chat_type: 'group', group: thread, participants: membersOf(platform, thread) } : chatty || type === 'ai_agent' ? { chat_type: 'direct' } : {}),
      ...(typeof r.id === 'string' && /^[\w-]{1,40}$/.test(r.id) ? { received_id: r.id } : {}), source, confidence: null };
    // the same event again, or the message it grew from (an AI answer re-inserted with a new id: `replaces`, same first_seen)
    // The fallback (no id to go by) only takes an engagement that no message of this list owns and none in this pass
    // claimed: two messages of one look ("ok", "ok thanks, will do") stay two.
    const dup = st.engagements.find((x) => x.received_id && (x.received_id === e.received_id || (r.replaces && x.received_id === r.replaces) || (r.origin && x.received_id === r.origin)))
      ?? st.engagements.find((x) => !claimed.has(x) && (!x.received_id || !ownIds.has(x.received_id)) && directionOf(x) === 'in' && x.kind === kind && x.platform === platform
        && x.person === person.id && x.time === time && norm(x.thread) === norm(thread) && related(x.text, text));
    if (dup) {
      claimed.add(dup);
      let changed = false;
      if (text && text !== dup.text) { dup.text = text; changed = true; }
      if (e.received_id && dup.received_id !== e.received_id) dup.received_id = e.received_id;
      if (changed) added++;
      continue;
    }
    if (st.engagements.length >= MAX_ENGAGEMENTS) break;
    st.engagements.push(e); claimed.add(e); added++;
  }
  // a conversation found to be a group later (a second sender in a later pass): its earlier 1-on-1 guesses join the group
  for (const e of st.engagements) {
    if (directionOf(e) !== 'in' || e.chat_type !== 'direct' || !e.thread || typeOf(e.person) !== 'person' || !manySenders(e.platform, e.thread)) continue;
    e.chat_type = 'group'; e.group = e.thread; e.participants = membersOf(e.platform, e.thread); added++;
  }
  for (const e of st.engagements) if (e.chat_type === 'group' && directionOf(e) === 'in' && e.thread && senders.has(chanKey(e.platform, e.thread))) {
    const merged = cleanParticipants(e.participants, membersOf(e.platform, e.thread));
    if (merged.length > (e.participants?.length ?? 0)) e.participants = merged;
  }
  // the user's prompts to an AI assistant: a message they sent in the same place shortly before one of its answers
  const answers = st.engagements.filter((e) => e.kind === 'message_received' && typeOf(e.person) === 'ai_agent').map((e) => ({ e, t: Date.parse(e.time) }));
  if (answers.length && Array.isArray(actions) && actions.length) {
    const keys = platformKeys(actions);
    actions.forEach((a, i) => {
      const text = a?.action === 'sent_message' || (a?.action === 'typed' && a.entered) ? str(a.text, 2000) : undefined;
      const t = Date.parse(a?.time);
      if (!text || text === '[redacted]' || !keys[i] || Number.isNaN(t)) return;
      const ans = answers.filter((x) => x.e.platform === keys[i] && x.t >= t && x.t - t <= PROMPT_MS).sort((x, y) => x.t - y.t)[0];
      if (!ans) return;
      const e = { id: newId('e'), time: new Date(t).toISOString(), platform: keys[i], platform_kind: ans.e.platform_kind, kind: 'message_sent', direction: 'out',
        person: ans.e.person, text, ...(ans.e.thread ? { thread: ans.e.thread } : {}), chat_type: 'direct', source, confidence: null };
      const dup = findDuplicate(st.engagements, e);
      if (dup) { if (upgrade(dup, e)) added++; return; }
      if (st.engagements.length >= MAX_ENGAGEMENTS) return;
      st.engagements.push(e); added++;
    });
  }
  st.engagements.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  return added;
}

// What GET /api/engagement shows: every engagement with its direction, every participant with its type and in/out
// counts, and the conversations (threads) with theirs. type: 'person' | 'ai_agent' keeps only those participants and
// their engagements (posts and group messages the user sent count as the person side).
export function engagementView(st, { type = null } = {}) {
  const byId = new Map(st.people.map((p) => [p.id, p]));
  const typeOfE = (e) => (e.person && byId.has(e.person) ? participantType(byId.get(e.person)) : 'person');
  const engagements = st.engagements.filter((e) => !type || typeOfE(e) === type).map((e) => ({ ...e, direction: directionOf(e) }));
  const counts = { in: 0, out: 0 }, per = new Map(), threads = new Map();
  for (const e of engagements) {
    counts[e.direction]++;
    if (e.person) { const c = per.get(e.person) ?? { in: 0, out: 0 }; c[e.direction]++; per.set(e.person, c); }
    if (['profile_view', 'follow', 'connect'].includes(e.kind)) continue;         // not a conversation
    const name = isGroup(e) ? (e.group || e.thread || 'Group chat') : e.platform_kind === 'email' && e.thread ? e.thread : e.person ? byId.get(e.person)?.name : e.thread;
    if (!name) continue;
    const k = isGroup(e) ? `${e.platform}|group|${norm(name)}` : e.platform_kind === 'email' && e.thread ? `${e.platform}|thread|${norm(name)}`
      : e.person ? `${e.platform}|person|${e.person}` : `${e.platform}|thread|${norm(name)}`;
    if (!threads.has(k)) threads.set(k, { platform: e.platform, name, chat_type: isGroup(e) ? 'group' : e.chat_type === 'direct' ? 'direct' : null, people: [], in: 0, out: 0, last: e.time });
    const t = threads.get(k);
    t[e.direction]++;
    if (e.time > t.last) t.last = e.time;
    if (e.person && !t.people.includes(e.person)) t.people.push(e.person);
  }
  const people = st.people.filter((p) => !type || participantType(p) === type).map((p) => ({ ...p, type: participantType(p), counts: per.get(p.id) ?? { in: 0, out: 0 } }));
  return { people, engagements, threads: [...threads.values()].sort((a, b) => (a.last < b.last ? 1 : -1)), counts };
}

// Could these two plausibly be one person, by name or handle? ("Bob S." ~ "Bob Smith", "A. Nguyen" ~ "Alice Nguyen",
// "@bsmith" ~ "Bob Smith"). Guards the model's suggestions; it never merges anything by itself.
export function namesCompatible(p, q) {
  const toks = (x) => norm(String(x ?? '').slice(0, 400)).replace(/[^a-z0-9 ]+/g, ' ').split(' ').filter(Boolean);
  const names = (x) => [x.name, ...x.identities.map((i) => i.display_name)].map(toks).filter((t) => t.length);
  const handles = (x) => x.identities.flatMap((i) => [i.handle, i.profile_url?.split('/').filter(Boolean).pop()]).filter(Boolean).map((h) => norm(String(h).slice(0, 400)).replace(/[^a-z0-9]+/g, ''));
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
// Split by the analyst: some identity of p and some identity of q are a kept-apart pair.
export function keptApart(st, p, q) {
  const a = new Set(p.identities.map(idKey)), b = new Set(q.identities.map(idKey));
  return (st.engage.keep_apart ?? []).some(([x, y]) => (a.has(x) && b.has(y)) || (a.has(y) && b.has(x)));
}
export function mergePeople(st, keepId, otherId) {
  const keep = st.people.find((p) => p.id === keepId), other = st.people.find((p) => p.id === otherId);
  if (!keep || !other || keep === other) throw Object.assign(new Error('no such people'), { status: 404 });
  if (participantType(keep) !== participantType(other)) throw Object.assign(new Error('A person and an AI assistant can’t be joined.'), { status: 400 });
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
  const q = { id: newId('p'), name: ident.display_name, identities: [ident], merged_by: null, suggested_matches: [], ...(p.type === 'ai_agent' ? { type: p.type } : {}) };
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
NEVER list what came in for the user: messages they received, replies, comments, mentions or reactions aimed at them, and anything
to or from an AI assistant are recorded separately (automatically) — use received messages only to understand who a conversation is
with. Also NOT engagements: scrolling a feed, searching, logging in.
For each engagement give the PERSON it was with (the other party's display name as shown: from the chat or window title, the
conversation header, the email recipient or the profile), or null for public posts. Use names exactly as they appear; never invent.
Say whether each conversation was 1-on-1 or a group: chat_type "direct" for a private chat or DM with ONE other person; chat_type
"group" for a group chat, a multi-person thread or a channel (Slack, Discord, Teams channels). Group cues: several names in the
header ("Alice, Bob, Charlie"), a member count ("Ops Team (5)", "5 members"), a channel name ("#general"), or messages from several
other senders (different names or pictures above the bubbles). For a group: "chat_type": "group", "group": the group or channel name
as shown, "participants": the other members' names if visible, and "person": null. NEVER put a group or channel name in "person".
A profile address (e.g. https://www.linkedin.com/in/…) or handle in the log identifies the person: copy it to profile_url / handle.
Reply with JSON only:
{"engagements": [{"time": "<ISO time of the action>", "platform": "<site or app key as given>", "kind": "...",
  "person": "name or null", "handle": "@handle or username if visible, else null", "profile_url": "profile address if known, else null",
  "text": "what they sent or posted, verbatim from the log, or null", "url": "page address if known, else null",
  "thread": "chat, email subject or post title, else null", "chat_type": "direct|group|null",
  "group": "group or channel name, else null", "participants": ["names of the group's other members, if visible"], "confidence": 0.0-1.0}]}
List each engagement once. [] if there are none.`;
const MATCH_PROMPT = `These are people one analyst engaged with in one work session, across platforms. Suggest which entries are probably
the SAME person (e.g. "Bob S." on LinkedIn and "Bob Smith" on Facebook, or a matching handle). Suggest only with real evidence: matching
names, initials or handles, or a first name alone when exactly one person has that first name and the context links them (same case,
topic or conversation; give a lower confidence). Each entry lists what the analyst sent to that person, for context only: names
MENTIONED inside a message are other people and are never evidence of identity. Reply with JSON only:
{"matches": [{"a": "<id>", "b": "<id>", "reason": "short reason", "confidence": 0.0-1.0}]}  ([] if none)`;
// Added to EXTRACT_PROMPT when there are no usable actions (a shared screen the screen reader missed or lagged behind):
// the model works from the text read off the pictures instead.
const SCREEN_EXTRACT = `
THIS TIME THERE ARE NO ACTIONS, only SCREEN TEXT read off pictures of the analyst's shared screen in time order, each with its time, app and window.
Work out the platform from what is visible (site or app name, page title, web address — e.g. "Chats / Search Messenger" is "messenger.com" or "facebook.com") and give it as its web address key, e.g. "facebook.com", "linkedin.com", "teams.microsoft.com", or "app:<name>" for a desktop app.
Compare consecutive screen entries in time order: text that newly appears inside an open chat, or appears next to "Sending", "Sent", "Delivered", "Seen", "You:" or in a message box, is a message the analyst sent (kind: "message_sent") to the person named in that chat header (or, when the header shows a group or channel — several names, a member count, "#channel" — in that group: chat_type "group", "group" its name, "person" null). Use the time of the screen entry where it first appears. Ignore browser bookmark bars, unread chat sidebar lists, and the Activity Log app itself.`;
// Saved screenshot(s) around a sent message, to read it word for word: OCR often can't read white text in
// coloured chat bubbles (it returned nothing for a sent Messenger bubble the vision model read perfectly).
const VERIFY_SCREEN_PROMPT = `You are given BEFORE and AFTER screenshots (or one screenshot) of an analyst's screen, taken around {time}. {hint}
Return ONLY outgoing messages the ANALYST THEMSELVES newly sent in AFTER (not older messages already visible in BEFORE, and NEVER
older history above a date/time divider like "Yesterday" or "3 days ago").
If only one screenshot is given, return ONLY the single newest outgoing bubble at the very bottom (e.g. marked Sending, Sent, Delivered, or Just now).
Copy each newly sent message COMPLETELY and EXACTLY, word for word, including white or light text inside coloured or dark bubbles.
Messages from the other person are not theirs: use them only to see who the conversation is with.
Is it 1-on-1 or a group? A group chat or channel shows several names in its header, a member count, a "#channel" name, or bubbles from
several different senders: then give "chat_type": "group", the group or channel name in "group", its visible members in "participants",
and "person": null (never a group or channel name in "person"). With ONE other person: "chat_type": "direct".
Reply with JSON only: {"platform": "web address key like facebook.com, or app:<name>, or null", "person": "who the conversation is with, as shown in its header, or null",
"chat_type": "direct|group|null", "group": "group or channel name, or null", "participants": ["other members' names, if visible"],
"thread": "conversation or subject title, or null", "messages": [{"text": "the complete message", "confidence": 0.0-1.0}]}
Give "messages": [] if no newly sent message by the analyst is visible. Never invent text.`;
const SUMMARY_BUDGET = 40_000;                 // characters of ACTIONS + BACKGROUND in one summary request
const SUMMARY_PROMPT = `Write a short, plain summary of an analyst's recorded work session for their own notes, from the activity log.
Say what the session was about and what the analyst did, in plain past tense (e.g. "Researched a case on the intranet and posted on LinkedIn").
No judgements, no advice, nothing that isn't in the log (don't say they logged in unless the log shows a sign-in).
Keep platforms exact: say where each thing happened as the log and ENGAGEMENTS show it. Use people's names exactly as
ENGAGEMENTS gives them, and never assume two different names are the same person.
Keep 1-on-1 conversations and group chats clearly apart: ENGAGEMENTS lists people (1-on-1) by name and group chats or channels as
Group "<name>"; say "messaged Bob Smith" for a 1-on-1 and "posted in the Ops Team group chat" (or "in #general") for a group, and never
call a group or channel a person.
ACTIONS is the conversation in time order, both sides: "you" lines are the analyst's own actions; "X → you" lines are messages a
person or an AI assistant sent them, and "system (…)" lines are dialogs, alerts or command output shown to them. Say what others
told them as theirs ("Bob Smith asked for the Q3 figures"), never as something the analyst did or wrote.
BACKGROUND (when given) is what else was on screen, not aimed at the analyst: low priority, mention it only if it matters.
If SCREEN TEXT is given, it is what was on the shared screen during the session (read off pictures): use it to say what the analyst
looked at or did when the actions are few, but only what it clearly shows, and never describe the Activity Log app itself.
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
      const u = untrustedQuote();                  // keys and samples come from window titles: one quoted block, one line each
      const listing = batch.map((k) => `- key: ${k} | seen as: ${samples.get(k) ?? keyName(k)}`.replace(/\s+/g, ' ')).join('\n');
      const j = await host.ai.json(`${CLASSIFY_PROMPT}\n${u.rule}`, u.q(`\n${listing}\n`), { timeoutMs: 120_000 });
      for (const p of Array.isArray(j.platforms) ? j.platforms : []) {
        if (!batch.includes(p.key)) continue;
        await host.platforms.set(p.key, { key: p.key, name: str(p.name, 60) ?? keyName(p.key), social: p.social === true,
          kind: PLATFORM_KINDS.includes(p.kind) ? p.kind : (p.social ? 'social' : 'other'), source: 'ai' });
      }
      for (const k of batch) if (!host.platforms.get(k)) await host.platforms.set(k, { key: k, name: keyName(k), social: false, kind: 'other', source: 'ai' });
    }
  }

  // One pass over actions (oldest first) after the state's cursor. Returns engagements added.
  // received: what came in for the user (session-format.mjs received list), turned into inbound engagements without the
  // model (applyReceived); the model only reads the user's own actions.
  async function pass(st, actions, { source, final = false, rescan = false, range = null, sessionId = null, received = [] } = {}) {
    if (!host.ai) return 0;
    const keys = platformKeys(actions);
    const incoming = (Array.isArray(received) ? received : []).filter((r) => r?.from === 'person' || r?.from === 'ai');
    const rkeys = incoming.map(receivedKey);
    const samples = new Map();
    actions.forEach((a, i) => { if (keys[i] && !samples.has(keys[i])) samples.set(keys[i], `${a.app ?? ''} ${a.target ?? a.window ?? ''}`.trim().slice(0, 120)); });
    incoming.forEach((r, i) => { if (rkeys[i] && !samples.has(rkeys[i])) samples.set(rkeys[i], `${r.app ?? ''} ${r.window ?? r.channel ?? ''}`.trim().slice(0, 120)); });
    await classify([...keys, ...rkeys], samples);
    const cursor = st.engage.cursor;
    const todo = actions.map((a, i) => ({ a, key: keys[i] })).filter(({ a, key }) => key && host.platforms.get(key)?.social && (!cursor || a.time > cursor));
    const seenKeys = new Set([...keys, ...rkeys].filter(Boolean));
    st.platforms = [...seenKeys].map((k) => host.platforms.get(k)).filter(Boolean).map(({ key, name, social, source: s }) => ({ key, name, social, source: s }));
    let added = 0;
    for (let i = 0; i < todo.length; i += MAX_LINES) {
      const chunk = todo.slice(i, i + MAX_LINES);
      const start = chunk[0].a.time, end = chunk[chunk.length - 1].a.time;
      const u = untrustedQuote();                  // summaries, window titles and screen text hold other people's words: quoted data
      const lines = chunk.map(({ a, key }) => `${a.time} [${key}] ${a.app ?? ''}: ${a.summary}${a.url && !a.summary.includes(a.url) ? ` <${a.url}>` : ''}${a.target && !a.summary.includes(a.target) ? ` (in “${String(a.target).slice(0, 300)}”)` : ''}${a.window ? ` (window “${String(a.window).slice(0, 300)}”)` : ''}`.replace(/\s+/g, ' '));
      const screens = host.screens ? await host.screens(new Date(Date.parse(start) - 60_000).toISOString(), new Date(Date.parse(end) + 30_000).toISOString()).catch(() => []) : [];
      const ctx = pickScreens(screens, chunk.map((c) => c.key), { quote: u.q });
      const known = st.people.slice(0, 60).map((p) => `${p.name} (${p.identities.map((x) => x.platform + (x.handle ? ' ' + x.handle : '')).join(', ')})`);
      const content = `ACTIONS (time [platform key] app: what they did):\n${u.q(`\n${lines.join('\n')}\n`)}` +
        (ctx.length ? `\n\nSCREEN TEXT at the time (for context: names, handles, who a chat is with):\n${ctx.join('\n---\n')}` : '') +
        (known.length ? `\n\nPEOPLE ALREADY KNOWN this session (reuse these exact names):\n${known.join('\n')}` : '');
      const j = await host.ai.json(`${EXTRACT_PROMPT}\n${u.rule}`, content);
      added += applyExtraction(st, j, { source, kindOf });
      st.engage.cursor = end;
    }
    if (!todo.length && actions.length) st.engage.cursor = actions[actions.length - 1].time;
    added += applyReceived(st, incoming, { source, actions, kindOf: (k) => host.platforms.get(k)?.kind, socialOf: (k) => host.platforms.get(k)?.social });
    // nothing social in the actions, or part of the session was inside a VM (its chats exist only on screen)
    if ((final || rescan) && (!todo.length || actions.some(isVmAction))) added += await fromScreens(st, range, { source, sessionId }).catch((e) => { log.warn(`engagements: reading screen text failed: ${e.message}`); return 0; });
    if (final) await suggest(st).catch((e) => log.warn(`engagements: matching people failed: ${e.message}`));
    await avatars(st, { sessionId }).catch((e) => log.warn(`engagements: profile pictures failed: ${e.message}`));
    return added;
  }

  // No social actions at all (the screen reader missed or lagged behind the share): read the session's screen text,
  // then check sent messages against the saved screenshots (the vision model reads chat bubbles that OCR can't).
  async function fromScreens(st, range, { source, sessionId = null }) {
    if (!host.screens || !range?.start || !range?.end) return 0;
    const screens = await host.screens(range.start, range.end, { limit: 240 }).catch(() => []);
    const u = untrustedQuote();
    const ctx = pickScreens(screens, [], { max: 10, withTime: true, quote: u.q });
    if (!ctx.length) return 0;
    const known = st.people.slice(0, 60).map((p) => `${p.name} (${p.identities.map((x) => x.platform).join(', ')})`);
    const content = `SCREEN TEXT (time [app — window] what was on screen):\n${ctx.join('\n---\n')}` +
      (known.length ? `\n\nPEOPLE ALREADY KNOWN this session (reuse these exact names):\n${known.join('\n')}` : '');
    const j = await host.ai.json(`${EXTRACT_PROMPT}${SCREEN_EXTRACT}\n${u.rule}`, content);
    const found = (Array.isArray(j?.engagements) ? j.engagements : []).map((f) => ({ ...f, platform: siteKey(f?.platform) })).filter((f) => f.platform);
    const keep = await socialOnly(st, found);
    let added = applyExtraction(st, { engagements: keep }, { source, kindOf });
    added += await verifyScreens(st, keep, screens, { source, sessionId }).catch((e) => { log.warn(`engagements: checking screenshots failed: ${e.message}`); return 0; });
    return added;
  }
  // keep findings on places not marked "not social"; register new ones as social
  async function socialOnly(st, found) {
    const keep = [];
    for (const f of found) {
      const cur = host.platforms.get(f.platform);
      if (cur && cur.social === false) continue;                   // marked not social (by the analyst or the model): respect it
      if (!cur) await host.platforms.set(f.platform, { key: f.platform, name: keyName(f.platform).replace(/^www\./, ''), social: true, kind: 'social', source: 'ai' });
      keep.push(f);
    }
    for (const k of new Set(keep.map((f) => f.platform))) {
      const p = host.platforms.get(k);
      if (p && !st.platforms.some((x) => x.key === k)) st.platforms.push({ key: p.key, name: p.name, social: p.social, source: p.source });
    }
    return keep;
  }
  const CHAT_KINDS = new Set(['message_sent', 'reply', 'comment', 'post']);
  const CHAT_SCREEN = /\b(sending\.?|sent|delivered|messenger|chats?|type a message|direct messages?|inbox)\b/i;
  // At most MAX_VERIFY looks at saved screenshots: around each sent message the screen text showed, or (if it showed
  // none) around screens that look like a chat where something was sent.
  const MAX_VERIFY = 4;
  async function verifyScreens(st, found, screens, { source, sessionId }) {
    if (!host.ai || !host.frames) return 0;
    let targets = found.filter((f) => CHAT_KINDS.has(String(f.kind ?? '').toLowerCase()) && f.time && !Number.isNaN(Date.parse(f.time)))
      .map((f) => ({ time: new Date(f.time).toISOString(), platform: f.platform, person: typeof f.person === 'string' ? f.person : null, thread: f.thread ?? null,
        chat_type: f.chat_type ?? null, group: f.group ?? null, participants: Array.isArray(f.participants) ? f.participants : [] }));
    if (!targets.length) targets = [...screens].filter((x) => x?.time && CHAT_SCREEN.test(x.text ?? '') && !isOwnScreen(x))
      .sort((a, b) => (a.time < b.time ? -1 : 1)).map((x) => ({ time: x.time, platform: null, person: null, thread: null }));
    const seen = new Set();
    let calls = 0, added = 0;
    for (const t of targets) {
      if (calls >= MAX_VERIFY) break;
      const frames = await host.frames({ platform: t.platform, thread: t.thread, time: t.time, sessionId, max: 3 }).catch(() => []);
      const f = (frames ?? []).find((x) => x?.buf && !seen.has(x.frame ?? x.time));
      if (!f) continue;
      const prev = (frames ?? []).filter((x) => x?.buf && x !== f && x.time && f.time && x.time < f.time).sort((a, b) => (a.time < b.time ? 1 : -1))[0] ?? null;
      seen.add(f.frame ?? f.time);
      calls++;
      const hint = t.platform ? `The screen text suggests ${keyName(t.platform)}${t.group ? `, the group chat “${t.group}”` : t.person ? `, a conversation with ${t.person}` : ''}.` : '';
      const content = prev
        ? [{ type: 'text', text: 'BEFORE, then AFTER:' }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64(prev.buf)}` } }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64(f.buf)}` } }]
        : [{ type: 'text', text: 'The screenshot:' }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64(f.buf)}` } }];
      let j;
      try {
        j = await host.ai.json(VERIFY_SCREEN_PROMPT.replace('{time}', f.time ?? t.time).replace('{hint}', hint), content, { vision: true });
      } catch (e) { log.warn(`engagements: reading a screenshot failed: ${e.message}`); continue; }
      const platform = t.platform || siteKey(j?.platform);
      if (!platform) continue;
      const person = str(j?.person, 120) ?? t.person ?? null;
      // 1-on-1 or group: what the picture shows wins over what the screen text suggested
      const chatType = ['direct', 'group'].includes(j?.chat_type) ? j.chat_type : ['direct', 'group'].includes(t.chat_type) ? t.chat_type : null;
      const group = str(j?.group, 160) ?? str(t.group, 160) ?? null;
      const participants = cleanParticipants(j?.participants, t.participants);
      const msgs = (Array.isArray(j?.messages) ? j.messages : []).filter((m) => str(m?.text, 2000)).slice(-3);
      const keep = await socialOnly(st, msgs.map((m) => ({ time: t.time, platform, kind: 'message_sent', person, text: m.text, thread: str(j?.thread, 160) ?? t.thread ?? null,
        ...(chatType ? { chat_type: chatType } : {}), ...(group ? { group } : {}), ...(participants.length ? { participants } : {}),
        confidence: typeof m.confidence === 'number' ? m.confidence : 0.8 })));
      added += applyExtraction(st, { engagements: keep }, { source, kindOf });
    }
    return added;
  }

  async function suggest(st) {
    if (!host.ai || st.people.length < 2) return;
    const did = (id) => st.engagements.filter((e) => e.person === id).slice(-4).map((e) => `${e.kind.replace(/_/g, ' ')}${e.text ? ` “${e.text.slice(0, 120)}”` : ''}${e.thread ? ` [${e.thread}]` : ''}`).join('; ');
    const list = st.people.filter((p) => participantType(p) === 'person').map((p) => `${p.id}: ${p.name} — ${p.identities.map((i) => `${i.platform}${i.handle ? ' ' + i.handle : ''}${i.profile_url ? ' ' + i.profile_url : ''}`).join('; ')} — did: ${did(p.id) || 'nothing recorded'}`);
    const j = await host.ai.json(MATCH_PROMPT, list.join('\n'), { timeoutMs: 120_000 });
    const ids = new Set(st.people.map((p) => p.id));
    const dismissed = new Set(st.engage.dismissed.map(([a, b]) => `${a}|${b}`));
    for (const m of Array.isArray(j.matches) ? j.matches : []) {
      if (!ids.has(m.a) || !ids.has(m.b) || m.a === m.b || dismissed.has(`${m.a}|${m.b}`) || dismissed.has(`${m.b}|${m.a}`)) continue;
      const p = st.people.find((x) => x.id === m.a), q = st.people.find((x) => x.id === m.b);
      if (keptApart(st, p, q)) continue;                      // the analyst split them: never suggest them again
      if (participantType(p) !== participantType(q)) continue; // a person is never an AI assistant
      if (!namesCompatible(p, q)) continue;                    // the model's guess must at least share a name, initial or handle
      p.suggested_matches = (p.suggested_matches ?? []).filter((x) => x.person !== m.b);
      p.suggested_matches.push({ person: m.b, reason: str(m.reason, 200) ?? '', confidence: typeof m.confidence === 'number' ? m.confidence : null });
    }
  }

  // Profile pictures for identities that have none yet (a few per pass; each identity tried at most 3 times).
  async function avatars(st, { max = 3, sessionId = null } = {}) {
    if (!host.ai || !host.frames || !host.crop) return;
    const want = [];
    for (const p of st.people) for (const i of p.identities) {
      if (participantType(p) === 'ai_agent') break;            // an AI assistant has no profile picture to find
      const k = idKey(i), tries = st.engage.avatar_tries[k] ?? 0;
      if (!i.avatar && !i.avatar_removed && tries < 3) want.push({ p, i, k });
    }
    const byPlatform = new Map();
    for (const w of want) { if (!byPlatform.has(w.i.platform)) byPlatform.set(w.i.platform, []); byPlatform.get(w.i.platform).push(w); }
    let calls = 0;
    for (const [platform, ws] of byPlatform) {
      if (calls >= max) break;
      const last = st.engagements.filter((e) => e.platform === platform && !isGroup(e)).at(-1);
      const frames = await host.frames({ platform, thread: last?.thread, names: ws.map((w) => w.i.display_name), time: last?.time, sessionId }).catch(() => []);
      if (!frames?.length) continue;
      const f = frames[0];
      calls++;
      for (const w of ws) st.engage.avatar_tries[w.k] = (st.engage.avatar_tries[w.k] ?? 0) + 1;
      const prompt = AVATAR_PROMPT.replace('{platform}', platform).replace('{names}', ws.map((w) => `“${w.i.display_name}”`).join(', '));
      const j = await host.ai.json(prompt, [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64(f.buf)}` } }], { vision: true });
      // A person often shows several times on one screen (chat header, chat list, beside each bubble, side panel):
      // crop them once, from their best box: a roughly square one first, then the biggest (the sharpest picture).
      const size = jpegSize(f.buf), best = new Map();
      for (const a of Array.isArray(j.avatars) ? j.avatars : []) {
        const w = ws.find((x) => norm(x.i.display_name) === norm(a.name));
        const box = Array.isArray(a.box) && a.box.length === 4 ? a.box.map(Number) : null;
        if (!w || !box || box.some((v) => !(v >= 0 && v <= 1000))) continue;
        const frac = box.some((v) => v > 1) ? box.map((v) => v / 1000) : box;      // some models answer 0-1000
        const [l, t, r, b] = frac;
        if (r - l < 0.005 || b - t < 0.005 || r - l > 0.3 || b - t > 0.4) continue;    // not a profile picture
        const area = (r - l) * (b - t), square = squareish({ l, t, r, b }, size), cur = best.get(w);
        if (!cur || (square && !cur.square) || (square === cur.square && area > cur.area)) best.set(w, { l, t, r, b, area, square });
      }
      for (const [w, { l, t, r, b }] of best) {
        const jpeg = await host.crop(f.buf, { l, t, r, b }).catch(() => null);
        if (!jpeg) continue;
        const cand = { jpeg_base64: b64(jpeg), time: f.time, ...(f.frame != null ? { frame: f.frame } : {}), source: 'ai' };
        w.i.avatar_candidates = [cand, ...(w.i.avatar_candidates ?? [])].slice(0, 4);
        w.i.avatar = cand;
      }
    }
  }

  // received / seen: what came in for the analyst and what else was on screen (session-format.mjs), in the same budget
  async function summarise(st, actions, { range = null, received = [], seen = [], budget = SUMMARY_BUDGET } = {}) {
    if (!host.ai) throw Object.assign(new Error('No AI model is connected.'), { status: 409 });
    const u = untrustedQuote();                    // received messages, seen notes and screen text: quoted data
    const conv = conversationLines({ actions, received, seen }, { budget, maxLines: 400, perMessage: 600, quote: u.q,
      action: (a) => `${a.summary}${a.in_vm ? ` [VM: ${a.in_vm}]` : ''}${a.seen ? ' (seen on screen)' : ''}` });
    const lines = conv.main;
    const eng = engagementLine(st);
    // few or no real (non-Activity-Log) actions: what was on screen fills in
    const ownAction = (a) => /\bactivity log\b/i.test(`${a.target ?? ''} ${a.window ?? ''} ${a.summary ?? ''}`) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(a.url ?? '');
    const realActions = actions.filter((a) => !ownAction(a) && a.action !== 'switched_app');
    // (and a VM in the session: the host only logged "Used VMware"; what was done inside is on screen)
    const screens = (realActions.length < 3 || actions.some(isVmAction)) && host.screens && range?.start && range?.end
      ? pickScreens(await host.screens(range.start, range.end, { limit: 240 }).catch(() => []), [], { max: 10, withTime: true, quote: u.q }) : [];
    const j = await host.ai.json(`${SUMMARY_PROMPT}\n${u.rule}`, `ACTIONS:\n${lines.join('\n') || '(nothing recorded)'}${eng ? `\n\nENGAGEMENTS: ${eng}` : ''}` +
      (screens.length ? `\n\nSCREEN TEXT (time [app — window] what was on screen):\n${screens.join('\n---\n')}` : '') +
      (conv.background.length ? `\n\nBACKGROUND — ${BACKGROUND_LABEL}:\n${conv.background.join('\n')}` : ''));
    const bullets = (Array.isArray(j.bullets) ? j.bullets : []).filter((b) => b && str(b.text, 300)).slice(0, 8)
      .map((b) => ({ ...(b.time && !Number.isNaN(Date.parse(b.time)) ? { time: new Date(b.time).toISOString() } : {}), text: str(b.text, 300) }));
    st.summary = { text: str(j.text, 1200) ?? '', bullets, engagements: eng, model: host.ai.model, generated_at: new Date().toISOString() };
    return st.summary;
  }

  return { pass, summarise, classify, avatars, suggest, fromScreens };
}

// "Bob Smith: messaged on Facebook, connected on LinkedIn; Alice Nguyen: viewed profile on LinkedIn; posted once on LinkedIn"
const VERB = { message_sent: 'messaged', comment: 'commented', reply: 'replied', reaction: 'reacted', follow: 'followed', connect: 'connected',
  profile_view: 'viewed profile', post: 'posted', message_received: 'messaged you', reply_received: 'replied to you',
  comment_received: 'commented on your post', mention: 'mentioned you', reaction_received: 'reacted to your post' };
// Group chats are listed apart: 'Group "Ops Team" on Slack: messaged (2×)'.
export function engagementLine(st) {
  const name = (k) => st.platforms.find((p) => p.key === k)?.name ?? k.replace(/^(app|title):/, '');
  const byPerson = new Map(), posts = new Map(), groups = new Map();
  for (const e of st.engagements) {
    if (isGroup(e)) {
      const g = `Group "${e.group || e.thread || 'group chat'}" on ${name(e.platform)}`;
      if (!groups.has(g)) groups.set(g, new Map());
      const m = groups.get(g), k = VERB[e.kind] ?? e.kind.replace(/_/g, ' ');
      m.set(k, (m.get(k) ?? 0) + 1);
    } else if (e.person) {
      const p = st.people.find((x) => x.id === e.person);
      if (!p) continue;
      const who = participantType(p) === 'ai_agent' ? `${p.name} (AI assistant)` : p.name;
      if (!byPerson.has(who)) byPerson.set(who, new Map());
      const m = byPerson.get(who), k = `${VERB[e.kind] ?? e.kind.replace(/_/g, ' ')} on ${name(e.platform)}`;
      m.set(k, (m.get(k) ?? 0) + 1);
    } else if (e.kind === 'post' || e.kind === 'comment' || e.kind === 'reply') posts.set(name(e.platform), (posts.get(name(e.platform)) ?? 0) + 1);
  }
  const parts = [...byPerson].slice(0, 8).map(([n, m]) => `${n}: ${[...m].map(([k, c]) => (c > 1 ? `${k} (${c}×)` : k)).join(', ')}`);
  if (byPerson.size > 8) parts.push(`and ${byPerson.size - 8} more people`);
  parts.push(...[...groups].slice(0, 6).map(([g, m]) => `${g}: ${[...m].map(([k, c]) => (c > 1 ? `${k} (${c}×)` : k)).join(', ')}`));
  if (groups.size > 6) parts.push(`and ${groups.size - 6} more group chats`);
  for (const [pl, c] of posts) parts.push(`posted ${c === 1 ? 'once' : c + ' times'} on ${pl}`);
  return parts.join('; ');
}

// Screen text from the social windows in the chunk, newest per window, for context.
// Screen text for the model, oldest first and spread over the period: at most `max` pictures. Pictures whose window
// title is generic (a shared screen is often just "Shared window") are never merged by title, only when their text
// is the same; pictures of a specific window merge when their text is nearly the same. The Activity Log app itself
// (its own tab being shared) is left out.
const GENERIC_WINDOW = /^(|browser tab|shared (window|screen|tab)|(chrome|edge|firefox|browser)\s*[-–—]\s*shared (window|screen|tab)|entire screen|screen \d+|window)$/i;
const words = (t) => new Set(norm(t).split(/[^a-z0-9@.]+/).filter((w) => w.length > 1));
function nearlySame(a, b) {
  if (!a.size || !b.size) return a.size === b.size;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both) >= 0.85;
}
const OWN_CHROME = /\b(Start recording|Recording everything|Recording now|Not recording|Filter activity|Load earlier activity|AI summary|Event types|Screen content|Active time|Ask AI)\b/;
const EXT_HINT = /\b(facebook\.com|messenger\.com|search messenger|active now|linkedin\.com|instagram\.com|whatsapp|teams\.microsoft\.com|slack\.com)\b/i;
export const isOwnScreen = (s) => {
  const txt = String(s.text ?? '');
  if (/\bActivity Log\b/.test(txt) && OWN_CHROME.test(txt)) return true;
  if (EXT_HINT.test(txt)) return false;
  return /\bactivity log\b/i.test(s.window ?? '') || /\bactivity log\b/i.test(s.app ?? '');
};
// a picture of Activity Log itself (its window, or a page it serves on this machine): never someone else's chat
const OWN_URL = /^(https?:\/\/)?(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i;
export const OWN_PLATFORM = /^(localhost|127\.0\.0\.1)(:\d+)?$|\bactivity log\b/i;
export const isOwnFrame = (f) => isOwnScreen(f ?? {}) || OWN_URL.test(String(f?.url ?? '').trim());
// quote: wraps each screen (its window title and text) as quoted data for the model (untrustedQuote().q)
export function pickScreens(screens, keys = [], { max = 10, withTime = false, quote = null } = {}) {
  // each screen's text and title cut to what a prompt can use before anything else looks at them
  const list = [...(screens ?? [])].filter((s) => s?.text).map((s) => ({ ...s, text: String(s.text).slice(0, 3200), window: s.window == null ? s.window : String(s.window).slice(0, 300) }))
    .filter((s) => s.text.trim() && !isOwnScreen(s))
    .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  const kept = [];
  for (const s of list) {
    const w = words(s.text), generic = GENERIC_WINDOW.test(String(s.window ?? '').trim());
    const dup = kept.find((k) => k.app === s.app && (generic || k.generic
      ? k.window === s.window && norm(k.s.text) === norm(s.text)
      : k.window === s.window && nearlySame(k.w, w)));
    if (dup) { dup.s = s; dup.w = w; continue; }                 // the same screen again: keep its latest text
    kept.push({ app: s.app, window: s.window, generic, s, w });
  }
  let pick = kept;
  if (kept.length > max) {                                       // spread over the session, first and last included
    pick = [];
    for (let i = 0; i < max; i++) pick.push(kept[Math.round(i * (kept.length - 1) / (max - 1))]);
  }
  // (cut before the whitespace pass: a picture's text can be long)
  const body = (s) => `[${appName(s.app) ?? s.app ?? ''} — ${String(s.window ?? '').slice(0, 300)}${s.url ? ` <${s.url}>` : ''}]\n${String(s.text).slice(0, 3200).replace(/\s+/g, ' ').slice(0, 1600)}`;
  return pick.map(({ s }) => `${withTime && s.time ? `${s.time} ` : ''}${quote ? quote(body(s)) : body(s)}`);
}

// a platform key from what the model saw: "https://www.facebook.com/messages" -> "facebook.com"
function siteKey(v) {
  const t = (present(String(v ?? ''), 2048) ?? '').toLowerCase();
  if (!t) return '';
  if (t.startsWith('app:') || t.startsWith('title:')) return t.slice(0, 100);
  const host = t.replace(/^[a-z]+:\/\//, '').split(/[/?#\s]/)[0].replace(/^www\./, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host.slice(0, 100) : `app:${t.slice(0, 60)}`;
}

// Width and height of a JPEG (from its frame header), or null.
export function jpegSize(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? []);
  if (u[0] !== 0xff || u[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < u.length;) {
    if (u[i] !== 0xff) { i++; continue; }
    const m = u[i + 1];
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) { i += m === 0xff ? 1 : 2; continue; }
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: (u[i + 5] << 8) | u[i + 6], w: (u[i + 7] << 8) | u[i + 8] };
    i += 2 + ((u[i + 2] << 8) | u[i + 3]);
  }
  return null;
}
// A profile picture is about square on screen (box in fractions of the picture; without its size, of the box itself).
const squareish = ({ l, t, r, b }, size) => {
  const ratio = ((r - l) * (size?.w || 1)) / ((b - t) * (size?.h || 1));
  return ratio >= 0.6 && ratio <= 1.67;
};
const b64 = (bytes) => {
  let s = ''; const u = new Uint8Array(bytes);
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
