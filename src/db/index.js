import { createLocalDB } from './local.js';

let db = null;

export function getDB() {
  if (!db) db = createLocalDB();
  return db;
}

export async function initDB(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      display_name TEXT,
      access_token TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      token_expiry INTEGER NOT NULL,
      is_primary INTEGER DEFAULT 0,
      storage_limit INTEGER DEFAULT 16106127360,
      storage_used INTEGER DEFAULT 0,
      file_count INTEGER DEFAULT 0,
      card_color TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    INSERT OR IGNORE INTO settings (key, value) VALUES ('shared_folder_id', '');
    INSERT OR IGNORE INTO settings (key, value) VALUES ('theme', 'auto');

    CREATE TABLE IF NOT EXISTS file_owners (
      file_id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL,
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'master',
      disabled INTEGER NOT NULL DEFAULT 0,
      session_timeout_hours INTEGER DEFAULT 24,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS user_permissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      permission TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(user_id, permission)
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      username TEXT,
      action TEXT NOT NULL,
      detail TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS system_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL DEFAULT 'info',
      message TEXT NOT NULL,
      detail TEXT,
      user_id INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      user_id INTEGER,
      permissions TEXT NOT NULL DEFAULT '[]',
      rate_limit INTEGER DEFAULT 60,
      expires_at TEXT,
      last_used_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS api_rate_limits (
      key_hash TEXT NOT NULL,
      window_start INTEGER NOT NULL,
      request_count INTEGER DEFAULT 0,
      PRIMARY KEY (key_hash, window_start)
    );

    CREATE TABLE IF NOT EXISTS shared_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      share_id TEXT NOT NULL UNIQUE,
      file_name TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      mime_type TEXT DEFAULT 'application/octet-stream',
      drive_file_id TEXT NOT NULL,
      account_id INTEGER NOT NULL,
      password_hash TEXT,
      expiry_days INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      download_count INTEGER DEFAULT 0,
      last_accessed_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS share_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT NOT NULL UNIQUE,
      resource_type TEXT NOT NULL,
      account_id INTEGER NOT NULL,
      drive_file_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT,
      size INTEGER,
      permissions TEXT NOT NULL,
      password_hash TEXT,
      expires_at TEXT,
      created_by INTEGER,
      access_count INTEGER DEFAULT 0,
      last_accessed_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_share_links_token ON share_links (token);

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      label TEXT NOT NULL,
      payload TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      total INTEGER DEFAULT 0,
      done INTEGER DEFAULT 0,
      failed INTEGER DEFAULT 0,
      message TEXT,
      error TEXT,
      result TEXT,
      created_by INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      started_at TEXT,
      finished_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs (status, created_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_created_by ON jobs (created_by, created_at);

    CREATE TABLE IF NOT EXISTS ai_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_ai_messages_user ON ai_messages (user_id, id);

    CREATE TABLE IF NOT EXISTS ai_chat_sessions (
      id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      title TEXT DEFAULT '',
      updated_at INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ai_chat_sessions_user ON ai_chat_sessions (user_id, updated_at DESC);

    INSERT OR IGNORE INTO settings (key, value) VALUES ('share_enabled', '1');
    INSERT OR IGNORE INTO settings (key, value) VALUES ('share_folder_id', '');
    INSERT OR IGNORE INTO settings (key, value) VALUES ('share_default_expiry_days', '7');
    INSERT OR IGNORE INTO settings (key, value) VALUES ('share_max_expiry_days', '30');
    INSERT OR IGNORE INTO settings (key, value) VALUES ('share_max_file_size_mb', '100');
    INSERT OR IGNORE INTO settings (key, value) VALUES ('share_allowed_accounts', '[]');
    INSERT OR IGNORE INTO settings (key, value) VALUES ('share_cleanup_interval_minutes', '60');
  `);

  // Migrations for existing databases
  try { await db.prepare('SELECT card_color FROM accounts LIMIT 0').all(); } catch { db.exec("ALTER TABLE accounts ADD COLUMN card_color TEXT DEFAULT ''"); }
  try { await db.prepare('SELECT session_timeout_hours FROM users LIMIT 0').all(); } catch { db.exec("ALTER TABLE users ADD COLUMN session_timeout_hours INTEGER DEFAULT 24"); }
  try { await db.prepare('SELECT disabled FROM users LIMIT 0').all(); } catch { db.exec('ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0'); }
  try { await db.prepare('SELECT file_count FROM accounts LIMIT 0').all(); } catch { db.exec("ALTER TABLE accounts ADD COLUMN file_count INTEGER DEFAULT 0"); }
  try { await db.prepare('SELECT last_error FROM accounts LIMIT 0').all(); } catch { db.exec('ALTER TABLE accounts ADD COLUMN last_error TEXT'); }
  try { await db.prepare('SELECT last_error_at FROM accounts LIMIT 0').all(); } catch { db.exec('ALTER TABLE accounts ADD COLUMN last_error_at TEXT'); }
  // Hierarki master: parent_id NULL = Tier 1; ber-parent = Master Tier 2 (satu database drive sendiri).
  try { await db.prepare('SELECT parent_id FROM users LIMIT 0').all(); } catch { db.exec('ALTER TABLE users ADD COLUMN parent_id INTEGER'); }
  // owner_id = master pemilik database drive (data lama otomatis milik Tier 1)
  try { await db.prepare('SELECT owner_id FROM accounts LIMIT 0').all(); } catch { db.exec('ALTER TABLE accounts ADD COLUMN owner_id INTEGER NOT NULL DEFAULT 1'); }
  try { await db.prepare('SELECT user_id FROM system_log LIMIT 0').all(); } catch { db.exec('ALTER TABLE system_log ADD COLUMN user_id INTEGER'); }
  await db.exec('CREATE INDEX IF NOT EXISTS idx_accounts_owner ON accounts (owner_id)');
  // backfill: user lama tanpa induk (selain admin pertama) tetap punya induk; akun lama milik Tier 1
  await db.exec("UPDATE users SET parent_id = 1 WHERE role != 'master' AND parent_id IS NULL AND id != 1");
  // Tipe Slave dihapus: sisanya menjadi Master Tier 2 di bawah induknya (datanya tak disentuh).
  await db.exec("UPDATE users SET role = 'master' WHERE role != 'master' AND parent_id IS NOT NULL");
  // Chat AI pindah ke model sesi: pesan punya session_id + client_id (append-only,
  // idempoten antar perangkat). Pesan lama jadi satu sesi "Chat lama".
  try { await db.prepare('SELECT session_id FROM ai_messages LIMIT 0').all(); } catch {
    db.exec("ALTER TABLE ai_messages ADD COLUMN session_id TEXT NOT NULL DEFAULT ''");
    db.exec("ALTER TABLE ai_messages ADD COLUMN client_id TEXT NOT NULL DEFAULT ''");
  }
  await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_messages_client ON ai_messages (user_id, session_id, client_id) WHERE client_id != ''");
  await db.exec("UPDATE ai_messages SET session_id = 'legacy' WHERE session_id = ''");
  await db.exec(`INSERT OR IGNORE INTO ai_chat_sessions (id, user_id, title, updated_at, deleted)
    SELECT 'legacy', user_id, 'Chat lama', 0, 0 FROM ai_messages GROUP BY user_id`);
  await db.exec('UPDATE accounts SET owner_id = 1 WHERE owner_id IS NULL');
  // folder share legacy disalin ke kunci milik Tier 1 agar tiap tier punya folder sendiri
  const tier1 = await db.prepare('SELECT id FROM users WHERE parent_id IS NULL ORDER BY id LIMIT 1').first();
  if (tier1) {
    await db.prepare(
      `INSERT INTO settings (key, value)
       SELECT 'shared_folder_id:' || ?, value FROM settings WHERE key = 'shared_folder_id' AND value != ''
       AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'shared_folder_id:' || ?)`
    ).bind(tier1.id, tier1.id).run();
  }

  // Migrate old permission format to new
  migratePermissions(db);
}

function migratePermissions(db) {
  const OLD_TO_NEW = {
    'page:drive': ['drive:upload', 'drive:download_browser', 'drive:download_background', 'drive:delete', 'drive:rename', 'drive:create_folder', 'drive:move', 'drive:copy', 'drive:preview'],
    'page:trash': ['trash:view', 'trash:restore', 'trash:permanent_delete', 'trash:empty'],
    'page:accounts': ['accounts:view', 'accounts:add', 'accounts:remove', 'accounts:set_primary', 'accounts:refresh', 'accounts:import_export', 'accounts:color'],
    'page:settings': ['settings:view', 'settings:edit', 'settings:keepalive', 'settings:database'],
    'action:upload': ['drive:upload'],
    'action:download': ['drive:download_browser', 'drive:download_background'],
    'action:delete': ['drive:delete'],
    'action:create_folder': ['drive:create_folder'],
    'action:rename': ['drive:rename'],
    'action:move': ['drive:move'],
    'action:copy': ['drive:copy'],
    'action:restore': ['trash:restore'],
    'action:permanent_delete': ['trash:permanent_delete'],
    'action:manage_accounts': ['accounts:view', 'accounts:add', 'accounts:remove', 'accounts:set_primary', 'accounts:refresh'],
    'action:import_export': ['accounts:import_export']
  };

  const oldPerms = db.prepare("SELECT * FROM user_permissions WHERE permission LIKE 'page:%' OR permission LIKE 'action:%'").all();
  if (oldPerms.results && oldPerms.results.length > 0) {
    for (const row of oldPerms.results) {
      const newPerms = OLD_TO_NEW[row.permission];
      if (newPerms) {
        for (const np of newPerms) {
          db.prepare('INSERT OR IGNORE INTO user_permissions (user_id, permission) VALUES (?, ?)').bind(row.user_id, np).run();
        }
      }
      db.prepare('DELETE FROM user_permissions WHERE id = ?').bind(row.id).run();
    }
  }
}
