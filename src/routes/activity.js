import { Hono } from 'hono';
import { requireAuth, requireAnyMaster } from '../middleware/auth.js';

const activity = new Hono();

activity.get('/', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get('db');
  const limit = parseInt(c.req.query('limit') || '100');
  const offset = parseInt(c.req.query('offset') || '0');
  const filterUser = c.req.query('user') || '';
  const filterAction = c.req.query('action') || '';

  let sql = 'SELECT * FROM activity_log WHERE 1=1';
  const params = [];
  // Tier 2 hanya melihat aktivitas subpohonnya sendiri; Tier 1 melihat semua
  if (user.parent_id != null) {
    sql += ' AND (user_id = ? OR user_id IN (SELECT id FROM users WHERE parent_id = ?))';
    params.push(user.id, user.id);
  }

  if (filterUser) {
    sql += ' AND username = ?';
    params.push(filterUser);
  }
  if (filterAction) {
    sql += ' AND action = ?';
    params.push(filterAction);
  }

  sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);

  const { results } = await db.prepare(sql).bind(...params).all();
  const total = await db.prepare(`SELECT COUNT(*) AS count FROM activity_log WHERE ${user.parent_id != null ? '(user_id = ? OR user_id IN (SELECT id FROM users WHERE parent_id = ?))' : '1=1'}`).bind(...(user.parent_id != null ? [user.id, user.id] : [])).first();

  return c.json({ results, total: total.count });
});

activity.delete('/', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get('db');
  if (user.parent_id != null) {
    await db.prepare('DELETE FROM activity_log WHERE user_id = ? OR user_id IN (SELECT id FROM users WHERE parent_id = ?)').bind(user.id, user.id).run();
  } else {
    await db.prepare('DELETE FROM activity_log').run();
  }
  return c.json({ success: true });
});

export default activity;
