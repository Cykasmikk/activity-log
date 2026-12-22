# Keeping the UI consistent

Activity Log ships as one flavour: the **web container** (`web/server.mjs` on SQLite, a Docker image you open in
any browser and can install as an app; it records a screen, window or tab you share). The Windows app and the
browser extension were dropped; their last code is at git tag `archive/multi-flavour`, and the seams below are kept
so a flavour can be added again without touching the UI.

**Rule: a change is finished only when `npm test` passes.** It builds the container, runs the unit and UI suites,
then drives every screen and dialog and requires each to match its committed baseline in `test/baselines/web/`
element for element (structure, text, computed styles, position) and pixel for pixel.

## The seams that stay

1. **One UI.** `viewer/index.html`, `app.js`, `network.js` and `style.css`. The build fails if files other than the server's
   appear in `web/` (git-ignored local files such as `web/.env` are not shipped and don't count).
2. **One feature list.** `features.mjs` says what the flavour can do (`CAPABILITIES`) and the few words that depend
   on how it records (`TEXT`). The UI reads it from `/api/status` and never checks which flavour it is: the build
   fails if `app.js` or `network.js` compares the flavour by name. Use `can('<key>')` or `data-needs="<key>"`.
3. **One API.** Every `/api/...` route the UI calls must be answered by `event-api.mjs` (checked at build time); AI
   routes by `ai-service.mjs`.
4. **Shared modules stay browser-safe.** `actions`, `ai-client`, `ai-service`, `event-api`, `engage`, `ask-agent`,
   `session-format`, `features` and `redact` have no `node:` imports, no `process`, no `Buffer` (checked at build
   time), so a future extension can load them again.
5. **One data format.** Sessions go through `session-format.mjs`.
6. **Enterprise-only UI comes from server data, never the flavour.** The signed-in badge and the sign-in-expired prompt
   appear from `status.account` / a `401 {"error":"not signed in"}`; the *Training data* view is built only when
   `status.account.trainingAdmin === true` (no DOM otherwise). Single-user mode never sends these, so its screens match
   their baselines.

## Adding or changing something

- **A feature:** build it in `viewer/` and `event-api.mjs` (or `ai-service.mjs`).
- **A feature the flavour can't have (yet):** add it to `CAPABILITIES` with `false` and a `why`, and put
  `data-needs="<key>"` on its UI (or check `can('<key>')`). It shows in Settings › *What this version can do*.
- **A new screen or dialog:** add a `snap(...)` for it (and its name to `SCREENS`) in `test/ui/web-regression.mjs`,
  then `node test/ui/web-regression.mjs --update` and commit the new baseline.
- **A UI change that is meant to happen:** regenerate the baselines with `--update` in the same change and check the
  new PNGs/JSON in the diff. Only in a UI slice the owner has approved.
- **Adding a flavour back:** see the comment at the top of `features.mjs`.

## Commands

```
npm install                      # once: the test driver (playwright-core)
npx playwright-core install chromium chromium-headless-shell   # once, if no Chromium is installed
npm run build                    # dist/web, with the build guards
npm test                         # everything (about 5 minutes)
npm run test:ui                  # build guards + web UI regression only (about 1 minute; alias: --only parity)
node test/run.mjs --update       # rewrite test/baselines/web/ from the current UI
node test/run.mjs --keep         # keep test/.out: logs, snapshots, screenshots
```

When the comparison fails it prints the first differing elements (text, style or position) and the baseline and
current screenshot paths (`test/.out/web-regression/`).
