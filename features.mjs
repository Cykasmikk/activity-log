// What Activity Log can do, and the words that depend on how it records: the ONE place this is decided.
//
// Today there is one flavour, `web`: the container (web/server.mjs), a server you open in any browser (and can
// install as an app, viewer/manifest.webmanifest); it records a screen, window or tab you share with it. (The
// Windows app and the browser extension were dropped; their last code is at git tag archive/multi-flavour.)
//
// The UI (viewer/) never asks "which flavour am I?": it reads status.features (built here) and shows or hides
// things by capability (can('<key>'), data-needs="<key>"), and takes the few words that depend on the flavour
// from TEXT. build/build.mjs refuses an app.js that compares the flavour by name. Keep it that way, so a
// flavour can be added again without touching the UI.
//
// Adding a flavour later (e.g. the browser extension, which can reuse this module: no node: imports here):
//   1. add it to FLAVOURS below (where it keeps sessions, how recording starts),
//   2. give every CAPABILITIES entry a value for it (and a `why` when it isn't true),
//   3. add its wording to TEXT (only what must differ; selectors must exist in viewer/index.html),
//   4. pass its name as `flavour` to createEventApi / createAiService, and add its own regression run
//      (test/ui/web-regression.mjs shows how) so its screens are snapped too.

// How each flavour keeps sessions (Settings › Storage) and starts recording:
//   capture 'screen-share' = the page asks the browser to share a screen, window or tab and sends what it
//   sees to the server; null = the backend records by itself.
export const FLAVOURS = {
  web: { storage: 'server', capture: 'screen-share' },
};

// supported: true | false | 'partly' | 'ai'. why: shown in Settings > "What this version can do" when not true.
const NO_AI = 'Connect an AI model in Settings › AI model.';
export const CAPABILITIES = [
  { key: 'record_browser', label: 'Websites you visit, clicks and scrolling', web: false,
    why: { web: 'A web page can’t see your other tabs. Share a tab or window to record what’s on it.' } },
  { key: 'record_desktop', label: 'Desktop apps outside the browser', web: 'partly',
    why: { web: 'Only what you share, as pictures and on-screen text; app names aren’t known.' } },
  { key: 'pick_scope', label: 'Choose what to record (apps, windows or sites)', web: 'partly',
    why: { web: 'One screen, window or tab at a time, chosen in your browser’s share dialog.' } },
  { key: 'typing', label: 'What you type (optional)', web: false,
    why: { web: 'A web page can’t see keys pressed in other windows.' } },
  { key: 'password_safe', label: 'Password fields never stored', web: 'partly',
    why: { web: 'Password boxes show dots, but anything else visible on the shared screen is recorded.' } },
  { key: 'screen_text', label: 'Text on screen (searchable)', web: true },
  { key: 'screenshots', label: 'Keep screenshots with a session (optional)', web: true },
  { key: 'save_shots_later', label: 'Save screenshots after a session has ended', web: false,
    why: { web: 'Screenshots exist only if “Keep screenshots” was ticked before recording.' } },
  { key: 'audio', label: 'Speech from the microphone and speakers', web: false,
    why: { web: 'Not recorded yet.' } },
  { key: 'ai_chat', label: 'AI chat replies (Claude desktop app)', web: false,
    why: { web: 'Shows as screen text only.' } },
  { key: 'sessions', label: 'Sessions: save, open, rename, delete', web: true },
  { key: 'share', label: 'Share sessions as files (JSON / TXT) and import them', web: true },
  { key: 'choose_folder', label: 'Choose the folder sessions are saved in', web: false,
    why: { web: 'Sessions are kept in the container’s data volume.' } },
  { key: 'install_app', label: 'Install as an app (own window and taskbar icon)', web: true },
  // 'ai' = available once an AI model is connected (Settings > AI model); otherwise shows NO_AI
  { key: 'ask', label: 'Ask AI about your activity', web: 'ai' },
  { key: 'engagement', label: 'Engagement: people you messaged, posted to or viewed, grouped by person', web: 'ai' },
  { key: 'ai_summary', label: 'AI summary of each session', web: 'ai' },
  { key: 'profile_pictures', label: 'Profile pictures of the people you engaged with', web: 'ai' },
];

// Words that depend on how this flavour records (it shares a screen and keeps sessions in a container).
// Keyed by element selector (`@attr` sets an attribute), or by `msg:<id>` for strings app.js builds with T().
export const TEXT = {
  web: {
    '#startMenu [data-mode="all"] b': 'Share and record…',
    '#startMenu [data-mode="all"] small': 'Pick a screen, window or tab in your browser’s share dialog',
    '#shotsOpt + span small': 'Keeps a picture of what you share each time it changes, so you can review it later. Screenshots show private messages too and use disk space (very roughly 5–25 MB per hour).',
    '#settingsSub': 'Stored in the container.',
    '#setBrowser .set-help': 'In the container’s data volume (/data), on the machine running it. Nothing is sent anywhere else. Use JSON on a session in the Sessions tab to keep a copy as a file.',
    'msg:deleteSession': 'This permanently deletes the session, its activity and screenshots, for everyone it is shared with.',
    'msg:serverDown': 'Can’t reach the server — trying again',
    '.tag-local@title': 'Recordings stay in this deployment’s storage, not in a public cloud',
  },
};

// The web container can have an AI model read each step off the shared screen ("seen on screen").
const SCREEN_READER = {
  web: {
    typing: ['partly', 'Read off the shared screen by the AI model and marked “seen on screen”; typing that never shows (like passwords) isn’t captured.'],
    record_desktop: ['partly', 'Apps and windows inside what you share (a VM window too), named by the AI model from the picture.'],
  },
};

// status.features for a flavour.
// ai: an AI model is connected. visionAi: it (or the vision model) can see pictures.
// screenReader: the web container reads each step off the shared screen with it.
export function featuresFor(flavour, { ai = false, visionAi = ai, screenReader = false } = {}) {
  if (!Object.hasOwn(FLAVOURS, flavour)) throw new Error(`features.mjs: unknown flavour "${flavour}" (defined: ${Object.keys(FLAVOURS).join(', ')})`);
  const f = flavour;
  const caps = {}, why = {};
  for (const c of CAPABILITIES) {
    let v = c[f];
    if (v === 'ai') v = c.key === 'profile_pictures' ? ai && visionAi : ai;
    caps[c.key] = v;
    if (v !== true) {
      const w = c[f] === 'ai' ? (c.key === 'profile_pictures' && ai ? 'The connected model can’t see pictures: set a vision model in Settings › AI model.' : NO_AI) : c.why?.[f];
      if (w) why[c.key] = w;
    }
  }
  if (screenReader && ai) for (const [k, [v, w]] of Object.entries(SCREEN_READER[f] ?? {})) { caps[k] = v; why[k] = w; }
  return {
    flavour, storage: FLAVOURS[f].storage, ask: caps.ask === true, ai, caps, why, text: TEXT[f] ?? {},
    capture: FLAVOURS[f].capture,
    list: CAPABILITIES.map((c) => ({ key: c.key, label: c.label })),
  };
}
