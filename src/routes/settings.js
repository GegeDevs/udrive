import { Hono } from 'hono';
import { requireAuth, requireMaster, requirePermission, scoped, driveOwnerId } from '../middleware/auth.js';
import { getSharedFolderId } from '../services/shared-folder.js';
import { runKeepAlive } from '../services/keep-alive.js';
import { rescheduleKeepAliveScheduler } from '../services/keep-alive-scheduler.js';
import { logActivity, logSystem } from '../services/logger.js';
import { shareFolder, ensureAccountFolderAccess } from '../services/google-drive.js';
import { CONFIG_KEYS, invalidateAppConfig } from '../services/app-config.js';

const settings = new Hono();

const EXPORT_TABLES = ['accounts', 'settings', 'file_owners', 'users', 'user_permissions'];

settings.get('/', async (c) => {
  const user = c.get('user');
  const err = requireAuth(c, user);
  if (err) return err;

  const db = c.get("db");
  const { results } = await db.prepare("SELECT key, value FROM settings WHERE key NOT LIKE '%:%'").all();
  const obj = {};
  // Tier 2 tidak boleh membaca kunci rahasia (secret Google/Turnstile)
  const hidden = user?.parent_id != null ? ['google_client_secret', 'turnstile_secret_key'] : [];
  for (const row of results) if (!hidden.includes(row.key)) obj[row.key] = row.value;
  const mine = await getSharedFolderId(db, user);
  if (mine) obj.shared_folder_id = mine;
  // Tier 2 independen: kunci legacy milik Tier 1 tidak boleh ikut terbaca
  else if (user?.parent_id != null) delete obj.shared_folder_id;
  return c.json(obj);
});

settings.put('/', async (c) => {
  const user = c.get('user');
  const err = requireAuth(c, user);
  if (err) return err;

  const db = c.get("db");
  let body = await c.req.json();
  // Tier 2 hanya boleh mengubah pengaturan yang tidak menyangkut seluruh aplikasi
  if (user?.parent_id != null) {
    const SAFE = ['shared_folder_id', 'theme', 'timezone', 'time_format'];
    body = Object.fromEntries(Object.entries(body).filter(([k]) => SAFE.includes(k)));
    if (Object.keys(body).length === 0) {
      return c.json({ error: 'Only shared folder and display settings can be changed by Tier 2' }, 403);
    }
  }
  const ownerKey = key => key === 'shared_folder_id' ? `${key}:${driveOwnerId(user)}` : key;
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
        await logSystem(db, 'info', 'Auto-shared folder to all accounts', `folder: ${folderId}, accounts: ${nonPrimary.length}`);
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

settings.get('/export-db', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireMaster(c, user);
  if (err) return err;

  const db = c.get("db");
  const tablesParam = c.req.query('tables');
  const tables = tablesParam ? tablesParam.split(',') : EXPORT_TABLES;
  const dump = {};

  for (const table of tables) {
    if (!EXPORT_TABLES.includes(table)) continue;
    const { results } = await db.prepare(`SELECT * FROM ${table}`).all();
    if (table === 'users') {
      dump[table] = results.filter(r => r.role !== 'master');
    } else {
      dump[table] = results;
    }
  }

  return c.json(dump);
});

settings.post('/import-db', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireMaster(c, user);
  if (err) return err;

  const db = c.get("db");
  const { tables: selectedTables, data: dump } = await c.req.json();
  const tables = selectedTables || Object.keys(dump);

  for (const table of tables) {
    if (!EXPORT_TABLES.includes(table)) continue;
    if (!dump[table] || !Array.isArray(dump[table])) continue;

    if (table === 'users') {
      await db.prepare(`DELETE FROM ${table} WHERE role != 'master'`).run();
      for (const row of dump[table]) {
        if (row.role === 'master') continue;
        const keys = Object.keys(row);
        const placeholders = keys.map(() => '?').join(', ');
        const values = keys.map(k => row[k]);
        await db.prepare(`INSERT OR REPLACE INTO ${table} (${keys.join(', ')}) VALUES (${placeholders})`).bind(...values).run();
      }
    } else {
      await db.prepare(`DELETE FROM ${table}`).run();
      for (const row of dump[table]) {
        const keys = Object.keys(row);
        const placeholders = keys.map(() => '?').join(', ');
        const values = keys.map(k => row[k]);
        await db.prepare(`INSERT OR REPLACE INTO ${table} (${keys.join(', ')}) VALUES (${placeholders})`).bind(...values).run();
      }
    }
  }

  return c.json({ success: true });
});

export default settings;
