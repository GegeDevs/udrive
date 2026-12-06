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

// Timeout dinaikkan: tes ini melakukan panggilan jaringan nyata ke Google
// (yang gagal 401), jadi bisa lewat batas default 5s saat suite penuh.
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

  // 14. Export/import Database: Tier 2 boleh, tapi hanya irisan miliknya
  const accIdOf = async (email) => (await db.prepare('SELECT id FROM accounts WHERE email = ?').bind(email).first()).id;
  const owner1Id = await accIdOf('owner1@drive.test');
  const owner2Id = await accIdOf('owner2@drive.test');
  const exp2 = (await req('GET', '/api/settings/export-db', { cookie: c2 })).data;
  expect(exp2.accounts.map(a => a.email)).toEqual(['owner2@drive.test']);
  expect(exp2.accounts.every(a => a.owner_id === idOf('tier2'))).toBe(true);
  expect(exp2.users.map(u => u.username)).toEqual(['slave2']);
  expect(exp2.settings.every(x => x.key.endsWith(`:${idOf('tier2')}`))).toBe(true);
  expect(exp2.settings.some(x => x.key === `shared_folder_id:${idOf('tier2')}`)).toBe(true);

  // Tier 1 juga terbatas irisannya sendiri: akun/user milik Tier 2 tidak ikut
  const exp1 = (await req('GET', '/api/settings/export-db', { cookie: c1 })).data;
  expect(exp1.accounts.map(a => a.email)).toEqual(['owner1@drive.test']);
  expect(exp1.users.map(u => u.username)).toEqual(['slave1']);
  expect(exp1.settings.some(x => x.key === 'shared_folder_id')).toBe(true);
  expect(exp1.settings.some(x => x.key === 'theme')).toBe(true);
  expect(exp1.settings.some(x => x.key === `shared_folder_id:${idOf('tier1')}`)).toBe(true);
  expect(exp1.settings.some(x => x.key.endsWith(`:${idOf('tier2')}`))).toBe(false);

  // Import Tier 2: baris milik master lain dilewati, baris sendiri di-upsert
  const evilDump = {
    accounts: [
      { id: owner2Id, email: 'owner2@drive.test', display_name: 'Baru', access_token: 't2-new', refresh_token: 'r2-new', token_expiry: 1, is_primary: 1, owner_id: 1 },
      { email: 'owner1@drive.test', access_token: 'curi', refresh_token: 'curi', token_expiry: 1, owner_id: 1 }, // email milik Tier 1
      { id: 9999, email: 'baru@drive.test', access_token: 'a', refresh_token: 'r', token_expiry: 1, is_primary: 0, owner_id: 1 }, // baru
    ],
    settings: [
      { key: 'shared_folder_id', value: 'GLOBAL-DIUBAH' },                                 // kunci global
      { key: `shared_folder_id:${idOf('tier2')}`, value: 'FOLDER-T2-BARU' },
    ],
    users: [
      { username: 'root', role: 'master', password_hash: 'x' },                             // master tidak boleh lewat
      { username: 'slave1', role: 'slave', password_hash: 'x', parent_id: idOf('tier1') },  // user milik Tier 1
      { username: 'slave2', role: 'slave', password_hash: 'hash-baru', parent_id: idOf('tier1') },
      { username: 'slave-baru', role: 'slave', password_hash: 'h', parent_id: idOf('tier1') }, // baru
    ],
    file_owners: [
      { file_id: 'file-t1', account_id: owner1Id }, // akun Tier 1
      { file_id: 'file-t2', account_id: owner2Id },
      { file_id: 'file-baru', account_id: 9999 }, // akun hasil insert baru
    ],
  };
  const imp = await req('POST', '/api/settings/import-db', { cookie: c2, body: { data: evilDump } });
  expect(imp.status).toBe(200);
  expect(imp.data.scope).toBe('owned');
  expect(imp.data.report.skipped).toBeGreaterThan(0);

  // Data master lain utuh
  const after1 = (await req('GET', '/api/settings/export-db', { cookie: c1 })).data;
  expect(after1.accounts.find(a => a.email === 'owner1@drive.test').access_token).toBe('access'); // token dummy langkah 6
  expect(after1.users.some(u => u.username === 'slave1')).toBe(true);
  const gset = (await req('GET', '/api/settings', { cookie: c1 })).data;
  expect(gset.shared_folder_id).not.toBe('GLOBAL-DIUBAH');
  expect((await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'master'").first()).n).toBe(2);

  // Iriscan Tier 2 ter-update
  const after2 = (await req('GET', '/api/settings/export-db', { cookie: c2 })).data;
  const t2acct = after2.accounts.find(a => a.email === 'owner2@drive.test');
  expect(t2acct.access_token).toBe('t2-new');
  expect(t2acct.owner_id).toBe(idOf('tier2'));
  expect(after2.accounts.some(a => a.email === 'owner1@drive.test')).toBe(false);
  expect(after2.settings.find(x => x.key === `shared_folder_id:${idOf('tier2')}`).value).toBe('FOLDER-T2-BARU');
  expect(after2.users.find(u => u.username === 'slave2').password_hash).toBe('hash-baru');
  expect(after2.users.some(u => u.username === 'slave1')).toBe(false);

  // file_owners: baris Tier 2 masuk, baris Tier 1 tidak
  const fo = (await db.prepare('SELECT file_id FROM file_owners WHERE file_id IN (?, ?, ?)').bind('file-t1', 'file-t2', 'file-baru').all()).results;
  expect(fo.map(r => r.file_id).sort()).toEqual(['file-baru', 'file-t2']);

  // Baris baru hasil INSERT: akun & user terpetakan benar (last_row_id)
  const baruAcc = after2.accounts.find(a => a.email === 'baru@drive.test');
  expect(baruAcc.owner_id).toBe(idOf('tier2'));
  const baruUser = after2.users.find(u => u.username === 'slave-baru');
  expect(baruUser.parent_id).toBe(idOf('tier2'));
  expect(baruUser.role).toBe('slave');
  const foBaru = (await db.prepare('SELECT account_id FROM file_owners WHERE file_id = ?').bind('file-baru').first());
  expect(foBaru.account_id).toBe(baruAcc.id);

  // 15. Import Tier 1 pun hanya irisannya — data Tier 2 tidak tersentuh
  const imp1 = await req('POST', '/api/settings/import-db', { cookie: c1, body: { data: {
    accounts: [
      { id: owner2Id, email: 'owner2@drive.test', access_token: 'dicuri', refresh_token: 'x', token_expiry: 1, owner_id: idOf('tier2') },
    ],
    settings: [
      { key: 'theme', value: 'hacker' },                    // kunci global di luar irisan
      { key: 'shared_folder_id', value: 'FOLDER-T1-BARU' }, // irisan root (legacy)
    ],
    users: [
      { username: 'tier2', role: 'master', password_hash: 'x' },               // master dilewati
      { username: 'slave2', role: 'slave', password_hash: 'dicuri', parent_id: idOf('tier2') }, // user Tier 2
      { username: 'slave1', role: 'slave', password_hash: 'hash-root', parent_id: idOf('tier1') },
    ],
  } } });
  expect(imp1.status).toBe(200);
  expect(imp1.data.scope).toBe('owned');

  const still2 = (await req('GET', '/api/settings/export-db', { cookie: c2 })).data;
  expect(still2.accounts.find(a => a.email === 'owner2@drive.test').access_token).toBe('t2-new');
  expect(still2.users.find(u => u.username === 'slave2').password_hash).toBe('hash-baru');

  const still1 = (await req('GET', '/api/settings/export-db', { cookie: c1 })).data;
  expect(still1.accounts.map(a => a.email)).toEqual(['owner1@drive.test']);
  expect(still1.settings.find(x => x.key === 'shared_folder_id').value).toBe('FOLDER-T1-BARU');
  expect(still1.users.find(u => u.username === 'slave1').password_hash).toBe('hash-root');
  // theme global (milik Tier 1) ikut terganti oleh import Tier 1, milik Tier 2 tidak tersentuh
  expect((await req('GET', '/api/settings', { cookie: c1 })).data.theme).toBe('hacker');
  expect((await req('GET', '/api/settings', { cookie: c2 })).data.theme).toBe('dark');
  // jumlah master tetap 2
  expect((await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'master'").first()).n).toBe(2);

  // 16. Log, activity, jobs, settings tidak bocor antar master
  const T1 = idOf('tier1'), T2 = idOf('tier2');
  await db.prepare('INSERT INTO system_log (level, message, user_id) VALUES (?, ?, ?)').bind('info', 'milik tier1', T1).run();
  await db.prepare('INSERT INTO system_log (level, message, user_id) VALUES (?, ?, ?)').bind('info', 'milik tier2', T2).run();
  await db.prepare('INSERT INTO system_log (level, message, user_id) VALUES (?, ?, ?)').bind('info', 'global lama', null).run();

  const logs2 = (await req('GET', '/api/logs', { cookie: c2 })).data;
  expect(logs2.results.some(r => r.message === 'milik tier1')).toBe(false);
  expect(logs2.results.some(r => r.message === 'global lama')).toBe(false);
  expect(logs2.results.some(r => r.message === 'milik tier2')).toBe(true);
  const logs1 = (await req('GET', '/api/logs', { cookie: c1 })).data;
  expect(logs1.results.some(r => r.message === 'milik tier1')).toBe(true);
  expect(logs1.results.some(r => r.message === 'global lama')).toBe(true);

  // hapus log oleh Tier 2 hanya membersihkan irisannya
  r = await req('DELETE', '/api/logs', { cookie: c2 });
  expect(r.status).toBe(200);
  expect((await db.prepare('SELECT COUNT(*) n FROM system_log WHERE message = ?').bind('milik tier1').first()).n).toBe(1);
  expect((await db.prepare('SELECT COUNT(*) n FROM system_log WHERE message = ?').bind('milik tier2').first()).n).toBe(0);
  expect((await db.prepare('SELECT COUNT(*) n FROM system_log WHERE message = ?').bind('global lama').first()).n).toBe(1);

  // activity: baris root tidak terlihat di Tier 2
  await db.prepare('INSERT INTO activity_log (user_id, username, action, detail) VALUES (?, ?, ?, ?)').bind(null, 'sistem', 'global-act', null).run();
  await db.prepare('INSERT INTO activity_log (user_id, username, action) VALUES (?, ?, ?)').bind(T1, 'tier1', 'login').run();
  const actT2 = (await req('GET', '/api/activity', { cookie: c2 })).data;
  expect(actT2.results.some(a => a.username === 'tier1')).toBe(false);
  expect(actT2.results.some(a => a.user_id == null)).toBe(false);
  const actT1 = (await req('GET', '/api/activity', { cookie: c1 })).data;
  expect(actT1.results.some(a => a.username === 'tier1')).toBe(true);
  expect(actT1.results.some(a => a.user_id == null)).toBe(true);

  // jobs (halaman Transfer): Tier 2 hanya melihat pekerjaannya sendiri
  await db.prepare("INSERT INTO jobs (id, type, label, status, created_by) VALUES ('j-t1', 'upload', 't1', 'done', ?)").bind(T1).run();
  await db.prepare("INSERT INTO jobs (id, type, label, status, created_by) VALUES ('j-t2', 'upload', 't2', 'done', ?)").bind(T2).run();
  const jobs2 = (await req('GET', '/api/jobs', { cookie: c2 })).data;
  expect(jobs2.map(j => j.id)).toEqual(['j-t2']);
  const jobs1 = (await req('GET', '/api/jobs', { cookie: c1 })).data;
  expect(jobs1.map(j => j.id).sort()).toEqual(['j-t1', 'j-t2']);
  expect((await req('GET', '/api/jobs/j-t1', { cookie: c2 })).status).toBe(403);
  r = await req('DELETE', '/api/jobs', { cookie: c2 });
  expect(r.status).toBe(200);
  expect((await db.prepare('SELECT COUNT(*) n FROM jobs WHERE id = ?').bind('j-t1').first()).n).toBe(1);
  expect((await db.prepare('SELECT COUNT(*) n FROM jobs WHERE id = ?').bind('j-t2').first()).n).toBe(0);

  // settings: Tier 2 kosong (hanya kuncinya sendiri), tidak mewarisi Tier 1
  r = await req('PUT', '/api/settings', { cookie: c1, body: { timezone: 'Asia/Jakarta' } });
  expect(r.status).toBe(200);
  const set2 = (await req('GET', '/api/settings', { cookie: c2 })).data;
  expect(set2.timezone).toBeUndefined();
  expect(set2.google_client_secret).toBe('t2-secret'); // milik Tier 2 (langkah 9), bukan Tier 1
  const set1 = (await req('GET', '/api/settings', { cookie: c1 })).data;
  expect(set1.timezone).toBe('Asia/Jakarta');
  expect(set1.google_client_secret).toBeUndefined();

  // 17. Edit user: ganti username, disable/enable
  const s1Id = idOf('slave1');
  r = await req('PATCH', `/api/users/${s1Id}/username`, { cookie: c1, body: { username: 'slave1-baru' } });
  expect(r.status).toBe(200);
  expect((await db.prepare('SELECT username FROM users WHERE id = ?').bind(s1Id).first()).username).toBe('slave1-baru');
  r = await req('PATCH', `/api/users/${s1Id}/username`, { cookie: c1, body: { username: 'slave2' } });
  expect(r.status).toBe(409); // duplikat
  r = await req('PATCH', `/api/users/${s1Id}/username`, { cookie: c2, body: { username: 'curi' } });
  expect(r.status).toBe(404); // lintas master

  const s2Id = idOf('slave2');
  // slave2 pernah kena import (hash 'hash-baru'), setel ulang sandi dulu biar bisa login
  r = await req('PATCH', `/api/users/${s2Id}/password`, { cookie: c2, body: { password: 'newpw123' } });
  expect(r.status).toBe(200);
  r = await req('POST', '/api/users/login', { body: { username: 'slave2', password: 'newpw123' } });
  expect(r.status).toBe(200); // baseline login OK

  r = await req('PATCH', `/api/users/${s2Id}/status`, { cookie: c2, body: { disabled: 1 } });
  expect(r.status).toBe(200);
  expect((await db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id = ?').bind(s2Id).first()).n).toBe(0); // sesi aktif dicabut
  r = await req('POST', '/api/users/login', { body: { username: 'slave2', password: 'newpw123' } });
  expect(r.status).toBe(403); // login ditolak saat disabled
  r = await req('PATCH', `/api/users/${s2Id}/status`, { cookie: c2, body: { disabled: 0 } });
  expect(r.status).toBe(200);
  r = await req('POST', '/api/users/login', { body: { username: 'slave2', password: 'newpw123' } });
  expect(r.status).toBe(200); // di-enable lagi → login pulih

  // disable diri sendiri & Tier 1 ditolak
  r = await req('PATCH', `/api/users/${idOf('tier2')}/status`, { cookie: c2, body: { disabled: 1 } });
  expect(r.status).toBe(400);
  r = await req('PATCH', `/api/users/${idOf('tier1')}/status`, { cookie: c1, body: { disabled: 1 } });
  expect(r.status).toBe(400);
  // disable slave milik master lain ditolak
  r = await req('PATCH', `/api/users/${s1Id}/status`, { cookie: c2, body: { disabled: 1 } });
  expect(r.status).toBe(404);

  // 18. API Access Tier 2: setting tak bisa mengganggu Tier 1 / akun lain

  // Tier 2 mematikan API-nya sendiri → hanya kunci `<key>:<id>` yang tertulis
  r = await req('PUT', '/api/api-keys/settings', { cookie: c2, body: { api_enabled: '0', api_default_rate_limit: '99' } });
  expect(r.status).toBe(200);
  expect((await db.prepare("SELECT value FROM settings WHERE key = 'api_enabled'").first())?.value).not.toBe('0'); // global tak tersentuh
  expect((await db.prepare('SELECT value FROM settings WHERE key = ?').bind(`api_enabled:${idOf('tier2')}`).first()).value).toBe('0');
  const cfg1 = (await req('GET', '/api/api-keys/settings', { cookie: c1 })).data;
  expect(cfg1.api_enabled).not.toBe('0'); // Tier 1 tetap baca global

  // key Tier 2 mati, key Tier 1 tetap hidup
  expect(await v1Accounts(raw2)).toEqual([]); // key Tier 2 mati (401) — sakelar per pemilik berlaku
  expect(await v1Accounts(raw1)).toEqual(['baru@drive.test', 'owner1@drive.test', 'owner2@drive.test']); // key Tier 1 tetap hidup, global

  // Tier 2 tidak bisa mengubah/melihat setting API Tier 1 lewat PATCH key
  r = await req('PATCH', `/api/api-keys/${t1Key.id}`, { cookie: c2, body: { name: 'dicuri' } });
  expect(r.status).toBe(404);

  // pulihkan: API Tier 2 nyala lagi
  r = await req('PUT', '/api/api-keys/settings', { cookie: c2, body: { api_enabled: '1' } });
  expect(r.status).toBe(200);
  expect(await v1Accounts(raw2)).toEqual(['baru@drive.test', 'owner2@drive.test']); // key Tier 2 hidup lagi
  expect((await db.prepare("SELECT value FROM settings WHERE key = 'api_enabled'").first())?.value).not.toBe('1'); // global tetap tak tersentuh

  // 19. Tier 1 membuat Slave dengan pilihan induk (Tier 1 / Tier 2), Tier 2 hanya untuk dirinya
  const mkSlave = (cookie, username, body) => req('POST', '/api/users', { cookie, body: { username, password: 'tes12345', permissions: ['drive:view', 'share:view'], role: 'slave', ...body } });

  // Tier 1 membuat Slave yang menginduk pada Tier 2
  r = await mkSlave(c1, 'slave_t2a', { parent_id: idOf('tier2') });
  expect(r.status).toBe(200);
  expect((await db.prepare('SELECT parent_id FROM users WHERE username = ?').bind('slave_t2a').first()).parent_id).toBe(idOf('tier2'));
  // Tier 2 melihat slavenya sendiri, izin sesuai permintaan
  expect(((await req('GET', '/api/users', { cookie: c2 })).data || []).some(u => u.username === 'slave_t2a')).toBe(true);
  const t2SlaveId = (await db.prepare('SELECT id FROM users WHERE username = ?').bind('slave_t2a').first()).id;
  expect((await db.prepare('SELECT permission FROM user_permissions WHERE user_id = ?').bind(t2SlaveId).all()).results.map(x => x.permission).sort())
    .toEqual(['drive:view', 'share:view']);

  // induk tidak valid: bukan master / tidak ada → 400
  r = await mkSlave(c1, 'slave_bad1', { parent_id: s1Id });
  expect(r.status).toBe(400);
  r = await mkSlave(c1, 'slave_bad2', { parent_id: 999999 });
  expect(r.status).toBe(400);

  // Tier 2 membuat Slave: parent_id milik Tier 1 diabaikan → selalu induk diri sendiri
  r = await mkSlave(c2, 'slave_t2b', { parent_id: idOf('tier1') });
  expect(r.status).toBe(200);
  expect((await db.prepare('SELECT parent_id FROM users WHERE username = ?').bind('slave_t2b').first()).parent_id).toBe(idOf('tier2'));
  // Tier 1 tetap bisa membuat Slave untuk dirinya sendiri (opsi Tier 1)
  r = await mkSlave(c1, 'slave_r1', { parent_id: idOf('tier1') });
  expect(r.status).toBe(200);
  expect((await db.prepare('SELECT parent_id FROM users WHERE username = ?').bind('slave_r1').first()).parent_id).toBe(idOf('tier1'));

  // 20. Fitur Tier 2 per akun: wajib tak bisa dimatikan, hanya Tier 1 yang mengatur
  const featOf = async (uid, cookie) => {
    const list = (await req('GET', '/api/users', { cookie })).data;
    return list.find(u => Number(u.id) === Number(uid))?.disabled_features;
  };

  // default: belum pernah diatur → semua fitur non-wajib aktif
  expect(await featOf(idOf('tier2'), c1)).toEqual([]);

  // Tier 2 tak boleh mengatur fiturnya sendiri
  expect((await req('PUT', `/api/users/${idOf('tier2')}/features`, { cookie: c2, body: { disabled: [] } })).status).toBe(403);
  // Tier 1 bukan Tier 2 → ditolak
  expect((await req('PUT', `/api/users/${idOf('tier1')}/features`, { cookie: c1, body: { disabled: [] } })).status).toBe(400); // Tier 1 = 'tier1'
  // mematikan fitur wajib → tolak
  expect((await req('PUT', `/api/users/${idOf('tier2')}/features`, { cookie: c1, body: { disabled: ['trash'] } })).status).toBe(400);

  // /me membawa daftar pembatasan untuk client
  expect((await req('GET', '/api/users/me', { cookie: c2 })).data.restricted_features).toEqual([]);

  // default: semua fitur non-wajib aktif untuk Tier 2
  expect((await req('GET', '/api/share/list', { cookie: c2 })).status).toBe(200);
  expect((await req('GET', '/api/share/list', { cookie: c1 })).status).toBe(200);
  expect((await req('GET', '/api/api-keys', { cookie: c2 })).status).toBe(200);
  expect(await v1Accounts(raw2)).toEqual(['baru@drive.test', 'owner2@drive.test']);

  // Tier 1 mematikan API Access + File Share untuk akun Tier 2 ini saja
  r = await req('PUT', `/api/users/${idOf('tier2')}/features`, { cookie: c1, body: { disabled: ['api-access', 'file-share'] } });
  expect(r.status).toBe(200);
  expect(await featOf(idOf('tier2'), c1)).toEqual(['api-access', 'file-share']); // tersimpan per akun
  expect((await req('GET', '/api/users/me', { cookie: c2 })).data.restricted_features).toEqual(['api-access', 'file-share']);
  expect((await req('GET', '/api/api-keys', { cookie: c2 })).status).toBe(403);
  expect(await v1Accounts(raw2)).toEqual([]); // kunci API Tier 2 ikut mati
  expect((await req('GET', '/api/api-keys', { cookie: c1 })).status).toBe(200); // Tier 1 tetap
  expect((await req('GET', '/api/share/list', { cookie: c1 })).status).toBe(200);

  // Tier 1 menyalakan lagi semua fitur akun itu
  r = await req('PUT', `/api/users/${idOf('tier2')}/features`, { cookie: c1, body: { disabled: [] } });
  expect(r.status).toBe(200);
  expect((await req('GET', '/api/api-keys', { cookie: c2 })).status).toBe(200);
  expect(await v1Accounts(raw2)).toEqual(['baru@drive.test', 'owner2@drive.test']);
  expect((await req('GET', '/api/share/list', { cookie: c2 })).status).toBe(200);

  // 21. Slave di bawah Tier 2 tak bisa diberi izin fitur yang dimatikan induknya
  const permsOf = async (id) => (await db.prepare('SELECT permission FROM user_permissions WHERE user_id = ?').bind(id).all())
    .results.map(x => x.permission).sort();

  r = await req('PUT', `/api/users/${idOf('tier2')}/features`, { cookie: c1, body: { disabled: ['file-share'] } });
  expect(r.status).toBe(200);

  // Tier 1 membuat slave induk Tier 2 dengan izin share → dibuang server
  r = await mkSlave(c1, 'slave_cap1', { parent_id: idOf('tier2'), permissions: ['drive:view', 'share:view', 'admin:manage_api'] });
  expect(r.status).toBe(200);
  const cap1 = (await db.prepare('SELECT id FROM users WHERE username = ?').bind('slave_cap1').first()).id;
  expect(await permsOf(cap1)).toEqual(['admin:manage_api', 'drive:view']); // share gugur; api-access masih aktif → admin:manage_api tetap

  // Tier 2 membuat slave sendiri → share juga dibuang
  r = await mkSlave(c2, 'slave_cap2', { permissions: ['share:manage', 'drive:preview'] });
  expect(r.status).toBe(200);
  const cap2 = (await db.prepare('SELECT id FROM users WHERE username = ?').bind('slave_cap2').first()).id;
  expect(await permsOf(cap2)).toEqual(['drive:preview']);

  // PUT izin eksplisit menyertakan share → ikut dibuang (tak ada jalan pintas lewat API)
  r = await req('PUT', `/api/users/${cap1}/permissions`, { cookie: c1, body: { permissions: ['share:view', 'drive:rename'] } });
  expect(r.status).toBe(200);
  expect(await permsOf(cap1)).toEqual(['drive:rename']);

  // Tier 1 menyalakan lagi File Share → slave baru boleh dapat izin share
  r = await req('PUT', `/api/users/${idOf('tier2')}/features`, { cookie: c1, body: { disabled: [] } });
  expect(r.status).toBe(200);
  r = await mkSlave(c1, 'slave_cap3', { parent_id: idOf('tier2'), permissions: ['share:view'] });
  expect(r.status).toBe(200);
  const cap3 = (await db.prepare('SELECT id FROM users WHERE username = ?').bind('slave_cap3').first()).id;
  expect(await permsOf(cap3)).toEqual(['share:view']);
}, 30000);
