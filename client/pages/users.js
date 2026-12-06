import { api } from '../api.js';
import { showToast } from '../components/toast.js';
import { getCurrentUser } from '../auth-state.js';

const PERMISSION_GROUPS = [
  {
    key: 'drive',
    label: 'Drive Page',
    icon: 'folder',
    permissions: [
      { key: 'drive:view', label: 'View Files' },
      { key: 'drive:upload', label: 'Upload Files' },
      { key: 'drive:download_browser', label: 'Download (Browser)' },
      { key: 'drive:download_background', label: 'Download (Background)' },
      { key: 'drive:delete', label: 'Delete Files' },
      { key: 'drive:rename', label: 'Rename Files/Folders' },
      { key: 'drive:create_folder', label: 'Create Folder' },
      { key: 'drive:move', label: 'Move Files' },
      { key: 'drive:copy', label: 'Copy Files' },
      { key: 'drive:preview', label: 'Preview Files' },
      { key: 'drive:view_uploader', label: 'View Uploader Info' },
      { key: 'drive:transfer_owner', label: 'Transfer Ownership' }
    ]
  },
  {
    key: 'trash',
    label: 'Trash Page',
    icon: 'delete',
    permissions: [
      { key: 'trash:view', label: 'View Trash' },
      { key: 'trash:restore', label: 'Restore Files' },
      { key: 'trash:permanent_delete', label: 'Permanent Delete' },
      { key: 'trash:empty', label: 'Empty Trash' }
    ]
  },
  {
    key: 'storage',
    label: 'Storage Page',
    icon: 'pie_chart',
    permissions: [
      { key: 'storage:view', label: 'View Storage Stats' }
    ]
  },
  {
    key: 'accounts',
    label: 'Accounts Page',
    icon: 'people',
    permissions: [
      { key: 'accounts:view', label: 'View Accounts' },
      { key: 'accounts:view_email', label: 'View Email' },
      { key: 'accounts:add', label: 'Add Account' },
      { key: 'accounts:remove', label: 'Remove Account' },
      { key: 'accounts:set_primary', label: 'Set Primary' },
      { key: 'accounts:refresh', label: 'Refresh Storage' },
      { key: 'accounts:import_export', label: 'Import/Export Config' },
      { key: 'accounts:color', label: 'Change Color' },
      { key: 'accounts:clean_all', label: 'Clean All Files' }
    ]
  },
  {
    key: 'settings',
    label: 'Settings Page',
    icon: 'settings',
    permissions: [
      { key: 'settings:view', label: 'View Settings' },
      { key: 'settings:edit', label: 'Edit Settings' },
      { key: 'settings:keepalive', label: 'Keep-Alive' },
      { key: 'settings:database', label: 'Database Download/Upload' }
    ]
  },
  {
    key: 'admin',
    label: 'Admin',
    icon: 'admin_panel_settings',
    permissions: [
      { key: 'admin:view_users', label: 'View Users' },
      { key: 'admin:manage_users', label: 'Manage Users (create/delete)' },
      { key: 'admin:edit_permissions', label: 'Edit Permissions' },
      { key: 'admin:view_activity', label: 'View Activity' },
      { key: 'admin:view_logs', label: 'View Logs' },
      { key: 'admin:manage_api', label: 'Manage API Keys' },
      { key: 'admin:view_api_docs', label: 'View API Docs' }
    ]
  },
  {
    key: 'share',
    label: 'File Share',
    icon: 'share',
    permissions: [
      { key: 'share:view', label: 'View Shares' },
      { key: 'share:manage', label: 'Manage Shares (delete/cleanup)' },
      { key: 'share:settings', label: 'Share Settings' }
    ]
  }
];

let cachedUsers = [];
// Fitur non-wajib → izin yang ikut gugur untuk Slave bila induk fiturnya dimatikan Tier 1
const FEATURE_PERMS = {
  'file-share': ['share:view', 'share:manage', 'share:settings'],
  'api-access': ['admin:manage_api'],
  'api-docs': ['admin:view_api_docs']
};

// Induk Slave: Tier 2 = diri sendiri (restricted_features dari /me); Tier 1 = tanpa pembatasan
function cutForParent(parentId) {
  const me = getCurrentUser();
  if (me?.parent_id != null) return me.restricted_features || [];
  if (parentId == null || Number(parentId) === Number(me?.id)) return [];
  return cachedUsers.find(u => Number(u.id) === Number(parentId))?.disabled_features || [];
}

// Sembunyikan + tak-centang izin gugur; kartu grup disembunyikan bila seluruh izinnya gugur
function applyFeatureCap(container, prefix, cut) {
  const blocked = (cut || []).flatMap(f => FEATURE_PERMS[f] || []);
  container.querySelectorAll(`.${prefix}-perm-cb`).forEach(cb => {
    if (blocked.includes(cb.value)) {
      cb.checked = false;
      cb.closest('label').classList.add('hidden');
    } else {
      cb.closest('label').classList.remove('hidden');
    }
  });
  container.querySelectorAll(`.${prefix}-group-header`).forEach(h => {
    const group = PERMISSION_GROUPS.find(g => g.key === h.dataset.group);
    const hide = !!group && group.permissions.every(p => blocked.includes(p.key));
    h.parentElement.classList.toggle('hidden', hide);
    if (hide) {
      const gcb = h.querySelector(`.${prefix}-group-cb`);
      if (gcb) gcb.checked = false;
    }
  });
}

function renderPermissionGroups(prefix, checkedPerms = [], allChecked = true) {
  return PERMISSION_GROUPS.map(group => {
    const groupPerms = group.permissions.map(p => p.key);
    const allGroupChecked = groupPerms.every(p => checkedPerms.includes(p));
    const someGroupChecked = groupPerms.some(p => checkedPerms.includes(p));

    return `
      <div class="border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden">
        <div class="flex items-center gap-2 px-3 py-2 bg-gray-50 dark:bg-gray-800 cursor-pointer select-none ${prefix}-group-header" data-group="${group.key}">
          <input type="checkbox" class="${prefix}-group-cb rounded border-gray-300 dark:border-gray-600" data-group="${group.key}" ${allChecked || allGroupChecked ? 'checked' : someGroupChecked ? 'data-indeterminate="true"' : ''}>
          <span class="material-icons-outlined text-base text-gray-500">${group.icon}</span>
          <span class="text-sm font-medium flex-1">${group.label}</span>
          <span class="material-icons-outlined text-base text-gray-400 ${prefix}-chevron" data-group="${group.key}">expand_more</span>
        </div>
        <div class="${prefix}-group-body hidden px-3 py-2 space-y-1" data-group="${group.key}">
          ${group.permissions.map(p => `
            <label class="flex items-center gap-2 text-sm cursor-pointer pl-6">
              <input type="checkbox" class="${prefix}-perm-cb rounded border-gray-300 dark:border-gray-600" value="${p.key}" ${allChecked || checkedPerms.includes(p.key) ? 'checked' : ''}>
              ${p.label}
            </label>
          `).join('')}
        </div>
      </div>
    `;
  }).join('');
}

function bindPermissionGroupEvents(container, prefix) {
  container.querySelectorAll(`.${prefix}-group-header`).forEach(header => {
    header.addEventListener('click', (e) => {
      if (e.target.type === 'checkbox') return;
      const group = header.dataset.group;
      const body = container.querySelector(`.${prefix}-group-body[data-group="${group}"]`);
      const chevron = container.querySelector(`.${prefix}-chevron[data-group="${group}"]`);
      body.classList.toggle('hidden');
      chevron.textContent = body.classList.contains('hidden') ? 'expand_more' : 'expand_less';
    });
  });

  container.querySelectorAll(`.${prefix}-group-cb`).forEach(cb => {
    cb.addEventListener('change', () => {
      const group = cb.dataset.group;
      const body = container.querySelector(`.${prefix}-group-body[data-group="${group}"]`);
      body.querySelectorAll(`.${prefix}-perm-cb`).forEach(pcb => { pcb.checked = cb.checked; });
    });
  });

  container.querySelectorAll(`.${prefix}-perm-cb`).forEach(cb => {
    cb.addEventListener('change', () => {
      const group = cb.value.split(':')[0];
      updateGroupCheckbox(container, prefix, group);
    });
  });

  // Set initial indeterminate states
  container.querySelectorAll(`.${prefix}-group-cb`).forEach(cb => {
    if (cb.dataset.indeterminate === 'true') {
      cb.indeterminate = true;
      cb.removeAttribute('data-indeterminate');
    }
  });
}

function updateGroupCheckbox(container, prefix, group) {
  const groupCb = container.querySelector(`.${prefix}-group-cb[data-group="${group}"]`);
  const permCbs = container.querySelectorAll(`.${prefix}-group-body[data-group="${group}"] .${prefix}-perm-cb`);
  const checked = [...permCbs].filter(cb => cb.checked).length;
  groupCb.checked = checked === permCbs.length;
  groupCb.indeterminate = checked > 0 && checked < permCbs.length;
}

function getSelectedPermissions(container, prefix) {
  return [...container.querySelectorAll(`.${prefix}-perm-cb:checked`)].map(cb => cb.value);
}

export function renderUsersPage() {
  const main = document.getElementById('main-content');

  main.innerHTML = `
    <div class="p-3 md:p-6">
      <div class="sticky top-0 z-10 bg-white dark:bg-gray-900 pb-4">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <h2 class="text-xl md:text-2xl font-semibold">Users <span id="users-count" class="text-gray-400 font-normal"></span></h2>
          <button id="btn-add-user" class="btn-primary">
            <span class="material-icons-outlined text-base md:text-lg">person_add</span>
            <span class="hidden sm:inline">Add User</span>
          </button>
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
            <p class="text-xs text-gray-500 dark:text-gray-400 mb-3">Berlaku untuk akun Tier 2 ini saja beserta Slave yang menginduk padanya. Fitur wajib selalu aktif.</p>
            <div class="grid grid-cols-2 gap-2 mb-4" id="tier2-features-list"></div>
            <div class="flex justify-end gap-2">
              <button id="tier2-features-cancel" class="btn-secondary text-sm">Batal</button>
              <button id="tier2-features-save" class="btn-primary text-sm">Simpan</button>
            </div>
          </div>
        </div>
        <div id="add-user-modal" class="hidden fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div class="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-md mx-4 max-h-[90vh] flex flex-col">
        <div class="p-5 border-b border-gray-200 dark:border-gray-700">
          <h3 class="text-lg font-semibold" id="add-user-title">Add Slave User</h3>
        </div>
        <div class="flex-1 overflow-auto p-5 space-y-4">
          <div id="new-user-role-row" class="hidden">
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Role</label>
            <select id="new-user-role" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 text-sm">
              <option value="slave">Slave</option>
              <option value="master">Master Tier 2 (own drive database)</option>
            </select>
          </div>
          <div id="new-user-parent-row" class="hidden">
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Parent Master</label>
            <select id="new-user-parent" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 text-sm"></select>
            <p class="text-xs text-gray-500 dark:text-gray-400 mt-1">Slave permissions follow the selected Master's capabilities.</p>
          </div>
          <div>
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Username</label>
            <input type="text" id="new-user-username" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 focus:border-transparent outline-none">
          </div>
          <div>
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Password</label>
            <input type="password" id="new-user-password" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 focus:border-transparent outline-none">
          </div>
          <div>
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Permissions</label>
            <div class="space-y-2" id="new-user-perms">
              ${renderPermissionGroups('new', [], true)}
            </div>
          </div>
        </div>
        <div class="p-4 border-t border-gray-200 dark:border-gray-700 flex justify-end gap-2">
          <button id="add-user-cancel" class="btn-secondary text-sm">Cancel</button>
          <button id="add-user-submit" class="btn-primary text-sm">Create User</button>
        </div>
      </div>
    </div>

    <div id="edit-perms-modal" class="hidden fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div class="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-md mx-4 max-h-[90vh] flex flex-col">
        <div class="p-5 border-b border-gray-200 dark:border-gray-700">
          <h3 class="text-lg font-semibold">Edit Permissions</h3>
          <p id="edit-perms-username" class="text-sm text-gray-500 dark:text-gray-400"></p>
        </div>
        <div class="flex-1 overflow-auto p-5 space-y-2" id="edit-perms-list"></div>
        <div class="p-4 border-t border-gray-200 dark:border-gray-700 flex justify-end gap-2">
          <button id="edit-perms-cancel" class="btn-secondary text-sm">Cancel</button>
          <button id="edit-perms-save" class="btn-primary text-sm">Save</button>
        </div>
      </div>
    </div>
  `;

  const newPermsContainer = main.querySelector('#new-user-perms');
  bindPermissionGroupEvents(newPermsContainer, 'new');

  // Hanya Tier 1 yang boleh membuat Master Tier 2
  const me = getCurrentUser();
  const fillParentOptions = () => {
    const sel = main.querySelector('#new-user-parent');
    const masters = cachedUsers.filter(u => u.role === 'master')
      .sort((a, b) => (a.parent_id == null ? -1 : 1) - (b.parent_id == null ? -1 : 1));
    sel.innerHTML = masters.map(u => `<option value="${u.id}">${escapeHtml(u.username)}${u.parent_id == null ? ' — Tier 1 (saat ini)' : ' — Tier 2'}</option>`).join('');
  };
  const applyAddCap = () => {
    const prow = main.querySelector('#new-user-parent-row');
    const rowHidden = !prow || prow.classList.contains('hidden');
    const parentId = rowHidden ? me?.id : Number(main.querySelector('#new-user-parent')?.value);
    applyFeatureCap(newPermsContainer, 'new', cutForParent(parentId));
  };
  if (me?.role === 'master' && me?.parent_id == null) {
    main.querySelector('#new-user-role-row').classList.remove('hidden');
    main.querySelector('#new-user-role').addEventListener('change', (e) => {
      const isMaster = e.target.value === 'master';
      main.querySelector('#add-user-title').textContent = isMaster ? 'Add Master Tier 2' : 'Add Slave User';
      newPermsContainer.classList.toggle('hidden', isMaster);
      const parentRow = main.querySelector('#new-user-parent-row');
      parentRow.classList.toggle('hidden', isMaster);
      if (!isMaster) { fillParentOptions(); applyAddCap(); }
    });
  } else if (me?.role === 'master') {
    applyAddCap(); // Tier 2: induk = diri sendiri, kapabilitas ikut restricted_features
  }

  loadUsers();

  main.querySelector('#btn-add-user').addEventListener('click', () => {
    if (me?.role === 'master' && me?.parent_id == null && document.getElementById('new-user-role').value === 'slave') { fillParentOptions(); applyAddCap(); }
    document.getElementById('add-user-modal').classList.remove('hidden');
  });

  document.getElementById('add-user-cancel').addEventListener('click', () => {
    document.getElementById('add-user-modal').classList.add('hidden');
  });

  document.getElementById('add-user-submit').addEventListener('click', async () => {
    const username = document.getElementById('new-user-username').value.trim();
    const password = document.getElementById('new-user-password').value;
    const permissions = getSelectedPermissions(newPermsContainer, 'new');

    if (!username || !password) {
      showToast('Username and password required', 'error');
      return;
    }

    try {
      const role = document.getElementById('new-user-role')?.value || 'slave';
      const body = { username, password, permissions, role };
      // Tier 1 memilih induk (diri sendiri atau Tier 2); server mengabaikan parent_id untuk Tier 2
      if (role === 'slave' && me?.parent_id == null) {
        const pid = Number(document.getElementById('new-user-parent')?.value);
        if (pid) body.parent_id = pid;
      }
      await api('/api/users', { method: 'POST', body: JSON.stringify(body) });
      showToast('User created', 'success');
      document.getElementById('add-user-modal').classList.add('hidden');
      document.getElementById('new-user-username').value = '';
      document.getElementById('new-user-password').value = '';
      loadUsers();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('edit-perms-cancel').addEventListener('click', () => {
    document.getElementById('edit-perms-modal').classList.add('hidden');
  });

  const closeFeatures = () => document.getElementById('tier2-features-modal').classList.add('hidden');
  document.getElementById('tier2-features-close').addEventListener('click', closeFeatures);
  document.getElementById('tier2-features-cancel').addEventListener('click', closeFeatures);
  document.getElementById('tier2-features-save').addEventListener('click', async () => {
    const off = [...document.querySelectorAll('#tier2-features-list input[data-feature]')].filter(x => !x.checked).map(x => x.dataset.feature);
    try {
      await api(`/api/users/${featuresTargetId}/features`, { method: 'PUT', body: JSON.stringify({ disabled: off }) });
      showToast('Fitur Tier 2 diperbarui', 'success');
      closeFeatures();
      loadUsers();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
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
    // Tier 1 = akar instance, tak bisa dihapus
    const deleteBtn = (user) => user.tier === 1 ? '' : `
      <button class="btn-delete-user btn-icon hover:bg-red-50 dark:hover:bg-red-900/20 text-red-500 transition-colors" data-id="${user.id}" data-username="${escapeHtml(user.username)}" title="Delete user">
        <span class="material-icons-outlined text-base">delete</span>
      </button>`;

    container.innerHTML = `
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
        ${users.map(user => `
          <div class="border border-gray-200 dark:border-gray-700 rounded-xl p-4 flex flex-col hover:shadow-md transition-shadow">
            <div class="flex items-center gap-3 mb-3">
              <div class="w-10 h-10 rounded-full ${user.role === 'master' ? 'bg-amber-100 dark:bg-amber-900/40' : 'bg-gray-100 dark:bg-gray-800'} flex items-center justify-center shrink-0">
                <span class="material-icons-outlined ${user.role === 'master' ? 'text-amber-600 dark:text-amber-400' : 'text-gray-500'} text-xl">${user.role === 'master' ? 'admin_panel_settings' : 'person'}</span>
              </div>
              <div class="flex-1 min-w-0">
                <p class="font-medium text-sm truncate">${escapeHtml(user.username)}</p>
                <p class="text-xs text-gray-500 dark:text-gray-400">${user.tier === 1 ? 'Master Tier 1' : user.tier === 2 ? 'Master Tier 2' : 'Slave'}${user.disabled ? ' <span class="text-red-500 font-medium">· Disabled</span>' : ''}</p>
              </div>
            </div>
            ${user.role === 'slave' ? `
              <div class="text-xs text-gray-500 dark:text-gray-400 mb-2">
                ${user.permissions.length} permission${user.permissions.length !== 1 ? 's' : ''} granted
              </div>
              <div class="flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400 mb-3">
                <span class="material-icons-outlined text-sm">schedule</span>
                Session: ${user.session_timeout_hours}h
                <button class="btn-edit-timeout btn-icon hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors" data-id="${user.id}" data-hours="${user.session_timeout_hours}" title="Edit timeout">
                  <span class="material-icons-outlined text-sm">edit</span>
                </button>
              </div>
              <div class="flex flex-wrap items-center gap-2 mt-auto pt-1">
                <button class="btn-chip btn-edit-perms whitespace-nowrap" data-id="${user.id}" data-username="${escapeHtml(user.username)}">
                  Edit Permissions
                </button>
                <span class="flex items-center gap-1 ml-auto">
                  ${iconBtn('btn-rename', 'edit', user, 'Change username')}
                  ${iconBtn('btn-change-pw', 'key', user, 'Change password')}
                  ${toggleBtn(user)}
                  ${deleteBtn(user)}
                </span>
              </div>
            ` : `
              <div class="text-xs text-gray-500 dark:text-gray-400 mb-3">Full access</div>
              <div class="flex flex-wrap items-center gap-2 mt-auto pt-1">
                <button class="btn-chip btn-edit-perms whitespace-nowrap" data-id="${user.id}" data-username="${escapeHtml(user.username)}" data-master="1">
                  Edit Permissions
                </button>
                ${user.parent_id != null ? `<button class="btn-chip btn-tier2-features whitespace-nowrap" data-id="${user.id}">Fitur</button>` : ''}
                <span class="flex items-center gap-1 ml-auto">
                  ${iconBtn('btn-rename', 'edit', user, 'Change username')}
                  ${iconBtn('btn-change-pw', 'key', user, 'Change password')}
                  ${toggleBtn(user)}
                  ${deleteBtn(user)}
                </span>
              </div>
            `}
          </div>
        `).join('')}
      </div>
    `;

    container.querySelectorAll('.btn-edit-perms').forEach(btn => {
      btn.addEventListener('click', () => openEditPerms(btn.dataset.id, btn.dataset.username, btn.dataset.master === '1'));
    });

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

    container.querySelectorAll('.btn-edit-timeout').forEach(btn => {
      btn.addEventListener('click', async () => {
        const current = btn.dataset.hours;
        const hours = prompt('Session timeout (hours):', current);
        if (!hours || isNaN(hours) || parseInt(hours) < 1) return;

        try {
          await api(`/api/users/${btn.dataset.id}/timeout`, {
            method: 'PATCH',
            body: JSON.stringify({ hours: parseInt(hours) })
          });
          showToast('Session timeout updated', 'success');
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

async function openEditPerms(userId, username, isMaster = false) {
  const modal = document.getElementById('edit-perms-modal');
  const listContainer = document.getElementById('edit-perms-list');
  // Master = full access implicit, server menolak simpan → modal baca-saja
  document.getElementById('edit-perms-username').textContent = isMaster ? `${username} — Master: full access (read-only)` : username;

  let perms;
  if (isMaster) {
    perms = PERMISSION_GROUPS.flatMap(g => g.permissions.map(p => p.key));
  } else {
    try {
      perms = await api(`/api/users/${userId}/permissions`);
    } catch (err) {
      showToast(err.message, 'error');
      return;
    }
  }

  listContainer.innerHTML = renderPermissionGroups('edit', perms, false);
  bindPermissionGroupEvents(listContainer, 'edit');
  if (isMaster) {
    listContainer.querySelectorAll('input').forEach(cb => { cb.disabled = true; });
  } else {
    const target = cachedUsers.find(u => String(u.id) === String(userId));
    applyFeatureCap(listContainer, 'edit', cutForParent(target?.parent_id));
  }

  modal.classList.remove('hidden');

  const saveBtn = document.getElementById('edit-perms-save');
  saveBtn.style.display = isMaster ? 'none' : ''; // inline: .btn-primary pakai @apply flex, kelas hidden kalah
  if (isMaster) return;
  const newSaveBtn = saveBtn.cloneNode(true);
  saveBtn.parentNode.replaceChild(newSaveBtn, saveBtn);

  newSaveBtn.addEventListener('click', async () => {
    const permissions = getSelectedPermissions(listContainer, 'edit');

    try {
      await api(`/api/users/${userId}/permissions`, { method: 'PUT', body: JSON.stringify({ permissions }) });
      showToast('Permissions updated', 'success');
      modal.classList.add('hidden');
      loadUsers();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

const TIER2_LABELS = {
  'my-drive': 'My Drive', transfers: 'Transfers', progress: 'Progress', trash: 'Trash',
  accounts: 'Accounts', settings: 'Settings', users: 'Users', activity: 'Activity', logs: 'Logs',
  'api-access': 'API Access', 'api-docs': 'API Docs', 'file-share': 'File Share'
};
const TIER2_MANDATORY = ['my-drive', 'transfers', 'progress', 'trash', 'accounts', 'settings', 'users', 'activity', 'logs'];
const TIER2_OPTIONAL = ['api-access', 'api-docs', 'file-share'];
let featuresTargetId = null;

// Modal fitur per akun Tier 2 — hanya Tier 1 yang membukanya dari kartu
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

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str || '';
  // ikut escape kutip karena dipakai juga di dalam atribut data-*
  return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
