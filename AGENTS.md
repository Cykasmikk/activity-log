# AGENTS.md — rules for AI coding agents working on Activity Log

You are an on-prem coding agent (vLLM behind LiteLLM). This file is self-contained: follow it exactly.
If a rule here conflicts with a request, stop and ask the human owner. Never guess hostnames, CIDRs,
secrets or group names: use the placeholders already in the repo and say what needs real values.

## 1. What this repository is

Activity Log records what an analyst does (apps, windows, typed/clicked steps, optional screenshots) into
sessions, with an optional AI model for Ask AI, engagements and summaries. It ships as **one flavour, the web
container**: `web/server.mjs` on SQLite, recording a screen, window or tab the analyst shares (built from `web/` +
`viewer/` + the shared modules into `dist/web`, image from `web/Dockerfile`); browsers can install it as an app
(PWA: `viewer/manifest.webmanifest`, `viewer/pwa-sw.js`). The Windows app (with its own PWA install) and the browser
extension were dropped by owner decision; their last code is at git tag `archive/multi-flavour` and may be re-added
later through the seams in rules 1–6.

Enterprise deployment = the web container on OpenShift (restricted-v2 SCC) or VKS/VCF, behind Istio
(STRICT mTLS), signing in with PingIdentity (PingFederate) OIDC, using LiteLLM → vLLM, in three regions
(east, central, west), delivered by GitLab CI → Harbor → Argo CD or Flux.

## 2. Hard rules (MUST / MUST NOT)

### One UI, one feature list (from PARITY.md — `node build/build.mjs` enforces most of it)
1. **One UI.** All UI lives in `viewer/` (`index.html`, `app.js`, `network.js`, `style.css`). MUST NOT add UI files to `web/`
   (the build fails: `WEB_ALLOWED` in `build/build.mjs`; git-ignored local files such as `web/.env` don't count).
   New non-UI files in `web/` must be added to `WEB_MODULES` in `build/build.mjs`, the `COPY` line in
   `web/Dockerfile` **and** `.dockerignore` (`!web/<file>`); the build checks the three stay in sync.
2. **One feature list.** What the flavour can do comes from `CAPABILITIES` in `features.mjs`. A feature it can't
   have: set it `false` with a `why`, mark its UI `data-needs="<key>"` or check `can('<key>')`.
   MUST NOT test the flavour by name in `app.js` (the build fails), so a flavour can be added back.
3. **Wording that depends on the flavour only through `TEXT` in `features.mjs`.**
4. **One API.** Every `/api/...` route `viewer/app.js` calls must be answered by `event-api.mjs`; AI routes by
   `ai-service.mjs` (checked at build time).
5. **One data format.** Sessions go through `session-format.mjs`.
6. **A new screen or dialog** needs a `snap(...)` (and an entry in `SCREENS`) in `test/ui/web-regression.mjs`.
7. `viewer/` DOM and pixels change **only** in a UI slice the owner has approved: `node test/run.mjs --only ui`
   compares the DOM, styles and pixels of every snapped screen with `test/baselines/web/`; an approved change
   regenerates them with `node test/ui/web-regression.mjs --update` in the same change. Enterprise-only UI must be
   driven by data single-user mode never sends (e.g. `status.account` from `web/server.mjs`, a
   `401 {"error":"not signed in"}`), never by the flavour name. Text colours must stay WCAG AA (4.5:1) in light
   and dark; keep focus rings, `aria-*` and keyboard paths.

### Code
8. **Zero runtime npm dependencies.** Pure Node.js 22 ESM, built-ins only (`node:crypto`, `node:sqlite`,
   `node:http`, ...). `package.json` may only have `devDependencies` (the test driver `playwright-core`).
   MUST NOT add `dependencies`, bundlers, transpilers or vendored libraries (except the existing `vendor/jpeg-js`).
   Owner-approved exception: adapted copies of components of the owner's own Patina design system may live in `viewer/`
   (today only `viewer/network.js`), each with its source and version in its header comment. No other library.
9. `ai-client.mjs`, `ai-service.mjs`, `event-api.mjs`, `engage.mjs`, `ask-agent.mjs`, `actions.mjs`,
   `session-format.mjs`, `features.mjs` stay loadable outside Node (a future browser extension reuses them):
   no `node:` imports, no `process`, no `Buffer` there (the build checks). `ai-client.mjs` has no imports at all.
   The same holds for `redact.mjs` (in the build's `SHARED` list).
10. **Configuration** for the web container is read **only** through `web/config.mjs` (`loadConfig`), which
    validates everything and never echoes secrets. Add a new variable there, in `.env.example`, and in the
    Kubernetes ConfigMap/ExternalSecret.
11. **Logging** in `web/` is JSON lines via `web/logger.mjs` (`createLogger`, `log.child(requestContext(...))`).
    MUST NOT add `console.log/error/warn` to enterprise modules (`web/server.mjs`, `web/config.mjs`,
    `web/logger.mjs`, `web/auth.mjs`). Secrets are redacted by key name; don't log tokens, cookies or prompts.
12. **HTTP 500** answers are only `{ "error": "internal server error", "requestId": "..." }`; the detail goes to
    the log. MUST NOT return `e.message` or stacks to clients.
13. **SQLite** only through prepared statements with `?` parameters (`web/sqlite-db.mjs`). Never build SQL from input.
14. **Validate all input** at the boundary (size caps, types, allowed values), as the existing routes do. Cut untrusted
    text to its size cap before any regex; `test/unit/sanitizer-budget.mjs` times every sanitizer on 1 MB of hostile input.
15. **No secrets in git**: not in code, manifests, `.env.example`, `.npmrc.example` or tests (tests generate
    throwaway keys at run time). Secrets come from the secret store via External Secrets.

### Sign-in and security
16. Sign-in modes (`OIDC_MODE`): `none` (localhost only; what the UI regression tests use), `basic` (`AL_PASSWORD`),
    `proxy` (trusted headers behind Istio/PingAccess), `oidc` (PingIdentity: Authorization Code + PKCE S256 for
    browsers, JWT bearer for API clients). Logic lives in `web/auth.mjs`. MUST NOT weaken token checks:
    RS256/384/512 and ES256/384/512 only (never `none`/HS*), key type must match the alg, exact `iss`,
    `aud`, `exp`/`nbf`/`iat` with 60 s skew, required groups, JWKS refetch on unknown `kid` with a cooldown.
17. Production regions (`REGION=east|central|west`) require sign-in and enforce the AI egress policy
    (`AI_ALLOWED_HOSTS`; link-local/metadata addresses are always refused). Keep it that way.
18. `/healthz` (liveness) and `/readyz` (database + OIDC ready + Object Storage bucket when S3 is on + not
    draining) are the only unauthenticated routes.

### Network egress
19. **Zero public egress.** MUST NOT add references to or calls to public SaaS AI (OpenAI, Anthropic API,
    Gemini, ...), Docker Hub, ghcr.io, quay.io, registry.gitlab.com, registry.npmjs.org or PyPI in code, CI,
    Dockerfiles or manifests. Container images come **only** from Harbor (`${HARBOR_REGISTRY}`), packages
    **only** from Artifactory (`$ARTIFACTORY_NPM_URL`, `APT_MIRROR`), AI **only** from the regional LiteLLM.
    (Local developer builds may pass `--build-arg HARBOR_REGISTRY=docker.io`; never make that a default
    anywhere except `web/compose.yaml`, which is the local-machine flavour.)

### Containers and Kubernetes
20. Image: `web/Dockerfile`, `FROM ${HARBOR_REGISTRY}/${NODE_IMAGE}` (Node `22.23.5-bookworm-slim`), final
    `USER 1001:0` (numeric, non-root; MUST NOT be `node` or `root`), `/app` and `/data` group 0 with `g=u`,
    code read-only. It must run with any UID in group 0, `readOnlyRootFilesystem: true`, `/data` + `/tmp` mounted.
21. OpenShift **restricted-v2**: the base MUST NOT set `runAsUser`, `runAsGroup` or `fsGroup` (OpenShift
    assigns them); no privileged, hostPath, hostNetwork, added capabilities. Keep `runAsNonRoot`,
    `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`, `capabilities.drop: [ALL]`,
    `seccompProfile: RuntimeDefault`, `automountServiceAccountToken: false`.
    **VKS/VCF** (PSA restricted): enable `deploy/k8s/components/vks` in the overlay (sets UID/GID/fsGroup 1001).
22. `replicas: 1` — SQLite is single-writer on a ReadWriteOnce volume. MUST NOT scale out or switch to a
    Deployment without a database change approved by the owner.
23. **Istio APIs are v1 only**: `security.istio.io/v1` (PeerAuthentication STRICT, AuthorizationPolicy),
    `networking.istio.io/v1` (VirtualService, DestinationRule with `ISTIO_MUTUAL`). MUST NOT use `v1beta1`
    or `v1alpha3`. Other pinned APIs: `external-secrets.io/v1beta1` ExternalSecret, `argoproj.io/v1alpha1`
    ApplicationSet/AppProject, `source.toolkit.fluxcd.io/v1` GitRepository, `kustomize.toolkit.fluxcd.io/v1`
    Kustomization, `route.openshift.io/v1` Route.
24. **Three regions**: `deploy/k8s/overlays/{east,central,west}`. Region-specific values (REGION, hosts,
    OIDC client/redirect, LiteLLM endpoint + allow-list, Object Storage endpoint/bucket/S3_REGION, VirtualService
    host, secret paths, egress CIDRs) live **only** in overlays. Anything in `deploy/k8s/base` must render and validate for all three.
25. **GitOps only.** Clusters change through git (Argo CD *or* Flux per region, never both). MUST NOT run
    `kubectl apply`/`oc apply` against clusters, and MUST NOT run `kubectl ... --dry-run` either: it still
    contacts whatever cluster the current kube context points at. Validate offline with `kustomize build`.
    CI pins images with `kustomize edit set image <name>=<name>:<sha>@<digest>`; that rewrites the overlay's
    `kustomization.yaml` and drops its comments, so keep explanations in the patch files or this document.

### Data segregation and durable storage
26. **Access control lives in the store.** With `OIDC_MODE=oidc|proxy` every request runs as one user through
    `store.forActor({ sub, name, holdingGroups, admin })` (`web/sqlite-db.mjs`). Sessions are private to their
    owner; readable by members of the holding groups they are shared with (read-only) and by
    `OIDC_ADMIN_GROUPS`; written, deleted, rebuilt or re-shared only by the owner or an admin (`403`);
    unreadable = `undefined`/`404`, never a hint it exists. MUST NOT bypass `forActor` in multi-user paths or
    read another user's events, frames or recording state. Holding groups come only from
    `holdingGroupsOf()` / `isAdminUser()` in `web/config.mjs` (`SECURITY_GROUP_PREFIX`, `SECURITY_GROUPS`,
    `OIDC_ADMIN_GROUPS`): directory-wide groups (All-Staff) must never become data-holding groups. Single-user
    modes (`none`, `basic`) stay exactly as before (owner `local`, sharing `501`).
27. **Oracle Object Storage only through `web/s3-store.mjs`** (S3 Compatibility API, our own SigV4 on
    `node:crypto` + `fetch`; MUST NOT add an AWS/OCI SDK). Every request: path style, RFC 3986 keys, real
    `x-amz-content-sha256` (never `UNSIGNED-PAYLOAD`), every `x-amz-meta-*` header signed (lowercase keys,
    ASCII values; Oracle answers 403 otherwise). MUST NOT send `x-amz-tagging` / object tagging (Oracle doesn't
    support it). Keys go through `ownerPrefix()`: no raw user id, `/` or `..` from user data in a key. Per
    region: its own `S3_ENDPOINT` (internal / private endpoint, `*.corp.internal` placeholders), bucket,
    `S3_REGION`, ExternalSecret path `activity-log/<region>/objectstorage` and egress NetworkPolicy
    `activity-log-egress-objectstorage` (TCP 443 to that CIDR only). S3 credentials only in the ExternalSecret.

28. **Encrypted virtual buckets only.** Every object goes through `web/vb-crypto.mjs` (ALVB v1 envelope, AES-256-GCM
    with AAD binding vb + full object key; data keys `HKDF-SHA256(master, "activity-log/vb/v1", "<vb>|<kid>")`).
    S3 on requires `VB_MASTER_KEYS` (secret store only) + `VB_ACTIVE_KID`; MUST NOT add a plaintext upload path or
    log key material (the keyring shows kids only). vb ids are `personal`, `g-<16 hex>`, `training`: no group name,
    sub, `/` or `..` in a key. A session's vb never changes, and access stays in `forActor` (rule 26). `S3_PROVIDER`
    (`oracle` | `ceph`) differences live only in `S3_PROVIDERS` in `web/s3-store.mjs`.
29. **Training data is a separate, audited duty.** Only `TRAINING_ADMIN_GROUPS` members reach `/api/admin/training`
    (`web/training-admin.mjs`); everyone else gets the plain unknown-route `404`, and the view is built only from
    `status.account.trainingAdmin`. Being in `OIDC_ADMIN_GROUPS` grants it only when that group is also listed in
    `TRAINING_ADMIN_GROUPS` (owner decision 2026-12-18: the overlays list the global admin group in both, because global
    admins see all training data to train models; a region that needs the duties apart lists another group). Never
    grant it in code from `isAdminUser()`; training admin / identity groups MUST NOT
    become holding groups. Trajectories stay pseudonymous (`op-` / `ts-` HMACs with `TRAINING_PSEUDONYM_KEY`); the
    real sub and session id leave only through `identity=true` (needs `TRAINING_IDENTITY_GROUPS`, audited). Text is
    redacted at capture (`redact.mjs`, `redactCap` = redact, then cut). Received messages are kept verbatim in the user's own events by owner decision (2026-12-18); in training they are redacted like all other text. Every training route writes an audit line
    without content; exports stay streamed and bounded (`TRAINING_EXPORT_MAX_BYTES`, 2 per person, at most 2
    trajectories parsed at once); browser requests need `Sec-Fetch-Site` `same-origin`/`none`, writes `X-SP-Viewer: 1`.

## 3. Layout

```
viewer/                 the UI                            features.mjs     capabilities + flavour wording (TEXT)
viewer/network.js       the network map of Engagement (adapted from the owner's Patina design system; no HTML strings, no randomness)
event-api.mjs           the /api (shared module)          ai-service.mjs   AI routes (shared module)
ai-client.mjs           OpenAI-compatible client (retry, trace headers, egress validateUrl)
session-format.mjs      session file format               crop.mjs         profile-picture crops (vendor/jpeg-js)
web/server.mjs          web container server (probes, auth gate, JSON logs, graceful shutdown)
web/config.mjs          validated env config              web/logger.mjs   JSON logger + redaction
web/auth.mjs            none | basic | proxy | oidc        web/sqlite-db.mjs  SQLite store (owners, forActor, S3 sync)
web/s3-store.mjs        S3-compatible storage (Oracle | Ceph RGW, SigV4)   web/live.mjs  /api/stream live push (SSE)
web/vb-crypto.mjs       virtual buckets: HKDF keys, ALVB envelope    web/retention.mjs  retention sweeper (6 h)
web/trajectory.mjs      training trajectories (al-trajectory/1)      web/training-admin.mjs  /api/admin/training
web/vision.mjs          OCR + vision model (validateLook)            web/signin.mjs  the sign-in page
redact.mjs              redaction at capture (shared, node-free)
web/Dockerfile          OpenShift/VKS image               web/compose.yaml   local docker compose
deploy/k8s/base         StatefulSet, Service, ConfigMap, ExternalSecret, PDB, NetworkPolicies, Istio
deploy/k8s/components/vks   VKS/VCF securityContext       deploy/k8s/overlays/{east,central,west}
deploy/gitops/argocd    AppProject + ApplicationSet       deploy/gitops/flux   GitRepository + Kustomizations
.gitlab-ci.yml          lint → test → security → build → deploy
build/build.mjs         builds dist/web + build guards    test/              unit, UI and UI-regression tests
test/baselines/web/     UI regression baselines (DOM, styles, pixels; regenerate with --update)
test/lib/               browser launcher, mock IdP (mock-idp.mjs), mock S3 (mock-s3.mjs), image diff, fake AI
test/unit/two-sided.mjs two-sided capture: received + seen, dedupe/joins, verbatim, format, Ask AI, two-way engagements
test/ui/two-sided.mjs   two-sided Timeline + Engagement UI: click-through, keyboard, contrast, 390 px
test/ui/network.mjs     Engagement as a network: map = list = table, details, drag, fold, zoom, keyboard, hostile names, live, 390 px touch, 200 people
test/ui/time-ruler.mjs  the Timeline's time ruler: clock ticks (DST), seeking, zoom, keyboard, live, reset, 20,000 events, 390 px
test/ui/ai-progress.mjs AI progress on the pages that wait for it: spinner, pictures left, caught up, unreachable, after Stop
test/ui/timeline-reset.mjs  Timeline flush: session deleted (here / elsewhere), new recording, late answers dropped
docs/jira-onboarding.md onboarding epic + stories         .env.example / .npmrc.example  templates (no secrets)
docs/architecture.md    Mermaid diagrams (runtime, OIDC, egress, CI/GitOps, regions, security-group
                        segregation, virtual buckets + keys, delete + live push, training
                        capture → export)                                                      CHANGELOG.md  Keep a Changelog
```

## 4. Verify before you finish (run all; every one must exit 0)

```sh
node build/build.mjs                          # dist/web + build guards
node test/unit/engage.mjs                     # engagements, people, AI summary
node test/unit/web-enterprise.mjs             # web container characterization, logger, config
node test/unit/auth-and-ai.mjs                # OIDC/proxy/basic, hardened server, AI retry + egress
node test/unit/deploy-manifests.mjs           # Dockerfile, overlays, Istio/GitOps/CI policy checks
node test/unit/s3-and-segregation.mjs         # security groups, S3 SigV4 vs a mock Oracle S3, per-user isolation, sharing
node test/unit/session-lifecycle.mjs          # one-session scope, delete cascade + audit, /api/stream live push
node test/unit/virtual-buckets.mjs            # vb keys + ALVB envelope, Ceph/Oracle profiles, legacy migration, retention
node test/unit/training.mjs                   # redaction, validated vision, trajectories, training vb, pseudonyms
node test/unit/training-admin.mjs             # training admin API: access, export (raw/chat, capped, resumable), purges, audit
node test/unit/two-sided.mjs                  # received + seen capture, verbatim storage, format, Ask AI, two-way engagements
node test/unit/sanitizer-budget.mjs           # every text sanitizer on 1 MB of hostile input within its time budget
node test/unit/present.mjs                    # the one "present" cleaner (session-format.mjs) used by engage + vision
node test/ui/segregation.mjs                  # Alice/Bob/Charlie sharing in a real browser (needs Chromium)
node test/ui/training-admin.mjs               # Training data view: access, export download, purges, live, keyboard, contrast
node test/ui/timeline-reset.mjs               # Timeline flush on delete (here / other tab) and new recording (needs Chromium)
node test/ui/two-sided.mjs                    # two-sided Timeline + Engagement: controls, keyboard, contrast, 390 px (needs Chromium)
node test/ui/network.mjs                      # Engagement network: truth vs list, keyboard, pointer, hostile names, live, states, ten themes, 390 px, size (needs Chromium)
node test/ui/time-ruler.mjs                   # time ruler: ticks, DST, seeking, zoom, keyboard, live, reset, 20,000 events, contrast, 390 px (needs Chromium)
node test/ui/ai-progress.mjs                  # what the pages say while the AI works: recording, caught up, unreachable, after Stop (needs Chromium)
kustomize build deploy/k8s/overlays/east   > /dev/null
kustomize build deploy/k8s/overlays/central > /dev/null
kustomize build deploy/k8s/overlays/west   > /dev/null
node test/run.mjs --only ui                   # web UI regression vs test/baselines/web (needs Chromium; ~1 min)
npm test                                      # everything (~5 min) before a merge request
```

Container check (on a developer machine; at work use Harbor):
```sh
docker build -f web/Dockerfile -t activity-log-web --build-arg HARBOR_REGISTRY=harbor.corp.internal .
docker run --rm --user 1000680000:0 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -v al-data:/data -e AL_PORT=8080 -p 127.0.0.1:8080:8080 activity-log-web     # then GET /healthz and /readyz
```

## 5. Definition of done

- All commands in section 4 pass; no new FAIL lines; the UI regression suite matches its baselines.
- No new runtime dependency, no public egress, no secret, no `console.*` in enterprise modules.
- New behaviour has tests next to the existing ones (`test/unit/*.mjs`, registered in `test/run.mjs`).
- New settings: `web/config.mjs` + `.env.example` + ConfigMap/ExternalSecret + overlays where regional.
- Multi-user changes keep single-user mode identical (UI regression baselines) and are covered in
  `test/unit/s3-and-segregation.mjs` / `test/ui/segregation.mjs`.
- Storage and training changes are covered in `test/unit/virtual-buckets.mjs`, `test/unit/training.mjs`,
  `test/unit/training-admin.mjs` / `test/ui/training-admin.mjs`; a release adds a `CHANGELOG.md` section.
- Report honestly what you ran and what you did not (e.g. no cluster access, no real IdP).
