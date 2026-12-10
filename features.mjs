// What each flavour of Activity Log can do: the ONE place this is decided.
//
// Flavours:  windows   = the Windows app (sp-viewer.mjs + screenpipe), also what the installable
//                        app (PWA) and the no-admin PowerShell install run
//            extension = the browser extension (records this browser only)
//            web       = the container (web/): a server you open in any browser; it records a
//                        screen, window or tab you share with it
// All flavours share one UI (viewer/) and one session format (session-format.mjs). The UI never
// asks "which flavour am I?": it reads status.features (built here) and shows or hides things
// by capability, so a new feature is either everywhere or declared here as missing, with the
// reason the UI shows. test/run.mjs fails if the flavours drift (see PARITY.md).

// supported: true | false | 'partly' | 'ai'. why: shown in Settings > "What this version can do" when not true.
const NO_AI = 'Connect an AI model in Settings › AI model.';
export const CAPABILITIES = [
  { key: 'record_browser', label: 'Websites you visit, clicks and scrolling', windows: true, extension: true, web: false,
    why: { web: 'A web page can’t see your other tabs. Share a tab or window to record what’s on it.' } },
  { key: 'record_desktop', label: 'Desktop apps outside the browser', windows: true, extension: false, web: 'partly',
    why: { extension: 'A browser extension can only see this browser.', web: 'Only what you share, as pictures and on-screen text; app names aren’t known.' } },
  { key: 'pick_scope', label: 'Choose what to record (apps, windows or sites)', windows: true, extension: true, web: 'partly',
    why: { web: 'One screen, window or tab at a time, chosen in your browser’s share dialog.' } },
  { key: 'typing', label: 'What you type (optional)', windows: true, extension: true, web: false,
    why: { web: 'A web page can’t see keys pressed in other windows.' } },
  { key: 'password_safe', label: 'Password fields never stored', windows: 'partly', extension: true, web: 'partly',
    why: { windows: 'The action log hides them, but the recorder’s own database keeps typed text.', web: 'Password boxes show dots, but anything else visible on the shared screen is recorded.' } },
  { key: 'screen_text', label: 'Text on screen (searchable)', windows: true, extension: true, web: true },
  { key: 'screenshots', label: 'Keep screenshots with a session (optional)', windows: true, extension: true, web: true },
  { key: 'save_shots_later', label: 'Save screenshots after a session has ended', windows: true, extension: false, web: false,
    why: { extension: 'Screenshots exist only if “Keep screenshots” was ticked before recording.', web: 'Screenshots exist only if “Keep screenshots” was ticked before recording.' } },
  { key: 'audio', label: 'Speech from the microphone and speakers', windows: true, extension: false, web: false,
    why: { extension: 'Not available to browser extensions.', web: 'Not recorded yet.' } },
  { key: 'ai_chat', label: 'AI chat replies (Claude desktop app)', windows: true, extension: false, web: false,
    why: { extension: 'Planned: Claude and ChatGPT in the browser.', web: 'Shows as screen text only.' } },
  { key: 'sessions', label: 'Sessions: save, open, rename, delete', windows: true, extension: true, web: true },
  { key: 'share', label: 'Share sessions as files (JSON / TXT) and import them', windows: true, extension: true, web: true },
  { key: 'choose_folder', label: 'Choose the folder sessions are saved in', windows: true, extension: false, web: false,
    why: { extension: 'Sessions are kept in the browser; download a session’s JSON to keep a file.', web: 'Sessions are kept in the container’s data volume.' } },
  { key: 'install_app', label: 'Install as an app (own window and taskbar icon)', windows: true, extension: false, web: true,
    why: { extension: 'It already lives in the browser toolbar.' } },
  // 'ai' = available once an AI model is connected (Settings > AI model); otherwise shows NO_AI
  { key: 'ask', label: 'Ask AI about your activity', windows: 'ai', extension: 'ai', web: 'ai' },
  { key: 'engagement', label: 'Engagement: people you messaged, posted to or viewed, grouped by person', windows: 'ai', extension: 'ai', web: 'ai' },
  { key: 'ai_summary', label: 'AI summary of each session', windows: 'ai', extension: 'ai', web: 'ai' },
  { key: 'profile_pictures', label: 'Profile pictures of the people you engaged with', windows: 'ai', extension: 'ai', web: 'ai' },
];

// Words that must differ because the thing differs (a browser has sites and tabs, not apps and
// windows). Keyed by element selector, or by `msg:<id>` for strings app.js builds. Anything not
// listed here reads the same in every flavour.
export const TEXT = {
  windows: {},
  extension: {
    '#startMenu [data-mode="all"] small': 'Every tab in this browser',
    '#startMenu [data-mode="pick"] b': 'Choose sites…',
    '#startMenu [data-mode="pick"] small': 'Pick from the tabs open right now',
    '#typingOpt + span small': 'Typed text is saved in this browser. Password, card and one-time-code fields are never recorded.',
    '#shotsOpt + span small': 'Saves a screenshot of the visible tab when what’s on it changes, so you can review it later. Screenshots show private messages too and use disk space (very roughly 5–25 MB per hour).',
    '#pickerSub': 'Select one or more sites or tabs. Other sites are noted only as “switched away”.',
    '#settingsSub': 'Stored in this browser.',
    '#editLabel': 'Sites',
    '#editBtn@title': 'Add or remove sites while recording',
    'msg:pickWholeApps': 'Whole sites',
    'msg:pickWindows': 'Tabs',
    'msg:pickNone': 'Select at least one site or tab',
    'msg:pickFinding': 'Finding open tabs…',
    'msg:pickWholeTitle': 'Every page on {name}, including ones opened later',
    'msg:deleteSession': 'It is removed from this browser. This can’t be undone.',
    'msg:serverDown': 'The extension isn’t answering — reload this page',
    '.tag-local@title': 'All data stays in this browser',
  },
  web: {
    '#startMenu [data-mode="all"] b': 'Share and record…',
    '#startMenu [data-mode="all"] small': 'Pick a screen, window or tab in your browser’s share dialog',
    '#shotsOpt + span small': 'Keeps a picture of what you share each time it changes, so you can review it later. Screenshots show private messages too and use disk space (very roughly 5–25 MB per hour).',
    '#settingsSub': 'Stored in the container.',
    '#setBrowser .set-help': 'In the container’s data volume (/data), on the machine running it. Nothing is sent anywhere else. Use JSON on a session in the Sessions tab to keep a copy as a file.',
    'msg:deleteSession': 'It is removed from the container, with its screenshots. This can’t be undone.',
    'msg:serverDown': 'Can’t reach the server — trying again',
    '.tag-local@title': 'Recordings stay in this deployment’s storage, not in a public cloud',
  },
};

// The web container can have an AI model read each step off the shared screen ("seen on screen").
const WEB_VISION = {
  typing: ['partly', 'Read off the shared screen by the AI model and marked “seen on screen”; typing that never shows (like passwords) isn’t captured.'],
  record_desktop: ['partly', 'Apps and windows inside what you share (a VM window too), named by the AI model from the picture.'],
};

const base = (flavour) => (flavour === 'extension' || flavour === 'web' ? flavour : 'windows');

// status.features for a flavour. `ask` can be switched on in a development copy (SP_FEATURE_ASK).
// ai: an AI model is connected. visionAi: it (or the vision model) can see pictures.
// screenReader: the web container reads each step off the shared screen with it.
export function featuresFor(flavour, { ai = false, visionAi = ai, screenReader = false } = {}) {
  const f = base(flavour);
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
  if (f === 'web' && screenReader && ai) for (const [k, [v, w]] of Object.entries(WEB_VISION)) { caps[k] = v; why[k] = w; }
  return {
    flavour, storage: { extension: 'browser', web: 'server' }[f] ?? 'folder', ask: caps.ask === true, ai, caps, why, text: TEXT[f],
    // how recording starts: 'screen-share' = the page asks the browser to share a screen, window
    // or tab and sends what it sees to the server (web); null = the backend records by itself
    capture: f === 'web' ? 'screen-share' : null,
    list: CAPABILITIES.map((c) => ({ key: c.key, label: c.label })),
  };
}
