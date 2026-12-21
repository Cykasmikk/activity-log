// One client for every AI call Activity Log makes (Ask AI, engagements, summaries, reading the
// screen, finding profile pictures), in every flavour. Speaks the OpenAI chat-completions protocol:
// LiteLLM in production (vLLM behind it), vLLM directly, or Ollama's /v1 for testing.
// Plain fetch, so it runs in Node, in the extension's service worker and in a page.
//
//   const ai = createAiClient({ baseUrl, apiKey, model, visionModel })
//   await ai.chat(messages, { tools, json, vision, timeoutMs })   → OpenAI response object
//   await ai.json(system, content, { vision })                    → parsed JSON object
//   await ai.check()                                              → { up, hasModel, hasVision, models, error }
//   await ai.listModels()                                         → { up, models, error }   (no model needed)

export const AI_DEFAULTS = { baseUrl: '', apiKey: '', model: '', visionModel: '', local: true };

// What the UI may see of the settings: never the key itself.
export const publicAi = (c) => ({ baseUrl: c.baseUrl ?? '', model: c.model ?? '', visionModel: c.visionModel ?? '', local: c.local !== false, hasKey: !!c.apiKey });

// Settings sent by the UI: validated; an absent apiKey keeps the stored one.
export function mergeAiSettings(cur, b) {
  const s = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const out = { ...AI_DEFAULTS, ...cur };
  if ('baseUrl' in b) {
    const u = s(b.baseUrl, 300).replace(/\/+$/, '');
    if (u && !/^https?:\/\/[^\s]+$/i.test(u)) throw Object.assign(new Error('The address must start with http:// or https://'), { status: 400 });
    out.baseUrl = u;
  }
  if ('model' in b) out.model = s(b.model, 200);
  if ('visionModel' in b) out.visionModel = s(b.visionModel, 200);
  if ('apiKey' in b && b.apiKey !== null) out.apiKey = s(b.apiKey, 500);
  if ('local' in b) out.local = b.local !== false;
  if (out.baseUrl && !out.model) throw Object.assign(new Error('Enter the model name too.'), { status: 400 });
  return out;
}

export const aiConfigured = (c) => !!(c?.baseUrl && c?.model);

// Model ids from a GET /models answer (OpenAI shape { data: [{ id }] }; Ollama's { models: [{ name }] } too):
// strings only, trimmed, no control characters, at most 200 characters each, de-duplicated, sorted, at most 200.
export const MAX_MODELS = 200;
export function modelIds(body) {
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  const ids = new Set();
  for (const m of list) {
    const id = typeof m === 'string' ? m : m?.id ?? m?.name ?? m?.model;
    if (typeof id !== 'string') continue;
    const t = id.trim();
    if (t && t.length <= 200 && !/[\u0000-\u001f\u007f]/.test(t)) ids.add(t);
    if (ids.size >= MAX_MODELS * 5) break;                    // don't walk an absurd list
  }
  return [...ids].sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' })).slice(0, MAX_MODELS);
}

// What a person is shown when an AI call fails: a fixed text chosen by the error's code, never the error's own message
// (that can carry the model's error body, a host or a database error). The detail goes to the log instead.
const ERROR_TEXT = Object.freeze({
  ai_off: 'Can’t reach the AI model, or it took too long to answer. Try again in a moment.',
  ai_auth: 'The AI model refused the API key. Check it in Settings › AI model.',
  ai_blocked: 'The AI model’s address is outside this deployment’s allowed AI endpoints, or it redirects to another address.',
  ai_error: 'The AI model couldn’t answer this time. Try again; if it keeps failing, ask your administrator to check the AI model.',
  ai_none: 'Connect an AI model in Settings first.',
  internal: 'Something went wrong while answering. Try again.',
});
export const AI_ERROR_CODES = Object.freeze(Object.keys(ERROR_TEXT));
export const aiErrorCode = (e) => (e?.code && Object.hasOwn(ERROR_TEXT, e.code) ? e.code : e?.status === 409 ? 'ai_none' : 'internal');
export const aiErrorText = (code) => ERROR_TEXT[code] ?? ERROR_TEXT.internal;

// Trace headers a service mesh (Istio/Envoy, OpenTelemetry) needs propagated; nothing else may be passed this way.
const TRACE_HEADER = /^(x-request-id|traceparent|tracestate|baggage|b3|x-b3-(traceid|spanid|parentspanid|sampled|flags)|x-ot-span-context)$/i;
export const RETRY_STATUS = Object.freeze([429, 502, 503, 504]);
export function traceOnly(h) {
  const out = {};
  for (const [k, v] of Object.entries(h ?? {})) if (TRACE_HEADER.test(k) && typeof v === 'string' && v.length <= 512 && !/[\r\n\0]/.test(v)) out[k.toLowerCase()] = v;
  return out;
}

// Options beyond the saved settings (all optional):
//   traceHeaders  object, or function returning one: trace headers sent with every call (allow-listed names only)
//   validateUrl   (url) => boolean: refuse to call an address the deployment's egress policy doesn't allow
//   retries       extra tries on 429/502/503/504 (default 2, at most 2); never on any other answer
//   retryBaseMs   first back-off (default 500 ms, doubled each try, plus jitter); Retry-After honoured up to 10 s
export function createAiClient({ baseUrl, apiKey = '', model = '', visionModel = '', traceHeaders = null, validateUrl = null, retries = 2, retryBaseMs = 500 }) {
  const root = baseUrl.replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) };
  const where = (() => { try { return new URL(root).host; } catch { return root; } })();
  const vModel = visionModel || model;
  const maxRetries = Math.max(0, Math.min(2, Math.floor(Number(retries)) || 0));
  const allowed = () => { try { return !validateUrl || validateUrl(root) === true; } catch { return false; } };
  const blocked = () => Object.assign(new Error(`The AI model at ${where} is outside this deployment’s allowed AI endpoints.`), { code: 'ai_blocked' });
  // A redirect is never followed: it would lead (with the prompt, and the key on the same host) to an address
  // validateUrl never saw. redirect: 'manual' answers it as is in Node and as an opaque answer in a browser.
  const redirected = (r) => r.type === 'opaqueredirect' || [301, 302, 303, 307, 308].includes(r.status);
  const cancelled = () => Object.assign(new Error('The AI call was cancelled.'), { code: 'aborted' });
  const withTrace = (extra) => ({ ...traceOnly(typeof traceHeaders === 'function' ? traceHeaders() : traceHeaders), ...traceOnly(extra), ...headers });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  function backoff(attempt, retryAfter) {
    const s = retryAfter == null || retryAfter === '' ? NaN : Number(retryAfter);
    if (Number.isFinite(s) && s >= 0) return Math.min(s * 1000, 10_000);
    const base = retryBaseMs * 2 ** attempt;
    return Math.min(base + Math.random() * base, 10_000);
  }

  // Structured jobs (reading the screen, finding engagements) don't need the model to "think" first:
  // ask for no reasoning, and stop asking if the endpoint doesn't accept the parameter.
  let noThink = true;
  // signal (optional): the caller's AbortSignal (e.g. the person closed Ask AI): the call stops at once, code 'aborted'
  async function chat(messages, { tools = null, json = false, vision = false, timeoutMs = 180_000, temperature = 0.2, fast = false, traceHeaders: callTrace = null, signal: outer = null } = {}) {
    if (!allowed()) throw blocked();
    if (outer?.aborted) throw cancelled();
    let r;
    try {
      const deadline = AbortSignal.timeout(timeoutMs);             // one deadline across retries
      const signal = outer ? AbortSignal.any([deadline, outer]) : deadline;
      const hdrs = withTrace(callTrace);
      const post = (quick) => fetch(`${root}/chat/completions`, { method: 'POST', headers: hdrs, signal, redirect: 'manual',
        body: JSON.stringify({ model: vision ? vModel : model, messages, temperature, stream: false, ...(quick ? { reasoning_effort: 'none' } : {}),
          ...(tools ? { tools, tool_choice: 'auto' } : {}), ...(json ? { response_format: { type: 'json_object' } } : {}) }) });
      const send = async (quick) => {                              // transient overload (429/502/503/504): back off and retry
        for (let attempt = 0; ; attempt++) {
          const res = await post(quick);
          if (!RETRY_STATUS.includes(res.status) || attempt >= maxRetries) return res;
          await res.body?.cancel().catch(() => {});
          await wait(backoff(attempt, res.headers.get('retry-after')));
        }
      };
      r = await send(fast && noThink);
      if (fast && noThink && r.status === 400 && /reasoning/i.test(await r.clone().text())) { noThink = false; r = await send(false); }
    } catch (e) {
      if (outer?.aborted) throw cancelled();
      throw Object.assign(new Error(e.name === 'TimeoutError' ? 'The AI model took too long to answer.' : `Can’t reach the AI model at ${where}.`), { code: 'ai_off' });
    }
    if (redirected(r)) {
      await r.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`The AI model at ${where} answered with a redirect, which is never followed.`), { code: 'ai_blocked', upstreamStatus: r.status });
    }
    if (!r.ok) {
      // the model's own error body is kept apart (`detail`, for the log), never in the message
      const body = (await r.text().catch(() => '')).slice(0, 300);
      throw Object.assign(new Error(r.status === 401 || r.status === 403 ? 'The AI model refused the API key.'
        : r.status === 404 && /model/i.test(body) ? `The AI model “${vision ? vModel : model}” isn’t available there.` : `The AI model answered ${r.status}.`),
      { code: r.status === 401 || r.status === 403 ? 'ai_auth' : 'ai_error', upstreamStatus: r.status, detail: body });
    }
    // reading the body can still time out (same deadline), and a 200 can be an HTML error page from a proxy
    let text;
    try { text = await r.text(); } catch (e) {
      if (outer?.aborted) throw cancelled();
      throw Object.assign(new Error(e.name === 'TimeoutError' || e.name === 'AbortError' ? 'The AI model took too long to answer.' : `Can’t reach the AI model at ${where}.`), { code: 'ai_off' });
    }
    try { return JSON.parse(text); } catch { throw Object.assign(new Error('The AI model’s answer wasn’t valid JSON (is the address an OpenAI-compatible endpoint?).'), { code: 'ai_error' }); }
  }

  // Ask for a JSON object; tolerant of models that wrap it in text or <think> blocks.
  async function json(system, content, { vision = false, timeoutMs = 180_000, traceHeaders: callTrace = null } = {}) {
    const j = await chat([{ role: 'system', content: system }, { role: 'user', content }], { json: true, vision, timeoutMs, temperature: 0, fast: true, traceHeaders: callTrace });
    const raw = String(j.choices?.[0]?.message?.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '');
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) throw Object.assign(new Error('The AI model’s reply wasn’t JSON.'), { code: 'ai_error' });
    try { return JSON.parse(m[0]); } catch { throw Object.assign(new Error('The AI model’s reply wasn’t valid JSON.'), { code: 'ai_error' }); }
  }

  // Which models does the endpoint offer? (GET /models: LiteLLM, vLLM and Ollama all have it.) Needs no model.
  async function listModels({ timeoutMs = 4000 } = {}) {
    if (!allowed()) return { up: false, models: [], error: 'not an allowed AI endpoint' };
    try {
      const r = await fetch(`${root}/models`, { headers: withTrace(), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      if (redirected(r)) { await r.body?.cancel().catch(() => {}); return { up: false, models: [], error: 'redirects to another address (not followed)' }; }
      if (!r.ok) { await r.body?.cancel().catch(() => {}); return { up: false, models: [], error: r.status === 401 || r.status === 403 ? 'API key refused' : `HTTP ${r.status}` }; }
      return { up: true, models: modelIds(await r.json().catch(() => null)) };
    } catch { return { up: false, models: [], error: 'not answering' }; }
  }
  // Is the endpoint answering, and does it have the chosen models? (an empty list means "can't tell": accepted)
  async function check() {
    const l = await listModels({ timeoutMs: 2500 });
    if (!l.up) return { up: false, error: l.error, models: [] };
    const ids = l.models;
    return { up: true, hasModel: !ids.length || ids.includes(model), hasVision: !visionModel || !ids.length || ids.includes(visionModel), models: ids };
  }

  return { chat, json, check, listModels, model, visionModel: vModel, where };
}
