# Jira onboarding pack — Activity Log (web container) to production

Copy each block into Jira. Keys (`AL-1` …) are placeholders; replace them with the issue keys Jira assigns
and update the "Depends on" links. Host names, CIDRs, group names and vault paths match the placeholders in
`deploy/` and `.env.example`; replace them with the real values as each story is done.

---

## Epic — Onboard Activity Log to the enterprise platform (east, central, west)

**Summary:** Run Activity Log's web container in production in three regions on OpenShift (restricted-v2) /
VKS, behind Istio STRICT mTLS, signing in with PingIdentity, using the regional LiteLLM/vLLM, delivered by
GitLab CI → Harbor → Argo CD or Flux, with no public SaaS or registry egress.

**Description**
- *What:* `web/server.mjs` (Node 22, zero runtime npm dependencies, SQLite on a 20 Gi RWO volume, one pod per
  region). Users open `https://activity-<region>.corp.internal`, sign in through PingFederate, share their
  screen; the app stores activity and sessions, and calls LiteLLM for Ask AI, engagements and summaries.
- *Code:* `web/Dockerfile`, `deploy/k8s/{base,components,overlays}`, `deploy/gitops/{argocd,flux}`,
  `.gitlab-ci.yml`, `AGENTS.md`. Settings are validated at start-up (`web/config.mjs`): a pod with a wrong
  value logs the problems and does not start.
- *Out of scope:* other flavours (the Windows app and browser extension were dropped in 0.2.0; last code at tag
  `archive/multi-flavour`); multi-replica/HA (SQLite is
  single-writer); cross-region replication (each region keeps its own data).

**Definition of done (epic)**
- [ ] AL-1 … AL-8 done; `/healthz` and `/readyz` answer 200 in all three regions through the mesh.
- [ ] A user in `activity-log-users` signs in, records a session and gets an AI summary in each region.
- [ ] Zero egress to the internet from the namespace (NetworkPolicy + egress gateway evidence).
- [ ] Security & Architecture sign-off (AL-8) attached.

**Labels:** `activity-log`, `onboarding`, `poc2prod` · **Components:** Platform, Identity, AI Platform, Security

---

## AL-1 — Harbor: project, robot accounts, mirrors and scan gate

**As** the delivery pipeline **I need** a Harbor project and mirrored base/tool images **so that** builds and
clusters never pull from Docker Hub, ghcr.io, mcr.microsoft.com or registry.gitlab.com.

**Acceptance criteria**
- [ ] Project `activity-log` exists; repository `activity-log/activity-log-web`.
- [ ] Robot account `robot$activity-log+ci` (push + pull on the project only) stored in GitLab as `HARBOR_ROBOT_USER` / `HARBOR_ROBOT_TOKEN` (masked, protected, "Expand variable reference" off).
- [ ] Robot account `robot$activity-log+pull` (pull only) published to each region as Secret `harbor-pull-secret` in namespace `activity-log`.
- [ ] Proxy-cache or replicated mirrors exist and pull successfully for: `library/node:22.23.5-bookworm-slim`, `alpine/k8s:1.33.2`, `playwright/playwright:v1.55.1-noble`, `kaniko-project/executor:v1.24.0-debug`, `go-containerregistry/crane:v0.20.6-debug`, `aquasec/trivy:0.67.2`, the GitLab security analyzers under `gitlab-security/`, and the Trivy OCI databases (`aquasecurity/trivy-db:2`, `trivy-java-db:1`, `trivy-checks:1`). Versions may be replaced by platform-approved ones (update `.gitlab-ci.yml` variables).
- [ ] Vulnerability scanning on push is enabled; "Prevent vulnerable images from running" blocks **High** and above.
- [ ] Tag immutability rule on `activity-log-web` for `**` (CI pushes the commit short SHA; tags never move).
- [ ] Retention policy keeps at least the last 30 tags and anything deployed (pinned by digest in the overlays).
- [ ] Evidence: `crane digest harbor.corp.internal/activity-log/activity-log-web:<sha>` from a CI run, scan report attached.

**Depends on:** — · **Team:** Platform / Registry

---

## AL-2 — Artifactory: npm and Debian remotes, read-only tokens

**As** the CI pipeline **I need** Artifactory remotes for npm and Debian **so that** the test driver and the
image's OS packages are fetched without public egress.

**Acceptance criteria**
- [ ] npm remote (or virtual) `npm-remote` proxies registry.npmjs.org; `ARTIFACTORY_NPM_URL` = its URL (e.g. `https://artifactory.corp.internal/artifactory/api/npm/npm-remote/`).
- [ ] Identity token with **read-only** permission on `npm-remote`, stored as `ARTIFACTORY_NPM_TOKEN` (masked); `npm ci` with `.npmrc.example` succeeds on a runner with internet egress blocked.
- [ ] Debian remotes `debian-remote` (deb.debian.org/debian) and `debian-security-remote` (deb.debian.org/debian-security) for bookworm; URLs stored as `ARTIFACTORY_APT_URL` / `ARTIFACTORY_APT_SECURITY_URL`; the Kaniko build installs `tesseract-ocr` through them.
- [ ] Optional: Xray/curation policy blocks packages with critical CVEs or disallowed licences on these remotes.
- [ ] Note: Activity Log has **zero runtime npm dependencies**; only the devDependency `playwright-core` is fetched (parity tests).

**Depends on:** — · **Team:** Platform / Artifactory

---

## AL-3 — PingIdentity (PingFederate) OIDC clients for east, central, west

**As** an analyst **I want** to sign in with my corporate identity **so that** only authorised people see activity data.

**Acceptance criteria**
- [ ] Three OAuth clients: `activity-log-east`, `activity-log-central`, `activity-log-west`.
  - Grant: Authorization Code **with PKCE required (S256)**; client authentication `client_secret_basic`.
  - Redirect URI (exact): `https://activity-<region>.corp.internal/auth/callback`.
  - Post-logout redirect URI: `https://activity-<region>.corp.internal/auth/signin?signed_out=1` (the app's "You have been signed out" screen).
  - Scopes: `openid profile email`.
- [ ] Issuer is exactly the configured `OIDC_ISSUER_URL` (e.g. `https://sso.corp.internal`, no trailing slash difference); discovery at `/.well-known/openid-configuration` lists `S256` in `code_challenge_methods_supported` and an `end_session_endpoint`.
- [ ] Signing: RS256 (2048-bit or larger) or ES256; JWKS published with `kid`s; key rollover tested (new key published before use; the app refetches the JWKS on an unknown `kid`).
- [ ] ID token and JWT access token carry a `groups` claim (array or comma-separated); access tokens for API clients have `aud` = `activity-log-api`.
- [ ] AD/LDAP group `activity-log-users` exists and is mapped; a test user outside the group gets 403.
- [ ] Client secrets written to the secret store at `activity-log/<region>/oidc` (property `client_secret`).
- [ ] Evidence: in each region, browser sign-in → `/auth/me` shows the user and group; sign-out ends the PingFederate session.

**Depends on:** AL-5 (host names) · **Team:** Identity (IAM)

---

## AL-4 — OpenShift / VKS namespaces, quotas, SCC, storage and External Secrets

**As** the platform **I need** a prepared `activity-log` namespace in each region **so that** Argo CD / Flux can deploy without cluster-admin rights.

**Acceptance criteria**
- [ ] Namespace `activity-log` in each regional cluster, labelled for Istio sidecar injection; on VKS also `pod-security.kubernetes.io/enforce=restricted`.
- [ ] OpenShift: the pod runs under the default **restricted-v2** SCC (no anyuid, no privileged); VKS: overlays enable `components/vks`.
- [ ] ResourceQuota/LimitRange allow: 1 pod with requests 250m CPU / 512 Mi, limits 2 CPU / 1.5 Gi, 1 Gi ephemeral storage, one 20 Gi RWO PVC.
- [ ] Storage class for the RWO volume is backed up (OADP/Velero or storage snapshots) at least daily; a restore into a scratch namespace has been tested (SQLite file `activity-log.db` opens and the app starts on it).
- [ ] ClusterSecretStore `corp-secret-store` can read `activity-log/<region>/oidc`, `activity-log/<region>/session` (`secret` = 32+ random characters, e.g. `openssl rand -base64 48`), `activity-log/<region>/litellm` (`virtual_key`), `activity-log/<region>/objectstorage` (`access_key_id`, `secret_access_key`), `activity-log/<region>/vbkeys` (`master_keys` = `<region>-k1:<openssl rand -base64 32>`) and `activity-log/<region>/training` (`pseudonym_key` = `openssl rand -base64 32`); ExternalSecret `activity-log-secrets` shows `SecretSynced`.
- [ ] The RWO volume's storage class is an encrypted ceph-csi RBD class (`encrypted: "true"`, `encryptionKMSID`); its real name replaces the placeholder `ceph-rbd-encrypted` in `deploy/k8s/overlays/<region>/storage-patch.yaml`.
- [ ] The global admin Ping group exists and replaces the placeholder `al-admins` in both `OIDC_ADMIN_GROUPS` (base ConfigMap) and `TRAINING_ADMIN_GROUPS` (each overlay), so global admins see all sessions and all training data; a region that must keep the duties apart names a separate group in its overlay. Only if identity exports are approved: a group for `TRAINING_IDENTITY_GROUPS`.
- [ ] ConfigMap `corp-ca-bundle` (key `ca-bundle.crt`) exists before the first deploy: OpenShift label `config.openshift.io/inject-trusted-cabundle=true`; VKS via trust-manager.
- [ ] Secret `harbor-pull-secret` present (AL-1).
- [ ] NetworkPolicy CIDRs in `deploy/k8s/overlays/<region>/networkpolicy-patch.yaml` replaced with the real PingFederate and LiteLLM addresses; the DNS and istiod namespaces match the cluster (`openshift-dns`/`kube-system`, `istio-system`).

**Depends on:** AL-1 · **Team:** Platform (OpenShift / VKS)

---

## AL-5 — Istio ingress, mTLS and DNS in three regions

**As** a user **I want** `https://activity-<region>.corp.internal` to reach the app over TLS **so that** traffic is encrypted end to end and only the gateway can reach the pod.

**Acceptance criteria**
- [ ] Gateway `istio-ingress/activity-log-gateway` (networking.istio.io/v1) terminates TLS for `activity-east|central|west.corp.internal` with certificates from the corporate PKI (cert-manager or equivalent), auto-renewed.
- [ ] DNS A/CNAME records for the three hosts point at each region's ingress (or OpenShift router: `overlays/<region>/openshift-route.yaml`, reencrypt or passthrough to the gateway).
- [ ] The gateway's identity is `cluster.local/ns/istio-ingress/sa/istio-ingressgateway` (or `deploy/k8s/base/istio.yaml` is updated to the real trust domain / service account).
- [ ] Mesh-wide or namespace PeerAuthentication is STRICT; a plaintext request from another pod to the app is refused; a request from a non-gateway workload is denied by the AuthorizationPolicy (403 RBAC).
- [ ] Gateway limits allow request bodies up to 25 MiB (session import) and responses streaming for up to 600 s (Ask AI).
- [ ] Trace headers (`x-request-id`, `traceparent`, `x-b3-*`) reach the app: its JSON logs show the same `request_id` as the gateway's access log.
- [ ] Evidence: `istioctl x describe pod` output and curl results attached for each region.

**Depends on:** AL-4 · **Team:** Platform / Service Mesh, Network (DNS)

---

## AL-6 — LiteLLM / vLLM: regional endpoints, model aliases, virtual keys and quotas

**As** an analyst **I want** Ask AI and summaries to use the regional on-prem models **so that** no activity data leaves the company.

**Acceptance criteria**
- [ ] Regional endpoints `https://litellm.east|central|west.corp.internal/v1` (OpenAI-compatible) with certificates from the corporate CA.
- [ ] Model aliases: `activity-log-chat` (tool calling + JSON mode) and `activity-log-vision` (image input + JSON mode), each served by vLLM in the same region. **No fallback to any external provider** is configured in LiteLLM for these aliases.
- [ ] One virtual key per region, limited to these two aliases, with budget and RPM/TPM limits agreed with the AI platform; stored at `activity-log/<region>/litellm` (`virtual_key`). Over quota, LiteLLM answers 429 (the app retries twice with back-off, then shows the error).
- [ ] LiteLLM request/response logging for this key does not persist prompts or images outside the approved store (prompts contain user activity and screenshots).
- [ ] `/v1/models` with the key lists both aliases; Settings › AI model in the app shows "connected" in each region.

**Depends on:** AL-4 · **Team:** AI Platform

---

## AL-7 — GitLab CI runners and variables; Argo CD or Flux registration

**As** the delivery team **I want** the pipeline to build, scan, push and roll out per region **so that** every change reaches production the same audited way.

**Acceptance criteria**
- [ ] On-prem runners (Kubernetes executor) with no internet egress pick up the project's jobs; Kaniko jobs run under a dedicated service account/SCC that allows UID 0 inside the build container without privileged mode.
- [ ] CI/CD variables set as listed at the top of `.gitlab-ci.yml` (`HARBOR_REGISTRY`, `HARBOR_ROBOT_USER`, `HARBOR_ROBOT_TOKEN`, `ARTIFACTORY_NPM_URL`, `ARTIFACTORY_NPM_TOKEN`, `ARTIFACTORY_APT_URL`, `ARTIFACTORY_APT_SECURITY_URL`, `CORP_CA_BUNDLE` as a file, `GITOPS_PUSH_TOKEN`); secrets masked and protected.
- [ ] `main` is protected; `GITOPS_PUSH_TOKEN` (project access token, `write_repository`) may push the `deploy(<region>): … [skip ci]` commits, or the team switches the deploy jobs to merge requests.
- [ ] `SECURE_ANALYZERS_PREFIX` resolves to the Harbor mirror; SAST and secret detection run on merge requests.
- [ ] A merge request pipeline passes lint, test (including `test:ui`, the UI regression against its baselines), security and build (image built and CVE-scanned, not pushed).
- [ ] A `main` pipeline pushes `activity-log-web:<short sha>`, records `IMAGE_DIGEST`, and `deploy:east` pins `<sha>@<digest>` in `deploy/k8s/overlays/east`; `deploy:central` and `deploy:west` are manual.
- [ ] **Either** Argo CD: the three clusters are registered in `openshift-gitops`, `deploy/gitops/argocd/applicationset.yaml` applied, applications `activity-log-east|central|west` Synced/Healthy;
      **or** Flux: Secret `activity-log-gitlab` (deploy token + `ca.crt`) and `ocp-<region>-kubeconfig` exist in `flux-system`, `deploy/gitops/flux/*.yaml` applied, Kustomizations Ready. Never both for the same region.

**Depends on:** AL-1, AL-2, AL-4 · **Team:** DevOps / Platform

---

## AL-8 — Enterprise Security & Architecture go-live sign-off

**As** the service owner **I need** security and architecture approval **so that** Activity Log can hold production data.

**Acceptance criteria**
- [ ] Architecture review: data flow (browser → gateway → app → SQLite / PingFederate / LiteLLM), single-replica design and its availability impact accepted, per-region data residency confirmed.
- [ ] Data classification of activity logs and screenshots recorded; retention set (`AL_KEEP_DAYS`, default 30) and approved; deletion and export (session JSON/TXT) paths documented.
- [ ] Threat model reviewed: OIDC (PKCE, state, nonce, signed cookies, group check), proxy-header trust, CSRF header on state-changing calls, DNS-rebinding Host check, egress allow-list, container hardening (non-root, read-only root, no capabilities).
- [ ] Penetration test of one region (sign-in flow, session cookie tampering, token replay/alg confusion, upload limits) with no open High/Critical findings.
- [ ] Evidence archived from a release pipeline: SAST, secret detection, Trivy filesystem + image scans, CycloneDX SBOM (`sbom.cdx.json`), Harbor scan report.
- [ ] JSON logs (`ts, level, service, region, request_id, trace_id, msg`) arrive in the SIEM; secrets and tokens are redacted (sample reviewed).
- [ ] Runbooks: rotate `AL_SESSION_SECRET` (signs everyone out), rotate the OIDC client secret and LiteLLM key (ExternalSecret refresh + pod restart), PingFederate key rollover, restore from backup, roll back by reverting the overlay's image pin.
- [ ] Sign-off recorded by Enterprise Security and Enterprise Architecture.

**Depends on:** AL-1 … AL-7 · **Team:** Enterprise Security, Enterprise Architecture
