import { scoped } from '../middleware/auth.js';
import { getStorageQuota } from './google-drive.js';

// Sisa ruang dicek langsung ke Google Drive sebelum dipakai: angka di DB bisa
// basi (upload dari luar UDrive, kuota Google telat update). Hasilnya sekalian
// disimpan supaya tampilan kuota ikut segar.
export async function refreshAccountQuota(env, db, account) {
  try {
    const quota = await getStorageQuota(env, db, account.id, { fileCount: false });
    await db.prepare("UPDATE accounts SET storage_limit = ?, storage_used = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(quota.limit, quota.used, account.id).run();
    return { limit: quota.limit, used: quota.used };
  } catch {
    // Drive tak terjangkau (token/jaringan): pakai angka terakhir di DB.
    return { limit: account.storage_limit || 0, used: account.storage_used || 0 };
  }
}

// Pilih akun non-primary yang benar-benar punya ruang untuk file sebesar
// fileSize, urut dari sisa ruang terbesar menurut DB lalu diverifikasi live.
export async function selectAccount(env, db, fileSize, user = null) {
  const { results } = await db.prepare(
    scoped(user, 'SELECT * FROM accounts WHERE is_primary = 0 ORDER BY (storage_limit - storage_used) DESC')
  ).all();

  for (const account of results) {
    const { limit, used } = await refreshAccountQuota(env, db, account);
    if (limit - used >= fileSize) {
      return { ...account, storage_limit: limit, storage_used: used };
    }
  }

  return null;
}

export async function selectShareAccount(env, db, fileSize, user = null) {
  const setting = await db.prepare("SELECT value FROM settings WHERE key = 'share_allowed_accounts'").first();
  let allowedIds = null;
  if (setting?.value) {
    try {
      const parsed = JSON.parse(setting.value);
      if (Array.isArray(parsed) && parsed.length > 0) {
        allowedIds = parsed;
      }
    } catch {}
  }

  const { results } = await db.prepare(
    scoped(user, 'SELECT * FROM accounts ORDER BY (storage_limit - storage_used) DESC')
  ).all();

  for (const account of results) {
    if (allowedIds && !allowedIds.includes(account.id)) continue;
    const { limit, used } = await refreshAccountQuota(env, db, account);
    if (limit - used >= fileSize) {
      return { ...account, storage_limit: limit, storage_used: used };
    }
  }

  return null;
}