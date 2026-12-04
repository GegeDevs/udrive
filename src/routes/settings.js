import { Hono } from 'hono';
import { requireAuth, requireAnyMaster, ALL_PERMISSIONS, scoped, driveOwnerId } from '../middleware/auth.js';
import { getSharedFolderId } from '../services/shared-folder.js';
import { runKeepAlive } from '../services/keep-alive.js';
import { rescheduleKeepAliveScheduler } from '../services/keep-alive-scheduler.js';
import { logActivity, logSystem } from '../services/logger.js';
import { shareFolder, ensureAccountFolderAccess } from '../services/google-drive.js';
import { CONFIG_KEYS, invalidateAppConfig } from '../services/app-config.js';

const settings = new Hono();

const EXPORT_TABLES = ['accounts', 'settings', 'file_owners', 'users', 'user_permissions'];

// Nilai rahasia tidak pernah dikirim ke client; hanya penanda sudah diisi.
const SECRET_KEYS = ['ai_api_key'];

function maskSecrets(obj) {
  for (const key of SECRET_KEYS) {
    if (obj[key] === undefined) continue;
    obj[`${key}_set`] = obj[key] === '' ? '0' : '1';
    delete obj[key];
  }
  return obj;
}

settings.get('/', async (c) => {
  const user = c.get('user');
  const err = requireAuth(c, user);
  if (err) return err;

  const db = c.get("db");
  const obj = {};
  // Master Tier 2: hanya kunci miliknya sendiri (`<key>:<id>`).
  // Belum pernah diisi = kosong = default — tidak mewarisi setting Tier 1.
  if (user?.parent_id != null) {
    const me = String(user.id);
    const { results: own } = await db.prepare(
      "SELECT key, value FROM settings WHERE key LIKE '%:' || ? AND key NOT LIKE 'dl_token:%' AND key NOT LIKE 'csrf:%'"
    ).bind(me).all();
    for (const row of own) obj[row.key.slice(0, row.key.length - me.length - 1)] = row.value;
    return c.json(maskSecrets(obj));
  }
  const { results } = await db.prepare("SELECT key, value FROM settings WHERE key NOT LIKE '%:%'").all();
  for (const row of results) obj[row.key] = row.value;
  const mine = await getSharedFolderId(db, user);
  if (mine) obj.shared_folder_id = mine;
  return c.json(maskSecrets(obj));
});

settings.put('/', async (c) => {
  const user = c.get('user');
  const err = requireAuth(c, user);
  if (err) return err;

  const db = c.get("db");
  const body = await c.req.json();
  const ownerKey = key => user?.parent_id != null
    ? `${key}:${user.id}` // Tier 2: semua kunci miliknya sendiri
    : (key === 'shared_folder_id' ? `${key}:${driveOwnerId(user)}` : key);
  for (const [key, value] of Object.entries(body)) {
    await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind(ownerKey(key), String(value)).run();
  }

  // Invalidate cached app config so OAuth/Turnstile settings take effect
  // immediately (no restart needed)
  if (Object.keys(body).some(k => k in CONFIG_KEYS)) {
    invalidateAppConfig();
  }

  // Reschedule keep-alive immediately when its weekday schedule changes (no restart needed)
  if (body.keepalive_days !== undefined) {
    await rescheduleKeepAliveScheduler();
  }

  // Auto-share folder when shared_folder_id is updated
  if (body.shared_folder_id) {
    const folderId = body.shared_folder_id;
    const primary = await db.prepare(scoped(user, 'SELECT id FROM accounts WHERE is_primary = 1')).first();
    if (primary) {
      // Validate the folder exists and primary can access it
      const folderValid = await ensureAccountFolderAccess(c.env, db, primary.id, folderId, user);
      if (!folderValid) {
        return c.json({ error: 'Shared folder not found or inaccessible. Verify the folder ID is correct and the primary account owns it.' }, 400);
      }

      const { results: nonPrimary } = await db.prepare(scoped(user, 'SELECT id, email FROM accounts WHERE is_primary = 0')).all();
      for (const acc of nonPrimary) {
        try {
          await shareFolder(c.env, db, primary.id, folderId, acc.email);
        } catch {}
      }
      if (nonPrimary.length > 0) {
        await logSystem(db, 'info', 'Auto-shared folder to all accounts', `folder: ${folderId}, accounts: ${nonPrimary.length}`, user.id);
      }
    }
  }

  return c.json({ success: true });
});

settings.post('/keepalive', async (c) => {
  const user = c.get('user');
  const err = requireAuth(c, user);
  if (err) return err;

  const results = await runKeepAlive(c.env, c.get("db"));
  return c.json({ success: true, results });
});

// Semua master hanya mengexport/mengimport irisan miliknya sendiri, supaya
// tidak membocorkan dan tidak menimpa data master lain.
// Root memegang data legacy tanpa owner (owner_id/parent_id NULL).
async function sliceSql(table, user) {
  const root = user.parent_id == null;
  const me = user.id;
  switch (table) {
    case 'accounts':
      return root
        ? { sql: `SELECT * FROM accounts WHERE owner_id = ? OR owner_id IS NULL`, bind: [me] }
        : { sql: `SELECT * FROM accounts WHERE owner_id = ?`, bind: [me] };
    case 'settings':
      return root
        ? { sql: `SELECT * FROM settings WHERE key NOT LIKE '%:%' OR key = ?`, bind: [`shared_folder_id:${me}`] }
        : { sql: `SELECT * FROM settings WHERE key LIKE '%:' || ? AND key NOT LIKE 'dl_token:%' AND key NOT LIKE 'csrf:%'`, bind: [String(me)] };
    case 'users':
      return root
        ? { sql: `SELECT * FROM users WHERE role != 'master' AND (parent_id = ? OR parent_id IS NULL)`, bind: [me] }
        : { sql: `SELECT * FROM users WHERE role != 'master' AND parent_id = ?`, bind: [me] };
    case 'user_permissions':
      return root
        ? { sql: `SELECT * FROM user_permissions WHERE user_id IN (SELECT id FROM users WHERE role != 'master' AND (parent_id = ? OR parent_id IS NULL))`, bind: [me] }
        : { sql: `SELECT * FROM user_permissions WHERE user_id IN (SELECT id FROM users WHERE parent_id = ?)`, bind: [me] };
    case 'file_owners':
      return root
        ? { sql: `SELECT * FROM file_owners WHERE account_id IN (SELECT id FROM accounts WHERE owner_id = ? OR owner_id IS NULL)`, bind: [me] }
        : { sql: `SELECT * FROM file_owners WHERE account_id IN (SELECT id FROM accounts WHERE owner_id = ?)`, bind: [me] };
    default:
      return { sql: `SELECT * FROM ${table} WHERE 0`, bind: [] };
  }
}

settings.get('/export-db', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get("db");
  const tablesParam = c.req.query('tables');
  const tables = tablesParam ? tablesParam.split(',') : EXPORT_TABLES;
  const dump = {};

  for (const table of tables) {
    if (!EXPORT_TABLES.includes(table)) continue;
    const { sql, bind } = await sliceSql(table, user);
    const { results } = await db.prepare(sql).bind(...bind).all();
    dump[table] = results;
  }

  return c.json(dump);
});

// Import: upsert hanya irisan miliknya — tidak ada DELETE tabel, tidak
// menyentuh akun/user/settings master lain. Berlaku untuk root maupun Tier 2.
async function importOwnedDump(db, user, dump) {
  const me = user.id;
  const root = user.parent_id == null;
  // root: pertahankan NULL legacy, paksa milik sendiri untuk nilai lain
  const own = v => (root ? (v == null ? null : me) : me);
  const allowedKey = key => root
    ? (!key.includes(':') || key === `shared_folder_id:${me}`)
    : (key.endsWith(`:${me}`) && !key.startsWith('dl_token:') && !key.startsWith('csrf:'));
  const report = { accounts: 0, users: 0, settings: 0, file_owners: 0, user_permissions: 0, skipped: 0 };

  // 1. users: cocokkan per username dalam subpohon; master dipaksa jadi slave
  const userIdMap = {};
  for (const row of dump.users || []) {
    if (!row || row.role === 'master' || !row.username) { report.skipped++; continue; }
    const found = await db.prepare('SELECT id, parent_id FROM users WHERE username = ?').bind(row.username).first();
    const inMine = found && (found.id === me || found.parent_id === me || (root && found.parent_id == null));
    if (found && !inMine) { report.skipped++; continue; } // username milik master lain
    const keys = Object.keys(row).filter(k => k !== 'id');
    const val = k => (k === 'parent_id' ? own(row[k]) : k === 'role' ? 'slave' : row[k]);
    if (found) {
      const setSql = keys.map(k => `${k} = ?`).join(', ');
      await db.prepare(`UPDATE users SET ${setSql} WHERE id = ?`).bind(...keys.map(val), found.id).run();
      userIdMap[row.id] = found.id;
    } else {
      const placeholders = keys.map(() => '?').join(', ');
      const res = await db.prepare(`INSERT INTO users (${keys.join(', ')}) VALUES (${placeholders})`).bind(...keys.map(val)).run();
      userIdMap[row.id] = res.meta.last_row_id;
    }
    report.users++;
  }

  // 2. user_permissions: hanya untuk user yang baru terpetakan
  const cleared = new Set();
  for (const row of dump.user_permissions || []) {
    const uid = userIdMap[row.user_id];
    if (!uid || !ALL_PERMISSIONS.includes(row.permission)) { report.skipped++; continue; }
    if (!cleared.has(uid)) {
      await db.prepare('DELETE FROM user_permissions WHERE user_id = ?').bind(uid).run();
      cleared.add(uid);
    }
    await db.prepare('INSERT OR IGNORE INTO user_permissions (user_id, permission) VALUES (?, ?)').bind(uid, row.permission).run();
    report.user_permissions++;
  }

  // 3. accounts: cocokkan per email; email yang dipegang master lain dilewati
  const acctMap = {};
  for (const row of dump.accounts || []) {
    if (!row || !row.email) { report.skipped++; continue; }
    const byEmail = await db.prepare('SELECT id, owner_id FROM accounts WHERE email = ?').bind(row.email).first();
    if (byEmail && !(byEmail.owner_id === me || (root && byEmail.owner_id == null))) { report.skipped++; continue; }
    const keys = Object.keys(row).filter(k => k !== 'id');
    const val = k => (k === 'owner_id' ? own(row[k]) : row[k]);
    if (byEmail) {
      const setSql = keys.map(k => `${k} = ?`).join(', ');
      await db.prepare(`UPDATE accounts SET ${setSql} WHERE id = ?`).bind(...keys.map(val), byEmail.id).run();
      acctMap[row.id] = byEmail.id;
    } else {
      if (row.is_primary) await db.prepare('UPDATE accounts SET is_primary = 0 WHERE owner_id = ?').bind(me).run();
      const placeholders = keys.map(() => '?').join(', ');
      const res = await db.prepare(`INSERT INTO accounts (${keys.join(', ')}) VALUES (${placeholders})`).bind(...keys.map(val)).run();
      acctMap[row.id] = res.meta.last_row_id;
    }
    report.accounts++;
  }

  // 4. settings: hanya kunci folder share milik sendiri
  for (const row of dump.settings || []) {
    if (!row || !allowedKey(row.key)) { report.skipped++; continue; }
    await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind(row.key, row.value).run();
    report.settings++;
  }

  // 5. file_owners: ikut pemetaan akun; baris akun lain dilewati
  for (const row of dump.file_owners || []) {
    const accId = acctMap[row.account_id];
    if (!accId || !row.file_id) { report.skipped++; continue; }
    await db.prepare('INSERT OR REPLACE INTO file_owners (file_id, account_id) VALUES (?, ?)').bind(row.file_id, accId).run();
    report.file_owners++;
  }

  return report;
}

settings.post('/import-db', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get("db");
  const { tables: selectedTables, data: rawDump } = await c.req.json();
  const dump = {};
  for (const t of (selectedTables || Object.keys(rawDump || {}))) {
    if (EXPORT_TABLES.includes(t) && Array.isArray(rawDump?.[t])) dump[t] = rawDump[t];
  }
  const report = await importOwnedDump(db, user, dump);
  return c.json({ success: true, scope: 'owned', report });
});

export default settings;
