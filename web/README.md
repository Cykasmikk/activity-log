# Activity Log: web container

Activity Log served from a container and opened in any browser (and installable as an app). It records what you
**share** from the page (a screen, a window or a browser tab, picked in the browser's own share dialog). The page
sends a picture whenever the view changes, the container reads its text, and everything shows up in the Timeline,
Actions and Sessions. Settings › *What this version can do* lists what it can and can't do.

For enterprise use it signs people in with PingIdentity, keeps each person's activity and sessions apart (sharing
them read-only with PingIdentity security groups), keeps finished sessions durably and encrypted in S3-compatible
object storage, deletes for good and tells every open tab at once, keeps a pseudonymous training dataset with its own
admin screen and export API, answers Kubernetes probes, writes JSON logs, shuts down cleanly and only sends activity
to approved AI endpoints. Diagrams: [docs/architecture.md](../docs/architecture.md).

## Run it on your machine

From the repository root:

```
docker compose -f web/compose.yaml up -d --build
```

Open http://localhost:3050, choose **Start recording › Share and record…**, and pick what to share.
Stop it from the page, or with the browser's own *Stop sharing* button.

Data lives in the `activity-log-data` volume (`/data`): one SQLite file with your activity,
screenshots, sessions and training data. Raw activity is kept 30 days (`AL_KEEP_DAYS`); sessions until you
delete them (or `RETENTION_SESSIONS_DAYS`).

Without Docker: `node web/server.mjs` (Node 22.23 or later; `tesseract` on the PATH for screen text). Without
tesseract the server logs a warning at start (`tesseract not found`) and records the shared pictures without their
text; the container image (`web/Dockerfile`) includes it.

## Settings (environment)

Every setting is read and checked once at start-up by `web/config.mjs`. If anything is wrong the
server doesn't start: it logs one JSON line listing every problem (secret values are never echoed)
and exits with code 1. [`.env.example`](../.env.example) has every variable with comments.

### Server

| Variable | Default | |
|---|---|---|
| `AL_PORT` | `3050` | Port to listen on (the Kubernetes overlays use `8080`) |
| `AL_HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Address to listen on |
| `AL_HOSTS` | *(empty)* | Other host names the page may be opened as, comma-separated, e.g. `activity-east.corp.internal`. Any other `Host` is refused (DNS-rebinding guard). Needs a sign-in mode other than `none`. |
| `AL_DATA` | `/data` in the image | Folder for the SQLite database |
| `AL_KEEP_DAYS` | `30` | Days of raw activity to keep (1–3650) |
| `AL_SHUTDOWN_GRACE_MS` | `10000` | How long a shutdown may take after SIGTERM, shared between in-flight requests and saving everyone's work (0–300000; the overlays use `15000`) |
| `REGION` | `local` | `east`, `central`, `west` or `local`. Any region other than `local` is **production**: sign-in is required and the AI egress policy is enforced. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

Booleans accept `1`/`0`, `true`/`false`, `yes`/`no`, `on`/`off`; anything else is an error.

### Sign-in

| Variable | Default | |
|---|---|---|
| `OIDC_MODE` | see below | `none`, `basic`, `proxy` or `oidc` |
| `AL_PASSWORD` | *(empty)* | `basic` mode: typed on the sign-in screen (browsers) or sent as HTTP Basic (API clients, any user name). At least 12 characters in a production region. |
| `OIDC_ISSUER_URL` | | `oidc`: the PingFederate issuer, e.g. `https://sso.corp.internal` (https only) |
| `OIDC_CLIENT_ID` | | `oidc`: the client registered for this region, e.g. `activity-log-east` |
| `OIDC_CLIENT_SECRET` | *(empty)* | `oidc`: client secret (from the secret store; empty for a public client) |
| `OIDC_REDIRECT_URI` | | `oidc`: `https://<host>/auth/callback`; its host must be in `AL_HOSTS` |
| `OIDC_AUDIENCE` | the client id | `oidc`: required `aud` of Bearer tokens from API clients |
| `OIDC_SCOPES` | `openid profile email` | `oidc`: must include `openid` |
| `OIDC_REQUIRED_GROUPS` | *(empty)* | `oidc`, `proxy`: comma-separated; a user must be in at least one |
| `OIDC_USER_HEADER` | `x-forwarded-user` | `proxy`: header the proxy puts the user in |
| `OIDC_GROUPS_HEADER` | `x-forwarded-groups` | `proxy`: header the proxy puts the groups in |
| `AL_SESSION_SECRET` | | `oidc` (required): at least 32 characters (e.g. `openssl rand -base64 48`); signs the session and login cookies. `basic` (optional): signs the password session cookie so sessions survive a restart; without it a key made at start-up is used. |

When `OIDC_MODE` isn't set: `oidc` if `OIDC_ISSUER_URL` is set, else `basic` if `AL_PASSWORD` is
set, else `none`. With no `OIDC_*` or `REGION` variables everything works exactly as before:
localhost only, optionally with a password.

| Mode | Use it for | How it works |
|---|---|---|
| `none` | Your own machine | No sign-in. Refused at start-up together with `AL_HOSTS` or a production `REGION`. |
| `basic` | A small shared install | Browsers: the sign-in screen's password form (one-off form token in a SameSite=Strict cookie, same-origin check, 10 wrong passwords per client per 5 minutes, then 429), then an 8-hour HMAC-SHA256-signed session cookie (HttpOnly, SameSite=Lax; `Secure` and `__Host-` on https). Changing `AL_PASSWORD` signs everyone out. API clients: HTTP Basic as before, compared in constant time. |
| `proxy` | Behind Istio + PingAccess (or another authenticating proxy) | Trusts `OIDC_USER_HEADER` / `OIDC_GROUPS_HEADER`. Only run it where the mesh guarantees the proxy set them and stripped them from client requests (STRICT mTLS + AuthorizationPolicy, as in `deploy/k8s`). |
| `oidc` | PingIdentity (PingFederate) on-prem | Browsers: Authorization Code + PKCE (S256) via `/auth/login` → `/auth/callback`, then an 8-hour HMAC-SHA256-signed session cookie (HttpOnly, SameSite=Lax; `Secure` and `__Host-` on https). API clients: `Authorization: Bearer <JWT>` from the same issuer. |

OIDC details:

- Discovery from `OIDC_ISSUER_URL/.well-known/openid-configuration`, keys from its `jwks_uri`,
  cached for an hour and fetched again when a token names an unknown `kid` (at most every 30 s),
  so PingFederate key rotation needs no restart.
- Tokens: RS256/384/512 or ES256/384/512 only (never `none` or HS*), key type must match, exact
  `iss` and `aud`, `exp`/`nbf`/`iat` with 60 s skew, nonce and `azp` on sign-in, required groups.
- Routes: `GET /auth/signin` (the sign-in screen), `GET /auth/login?return=/path` (same-site paths only;
  `prompt=login` makes PingFederate ask again, for *Try another account*), `GET /auth/callback`,
  `GET|POST /auth/logout` (clears the cookie and goes to PingFederate's end-session endpoint with
  `post_logout_redirect_uri` = `/auth/signin?signed_out=1`), `GET /auth/me` (who is signed in, as JSON).
- Opening a page without a session redirects to `/auth/signin?return=<path>`; API calls answer
  `401 {"error":"not signed in"}` (the page then shows *Your sign-in has expired* with **Sign in again**),
  and a user outside the required groups gets `403` (JSON for API clients, the *Access restricted* screen
  for browsers).
- Signed-in browsers (`oidc`, `proxy`, and `basic` through the sign-in screen) see their name and
  **Sign out** in the top bar; the server adds `account: { name, signOut, signIn }` to `/api/status` only for them
  (training admins also get `trainingAdmin: true`, identity exporters `trainingIdentity: true`).
- The sealed session cookie keeps the groups that decide access: the duty groups (`OIDC_REQUIRED_GROUPS`,
  `OIDC_ADMIN_GROUPS`, `TRAINING_ADMIN_GROUPS`, `TRAINING_IDENTITY_GROUPS`) first, then the data-holding groups. If it
  would pass 3800 characters, holding groups are dropped from the end (a warning with counts only); if the duty groups
  alone don't fit, the sign-in fails with a logged reason.

The sign-in screen (`web/signin.mjs`, modes `oidc` and `basic`) is one self-contained page in the app's
Patina look (Deep Teal, or Paper when the operating system is light), with a cut-corner region tag. It has no script and
loads nothing (served with `default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'`).
States: start (*Sign in with PingIdentity SSO*, or the password form), `?signed_out=1` (*You have been
signed out*, no automatic sign-in), and `?error=forbidden|refused|expired|failed|unavailable` (403 and 503
for the first and last; each with *Try again* or *Try another account*). Browser sign-in failures on
`/auth/callback` land here; API clients still get JSON. Unknown error codes are ignored and the return
path is same-site only.

Register in PingFederate, per region: redirect URI `https://activity-<region>.corp.internal/auth/callback`,
post-logout redirect URI `https://activity-<region>.corp.internal/auth/signin?signed_out=1`, grant type authorization code
with PKCE required, scopes `openid profile email`, and a `groups` claim (see
[docs/jira-onboarding.md](../docs/jira-onboarding.md), AL-3).

### AI model

| Variable | Default | |
|---|---|---|
| `AI_BASE_URL` | `http://host.docker.internal:11434/v1` (compose) | Default AI endpoint (OpenAI-compatible: LiteLLM, vLLM, Ollama). Settings › AI model in the page overrides it. No user name or password in the URL. |
| `AI_MODEL`, `AI_API_KEY`, `AI_VISION_MODEL` | `qwen3.8:27b` (compose), none, same model | Model name, key (LiteLLM virtual key) and the model that sees pictures |
| `AI_LOCAL` | `1` | `0` if the model runs on another machine (changes the privacy note) |
| `AI_VISION` | `1` | `0` = don't read actions off the shared screen with the model |
| `AI_ALLOWED_HOSTS` | *(empty)* | Comma-separated hosts the AI endpoint may be; `*.example.com` matches any subdomain |
| `AI_ALLOW_EXTERNAL` | `0` | `1` = the AI endpoint may be any host (not for production) |

**Egress policy.** It is enforced when `REGION` is a production region or `AI_ALLOWED_HOSTS` is set.
Then the AI endpoint must match `AI_ALLOWED_HOSTS` (or, with an empty list, be a cluster-internal
or private-network host), unless `AI_ALLOW_EXTERNAL=1`. Link-local and cloud-metadata addresses
(`169.254.0.0/16`, `fe80::/10`) are always refused. In a production region the pod's own loopback addresses
(`localhost`, `127.0.0.0/8`, `0.0.0.0`, `::1`; the mesh sidecar's admin port lives there) are refused too, even
with `AI_ALLOW_EXTERNAL=1`, unless `AI_ALLOWED_HOSTS` names that exact host. It is checked:

- at start-up for `AI_BASE_URL` (a config error stops the server);
- when an address is saved or tested in Settings › AI model (`400`, `code: "ai_egress"`, and the
  page marks the Address field and says to use the region's address);
- before every call (`ai-client.mjs` `validateUrl`; a blocked call is never sent).

AI calls carry the request's trace headers (`x-request-id`, `traceparent`, `b3`, `x-b3-*`, …) and
are retried at most twice, with backoff and jitter, on 429/502/503/504.

### Data segregation (PingIdentity security groups)

When people sign in as themselves (`OIDC_MODE=oidc` or `proxy`), each person has their own activity,
screenshots, recording and sessions. Sessions are **private to their owner** until the owner shares them
with one or more *holding groups*: members of those groups can view, export and Ask AI about them
(read-only); renaming, deleting, editing engagements, rebuilding the AI summary and changing sharing stay
with the owner and admins (`403` for anyone else; sessions you can't read answer `404`). With `none` or
`basic` sign-in there is one shared owner and nothing changes.

| Variable | Default | |
|---|---|---|
| `SECURITY_GROUP_PREFIX` | *(empty)* | Ping groups starting with this are holding groups, e.g. `al-holding-` (the overlays' placeholder) |
| `SECURITY_GROUPS` | *(empty)* | Comma-separated allow-list of holding groups (a group matching either this or the prefix counts). With neither set, every group the user has except `OIDC_REQUIRED_GROUPS` and `OIDC_ADMIN_GROUPS`. Set one of them in production so directory-wide groups such as All-Staff never become holding groups. |
| `OIDC_ADMIN_GROUPS` | *(empty)* | Comma-separated Ping groups whose members read and manage every session (admins, auditors). With `oidc` / `proxy` sign-in only they may change, test or list models for Settings › AI model (empty: nobody may). Required in production regions with `oidc` / `proxy`. |

Share from the Sessions tab (*Share*, then tick groups) or with
`POST /api/sessions/<id>/sharing {"shared_groups":["al-holding-alpha"]}` (`[]` makes it private again;
a non-admin can only pick groups they are in). Each change is logged as `session_sharing_updated`.
Group membership is read from the token (or `OIDC_GROUPS_HEADER`) on every request, so changes in
PingFederate apply at the next request. Downloaded `.json` / `.txt` files never include owner or sharing
information.

### Durable storage (encrypted virtual buckets on S3-compatible object storage)

Optional. With these set, ended, finalized and shared sessions and the screenshots they keep are copied, encrypted,
to one S3-compatible bucket per region (Oracle Object Storage's S3 Compatibility API or Ceph RGW), and a fresh volume
restores them (with owner and sharing) at start-up. SQLite stays the live store. The four marked *required* go
together, and with them the two `VB_*` keys: set all or none. Code: `web/s3-store.mjs` (SigV4 client, provider
profiles) and `web/vb-crypto.mjs` (keys and envelope).

| Variable | Default | |
|---|---|---|
| `S3_PROVIDER` | `oracle` | `oracle` (Oracle Object Storage) or `ceph` (Ceph RGW): the provider profile |
| `S3_ENDPOINT` | *(empty)* | *Required.* `https://` origin of the region's private S3 endpoint; no path, user name or password. `http://` only for `localhost`. Link-local and cloud-metadata addresses are refused. |
| `S3_BUCKET` | *(empty)* | *Required.* Bucket name (3–63 of `a-z 0-9 . -`), one per region |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | *(empty)* | *Required.* An OCI Customer Secret Key or a Ceph RGW user key, from the secret store (ExternalSecret), never in the ConfigMap. Never logged. |
| `S3_REGION` | oracle: `us-ashburn-1` locally, else `REGION`; ceph: `default` | The region requests are signed for (OCI region identifier, or the RGW zonegroup) |
| `S3_PREFIX` | `activity-log` | Key prefix inside the bucket |
| `S3_FORCE_PATH_STYLE` | `1` | `1` = `https://endpoint/<bucket>/<key>` (both providers); `0` = virtual-hosted |
| `VB_MASTER_KEYS` | *(empty)* | *Required with S3.* Secret: `kid:base64(32 random bytes)`, comma-separated for rotation (kid: 1–32 of `a-z 0-9 -`; at most 16; `openssl rand -base64 32`). Never logged; the start-up summary shows kids only. |
| `VB_ACTIVE_KID` | *(empty)* | *Required with S3.* The kid new objects are encrypted with (not secret). Every kid in `VB_MASTER_KEYS` stays readable. |
| `VB_GROUP_PRIORITY` | *(empty)* | Comma-separated holding groups: an owner in several stores new sessions in the first one listed (default: the alphabetically first) |
| `S3_MIGRATE_LEGACY` | `0` | `1` = run the one-time migration of the v0.1.0 plaintext layout again at this start (set it back to `0` afterwards) |

**Virtual buckets.** One physical bucket holds logically and cryptographically separate *virtual buckets*:
`personal` (owners with no holding group), `g-<16 hex>` (one per data-holding group: the first 16 hex of a SHA-256 of
the group name, so no group name appears in a key) and `training` (the training data below). A session's vb is chosen
when it is created and never moves; who may read it is still decided by the store (`forActor`), and the server
decrypts for every reader it allows. The vb never appears in API answers.

**Keys and envelope.** Each vb's data key is `HKDF-SHA256(master key, salt "activity-log/vb/v1", info "<vb>|<kid>")`.
Every object is an **ALVB v1** envelope: `"ALVB" | 0x01 | kid | 12-byte random nonce | AES-256-GCM ciphertext | tag`,
with additional authenticated data binding it to its vb and full object key, so a copied or moved object fails to
open. An object that does not open (unknown kid, tampered) is logged (vb, key, kid, reason; no content) and skipped.
To rotate: add the new kid to the secret, switch `VB_ACTIVE_KID`, and keep old kids while objects written with them
exist.

**Keys in the bucket** (no raw user id, group name, `/` or `..` from user data):

```
<S3_PREFIX>/<REGION>/vb/<vb>/<slug>-<12 hex of sha256(sub)>/sessions/<id>/session.alvb
<S3_PREFIX>/<REGION>/vb/<vb>/<slug>-<12 hex of sha256(sub)>/sessions/<id>/frames/<frame>.alvb
<S3_PREFIX>/<REGION>/vb/training/trajectories/<ts-id>.jsonl.gz.alvb
<S3_PREFIX>/<REGION>/vb/training/frames/<training image id>.jpg.alvb
```

Object metadata is only `x-amz-meta-al-kid` and `x-amz-meta-al-vb` (signed, ASCII); owner and sharing travel inside
the envelope. Every request is SigV4 signed with a real `x-amz-content-sha256`; object tagging is never used. Copies
run in the background; if object storage is down, saves still succeed in SQLite and the copy is retried.

**Upgrading from v0.1.0.** At the first start with S3 on, the old plaintext layout (`.../users/<owner>/sessions/...`)
is migrated **once**: each object is encrypted into the vb layout, read back and compared, and only then is the
plaintext one deleted. A done marker in SQLite and (sealed) in the bucket stops later runs. Access is never taken from
a legacy object: sessions SQLite does not already know arrive **private** and must be re-shared (the log names them).

**SQLite at rest** is not encrypted by the app: the overlays put the volume on an encrypted ceph-csi RBD StorageClass
(placeholder `ceph-rbd-encrypted`; LUKS, keys in the KMS).

### Retention

Swept at start-up and every 6 hours (`web/retention.mjs`); each deletion and each sweep writes an audit line with
counts per virtual bucket, never content.

| Variable | Default | |
|---|---|---|
| `RETENTION_SESSIONS_DAYS` | `0` | Days after a session ended before it is hard-deleted, through the same cascade and live push as a person deleting it (`0` = kept until someone deletes it). A session still recording is skipped; an imported one counts from its import. |
| `RETENTION_TRAINING_DAYS` | `730` | Days training data is kept. Production regions must set it, at most `1825`. |
| `RETENTION_TRAINING_FRAMES_DAYS` | `180` | Days the pictures in training data are kept (at most `RETENTION_TRAINING_DAYS`); the trajectories keep their text |

### Deleting and live push

`DELETE /api/sessions/<id>` (owner or admin) removes the session, its owner's activity and screenshots in its window
(never anyone else's) and its object-storage copy, and writes
`{ event: "audit", action: "session.delete", actor, session, vb, counts }`. `GET /api/stream` (Server-Sent Events,
`web/live.mjs`) then tells exactly the open tabs whose person could read it: `session.deleted`, or `session.changed`
when a session is renamed, shared, unshared, finished or new. Messages carry only the session id. At most 6 streams
per person (then `429` and polling), a heartbeat every 25 s, and each stream ends after 10 minutes so the browser
reconnects through sign-in again. Without the stream the page polls, and a `404` for an open session clears it.

### Training data

Every recording also becomes one training trajectory (`web/trajectory.mjs`, schema `al-trajectory/1`, gzip JSON
Lines: a header, one record per picture with its text, one record per step). The steps are inferred by the vision
model from before/after pictures and marked `source: "vision-inferred"`; at Stop one text-only model call infers the
task, its episodes and the outcome. Text is redacted at capture (`redact.mjs`). Operators are pseudonyms
(`op-<16 hex>`), trajectories `ts-<24 hex>`; the sign-in id and session id stay only in SQLite. Deleting a session
does not delete its trajectory; retention does. While training is on, `/api/status` carries
`training: { enabled: true, notice }` and the start menu shows the notice before recording.

| Variable | Default | |
|---|---|---|
| `TRAINING_ENABLED` | `1` | `0` turns the whole pipeline off (no trajectories, no training pictures, no notice) |
| `TRAINING_CAPTURE_FRAMES` | `1` | Keep every picture the page sends for training, whatever *Keep screenshots* says |
| `TRAINING_PSEUDONYM_KEY` | *(empty)* | Secret: base64 of 32+ random bytes. Required in production regions while training is on; locally a random per-install key kept in the database. |
| `TRAINING_ADMIN_GROUPS` | *(empty)* | Ping groups whose members may see, export and purge training data (`oidc` / `proxy`). List your global admin group here as well as in `OIDC_ADMIN_GROUPS` to give admins training data (the overlays do, with `al-admins`); `OIDC_ADMIN_GROUPS` alone doesn't grant it. Required in production regions while training is on. |
| `TRAINING_IDENTITY_GROUPS` | *(empty)* | Training admins also in one of these may export identities (sign-in id, name, session id; audited). Empty = nobody. |
| `TRAINING_ADMIN_LOCAL` | `0` | `1` = training admin for the single-user modes on this machine (development only; refused in production regions) |
| `TRAINING_EXPORT_MAX_BYTES` | `2147483648` | Most one export may stream, uncompressed (1 MiB to 64 GiB) |

**The admin API** (`web/training-admin.mjs`), under `/api/admin/training`. Anyone who is not a training admin gets the
same `404` as an unknown route (and the *Training data* view is never built for them: it appears only when
`/api/status` says `account.trainingAdmin: true`).

| Route | Answer |
|---|---|
| `GET /summary?since&until&operator&outcome&checked` | totals (trajectories, steps, frames, images, bytes, `labels_checked`), last 7 days, by day, operator and outcome |
| `GET /trajectories?since&until&operator&outcome&checked&cursor&limit` | trajectory headers with `labels_checked`, newest first; `checked=yes` or `no` filters on it; `limit` ≤ 200, stable `next_cursor` |
| `GET /trajectories/<ts-id>?offset&limit` | one trajectory: header, its `version`, frame records, steps (pages of ≤ 500) |
| `GET /trajectories/<ts-id>/frames/<n>.jpg` | frame n's training image (`private, no-store`, `nosniff`) |
| `GET /export?format&frames&identity&since&until&operator&outcome&checked&cursor&limit[&dry_run=1]` | streamed gzip JSON Lines (below); `dry_run=1` answers an estimate |
| `PUT /trajectories/<ts-id>/labels {version, instruction, episodes}` | the AI-suggested labels were checked (below): `{ trajectory_id, version, changed, trajectory }` |
| `DELETE /trajectories/<ts-id>` | purge one: SQLite rows, training images and objects |
| `POST /purge {operator_sub \| operator \| session_id, reason, continue_after?}` | privacy purge of every match, object-only copies included; `reason` (1–500 characters) is required and audited. A long object-storage scan answers `object_scan.complete: false` with `next`: send it back as `continue_after`. |

- **Task labels.** `instruction` and `episodes[].instruction` in the header are what the model suggested at Stop, and
  what `format=chat` gives as the task. `PUT .../labels` records that a training admin checked them: send back the
  `version` the preview answered, the `instruction` and every episode (`start_step`, `end_step`, `instruction`), as they
  are or corrected. Texts are 1–300 characters, put on one line and redacted; step ranges and the outcome can't change
  (`400`). `409` with `conflict: "version"` (stored again since the preview: another admin, or picture retention) or
  `"recording"` (not finished yet) means nothing was written. The header then has `labels_checked: true`,
  `labels_checked_at`, `labels_edited` and, when the text differs from the AI's, `labels_original { instruction,
  episodes }`; a header without them was never checked. Who checked is only in the audit log. The trajectory keeps its
  place in the export order, so cursors stay valid, but **a consumer who had already exported it must export it again**
  to get a corrected label (`checked=yes` narrows that down). The object storage copy is replaced in the background and
  retried by the retention sweep.
- **Export formats.** `format=raw`: the stored `al-trajectory/1` records, trajectory after trajectory.
  `format=chat`: one OpenAI-compatible chat fine-tuning example per step (system prompt, the task, the last actions
  and the screen's text and picture, then the action as one tool call, with the 11 tool schemas). `frames=none` (text
  only), `refs` (links to the frame route) or `inline` (base64 data URLs). The last line is always
  `{"record":"export_end",...,"next_cursor":...}`: pass `next_cursor` as `cursor` to resume. An export stops at a
  trajectory boundary past `TRAINING_EXPORT_MAX_BYTES` (`truncated: true`), or answers `413` if the first trajectory
  alone is over it. Streaming waits for the client: one trajectory in memory at a time.
- **Limits.** At most 2 exports at a time per person (`429`, `Retry-After: 30`); at most 2 trajectories parsed at once
  on the server. Unknown or repeated query parameters are refused (`400`).
- **Who may call.** Signed-in browsers must call from the app itself (`Sec-Fetch-Site: same-origin`, or `none` for an
  address typed in): a link or image on another site gets `403`. State-changing calls need `X-SP-Viewer: 1`. API
  clients may use `Authorization: Bearer <JWT>` with a training admin group in its `groups` claim, to read and export
  only (label checks and purges are for signed-in people).
- **Identity.** `identity=true` needs `TRAINING_IDENTITY_GROUPS` as well (else `403`) and adds the sign-in id, name and
  session id; it is audited at warn level when it starts and when it ends.
- **Audit.** Every summary, list, preview, frame read, label check, export, purge and refusal writes
  `{ event: "audit", action: "training.*", actor, route, filters, counts, bytes, identity, requestId }`; never content.
  A label check is `training.labels_checked`: the trajectory, whether and how many texts changed, never a text.
  Purges and label checks send `training.changed` to training admins' open tabs only.

## Operating it

**Probes.** Neither needs a host name or sign-in, so kubelet and the mesh can call them by pod IP.

| Path | Meaning | Answer |
|---|---|---|
| `GET /healthz` | Liveness: the process is serving | `200 {"ok":true,"region":"east"}` |
| `GET /readyz` | Readiness: SQLite answers `SELECT 1`, OIDC discovery and keys are loaded, not shutting down, and (when S3 is on) the bucket answers a signed `HEAD` (cached 5 s) and the active encryption key is loaded | `200 {"ok":true,"region":…,"checks":{"db":true,"auth":true,"s3":true,"keys":true,"draining":false}}` (`s3` and `keys` only when configured), else `503` |

The image's `HEALTHCHECK` calls `/healthz` on `AL_PORT`.

**Logs.** One JSON line per event on stdout: `ts`, `level`, `service` (`activity-log`), `region`,
`request_id`, `trace_id`, `msg`, then details. One access line per request (polling paths at
`debug`). Values under keys that look like passwords, secrets, tokens, cookies, authorization
API keys or access keys are replaced with `[REDACTED]`, and Bearer/Basic credentials and SigV4
`Credential=` / `Signature=` values inside strings are masked.
Every response carries `X-Request-Id` (the caller's, or a new one).

**Errors.** A failure inside the server answers `500 {"error":"internal server error","requestId":"…"}`;
the details are only in the log line with that request id.

**Shutdown.** On SIGTERM or SIGINT: `/readyz` turns `503`, new connections stop after a short
delay (a third of `AL_SHUTDOWN_GRACE_MS`, at most 5 s), and in-flight requests get about half of the grace
period (a long Ask AI answer can be cut short). Then every user's active recording is saved, all at once; summaries
still being written are waited for once; and the last quarter (at most 5 s) is kept for training trajectories, the
retention sweep and pending Object Storage copies, so one slow model call can't take everyone's time. SQLite is closed
with its WAL checkpointed.
Keep `AL_SHUTDOWN_GRACE_MS` plus the pod's preStop sleep under `terminationGracePeriodSeconds`.

**Opening it to other machines** (outside Kubernetes): set `AL_HOSTS` and a sign-in mode, change
the port mapping in `compose.yaml`, and put HTTPS in front: browsers only allow screen sharing on
`https://` pages or on `localhost`.

## Build the image

`web/Dockerfile` builds from Harbor and runs on OpenShift restricted-v2 and VKS/VCF:

- `FROM ${HARBOR_REGISTRY}/${NODE_IMAGE}`: `HARBOR_REGISTRY` defaults to `harbor.corp.internal`,
  `NODE_IMAGE` to `library/node:22.23.5-bookworm-slim`. On your own machine compose passes
  `HARBOR_REGISTRY=docker.io`.
- `APT_MIRROR` / `APT_SECURITY_MIRROR`: Artifactory Debian mirrors for installing tesseract.
- `CORP_CA_PEM_B64`: optional base64 corporate CA, trusted by apt at build time. At run time
  prefer mounting the CA bundle and setting `NODE_EXTRA_CA_CERTS` (the manifests do this;
  OpenSSL-based tools also honour `SSL_CERT_FILE`).
- Runs as `USER 1001:0`. `/app` and `/data` belong to group 0 with group permissions equal to the
  owner's, so the random UID OpenShift assigns (always in group 0) can use them; the code is read-only.
  It works with `readOnlyRootFilesystem: true` when `/data` and `/tmp` are mounted.

```
docker build -f web/Dockerfile -t activity-log-web --build-arg HARBOR_REGISTRY=harbor.corp.internal \
  --build-arg APT_MIRROR=https://artifactory.corp.internal/artifactory/debian-remote .
docker run --rm --user 1000680000:0 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -v al-data:/data -e AL_PORT=8080 -p 127.0.0.1:8080:8080 activity-log-web
curl -s localhost:8080/healthz; curl -s localhost:8080/readyz
```

In GitLab CI the image is built rootless with Kaniko, scanned with Trivy (CVE gate and CycloneDX
SBOM) and pushed to Harbor with an immutable short-commit tag (see `.gitlab-ci.yml`).

## Deploy to the three regions

`deploy/k8s/base` holds everything common: ServiceAccount (no token), ConfigMap, ExternalSecret
(`OIDC_CLIENT_SECRET`, `AL_SESSION_SECRET`, `AI_API_KEY`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`,
`VB_MASTER_KEYS`, `TRAINING_PSEUDONYM_KEY` from the `corp-secret-store` ClusterSecretStore), a one-replica StatefulSet with a 20 Gi ReadWriteOnce volume (SQLite has one
writer), Service, PodDisruptionBudget, default-deny NetworkPolicies, and Istio v1 resources
(PeerAuthentication STRICT, AuthorizationPolicy, VirtualService, DestinationRule with `ISTIO_MUTUAL`).

`deploy/k8s/overlays/{east,central,west}` set the regional values: `REGION`, `AL_HOSTS`, the OIDC
client and redirect URI, the regional LiteLLM URL and `AI_ALLOWED_HOSTS`, the region's object storage
(`S3_PROVIDER`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`), `VB_ACTIVE_KID`, the `RETENTION_*` days,
`TRAINING_ADMIN_GROUPS`, the VirtualService host, secret paths
(`activity-log/<region>/{oidc,session,litellm,objectstorage,vbkeys,training}`), egress CIDRs (PingFederate,
LiteLLM and object storage, HTTPS only), the encrypted storage class of the SQLite volume and the image tag. The security-group settings (`SECURITY_GROUP_PREFIX`,
`SECURITY_GROUPS`, `OIDC_ADMIN_GROUPS`) are in the base ConfigMap with placeholder group names. Each has an optional OpenShift Route. For VKS/VCF,
enable `../../components/vks` in the overlay (it sets UID, GID and fsGroup 1001, which OpenShift
otherwise assigns).

```
kustomize build deploy/k8s/overlays/east > /dev/null      # also central, west: offline, no cluster needed
```

Clusters change only through git: `deploy/gitops/argocd` (AppProject + ApplicationSet over the
three regions) **or** `deploy/gitops/flux` (GitRepository + one Kustomization per region), never
both for one region. CI's deploy jobs pin the new image (`name:tag@digest`) in an overlay and
commit it: east automatically, central and west by a manual job. Placeholders such as hosts, CIDRs,
Object Storage endpoints and buckets, group names and secret paths need real values first: see [docs/jira-onboarding.md](../docs/jira-onboarding.md).

## Privacy

Everything stays in the container's volume, and, when object storage is configured, encrypted in the region's
own bucket (finished and shared sessions with their kept screenshots, and the training data). Pictures are read
inside the container (tesseract). While training is on, every recording also feeds the training dataset (redacted,
pseudonymous, kept until `RETENTION_TRAINING_DAYS`, even if the session is deleted), and the start menu says so.
With an AI model connected, the screen reader, Engagement, AI summary and Ask AI send what they
need (shared pictures, action lines, screen text) to that model, and nothing anywhere else. In a
production region the egress policy limits that model to the approved endpoints. Anything visible
in what you share is recorded, including private messages, so share a single window or tab when you can.
