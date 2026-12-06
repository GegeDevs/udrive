import { Hono } from 'hono';
import { requireAuth, requirePermission, scoped, scopePredicate } from '../middleware/auth.js';

const storage = new Hono();

// Statistik My Drive. Semua angka diambil dari DB (kuota akun + jumlah file
// yang tercatat), jadi instan tanpa memanggil Google Drive.
storage.get('/stats', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requirePermission(c, user, 'storage:view');
  if (err) return err;

  const db = c.get('db');
  const { results: accounts } = await db.prepare(scoped(user,
    'SELECT id, email, display_name, is_primary, storage_limit, storage_used, file_count, card_color FROM accounts ORDER BY is_primary DESC, created_at ASC')).all();

  const totals = accounts.reduce((t, a) => {
    t.storage_limit += a.storage_limit || 0;
    t.storage_used += a.storage_used || 0;
    t.file_count += a.file_count || 0;
    return t;
  }, { accounts: accounts.length, storage_limit: 0, storage_used: 0, file_count: 0 });
  totals.storage_free = Math.max(totals.storage_limit - totals.storage_used, 0);

  const [pred, args] = scopePredicate(user);
  const indexed = await db.prepare(`SELECT COUNT(*) AS n FROM file_owners WHERE ${pred}`).bind(...args).first();
  totals.indexed_files = indexed?.n || 0;

  const canViewEmail = user.role === 'master' || user.permissions.includes('accounts:view_email');

  return c.json({
    totals,
    accounts: accounts.map(a => (canViewEmail ? a : { ...a, email: '••••••••' }))
  });
});

export default storage;
