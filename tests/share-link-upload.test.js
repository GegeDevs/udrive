import { test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDB } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/services/password.js';

// Unggahan bertahap lewat link share publik (folder share): init → potongan →
// selesai, plus penjagaan izin/sandi/kadaluarsa/batas ukuran.

let dir, db, app;
const sessions = {};
const uploaded = {};
let seq = 0;

function makeDb(path) {
  const sqlite = new Database(path);
  sqlite.exec('PRAGMA journal_mode = WAL');
  const wrap = (stmt) => ({
    bind(...a) { return { first: async () => stmt.get(...a) || null, all: async () => ({ results: stmt.all(...a) }), run: async () => { const i = stmt.run(...a); return { meta: { last_row_id: i.lastInsertRowid, changes: i.changes } }; } }; },
    first: async () => stmt.get() || null,
    all: async () => ({ results: stmt.all() }),
    run: async () => { const i = stmt.run(); return { meta: { last_row_id: i.lastInsertRowid, changes: i.changes } }; }
  });
  return { prepare: (sql) => wrap(sqlite.prepare(sql)), exec: (sql) => { sqlite.exec(sql); return Promise.resolve(); } };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'udrive-linkup-'));
  db = makeDb(join(dir, 'test.db'));
  await initDB(db);
  app = createApp(db, { GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' });

  await db.prepare(
    'INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, storage_limit, storage_used, file_count) VALUES (?, ?, ?, ?, ?, 1, ?, 0, 0)'
  ).bind('o@drive.test', 'o', 'tok-o', 'r', Date.now() + 3600000, 100 * 1024 * 1024).run();

  const far = new Date(Date.now() + 86400000).toISOString();
  const past = new Date(Date.now() - 86400000).toISOString();
  await db.prepare(
    'INSERT INTO share_links (token, resource_type, account_id, drive_file_id, name, mime_type, permissions, expires_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?)'
  ).bind('tok-upload', 'folder', 'FOLDER1', 'folder', 'application/vnd.google-apps.folder', JSON.stringify(['read', 'upload']), far).run();
  await db.prepare(
    'INSERT INTO share_links (token, resource_type, account_id, drive_file_id, name, mime_type, permissions, expires_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?)'
  ).bind('tok-readonly', 'folder', 'FOLDER1', 'folder', 'application/vnd.google-apps.folder', JSON.stringify(['read']), far).run();
  await db.prepare(
    'INSERT INTO share_links (token, resource_type, account_id, drive_file_id, name, mime_type, permissions, expires_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?)'
  ).bind('tok-expired', 'folder', 'FOLDER1', 'folder', 'application/vnd.google-apps.folder', JSON.stringify(['read', 'upload']), past).run();
  await db.prepare(
    'INSERT INTO share_links (token, resource_type, account_id, drive_file_id, name, mime_type, permissions, expires_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?)'
  ).bind('tok-other', 'folder', 'FOLDER2', 'folder', 'application/vnd.google-apps.folder', JSON.stringify(['read', 'upload']), far).run();

  await db.prepare(
    'INSERT INTO share_links (token, resource_type, account_id, drive_file_id, name, mime_type, permissions, password_hash, expires_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)'
  ).bind('tok-pw', 'folder', 'FOLDER1', 'folder', 'application/vnd.google-apps.folder', JSON.stringify(['read', 'upload']), await hashPassword('rahasia'), far).run();

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('uploadType=resumable')) {
      const meta = JSON.parse(opts.body);
      const id = `UP${++seq}`;
      sessions[id] = { name: meta.name, size: Number(opts.headers['X-Upload-Content-Length']), buf: Buffer.alloc(0) };
      return { ok: true, status: 200, headers: { get: () => `https://upload.test/session/${id}` }, json: async () => ({}) };
    }
    if (u.startsWith('https://upload.test/session/')) {
      const sess = sessions[u.split('/').pop()];
      const part = String(opts.headers['Content-Range'] || '').match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      if (part && Number(part[1]) !== sess.buf.length) return { ok: false, status: 400, headers: { get: () => null }, json: async () => ({ error: { message: 'bad offset' } }) };
      if (part) sess.buf = Buffer.concat([sess.buf, Buffer.from(opts.body)]);
      if (sess.buf.length < sess.size) {
        const last = sess.buf.length - 1;
        return { ok: true, status: 308, headers: { get: (h) => (String(h).toLowerCase() === 'range' && last >= 0 ? `bytes=0-${last}` : null) }, json: async () => ({}) };
      }
      uploaded[sess.name] = sess.buf;
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ id: `F${seq}`, name: sess.name, mimeType: 'application/octet-stream', size: String(sess.buf.length) }) };
    }
    return { ok: true, json: async () => ({ files: [] }) };
  };
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const init = (token, body) =>
  app.request(`/link/${token}/upload/init`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const put = (token, uploadId, offset, buf) =>
  app.request(`/link/${token}/upload/chunk?uploadId=${uploadId}&offset=${offset}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: buf
  });

test('link publik: unggahan bertahap sampai selesai', async () => {
  const total = 20;
  const res = await init('tok-upload', { name: 'publik.bin', type: 'application/octet-stream', size: total });
  expect(res.status).toBe(200);
  const { uploadId, chunkSize } = await res.json();
  expect(chunkSize).toBe(8 * 1024 * 1024);

  expect((await put('tok-upload', uploadId, 0, Buffer.alloc(8, 'a'))).status).toBe(200);

  const st = await (await app.request(`/link/tok-upload/upload/status?uploadId=${uploadId}`)).json();
  expect(st.received).toBe(8);

  const done = await put('tok-upload', uploadId, 8, Buffer.alloc(total - 8, 'b'));
  expect(done.status).toBe(200);
  const file = await done.json();
  expect(file.size).toBe(String(total));
  expect(uploaded['publik.bin'].length).toBe(total);
  expect(await app.request(`/link/tok-upload/upload/status?uploadId=${uploadId}`)).toHaveProperty('status', 404);
});

test('link publik: izin, sandi, kadaluarsa, ukuran, dan token lain', async () => {
  // tanpa izin upload
  const denied = await init('tok-readonly', { name: 'x.bin', size: 10 });
  expect(denied.status).toBe(403);
  expect((await denied.json()).error).toBe('Upload permission disabled');

  // link kadaluarsa
  expect((await init('tok-expired', { name: 'x.bin', size: 10 })).status).toBe(410);

  // link tidak ada
  expect((await init('tidak-ada', { name: 'x.bin', size: 10 })).status).toBe(404);

  // folder di luar share
  const outside = await init('tok-upload', { name: 'x.bin', size: 10, folderId: 'LUAR' });
  expect(outside.status).toBe(403);

  // ukuran di atas setelan
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('share_max_file_size_mb', '1')").run();
  const big = await init('tok-upload', { name: 'x.bin', size: 2 * 1024 * 1024 });
  expect(big.status).toBe(400);
  expect((await big.json()).error).toContain('maximum size');
  await db.prepare("DELETE FROM settings WHERE key = 'share_max_file_size_mb'").run();

  // link bersandi: tanpa sandi 401, dengan sandi lanjut
  expect((await init('tok-pw', { name: 'x.bin', size: 10 })).status).toBe(401);
  const withPw = await app.request('/link/tok-pw/upload/init?pw=rahasia', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'x.bin', size: 10 })
  });
  expect(withPw.status).toBe(200);

  // uploadId milik link lain tidak bisa dipakai
  const other = await init('tok-other', { name: 'y.bin', size: 10 });
  const otherId = (await other.json()).uploadId;
  const stolen = await put('tok-upload', otherId, 0, Buffer.alloc(10, 'z'));
  expect(stolen.status).toBe(404);
  // potongan melebihi ukuran yang dideklarasikan
  expect((await put('tok-other', otherId, 0, Buffer.alloc(20, 'z'))).status).toBe(400);
});