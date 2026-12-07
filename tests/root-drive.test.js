import { test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDB } from '../src/db/index.js';
import { createApp } from '../src/app.js';

// Wrapper async seperti src/db/local.js, ke file DB sementara (sama seperti
// tests/storage-stats.test.js).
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
  dir = mkdtempSync(join(tmpdir(), 'udrive-root-'));
  db = makeDb(join(dir, 'test.db'));
  await initDB(db);
  app = createApp(db, { GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function req(method, path, { body, cookie, form, headers } = {}) {
  const res = await app.request(path, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(headers || {})
    },
    body: form || (body ? JSON.stringify(body) : undefined)
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data, cookie: res.headers.get('set-cookie'), headers: res.headers };
}

async function login(username, password) {
  const r = await req('POST', '/api/users/login', { body: { username, password } });
  expect(r.status).toBe(200);
  return r.cookie;
}

async function addAccount(ownerId, email, token, { primary = false, limit = 1000, used = 0 } = {}) {
  await db.prepare(
    'INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, owner_id, storage_limit, storage_used, file_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)'
  ).bind(email, email.split('@')[0], token, 'refresh', Date.now() + 3600000, primary ? 1 : 0, ownerId, limit, used).run();
  return (await db.prepare('SELECT id FROM accounts WHERE email = ?').bind(email).first()).id;
}

const folder = (id, name) => ({ id, name, mimeType: 'application/vnd.google-apps.folder' });
const file = (id, name) => ({ id, name, mimeType: 'text/plain', size: '12' });

test('Root Drive: daftar per akun, Shared Folder disembunyikan, petunjuk akun divalidasi', async () => {
  await req('POST', '/api/users/setup', { body: { username: 'root', password: 'secret1' } });
  const cRoot = await login('root', 'secret1');
  const rootId = (await req('GET', '/api/users', { cookie: cRoot })).data.find(u => u.username === 'root').id;

  await req('POST', '/api/users', { cookie: cRoot, body: { username: 't2', password: 'secret2', role: 'master' } });
  const cT2 = await login('t2', 'secret2');
  const t2Id = (await req('GET', '/api/users', { cookie: cT2 })).data.find(u => u.username === 't2').id;

  const accA = await addAccount(rootId, 'a@drive.test', 'tok-a', { primary: true, used: 100 });
  const accB = await addAccount(rootId, 'b@drive.test', 'tok-b');
  const accT2 = await addAccount(t2Id, 't2@drive.test', 'tok-t2', { primary: true });

  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_folder_id', 'SHARED')").run();
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('share_folder_id', 'SHARE')").run();

  const tree = {
    root: [folder('SHARED', 'Shared UDrive'), file('B1', 'b1.txt')],
    SHARED: [file('S1', 's1.txt'), folder('SHARE', 'File Share')],
    SUBF: [file('C1', 'c1.txt')]
  };

  const realFetch = globalThis.fetch;
  const calls = [];
  let uploaded = null;
  let md5 = 'm1';
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const auth = opts.headers?.Authorization || null;
    calls.push({ url: u, auth });
    if (u.includes('/upload/drive/v3/files')) {
      uploaded = { auth, body: opts.body };
      return { ok: true, json: async () => ({ id: 'NEW1', name: 'baru.txt', mimeType: 'text/plain' }) };
    }
    // Permintaan metadata file (dipakai cek sidik jari pratinjau).
    if (/files\/[^/?]+\?fields=/.test(u)) {
      return { ok: true, json: async () => ({ name: 'b1.txt', mimeType: 'text/plain', size: '12', md5Checksum: md5 }) };
    }
    const parent = decodeURIComponent(u).match(/'([^']+)' in parents/)?.[1];
    return { ok: true, json: async () => ({ files: tree[parent] || [] }) };
  };

  try {
    // Akar Root Drive akun B: Shared Folder tidak ikut tampil.
    let r = await req('GET', `/api/files?root=1&accountId=${accB}`, { cookie: cRoot });
    expect(r.status).toBe(200);
    expect(r.data.map(f => f.name)).toEqual(['b1.txt']);
    expect(calls.at(-1).auth).toBe('Bearer tok-b');

    // Subfolder: hanya folder File Share yang tetap disembunyikan.
    r = await req('GET', `/api/files?root=1&accountId=${accB}&folderId=SHARED`, { cookie: cRoot });
    expect(r.data.map(f => f.name)).toEqual(['s1.txt']);

    // Master Tier 2 tak bisa memakai akun Tier 1 lewat petunjuk → jatuh ke akun sendiri.
    r = await req('GET', `/api/files?root=1&accountId=${accA}`, { cookie: cT2 });
    expect(r.status).toBe(200);
    expect(calls.at(-1).auth).toBe('Bearer tok-t2');

    // Root (Tier 1) memang melihat semua database drive, jadi petunjuk apa pun sah.
    r = await req('GET', `/api/files?root=1&accountId=${accT2}`, { cookie: cRoot });
    expect(r.status).toBe(200);
    expect(calls.at(-1).auth).toBe('Bearer tok-t2');

    // Mode biasa (tanpa root=1): folder File Share juga disembunyikan, termasuk
    // untuk master (dulu hanya disembunyikan dari slave).
    r = await req('GET', '/api/files', { cookie: cRoot });
    expect(r.data.map(f => f.name)).toEqual(['s1.txt']);
    expect(r.data.map(f => f.id)).not.toContain('SHARE');
    expect(decodeURIComponent(calls.at(-1).url)).toContain("'SHARED' in parents");

    // Pratinjau (dan thumbnail) memakai akun Root Drive lewat petunjuk ?accountId=.
    r = await req('GET', `/api/files/B1/preview?accountId=${accB}`, { cookie: cRoot });
    expect(r.status).toBe(200);
    expect(calls.at(-1).auth).toBe('Bearer tok-b');

    // Cache browser dipakai hanya bila md5 file di Drive masih sama (304);
    // md5 berubah → unduh ulang (200).
    expect(r.headers.get('cache-control')).toBe('private, no-cache');
    const etag = r.headers.get('etag');
    expect(etag).toBe('"B1-m1"');
    r = await req('GET', `/api/files/B1/preview?accountId=${accB}`, { cookie: cRoot, headers: { 'If-None-Match': etag } });
    expect(r.status).toBe(304);
    md5 = 'm2';
    r = await req('GET', `/api/files/B1/preview?accountId=${accB}`, { cookie: cRoot, headers: { 'If-None-Match': etag } });
    expect(r.status).toBe(200);
    expect(r.headers.get('etag')).toBe('"B1-m2"');

    // Unggahan Root Drive mendarat di akun yang dipilih, tanpa cek share folder.
    const form = new FormData();
    form.append('file', new Blob(['hello'], { type: 'text/plain' }), 'baru.txt');
    form.append('folderId', 'root');
    // Tanpa petunjuk akun: ditolak, bukan mendarat di akun acak.
    const noHint = new FormData();
    noHint.append('file', new Blob(['hello'], { type: 'text/plain' }), 'baru.txt');
    noHint.append('folderId', 'root');
    r = await req('POST', '/api/files/upload', { cookie: cRoot, form: noHint });
    expect(r.status).toBe(400);
    r = await req('POST', `/api/files/upload?accountId=${accB}`, { cookie: cRoot, form });
    expect(r.status).toBe(200);
    expect(uploaded.auth).toBe('Bearer tok-b');
    expect(r.data.id).toBe('NEW1');
  } finally {
    globalThis.fetch = realFetch;
  }

  const owner = await db.prepare('SELECT account_id FROM file_owners WHERE file_id = ?').bind('NEW1').first();
  expect(owner.account_id).toBe(accB);
  const acc = await db.prepare('SELECT storage_used FROM accounts WHERE id = ?').bind(accB).first();
  expect(acc.storage_used).toBe(5);
  // Akun primary tidak tersentuh.
  expect((await db.prepare('SELECT storage_used FROM accounts WHERE id = ?').bind(accA).first()).storage_used).toBe(100);
});