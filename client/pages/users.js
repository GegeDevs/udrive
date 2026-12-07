import { api } from '../api.js';
import { showToast } from '../components/toast.js';
import { getCurrentUser } from '../auth-state.js';

let cachedUsers = [];

export function renderUsersPage() {
  const main = document.getElementById('main-content');
  const me = getCurrentUser();
  // Hanya Tier 1 yang boleh menambah akun; akun baru = Master Tier 2 di bawahnya.
  const canAdd = me?.role === 'master' && me?.parent_id == null;

  main.innerHTML = `
    <div class="p-3 md:p-6">
      <div class="sticky top-0 z-10 bg-white dark:bg-gray-900 pb-4">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <h2 class="text-xl md:text-2xl font-semibold">Users <span id="users-count" class="text-gray-400 font-normal"></span></h2>
          ${canAdd ? `<button id="btn-add-user" class="btn-primary">
            <span class="material-icons-outlined text-base md:text-lg">person_add</span>
            <span class="hidden sm:inline">Add Tier 2 Master</span>
          </button>` : ''}
        </div>
      </div>
      <div id="users-list">
        <div class="flex items-center justify-center h-32">
          <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
        </div>
      </div>
    </div>

    <div id="tier2-features-modal" class="fixed inset-0 bg-gray-600/50 flex items-center justify-center p-4 z-50 hidden">
      <div class="bg-white dark:bg-gray-800 rounded-xl w-full max-w-lg p-5">
        <div class="flex items-center justify-between mb-1">
          <h3 class="text-base font-semibold text-gray-900 dark:text-gray-100">Fitur untuk <span id="tier2-features-target"></span></h3>
          <button id="tier2-features-close" class="text-gray-400 hover:text-gray-600" title="Tutup">
            <span class="material-icons-outlined">close</span>
          </button>
        </div>
        <p class="text-xs text-gray-500 dark:text-gray-400 mb-3">Berlaku untuk akun Tier 2 ini saja. Fitur wajib selalu aktif.</p>
        <div class="grid grid-cols-2 gap-2 mb-4" id="tier2-features-list"></div>
        <div class="flex justify-end gap-2">
          <button id="tier2-features-cancel" class="btn-secondary text-sm">Batal</button>
          <button id="tier2-features-save" class="btn-primary text-sm">Simpan</button>
        </div>
      </div>
    </div>

    ${canAdd ? `<div id="add-user-modal" class="hidden fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div class="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-md mx-4 max-h-[90vh] flex flex-col">
        <div class="p-5 border-b border-gray-200 dark:border-gray-700">
          <h3 class="text-lg font-semibold" id="add-user-title">Add Master Tier 2</h3>
          <p class="text-xs text-gray-500 dark:text-gray-400 mt-1">Akun baru punya database drive sendiri: tambahkan akun Google-nya setelah login.</p>
        </div>
        <div class="flex-1 overflow-auto p-5 space-y-4">
          <div>
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Username</label>
            <input type="text" id="new-user-username" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 focus:border-transparent outline-none">
          </div>
          <div>
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Password</label>
            <input type="password" id="new-user-password" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 focus:border-transparent outline-none">
          </div>
        </div>
        <div class="p-4 border-t border-gray-200 dark:border-gray-700 flex justify-end gap-2">
          <button id="add-user-cancel" class="btn-secondary text-sm">Cancel</button>
          <button id="add-user-submit" class="btn-primary text-sm">Create User</button>
        </div>
      </div>
    </div>` : ''}
  `;

  document.getElementById('tier2-features-close').addEventListener('click', () => closeFeatures(main));
  document.getElementById('tier2-features-cancel').addEventListener('click', () => closeFeatures(main));
  document.getElementById('tier2-features-save').addEventListener('click', async () => {
    const off = [...document.querySelectorAll('#tier2-features-list input[data-feature]')].filter(x => !x.checked).map(x => x.dataset.feature);
    try {
      await api(`/api/users/${featuresTargetId}/features`, { method: 'PUT', body: JSON.stringify({ disabled: off }) });
      showToast('Fitur Tier 2 diperbarui', 'success');
      closeFeatures(main);
      loadUsers();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  if (canAdd) {
    document.getElementById('btn-add-user').addEventListener('click', () => {
      document.getElementById('add-user-modal').classList.remove('hidden');
    });

    document.getElementById('add-user-cancel').addEventListener('click', () => {
      document.getElementById('add-user-modal').classList.add('hidden');
    });

    document.getElementById('add-user-submit').addEventListener('click', async () => {
      const username = document.getElementById('new-user-username').value.trim();
      const password = document.getElementById('new-user-password').value;
      if (!username || !password) {
        showToast('Username and password required', 'error');
        return;
      }
      try {
        await api('/api/users', { method: 'POST', body: JSON.stringify({ username, password }) });
        showToast('User created', 'success');
        document.getElementById('add-user-modal').classList.add('hidden');
        document.getElementById('new-user-username').value = '';
        document.getElementById('new-user-password').value = '';
        loadUsers();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  loadUsers();
}

async function loadUsers() {
  const container = document.getElementById('users-list');

  try {
    const users = await api('/api/users');
    cachedUsers = users;
    document.getElementById('users-count').textContent = `(${users.length})`;

    const me = getCurrentUser();
    const iconBtn = (cls, icon, user, title) => `
      <button class="${cls} btn-icon hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors" data-id="${user.id}" data-username="${escapeHtml(user.username)}" title="${title}">
        <span class="material-icons-outlined text-base">${icon}</span>
      </button>`;
    // nonaktifkan diri sendiri = kunci keluar sendiri, jadi disembunyikan
    const toggleBtn = (user) => user.id === me?.id ? '' : `
      <button class="btn-toggle-user btn-icon hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors ${user.disabled ? 'text-green-500' : 'text-gray-400'}" data-id="${user.id}" data-disabled="${user.disabled ? 1 : 0}" data-username="${escapeHtml(user.username)}" title="${user.disabled ? 'Enable user' : 'Disable user'}">
        <span class="material-icons-outlined text-base">${user.disabled ? 'person_check' : 'person_off'}</span>
      </button>`;
    // Tier 1 = akar instance (dan diri sendiri) tak bisa dihapus
    const deleteBtn = (user) => (user.tier === 1 || user.id === me?.id) ? '' : `
      <button class="btn-delete-user btn-icon hover:bg-red-50 dark:hover:bg-red-900/20 text-red-500 transition-colors" data-id="${user.id}" data-username="${escapeHtml(user.username)}" title="Delete user">
        <span class="material-icons-outlined text-base">delete</span>
      </button>`;

    container.innerHTML = `
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
        ${users.map(user => `
          <div class="border border-gray-200 dark:border-gray-700 rounded-xl p-4 flex flex-col hover:shadow-md transition-shadow">
            <div class="flex items-center gap-3 mb-3">
              <div class="w-10 h-10 rounded-full bg-amber-100 dark:bg-amber-900/40 flex items-center justify-center shrink-0">
                <span class="material-icons-outlined text-amber-600 dark:text-amber-400 text-xl">admin_panel_settings</span>
              </div>
              <div class="flex-1 min-w-0">
                <p class="font-medium text-sm truncate">${escapeHtml(user.username)}</p>
                <p class="text-xs text-gray-500 dark:text-gray-400">${user.tier === 1 ? 'Master Tier 1' : 'Master Tier 2'}${user.disabled ? ' <span class="text-red-500 font-medium">· Disabled</span>' : ''}</p>
              </div>
            </div>
            <div class="text-xs text-gray-500 dark:text-gray-400 mb-3">Full access</div>
            <div class="flex flex-wrap items-center gap-2 mt-auto pt-1">
              ${user.parent_id != null && me?.parent_id == null ? `<button class="btn-chip btn-tier2-features whitespace-nowrap" data-id="${user.id}">Fitur</button>` : ''}
              <span class="flex items-center gap-1 ml-auto">
                ${iconBtn('btn-rename', 'edit', user, 'Change username')}
                ${iconBtn('btn-change-pw', 'key', user, 'Change password')}
                ${toggleBtn(user)}
                ${deleteBtn(user)}
              </span>
            </div>
          </div>
        `).join('')}
      </div>
    `;

    container.querySelectorAll('.btn-tier2-features').forEach(btn => {
      btn.addEventListener('click', () => openFeaturesModal(Number(btn.dataset.id)));
    });

    container.querySelectorAll('.btn-delete-user').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Delete this user?')) return;
        try {
          await api(`/api/users/${btn.dataset.id}`, { method: 'DELETE' });
          showToast('User deleted', 'success');
          loadUsers();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    container.querySelectorAll('.btn-rename').forEach(btn => {
      btn.addEventListener('click', async () => {
        const username = prompt('New username:', btn.dataset.username);
        if (!username || !username.trim() || username.trim() === btn.dataset.username) return;

        try {
          await api(`/api/users/${btn.dataset.id}/username`, {
            method: 'PATCH',
            body: JSON.stringify({ username: username.trim() })
          });
          showToast('Username changed', 'success');
          loadUsers();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    container.querySelectorAll('.btn-toggle-user').forEach(btn => {
      btn.addEventListener('click', async () => {
        const disabling = btn.dataset.disabled === '0';
        if (disabling && !confirm(`Disable ${btn.dataset.username}? Their sessions will be revoked immediately.`)) return;

        try {
          await api(`/api/users/${btn.dataset.id}/status`, {
            method: 'PATCH',
            body: JSON.stringify({ disabled: disabling ? 1 : 0 })
          });
          showToast(disabling ? 'User disabled' : 'User enabled', 'success');
          loadUsers();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    container.querySelectorAll('.btn-change-pw').forEach(btn => {
      btn.addEventListener('click', async () => {
        const password = prompt('Enter new password (min 4 characters):');
        if (!password) return;
        if (password.length < 4) {
          showToast('Password must be at least 4 characters', 'error');
          return;
        }

        try {
          await api(`/api/users/${btn.dataset.id}/password`, {
            method: 'PATCH',
            body: JSON.stringify({ password })
          });
          showToast('Password changed (user sessions invalidated)', 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

  } catch (err) {
    container.innerHTML = `<p class="text-red-500">${err.message}</p>`;
  }
}

const TIER2_LABELS = {
  'my-drive': 'My Drive', transfers: 'Transfers', progress: 'Progress', trash: 'Trash',
  accounts: 'Accounts', settings: 'Settings', users: 'Users', activity: 'Activity', logs: 'Logs',
  'api-access': 'API Access', 'api-docs': 'API Docs', 'file-share': 'File Share'
};
const TIER2_MANDATORY = ['my-drive', 'transfers', 'progress', 'trash', 'accounts', 'settings', 'users', 'activity', 'logs'];
const TIER2_OPTIONAL = ['api-access', 'api-docs', 'file-share'];
let featuresTargetId = null;

// Modal fitur per akun Tier 2 — dibuka dari kartunya
function openFeaturesModal(userId) {
  const u = cachedUsers.find(x => Number(x.id) === Number(userId));
  if (!u) return;
  featuresTargetId = u.id;
  document.getElementById('tier2-features-target').textContent = u.username;
  const disabled = new Set(u.disabled_features || []);
  document.getElementById('tier2-features-list').innerHTML =
    TIER2_MANDATORY.map(id => `<label class="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400"><input type="checkbox" checked disabled class="rounded"> ${TIER2_LABELS[id] || id} <span class="text-[10px] uppercase opacity-70">wajib</span></label>`).join('') +
    TIER2_OPTIONAL.map(id => `<label class="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300"><input type="checkbox" data-feature="${id}" ${disabled.has(id) ? '' : 'checked'} class="rounded"> ${TIER2_LABELS[id] || id}</label>`).join('');
  document.getElementById('tier2-features-modal').classList.remove('hidden');
}

function closeFeatures(main) {
  main.querySelector('#tier2-features-modal').classList.add('hidden');
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str || '';
  // ikut escape kutip karena dipakai juga di dalam atribut data-*
  return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
