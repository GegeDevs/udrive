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

test('clean all hanya di dalam Shared Folder dan memakai akun pemilik tiap item', async () => {
  await req('POST', '/api/users/setup', { body: { username: 'root', password: 'secret1' } });
  const cookie = (await req('POST', '/api/users/login', { body: { username: 'root', password: 'secret1' } })).cookie;

  const rootUser = await db.prepare("SELECT id FROM users WHERE username = 'root'").first();
  await addAccount('a@x.test', 'access-A', rootUser.id, true);
  await addAccount('b@x.test', 'access-B', rootUser.id);
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_folder_id', 'SHARED')").run();

  const realFetch = globalThis.fetch;
  const calls = [];
  const folder = { mimeType: 'application/vnd.google-apps.folder' };
  const file = (id, name, email) => ({ id, name, mimeType: 'application/pdf', parents: ['SHARED'], owners: [{ emailAddress: email }] });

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
      if (q.includes('trashed = true')) return { ok: true, json: async () => ({ files: [] }) };
      // Isi folder bersama: file milik A, file milik B, dan folder milik A yang
      // berisi file milik B (kepemilikan campur dalam satu pohon).
      if (q.includes("'SHARED' in parents")) {
        return { ok: true, json: async () => ({ files: [
          file('fA', 'a.pdf', 'a@x.test'),
          file('fB', 'b.pdf', 'b@x.test'),
          { id: 'd1', name: 'folder-a', ...folder, parents: ['SHARED'], owners: [{ emailAddress: 'a@x.test' }] }
        ] }) };
      }
      if (q.includes("'d1' in parents")) {
        return { ok: true, json: async () => ({ files: [file('fN', 'nested-b.pdf', 'b@x.test')] }) };
      }
      return { ok: true, json: async () => ({ files: [] }) };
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
    expect(r.data.ownerEmail).toBe('a@x.test');
    expect(r.data.deleted).toBe(4);
    expect(r.data.failed).toBe(0);
    expect(r.data.accounts.every(a => a.mode === 'shared-folder-only')).toBe(true);

    // Listing penelusuran penghapusan (ber-nextPageToken); hitungan kuota di
    // /about memakai query 'me' in owners sendiri dan bukan bagian penghapusan.
    const listings = calls.filter(c => c.url.includes('/files?q=') && c.url.includes('nextPageToken'));
    expect(listings.length).toBeGreaterThan(0);
    for (const c of listings) {
      const q = decodeURIComponent(c.url);
      expect(q).not.toContain("'me' in owners");
      expect(q.includes("'SHARED' in parents") || q.includes("'d1' in parents")).toBe(true);
    }

    // Tiap item dihapus dengan token akun pemiliknya; folder terakhir.
    const deletes = calls.filter(c => c.method === 'DELETE').map(c => ({
      id: c.url.split('/').pop().split('?')[0],
      owner: c.auth.includes('access-A') ? 'A' : c.auth.includes('access-B') ? 'B' : null
    }));
    expect(deletes.length).toBe(4);
    // Semua file dulu (dari yang terdalam), folder dihapus terakhir.
    expect(deletes.slice(0, 3).map(d => d.id).sort()).toEqual(['fA', 'fB', 'fN']);
    expect(deletes.slice(0, 3).map(d => d.owner).sort()).toEqual(['A', 'B', 'B']);
    expect(deletes[3]).toEqual({ id: 'd1', owner: 'A' });
  } finally {
    globalThis.fetch = realFetch;
  }
});