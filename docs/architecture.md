# Activity Log architecture

How the web container is put together, how it runs and signs people in, how it stores, deletes and pushes changes,
how training data flows from capture to export (with what came in for the user), how engagements go both ways, and how it is built and delivered to three regions. Everything here
matches the code; file names link the diagram boxes to the source.

- [1. One UI, one core](#1-one-ui-one-core)
- [2. Web container runtime](#2-web-container-runtime)
- [3. Sign-in with PingIdentity (OIDC + PKCE)](#3-sign-in-with-pingidentity-oidc--pkce)
- [4. AI calls and the egress policy](#4-ai-calls-and-the-egress-policy)
- [5. Graceful shutdown](#5-graceful-shutdown)
- [6. Build, delivery and the three regions](#6-build-delivery-and-the-three-regions)
- [7. Inside one region](#7-inside-one-region)
- [8. Data segregation: PingIdentity security groups](#8-data-segregation-pingidentity-security-groups)
- [9. Hybrid storage: SQLite + encrypted virtual buckets](#9-hybrid-storage-sqlite--encrypted-virtual-buckets)
- [10. Delete and live push](#10-delete-and-live-push)
- [11. Training data: capture → trajectory → admin export](#11-training-data-capture--trajectory--admin-export)
- [12. Two-way engagements: what came in vs what the user did](#12-two-way-engagements-what-came-in-vs-what-the-user-did)

## 1. One UI, one core

Activity Log ships as one flavour, the web container. The Windows app and the browser extension were dropped (their
last code is at git tag `archive/multi-flavour`); the seams that let a flavour come back are kept and checked by
`build/build.mjs` (see [PARITY.md](../PARITY.md)).

```mermaid
flowchart TB
  subgraph UI["viewer/ (the only UI): index.html, app.js, network.js, style.css"]
    APP["app.js<br/>reads status.features, never the flavour name<br/>data-needs + can() hide what the flavour lacks"]
  end

  FEAT["features.mjs<br/>CAPABILITIES + TEXT"]

  subgraph WEB["Web container: web/"]
    SRV["server.mjs<br/>auth gate, probes, JSON logs, graceful shutdown"]
    AUTH["auth.mjs · config.mjs · logger.mjs"]
    SQL[("sqlite-db.mjs<br/>SQLite, forActor")]
    VIS["vision.mjs<br/>tesseract + vision model"]
    LIVE["live.mjs<br/>/api/stream (SSE)"]
    RET["retention.mjs"]
    S3S["s3-store.mjs + vb-crypto.mjs<br/>SigV4, ALVB envelopes"]
    TRJ["trajectory.mjs<br/>al-trajectory/1"]
    TAD["training-admin.mjs<br/>/api/admin/training"]
  end

  subgraph CORE["Shared modules: browser-safe (no node: imports, no process, no Buffer)"]
    EAPI["event-api.mjs<br/>the /api"]
    AIS["ai-service.mjs<br/>/api/ai, /api/ask, engagement, summary"]
    AIC["ai-client.mjs<br/>OpenAI-compatible, retry, trace headers, validateUrl"]
    MISC["actions.mjs · engage.mjs · ask-agent.mjs<br/>session-format.mjs · redact.mjs"]
  end

  APP -- "/api routes" --> SRV
  APP -- "EventSource" --> LIVE
  SRV --> AUTH
  SRV --> EAPI
  SRV --> TAD
  SRV --> VIS
  SRV --> RET
  EAPI --> SQL
  EAPI --> AIS
  EAPI --> MISC
  AIS --> FEAT
  AIS --> AIC
  VIS --> TRJ
  TRJ --> SQL
  TAD --> TRJ
  SQL --> S3S
  TRJ --> S3S
  AIC -- "HTTPS" --> LLM["LiteLLM → vLLM<br/>(Ollama for local testing)"]
```

Rules that keep this true (enforced by the build and the UI regression suite):

| Rule | Enforced by |
|---|---|
| All UI in `viewer/`; `web/` holds only its allow-listed server files | `WEB_ALLOWED` / `WEB_MODULES` in `build/build.mjs` (in sync with `web/Dockerfile` and `.dockerignore`) |
| `app.js` and `network.js` never compare the flavour by name | build check |
| `network.js` builds its elements itself (no HTML strings), uses nothing random and loads nothing | build check |
| Every `/api/...` route `app.js` calls is answered by `event-api.mjs` (AI routes by `ai-service.mjs`) | build check |
| Shared modules stay browser-safe | build check |
| Every screen and dialog keeps its DOM, styles and pixels | `test/ui/web-regression.mjs` vs `test/baselines/web/` |
| Enterprise-only UI (the signed-in badge, the sign-in-expired prompt, the Training data view) appears only from server data (`status.account`, `account.trainingAdmin`, a 401 `not signed in`) that single-user mode never sends | UI regression + `test/unit/web-enterprise.mjs`, `test/ui/training-admin.mjs` |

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
    PR["probes: no Host or auth check<br/>/healthz: 200 ok + region<br/>/readyz: SQLite SELECT 1 + OIDC ready + not draining<br/>+ bucket answers (HEAD, cached 5 s) and active key loaded when S3 is on"]
    HG["Host check (AL_HOSTS)<br/>DNS-rebinding guard"]
    AR{"/auth/* ?"}
    AUTHR["web/auth.mjs routes<br/>/auth/login · callback · logout · me"]
    AG["auth gate: authenticate(req)<br/>none · basic · proxy · oidc"]
    DENY["401 or 403<br/>HTML GET → 302 /auth/login"]
    API{"/api/* ?"}
    CSRF["state-changing calls need X-SP-Viewer: 1<br/>body size caps"]
    TA{"/api/admin/training/* ?"}
    TADM["training-admin.mjs<br/>training admins only (others: plain 404)<br/>Sec-Fetch-Site same-origin / none"]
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
    API -- yes --> TA
    TA -- yes --> TADM --> DB
    TA -- no --> CSRF --> RT --> EAPI
    EAPI --> DB
    EAPI --> OUT
    API -- no --> ST
  end

  GW --> P
  K --> P
  AUTHR -- "discovery, JWKS, token" --> IDP["PingFederate (on-prem)"]
  EAPI -- "validateUrl + trace headers" --> LL["regional LiteLLM → vLLM"]
  DB -. "ended / shared sessions, training (background, encrypted)" .-> OS[("S3-compatible object storage<br/>Oracle Object Storage or Ceph RGW")]
```

Every line the pod writes is NDJSON on stdout (`ts`, `level`, `service`, `region`, `request_id`,
`trace_id`, `msg`, details; secrets redacted), collected by the cluster's log pipeline.

Sign-in modes (`OIDC_MODE`, implemented in `web/auth.mjs`):

| Mode | Who it is for | How a request is accepted |
|---|---|---|
| `none` | localhost only (default; what the UI regression tests use) | always; refused at start-up if `AL_HOSTS` or a production `REGION` is set |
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
  Note right of S: the sealed cookie keeps duty groups, then holding groups<br/>(trimmed from the end past 3800 characters)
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
  S->>S: wait for in-flight requests (about half the grace period)
  S->>S: close remaining sockets, stop OIDC key refresh and timers
  S->>D: snapshot every user's active recording session, all at once
  S->>S: wait once for summaries still being written
  S->>S: training trajectories, retention sweep, Object Storage copies (db.flushS3): the last quarter, at most 5 s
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
    T["test<br/>build + 9 unit suites · UI regression vs baselines"]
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
  OE --- PE["REGION, AL_HOSTS, OIDC client + redirect,<br/>LiteLLM URL + AI_ALLOWED_HOSTS, VirtualService host,<br/>S3_PROVIDER + endpoint + bucket, VB_ACTIVE_KID,<br/>RETENTION_*, TRAINING_ADMIN_GROUPS,<br/>secret paths, egress CIDRs, encrypted storage class,<br/>image tag, optional OpenShift Route"]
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
    PVC[("PVC /data 20 Gi RWO<br/>SQLite on an encrypted<br/>ceph-csi RBD StorageClass")]
    TMP[("emptyDir /tmp")]
    CM["ConfigMap activity-log-config"]
    ES["ExternalSecret → Secret activity-log-secrets<br/>OIDC_CLIENT_SECRET, AL_SESSION_SECRET, AI_API_KEY,<br/>S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY,<br/>VB_MASTER_KEYS, TRAINING_PSEUDONYM_KEY"]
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
  SS -- "egress 443 (SigV4, ALVB ciphertext)" --> OSS[("Object storage (Oracle or Ceph RGW)<br/>bucket activity-log-REGION")]
  SS -- "53" --> DNS["cluster DNS"]
```

Why `replicas: 1` and a StatefulSet: SQLite is single-writer on a ReadWriteOnce volume. Scaling out
needs a database change approved by the owner (see [AGENTS.md](../AGENTS.md) rule 22). Object storage
is a durable, encrypted copy of finished sessions and training data, not a second writer: it doesn't change that.

## 8. Data segregation: PingIdentity security groups

With sign-in as a person (`OIDC_MODE=oidc` or `proxy`) every row in SQLite has an owner (the user's
`sub`) and each request runs as that user: `store.forActor(actor)` in `web/sqlite-db.mjs` enforces the
rules below inside the store, not in the routes. The single-user modes (`none`, `basic`) keep the one
`local` owner and behave exactly as before (sharing answers `501`).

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
- **Admins** (`OIDC_ADMIN_GROUPS`) read and manage every session, and only they may change
  Settings › AI model (`/api/ai`; with no admin group set, nobody can). A production region needs the group set.
- **Exports never carry access data**: the downloaded `.json` and `.txt` files have no owner, sharing or vb.
- **Training data is its own, audited duty.** Only `TRAINING_ADMIN_GROUPS` members reach `/api/admin/training`. The
  overlays list the global admin group there as well as in `OIDC_ADMIN_GROUPS` (global admins see all training data to
  train models); `OIDC_ADMIN_GROUPS` alone grants nothing here, and training admin and identity groups never become
  data-holding groups.

## 9. Hybrid storage: SQLite + encrypted virtual buckets

SQLite on the pod's volume is the hot store (live recording, every user's raw activity, training rows). When
`S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` are set (with `VB_MASTER_KEYS` and
`VB_ACTIVE_KID`: there is no plaintext upload path), ended, finalized or shared sessions with their kept screenshots,
and the training data, are copied to the region's bucket (`S3_PROVIDER=oracle|ceph`; `web/s3-store.mjs`,
`node:crypto` + `fetch`, no SDK), each object sealed client-side (`web/vb-crypto.mjs`).

Storage model: one physical bucket per region, logically and cryptographically split into virtual buckets.

```mermaid
flowchart TB
  SESS["new session<br/>owner's holding groups"] --> PICK{"vbForGroups<br/>VB_GROUP_PRIORITY first,<br/>else alphabetically first group"}
  PICK -- "no holding group" --> PV["vb personal"]
  PICK -- "holding group G" --> GV["vb g-16hex<br/>first 16 hex of SHA-256(domain + G)<br/>no group name in any key"]
  TRN["training trajectories + training images"] --> TV["vb training"]
  subgraph BUCKET["one bucket per region: S3_PREFIX/REGION/vb/..."]
    PV
    GV
    TV
  end
  ACL["who may read: store.forActor (owner, shared group, admin)<br/>independent of the vb; never in API answers"] -.-> BUCKET
  NOTE["a session's vb is chosen once and never moves<br/>(not by group changes, edits, sharing or admins)"] -.-> PICK
```

Key derivation and the ALVB v1 envelope:

```mermaid
flowchart LR
  MK["VB_MASTER_KEYS (secret store)<br/>kid1:base64(32 bytes), kid2:..."] --> SEL{"VB_ACTIVE_KID<br/>writes; every kid reads"}
  SEL --> HK["HKDF-SHA256<br/>salt activity-log/vb/v1<br/>info vbId|kid"]
  HK --> DK["data key (32 bytes) per vb + kid<br/>cached in the keyring closure only"]
  DK --> GCM["AES-256-GCM<br/>random 12-byte nonce"]
  KEY["object key + vbId"] --> AAD["AAD = header | len + vbId | len + object key"]
  AAD --> GCM
  GCM --> ENV["ALVB | 0x01 | kid | nonce | ciphertext | tag<br/>metadata: x-amz-meta-al-kid, x-amz-meta-al-vb only"]
  ENV --> OBJ[("bucket<br/>.../vb/VB/OWNER/sessions/ID/session.alvb<br/>.../frames/FRAME.alvb")]
  OBJ -. "moved or copied to another key or vb" .-> FAIL["auth_failed: logged (vb, key, kid, reason), skipped"]
```

```mermaid
sequenceDiagram
  participant U as owner (browser)
  participant S as web/server.mjs + sqlite-db.mjs
  participant D as SQLite (/data)
  participant O as Object storage (S3 API)
  U->>S: Stop / rename / share
  S->>D: write session (owner, visibility, shared_groups, vb)
  S-->>U: 200 at once
  Note over S,O: background queue, one session at a time, later saves coalesce
  S->>O: PUT vb/VB/OWNER/sessions/ID/frames/FRAME.alvb (only new ones)
  S->>O: PUT vb/VB/OWNER/sessions/ID/session.alvb (envelope: owner, visibility, shared_groups, session)
  Note over S,O: every request SigV4 signed · real x-amz-content-sha256 · every x-amz-meta-* signed<br/>never x-amz-tagging · at most 2 retries on 429/5xx
  Note over S,O: first start with S3 on: the v0.1.0 plaintext layout is migrated ONCE<br/>(encrypt, read back, compare, then delete) · sessions SQLite does not know arrive private
  Note over S,O: start-up on a fresh volume
  S->>O: ListObjectsV2 (paginated) + GET session.alvb
  S->>D: hydrateFromS3: open, check vb/owner/id match the key, restore with owner and sharing
  Note over S,O: /readyz: HEAD bucket (cached 5 s) + active key loaded · SIGTERM: flushS3 within the grace period
```

Object keys never contain a raw user id, a group name, a `/` or `..` from user data:

```
<S3_PREFIX>/<REGION>/vb/<vb>/<slug>-<first 12 hex of sha256(sub)>/sessions/<session id>/session.alvb
<S3_PREFIX>/<REGION>/vb/<vb>/<slug>-<first 12 hex of sha256(sub)>/sessions/<session id>/frames/<frame id>.alvb
<S3_PREFIX>/<REGION>/vb/training/trajectories/<ts-id>.jsonl.gz.alvb
<S3_PREFIX>/<REGION>/vb/training/frames/<training image id>.jpg.alvb
```

Who may read a session is decided by SQLite and the sealed envelope, never by object metadata. Each region has its
own bucket, credentials (ExternalSecret `activity-log/REGION/objectstorage`), master keys (`activity-log/REGION/vbkeys`)
and egress rule (`activity-log-egress-objectstorage`, HTTPS only), so data stays in its region. If object storage is
unreachable, saves still succeed in SQLite (a warning is logged and the copy is retried), while `/readyz` answers 503
with `checks.s3: false`. SQLite itself is not encrypted by the app: the overlays put the volume on an encrypted
ceph-csi RBD StorageClass (LUKS, keys in the KMS). Retention (`web/retention.mjs`, at start-up and every 6 h) deletes
expired sessions through the cascade below and expired training data through the training pipeline.

## 10. Delete and live push

A delete is a hard delete with one cascade, whoever starts it (the owner, an admin, or the retention sweeper), and
every open tab that could read the session hears about it at once over Server-Sent Events (`web/live.mjs`).

```mermaid
sequenceDiagram
  autonumber
  actor A as Owner or admin (tab 1)
  actor R as Reader of a shared group (tab 2)
  participant S as web/server.mjs + event-api.mjs
  participant D as sqlite-db.mjs (forActor)
  participant O as Object storage
  participant H as live.mjs hub
  R->>S: GET /api/stream (EventSource, signed in)
  S->>H: open(stream, actor) (at most 6 per person, heartbeat 25 s, ends after 10 min)
  A->>S: DELETE /api/sessions/ID (X-SP-Viewer: 1)
  S->>D: deleteSession(ID): owner or admin only, else 403 / 404
  Note right of D: audience computed BEFORE the delete:<br/>owner, shared groups, admins
  D->>D: delete the session, the owner's events + frames in its window (never anyone else's)
  D-)O: queue the delete of its .alvb objects in its vb (background)
  D-->>S: counts + audience + window
  S->>S: owner's runtime forgets in-memory pictures and build state
  S->>H: publish(session.deleted, { id }, audience)
  H-->>R: event session.deleted, data { id } (only to streams that could read it)
  S->>S: audit { action: session.delete, actor, session, vb, counts }
  S-->>A: 200 { deleted: counts }
  A->>A: sessionGone(id): list, open view, screenshots, object URLs, storage cleared<br/>BroadcastChannel tells this browser's other tabs
  R->>R: sessionGone(id): "This session was deleted"
  Note over R,S: no stream (blocked, over the limit, signed out): the page polls,<br/>and a 404 for an open session clears it (the backstop)
```

`session.changed` (renamed, shared or unshared, finished, new) goes the same way to whoever could read it before or
after the change. Messages carry only the event name and the session id, so a stream never reveals a session its
person could not read. `training.changed` goes only to streams opened by training admins.

## 11. Training data: capture → trajectory → admin export

Every recording also becomes one pseudonymous training trajectory (`web/trajectory.mjs`, `al-trajectory/1`). Global
admins (the overlays put the admin Ping group in `TRAINING_ADMIN_GROUPS` as well as `OIDC_ADMIN_GROUPS`) read, export
and purge it through `web/training-admin.mjs`.

The task and its parts that the model infers at Stop are the training labels. A training admin does a quick check in the
Training data view: *Looks good*, or corrected text (never the step ranges or the outcome). The result travels in the
trajectory header (`labels_checked`, `labels_checked_at`, `labels_edited`, `labels_original`), without who did it: that
is in the audit log only. The rewrite is a compare-and-swap on the row's `version`, like the one retention does when
pictures expire: a stale save gets `409`, a purged row is never written back, and uploads of one trajectory go to object
storage one at a time, in order.

Each look of the screen reader returns three things: the user's **actions**, what came **in** for them (from a
person, an AI assistant or the system) and a **seen** note (background not aimed at them). Actions and seen notes
are redacted at capture. What came in is kept **verbatim** in the user's own events (owner decision, 2026-12-18) and
is redacted only on its way into training (`trainingLook`, rule 29).

```mermaid
flowchart TB
  subgraph CAP["Capture (while recording)"]
    SH["browser screen share<br/>2 fps, ≤ 1920 px JPEG,<br/>before + settled after picture per change"] --> CAPI["POST /api/capture (≤ 4 MB)"]
    CAPI --> OCR["tesseract OCR (minimal env)"]
    CAPI --> VM["vision model: validateLook<br/>11 action types, 0-1000 grid points/boxes"]
    OCR --> RED["redact.mjs: redactText / redactCap<br/>before anything is stored"]
    VM -- "actions + seen note" --> RED
    VM -- "incoming[]: person · ai · system" --> HEARD["dedupe + join (per recording)<br/>a message on screen for many looks: once<br/>a streamed AI answer / growing terminal output:<br/>ONE event, replaced in place (replaces, first_seen)"]
  end
  RED --> EV["the user's own events<br/>input · screen · seen (redacted)<br/>(no training-only fields)"]
  HEARD -- "kind received, VERBATIM<br/>(type-checked, control characters out, capped)" --> EV
  EV --> SFILE["session file (session-format.mjs)<br/>actions · received[] · seen[]<br/>download · import · Ask AI · summary"]
  HEARD -- "what came in this look, verbatim" --> TL["trainingLook: redactCap on texts,<br/>speakers, channels and the seen note"]
  RED --> TL
  TL --> ROWS[("SQLite training_looks + training_obs<br/>training_frames (random image ids)<br/>caps: 6000 looks, 12000 pictures")]
  subgraph FIN["At Stop (finalizeLater, off the Stop path)"]
    BUILD["buildTrajectory<br/>header · frame records · steps<br/>observation incoming + seen (redacted)<br/>source vision-inferred · ≤ 20000 steps, ≤ 64 MiB"]
    INF["one text-only model call<br/>instruction, episodes, outcome"]
    PSE["pseudonyms: op- = HMAC(TRAINING_PSEUDONYM_KEY, sub)<br/>ts- = HMAC(key, session id); groups as vb ids"]
    BUILD --> INF --> PSE
  end
  ROWS --> BUILD
  PSE --> GZ[("SQLite training_trajectories (gzip JSONL)<br/>real sub + session id only on this row")]
  GZ -- "background upload, retried" --> TVB[("vb training<br/>trajectories/ts-id.jsonl.gz.alvb<br/>frames/image-id.jpg.alvb")]
  RETN["retention.mjs: RETENTION_TRAINING_DAYS (730),<br/>RETENTION_TRAINING_FRAMES_DAYS (180)"] -.-> GZ
  RETN -.-> TVB
  subgraph ADM["/api/admin/training (training-admin.mjs)"]
    GATE{"TRAINING_ADMIN_GROUPS member?<br/>browser: Sec-Fetch-Site same-origin / none<br/>writes: X-SP-Viewer: 1"}
    GATE -- no --> NF["404 like any unknown route<br/>(audited training.denied)"]
    GATE -- yes --> RT2["summary · trajectories (cursor) · preview · frame.jpg"]
    GATE -- yes --> EXP["export: format raw | chat, frames none | refs | inline<br/>streamed gzip JSONL, backpressure, ≤ 2 per person (429)<br/>≤ TRAINING_EXPORT_MAX_BYTES, export_end trailer + next_cursor"]
    GATE -- yes --> LAB["PUT labels: the AI-suggested texts checked<br/>as they are or corrected (redacted, ≤ 300)<br/>stale version 409, nothing written"]
    GATE -- yes --> PUR["DELETE one · POST purge (reason, continue_after)<br/>SQLite + images + objects, object-only copies too"]
    IDG{"identity=true?<br/>TRAINING_IDENTITY_GROUPS"} -.-> EXP
  end
  GZ --> RT2
  GZ --> EXP
  PUR --> GZ
  LAB -- "if version unchanged" --> GZ
  PUR --> TVB
  LAB -- "training.changed" --> LIVEH
  PUR -- "training.changed" --> LIVEH["live.mjs: training admins' streams only"]
  EXP --> AUD["audit training.* (filters, counts, bytes, identity; never content)"]
  PUR --> AUD
  LAB --> AUD
  UIV["viewer: Training data view<br/>only when status.account.trainingAdmin"] --> GATE
  API2["API client: Bearer JWT with a training admin group<br/>(read + export only)"] --> GATE
```

## 12. Two-way engagements: what came in vs what the user did

Engagements go both ways. What the user did (messages sent, posts, comments, follows, profile views) is found by the
model from their actions. What was aimed at them is never asked of the model: `applyReceived` turns received
messages into inbound engagements deterministically, by platform kind. An AI assistant is an `ai_agent` participant,
never joined with a person.

```mermaid
flowchart LR
  ACTS["the user's actions<br/>(session or recording)"] --> MODEL["engage.mjs pass: model extraction<br/>OUT kinds only: message_sent · post · comment<br/>reply · reaction · follow · connect · profile_view"]
  REC["received messages<br/>(session-format.mjs receivedOf)"] --> AR{"applyReceived (deterministic)<br/>from · platform kind · kind hint"}
  AR -- "person on messaging / work chat / e-mail" --> MR["message_received<br/>(several senders in one channel: group chat)"]
  AR -- "person on forum / social: only what is aimed at the user" --> SOC["reply_received · comment_received<br/>mention · reaction_received<br/>(no hint: background, seen)"]
  AR -- "ai" --> AG["message_received from an ai_agent<br/>+ the user's prompt as message_sent to it"]
  AR -- "system" --> NONE["never an engagement"]
  MODEL --> ST[("engagement state<br/>people (type person | ai_agent)<br/>engagements (direction out | in)")]
  MR --> ST
  SOC --> ST
  AG --> ST
  ST --> VIEW["GET /api/engagement?type=person|ai_agent<br/>direction, in/out counts, threads"]
  VIEW --> UI["viewer: Engagement view<br/>in/out glyphs · Agent plate · All / People / AI assistants<br/>as a list, or a network map and table (network.js)"]
```

Related: [web/README.md](../web/README.md) (settings, running it, the training admin API),
[docs/jira-onboarding.md](jira-onboarding.md) (platform onboarding stories),
[AGENTS.md](../AGENTS.md) (rules for coding agents), [CHANGELOG.md](../CHANGELOG.md).
