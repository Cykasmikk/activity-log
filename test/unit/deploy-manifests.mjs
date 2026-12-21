// Deployment artefacts: Dockerfile, .dockerignore, Kustomize base/overlays/components, Istio, GitOps,
// GitLab CI and the env/npm templates — checked offline (no cluster is ever contacted).
//   node test/unit/deploy-manifests.mjs
// Renders the overlays with `kustomize build` when kustomize is installed; otherwise reads
// $RENDERED_DIR/<region>.yaml (rendered by the CI lint:manifests job). Each region's ConfigMap is run
// through web/config.mjs with throwaway secrets, so a pod would actually start with it.
// Prints PASS/FAIL (and SKIP) lines; exit code 1 if anything failed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadConfig, aiHostAllowed, holdingGroupsOf, isAdminUser, isTrainingAdmin } from '../../web/config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REGIONS = ['east', 'central', 'west'];
// each region's Oracle Cloud region identifier (S3_REGION) and Object Storage egress placeholder CIDR
const OCI_REGION = { east: 'us-ashburn-1', central: 'us-chicago-1', west: 'us-phoenix-1' };
const S3_CIDR = { east: '192.0.2.31/32', central: '192.0.2.32/32', west: '192.0.2.33/32' };
const SECRETS = ['OIDC_CLIENT_SECRET', 'AL_SESSION_SECRET', 'AI_API_KEY', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'VB_MASTER_KEYS', 'TRAINING_PSEUDONYM_KEY'];
const TEST_VB_KEYS = (kid) => `${kid}:${crypto.randomBytes(32).toString('base64')}`;   // throwaway, generated at run time
const TEST_PSEUDONYM_KEY = () => crypto.randomBytes(32).toString('base64');                // throwaway, generated at run time
let failed = 0;
const ok = (c, m) => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const skip = (m) => console.log(`SKIP  ${m}`);
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const hasKustomize = spawnSync('kustomize', ['version'], { encoding: 'utf8' }).status === 0;
const kbuild = (dir, extra = []) => spawnSync('kustomize', ['build', ...extra, dir], { encoding: 'utf8', maxBuffer: 32 << 20 });

// ---------------------------------------------------------------- minimal readers for kustomize's YAML output
const docsOf = (yaml) => yaml.split(/^---$/m).map((d) => d.trim()).filter(Boolean).map((text) => ({
  text,
  apiVersion: text.match(/^apiVersion: (\S+)/m)?.[1],
  kind: text.match(/^kind: (\S+)/m)?.[1],
  name: text.match(/^metadata:\n(?: {2}.*\n)*? {2}name: (\S+)/m)?.[1],
  namespace: text.match(/^metadata:\n(?: {2}.*\n)*? {2}namespace: (\S+)/m)?.[1],
}));
const unquote = (v) => (v.startsWith('"') ? JSON.parse(v) : v.startsWith("'") ? v.slice(1, -1).replace(/''/g, "'") : v);
function dataOf(doc) {
  const block = doc.text.match(/^data:\n((?: {2}.*(?:\n|$))*)/m)?.[1] ?? '';
  return Object.fromEntries(block.split('\n').map((l) => l.match(/^ {2}([A-Za-z0-9_.-]+): ?(.*)$/)).filter(Boolean).map((m) => [m[1], unquote(m[2].trim())]));
}
const find = (docs, kind, name) => docs.find((d) => d.kind === kind && (!name || d.name === name));

// ====================================================================== Dockerfile + .dockerignore + compose
{
  const df = read('web/Dockerfile');
  ok(/^ARG HARBOR_REGISTRY=harbor\.corp\.internal$/m.test(df) && /^ARG NODE_IMAGE=library\/node:22\.23\.5-bookworm-slim$/m.test(df), 'Dockerfile: Harbor registry + Node 22.23.5-bookworm-slim build args');
  ok(/^FROM \$\{HARBOR_REGISTRY\}\/\$\{NODE_IMAGE\}$/m.test(df) && (df.match(/^FROM /gm) ?? []).length === 1, 'Dockerfile: single FROM ${HARBOR_REGISTRY}/${NODE_IMAGE}');
  const users = [...df.matchAll(/^USER (\S+)/gm)].map((m) => m[1]);
  ok(users.at(-1) === '1001:0' && !users.some((u) => /^(node|root|0)(:|$)/.test(u)), `Dockerfile: final USER 1001:0, never node/root (${users.join(', ')})`);
  ok(/chgrp -R 0 \/app \/data/.test(df) && /chmod -R g=u \/app \/data/.test(df) && /chown -R 1001:0 \/app \/data/.test(df), 'Dockerfile: /app and /data owned 1001:0, group 0 with g=u (random OpenShift UIDs)');
  ok(/chmod -R a-w \/app/.test(df), 'Dockerfile: application code read-only at run time');
  ok(/^ARG APT_MIRROR=/m.test(df) && /^ARG APT_SECURITY_MIRROR=/m.test(df) && /^ARG CORP_CA_PEM_B64=/m.test(df) && /NODE_EXTRA_CA_CERTS/.test(df) && /SSL_CERT_FILE/.test(df), 'Dockerfile: Artifactory apt mirror + internal CA hooks documented');
  ok(/^ENV .*AL_PORT=3050/m.test(df) && /HEALTHCHECK .*process\.env\.AL_PORT.*\/healthz/.test(df), 'Dockerfile: AL_PORT=3050 default; HEALTHCHECK on /healthz at $AL_PORT');
  ok(!/\bdocker\.io\b(?![^\n]*#)/.test(df.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')), 'Dockerfile: no Docker Hub reference outside comments');

  // every COPY source must survive .dockerignore (it is an allow-list: "*" then "!path")
  const ignore = read('.dockerignore').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const allowed = ignore.filter((l) => l.startsWith('!')).map((l) => l.slice(1));
  const sources = df.split('\n').filter((l) => /^COPY /.test(l)).flatMap((l) => l.replace(/^COPY\s+/, '').split(/\s+/).filter((t) => !t.startsWith('--')).slice(0, -1));
  const blocked = sources.filter((s) => !allowed.some((a) => s === a || (a.endsWith('/') && s.startsWith(a))));
  ok(ignore[0] === '*' && sources.length > 15 && !blocked.length, `.dockerignore lets every COPY source into the build context${blocked.length ? `: missing ${blocked.join(', ')}` : ''}`);
  const webFiles = read('build/build.mjs').match(/const WEB_MODULES = \[([^\]]+)\]/)?.[1].match(/'([^']+\.mjs)'/g).map((s) => `web/${s.slice(1, -1)}`) ?? [];
  ok(webFiles.length >= 6 && webFiles.every((f) => sources.includes(f)), `Dockerfile copies every web module the build ships (${webFiles.length})`);

  const compose = read('web/compose.yaml');
  ok(/HARBOR_REGISTRY: "\$\{HARBOR_REGISTRY:-docker\.io\}"/.test(compose) && /"127\.0\.0\.1:\$\{AL_PORT:-3050\}:3050"/.test(compose), 'compose: local build still works (docker.io default) and still serves 3050 on localhost');
}

// ====================================================================== overlays
const rendered = {};
if (!hasKustomize && !process.env.RENDERED_DIR) skip('kustomize not installed and RENDERED_DIR not set: overlay checks skipped');
for (const r of REGIONS) {
  let yaml = null;
  if (hasKustomize) {
    const out = kbuild(path.join(ROOT, 'deploy/k8s/overlays', r));
    ok(out.status === 0, `kustomize build deploy/k8s/overlays/${r} exits 0${out.status ? `: ${out.stderr.trim()}` : ''}`);
    yaml = out.status === 0 ? out.stdout : null;
  } else if (process.env.RENDERED_DIR) {
    const f = path.resolve(ROOT, process.env.RENDERED_DIR, `${r}.yaml`);
    ok(fs.existsSync(f), `rendered ${r} overlay found (${f})`);
    yaml = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
  }
  if (!yaml) continue;
  rendered[r] = yaml;
  const docs = docsOf(yaml);
  const kinds = docs.map((d) => d.kind).sort().join(',');
  ok(kinds === 'AuthorizationPolicy,ConfigMap,DestinationRule,ExternalSecret,NetworkPolicy,NetworkPolicy,NetworkPolicy,NetworkPolicy,NetworkPolicy,NetworkPolicy,PeerAuthentication,PodDisruptionBudget,Service,Service,ServiceAccount,StatefulSet,VirtualService',
    `${r}: the expected 17 objects (${docs.length})`);
  const API = { AuthorizationPolicy: 'security.istio.io/v1', PeerAuthentication: 'security.istio.io/v1', VirtualService: 'networking.istio.io/v1', DestinationRule: 'networking.istio.io/v1',
    ExternalSecret: 'external-secrets.io/v1beta1', StatefulSet: 'apps/v1', PodDisruptionBudget: 'policy/v1', NetworkPolicy: 'networking.k8s.io/v1', Service: 'v1', ConfigMap: 'v1', ServiceAccount: 'v1' };
  const wrongApi = docs.filter((d) => API[d.kind] !== d.apiVersion).map((d) => `${d.kind}=${d.apiVersion}`);
  ok(!wrongApi.length && !/istio\.io\/v1(alpha|beta)/.test(yaml), `${r}: pinned API versions, Istio v1 only${wrongApi.length ? ` (${wrongApi})` : ''}`);
  ok(docs.every((d) => d.namespace === 'activity-log'), `${r}: everything in namespace activity-log`);
  ok(!/\bREGION\b|0\.0\.0\.0\/0/.test(yaml.replace(/^ {2}REGION: \w+$/m, '')), `${r}: no unreplaced REGION placeholders and no 0.0.0.0/0`);

  // the ConfigMap must actually start the server (web/config.mjs), as production in this region
  const cm = dataOf(find(docs, 'ConfigMap', 'activity-log-config'));
  ok(!Object.keys(cm).some((k) => /SECRET|PASSWORD|API_KEY|TOKEN|PSEUDONYM_KEY|MASTER_KEYS/.test(k)), `${r}: no secrets in the ConfigMap (${Object.keys(cm).length} keys)`);
  let cfg = null, err = null;
  try { cfg = loadConfig({ ...cm, OIDC_CLIENT_SECRET: 'test-only-client-secret', AL_SESSION_SECRET: 't'.repeat(48), AI_API_KEY: 'test-only-key', S3_ACCESS_KEY_ID: 'test-only-access-key', S3_SECRET_ACCESS_KEY: 'test-only-secret-key',
    VB_MASTER_KEYS: TEST_VB_KEYS(cm.VB_ACTIVE_KID ?? 'missing'), TRAINING_PSEUDONYM_KEY: TEST_PSEUDONYM_KEY() }); } catch (e) { err = e; }
  ok(!!cfg, `${r}: ConfigMap + secrets pass web/config.mjs${err ? `: ${err.message}` : ''}`);
  if (cfg) {
    ok(cfg.region === r && cfg.production && cfg.auth.mode === 'oidc' && cfg.port === 8080 && cfg.host === '0.0.0.0' && cfg.dataDir === '/data', `${r}: REGION=${r}, production, OIDC, 0.0.0.0:8080, /data`);
    ok(cfg.hosts.includes(`activity-${r}.corp.internal`) && cfg.auth.redirectUri === `https://activity-${r}.corp.internal/auth/callback` && cfg.auth.clientId === `activity-log-${r}`, `${r}: host, redirect URI and OIDC client are regional`);
    ok(cfg.ai.egress.enforce && !cfg.ai.egress.allowExternal && aiHostAllowed(cfg.ai.defaults.baseUrl, cfg.ai.egress) && cfg.ai.defaults.baseUrl.includes(`.${r}.`), `${r}: regional LiteLLM endpoint inside the enforced egress allow-list`);
    ok(cfg.ai.defaults.local === false && cfg.warnings.length === 0, `${r}: no config warnings (${cfg.warnings.join('; ')})`);
    // Oracle Object Storage: on, regional, internal, path style; secrets only from the ExternalSecret
    const s3 = cfg.s3;
    ok(!!s3 && s3.endpoint === `https://objectstorage.${r}.corp.internal` && s3.bucket === `activity-log-${r}` && s3.region === OCI_REGION[r] && s3.keyRegion === r
      && s3.prefix === 'activity-log' && s3.forcePathStyle === true, `${r}: S3 storage is the region's endpoint, bucket and OCI region (${s3 ? `${s3.endpoint} ${s3.bucket} ${s3.region}` : 'off'})`);
    ok(!!s3 && new URL(s3.endpoint).hostname.endsWith('.corp.internal') && !/oraclecloud\.com|amazonaws\.com/.test(yaml), `${r}: Object Storage endpoint is internal (no public cloud hostname in the manifests)`);
    ok(!('S3_ACCESS_KEY_ID' in cm) && !('S3_SECRET_ACCESS_KEY' in cm), `${r}: S3 credentials are not in the ConfigMap`);
    // virtual buckets + provider + retention: set per region, keys only from the ExternalSecret
    ok(['oracle', 'ceph'].includes(cm.S3_PROVIDER) && s3?.provider === cm.S3_PROVIDER, `${r}: S3_PROVIDER is set for the region (${cm.S3_PROVIDER})`);
    ok(/^[a-z0-9-]{1,32}$/.test(cm.VB_ACTIVE_KID ?? '') && cm.VB_ACTIVE_KID.startsWith(`${r}-`) && cfg.vb.activeKid === cm.VB_ACTIVE_KID && cfg.vb.keyring?.ready() === true && 'VB_GROUP_PRIORITY' in cm,
      `${r}: VB_ACTIVE_KID names this region's key (${cm.VB_ACTIVE_KID}) and loads with VB_MASTER_KEYS; VB_GROUP_PRIORITY present`);
    ok(!('VB_MASTER_KEYS' in cm) && !/VB_MASTER_KEYS:\s*\S/.test(find(docs, 'ConfigMap', 'activity-log-config').text), `${r}: VB_MASTER_KEYS is not in the ConfigMap`);
    ok(['RETENTION_SESSIONS_DAYS', 'RETENTION_TRAINING_DAYS', 'RETENTION_TRAINING_FRAMES_DAYS'].every((k) => k in cm) && cfg.retention.trainingDays <= 1825
      && cfg.retention.trainingFramesDays <= cfg.retention.trainingDays && cfg.retention.sessionsDays >= 0,
      `${r}: retention set in the overlay (sessions ${cfg.retention.sessionsDays}, training ${cfg.retention.trainingDays}, frames ${cfg.retention.trainingFramesDays} days)`);
    // training telemetry: on, frames kept, the pseudonym key only from the ExternalSecret (and required in production)
    ok(cm.TRAINING_ENABLED === '1' && cm.TRAINING_CAPTURE_FRAMES === '1' && cfg.training.enabled && cfg.training.captureFrames && Buffer.isBuffer(cfg.training.pseudonymKey)
      && !('TRAINING_PSEUDONYM_KEY' in cm), `${r}: training telemetry on (frames kept), pseudonym key from the secret store, not the ConfigMap`);
    let noKey = null; try { loadConfig({ ...cm, OIDC_CLIENT_SECRET: 'test-only-client-secret', AL_SESSION_SECRET: 't'.repeat(48), AI_API_KEY: 'test-only-key', S3_ACCESS_KEY_ID: 'test-only-access-key',
      S3_SECRET_ACCESS_KEY: 'test-only-secret-key', VB_MASTER_KEYS: TEST_VB_KEYS(cm.VB_ACTIVE_KID ?? 'missing') }); } catch (e) { noKey = e; }
    ok(/TRAINING_PSEUDONYM_KEY/.test(noKey?.message ?? ''), `${r}: without TRAINING_PSEUDONYM_KEY the production config refuses to start while training is on`);
    // training data admin (owner decision 2026-12-18): the global admin group (OIDC_ADMIN_GROUPS) also handles training
    // data, so the overlay names the same Ping group; identity export for nobody, no local admin, 2 GiB cap. Everyone
    // else (data-holding groups, directory-wide groups) is not a training admin, and the admin group never holds data.
    ok(cm.TRAINING_ADMIN_GROUPS === 'al-admins' && cfg.training.adminGroups.join() === 'al-admins' && cm.TRAINING_IDENTITY_GROUPS === '' && cfg.training.identityGroups.length === 0
      && cm.TRAINING_ADMIN_LOCAL === '0' && cfg.training.adminLocal === false && cfg.training.exportMaxBytes === 2 * 1024 ** 3
      && isTrainingAdmin(['al-admins'], cfg) && isAdminUser(['al-admins'], cfg)
      && !isTrainingAdmin(['al-holding-alpha', 'All-Staff', 'activity-log-users'], cfg) && !holdingGroupsOf(['al-admins'], cfg).length,
      `${r}: training data admin: ${cm.TRAINING_ADMIN_GROUPS} (overlay, = the admin group), identity export for nobody, no local admin, 2 GiB export cap; holding / directory groups are not training admins`);
    const prodEnv = { ...cm, OIDC_CLIENT_SECRET: 'test-only-client-secret', AL_SESSION_SECRET: 't'.repeat(48), AI_API_KEY: 'test-only-key', S3_ACCESS_KEY_ID: 'test-only-access-key',
      S3_SECRET_ACCESS_KEY: 'test-only-secret-key', VB_MASTER_KEYS: TEST_VB_KEYS(cm.VB_ACTIVE_KID ?? 'missing'), TRAINING_PSEUDONYM_KEY: TEST_PSEUDONYM_KEY() };
    let noAdmins = null; try { loadConfig({ ...prodEnv, TRAINING_ADMIN_GROUPS: '' }); } catch (e) { noAdmins = e; }
    let local = null; try { loadConfig({ ...prodEnv, TRAINING_ADMIN_LOCAL: '1' }); } catch (e) { local = e; }
    ok(/TRAINING_ADMIN_GROUPS/.test(noAdmins?.message ?? '') && /TRAINING_ADMIN_LOCAL/.test(local?.message ?? ''), `${r}: the production config refuses to start without TRAINING_ADMIN_GROUPS, or with TRAINING_ADMIN_LOCAL=1`);
    // data segregation: holding groups by prefix, admins separate, directory-wide groups never hold data
    ok(cfg.access.groupPrefix === 'al-holding-' && cfg.access.groups.length === 0 && cfg.access.adminGroups.join() === 'al-admins'
      && holdingGroupsOf(['All-Staff', 'activity-log-users', 'al-holding-alpha', 'al-admins'], cfg).join() === 'al-holding-alpha'
      && isAdminUser(['al-admins'], cfg) && !isAdminUser(['al-holding-alpha', 'All-Staff'], cfg), `${r}: security groups: al-holding-* hold data, al-admins administer, All-Staff ignored`);
  }
  const es = find(docs, 'ExternalSecret').text;
  ok(SECRETS.every((k) => es.includes(`secretKey: ${k}`)) && (es.match(/secretKey: /g) ?? []).length === SECRETS.length && (es.match(new RegExp(`key: activity-log/${r}/`, 'g')) ?? []).length === SECRETS.length
    && /kind: ClusterSecretStore/.test(es), `${r}: ExternalSecret pulls the ${SECRETS.length} secrets from this region's paths`);
  ok((es.match(new RegExp(`key: activity-log/${r}/objectstorage\\n\\s+property: (access_key_id|secret_access_key)`, 'g')) ?? []).length === 2, `${r}: S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY come from activity-log/${r}/objectstorage`);
  ok(new RegExp(`key: activity-log/${r}/vbkeys\\n\\s+property: master_keys\\n\\s+secretKey: VB_MASTER_KEYS`).test(es), `${r}: VB_MASTER_KEYS comes from activity-log/${r}/vbkeys`);
  ok(new RegExp(`key: activity-log/${r}/training\\n\\s+property: pseudonym_key\\n\\s+secretKey: TRAINING_PSEUDONYM_KEY`).test(es), `${r}: TRAINING_PSEUDONYM_KEY comes from activity-log/${r}/training`);

  const ss = find(docs, 'StatefulSet', 'activity-log').text;
  for (const [want, label] of [['replicas: 1', 'one replica (SQLite)'], ['runAsNonRoot: true', 'runAsNonRoot'], ['allowPrivilegeEscalation: false', 'no privilege escalation'],
    ['readOnlyRootFilesystem: true', 'read-only root filesystem'], ['- ALL', 'capabilities drop ALL'], ['type: RuntimeDefault', 'seccomp RuntimeDefault'],
    ['automountServiceAccountToken: false', 'no service account token'], ['name: harbor-pull-secret', 'Harbor pull secret'], ['terminationGracePeriodSeconds: 30', 'grace 30 s'],
    ['path: /healthz', 'liveness /healthz'], ['path: /readyz', 'readiness /readyz'], ['containerPort: 8080', 'port 8080'], ['name: http-web', 'named port http-web'],
    ['- ReadWriteOnce', 'RWO volume'], ['mountPath: /tmp', '/tmp emptyDir'], ['mountPath: /etc/ssl/certs/corp-ca.crt', 'CA bundle mount'], ['value: /etc/ssl/certs/corp-ca.crt', 'NODE_EXTRA_CA_CERTS'],
    ['- sleep', 'preStop sleep'], [`app.kubernetes.io/region: ${r}`, 'region label']]) ok(ss.includes(want), `${r}: StatefulSet ${label}`);
  const vct = ss.slice(ss.indexOf('volumeClaimTemplates:'));
  ok(/^ {6}storageClassName: ceph-rbd-encrypted$/m.test(vct) && (ss.match(/storageClassName:/g) ?? []).length === 1, `${r}: the data volume uses the encrypted ceph-csi RBD StorageClass placeholder`);
  ok(/encrypted: "true"/.test(read(`deploy/k8s/overlays/${r}/storage-patch.yaml`)) && /KMS/.test(read(`deploy/k8s/overlays/${r}/storage-patch.yaml`)), `${r}: storage-patch.yaml documents encrypted: "true" + KMS for that StorageClass`);
  ok(!/runAsUser|runAsGroup|fsGroup|privileged: true|hostPath|hostNetwork|hostPID/.test(ss), `${r}: StatefulSet fits OpenShift restricted-v2 (no fixed UID/GID/fsGroup, no host access)`);
  ok(/image: harbor\.corp\.internal\/activity-log\/activity-log-web(:[\w.-]+)?(@sha256:[a-f0-9]{64})?$/m.test(ss) && !/:latest\b/.test(ss), `${r}: image from Harbor, never :latest`);
  ok(/selector:\n {4}matchLabels:\n {6}app\.kubernetes\.io\/name: activity-log\n {2}\S/.test(ss), `${r}: selector stays app.kubernetes.io/name only (immutable, no region label)`);
  const grace = Number(ss.match(/terminationGracePeriodSeconds: (\d+)/)?.[1]), pre = Number(ss.match(/- sleep\n\s+- "?(\d+)"?/)?.[1]);
  ok(pre + (cfg?.shutdownGraceMs ?? 0) / 1000 < grace, `${r}: preStop ${pre}s + app drain ${(cfg?.shutdownGraceMs ?? 0) / 1000}s < terminationGracePeriodSeconds ${grace}s`);

  const svc = find(docs, 'Service', 'activity-log').text;
  ok(/name: http-web\n\s+port: 80\n/.test(svc) && /targetPort: http-web/.test(svc), `${r}: Service http-web 80 → 8080`);
  ok(/mode: STRICT/.test(find(docs, 'PeerAuthentication').text), `${r}: PeerAuthentication STRICT`);
  const ap = find(docs, 'AuthorizationPolicy').text;
  ok(/action: ALLOW/.test(ap) && /cluster\.local\/ns\/istio-ingress\/sa\/istio-ingressgateway/.test(ap) && /\/healthz/.test(ap), `${r}: AuthorizationPolicy allows only the ingress gateway (+ probes)`);
  const vs = find(docs, 'VirtualService').text;
  ok(vs.includes(`- activity-${r}.corp.internal`) && /istio-ingress\/activity-log-gateway/.test(vs) && /host: activity-log\.activity-log\.svc\.cluster\.local/.test(vs), `${r}: VirtualService host is the region's AL_HOSTS`);
  const dr = find(docs, 'DestinationRule').text;
  ok(/mode: ISTIO_MUTUAL/.test(dr) && /connectionPool:/.test(dr) && /outlierDetection:/.test(dr), `${r}: DestinationRule ISTIO_MUTUAL + circuit breaking`);
  const np = docs.filter((d) => d.kind === 'NetworkPolicy');
  ok(np.some((d) => d.name === 'default-deny-all' && /podSelector: \{\}/.test(d.text) && /- Ingress/.test(d.text) && /- Egress/.test(d.text)), `${r}: default-deny NetworkPolicy`);
  const cidrs = np.flatMap((d) => [...d.text.matchAll(/cidr: (\S+)/g)].map((m) => m[1]));
  ok(cidrs.length === 3 && !cidrs.includes('192.0.2.10/32') && !cidrs.includes('192.0.2.20/32') && !cidrs.includes('192.0.2.30/32'), `${r}: egress CIDRs are the region's (${cidrs.join(', ')})`);
  const osp = find(docs, 'NetworkPolicy', 'activity-log-egress-objectstorage')?.text ?? '';
  ok(osp.includes(`cidr: ${S3_CIDR[r]}`) && (osp.match(/port: /g) ?? []).length === 1 && /protocol: TCP\n\s+port: 443|port: 443/.test(osp) && /- Egress/.test(osp),
    `${r}: Object Storage egress is HTTPS (443) only, to ${S3_CIDR[r]}`);
  ok(/port: 8080/.test(find(docs, 'NetworkPolicy', 'activity-log-ingress').text) && /istio: ingressgateway/.test(find(docs, 'NetworkPolicy', 'activity-log-ingress').text), `${r}: ingress only from the Istio gateway to 8080`);
  ok(/maxUnavailable: 1/.test(find(docs, 'PodDisruptionBudget').text), `${r}: PDB present (doesn't block node drains)`);
}
if (Object.keys(rendered).length === 3) {
  const strip = (y, r) => y.replaceAll(OCI_REGION[r], 'OCI').replaceAll(r, 'R').replace(/192\.0\.2\.\d+\/32/g, 'CIDR');
  ok(strip(rendered.east, 'east') === strip(rendered.central, 'central') && strip(rendered.east, 'east') === strip(rendered.west, 'west'),
    'regions differ only in region names (incl. S3 endpoint and bucket), OCI region identifiers and egress CIDRs');
  ok(new Set(Object.values(S3_CIDR)).size === 3, 'each region has its own Object Storage egress CIDR');
}

// ---------------------------------------------------------------- VKS component + OpenShift Route (temporary kustomizations)
if (hasKustomize) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'al-deploy-'));
  try {
    const rel = (p) => path.relative(tmp, path.join(ROOT, p)).split(path.sep).join('/');   // kustomize refuses absolute paths
    const overlay = rel('deploy/k8s/overlays/east');
    fs.writeFileSync(path.join(tmp, 'kustomization.yaml'), `resources:\n  - ${overlay}\ncomponents:\n  - ${rel('deploy/k8s/components/vks')}\n`);
    let out = kbuild(tmp);
    const ss = out.status === 0 ? find(docsOf(out.stdout), 'StatefulSet').text : '';
    ok(out.status === 0 && /runAsUser: 1001/.test(ss) && /fsGroup: 1001/.test(ss) && /runAsNonRoot: true/.test(ss), `VKS component: UID/GID/fsGroup 1001 for PSA restricted${out.status ? `: ${out.stderr}` : ''}`);
    fs.writeFileSync(path.join(tmp, 'kustomization.yaml'), `resources:\n  - ${overlay}\n  - ${overlay}/openshift-route.yaml\n`);
    out = kbuild(tmp, ['--load-restrictor', 'LoadRestrictionsNone']);
    const route = out.status === 0 ? find(docsOf(out.stdout), 'Route') : null;
    ok(route?.apiVersion === 'route.openshift.io/v1' && route.namespace === 'istio-ingress' && /host: activity-east\.corp\.internal/.test(route.text) && /termination: reencrypt/.test(route.text)
      && /name: istio-ingressgateway/.test(route.text), `OpenShift Route (optional): reencrypt to the Istio gateway, not the pod${out.status ? `: ${out.stderr}` : ''}`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
} else skip('kustomize not installed: VKS component and OpenShift Route renders skipped');

// ====================================================================== GitOps
{
  const as = read('deploy/gitops/argocd/applicationset.yaml');
  ok(/^apiVersion: argoproj\.io\/v1alpha1\nkind: ApplicationSet$/m.test(as) && /- list:/.test(as) && REGIONS.every((r) => as.includes(`- region: ${r}`)), 'Argo CD: ApplicationSet with a list generator for east, central, west');
  ok(as.includes("path: 'deploy/k8s/overlays/{{.region}}'") && REGIONS.every((r) => fs.existsSync(path.join(ROOT, 'deploy/k8s/overlays', r, 'kustomization.yaml'))), 'Argo CD: path template matches the overlays');
  ok(/selfHeal: true/.test(as) && /prune: true/.test(as) && /clusterResourceWhitelist: \[\]/.test(as), 'Argo CD: automated sync; AppProject allows namespaced objects only');
  const gr = read('deploy/gitops/flux/gitrepository.yaml'), ks = read('deploy/gitops/flux/kustomizations.yaml');
  ok(/^apiVersion: source\.toolkit\.fluxcd\.io\/v1\nkind: GitRepository$/m.test(gr), 'Flux: GitRepository source.toolkit.fluxcd.io/v1');
  const kdocs = docsOf(ks);
  ok(kdocs.length === 3 && kdocs.every((d) => d.apiVersion === 'kustomize.toolkit.fluxcd.io/v1' && d.kind === 'Kustomization')
    && REGIONS.every((r) => ks.includes(`path: ./deploy/k8s/overlays/${r}`)), 'Flux: one kustomize.toolkit.fluxcd.io/v1 Kustomization per region');
}

// ====================================================================== GitLab CI
{
  const ci = read('.gitlab-ci.yml');
  ok(!ci.includes('\t'), 'CI: no tab characters');
  const stages = ci.match(/^stages: \[(.+)\]$/m)?.[1].split(',').map((s) => s.trim());
  ok(JSON.stringify(stages) === '["lint","test","security","build","deploy"]', `CI: stages lint, test, security, build, deploy (${stages})`);
  const jobs = new Map();
  let cur = null;
  for (const line of ci.split('\n')) {
    const top = line.match(/^([A-Za-z0-9_.:-]+):\s*$/);
    if (top) { cur = top[1]; jobs.set(cur, []); continue; }
    if (/^\S/.test(line)) cur = null;
    if (cur) jobs.get(cur).push(line);
  }
  const real = [...jobs.keys()].filter((k) => !k.startsWith('.') && !['workflow', 'variables', 'default'].includes(k));
  const badStage = real.filter((j) => { const s = jobs.get(j).join('\n').match(/^ {2}stage: (\S+)/m)?.[1]; return s && !stages.includes(s); });
  ok(real.length >= 14 && !badStage.length, `CI: ${real.length} jobs, every stage is declared${badStage.length ? ` (bad: ${badStage})` : ''}`);
  const needs = real.flatMap((j) => (jobs.get(j).join('\n').match(/^ {2}needs: \[(.*)\]$/m)?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((n) => [j, n]));
  const unknown = needs.filter(([, n]) => !jobs.has(n));
  ok(needs.length >= 8 && !unknown.length, `CI: every "needs" names a job${unknown.length ? ` (${unknown.map((x) => x.join('→'))})` : ''}`);
  const extendsBad = real.filter((j) => { const e = jobs.get(j).join('\n').match(/^ {2}extends: (\S+)/m)?.[1]; return e && !jobs.has(e); });
  ok(!extendsBad.length, 'CI: every "extends" exists');
  const code = ci.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  ok(!/docker\.io|registry\.gitlab\.com|ghcr\.io|quay\.io|mcr\.microsoft\.com|registry\.npmjs\.org|pypi\.org|api\.openai\.com/.test(code), 'CI: no public registries or SaaS AI outside comments');
  const images = [...code.matchAll(/^ {2}[A-Z0-9_]+_IMAGE: (\S+)/gm)].map((m) => m[1]);
  ok(images.length >= 6 && images.every((i) => i.startsWith('${HARBOR_REGISTRY}/')) && /SECURE_ANALYZERS_PREFIX: \$\{HARBOR_REGISTRY\}\//.test(code) && /TRIVY_DB_REPOSITORY: \$\{HARBOR_REGISTRY\}\//.test(code),
    `CI: all ${images.length} tool images, GitLab analyzers and Trivy DBs come from Harbor`);
  ok(/ARTIFACTORY_NPM_URL/.test(code) && /_authToken=\\\$\{ARTIFACTORY_NPM_TOKEN\}/.test(code) && /npm ci/.test(code), 'CI: npm through Artifactory, token referenced (never written to .npmrc)');
  ok(/^ {4}- node test\/run\.mjs --only unit\b/m.test(code) && /^ {4}- node test\/run\.mjs --only browser\b/m.test(code), 'CI: build guards + unit suites (run.mjs --only unit), browser + web UI regression suites (run.mjs --only browser) run');
  // Every suite test/run.mjs registers must run in some CI job: named directly (`node test/...mjs`) or through
  // the runner group the job calls (`node test/run.mjs [--only <group>]`). Each top-level `if (<cond>) { ... }`
  // block of run.mjs is a group of suites; its condition (an expression over `only`) says which --only runs it.
  {
    const runner = read('test/run.mjs');
    const aliases = Object.fromEntries([...(runner.match(/\(\{([^}]*)\}\)\[args/)?.[1] ?? '').matchAll(/(\w+): '(\w+)'/g)].map((m) => [m[1], m[2]]));
    const always = { cond: 'true', files: [] }, blocks = [always];      // { cond, files }; suites outside any if run always
    let open = null;
    for (const line of runner.split('\n')) {
      if (/^\S/.test(line)) {
        const head = line.match(/^if \((.+?)\) (?:\{|await suite\()/);
        open = head ? { cond: head[1], files: [] } : null;
        if (open) blocks.push(open);
      }
      for (const m of line.matchAll(/'(test\/(?:unit|ui)\/[\w-]+\.mjs)'/g)) (open ?? always).files.push(m[1]);
    }
    const safe = blocks.every((b) => /^[\w\s!=&|'().,[\]]+$/.test(b.cond));     // plain comparisons over `only`, nothing else
    const runsFor = (group) => blocks.filter((b) => safe && new Function('only', `return (${b.cond});`)(group)).flatMap((b) => b.files);
    const registered = [...new Set(blocks.flatMap((b) => b.files))];
    const reach = new Set();
    for (const m of code.matchAll(/^\s*- node (test\/[\w/-]+\.mjs)(.*)$/gm)) {
      if (m[1] !== 'test/run.mjs') { reach.add(m[1]); continue; }
      const g = m[2].match(/--only (\w+)/)?.[1];
      for (const f of runsFor(g ? aliases[g] ?? g : null)) reach.add(f);
    }
    const unreached = registered.filter((f) => !reach.has(f));
    ok(safe && registered.length >= 19 && !unreached.length,
      `CI: every suite test/run.mjs registers (${registered.length}) runs in a CI job${unreached.length ? ` (not run: ${unreached.join(', ')})` : ''}`);
  }
  ok(/template: Jobs\/SAST\.gitlab-ci\.yml/.test(code) && /template: Jobs\/Secret-Detection\.gitlab-ci\.yml/.test(code) && /trivy fs/.test(code) && /trivy image --input image\.tar --exit-code 1/.test(code), 'CI: SAST, secret detection, Trivy filesystem + image CVE gate');
  ok(/\/kaniko\/executor/.test(code) && /--no-push/.test(code) && /crane push image\.tar/.test(code) && /\$\{CI_COMMIT_SHORT_SHA\}/.test(code) && /immutable/.test(code), 'CI: Kaniko build, scan before push, immutable short-SHA tag');
  ok(REGIONS.every((r) => code.includes(`deploy:${r}:`) && code.includes(`REGION: ${r}`)) && /kustomize edit set image/.test(code) && /@\$\{IMAGE_DIGEST\}/.test(code) && /\[skip ci\]/.test(code), 'CI: GitOps bump per region pins tag@digest');
}

// ====================================================================== templates + docs
{
  const env = read('.env.example');
  ok(!env.split('\n').some((l) => /^[A-Z_]+=\S*\s+#/.test(l)), '.env.example: no inline comments (docker --env-file reads them as values)');
  const vars = Object.fromEntries(env.split('\n').map((l) => l.match(/^([A-Z][A-Z0-9_]*)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
  const secretKeys = Object.keys(vars).filter((k) => /SECRET|PASSWORD|API_KEY|TOKEN|PSEUDONYM_KEY|MASTER_KEYS/.test(k));
  ok(secretKeys.length >= 4 && secretKeys.every((k) => vars[k] === ''), `.env.example: secret variables are empty (${secretKeys.join(', ')})`);
  const known = [...new Set([...read('web/config.mjs').matchAll(/\b((?:AL|OIDC|AI|S3|VB|RETENTION|SECURITY|TRAINING)_[A-Z_]+|REGION|LOG_LEVEL)\b/g)].map((m) => m[1]))].filter((k) => !['AL_HOSTS_', 'AI_DEFAULTS', 'S3_PROVIDER_NAMES', 'S3_PROVIDERS', 'S3_REQUIRED'].includes(k));
  const missing = known.filter((k) => !(k in vars));
  ok(!missing.length, `.env.example documents every setting web/config.mjs reads${missing.length ? ` (missing ${missing})` : ''}`);
  let envErr = null; try { loadConfig(vars); } catch (e) { envErr = e; }
  ok(!envErr, `.env.example as-is starts the server locally${envErr ? `: ${envErr.message}` : ''}`);
  const npmrc = read('.npmrc.example');
  ok(/_authToken=\$\{ARTIFACTORY_NPM_TOKEN\}/.test(npmrc) && /registry=https:\/\/artifactory\./.test(npmrc) && /ignore-scripts=true/.test(npmrc), '.npmrc.example: Artifactory registry, token from the environment, no install scripts');
  ok(/^\.npmrc$/m.test(read('.gitignore')) && /^\.env$/m.test(read('.gitignore')), '.gitignore keeps .npmrc and .env out of git');
  const pkg = JSON.parse(read('package.json'));
  ok(!['dependencies', 'optionalDependencies', 'peerDependencies'].some((k) => pkg[k] && Object.keys(pkg[k]).length), 'package.json: zero runtime dependencies');

  const agents = read('AGENTS.md');
  ok(['PARITY.md', 'Zero runtime npm dependencies', 'Harbor', 'Artifactory', 'restricted-v2', 'VKS', 'PingIdentity', 'STRICT', 'east,central,west', 'kustomize build deploy/k8s/overlays/west', 'node test/unit/deploy-manifests.mjs']
    .every((s) => agents.includes(s)), 'AGENTS.md covers parity, dependencies, egress, platform, sign-in, mesh, regions and verification commands');
  const jira = read('docs/jira-onboarding.md');
  const stories = [...jira.matchAll(/^## (AL-\d) — /gm)].map((m) => m[1]);
  ok(/^## Epic — /m.test(jira) && stories.length === 8 && (jira.match(/\*\*Acceptance criteria\*\*/g) ?? []).length === 8, `Jira pack: 1 epic + 8 stories with acceptance criteria (${stories.join(', ')})`);
  ok(['Harbor', 'Artifactory', 'PingIdentity', 'post_logout'.replace('_', '-').length && 'Post-logout redirect URI', 'restricted-v2', 'ExternalSecret', 'Gateway', 'LiteLLM', 'virtual key', 'Argo CD', 'Flux', 'sign-off'].every((s) => jira.includes(s)),
    'Jira pack covers Harbor, Artifactory, PingIdentity, namespaces/SCC/ExternalSecrets, Istio, LiteLLM, CI + GitOps, sign-off');
}

console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exitCode = failed ? 1 : 0;
