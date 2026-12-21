// A stand-in for an OpenAI-compatible model server (LiteLLM / vLLM / Ollama /v1), for tests:
// answers each Activity Log prompt with fixed, plausible JSON so the flows can be checked
// without a GPU. Recognises the prompt by its first words.
import http from 'node:http';

export function fakeAnswer(system, user) {
  const text = typeof user === 'string' ? user : (user ?? []).filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  if (/^Classify each app or website/.test(system)) {
    const keys = [...text.matchAll(/key: (\S+)/g)].map((m) => m[1]);
    return { platforms: keys.map((k) => ({ key: k, name: k.replace(/^(app|title):/, '').replace(/\.(com|com\.au|net|org)$/, '').replace(/^./, (c) => c.toUpperCase()),
      social: /facebook|linkedin|outlook|messenger|slack|reddit/.test(k),
      kind: /outlook/.test(k) ? 'email' : /messenger/.test(k) ? 'messaging' : /slack/.test(k) ? 'work_chat' : /reddit/.test(k) ? 'forum' : /facebook|linkedin/.test(k) ? 'social' : 'other' })) };
  }
  if (/^You read an analyst's activity log/.test(system)) {
    const out = [];
    for (const line of text.split('\n')) {
      const m = line.match(/^(\S+) \[(\S+)\] [^:]*: (.*)$/);
      if (!m) continue;
      const [, time, platform, what] = m;
      const typed = what.match(/^Typed '(.*?)'.* and pressed Enter/);
      if (platform === 'facebook.com' && typed) out.push({ time, platform, kind: 'message_sent', person: 'Bob Smith', text: typed[1], confidence: 0.9 });
      if (platform === 'linkedin.com' && /Viewed 'Bob Smith \| LinkedIn'/.test(what)) out.push({ time, platform, kind: 'profile_view', person: 'Bob Smith', profile_url: 'https://www.linkedin.com/in/bob-smith-sec', confidence: 0.9 });
      if (platform === 'linkedin.com' && /Clicked 'Connect'/.test(what)) out.push({ time, platform, kind: 'connect', person: 'Bob Smith', confidence: 0.8 });
      if (platform === 'linkedin.com' && /Clicked 'Post'/.test(what)) out.push({ time, platform, kind: 'post', text: 'Great talk on incident response today', confidence: 0.9 });
      if (platform === 'app:outlook' && /Clicked 'Send'/.test(what)) out.push({ time, platform, kind: 'message_sent', person: 'Alice', text: 'Hi Alice, closing CASE-48213 as benign.', confidence: 0.9 });
      if (platform === 'linkedin.com' && /Viewed 'Alice Nguyen \| LinkedIn'/.test(what)) out.push({ time, platform, kind: 'profile_view', person: 'Alice Nguyen', confidence: 0.9 });
    }
    return { engagements: out };
  }
  if (/^These are people one analyst engaged with/.test(system)) {
    const ids = Object.fromEntries([...text.matchAll(/^(\S+): ([^—]+?) —/gm)].map((m) => [m[2].trim(), m[1]]));
    return { matches: ids.Alice && ids['Alice Nguyen'] ? [{ a: ids.Alice, b: ids['Alice Nguyen'], reason: 'Same first name, same case', confidence: 0.6 }] : [] };
  }
  if (/^Write a short, plain summary/.test(system)) {
    return { text: 'Messaged Bob Smith on Facebook about a case, connected with him on LinkedIn, posted once and emailed Alice to close the case.',
      bullets: [{ time: '2026-12-10T01:01:10.000Z', text: 'Messaged Bob Smith on Facebook' }, { time: '2026-12-10T01:31:40.000Z', text: 'Emailed Alice to close CASE-48213' }] };
  }
  if (/^This is a screenshot from/.test(system)) return { avatars: [] };
  return {};
}

// look: optional (n, system) => answer for the screen reader's n-th look (1-based; vision prompt "You watch screenshots"),
// to script what a vision model sees; without it a look answers {} (nothing seen).
// ask: optional async (n, body) => { delayMs?, status?, body? } for the n-th Ask AI request (one with tools): wait delayMs,
// then answer status (default 200) with body (default: the usual answer). `asked.n` counts those requests as they arrive,
// `asked.aborted` the ones the client gave up on before the answer.
export function startFakeAi(port = 0, { look = null, ask = null } = {}) {
  let looks = 0;
  const asked = { n: 0, aborted: 0 };
  const calls = [], requests = [];          // requests: every chat request's system prompt and user content (first 500)
  const server = http.createServer(async (req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/v1/models') return send(200, { object: 'list', data: ['fake-model', 'fake-vision', 'qwen3:8b', 'llama-3.3-70b-instruct'].map((id) => ({ id, object: 'model' })) });
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let b = ''; for await (const c of req) b += c;
      const j = JSON.parse(b), sys = j.messages.find((m) => m.role === 'system')?.content ?? '', user = j.messages.find((m) => m.role === 'user')?.content;
      calls.push(sys.slice(0, 40));
      if (requests.length < 500) requests.push({ system: sys, user: typeof user === 'string' ? user : JSON.stringify(user ?? null), tools: !!j.tools });
      if (j.tools && ask) {
        const a = (await ask(++asked.n, j)) ?? {};
        let gone = false;
        res.on('close', () => { if (!res.writableFinished) { gone = true; asked.aborted++; } });
        if (a.delayMs) await new Promise((r) => setTimeout(r, a.delayMs));
        if (gone) return;
        return send(a.status ?? 200, a.body ?? { choices: [{ message: { role: 'assistant', content: 'You messaged Bob Smith.' } }] });
      }
      if (j.tools) return send(200, { choices: [{ message: { role: 'assistant', content: 'You messaged Bob Smith.' } }] });   // Ask AI
      if (look && /^You watch screenshots/.test(sys)) return send(200, { choices: [{ message: { role: 'assistant', content: JSON.stringify(look(++looks, sys) ?? {}) } }] });
      return send(200, { choices: [{ message: { role: 'assistant', content: JSON.stringify(fakeAnswer(sys, user)) } }] });
    }
    send(404, { error: 'not found' });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}/v1`, calls, requests, asked, close: () => server.close() })));
}
