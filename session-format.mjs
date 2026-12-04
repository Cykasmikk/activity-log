// Activity Log session format: pure helpers shared by the Windows app (sessions.mjs), the
// browser extension and imports. No Node or browser APIs here.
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
  let day = null;
  const lines = [];
  for (const a of s.actions) {
    const d = new Date(a.time).toDateString();
    if (d !== day) { if (day) lines.push(''); lines.push(`# ${new Date(a.time).toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`); day = d; }
    lines.push(`${fmtTime(a.time)}  ${(a.app ?? '').padEnd(14).slice(0, 14)}  ${a.summary}`);
  }
  return [...head, ...lines, ''].join('\r\n');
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
      entered: a.entered === true || undefined, exact: a.exact === true || undefined,
      vm: a.vm && typeof a.vm === 'object' ? { kind: str(a.vm.kind, 40), name: str(a.vm.name, 120) ?? null } : undefined, summary: a.summary.slice(0, 2500) };
    for (const k of Object.keys(x)) if (x[k] === undefined) delete x[k];
    actions.push(x);
  }
  actions.sort((p, q) => Date.parse(p.time) - Date.parse(q.time));
  const only = Array.isArray(raw.scope?.only_apps) ? raw.scope.only_apps.map((x) => str(x, 120)).filter(Boolean).slice(0, 30) : [];
  return {
    format: FORMAT, version: 1, name: cleanName(raw.name),
    started_at: new Date(raw.started_at).toISOString(), ended_at: isoOk(raw.ended_at) ? new Date(raw.ended_at).toISOString() : null,
    scope: only.length ? { only_apps: only } : 'all apps', typing: raw.typing === true, actions,
  };
}
