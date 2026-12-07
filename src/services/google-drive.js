import { refreshTokenIfNeeded } from './token-manager.js';
import { scoped, driveOwnerId } from '../middleware/auth.js';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';

async function getAuthHeaders(env, db, accountId) {
  let account = await db.prepare('SELECT * FROM accounts WHERE id = ?').bind(accountId).first();
  if (!account) throw new Error('Account not found');
  account = await refreshTokenIfNeeded(env, db, account);
  return { Authorization: `Bearer ${account.access_token}` };
}

export async function listFiles(env, db, accountId, folderId) {
  const headers = await getAuthHeaders(env, db, accountId);
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  const fields = encodeURIComponent('files(id,name,mimeType,size,modifiedTime,iconLink,thumbnailLink,hasThumbnail,shortcutDetails)');
  const res = await fetch(`${DRIVE_API}/files?q=${q}&fields=${fields}&orderBy=folder,name&pageSize=1000`, { headers });
  if (!res.ok) throw new Error(`List files failed: ${res.status}`);
  const data = await res.json();
  return data.files || [];
}

export async function listAllFiles(env, db, accountId, folderId) {
  const headers = await getAuthHeaders(env, db, accountId);
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  const fields = encodeURIComponent('nextPageToken,files(id,name,mimeType,size,modifiedTime,owners(emailAddress))');

  const allFiles = [];
  let pageToken = null;

  do {
    let url = `${DRIVE_API}/files?q=${q}&fields=${fields}&pageSize=1000`;
    if (pageToken) url += `&pageToken=${pageToken}`;

    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`List files failed: ${res.status}`);

    const data = await res.json();
    if (data.files && data.files.length > 0) {
      allFiles.push(...data.files);
    }

    pageToken = data.nextPageToken;
  } while (pageToken);

  return allFiles;
}

export async function uploadFile(env, db, accountId, folderId, fileBuffer, metadata) {
  const headers = await getAuthHeaders(env, db, accountId);
  const boundary = 'udrive_boundary';

  const metadataBody = JSON.stringify({ name: metadata.name, parents: [folderId] });
  const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataBody}\r\n--${boundary}\r\nContent-Type: ${metadata.type}\r\n\r\n`;
  const ending = `\r\n--${boundary}--`;

  const bodyParts = new Uint8Array([
    ...new TextEncoder().encode(body),
    ...new Uint8Array(fileBuffer),
    ...new TextEncoder().encode(ending)
  ]);

  const res = await fetch(`${UPLOAD_API}/files?uploadType=multipart&fields=id,name,mimeType,size`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body: bodyParts
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    console.error(`Upload failed: ${res.status}`, JSON.stringify(errBody));
    throw new Error(`Upload failed: ${res.status} - ${errBody.error?.message || JSON.stringify(errBody)}`);
  }
  return res.json();
}

// Unggahan bertahap (resumable): satu sesi, potongan di-append ke Drive dengan
// Content-Range. Dipakai file besar supaya (a) tiap request tetap di bawah batas
// body Cloudflare, (b) server tidak menahan seluruh file di memori, dan (c)
// unggahan bisa dilanjutkan kalau koneksi putus.
export async function startResumableUpload(env, db, accountId, folderId, metadata, size) {
  const headers = await getAuthHeaders(env, db, accountId);
  const res = await fetch(`${UPLOAD_API}/files?uploadType=resumable&fields=id,name,mimeType,size`, {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': metadata.type || 'application/octet-stream',
      'X-Upload-Content-Length': String(size)
    },
    body: JSON.stringify({ name: metadata.name, parents: folderId ? [folderId] : undefined })
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(`Resumable init failed: ${res.status} - ${errBody.error?.message || 'unknown error'}`);
  }
  const sessionUri = res.headers.get('location');
  if (!sessionUri) throw new Error('Resumable init failed: no session URI returned');
  return sessionUri;
}

// Sesi resumable membawa izinnya sendiri (upload_id), jadi potongan tidak perlu
// header Authorization — sekaligus aman untuk unggahan panjang yang melewati
// masa berlaku token akses.
function receivedFrom(res, start, end) {
  // Drive membalas "Range: bytes=0-<byteTerakhir>"; tanpa header itu belum ada byte masuk.
  const m = String(res.headers.get('range') || '').match(/^bytes=\d+-(\d+)$/);
  return m ? Number(m[1]) + 1 : end + 1;
}

export async function uploadResumableChunk(sessionUri, buffer, start, total, mimeType) {
  const end = start + buffer.byteLength - 1;
  const res = await fetch(sessionUri, {
    method: 'PUT',
    headers: {
      'Content-Type': mimeType || 'application/octet-stream',
      'Content-Length': String(buffer.byteLength),
      'Content-Range': `bytes ${start}-${end}/${total}`
    },
    body: buffer
  });
  if (res.status === 308) return { done: false, received: receivedFrom(res, start, end), status: 308 };
  if (res.status === 404) return { done: false, expired: true, received: start, status: 404 };
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(`Chunk upload failed: ${res.status} - ${errBody.error?.message || 'unknown error'}`);
  }
  return { done: true, received: total, file: await res.json() };
}

// Tanya Drive sudah sampai offset berapa — untuk melanjutkan unggahan yang putus.
export async function resumableUploadOffset(sessionUri, total) {
  const res = await fetch(sessionUri, {
    method: 'PUT',
    headers: { 'Content-Range': `bytes */${total}`, 'Content-Length': '0' }
  });
  if (res.status === 308) return { received: receivedFrom(res, 0, -1), done: false };
  if (res.status === 404) return { expired: true, received: 0, done: false };
  if (!res.ok) throw new Error(`Resumable status failed: ${res.status}`);
  return { received: total, done: true, file: await res.json() };
}

// Overwrite an existing file's bytes (used by the text editor).
export async function updateFileContent(env, db, accountId, fileId, fileBuffer, mimeType) {
  const headers = await getAuthHeaders(env, db, accountId);
  const res = await fetch(`${UPLOAD_API}/files/${fileId}?uploadType=media&fields=id,name,mimeType,size`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': mimeType || 'text/plain' },
    body: fileBuffer
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(`Update content failed: ${res.status} - ${errBody.error?.message || 'unknown error'}`);
  }
  return res.json();
}

// Metadata ringan (termasuk md5Checksum) untuk memeriksa sidik jari file
// sebelum memutuskan unduh ulang.
export async function getFileMeta(env, db, accountId, fileId) {
  const headers = await getAuthHeaders(env, db, accountId);
  const res = await fetch(`${DRIVE_API}/files/${fileId}?fields=name,mimeType,size,modifiedTime,md5Checksum`, { headers });
  if (!res.ok) throw new Error('File metadata fetch failed');
  return res.json();
}

export async function downloadFile(env, db, accountId, fileId, metadata = null) {
  const headers = await getAuthHeaders(env, db, accountId);
  const meta = metadata || await getFileMeta(env, db, accountId, fileId);

  const streamRes = await fetch(`${DRIVE_API}/files/${fileId}?alt=media`, { headers });
  if (!streamRes.ok) throw new Error('File download failed');

  return { metadata: meta, body: streamRes.body, headers: streamRes.headers };
}

export async function downloadFileRange(env, db, accountId, fileId, rangeHeader, metadata = null) {
  const headers = await getAuthHeaders(env, db, accountId);
  const meta = metadata || await getFileMeta(env, db, accountId, fileId);

  const streamRes = await fetch(`${DRIVE_API}/files/${fileId}?alt=media`, {
    headers: { ...headers, Range: rangeHeader }
  });

  return { metadata: meta, body: streamRes.body, status: streamRes.status, headers: streamRes.headers };
}

export async function createFolder(env, db, accountId, parentId, name) {
  const headers = await getAuthHeaders(env, db, accountId);
  const res = await fetch(`${DRIVE_API}/files?fields=id,name,mimeType`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] })
  });
  if (!res.ok) throw new Error(`Create folder failed: ${res.status}`);
  return res.json();
}

export async function renameFile(env, db, accountId, fileId, newName) {
  const headers = await getAuthHeaders(env, db, accountId);
  const res = await fetch(`${DRIVE_API}/files/${fileId}?fields=id,name,mimeType`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: newName })
  });
  if (!res.ok) throw new Error(`Rename failed: ${res.status}`);
  return res.json();
}

export async function deleteFile(env, db, accountId, fileId) {
  const headers = await getAuthHeaders(env, db, accountId);
  const res = await fetch(`${DRIVE_API}/files/${fileId}`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed: true })
  });

  if (res.ok) return;

  const fallbackRes = await fetch(`${DRIVE_API}/files/${fileId}`, { method: 'DELETE', headers });
  if (!fallbackRes.ok) throw new Error(`Delete failed: ${fallbackRes.status}`);
}

export async function permanentDeleteFile(env, db, accountId, fileId) {
  const headers = await getAuthHeaders(env, db, accountId);
  await fetch(`${DRIVE_API}/files/${fileId}`, { method: 'DELETE', headers });
}

export async function restoreFile(env, db, accountId, fileId) {
  const headers = await getAuthHeaders(env, db, accountId);
  await fetch(`${DRIVE_API}/files/${fileId}`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed: false })
  });
}

export async function moveFile(env, db, accountId, fileId, newParentId, oldParentId) {
  const headers = await getAuthHeaders(env, db, accountId);
  const res = await fetch(`${DRIVE_API}/files/${fileId}?addParents=${newParentId}&removeParents=${oldParentId}&fields=id,name,mimeType`, {
    method: 'PATCH',
    headers
  });
  if (!res.ok) throw new Error(`Move failed: ${res.status}`);
  return res.json();
}

export async function copyFile(env, db, accountId, fileId, destinationId) {
  const headers = await getAuthHeaders(env, db, accountId);
  // destinationId may be null (e.g. no shared folder configured) — omit
  // `parents` in that case so the copy lands in the copier's root.
  const body = destinationId ? JSON.stringify({ parents: [destinationId] }) : '{}';
  const res = await fetch(`${DRIVE_API}/files/${fileId}/copy?fields=id,name,mimeType,size`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body
  });
  if (!res.ok) throw new Error(`Copy failed: ${res.status} (${fileId} -> ${destinationId || 'root'})`);
  return res.json();
}

// fileCount=false untuk jalur yang hanya butuh sisa ruang (mis. sebelum upload),
// supaya tidak ada listing tambahan per akun.
export async function getStorageQuota(env, db, accountId, { fileCount = true } = {}) {
  const headers = await getAuthHeaders(env, db, accountId);
  const res = await fetch(`${DRIVE_API}/about?fields=storageQuota`, { headers });
  if (!res.ok) throw new Error('Quota fetch failed');
  const data = await res.json();

  let counted = 0;
  if (fileCount) {
    const countRes = await fetch(`${DRIVE_API}/files?q=${encodeURIComponent("'me' in owners and trashed = false")}&fields=files(id)&pageSize=1000`, { headers });
    if (countRes.ok) {
      const countData = await countRes.json();
      counted = countData.files?.length || 0;
    }
  }

  return {
    limit: parseInt(data.storageQuota.limit || '16106127360'),
    used: parseInt(data.storageQuota.usage || '0'),
    fileCount: counted
  };
}

export async function shareFolder(env, db, primaryAccountId, folderId, email) {
  const headers = await getAuthHeaders(env, db, primaryAccountId);
  const res = await fetch(`${DRIVE_API}/files/${folderId}/permissions`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'user', role: 'writer', emailAddress: email })
  });
  return res.ok;
}

async function canAccessFolder(env, db, accountId, folderId) {
  try {
    const headers = await getAuthHeaders(env, db, accountId);
    const fields = encodeURIComponent('id,mimeType,capabilities(canAddChildren)');
    const res = await fetch(`${DRIVE_API}/files/${folderId}?fields=${fields}&supportsAllDrives=true`, { headers });
    if (!res.ok) return false;

    const folder = await res.json();
    return folder.mimeType === 'application/vnd.google-apps.folder' && folder.capabilities?.canAddChildren !== false;
  } catch {
    return false;
  }
}

export async function ensureAccountFolderAccess(env, db, accountId, folderId, user = null) {
  if (!folderId) return false;
  if (await canAccessFolder(env, db, accountId, folderId)) return true;

  try {
    const account = await db.prepare(scoped(user, 'SELECT email FROM accounts WHERE id = ?')).bind(accountId).first();
    if (!account?.email) return false;

    const primary = await db.prepare(scoped(user, 'SELECT id FROM accounts WHERE is_primary = 1')).first();
    if (!primary) return false;

    const shared = await shareFolder(env, db, primary.id, folderId, account.email);
    if (!shared) return false;

    // Drive permissions can take a moment to propagate.
    for (const delayMs of [1000, 2000, 3000]) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
      if (await canAccessFolder(env, db, accountId, folderId)) return true;
    }

    return false;
  } catch {
    return false;
  }
}

export async function getFileOwnerEmail(env, db, accountId, fileId) {
  const headers = await getAuthHeaders(env, db, accountId);
  const res = await fetch(`${DRIVE_API}/files/${fileId}?fields=owners(emailAddress)`, { headers });
  if (!res.ok) return null;
  const data = await res.json();
  return data.owners?.[0]?.emailAddress || null;
}

export async function getFileInfo(env, db, accountId, fileId) {
  const headers = await getAuthHeaders(env, db, accountId);
  const res = await fetch(`${DRIVE_API}/files/${fileId}?fields=id,name,mimeType,size,modifiedTime,createdTime,parents,owners(emailAddress,displayName),shared,webViewLink`, { headers });
  if (!res.ok) throw new Error('File info fetch failed');
  return res.json();
}

export async function isFolderInside(env, db, accountId, folderId, ancestorId) {
  if (!folderId || !ancestorId) return false;
  if (folderId === ancestorId) return true;
  const headers = await getAuthHeaders(env, db, accountId);
  const seen = new Set();
  let current = folderId;
  for (let i = 0; i < 25; i++) {
    if (seen.has(current)) return false;
    seen.add(current);
    const res = await fetch(`${DRIVE_API}/files/${current}?fields=parents`, { headers });
    if (!res.ok) return false;
    const data = await res.json();
    const parents = data.parents || [];
    if (parents.includes(ancestorId)) return true;
    if (!parents.length) return false;
    current = parents[0];
  }
  return false;
}

export async function checkFileExists(env, db, accountId, fileId) {
  try {
    const headers = await getAuthHeaders(env, db, accountId);
    const res = await fetch(`${DRIVE_API}/files/${fileId}?fields=id,trashed`, { headers });
    if (!res.ok) return false;
    const data = await res.json();
    return !data.trashed;
  } catch {
    return false;
  }
}

export async function listTrash(env, db, accountId) {
  const headers = await getAuthHeaders(env, db, accountId);
  const q = encodeURIComponent('trashed = true');
  const fields = encodeURIComponent('files(id,name,mimeType,size,modifiedTime,trashedTime)');
  const res = await fetch(`${DRIVE_API}/files?q=${q}&fields=${fields}&orderBy=modifiedTime desc&pageSize=200&includeItemsFromAllDrives=true&supportsAllDrives=true`, { headers });
  if (!res.ok) throw new Error('List trash failed');
  const data = await res.json();
  return data.files || [];
}

export async function getThumbnail(env, db, accountId, fileId, size = 200) {
  const headers = await getAuthHeaders(env, db, accountId);
  const res = await fetch(`${DRIVE_API}/files/${fileId}?fields=thumbnailLink`, { headers });
  if (!res.ok) return null;
  const data = await res.json();
  if (!data.thumbnailLink) return null;

  const sizedLink = data.thumbnailLink.replace(/=s\d+/, `=s${size}`);
  const thumbRes = await fetch(sizedLink, { headers });
  if (!thumbRes.ok) return null;

  return {
    body: thumbRes.body,
    contentType: thumbRes.headers.get('content-type'),
    contentLength: thumbRes.headers.get('content-length')
  };
}

// Find which configured account owns the shared folder by reading the folder's
// metadata through each account's token (all checked in parallel). Returns the
// account id, or null when the folder cannot be read or its owner is not one
// of the configured accounts.
export async function findSharedFolderOwner(env, db, folderId, user = null) {
  const { results: accounts } = await db.prepare(scoped(user, 'SELECT id, email FROM accounts')).all();
  const checks = accounts.map(async (acc) => {
    try {
      const headers = await getAuthHeaders(env, db, acc.id);
      const url = `${DRIVE_API}/files/${encodeURIComponent(folderId)}?fields=owners(emailAddress)&supportsAllDrives=true`;
      const res = await fetch(url, { headers });
      if (!res.ok) return null;
      const data = await res.json();
      const ownerEmail = data.owners?.[0]?.emailAddress;
      if (!ownerEmail) return null;
      const owner = accounts.find(a => a.email === ownerEmail);
      return owner ? owner.id : null;
    } catch {
      return null;
    }
  });
  const results = await Promise.all(checks);
  return results.find(id => id !== null) ?? null;
}

// Akun pemilik folder bersama (folder ada di drive-nya) — dipakai untuk
// mengecualikannya dari upload. Hasilnya di-cache sebentar karena ownership
// folder jarang berubah dan panggilan ini butuh request ke Drive.
const ownerCache = new Map();
const OWNER_TTL = 10 * 60 * 1000;

export async function sharedFolderOwnerAccountId(env, db, folderId, user = null) {
  if (!folderId) return null;
  // Kunci cache per pemilik database drive: folder id yang sama tak boleh
  // tercampur antar master, dan id akun hanya valid di DB-nya sendiri.
  const cacheKey = `${driveOwnerId(user) ?? 'root'}:${folderId}`;
  const hit = ownerCache.get(cacheKey);
  if (hit && Date.now() - hit.at < OWNER_TTL) return hit.id;

  let id = null;
  // Coba lewat token akun primary dulu (1 request); kalau gagal, telusuri semua akun.
  const primary = await db.prepare(scoped(user, 'SELECT id FROM accounts WHERE is_primary = 1')).first();
  if (primary) {
    try {
      const headers = await getAuthHeaders(env, db, primary.id);
      const url = `${DRIVE_API}/files/${encodeURIComponent(folderId)}?fields=owners(emailAddress)&supportsAllDrives=true`;
      const res = await fetch(url, { headers });
      const ownerEmail = res.ok ? (await res.json()).owners?.[0]?.emailAddress : null;
      if (ownerEmail) {
        const acc = await db.prepare(scoped(user, 'SELECT id FROM accounts WHERE lower(email) = ?'))
          .bind(String(ownerEmail).toLowerCase()).first();
        if (acc) id = acc.id;
      }
    } catch {}
  }
  if (id == null) id = await findSharedFolderOwner(env, db, folderId, user);

  if (id != null) ownerCache.set(cacheKey, { at: Date.now(), id });
  return id;
}

// Delete everything inside the shared folder (recursively, including trashed
// items). Each item is deleted with the token of the account that owns it, so
// files stay owner-deleted instead of being removed by one account. The shared
// folder itself is kept.
// that folder and everything inside it is kept.
export async function cleanSharedFolderContents(env, db, accountId, folderId) {
  const listHeaders = await getAuthHeaders(env, db, accountId);
  const errors = [];
  let deleted = 0;
  let failed = 0;

  // email -> akun, supaya tiap item dihapus dengan token pemiliknya.
  const { results: accounts } = await db.prepare('SELECT id, email FROM accounts').all();
  const byEmail = new Map(accounts.map(a => [String(a.email || '').toLowerCase(), a.id]));
  const headersByAccount = new Map([[accountId, listHeaders]]);
  const headersFor = async (id) => {
    if (!headersByAccount.has(id)) headersByAccount.set(id, await getAuthHeaders(env, db, id));
    return headersByAccount.get(id);
  };

  // 1) Telusuri pohon folder bersama; kedalaman dipakai untuk urutan hapus.
  const items = [];
  let frontier = [{ id: folderId, level: 0 }];
  while (frontier.length) {
    const next = [];
    for (const node of frontier) {
      for (const trashed of [false, true]) {
        let pageToken = null;
        do {
          const q = encodeURIComponent(`'${node.id}' in parents and trashed = ${trashed}`);
          const fields = encodeURIComponent('nextPageToken,files(id,name,mimeType,parents,owners(emailAddress))');
          let url = `${DRIVE_API}/files?q=${q}&fields=${fields}&pageSize=1000`;
          if (pageToken) url += `&pageToken=${pageToken}`;

          const res = await fetch(url, { headers: listHeaders });
          if (!res.ok) {
            errors.push({ accountId, error: `List failed: ${res.status}` });
            break;
          }
          const data = await res.json();
          for (const f of data.files || []) {
            // Folder File Share beserta isinya tidak disentuh.
            items.push({ ...f, level: node.level + 1 });
            if (f.mimeType === FOLDER_MIME) next.push({ id: f.id, level: node.level + 1 });
          }
          pageToken = data.nextPageToken;
        } while (pageToken);
      }
    }
    frontier = next;
  }

  // 2) File dulu, lalu folder dari yang terdalam.
  const isFolder = (f) => f.mimeType === FOLDER_MIME;
  const order = [...items].sort((a, b) => (Number(isFolder(a)) - Number(isFolder(b))) || (b.level - a.level));

  for (const item of order) {
    const ownerEmail = String(item.owners?.[0]?.emailAddress || '').toLowerCase();
    let ownerId = byEmail.get(ownerEmail) || null;
    if (!ownerId) {
      const row = await db.prepare('SELECT account_id FROM file_owners WHERE file_id = ?').bind(item.id).first();
      ownerId = row?.account_id || accountId;
    }
    try {
      const res = await fetch(`${DRIVE_API}/files/${item.id}`, { method: 'DELETE', headers: await headersFor(ownerId) });
      if (res.ok || res.status === 404) {
        deleted++;
        await db.prepare('DELETE FROM file_owners WHERE file_id = ?').bind(item.id).run();
      } else {
        failed++;
        errors.push({ accountId: ownerId, fileId: item.id, error: `${res.status}` });
      }
    } catch (e) {
      failed++;
      errors.push({ accountId: ownerId, fileId: item.id, error: e.message });
    }
  }

  return { deleted, failed, errors };
}
