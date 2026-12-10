// The web container's own sign-in screen (oidc and basic modes): one self-contained HTML page with
// inline styles in Patina (Deep Teal, or Paper via prefers-color-scheme), the app's design system. No script,
// no external files and no web fonts (the font stacks fall back to installed faces), so it renders under the
// strictest CSP; its marks are inline SVG masks (data: URLs, allowed by img-src). Every value is HTML-escaped.
//
//   renderSignin({ mode, region, returnTo, state, csrf })  → HTML string
//     mode     'oidc' | 'basic' | 'proxy'
//     state    'start' | 'signed_out' | 'unavailable' | 'forbidden' | 'refused' | 'expired' | 'failed'
//              | 'wrong_password' | 'too_many'
//     returnTo same-site path to come back to (already checked with safeReturn)
//     csrf     basic mode: the token for the password form
//   SIGNIN_CSP  the Content-Security-Policy this page is served with

export const SIGNIN_CSP = "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// What each state says. kind: 'ok' (sea glass), 'bad' (oxide red), 'warn' (neutral ink); null = no banner.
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
  ok: '<path d="M4.5 12.5l5 5L20 7"/>',
  bad: '<path d="M3 3h18v14.5L17.5 21H3zM12 7v6.5M12 15.5v2"/>',
  warn: '<path d="M12 3 2 20.5h20zM12 9.5v5M12 16.5v2"/>',
  lock: '<path d="M5 11h14v7.5L16.5 21H5zM8 11V7.5a4 4 0 0 1 8 0V11"/>',
  arrow: '<path d="M4 12h15M13 6l6 6-6 6"/>',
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
<link rel="stylesheet" href="/patina-fonts.css">
<style>
:root { color-scheme: dark;
  --ground: #002424; --surface-1: #002d2d; --surface-2: #033737; --surface-3: #134040; --well: #011919; --line: #244646; --line-strong: #6a8e8e;
  --ink: #f1ebde; --ink-muted: #a9c4c2; --primary: #f1ebde; --on-primary: #012525; --seaglass: #94dbca; --on-seaglass: #012020; --seaglass-ink: #96e3d1; --seaglass-wash: #114d46;
  --danger-ink: #f4a392; --danger-wash: #54261f; --teal-300: #69bbba; --bone-100: #f3eee3;
  --shadow-emboss: inset 0 1px 0 rgba(241, 235, 222, 0.14), inset 0 -1px 0 rgba(0, 0, 0, 0.25), 0 1px 2px rgba(0, 10, 10, 0.5);
  --shadow-float: 0 14px 32px rgba(0, 8, 8, 0.55), 0 2px 6px rgba(0, 8, 8, 0.4);
  --sheen-hi: rgba(241, 235, 222, 0.14); --plate-lo: rgba(0, 10, 10, 0.3); --plate-sheen: rgba(255, 255, 255, 0.5); --plate-drop: drop-shadow(0 1px 1px rgba(0, 10, 10, 0.35));
  --mark: #f3eee3; --mark-contour: 0.09; --mark-arcs: 0.07; --pool: color-mix(in oklab, #69bbba 28%, transparent); --vignette: rgba(0, 14, 14, 0.38);
  --logo-plate: #94dbca; --logo-fold: #69bbba; --logo-crease: #012020;
  --font-display: Grenze, Georgia, "Times New Roman", serif; --font-sans: "Familjen Grotesk", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; --font-mono: "Sometype Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --pt-ease: cubic-bezier(0.2, 0.7, 0.2, 1);
  --pt-tide: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='320' height='160' viewBox='0 0 320 160'><g fill='none' stroke='%23000' stroke-width='1' stroke-linejoin='round'><polyline points='0,10.0 8,11.6 16,13.0 24,14.3 32,15.3 40,16.0 48,16.4 56,16.5 64,16.2 72,15.7 80,15.0 88,14.2 96,13.3 104,12.4 112,11.7 120,11.0 128,10.6 136,10.2 144,10.1 152,10.0 160,10.0 168,10.0 176,9.9 184,9.8 192,9.4 200,9.0 208,8.3 216,7.6 224,6.7 232,5.8 240,5.0 248,4.3 256,3.8 264,3.5 272,3.6 280,4.0 288,4.7 296,5.7 304,7.0 312,8.4 320,10.0'/><polyline points='0,38.5 8,39.4 16,39.9 24,40.0 32,39.6 40,38.9 48,37.9 56,36.7 64,35.4 72,34.0 80,32.7 88,31.4 96,30.3 104,29.4 112,28.7 120,28.1 128,27.6 136,27.2 144,26.9 152,26.5 160,26.1 168,25.5 176,25.0 184,24.3 192,23.7 200,23.1 208,22.5 216,22.2 224,22.1 232,22.2 240,22.7 248,23.6 256,24.8 264,26.3 272,28.0 280,29.9 288,31.9 296,33.9 304,35.7 312,37.3 320,38.5'/><polyline points='0,55.9 8,55.1 16,54.1 24,52.9 32,51.7 40,50.5 48,49.4 56,48.6 64,47.9 72,47.4 80,47.2 88,47.2 96,47.4 104,47.6 112,47.9 120,48.1 128,48.3 136,48.4 144,48.3 152,48.0 160,47.7 168,47.2 176,46.8 184,46.4 192,46.1 200,46.0 208,46.1 216,46.5 224,47.2 232,48.1 240,49.2 248,50.4 256,51.8 264,53.1 272,54.3 280,55.3 288,56.1 296,56.6 304,56.7 312,56.5 320,55.9'/><polyline points='0,70.0 8,69.0 16,68.2 24,67.5 32,67.1 40,66.9 48,67.0 56,67.3 64,67.7 72,68.3 80,68.9 88,69.4 96,69.9 104,70.2 112,70.3 120,70.2 128,70.0 136,69.6 144,69.1 152,68.6 160,68.1 168,67.8 176,67.6 184,67.6 192,67.9 200,68.4 208,69.1 216,70.0 224,71.0 232,72.0 240,72.9 248,73.7 256,74.3 264,74.6 272,74.7 280,74.4 288,73.9 296,73.1 304,72.2 312,71.1 320,70.0'/><polyline points='0,84.6 8,83.9 16,83.4 24,83.3 32,83.4 40,83.8 48,84.3 56,84.9 64,85.6 72,86.2 80,86.7 88,87.1 96,87.4 104,87.7 112,87.8 120,88.0 128,88.2 136,88.5 144,89.0 152,89.6 160,90.4 168,91.3 176,92.5 184,93.7 192,94.9 200,96.1 208,97.1 216,97.9 224,98.4 232,98.5 240,98.3 248,97.7 256,96.7 264,95.4 272,93.9 280,92.2 288,90.4 296,88.7 304,87.1 312,85.7 320,84.6'/><polyline points='0,101.7 8,102.3 16,103.1 24,104.1 32,105.1 40,106.1 48,107.0 56,107.8 64,108.5 72,109.0 80,109.5 88,109.9 96,110.3 104,110.7 112,111.2 120,111.7 128,112.4 136,113.3 144,114.2 152,115.2 160,116.2 168,117.1 176,117.8 184,118.4 192,118.6 200,118.5 208,118.0 216,117.1 224,115.9 232,114.4 240,112.6 248,110.7 256,108.8 264,106.9 272,105.2 280,103.7 288,102.6 296,101.8 304,101.4 312,101.4 320,101.7'/><polyline points='0,129.4 8,130.2 16,130.9 24,131.3 32,131.5 40,131.6 48,131.4 56,131.1 64,130.8 72,130.4 80,130.2 88,130.0 96,130.0 104,130.2 112,130.5 120,131.0 128,131.7 136,132.3 144,133.0 152,133.5 160,133.9 168,134.1 176,134.0 184,133.6 192,133.0 200,132.1 208,131.1 216,129.9 224,128.7 232,127.5 240,126.5 248,125.7 256,125.1 264,124.9 272,124.9 280,125.3 288,125.9 296,126.7 304,127.6 312,128.5 320,129.4'/><polyline points='0,152.4 8,152.5 16,152.4 24,152.2 32,151.8 40,151.4 48,151.1 56,150.8 64,150.6 72,150.6 80,150.8 88,151.1 96,151.5 104,152.1 112,152.6 120,153.0 128,153.3 136,153.4 144,153.3 152,152.9 160,152.3 168,151.4 176,150.4 184,149.2 192,148.1 200,146.9 208,145.9 216,145.1 224,144.6 232,144.4 240,144.5 248,144.9 256,145.6 264,146.5 272,147.5 280,148.6 288,149.7 296,150.7 304,151.5 312,152.1 320,152.4'/></g></svg>");
  --pt-arcs: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='520' height='520' viewBox='0 0 520 520'><g fill='none' stroke='%23000' stroke-width='1'><circle cx='520' cy='0' r='90'/><circle cx='520' cy='0' r='118'/><circle cx='520' cy='0' r='150'/><circle cx='520' cy='0' r='176'/><circle cx='520' cy='0' r='210'/><circle cx='520' cy='0' r='236'/><circle cx='520' cy='0' r='270'/><circle cx='520' cy='0' r='300'/><circle cx='520' cy='0' r='338'/><circle cx='520' cy='0' r='372'/><circle cx='520' cy='0' r='410'/><circle cx='520' cy='0' r='446'/></g></svg>");
  --pt-hatch: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='8' height='8' viewBox='0 0 8 8'><path d='M-2 10L10 -2M-2 2L2 -2M6 10L10 6' stroke='%23000' stroke-width='1'/></svg>"); }
@media (prefers-color-scheme: light) { :root { color-scheme: light;
  --ground: #f4f0e7; --surface-1: #fdfaf4; --surface-2: #ece7de; --surface-3: #fffdfa; --well: #e8e2d7; --line: #d9d4c9; --line-strong: #6c8686;
  --ink: #022828; --ink-muted: #3a5c5c; --primary: #013e3e; --on-primary: #f9f5ec; --seaglass: #83cfbe; --on-seaglass: #012020; --seaglass-ink: #005a52; --seaglass-wash: #c3e7df;
  --danger-ink: #9a3322; --danger-wash: #fbe1dc;
  --shadow-emboss: inset 0 1px 0 rgba(255, 255, 255, 0.55), inset 0 -1px 0 rgba(2, 40, 40, 0.12), 0 1px 2px rgba(2, 40, 40, 0.18);
  --shadow-float: 0 14px 32px rgba(2, 40, 40, 0.16), 0 2px 6px rgba(2, 40, 40, 0.1);
  --sheen-hi: rgba(255, 255, 255, 0.22); --plate-lo: rgba(2, 40, 40, 0.25); --plate-sheen: rgba(255, 255, 255, 0.16); --plate-drop: drop-shadow(0 1px 1px rgba(2, 40, 40, 0.25));
  --mark: #014747; --mark-contour: 0.1; --mark-arcs: 0.08; --pool: color-mix(in oklab, #69bbba 16%, transparent); --vignette: rgba(2, 40, 40, 0.06);
  --logo-plate: #013e3e; --logo-fold: #3b9d9d; --logo-crease: #f9f5ec; } }
* { box-sizing: border-box }
html, body { height: 100% }
body { position: relative; margin: 0; display: grid; place-items: center; padding: 24px 16px; overflow-x: hidden; background: var(--ground); color: var(--ink);
  font: 14px/1.5 var(--font-sans); font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased }
/* the backdrop: one soft pool of light, contour lines rising from the lower left, arcs ringing the top right */
.bd { position: fixed; inset: 0; z-index: 0; pointer-events: none; overflow: hidden;
  background: radial-gradient(ellipse 100% 100% at 55% 35%, transparent 55%, var(--vignette)), radial-gradient(45% 55% at 62% 32%, var(--pool), transparent 70%) }
.bd i { position: absolute; background: var(--mark) }
.bd .contour { left: 0; bottom: 0; width: 70%; height: 75%; opacity: var(--mark-contour);
  -webkit-mask: var(--pt-tide) 0 100% / 560px 280px, radial-gradient(circle at 0% 100%, #000, transparent 70%); -webkit-mask-composite: source-in;
  mask: var(--pt-tide) 0 100% / 560px 280px, radial-gradient(circle at 0% 100%, #000, transparent 70%); mask-composite: intersect }
.bd .arcs { top: -40px; right: -40px; width: 520px; height: 520px; opacity: var(--mark-arcs);
  -webkit-mask: var(--pt-arcs) 0 0 / 100% 100%, radial-gradient(circle at 100% 0%, #000 20%, transparent 72%); -webkit-mask-composite: source-in;
  mask: var(--pt-arcs) 0 0 / 100% 100%, radial-gradient(circle at 100% 0%, #000 20%, transparent 72%); mask-composite: intersect }
main { position: relative; z-index: 1; width: min(430px, 100%) }
/* the card: a raised container with crisp 16px corners, lifted off the page; a patch of hatch in its top left */
.card { position: relative; isolation: isolate; padding: 32px 32px 26px; border-radius: 16px; background: var(--surface-1); box-shadow: var(--shadow-emboss), inset 0 0 0 1px var(--line), var(--shadow-float) }
.card::before { content: ""; position: absolute; top: 0; left: 0; width: 120px; height: 90px; z-index: -1; border-top-left-radius: 16px; background: var(--ink); opacity: .09; pointer-events: none;
  -webkit-mask: var(--pt-hatch) 0 0 / 8px 8px, radial-gradient(circle at 0% 0%, #000, transparent 70%); -webkit-mask-composite: source-in;
  mask: var(--pt-hatch) 0 0 / 8px 8px, radial-gradient(circle at 0% 0%, #000, transparent 70%); mask-composite: intersect }
.brand { display: flex; align-items: center; gap: 10px; margin-bottom: 28px }
.logo { width: 32px; height: 32px; flex: none; filter: var(--plate-drop) }
.logo .plate { fill: var(--logo-plate) } .logo .fold { fill: var(--logo-fold) }
.logo .crease { fill: none; stroke: var(--logo-crease); stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; opacity: .6 }
.word { font: 500 24px/1 var(--font-display); letter-spacing: 0 }
/* the region: a small cut tag, never a pill */
.region { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 10px 0 8px; border-radius: 2px 2px 0 2px;
  background: linear-gradient(315deg, transparent 4.2px, color-mix(in oklab, var(--ink) 9%, var(--surface-1)) 4.2px); color: var(--ink); font: 500 12px/1 var(--font-mono); letter-spacing: .04em }
.region i { width: 6px; height: 6px; border-radius: 1px; background: var(--seaglass-ink) }
h1 { margin: 0 0 8px; font: 500 34px/1.08 var(--font-display); letter-spacing: -.005em }
.lead { margin: 0 0 22px; color: var(--ink-muted); font-size: 14px }
/* banners: a wash with a 2px rule along the floor; sea glass for good news, oxide red for refusals */
.banner { display: flex; gap: 10px; align-items: flex-start; margin: 0 0 22px; padding: 12px 14px; border-radius: 10px; font-size: 13px; background: var(--surface-2); box-shadow: inset 0 0 0 1px var(--line), inset 0 -2px 0 var(--line-strong) }
.banner b { display: block; margin-bottom: 2px; font-weight: 650; color: var(--ink) }
.banner span { color: var(--ink) }
.banner .ic { flex: none; margin-top: 1px }
.banner.ok { background: var(--seaglass-wash); box-shadow: inset 0 -2px 0 var(--seaglass-ink) } .banner.ok .ic { color: var(--seaglass-ink) }
.banner.bad { background: var(--danger-wash); box-shadow: inset 0 -2px 0 var(--danger-ink) } .banner.bad .ic { color: var(--danger-ink) }
.banner.warn .ic { color: var(--ink) }
.ic { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: butt; stroke-linejoin: miter; stroke-miterlimit: 8 }
/* the call to action: a primary plate (bone on Deep, deep teal on Paper) with its bottom-right corner cut;
   lit from the top left, the cut opens a little on hover and focus, and the plate sinks 1px when pressed */
.cta { --cut: 10px; position: relative; display: flex; align-items: center; justify-content: center; gap: 10px; width: 100%; height: 48px; padding: 0 18px; border: 0;
  border-radius: 4px 4px 0 4px; color: var(--on-primary); font: 600 15px/1 var(--font-sans); letter-spacing: .01em; text-decoration: none; cursor: pointer;
  background: linear-gradient(var(--sheen-hi), var(--sheen-hi)) 0 0 / 100% 1px no-repeat, linear-gradient(var(--plate-lo), var(--plate-lo)) 0 100% / calc(100% - var(--cut)) 1px no-repeat,
    linear-gradient(118deg, var(--plate-sheen), transparent 42%), linear-gradient(315deg, transparent calc(var(--cut) * .7071), var(--primary) calc(var(--cut) * .7071));
  filter: var(--plate-drop); transition: transform 120ms var(--pt-ease), filter 200ms var(--pt-ease) }
.cta:hover, .cta:focus-visible { --cut: 14px }
.cta:active { transform: translateY(1px); filter: none }
.cta .go { margin-left: auto } .cta span { flex: none }
.cta:focus-visible { outline: none }
.cta:focus-visible::after { content: ""; position: absolute; left: 0; right: 0; bottom: -6px; height: 2px; background: var(--seaglass-ink) }
.form { display: grid; gap: 6px }
label { font-size: 12.5px; font-weight: 600; color: var(--ink) }
/* the password: the dissolve, a soft well rising from a crisp bottom rule that turns 2px sea glass on focus */
input[type=password] { --edge: var(--line-strong); --rule: 1px; --rx: 58%; --ry: 125%; --fill: var(--well);
  height: 46px; padding: 0 14px; margin-bottom: 14px; border: 0; border-radius: 0; color: var(--ink); font: 400 16px var(--font-sans); caret-color: var(--seaglass-ink);
  background: linear-gradient(var(--edge), var(--edge)) 0 100% / 100% var(--rule) no-repeat,
    radial-gradient(var(--rx) var(--ry) at 50% 100%, var(--fill) 28%, color-mix(in oklab, var(--fill) 55%, transparent) 62%, transparent 100%) }
input[type=password]:focus { --edge: var(--seaglass-ink); --rule: 2px; --rx: 78%; --ry: 175%; outline: 0 }
input[aria-invalid="true"] { --edge: var(--danger-ink); --rule: 2px; --fill: var(--danger-wash) }
.foot { display: flex; align-items: center; gap: 8px; margin-top: 24px; padding-top: 16px; color: var(--ink-muted); font-size: 12px;
  background: linear-gradient(90deg, var(--line) 0, var(--line) 60%, transparent 100%) 0 0 / 100% 1px no-repeat }
.foot .ic { width: 14px; height: 14px; color: var(--seaglass-ink) }
@keyframes contour { to { -webkit-mask-position: -560px 100%, 0 0; mask-position: -560px 100%, 0 0 } }
@keyframes arcs { to { transform: rotate(-5deg) scale(1.03) } }
@media (prefers-reduced-motion: no-preference) {
  .bd .contour { animation: contour 70s linear infinite }
  .bd .arcs { transform-origin: 100% 0; animation: arcs 52s ease-in-out infinite alternate }
}
@media (prefers-reduced-motion: reduce) { .cta { transition: none } }
@media (max-width: 420px) { .card { padding: 26px 20px 22px } h1 { font-size: 29px } .bd .arcs { width: 360px; height: 360px } }
</style>
</head>
<body>
<div class="bd" aria-hidden="true"><i class="contour"></i><i class="arcs"></i></div>
<main>
  <section class="card" aria-labelledby="title">
    <div class="brand">
      <svg class="logo" viewBox="0 0 24 24" aria-hidden="true"><path class="plate" d="M3 3h12.5L21 8.5V21H3z"/><path class="fold" d="M15.5 3v5.5H21z"/><path class="crease" d="M3 15l5.5-2.75L13 15l8-4.5"/></svg>
      <span class="word">Activity Log</span>
      <span class="region" title="Region"><i aria-hidden="true"></i>${esc(region)}</span>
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
