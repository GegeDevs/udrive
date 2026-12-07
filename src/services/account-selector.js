import { scoped } from '../middleware/auth.js';
import { getStorageQuota, sharedFolderOwnerAccountId } from './google-drive.js';
import { getSharedFolderId } from './shared-folder.js';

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

// Akun primary dan akun pemilik folder bersama tidak boleh dipakai mengunggah
// file: keduanya hanya untuk membuat folder, supaya kuotanya tetap lega sebagai
// tempat folder bersama. Kalau keduanya sama, satu id saja.
export async function reservedUploadAccountIds(env, db, user = null) {
  const ids = new Set();
  const primary = await db.prepare(scoped(user, 'SELECT id FROM accounts WHERE is_primary = 1')).first();
  if (primary) ids.add(Number(primary.id));
  const ownerId = await sharedFolderOwnerAccountId(env, db, await getSharedFolderId(db, user), user);
  if (ownerId != null) ids.add(Number(ownerId));
  return [...ids];
}

// Pilih akun yang benar-benar punya ruang untuk file sebesar fileSize, urut dari
// sisa ruang terbesar menurut DB lalu diverifikasi live ke Drive.
export async function selectAccount(env, db, fileSize, user = null, extraExclude = []) {
  const excluded = [...new Set([...await reservedUploadAccountIds(env, db, user), ...extraExclude.map(Number)])];
  const { results } = await db.prepare(
    scoped(user, 'SELECT * FROM accounts WHERE is_primary = 0'
      + (excluded.length ? ` AND id NOT IN (${excluded.join(',')})` : '')
      + ' ORDER BY (storage_limit - storage_used) DESC')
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