// A local mock of an S3-compatible object store (Oracle Object Storage's S3 Compatibility API or Ceph RGW) for tests.
// It verifies every AWS SigV4 signature itself (independently of web/s3-store.mjs's signer), requires a real
// x-amz-content-sha256, requires every x-amz-meta-* header to be signed and refuses x-amz-tagging like Oracle does.
//   const mock = await startMockS3({ accessKey, secretKey, bucket, pageSize, provider: 'oracle' | 'ceph' });
//   mock.objects (key -> { body, contentType, meta, mtime }), mock.log (every request), mock.faults (statuses to answer next)
//   mock.hooks.before = async (entry) => status | undefined: called for every request before anything else (after it is
//   logged); it may wait (hold a start-up listing) or answer with an error status (fail every DELETE, say). null = none.
// ListObjectsV2 honours prefix, continuation-token and delimiter (CommonPrefixes count towards a page, as on S3).
// mtime (ms) is set on PUT and answered as <LastModified> in listings; tests may change it to back- or forward-date an object.
// provider 'oracle' answers user metadata as opc-meta-* (as OCI does); 'ceph' answers x-amz-meta-* (as RGW does).
import http from 'node:http';
import crypto from 'node:crypto';

const strictEnc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function startMockS3({ accessKey, secretKey, bucket, pageSize = 2, provider = 'oracle' }) {
  const objects = new Map();                       // key -> { body, contentType, meta, mtime }
  const log = [];                                  // { method, path, query, status, signed, region, meta }
  const faults = [];                               // statuses to answer next, before checking anything
  const hooks = { before: null };                  // async (entry) => status | undefined
  const xmlErr = (res, status, code) => { res.writeHead(status, { 'content-type': 'application/xml' }); res.end(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`); return status; };
  const verify = (req, body) => {
    if (req.headers['x-amz-tagging'] !== undefined) return 'NotImplemented';                 // Oracle: no object tagging
    const m = /^AWS4-HMAC-SHA256 Credential=([^/,\s]+)\/(\d{8})\/([A-Za-z0-9_-]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(req.headers.authorization ?? '');
    if (!m) return 'AccessDenied';
    const [, ak, day, region, signedList, sig] = m;
    if (ak !== accessKey) return 'InvalidAccessKeyId';
    const date = req.headers['x-amz-date'] ?? '';
    if (!/^\d{8}T\d{6}Z$/.test(date) || date.slice(0, 8) !== day) return 'AccessDenied';
    const t = Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`);
    if (Math.abs(Date.now() - t) > 15 * 60_000) return 'RequestTimeTooSkewed';
    const hash = req.headers['x-amz-content-sha256'] ?? '';
    if (!/^[0-9a-f]{64}$/.test(hash)) return 'InvalidRequest';                               // never UNSIGNED-PAYLOAD
    if (crypto.createHash('sha256').update(body).digest('hex') !== hash) return 'XAmzContentSHA256Mismatch';
    const signed = signedList.split(';');
    if (signed.join(';') !== [...signed].sort().join(';')) return 'AccessDenied';
    for (const need of ['host', 'x-amz-date', 'x-amz-content-sha256']) if (!signed.includes(need)) return 'AccessDenied';
    for (const h of Object.keys(req.headers)) if (h.startsWith('x-amz-') && !signed.includes(h)) return 'SignatureDoesNotMatch';   // OCI: unsigned meta = 403
    const [rawPath, rawQuery = ''] = req.url.split('?');
    const rePath = rawPath.split('/').map((seg) => strictEnc(decodeURIComponent(seg))).join('/');
    if (rePath !== rawPath) return 'InvalidURI';                                             // strictly RFC 3986 encoded
    const query = rawQuery ? rawQuery.split('&').map((p) => p.split('=')).map(([k, v = '']) => [strictEnc(decodeURIComponent(k)), strictEnc(decodeURIComponent(v))])
      .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&') : '';
    const headerLines = signed.map((h) => `${h}:${String(req.headers[h] ?? '').trim().replace(/\s+/g, ' ')}\n`).join('');
    const canonical = [req.method, rawPath, query, headerLines, signedList, hash].join('\n');
    const scope = `${day}/${region}/s3/aws4_request`;
    const sts = ['AWS4-HMAC-SHA256', date, scope, crypto.createHash('sha256').update(canonical).digest('hex')].join('\n');
    let k = crypto.createHmac('sha256', `AWS4${secretKey}`).update(day).digest();
    for (const part of [region, 's3', 'aws4_request']) k = crypto.createHmac('sha256', k).update(part).digest();
    const expect = crypto.createHmac('sha256', k).update(sts).digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(sig))) return 'SignatureDoesNotMatch';
    return { signed, region };
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const entry = { method: req.method, path: req.url.split('?')[0], query: new URLSearchParams(req.url.split('?')[1] ?? ''), headers: req.headers };
      log.push(entry);
      if (hooks.before) {
        const st = await hooks.before(entry);
        if (typeof st === 'number') { entry.status = xmlErr(res, st, st === 404 ? 'NoSuchKey' : st === 403 ? 'AccessDenied' : 'ServiceUnavailable'); return; }
      }
      if (faults.length) {
        const st = faults.shift();
        res.setHeader('retry-after', st === 429 ? '1' : '0');
        entry.status = xmlErr(res, st, st === 429 ? 'TooManyRequests' : 'ServiceUnavailable');
        return;
      }
      const v = verify(req, body);
      if (typeof v === 'string') { entry.status = xmlErr(res, v === 'NotImplemented' ? 501 : v === 'InvalidURI' || v === 'InvalidRequest' || v === 'XAmzContentSHA256Mismatch' ? 400 : 403, v); entry.code = v; return; }
      entry.signed = v.signed;
      entry.region = v.region;
      const parts = entry.path.split('/').slice(1).map(decodeURIComponent);
      if (parts[0] !== bucket) { entry.status = 404; res.writeHead(404); res.end(); return; }
      const key = parts.slice(1).join('/');
      if (!key) {
        if (req.method === 'HEAD') { entry.status = 200; res.writeHead(200); res.end(); return; }
        if (req.method === 'GET' && entry.query.get('list-type') === '2') {
          const pre = entry.query.get('prefix') ?? '', delim = entry.query.get('delimiter') ?? '';
          // keys, or (with a delimiter) the first-level folders they are in, each once, in key order
          const all = [];
          for (const x of [...objects.keys()].filter((k) => k.startsWith(pre)).sort()) {
            const cut = delim ? x.indexOf(delim, pre.length) : -1;
            const item = cut >= 0 ? { prefix: x.slice(0, cut + delim.length) } : { key: x };
            if (item.prefix && all.at(-1)?.prefix === item.prefix) continue;
            all.push(item);
          }
          const start = Number(entry.query.get('continuation-token')?.replace(/^tok-/, '') ?? 0);
          const page = all.slice(start, start + pageSize), more = start + pageSize < all.length;
          const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          res.writeHead(200, { 'content-type': 'application/xml' });
          res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><Prefix>${esc(pre)}</Prefix>${delim ? `<Delimiter>${esc(delim)}</Delimiter>` : ''}<KeyCount>${page.length}</KeyCount>`
            + page.map((it) => (it.prefix ? `<CommonPrefixes><Prefix>${esc(it.prefix)}</Prefix></CommonPrefixes>`
              : `<Contents><Key>${esc(it.key)}</Key><LastModified>${new Date(objects.get(it.key).mtime ?? Date.now()).toISOString()}</LastModified><Size>${objects.get(it.key).body.length}</Size></Contents>`)).join('')
            + `<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>tok-${start + pageSize}</NextContinuationToken>` : ''}</ListBucketResult>`);
          entry.status = 200;
          return;
        }
        entry.status = xmlErr(res, 400, 'InvalidRequest'); return;
      }
      if (req.method === 'PUT') {
        const meta = Object.fromEntries(Object.entries(req.headers).filter(([h]) => h.startsWith('x-amz-meta-')).map(([h, x]) => [h.slice(11), x]));
        entry.meta = meta;
        objects.set(key, { body, contentType: req.headers['content-type'] ?? '', meta, mtime: Date.now() });
        entry.status = 200; res.writeHead(200, { etag: '"x"' }); res.end(); return;
      }
      const obj = objects.get(key);
      if (req.method === 'GET') {
        if (!obj) { entry.status = xmlErr(res, 404, 'NoSuchKey'); return; }
        const h = { 'content-type': obj.contentType };
        const metaPrefix = provider === 'ceph' ? 'x-amz-meta-' : 'opc-meta-';                   // Oracle answers with opc-meta-*
        for (const [mk, mv] of Object.entries(obj.meta)) h[`${metaPrefix}${mk}`] = mv;
        entry.status = 200; res.writeHead(200, h); res.end(obj.body); return;
      }
      if (req.method === 'DELETE') { objects.delete(key); entry.status = 204; res.writeHead(204); res.end(); return; }
      entry.status = xmlErr(res, 405, 'MethodNotAllowed');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    endpoint: `http://127.0.0.1:${server.address().port}`, objects, log, faults, hooks, close: () => new Promise((r) => server.close(r)),
  })));
}
