// What each flavour of Activity Log can do: the ONE place this is decided.
//
// Flavours:  windows   = the Windows app (sp-viewer.mjs + screenpipe), also what the installable
//                        app (PWA) and the no-admin PowerShell install run
//            extension = the browser extension (records this browser only)
// All flavours share one UI (viewer/) and one session format (session-format.mjs). The UI never
// asks "which flavour am I?": it reads status.features (built here) and shows or hides things
// by capability, so a new feature is either everywhere or declared here as missing, with the
// reason the UI shows. test/run.mjs fails if the flavours drift (see PARITY.md).

// supported: true | false. why: shown in Settings > "What this version can do" when false.
export const CAPABILITIES = [
  { key: 'record_browser', label: 'Websites you visit, clicks and scrolling', windows: true, extension: true },
  { key: 'record_desktop', label: 'Desktop apps outside the browser', windows: true, extension: false,
    why: { extension: 'A browser extension can only see this browser.' } },
  { key: 'pick_scope', label: 'Choose what to record (apps, windows or sites)', windows: true, extension: true },
  { key: 'typing', label: 'What you type (optional)', windows: true, extension: true },
  { key: 'password_safe', label: 'Password fields never stored', windows: 'partly', extension: true,
    why: { windows: 'The action log hides them, but the recorder’s own database keeps typed text.' } },
  { key: 'screen_text', label: 'Text on screen (searchable)', windows: true, extension: true },
  { key: 'screenshots', label: 'Keep screenshots with a session (optional)', windows: true, extension: true },
  { key: 'save_shots_later', label: 'Save screenshots after a session has ended', windows: true, extension: false,
    why: { extension: 'Screenshots exist only if “Keep screenshots” was ticked before recording.' } },
  { key: 'audio', label: 'Speech from the microphone and speakers', windows: true, extension: false,
    why: { extension: 'Not available to browser extensions.' } },
  { key: 'ai_chat', label: 'AI chat replies (Claude desktop app)', windows: true, extension: false,
    why: { extension: 'Planned: Claude and ChatGPT in the browser.' } },
  { key: 'sessions', label: 'Sessions: save, open, rename, delete', windows: true, extension: true },
  { key: 'share', label: 'Share sessions as files (JSON / TXT) and import them', windows: true, extension: true },
  { key: 'choose_folder', label: 'Choose the folder sessions are saved in', windows: true, extension: false,
    why: { extension: 'Sessions are kept in the browser; download a session’s JSON to keep a file.' } },
  { key: 'install_app', label: 'Install as an app (own window and taskbar icon)', windows: true, extension: false,
    why: { extension: 'It already lives in the browser toolbar.' } },
  { key: 'ask', label: 'Ask AI about your activity', windows: false, extension: false,
    why: { windows: 'Coming next: connect a model.', extension: 'Coming next: connect a model.' } },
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
  },
};

const base = (flavour) => (flavour === 'extension' ? 'extension' : 'windows');

// status.features for a flavour. `ask` can be switched on in a development copy (SP_FEATURE_ASK).
export function featuresFor(flavour, { ask = false } = {}) {
  const f = base(flavour);
  const caps = {}, why = {};
  for (const c of CAPABILITIES) {
    const v = c.key === 'ask' ? ask : c[f];
    caps[c.key] = v;
    if (v !== true && c.why?.[f]) why[c.key] = c.why[f];
  }
  return {
    flavour, storage: f === 'extension' ? 'browser' : 'folder', ask, caps, why, text: TEXT[f],
    list: CAPABILITIES.map((c) => ({ key: c.key, label: c.label })),
  };
}
