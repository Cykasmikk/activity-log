# Activity Log architecture

How the four flavours share one core, how the enterprise web container runs and signs people in,
and how it is built and delivered to three regions. Everything here matches the code; file names
link the diagram boxes to the source.

- [1. Four flavours, one core](#1-four-flavours-one-core)
- [2. Web container runtime](#2-web-container-runtime)
- [3. Sign-in with PingIdentity (OIDC + PKCE)](#3-sign-in-with-pingidentity-oidc--pkce)
- [4. AI calls and the egress policy](#4-ai-calls-and-the-egress-policy)
- [5. Graceful shutdown](#5-graceful-shutdown)
- [6. Build, delivery and the three regions](#6-build-delivery-and-the-three-regions)
- [7. Inside one region](#7-inside-one-region)
- [8. Data segregation: PingIdentity security groups](#8-data-segregation-pingidentity-security-groups)
- [9. Hybrid storage: SQLite + Oracle Object Storage](#9-hybrid-storage-sqlite--oracle-object-storage)

## 1. Four flavours, one core

One UI, one feature list, one API and one session format. `build/build.mjs` and
`node test/run.mjs --only parity` fail if the flavours drift (see [PARITY.md](../PARITY.md)).

```mermaid
flowchart TB
  subgraph UI["viewer/ (the only UI): index.html, app.js, style.css"]
    APP["app.js<br/>reads status.features, never the flavour name<br/>data-needs + can() hide what a flavour lacks"]
  end

  FEAT["features.mjs<br/>CAPABILITIES + TEXT per flavour"]

  subgraph WIN["Windows app + installable PWA"]
    SPV["sp-viewer.mjs<br/>(node:http)"]
    SP[("screenpipe recorder")]
    SESS[("session files<br/>.json + .txt")]
  end

  subgraph EXT["Browser extension (MV3)"]
    BG["extension/background.js"]
    IDB[("IndexedDB<br/>extension/db.js")]
  end

  subgraph WEB["Web container"]
    SRV["web/server.mjs<br/>auth gate, probes, JSON logs"]
    SQL[("SQLite<br/>web/sqlite-db.mjs")]
    VIS["web/vision.mjs<br/>tesseract + optional vision model"]
  end

  subgraph CORE["Shared modules: run in Node and in the extension (no node: imports)"]
    EAPI["event-api.mjs<br/>/api/* for extension + web"]
    AIS["ai-service.mjs<br/>/api/ai, /api/ask, engagement, summary"]
    AIC["ai-client.mjs<br/>OpenAI-compatible, retry, trace headers, validateUrl"]
    MISC["actions.mjs · engage.mjs · ask-agent.mjs<br/>session-format.mjs"]
  end

  APP -- "same /api routes" --> SPV
  APP -- "same /api routes" --> BG
  APP -- "same /api routes" --> SRV
  SPV --> FEAT
  AIS --> FEAT
  SPV --> AIS
  SPV --> SP
  SPV --> SESS
  BG --> EAPI
  BG --> IDB
  SRV --> EAPI
  SRV --> SQL
  SRV --> VIS
  EAPI --> AIS
  EAPI --> MISC
  AIS --> AIC
  AIC -- "HTTPS" --> LLM["LiteLLM → vLLM<br/>(Ollama for local testing)"]
```

Rules that keep this true (enforced by the build and the parity run):

| Rule | Enforced by |
|---|---|
| All UI in `viewer/`; `web/` and `extension/` hold only their allow-listed files | `WEB_ALLOWED` / `EXT_ALLOWED` in `build/build.mjs` |
| `app.js` never compares the flavour by name | build check |
| Every `/api/...` route `app.js` calls exists in `sp-viewer.mjs` and `event-api.mjs` | build check |
| Wording differs only through `TEXT` in `features.mjs` | parity: start menu diff |
| Same DOM, styles and pixels for the same session file | `test/parity.mjs` snapshots, compared by `test/run.mjs` |
| Enterprise-only UI (the signed-in badge, the sign-in-expired prompt) appears only from server data (`status.account`, a 401 `not signed in`) that other flavours never send | parity snapshots + `test/unit/web-enterprise.mjs` |

## 2. Web container runtime

`web/server.mjs` reads its settings only through `web/config.mjs` (validated once at start; a bad
setting stops the server with every problem listed). Each request gets a request id and trace id
(from `x-request-id` / `traceparent` / `x-b3-*`) that appear in every JSON log line from
`web/logger.mjs` and are forwarded to the AI endpoint.

```mermaid
flowchart TB
  B["Browser (viewer/)"] --> GW["Istio ingress gateway<br/>TLS outside, mTLS to the pod"]
  K["kubelet probes"]

  subgraph POD["activity-log pod: UID from OpenShift, group 0, read-only root filesystem"]
    direction TB
    P{"/healthz or /readyz?"}
    PR["probes: no Host or auth check<br/>/healthz: 200 ok + region<br/>/readyz: SQLite SELECT 1 + OIDC ready + not draining<br/>+ Object Storage bucket answers (HEAD, cached 5 s) when S3 is on"]
    HG["Host check (AL_HOSTS)<br/>DNS-rebinding guard"]
    AR{"/auth/* ?"}
    AUTHR["web/auth.mjs routes<br/>/auth/login · callback · logout · me"]
    AG["auth gate: authenticate(req)<br/>none · basic · proxy · oidc"]
    DENY["401 or 403<br/>HTML GET → 302 /auth/login"]
    API{"/api/* ?"}
    CSRF["state-changing calls need X-SP-Viewer: 1<br/>body size caps"]
    RT["per-user runtime (oidc, proxy)<br/>store.forActor(actor): own events, frames,<br/>recording state; sessions by access rules"]
    EAPI["event-api.mjs + ai-service.mjs"]
    DB[("SQLite on the /data PVC")]
    OUT["response<br/>500 → error + requestId only<br/>/api/status adds account for signed-in browsers"]
    ST["static viewer/ files"]
    P -- yes --> PR
    P -- no --> HG --> AR
    AR -- yes --> AUTHR
    AR -- no --> AG
    AG -- no --> DENY
    AG -- ok --> API
    API -- yes --> CSRF --> RT --> EAPI
    EAPI --> DB
    EAPI --> OUT
    API -- no --> ST
  end

  GW --> P
  K --> P
  AUTHR -- "discovery, JWKS, token" --> IDP["PingFederate (on-prem)"]
  EAPI -- "validateUrl + trace headers" --> LL["regional LiteLLM → vLLM"]
  DB -. "ended / shared sessions (background)" .-> OS[("Oracle Object Storage<br/>S3 Compatibility API")]
```

Every line the pod writes is NDJSON on stdout (`ts`, `level`, `service`, `region`, `request_id`,
`trace_id`, `msg`, details; secrets redacted), collected by the cluster's log pipeline.

Sign-in modes (`OIDC_MODE`, implemented in `web/auth.mjs`):

| Mode | Who it is for | How a request is accepted |
|---|---|---|
| `none` | localhost only (default; what the parity tests use) | always; refused at start-up if `AL_HOSTS` or a production `REGION` is set |
| `basic` | small installs | `AL_PASSWORD` over HTTP Basic, compared in constant time |
| `proxy` | behind Istio + PingAccess | user in `OIDC_USER_HEADER`, groups in `OIDC_GROUPS_HEADER`, `OIDC_REQUIRED_GROUPS` enforced |
| `oidc` | PingIdentity (PingFederate) | browser: signed session cookie from the PKCE flow; API clients: `Authorization: Bearer <JWT>` |

## 3. Sign-in with PingIdentity (OIDC + PKCE)

Tokens are checked with `node:crypto` only: RS256/384/512 or ES256/384/512 (never `none` or HS*),
key type must match the algorithm, exact `iss` and `aud`, `exp`/`nbf`/`iat` with 60 s skew, and
`OIDC_REQUIRED_GROUPS`. Keys come from the discovery document's `jwks_uri`, cached for an hour
and re-fetched when an unknown `kid` arrives (at most every 30 s).

```mermaid
sequenceDiagram
  autonumber
  actor U as Analyst (browser)
  participant S as web/server.mjs + web/auth.mjs
  participant P as PingFederate
  Note over S,P: start-up: GET issuer/.well-known/openid-configuration, then jwks_uri (readyz stays 503 until both load)
  U->>S: GET /?view=sessions (no session cookie)
  S-->>U: 302 /auth/login?return=/?view=sessions
  U->>S: GET /auth/login
  Note right of S: new state, nonce, PKCE verifier<br/>sealed in a short-lived HttpOnly login cookie (HMAC-SHA256)
  S-->>U: 302 authorize endpoint with code_challenge (S256), state, nonce
  U->>P: sign in (on-prem SSO)
  P-->>U: 302 /auth/callback?code=...&state=...
  U->>S: GET /auth/callback
  S->>P: POST token endpoint: code + code_verifier (client_secret_basic)
  P-->>S: id_token (+ access_token)
  Note right of S: verify signature with JWKS, iss, aud, azp, exp/nbf/iat, nonce, groups
  S-->>U: 302 back to /?view=sessions + session cookie<br/>(HttpOnly, SameSite=Lax, Secure + __Host- on https, 8 h)
  U->>S: GET /api/status (cookie)
  S-->>U: 200 status + account { name, signOut, signIn }
  Note over U: the viewer shows the initials, name and Sign out
  U->>S: POST /auth/logout
  S-->>U: 302 PingFederate end-session (post_logout_redirect_uri), cookie cleared
  Note over U,S: if the session expires, /api answers 401 "not signed in"<br/>and the viewer shows "Your sign-in has expired" with Sign in again
```

API clients skip the browser flow and send `Authorization: Bearer <JWT>` from the same issuer;
they get the same checks, and no `account` in `/api/status`.

## 4. AI calls and the egress policy

Activity data may only go to approved AI endpoints. `web/config.mjs` builds the policy;
`aiHostAllowed()` applies it at start-up (to `AI_BASE_URL`), when an address is saved or tested in
Settings › AI model, and before every call (`ai-client.mjs` `validateUrl`, which fails closed).

```mermaid
flowchart TB
  A["AI address<br/>(AI_BASE_URL at start-up, or Settings › AI model)"] --> LLK{"link-local / cloud metadata?<br/>169.254.x.x, fe80::/10"}
  LLK -- yes --> NO["refused, always"]
  LLK -- no --> ENF{"policy enforced?<br/>REGION is east/central/west<br/>or AI_ALLOWED_HOSTS set"}
  ENF -- no --> OK["allowed<br/>(warning in the log if not cluster-internal)"]
  ENF -- yes --> EXT{"AI_ALLOW_EXTERNAL=1?"}
  EXT -- yes --> OK2["allowed"]
  EXT -- no --> LIST{"AI_ALLOWED_HOSTS set?"}
  LIST -- yes --> M{"host matches the list<br/>(*.domain allowed)"}
  LIST -- no --> INT{"cluster-internal or private host?<br/>*.svc, *.internal, 10/8, 172.16/12, 192.168/16"}
  M -- yes --> OK3["allowed"]
  M -- no --> BAD["start-up: config error, server exits<br/>Settings: HTTP 400 code ai_egress<br/>call time: error ai_blocked, never sent"]
  INT -- yes --> OK3
  INT -- no --> BAD
```

Each allowed call: `ai-client.mjs` adds the request's trace headers (allow-listed: `x-request-id`,
`traceparent`, `tracestate`, `baggage`, `b3`, `x-b3-*`; they can never override `Authorization`),
retries at most twice on 429/502/503/504 with exponential backoff and jitter (honouring
`Retry-After`, capped at 10 s), and never retries other 4xx answers.

## 5. Graceful shutdown

```mermaid
sequenceDiagram
  participant K as kubelet
  participant E as Istio sidecar
  participant S as web/server.mjs
  participant D as SQLite
  K->>E: preStop: sleep 5 (gateway stops routing)
  K->>S: SIGTERM
  S->>S: draining = true, /readyz → 503
  S->>S: wait min(5 s, AL_SHUTDOWN_GRACE_MS / 3)
  S->>S: server.close(), close idle keep-alive sockets
  S->>S: wait for in-flight requests until AL_SHUTDOWN_GRACE_MS
  S->>S: close remaining sockets, stop OIDC key refresh and timers
  S->>D: snapshot every user's active recording session
  S->>S: wait for pending Object Storage copies (db.flushS3, within the grace period)
  S->>D: close (WAL checkpointed)
  S-->>K: exit 0, within terminationGracePeriodSeconds 30
```

## 6. Build, delivery and the three regions

Nothing is pulled from the public internet: images from Harbor, npm packages from Artifactory,
AI from each region's LiteLLM. Clusters change only through git (Argo CD **or** Flux per region,
never both).

```mermaid
flowchart LR
  DEV["Merge request<br/>GitLab"] --> CI

  subgraph CI[".gitlab-ci.yml (images from Harbor, npm from Artifactory)"]
    direction TB
    L["lint<br/>syntax · zero runtime deps<br/>kustomize render, no Istio alpha/beta"]
    T["test<br/>build + 4 unit suites · cross-flavour parity"]
    SEC["security<br/>SAST · secret detection · Trivy fs"]
    BLD["build<br/>Kaniko (rootless) → image.tar<br/>Trivy CVE gate + CycloneDX SBOM<br/>crane push, immutable short-SHA tag"]
    DEP["deploy<br/>kustomize edit set image name:sha@digest<br/>commit to the overlay"]
    L --> T --> SEC --> BLD --> DEP
  end

  ART[("Artifactory<br/>npm + apt mirror")] -.-> CI
  BLD --> HAR[("Harbor<br/>activity-log/activity-log-web")]
  DEP -- "east: automatic<br/>central, west: manual" --> GIT[("Git: deploy/k8s/overlays/<br/>east · central · west")]

  subgraph GITOPS["GitOps (pick one per region)"]
    ARGO["Argo CD<br/>AppProject + ApplicationSet<br/>deploy/gitops/argocd"]
    FLUX["Flux<br/>GitRepository + 3 Kustomizations<br/>deploy/gitops/flux"]
  end
  GIT --> ARGO
  GIT --> FLUX

  ARGO --> E["east<br/>OpenShift or VKS"]
  ARGO --> C["central<br/>OpenShift or VKS"]
  ARGO --> W["west<br/>OpenShift or VKS"]
  FLUX -.-> E
  FLUX -.-> C
  FLUX -.-> W
  HAR -- "pull (harbor-pull-secret)" --> E
  HAR --> C
  HAR --> W
```

Kustomize layout:

```mermaid
flowchart TB
  BASE["deploy/k8s/base<br/>ServiceAccount · ConfigMap · ExternalSecret · StatefulSet<br/>Service + headless · PDB · NetworkPolicies · Istio v1"]
  VKS["deploy/k8s/components/vks<br/>runAsUser/runAsGroup/fsGroup 1001<br/>(VKS/VCF only; OpenShift assigns these)"]
  OE["overlays/east"] --> BASE
  OC["overlays/central"] --> BASE
  OW["overlays/west"] --> BASE
  OE -. "optional" .-> VKS
  OC -. "optional" .-> VKS
  OW -. "optional" .-> VKS
  OE --- PE["REGION, AL_HOSTS, OIDC client + redirect,<br/>LiteLLM URL + AI_ALLOWED_HOSTS, VirtualService host,<br/>secret paths, egress CIDRs, image tag,<br/>optional OpenShift Route"]
```

## 7. Inside one region

```mermaid
flowchart TB
  USER["Analyst browser"] -- "https://activity-REGION.corp.internal" --> GW

  subgraph ING["namespace istio-ingress"]
    RT["OpenShift Route (optional)<br/>reencrypt"] --> GW["istio-ingressgateway<br/>Gateway activity-log-gateway"]
  end

  subgraph NS["namespace activity-log (default-deny NetworkPolicy)"]
    VS["VirtualService + DestinationRule<br/>ISTIO_MUTUAL, circuit breaking"]
    PA["PeerAuthentication STRICT<br/>AuthorizationPolicy: only the gateway's identity<br/>(+ GET /healthz, /readyz)"]
    SS["StatefulSet activity-log, replicas 1<br/>runAsNonRoot, readOnlyRootFilesystem, drop ALL,<br/>seccomp RuntimeDefault, no SA token"]
    PVC[("PVC /data 20 Gi RWO<br/>SQLite")]
    TMP[("emptyDir /tmp")]
    CM["ConfigMap activity-log-config"]
    ES["ExternalSecret → Secret activity-log-secrets<br/>OIDC_CLIENT_SECRET, AL_SESSION_SECRET, AI_API_KEY,<br/>S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY"]
    CA["ConfigMap corp-ca-bundle (optional)<br/>NODE_EXTRA_CA_CERTS"]
  end

  GW -- "mTLS :8080" --> VS --> SS
  PA -.- SS
  SS --> PVC
  SS --> TMP
  CM --> SS
  ES --> SS
  CA --> SS
  STORE[("ClusterSecretStore<br/>corp-secret-store")] --> ES
  SS -- "egress 443/9031" --> IDP["PingFederate"]
  SS -- "egress 4000/443" --> LLM["LiteLLM (ai-platform) → vLLM"]
  SS -- "egress 443 (SigV4)" --> OSS[("Oracle Object Storage<br/>bucket activity-log-REGION")]
  SS -- "53" --> DNS["cluster DNS"]
```

Why `replicas: 1` and a StatefulSet: SQLite is single-writer on a ReadWriteOnce volume. Scaling out
needs a database change approved by the owner (see [AGENTS.md](../AGENTS.md) rule 22). Object Storage
is a durable copy of finished sessions, not a second writer: it doesn't change that.

## 8. Data segregation: PingIdentity security groups

With sign-in as a person (`OIDC_MODE=oidc` or `proxy`) every row in SQLite has an owner (the user's
`sub`) and each request runs as that user: `store.forActor(actor)` in `web/sqlite-db.mjs` enforces the
rules below inside the store, not in the routes. The single-user modes (`none`, `basic`) keep the one
`local` owner and behave exactly as the other flavours.

```mermaid
flowchart TB
  TOK["Signed-in user from PingFederate<br/>sub, name, groups claim (or OIDC_GROUPS_HEADER)"]
  REQ{"in OIDC_REQUIRED_GROUPS?"}
  NO["403: not allowed in"]
  HG["holdingGroupsOf(groups)<br/>groups starting with SECURITY_GROUP_PREFIX (al-holding-)<br/>or listed in SECURITY_GROUPS<br/>All-Staff and other directory-wide groups never qualify"]
  AD["isAdminUser(groups)<br/>member of OIDC_ADMIN_GROUPS (al-admins)"]
  ACT["actor = { sub, name, holdingGroups, admin }<br/>worked out again on every request:<br/>group changes in Ping apply at once"]
  POOL["per-user runtime (LRU past 200 users;<br/>never one still recording)<br/>own recorder state, screen reader, event API"]
  TOK --> REQ
  REQ -- no --> NO
  REQ -- yes --> HG & AD
  HG --> ACT
  AD --> ACT
  ACT --> POOL --> ST["store.forActor(actor)"]

  ST --> OWN["events, frames, recording state:<br/>only the actor's own"]
  ST --> SESS{"a session"}
  SESS -- "owner = actor" --> RW["read + write<br/>rename, delete, edit engagements,<br/>rebuild AI, change sharing"]
  SESS -- "actor is admin" --> RWA["read + write (access: admin)"]
  SESS -- "visibility group and a shared group<br/>is one of the actor's holding groups" --> RO["read-only (access: shared)<br/>view, export, Ask AI<br/>writes → 403"]
  SESS -- "anything else" --> HIDE["not found (404)<br/>no hint it exists"]
```

- **Private by default.** A new session belongs to whoever recorded it and only they (and admins) see it.
- **Sharing is explicit.** `POST /api/sessions/<id>/sharing {"shared_groups": [...]}` by the owner or an
  admin; a non-admin can only share with holding groups they are in; `[]` makes it private again. The
  change is logged as `session_sharing_updated`. Peers get read-only access; screenshots of a shared
  session are readable through that session only.
- **Admins** (`OIDC_ADMIN_GROUPS`) read and manage every session, and when it is set only they may change
  Settings › AI model (`POST /api/ai`).
- **Exports never carry access data**: the `.json` and `.txt` files are the same as in every other flavour.

## 9. Hybrid storage: SQLite + Oracle Object Storage

SQLite on the pod's volume is the hot store (live recording, every user's raw activity). When
`S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` are set, ended, finalized or
shared sessions and the screenshots they keep are copied to the region's Oracle Object Storage bucket
through its S3 Compatibility API (`web/s3-store.mjs`, `node:crypto` + `fetch`, no SDK).

```mermaid
sequenceDiagram
  participant U as owner (browser)
  participant S as web/server.mjs + sqlite-db.mjs
  participant D as SQLite (/data)
  participant O as Oracle Object Storage (S3 API)
  U->>S: Stop / rename / share
  S->>D: write session (owner, visibility, shared_groups)
  S-->>U: 200 at once
  Note over S,O: background queue, one session at a time, later saves coalesce
  S->>O: PUT frames/FRAME_ID.jpg (only new ones)
  S->>O: PUT session.json (envelope: owner, owner_name, visibility, shared_groups, session)
  Note over S,O: every request AWS SigV4 signed · x-amz-content-sha256 = real SHA-256<br/>x-amz-meta-owner / -visibility / -security-groups / -region all signed (stored as opc-meta-*)<br/>never x-amz-tagging (Oracle does not support object tagging) · ≤ 2 retries on 429/5xx
  U->>S: Delete
  S->>D: delete
  S->>O: DELETE the session's objects
  Note over S,O: start-up on a fresh volume
  S->>O: ListObjectsV2 (paginated) + GET session.json
  S->>D: hydrateFromS3: sessions with owner and sharing restored
  Note over S,O: /readyz: HEAD bucket, cached 5 s · SIGTERM: flushS3 within the grace period
```

Object keys never contain a raw user id, a `/` or `..` from user data:

```
<S3_PREFIX>/<REGION>/users/<slug>-<first 12 hex of sha256(sub)>/sessions/<session id>/session.json
<S3_PREFIX>/<REGION>/users/<slug>-<first 12 hex of sha256(sub)>/sessions/<session id>/frames/<frame id>.jpg
```

Who may read a session is decided by `session.json` (and SQLite), not by object metadata: the
`x-amz-meta-*` values are for operators and audit. A `session.json` whose owner doesn't match its
folder is skipped when restoring. Each region has its own bucket, credentials (ExternalSecret
`activity-log/REGION/objectstorage`) and egress rule (`activity-log-egress-objectstorage`, HTTPS only), so
sessions stay in their region. If Object Storage is unreachable, saves still succeed in SQLite (a warning
is logged and the copy is retried on the session's next save), while `/readyz` answers 503 with
`checks.s3: false` so the platform sees the dependency is down.

Related: [web/README.md](../web/README.md) (settings and running it),
[docs/jira-onboarding.md](jira-onboarding.md) (platform onboarding stories),
[AGENTS.md](../AGENTS.md) (rules for coding agents), [CHANGELOG.md](../CHANGELOG.md).
