# Activity Log

A private, local record of what you do on your computer, written as plain steps: *opened
Chrome, searched "cats", copied a price, switched to Claude, asked for goldfish names*. Open
it as a Timeline, a list of Actions, or saved Sessions you can reopen, export and share.

With an AI model connected (Settings › AI model), it also shows:

- **Engagement**: who you messaged, posted to, followed or looked up, grouped by person across
  platforms (Bob on Facebook and LinkedIn is one card), with their profile pictures.
- **AI summary**: a short account of each session, written when recording stops.
- **Ask AI**: questions about your activity.

The model is any OpenAI-compatible endpoint: LiteLLM (with vLLM behind it) for teams, or Ollama
for testing. The AI decides which sites and apps count as social; nothing is hard-coded per
platform. See [docs/engagement-plan.md](docs/engagement-plan.md) for the design and the session
file fields.

| Version | Records | Get it |
|---|---|---|
| Windows app | Every app, via the [screenpipe](https://github.com/mediar-ai/screenpipe) recorder | `node sp-viewer.mjs`, or the no-admin installer in `dist/ActivityLog-windows` |
| Installable app | Same as the Windows app, in its own window | *Install app* in the Windows app |
| Browser extension | This browser only | Load `dist/extension` unpacked |
| Web container | A screen, window or tab you share | `docker compose -f web/compose.yaml up -d --build` ([details](web/README.md)) |

All versions share one interface and one feature list, and are tested to look and behave the
same: see [PARITY.md](PARITY.md). Settings › *What this version can do* lists the differences.

```mermaid
flowchart LR
  UI["viewer/<br/>one UI"] --> WIN["Windows app + PWA<br/>sp-viewer.mjs"]
  UI --> EXT["Browser extension<br/>event-api.mjs on IndexedDB"]
  UI --> WEB["Web container<br/>web/server.mjs + event-api.mjs on SQLite"]
  WIN --> AI["ai-service.mjs + ai-client.mjs"]
  EXT --> AI
  WEB --> AI
  AI --> LLM["LiteLLM → vLLM<br/>(Ollama for testing)"]
  WEB -. "enterprise" .-> ENT["PingIdentity OIDC · Istio STRICT mTLS<br/>OpenShift / VKS in east, central, west<br/>Harbor · Artifactory · GitLab CI · Argo CD / Flux"]
```

## Enterprise deployment

The web container is hardened for on-prem production: sign-in with PingIdentity (OIDC + PKCE,
or a trusted proxy), `/healthz` and `/readyz` probes, JSON logs with request and trace ids,
graceful shutdown, and an AI egress policy that keeps activity data on approved LiteLLM endpoints.
It runs on OpenShift (restricted-v2) or VKS/VCF behind Istio, in three regions, delivered by
GitLab CI → Harbor → Argo CD or Flux.
With sign-in, each person's activity and sessions are kept apart: sessions are private to their owner
and can be shared read-only with PingIdentity security groups (admins and auditors see everything).
Finished sessions can be kept durably in each region's Oracle Object Storage bucket (S3 Compatibility
API, signed with SigV4 by the container itself: still no runtime dependencies).

| Document | What's in it |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Diagrams: the shared core, the web container runtime, sign-in, AI egress, shutdown, CI/GitOps, the regional topology, security-group data segregation and hybrid SQLite + Oracle Object Storage |
| [web/README.md](web/README.md) | Running the web container, every setting, sign-in modes, data segregation and sharing, Oracle Object Storage, probes, building the image, deploying to the regions |
| [docs/jira-onboarding.md](docs/jira-onboarding.md) | Onboarding epic and stories (Harbor, Artifactory, PingIdentity, clusters, Istio, LiteLLM, GitLab + GitOps, sign-off) |
| [AGENTS.md](AGENTS.md) | Rules and verification commands for AI coding agents working on this repo |
| [CHANGELOG.md](CHANGELOG.md) | What changed |

Everything stays on your machine (or in your container). Nothing is uploaded, except what the
AI features send to the model you connect (none until you connect one).

```
npm install && npm run build      # dist/: every version
npm test                          # tests each version, then checks they still match
```
