import { Hono } from 'hono';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { authenticateApiKey, checkRateLimit, requireApiPermission } from '../middleware/api-auth.js';
import { scoped } from '../middleware/auth.js';
import { getSharedFolderId } from '../services/shared-folder.js';
import { selectAccount } from '../services/account-selector.js';
import * as drive from '../services/google-drive.js';

// S3 subset (path-style) di atas Shared Folder. Bucket = folder bersama,
// key = path di dalamnya. Cukup untuk rclone/s3fs/aws-cli lewat HTTPS Cloudflare.
const s3 = new Hono();
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const BUCKET = 'udrive';
const LIST_CAP = 1000;
const MAX_DEPTH = 20;
const MPU_DIR = join(import.meta.dir, '..', '..', 'data', 's3mpu');

const isFolder = (f) => (f.mimeType || f.mime) === FOLDER_MIME;
const etagOf = (v) => `"${v}"`;
const iso = (v) => new Date(v || 0).toISOString();

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const xml = (c, body, status = 200) => c.body(body, status, { 'Content-Type': 'application/xml; charset=utf-8' });

function s3Error(c, status, code, message, key = null) {
  return xml(
    c,
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${esc(message)}</Message>${key ? `<Key>${esc(key)}</Key>` : ''}</Error>`,
    status
  );
}

// ---------- auth ----------

// Klien S3 menandatangani permintaan (SigV4) dan mengirim access key di dalam
// header Credential atau query X-Amz-Credential. Kuncinya sendiri sudah dipakai
// sebagai "access key" UDrive; rahasianya bebas (nilai apa pun) karena kunci
// server hanya menyimpan hash, jadi tanda tangan tidak bisa diverifikasi.
// shortcut: SigV4 tidak diverifikasi — setara Bearer /api/v1, aman selama HTTPS.
function accessKey(c) {
  const auth = c.req.header('authorization') || '';
  const cred = auth.match(/Credential=([^,\s]+)/i);
  if (cred) return decodeURIComponent(cred[1]).split('/')[0];
  const bearer = auth.match(/^Bearer\s+(.+)$/i);
  if (bearer) return bearer[1].trim();
  const query = c.req.query('X-Amz-Credential');
  if (query) return decodeURIComponent(query).split('/')[0];
  return null;
}

function scopeUserFor(apiKey, userRow) {
  if (!apiKey.userId || !userRow) return null;
  if (userRow.role === 'master' && userRow.parent_id == null) return null;
  return { id: userRow.role === 'master' ? userRow.id : (userRow.parent_id ?? 1), role: 'master', parent_id: 1 };
}

s3.use('*', async (c, next) => {
  if (c.req.method === 'OPTIONS') return next();
  const db = c.get('db');

  const key = accessKey(c);
  if (!key || !key.startsWith('udrive_')) return s3Error(c, 403, 'AccessDenied', 'Missing or malformed credentials');

  const probe = new Request('http://s3.local/', { headers: { authorization: `Bearer ${key}` } });
  const apiKey = await authenticateApiKey(db, probe);
  if (!apiKey) return s3Error(c, 403, 'InvalidAccessKeyId', 'The access key does not exist or is disabled');

  const rate = await checkRateLimit(db, apiKey.keyHash, apiKey.rateLimit);
  if (!rate.allowed) {
    c.header('Retry-After', String(rate.resetIn));
    return s3Error(c, 429, 'SlowDown', 'Rate limit exceeded');
  }

  c.set('apiKey', apiKey);
  const keyUser = apiKey.userId
    ? await db.prepare('SELECT id, role, parent_id FROM users WHERE id = ?').bind(apiKey.userId).first()
    : null;
  c.set('scopeUser', scopeUserFor(apiKey, keyUser));
  await next();
});

// ---------- helpers ----------

function target(c) {
  let rest = c.req.path.replace(/^\/s3/, '');
  try { rest = decodeURIComponent(rest); } catch {}
  const segments = rest.split('/').filter(Boolean);
  const bucket = segments.shift() || null;
  const trailing = rest.endsWith('/');
  return { bucket, key: segments.join('/') + (trailing && segments.length ? '/' : '') };
}

async function rootCtx(c) {
  const db = c.get('db');
  const user = c.get('scopeUser');
  const rootId = await getSharedFolderId(db, user);
  const row = await db.prepare(scoped(user, 'SELECT id FROM accounts WHERE is_primary = 1')).first();
  if (!rootId || !row?.id) return null;
  return { env: c.env, db, user, rootId, accountId: row.id };
}

async function resolveKey(env, db, accountId, rootId, key) {
  const segments = key.split('/').filter(Boolean);
  if (segments.length > MAX_DEPTH) return null;
  let node = { id: rootId, name: '', mimeType: FOLDER_MIME };
  for (const seg of segments) {
    if (node.mimeType !== FOLDER_MIME) return null;
    const children = await drive.listFiles(env, db, accountId, node.id);
    const child = children.find((f) => f.name === seg);
    if (!child) return null;
    node = child;
  }
  return node;
}

// mkdir -p: buat folder yang hilang sekaligus, seperti perilaku klien S3.
async function ensureFolder(env, db, accountId, rootId, segments) {
  let folderId = rootId;
  for (const seg of segments.slice(0, MAX_DEPTH)) {
    const children = await drive.listFiles(env, db, accountId, folderId);
    const found = children.find((f) => f.name === seg && isFolder(f));
    if (found) { folderId = found.id; continue; }
    const created = await drive.createFolder(env, db, accountId, folderId, seg);
    folderId = created.id;
  }
  return { id: folderId };
}

// Sama seperti WebDAV: primary & pemilik Shared Folder hanya membuat folder,
// jadi file baru dipilihkan akun beruang lega yang bisa menulis ke folder itu.
async function pickUploadAccount(env, db, user, rootId, size) {
  const tried = [];
  for (let i = 0; i < 3; i++) {
    const account = await selectAccount(env, db, size, user, tried);
    if (!account) return null;
    if (await drive.ensureAccountFolderAccess(env, db, account.id, rootId, user)) return account;
    tried.push(account.id);
  }
  return null;
}

function storeQuota(db, accountId, bytes) {
  return db.prepare("UPDATE accounts SET storage_used = storage_used + ?, updated_at = datetime('now') WHERE id = ?")
    .bind(bytes, accountId).run();
}

// Siapkan tujuan unggah: folder induk dibuat, objek lama dibuang, akun beruang
// lega dipilih. Dipakai jalur PUT tunggal maupun Complete multipart.
async function prepareObject(c, key, size) {
  const ctx = await rootCtx(c);
  if (!ctx) return { error: s3Error(c, 500, 'InternalError', 'Shared folder not configured') };
  const { env, db, user, rootId, accountId } = ctx;
  const segments = key.split('/').filter(Boolean);
  const name = segments.pop();
  if (!name) return { error: s3Error(c, 400, 'InvalidRequest', 'Object key required') };

  const parent = await ensureFolder(env, db, accountId, rootId, segments);
  const existing = await resolveKey(env, db, accountId, rootId, key);
  const account = await pickUploadAccount(env, db, user, rootId, size);
  if (!account) return { error: s3Error(c, 507, 'InsufficientStorage', 'No account with free space') };

  // Drive tidak punya overwrite in-place di helper ini: buang dulu lalu unggah.
  if (existing && !isFolder(existing)) await drive.deleteFile(env, db, accountId, existing.id);
  return { env, db, name, parent, account };
}

async function recordObject(db, accountId, id, size) {
  await storeQuota(db, accountId, size);
  await db.prepare('INSERT OR REPLACE INTO file_owners (file_id, account_id) VALUES (?, ?)')
    .bind(id, accountId).run();
}

async function storeObject(c, key, buffer, contentType) {
  const target = await prepareObject(c, key, buffer.byteLength);
  if (target.error) return target;
  const { env, db, name, parent, account } = target;

  const result = await drive.uploadFile(env, db, account.id, parent.id, buffer, {
    name,
    type: contentType || 'application/octet-stream',
  });
  await recordObject(db, account.id, result.id, buffer.byteLength);

  return { id: result.id, etag: etagOf(createHash('md5').update(buffer).digest('hex')) };
}

function objectHeaders(node) {
  const headers = {
    'Content-Type': node.mimeType || 'application/octet-stream',
    'ETag': etagOf(node.id),
    'Accept-Ranges': 'bytes',
  };
  if (node.size != null) headers['Content-Length'] = String(node.size);
  if (node.modifiedTime) headers['Last-Modified'] = new Date(node.modifiedTime).toUTCString();
  return headers;
}

// ---------- bucket-level ----------

function listBuckets(c, bucket) {
  if (bucket && bucket !== BUCKET) return s3Error(c, 404, 'NoSuchBucket', `Bucket ${bucket} does not exist. Use "${BUCKET}".`);
  if (c.req.query('location')) {
    return xml(c, '<?xml version="1.0" encoding="UTF-8"?><LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/">auto</LocationConstraint>');
  }
  return xml(
    c,
    `<?xml version="1.0" encoding="UTF-8"?><ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Owner><ID>udrive</ID><DisplayName>udrive</DisplayName></Owner><Buckets><Bucket><Name>${BUCKET}</Name><CreationDate>${iso(Date.now())}</CreationDate></Bucket></Buckets></ListAllMyBucketsResult>`
  );
}

async function listObjects(c, bucket) {
  if (bucket !== BUCKET) return s3Error(c, 404, 'NoSuchBucket', `Bucket ${bucket} does not exist. Use "${BUCKET}".`);
  const ctx = await rootCtx(c);
  if (!ctx) return s3Error(c, 500, 'InternalError', 'Shared folder not configured');
  const { env, db, accountId, rootId } = ctx;

  const prefix = c.req.query('prefix') || '';
  const delimiter = c.req.query('delimiter') || '';
  const maxKeys = Math.min(parseInt(c.req.query('max-keys') || '1000', 10) || 1000, LIST_CAP);

  // Batas kedalaman + visited: Drive bisa mengembalikan folder yang saling
  // menunjuk (atau listing rusak), tanpa ini penelusuran tak pernah berhenti.
  const found = [];
  const visited = new Set();
  let nodes = 0;
  const walk = async (folderId, rel, depth) => {
    if (found.length >= LIST_CAP || depth > MAX_DEPTH || visited.has(folderId)) return;
    visited.add(folderId);
    const children = await drive.listFiles(env, db, accountId, folderId);
    for (const child of children) {
      if (found.length >= LIST_CAP || ++nodes > LIST_CAP * 2) return;
      const path = rel ? `${rel}/${child.name}` : child.name;
      // Hanya cabang yang mungkin cocok dengan prefix yang ditelusuri.
      if (!path.startsWith(prefix) && !prefix.startsWith(`${path}/`)) continue;
      const folder = isFolder(child);
      if (!folder && path.startsWith(prefix)) found.push({ path, node: child, folder: false });
      if (folder) await walk(child.id, path, depth + 1);
    }
  };
  await walk(rootId, '', 0);

  const contents = [];
  const prefixes = [];
  for (const item of found) {
    if (item.folder) continue;
    if (delimiter) {
      const rest = item.path.slice(prefix.length);
      const cut = rest.indexOf(delimiter);
      if (cut >= 0) {
        const common = prefix + rest.slice(0, cut + delimiter.length);
        if (!prefixes.includes(common)) prefixes.push(common);
        continue;
      }
    }
    contents.push({ path: item.path, node: item.node });
  }
  prefixes.sort();
  contents.sort((a, b) => (a.path < b.path ? -1 : 1));

  const truncated = contents.length + prefixes.length > maxKeys;
  contents.length = Math.min(contents.length, maxKeys);
  prefixes.length = Math.min(prefixes.length, maxKeys - contents.length);

  const isV2 = c.req.query('list-type') === '2';
  const body = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
<Name>${BUCKET}</Name><Prefix>${esc(prefix)}</Prefix>${delimiter ? `<Delimiter>${esc(delimiter)}</Delimiter>` : ''}<MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${isV2 ? `<KeyCount>${contents.length + prefixes.length}</KeyCount>` : ''}
${contents.map(({ path, node }) => `<Contents><Key>${esc(path)}</Key><LastModified>${iso(node.modifiedTime)}</LastModified><ETag>${etagOf(node.id)}</ETag><Size>${node.size || 0}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('')}
${prefixes.map((p) => `<CommonPrefixes><Prefix>${esc(p)}</Prefix></CommonPrefixes>`).join('')}
</ListBucketResult>`;
  return xml(c, body);
}

s3.get('/*', async (c) => {
  const { bucket, key } = target(c);
  if (!bucket) return listBuckets(c, null);
  if (!key) return listObjects(c, bucket);
  return getObject(c, key);
});

s3.on('HEAD', '/*', async (c) => {
  const { bucket, key } = target(c);
  if (!bucket || bucket !== BUCKET) return c.body(null, 404);
  if (!key) return c.body(null, 200, { 'x-amz-bucket-region': 'auto' });

  const err = requireApiPermission(c.get('apiKey'), 'api:files:read');
  if (err) return c.body(null, 403);
  const ctx = await rootCtx(c);
  if (!ctx) return c.body(null, 500);
  const node = await resolveKey(c.env, ctx.db, ctx.accountId, ctx.rootId, key);
  if (!node || isFolder(node)) return c.body(null, 404);
  return c.body(null, 200, objectHeaders(node));
});

s3.put('/*', async (c) => {
  const { bucket, key } = target(c);
  if (!bucket || bucket !== BUCKET) return s3Error(c, 404, 'NoSuchBucket', `Bucket ${bucket} does not exist. Use "${BUCKET}".`);

  if (!key) {
    const err = requireApiPermission(c.get('apiKey'), 'api:files:write');
    if (err) return s3Error(c, 403, 'AccessDenied', err.error);
    return c.body(null, 200); // CreateBucket: bucket tunggal, tidak ada yang dibuat
  }

  // Bagian dari multipart upload
  if (c.req.query('uploadId')) return uploadPart(c, key);
  if (key.endsWith('/')) return createFolderKey(c, key);
  return putObject(c, key);
});

s3.delete('/*', async (c) => {
  const { bucket, key } = target(c);
  if (!bucket || bucket !== BUCKET) return s3Error(c, 404, 'NoSuchBucket', `Bucket ${bucket} does not exist. Use "${BUCKET}".`);
  if (!key) {
    const err = requireApiPermission(c.get('apiKey'), 'api:files:write');
    if (err) return s3Error(c, 403, 'AccessDenied', err.error);
    return c.body(null, 204); // DeleteBucket: no-op
  }
  if (c.req.query('uploadId')) return abortMultipart(c, key);
  return deleteObject(c, key);
});

// ---------- object-level ----------

async function getObject(c, key) {
  const err = requireApiPermission(c.get('apiKey'), 'api:files:download');
  if (err) return s3Error(c, 403, 'AccessDenied', err.error);

  const ctx = await rootCtx(c);
  if (!ctx) return s3Error(c, 500, 'InternalError', 'Shared folder not configured');
  const { env, db, accountId, rootId } = ctx;

  const node = await resolveKey(env, db, accountId, rootId, key);
  if (!node || isFolder(node)) return s3Error(c, 404, 'NoSuchKey', 'The specified key does not exist.', key);

  const range = c.req.header('Range');
  if (!range) {
    const file = await drive.downloadFile(env, db, accountId, node.id);
    return new Response(file.body, { status: 200, headers: objectHeaders(node) });
  }

  const part = await drive.downloadFileRange(env, db, accountId, node.id, range, { size: node.size, mimeType: node.mimeType });
  const headers = objectHeaders(node);
  const contentRange = part.headers.get('content-range');
  if (contentRange) headers['Content-Range'] = contentRange;
  if (part.headers.get('content-length')) headers['Content-Length'] = part.headers.get('content-length');
  return new Response(part.body, { status: part.status || 206, headers });
}

async function createFolderKey(c, key) {
  const err = requireApiPermission(c.get('apiKey'), 'api:files:write');
  if (err) return s3Error(c, 403, 'AccessDenied', err.error);
  const ctx = await rootCtx(c);
  if (!ctx) return s3Error(c, 500, 'InternalError', 'Shared folder not configured');
  const segments = key.split('/').filter(Boolean);
  await ensureFolder(ctx.env, ctx.db, ctx.accountId, ctx.rootId, segments);
  return c.body(null, 200);
}

async function putObject(c, key) {
  const err = requireApiPermission(c.get('apiKey'), 'api:files:upload');
  if (err) return s3Error(c, 403, 'AccessDenied', err.error);

  const buffer = Buffer.from(await c.req.arrayBuffer());
  const stored = await storeObject(c, key, buffer, c.req.header('content-type'));
  if (stored.error) return stored.error;
  return c.body(null, 200, { ETag: stored.etag });
}

async function deleteObject(c, key) {
  const err = requireApiPermission(c.get('apiKey'), 'api:files:write');
  if (err) return s3Error(c, 403, 'AccessDenied', err.error);

  const ctx = await rootCtx(c);
  if (!ctx) return s3Error(c, 500, 'InternalError', 'Shared folder not configured');
  const { env, db, accountId, rootId } = ctx;

  const node = await resolveKey(env, db, accountId, rootId, key);
  if (node && node.id !== rootId) await drive.deleteFile(env, db, accountId, node.id);
  return c.body(null, 204); // S3 delete selalu 204, termasuk kalau key tidak ada
}

// ---------- multipart upload ----------

// Bagian disimpan di disk (data/s3mpu) lalu disatukan saat Complete, karena
// Drive tidak menerima append. Ini yang membuat file >100 MB lolos dari batas
// body Cloudflare (satu bagian = satu permintaan).
// shortcut: tiap bagian ≤100 MB wajib untuk >5 GB; belum ada ListParts/cleanup otomatis.
const metaPath = (id) => join(MPU_DIR, `${id}.json`);
const partPath = (id, n) => join(MPU_DIR, id, String(n));

async function initiateMultipart(c, key) {
  const err = requireApiPermission(c.get('apiKey'), 'api:files:upload');
  if (err) return s3Error(c, 403, 'AccessDenied', err.error);

  const uploadId = randomUUID();
  await mkdir(join(MPU_DIR, uploadId), { recursive: true });
  await writeFile(metaPath(uploadId), JSON.stringify({ key, startedAt: Date.now() }));
  return xml(c, `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${BUCKET}</Bucket><Key>${esc(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
}

async function uploadPart(c, key) {
  const err = requireApiPermission(c.get('apiKey'), 'api:files:upload');
  if (err) return s3Error(c, 403, 'AccessDenied', err.error);

  const { uploadId } = c.req.query();
  const partNumber = parseInt(c.req.query('partNumber') || '0', 10);
  if (!uploadId || !partNumber) return s3Error(c, 400, 'InvalidRequest', 'partNumber and uploadId required');

  let meta;
  try { meta = JSON.parse(await readFile(metaPath(uploadId), 'utf8')); } catch { return s3Error(c, 404, 'NoSuchUpload', 'Upload not found'); }
  if (meta.key !== key) return s3Error(c, 404, 'NoSuchUpload', 'Upload not found');

  const buffer = Buffer.from(await c.req.arrayBuffer());
  await writeFile(partPath(uploadId, partNumber), buffer);
  return c.body(null, 200, { ETag: etagOf(createHash('md5').update(buffer).digest('hex')) });
}

async function completeMultipart(c, key) {
  const err = requireApiPermission(c.get('apiKey'), 'api:files:upload');
  if (err) return s3Error(c, 403, 'AccessDenied', err.error);

  const uploadId = c.req.query('uploadId');
  let meta;
  try { meta = JSON.parse(await readFile(metaPath(uploadId), 'utf8')); } catch { return s3Error(c, 404, 'NoSuchUpload', 'Upload not found'); }
  if (meta.key !== key) return s3Error(c, 404, 'NoSuchUpload', 'Upload not found');

  const numbers = (await readdir(join(MPU_DIR, uploadId)))
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
  if (!numbers.length) return s3Error(c, 400, 'InvalidRequest', 'No parts uploaded');

  const parts = [];
  let total = 0;
  for (const n of numbers) {
    const info = await stat(partPath(uploadId, n));
    parts.push({ n, size: info.size });
    total += info.size;
  }

  const target = await prepareObject(c, key, total);
  if (target.error) return target.error;
  const { env, db, name, parent, account } = target;
  const contentType = c.req.header('content-type') || 'application/octet-stream';

  // Bagian di-append langsung ke Drive lewat satu sesi resumable: file multi-GB
  // tidak lagi disatukan di memori (dulu butuh RAM sebesar file), dan tiap
  // bagian dibuang dari staging begitu terkirim.
  const session = await drive.startResumableUpload(env, db, account.id, parent.id, { name, type: contentType }, total);
  const hash = createHash('md5');
  let offset = 0;
  let file = null;
  for (const part of parts) {
    const buf = await readFile(partPath(uploadId, part.n));
    hash.update(buf);
    let sent = 0;
    while (sent < buf.byteLength) {
      const res = await drive.uploadResumableChunk(session, buf.subarray(sent), offset + sent, total, contentType);
      if (res.done) { file = res.file; sent = buf.byteLength; break; }
      const advanced = res.received - (offset + sent);
      if (advanced <= 0) {
        await rm(join(MPU_DIR, uploadId), { recursive: true, force: true });
        await rm(metaPath(uploadId), { force: true });
        return s3Error(c, 500, 'InternalError', 'Upload interrupted');
      }
      sent = advanced;
    }
    offset += buf.byteLength;
    await rm(partPath(uploadId, part.n), { force: true });
  }

  await rm(join(MPU_DIR, uploadId), { recursive: true, force: true });
  await rm(metaPath(uploadId), { force: true });
  if (!file) return s3Error(c, 500, 'InternalError', 'Upload incomplete');

  await recordObject(db, account.id, file.id, total);
  const etag = etagOf(hash.digest('hex'));
  return xml(c, `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Location>/s3/${BUCKET}/${esc(key)}</Location><Bucket>${BUCKET}</Bucket><Key>${esc(key)}</Key><ETag>${etag}</ETag></CompleteMultipartUploadResult>`);
}

async function abortMultipart(c, key) {
  const uploadId = c.req.query('uploadId');
  try {
    const meta = JSON.parse(await readFile(metaPath(uploadId), 'utf8'));
    if (meta.key !== key) return s3Error(c, 404, 'NoSuchUpload', 'Upload not found');
  } catch {
    return s3Error(c, 404, 'NoSuchUpload', 'Upload not found');
  }
  await rm(join(MPU_DIR, uploadId), { recursive: true, force: true });
  await rm(metaPath(uploadId), { force: true });
  return c.body(null, 204);
}

s3.post('/*', async (c) => {
  const { bucket, key } = target(c);
  if (!bucket || bucket !== BUCKET) return s3Error(c, 404, 'NoSuchBucket', `Bucket ${bucket} does not exist. Use "${BUCKET}".`);
  if (!key) return s3Error(c, 400, 'InvalidRequest', 'POST uploads are not supported');

  const uploadId = c.req.query('uploadId');
  if (uploadId) return completeMultipart(c, key);
  if (c.req.query('uploads') !== undefined) return initiateMultipart(c, key);
  return s3Error(c, 400, 'InvalidRequest', 'Unsupported S3 POST operation');
});

s3.options('/*', (c) =>
  c.body(null, 200, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, PUT, POST, DELETE, OPTIONS',
  })
);

export default s3;
