// The web container's own sign-in screen (oidc and basic modes): one self-contained HTML page styled in
// Patina (Deep Teal, or Paper via prefers-color-scheme), backed by Patina's `pt-living` WebGL2 shader
// (/auth/living.js, served same-origin under strict CSP with zero inline scripts and automatic CSS Backdrop
// fallback when WebGL2 is unavailable or reduced motion is requested). Every value is HTML-escaped.
//
//   renderSignin({ mode, region, returnTo, state, csrf })  → HTML string
//     mode     'oidc' | 'basic' | 'proxy'
//     state    'start' | 'signed_out' | 'unavailable' | 'forbidden' | 'refused' | 'expired' | 'failed'
//              | 'wrong_password' | 'too_many'
//     returnTo same-site path to come back to (already checked with safeReturn)
//     csrf     basic mode: the token for the password form
//   SIGNIN_CSP  the Content-Security-Policy this page is served with
//   LIVING_JS   standalone Patina pt-living WebGL2 engine served at GET /auth/living.js. It also applies the Neon
//               palette when it is the one chosen in the app (sp.palette / sp.theme, same origin), before WebGL2 starts,
//               so the CSS Backdrop fallback is Neon too. Other palettes keep the Teal sign-in screen.

export const SIGNIN_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export const LIVING_JS = `(() => {
  const host = document.querySelector('.pt-living');
  const cv = host && host.querySelector('.pt-living__gl');
  // the palette chosen in the app: only names this page has tokens for are used
  const PALETTES = ['neon'];
  const palette = () => {
    let pal = null, mode = null;
    try { pal = localStorage.getItem('sp.palette'); mode = localStorage.getItem('sp.theme'); } catch { return; }
    if (!PALETTES.includes(pal)) return;
    const light = mode === 'light' || (mode !== 'dark' && !!window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
    document.documentElement.dataset.theme = light ? pal + '-light' : pal;
    if (host) host.classList.toggle('pt-hide--paper', light);
  };
  palette();
  if (window.matchMedia) window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', palette);
  if (!host || !cv) return;
  let gl = null;
  try { gl = cv.getContext('webgl2', { antialias: false, alpha: false, powerPreference: 'low-power' }); } catch { gl = null; }
  if (!gl) return;
  const FS = '#version 300 es\\nprecision highp float;\\n'
    + 'uniform vec2 uRes;uniform float uT;uniform vec2 uP;uniform float uPool;uniform float uWork;uniform float uLight;uniform vec4 uRip[4];\\n'
    + 'uniform vec3 cWell,cGround,cSurf,cTeal,cLine,cGlass;out vec4 o;\\n'
    + 'float hs(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}\\n'
    + 'float ns(vec2 p){vec2 i=floor(p),f=fract(p);vec2 u=f*f*(3.-2.*f);return mix(mix(hs(i),hs(i+vec2(1,0)),u.x),mix(hs(i+vec2(0,1)),hs(i+vec2(1,1)),u.x),u.y);}\\n'
    + 'float fbm(vec2 p){float v=0.,a=.5;mat2 m=mat2(1.6,1.2,-1.2,1.6);for(int i=0;i<4;i++){v+=a*ns(p);p=m*p;a*=.5;}return v;}\\n'
    + 'void main(){vec2 uv=gl_FragCoord.xy/uRes;vec2 p=(gl_FragCoord.xy-.5*uRes)/uRes.y;float t=uT*.018;float rip=0.;\\n'
    + 'for(int i=0;i<4;i++){vec4 r=uRip[i];float age=uT-r.z;if(r.w>0.&&age>0.){float d=length(p-r.xy);rip+=exp(-pow((d-age*.42)*10.,2.))*exp(-age*.75)*r.w;}}\\n'
    + 'vec2 s=p*1.35;vec2 q=vec2(fbm(s+vec2(0.,t)),fbm(s+vec2(5.2,1.3)-t*.8));\\n'
    + 'vec2 r2=vec2(fbm(s+2.*q+vec2(1.7,9.2)+t*.5),fbm(s+2.*q+vec2(8.3,2.8)-t*.3));float f=fbm(s+2.1*r2)+rip*.06;\\n'
    + 'vec3 col=mix(cWell,cGround,smoothstep(.18,.5,f));col=mix(col,cSurf,smoothstep(.45,.72,f));col=mix(col,cTeal,smoothstep(.6,.92,f)*(uLight>.5?.5:.32));\\n'
    + 'float k=f*16.;float g=abs(fract(k)-.5)/max(fwidth(k),1e-4);float ln=1.-clamp(g-.2,0.,1.);\\n'
    + 'float mk=1.-smoothstep(.15,1.05,length(uv*vec2(.95,1.25)));mk=clamp(mk*.9+rip*2.2+uWork*.15,0.,1.);\\n'
    + 'col=mix(col,cLine,ln*mk*(uLight>.5?.42:.48));float l=exp(-dot(p-uP,p-uP)*3.2)*uPool;col=mix(col,cGlass,l*(uLight>.5?.16:.11));\\n'
    + 'col+=cGlass*rip*(uLight>.5?.04:.07);float gl=smoothstep(.62,.9,fbm(p*5.+vec2(uT*.12,0.)));col=mix(col,cGlass,ln*uWork*gl*.75);\\n'
    + 'col+=(hs(gl_FragCoord.xy+fract(uT))-.5)/255.;o=vec4(col,1.);}';
  const hexRGB = (v) => {
    let s = (v || '').trim().replace('#', '');
    if (s.length === 3) s = s.replace(/./g, '$&$&');
    if (s.length < 6) return [0, 0, 0];
    return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16) / 255);
  };
  const sh = (type, src) => {
    const x = gl.createShader(type);
    gl.shaderSource(x, src);
    gl.compileShader(x);
    if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error('shader');
    return x;
  };
  const prog = gl.createProgram();
  try {
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, '#version 300 es\\nin vec2 a;void main(){gl_Position=vec4(a,0.,1.);}'));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return;
  } catch { return; }
  gl.useProgram(prog);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'a');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const U = {};
  for (const k of ['uRes', 'uT', 'uP', 'uPool', 'uWork', 'uLight', 'uRip', 'cWell', 'cGround', 'cSurf', 'cTeal', 'cLine', 'cGlass']) U[k] = gl.getUniformLocation(prog, k);

  const reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const lightMQ = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  let W = 1, H = 1, raf = 0, working = false, work = 0, alive = true;
  const t0 = performance.now();
  let pool = [0.35, 0.25], target = [0.35, 0.25], amt = 0, amtT = 0.7, lastMove = -1e9, ri = 0;
  const rips = new Float32Array(16);

  const toP = (x, y) => [(x - W / 2) / H, ((H - y) - H / 2) / H];
  const kick = () => { if (alive && !raf) raf = requestAnimationFrame(frame); };
  const colours = () => {
    const cs = getComputedStyle(host);
    for (const n of ['Well', 'Ground', 'Surf', 'Teal', 'Line', 'Glass']) gl.uniform3fv(U['c' + n], hexRGB(cs.getPropertyValue('--pt-living-' + n.toLowerCase())));
    gl.uniform1f(U.uLight, cs.getPropertyValue('--pt-living-light').trim() === '1' ? 1 : 0);
    kick();
  };
  const resize = () => {
    const r = host.getBoundingClientRect();
    W = Math.max(1, r.width); H = Math.max(1, r.height);
    const sc = Math.min(window.devicePixelRatio || 1, 1.5) * (W * H > 900000 ? 0.6 : 0.75);
    cv.width = Math.round(W * sc); cv.height = Math.round(H * sc);
    gl.viewport(0, 0, cv.width, cv.height);
    gl.uniform2f(U.uRes, cv.width, cv.height);
    kick();
  };
  function frame(now) {
    raf = 0;
    if (!alive) return;
    const still = reduceMQ.matches, t = (now - t0) / 1000;
    if (!still && now - lastMove > 2500) target = [0.45 * Math.sin(t * 0.07), 0.18 + 0.16 * Math.cos(t * 0.05)];
    const k = still ? 1 : 0.06;
    pool[0] += (target[0] - pool[0]) * k; pool[1] += (target[1] - pool[1]) * k;
    amt += (amtT - amt) * (still ? 1 : 0.05);
    work += ((working ? 1 : 0) - work) * (still ? 1 : 0.04);
    gl.uniform1f(U.uT, still ? 40 : t);
    gl.uniform2f(U.uP, pool[0], pool[1]);
    gl.uniform1f(U.uPool, amt);
    gl.uniform1f(U.uWork, still ? 0 : work);
    gl.uniform4fv(U.uRip, rips);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (!document.hidden && !still) raf = requestAnimationFrame(frame);
  }
  const ripple = (cx, cy) => {
    if (reduceMQ.matches) return;
    const r = host.getBoundingClientRect(), pt = toP(cx - r.left, cy - r.top);
    rips.set([pt[0], pt[1], (performance.now() - t0) / 1000, 1], (ri++ % 4) * 4);
    kick();
  };
  document.addEventListener('pointermove', (e) => {
    const r = host.getBoundingClientRect();
    target = toP(e.clientX - r.left, e.clientY - r.top);
    lastMove = performance.now(); amtT = 1; kick();
  }, { passive: true });
  document.addEventListener('pointerleave', () => { amtT = 0.7; });
  document.addEventListener('submit', (e) => {
    const b = e.submitter || (e.target.querySelector && e.target.querySelector('[type="submit"]')) || e.target;
    const r = b.getBoundingClientRect();
    working = true; host.classList.add('is-working');
    ripple(r.left + r.width / 2, r.top + r.height / 2);
  }, true);
  const cta = document.querySelector('a.cta');
  if (cta) cta.addEventListener('click', (e) => {
    const r = cta.getBoundingClientRect();
    working = true; host.classList.add('is-working');
    ripple(e.clientX || (r.left + r.width / 2), e.clientY || (r.top + r.height / 2));
  });
  document.addEventListener('visibilitychange', kick);
  if (typeof ResizeObserver === 'function') new ResizeObserver(resize).observe(host);
  else window.addEventListener('resize', resize);
  if (reduceMQ.addEventListener) reduceMQ.addEventListener('change', kick);
  if (lightMQ && lightMQ.addEventListener) lightMQ.addEventListener('change', colours);
  cv.addEventListener('webglcontextlost', (e) => { e.preventDefault(); alive = false; host.classList.remove('is-gl'); });
  resize(); colours();
  host.classList.add('is-gl');
})();
`;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// What each state says. kind: 'ok' (sea glass), 'bad' (oxide red), 'warn' (amber); null = no banner.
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
  ok: '<path d="M4 12.5l5.5 5.5L20 6.5"/>',
  bad: '<path d="M3 3h18v14.5L17.5 21H3zM12 7v6.5M12 15.5v2"/>',
  warn: '<path d="M12 3.5L21.5 20h-19zM12 10v4.5M12 17v1"/>',
  lock: '<path d="M5.5 11h13v7.5L16 21H5.5zM8.5 11V8a3.5 3.5 0 0 1 7 0v3"/>',
  arrow: '<path d="M4 12h15.5M14 6l6 6-6 6"/>',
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
<link rel="icon" href="/icons/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/patina-fonts.css">
<style>
:root { color-scheme: dark;
  --ground: #002424; --surface-1: #002d2d; --surface-2: #033737; --surface-3: #134040; --well: #011919; --line: #668a8a; --line-strong: #85aaaa;
  --ink: #fbf6ed; --ink-muted: #d8ebe9; --primary: #f1ebde; --on-primary: #012525; --seaglass: #94dbca; --on-seaglass: #012020; --seaglass-ink: #a3f0de; --seaglass-wash: #114d46; --accent: #ffffff; --on-accent: #002424;
  --danger-ink: #ffb1a1; --danger-wash: #54261f; --warning: #da943f; --on-warning: #281606; --warning-ink: #fccc7f; --warning-wash: #463017;
  --teal-200: #9dd7d7; --teal-300: #69bbba; --teal-400: #3b9d9d; --teal-500: #0b7f7f; --teal-700: #014747; --teal-800: #013030; --teal-900: #011d1d;
  --bone-50: #fbf8f2; --bone-100: #f3eee3; --bone-300: #dfd7c5;
  --shadow-emboss: inset 0 1px 0 rgba(241, 235, 222, 0.14), inset 0 -1px 0 rgba(0, 0, 0, 0.25), 0 1px 2px rgba(0, 10, 10, 0.5);
  --shadow-float: 0 14px 32px rgba(0, 8, 8, 0.55), 0 2px 6px rgba(0, 8, 8, 0.4);
  --sheen-hi: rgba(241, 235, 222, 0.14); --plate-lo: rgba(0, 10, 10, 0.3); --plate-sheen: rgba(255, 255, 255, 0.5); --plate-drop: drop-shadow(0 1px 1px rgba(0, 10, 10, 0.35));
  --mark: #f3eee3; --mark-contour: 0.09; --mark-arcs: 0.07; --pool: color-mix(in oklab, #69bbba 28%, transparent); --vignette: rgba(0, 14, 14, 0.38);
  --logo-plate: #94dbca; --logo-fold: #69bbba; --logo-crease: #012020; --label-ink: var(--seaglass-ink); --focus-ring: var(--seaglass-ink);
  --pt-living-well: var(--teal-900); --pt-living-ground: var(--teal-800); --pt-living-surf: var(--teal-700);
  --pt-living-teal: var(--teal-500); --pt-living-line: var(--teal-400); --pt-living-glass: var(--seaglass); --pt-living-light: 0;
  --font-display: Grenze, Georgia, "Times New Roman", serif; --font-sans: "Familjen Grotesk", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; --font-mono: "Sometype Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --pt-ease: cubic-bezier(0.2, 0.7, 0.2, 1);
  --pt-tide: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='320' height='160' viewBox='0 0 320 160'><g fill='none' stroke='%23000' stroke-width='1' stroke-linejoin='round'><polyline points='0,10.0 8,11.6 16,13.0 24,14.3 32,15.3 40,16.0 48,16.4 56,16.5 64,16.2 72,15.7 80,15.0 88,14.2 96,13.3 104,12.4 112,11.7 120,11.0 128,10.6 136,10.2 144,10.1 152,10.0 160,10.0 168,10.0 176,9.9 184,9.8 192,9.4 200,9.0 208,8.3 216,7.6 224,6.7 232,5.8 240,5.0 248,4.3 256,3.8 264,3.5 272,3.6 280,4.0 288,4.7 296,5.7 304,7.0 312,8.4 320,10.0'/><polyline points='0,38.5 8,39.4 16,39.9 24,40.0 32,39.6 40,38.9 48,37.9 56,36.7 64,35.4 72,34.0 80,32.7 88,31.4 96,30.3 104,29.4 112,28.7 120,28.1 128,27.6 136,27.2 144,26.9 152,26.5 160,26.1 168,25.5 176,25.0 184,24.3 192,23.7 200,23.1 208,22.5 216,22.2 224,22.1 232,22.2 240,22.7 248,23.6 256,24.8 264,26.3 272,28.0 280,29.9 288,31.9 296,33.9 304,35.7 312,37.3 320,38.5'/><polyline points='0,55.9 8,55.1 16,54.1 24,52.9 32,51.7 40,50.5 48,49.4 56,48.6 64,47.9 72,47.4 80,47.2 88,47.2 96,47.4 104,47.6 112,47.9 120,48.1 128,48.3 136,48.4 144,48.3 152,48.0 160,47.7 168,47.2 176,46.8 184,46.4 192,46.1 200,46.0 208,46.1 216,46.5 224,47.2 232,48.1 240,49.2 248,50.4 256,51.8 264,53.1 272,54.3 280,55.3 288,56.1 296,56.6 304,56.7 312,56.5 320,55.9'/><polyline points='0,70.0 8,69.0 16,68.2 24,67.5 32,67.1 40,66.9 48,67.0 56,67.3 64,67.7 72,68.3 80,68.9 88,69.4 96,69.9 104,70.2 112,70.3 120,70.2 128,70.0 136,69.6 144,69.1 152,68.6 160,68.1 168,67.8 176,67.6 184,67.6 192,67.9 200,68.4 208,69.1 216,70.0 224,71.0 232,72.0 240,72.9 248,73.7 256,74.3 264,74.6 272,74.7 280,74.4 288,73.9 296,73.1 304,72.2 312,71.1 320,70.0'/><polyline points='0,84.6 8,83.9 16,83.4 24,83.3 32,83.4 40,83.8 48,84.3 56,84.9 64,85.6 72,86.2 80,86.7 88,87.1 96,87.4 104,87.7 112,87.8 120,88.0 128,88.2 136,88.5 144,89.0 152,89.6 160,90.4 168,91.3 176,92.5 184,93.7 192,94.9 200,96.1 208,97.1 216,97.9 224,98.4 232,98.5 240,98.3 248,97.7 256,96.7 264,95.4 272,93.9 280,92.2 288,90.4 296,88.7 304,87.1 312,85.7 320,84.6'/><polyline points='0,101.7 8,102.3 16,103.1 24,104.1 32,105.1 40,106.1 48,107.0 56,107.8 64,108.5 72,109.0 80,109.5 88,109.9 96,110.3 104,110.7 112,111.2 120,111.7 128,112.4 136,113.3 144,114.2 152,115.2 160,116.2 168,117.1 176,117.8 184,118.4 192,118.6 200,118.5 208,118.0 216,117.1 224,115.9 232,114.4 240,112.6 248,110.7 256,108.8 264,106.9 272,105.2 280,103.7 288,102.6 296,101.8 304,101.4 312,101.4 320,101.7'/><polyline points='0,129.4 8,130.2 16,130.9 24,131.3 32,131.5 40,131.6 48,131.4 56,131.1 64,130.8 72,130.4 80,130.2 88,130.0 96,130.0 104,130.2 112,130.5 120,131.0 128,131.7 136,132.3 144,133.0 152,133.5 160,133.9 168,134.1 176,134.0 184,133.6 192,133.0 200,132.1 208,131.1 216,129.9 224,128.7 232,127.5 240,126.5 248,125.7 256,125.1 264,124.9 272,124.9 280,125.3 288,125.9 296,126.7 304,127.6 312,128.5 320,129.4'/><polyline points='0,152.4 8,152.5 16,152.4 24,152.2 32,151.8 40,151.4 48,151.1 56,150.8 64,150.6 72,150.6 80,150.8 88,151.1 96,151.5 104,152.1 112,152.6 120,153.0 128,153.3 136,153.4 144,153.3 152,152.9 160,152.3 168,151.4 176,150.4 184,149.2 192,148.1 200,146.9 208,145.9 216,145.1 224,144.6 232,144.4 240,144.5 248,144.9 256,145.6 264,146.5 272,147.5 280,148.6 288,149.7 296,150.7 304,151.5 312,152.1 320,152.4'/></g></svg>");
  --pt-arcs: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='520' height='520' viewBox='0 0 520 520'><g fill='none' stroke='%23000' stroke-width='1'><circle cx='520' cy='0' r='90'/><circle cx='520' cy='0' r='118'/><circle cx='520' cy='0' r='150'/><circle cx='520' cy='0' r='176'/><circle cx='520' cy='0' r='210'/><circle cx='520' cy='0' r='236'/><circle cx='520' cy='0' r='270'/><circle cx='520' cy='0' r='300'/><circle cx='520' cy='0' r='338'/><circle cx='520' cy='0' r='372'/><circle cx='520' cy='0' r='410'/><circle cx='520' cy='0' r='446'/></g></svg>");
  --pt-hatch: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='8' height='8' viewBox='0 0 8 8'><path d='M-2 10L10 -2M-2 2L2 -2M6 10L10 6' stroke='%23000' stroke-width='1'/></svg>"); }
@media (prefers-color-scheme: light) { :root { color-scheme: light;
  --ground: #f4f0e7; --surface-1: #fdfaf4; --surface-2: #ece7de; --surface-3: #fffdfa; --well: #e8e2d7; --line: #89847a; --line-strong: #546d6d;
  --ink: #022828; --ink-muted: #3a5c5c; --primary: #013e3e; --on-primary: #f9f5ec; --seaglass: #83cfbe; --on-seaglass: #012020; --seaglass-ink: #005a52; --seaglass-wash: #c3e7df; --accent: #022828; --on-accent: #ffffff;
  --danger-ink: #9a3322; --danger-wash: #fbe1dc; --warning: #d88a2c; --on-warning: #281606; --warning-ink: #905211; --warning-wash: #faedd5;
  --shadow-emboss: inset 0 1px 0 rgba(255, 255, 255, 0.55), inset 0 -1px 0 rgba(2, 40, 40, 0.12), 0 1px 2px rgba(2, 40, 40, 0.18);
  --shadow-float: 0 14px 32px rgba(2, 40, 40, 0.16), 0 2px 6px rgba(2, 40, 40, 0.1);
  --sheen-hi: rgba(255, 255, 255, 0.22); --plate-lo: rgba(2, 40, 40, 0.25); --plate-sheen: rgba(255, 255, 255, 0.16); --plate-drop: drop-shadow(0 1px 1px rgba(2, 40, 40, 0.25));
  --mark: #014747; --mark-contour: 0.1; --mark-arcs: 0.08; --pool: color-mix(in oklab, #69bbba 16%, transparent); --vignette: rgba(2, 40, 40, 0.06);
  --logo-plate: #013e3e; --logo-fold: #3b9d9d; --logo-crease: #f9f5ec; --label-ink: var(--ink); --focus-ring: var(--seaglass-ink);
  --pt-living-well: var(--bone-300); --pt-living-ground: var(--bone-100); --pt-living-surf: var(--bone-50);
  --pt-living-teal: var(--teal-200); --pt-living-line: var(--teal-400); --pt-living-glass: var(--seaglass); --pt-living-light: 1; } }
/* Neon (Patina e26cb54), set by /auth/living.js when it is the palette chosen in the app: midnight navy or white, magenta accent and focus ring */
:root[data-theme="neon"] { color-scheme: dark;
  --ground: #000812; --surface-1: #04142a; --surface-2: #0a1f3a; --surface-3: #10294a; --well: #00050c; --line: #627794; --line-strong: #8fa3bf;
  --ink: #ffffff; --ink-muted: #d6e4f3; --primary: #ffffff; --on-primary: #072e57; --seaglass: #6fb3ec; --on-seaglass: #00101f; --seaglass-ink: #a9d4f7; --seaglass-wash: #0d3560; --accent: #e04fce; --on-accent: #000812;
  --danger-ink: #ff9f9f; --danger-wash: #4a0f14; --warning: #ffd23f; --on-warning: #2a2000; --warning-ink: #ffe08a; --warning-wash: #3d3200; --focus-ring: var(--accent);
  --teal-200: #b3d1ee; --teal-300: #84b3e0; --teal-400: #4f8fcc; --teal-500: #1a65a8; --teal-700: #072e57; --teal-800: #031d3a; --teal-900: #000f22;
  --bone-50: #ffffff; --bone-100: #f5f9fd; --bone-300: #d9e6f2;
  --shadow-emboss: inset 0 1px 0 rgba(241, 235, 222, 0.14), inset 0 -1px 0 rgba(0, 0, 0, 0.25), 0 1px 2px rgba(0, 10, 10, 0.5);
  --shadow-float: 0 14px 32px rgba(0, 8, 8, 0.55), 0 2px 6px rgba(0, 8, 8, 0.4);
  --sheen-hi: rgba(241, 235, 222, 0.14); --plate-lo: rgba(0, 10, 10, 0.3); --plate-sheen: rgba(255, 255, 255, 0.5); --plate-drop: drop-shadow(0 1px 1px rgba(0, 10, 10, 0.35));
  --mark: #f5f9fd; --mark-contour: 0.09; --mark-arcs: 0.07; --pool: color-mix(in oklab, #84b3e0 28%, transparent); --vignette: rgba(0, 8, 18, 0.38);
  --logo-plate: #6fb3ec; --logo-fold: #84b3e0; --logo-crease: #00101f; --label-ink: var(--seaglass-ink);
  --pt-living-well: var(--teal-900); --pt-living-ground: var(--teal-800); --pt-living-surf: var(--teal-700);
  --pt-living-teal: var(--teal-500); --pt-living-line: var(--teal-400); --pt-living-glass: var(--seaglass); --pt-living-light: 0; }
:root[data-theme="neon-light"] { color-scheme: light;
  --ground: #ffffff; --surface-1: #f5f9fd; --surface-2: #e8f4fc; --surface-3: #ffffff; --well: #e4f0f9; --line: #7a8799; --line-strong: #56627a;
  --ink: #232429; --ink-muted: #3a3a43; --primary: #072e57; --on-primary: #ffffff; --seaglass: #9cc9ef; --on-seaglass: #001d3e; --seaglass-ink: #015692; --seaglass-wash: #e8f4fc; --accent: #9f0f8e; --on-accent: #ffffff;
  --danger-ink: #b01c1c; --danger-wash: #fdecec; --warning: #ffd23f; --on-warning: #2a2000; --warning-ink: #806204; --warning-wash: #fff6d6; --focus-ring: var(--accent);
  --teal-200: #b3d1ee; --teal-300: #84b3e0; --teal-400: #4f8fcc; --teal-500: #1a65a8; --teal-700: #072e57; --teal-800: #031d3a; --teal-900: #000f22;
  --bone-50: #ffffff; --bone-100: #f5f9fd; --bone-300: #d9e6f2;
  --shadow-emboss: inset 0 1px 0 rgba(255, 255, 255, 0.55), inset 0 -1px 0 rgba(2, 40, 40, 0.12), 0 1px 2px rgba(2, 40, 40, 0.18);
  --shadow-float: 0 14px 32px rgba(2, 40, 40, 0.16), 0 2px 6px rgba(2, 40, 40, 0.1);
  --sheen-hi: rgba(255, 255, 255, 0.22); --plate-lo: rgba(0, 8, 18, 0.25); --plate-sheen: rgba(255, 255, 255, 0.16); --plate-drop: drop-shadow(0 1px 1px rgba(0, 8, 18, 0.25));
  --mark: #072e57; --mark-contour: 0.1; --mark-arcs: 0.08; --pool: color-mix(in oklab, #84b3e0 16%, transparent); --vignette: rgba(0, 8, 18, 0.06);
  --logo-plate: #072e57; --logo-fold: #4f8fcc; --logo-crease: #ffffff; --label-ink: var(--ink);
  --pt-living-well: var(--bone-300); --pt-living-ground: var(--bone-100); --pt-living-surf: var(--bone-50);
  --pt-living-teal: var(--teal-200); --pt-living-line: var(--teal-400); --pt-living-glass: var(--seaglass); --pt-living-light: 1; }
/* Neon Living (Patina 6393ddf): the field's highs and contours drift violet; pointer light, ripples and working glints glow magenta */
[data-theme='neon'] .pt-living:not(.pt-hide--paper) { --pt-living-teal: #9a3fc8; --pt-living-line: #6f5bb4; --pt-living-glass: var(--accent); }
[data-theme='neon-light'] .pt-living.pt-hide--paper { --pt-living-teal: #ecd3f1; --pt-living-glass: var(--accent); }
* { box-sizing: border-box }
html, body { height: 100% }
body { position: relative; margin: 0; display: grid; place-items: center; padding: 24px 16px; overflow-x: hidden; background: var(--ground); color: var(--ink);
  font: 14px/1.5 var(--font-sans); font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased }
/* Patina Living: WebGL2 tide shader fades in over the CSS Backdrop once ready; without WebGL2 the CSS Backdrop stays */
.pt-living { position: fixed; inset: 0; z-index: 0; pointer-events: none; overflow: hidden }
.pt-hide__light { position: absolute; inset: 0;
  background: radial-gradient(ellipse 100% 100% at 55% 35%, transparent 55%, var(--vignette)), radial-gradient(45% 55% at 62% 32%, var(--pool), transparent 70%) }
.pt-hide__contour, .pt-hide__arcs { position: absolute; background: var(--mark) }
.pt-hide__contour { left: 0; bottom: 0; width: 70%; height: 75%; opacity: var(--mark-contour);
  -webkit-mask: var(--pt-tide) 0 100% / 560px 280px, radial-gradient(circle at 0% 100%, #000, transparent 70%); -webkit-mask-composite: source-in;
  mask: var(--pt-tide) 0 100% / 560px 280px, radial-gradient(circle at 0% 100%, #000, transparent 70%); mask-composite: intersect }
.pt-hide__arcs { top: -40px; right: -40px; width: 520px; height: 520px; opacity: var(--mark-arcs);
  -webkit-mask: var(--pt-arcs) 0 0 / 100% 100%, radial-gradient(circle at 100% 0%, #000 20%, transparent 72%); -webkit-mask-composite: source-in;
  mask: var(--pt-arcs) 0 0 / 100% 100%, radial-gradient(circle at 100% 0%, #000 20%, transparent 72%); mask-composite: intersect }
.pt-living__gl { position: absolute; inset: 0; width: 100%; height: 100%; display: block; pointer-events: none; opacity: 0; transition: opacity 900ms var(--pt-ease) }
.pt-living.is-gl .pt-living__gl { opacity: 1 }
.pt-living.is-gl :is(.pt-hide__light, .pt-hide__contour, .pt-hide__arcs) { visibility: hidden }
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
.region i { width: 6px; height: 6px; border-radius: 1px; background: var(--accent) }
h1 { margin: 0 0 8px; font: 500 34px/1.08 var(--font-display); letter-spacing: -.005em }
.lead { margin: 0 0 22px; color: var(--ink-muted); font-size: 14px }
/* banners: a wash with a 2px rule along the floor; sea glass for good news, amber for warnings, oxide red for refusals */
.banner { display: flex; gap: 10px; align-items: flex-start; margin: 0 0 22px; padding: 12px 14px; border-radius: 10px; font-size: 13px; background: var(--surface-2); box-shadow: inset 0 0 0 1px var(--line), inset 0 -2px 0 var(--line-strong) }
.banner b { display: block; margin-bottom: 2px; font-weight: 650; color: var(--ink) }
.banner span { color: var(--ink) }
.banner .ic { flex: none; margin-top: 1px }
.banner.ok { background: var(--seaglass-wash); box-shadow: inset 0 -2px 0 var(--seaglass-ink) } .banner.ok .ic { color: var(--seaglass-ink) }
.banner.warn { background: var(--warning-wash); box-shadow: inset 0 -2px 0 var(--warning-ink) } .banner.warn .ic { color: var(--warning-ink) }
.banner.bad { background: var(--danger-wash); box-shadow: inset 0 -2px 0 var(--danger-ink) } .banner.bad .ic { color: var(--danger-ink) }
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
.cta:focus-visible::after { content: ""; position: absolute; left: 0; right: 0; bottom: -6px; height: 2px; background: var(--focus-ring) }
.form { display: grid; gap: 6px }
label { font-size: 12.5px; font-weight: 600; color: var(--label-ink) }
/* the password: the dissolve, a soft well rising from a crisp bottom rule that turns 2px sea glass on focus */
input[type=password] { --edge: var(--line-strong); --rule: 1px; --rx: 58%; --ry: 125%; --fill: var(--well);
  height: 46px; padding: 0 14px; margin-bottom: 14px; border: 0; border-radius: 0; color: var(--ink); font: 400 16px var(--font-sans); caret-color: var(--seaglass-ink);
  background: linear-gradient(var(--edge), var(--edge)) 0 100% / 100% var(--rule) no-repeat,
    radial-gradient(var(--rx) var(--ry) at 50% 100%, var(--fill) 28%, color-mix(in oklab, var(--fill) 55%, transparent) 62%, transparent 100%) }
input[type=password]:focus { --edge: var(--seaglass-ink); --rule: 2px; --rx: 78%; --ry: 175%; outline: 0 }
input[aria-invalid="true"] { --edge: var(--danger-ink); --rule: 2px; --fill: color-mix(in oklab, var(--danger-wash) 60%, transparent);
  background: linear-gradient(var(--edge), var(--edge)) 0 100% / 100% var(--rule) no-repeat,
    linear-gradient(to top, var(--fill), color-mix(in oklab, var(--fill) 40%, transparent) 55%, transparent 100%) }
.foot { display: flex; align-items: center; gap: 8px; margin-top: 24px; padding-top: 16px; color: var(--ink-muted); font-size: 12px;
  background: linear-gradient(90deg, var(--line) 0, var(--line) 60%, transparent 100%) 0 0 / 100% 1px no-repeat }
.foot .ic { width: 14px; height: 14px; color: var(--seaglass-ink) }
@keyframes contour { to { -webkit-mask-position: -560px 100%, 0 0; mask-position: -560px 100%, 0 0 } }
@keyframes arcs { to { transform: rotate(-5deg) scale(1.03) } }
@media (prefers-reduced-motion: no-preference) {
  .pt-hide__contour { animation: contour 70s linear infinite }
  .pt-hide__arcs { transform-origin: 100% 0; animation: arcs 52s ease-in-out infinite alternate }
}
@media (prefers-reduced-motion: reduce) { .cta, .pt-living__gl { transition: none } }
@media (max-width: 420px) { .card { padding: 26px 20px 22px } h1 { font-size: 29px } .pt-hide__arcs { width: 360px; height: 360px } }
</style>
</head>
<body>
<div class="pt-hide pt-living" aria-hidden="true">
  <div class="pt-hide__light"></div>
  <i class="pt-hide__contour"></i>
  <i class="pt-hide__arcs"></i>
  <canvas class="pt-living__gl"></canvas>
</div>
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
<script src="/auth/living.js" defer></script>
</body>
</html>
`;
}
