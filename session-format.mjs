// Activity Log session format: pure helpers for saving, exporting and importing sessions (event-api.mjs).
// No Node or browser APIs here, so files from earlier flavours (tag archive/multi-flavour) still open.
export const FORMAT = 'activity-log-session';
const ID_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(-\d{1,3})?$/;
const ACTIONS = new Set(['opened_app', 'switched_app', 'switched_away', 'sent_message', 'ai_reply', 'navigated', 'viewed', 'clicked', 'scrolled', 'typed', 'copied', 'pasted', 'said']);
const MAX_ACTIONS = 50_000;

const pad = (n) => String(n).padStart(2, '0');
export const idFor = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
export const validId = (id) => typeof id === 'string' && ID_RE.test(id);
export function cleanName(s) {
  return typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : '';
}
const slug = (name) => name.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40);
export const fileBase = (s) => s.id + (s.name && slug(s.name) ? `_${slug(s.name)}` : '');

const fmtTime = (t) => new Date(t).toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const fmtDate = (t) => new Date(t).toLocaleString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
export const scopeText = (s) => (s.scope?.only_apps?.length ? s.scope.only_apps.join(', ') : 'everything (all apps)');

export function toText(s) {
  const head = [
    `Activity Log session${s.name ? `: ${s.name}` : ''}`,
    `Started:  ${fmtDate(s.started_at)}`,
    `Ended:    ${s.ended_at ? fmtDate(s.ended_at) : 'still recording'}`,
    `Recorded: ${scopeText(s)}${s.typing ? ' · typed text included' : ''}`,
    ...(s.imported ? [`Imported: ${fmtDate(s.imported_at)}`] : []),
    `Actions:  ${s.actions.length}`,
    '-'.repeat(72),
  ];
  if (s.summary?.text) {
    head.push('SUMMARY', wrap(s.summary.text));
    for (const b of s.summary.bullets ?? []) head.push(`  ${b.time ? fmtTime(b.time) + '  ' : ''}${b.text}`);
    if (s.summary.engagements) head.push(`  Engagement: ${s.summary.engagements}`);
    head.push(`  (written by ${s.summary.model}, ${fmtDate(s.summary.generated_at)})`, '-'.repeat(72));
  }
  if (s.engagements?.length) {
    const byId = new Map((s.people ?? []).map((p) => [p.id, p]));
    head.push('ENGAGEMENTS');
    for (const e of s.engagements) head.push(`${fmtTime(e.time)}  ${e.platform.padEnd(18).slice(0, 18)}  ${e.kind.replace(/_/g, ' ')}`
      + `${e.person ? ' — ' + (byId.get(e.person)?.name ?? '') : ''}${chatTag(e)}${e.text ? `: “${e.text.replace(/\s+/g, ' ').slice(0, 200)}”` : ''}`);
    head.push('-'.repeat(72));
  }
  let day = null;
  const lines = [];
  for (const a of s.actions) {
    const d = new Date(a.time).toDateString();
    if (d !== day) { if (day) lines.push(''); lines.push(`# ${new Date(a.time).toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`); day = d; }
    lines.push(`${fmtTime(a.time)}  ${(a.app ?? '').padEnd(14).slice(0, 14)}  ${a.summary}${a.in_vm ? ` [VM: ${a.in_vm}]` : ''}`);
  }
  return [...head, ...lines, ''].join('\r\n');
}

// " [group: Ops Team (Alice, Bob)]" for a group chat, " [1-on-1]" for a direct message, nothing when it isn't known
const chatTag = (e) => (e.chat_type === 'group' ? ` [group: ${e.group || e.thread || 'group chat'}${e.participants?.length ? ` (${e.participants.join(', ')})` : ''}]`
  : e.chat_type === 'direct' ? ' [1-on-1]' : '');
const wrap = (t, w = 72) => t.replace(/\s+/g, ' ').replace(new RegExp(`(.{1,${w}})(\\s|$)`, 'g'), '$1\n').trim().split('\n').join('\r\n');

// A copy without profile pictures ("Leave out profile pictures" when exporting).
export function withoutAvatars(s) {
  return { ...s, people: (s.people ?? []).map((p) => ({ ...p, identities: p.identities.map(({ avatar, avatar_candidates, ...i }) => i) })) };
}

// The session as a file to share ("Download to share" in every flavour): no screenshots or their screen text
// (they stay on this machine), no bookkeeping (cursor, retry counts, finalized); the analyst's decisions
// (suggestions dismissed, people split apart) travel with it, so an imported copy doesn't undo them.
export function shareable(s, { avatars = true } = {}) {
  const { captures, captures_bytes, captures_until, finalized, engage, ...rest } = s;
  const decisions = engageOf(engage);
  const out = { ...rest, ...(rest.engagements ? { engagements: rest.engagements.map((e) => (e && typeof e === 'object' ? clean({ ...e, ...chatFields(e) }) : e)) } : {}),
    ...(decisions ? { engage: decisions } : {}) };
  return avatars ? out : withoutAvatars(out);
}
const pairs = (v, ok, max) => (Array.isArray(v) ? v : []).filter((x) => Array.isArray(x) && x.length === 2 && x.every(ok)).map(([a, b]) => [a, b]).slice(0, max);
const MAX_DECISIONS = 2000;
// { dismissed: [[personId, personId]], keep_apart: [[identityKey, identityKey]] }, or null when there are none
function engageOf(e, personIds = null) {
  if (!e || typeof e !== 'object') return null;
  const dismissed = pairs(e.dismissed, (x) => typeof x === 'string' && x.length > 0 && x.length <= 40 && (!personIds || personIds.has(x)), MAX_DECISIONS);
  const keep_apart = pairs(e.keep_apart, (x) => typeof x === 'string' && x.includes('|') && x.length <= 240, MAX_DECISIONS);
  return dismissed.length || keep_apart.length ? { ...(dismissed.length ? { dismissed } : {}), ...(keep_apart.length ? { keep_apart } : {}) } : null;
}

// Accept only known fields with sane types: imported files come from other people.
const str = (v, n = 1000) => (typeof v === 'string' && v.length ? v.slice(0, n) : undefined);
const isoOk = (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
export function sanitize(raw) {
  if (!raw || typeof raw !== 'object' || raw.format !== FORMAT || !Array.isArray(raw.actions)) throw new Error('not an Activity Log session file');
  if (!isoOk(raw.started_at)) throw new Error('session has no valid start time');
  if (raw.actions.length > MAX_ACTIONS) throw new Error(`too many actions (max ${MAX_ACTIONS})`);
  const actions = [];
  for (const a of raw.actions) {
    if (!a || typeof a !== 'object' || !isoOk(a.time) || !ACTIONS.has(a.action) || typeof a.summary !== 'string') continue;
    const x = { time: new Date(a.time).toISOString(), app: str(a.app, 80), action: a.action, target: str(a.target, 300), url: str(a.url, 1000),
      text: str(a.text, 2000), window: str(a.window, 300), count: Number.isInteger(a.count) && a.count > 0 ? a.count : undefined,
      entered: a.entered === true || undefined, exact: a.exact === true || undefined, seen: a.seen === true || undefined,
      vm: a.vm && typeof a.vm === 'object' ? { kind: str(a.vm.kind, 40), name: str(a.vm.name, 120) ?? null } : undefined,
      in_vm: typeof a.in_vm === 'string' && a.in_vm.trim() ? a.in_vm.trim().replace(/\s+/g, ' ').slice(0, 80) : undefined, summary: a.summary.slice(0, 2500) };
    for (const k of Object.keys(x)) if (x[k] === undefined) delete x[k];
    actions.push(x);
  }
  actions.sort((p, q) => Date.parse(p.time) - Date.parse(q.time));
  const only = Array.isArray(raw.scope?.only_apps) ? raw.scope.only_apps.map((x) => str(x, 120)).filter(Boolean).slice(0, 30) : [];
  return {
    format: FORMAT, version: 2, name: cleanName(raw.name),
    started_at: new Date(raw.started_at).toISOString(), ended_at: isoOk(raw.ended_at) ? new Date(raw.ended_at).toISOString() : null,
    scope: only.length ? { only_apps: only } : 'all apps', typing: raw.typing === true, actions,
    ...sanitizeEngagement(raw),
  };
}

// Format 2: people, engagements, platforms, summary (see docs/engagement-plan.md).
const KINDS = new Set(['message_sent', 'post', 'comment', 'reply', 'reaction', 'follow', 'connect', 'profile_view']);
const httpOk = (v) => (typeof v === 'string' && /^https?:\/\/\S+$/i.test(v) ? v.slice(0, 1000) : undefined);
const num01 = (v) => (typeof v === 'number' && v >= 0 && v <= 1 ? v : undefined);
const b64 = (v) => (typeof v === 'string' && v.length < 60_000 && /^[A-Za-z0-9+/=]+$/.test(v) && v.startsWith('/9j/') ? v : undefined);   // JPEG only
const avatarOf = (a) => (a && b64(a.jpeg_base64) ? clean({ jpeg_base64: a.jpeg_base64, time: isoOk(a.time) ? new Date(a.time).toISOString() : undefined,
  frame: Number.isFinite(a.frame) ? a.frame : undefined, source: a.source === 'analyst' ? 'analyst' : 'ai' }) : undefined);
function clean(o) { for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]; return o; }
// 1-on-1 or group chat: chat_type 'direct' | 'group', the group's name (160) and its members (20 distinct names of 80)
function chatFields(e) {
  const chat_type = ['direct', 'group'].includes(e.chat_type) ? e.chat_type : undefined;
  const seen = new Set();
  const participants = chat_type === 'group' ? (Array.isArray(e.participants) ? e.participants : []).map((x) => (typeof x === 'string' ? x.trim().slice(0, 80) : ''))
    .filter((x) => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase())).slice(0, 20) : [];
  return { chat_type, group: chat_type === 'group' && typeof e.group === 'string' && e.group.trim() ? e.group.trim().slice(0, 160) : undefined,
    participants: participants.length ? participants : undefined };
}
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
function sanitizeEngagement(raw) {
  const ids = new Set();
  const people = list(raw.people, 500).filter((p) => p && str(p.id, 40) && str(p.name, 120)).map((p) => {
    ids.add(p.id);
    return clean({ id: p.id.slice(0, 40), name: p.name.slice(0, 120),
      identities: list(p.identities, 20).filter((i) => i && str(i.platform, 100) && str(i.display_name, 120)).map((i) => clean({
        platform: i.platform.slice(0, 100), display_name: i.display_name.slice(0, 120), handle: str(i.handle, 120), profile_url: httpOk(i.profile_url),
        avatar: avatarOf(i.avatar), avatar_candidates: list(i.avatar_candidates, 4).map(avatarOf).filter(Boolean),
        avatar_removed: i.avatar_removed === true || undefined })),
      merged_by: ['name', 'analyst'].includes(p.merged_by) ? p.merged_by : null,
      suggested_matches: list(p.suggested_matches, 10).filter((m) => m && str(m.person, 40)).map((m) => clean({ person: m.person.slice(0, 40), reason: str(m.reason, 200) ?? '', confidence: num01(m.confidence) })) });
  });
  for (const p of people) p.suggested_matches = p.suggested_matches.filter((m) => ids.has(m.person));
  const engagements = list(raw.engagements, 5000).filter((e) => e && isoOk(e.time) && KINDS.has(e.kind) && str(e.platform, 100)).map((e) => clean({
    id: str(e.id, 40), time: new Date(e.time).toISOString(), platform: e.platform.slice(0, 100),
    platform_kind: ['social', 'messaging', 'work_chat', 'email', 'forum', 'other'].includes(e.platform_kind) ? e.platform_kind : undefined,
    kind: e.kind, person: ids.has(e.person) ? e.person : undefined, text: str(e.text, 2000), url: httpOk(e.url), thread: str(e.thread, 160), ...chatFields(e),
    source: ['ai_live', 'ai_final', 'analyst'].includes(e.source) ? e.source : undefined, confidence: num01(e.confidence),
    actions: Array.isArray(e.actions) ? e.actions.filter(Number.isInteger).slice(0, 5) : undefined, frame: Number.isFinite(e.frame) ? e.frame : undefined }));
  const platforms = list(raw.platforms, 500).filter((p) => p && str(p.key, 100)).map((p) => clean({ key: p.key.slice(0, 100), name: str(p.name, 60) ?? p.key.slice(0, 60),
    social: p.social === true, source: p.source === 'analyst' ? 'analyst' : 'ai' }));
  const sm = raw.summary && typeof raw.summary === 'object' && str(raw.summary.text, 1200) != null ? clean({
    text: raw.summary.text.slice(0, 1200), bullets: list(raw.summary.bullets, 8).filter((b) => b && str(b.text, 300)).map((b) => clean({ time: isoOk(b.time) ? new Date(b.time).toISOString() : undefined, text: b.text.slice(0, 300) })),
    engagements: str(raw.summary.engagements, 1000) ?? '', model: str(raw.summary.model, 200) ?? '', generated_at: isoOk(raw.summary.generated_at) ? new Date(raw.summary.generated_at).toISOString() : undefined }) : null;
  const decisions = engageOf(raw.engage, ids);            // the analyst's decisions (dismissed pairs must still be people here)
  return { ...(people.length ? { people } : {}), ...(engagements.length ? { engagements } : {}), ...(platforms.length ? { platforms } : {}), ...(sm ? { summary: sm } : {}),
    ...(decisions ? { engage: decisions } : {}) };
}
