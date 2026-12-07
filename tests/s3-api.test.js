import { test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDB } from '../src/db/index.js';
import { createApp } from '../src/app.js';

const FOLDER_MIME = 'application/vnd.google-apps.folder';

function makeDb(path) {
  const sqlite = new Database(path);
  sqlite.exec('PRAGMA journal_mode = WAL');

  const wrap = (stmt) => ({
    bind(...args) {
      return {
        first: () => Promise.resolve(stmt.get(...args) || null),
        all: () => Promise.resolve({ results: stmt.all(...args) }),
        run: () => {
          const info = stmt.run(...args);
          return Promise.resolve({ meta: { last_row_id: info.lastInsertRowid, changes: info.changes } });
        }
      };
    },
    first: () => Promise.resolve(stmt.get() || null),
    all: () => Promise.resolve({ results: stmt.all() }),
    run: () => {
      const info = stmt.run();
      return Promise.resolve({ meta: { last_row_id: info.lastInsertRowid, changes: info.changes } });
    }
  });

  return {
    prepare: (sql) => wrap(sqlite.prepare(sql)),
    exec: (sql) => { sqlite.exec(sql); return Promise.resolve(); }
  };
}

let db;
let app;
let dir;
let rawKey;
let authHeader;
let cookie;

const tree = { SHARED: [] };
let seq = 0;
const sessions = {};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'udrive-s3-'));
  db = makeDb(join(dir, 'test.db'));
  await initDB(db);
  app = createApp(db, { GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' });

  const post = (path, body, cookie) =>
    app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body)
    });

  await post('/api/users/setup', { username: 'root', password: 'secret1' });
  cookie = (await post('/api/users/login', { username: 'root', password: 'secret1' })).headers.get('set-cookie');

  await db.prepare(
    'INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, storage_limit, storage_used, file_count) VALUES (?, ?, ?, ?, ?, 1, ?, 0, 0)'
  ).bind('p@drive.test', 'p', 'tok-p', 'refresh', Date.now() + 3600000, 100 * 1024 * 1024).run();
  await db.prepare(
    'INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, storage_limit, storage_used, file_count) VALUES (?, ?, ?, ?, ?, 0, ?, 0, 0)'
  ).bind('o@drive.test', 'o', 'tok-o', 'refresh', Date.now() + 3600000, 100 * 1024 * 1024).run();
  await db.prepare(
    'INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, storage_limit, storage_used, file_count) VALUES (?, ?, ?, ?, ?, 0, ?, 0, 0)'
  ).bind('b@drive.test', 'b', 'tok-b', 'refresh', Date.now() + 3600000, 100 * 1024 * 1024).run();

  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_folder_id:1', 'SHARED')").run();
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_folder_id', 'SHARED')").run();

  const keyRes = await post('/api/api-keys', {
    name: 's3',
    permissions: ['api:files:read', 'api:files:download', 'api:files:upload', 'api:files:write'],
    rate_limit: 1000
  }, cookie);
  rawKey = (await keyRes.json()).key;
  // SigV4-like header: server hanya mengambil access key dari Credential.
  authHeader = `AWS4-HMAC-SHA256 Credential=${rawKey}/20240101/auto/s3/aws4_request, SignedHeaders=host, Signature=abc`;

  // Mock Google Drive REST
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = decodeURIComponent(String(url));
    const json = (obj) => ({ ok: true, json: async () => obj });

    // Kuota live per akun: hanya b@drive.test (tok-b) yang punya ruang lega.
    if (u.includes('/about')) {
      const token = String(opts.headers?.Authorization || '').replace('Bearer ', '');
      const quota = { 'tok-p': '90', 'tok-o': '95', 'tok-b': '1' }[token] || '100';
      return json({ storageQuota: { limit: '100', usage: quota } });
    }
    if (u.includes('/files/SHARED?fields=')) {
      return json({ id: 'SHARED', mimeType: FOLDER_MIME, capabilities: { canAddChildren: true }, owners: [{ emailAddress: 'o@drive.test' }] });
    }
    // Resumable: init mengembalikan session URI, tiap potongan di-append ke sesi.
    if (u.includes('/upload/drive/v3/files?uploadType=resumable')) {
      const meta = JSON.parse(opts.body);
      const id = `UP${++seq}`;
      sessions[id] = { name: meta.name, parent: meta.parents?.[0] || 'SHARED', size: Number(opts.headers['X-Upload-Content-Length'] || 0), buf: Buffer.alloc(0), type: opts.headers['X-Upload-Content-Type'] || 'application/octet-stream' };
      return { ok: true, status: 200, headers: { get: () => `https://upload.test/session/${id}` }, json: async () => ({}) };
    }
    if (u.startsWith('https://upload.test/session/')) {
      const sess = sessions[u.split('/').pop()];
      const range = String(opts.headers['Content-Range'] || '');
      const probe = range.match(/^bytes \*\/(\d+)$/);
      const part = range.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      if (part && opts.body?.byteLength) {
        // Sesi menolak potongan yang tidak menyambung — sama seperti Drive.
        if (Number(part[1]) !== sess.buf.length) return { ok: false, status: 400, headers: { get: () => null }, json: async () => ({ error: { message: 'bad offset' } }) };
        sess.buf = Buffer.concat([sess.buf, Buffer.from(opts.body)]);
      }
      if (probe || sess.buf.length < sess.size) {
        const last = sess.buf.length - 1;
        return { ok: true, status: 308, headers: { get: (h) => (String(h).toLowerCase() === 'range' && last >= 0 ? `bytes=0-${last}` : null) }, json: async () => ({}) };
      }
      const id = `NEW${++seq}`;
      (tree[sess.parent] = tree[sess.parent] || []).push({ id, name: sess.name, mimeType: sess.type, size: String(sess.buf.length), modifiedTime: new Date().toISOString() });
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ id, name: sess.name, mimeType: sess.type, size: String(sess.buf.length) }) };
    }
    if (u.includes('/upload/drive/v3/files')) {
      const text = Buffer.from(opts.body).toString('latin1');
      const name = text.match(/"name":"([^"]+)"/)?.[1] || 'file';
      const parent = text.match(/"parents":\["([^"]+)"\]/)?.[1] || 'SHARED';
      const id = `NEW${++seq}`;
      // Isi file = bagian setelah header multipart, tanpa boundary penutup.
      const afterHeader = text.split('\r\n\r\n')[1] || '';
      const content = afterHeader.slice(0, afterHeader.lastIndexOf('\r\n--'));
      const size = Buffer.from(content, 'latin1').length;
      (tree[parent] = tree[parent] || []).push({ id, name, mimeType: 'text/plain', size: String(size), modifiedTime: new Date().toISOString() });
      return json({ id, name, mimeType: 'text/plain', size: String(size) });
    }
    if (u.includes('fieldsss') ) return json({});
    // List children / create folder
    const parent = u.match(/'([^']+)' in parents/)?.[1];
    if (parent) return json({ files: tree[parent] || [] });
    if (u.includes('/drive/v3/files?fields=id,name,mimeType')) {
      const name = JSON.parse(opts.body).name;
      const parentId = JSON.parse(opts.body).parents[0];
      const id = `DIR${++seq}`;
      (tree[parentId] = tree[parentId] || []).push({ id, name, mimeType: FOLDER_MIME });
      return json({ id, name, mimeType: FOLDER_MIME });
    }
    return json({ files: [] });
  };
  globalThis.__realFetch = realFetch;
});

afterAll(() => {
  if (globalThis.__realFetch) globalThis.fetch = globalThis.__realFetch;
  rmSync(dir, { recursive: true, force: true });
});

const s3req = (method, path, { headers = {}, body } = {}) =>
  app.request(path, { method, headers: { Authorization: authHeader, ...headers }, body });

test('S3: ListBuckets, PUT, listing, GET, HEAD, DELETE, multipart', async () => {
  // Tanpa kredensial → AccessDenied
  const denied = await app.request('/s3/udrive/x.txt', { method: 'GET' });
  expect(denied.status).toBe(403);
  expect(await denied.text()).toContain('AccessDenied');

  // ListBuckets
  const buckets = await s3req('GET', '/s3');
  expect(buckets.status).toBe(200);
  expect(await buckets.text()).toContain('<Name>udrive</Name>');

  // Bucket lain ditolak
  expect((await s3req('GET', '/s3/lain?list-type=2')).status).toBe(404);

  // PUT objek di subfolder (folder dibuat otomatis)
  const put = await s3req('PUT', '/s3/udrive/docs/a.txt', { body: 'hello', headers: { 'Content-Type': 'text/plain' } });
  expect(put.status).toBe(200);
  expect(put.headers.get('etag')).toMatch(/^".+"$/);

  // Listing V2 + delimiter
  const list = await s3req('GET', '/s3/udrive?list-type=2&delimiter=%2F');
  const listXml = await list.text();
  expect(listXml).toContain('<KeyCount>1</KeyCount>');
  expect(listXml).toContain('<CommonPrefixes><Prefix>docs/</Prefix></CommonPrefixes>');
  expect(listXml).not.toContain('<Key>docs/a.txt</Key>');

  // Listing rekursif tanpa delimiter
  const flat = await (await s3req('GET', '/s3/udrive?list-type=2&prefix=docs/')).text();
  expect(flat).toContain('<Key>docs/a.txt</Key>');
  expect(flat).toMatch(/<Size>\d+<\/Size>/);

  // HEAD objek: Content-Length = ukuran yang dilaporkan listing
  const size = flat.match(/<Size>(\d+)<\/Size>/)[1];
  expect(Number(size)).toBeGreaterThan(0);
  const head = await s3req('HEAD', '/s3/udrive/docs/a.txt');
  expect(head.status).toBe(200);
  expect(head.headers.get('content-length')).toBe(size);

  // Multipart: 2 bagian lalu Complete
  const init = await s3req('POST', '/s3/udrive/big.bin?uploads', { headers: { 'Content-Type': 'text/plain' } });
  expect(init.status).toBe(200);
  const uploadId = (await init.text()).match(/<UploadId>([^<]+)<\/UploadId>/)[1];

  const p1 = await s3req('PUT', `/s3/udrive/big.bin?partNumber=1&uploadId=${uploadId}`, { body: 'hello ' });
  const p2 = await s3req('PUT', `/s3/udrive/big.bin?partNumber=2&uploadId=${uploadId}`, { body: 'world' });
  expect(p1.status).toBe(200);
  expect(p2.status).toBe(200);

  const done = await s3req('POST', `/s3/udrive/big.bin?uploadId=${uploadId}`);
  expect(done.status).toBe(200);
  expect(await done.text()).toContain('<Key>big.bin</Key>');

  // Abort: upload hilang
  const init2 = await s3req('POST', '/s3/udrive/batal.bin?uploads');
  const uploadId2 = (await init2.text()).match(/<UploadId>([^<]+)<\/UploadId>/)[1];
  expect((await s3req('DELETE', `/s3/udrive/batal.bin?uploadId=${uploadId2}`)).status).toBe(204);
  expect((await s3req('POST', `/s3/udrive/batal.bin?uploadId=${uploadId2}`)).status).toBe(404);

  // DELETE objek → 204, key hilang, delete ulang tetap 204 (idempoten)
  const del = await s3req('DELETE', '/s3/udrive/docs/a.txt');
  expect(del.status).toBe(204);
  expect((await s3req('DELETE', '/s3/udrive/docs/a.txt')).status).toBe(204);

  // Izin: key hanya-baca tidak boleh upload
  const roRes = await app.request('/api/api-keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ name: 's3-readonly', permissions: ['api:files:read', 'api:files:download'], rate_limit: 1000 })
  });
  const roKey = (await roRes.json()).key;
  const roAuth = `AWS4-HMAC-SHA256 Credential=${roKey}/20240101/auto/s3/aws4_request, SignedHeaders=host, Signature=xyz`;

  const roGet = await app.request('/s3/udrive/docs/none.txt', { headers: { Authorization: roAuth } });
  expect(roGet.status).toBe(404); // baca boleh (key tidak ada), bukan 403
  const roPut = await app.request('/s3/udrive/docs/x.txt', { method: 'PUT', headers: { Authorization: roAuth }, body: 'nope' });
  expect(roPut.status).toBe(403);
  expect(await roPut.text()).toContain('AccessDenied');
});

test('S3: folder bersiklus tidak membuat listing berputar', async () => {
  // Drive/mock bisa mengembalikan folder yang menunjuk balik ke induknya.
  tree.SHARED.push({ id: 'LOOP', name: 'loop', mimeType: FOLDER_MIME });
  tree.LOOP = [
    { id: 'LOOP2', name: 'inner', mimeType: FOLDER_MIME },
    { id: 'LF', name: 'f.txt', mimeType: 'text/plain', size: '3', modifiedTime: new Date().toISOString() }
  ];
  tree.LOOP2 = [{ id: 'LOOP', name: 'back', mimeType: FOLDER_MIME }];

  const res = await s3req('GET', '/s3/udrive?list-type=2');
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('<Key>loop/f.txt</Key>');
});
