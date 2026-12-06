import { test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDB } from '../src/db/index.js';
import { createApp } from '../src/app.js';

// Wrapper async seperti src/db/local.js, ke file DB sementara supaya tes
// tidak menyentuh data/udrive.db (sama seperti tests/tier-scope.test.js).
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

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'udrive-storage-'));
  db = makeDb(join(dir, 'test.db'));
  await initDB(db);
  app = createApp(db, { GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function req(method, path, { body, cookie } = {}) {
  const res = await app.request(path, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data, cookie: res.headers.get('set-cookie') };
}

async function login(username, password) {
  const r = await req('POST', '/api/users/login', { body: { username, password } });
  expect(r.status).toBe(200);
  return r.cookie;
}

async function addAccount(ownerId, email, { limit = 0, used = 0, files = 0, primary = false } = {}) {
  await db.prepare(
    'INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, owner_id, storage_limit, storage_used, file_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(email, email.split('@')[0], 'access', 'refresh', Date.now() + 3600000, primary ? 1 : 0, ownerId, limit, used, files).run();
}

test('statistik storage: total, scoping pemilik, dan izin storage:view', async () => {
  let r = await req('POST', '/api/users/setup', { body: { username: 'root', password: 'secret1' } });
  expect(r.status).toBe(200);
  const cRoot = await login('root', 'secret1');

  const users = (await req('GET', '/api/users', { cookie: cRoot })).data;
  const rootId = users.find(u => u.username === 'root').id;

  r = await req('POST', '/api/users', {
    cookie: cRoot,
    body: { username: 'tier2', password: 'secret2', role: 'master' }
  });
  expect(r.status).toBe(200);
  const cTier2 = await login('tier2', 'secret2');
  const tier2Id = (await req('GET', '/api/users', { cookie: cTier2 })).data.find(u => u.username === 'tier2').id;

  r = await req('POST', '/api/users', {
    cookie: cRoot,
    body: { username: 'nosiht', password: 'secret3', role: 'slave', permissions: ['drive:view'] }
  });
  expect(r.status).toBe(200);
  const cNoView = await login('nosiht', 'secret3');

  await addAccount(rootId, 'root-a@drive.test', { limit: 1000, used: 400, files: 3, primary: true });
  await addAccount(rootId, 'root-b@drive.test', { limit: 2000, used: 100, files: 7 });
  await addAccount(tier2Id, 't2-a@drive.test', { limit: 500, used: 500, files: 2, primary: true });

  // File terindeks hanya dihitung untuk akun dalam scope pemanggil.
  const accountRows = await db.prepare('SELECT id, email FROM accounts').all();
  for (const acc of accountRows.results) {
    await db.prepare('INSERT INTO file_owners (file_id, account_id) VALUES (?, ?)').bind(`f-${acc.email}`, acc.id).run();
  }

  // Root (Tier 1) melihat semua akun.
  r = await req('GET', '/api/storage/stats', { cookie: cRoot });
  expect(r.status).toBe(200);
  expect(r.data.accounts.map(a => a.email).sort()).toEqual(['root-a@drive.test', 'root-b@drive.test', 't2-a@drive.test']);
  expect(r.data.totals).toEqual({
    accounts: 3, storage_limit: 3500, storage_used: 1000, file_count: 12, storage_free: 2500, indexed_files: 3
  });

  // Tier 2 hanya akun miliknya — kuota tidak dijumlahkan lintas pemilik.
  r = await req('GET', '/api/storage/stats', { cookie: cTier2 });
  expect(r.status).toBe(200);
  expect(r.data.accounts.map(a => a.email)).toEqual(['t2-a@drive.test']);
  expect(r.data.totals.storage_limit).toBe(500);
  expect(r.data.totals.storage_free).toBe(0); // kuota penuh, tidak negatif
  expect(r.data.totals.indexed_files).toBe(1);

  // Slave tanpa storage:view ditolak, dan email ter-mask bila tanpa accounts:view_email.
  expect((await req('GET', '/api/storage/stats', { cookie: cNoView })).status).toBe(403);

  r = await req('POST', '/api/users', {
    cookie: cRoot,
    body: { username: 'siht', password: 'secret4', role: 'slave', permissions: ['storage:view'] }
  });
  expect(r.status).toBe(200);
  const cView = await login('siht', 'secret4');
  r = await req('GET', '/api/storage/stats', { cookie: cView });
  expect(r.status).toBe(200);
  expect(r.data.accounts.map(a => a.email)).toEqual(['••••••••', '••••••••']);
  expect(r.data.totals.accounts).toBe(2); // ikut pemilik induknya (root), bukan tier2

  // --- 10 ekstensi terbanyak: pindai pohon folder (Drive di-mock) ---
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, 'ROOT')")
    .bind(`shared_folder_id:${rootId}`).run();

  const own = (email) => [{ emailAddress: email }];
  const tree = {
    ROOT: [
      { id: 'f1', name: 'Soal UTS.PDF', mimeType: 'application/pdf', size: '100', owners: own('root-a@drive.test') },
      { id: 'f2', name: 'laporan.pdf', mimeType: 'application/pdf', size: '200', owners: own('root-a@drive.test') },
      { id: 'f3', name: 'Dokumen', mimeType: 'application/vnd.google-apps.document', owners: own('root-a@drive.test') },
      { id: 'f4', name: 'catatan', mimeType: 'text/plain', size: '50', owners: own('root-b@drive.test') },
      { id: 'd1', name: 'Sub', mimeType: 'application/vnd.google-apps.folder' }
    ],
    d1: [
      { id: 'f5', name: 'banner.JPG', mimeType: 'image/jpeg', size: '10', owners: own('root-b@drive.test') },
      { id: 'f6', name: 'final.pdf', mimeType: 'application/pdf', size: '300', owners: own('root-b@drive.test') },
      // Pemilik di luar daftar akun (mis. dibagikan orang lain) masuk keranjang Lainnya.
      { id: 'f7', name: 'arsip.tar.gz', mimeType: 'application/gzip', size: '5', owners: own('orang@lain.test') }
    ]
  };

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const q = decodeURIComponent(String(url));
    const parent = q.match(/'([^']+)' in parents/)?.[1];
    return { ok: true, json: async () => ({ files: tree[parent] || [] }) };
  };

  try {
    r = await req('POST', '/api/storage/extensions/scan', { cookie: cRoot });
  } finally {
    globalThis.fetch = realFetch;
  }

  expect(r.status).toBe(200);
  expect(r.data.files).toBe(7);
  expect(r.data.folders).toBe(2);
  expect(r.data.truncated).toBe(false);
  expect(r.data.top).toEqual([
    { ext: 'pdf', count: 3 },
    { ext: '(tanpa ekstensi)', count: 1 },
    { ext: 'gdoc', count: 1 },
    { ext: 'gz', count: 1 },
    { ext: 'jpg', count: 1 }
  ]);

  // Pemakaian per akun = ukuran file di dalam Shared Folder milik akun itu.
  const idOf = Object.fromEntries(
    (await db.prepare("SELECT id, email FROM accounts WHERE email LIKE 'root-%'").all()).results.map(a => [a.email, a.id])
  );
  expect(r.data.per_account).toEqual([
    { accountId: idOf['root-b@drive.test'], used: 360, files: 3 },
    { accountId: idOf['root-a@drive.test'], used: 300, files: 3 },
    { accountId: null, used: 5, files: 1 }
  ]);

  // Hasil pindai di-cache per pemilik: Tier 2 tidak melihat hasil root.
  r = await req('GET', '/api/storage/extensions', { cookie: cRoot, });
  expect(r.data.cached).toBe(true);
  expect(r.data.top[0]).toEqual({ ext: 'pdf', count: 3 });
  expect((await req('GET', '/api/storage/extensions', { cookie: cTier2 })).data.scanned_at).toBe(null);
  expect((await req('GET', '/api/storage/extensions', { cookie: cNoView })).status).toBe(403);
});
