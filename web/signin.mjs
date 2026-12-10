// The web container's own sign-in screen (oidc and basic modes): one self-contained HTML page with
// inline styles in the app's metallic look (dark, or light via prefers-color-scheme). No script, no
// external files, so it renders under the strictest CSP. Every value placed in it is HTML-escaped.
//
//   renderSignin({ mode, region, returnTo, state, csrf })  → HTML string
//     mode     'oidc' | 'basic' | 'proxy'
//     state    'start' | 'signed_out' | 'unavailable' | 'forbidden' | 'refused' | 'expired' | 'failed'
//              | 'wrong_password' | 'too_many'
//     returnTo same-site path to come back to (already checked with safeReturn)
//     csrf     basic mode: the token for the password form
//   SIGNIN_CSP  the Content-Security-Policy this page is served with

export const SIGNIN_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// What each state says. kind: 'ok' (green), 'bad' (red), 'warn' (amber); null = no banner.
const STATES = {
  start: null,
  signed_out: { kind: 'ok', title: 'You have been signed out', text: 'Your Activity Log session has ended. Sign in again whenever you’re ready.' },
  unavailable: { kind: 'warn', title: 'Sign-in is starting up', text: 'Activity Log can’t reach the sign-in service yet. This usually takes a few seconds; try again shortly.' },
  forbidden: { kind: 'bad', title: 'Your account isn’t authorized', text: 'Your account is not in an authorized group for Activity Log. Ask your administrator for access, or sign in with another account.' },
  refused: { kind: 'bad', title: 'Sign-in was cancelled', text: 'The sign-in service didn’t complete the sign-in. Try again.' },
  expired: { kind: 'warn', title: 'That sign-in attempt expired', text: 'It took too long or was started in another window. Try again.' },
  failed: { kind: 'bad', title: 'Sign-in didn’t work', text: 'Activity Log couldn’t confirm your sign-in with the sign-in service. Try again; if it keeps happening, tell your administrator.' },
  wrong_password: { kind: 'bad', title: 'Wrong password', text: 'Check the password and try again.' },
  too_many: { kind: 'bad', title: 'Too many attempts', text: 'Wait a few minutes before trying again.' },
};
export const SIGNIN_STATES = Object.freeze(Object.keys(STATES));

const ICON = {
  ok: '<path d="M5 12.5l4.2 4.2L19 7"/>',
  bad: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/>',
  warn: '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h.01"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
};
const svg = (k, cls = 'ic') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICON[k]}</svg>`;

export function renderSignin({ mode = 'oidc', region = 'local', returnTo = '/', state = 'start', csrf = '' } = {}) {
  const st = Object.hasOwn(STATES, state) ? STATES[state] : null;
  const ret = encodeURIComponent(returnTo || '/');
  const banner = st ? `<div class="banner ${st.kind}" role="${st.kind === 'ok' ? 'status' : 'alert'}">${svg(st.kind)}<div><b>${esc(st.title)}</b><span>${esc(st.text)}</span></div></div>` : '';
  let action;
  if (mode === 'basic') {
    action = state === 'too_many' ? '' : `<form class="form" method="post" action="/auth/login" autocomplete="on">
      <input type="hidden" name="csrf" value="${esc(csrf)}">
      <input type="hidden" name="return" value="${esc(returnTo || '/')}">
      <input type="text" name="username" value="activity-log" autocomplete="username" hidden>
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required autofocus autocomplete="current-password" maxlength="1024"${state === 'wrong_password' ? ' aria-invalid="true" aria-describedby="err"' : ''}>
      <button class="cta" type="submit">${svg('lock')}<span>Sign in</span></button>
    </form>`;
  } else if (mode === 'oidc') {
    const label = state === 'forbidden' ? 'Try another account' : state === 'signed_out' ? 'Sign in again' : state === 'start' ? 'Sign in with PingIdentity SSO' : 'Try again';
    action = `<a class="cta" href="/auth/login?return=${ret}${state === 'forbidden' ? '&amp;prompt=login' : ''}">${svg('lock')}<span>${esc(label)}</span>${svg('arrow', 'ic go')}</a>`;
  } else {
    action = '';                                              // proxy: the gateway in front of us signs people in
  }
  const lead = state === 'forbidden' ? 'You signed in, but this account can’t open Activity Log.' : mode === 'basic' ? 'Enter the password your administrator gave you.' : mode === 'oidc' ? 'Use your organisation’s single sign-on (PingIdentity).' : 'Your organisation’s gateway signs you in.';
  const title = state === 'forbidden' ? 'Access restricted' : 'Sign in to Activity Log';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="dark light">
<title>${esc(title)} · Activity Log</title>
<style>
:root { color-scheme: dark;
  --bg: #08090b; --surface: #101215; --hi: #171a1f; --well: #0b0c0f; --border: #22262e; --border-2: #333944;
  --text: #eceef2; --text-2: #aeb4bf; --text-3: #959ca8; --accent: #7ba1ff; --accent-solid: #3a6ae6; --accent-hover: #3160dc;
  --ok: #45c08a; --rec: #f0626a; --warn: #f2a93b; --rim: rgba(255,255,255,.09);
  --metal: linear-gradient(180deg, #1a1d23 0%, #121418 100%); --ambient: radial-gradient(1100px 460px at 50% -180px, rgba(150,170,205,.16), transparent 70%);
  --brushed: repeating-linear-gradient(90deg, rgba(255,255,255,.014) 0 1px, transparent 1px 3px);
  --shadow: 0 30px 80px -24px rgba(0,0,0,.8), 0 0 0 1px rgba(0,0,0,.4); --inset: inset 0 1px 2px rgba(0,0,0,.45); }
@media (prefers-color-scheme: light) { :root { color-scheme: light;
  --bg: #e9edf2; --surface: #f9fafc; --hi: #ffffff; --well: #eef1f5; --border: #d2d8e0; --border-2: #b8c0cb;
  --text: #0e1116; --text-2: #3c4450; --text-3: #545d69; --accent: #2451cc; --accent-solid: #2f5fe0; --accent-hover: #2451cc;
  --ok: #17784a; --rec: #c42f36; --warn: #8a5000; --rim: rgba(255,255,255,.95);
  --metal: linear-gradient(180deg, #ffffff 0%, #f3f5f9 100%); --ambient: radial-gradient(1100px 460px at 50% -180px, rgba(255,255,255,.95), transparent 70%);
  --brushed: repeating-linear-gradient(90deg, rgba(255,255,255,.45) 0 1px, transparent 1px 3px);
  --shadow: 0 30px 70px -24px rgba(15,23,42,.35), 0 0 0 1px rgba(15,23,42,.06); --inset: inset 0 1px 2px rgba(15,23,42,.08); } }
* { box-sizing: border-box }
html, body { height: 100% }
body { margin: 0; display: grid; place-items: center; padding: 24px 16px; background: var(--ambient) no-repeat fixed, var(--brushed), var(--bg); color: var(--text);
  font: 14px/1.5 "Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, Inter, Roboto, "Helvetica Neue", Arial, sans-serif; -webkit-font-smoothing: antialiased }
main { width: min(420px, 100%) }
.card { padding: 32px 32px 28px; border: 1px solid var(--border-2); border-radius: 18px; background: var(--metal); box-shadow: inset 0 1px 0 var(--rim), var(--shadow) }
.brand { display: flex; align-items: center; gap: 10px; margin-bottom: 26px }
.logo { width: 30px; height: 30px; fill: none; stroke: var(--accent); stroke-width: 2; filter: drop-shadow(0 0 8px color-mix(in srgb, var(--accent) 45%, transparent)) }
.logo rect { fill: color-mix(in srgb, var(--accent) 14%, transparent); stroke: none }
.word { font-size: 16px; font-weight: 650; letter-spacing: -.015em }
.pill { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 10px; border: 1px solid var(--border-2); border-radius: 999px; background: var(--hi);
  box-shadow: inset 0 1px 0 var(--rim); color: var(--text-2); font-size: 11.5px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase }
.pill i { width: 6px; height: 6px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 6px var(--ok) }
h1 { margin: 0 0 6px; font-size: 22px; font-weight: 650; letter-spacing: -.02em; line-height: 1.2 }
.lead { margin: 0 0 22px; color: var(--text-2); font-size: 13.5px }
.banner { display: flex; gap: 10px; align-items: flex-start; margin: 0 0 20px; padding: 12px 14px; border: 1px solid; border-radius: 12px; font-size: 13px }
.banner b { display: block; margin-bottom: 2px; font-weight: 650 }
.banner span { color: var(--text-2) }
.banner .ic { flex: none; margin-top: 1px }
.banner.ok { border-color: color-mix(in srgb, var(--ok) 45%, var(--border)); background: color-mix(in srgb, var(--ok) 10%, transparent) } .banner.ok .ic { color: var(--ok) }
.banner.bad { border-color: color-mix(in srgb, var(--rec) 45%, var(--border)); background: color-mix(in srgb, var(--rec) 10%, transparent) } .banner.bad .ic { color: var(--rec) }
.banner.warn { border-color: color-mix(in srgb, var(--warn) 45%, var(--border)); background: color-mix(in srgb, var(--warn) 11%, transparent) } .banner.warn .ic { color: var(--warn) }
.ic { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round }
.cta { display: flex; align-items: center; justify-content: center; gap: 10px; width: 100%; height: 46px; padding: 0 18px; border: 1px solid color-mix(in srgb, var(--accent-solid) 78%, #000); border-radius: 12px;
  background: linear-gradient(180deg, var(--accent-solid), color-mix(in srgb, var(--accent-solid) 84%, #000)); color: #fff; font: 600 14.5px inherit; font-family: inherit; text-decoration: none; cursor: pointer;
  box-shadow: inset 0 1px 0 rgba(255,255,255,.22), 0 10px 24px -10px color-mix(in srgb, var(--accent-solid) 85%, transparent); transition: transform .12s, box-shadow .12s, background .12s }
.cta:hover { background: linear-gradient(180deg, var(--accent-hover), color-mix(in srgb, var(--accent-hover) 84%, #000)) }
.cta:active { transform: translateY(1px) }
.cta .go { margin-left: auto; opacity: .85 } .cta span { flex: none }
.cta:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px }
.form { display: grid; gap: 8px }
label { font-size: 12.5px; font-weight: 600 }
input[type=password] { height: 44px; padding: 0 14px; margin-bottom: 10px; border: 1px solid var(--border-2); border-radius: 10px; background: var(--well); box-shadow: var(--inset); color: var(--text); font: inherit; font-size: 15px }
input[type=password]:focus { border-color: var(--accent); outline: 0; box-shadow: var(--inset), 0 0 0 3px color-mix(in srgb, var(--accent) 28%, transparent) }
input[aria-invalid="true"] { border-color: var(--rec) }
.foot { display: flex; align-items: center; gap: 8px; margin-top: 22px; padding-top: 16px; border-top: 1px solid var(--border); color: var(--text-3); font-size: 12px }
.foot .ic { width: 14px; height: 14px; color: var(--ok) }
@media (prefers-reduced-motion: reduce) { .cta { transition: none } }
@media (max-width: 420px) { .card { padding: 26px 20px 22px; border-radius: 16px } h1 { font-size: 20px } }
</style>
</head>
<body>
<main>
  <section class="card" aria-labelledby="title">
    <div class="brand">
      <svg class="logo" viewBox="0 0 24 24" aria-hidden="true"><rect x="1" y="1" width="22" height="22" rx="6"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.6"/></svg>
      <span class="word">Activity Log</span>
      <span class="pill" title="Region"><i aria-hidden="true"></i>${esc(region)}</span>
    </div>
    <h1 id="title">${esc(title)}</h1>
    <p class="lead">${esc(lead)}</p>
    ${banner.replace('<div><b>', `<div id="err"><b>`)}
    ${action}
    <p class="foot">${svg('lock')}<span>${mode === 'basic' ? 'You stay signed in on this browser until you sign out or the session ends.' : 'Protected by your organisation’s PingIdentity single sign-on.'}</span></p>
  </section>
</main>
</body>
</html>
`;
}
