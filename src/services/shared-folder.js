// Folder share tiap pemilik database drive. Kunci legacy 'shared_folder_id' = Tier 1.
import { driveOwnerId } from '../middleware/auth.js';

const LEGACY_KEY = 'shared_folder_id';

function keyFor(user) {
  const owner = driveOwnerId(user);
  return owner == null ? LEGACY_KEY : `${LEGACY_KEY}:${owner}`;
}

export async function getSharedFolderId(db, user) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(keyFor(user)).first();
  if (row?.value) return row.value;
  // pemilik tanpa kunci sendiri (mis. Tier 1 lama) memakai folder legacy
  if (user && user.role === 'master' && user.parent_id == null) {
    const legacy = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(LEGACY_KEY).first();
    return legacy?.value || null;
  }
  return null;
}

export async function setSharedFolderId(db, user, value) {
  const owner = driveOwnerId(user);
  if (owner == null) {
    await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(LEGACY_KEY, value).run();
    return;
  }
  // Tier 1 tetap menulis kunci legacy agar halaman Settings lama tetap bekerja
  if (user.role === 'master' && user.parent_id == null) {
    await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(LEGACY_KEY, value).run();
  }
  await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(`${LEGACY_KEY}:${owner}`, value).run();
}
