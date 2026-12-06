import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDB } from '../src/db/index.js';
import { selectAccount } from '../src/services/account-selector.js';

// Wrapper async seperti src/db/local.js.
function makeDb(path) {
  const sqlite = new Database(path);
  const wrap = (stmt) => ({
    bind(...a) { return { first: () => Promise.resolve(stmt.get(...a) || null), all: () => Promise.resolve({ results: stmt.all(...a) }), run: () => Promise.resolve({ meta: stmt.run(...a) }) }; },
    first: () => Promise.resolve(stmt.get() || null),
    all: () => Promise.resolve({ results: stmt.all() }),
    run: () => Promise.resolve({ meta: stmt.run() })
  });
  return { prepare: (sql) => wrap(sqlite.prepare(sql)), exec: (sql) => { sqlite.exec(sql); return Promise.resolve(); } };
}

test('upload memilih akun dari kuota live, bukan angka DB', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'udrive-quota-'));
  const db = makeDb(join(dir, 'test.db'));
  await initDB(db);

  await db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('root', 'x', 'master')").run();
  const root = await db.prepare("SELECT id FROM users WHERE username = 'root'").first();
  const user = { id: root.id, role: 'master', permissions: [] };

  const addAcc = (email, token, limit, used) => db.prepare(
    "INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, owner_id, storage_limit, storage_used) VALUES (?, ?, ?, 'r', ?, 0, ?, ?, ?)"
  ).bind(email, email, token, Date.now() + 3600000, root.id, limit, used).run();
  // DB mengira akun A paling lega; kenyataan di Drive sudah hampir penuh.
  await addAcc('a@x.test', 'access-A', 100, 10);
  await addAcc('b@x.test', 'access-B', 100, 90);

  const live = { 'access-A': { limit: 100, usage: 96 }, 'access-B': { limit: 100, usage: 20 } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).includes('/about')) {
      const token = (opts.headers?.Authorization || '').replace('Bearer ', '');
      const q = live[token] || { limit: 100, usage: 100 };
      return { ok: true, json: async () => ({ storageQuota: { limit: String(q.limit), usage: String(q.usage) } }) };
    }
    return { ok: true, json: async () => ({}) };
  };

  try {
    // File 50: A cuma sisa 4 (live), B sisa 80 -> harus pindah ke B.
    const picked = await selectAccount({}, db, 50, user);
    expect(picked.email).toBe('b@x.test');
    expect(picked.storage_used).toBe(20);

    // Angka live tersimpan, jadi tampilan kuota ikut segar.
    const row = await db.prepare("SELECT storage_used FROM accounts WHERE email = 'b@x.test'").first();
    expect(row.storage_used).toBe(20);

    // File 90 tidak muat di mana pun menurut kuota live.
    expect(await selectAccount({}, db, 90, user)).toBe(null);

    // Drive tak terjangkau: kembali ke angka DB, bukan gagal. A disetel lega di
    // DB (sisa 90) sementara angka live-nya tadi cuma sisa 4.
    await db.prepare("UPDATE accounts SET storage_used = 10 WHERE email = 'a@x.test'").run();
    globalThis.fetch = async () => { throw new Error('network down'); };
    const fallback = await selectAccount({}, db, 50, user);
    expect(fallback.email).toBe('a@x.test');
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
test('akun primary dan pemilik Shared Folder tidak dipakai untuk upload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'udrive-owner-'));
  const db = makeDb(join(dir, 'test.db'));
  await initDB(db);

  await db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('root', 'x', 'master')").run();
  const root = await db.prepare("SELECT id FROM users WHERE username = 'root'").first();
  const user = { id: root.id, role: 'master', permissions: [] };
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_folder_id', 'SHARED')").run();

  const addAcc = (email, token, limit, used, primary = false) => db.prepare(
    "INSERT INTO accounts (email, display_name, access_token, refresh_token, token_expiry, is_primary, owner_id, storage_limit, storage_used) VALUES (?, ?, ?, 'r', ?, ?, ?, ?, ?)"
  ).bind(email, email, token, Date.now() + 3600000, primary ? 1 : 0, root.id, limit, used).run();
  await addAcc('p@x.test', 'access-P', 1000, 0, true);   // primary: lega, tapi dilarang
  await addAcc('o@x.test', 'access-O', 1000, 0);          // pemilik Shared Folder: lega, tapi dilarang
  await addAcc('c@x.test', 'access-C', 100, 90);          // sisa 10

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/files/SHARED')) return { ok: true, json: async () => ({ owners: [{ emailAddress: 'o@x.test' }] }) };
    if (u.includes('/about')) {
      const token = (opts.headers?.Authorization || '').replace('Bearer ', '');
      const q = { 'access-P': { limit: 1000, usage: 0 }, 'access-O': { limit: 1000, usage: 0 }, 'access-C': { limit: 100, usage: 90 } }[token] || { limit: 100, usage: 100 };
      return { ok: true, json: async () => ({ storageQuota: { limit: String(q.limit), usage: String(q.usage) } }) };
    }
    return { ok: true, json: async () => ({}) };
  };

  try {
    // File 5 muat di primary dan pemilik folder, tapi harus jatuh ke akun ketiga.
    const picked = await selectAccount({}, db, 5, user);
    expect(picked.email).toBe('c@x.test');

    // Tak ada akun lain yang cukup: gagal, bukan memakai primary/pemilik folder.
    expect(await selectAccount({}, db, 50, user)).toBe(null);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
