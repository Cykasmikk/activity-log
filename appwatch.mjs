// Claude desktop watcher. screenpipe records Claude's clicks and focus but takes no screenshots
// of it (verified 2026-12-04), and its window title is always "Claude", so chat switches and
// replies were invisible. watch-claude.ps1 reads the chat through Windows UI Automation; this
// turns its snapshots into feed events:
//   window_focus  window "<chat> - Claude"          -> "Viewed '<chat>'"
//   ai_message    role user | assistant, text       -> "Sent to Claude: '…'" / "Claude replied: '…'"
// Only messages that appear (or keep streaming) while it watches are recorded: opening a chat
// records the chat, not its whole history.
// Events are kept in app-events/YYYY-MM-DD.jsonl (append-only; the last line per id wins).
import { spawn } from 'node:child_process';
import { appendFile, readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_TEXT = 8000;
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 10);
const dayOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// "Claude responded: Thanks.\nThanks. Here's where…\n…\nShow message actions for …" -> { role, text }
export function parseMessage(raw) {
  const lines = String(raw ?? '').replace(/￼/g, '').split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!lines.length) return null;
  const m = lines[0].match(/^(You said|Claude responded):\s*(.*)$/);
  if (!m) return null;
  const role = m[1] === 'You said' ? 'user' : 'assistant';
  const lead = m[2];
  let body = lines.slice(1).filter((l) => !/^Show message actions\b/i.test(l) && l.length > 1);
  // the body proper starts where the lead sentence is repeated; lines before it are tool/status chips
  const at = lead ? body.findIndex((l) => l.startsWith(lead.slice(0, 60))) : -1;
  if (at >= 0) body = body.slice(at);
  // drop a line that only repeats the start of the next one ("Thanks." then "Thanks. Here's…")
  body = body.filter((l, i) => !(i + 1 < body.length && body[i + 1].startsWith(l) && body[i + 1] !== l));
  const text = (body.length ? body.join('\n') : lead).slice(0, MAX_TEXT);
  return text ? { role, text } : null;
}

export function createClaudeWatcher({ dir, script, log = console.error }) {
  let child = null, buf = '';
  const seen = new Map();           // chat -> highest message number seen at baseline/after
  const msgs = new Map();           // event id -> event (current day cache, for streaming updates)
  let lastChat = null;

  async function persist(ev) {
    await mkdir(dir, { recursive: true });
    await appendFile(path.join(dir, `${dayOf(new Date(ev.time))}.jsonl`), JSON.stringify(ev) + '\n');
  }

  async function onSnapshot(s) {
    if (!s.running || !s.chat) return;
    const now = new Date().toISOString();
    const chat = s.chat.slice(0, 200);
    if (chat !== lastChat) {
      lastChat = chat;
      await persist({ id: `cw-${hash(chat + now)}`, kind: 'input', time: now, app: 'claude.exe', window: `${chat} - Claude`, action: 'window_focus', source: 'claude-watch' });
    }
    const list = (s.messages ?? []).map((m) => ({ n: m.n, ...parseMessage(m.raw) })).filter((m) => m.role);
    if (!seen.has(chat)) {          // first look at this chat: baseline, record nothing
      seen.set(chat, Math.max(0, ...list.map((m) => m.n)));
      return;
    }
    const base = seen.get(chat);
    for (const m of list) {
      if (m.n <= base) continue;
      const id = `cm-${hash(chat)}-${m.n}`;
      const prev = msgs.get(id);
      if (prev && prev.text === m.text) continue;      // unchanged
      const ev = { id, kind: 'input', time: prev?.time ?? now, updated: now, app: 'claude.exe', window: `${chat} - Claude`,
        action: 'ai_message', role: m.role, text: m.text, source: 'claude-watch' };
      msgs.set(id, ev);
      await persist(ev);
    }
  }

  function start() {
    if (child) return;
    buf = '';
    child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-ParentPid', String(process.pid)], { windowsHide: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let s; try { s = JSON.parse(line); } catch { continue; }
        onSnapshot(s).catch((e) => log('claude watch:', e.message));
      }
    });
    child.stderr.on('data', (d) => log('claude watch:', String(d).trim().slice(0, 300)));
    child.on('exit', () => { child = null; });
    child.on('error', (e) => { log('claude watch:', e.message); child = null; });
  }
  function stop() {
    if (child) { child.kill(); child = null; }
    seen.clear(); msgs.clear(); lastChat = null;    // next recording re-baselines
  }

  // events in [start, end] (ISO), newest first
  async function events(start, end) {
    const s = Date.parse(start), e = Date.parse(end);
    const byId = new Map();
    for (let d = new Date(s - 864e5); d.getTime() <= e + 864e5; d = new Date(d.getTime() + 864e5)) {
      let txt; try { txt = await readFile(path.join(dir, `${dayOf(d)}.jsonl`), 'utf8'); } catch { continue; }
      for (const l of txt.split('\n')) { if (!l) continue; try { const ev = JSON.parse(l); byId.set(ev.id, ev); } catch {} }
    }
    return [...byId.values()].filter((ev) => { const t = Date.parse(ev.time); return t >= s && t <= e; })
      .sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  }
  return { start, stop, events, running: () => !!child, _onSnapshot: onSnapshot };
}
