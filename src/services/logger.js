// Flag bisa diatur per owner (`<key>:<owner_id>`), fallback ke global.
async function enabledFor(db, key, userId) {
  if (userId != null) {
    const u = await db.prepare('SELECT role, parent_id FROM users WHERE id = ?').bind(userId).first();
    if (u) {
      const owner = u.role === 'master' ? u.id : (u.parent_id ?? 1);
      const own = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(`${key}:${owner}`).first();
      if (own) return own.value !== '0';
    }
  }
  const g = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return !g || g.value !== '0';
}

export async function logActivity(db, userId, username, action, detail = null) {
  if (!(await enabledFor(db, 'activity_enabled', userId))) return;

  await db.prepare('INSERT INTO activity_log (user_id, username, action, detail) VALUES (?, ?, ?, ?)')
    .bind(userId, username, action, detail).run();
}

export async function logSystem(db, level, message, detail = null, userId = null) {
  if (!(await enabledFor(db, 'logs_enabled', userId))) return;

  await db.prepare('INSERT INTO system_log (level, message, detail, user_id) VALUES (?, ?, ?, ?)')
    .bind(level, message, detail, userId).run();
}
