# Activity Log: web container

The same Activity Log, served from a container and opened in any browser. It records what you
**share** from the page (a screen, a window or a browser tab, picked in the browser's own share
dialog). The page sends a picture whenever the view changes, the container reads its text, and
everything shows up in the same Timeline, Actions and Sessions as the other versions.
Settings › *What this version can do* lists the differences.

For enterprise use it signs people in with PingIdentity, keeps each person's activity and sessions
apart (sharing them read-only with PingIdentity security groups), keeps finished sessions durably in
Oracle Object Storage, answers Kubernetes probes, writes JSON logs, shuts down cleanly and only sends
activity to approved AI endpoints. Diagrams:
[docs/architecture.md](../docs/architecture.md).

## Run it on your machine

From the repository root:

```
docker compose -f web/compose.yaml up -d --build
```

Open http://localhost:3050, choose **Start recording › Share and record…**, and pick what to share.
Stop it from the page, or with the browser's own *Stop sharing* button.

Data lives in the `activity-log-data` volume (`/data`): one SQLite file with your activity,
screenshots and sessions. Raw activity is kept 30 days (`AL_KEEP_DAYS`); sessions until you delete them.

Without Docker: `node web/server.mjs` (Node 22.23 or later; `tesseract` on the PATH for screen text).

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
| `AL_SHUTDOWN_GRACE_MS` | `10000` | How long to let in-flight requests finish after SIGTERM (0–300000; the overlays use `15000`) |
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
  **Sign out** in the top bar; the server adds `account: { name, signOut, signIn }` to `/api/status` only for them.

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
(`169.254.0.0/16`, `fe80::/10`) are always refused. It is checked:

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
| `OIDC_ADMIN_GROUPS` | *(empty)* | Comma-separated Ping groups whose members read and manage every session (admins, auditors). When set, only they may change Settings › AI model. |

Share from the Sessions tab (*Share*, then tick groups) or with
`POST /api/sessions/<id>/sharing {"shared_groups":["al-holding-alpha"]}` (`[]` makes it private again;
a non-admin can only pick groups they are in). Each change is logged as `session_sharing_updated`.
Group membership is read from the token (or `OIDC_GROUPS_HEADER`) on every request, so changes in
PingFederate apply at the next request. Downloaded `.json` / `.txt` files never include owner or sharing
information.

### Durable storage (Oracle Object Storage)

Optional. With these set, ended, finalized and shared sessions and the screenshots they keep are copied to
an Oracle Object Storage bucket through its **S3 Compatibility API**, and a fresh volume restores them
(with owner and sharing) at start-up. SQLite stays the live store. The four marked *required* go
together: set all or none.

| Variable | Default | |
|---|---|---|
| `S3_ENDPOINT` | *(empty)* | *Required.* `https://` origin of the region's S3 Compatibility endpoint (its private endpoint inside the corporate network); no path, user name or password. `http://` only for `localhost`. Link-local and cloud-metadata addresses are refused. |
| `S3_BUCKET` | *(empty)* | *Required.* Bucket name (3–63 of `a-z 0-9 . -`), one per region |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | *(empty)* | *Required.* An OCI Customer Secret Key, from the secret store (ExternalSecret), never in the ConfigMap. Never logged. |
| `S3_REGION` | `us-ashburn-1` locally, else `REGION` | The OCI region identifier requests are signed for (e.g. `us-ashburn-1`); a production region without it gets a warning |
| `S3_PREFIX` | `activity-log` | Key prefix inside the bucket |
| `S3_FORCE_PATH_STYLE` | `1` | `1` = `https://endpoint/<bucket>/<key>` (what Oracle expects); `0` = virtual-hosted |

How it talks to Oracle: every request is AWS SigV4 signed with a real `x-amz-content-sha256`; metadata
travels as `x-amz-meta-owner`, `-visibility`, `-security-groups` and `-region` (stored by Oracle as
`opc-meta-*`), all signed; object tagging (`x-amz-tagging`) is never used because Oracle doesn't support it.
Keys are `<S3_PREFIX>/<REGION>/users/<name-slug>-<12 hex of sha256(sub)>/sessions/<id>/session.json` and
`…/frames/<frame>.jpg`: no raw user id. Copies run in the background; if Object Storage is down, saves
still succeed in SQLite and the copy is retried on the session's next save. Layout and flow:
[docs/architecture.md §9](../docs/architecture.md#9-hybrid-storage-sqlite--oracle-object-storage).

## Operating it

**Probes.** Neither needs a host name or sign-in, so kubelet and the mesh can call them by pod IP.

| Path | Meaning | Answer |
|---|---|---|
| `GET /healthz` | Liveness: the process is serving | `200 {"ok":true,"region":"east"}` |
| `GET /readyz` | Readiness: SQLite answers `SELECT 1`, OIDC discovery and keys are loaded, not shutting down, and (when S3 is on) the bucket answers a signed `HEAD` (cached 5 s) | `200 {"ok":true,"region":…,"checks":{"db":true,"auth":true,"s3":true,"draining":false}}` (`s3` only when configured), else `503` |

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
delay (a third of `AL_SHUTDOWN_GRACE_MS`, at most 5 s), in-flight requests finish until
`AL_SHUTDOWN_GRACE_MS`, every user's active recording is saved, pending Object Storage copies are given
the rest of the grace period, and SQLite is closed with its WAL checkpointed.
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
(`OIDC_CLIENT_SECRET`, `AL_SESSION_SECRET`, `AI_API_KEY`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` from
the `corp-secret-store` ClusterSecretStore), a one-replica StatefulSet with a 20 Gi ReadWriteOnce volume (SQLite has one
writer), Service, PodDisruptionBudget, default-deny NetworkPolicies, and Istio v1 resources
(PeerAuthentication STRICT, AuthorizationPolicy, VirtualService, DestinationRule with `ISTIO_MUTUAL`).

`deploy/k8s/overlays/{east,central,west}` set the regional values: `REGION`, `AL_HOSTS`, the OIDC
client and redirect URI, the regional LiteLLM URL and `AI_ALLOWED_HOSTS`, the region's Object Storage
`S3_ENDPOINT`, `S3_BUCKET` and `S3_REGION`, the VirtualService host, secret paths
(`activity-log/<region>/{oidc,session,litellm,objectstorage}`), egress CIDRs (PingFederate, LiteLLM and
Object Storage, HTTPS only) and the image tag. The security-group settings (`SECURITY_GROUP_PREFIX`,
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

Everything stays in the container's volume, and, when Object Storage is configured, in the region's
own bucket (finished and shared sessions with their kept screenshots). Pictures are read inside the
container (tesseract).
With an AI model connected, the screen reader, Engagement, AI summary and Ask AI send what they
need (shared pictures, action lines, screen text) to that model, and nothing anywhere else. In a
production region the egress policy limits that model to the approved endpoints. Anything visible
in what you share is recorded, including private messages, so share a single window or tab when you can.
