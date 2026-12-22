# Activity Log

A record of what an analyst does on screen, written as plain steps: *opened the supplier portal, searched
"invoice 4471", copied the total, switched to Excel, typed it into the ledger*. Open it as a Timeline, a list of
Actions, or saved Sessions you can reopen, download and share. A **time ruler** above the Timeline marks clock times by
itself, shows when things happened, and takes you to any moment (click, drag or keyboard; zoom from days to seconds).

It runs as one **web container** (`web/server.mjs`, Node 22, SQLite, zero runtime npm dependencies) that you open in
any browser. It records what you **share** from the page (a screen, a window or a tab, picked in the browser's own
share dialog): the page sends a picture when the view changes, the container reads its text (tesseract) and, with a
vision model, what you did. Browsers can install it as an app (PWA).

The vision model also records the other side of the conversation: what people, AI assistants and the system said to
you (chat messages, replies and mentions, an AI's answer, a dialog or terminal output), kept word for word in your own
record. What was only on screen in passing (a feed, a sidebar, search results) is kept apart as a short, collapsed
**Seen** note, never mixed in with what you did.

It serves two outcomes from the same recordings:

- **For the people who record**: their ops logs written for them (Timeline, Actions, Sessions, Engagement, AI
  summary), private to them unless they share a session.
- **For the agency**: every recording also becomes a pseudonymous training trajectory (the steps, what came in, and the
  screenshots) that **global admins** see, export and purge in the **Training data** view, to train models to do the
  tasks observed. Global admins are ordinary SSO users in an admin Ping group: list that group in both
  `OIDC_ADMIN_GROUPS` (read and manage every session) and `TRAINING_ADMIN_GROUPS` (training data), as the regional
  overlays do with the placeholder `al-admins`.

With an AI model connected (any OpenAI-compatible endpoint: LiteLLM with vLLM behind it in production, Ollama for
testing) it also shows:

- **Engagement**: who you messaged and who messaged you, what you posted, followed or looked up, grouped by person
  across platforms (AI assistants apart from people), as a list or as a network map.
- **AI summary**: a short account of each session, written when recording stops.
- **Ask AI**: questions about your activity, or about the one session you have open.

```mermaid
flowchart LR
  B["Browser<br/>viewer/ (the only UI)"] -- "/api, /api/stream (SSE)" --> S["web/server.mjs<br/>sign-in, probes, JSON logs"]
  S --> E["event-api.mjs + ai-service.mjs<br/>(shared, browser-safe modules)"]
  E --> D[("SQLite on /data")]
  S -- "ALVB-encrypted virtual buckets" --> O[("S3-compatible object storage<br/>Ceph RGW or Oracle Object Storage")]
  E --> L["LiteLLM → vLLM<br/>(Ollama for testing)"]
  S -. "enterprise" .-> P["PingIdentity OIDC · Istio STRICT mTLS<br/>OpenShift / VKS in east, central, west<br/>Harbor · Artifactory · GitLab CI · Argo CD / Flux"]
```

## Quick start

On your own machine (Docker), from the repository root:

```
docker compose -f web/compose.yaml up -d --build
```

Open http://localhost:3050, choose **Start recording › Share and record…**, and pick what to share. Without Docker:
`node web/server.mjs` (Node 22.23 or later; `tesseract` on the PATH for screen text). With nothing configured it
listens on `localhost` only, for you alone, and keeps everything in one SQLite file. Without tesseract (a developer
machine, say) the server logs a warning at start and records the shared pictures without their text; the container
image includes it.

## Sign-in

| `OIDC_MODE` | Use it for | How |
|---|---|---|
| `none` | your own machine | no sign-in; refused with `AL_HOSTS` or a production `REGION` |
| `basic` | a small shared install | `AL_PASSWORD` on the sign-in screen (browsers) or HTTP Basic (API clients) |
| `proxy` | behind Istio + PingAccess | trusted user and groups headers, only behind STRICT mTLS + an AuthorizationPolicy |
| `oidc` | PingIdentity (PingFederate) | browsers: Authorization Code + PKCE (S256) and a sealed session cookie; API clients: `Authorization: Bearer <JWT>` |

Tokens are checked with `node:crypto` only (RS/ES 256-512, never `none` or HS*; exact `iss` and `aud`; 60 s skew;
required groups; JWKS refetched on an unknown `kid`). Production regions (`REGION=east|central|west`) require
sign-in and enforce the AI egress policy (`AI_ALLOWED_HOSTS`). Details: [web/README.md](web/README.md).

## Your data

- **Private by default, shared on purpose.** With `oidc` or `proxy`, each person's activity, screenshots, recording
  and sessions are their own (`store.forActor` in `web/sqlite-db.mjs`). The owner can share a session read-only with
  data-holding PingIdentity security groups (`SECURITY_GROUP_PREFIX` / `SECURITY_GROUPS`; directory-wide groups such
  as All-Staff never qualify); `OIDC_ADMIN_GROUPS` members read and manage everything. Anyone else gets `404`.
- **Encrypted object storage (virtual buckets).** Optionally, finished and shared sessions are copied to one
  S3-compatible bucket per region (`S3_PROVIDER=oracle|ceph`). Inside it every object is sealed client-side in an
  ALVB envelope (AES-256-GCM, bound to its key) with a data key derived per virtual bucket (`personal`, one per
  holding group, `training`) from `VB_MASTER_KEYS`; `VB_ACTIVE_KID` picks the write key and older kids stay
  readable for rotation. Nothing is ever uploaded unencrypted.
- **Deleting is for good.** Deleting a session removes it, its activity and screenshots in its window and its
  object-storage copy, writes an audit line, and every open tab that could see it drops it at once (live push over
  `GET /api/stream`).
- **Retention.** `RETENTION_SESSIONS_DAYS` (default `0` = keep until deleted), `RETENTION_TRAINING_DAYS` (default
  `730`) and `RETENTION_TRAINING_FRAMES_DAYS` (default `180`), swept at start-up and every 6 hours.
- **Download your session.** When you stop recording, a banner offers the session's JSON file at once
  (**Download JSON**, `GET /api/sessions/<id>.json`); Sessions also exports `.json` and `.txt`. These files never
  contain owner, sharing or training-only fields.

## Training data

Every recording also becomes one **training trajectory** (`web/trajectory.mjs`, schema `al-trajectory/1`, gzip JSON
Lines) that administrators can use to build fine-tuning datasets.

- **What is captured**: the pictures you share (also when *Keep screenshots* is off, unless
  `TRAINING_CAPTURE_FRAMES=0`), the text read off them, and each step the vision model infers from a before/after pair
  (click, type, key, hotkey, scroll, drag, switch app, navigate, wait, ...; points and boxes on a 0-1000 grid). There is
  no keystroke or pointer logger: every step is marked `source: "vision-inferred"`. At Stop, the model infers the task,
  its episodes and the outcome.
- **Notice**: while training is on, the start menu tells you before you record that the recording also feeds a
  training dataset and is kept even if you delete the session.
- **Redaction at capture** (`redact.mjs`): private keys, JWTs, Bearer tokens, cloud keys, API tokens, passwords in
  URLs, secret-looking URL parameters, card numbers and other high-entropy strings become `[redacted:<kind>]` before
  anything is stored, for your own events and the training data alike. Password fields are `[redacted]`. Names and
  e-mail addresses are kept. Messages that came in for you are the one exception: verbatim in your own record,
  redacted like everything else in training.
- **Pseudonymity**: operators appear as `op-<16 hex>` (HMAC-SHA256 of the sign-in id with `TRAINING_PSEUDONYM_KEY`),
  trajectories as `ts-<24 hex>`; the real sign-in id and session id stay only in SQLite.
- **Retention**: deleting a session does not delete its trajectory; `RETENTION_TRAINING_DAYS` and
  `RETENTION_TRAINING_FRAMES_DAYS` do. `TRAINING_ENABLED=0` turns the whole pipeline off.

**Task labels.** The task and its parts, as the model inferred them at Stop, are the labels a fine-tuning example is
given. Nobody types labels while recording: a training admin opens a recording, reads the suggestion and presses
*Looks good*, or corrects the text (never the step ranges). The list shows and filters what was checked, *Next
unchecked* goes on to the next one, and the AI's original text is kept with a corrected one. Exports can take checked
recordings only (`checked=yes`).

**Admin screen and export API.** Members of `TRAINING_ADMIN_GROUPS` (the global admins: the overlays list the same Ping
group as `OIDC_ADMIN_GROUPS`; `OIDC_ADMIN_GROUPS` alone grants nothing here unless its group is listed) get a **Training data** view: summary tiles, filters, a paged table, a preview with before/after screenshots
and the action point, a quick check of the AI-suggested task labels, export, purge and an audited privacy purge (reason and typed confirmation). Everyone else never
sees it, and its routes answer them `404`. The same data is available to API clients with a bearer token from the
same issuer whose `groups` claim includes a training admin group (read and export only; label checks and purges are
for signed-in people):

```
# raw al-trajectory/1 records, or format=chat for one OpenAI-compatible chat fine-tuning example per step
curl -sS -H "Authorization: Bearer $TOKEN" \
  "https://activity-east.corp.internal/api/admin/training/export?format=chat&frames=refs&since=2026-11-01" \
  -o training.jsonl.gz
# the last line is {"record":"export_end",...,"next_cursor":...}: pass it back as &cursor=... to resume
zcat training.jsonl.gz | tail -1
```

Routes (`/api/admin/training`): `summary`, `trajectories` (filters `since`, `until`, `operator`, `outcome`, `checked=yes|no`;
`cursor`, `limit` ≤ 200), `trajectories/<ts-id>`, `trajectories/<ts-id>/frames/<n>.jpg`, `export` (`format=raw|chat`,
`frames=none|refs|inline`, `dry_run=1`; at most `TRAINING_EXPORT_MAX_BYTES` per export and 2 at a time per person),
`PUT trajectories/<ts-id>/labels`, `DELETE trajectories/<ts-id>` and `POST purge`. Identity in exports needs `TRAINING_IDENTITY_GROUPS` too and is audited.
Every call writes an audit line without content. Full reference: [web/README.md](web/README.md#training-data).

## Configuration

Every setting is read and validated once at start-up by `web/config.mjs`; a wrong value stops the server with every
problem listed (secret values are never echoed). [`.env.example`](.env.example) lists every variable with a comment
and a safe default; [web/README.md](web/README.md) explains each one. Secrets (`OIDC_CLIENT_SECRET`,
`AL_SESSION_SECRET`, `AI_API_KEY`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `VB_MASTER_KEYS`,
`TRAINING_PSEUDONYM_KEY`) come only from the secret store through External Secrets, never from git.

## Deployment

The container image (`web/Dockerfile`, built from Harbor, `USER 1001:0`, read-only root filesystem) runs on
**OpenShift** (restricted-v2) or **VKS/VCF** (`deploy/k8s/components/vks`), behind **Istio** (STRICT mTLS, v1 APIs),
as a one-replica StatefulSet (SQLite has one writer) in three regions: `deploy/k8s/overlays/{east,central,west}` hold
every regional value (hosts, OIDC client, LiteLLM endpoint, object storage, `VB_ACTIVE_KID`, retention, training admin
group, egress CIDRs, an encrypted storage class for the SQLite volume). Clusters change only through git: GitLab CI
builds, scans and pushes to Harbor, then pins the image in an overlay for **Argo CD** or **Flux**. Validate offline
with `kustomize build deploy/k8s/overlays/<region>`; never `kubectl apply`.

| Document | What's in it |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Diagrams: runtime, sign-in, AI egress, shutdown, CI/GitOps, regions, security groups, virtual buckets and keys, delete + live push, training capture → export |
| [web/README.md](web/README.md) | Running the container, every setting, sign-in modes, sharing, object storage, retention, training data and its API, probes, image, regions |
| [docs/jira-onboarding.md](docs/jira-onboarding.md) | Onboarding epic and stories (Harbor, Artifactory, PingIdentity, clusters, Istio, LiteLLM, GitLab + GitOps, sign-off) |
| [AGENTS.md](AGENTS.md) · [PARITY.md](PARITY.md) | Rules and verification commands for coding agents; the seams that keep one UI |
| [CHANGELOG.md](CHANGELOG.md) | What changed, and how to upgrade |

## Testing

```
npm install                       # once: the test driver (playwright-core), from Artifactory at work
npm run build                     # dist/web, with the build guards
npm test                          # everything: build guards, unit suites, UI suites, UI regression (several minutes)
node test/run.mjs --only unit     # build guards + unit suites (no browser)
node test/run.mjs --only ui       # build guards + every screen and dialog vs test/baselines/web (needs Chromium)
node test/run.mjs --only browser  # build guards + every browser suite + UI regression (what CI's test:ui runs)
```

## Other flavours

Activity Log used to ship a Windows app (with its own installable app) and a browser extension as well. They were
dropped; their last code is at git tag `archive/multi-flavour`. The seams that let one come back are kept and checked
by the build: one UI in `viewer/`, one feature list (`features.mjs`), one `/api` (`event-api.mjs`), browser-safe shared
modules and one session format. See [PARITY.md](PARITY.md).
