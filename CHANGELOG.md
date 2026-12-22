# Changelog

All notable changes to Activity Log are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-12-22

A time ruler for the Timeline, Engagement as a network map, a quick check of the AI-suggested training labels, and a
hardening pass over security, blocking work and race conditions. Still zero runtime npm dependencies and zero public egress; no new settings.

### Added

- **Time ruler** above the Timeline: clock times marked automatically (right across midnight and daylight-saving
  changes), a lane per kind of activity, a playhead that follows scrolling, click / drag / keyboard seeking, zoom and
  Fit. Nobody adds or stores markers; it empties with the Timeline.
- **Network** in Engagement (switch **List | Network**): You in the middle, the people, AI assistants and group chats of
  the open session around you, with what came in and went out. Details with **Show in list**, drag, zoom, fold a group,
  full keyboard control, and the same as a **Table**. While recording, new people appear without moving the others. At
  most 150 are drawn, busiest first; the table has everybody. Drawn by `viewer/network.js`, an adapted copy of the
  owner's Patina design system component.
- **Label check** in the Training data view: the AI's suggested task and its parts, with **Looks good**, **Edit** and
  **Next unchecked**; a Labels column, filter and count. `PUT /api/admin/training/trajectories/<ts-id>/labels`
  (version-checked: 409 when it changed meanwhile; redacted; audited without text) and `checked=yes|no` on list,
  summary and export. Additive header fields in `al-trajectory/1`: `labels_checked`, `labels_checked_at`,
  `labels_edited`, `labels_original`. Data exported before a correction must be exported again to pick it up.
- **AI progress** on Timeline, Actions, Engagement and AI summary: a spinner while the AI reads the screen, how many
  pictures are left and about how long, a note when it has caught up, and a plain warning when no model can be reached.
  Empty pages that are still waiting say so instead of "No actions".
- `test/unit/sanitizer-budget.mjs` times every text sanitizer on 1 MB of hostile input; new suites for `present()` and
  the ruler. CI runs every suite in `test/run.mjs`, and a guard fails when one is left out.

### Changed

- With sign-in, only admins (`OIDC_ADMIN_GROUPS`) can change, test or probe the AI model; with no admin group, nobody can.
- Ask AI: at most two questions at once per person (429 beyond); closing it stops the model call.
- Shutdown shares the grace period out: requests in flight get about half, so a long answer can be cut sooner, and time
  is kept to save every user's work.
- Retention deletes in batches that yield, and autosave reads only what is new, within a memory cap.
- Failed renames, deletes and builds now say so.

### Security

- The request path is read once: a crafted request target or another HTTP method can't get round the admin check on
  the AI settings. The AI service checks the right itself as well.
- AI endpoints that redirect are refused, and the OIDC token exchange never follows a redirect.
- Production regions refuse AI endpoints on the pod itself, however written, unless `AI_ALLOWED_HOSTS` names them.
- AI errors reach the browser as fixed texts; the detail goes to the log.
- Text from screens and messages, window titles included, is marked as quoted data in AI prompts. This lowers the risk
  of injected instructions; it can't remove it.
- Two text cleaners that never finished on long crafted input are cut to size first (AGENTS.md rule 14).

### Fixed

- Starts and stops of a recording run one at a time; an admin's edit and the owner's build can't overwrite each other.
- An admin can't start a summary of a session its owner is still recording.
- Late answers no longer flip the Record button, reopen a preview or replace newer lists.
- While recording, what the AI finds shows on the Timeline as soon as it has read each picture. Results older than the
  newest picture used to stay hidden until Stop.
- **Applications** no longer keeps saying "Shared screen" once the AI has named the app, and a browser's row says on which
  page ("Chrome – Gemini"). A shared tab's placeholder title "Browser tab" is replaced by the real one.
- On a phone, a long recording label no longer pushes Stop off the screen.
- Persian and Indic joiners and combined emoji are kept in names and messages.

### Upgrading from 0.3.0

- Production regions with `oidc` or `proxy` sign-in **don't start without `OIDC_ADMIN_GROUPS`** (the overlays set it).
- An AI endpoint that answers with a redirect must be configured by its final address.
- The database gains one column (`labels_checked`) at first start; existing trajectories count as not checked.

## [0.3.0] - 2026-12-18

Two-sided capture: the record now holds the other side of the conversation (what people, AI assistants and the
system said to the analyst) and, apart from it, what was only seen in passing. Still zero runtime npm dependencies,
zero public egress, no new settings.

### Added

- **Received messages** (`web/vision.mjs`). Each look of the screen reader now returns, next to the user's actions,
  what came in for them: `incoming[]` from a **person** (chat, e-mail, a reply, comment, mention or reaction aimed at
  the user), an **AI** assistant, or the **system** (a dialog, alert, toast, or the output of a command the user ran).
  They are stored as events `kind: 'received'` `{ from, speaker, text, channel, message_kind?, first_seen?, replaces? }`
  after the look's actions. A message on screen for many looks is logged once; an AI answer that streams in and
  terminal output that grows stay **one** event, replaced in place (new id, `replaces`, `first_seen`). The user's own
  sent messages stay their actions, never incoming. The dedupe memory is bounded, emptied when a recording starts and
  forgotten when its session is deleted.
- **Received text is kept verbatim in the user's own events** (owner decision, 2026-12-18): type-checked, stripped of
  control characters and capped, never redacted there. In training it is redacted like all other text
  (`trainingLook`: `redactCap` on texts, speakers, channels and the seen note before anything is stored; rule 29).
- **Seen notes**: each look's low-priority background (others' feed posts, sidebars, search results), events
  `kind: 'seen'` `{ gist, items[] }` (≤ 10 items, ≤ 1500 characters), redacted like OCR text and not repeated look
  to look.
- **Session format**: `received[]` and `seen[]` on saved, downloaded (JSON and text) and imported sessions
  (`session-format.mjs`; a grown message kept once; ≤ 20000 received, ≤ 5000 seen; old files load unchanged). Deleting
  a session cascades its received and seen events.
- **Two-sided Ask AI and summaries**: `my_actions` (kind `all`) gives the conversation both ways in time order, with
  the background in its own labelled block; the AI summary request carries both sides within its budget.
- **Training trajectories**: an observation carries `incoming` (redacted, then capped) and the latest `seen` gist
  (redacted) when something came in since the previous step; additive in `al-trajectory/1`. The training admin `format=chat`
  export puts them in the step's prompt ("Received since the last action", "Background").
- **Two-way engagements** (`engage.mjs`): every engagement has a `direction` (`out` | `in`); new inbound kinds
  `message_received`, `reply_received`, `comment_received`, `mention`, `reaction_received`, built **deterministically**
  from received messages (`applyReceived`), never by the model, by platform: chat and e-mail messages are
  `message_received`; on forums and social sites only what is aimed at the user counts (others' posts are
  background). AI assistants are `ai_agent` participants (never joined with a person); the user's prompt to one is a
  `message_sent` to it. `GET /api/engagement` returns direction, participant type, in/out counts and threads, and
  takes `?type=person|ai_agent` (400 otherwise). Group chats are found from several senders in one conversation.
- **Two-sided Timeline.** What came in reads as inbound: a sea-glass tinted well with a 1px inset ring and an
  incoming glyph (the user's own typed and sent quotes stay plain wells). People get their initials on the rail (hue
  from the name, AA in every theme) and a run of one sender's messages in one conversation shares one label, each
  keeping its time; the channel shows only when it differs from the card's window. AI answers extend the "replied"
  row. Long received messages clamp on whole lines with Show full reply / Show full message / Show less
  (`aria-expanded`, `aria-controls`); a grown answer updates in place and settles once (200 ms, none with
  `prefers-reduced-motion`). System dialogs "said" (alert or info icon); terminal output sits in a monospace,
  keyboard-focusable scroll region opened at its newest line. What was only seen in passing is one muted, collapsed
  line on a dashed node with a disclosure for its items. Card headers count what was received. Saved sessions show
  their `received` / `seen` too.
- **Two-way Engagement view.** Every row carries an in/out glyph and words ("Received message", "Replied to you",
  "Commented on your post", "Mentioned you", "Reacted to your post"; with an AI assistant "Asked" / "Answered"),
  received quotes in the inbound wash, person summaries with in / out counts once something came in, a thread chip
  for group-chat messages on a person's card, an **Agent** plate (sparkle, solid) for AI assistants unlike the dashed
  "AI" (found by the AI) tag, and an All / People / AI assistants segmented control (`aria-pressed`, arrow keys,
  `GET /api/engagement?type=`, kept across refreshes, shown once a session has an AI assistant).
- Tests: `test/unit/two-sided.mjs` (capture, dedupe and joins, verbatim storage, order, format round trip, Ask AI,
  summaries, redacted trajectories, two-way engagements, delete cascade, per-user isolation), `test/ui/timeline-reset.mjs`
  (the Timeline flush), `test/ui/two-sided.mjs` (click-through, keyboard, contrast in Deep and Paper, 390 px),
  fixture `test/fixtures/two-sided-session.json`, two-way cases in `test/unit/engage.mjs`,
  `test/unit/s3-and-segregation.mjs` and `test/ui/day-to-day.mjs`, and seven new UI regression screens
  (`timeline-two-sided`, `timeline-seen-open`, `timeline-two-sided-light`, `timeline-two-sided-mobile`,
  `engagement-two-way`, `engagement-two-way-light`, `engagement-agents`).

### Changed

- **Global admins see all training data.** The regional overlays now list the global admin Ping group (placeholder
  `al-admins`, the same as `OIDC_ADMIN_GROUPS`) in `TRAINING_ADMIN_GROUPS`, so admins (SSO users with extra rights)
  see, export and purge every recording's training trajectory and screenshots to train models, while people who
  record keep their private ops logs. `OIDC_ADMIN_GROUPS` alone still grants nothing in code: a region that needs the
  duties apart lists another group. Identity export stays off (`TRAINING_IDENTITY_GROUPS` empty). README, AGENTS.md
  rule 29, `docs/architecture.md`, `docs/jira-onboarding.md` and `web/README.md` describe the two outcomes.
- **Engagement header**: "People you messaged and who messaged you, what you posted, followed or looked up, grouped by
  person. Found by the AI: check before relying on it." It wraps instead of being cut off (the caveat is always
  visible, also on phones); the filter moves to its own row when space runs out.
- **Event types** (Timeline filters): **Received** and **Seen in passing** join the list (seven in all); AI replies
  count as Received, no longer as Screen content. Clear filters turns all seven back on.
- Engagement labels for inbound kinds read as plain words ("Received message", "Mentioned you", ...).
- UI regression baselines `timeline`, `engagement` and `sidebar` regenerated for the above.

### Fixed

- **The Timeline empties when its session goes**: deleted in this tab, in another tab or browser (told by the
  `/api/stream` live push), or by an admin, its rows, screenshot strips, open drawer, counts and cached captures go
  at once; and when a new recording starts, it empties before the first frame. `resetTimeline()` is the one clearing
  path; a generation token drops any feed, poll or session answer still on its way for what was showing (late answers
  are never rendered).

## [0.2.0] - 2026-12-16

Activity Log is now **one flavour, the web container**, with encrypted object storage, retention, hard deletes
pushed live to every open tab, and a training-data pipeline with its own admin screen and export API. Still zero
runtime npm dependencies, zero public egress, Node 22 built-ins only.

### Removed

- **The Windows app, its installable app (PWA) and the browser extension.** Owner decision: only the web container
  ships. Their last code is at git tag `archive/multi-flavour`; the seams that let a flavour come back (`features.mjs`
  `CAPABILITIES` / `TEXT`, one `/api` in `event-api.mjs`, browser-safe shared modules, `session-format.mjs`) stay and
  are still checked by `build/build.mjs` (see [PARITY.md](PARITY.md)).
  - Gone with them: `sp-viewer.mjs`, `sp-support.mjs`, `sessions.mjs`, `appwatch.mjs`, `focus-apps.txt`,
    `extension/`, `windows/` (installer, `Install.cmd` and its `*.ps1` scripts), the screenpipe and window-picker
    scripts (`start-screenpipe.ps1`, `stop-screenpipe.ps1`, `list-windows.ps1`, `pick-folder.ps1`,
    `watch-claude.ps1`), the demo data (`viewer/demo-data.mjs`) and the extension and Windows icons.
  - The cross-flavour parity suite (`test/parity.mjs`, `test/flavours/*`) and the Windows/demo-only UI tests are
    replaced by `test/ui/web-regression.mjs` (every screen and dialog vs committed baselines in
    `test/baselines/web/`: DOM, computed styles, positions and pixels) and `test/ui/web-journeys.mjs` (the
    web-relevant checks of the removed suites). `npm run test:parity` / `--only parity` remain as aliases of
    `--only ui`.

### Added

- **Single-session view.** Opening a session scopes the whole viewer to it: Timeline, stats, Applications, Actions,
  Engagement, Summary, screenshots and Ask AI answer from that session's own saved record only (Ask AI uses
  `sessionSource()` and says so in its prompt; engagement builds use only pictures inside the session's window).
- **Hard delete with a cascade.** `DELETE /api/sessions/<id>` removes the session, its owner's activity and
  screenshots in its window (never anyone else's), its in-memory pictures and build state, and its encrypted copy in
  object storage. Every delete writes an audit line
  `{ event: "audit", action: "session.delete", actor, session, vb, counts: { events, frames } }` (no content).
- **Live push (`GET /api/stream`, Server-Sent Events, `web/live.mjs`).** `session.deleted` and `session.changed`
  (renamed, shared or unshared, finished, new) reach exactly the open tabs whose person could read the session, so
  every tab drops or refreshes it at once. Messages carry only the event name and the session id. At most 6 streams
  per person (then 429 and polling), a heartbeat every 25 s, and a 10-minute stream life so a tab whose sign-in or
  groups changed is re-checked. Tabs of one browser also tell each other (`BroadcastChannel`). Without the stream,
  a 404 for an open session clears it (the backstop), and the Sessions list notices rows that went.
- **Encrypted virtual buckets in one S3-compatible bucket per region** (`web/vb-crypto.mjs`, `web/s3-store.mjs`).
  - Providers: `S3_PROVIDER=oracle` (Oracle Object Storage S3 Compatibility API, default) or `ceph` (Ceph RGW); both
    path style, SigV4 with a real `x-amz-content-sha256`, every `x-amz-meta-*` header signed, never object tagging.
  - Virtual buckets: `personal`, `g-<16 hex>` (one per data-holding group, a hash: no group name in keys) and
    `training`. A session's vb is chosen when it is created (`VB_GROUP_PRIORITY`, else the alphabetically first
    holding group, else `personal`) and never moves. Access control is unchanged and stays in `store.forActor`.
  - Every object is sealed in an **ALVB v1 envelope**: AES-256-GCM, a random 12-byte nonce, and additional
    authenticated data binding it to its vb and full object key (a copied or moved object fails to open). Data keys
    are `HKDF-SHA256(master key, salt "activity-log/vb/v1", info "<vb>|<kid>")`.
  - Master keys in the secret `VB_MASTER_KEYS` (`kid:base64(32 bytes)`, comma-separated, at most 16);
    `VB_ACTIVE_KID` picks the write key and every listed kid stays readable, so keys rotate without re-encrypting.
    With S3 on, both are required (locally too): there is no plaintext upload path.
  - Keys: `<S3_PREFIX>/<REGION>/vb/<vb>/<owner prefix>/sessions/<id>/session.alvb` and `.../frames/<frame>.alvb`;
    object metadata is only `x-amz-meta-al-kid` and `x-amz-meta-al-vb`. An object that does not open is logged
    (vb, key, kid, reason; no content) and skipped, never served.
  - `/readyz` adds `checks.keys` (the active key is loaded) when S3 is on.
- **Retention** (`web/retention.mjs`; at start-up and every 6 hours):
  `RETENTION_SESSIONS_DAYS` (default `0` = kept until deleted) hard-deletes sessions through the same cascade and
  live push as a person deleting them (a session still recording is skipped; an imported one counts from its import);
  `RETENTION_TRAINING_DAYS` (default `730`; production regions must set it, at most `1825`) and
  `RETENTION_TRAINING_FRAMES_DAYS` (default `180`, at most the training days) bound training data. Audit lines:
  `session.retention_delete` per session and `retention.sweep` per sweep, with counts per virtual bucket.
- **Training trajectories** (`web/trajectory.mjs`, schema `al-trajectory/1`, gzip JSON Lines). Every recording also
  becomes one trajectory for administrators' fine-tuning datasets.
  - **Vision-inferred**: the only recorder is the browser screen share, so each step is read by the vision model from
    a before/after pair of pictures (`web/vision.mjs` `validateLook`: 11 action types, points and boxes on a 0-1000
    grid, strict validation) and marked `source: "vision-inferred"`. At Stop, one text-only model call infers the
    task (`instruction`), `episodes` and `outcome`.
  - **Pseudonymous**: operators appear as `op-` + HMAC-SHA256(`TRAINING_PSEUDONYM_KEY`, sub) (16 hex), holding
    groups as vb ids, trajectories as `ts-` + 24 hex; the real sub and session id stay only on the SQLite row.
  - **Redacted at capture** (`redact.mjs`, shared): private keys, JWTs, Bearer tokens, cloud keys and OCIDs, API
    tokens, passwords in URLs, secret-looking URL parameters, Luhn-checked card numbers and other high-entropy strings
    become `[redacted:<kind>]` in typed text, OCR, titles, URLs, targets, thoughts and instructions, for user events
    and training alike; caps are applied after redaction (`redactCap`). Password-field text is `[redacted]`. Names and
    e-mail addresses are kept (owner decision).
  - **Bounded**: at most 6000 looks and 12000 pictures per recording, 20000 steps and 64 MiB per trajectory (OCR
    goes first, then the oldest steps; `truncated: true`).
  - Stored in SQLite and, with S3, in the encrypted `training` vb. Deleting a session does not delete its trajectory
    (owner decision); retention does.
  - Settings: `TRAINING_ENABLED` (default `1`), `TRAINING_CAPTURE_FRAMES` (default `1`: pictures are kept for training
    whatever *Keep screenshots* says), `TRAINING_PSEUDONYM_KEY` (secret; required in production while training is on;
    locally a random per-install key).
  - Operators are told: `/api/status` carries `training: { enabled: true, notice }` and the start menu shows the
    notice before recording.
- **Download JSON after Stop.** A banner offers the saved session file (`GET /api/sessions/<id>.json`, owner and
  readers only) at once; it never contains training-only fields.
- **Training data admin: API and screen** (`web/training-admin.mjs`, the *Training data* view).
  - Who: members of `TRAINING_ADMIN_GROUPS` (oidc / proxy); `OIDC_ADMIN_GROUPS` alone never grants it. Identity
    export needs `TRAINING_IDENTITY_GROUPS` too (default empty = nobody). `TRAINING_ADMIN_LOCAL=1` gives it to the
    single-user modes on a development machine only. Everyone else gets the same `404` as any unknown `/api` route,
    and no DOM for the view (it is built only when `status.account.trainingAdmin` is `true`).
  - Routes under `/api/admin/training`: `GET summary`, `GET trajectories` (filters `since`, `until`, `operator`,
    `outcome`; stable `cursor`; `limit` ≤ 200), `GET trajectories/<ts-id>` (paged steps), `GET
    trajectories/<ts-id>/frames/<n>.jpg`, `GET export`, `DELETE trajectories/<ts-id>` and `POST purge`
    (`operator_sub` | `operator` | `session_id`, a required `reason`, `continue_after` for a long object scan).
  - Export: streamed gzip JSON Lines with backpressure (one trajectory in memory at a time), `format=raw` (the stored
    `al-trajectory/1` records) or `format=chat` (one OpenAI-compatible chat fine-tuning example per step, the action
    as a tool call, 11 tool schemas), `frames=none|refs|inline`, `dry_run=1` for an estimate. Every export ends with
    an `export_end` trailer whose `next_cursor` resumes it; `TRAINING_EXPORT_MAX_BYTES` (default 2 GiB) caps one
    export at a trajectory boundary (`413` if the first trajectory alone is over). At most 2 exports at a time per
    person (`429`, `Retry-After: 30`).
  - Purge one or a privacy purge (by sign-in id, pseudonym or session): SQLite rows, training images and objects at
    once, including object-only copies; failed object deletes are queued and retried. Training admins' tabs hear
    `training.changed` (nobody else does).
  - Screen: summary tiles, filters, a paged table, a preview dialog with before/after screenshots and the action
    point, an Export dialog (identity option only for identity exporters), purge with confirmation and a privacy
    purge dialog that needs a reason and a typed `PURGE`. Keyboard, focus and WCAG AA checked in all 10 themes.
  - Every summary, list, preview, frame read, export, purge and refusal writes an audit line
    (`training.*`; filters and counts, never content; identity exports and purges at warn level).
- Tests: `test/unit/session-lifecycle.mjs`, `test/unit/virtual-buckets.mjs`, `test/unit/training.mjs`,
  `test/unit/training-admin.mjs`, `test/ui/web-regression.mjs`, `test/ui/web-journeys.mjs`,
  `test/ui/training-admin.mjs` and the test helper `test/lib/mock-s3.mjs` (an S3 mock that verifies SigV4 itself).

### Changed

- **Version 0.2.0** (`package.json`; trajectories carry it as `app_version`).
- **Object storage layout.** The v0.1.0 plaintext layout (`.../users/<owner>/sessions/<id>/session.json` and
  `frames/<f>.jpg`) is replaced by the encrypted virtual-bucket layout above (see *Upgrading*).
- **The screen share** asks for 2 frames a second with the cursor, sends pictures up to 1920 px wide, and after each
  change one "settled" picture, so every step has a before and an after; the server refuses pictures over 4 MB.
- **The vision model's answer** is validated strictly (`validateLook`) and also drives the user's own events exactly
  as before; training-only fields (points, boxes, keys, thoughts) never reach them.
- **OIDC browser sessions keep the groups that decide access.** The sealed session cookie now keeps the duty groups
  (required, `OIDC_ADMIN_GROUPS`, `TRAINING_ADMIN_GROUPS`, `TRAINING_IDENTITY_GROUPS`) and the data-holding groups,
  not only the required ones, so admins and holders signed in with a browser keep their rights. If the cookie would
  pass 3800 characters, holding groups are dropped from the end (logged with counts only); if the duty groups alone
  don't fit, the sign-in fails once with a logged reason.
- `holdingGroupsOf()` never treats training admin or identity groups as data-holding groups.
- The base ConfigMap, the overlays and the ExternalSecret carry the new settings (below); the overlays set
  `storageClassName: ceph-rbd-encrypted` on the SQLite volume.

### Security

- Object storage holds only ciphertext (ALVB v1, AES-256-GCM bound to vb and key); master keys only in the secret
  store, never logged (`safeConfig` shows kids only; the logger redacts `master_key`, `data_key`, `pseudonym_key`).
- The legacy migration never takes access from a legacy object (anyone with bucket write access could plant one):
  sessions SQLite does not know arrive private and must be re-shared.
- `tesseract` (the only child process) runs with a minimal environment (`PATH`, `LANG`, `LC_ALL`,
  `TESSDATA_PREFIX`, `HOME=/tmp`), never the server's secrets.
- Training admin routes: unknown or repeated query parameters are refused (a misspelt filter never widens an export);
  state-changing calls need `X-SP-Viewer: 1`; browser requests must come from the app itself
  (`Sec-Fetch-Site: same-origin` or `none`), so a link or image on another site can't start an export or a purge;
  bearer tokens may read and export but not purge. Identity exports are audited at start and end.
- A purge wins every race: a finish or upload still in flight writes nothing back, and an upload or retry that lands
  after a purge deletes what it put.
- Bounded memory: at most 2 trajectories are parsed at once; one preview's screenshots share one read; a refused
  export reads nothing.
- SQLite at rest: the overlays ask for an encrypted ceph-csi RBD StorageClass (LUKS, keys in the KMS).

### Fixed (final review before release)

- **Training redaction** also catches HTTP `Basic` credentials, `name=value` / `name: value` secrets
  (`password=`, `DB_PASSWORD=`, `client_secret:`, `AWS_SECRET_ACCESS_KEY=`, ...) and command-line credentials
  (`curl -u user:pass`, `--password=x`); ordinary prose ("password reset email sent") is left alone; linear time.
- **Start-up never lists training objects**: object storage is walked one level at a time and `vb/training/` is
  skipped, so a large training set can't stall start-up. Hydration and the legacy migration run after the port opens;
  `/healthz` is 200 at once and `/readyz` stays 503 (`checks.hydrated: false`) until they finish.
- **A deleted session can't come back**: object-storage deletes are recorded durably (`session_deletes`, same
  transaction as the delete), retried at start-up and on each retention sweep, and skipped by hydration.
- **Delete right after Stop**: refused with 409 while the session is still being finished; late screen-reader events
  inside a deleted session's window are dropped.
- **Training pictures** are kept only while the screen reader runs, and pictures no stored step uses are pruned.
- **Training data on phones**: KPI tiles wrap and trajectories show as cards with reachable Preview / Purge.

### Upgrading from 0.1.0

1. **New secrets** in the secret store, per region (never in git):
   - `activity-log/<region>/vbkeys`, property `master_keys`: `<kid>:<base64 of 32 random bytes>`
     (`openssl rand -base64 32`), e.g. kid `east-k1`; the overlays set `VB_ACTIVE_KID` to `<region>-k1`.
   - `activity-log/<region>/training`, property `pseudonym_key`: base64 of 32+ random bytes. Production regions
     refuse to start without it while `TRAINING_ENABLED=1`.
2. **Group names to fill** (placeholders in the overlays and base ConfigMap): `TRAINING_ADMIN_GROUPS`
   (`SG-AL-TrainingAdmins-<region>`; production refuses to start without it while training is on),
   `TRAINING_IDENTITY_GROUPS` (empty = nobody may export identities), and optionally `VB_GROUP_PRIORITY`.
3. **Regional settings**: `S3_PROVIDER` (`oracle` or `ceph`), `VB_ACTIVE_KID`, `RETENTION_TRAINING_DAYS` (required in
   production, at most 1825), `RETENTION_TRAINING_FRAMES_DAYS`, `RETENTION_SESSIONS_DAYS`.
4. **Encrypted StorageClass**: replace the placeholder `ceph-rbd-encrypted` with the platform's encrypted ceph-csi RBD
   class (`encrypted: "true"`, `encryptionKMSID`). `volumeClaimTemplates` are immutable: adopting it on an existing
   StatefulSet needs one GitOps replace (Argo CD `Replace=true` / Flux force) and a copy of `/data`; plan it with the
   platform team.
5. **Object storage migration runs once by itself** at the first start with S3 on: the plaintext v0.1.0 objects are
   encrypted into the vb layout, read back and compared, then the plaintext ones are deleted. A done marker is kept in
   SQLite and, sealed, in the bucket, so later starts (and fresh volumes) skip it. Sessions SQLite does not know arrive
   **private** and must be re-shared (the log names them). `S3_MIGRATE_LEGACY=1` forces another run; set it back to
   `0` afterwards. Keep every kid listed in `VB_MASTER_KEYS` while objects written with it exist.
6. Training data starts accumulating at once (`TRAINING_ENABLED=1` by default): set `TRAINING_ENABLED=0` in a region
   that must not collect it.

## [0.1.0] - 2026-12-11

Production hardening of the web container for on-prem enterprise deployment (PingIdentity,
OpenShift / VKS, Istio, three regions), plus accessibility and visual polish of the shared UI.
All four flavours (Windows app, installable app, browser extension, web container) still share
one UI, one feature list, one API and one session format, and the cross-flavour parity run passes.
No runtime npm dependencies were added.

### Added

- **Per-user data segregation with PingIdentity security groups, and Oracle Object Storage persistence
  (web container).** With `OIDC_MODE=oidc|proxy` each person's activity, screenshots, recording and sessions are
  their own; sessions are private until shared read-only with data-holding Ping groups. The single-user modes and
  the other three flavours are unchanged (cross-flavour parity still matches).
  - Settings (`web/config.mjs`): `SECURITY_GROUP_PREFIX`, `SECURITY_GROUPS` (holding groups; directory-wide groups
    such as All-Staff never qualify) and `OIDC_ADMIN_GROUPS` (admins/auditors), with `holdingGroupsOf()` and
    `isAdminUser()`. Opt-in `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (all four or
    none; link-local/metadata hosts and embedded credentials refused, secrets never echoed), `S3_REGION`,
    `S3_PREFIX`, `S3_FORCE_PATH_STYLE` (default on). `web/logger.mjs` also redacts access keys and SigV4
    `Credential=` / `Signature=` values.
  - `web/s3-store.mjs` (new; `node:crypto` + `fetch`, no SDK): SigV4 signer and client for Oracle's S3
    Compatibility API: path-style RFC 3986 keys, real `x-amz-content-sha256`, every `x-amz-meta-*` header signed,
    never `x-amz-tagging` (Oracle doesn't support object tagging), ListObjectsV2 pagination, at most 2 retries on
    429/5xx. Keys: `<prefix>/<region>/users/<slug>-<12 hex of sha256(sub)>/sessions/<id>/{session.json,frames/<frame>.jpg}`.
  - Store (`web/sqlite-db.mjs`): existing databases migrate in place (old rows become owner `local`).
    `store.forActor(actor)` enforces access inside the store: owner or admin read/write; members of a shared
    holding group read-only (writes `403`); anyone else `404` with no hint the session exists. `updateSharing()`,
    `sessionIdTaken()`, and `pruneAll()` (retention across every user, never deleting a frame a saved session
    shows). Ended, finalized and shared sessions with their kept screenshots are copied to Object Storage in the
    background, deletes follow, and `hydrateFromS3()` restores sessions with owner and sharing on a fresh volume.
  - API: `POST /api/sessions/<id>/sharing {"shared_groups": [...]}` (`501` in single-user installs, the browser
    extension and the Windows app); `GET /api/sessions/<id>` adds `owner`, `owner_name`, `visibility`,
    `shared_groups`, `access` only on multi-user installs; downloaded `.json` / `.txt` never include them. Session
    ids never collide between users. Engagement edits and AI rebuilds of a shared session answer `403`;
    store errors with a status (400/403/404/409) are answered with it.
  - Server (`web/server.mjs`): one runtime per signed-in user (own store view, screen reader and recorder state;
    past 200, the least recently used idle user's runtime is dropped; users still recording never are); groups re-read on every request, so PingFederate changes
    apply at once. When `OIDC_ADMIN_GROUPS` is set only admins may change Settings › AI model. `/api/status`
    `account` adds the user's holding groups and admin flag; `/api/settings` adds the bucket and region (never
    credentials). Sharing changes are logged as `session_sharing_updated`. With S3: sessions restored at start-up,
    `/readyz` adds `checks.s3` (bucket `HEAD`, cached 5 s; `503` when it fails), pending copies are flushed on SIGTERM
    within `AL_SHUTDOWN_GRACE_MS`.
  - UI (data-driven, shown only when the server sends access data): Private / *Shared · group* / *Shared by … ·
    read-only* / *Owner: …* badges on Sessions; a *Share* panel with the user's holding groups; Rename, Delete,
    Build, merge, split and picture controls hidden for read-only sessions, with a read-only notice on Engagement
    and Summary and “· read-only” in the session banner; the account tooltip lists security groups; Settings ›
    Storage names the Object Storage backup. WCAG AA in all ten themes.
  - Deployment: the base ConfigMap has `SECURITY_GROUP_PREFIX` (`al-holding-`), `SECURITY_GROUPS`,
    `OIDC_ADMIN_GROUPS` (`al-admins`), `S3_PREFIX`, `S3_FORCE_PATH_STYLE` and region placeholders for `S3_ENDPOINT`,
    `S3_BUCKET`, `S3_REGION` that fail validation unless an overlay replaces them. The ExternalSecret adds
    `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` (`activity-log/<region>/objectstorage`; 5 secrets per region). New
    NetworkPolicy `activity-log-egress-objectstorage`: TCP 443 to the region's Object Storage CIDR only. Overlays set
    `https://objectstorage.<region>.corp.internal`, bucket `activity-log-<region>`, `S3_REGION`
    (`us-ashburn-1` / `us-chicago-1` / `us-phoenix-1`) and egress CIDRs `192.0.2.31-33/32` (all placeholders).
  - Tests: `test/unit/s3-and-segregation.mjs` (config, AWS SigV4 test vectors, a mock Oracle S3 server that verifies
    every signature and refuses tagging and unsigned metadata, isolation, sharing, admin, hydration, and end-to-end
    HTTP against `web/server.mjs`), `test/ui/segregation.mjs` (Alice shares, Bob reads only, Charlie sees nothing, in
    a real browser), and `test/unit/deploy-manifests.mjs` checks the new keys, secrets, egress CIDRs and that regions
    differ only in regional values. Docs: `docs/architecture.md` §8–9 (security-group segregation; SQLite + Object
    Storage), `web/README.md`, `README.md`, `AGENTS.md` (rules 26–27).
- **Group chats and channels apart from 1-on-1 conversations.** A group chat, multi-person thread or channel
  (Slack, Discord, Teams) is no longer filed as a person:
  - Extraction (`engage.mjs`): the extract, screen-extract and screenshot-check prompts ask for
    `chat_type` (`direct` | `group`), `group` and `participants`, and never a group in `person`. `applyExtraction()`
    keeps those fields (group ≤ 160 characters, ≤ 20 distinct participants of ≤ 80). A defensive check also treats a
    `#channel`, a member count (`Ops Team (5)`), a list of people (`Alice, Bob, Charlie`, `Dan, Erin & 2 others`),
    a `group` or ≥ 2 participants as a group. A group never reaches `resolvePerson()`, so it never gets a Person
    card, a profile-picture crop or a "Same person as…" suggestion. A message to one person is `direct`.
  - Duplicates of a group message are matched by kind, platform, group and text; their members are merged.
    An older entry with no `chat_type` is upgraded, not duplicated. `verifyScreens()` passes the picture's
    `chat_type`, `group` and `participants` through.
  - `engagementLine()` and the summary prompt keep them apart: `Group "Ops Team" on Slack: messaged (2×)`.
    The screen reader's prompt (`web/vision.mjs`) keeps a group's full header (name, member count) in the window title.
  - Session file (`session-format.mjs`): `chat_type`, `group` and `participants` are cleaned, capped, exported and
    imported. The `.txt` export tags `[group: <name> (<members>)]` and `[1-on-1]`.
  - Ask AI (`ask-agent.mjs`): `my_engagements` lines are tagged `[group: …]` or `[1-on-1]`, and its filter also
    matches a group's name and members.
  - Engagement view: a **Group chats** section between People and "Your posts and comments". Each group gets one
    card (per platform and group name) with a group icon, a "Group chat" badge, platform and count, member chips
    and rows that jump to Actions. It has no "Same person as…" select and no profile picture.
    1-on-1 rows show a quiet "1-on-1" tag. The count reads "3 people · 2 group chats · 9 engagements" only when
    there are groups; sessions without `chat_type` look exactly as before. Text is ≥ 4.5:1 in all 10 themes.
  - Tests: GRP checks in `test/unit/engage.mjs`, and journey 11 in `test/ui/day-to-day.mjs`.
- **Post-Stop processing feedback.** Stopping a recording (or cutting the screen share) no longer looks idle
  while the last screenshots are read, the session's actions are saved and the AI writes engagements and the
  summary:
  - `GET /api/status` has `processing`: `null` when idle, else `[{ id, name, stage, remaining }]` with stage
    `reading` (the screen reader's pictures still queued), `saving` or `building`. `GET /api/sessions` rows carry
    `processing: { stage, remaining }` only while that session is being finished; idle shapes are unchanged.
    `ai-service.mjs` adds `activeBuilds()`, `processing()` and `withProcessing()`. `event-api.mjs` tracks its
    drain/refresh stages in `finishLater()`. `sp-viewer.mjs` answers the same fields from the AI builds.
  - Viewer: the top-bar pill switches to `rec proc` ("Finishing · reading 3 screenshots" / "saving actions" /
    "building AI") with a breathing Seaglass dot, and Record stays offered. A `#procBanner` status banner shows
    above every view. Sessions rows get a `.badge-proc` badge and poll every 3.5 s while one is being finished.
    Engagement shows a `.proc-inline` notice next to the engagements found so far. When a session's actions are
    saved, or it is finished altogether, the open view refreshes by itself with a toast and an announcement.
  - Stop toasts now say what is still happening ("Screen share ended — finishing final screenshots and
    engagements…" / "Recording stopped — finishing final actions and engagements…").
  - Animations respect `prefers-reduced-motion`. Text is ≥ 4.5:1 in all 10 Patina themes.
  - Tests: PROC-01 (`test/unit/auth-and-ai.mjs`), PROC-02 (`test/unit/web-enterprise.mjs`, reading → saving →
    building → null) and journey 10 in `test/ui/day-to-day.mjs`.
- `test/ui/day-to-day.mjs`, registered in `npm test`: day-to-day journeys against the real web
  container in a real browser:
  - reload and Share again;
  - delete and rename the open session;
  - stale filter and drawer;
  - export → delete → import with the analyst's decisions;
  - AI connect and disconnect;
  - Show in Actions;
  - reloading each view with no page or console errors.
- **Neon palette (Patina e26cb54).** *Settings › Appearance* offers Neon as a fifth palette: midnight navy on
  Deep, white on Paper (Neon Paper), with a magenta accent and sunglow warnings. `viewer/patina-tokens.css` is
  copied verbatim from Patina `dist/patina-tokens.css`, which adds `neon` and `neon-light`, a focus ring per
  theme and bone tokens per theme. Neon's magenta (upstream bb6eb00, 6393ddf, e26cb54) marks the keyboard focus
  ring, the rule under the open view and Settings tab, the chosen segment and mode, checked radios and the Ask
  AI composer's working line. Buttons, text, warnings and errors keep their own colours. Deep Neon gets the
  Deep material and the sea-glass labels. The app cache is now `activity-log-shell-v8`, so installed apps fetch
  the new files.
- **Neon on the sign-in screen (web container).** When Neon is the palette chosen in the app, the sign-in
  screen draws in Neon with the Living backdrop from Patina 6393ddf: a violet field, with magenta pointer
  light, ripples and focus ring. `/auth/living.js` reads the saved palette (same origin) and applies only
  names it has tokens for. It does this before WebGL2 starts, so the CSS backdrop fallback is Neon too. The
  page keeps its strict CSP, one same-origin script and no inline script. Other palettes keep the Teal
  sign-in screen.

- **Structured logging** (`web/logger.mjs`): one JSON line per event with `ts`, `level`, `service`,
  `region`, `request_id`, `trace_id` and `msg`. Child loggers carry per-request context, and
  secret-looking keys plus inline Bearer/Basic credentials are redacted. The web server no longer
  uses `console.*`.
- **Validated configuration** (`web/config.mjs`, `loadConfig`): every environment variable is checked
  once at start-up, and all problems are reported together without echoing secrets. New settings:
  - server: `AL_HOST`, `AL_SHUTDOWN_GRACE_MS`, `REGION` (`east`/`central`/`west`/`local`), `LOG_LEVEL`;
  - sign-in: `OIDC_MODE`, `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`,
    `OIDC_AUDIENCE`, `OIDC_SCOPES`, `OIDC_REQUIRED_GROUPS`, `OIDC_USER_HEADER`, `OIDC_GROUPS_HEADER`,
    `AL_SESSION_SECRET`;
  - AI egress: `AI_ALLOW_EXTERNAL`, `AI_ALLOWED_HOSTS`.

  Without them the server behaves exactly as before.
- **Sign-in modes** (`web/auth.mjs`): `none`, `basic` (`AL_PASSWORD`), `proxy` (trusted headers behind
  Istio/PingAccess, with required groups) and `oidc` for PingIdentity / PingFederate:
  - discovery, plus a cached JWKS that refreshes when it sees an unknown `kid`;
  - RS256/384/512 and ES256/384/512 verification with `node:crypto`;
  - strict `iss`/`aud`/`exp`/`nbf`/`iat`/nonce/`azp` checks and required groups;
  - Bearer JWTs for API clients;
  - the browser Authorization Code + PKCE (S256) flow at `/auth/login`, `/auth/callback`,
    `/auth/logout` and `/auth/me`, with HMAC-SHA256-signed HttpOnly SameSite=Lax cookies
    (`Secure` and `__Host-` on https).
- **Probes**: `GET /healthz` (liveness) and `GET /readyz` (SQLite, OIDC readiness, not draining). Both
  skip the host and sign-in checks so kubelet and the mesh can call them.
- **Graceful shutdown** on SIGTERM/SIGINT: readiness turns 503, connections drain within
  `AL_SHUTDOWN_GRACE_MS`, the active recording is saved and SQLite is closed cleanly.
- **Request tracing**: `X-Request-Id` is echoed on every response. Istio trace headers
  (`x-request-id`, `traceparent`, `b3`, `x-b3-*`) are forwarded to the AI endpoint.
- **AI client resilience** (`ai-client.mjs`): at most two retries on 429/502/503/504, with exponential
  backoff, jitter and `Retry-After`. There are no retries on other 4xx. Two new options:
  `traceHeaders` forwarding, and a `validateUrl` guard that fails closed.
- **AI egress policy**: production regions only send activity to allow-listed or cluster-internal AI
  endpoints. The policy is checked at start-up, when an address is saved or tested in Settings
  (HTTP 400, `code: "ai_egress"`), and before every call. Link-local and cloud-metadata addresses
  are always refused.
- **Signed-in user in the UI**: browsers that signed in through OIDC or the proxy see their initials,
  name and **Sign out** in the top bar. The server adds `account` to `/api/status` only for them,
  so other flavours and unauthenticated installs are unchanged.
- **Expired sign-in prompt**: when the server answers 401 "not signed in", the page shows
  *Your sign-in has expired* with **Sign in again**, which returns to the same view.
- **Kubernetes manifests** (`deploy/k8s`):
  - the base is a ServiceAccount without a token, ConfigMap, ExternalSecret, a single-replica
    StatefulSet on a ReadWriteOnce volume, Service, PodDisruptionBudget and default-deny
    NetworkPolicies;
  - Istio v1 resources: PeerAuthentication STRICT, AuthorizationPolicy, VirtualService, and a
    DestinationRule with `ISTIO_MUTUAL`;
  - `east`, `central` and `west` overlays, each with an optional OpenShift Route;
  - a `vks` component for VKS/VCF.
- **GitOps**: Argo CD AppProject + ApplicationSet, and Flux GitRepository + per-region Kustomizations.
- **GitLab CI** (`.gitlab-ci.yml`) with lint, test, security, build and deploy stages:
  - npm from Artifactory and every tool image from Harbor;
  - unit and parity tests;
  - SAST, secret detection and Trivy;
  - rootless Kaniko build, CVE gate and SBOM, then an immutable short-SHA push to Harbor;
  - a GitOps image bump that pins `tag@digest`.
- **Templates**: `.env.example` (every setting, documented, no secrets) and `.npmrc.example` (Artifactory).
- **Documentation**:
  - `AGENTS.md`: rules for on-prem AI coding agents;
  - `docs/jira-onboarding.md`: onboarding epic and eight stories;
  - `docs/architecture.md`: Mermaid diagrams;
  - this changelog.
- **Tests**:
  - `test/unit/web-enterprise.mjs`: web container characterization, logger and config;
  - `test/unit/auth-and-ai.mjs`: a mock PingIdentity with real RSA/EC keys, the full PKCE flow,
    the proxy and basic modes, the hardened server, AI retry and egress;
  - `test/unit/deploy-manifests.mjs`: Dockerfile, rendered overlays, Istio/GitOps/CI policy.

  All three are registered in `test/run.mjs`.
- **Accessibility in the shared UI** (all flavours):
  - a "Skip to activity" link and visible focus rings on every control;
  - the capture and Ask drawers are now modal dialogs that keyboard focus can't reach while
    closed, and Tab stays inside the open dialog or drawer;
  - expandable quotes and screenshot thumbnails work with Enter and Space;
  - a polite live region announces notifications, finished Ask AI answers, Engagement updates and
    recording start/stop;
  - `aria-busy` marks lists while they load.
- **Loading and error states**: Timeline, Actions, Sessions, Engagement and AI summary show loading
  placeholders, and load errors offer **Try again**.
- **Responsive layout** from 320 px phones to 4K. The view switcher scrolls on narrow screens, the
  event-type filters wrap, and wide screens get a wider, centred content column. Touch screens get
  larger targets, and high-contrast (forced colours) mode keeps borders visible.
- **UI audit** (`docs/ui-audit.md`): every visible control of the shared UI was clicked through in the web
  container, locally and signed in through a mock PingIdentity with the production AI egress policy, and
  graded KEEP / SIMPLIFY / FIX, with the fixes listed below and five SIMPLIFY items left for a decision.
- **Permanent end-to-end UX suite** (`test/ui/enterprise-ux.mjs`, run by `npm test`). It starts the real
  `web/server.mjs` twice:
  - local: every control above, keyboard paths (skip link, focus traps, closed drawers unreachable,
    Escape), load errors with Try again, and 375 px / 1360 px with no overflow and no console errors;
  - production (`REGION=east`, OIDC): sign-in through the IdP, the account badge, the AI egress refusal and
    an allowed address, sign-in expiry with Sign in again, and Sign out through PingFederate end-session.

  It saves screenshots to `test/.out/ui-audit/` and has 108 checks.
- `test/lib/mock-idp.mjs`: a local mock PingFederate for browser tests: discovery, JWKS with a key
  generated at run time, authorization with PKCE S256, token endpoint with client authentication,
  end-session.
- **AI summary › Copy** copies the summary, its timed points and the engagement line.

- **Sign-in screen** (`web/signin.mjs`, `GET /auth/signin`) for `oidc` and `basic`. It is one
  self-contained, script-free page in Patina (Deep Teal, or Paper when the OS is light) with a cut-corner
  region tag, served with its own strict CSP. States:
  - start: *Sign in with PingIdentity SSO*, or the password form;
  - *You have been signed out*;
  - *Access restricted* (403, with *Try another account* → `prompt=login`);
  - sign-in cancelled / failed / expired, and sign-in unavailable (503), each with *Try again*.
- **Password sessions** (`basic`): browsers sign in on that screen and get an HMAC-SHA256-signed HttpOnly
  SameSite=Lax cookie (`__Host-`/`Secure` on https), signed with `AL_SESSION_SECRET` when set. The form
  is protected by a one-off token in a SameSite=Strict cookie plus `Sec-Fetch-Site`/`Origin`, and wrong
  passwords are rate-limited (10 per client per 5 minutes, then 429). `POST /auth/logout` signs out.
  The top bar shows *Shared password* with Sign out. HTTP Basic for API clients is unchanged.
- **Live model picker** in Settings (all four versions): `ai-client.mjs` `listModels()` and `modelIds()`
  (sorted, de-duplicated, at most 200 valid ids); `check()` now returns `models`; `POST /api/ai
  {listModels, baseUrl, apiKey}` applies the egress policy (400 `ai_egress`); `GET /api/ai` includes
  `status.models` and `managed`.
- **Settings dialog rebuilt** as two panes with a tab rail (AI model with a status dot, Storage, Sites &
  apps, Capabilities):
  - AI model: connection status card, *Fetch models*, API key Show/Hide, and pickers for the primary
    and vision models with *Custom…* fallbacks;
  - Storage: usage card with a free-space meter (`quota` in `/api/settings`);
  - Sites & apps: an empty state.
- Tests:
  - `auth-and-ai.mjs`: sign-in screen states, CSP, escaping, no open redirect, OIDC browser error
    redirects, logout target, password sessions (form token, Origin/Sec-Fetch-Site, rate limit,
    `__Host-` cookie, Basic header kept), `listModels` with `AI_ALLOWED_HOSTS`, `modelIds`;
  - `enterprise-ux.mjs`: tabs and keyboard, model discovery and pickers, custom fallback, key toggle,
    SSO sign-in screen → PingFederate → app → Sign out → signed-out screen, error cards, and the
    shared-password flow, with new screenshots.

### Changed

- `web/server.mjs` is rebuilt on the new config, logger and auth modules. It can be imported
  (`startServer`) without side effects and still runs with `node web/server.mjs`.
- `web/Dockerfile` targets OpenShift restricted-v2, VKS/VCF and Harbor:
  - `FROM ${HARBOR_REGISTRY}/${NODE_IMAGE}`, with Node 22.23.5-bookworm-slim;
  - optional Artifactory apt mirrors and a corporate CA hook;
  - `/app` and `/data` group 0 with `g=u`, and the code read-only;
  - `USER 1001:0`;
  - `HEALTHCHECK` on `/healthz`.

  `AL_PORT` stays `3050`, so `web/compose.yaml` works unchanged.
- `web/compose.yaml` passes the Harbor/apt build arguments and defaults to Docker Hub on a developer machine.
- `ai-service.mjs` passes `traceHeaders`/`validateUrl` through to the AI client, and rejects AI
  addresses outside the deployment's policy.
- **Patina app shell** (all four flavours; `docs/ui-audit.md`): the sidebar now carries the brand (mark,
  wordmark, Local tag), the five views as vertical rows with Patina line icons (the current one a dissolving well
  with a sea glass rule), the Applications and Event types filters in their own scrolling zone, and a dock with
  Settings, Theme, the signed-in account and the shortcut hint. The app bar keeps only the view title (`#viewTitle`,
  updated by `setView`), search and the live controls (Live/date, Ask AI, recording). The duplicate view switcher
  left the page header. Wider than 860px, `#sideToggle` collapses the sidebar to a 60px icon rail (kept in
  `sp.sideCollapsed`); at 860px and below it is a slide-over drawer from `#sideDrawerBtn` with a scrim, focus
  moved in and kept there, and Escape, the scrim or choosing a view closing it. All existing IDs are kept
  (`#viewSeg` and its `data-view` buttons, `#settingsBtn`, `#themeBtn`, `#account`, `.tag-local`, …); the installed
  app's cache is `activity-log-shell-v4`. Parity now snaps the sidebar's filters, navigation and dock separately.
- **Shared UI in the Patina Design System** (all four flavours and the sign-in screen; details in
  `docs/ui-audit.md`). It replaces the unreleased "2025 metallic minimalist" pass:
  - all eight Patina themes, token for token (Teal, Black, Burgundy and Ink, each with a Deep and a Paper
    side); the OS decides until you choose, with the Paper fallback checked to match `[data-theme="light"]`;
  - **theme button** (`#themeBtn`) still flips Deep/Paper (`sp.theme`), labelled with the theme it switches
    to; the new **Settings › Appearance** tab picks the palette (`sp.palette`, default Teal) and the mode
    (Deep, Paper, Match system) with native radio groups; the installed app's title bar follows the ground;
  - one material, crisp corners, no pills and no glows. Two edges, never both on one element: *the cut*
    (45° bottom-right corner that opens on hover/focus, plate sinks 1px when pressed) on buttons, the chosen
    view tab, tags, chips, checked rows, checkboxes, switches and toasts; *the dissolve* (soft well over a
    crisp bottom rule that becomes 2px sea glass on focus) on search, fields, selects, the Ask composer, the
    current app and the open Settings tab. Containers are crisp 10/16px panels lifted from the top left;
  - Patina marks as inline SVG masks: tide contours (lower left) and arcs (top right) over a pool of light,
    pressed dots in the sidebar, hatch at the app bar's end and in raised panels' corners; quiet ambient
    motion and a tide-line loading indicator, all still under `prefers-reduced-motion: reduce`;
  - Patina's font stacks (Grenze display, Familjen Grotesk, Sometype Mono) named but never fetched; the
    display face sets the wordmark, page and dialog titles; tabular mono for times, figures and IDs;
  - icons redrawn as Patina line icons (1.75px, flat ends, sharp joins), every `#i-*` id kept;
  - WCAG AA checked for every text colour on every surface in all eight themes (worst 4.53:1);
  - the installable app's cache is now `activity-log-shell-v3`, so installed copies update.
- Parity pixel comparison (`test/lib/imgdiff.mjs`) ignores differences of up to 6 levels per colour
  channel: Chromium dithers gradients by page position, so the new metal gradients differed by 1–4 levels
  when an element sat a few pixels lower in one flavour. Text, colour and layout changes are still caught
  (checked: a 10-level change on a 10×10 patch fails), and the DOM/computed-style comparison stays exact.
  `test/parity.mjs` also parks the mouse before each snapshot, so hover styles from the last click aren't
  compared.
- `AGENTS.md` rule 7 now allows approved UI slices that keep four-flavour parity.
- Load-error banners all say **Try again** (some said Retry).
- The status pill's "server stopped" text and the "Local" badge's tooltip have per-flavour wording
  (`msg:serverDown`, `.tag-local@title` in `features.mjs`). The Windows wording is unchanged.

- Opening the web container in a browser without a session now goes to `/auth/signin?return=…`, not
  straight to PingFederate (`oidc`) or the browser's password box (`basic`). API clients still get
  `401` JSON / challenges.
- Sign out (`oidc`) sends PingFederate `post_logout_redirect_uri` = `/auth/signin?signed_out=1`; register
  it per region (`docs/jira-onboarding.md`, AL-3).
- *This model runs on this computer* is now the switch *Runs locally on this machine*, hidden when the
  deployment enforces the AI egress policy.
- The fake AI used by the tests lists four models; the mock PingFederate follows `post_logout_redirect_uri`.

### Fixed

- **Sweep #2 security, platform, VM, and UI race fixes:**
  - *Settings › AI model:* changing the endpoint address with an empty key box no longer sends the stored
    API key to the new address on **Test** or **Save**; saving Settings against the deployment's default
    address no longer freezes `AI_API_KEY` in SQLite (ExternalSecret key rotation keeps working); non-JSON
    replies and body-read timeouts now report friendly error messages.
  - *AI egress & auth hardening:* blocked IPv4-mapped IPv6 link-local (`::ffff:169.254/112`, NAT64
    `64:ff9b::169.254/112`), AWS IMDSv6 (`fd00:ec2::254`), and cloud metadata hostnames (`*.ec2.internal`,
    `metadata.google.internal`); applied basic-mode lockout to `Authorization: Basic` API calls; bounded
    `ai-service` `chains`/`building` maps and returned 404 on `/build` for missing sessions; guarded
    `X-AL-Title` decoding against malformed percent-encoding; awaited `events.finished()` on shutdown.
  - *Windows, extension, PWA & VM coverage:* normalised raw `.exe` app names in `platformKeys()`, added
    full `frames()` + time-sliced `screens()` parity + locked screenshot merge + 3-miss health probe in
    `sp-support.mjs`/`sp-viewer.mjs`; detected browser-hosted VM consoles (noVNC, Guacamole, Kasm, Proxmox,
    vSphere) and VNC/Citrix/VMRC clients; added extension iframe (`all_frames`) + canvas VM heartbeat +
    startup alarm recovery; fixed `Ask AI` `my_actions` newest-first window & `in_vm`/`app`/`url` screen
    search; shifted edge avatar squares in `crop.mjs`; excluded `/auth/*` and `no-store` responses from the
    PWA offline cache (`activity-log-shell-v9`).
  - *Viewer UI races & polish:* unified `feedGen` request generation token across Timeline/Session/Poll/Load
    Earlier; paused 10 s Sessions refresh during inline Rename; preserved Ask AI follow-up input while
    streaming, expanded Timeline quotes / Actions `<details>`, and Engagement focus across live refreshes;
    updated Settings › Sites & apps Social toggles in place; handled browser share stop during Start; added
    a clean fallback note when a screenshot is unavailable in the capture detail drawer.
- **Reloading mid-recording no longer loses the screen share** (web container): a **Share again** button
  appears in the recording control when the page is recording but no longer sharing. It shares again
  into the same session before the server's 45 s timeout ends it. The button shows only when the
  status says so (recording, a screen-share recorder, no share from this or another window), so the
  other flavours never show it.
- **Deleting the open session** leaves it cleanly: Timeline, Actions, Engagement and Summary go back to
  live, or to the other open sessions. The screenshot drawer closes, and no "no such session" errors
  appear.
- **Renaming the open session** updates the Timeline and Actions banners at once.
- **Connecting or disconnecting the AI** in Settings updates Engagement and Summary straight away.
- **Engagement → Show in Actions**:
  - It opens the session the engagement came from, and keeps several open sessions open.
  - It flashes and focuses the nearest action once the actions have loaded, instead of after a fixed
    600 ms timer.
  - If nothing is within 2 minutes, it says "Action is outside the current range".
- **Nothing carries over into a new session or recording**: opening a session, or a new recording
  starting, clears the app filter and closes the screenshot drawer.
- **Demo**: after Start, the live view still shows the demo's canned activity.
- Actions and Timeline rows done inside a virtual machine or remote desktop say so ("in Win11-Lab").
- **Sessions keep their actions and screenshots after old activity is pruned.** Rebuilding a finished
  session ("Look again") no longer replaces its actions with fewer, and merges screenshots by frame
  instead of wiping them. The post-Stop refresh marks the session `finalized`, so later rebuilds don't
  refresh it from the activity store again.
- **Stop shows "Writing…" straight away.** The build is marked pending while the screen reader
  drains. A build already running when the drained build arrives runs again afterwards, so the
  summary sees every action.
- **Renaming a session sticks** (Windows app and web container): the rename is done under the
  session lock, so an autosave or engagement save in flight can't put the old name back.
- **One export file for every flavour.** The Windows app's JSON export no longer includes screenshot
  data and uses the same file name as the other flavours (`session-format.mjs` `shareable()` and
  `fileBase()`).
- **The analyst's decisions survive export and import.** Dismissed suggestions and people kept apart
  are exported (validated and capped on import). The AI no longer suggests merging people the
  analyst split.
- **Shutdown reads the queued screenshots first** (web container): the screen reader's queue is
  flushed before the final save, within the shutdown grace period. The number of pictures left is
  logged on timeout.
- **Virtual machines and browser tabs are labelled by what's inside them** (web container screen
  reader):
  - It looks inside VMware, VirtualBox, Hyper-V, RDP, QEMU/KVM, Citrix, VNC, Guacamole, Kasm and
    Proxmox/vSphere windows and records the guest app, window and address. Actions there are marked
    `in_vm` (kept in the session file, TXT export and Ask AI).
  - VM host titles and bare browser titles ("Google Chrome", "New Tab") are replaced by the window
    seen inside.
  - A tab switch without a visible address no longer keeps the previous site's address.
  - Web apps in browser tabs (Messenger, Slack, Teams, GitHub…) are told apart by their tab title.
  - Sessions with VM activity have their screen text read for engagements and the summary.

- **Stop shows as soon as a recording has started.** Once the recorder reported in, the control kept saying
  "Starting recorder…" without a Stop button for one more status round trip. It now switches as soon as the
  recording is confirmed. Playwright tests now cover the viewer resets from the previous release: switching
  sessions, starting a recording from an open session, and reloading on Actions or Engagement.

- **Profile pictures are cropped from the right picture.** Fixes:
  - Web container: a new picture was stamped with the app and address the screen reader named for an earlier
    one, so a Messenger profile picture could be looked for on another page. It now keeps the share's labels
    and its screen text until the reader has looked at it. Pictures in memory are then relabelled with the
    saved rows (`relabelFrames`, new in `event-api.mjs`).
  - All versions: `frames()` never hands the AI Activity Log's own screens. It puts the platform's pictures
    first, and prefers the session's saved screenshot for the same moment. It falls back to saved
    screenshots even when pictures of other apps are in memory.
  - Profile pictures are looked for in the session's own pictures. When a person shows several times on one
    screen (chat header, chat list, side panel), they are cropped once, from the biggest roughly square box.
    The last box found no longer decides.
- **The viewer no longer shows another recording's data.** Starting a recording returns to live and shows
  only that recording (*Load earlier activity* still reaches back). Engagement, Summary and Actions are cleared
  whenever you open a session, pick a day, search or go back to live, and when a recording starts or stops in
  another tab. On reload, the views load once the recording status is known.

- **Sent messages are kept word for word.** Seen live: a Messenger message typed as "all good man i was drunk" was
  recorded as "all good man", or not at all. Fixes:
  - Web container: a picture still settling was replaced by the next one. Pressing Enter and switching tab
    2.4 s later (inside the 3 s settle time) so overwrote the picture of the sent message before the screen
    reader saw it. `web/server.mjs` now reads a picture's text (OCR) before handing it to the screen reader. If
    the next picture is a different page, the settling one is queued at once (`isTransition` in
    `web/vision.mjs`). A different page means: text overlap under 35 %, a specific window title that changed, or
    a "Sending / Sent / Delivered" marker followed by a change. The screen reader's prompt now asks for the
    complete sent message, never only the part added since the last picture, including white text in coloured
    chat bubbles.
  - All versions: a message found once as a half-typed prefix no longer blocks the complete one.
    `applyExtraction` (`engage.mjs`) replaces the shorter text with the longer one, also taking a higher
    confidence and a missing thread or address, and never shortens a message already complete.
  - OCR returned nothing for the white-on-blue bubble of the sent message, which the vision model read
    exactly. When the final pass or a rescan reads engagements from screen text, it now looks at the saved
    screenshot nearest each sent message (at most 4 per pass) and takes the complete text from the picture. If
    the screen text showed no message, it looks near screens that show a chat being sent to. A model without
    vision, or no saved screenshots, leaves the screen-text result as it was.
  - `frames()` in `event-api.mjs`, the pictures the AI looks at, falls back to the session's saved screenshots
    (those kept with *Keep screenshots*). It uses them when nothing recent is in memory (after a restart, or on a
    finished session) and when a time and session are given. Bytes are a plain `Uint8Array`, so it also runs in
    the extension. Profile pictures are found as before.

- **Web container: screen-share sessions no longer lose what happened mid-session.** Found on a live container
  with a slow vision model (~35 s a look), where a session that went Activity Log → Facebook Messenger →
  Activity Log was saved with 0 actions and summarised as "No activity was recorded". Four causes, four fixes:
  - `web/vision.mjs` kept only the newest settled picture while the model was busy, so every page visited in
    between was dropped. It now keeps a first-in-first-out queue (`MAX_QUEUE` = 12) and works through it in
    order. When the queue is full it thins an interior picture, never the first or the latest. `flush()` looks
    at the last unsettled picture at once and resolves when the queue is empty. `reset()` (a new recording)
    ends a pending flush, and late answers for the previous session are discarded. `stats()` also reports
    `queued`, `thinned` and `draining`.
  - Stop saved the session and started engagements and the summary before the screen reader had caught up.
    Stop still saves the session at once and answers promptly. Then, in the background and one session at a
    time, it waits for `recorder.drain()`, rebuilds the session from the activity store, and only then writes
    engagements and the summary. In the web container, `drain()` flushes the screen reader, capped at 180 s.
    *Build summary and engagements* on a finished session also rebuilds its actions first, so sessions
    already saved empty recover what arrived late.
  - Screen-text rows recorded before the screen reader named the page now get its app, and its window title
    and address where theirs were only the share's generic labels ("Shared window", "Chrome - Shared
    window") (`relabelScreens` in `web/server.mjs`).
  - `engage.mjs`: screen text under one generic window title is no longer merged into a single entry. Up to 10
    distinct pictures, spread over the session, are kept, and the Activity Log tab itself is left out. When the
    final pass or a rescan finds no actions on social sites, engagements are read from the session's screen
    text instead, and the platform it names is registered as social unless it is already marked not social.
    With fewer than 3 actions, the summary is written with the screen text too.
- The shared-screen capture is now 1280 px wide at JPEG quality 0.65 (was 1600 px, 0.7), so the vision model reads
  each picture faster; OCR stays legible.

- WCAG AA contrast in both light and dark themes:
  - secondary text was 3.9:1 (dark) and 3.5:1 (light), now at least 4.7:1;
  - the primary button was 3.2:1, now 4.8:1;
  - the light-theme success colour was 3.2:1, now 5.0:1;
  - the "Recording" badge was white on red, about 3.9:1.
- The recording status no longer re-announces itself to screen readers on every 4-second refresh.
- Closing a drawer opened with a keyboard shortcut returns focus to the page, not `<body>`.
- Banner buttons used an undefined `btn-small` class and rendered full size.
- JSON/TXT download buttons in Sessions were underlined like links.
- At 320 px the view switcher overflowed the screen and timestamps overlapped their icons.
- The web image's `.dockerignore` allow-list now includes the new web modules. Without them the
  image build would have failed at `COPY`.
- `HEALTHCHECK` used `/api/status`, which returns 401 once sign-in is on. It now uses `/healthz`.
- Oversized OIDC session cookies keep one required group instead of dropping all groups.
- Found by the UI audit:
  - Start recording menu: in the web container, keyboard focus and the default highlight went to the
    hidden "Choose windows…" item. They now go to the first item this flavour offers.
  - Settings opened with focus left behind the dialog in the extension and web container.
  - Settings › "How much space will I need?" disappeared in the web container, because its per-flavour
    description overwrote the link.
  - Sessions showed **Change folder** in flavours that can't choose a folder.
  - Sessions row buttons (Open, Rename, JSON, TXT, ×) didn't say which session they act on, and × had no
    accessible name. The new names keep the visible text (WCAG 2.5.3 label in name).
  - Deleting a session said "The recording itself stays in screenpipe" in every flavour; each flavour
    now says what really happens.
  - When a sign-in expired, the status pill kept the old text (or "Viewer server stopped — run node
    sp-viewer.mjs") until the next poll, and the empty timeline offered Start recording. The pill now
    says **Signed out** at once and the timeline offers **Sign in again**.
  - The "Local" badge's tooltip said "All data stays on this PC" in the extension and web container.

- `aiManaged` was never passed from `event-api.mjs` to the AI service, so the web container didn't tell
  Settings that its model is managed.
- Clicking *Fetch models* straight after typing the address did nothing while the fetch from leaving the
  field ran.

### Security

- No stack traces or internal error messages reach clients. HTTP 500 answers are only
  `{"error":"internal server error","requestId":"…"}`, and the details go to the log.
- Production regions refuse to start without sign-in, with a basic-mode password shorter than 12
  characters, or with an AI endpoint outside the egress policy.
- Stricter configuration checks:
  - `AL_SESSION_SECRET` must be at least 32 characters;
  - the OIDC redirect host must be in `AL_HOSTS`;
  - URLs must not contain credentials;
  - booleans are strict.
- OIDC hardening:
  - `alg=none` and HS* tokens are rejected, and the key type must match the algorithm;
  - the JWKS refetch has a cooldown;
  - the PKCE state, nonce and verifier are sealed in a short-lived signed cookie;
  - authorization codes can't be replayed;
  - return URLs are limited to same-site paths.
- The proxy mode warns that it must sit behind a proxy that strips its headers. The manifests
  provide that through STRICT mTLS and an AuthorizationPolicy that only admits the ingress gateway.
- Kubernetes pods run non-root:
  - read-only root filesystem, every capability dropped, seccomp RuntimeDefault;
  - no service-account token and no privilege escalation;
  - secrets only from External Secrets.
- Zero public egress in code, CI and manifests: images come from Harbor, packages from
  Artifactory, and AI from regional LiteLLM.
- The signed-in badge receives only the display name and sign-out/sign-in paths, never the
  subject id or groups. API clients using Bearer tokens get no `account` field.

[Unreleased]: https://github.com/Cykasmikk/activity-log/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/Cykasmikk/activity-log/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Cykasmikk/activity-log/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Cykasmikk/activity-log/releases/tag/v0.1.0
