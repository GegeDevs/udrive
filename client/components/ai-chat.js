// Floating AI chat assistant (bottom-right bubble, like Gemini in Drive).
// Server side: src/routes/ai.js — this panel only renders the conversation and
// asks the user to approve proposed file operations when mode is "ask".

import { api } from '../api.js';

const MODE_KEY = 'udrive-ai-mode';

let launcher;
let panel;
let logEl;
let inputEl;
let sendBtn;
let modeBtns = [];
let noticeEl;

const state = {
  open: false,
  mode: localStorage.getItem(MODE_KEY) === 'auto' ? 'auto' : 'ask',
  busy: false,
  enabled: null, // null = belum diketahui
  model: null,
  loaded: false // riwayat server sudah dimuat?
};

// Link dari tool (mis. file_link) harus bisa diklik di dalam pesan.
function fillText(el, text) {
  for (const part of String(text).split(/(https?:\/\/[^\s"'<>()]+)/)) {
    if (!/^https?:\/\//.test(part)) { el.append(part); continue; }
    const a = document.createElement('a');
    a.href = part;
    a.target = '_blank';
    a.rel = 'noopener';
    a.className = 'underline break-all';
    a.textContent = part;
    el.append(a);
  }
}

function bubble(role, text) {
  const row = document.createElement('div');
  row.className = role === 'user' ? 'flex justify-end' : 'flex justify-start';
  const div = document.createElement('div');
  div.className = role === 'user'
    ? 'max-w-[85%] rounded-2xl rounded-br-sm px-3 py-2 text-sm bg-blue-600 text-white whitespace-pre-wrap break-words'
    : 'max-w-[85%] rounded-2xl rounded-bl-sm px-3 py-2 text-sm bg-gray-100 dark:bg-gray-800 text-gray-800 dark:text-gray-100 whitespace-pre-wrap break-words';
  fillText(div, text);
  row.appendChild(div);
  logEl.appendChild(row);
  logEl.scrollTop = logEl.scrollHeight;
  return row;
}

const WELCOME = 'Tanya apa saja soal file di drive kamu — AI bisa melihat, mencari, membuat folder, mengganti nama, memindahkan, dan menghapus ke Trash.';

function clearLog() {
  logEl.innerHTML = '';
}

// Riwayat disimpan server (tabel ai_messages), jadi reload atau perangkat lain
// melanjutkan percakapan yang sama.
async function loadHistoryMessages() {
  try {
    const res = await api('/api/ai/history');
    clearLog();
    const rows = res.messages || [];
    for (const row of rows) {
      if (row.role === 'user') bubble('user', row.content);
      else bubble('assistant', row.content);
    }
    if (!rows.length) note(WELCOME);
    state.loaded = true;
  } catch (err) {
    note(`Tidak bisa memuat riwayat: ${err.message}`);
  }
}

function note(text) {
  const div = document.createElement('div');
  div.className = 'text-[11px] text-gray-500 dark:text-gray-400 px-1';
  fillText(div, text);
  logEl.appendChild(div);
  logEl.scrollTop = logEl.scrollHeight;
}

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

function describeAction(action) {
  const a = action.args || {};
  const arg = a.name || a.new_name || a.query || a.file_id || a.folder_id || '';
  const extra = a.new_name && a.name ? ` → ${a.new_name}` : (a.folder_id && a.file_id ? ` → folder ${a.folder_id}` : '');
  return `${TOOL_LABEL[action.tool] || action.tool}: ${String(arg).slice(0, 60)}${extra}`;
}

function actionCard(action) {
  const card = document.createElement('div');
  card.className = 'rounded-xl border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-900/20 p-2 text-xs';
  const title = document.createElement('p');
  title.className = 'font-medium text-amber-800 dark:text-amber-200 mb-1';
  title.textContent = `Perlu persetujuan — ${describeAction(action)}`;
  card.appendChild(title);

  const detail = document.createElement('p');
  detail.className = 'text-amber-700/90 dark:text-amber-200/80 font-mono break-all mb-2';
  detail.textContent = JSON.stringify(action.args || {});
  card.appendChild(detail);

  const row = document.createElement('div');
  row.className = 'flex gap-2';
  const ok = document.createElement('button');
  ok.className = 'btn-primary text-xs px-2 py-1';
  ok.textContent = 'Setujui';
  const no = document.createElement('button');
  no.className = 'btn-secondary text-xs px-2 py-1';
  no.textContent = 'Batal';
  row.append(ok, no);
  card.appendChild(row);

  ok.addEventListener('click', async () => {
    row.remove();
    detail.remove();
    title.textContent = `Dijalankan — ${describeAction(action)}`;
    card.className = card.className.replace(/amber/g, 'blue');
    await approve(action, card);
  });
  no.addEventListener('click', () => {
    title.textContent = `Dibatalkan — ${describeAction(action)}`;
    card.className = card.className.replace(/amber/g, 'gray');
    row.remove();
    detail.remove();
    note('Aksi dibatalkan. Tulis permintaan lain kalau perlu.');
  });

  logEl.appendChild(card);
  logEl.scrollTop = logEl.scrollHeight;
  return card;
}

async function approve(action, card) {
  try {
    const res = await api('/api/ai/execute', {
      method: 'POST',
      body: JSON.stringify({ actions: [{ tool: action.tool, args: action.args }] })
    });
    const result = res.results?.[0]?.result || {};
    if (result.error) {
      note(`Gagal: ${result.error}`);
      if (card) card.className = card.className.replace(/blue/g, 'red');
    } else {
      note(`Selesai: ${JSON.stringify(result).slice(0, 300)}`);
    }
  } catch (err) {
    note(`Gagal: ${err.message}`);
  }
}

async function send() {
  const text = inputEl.value.trim();
  if (!text || state.busy) return;
  if (state.enabled === false) {
    note('AI belum aktif. Isi Base URL dan Model di Settings > Integrations.');
    return;
  }

  inputEl.value = '';
  state.busy = true;
  sendBtn.disabled = true;
  bubble('user', text);

  const thinking = bubble('assistant', '…');
  try {
    const res = await api('/api/ai/chat', {
      method: 'POST',
      body: JSON.stringify({ message: text, mode: state.mode })
    });
    thinking.remove();

    if (res.reply) bubble('assistant', res.reply);
    (res.proposed || []).forEach(actionCard);
    if (res.proposed?.length) note('Aksi di atas belum dijalankan.');
    (res.actions || []).forEach(a => {
      note(a.result?.error ? `Gagal: ${a.result.error}` : `Selesai — ${describeAction(a)}: ${JSON.stringify(a.result).slice(0, 240)}`);
    });
  } catch (err) {
    thinking.remove();
    bubble('assistant', `Error: ${err.message}`);
  } finally {
    state.busy = false;
    sendBtn.disabled = false;
    inputEl.focus();
  }
}

function setMode(mode) {
  state.mode = mode === 'auto' ? 'auto' : 'ask';
  localStorage.setItem(MODE_KEY, state.mode);
  modeBtns.forEach(b => {
    const on = b.dataset.mode === state.mode;
    b.classList.toggle('bg-blue-600', on);
    b.classList.toggle('text-white', on);
    b.classList.toggle('text-gray-600', !on);
    b.classList.toggle('dark:text-gray-300', !on);
  });
  noticeEl.textContent = state.mode === 'auto'
    ? 'Mode Auto: aksi langsung dijalankan.'
    : 'Mode Setujui: kamu konfirmasi tiap aksi.';
}

function toggle(open) {
  state.open = open ?? !state.open;
  panel.style.display = state.open ? 'flex' : 'none';
  launcher.style.display = state.open ? 'none' : 'flex';
  if (state.open) {
    inputEl.focus();
    // urutan penting: log dibersihkan dulu, baru konfigurasi & riwayat dimuat
    if (!state.loaded) loadConfig().finally(loadHistoryMessages);
  }
}

async function loadConfig() {
  try {
    const cfg = await api('/api/ai/config');
    state.enabled = cfg.enabled;
    state.model = cfg.model;
    if (!cfg.enabled) {
      panel.querySelector('#ai-model-label').textContent = 'belum diatur';
      if (cfg.can_configure) {
        const btn = panel.querySelector('#ai-goto-settings');
        btn.classList.remove('hidden');
        btn.addEventListener('click', () => {
          window.location.hash = '#/settings';
          toggle(false);
          // tab settings dibaca saat modul dimuat, jadi klik tabnya setelah halaman render
          setTimeout(() => document.querySelector('#settings-tabs .settings-tab[data-target="integrations"]')?.click(), 300);
        });
        note('AI belum aktif. Isi Base URL dan Model di Settings > Integrations.');
      } else {
        note('AI belum diatur. Hubungi admin.');
      }
      // input sengaja tidak dimatikan supaya tetap bisa diketik
    } else {
      panel.querySelector('#ai-model-label').textContent = cfg.model || '';
    }
  } catch (err) {
    note(`Tidak bisa memuat konfigurasi AI: ${err.message}`);
  }
}

export function mountAiChat() {
  if (document.getElementById('ai-chat-launcher')) return;

  launcher = document.createElement('button');
  launcher.id = 'ai-chat-launcher';
  launcher.className = 'fixed bottom-6 right-6 z-40 w-12 h-12 rounded-full bg-blue-600 hover:bg-blue-700 text-white shadow-lg flex items-center justify-center';
  launcher.title = 'UDrive AI';
  launcher.innerHTML = '<span class="material-icons-outlined">auto_awesome</span>';

  panel = document.createElement('div');
  panel.id = 'ai-chat-panel';
  panel.className = 'fixed z-40 bottom-2 left-2 right-2 sm:left-auto sm:right-6 sm:bottom-6 sm:w-[26rem] h-[30rem] max-h-[80vh] bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl shadow-2xl flex flex-col';
  panel.style.display = 'none'; // .flex vs .hidden saling menimpa; pakai style.display
  panel.innerHTML = `
    <div class="flex items-center gap-2 px-3 py-2 border-b border-gray-200 dark:border-gray-700">
      <span class="material-icons-outlined text-blue-600 dark:text-blue-400">auto_awesome</span>
      <div class="min-w-0 flex-1">
        <p class="text-sm font-medium leading-tight">UDrive AI</p>
        <p id="ai-model-label" class="text-[11px] text-gray-500 dark:text-gray-400 truncate"></p>
      </div>
      <div class="flex items-center rounded-full bg-gray-100 dark:bg-gray-800 p-0.5 text-[11px]">
        <button data-mode="ask" class="px-2 py-0.5 rounded-full">Setujui</button>
        <button data-mode="auto" class="px-2 py-0.5 rounded-full">Auto</button>
      </div>
      <button id="ai-goto-settings" class="btn-icon hidden" title="Buka Settings"><span class="material-icons-outlined text-lg">settings</span></button>
      <button id="ai-new" class="btn-icon" title="Chat baru"><span class="material-icons-outlined text-lg">add_comment</span></button>
      <button id="ai-close" class="btn-icon" title="Tutup"><span class="material-icons-outlined text-lg">close</span></button>
    </div>
    <div id="ai-log" class="flex-1 overflow-y-auto p-3 space-y-2"></div>
    <p id="ai-notice" class="px-3 pb-1 text-[11px] text-gray-500 dark:text-gray-400"></p>
    <div class="flex items-end gap-2 p-2 border-t border-gray-200 dark:border-gray-700">
      <textarea id="ai-input" rows="1" placeholder="Contoh: buat folder Latihan XI, lalu pindahkan soal.pdf ke sana"
        class="flex-1 resize-none px-3 py-2 text-sm rounded-lg bg-gray-100 dark:bg-gray-800 border border-transparent focus:outline-none focus:bg-white dark:focus:bg-gray-900 focus:border-blue-500"></textarea>
      <button id="ai-send" class="btn-primary text-sm px-3 py-2"><span class="material-icons-outlined text-lg">send</span></button>
    </div>
  `;

  document.body.append(launcher, panel);

  logEl = panel.querySelector('#ai-log');
  inputEl = panel.querySelector('#ai-input');
  sendBtn = panel.querySelector('#ai-send');
  noticeEl = panel.querySelector('#ai-notice');
  modeBtns = [...panel.querySelectorAll('[data-mode]')];

  launcher.addEventListener('click', () => toggle(true));
  panel.querySelector('#ai-close').addEventListener('click', () => toggle(false));
  panel.querySelector('#ai-new').addEventListener('click', async () => {
    if (!confirm('Hapus seluruh riwayat chat ini?')) return;
    try {
      await api('/api/ai/history', { method: 'DELETE' });
      clearLog();
      note('Riwayat dihapus. Mulai percakapan baru.');
    } catch (err) {
      note(`Gagal menghapus riwayat: ${err.message}`);
    }
  });
  modeBtns.forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
  sendBtn.addEventListener('click', send);
  inputEl.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });

  setMode(state.mode);
}
