// Sesi unggahan bertahap (Drive resumable) — dipakai jalur My Drive
// (src/routes/files.js) dan link share publik (src/routes/share-links.js).
// Potongan di-append ke satu sesi Drive, jadi batas body Cloudflare (100 MB/request)
// dan timeout origin ~100 detik tidak berlaku dan server tak menahan file di memori.
export const CHUNK_SIZE = 8 * 1024 * 1024; // kelipatan 256 KB yang diminta Drive

const SESSION_TTL = 6 * 60 * 60 * 1000;

// shortcut: sesi di memori proses — hilang saat restart, tidak dibagi antar proses;
// klien mengulang dari offset 0 kalau itu terjadi.
const sessions = new Map();

export function createUploadSession(data) {
  const id = crypto.randomUUID();
  sessions.set(id, { ...data, startedAt: Date.now() });
  return id;
}

export function takeUploadSession(id) {
  const session = id ? sessions.get(id) : null;
  if (!session) return null;
  if (Date.now() - session.startedAt > SESSION_TTL) {
    sessions.delete(id);
    return null;
  }
  return session;
}

export function dropUploadSession(id) {
  sessions.delete(id);
}
