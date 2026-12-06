import { Hono } from 'hono';
import { requireAuth, requirePermission, scoped, scopePredicate, driveOwnerId } from '../middleware/auth.js';
import { getSharedFolderId } from '../services/shared-folder.js';
import { mapWithConcurrency, getConcurrencyLimit } from '../services/concurrency.js';
import * as drive from '../services/google-drive.js';

const storage = new Hono();

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const EXT_CACHE_TTL = 10 * 60 * 1000;
const EXT_MAX_FOLDERS = 1500;
const EXT_TOP = 10;
// File bawaan Google Drive tidak menyimpan ekstensi di namanya.
const GOOGLE_EXT = {
  'application/vnd.google-apps.document': 'gdoc',
  'application/vnd.google-apps.spreadsheet': 'gsheet',
  'application/vnd.google-apps.presentation': 'gslide',
  'application/vnd.google-apps.form': 'gform'
};

// Cache per pemilik database drive. Pindai pohon folder bisa lama, jadi hasilnya
// ditahan sebentar — pola sama seperti searchCache di src/routes/files.js.
const extCache = new Map();

function extOf(file) {
  if (GOOGLE_EXT[file.mimeType]) return GOOGLE_EXT[file.mimeType];
  const name = file.name || '';
  const i = name.lastIndexOf('.');
  if (i <= 0 || i === name.length - 1) return '(tanpa ekstensi)';
  return name.slice(i + 1).toLowerCase();
}

async function scanExtensions(env, db, user) {
  const rootId = await getSharedFolderId(db, user);
  if (!rootId) return { error: 'No shared folder configured' };
  const primary = await db.prepare(scoped(user, 'SELECT id FROM accounts WHERE is_primary = 1')).first();
  if (!primary) return { error: 'No primary account set' };

  const limit = Math.max(8, await getConcurrencyLimit(db));
  const counts = new Map();
  const bytesByEmail = new Map(); // pemilik file -> { used, files }
  let files = 0;
  let folders = 0;
  let truncated = false;
  let frontier = [rootId];

  while (frontier.length) {
    // Batasi jumlah folder per putaran supaya kapasitas tidak terlampaui
    // hanya karena satu batch frontier besar.
    if (frontier.length > EXT_MAX_FOLDERS - folders) {
      frontier = frontier.slice(0, Math.max(EXT_MAX_FOLDERS - folders, 0));
      truncated = true;
    }
    const listings = await mapWithConcurrency(frontier, limit, async (folderId) => {
      try {
        return await drive.listAllFiles(env, db, primary.id, folderId);
      } catch {
        return [];
      }
    });

    frontier = [];
    for (const children of listings) {
      folders++;
      for (const child of children) {
        if (child.mimeType === FOLDER_MIME) {
          frontier.push(child.id);
        } else {
          files++;
          const ext = extOf(child);
          counts.set(ext, (counts.get(ext) || 0) + 1);
          const email = String(child.owners?.[0]?.emailAddress || '').toLowerCase();
          const slot = bytesByEmail.get(email) || { used: 0, files: 0 };
          slot.used += Number(child.size || 0);
          slot.files++;
          bytesByEmail.set(email, slot);
        }
      }
    }
  }

  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, EXT_TOP)
    .map(([ext, count]) => ({ ext, count }));

  // Pemakaian per akun dihitung dari isi folder bersama saja, dipetakan ke id
  // akun lewat email pemilik (folder bersama ada di drive pemilik, jadi tiap
  // file di dalamnya dimiliki akun yang mengunggahnya).
  const { results: accs } = await db.prepare(scoped(user, 'SELECT id, email FROM accounts')).all();
  const idByEmail = new Map(accs.map(a => [String(a.email || '').toLowerCase(), a.id]));
  const perAccount = [...bytesByEmail.entries()]
    .map(([email, v]) => ({ accountId: idByEmail.get(email) ?? null, used: v.used, files: v.files }))
    .sort((a, b) => b.used - a.used);

  return { scanned_at: Date.now(), files, folders, truncated, top, per_account: perAccount };
}

// Statistik My Drive. Angka kuota/file diambil dari DB (kuota akun + jumlah file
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

// Hasil pindai ekstensi terakhir (scanned_at null = belum pernah dipindai).
storage.get('/extensions', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requirePermission(c, user, 'storage:view');
  if (err) return err;

  const hit = extCache.get(String(driveOwnerId(user)));
  if (hit && Date.now() - hit.at < EXT_CACHE_TTL) return c.json({ ...hit.data, cached: true });
  return c.json({ scanned_at: null, top: [] });
});

// Pindai pohon folder bersama untuk menghitung ekstensi. Sinkron: drive besar
// bisa lama, karena itu tombolnya manual di halaman Storage.
storage.post('/extensions/scan', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requirePermission(c, user, 'storage:view');
  if (err) return err;

  const db = c.get('db');
  const result = await scanExtensions(c.env, db, user);
  if (result.error) return c.json({ error: result.error }, 400);

  extCache.set(String(driveOwnerId(user)), { at: Date.now(), data: result });
  return c.json(result);
});

export default storage;
