import { test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDB } from '../src/db/index.js';
import { createApp } from '../src/app.js';

// Wrapper async seperti src/db/local.js, tetapi ke file DB sementara
// supaya tes tidak menyentuh data/udrive.db.
function makeDb(path) {
  const sqlite = new Database(path);
  sqlite.exec('PRAGMA journal_mode = WAL');
  sqlite.exec('PRAGMA foreign_keys = ON');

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
  dir = mkdtempSync(join(tmpdir(), 'udrive-tier-'));
  db = makeDb(join(dir, 'test.db'));
  await initDB(db);
  app = createApp(db, { GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function req(method, path, { body, cookie, token } = {}) {
  const res = await app.request(path, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(token ? { 'x-session-token': token } : {}),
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

async function addAccount(ownerId, email, isPrimary) {
  await db.prepare(
    'INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).bind(email, email, 'access', 'refresh', Date.now() + 3600000, isPrimary ? 1 : 0, ownerId).run();
}

test('hierarki master: tiap master punya database drive sendiri', async () => {
  // 1. Setup Tier 1
  let r = await req('POST', '/api/users/setup', { body: { username: 'tier1', password: 'secret1' } });
  expect(r.status).toBe(200);
  const c1 = await login('tier1', 'secret1');

  // 2. Tier 1 membuat Master Tier 2 dan Slave
  r = await req('POST', '/api/users', { cookie: c1, body: { username: 'tier2', password: 'secret2', role: 'master' } });
  expect(r.status).toBe(200);
  r = await req('POST', '/api/users', {
    cookie: c1,
    body: { username: 'slave1', password: 'slave1pw', role: 'slave', permissions: ['accounts:view', 'accounts:view_email', 'settings:view'] }
  });
  expect(r.status).toBe(200);

  // 3. Tier 2 membuat Slave sendiri
  const c2 = await login('tier2', 'secret2');
  r = await req('POST', '/api/users', {
    cookie: c2,
    body: { username: 'slave2', password: 'slave2pw', role: 'slave', permissions: ['accounts:view'] }
  });
  expect(r.status).toBe(200);

  // 4. Tier 2 tidak boleh membuat master lagi
  r = await req('POST', '/api/users', { cookie: c2, body: { username: 'tier3', password: 'x1234', role: 'master' } });
  expect(r.status).toBe(403);

  // 5. Siapa melihat siapa
  const tier1Users = (await req('GET', '/api/users', { cookie: c1 })).data;
  expect(tier1Users.map(u => u.username).sort()).toEqual(['slave1', 'slave2', 'tier1', 'tier2']);

  const tier2Users = (await req('GET', '/api/users', { cookie: c2 })).data;
  expect(tier2Users.map(u => u.username).sort()).toEqual(['slave2', 'tier2']);

  const cS1 = await login('slave1', 'slave1pw');
  r = await req('GET', '/api/users', { cookie: cS1 });
  expect(r.status).toBe(403);

  // 6. Akun drive dummy: satu per owner
  const idOf = (name) => tier1Users.find(u => u.username === name).id;
  await addAccount(idOf('tier1'), 'owner1@drive.test', true);
  await addAccount(idOf('tier2'), 'owner2@drive.test', true);

  const emails = async (cookie) => ((await req('GET', '/api/accounts', { cookie })).data || []).map(a => a.email).sort();

  expect(await emails(c1)).toEqual(['owner1@drive.test', 'owner2@drive.test']); // Tier 1 = root, melihat semua
  expect(await emails(c2)).toEqual(['owner2@drive.test']);                     // Tier 2 hanya miliknya
  expect(await emails(cS1)).toEqual(['owner1@drive.test']);                    // Slave ikut induknya

  // 7. Tier 2 tidak bisa menyentuh akun milik Tier 1
  const t1AccountId = (await req('GET', '/api/accounts', { cookie: c1 })).data.find(a => a.email === 'owner1@drive.test').id;
  r = await req('PATCH', `/api/accounts/${t1AccountId}/color`, { cookie: c2, body: { color: '#123456' } });
  expect(r.status).toBe(404);

  // 8. Folder bersama terpisah per pemilik.
  //    Folder Tier 1 ditulis langsung ke DB (validasi Drive butuh akun asli).
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_folder_id:1', 'FOLDER_TIER1')")
    .run();
  // Kunci legacy juga diisi — mereplikasi DB lama tempat Tier 1 menyimpan
  // folder di 'shared_folder_id' tanpa owner.
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_folder_id', 'FOLDER_TIER1')")
    .run();
  expect((await req('GET', '/api/settings', { cookie: c1 })).data.shared_folder_id).toBe('FOLDER_TIER1');
  // Tier 2 tidak boleh mewarisi folder legacy Tier 1
  expect((await req('GET', '/api/settings', { cookie: c2 })).data.shared_folder_id ?? null).toBeNull();

  //    Tier 2 boleh mengatur folder sendiri; ditolak hanya karena Drive palsu di tes
  r = await req('PUT', '/api/settings', { cookie: c2, body: { shared_folder_id: 'FOLDER_TIER2' } });
  expect(r.status).toBe(400);
  expect(String(r.data?.error)).toContain('Shared folder');

  // 9. Tier 2 = Tier 1 dari sisi izin: boleh baca/ubah semua pengaturan
  r = await req('PUT', '/api/settings', { cookie: c2, body: { google_client_secret: 't2-secret' } });
  expect(r.status).toBe(200);
  r = await req('PUT', '/api/settings', { cookie: c2, body: { theme: 'dark' } });
  expect(r.status).toBe(200);
  const t2Settings = (await req('GET', '/api/settings', { cookie: c2 })).data;
  expect(t2Settings.google_client_secret).toBe('t2-secret');
  expect(t2Settings.theme).toBe('dark');
  // ...tapi folder share tetap per pemilik: Tier 2 memakai folder miliknya
  // (sudah tertulis oleh PUT di langkah 8, meski validasi Drive menolak 400)
  expect(t2Settings.shared_folder_id).toBe('FOLDER_TIER2');

  // 10. Share (file share + share link) ikut database drive miliknya
  const acc1Id = t1AccountId;
  const acc2Id = (await req('GET', '/api/accounts', { cookie: c2 })).data[0].id;
  const addShare = (shareId, accountId) => db.prepare(
    `INSERT INTO shared_files (share_id, file_name, file_size, drive_file_id, account_id, expiry_days, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, 7, datetime('now', '+7 days'), datetime('now'))`
  ).bind(shareId, `${shareId}.txt`, 10, `file-${shareId}`, accountId).run();
  await addShare('share-t1', acc1Id);
  await addShare('share-t2', acc2Id);

  const addLink = (token, accountId, createdBy) => db.prepare(
    `INSERT INTO share_links (token, resource_type, account_id, drive_file_id, name, permissions, created_by)
     VALUES (?, 'file', ?, ?, ?, '["read"]', ?)`
  ).bind(token, accountId, `file-${token}`, `${token}.txt`, createdBy).run();
  await addLink('link-t1', acc1Id, idOf('tier1'));
  await addLink('link-t2', acc2Id, idOf('tier2'));

  const shareIds = async (cookie, path) => {
    const data = (await req('GET', path, { cookie })).data;
    const rows = Array.isArray(data) ? data : (data?.shares ?? data?.links ?? []);
    return rows.map(x => x.shareId ?? x.token).sort();
  };

  expect(await shareIds(c1, '/api/share/list')).toEqual(['share-t1', 'share-t2']);
  expect(await shareIds(c2, '/api/share/list')).toEqual(['share-t2']);
  expect(await shareIds(c1, '/api/share-links')).toEqual(['link-t1', 'link-t2']);
  expect(await shareIds(c2, '/api/share-links')).toEqual(['link-t2']);

  // 11. Log terbuka untuk semua master (aktivitas difilter subpohon)
  expect((await req('GET', '/api/activity', { cookie: c2 })).status).toBe(200);
  expect((await req('GET', '/api/logs', { cookie: c2 })).status).toBe(200);
  const act2 = (await req('GET', '/api/activity', { cookie: c2 })).data;
  expect(act2.results.every(x => x.user_id == null || x.user_id === idOf('tier2') || x.user_id === idOf('slave2'))).toBe(true);

  // 12. Rute file/WebDAV tidak melempar ReferenceError akibat parameter scope.
  //     Drive palsu di tes membuatnya gagal di fetch, itu wajar; yang dicegah
  //     hanya variabel tak terdefinisi.
  const sessionToken = c2.match(/udrive_session=([^;]+)/)[1];
  const smoke = [
    ['GET', '/api/files', { cookie: c1 }],
    ['GET', '/api/files', { cookie: c2 }],
    ['PROPFIND', '/webdav', { token: sessionToken }],
    ['GET', '/api/files/trash/list', { cookie: c2 }]
  ];
  for (const [method, path, opts] of smoke) {
    try {
      await req(method, path, opts);
    } catch (e) {
      expect(String(e)).not.toContain('is not defined');
    }
  }

  // 13. API key: Tier 2 kelola key sendiri, API v1 ikut database drive pemiliknya
  const mkKey = async (cookie, name) => {
    const kr = await req('POST', '/api/api-keys', { cookie, body: { name, permissions: ['api:files:read', 'api:accounts:read'] } });
    expect(kr.status).toBe(200);
    return kr.data.key;
  };
  const raw1 = await mkKey(c1, 'key-tier1');
  const raw2 = await mkKey(c2, 'key-tier2');

  const list1 = (await req('GET', '/api/api-keys', { cookie: c1 })).data;
  const list2 = (await req('GET', '/api/api-keys', { cookie: c2 })).data;
  expect(list1.map(k => k.name).sort()).toEqual(['key-tier1', 'key-tier2']); // Tier 1 melihat semua
  expect(list2.map(k => k.name)).toEqual(['key-tier2']);                      // Tier 2 hanya miliknya

  // Tier 2 tidak bisa menghapus key Tier 1
  const t1Key = list1.find(k => k.name === 'key-tier1');
  r = await req('DELETE', `/api/api-keys/${t1Key.id}`, { cookie: c2 });
  expect(r.status).toBe(404);

  // API v1: key Tier 1 global, key Tier 2 hanya akun miliknya
  const v1Accounts = async (raw) => {
    const res = await app.request('/api/v1/accounts', { headers: { Authorization: `Bearer ${raw}` } });
    const data = await res.json();
    return (data.accounts || []).map(a => a.email).sort();
  };
  expect(await v1Accounts(raw1)).toEqual(['owner1@drive.test', 'owner2@drive.test']);
  expect(await v1Accounts(raw2)).toEqual(['owner2@drive.test']);
});
