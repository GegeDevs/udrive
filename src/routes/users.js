import { Hono } from 'hono';
import { hashPassword, verifyPassword } from '../services/password.js';
import { requireAuth, requireMaster, requireAnyMaster, createSession, deleteSession, subtreeIds, tier2DisabledFeatures, ALL_PERMISSIONS, PERMISSION_GROUPS } from '../middleware/auth.js';
import { logActivity } from '../services/logger.js';

const users = new Hono();

// Fitur non-wajib Tier 2 yang boleh dimatikan Tier 1 (wajib tak pernah masuk daftar ini)
const TIER2_OPTIONAL = ['api-access', 'api-docs', 'file-share'];
// Fitur non-wajib → izin yang ikut gugur kalau induk mematikan fiturnya
const FEATURE_PERMISSIONS = {
  'file-share': ['share:view', 'share:manage', 'share:settings'],
  'api-access': ['admin:manage_api'],
  'api-docs': ['admin:view_api_docs']
};

// Kapabilitas induk = izin master − izin fitur yang dimatikan Tier 1 (untuk Slave)
async function parentCapability(db, parentId) {
  const parent = await db.prepare('SELECT id, role, parent_id FROM users WHERE id = ?').bind(parentId).first();
  if (!parent || parent.role !== 'master') return [];
  const cut = (await tier2DisabledFeatures(db, parent)).flatMap(f => FEATURE_PERMISSIONS[f] || []);
  return ALL_PERMISSIONS.filter(p => !cut.includes(p));
}

// Tier 1 = tanpa induk, Tier 2 = master ber-induk, Slave = ber-induk
function tierOf(u) {
  if (u.role !== 'master') return 'slave';
  return u.parent_id == null ? 1 : 2;
}

// target harus berada dalam subpohon user yang sedang login
async function inMySubtree(db, user, id) {
  const ids = await subtreeIds(db, user.id);
  return ids.includes(Number(id));
}

users.get('/check', async (c) => {
  const db = c.get("db");
  const row = await db.prepare('SELECT COUNT(*) as count FROM users').first();
  return c.json({ initialized: row.count > 0 });
});

users.post('/setup', async (c) => {
  const db = c.get("db");
  const row = await db.prepare('SELECT COUNT(*) as count FROM users').first();
  if (row.count > 0) return c.json({ error: 'Setup already completed' }, 400);

  const { username, password } = await c.req.json();
  if (!username || !password) return c.json({ error: 'Username and password required' }, 400);
  if (password.length < 4) return c.json({ error: 'Password must be at least 4 characters' }, 400);

  const hash = await hashPassword(password);
  await db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)').bind(username, hash, 'master').run();
  return c.json({ success: true });
});

users.post('/login', async (c) => {
  const db = c.get("db");
  const { username, password } = await c.req.json();
  if (!username || !password) return c.json({ error: 'Username and password required' }, 400);

  const user = await db.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
  if (!user) return c.json({ error: 'Invalid credentials' }, 401);

  const valid = await verifyPassword(password, user.password_hash);
  if (!valid) return c.json({ error: 'Invalid credentials' }, 401);
  if (user.disabled) return c.json({ error: 'Account disabled' }, 403);

  const session = await createSession(db, user.id);

  await logActivity(db, user.id, user.username, 'login', null);
  c.header('Set-Cookie', `udrive_session=${session.token}; HttpOnly; SameSite=Lax; Path=/; Expires=${new Date(session.expiresAt).toUTCString()}`);
  return c.json({ success: true, role: user.role });
});

users.post('/logout', async (c) => {
  const user = c.get('user');
  if (!user) return c.json({ error: 'Not logged in' }, 401);

  const db = c.get("db");
  await logActivity(db, user.id, user.username, 'logout', null);
  const cookie = c.req.header('Cookie') || '';
  const match = cookie.match(/udrive_session=([^;]+)/);
  if (match) await deleteSession(c.get("db"), match[1]);

  c.header('Set-Cookie', 'udrive_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  return c.json({ success: true });
});

users.get('/me', async (c) => {
  const user = c.get('user');
  const err = requireAuth(c, user);
  if (err) return err;
  const restricted_features = await tier2DisabledFeatures(c.get('db'), user);
  return c.json({ id: user.id, username: user.username, role: user.role, parent_id: user.parent_id ?? null, permissions: user.permissions, restricted_features });
});

// Pengaturan fitur SATU akun Tier 2 — hanya Tier 1; fitur wajib ditolak dimatikan
users.put('/:id/features', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireMaster(c, user);
  if (err) return err;
  const { id } = c.req.param();
  const db = c.get('db');
  const target = await db.prepare('SELECT role, parent_id FROM users WHERE id = ?').bind(id).first();
  if (!target || target.role !== 'master' || target.parent_id == null) {
    return c.json({ error: 'Hanya untuk akun Master Tier 2' }, 400);
  }
  const { disabled } = await c.req.json();
  if (!Array.isArray(disabled) || disabled.some(f => !TIER2_OPTIONAL.includes(f))) {
    return c.json({ error: 'Mandatory features cannot be disabled' }, 400);
  }
  // Simpan per akun: tier2_disabled_features:<id> (kunci global lama tak pernah ditulis lagi)
  await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
    .bind(`tier2_disabled_features:${id}`, JSON.stringify(disabled)).run();
  return c.json({ success: true });
});

users.get('/', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get("db");
  const ids = await subtreeIds(db, user.id);
  const placeholders = ids.map(() => '?').join(',');
  const { results } = await db.prepare(
    `SELECT id, username, role, disabled, parent_id, session_timeout_hours, created_at FROM users WHERE id IN (${placeholders}) ORDER BY role DESC, created_at ASC`
  ).bind(...ids).all();

  for (const u of results) {
    u.tier = tierOf(u);
    if (u.role === 'master') {
      u.permissions = ALL_PERMISSIONS;
      if (u.parent_id != null) u.disabled_features = await tier2DisabledFeatures(db, u);
    } else {
      const { results: perms } = await db.prepare('SELECT permission FROM user_permissions WHERE user_id = ?').bind(u.id).all();
      u.permissions = perms.map(r => r.permission);
    }
  }

  return c.json(results);
});

users.post('/', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get("db");
  const { username, password, permissions, role, parent_id } = await c.req.json();
  if (!username || !password) return c.json({ error: 'Username and password required' }, 400);
  if (password.length < 4) return c.json({ error: 'Password must be at least 4 characters' }, 400);

  const newRole = role === 'master' ? 'master' : 'slave';
  // hanya Tier 1 yang boleh membuat Master Tier 2
  if (newRole === 'master' && user.parent_id != null) {
    return c.json({ error: 'Only Tier 1 can create a Tier 2 master' }, 403);
  }

  // Induk Slave: Tier 1 boleh memilih diri sendiri atau Master Tier 2; Tier 2 selalu diri sendiri
  let parentId = user.id;
  if (user.parent_id == null && newRole === 'slave' && parent_id != null) {
    const target = await db.prepare('SELECT id, role, parent_id FROM users WHERE id = ?').bind(parent_id).first();
    if (!target || target.role !== 'master' || (target.parent_id == null && target.id !== user.id)) {
      return c.json({ error: 'Parent must be a master (Tier 1 or Tier 2)' }, 400);
    }
    parentId = target.id;
  }

  const existing = await db.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
  if (existing) return c.json({ error: 'Username already exists' }, 409);

  const hash = await hashPassword(password);
  const result = await db.prepare('INSERT INTO users (username, password_hash, role, parent_id) VALUES (?, ?, ?, ?)')
    .bind(username, hash, newRole, parentId).run();
  const newId = result.meta.last_row_id;

  if (newRole === 'slave' && permissions && Array.isArray(permissions)) {
    // Kapabilitas Master induk — ikut fitur yang dimatikan Tier 1 (mis. File Share → share:* gugur)
    const cap = await parentCapability(db, parentId);
    for (const perm of permissions) {
      if (cap.includes(perm)) {
        await db.prepare('INSERT OR IGNORE INTO user_permissions (user_id, permission) VALUES (?, ?)').bind(newId, perm).run();
      }
    }
  }

  return c.json({ success: true, id: newId });
});

users.delete('/:id', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get("db");
  const id = Number(c.req.param('id'));
  if (id === user.id) return c.json({ error: 'Cannot delete your own account' }, 400);
  if (!(await inMySubtree(db, user, id))) return c.json({ error: 'User not found' }, 404);

  const target = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
  if (!target) return c.json({ error: 'User not found' }, 404);
  if (target.parent_id == null) return c.json({ error: 'Cannot delete Tier 1 master' }, 400);

  // jangan hapus induk yang masih punya anak
  const childCount = await db.prepare('SELECT COUNT(*) as count FROM users WHERE parent_id = ?').bind(id).first();
  if (childCount.count > 0) return c.json({ error: 'Delete or move its users first' }, 400);

  // jangan hapus pemilik yang masih punya akun drive (token Google ikut hilang)
  const ownedAccounts = await db.prepare('SELECT COUNT(*) as count FROM accounts WHERE owner_id = ?').bind(id).first();
  if (ownedAccounts.count > 0) {
    return c.json({ error: `Remove its ${ownedAccounts.count} drive account(s) first` }, 400);
  }

  await db.prepare('DELETE FROM users WHERE id = ?').bind(id).run();
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run();
  return c.json({ success: true });
});

users.get('/:id/permissions', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get("db");
  const id = c.req.param('id');
  if (!(await inMySubtree(db, user, id))) return c.json({ error: 'User not found' }, 404);
  const { results } = await db.prepare('SELECT permission FROM user_permissions WHERE user_id = ?').bind(id).all();
  return c.json(results.map(r => r.permission));
});

users.put('/:id/permissions', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get("db");
  const id = c.req.param('id');
  if (!(await inMySubtree(db, user, id))) return c.json({ error: 'User not found' }, 404);
  const { permissions } = await c.req.json();
  if (!Array.isArray(permissions)) return c.json({ error: 'Permissions must be an array' }, 400);

  const target = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
  if (!target) return c.json({ error: 'User not found' }, 404);
  if (target.role === 'master') return c.json({ error: 'Cannot modify master permissions' }, 400);

  // Slave tak boleh melebihi kapabilitas induknya — izin fitur yang dimatikan induk ikut dibuang
  const cap = await parentCapability(db, target.parent_id);
  await db.prepare('DELETE FROM user_permissions WHERE user_id = ?').bind(id).run();
  await db.prepare('DELETE FROM ai_messages WHERE user_id = ?').bind(id).run();
  for (const perm of permissions) {
    if (cap.includes(perm)) {
      await db.prepare('INSERT OR IGNORE INTO user_permissions (user_id, permission) VALUES (?, ?)').bind(id, perm).run();
    }
  }

  return c.json({ success: true });
});

users.patch('/:id/timeout', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get("db");
  const id = c.req.param('id');
  if (!(await inMySubtree(db, user, id))) return c.json({ error: 'User not found' }, 404);
  const { hours } = await c.req.json();
  if (!hours || hours < 1) return c.json({ error: 'Timeout must be at least 1 hour' }, 400);

  await db.prepare('UPDATE users SET session_timeout_hours = ? WHERE id = ?').bind(hours, id).run();
  return c.json({ success: true });
});

users.patch('/:id/password', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get("db");
  const id = c.req.param('id');
  if (!(await inMySubtree(db, user, id))) return c.json({ error: 'User not found' }, 404);
  const { password } = await c.req.json();
  if (!password || password.length < 4) return c.json({ error: 'Password must be at least 4 characters' }, 400);

  const hash = await hashPassword(password);
  await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(hash, id).run();
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run();
  return c.json({ success: true });
});

// Ganti username (harus dalam subpohon, unik)
users.patch('/:id/username', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get("db");
  const id = Number(c.req.param('id'));
  if (!(await inMySubtree(db, user, id))) return c.json({ error: 'User not found' }, 404);
  const { username } = await c.req.json();
  if (!username || !username.trim()) return c.json({ error: 'Username required' }, 400);

  const target = await db.prepare('SELECT id FROM users WHERE id = ?').bind(id).first();
  if (!target) return c.json({ error: 'User not found' }, 404);
  const existing = await db.prepare('SELECT id FROM users WHERE username = ? AND id != ?').bind(username, id).first();
  if (existing) return c.json({ error: 'Username already exists' }, 409);

  await db.prepare('UPDATE users SET username = ? WHERE id = ?').bind(username, id).run();
  return c.json({ success: true });
});

// Disable/enable user: disable = langsung cabut semua sesinya
users.patch('/:id/status', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requireAnyMaster(c, user);
  if (err) return err;

  const db = c.get("db");
  const id = Number(c.req.param('id'));
  const { disabled } = await c.req.json();
  if (id === user.id && disabled) return c.json({ error: 'Cannot disable your own account' }, 400);
  if (!(await inMySubtree(db, user, id))) return c.json({ error: 'User not found' }, 404);

  const target = await db.prepare('SELECT parent_id FROM users WHERE id = ?').bind(id).first();
  if (!target) return c.json({ error: 'User not found' }, 404);
  if (target.parent_id == null && disabled) return c.json({ error: 'Cannot disable Tier 1 master' }, 400);

  await db.prepare('UPDATE users SET disabled = ? WHERE id = ?').bind(disabled ? 1 : 0, id).run();
  if (disabled) await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run();
  return c.json({ success: true });
});

export default users;
