import { test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDB } from '../src/db/index.js';
import { createApp } from '../src/app.js';

// Unggahan bertahap lewat web UI: init → potongan → selesai, plus lanjut dari
// offset setelah koneksi putus. Mock Drive hanya melayani resumable.

let dir, db, app, cookie;
const sessions = {};
let seq = 0;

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

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'udrive-chunk-'));
  db = makeDb(join(dir, 'test.db'));
  await initDB(db);
  app = createApp(db, { GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' });

  const post = (path, body, ck) =>
    app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) },
      body: JSON.stringify(body)
    });

  await post('/api/users/setup', { username: 'root', password: 'secret1' });
  cookie = (await post('/api/users/login', { username: 'root', password: 'secret1' })).headers.get('set-cookie');

  await db.prepare(
    'INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, storage_limit, storage_used, file_count) VALUES (?, ?, ?, ?, ?, 1, ?, 0, 0)'
  ).bind('p@drive.test', 'p', 'tok-p', 'r', Date.now() + 3600000, 100 * 1024 * 1024).run();
  await db.prepare(
    'INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, storage_limit, storage_used, file_count) VALUES (?, ?, ?, ?, ?, 0, ?, 0, 0)'
  ).bind('o@drive.test', 'o', 'tok-o', 'r', Date.now() + 3600000, 100 * 1024 * 1024).run();
  await db.prepare(
    'INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, storage_limit, storage_used, file_count) VALUES (?, ?, ?, ?, ?, 0, ?, 0, 0)'
  ).bind('b@drive.test', 'b', 'tok-b', 'r', Date.now() + 3600000, 100 * 1024 * 1024).run();
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_folder_id:1', 'SHARED')").run();
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_folder_id', 'SHARED')").run();

  globalThis.fetch = async (url, opts = {}) => {
    const u = decodeURIComponent(String(url));
    if (u.includes('/about')) return { ok: true, json: async () => ({ storageQuota: { limit: '100', usage: '5' } }) };
    if (u.includes('/files/SHARED?fields=')) {
      return { ok: true, json: async () => ({ id: 'SHARED', mimeType: 'application/vnd.google-apps.folder', capabilities: { canAddChildren: true }, owners: [{ emailAddress: 'o@drive.test' }] }) };
    }
    if (u.includes('uploadType=resumable')) {
      const meta = JSON.parse(opts.body);
      const id = `UP${++seq}`;
      sessions[id] = { name: meta.name, parent: meta.parents?.[0], size: Number(opts.headers['X-Upload-Content-Length']), buf: Buffer.alloc(0) };
      return { ok: true, status: 200, headers: { get: () => `https://upload.test/session/${id}` }, json: async () => ({}) };
    }
    if (u.startsWith('https://upload.test/session/')) {
      const sess = sessions[u.split('/').pop()];
      const range = String(opts.headers['Content-Range'] || '');
      const probe = range.match(/^bytes \*\/(\d+)$/);
      const part = range.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      // Potongan harus menyambung tepat di offset terakhir — perilaku Drive.
      if (part && Number(part[1]) !== sess.buf.length) {
        return { ok: false, status: 400, headers: { get: () => null }, json: async () => ({ error: { message: 'bad offset' } }) };
      }
      if (part) sess.buf = Buffer.concat([sess.buf, Buffer.from(opts.body)]);
      if (probe || sess.buf.length < sess.size) {
        const last = sess.buf.length - 1;
        return { ok: true, status: 308, headers: { get: (h) => (String(h).toLowerCase() === 'range' && last >= 0 ? `bytes=0-${last}` : null) }, json: async () => ({}) };
      }
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ id: `F${seq}`, name: sess.name, mimeType: 'application/octet-stream', size: String(sess.buf.length) }) };
    }
    return { ok: true, json: async () => ({ files: [] }) };
  };
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const jreq = (method, path, body) =>
  app.request(path, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

const chunk = (uploadId, offset, buf) =>
  app.request(`/api/files/upload/chunk?uploadId=${uploadId}&offset=${offset}`, {
    method: 'PUT',
    headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' },
    body: buf
  });

test('unggahan bertahap: init, potongan, lanjut setelah putus, selesai', async () => {
  const total = 20;
  const init = await jreq('POST', '/api/files/upload/init', { name: 'besar.bin', type: 'application/octet-stream', size: total });
  expect(init.status).toBe(200);
  const { uploadId, chunkSize } = await init.json();
  const before = Number((await db.prepare("SELECT storage_used FROM accounts WHERE email = 'b@drive.test'").first()).storage_used);
  expect(uploadId).toBeTruthy();
  expect(chunkSize).toBe(8 * 1024 * 1024);

  // Belum ada potongan → status 0, sesi masih hidup.
  const s0 = await (await jreq('GET', `/api/files/upload/status?uploadId=${uploadId}`)).json();
  expect(s0.received).toBe(0);
  expect(s0.done).toBe(false);

  const first = await chunk(uploadId, 0, Buffer.alloc(8, 'a'));
  expect((await first.json()).received).toBe(8);

  // Klien putus lalu tanya posisi terakhir: 8 byte sudah ada di Drive.
  const s1 = await (await jreq('GET', `/api/files/upload/status?uploadId=${uploadId}`)).json();
  expect(s1.received).toBe(8);

  // Lanjut dari offset 8 sampai habis.
  const rest = await chunk(uploadId, 8, Buffer.alloc(total - 8, 'b'));
  const done = await rest.json();
  expect(done.id).toBeTruthy();
  expect(done.size).toBe(String(total));

  // Sesi dibuang setelah selesai.
  expect((await jreq('GET', `/api/files/upload/status?uploadId=${uploadId}`)).status).toBe(404);

  // Kuota akun tujuan bertambah, kepemilikan file tercatat.
  // Akun tujuan = bukan primary & bukan pemilik folder bersama (o@), jadi b@.
  const after = Number((await db.prepare("SELECT storage_used FROM accounts WHERE email = 'b@drive.test'").first()).storage_used);
  expect(after - before).toBe(total);
  const owner = await db.prepare('SELECT account_id FROM file_owners WHERE file_id = ?').bind(done.id).first();
  expect(owner.account_id).toBeTruthy();
});

test('unggahan bertahap: pause/resume memakai ulang sesi Drive yang sama', async () => {
  const init = (key) => jreq('POST', '/api/files/upload/init', { name: 'jeda.bin', type: 'application/octet-stream', size: 20, clientKey: key });

  // Klien yang sama (clientKey sama) melanjutkan sesi yang masih hidup...
  const first = await (await init('kunci-1')).json();
  const second = await (await init('kunci-1')).json();
  expect(second.uploadId).toBe(first.uploadId);

  // ...tanpa tercampur dengan unggahan lain, walau nama dan ukurannya sama.
  const other = await (await init('kunci-2')).json();
  expect(other.uploadId).not.toBe(first.uploadId);

  // Tanpa clientKey (klien lama) selalu sesi baru.
  const legacy = await (await init(undefined)).json();
  expect(legacy.uploadId).not.toBe(other.uploadId);

  // Potongan lalu di-resume: offset lanjut dari byte yang sudah masuk.
  expect((await chunk(first.uploadId, 0, Buffer.alloc(8, 'a'))).status).toBe(200);
  const resumed = await (await init('kunci-1')).json();
  expect(resumed.uploadId).toBe(first.uploadId);
  const st = await (await jreq('GET', `/api/files/upload/status?uploadId=${resumed.uploadId}`)).json();
  expect(st.received).toBe(8);
  expect((await chunk(resumed.uploadId, 8, Buffer.alloc(12, 'b'))).status).toBe(200);
});

test('unggahan bertahap: sesi tak dikenal & chunk melebihi ukuran ditolak', async () => {
  const s = await jreq('GET', '/api/files/upload/status?uploadId=tidak-ada');
  expect(s.status).toBe(404);

  const init = await jreq('POST', '/api/files/upload/init', { name: 'kecil.bin', size: 4 });
  const { uploadId } = await init.json();
  const tooBig = await chunk(uploadId, 0, Buffer.alloc(10, 'x'));
  expect(tooBig.status).toBe(400);
  expect((await tooBig.json()).error).toBe('Chunk exceeds declared size');

  const badOffset = await chunk(uploadId, 2, Buffer.alloc(1, 'x'));
  expect(badOffset.status).toBe(500);
});