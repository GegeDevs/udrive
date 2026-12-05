// Panel AI chat (drawer kanan). Desain diadopsi dari proyek UMail: sesi chat
// tersimpan di localStorage dengan salinan server (append-only, idempoten),
// dropdown riwayat, render markdown, dan kartu persetujuan
// Batal / Setujui / Selalu izinkan.

import { api } from '../api.js';
import { hasPermission } from '../auth-state.js';
import { escapeHtml } from '../lib/beautify.js';
import { renderAiMarkdown } from '../lib/ai-markdown.js';
import { showToast } from './toast.js';

const STORE_KEY = 'udrive.aiChatSessions';
const ACTIVE_KEY = 'udrive.aiChatActive';
const MODE_KEY = 'udrive-ai-mode';
const NOTICE_KEY = 'udrive.aiNotice';
const MAX_SESSIONS = 15;
const MAX_STORED_MESSAGES = 60;
const MAX_STORED_CHARS = 4000;

const TOOL_LABEL = {
  list_files: 'Lihat isi folder',
  search_files: 'Cari file',
  storage_info: 'Cek penyimpanan',
  create_folder: 'Buat folder',
  rename_file: 'Ganti nama',
  move_file: 'Pindahkan',
  trash_file: 'Hapus ke Trash',
  file_link: 'Ambil link'
};

let sessions = [];
let current = null;
let root = null;
let launcher = null;
let listEl = null;
let historyEl = null;
let inputEl = null;
let sendBtn = null;
let historyBtn = null;
let busy = false;
let lastError = '';
let enabled = null;
let canConfigure = false;
let mode = localStorage.getItem(MODE_KEY) === 'auto' ? 'auto' : 'ask';

function randomId() {
  return (crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^a-zA-Z0-9_-]/g, '');
}

function newSession() {
  return { id: randomId(), title: '', updatedAt: Date.now(), messages: [] };
}

function makeMessage(role, content) {
  return { clientId: `m-${randomId()}`.slice(0, 60), role, content, createdAt: Date.now() };
}

function sanitizeSessions(value) {
  const list = Array.isArray(value) ? value : [];
  return list
    .filter((session) => session && typeof session.id === 'string' && Array.isArray(session.messages))
    .map((session) => ({
      id: session.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40),
      title: String(session.title || '').slice(0, 80),
      updatedAt: Number(session.updatedAt) || Date.now(),
      // pendingAction sengaja tidak dipulihkan: aksi usang tidak boleh bisa diklik lagi.
      messages: session.messages
        .filter((message) => message && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string')
        .slice(-MAX_STORED_MESSAGES)
        .map((message, index) => ({
          clientId: String(message.clientId || `legacy-${session.id}-${index}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60),
          createdAt: Number(message.createdAt) || (Number(session.updatedAt) || Date.now()) + index,
          role: message.role,
          content: message.content.slice(0, MAX_STORED_CHARS)
        }))
    }))
    .filter((session) => session.id && session.messages.length)
    .slice(0, MAX_SESSIONS);
}

function loadSessions() {
  try {
    return sanitizeSessions(JSON.parse(localStorage.getItem(STORE_KEY) || '[]'));
  } catch {
    return [];
  }
}

function writeStore() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(sessions));
  } catch {
    sessions = sessions.slice(0, 5);
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(sessions));
      localStorage.setItem(ACTIVE_KEY, current?.id || '');
    } catch {
      // Penyimpanan penuh: transkrip tab ini tetap jalan di memori.
    }
  }
}

function persist() {
  if (!current || !current.messages.length) return;
  current.updatedAt = Date.now();
  if (!current.title) {
    current.title = (current.messages.find((message) => message.role === 'user')?.content || 'Chat baru').slice(0, 48);
  }
  current.messages = current.messages.slice(-MAX_STORED_MESSAGES);
  sessions = [current, ...sessions.filter((session) => session.id !== current.id)].slice(0, MAX_SESSIONS);
  localStorage.setItem(ACTIVE_KEY, current.id);
  writeStore();
}

function forgetSession(id) {
  sessions = sessions.filter((session) => session.id !== id);
  writeStore();
  if (current?.id === id) {
    current = sessions[0] || newSession();
    localStorage.setItem(ACTIVE_KEY, current.id);
    lastError = 'Chat ini dihapus di perangkat lain.';
  }
  renderHistory();
  renderMessages();
}

// Append-only: server mengabaikan clientId duplikat, jadi dua perangkat tidak saling menimpa.
function appendMessages(session, messages) {
  if (!messages.length) return Promise.resolve(null);
  return api(`/api/ai/history/sessions/${session.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ title: session.title, messages })
  }).catch((error) => {
    if (error.status === 410) {
      forgetSession(session.id);
      showToast('Chat ini dihapus di perangkat lain.', 'error');
    } else {
      console.warn('Sinkron riwayat AI gagal:', error.message);
    }
    return null;
  });
}

function removeRemoteSession(id) {
  api(`/api/ai/history/sessions/${id}`, { method: 'DELETE' })
    .catch((error) => console.warn('Hapus riwayat AI gagal:', error.message));
}

function selectSession(id) {
  const session = sessions.find((item) => item.id === id);
  if (!session) return;
  current = session;
  lastError = '';
  localStorage.setItem(ACTIVE_KEY, current.id);
  historyEl?.classList.add('hidden');
  renderMessages();
  inputEl?.focus();
}

function deleteSession(id) {
  if (!confirm('Hapus chat ini?')) return;
  sessions = sessions.filter((session) => session.id !== id);
  writeStore();
  removeRemoteSession(id);
  if (current?.id === id) {
    current = sessions[0] || newSession();
    localStorage.setItem(ACTIVE_KEY, current.id);
  }
  renderHistory();
  renderMessages();
}

function startNewSession() {
  current = newSession();
  lastError = '';
  localStorage.setItem(ACTIVE_KEY, current.id);
  historyEl?.classList.add('hidden');
  renderMessages();
  inputEl?.focus();
}

function renderHistory() {
  if (!historyEl) return;
  historyEl.innerHTML = sessions.length
    ? sessions.map((session) => `
        <div class="flex items-center gap-1 px-2">
          <button data-session="${session.id}" class="flex-1 min-w-0 text-left px-2 py-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800">
            <div class="truncate text-xs font-medium ${session.id === current?.id ? 'text-blue-600 dark:text-blue-400' : ''}">${escapeHtml(session.title || 'Chat baru')}</div>
            <div class="text-[10px] text-gray-500 dark:text-gray-400">${new Date(session.updatedAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</div>
          </button>
          <button data-delete="${session.id}" class="btn-icon !p-1 text-gray-400 hover:text-red-500" title="Hapus chat">
            <span class="material-icons-outlined text-base">delete</span>
          </button>
        </div>`).join('')
    : '<div class="px-4 py-3 text-xs text-gray-500 dark:text-gray-400">Belum ada chat tersimpan.</div>';
}

function describeAction(action) {
  const a = action.args || {};
  const arg = a.name || a.new_name || a.query || a.file_id || a.folder_id || '';
  const extra = a.new_name && a.name ? ` → ${a.new_name}` : (a.folder_id && a.file_id ? ` → folder ${a.folder_id}` : '');
  return `${TOOL_LABEL[action.tool] || action.tool}: ${String(arg).slice(0, 60)}${extra}`;
}

function pendingCard(message) {
  const actions = message.pendingAction?.actions || [];
  const n = actions.length;
  return `<div class="mt-2 pt-2 border-t border-gray-200 dark:border-gray-700">
      <div class="text-[11px] text-gray-500 dark:text-gray-400 mb-1">Izinkan UDrive menjalankan ${n} aksi?</div>
      <ul class="text-[11px] text-gray-600 dark:text-gray-300 list-disc pl-4 space-y-0.5 mb-2">
        ${actions.map((a) => `<li>${escapeHtml(describeAction(a))}</li>`).join('')}
      </ul>
      <div class="flex flex-wrap gap-1.5">
        <button data-ai-deny="${message.clientId}" class="btn-secondary text-xs px-2 py-1">Batal</button>
        <button data-ai-confirm="${message.clientId}" class="btn-primary text-xs px-2 py-1">Setujui</button>
        <button data-ai-always="${message.clientId}" class="btn-secondary text-xs px-2 py-1">Selalu izinkan</button>
      </div>
    </div>`;
}

function renderMessages() {
  if (!listEl) return;
  const messages = current?.messages || [];
  const bubbles = messages.map((message) => {
    if (message.role === 'user') {
      return `<div class="ml-auto max-w-[85%] rounded-2xl rounded-br-sm bg-blue-600 text-white px-3 py-2 text-sm whitespace-pre-line break-words">${escapeHtml(message.content)}</div>`;
    }
    return `<div class="max-w-[95%] min-w-0 rounded-2xl rounded-bl-sm bg-gray-100 dark:bg-gray-800 px-3 py-2 text-sm text-gray-800 dark:text-gray-100 space-y-1 [overflow-wrap:anywhere]">${renderAiMarkdown(message.content)}${message.pendingAction ? pendingCard(message) : ''}</div>`;
  }).join('');
  const empty = messages.length
    ? ''
    : `<div class="text-sm text-gray-500 dark:text-gray-400">Tanya apa saja soal file di drive kamu. Contoh: "cari soal UTS" atau "buat folder Latihan XI, lalu pindahkan soal.pdf ke sana".</div>`;
  const thinking = busy ? '<div class="text-xs text-gray-500 dark:text-gray-400">Sedang berpikir…</div>' : '';
  const error = lastError
    ? `<div class="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-900/20 px-3 py-2 text-xs text-red-700 dark:text-red-300">${escapeHtml(lastError)}</div>`
    : '';
  listEl.innerHTML = `${empty}${bubbles}${thinking}${error}`;
  listEl.scrollTop = listEl.scrollHeight;
}

function appendNote(message, text) {
  message.content = [message.content, text].filter(Boolean).join('\n\n');
}

function setBusy(value) {
  busy = value;
  sendBtn.disabled = value;
  inputEl.disabled = value;
  historyBtn.disabled = value;
}

async function resolvePending(clientId, execute) {
  const message = current?.messages.find((item) => item.clientId === clientId);
  const actions = message?.pendingAction?.actions;
  if (!actions?.length) return;
  const summary = actions.map(describeAction).join('; ');
  delete message.pendingAction;
  if (!execute) {
    appendNote(message, `Aksi dibatalkan: ${summary}`);
  } else {
    try {
      const res = await api('/api/ai/execute', {
        method: 'POST',
        body: JSON.stringify({ actions: actions.map((a) => ({ tool: a.tool, args: a.args })) })
      });
      const failed = (res.results || []).filter((r) => r.result?.error);
      appendNote(message, failed.length
        ? `Gagal: ${failed.map((r) => `${TOOL_LABEL[r.tool] || r.tool} — ${r.result.error}`).join('; ')}`
        : `Selesai: ${summary}`);
      showToast(failed.length ? 'Sebagian aksi gagal.' : 'Aksi dijalankan.', failed.length ? 'error' : 'success');
    } catch (error) {
      appendNote(message, `Gagal: ${error.message}`);
      showToast(error.message, 'error');
    }
  }
  persist();
  renderMessages();
}

function setMode(value) {
  mode = value === 'auto' ? 'auto' : 'ask';
  localStorage.setItem(MODE_KEY, mode);
  const chip = root?.querySelector('#ai-mode');
  if (chip) chip.textContent = mode === 'auto' ? 'Auto' : 'Setujui';
  const subtitle = root?.querySelector('#ai-chat-subtitle');
  if (subtitle) {
    subtitle.textContent = mode === 'auto'
      ? 'Mode Auto: aksi dijalankan otomatis, kecuali hapus.'
      : 'Menjalankan aksi setelah kamu setujui.';
  }
}

function ensurePanel() {
  if (root) return;
  root = document.createElement('div');
  root.id = 'ai-chat-root';
  root.className = 'hidden fixed inset-0 z-[60]';
  root.innerHTML = `
    <div id="ai-chat-backdrop" class="absolute inset-0 bg-black/30"></div>
    <aside class="absolute right-0 top-0 h-full w-full md:w-[420px] bg-white dark:bg-gray-900 border-l border-gray-200 dark:border-gray-700 flex flex-col shadow-2xl">
      <div class="flex items-center gap-2 px-4 py-3 border-b border-gray-100 dark:border-gray-700">
        <span class="material-icons-outlined text-blue-600 dark:text-blue-400">forum</span>
        <div class="flex-1 min-w-0">
          <div class="font-semibold text-sm">Tanya drive kamu</div>
          <div id="ai-chat-subtitle" class="text-[11px] text-gray-500 dark:text-gray-400 truncate"></div>
        </div>
        <button id="ai-goto-settings" class="btn-icon !p-1.5 text-gray-500 hidden" title="Buka Settings">
          <span class="material-icons-outlined">settings</span>
        </button>
        <button id="ai-chat-new" class="btn-icon !p-1.5 text-gray-500" title="Chat baru">
          <span class="material-icons-outlined">add_comment</span>
        </button>
        <button id="ai-chat-history-btn" class="btn-icon !p-1.5 text-gray-500" title="Riwayat chat" aria-expanded="false">
          <span class="material-icons-outlined">history</span>
        </button>
        <button id="ai-chat-close" class="btn-icon !p-1.5 text-gray-500" title="Tutup" aria-label="Tutup chat">
          <span class="material-icons-outlined">close</span>
        </button>
      </div>
      <div id="ai-chat-history" class="hidden max-h-52 overflow-y-auto py-1 border-b border-gray-100 dark:border-gray-700"></div>
      <div id="ai-chat-messages" class="flex-1 overflow-y-auto px-3 py-3 space-y-2"></div>
      <form id="ai-chat-form" class="flex items-center gap-2 px-3 py-3 border-t border-gray-100 dark:border-gray-700">
        <button id="ai-mode" type="button" class="btn-chip text-[11px] whitespace-nowrap" title="Ubah mode persetujuan">Setujui</button>
        <input id="ai-chat-input" class="flex-1 px-3 py-1.5 text-sm rounded-lg bg-gray-100 dark:bg-gray-800 border border-transparent focus:outline-none focus:bg-white dark:focus:bg-gray-900 focus:border-blue-500"
          placeholder="Tanya soal file di drive" autocomplete="off" maxlength="1000">
        <button id="ai-chat-send" class="btn-primary px-3 py-1.5" type="submit" title="Kirim">
          <span class="material-icons-outlined text-base">send</span>
        </button>
      </form>
    </aside>`;
  document.body.appendChild(root);

  listEl = root.querySelector('#ai-chat-messages');
  historyEl = root.querySelector('#ai-chat-history');
  inputEl = root.querySelector('#ai-chat-input');
  sendBtn = root.querySelector('#ai-chat-send');
  historyBtn = root.querySelector('#ai-chat-history-btn');
  const form = root.querySelector('#ai-chat-form');
  const newBtn = root.querySelector('#ai-chat-new');

  root.querySelector('#ai-chat-close').addEventListener('click', closePanel);
  root.querySelector('#ai-chat-backdrop').addEventListener('click', closePanel);
  root.addEventListener('click', (event) => {
    const deny = event.target.closest('[data-ai-deny]');
    if (deny) return resolvePending(deny.dataset.aiDeny, false);
    const allow = event.target.closest('[data-ai-confirm]');
    if (allow) return resolvePending(allow.dataset.aiConfirm, true);
    const always = event.target.closest('[data-ai-always]');
    if (always) {
      setMode('auto');
      return resolvePending(always.dataset.aiAlways, true);
    }
    // Link UDrive di balasan: tutup drawer supaya folder tujuannya langsung kelihatan.
    if (event.target.closest('a[href^="#/"]')) closePanel();
  });
  // Panel tetap di area terlihat saat keyboard HP terbuka.
  const fitViewport = () => {
    const vv = window.visualViewport;
    if (!vv || root.classList.contains('hidden')) return;
    root.style.height = `${vv.height}px`;
    root.style.top = `${vv.offsetTop}px`;
    if (listEl) listEl.scrollTop = listEl.scrollHeight;
  };
  root._fitViewport = fitViewport;
  window.visualViewport?.addEventListener('resize', fitViewport);
  window.visualViewport?.addEventListener('scroll', fitViewport);

  root.querySelector('#ai-mode').addEventListener('click', () => setMode(mode === 'auto' ? 'ask' : 'auto'));
  newBtn.addEventListener('click', startNewSession);
  historyBtn.addEventListener('click', () => {
    renderHistory();
    historyEl.classList.toggle('hidden');
    historyBtn.setAttribute('aria-expanded', String(!historyEl.classList.contains('hidden')));
  });
  historyEl.addEventListener('click', (event) => {
    const deleteButton = event.target.closest('[data-delete]');
    if (deleteButton) return deleteSession(deleteButton.dataset.delete);
    const pick = event.target.closest('[data-session]');
    if (pick) selectSession(pick.dataset.session);
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = inputEl.value.trim();
    if (!text || busy) return;
    inputEl.value = '';
    send(text);
  });
}

function openPanel() {
  ensurePanel();
  if (!current) current = newSession();
  root.classList.remove('hidden');
  launcher.classList.add('hidden');
  setMode(mode);
  root._fitViewport();
  renderMessages();
  inputEl.focus();
}

function closePanel() {
  root?.classList.add('hidden');
  launcher?.classList.remove('hidden');
}

async function send(text) {
  if (localStorage.getItem(NOTICE_KEY) !== '1') {
    if (!confirm('Kirim pertanyaan dan nama file yang relevan ke penyedia AI yang dikonfigurasi?')) return;
    localStorage.setItem(NOTICE_KEY, '1');
  }
  if (!current) current = newSession();
  const session = current;
  historyEl?.classList.add('hidden');
  const userMessage = makeMessage('user', text);
  session.messages.push(userMessage);
  lastError = '';
  persist();
  appendMessages(session, [userMessage]);
  setBusy(true);
  renderMessages();
  try {
    const res = await api('/api/ai/chat', {
      method: 'POST',
      body: JSON.stringify({
        mode,
        messages: session.messages.slice(-8).map(({ role, content }) => ({ role, content }))
      })
    });
    const parts = [];
    if (res.reply) parts.push(res.reply);
    for (const action of res.actions || []) {
      parts.push(action.result?.error
        ? `Gagal — ${describeAction(action)}: ${action.result.error}`
        : `Selesai — ${describeAction(action)}`);
    }
    const answer = makeMessage('assistant', parts.join('\n\n'));
    if (res.proposed?.length) answer.pendingAction = { actions: res.proposed };
    session.messages.push(answer);
    persist();
    appendMessages(session, [answer]);
  } catch (error) {
    lastError = error.message;
  } finally {
    setBusy(false);
    renderMessages();
    inputEl.focus();
  }
}

async function loadConfig() {
  try {
    const cfg = await api('/api/ai/config');
    enabled = cfg.enabled;
    canConfigure = cfg.can_configure;
    if (!cfg.enabled) {
      const btn = root.querySelector('#ai-goto-settings');
      if (cfg.can_configure) {
        btn.classList.remove('hidden');
        btn.addEventListener('click', () => {
          window.location.hash = '#/settings';
          closePanel();
          // tab settings dibaca saat modul dimuat, jadi klik tabnya setelah halaman render
          setTimeout(() => document.querySelector('#settings-tabs .settings-tab[data-target="integrations"]')?.click(), 300);
        });
        lastError = 'AI belum aktif. Isi Base URL dan Model di Settings > Integrations.';
      } else {
        lastError = 'AI belum diatur. Hubungi admin.';
      }
      renderMessages();
    }
  } catch (error) {
    lastError = `Tidak bisa memuat konfigurasi AI: ${error.message}`;
    renderMessages();
  }
}

export async function mountAiChat() {
  if (!hasPermission('drive:view')) return;
  // Tombol mengapung hanya ada selama endpoint AI diatur (Settings > Integrations).
  let configured = false;
  try {
    configured = !!(await api('/api/ai/config')).enabled;
  } catch {
    configured = false;
  }
  if (!configured) {
    launcher?.remove();
    launcher = null;
    return;
  }
  if (document.getElementById('ai-chat-launcher')) return;

  launcher = document.createElement('button');
  launcher.id = 'ai-chat-launcher';
  launcher.className = 'fixed bottom-6 right-6 z-40 w-12 h-12 rounded-full bg-blue-600 hover:bg-blue-700 text-white shadow-lg flex items-center justify-center';
  launcher.title = 'UDrive AI';
  launcher.innerHTML = '<span class="material-icons-outlined">auto_awesome</span>';
  launcher.addEventListener('click', openPanel);
  document.body.appendChild(launcher);

  sessions = loadSessions();
  const activeId = localStorage.getItem(ACTIVE_KEY);
  current = activeId ? sessions.find((session) => session.id === activeId) || newSession() : sessions[0] || newSession();

  loadConfig();
  try {
    const remote = sanitizeSessions((await api('/api/ai/history')).sessions);
    const migrated = localStorage.getItem('udrive.aiChatMigrated') === '1';
    if (!migrated && !remote.length && sessions.length) {
      // Unggah sekali riwayat yang disimpan sebelum ada sesi di server.
      for (const session of sessions) appendMessages(session, session.messages);
    } else {
      sessions = remote;
      current = sessions.find((session) => session.id === activeId) || sessions[0] || newSession();
      writeStore();
      localStorage.setItem(ACTIVE_KEY, current.id);
    }
    localStorage.setItem('udrive.aiChatMigrated', '1');
  } catch {
    // Server tidak tersedia: pakai cache browser.
  }
}
