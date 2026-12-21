# UI audit: live click-through and element usefulness

> **Historical:** written for the multi-flavour app (Windows app, browser extension, screenpipe, Ollama; tag
> `archive/multi-flavour`). See [README.md](../README.md) for what Activity Log is today: one web container.

**Scope.** Every visible screen, tab, button, menu, drawer, dialog and form of the shared UI (`viewer/`) as
the **web container** serves it, driven with Playwright against the real `web/server.mjs`:

- **Local mode**: no sign-in, a fake OpenAI-compatible model, screen share stubbed with a canvas.
- **Production mode**: `REGION=east`, `OIDC_MODE=oidc` against a local mock PingFederate
  (`test/lib/mock-idp.mjs`: discovery, JWKS, PKCE S256, RS256 tokens, end-session), required group,
  AI egress enforced with `AI_ALLOWED_HOSTS`.

The click-through is permanent: `test/ui/enterprise-ux.mjs` (registered in `test/run.mjs`) repeats
every step in this document on each run and fails on any regression. Run it on its own with
`node test/ui/enterprise-ux.mjs`. It writes screenshots to `test/.out/ui-audit/`.

> `node test/run.mjs` empties `test/.out` when it starts. To look at the screenshots after a full run,
> run `node test/ui/enterprise-ux.mjs` afterwards (or the full `npm test`, which runs it).

**Grades.**
- **KEEP**: works, is useful, is labelled and reachable by keyboard; no change.
- **SIMPLIFY**: works, but adds friction or little value; recommendation recorded, not changed here
  because changing it would change the other flavours or needs an owner decision.
- **FIX**: was broken, misleading or inaccessible; fixed in this slice and covered by a test.

## Summary

| | Count |
|---|---|
| Controls and states graded | 83 |
| KEEP | 66 |
| SIMPLIFY (recorded, not changed) | 5 |
| FIX (fixed in this slice) | 12 rows, 11 distinct fixes (F1–F11) |
| Automated checks in `enterprise-ux.mjs` | 108 |

All fixes go through the shared UI and `features.mjs` wording, so they apply to every flavour where
they're relevant. The cross-flavour parity run still reported "all flavours match" at the time. (Since 0.2.0 the
web container is the only flavour: the parity run is replaced by `test/ui/web-regression.mjs`, and the other
flavours' code is at tag `archive/multi-flavour`.)

## Fixes applied

| # | Where | What was wrong | Fix | Test |
|---|---|---|---|---|
| F1 | Start recording menu | In the web container the keyboard focus and the "default" highlight went to **Choose windows…**, which this version hides, so Enter on open did nothing visible and focus was lost. | The default is the first item this version offers; opening the menu focuses the first *visible* item. | "Start recording: menu opens…", "Escape closes the menu…" |
| F2 | Sessions header | **Change folder** showed in versions that can't choose a folder (extension, web) and did nothing useful there. | Shown only when `can('choose_folder')`. | "no Change folder link…" |
| F3 | Sessions rows | Open / Rename / Pictures / JSON / TXT / × were read as bare "Open", "JSON", "×" by screen readers: with several sessions you couldn't tell which row they belonged to, and × had no name at all. | Each button's accessible name includes the session name ("Delete Case 48213 review") and keeps its visible text (WCAG 2.5.3, so voice control can say "TXT"). | "every row button names its session…" |
| F4 | Delete session confirm | Every version said "The recording itself stays in screenpipe", which is false in the extension and web container. | Per-version wording through `TEXT` (`msg:deleteSession`). The Windows wording is unchanged. | "Delete asks first, in this version's words" |
| F5 | Load-error banners | Some said **Retry**, others **Try again**. | All say **Try again**. | Timeline / Sessions / Engagement "Try again" checks |
| F6 | Settings dialog | In the extension and web container the dialog opened with focus left behind it on the page, because an early `return` skipped the focus step and the first field was hidden. Keyboard and screen-reader users started outside the dialog. | Focus goes to the first visible field (folder, then AI address, then Close). | "Settings: focus moves into the dialog" |
| F7 | Settings › storage help | **How much space will I need?** vanished in the web container: its per-version description replaced the whole paragraph, link included. | The link is its own paragraph, so the description can change without removing it. | "Storage help: opens on top of Settings…" |
| F8 | AI summary | No way to copy the summary; you had to select text across several blocks. | **Copy** button (shown only when there is a summary) copies the text, timed points and the engagement line. | "AI summary › Copy…" |
| F9 | Status pill after sign-in expiry | The "Your sign-in has expired" alert came up, but the status pill kept saying "Not recording" or "Viewer server stopped — run node sp-viewer.mjs" until the next status poll. | The first 401 (from any request) sets the pill to **Signed out** at once; the "server stopped" text is per-version (`msg:serverDown`). | "expired sign-in…; status says Signed out" |
| F10 | Timeline after sign-in expiry | The empty timeline said "Recording is off" and offered **Start recording…**, which can't work while signed out. | It says **Sign in to see your activity** with a **Sign in again** button. Only a server with sign-in can cause this state. | "the timeline asks you to sign in again…" |
| F11 | "Local" badge tooltip | Said "All data stays on this PC" in every version, which is wrong for the extension and the container. | Per-version tooltip through `TEXT` (`.tag-local@title`). | "Local badge: tooltip says where this version keeps data" |
| F12 | Expired sign-in alert overlap (visual audit) | Floating `#authAlert` sat at `top: 64px`, slicing across the `Sessions / Engagement / AI summary` view tabs. | Anchored `.auth-alert` cleanly at `bottom: 24px` (zero overlap with tabs or cards). | "expired sign-in: stale account badge hidden and alert does not overlap view tabs" |
| F13 | Stale account badge while signed out (visual audit) | On `401` sign-in expiry, `#account` still showed `Ana Analyst · Sign out` next to `Signed out` in the app bar. | `signedOut()` hides `#account` immediately; `renderAccount()` restores it after re-auth. | "expired sign-in: stale account badge hidden and alert does not overlap view tabs" |

## Click-through matrix

### Top app bar

| Control | Grade | Finding |
|---|---|---|
| Skip to activity | KEEP | First Tab stop, slides into view, Enter moves focus to the activity area. |
| "Local" badge | FIX (F11) | Tooltip was wrong outside Windows. |
| Filter box (`/`) | KEEP | Filters the current view as you type; Enter searches all history; `/` focuses it. |
| Live / date picker | KEEP | Live is pressed by default; the date picker loads a past day. |
| Account badge + **Sign out** (OIDC/proxy only) | KEEP | Initials + name; Sign out is a real `POST /auth/logout` form with the label "Sign out Ana Analyst"; it ends the PingFederate session and returns to the app. Never shown without sign-in, so the other versions are pixel-identical. |
| Theme button (`#themeBtn`, new) | KEEP | Switches dark ↔ light at once, says which theme it switches to ("Switch to light theme"), is remembered across reloads (`sp.theme`), and follows the OS until first used. Tested by mouse and by Enter. |
| Settings button | KEEP | Opens Settings; focus returns to it on close. |
| Ask AI button (`A`) | KEEP | Opens the drawer with the cursor in the question box. |
| Status pill | FIX (F9) | Now says Signed out as soon as the sign-in expires. |
| Start recording (split button) | KEEP | Opens the share picker directly. |
| Start recording menu | FIX (F1) | Focus/default sat on a hidden item. |
| Menu › Share and record… / name / screenshots options | KEEP | The name appears in the pill ("Recording · Audit run"); screenshots are taken on change. |
| Menu › Choose windows, typing (`data-needs`) | KEEP | Hidden in the web container because it can't do them; the capability list says why. |
| Stop | KEEP | Stops sharing; screen readers hear "Recording stopped"; Start comes back. |
| **SIMPLIFY S1**: Start menu with one offered mode | SIMPLIFY | In the web container the menu holds one mode plus two options, so the chevron could be dropped there. Not changed: the split button is part of the shared layout the parity run compares, and the options (name, screenshots) are still useful. |

### Timeline

| Control | Grade | Finding |
|---|---|---|
| App group header (collapse/expand) | KEEP | Click or Enter toggles; `aria-expanded` follows. |
| Thumbnail (Enter / Space) | KEEP | Opens the capture drawer with focus inside; Tab is trapped; Escape returns focus to the thumbnail. |
| Quote (Enter / Space) | KEEP | Expands/collapses long text; `aria-expanded` follows. |
| Show earlier | KEEP | Reveals hidden rows of a long group; absent when not needed. |
| Load earlier activity | KEEP | Asks the server for the hours before the oldest shown, then the button is usable again; says so when there's nothing earlier. |
| Applications list (sidebar) | KEEP | Filters to one app, **Clear** restores; `aria-pressed` follows. |
| Event types (sidebar) | KEEP | All off gives "Nothing matches these filters" with **Clear filters**, which restores everything. |
| KPI tiles | KEEP | Read-only summary; dashes while loading or signed out. |
| Empty state "Recording is off" | KEEP | Start recording… and Open last session are the two useful next steps. |
| Empty state while signed out | FIX (F10) | Offered Start recording, which can't work. |
| Load error banner › Try again | FIX (F5) | Wording unified; retry recovers (tested with forced 503s). |

### Actions

| Control | Grade | Finding |
|---|---|---|
| Action list | KEEP | Numbered steps with times and apps. |
| Filter (shared filter box) | KEEP | Narrows the list and the count ("7 actions"). |
| JSON toggle | KEEP | Shows the filtered actions as JSON. |
| Copy | KEEP | Copies the JSON; toast "JSON copied". |
| Download | KEEP | Saves the same JSON. |

### Sessions

| Control | Grade | Finding |
|---|---|---|
| Import | KEEP | Imported session appears, marked Imported. |
| Change folder | FIX (F2) | Shown where it can't work. |
| Folder / storage line | **SIMPLIFY S2** | In the web container it repeats what Settings already says ("Stored in the container"). Kept: it's the same line in every version and costs one row. |
| Row checkbox → Open selected | KEEP | Enabled only when something is ticked. |
| Open all | **SIMPLIFY S3** | With one session it does the same as Open. Could be hidden below two sessions; not changed because the parity snapshot includes the row layout. |
| Open | KEEP | Opens in Actions with a "Viewing session…" banner and **Back to live**. |
| Rename | KEEP | Enter saves on the server; Escape cancels without saving (both tested). |
| Pictures | KEEP | Saves screenshots of that session. |
| JSON / TXT | KEEP | Download the session file / plain-text log. |
| Leave out profile pictures | KEEP | The JSON has no `jpeg_base64`. |
| Row buttons (Open … ×) | FIX (F3) | No session name in their accessible names; × had none at all. |
| × Delete | FIX (F4) | Confirm text wrong outside Windows; deletes on the server after confirming. |
| Load error › Try again | KEEP | Recovers. |

### Engagement

| Control | Grade | Finding |
|---|---|---|
| Summary line + Look again | KEEP | Says the AI found these, so check before relying on them. |
| Suggested match › Same person | KEEP | Joins the two people. |
| Suggested match › Not the same | KEEP | The suggestion goes; nobody is joined. |
| Same person as… dropdown | KEEP | Merges (3 → 2 people). |
| Platform chip × (split) | KEEP | Separates them again. |
| Platform chips (links) | KEEP | `https`, `target=_blank`, `rel=noopener`. |
| Profile picture → picker | KEEP | Opens the picture picker. |
| Picker › Remove picture | KEEP | Removes the picture; absent when there isn't one. |
| Picker with no candidates | KEEP | Says no pictures were found yet and that they are cut from screenshots of the conversation or profile, which tells you how to get one. (Considered for SIMPLIFY; the explanation is worth the click.) |
| Load error › Try again | KEEP | Recovers. |

### AI summary

| Control | Grade | Finding |
|---|---|---|
| Summary text + timed points | KEEP | |
| Copy | FIX (F8) | Was missing. |
| Regenerate | KEEP | Offered when a model is connected; produces a new summary. |
| Loading / no model / error states | KEEP | Loading placeholder; without a model it points to Settings. |

### Ask AI drawer

| Control | Grade | Finding |
|---|---|---|
| Question box + Ask | KEEP | Cursor starts here; the answer arrives; `aria-busy` clears; screen readers hear "Answer: …". |
| Model line | KEEP | Says where questions go (this computer, or the named model and host). |
| Focus trap / Escape | KEEP | Tab stays inside; Escape returns focus to Ask AI. |
| Closed drawer | KEEP | Never reached by Tab (`inert`). |

### Settings dialog

| Control | Grade | Finding |
|---|---|---|
| Opening focus | FIX (F6) | Stayed behind the dialog outside Windows. |
| Where sessions are kept | KEEP | Web: "Stored in the container"; one Close button, nothing to choose. |
| How much space will I need? | FIX (F7) | Missing in the web container. |
| Storage help dialog | KEEP | Opens on top; focus on Got it; Escape closes only the help. |
| AI model › Address / Key / Model / Vision model | KEEP | |
| AI model › invalid address | KEEP | Says why. |
| AI model › Test | KEEP | "Works." |
| AI model › Save model | KEEP | "Connected"; Disconnect appears. |
| AI model › Disconnect | KEEP | Clears the saved model. |
| AI model › egress refusal (production) | KEEP | Server answers 400 `ai_egress`; the Address is marked invalid, focused, described by the message, which says to use the address the administrator gave for this region; editing clears the mark; an allowed internal address saves. |
| This model runs on this computer | **SIMPLIFIED (S4)** | Now a switch, *Runs locally on this machine*, with the Ask AI privacy notice it changes spelled out. Hidden when the deployment enforces the AI egress policy (`/api/ai` says `managed: true`), where the model is never on the user's computer. |
| What this version can do | KEEP | Every mark has a spoken Yes/Partly/No; the reasons explain the gaps. |
| Sites and apps toggles | KEEP | Switching saves immediately. |
| Keep screenshots / privacy toggles | KEEP | Saved through the same settings call. |
| Focus trap / Escape | KEEP | Escape closes; focus returns to the Settings button. |

### Settings overhaul (live model picker)

The user rejected the Settings dialog ("free text for model selection? do better"). It is now a 780 px
two-pane dialog, the same in all four versions:

| Control | Grade | What changed |
|---|---|---|
| Tab rail (AI model, Storage, Sites & apps, Capabilities) | NEW | `role="tablist"`, roving focus, Arrow keys / Home / End, panels labelled. Becomes a sideways strip under 720 px. Opens on Storage where a folder can be chosen (Windows), on AI model elsewhere; *Change folder* and AI prompts open the matching tab. |
| AI model status card + tab dot | NEW | *Connected · model on host*, *Not connected*, *Not answering* or *Model not listed*; dot green / neutral / red; the tab's accessible name includes the state. |
| Endpoint URL + Fetch models | NEW | The server lists the endpoint's `GET /models` (`POST /api/ai {listModels}`, egress policy applied). Also runs when Settings opens and when you leave the field. A 400 `ai_egress` marks and focuses the field. |
| API key + Show/Hide | NEW | `aria-pressed` toggle; *Saved — leave blank to keep it* when a key is stored. |
| Primary model | **FIX** (was free text) | A picker of the endpoint's models (sorted, at most 200). Also lists the saved model if the endpoint doesn't, and *Custom model ID…*, which shows the text box only when chosen or when nothing is listed. |
| Vision model | **FIX** (was free text) | *Same as primary model* by default, the same list, *Custom vision model…*. |
| Test connection / Save model / Disconnect | KEEP | One action bar; Test also refreshes the list. |
| Storage | KEEP + NEW | Usage card with a meter (used vs. free space on the volume or browser quota) and the *How much space* link. The Windows folder picker is unchanged. |
| Sites & apps | FIX | An empty-state note instead of a missing section. |
| Fetch models while a quiet fetch runs | FIX | Clicking Fetch straight after typing the address used to be swallowed by the fetch started on leaving the field. That fetch is now skipped when focus moves to Fetch / Test / Save, and the button stays clickable. |

### Branded sign-in screen (web container)

The user asked "where's the sign in screen?": before, `oidc` bounced straight to PingFederate and `basic`
used the browser's own password box. `GET /auth/signin` (`web/signin.mjs`) is now one self-contained,
script-free page in Patina (Deep Teal, or Paper following the OS), with a cut-corner region tag:

| State | Grade | Finding |
|---|---|---|
| Start (oidc) | NEW | *Sign in with PingIdentity SSO* → `/auth/login?return=…`. It is the first thing Tab reaches. |
| Start (basic) | NEW | A password form with a one-off form token and same-origin check. 10 wrong tries per client per 5 minutes, then 429. Success sets an HMAC-signed HttpOnly SameSite=Lax cookie. Curl/API clients keep HTTP Basic. |
| Signed out | **FIX** | Sign out used to land on PingFederate's own page. It now returns to *You have been signed out* with *Sign in again* and does not sign in again automatically. |
| Access restricted (403) | **FIX** | Was raw JSON. Now a card explaining the account isn't in an authorized group, with *Try another account* (`prompt=login`). |
| Cancelled / failed / expired / unavailable (503) | **FIX** | Were raw JSON on `/auth/callback`. Browsers now land on a readable card with *Try again*; API clients still get JSON. |
| Wrong password (basic) | NEW | Re-rendered with the error, field `aria-invalid` and described. |
| Basic-mode badge | NEW | *Shared password* with Sign out in the top bar. |

### Sign-in and error states

| State | Grade | Finding |
|---|---|---|
| First visit (OIDC) | **CHANGED** | Lands on the sign-in screen; *Sign in with PingIdentity SSO* goes through PingFederate (PKCE S256, one code exchange) and back to the page asked for. |
| Sign-in expired alert + Sign in again | KEEP | Returns through PingFederate to the same page; the alert goes. |
| Status pill / timeline while signed out | FIX (F9, F10) | |
| Alert position & stale account badge | FIX (F12, F13) | Moved `#authAlert` to `bottom: 24px` (no tab overlap) and hid `#account` immediately on `signedOut()`. |
| Sign out | KEEP | `POST /auth/logout`, PingFederate end-session with `post_logout_redirect_uri` = `/auth/signin?signed_out=1`, no session cookie left. |

### Responsive

| Check | Grade | Finding |
|---|---|---|
| 1360 px, dark | KEEP | No horizontal overflow in any view or Settings; no page or console errors. |
| 375 px, light | KEEP | Same. The view switcher scrolls sideways by design ("AI summ…" is cut at the edge as a scroll hint). |
| 1360 px, chosen light / chosen dark | KEEP | No horizontal overflow in any view or Settings in either theme, after a reload; no page or console errors. |

## Screenshots

Rendered after the fixes by `node test/ui/enterprise-ux.mjs`, in `test/.out/ui-audit/`:

| File | Shows |
|---|---|
| `desktop-timeline.png` | 1360 px, dark, live timeline after a screen-share recording |
| `mobile-timeline.png` | 375 px, light, same timeline |
| `engagement-desktop.png` | Engagement with the imported session: suggestion, people, platform chips |
| `settings-egress-error.png` | Settings in production: a public AI address refused, field marked and explained |
| `oidc-account-badge.png` | App bar signed in through PingIdentity: initials, name, Sign out |
| `oidc-session-expired.png` | Sign-in expired: alert, Signed out pill, timeline asking to sign in again |
| `desktop-timeline-light.png` | 1360 px, light theme chosen with the theme button, live timeline |
| `settings-redesign.png` | Settings › AI model: status card, endpoint + Fetch models, key, model pickers from `/v1/models` |
| `settings-storage.png` / `settings-capabilities.png` | Settings › Storage (usage card + meter) and › Capabilities |
| `signin-oidc-dark.png` / `signin-oidc-light.png` | The sign-in screen (OIDC, region east), OS dark and light |
| `signin-oidc-signed-out.png` | After Sign out: *You have been signed out* |
| `signin-oidc-forbidden.png` / `signin-oidc-failed.png` | Access restricted (dark) and sign-in failed (light) cards |
| `signin-basic-error.png` | Shared-password sign-in after a wrong password (light) |
| `settings-appearance.png` | Settings › Appearance: the four Patina palettes and Deep / Paper / Match system |
| `palette-burgundy-light.png` / `palette-ink.png` | The timeline in Burgundy Paper and in Deep Ink |

## Visual redesign: Patina Design System

The metallic pass was replaced, before release, by the owner's Patina Design System (`viewer/style.css`,
the sprite and logo in `index.html`, the palette logic in `app.js`, and `web/signin.mjs`). It applies to all
four versions alike; `node test/run.mjs --only parity` reports all flavours match, including a new
`settings-appearance` snapshot.

- **Themes.** The eight Patina themes are copied verbatim from `tokens.css`: Teal (`dark`/`light`), Black,
  Burgundy and Ink, each with a Deep and a Paper side. `#themeBtn` flips Deep/Paper (`sp.theme`); Settings ›
  Appearance chooses the palette (`sp.palette`, default Teal) and the mode. With Teal and no mode chosen,
  `data-theme` stays unset and the OS decides; the Paper OS fallback is checked to equal the chosen Paper
  tokens and treatment.
- **The cut.** Buttons are plates lit from the top left (1px sheen, darker floor, 118° sheen gradient) with
  the bottom-right corner cut at 45°. The cut grows from 8 to 12px on hover and focus, focus adds a 2px sea glass
  rule beneath, and pressing sinks the plate 1px. Where `corner-shape: bevel` is supported the corner is a
  real bevel. Primary is bone on Deep and deep teal on Paper, Ask AI is the mid-teal secondary plate, and Stop
  is an oxide-red outline. The chosen view tab, the Local tag, status tags, platform chips, the default
  start-menu row, checkboxes, switch thumbs and toasts carry the cut too.
- **The dissolve.** Search, Settings fields and selects, the Ask composer, name fields and the engagement
  selects are soft wells rising from a crisp 1px bottom rule. On focus the well spreads and the rule becomes
  2px sea glass; invalid fields turn oxide. The current sidebar app and the open Settings tab use the same edge.
- **Containers.** Timeline cards, stat tiles, the Actions/Sessions panels, people cards, menus, dialogs and
  drawers have crisp 10px (dialogs 16px) corners, emboss or float shadows and no cut. Raised panels carry a
  faint hatch in their top-left corner, and a suggested match has its top-right corner folded.
- **Marks.** The backdrop has a pool of light, tide contour lines rising from the lower left and arcs
  ringing the top right. The sidebar dissolves into the page on its right edge over pressed dots, and the app
  bar ends in a fine hatch. All are inline SVG masks scaled by `--texture-strength`. Ambient drift (70s, 52s,
  16s, 9s) runs only under `prefers-reduced-motion: no-preference`. Fetching models shows a tide line along
  the button's floor instead of a spinner.
- **No pills, no glows.** Every `999px` and round radius became a 1–4px square. Status dots (Live, recording,
  AI tab, AI card) are small crisp squares; recording breathes in opacity, never in a halo.
- **Type and icons.** Grenze (display), Familjen Grotesk (sans) and Sometype Mono, with no `@import`; installed
  faces are used where present, otherwise the stacks fall back. The display face sets the wordmark, the page
  title, dialog titles and the sign-in heading. The icons are Patina line icons (24px grid, 1.75px, butt caps,
  miter joins) and keep every `#i-*` id. The Delete × is a filled outline, because overlapping strokes
  rasterized one pixel differently between flavours.
- **Sign-in screen.** Deep Teal (Paper under a light OS), with the backdrop marks, a 16px raised card with a
  hatch corner, the folded Patina mark and display wordmark, and a cut region tag. The CTA is a cut primary
  plate and the password field a dissolve well. Banners are sea glass for signed-out and oxide for
  refused/forbidden/wrong password. Same strict CSP: its only `url()`s are inline `data:` SVG masks.
- **Contrast.** `test/ui/enterprise-ux.mjs` computes every text colour (ink, muted, sea glass, oxide, on-plate)
  against every surface in all eight themes. The worst case is 4.53:1, so everything is AA.
- The installable app's cache is `activity-log-shell-v3`.

## App shell: sidebar navigation and a focused app bar

The app bar used to hold eight unrelated controls, and the view switcher sat in the page header next to
"Activity". The shell is now arranged by purpose, identically in all four versions:

| Area | Holds |
|---|---|
| Sidebar, top | Patina mark, *Activity Log*, Local tag (and Demo data), collapse toggle `#sideToggle` |
| Sidebar, views | `#viewSeg`: Timeline, Actions, Sessions, Engagement, AI summary as rows with line icons; the current view is a dissolving well with a 2px sea glass rule |
| Sidebar, middle | Applications and Event types, scrolling on their own |
| Sidebar, dock | Settings + Theme on one row, Install app where offered, the signed-in account card with Sign out, shortcut hint |
| App bar | drawer button (narrow only), view title `#viewTitle`, search, Live/date, Ask AI, recording status and Start/Stop |
| Page header | range subtitle and the three stat tiles |

- **Collapse (wider than 860px).** `#sideToggle` (`aria-expanded`, *Collapse sidebar* / *Expand sidebar*)
  shrinks the sidebar to a 60px rail: the mark, the five view icons, Settings and Theme. Their names stay in the
  accessibility tree and in tooltips. The choice is kept in `sp.sideCollapsed`.
- **Drawer (860px and below).** `#sideDrawerBtn` (`aria-controls="sidebar"`, `aria-expanded`) slides the sidebar
  over the page behind a scrim and moves focus to the current view; Tab stays inside. Escape, a click on the
  scrim or choosing a view closes it and returns focus to the button.
- F12 (sign-in expiry alert at `bottom: 24px`) is checked not to overlap the view navigation; F13 (the account is
  hidden on `S.signedOut`) is unchanged, now in the dock.
- New checks in `test/ui/enterprise-ux.mjs`: view rows switch views and retitle the app bar; collapse, reload,
  expand with the keyboard; the phone drawer (open, Escape, scrim, choose a view); no overflow at 375 and 1360px.
  New screenshots: `desktop-collapsed.png`, `mobile-drawer.png`; `oidc-account-badge.png` now shows the dock.

## Not covered

- Real PingFederate, real LiteLLM/vLLM and a real cluster: the suite uses a mock IdP and a fake model.
- The Windows-only controls (Choose windows, typing capture, Change folder) were covered by the Windows UI suites;
  they were removed with the Windows app in 0.2.0 (tag `archive/multi-flavour`).
- Screen-reader output was checked through the accessibility tree (names, roles, live-region text), not
  with NVDA/JAWS/VoiceOver.
