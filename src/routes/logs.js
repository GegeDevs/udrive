import { Hono } from 'hono';
import { requireAuth, requireAnyMaster, subtreeIds } from '../middleware/auth.js';

const logs = new Hono();

// Tier 2 hanya melihat/menghapus log milik subpohonnya; Tier 1 melihat semua
async function scopeOf(db, user) {
  if (user.parent_id == null) return null;
  const ids = await subtreeIds(db, user.id);
  return { sql: ` AND user_id IN (${ids.map(() => '?').join(', ')})`, ids };
}

logs.get('/', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get('db');
  const limit = parseInt(c.req.query('limit') || '100');
  const offset = parseInt(c.req.query('offset') || '0');
  const filterLevel = c.req.query('level') || '';
  const scope = await scopeOf(db, user);

  let sql = 'SELECT * FROM system_log WHERE 1=1';
  let params = [];

  if (scope) {
    sql += scope.sql;
    params = [...scope.ids];
  }
  if (filterLevel) {
    sql += ' AND level = ?';
    params.push(filterLevel);
  }

  sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);

  const { results } = await db.prepare(sql).bind(...params).all();
  const countSql = `SELECT COUNT(*) as count FROM system_log WHERE 1=1${scope ? scope.sql : ''}`;
  const total = await db.prepare(countSql).bind(...(scope ? scope.ids : [])).first();

  return c.json({ results, total: total.count });
});

logs.delete('/', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get('db');
  const scope = await scopeOf(db, user);
  if (scope) {
    await db.prepare(`DELETE FROM system_log WHERE user_id IN (${scope.ids.map(() => '?').join(', ')})`).bind(...scope.ids).run();
  } else {
    await db.prepare('DELETE FROM system_log').run();
  }
  return c.json({ success: true });
});

export default logs;
