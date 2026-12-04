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
const HISTORY_KEEP = 200; // baris per user, sisanya dipangkas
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
  'Kamu tidak bisa membaca isi file (gambar/dokumen). Kalau user minta membuka, melihat isi, atau minta link sebuah file, panggil tool file_link lalu tampilkan link-nya apa adanya supaya bisa diklik.'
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

function compact(children) {
  return children.map(f => ({
    id: f.id,
    name: f.name,
    type: f.mimeType === FOLDER_MIME ? 'folder' : 'file',
    size: f.size ? Number(f.size) : null,
    modified: f.modifiedTime || null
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
            path: folder.path || '/'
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
      return { folder_id: rootId, items: compact(children) };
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
      return {
        id: args.file_id,
        name: info?.name || null,
        type: info?.mimeType === FOLDER_MIME ? 'folder' : 'file',
        link: info?.webViewLink || null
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

// Riwayat chat disimpan per user supaya reload / perangkat lain melanjutkan
// percakapan yang sama. Hanya 20 pesan terakhir yang dikirim ke model.
const HISTORY_LOAD = 50;
const HISTORY_CONTEXT = 20;

export function buildContext(rows, message) {
  return rows
    .filter(r => r.role === 'user' || r.role === 'assistant')
    .slice(-HISTORY_CONTEXT)
    .map(r => ({ role: r.role, content: String(r.content || '') }))
    .concat([{ role: 'user', content: message }]);
}

async function loadHistory(db, userId, limit = HISTORY_LOAD) {
  const { results } = await db
    .prepare('SELECT id, role, content, created_at FROM ai_messages WHERE user_id = ? ORDER BY id DESC LIMIT ?')
    .bind(userId, limit).all();
  return results.reverse();
}

async function appendMessage(db, userId, role, content) {
  await db.prepare('INSERT INTO ai_messages (user_id, role, content) VALUES (?, ?, ?)')
    .bind(userId, role, content).run();
  await db.prepare(`DELETE FROM ai_messages WHERE user_id = ?
    AND id <= (SELECT id FROM ai_messages WHERE user_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`)
    .bind(userId, userId, HISTORY_KEEP).run();
}

// Baca saja: langsung. Mode Setujui: semua perubahan dikonfirmasi.
// Mode Auto: perubahan jalan sendiri, kecuali yang destruktif.
export function needsApproval(toolCalls, mode) {
  const writes = toolCalls.filter(tc => !READ_TOOLS.has(tc.function?.name));
  if (!writes.length) return false;
  if (mode !== 'auto') return true;
  return writes.some(tc => DESTRUCTIVE_TOOLS.has(tc.function?.name));
}

function actionSummary(items) {
  return items.map(i => `${i.tool}(${JSON.stringify(i.args || {})})`).join('; ');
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

  const limit = Math.min(100, Math.max(1, Number(c.req.query('limit')) || HISTORY_LOAD));
  const messages = await loadHistory(c.get('db'), user.id, limit);
  return c.json({ messages });
});

ai.delete('/history', async (c) => {
  const user = c.get('user');
  let err = requireAuth(c, user);
  if (err) return err;
  err = requirePermission(c, user, 'drive:view');
  if (err) return err;

  await c.get('db').prepare('DELETE FROM ai_messages WHERE user_id = ?').bind(user.id).run();
  return c.json({ success: true });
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
  const text = String(body.message || '').trim();
  if (!text) return c.json({ error: 'message wajib diisi' }, 400);
  const mode = body.mode === 'auto' ? 'auto' : 'ask';

  // Batas per user: tiap pesan bisa memicu MAX_STEPS panggilan model.
  const recent = await db.prepare(`SELECT COUNT(*) AS n FROM ai_messages
    WHERE user_id = ? AND role = 'user' AND created_at >= datetime('now', '-1 hour')`)
    .bind(user.id).first();
  if ((recent?.n || 0) >= USER_MSG_PER_HOUR) {
    return c.json({ error: `Batas ${USER_MSG_PER_HOUR} pesan per jam tercapai. Coba lagi nanti.` }, 429);
  }

  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...buildContext(await loadHistory(db, user.id), text)
  ];
  await appendMessage(db, user.id, 'user', text);

  const ctx = { env: c.env, db, user, drive };
  const done = [];

  for (let step = 0; step < MAX_STEPS; step++) {
    const { message, error } = await callModel(cfg, messages);
    if (error) return c.json({ error }, 502);

    const toolCalls = message.tool_calls || [];
    if (!toolCalls.length) {
      const reply = message.content || '';
      if (reply) await appendMessage(db, user.id, 'assistant', reply);
      return c.json({ reply, actions: done });
    }

    if (needsApproval(toolCalls, mode)) {
      const proposed = toProposals(toolCalls);
      const reply = message.content || '';
      const stored = [reply, `[usul aksi: ${actionSummary(proposed)}]`].filter(Boolean).join('\n');
      await appendMessage(db, user.id, 'assistant', stored);
      return c.json({ reply, proposed });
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

  const reply = 'Batas langkah tercapai. Coba persempit permintaannya.';
  await appendMessage(db, user.id, 'assistant', reply);
  return c.json({ reply, actions: done });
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
    await appendMessage(db, user.id, 'assistant',
      `Aksi ${action.tool} ${ok ? 'berhasil' : 'gagal'}: ${String(result.error || JSON.stringify(result)).slice(0, 300)}`);
  }
  return c.json({ results });
});

export default ai;
