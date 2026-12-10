# Keeping the flavours the same

Activity Log ships as:

| Flavour | What it is | Built from |
|---|---|---|
| **Windows app** | Local server (`sp-viewer.mjs`) + screenpipe recorder, opened in the browser | source tree |
| **Installable app (PWA)** | The Windows app installed as its own window | same server, `viewer/manifest.webmanifest` |
| **No-admin Windows install** | The Windows app copied into your user profile by PowerShell | `dist/ActivityLog-windows` |
| **Browser extension** | Records this browser only; its background worker serves the same `/api` | `dist/extension` |
| **Web container** | Docker image you open in any browser; records a screen, window or tab you share | `web/`, `dist/web` |

**Rule: a change is finished only when `npm test` passes.** It builds every flavour, tests each
one, then opens the same session file in all of them and requires the screens to match element
for element and pixel for pixel.

## How the flavours stay the same

1. **One UI.** `viewer/index.html`, `app.js` and `style.css` are used by every flavour unchanged.
   The build fails if UI files appear in `extension/` or `web/`, or if the extension's page differs from
   `viewer/index.html` by more than its three loader lines.
2. **One feature list.** `features.mjs` says what each flavour can do (`CAPABILITIES`) and the few
   words that differ (`TEXT`: a browser has *sites and tabs*, not *apps and windows*). The UI reads
   it from `/api/status` and never checks which flavour it is: the build fails if `app.js`
   compares the flavour by name.
3. **One API.** Every `/api/...` route the UI calls must be answered by `sp-viewer.mjs` (Windows,
   from screenpipe) and by `event-api.mjs` (checked at build time). `event-api.mjs` is one
   implementation shared by the extension (IndexedDB) and the web container (SQLite), so those two
   can't answer differently; each adds only how it records.
4. **One AI.** Settings, Ask AI, Engagement and AI summary are `ai-service.mjs`, used unchanged by
   `sp-viewer.mjs` and `event-api.mjs`; each flavour only says where its data and pictures come from.
   Whether they're on depends on a model being connected, never on the flavour.
5. **One data format.** Sessions use `session-format.mjs` everywhere, so a session from any
   flavour opens in any other.

## Adding or changing something

- **A feature every flavour can have:** build it in `viewer/`, `sp-viewer.mjs` and `event-api.mjs`. Done.
- **A feature one flavour can't have:** add it to `CAPABILITIES` in `features.mjs` with `false` and
  a `why` for that flavour, and put `data-needs="<key>"` on its UI (or check `can('<key>')` in
  `app.js`). It then shows in Settings › *What this version can do* with the reason, the same way
  in every flavour.
- **Wording that must differ:** add it to `TEXT` in `features.mjs`: an element selector, or
  `msg:<id>` used through `T('<id>', 'default')` in `app.js`. Nothing else may differ.
- **A new screen or dialog:** add a `snap(...)` for it in `test/parity.mjs` so it's compared too.

## Commands

```
npm install                      # once: the test driver (playwright-core)
npx playwright-core install chromium chromium-headless-shell   # once, if no Chromium is installed
npm run build                    # dist/: extension + Windows install, with the parity checks
npm test                         # everything (about 10 minutes)
npm run test:parity              # build checks + cross-flavour comparison only (about 2 minutes)
node test/run.mjs --keep         # keep test/.out: logs, snapshots, screenshots of every flavour
```

When the comparison fails it prints the first differing elements (text, style or position) and
the two screenshot paths in `test/.out/parity/<flavour>/`.

## What the comparison does not cover

- The app bar's recording status (depends on the machine running the tests, not the flavour).
- Recording itself, which is different by nature (screenpipe vs the browser). Each recorder has
  its own tests (`test/flavours/`, `test/ui/`), and both must produce the same action types
  (`toActions` in `actions.mjs` is shared).
- Running the PowerShell installer: run `windows/Install-ActivityLog.ps1` with `-InstallDir` /
  `-DataDir` pointing at a test folder when the installer changes.
