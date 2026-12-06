import { test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDB } from '../src/db/index.js';
import { createApp } from '../src/app.js';

// Wrapper async seperti src/db/local.js, ke file DB sementara.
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
  dir = mkdtempSync(join(tmpdir(), 'udrive-clean-'));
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

async function addAccount(email, accessToken, ownerId, primary = false) {
  await db.prepare(
    'INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, owner_id, storage_limit, storage_used, file_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(email, email.split('@')[0], accessToken, 'refresh', Date.now() + 3600000, primary ? 1 : 0, ownerId, 100, 10, 2).run();
}

test('clean all hanya menghapus isi Shared Folder, bukan seluruh drive akun', async () => {
  await req('POST', '/api/users/setup', { body: { username: 'root', password: 'secret1' } });
  const cookie = (await req('POST', '/api/users/login', { body: { username: 'root', password: 'secret1' } })).cookie;

  const rootUser = await db.prepare("SELECT id FROM users WHERE username = 'root'").first();
  await addAccount('a@x.test', 'access-A', rootUser.id, true);
  await addAccount('b@x.test', 'access-B', rootUser.id);
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_folder_id', 'SHARED')").run();

  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const auth = opts.headers?.Authorization || '';
    calls.push({ url: u, method: opts.method || 'GET', auth });

    if (u.includes('/about')) {
      return { ok: true, json: async () => ({ storageQuota: { limit: '100', usage: '10' } }) };
    }
    // Pemilik folder bersama = akun A.
    if (/files\/SHARED\?fields=owners/.test(u)) {
      return { ok: true, json: async () => (auth.includes('access-A') ? { owners: [{ emailAddress: 'a@x.test' }] } : {}) };
    }
    if (u.includes('/files?q=')) {
      const q = decodeURIComponent(u);
      const inShared = q.includes("'SHARED' in parents");
      const trashed = q.includes('trashed = true');
      if (!inShared || trashed) return { ok: true, json: async () => ({ files: [] }) };
      // Tiap akun hanya melihat item miliknya sendiri di folder bersama.
      const files = auth.includes('access-A')
        ? [{ id: 'fA', name: 'a.pdf', mimeType: 'application/pdf', parents: ['SHARED'] }]
        : [{ id: 'fB', name: 'b.pdf', mimeType: 'application/pdf', parents: ['SHARED'] }];
      return { ok: true, json: async () => ({ files }) };
    }
    if ((opts.method || 'GET') === 'DELETE') {
      return { ok: true, status: 204, json: async () => ({}) };
    }
    return { ok: true, json: async () => ({}) };
  };

  try {
    const r = await req('POST', '/api/accounts/clean-all', { body: { confirmation: 'CLEAN ALL' }, cookie });
    expect(r.status).toBe(200);
    expect(r.data.sharedFolderId).toBe('SHARED');
    expect(r.data.deleted).toBe(2);
    expect(r.data.accounts.every(a => a.mode === 'shared-folder-only')).toBe(true);

    // Listing penghapusan (halaman ber-nextPageToken); hitungan kuota di /about
    // memakai query lain dan tidak dihitung.
    const listings = calls.filter(c => c.url.includes('/files?q=') && c.url.includes('nextPageToken'));
    expect(listings.length).toBe(4); // 2 akun x (trashed false, true)
    for (const c of listings) {
      const q = decodeURIComponent(c.url);
      expect(q).toContain("'SHARED' in parents");
      expect(q).toContain("'me' in owners");
    }

    const deleted = calls.filter(c => c.method === 'DELETE').map(c => c.url.split('/').pop().split('?')[0]);
    expect(deleted.sort()).toEqual(['fA', 'fB']);
  } finally {
    globalThis.fetch = realFetch;
  }
});