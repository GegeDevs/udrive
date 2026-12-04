// AI chat assistant: an OpenAI-compatible /chat/completions loop with a small
// set of file-management tools on top of src/services/google-drive.js.
//
// Endpoint/model/key live in the settings table (per master/Tier 2 owner), so
// one deploy can point at its own Ollama/LM Studio/OpenRouter instance.

import { Hono } from 'hono';
import { requireAuth, requirePermission, scoped } from '../middleware/auth.js';
import { getSharedFolderId } from '../services/shared-folder.js';
import { logActivity } from '../services/logger.js';
import * as drive from '../services/google-drive.js';

const ai = new Hono();
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const MAX_STEPS = 5;
const TOOL_RESULT_LIMIT = 4000;
const MODEL_TIMEOUT_MS = 60000;
// Sesi chat: percakapan dimiliki client (localStorage) dan disalin ke server
// secara append-only; batasnya sama seperti desain UMail.
const SESSION_MAX = 15;
const MESSAGE_MAX = 60;
const MESSAGE_CHARS = 4000;
const CONTEXT_MESSAGES = 8;
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,40}$/;
const USER_MSG_PER_HOUR = 30;
// Tool yang hanya membaca tidak pernah minta konfirmasi.
export const READ_TOOLS = new Set(['list_files', 'search_files', 'storage_info', 'file_link']);
// Aksi yang tidak bisa dibatalkan dari UI tetap konfirmasi walau mode Auto.
export const DESTRUCTIVE_TOOLS = new Set(['trash_file']);

const SETTING_KEYS = ['ai_enabled', 'ai_base_url', 'ai_model', 'ai_api_key'];

// Tool -> permission the caller must hold. Masters hold every permission.
export const TOOL_PERMISSIONS = {
  list_files: 'drive:view',
  search_files: 'drive:view',
  storage_info: 'drive:view',
  create_folder: 'drive:create_folder',
  rename_file: 'drive:rename',
  move_file: 'drive:move',
  trash_file: 'drive:delete',
  file_link: 'drive:view'
};

export const TOOL_NAMES = Object.keys(TOOL_PERMISSIONS);

export const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and folders inside a folder of My Drive.',
      parameters: {
        type: 'object',
        properties: {
          folder_id: { type: 'string', description: 'Folder ID. Omit to list the shared folder root.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search files/folders by name (case-insensitive, substring) across the whole shared folder tree. Returns id, name, parent folder and path.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Part of the file name to look for.' } },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'storage_info',
      description: 'Total storage used/limit across all Drive accounts.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'file_link',
      description: 'Get a clickable Google Drive link to open a file or folder. Use it whenever the user asks to open, view or link a file.',
      parameters: {
        type: 'object',
        properties: { file_id: { type: 'string', description: 'File or folder ID.' } },
        required: ['file_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_folder',
      description: 'Create a new folder.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          parent_id: { type: 'string', description: 'Parent folder ID. Omit to create in the shared folder root.' }
        },
        required: ['name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'rename_file',
      description: 'Rename a file or folder.',
      parameters: {
        type: 'object',
        properties: { file_id: { type: 'string' }, new_name: { type: 'string' } },
        required: ['file_id', 'new_name']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'move_file',
      description: 'Move a file or folder into another folder.',
      parameters: {
        type: 'object',
        properties: { file_id: { type: 'string' }, folder_id: { type: 'string', description: 'Destination folder ID.' } },
        required: ['file_id', 'folder_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'trash_file',
      description: 'Move a file or folder to the Drive trash (recoverable).',
      parameters: {
        type: 'object',
        properties: { file_id: { type: 'string' } },
        required: ['file_id']
      }
    }
  }
];

const SYSTEM_PROMPT = [
  'Kamu adalah asisten manajemen file UDrive (penyimpanan Google Drive gabungan beberapa akun).',
  'Jawab dalam bahasa Indonesia, singkat dan langsung.',
  'Gunakan tool yang tersedia untuk melihat isi drive sebelum menjawab pertanyaan tentang file; jangan mengarang nama atau ID file.',
  'Selalu sebutkan nama file dan folder (bukan ID) di jawabanmu, dan jelaskan aksi yang sudah/akan dilakukan.',
  'Penghapusan selalu ke Trash supaya masih bisa dipulihkan.',
  'Kalau permintaan user ambigu (nama file lebih dari satu kandidat), tanya dulu mana yang dimaksud.',
  'Kamu tidak bisa membaca isi file (gambar/dokumen). Tiap kali kamu menampilkan hasil pencarian atau isi folder, sertakan link UDrive item itu (field udrive_link) pada baris berikutnya, tanpa perlu diminta; tulis apa adanya sebagai [nama](#/?folderId=...). Pakai link UDrive, bukan link drive.google.com.',
  'Kalau user minta membuka, melihat isi, atau minta link sebuah file, panggil tool file_link. Link UDrive (field link) ditaruh di baris sendiri sebagai [nama](#/?folderId=...); pakai drive_link hanya kalau user minta file aslinya di Google Drive.'
].join(' ');

function settingKey(key, user) {
  // Tier 2 (punya parent_id) menyimpan settingnya sendiri sebagai `<key>:<id>`.
  return user?.parent_id != null ? `${key}:${user.id}` : key;
}

async function readAiConfig(db, user) {
  const cfg = {};
  for (const key of SETTING_KEYS) {
    const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(settingKey(key, user)).first();
    if (row?.value) cfg[key] = row.value;
  }
  return {
    enabled: cfg.ai_enabled !== '0',
    baseUrl: (cfg.ai_base_url || process.env.AI_BASE_URL || '').replace(/\/+$/, ''),
    model: cfg.ai_model || process.env.AI_MODEL || '',
    apiKey: cfg.ai_api_key || process.env.AI_API_KEY || ''
  };
}

async function primaryAccountId(db, user) {
  const row = await db.prepare(scoped(user, 'SELECT id FROM accounts WHERE is_primary = 1')).first();
  return row?.id || null;
}

// Lokasi file: pakai pemilik yang tercatat, kalau tidak ada anggap akun primary.
async function accountForFile(db, user, fileId) {
  const owner = await db.prepare(
    'SELECT fo.account_id FROM file_owners fo JOIN accounts a ON a.id = fo.account_id WHERE fo.file_id = ?' +
    (user?.id != null ? ' AND (a.owner_id = ? OR a.owner_id IS NULL)' : '')
  ).bind(...(user?.id != null ? [fileId, user.id] : [fileId])).first();
  return owner?.account_id || await primaryAccountId(db, user);
}

// Link dalam app UDrive: folder bisa dibuka lewat hash route file manager.
// Folder -> folder itu sendiri; file -> folder yang memuatnya (preview file belum punya deep link).
const appLink = (folderId) => (folderId ? `#/?folderId=${folderId}` : '#/');

function compact(children, folderId) {
  return children.map(f => ({
    id: f.id,
    name: f.name,
    type: f.mimeType === FOLDER_MIME ? 'folder' : 'file',
    size: f.size ? Number(f.size) : null,
    modified: f.modifiedTime || null,
    udrive_link: appLink(f.mimeType === FOLDER_MIME ? f.id : folderId)
  }));
}

// Bounded breadth-first name search. The full-tree search used by the UI lives
// in routes/files.js with different limits; chat only needs a shallow answer.
async function searchByName(driveImpl, ctx, rootId, rootAccountId, needle, maxFolders = 60, maxResults = 30) {
  const matches = [];
  let frontier = [{ id: rootId, path: '' }];
  let scanned = 0;
  let truncated = false;

  while (frontier.length) {
    if (matches.length >= maxResults || scanned >= maxFolders) { truncated = true; break; }
    const next = [];
    for (const folder of frontier) {
      if (matches.length >= maxResults || scanned >= maxFolders) { truncated = true; break; }
      scanned++;
      let children = [];
      try {
        children = await driveImpl.listAllFiles(ctx.env, ctx.db, rootAccountId, folder.id);
      } catch {
        continue;
      }
      for (const child of children) {
        if (child.name.toLowerCase().includes(needle)) {
          matches.push({
            id: child.id,
            name: child.name,
            type: child.mimeType === FOLDER_MIME ? 'folder' : 'file',
            parent_id: folder.id,
            path: folder.path || '/',
            udrive_link: appLink(child.mimeType === FOLDER_MIME ? child.id : folder.id)
          });
        }
        if (child.mimeType === FOLDER_MIME) {
          next.push({ id: child.id, name: child.name, path: `${folder.path}/${child.name}` });
        }
      }
    }
    frontier = next;
  }

  return { matches: matches.slice(0, maxResults), scanned_folders: scanned, truncated };
}

// Jalankan satu tool. ctx: { env, db, user, drive }. Mengembalikan objek hasil
// atau { error } — tidak pernah throw, supaya model bisa memperbaiki sendiri.
export async function runTool(name, args = {}, ctx) {
  const perm = TOOL_PERMISSIONS[name];
  if (!perm) return { error: `Unknown tool: ${name}` };
  if (!ctx.user?.permissions?.includes(perm)) return { error: `Permission denied: ${perm}` };

  const driveImpl = ctx.drive || drive;
  const db = ctx.db;
  const user = ctx.user;

  switch (name) {
    case 'list_files': {
      const rootId = args.folder_id || await getSharedFolderId(db, user);
      if (!rootId) return { error: 'No shared folder configured' };
      const accountId = args.folder_id ? await accountForFile(db, user, args.folder_id) : await primaryAccountId(db, user);
      if (!accountId) return { error: 'No primary account set' };
      const children = await driveImpl.listFiles(ctx.env, db, accountId, rootId);
      return { folder_id: rootId, items: compact(children, rootId) };
    }

    case 'search_files': {
      const needle = String(args.query || '').trim().toLowerCase();
      if (needle.length < 2) return { error: 'query harus minimal 2 karakter' };
      const rootId = await getSharedFolderId(db, user);
      if (!rootId) return { error: 'No shared folder configured' };
      const accountId = await primaryAccountId(db, user);
      if (!accountId) return { error: 'No primary account set' };
      return await searchByName(driveImpl, ctx, rootId, accountId, needle);
    }

    case 'storage_info': {
      const { results } = await db.prepare(scoped(user, 'SELECT email, storage_limit, storage_used, file_count FROM accounts')).all();
      const sum = (k) => results.reduce((a, r) => a + (Number(r[k]) || 0), 0);
      return { accounts: results.length, storage_limit: sum('storage_limit'), storage_used: sum('storage_used'), files: sum('file_count') };
    }

    case 'file_link': {
      if (!args.file_id) return { error: 'file_id wajib diisi' };
      const accountId = await accountForFile(db, user, args.file_id);
      if (!accountId) return { error: 'No account owns this file' };
      const info = await driveImpl.getFileInfo(ctx.env, db, accountId, args.file_id);
      const isFolder = info?.mimeType === FOLDER_MIME;
      return {
        id: args.file_id,
        name: info?.name || null,
        type: isFolder ? 'folder' : 'file',
        link: appLink(isFolder ? args.file_id : info?.parents?.[0]),
        drive_link: info?.webViewLink || null
      };
    }

    case 'create_folder': {
      const name = String(args.name || '').trim();
      if (!name) return { error: 'name wajib diisi' };
      const parentId = args.parent_id || await getSharedFolderId(db, user);
      if (!parentId) return { error: 'No shared folder configured' };
      const accountId = args.parent_id ? await accountForFile(db, user, args.parent_id) : await primaryAccountId(db, user);
      if (!accountId) return { error: 'No primary account set' };
      const folder = await driveImpl.createFolder(ctx.env, db, accountId, parentId, name);
      return { created: { id: folder.id, name: folder.name || name }, parent_id: parentId };
    }

    case 'rename_file': {
      const newName = String(args.new_name || '').trim();
      if (!args.file_id || !newName) return { error: 'file_id dan new_name wajib diisi' };
      const accountId = await accountForFile(db, user, args.file_id);
      if (!accountId) return { error: 'No account owns this file' };
      const info = await driveImpl.getFileInfo(ctx.env, db, accountId, args.file_id);
      const result = await driveImpl.renameFile(ctx.env, db, accountId, args.file_id, newName);
      return { renamed: { id: args.file_id, from: info?.name || null, to: newName, result_name: result?.name || newName } };
    }

    case 'move_file': {
      if (!args.file_id || !args.folder_id) return { error: 'file_id dan folder_id wajib diisi' };
      const accountId = await accountForFile(db, user, args.file_id);
      if (!accountId) return { error: 'No account owns this file' };
      const info = await driveImpl.getFileInfo(ctx.env, db, accountId, args.file_id);
      const oldParent = info?.parents?.[0];
      const result = await driveImpl.moveFile(ctx.env, db, accountId, args.file_id, args.folder_id, oldParent);
      return { moved: { id: args.file_id, name: info?.name || null, to: args.folder_id, from: oldParent || null, result: result?.id || args.file_id } };
    }

    case 'trash_file': {
      if (!args.file_id) return { error: 'file_id wajib diisi' };
      const accountId = await accountForFile(db, user, args.file_id);
      if (!accountId) return { error: 'No account owns this file' };
      const info = await driveImpl.getFileInfo(ctx.env, db, accountId, args.file_id);
      await driveImpl.deleteFile(ctx.env, db, accountId, args.file_id);
      await db.prepare('DELETE FROM file_owners WHERE file_id = ?').bind(args.file_id).run();
      return { trashed: { id: args.file_id, name: info?.name || null }, recoverable: true };
    }

    default:
      return { error: `Unhandled tool: ${name}` };
  }
}

function toolResult(value) {
  const text = JSON.stringify(value);
  return text.length > TOOL_RESULT_LIMIT ? `${text.slice(0, TOOL_RESULT_LIMIT)}…(dipotong)` : text;
}

// Transcript dikirim client; server hanya memakai 8 pesan terakhir sebagai
// konteks ke model (pesan terbaru selalu dari user).
export function buildChatContext(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter(m => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
    .map(m => ({ role: m.role, content: m.content.slice(0, MESSAGE_CHARS) }))
    .filter(m => m.content.trim())
    .slice(-CONTEXT_MESSAGES);
}

export function sanitizeStoredMessages(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter(m => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string' && m.content.trim())
    .slice(-MESSAGE_MAX)
    .map(m => ({
      clientId: String(m.clientId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60),
      role: m.role,
      content: m.content.slice(0, MESSAGE_CHARS),
      createdAt: Number(m.createdAt) || Date.now()
    }))
    .filter(m => m.clientId);
}

async function loadSessions(db, userId) {
  const { results: rows } = await db.prepare(`SELECT id, title, updated_at FROM ai_chat_sessions
    WHERE user_id = ? AND deleted = 0 ORDER BY updated_at DESC LIMIT ${SESSION_MAX}`).bind(userId).all();
  const sessions = [];
  for (const row of rows) {
    const { results: stored } = await db.prepare(`SELECT client_id, role, content, created_at FROM ai_messages
      WHERE user_id = ? AND session_id = ? ORDER BY id ASC`).bind(userId, row.id).all();
    sessions.push({
      id: row.id,
      title: row.title,
      updatedAt: row.updated_at,
      messages: stored.map(m => ({ clientId: m.client_id, role: m.role, content: m.content, createdAt: m.created_at }))
    });
  }
  return sessions;
}

// Baca saja: langsung. Mode Setujui: semua perubahan dikonfirmasi.
// Mode Auto: perubahan jalan sendiri, kecuali yang destruktif.
export function needsApproval(toolCalls, mode) {
  const writes = toolCalls.filter(tc => !READ_TOOLS.has(tc.function?.name));
  if (!writes.length) return false;
  if (mode !== 'auto') return true;
  return writes.some(tc => DESTRUCTIVE_TOOLS.has(tc.function?.name));
}

// Satu putaran percakapan ke endpoint OpenAI-compatible.
async function callModel(cfg, messages) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  let res;
  try {
    res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: cfg.model, messages, tools: TOOLS, tool_choice: 'auto' }),
      signal: AbortSignal.timeout(MODEL_TIMEOUT_MS)
    });
  } catch (err) {
    return { error: `Tidak bisa menghubungi ${cfg.baseUrl}: ${err.message}` };
  }
  if (!res.ok) {
    const body = await res.text();
    return { error: `AI endpoint menolak (${res.status}): ${body.slice(0, 300)}` };
  }

  const data = await res.json();
  const message = data?.choices?.[0]?.message;
  if (!message) return { error: 'AI endpoint mengembalikan respons kosong' };
  return { message };
}

function toProposals(toolCalls) {
  return toolCalls.map(tc => {
    let args = {};
    try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { args = {}; }
    return { call_id: tc.id, tool: tc.function?.name, args, permission: TOOL_PERMISSIONS[tc.function?.name] || null };
  });
}

// Daftar setting/percakapan boleh dipakai user mana pun yang punya drive:view;
// konfigurasi endpoint hanya untuk pemegang settings:edit.
ai.get('/config', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requirePermission(c, user, 'drive:view');
  if (err) return err;

  const cfg = await readAiConfig(c.get('db'), user);
  return c.json({
    enabled: cfg.enabled && !!cfg.baseUrl && !!cfg.model,
    model: cfg.model || null,
    can_configure: user.permissions.includes('settings:edit')
  });
});

ai.get('/history', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requirePermission(c, user, 'drive:view');
  if (err) return err;

  return c.json({ sessions: await loadSessions(c.get('db'), user.id) });
});

// Append-only: client_id duplikat diabaikan, jadi dua perangkat tidak saling menimpa.
ai.post('/history/sessions/:id/messages', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requirePermission(c, user, 'drive:view');
  if (err) return err;

  const id = String(c.req.param('id') || '');
  if (!SESSION_ID_RE.test(id)) return c.json({ error: 'ID sesi tidak valid' }, 400);

  const db = c.get('db');
  const body = await c.req.json().catch(() => ({}));
  const messages = sanitizeStoredMessages(body.messages);
  if (!messages.length) return c.json({ error: 'messages wajib diisi' }, 400);

  const existing = await db.prepare('SELECT deleted FROM ai_chat_sessions WHERE id = ? AND user_id = ?')
    .bind(id, user.id).first();
  if (existing?.deleted) return c.json({ error: 'Chat sudah dihapus' }, 410);

  await db.prepare(`INSERT INTO ai_chat_sessions (id, user_id, title, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(id, user_id) DO UPDATE SET
      title = CASE WHEN ai_chat_sessions.title = '' THEN excluded.title ELSE ai_chat_sessions.title END,
      updated_at = excluded.updated_at
    WHERE ai_chat_sessions.deleted = 0`)
    .bind(id, user.id, String(body.title || '').slice(0, 80), Date.now()).run();

  const insert = db.prepare(`INSERT OR IGNORE INTO ai_messages (user_id, session_id, client_id, role, content, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`);
  let appended = 0;
  for (const m of messages) {
    const res = await insert.bind(user.id, id, m.clientId, m.role, m.content, m.createdAt).run();
    if (res?.meta?.changes) appended += 1;
  }

  // pangkas: 60 pesan terbaru per sesi, 15 sesi terbaru per user
  await db.prepare(`DELETE FROM ai_messages WHERE user_id = ? AND session_id = ? AND id NOT IN (
      SELECT id FROM ai_messages WHERE user_id = ? AND session_id = ? ORDER BY id DESC LIMIT ${MESSAGE_MAX})`)
    .bind(user.id, id, user.id, id).run();
  const { results: stale } = await db.prepare(`SELECT id FROM ai_chat_sessions WHERE user_id = ? AND deleted = 0
    ORDER BY updated_at DESC LIMIT -1 OFFSET ${SESSION_MAX}`).bind(user.id).all();
  for (const session of stale) {
    await db.prepare('DELETE FROM ai_messages WHERE user_id = ? AND session_id = ?').bind(user.id, session.id).run();
    await db.prepare('DELETE FROM ai_chat_sessions WHERE user_id = ? AND id = ?').bind(user.id, session.id).run();
  }

  return c.json({ ok: true, appended });
});

ai.delete('/history/sessions/:id', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requirePermission(c, user, 'drive:view');
  if (err) return err;

  const db = c.get('db');
  const id = String(c.req.param('id') || '');
  await db.prepare('UPDATE ai_chat_sessions SET deleted = 1, title = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind('', Date.now(), id, user.id).run();
  await db.prepare('DELETE FROM ai_messages WHERE user_id = ? AND session_id = ?').bind(user.id, id).run();
  return c.json({ ok: true });
});

ai.post('/chat', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requirePermission(c, user, 'drive:view');
  if (err) return err;

  const db = c.get('db');
  const cfg = await readAiConfig(db, user);
  if (!cfg.enabled) return c.json({ error: 'AI chat dimatikan di Settings > Integrations' }, 400);
  if (!cfg.baseUrl || !cfg.model) return c.json({ error: 'AI endpoint belum diatur di Settings > Integrations' }, 400);

  const body = await c.req.json().catch(() => ({}));
  const context = buildChatContext(body.messages);
  if (!context.length || context[context.length - 1].role !== 'user') {
    return c.json({ error: 'messages wajib diisi dan pesan terakhir dari user' }, 400);
  }
  const mode = body.mode === 'auto' ? 'auto' : 'ask';

  // Batas per user: tiap pesan bisa memicu MAX_STEPS panggilan model. Hanya
  // baris hasil sinkron client (client_id terisi) yang dihitung.
  const recent = await db.prepare(`SELECT COUNT(*) AS n FROM ai_messages
    WHERE user_id = ? AND role = 'user' AND client_id != '' AND created_at >= ?`)
    .bind(user.id, Date.now() - 3600000).first();
  if ((recent?.n || 0) >= USER_MSG_PER_HOUR) {
    return c.json({ error: `Batas ${USER_MSG_PER_HOUR} pesan per jam tercapai. Coba lagi nanti.` }, 429);
  }

  const messages = [{ role: 'system', content: SYSTEM_PROMPT }, ...context];

  const ctx = { env: c.env, db, user, drive };
  const done = [];

  for (let step = 0; step < MAX_STEPS; step++) {
    const { message, error } = await callModel(cfg, messages);
    if (error) return c.json({ error }, 502);

    const toolCalls = message.tool_calls || [];
    if (!toolCalls.length) {
      return c.json({ reply: message.content || '', actions: done });
    }

    if (needsApproval(toolCalls, mode)) {
      return c.json({ reply: message.content || '', proposed: toProposals(toolCalls) });
    }

    messages.push(message);
    for (const call of toolCalls) {
      const name = call.function?.name;
      let args = {};
      try { args = JSON.parse(call.function?.arguments || '{}'); } catch {}
      const result = await runTool(name, args, ctx);
      done.push({ tool: name, args, result });
      await logActivity(db, user.id, user.username, 'ai_action', `${name} ${result.error ? 'gagal' : 'ok'}`, JSON.stringify(result).slice(0, 500));
      messages.push({ role: 'tool', tool_call_id: call.id, content: toolResult(result) });
    }
  }

  return c.json({ reply: 'Batas langkah tercapai. Coba persempit permintaannya.', actions: done });
});

ai.post('/execute', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requirePermission(c, user, 'drive:view');
  if (err) return err;

  const db = c.get('db');
  const body = await c.req.json().catch(() => ({}));
  const actions = Array.isArray(body.actions) ? body.actions.slice(0, 10) : [];
  const ctx = { env: c.env, db, user, drive };

  const results = [];
  for (const action of actions) {
    const result = await runTool(action.tool, action.args || {}, ctx);
    results.push({ tool: action.tool, args: action.args || {}, result });
    const ok = !result.error;
    await logActivity(db, user.id, user.username, 'ai_action', `${action.tool} ${ok ? 'ok' : 'gagal'}`, JSON.stringify(result).slice(0, 500));
  }
  return c.json({ results });
});

export default ai;
