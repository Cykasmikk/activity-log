# AGENTS.md — rules for AI coding agents working on Activity Log

You are an on-prem coding agent (vLLM behind LiteLLM). This file is self-contained: follow it exactly.
If a rule here conflicts with a request, stop and ask the human owner. Never guess hostnames, CIDRs,
secrets or group names: use the placeholders already in the repo and say what needs real values.

## 1. What this repository is

Activity Log records what an analyst does (apps, windows, typed/clicked steps, optional screenshots) into
sessions, with an optional AI model for Ask AI, engagements and summaries. It ships as **four flavours that
must stay identical** in UI, features, API answers and data format:

| Flavour | Runs as | Built from |
|---|---|---|
| Windows app | `sp-viewer.mjs` + screenpipe recorder, in the browser | source tree |
| Installable app (PWA) | the Windows app installed as its own window | `viewer/manifest.webmanifest`, `viewer/pwa-sw.js` |
| Browser extension | Chrome/Edge MV3 (IndexedDB) | `extension/` + shared modules (`dist/extension`) |
| Web container | `web/server.mjs` on SQLite, records a shared screen | `web/` + shared modules (`dist/web`, `web/Dockerfile`) |

Enterprise deployment = the web container on OpenShift (restricted-v2 SCC) or VKS/VCF, behind Istio
(STRICT mTLS), signing in with PingIdentity (PingFederate) OIDC, using LiteLLM → vLLM, in three regions
(east, central, west), delivered by GitLab CI → Harbor → Argo CD or Flux.

## 2. Hard rules (MUST / MUST NOT)

### Parity (from PARITY.md — `node build/build.mjs` enforces most of it)
1. **One UI.** All UI lives in `viewer/` (`index.html`, `app.js`, `style.css`). MUST NOT add UI files to `web/`
   or `extension/` (the build fails: `WEB_ALLOWED` / `EXT_ALLOWED` in `build/build.mjs`). New non-UI files
   in `web/` must be added to `WEB_ALLOWED`, the `dist/web` copy list in `build/build.mjs`, the `COPY` line in
   `web/Dockerfile` **and** `.dockerignore` (`!web/<file>`), or the image build breaks.
2. **One feature list.** What each flavour can do comes from `CAPABILITIES` in `features.mjs`. A feature one
   flavour can't have: set it `false` with a `why`, mark its UI `data-needs="<key>"` or check `can('<key>')`.
   MUST NOT test the flavour by name in `app.js` (the build fails).
3. **Wording differs only through `TEXT` in `features.mjs`.** Nothing else may differ.
4. **One API.** Every `/api/...` route `viewer/app.js` calls must be answered by `sp-viewer.mjs` (Windows) and by
   `event-api.mjs` (extension + web container); AI routes by `ai-service.mjs`, which both use unchanged.
5. **One data format.** Sessions go through `session-format.mjs`; a session from any flavour opens in any other.
6. **A new screen or dialog** needs a `snap(...)` in `test/parity.mjs`.
7. `viewer/` DOM and pixels change **only** in a UI slice the owner has approved, and only if all four flavours
   still match: `node test/run.mjs --only parity` must report "all flavours match" (it compares the DOM, styles
   and pixels of every snapped screen across flavours). Enterprise-only UI must be driven by data other flavours
   never send (e.g. `status.account` from `web/server.mjs`, a `401 {"error":"not signed in"}`), never by the flavour
   name. Text colours must stay WCAG AA (4.5:1) in light and dark; keep focus rings, `aria-*` and keyboard paths.

### Code
8. **Zero runtime npm dependencies.** Pure Node.js 22 ESM, built-ins only (`node:crypto`, `node:sqlite`,
   `node:http`, ...). `package.json` may only have `devDependencies` (the test driver `playwright-core`).
   MUST NOT add `dependencies`, bundlers, transpilers or vendored libraries (except the existing `vendor/jpeg-js`).
9. `ai-client.mjs`, `ai-service.mjs`, `event-api.mjs`, `engage.mjs`, `ask-agent.mjs`, `actions.mjs`,
   `session-format.mjs`, `features.mjs` run in Node **and** in the extension's service worker/page:
   no `node:` imports, no `process`, no `Buffer` there. `ai-client.mjs` has no imports at all.
10. **Configuration** for the web container is read **only** through `web/config.mjs` (`loadConfig`), which
    validates everything and never echoes secrets. Add a new variable there, in `.env.example`, and in the
    Kubernetes ConfigMap/ExternalSecret.
11. **Logging** in `web/` is JSON lines via `web/logger.mjs` (`createLogger`, `log.child(requestContext(...))`).
    MUST NOT add `console.log/error/warn` to enterprise modules (`web/server.mjs`, `web/config.mjs`,
    `web/logger.mjs`, `web/auth.mjs`). Secrets are redacted by key name; don't log tokens, cookies or prompts.
12. **HTTP 500** answers are only `{ "error": "internal server error", "requestId": "..." }`; the detail goes to
    the log. MUST NOT return `e.message` or stacks to clients.
13. **SQLite** only through prepared statements with `?` parameters (`web/sqlite-db.mjs`). Never build SQL from input.
14. **Validate all input** at the boundary (size caps, types, allowed values), as the existing routes do.
15. **No secrets in git**: not in code, manifests, `.env.example`, `.npmrc.example` or tests (tests generate
    throwaway keys at run time). Secrets come from the secret store via External Secrets.

### Sign-in and security
16. Sign-in modes (`OIDC_MODE`): `none` (localhost only; what the parity tests use), `basic` (`AL_PASSWORD`),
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
    modes (`none`, `basic`) and the other flavours stay exactly as before (owner `local`, sharing `501`).
27. **Oracle Object Storage only through `web/s3-store.mjs`** (S3 Compatibility API, our own SigV4 on
    `node:crypto` + `fetch`; MUST NOT add an AWS/OCI SDK). Every request: path style, RFC 3986 keys, real
    `x-amz-content-sha256` (never `UNSIGNED-PAYLOAD`), every `x-amz-meta-*` header signed (lowercase keys,
    ASCII values; Oracle answers 403 otherwise). MUST NOT send `x-amz-tagging` / object tagging (Oracle doesn't
    support it). Keys go through `ownerPrefix()`: no raw user id, `/` or `..` from user data in a key. Per
    region: its own `S3_ENDPOINT` (internal / private endpoint, `*.corp.internal` placeholders), bucket,
    `S3_REGION`, ExternalSecret path `activity-log/<region>/objectstorage` and egress NetworkPolicy
    `activity-log-egress-objectstorage` (TCP 443 to that CIDR only). S3 credentials only in the ExternalSecret.

## 3. Layout

```
viewer/                 shared UI (all flavours)          features.mjs     capabilities + per-flavour wording
event-api.mjs           shared /api (extension + web)     ai-service.mjs   AI routes (all flavours)
ai-client.mjs           OpenAI-compatible client (retry, trace headers, egress validateUrl)
session-format.mjs      session file format               sp-viewer.mjs    Windows app server
extension/              browser extension recorder        windows/         Windows installer
web/server.mjs          web container server (probes, auth gate, JSON logs, graceful shutdown)
web/config.mjs          validated env config              web/logger.mjs   JSON logger + redaction
web/auth.mjs            none | basic | proxy | oidc        web/sqlite-db.mjs  SQLite store (owners, forActor, S3 sync)
web/s3-store.mjs        Oracle Object Storage (S3 API, SigV4)
web/Dockerfile          OpenShift/VKS image               web/compose.yaml   local docker compose
deploy/k8s/base         StatefulSet, Service, ConfigMap, ExternalSecret, PDB, NetworkPolicies, Istio
deploy/k8s/components/vks   VKS/VCF securityContext       deploy/k8s/overlays/{east,central,west}
deploy/gitops/argocd    AppProject + ApplicationSet       deploy/gitops/flux   GitRepository + Kustomizations
.gitlab-ci.yml          lint → test → security → build → deploy
build/build.mjs         builds dist/ and enforces parity  test/              unit, flavour and parity tests
docs/jira-onboarding.md onboarding epic + stories         .env.example / .npmrc.example  templates (no secrets)
docs/architecture.md    Mermaid diagrams (flavours, runtime, OIDC, egress, CI/GitOps, regions, security-group
                        segregation, SQLite + Object Storage)                                  CHANGELOG.md  Keep a Changelog
```

## 4. Verify before you finish (run all; every one must exit 0)

```sh
node build/build.mjs                          # dist/ + parity guards
node test/unit/engage.mjs                     # engagements, people, AI summary
node test/unit/web-enterprise.mjs             # web container characterization, logger, config
node test/unit/auth-and-ai.mjs                # OIDC/proxy/basic, hardened server, AI retry + egress
node test/unit/deploy-manifests.mjs           # Dockerfile, overlays, Istio/GitOps/CI policy checks
node test/unit/s3-and-segregation.mjs         # security groups, S3 SigV4 vs a mock Oracle S3, per-user isolation, sharing
node test/ui/segregation.mjs                  # Alice/Bob/Charlie sharing in a real browser (needs Chromium)
kustomize build deploy/k8s/overlays/east   > /dev/null
kustomize build deploy/k8s/overlays/central > /dev/null
kustomize build deploy/k8s/overlays/west   > /dev/null
node test/run.mjs --only parity               # cross-flavour parity (needs Chromium; ~2 min)
npm test                                      # everything (~10 min) before a merge request
```

Container check (on a developer machine; at work use Harbor):
```sh
docker build -f web/Dockerfile -t activity-log-web --build-arg HARBOR_REGISTRY=harbor.corp.internal .
docker run --rm --user 1000680000:0 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -v al-data:/data -e AL_PORT=8080 -p 127.0.0.1:8080:8080 activity-log-web     # then GET /healthz and /readyz
```

## 5. Definition of done

- All commands in section 4 pass; no new FAIL lines; parity reports all flavours match.
- No new runtime dependency, no public egress, no secret, no `console.*` in enterprise modules.
- New behaviour has tests next to the existing ones (`test/unit/*.mjs`, registered in `test/run.mjs`).
- New settings: `web/config.mjs` + `.env.example` + ConfigMap/ExternalSecret + overlays where regional.
- Multi-user changes keep the single-user flavours identical (parity) and are covered in
  `test/unit/s3-and-segregation.mjs` / `test/ui/segregation.mjs`.
- Report honestly what you ran and what you did not (e.g. no cluster access, no real IdP).
