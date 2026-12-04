import { test, expect } from 'bun:test';
import { TOOLS, TOOL_PERMISSIONS, TOOL_NAMES, runTool, buildChatContext, sanitizeStoredMessages, needsApproval, DESTRUCTIVE_TOOLS, READ_TOOLS } from '../src/routes/ai.js';

const FOLDER = 'application/vnd.google-apps.folder';

// ---- stub DB -------------------------------------------------------------
function makeDb({ settings = {}, primary = 'acc1', fileOwner = null, accounts = [] } = {}) {
  const calls = [];
  const db = {
    calls,
    prepare(sql) {
      const stmt = {
        bind(...args) {
          calls.push({ sql, args });
          stmt.args = args;
          return stmt;
        },
        args: [],
        async first() {
          if (sql.includes('FROM settings')) return settings[stmt.args[0]] ? { value: settings[stmt.args[0]] } : null;
          if (sql.includes('is_primary = 1')) return primary ? { id: primary } : null;
          if (sql.includes('FROM file_owners')) return fileOwner ? { account_id: fileOwner } : null;
          return null;
        },
        async all() {
          if (sql.includes('SELECT email, storage_limit')) return { results: accounts };
          return { results: [] };
        },
        async run() { return { success: true }; }
      };
      return stmt;
    }
  };
  return db;
}

// ---- stub Drive ----------------------------------------------------------
function makeDrive(overrides = {}) {
  const log = [];
  const base = {
    listFiles: async (env, db, accountId, folderId) => {
      log.push(['listFiles', folderId]);
      return [{ id: 'f1', name: 'soal.pdf', mimeType: 'application/pdf', size: '2048' },
              { id: 'd1', name: 'Kelas XI', mimeType: FOLDER }];
    },
    listAllFiles: async (env, db, accountId, folderId) => {
      log.push(['listAllFiles', folderId]);
      if (folderId === 'root') return [{ id: 'f1', name: 'soal.pdf', mimeType: 'application/pdf' },
                                       { id: 'd1', name: 'Kelas XI', mimeType: FOLDER }];
      return [{ id: 'f2', name: 'Soal Ujian XI.pdf', mimeType: 'application/pdf' }];
    },
    getFileInfo: async () => ({ id: 'f1', name: 'soal.pdf', mimeType: 'application/pdf', parents: ['oldparent'], webViewLink: 'https://drive.google.com/file/d/f1/view' }),
    renameFile: async (env, db, accountId, fileId, name) => ({ id: fileId, name }),
    moveFile: async (...args) => { log.push(['moveFile', ...args.slice(3)]); return { id: args[3] }; },
    deleteFile: async (...args) => { log.push(['deleteFile', args[3]]); return { success: true }; },
    createFolder: async (env, db, accountId, parentId, name) => ({ id: 'new1', name })
  };
  return Object.assign(base, overrides, { log });
}

const master = { id: 1, username: 'm', role: 'master', parent_id: null, permissions: Object.values(TOOL_PERMISSIONS) };
const viewer = { id: 9, username: 's', role: 'slave', parent_id: 1, permissions: ['drive:view'] };

// ---- kontrak tool --------------------------------------------------------
test('setiap tool punya izin dan skema fungsi', () => {
  expect(new Set(TOOL_NAMES)).toEqual(new Set(TOOLS.map(t => t.function.name)));
  for (const tool of TOOLS) {
    expect(typeof TOOL_PERMISSIONS[tool.function.name]).toBe('string');
    expect(tool.type).toBe('function');
  }
});

test('tool tidak dikenal ditolak', async () => {
  const res = await runTool('rm_rf', {}, { db: makeDb(), user: master, drive: makeDrive() });
  expect(res.error).toContain('Unknown tool');
});

// ---- izin ----------------------------------------------------------------
test('rename/move/trash ditolak kalau user hanya punya drive:view', async () => {
  const ctx = { db: makeDb(), user: viewer, drive: makeDrive() };
  expect((await runTool('rename_file', { file_id: 'f1', new_name: 'x' }, ctx)).error).toContain('drive:rename');
  expect((await runTool('move_file', { file_id: 'f1', folder_id: 'd1' }, ctx)).error).toContain('drive:move');
  expect((await runTool('trash_file', { file_id: 'f1' }, ctx)).error).toContain('drive:delete');
  expect((await runTool('create_folder', { name: 'x' }, ctx)).error).toContain('drive:create_folder');
});

test('list_files tetap boleh untuk drive:view', async () => {
  // Slave memakai kunci folder pemiliknya (`shared_folder_id:<owner>`)
  const db = makeDb({ settings: { 'shared_folder_id:1': 'root' } });
  const res = await runTool('list_files', {}, { db, user: viewer, drive: makeDrive() });
  expect(res.folder_id).toBe('root');
  expect(res.items[0]).toEqual({ id: 'f1', name: 'soal.pdf', type: 'file', size: 2048, modified: null, udrive_link: '#/?folderId=root' });
  expect(res.items[1].type).toBe('folder');
});

// ---- validasi argumen ----------------------------------------------------
test('argumen wajib divalidasi', async () => {
  const ctx = { db: makeDb(), user: master, drive: makeDrive() };
  expect((await runTool('rename_file', { file_id: 'f1' }, ctx)).error).toContain('new_name');
  expect((await runTool('move_file', { file_id: 'f1' }, ctx)).error).toContain('folder_id');
  expect((await runTool('trash_file', {}, ctx)).error).toContain('file_id');
  expect((await runTool('create_folder', { name: '  ' }, ctx)).error).toContain('name');
  expect((await runTool('search_files', { query: 'a' }, ctx)).error).toContain('2 karakter');
});

// ---- efek samping --------------------------------------------------------
test('trash_file menghapus pemilik file dari file_owners', async () => {
  const db = makeDb({ fileOwner: 'acc9' });
  const drive = makeDrive();
  const res = await runTool('trash_file', { file_id: 'f1' }, { db, user: master, drive });
  expect(res.trashed).toEqual({ id: 'f1', name: 'soal.pdf' });
  expect(res.recoverable).toBe(true);
  expect(drive.log).toEqual([['deleteFile', 'f1']]);
  expect(db.calls.some(c => c.sql.startsWith('DELETE FROM file_owners'))).toBe(true);
});

test('move_file memakai parent lama dari metadata Drive', async () => {
  const drive = makeDrive();
  const res = await runTool('move_file', { file_id: 'f1', folder_id: 'dest' }, { db: makeDb(), user: master, drive });
  expect(res.moved.to).toBe('dest');
  expect(res.moved.from).toBe('oldparent');
  expect(drive.log[0]).toEqual(['moveFile', 'f1', 'dest', 'oldparent']);
});

test('rename_file mengembalikan nama lama dan baru', async () => {
  const res = await runTool('rename_file', { file_id: 'f1', new_name: 'soal-final.pdf' }, { db: makeDb(), user: master, drive: makeDrive() });
  expect(res.renamed).toEqual({ id: 'f1', from: 'soal.pdf', to: 'soal-final.pdf', result_name: 'soal-final.pdf' });
});

test('search_files menelusuri sampai satu level ke dalam folder', async () => {
  const db = makeDb({ settings: { shared_folder_id: 'root' } });
  const res = await runTool('search_files', { query: 'soal' }, { db, user: master, drive: makeDrive() });
  expect(res.matches.map(m => m.id)).toEqual(['f1', 'f2']);
  expect(res.matches[1].path).toContain('Kelas XI');
  // File -> folder yang memuatnya; subfolder -> id subfolder itu sendiri.
  expect(res.matches[0].udrive_link).toBe('#/?folderId=root');
  expect(res.matches[1].udrive_link).toBe('#/?folderId=d1');
});

test('storage_info menjumlahkan kuota semua akun', async () => {
  const db = makeDb({ accounts: [{ email: 'a', storage_limit: 100, storage_used: 40, file_count: 3 },
                                 { email: 'b', storage_limit: 200, storage_used: 10, file_count: 1 }] });
  const res = await runTool('storage_info', {}, { db, user: master, drive: makeDrive() });
  expect(res).toEqual({ accounts: 2, storage_limit: 300, storage_used: 50, files: 4 });
});

// ---- konfigurasi endpoint ------------------------------------------------
test('list_files error kalau belum ada shared folder', async () => {
  const res = await runTool('list_files', {}, { db: makeDb(), user: master, drive: makeDrive() });
  expect(res.error).toContain('shared folder');
});

// ---- riwayat percakapan --------------------------------------------------
test('buildChatContext memakai 8 pesan terakhir dari transcript client', () => {
  const rows = [];
  for (let i = 0; i < 30; i++) {
    rows.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `m${i}` });
  }
  const ctx = buildChatContext(rows);
  expect(ctx.length).toBe(8);
  expect(ctx[0].content).toBe('m22');
  expect(ctx[ctx.length - 1]).toEqual({ role: 'assistant', content: 'm29' });
});

test('buildChatContext membuang role lain, konten kosong, dan memotong panjang', () => {
  const ctx = buildChatContext([
    { role: 'system', content: 'abaikan' },
    { role: 'tool', content: 'x' },
    { role: 'assistant', content: '   ' },
    { role: 'user', content: 'a'.repeat(9000) }
  ]);
  expect(ctx.length).toBe(1);
  expect(ctx[0]).toEqual({ role: 'user', content: 'a'.repeat(4000) });
});

test('sanitizeStoredMessages: clientId dibersihkan, konten dipotong, baris tanpa clientId dibuang', () => {
  const rows = sanitizeStoredMessages([
    { clientId: 'm-ab12/cd', role: 'user', content: 'x'.repeat(9000), createdAt: 123 },
    { clientId: '', role: 'assistant', content: 'tanpa id' },
    { clientId: 'm-2', role: 'system', content: 'abaikan' },
    { clientId: 'm-3', role: 'assistant', content: 'ok', createdAt: 'bukan angka' }
  ]);
  expect(rows.length).toBe(2);
  expect(rows[0].clientId).toBe('m-ab12cd');
  expect(rows[0].content.length).toBe(4000);
  expect(rows[0].createdAt).toBe(123);
  expect(rows[1].role).toBe('assistant');
  expect(rows[1].createdAt).toBeGreaterThan(0);
});

// ---- konfirmasi aksi ------------------------------------------------------
test('needsApproval: baca langsung, mode ask konfirmasi ubahan, mode auto konfirmasi hanya yang destruktif', () => {
  const read = [{ function: { name: 'search_files' } }, { function: { name: 'file_link' } }];
  const safe = [{ function: { name: 'rename_file' } }];
  const destructive = [{ function: { name: 'search_files' } }, { function: { name: 'trash_file' } }];
  expect(needsApproval(read, 'ask')).toBe(false);
  expect(needsApproval(read, 'auto')).toBe(false);
  expect(needsApproval(safe, 'ask')).toBe(true);
  expect(needsApproval(safe, 'auto')).toBe(false);
  expect(needsApproval(destructive, 'auto')).toBe(true);
  expect([...DESTRUCTIVE_TOOLS].every(n => TOOL_NAMES.includes(n))).toBe(true);
  expect([...READ_TOOLS].every(n => TOOL_NAMES.includes(n))).toBe(true);
});

// ---- file_link ------------------------------------------------------------
test('file_link mengembalikan link UDrive (dan link Drive sebagai cadangan)', async () => {
  const drive = makeDrive();
  const db = makeDb({ fileOwner: 'acc1' });
  const ok = await runTool('file_link', { file_id: 'f1' }, { env: {}, db, user: viewer, drive });
  expect(ok.link).toBe('#/?folderId=oldparent');
  expect(ok.drive_link).toBe('https://drive.google.com/file/d/f1/view');
  expect(ok.type).toBe('file');

  const denied = await runTool('file_link', { file_id: 'f1' }, { env: {}, db, user: { ...viewer, permissions: [] }, drive });
  expect(denied.error).toMatch(/Permission denied/);

  const missing = await runTool('file_link', {}, { env: {}, db, user: viewer, drive });
  expect(missing.error).toBe('file_id wajib diisi');
});

test('file_link menandai folder; drive_link null kalau Drive tidak memberi link', async () => {
  const drive = makeDrive({ getFileInfo: async () => ({ id: 'd1', name: 'Kelas XI', mimeType: FOLDER }) });
  const db = makeDb({ fileOwner: 'acc1' });
  const res = await runTool('file_link', { file_id: 'd1' }, { env: {}, db, user: viewer, drive });
  expect(res).toEqual({ id: 'd1', name: 'Kelas XI', type: 'folder', link: '#/?folderId=d1', drive_link: null });
});
