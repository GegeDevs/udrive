import { test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDB } from '../src/db/index.js';
import { createApp } from '../src/app.js';

// Wrapper async seperti src/db/local.js (pola tests/root-drive.test.js).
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
  dir = mkdtempSync(join(tmpdir(), 'udrive-webdav-'));
  db = makeDb(join(dir, 'test.db'));
  await initDB(db);
  app = createApp(db, { GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function req(method, path, { body, cookie, headers } = {}) {
  const res = await app.request(path, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(headers || {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data, cookie: res.headers.get('set-cookie') };
}

async function addAccount(email, token, { primary = false, limit = 1000, used = 0 } = {}) {
  await db.prepare(
    'INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, storage_limit, storage_used, file_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)'
  ).bind(email, email.split('@')[0], token, 'refresh', Date.now() + 3600000, primary ? 1 : 0, limit, used).run();
  return (await db.prepare('SELECT id FROM accounts WHERE email = ?').bind(email).first()).id;
}

test('WebDAV PUT memakai akun beruang lega, bukan primary/pemilik Shared Folder', async () => {
  await req('POST', '/api/users/setup', { body: { username: 'root', password: 'secret1' } });
  const cRoot = (await req('POST', '/api/users/login', { body: { username: 'root', password: 'secret1' } })).cookie;

  const accP = await addAccount('p@drive.test', 'tok-p', { primary: true, used: 100 });
  const accO = await addAccount('o@drive.test', 'tok-o');
  const accB = await addAccount('b@drive.test', 'tok-b');

  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_folder_id', 'SHARED')").run();
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_folder_id:1', 'SHARED')").run();

  const realFetch = globalThis.fetch;
  const calls = [];
  let uploaded = null;
  const tree = { SHARED: [] };

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const auth = opts.headers?.Authorization || null;
    calls.push({ url: u, auth });
    if (u.includes('/upload/drive/v3/files')) {
      uploaded = { auth };
      return { ok: true, json: async () => ({ id: 'NEW1', name: 'baru.txt', mimeType: 'text/plain', size: '5' }) };
    }
    // Cek akses tulis akun ke folder bersama + pencarian pemilik folder.
    if (u.includes('/files/SHARED?fields=')) {
      const wantOwners = decodeURIComponent(u).includes('owners(emailAddress)');
      return {
        ok: true,
        json: async () => ({
          id: 'SHARED',
          mimeType: 'application/vnd.google-apps.folder',
          capabilities: { canAddChildren: true },
          ...(wantOwners ? { owners: [{ emailAddress: 'o@drive.test' }] } : {})
        })
      };
    }
    // Kuota live per akun: hanya b@drive.test yang punya ruang.
    if (u.includes('/about')) {
      const token = String(auth).replace('Bearer ', '');
      const q = { 'tok-p': { limit: 1000, usage: 900 }, 'tok-o': { limit: 1000, usage: 950 }, 'tok-b': { limit: 1000, usage: 10 } }[token] || { limit: 1000, usage: 1000 };
      return { ok: true, json: async () => ({ storageQuota: { limit: String(q.limit), usage: String(q.usage) } }) };
    }
    const parent = decodeURIComponent(u).match(/'([^']+)' in parents/)?.[1];
    return { ok: true, json: async () => ({ files: tree[parent] || [] }) };
  };

  try {
    // Pemilik Shared Folder (o@drive.test) dilaporkan Drive lewat owners(emailAddress),
    // jadi ia harus dilewati walau punya ruang paling lega sesudah primary (50 B).
    const basic = 'Basic ' + Buffer.from(`root:${cRoot.split('=')[1].split(';')[0]}`).toString('base64');
    const r = await app.request('/webdav/baru.txt', {
      method: 'PUT',
      headers: { Authorization: basic, 'Content-Type': 'text/plain', Host: 'localhost' },
      body: 'hello'
    });
    expect(r.status).toBe(201);
    expect(uploaded.auth).toBe('Bearer tok-b');

    const owner = await db.prepare('SELECT account_id FROM file_owners WHERE file_id = ?').bind('NEW1').first();
    expect(owner.account_id).toBe(accB);
    // 10 = angka live dari Drive yang disimpan refreshAccountQuota, +5 byte file.
    expect((await db.prepare('SELECT storage_used FROM accounts WHERE id = ?').bind(accB).first()).storage_used).toBe(15);
    // Primary tidak tersentuh.
    expect((await db.prepare('SELECT storage_used FROM accounts WHERE id = ?').bind(accP).first()).storage_used).toBe(100);
  } finally {
    globalThis.fetch = realFetch;
  }
});
