function generateToken() {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  return Array.from(array).map(b => b.toString(16).padStart(2, '0')).join('');
}

const ALL_PERMISSIONS = [
  'drive:view', 'drive:upload', 'drive:download_browser', 'drive:download_background', 'drive:delete', 'drive:rename',
  'drive:create_folder', 'drive:move', 'drive:copy', 'drive:preview', 'drive:view_uploader', 'drive:transfer_owner',
  'trash:view', 'trash:restore', 'trash:permanent_delete', 'trash:empty',
  'storage:view',
  'accounts:view', 'accounts:view_email', 'accounts:add', 'accounts:remove', 'accounts:set_primary',
  'accounts:refresh', 'accounts:import_export', 'accounts:color', 'accounts:clean_all',
  'settings:view', 'settings:edit', 'settings:keepalive', 'settings:database',
  'admin:view_users', 'admin:manage_users', 'admin:edit_permissions', 'admin:view_activity', 'admin:view_logs', 'admin:manage_api', 'admin:view_api_docs',
  'share:view', 'share:manage', 'share:settings'
];

const PERMISSION_GROUPS = {
  drive: ['drive:view', 'drive:upload', 'drive:download_browser', 'drive:download_background', 'drive:delete', 'drive:rename', 'drive:create_folder', 'drive:move', 'drive:copy', 'drive:preview', 'drive:view_uploader', 'drive:transfer_owner'],
  trash: ['trash:view', 'trash:restore', 'trash:permanent_delete', 'trash:empty'],
  storage: ['storage:view'],
  accounts: ['accounts:view', 'accounts:view_email', 'accounts:add', 'accounts:remove', 'accounts:set_primary', 'accounts:refresh', 'accounts:import_export', 'accounts:color', 'accounts:clean_all'],
  settings: ['settings:view', 'settings:edit', 'settings:keepalive', 'settings:database'],
  admin: ['admin:view_users', 'admin:manage_users', 'admin:edit_permissions', 'admin:view_activity', 'admin:view_logs', 'admin:manage_api', 'admin:view_api_docs'],
  share: ['share:view', 'share:manage', 'share:settings']
};

export function hasPageAccess(permissions, page) {
  const group = PERMISSION_GROUPS[page];
  if (!group) return false;
  return group.some(p => permissions.includes(p));
}

export async function authenticate(db, request) {
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(/udrive_session=([^;]+)/);
  const token = match?.[1] || request.headers.get('x-session-token');

  if (!token) return null;

  const session = await db.prepare('SELECT * FROM sessions WHERE token = ?').bind(token).first();
  if (!session || new Date(session.expires_at) < new Date()) {
    if (session) await db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
    return null;
  }

  const user = await db.prepare('SELECT id, username, role, parent_id FROM users WHERE id = ?').bind(session.user_id).first();
  if (!user) return null;

  if (user.role === 'master') {
    // Tier 2 = Tier 1 dari sisi izin; pemisahan hanya di level data (database drive per owner)
    user.permissions = ALL_PERMISSIONS;
  } else {
    const { results } = await db.prepare('SELECT permission FROM user_permissions WHERE user_id = ?').bind(user.id).all();
    user.permissions = results.map(r => r.permission);
  }

  return user;
}

// Baris yang dibuat user (share, share-link): Tier2 hanya melihat miliknya.
// Mengembalikan [sql, args] untuk disisipkan ke query.
export function createdFilter(user) {
  if (user?.parent_id) return ['WHERE created_by = ?', [user.id]];
  return ['', []];
}

// id database drive yang boleh dilihat user: null = semua (Tier 1), angka = owner itu saja
export function accountScope(user) {
  if (!user) return null;
  if (user.role === 'master') return user.parent_id == null ? null : user.id;
  return user.parent_id ?? 1;
}

// id pemilik database drive milik user sendiri (owner_id akun + kunci settings per pemilik)
// Predikat WHERE untuk baris yang menunjuk akun drive (mis. shared_files).
// Tier 1/system -> '1=1' (tanpa penyaringan).
export function scopePredicate(user, column = 'account_id') {
  const owner = accountScope(user);
  if (owner == null) return ['1=1', []];
  return [`${column} IN (SELECT id FROM accounts WHERE owner_id = ?)`, [owner]];
}

export function driveOwnerId(user) {
  if (!user) return null;
  return user.role === 'master' ? user.id : (user.parent_id ?? 1);
}

// Sisipkan filter owner_id ke query accounts. Aman karena angka disisipkan langsung (bukan param).
export function scoped(user, sql) {
  const owner = accountScope(user);
  if (owner == null) return sql;
  const id = Number(owner);
  if (/\bWHERE\b/i.test(sql)) return sql.replace(/\bWHERE\b/i, `WHERE owner_id = ${id} AND`);
  const i = sql.search(/\b(ORDER BY|GROUP BY|LIMIT|HAVING)\b/i);
  return i < 0 ? `${sql} WHERE owner_id = ${id}` : `${sql.slice(0, i)}WHERE owner_id = ${id} ${sql.slice(i)}`;
}

// Semua id user dalam subpohon root (root sendiri + keturunannya)
// Fitur non-wajib Tier 2 yang dimatikan Tier 1 — per akun: kunci `tier2_disabled_features:<id>`.
// Kunci global lama (tanpa :id) hanya baca-saat-kunci-per-akun-hilang; tak pernah ditulis lagi
// supaya pembatasan lama tidak mendadak terbuka saat beralih ke per user.
// Belum pernah diatur = tak ada yang dimatikan (semua fitur non-wajib aktif).
export async function tier2DisabledFeatures(db, user) {
  if (!user || user.role !== 'master' || user.parent_id == null) return [];
  const read = async (key) => {
    const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  };
  const own = await read(`tier2_disabled_features:${user.id}`);
  if (own !== null) return own;
  return (await read('tier2_disabled_features')) || [];
}

export async function subtreeIds(db, rootId) {
  const { results } = await db.prepare(
    `WITH RECURSIVE sub(id) AS (SELECT ? UNION SELECT u.id FROM users u JOIN sub ON u.parent_id = sub.id)
     SELECT id FROM sub`
  ).bind(rootId).all();
  return results.map(r => r.id);
}

export function requireAuth(c, user) {
  if (!user) return c.json({ error: 'Authentication required' }, 401);
  return null;
}

// Hanya Tier 1 (master tanpa induk)
export function requireMaster(c, user) {
  if (!user || user.role !== 'master' || user.parent_id != null) return c.json({ error: 'Master access required' }, 403);
  return null;
}

// Master tier mana pun (Tier 1 maupun Tier 2)
export function requireAnyMaster(c, user) {
  if (!user || user.role !== 'master') return c.json({ error: 'Master access required' }, 403);
  return null;
}

export function requirePermission(c, user, perm) {
  if (!user) return c.json({ error: 'Authentication required' }, 401);
  if (user.permissions.includes(perm)) return null;
  return c.json({ error: `Permission denied: ${perm}` }, 403);
}

export async function createSession(db, userId) {
  const token = generateToken();
  const user = await db.prepare('SELECT session_timeout_hours, role FROM users WHERE id = ?').bind(userId).first();

  let expiresAt;
  if (user?.role === 'master') {
    expiresAt = new Date(Date.now() + 100 * 365 * 24 * 60 * 60 * 1000).toISOString();
  } else {
    const hours = user?.session_timeout_hours || 24;
    expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
  }

  await db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').bind(token, userId, expiresAt).run();
  return { token, expiresAt };
}

export async function deleteSession(db, token) {
  await db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
}

export { ALL_PERMISSIONS, PERMISSION_GROUPS };
