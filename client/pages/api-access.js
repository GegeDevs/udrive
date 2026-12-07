import { api } from '../api.js';
import { showToast } from '../components/toast.js';
import { formatDateTime } from '../time-utils.js';

const API_PERMISSIONS = [
  { key: 'api:files:read', label: 'Read Files (list, info)' },
  { key: 'api:files:download', label: 'Download Files' },
  { key: 'api:files:upload', label: 'Upload Files' },
  { key: 'api:files:write', label: 'Write Files (create, rename, delete, move, copy)' },
  { key: 'api:files:transfer', label: 'Transfer Ownership' },
  { key: 'api:accounts:read', label: 'Read Accounts' }
];

let activeTab = 'keys';
let testApiKey = localStorage.getItem('udrive-test-api-key') || '';
let testBaseUrl = window.location.origin;

export function renderApiAccessPage() {
  const main = document.getElementById('main-content');

  main.innerHTML = `
    <div class="p-3 md:p-6">
      <div class="sticky top-0 z-10 bg-white dark:bg-gray-900 pb-4">
        <h2 class="text-xl md:text-2xl font-semibold mb-4">API Access</h2>
        <div class="flex gap-1 border-b border-gray-200 dark:border-gray-700 overflow-x-auto">
          <button class="tab-btn shrink-0 whitespace-nowrap px-4 py-2 text-sm font-medium border-b-2 transition-colors ${activeTab === 'keys' ? 'border-blue-500 text-blue-600' : 'border-transparent text-gray-500 hover:text-gray-700'}" data-tab="keys">API Keys</button>
          <button class="tab-btn shrink-0 whitespace-nowrap px-4 py-2 text-sm font-medium border-b-2 transition-colors ${activeTab === 'settings' ? 'border-blue-500 text-blue-600' : 'border-transparent text-gray-500 hover:text-gray-700'}" data-tab="settings">Settings</button>
          <button class="tab-btn shrink-0 whitespace-nowrap px-4 py-2 text-sm font-medium border-b-2 transition-colors ${activeTab === 'docs' ? 'border-blue-500 text-blue-600' : 'border-transparent text-gray-500 hover:text-gray-700'}" data-tab="docs">Endpoints</button>
          <button class="tab-btn shrink-0 whitespace-nowrap px-4 py-2 text-sm font-medium border-b-2 transition-colors ${activeTab === 's3' ? 'border-blue-500 text-blue-600' : 'border-transparent text-gray-500 hover:text-gray-700'}" data-tab="s3">S3</button>
          <button class="tab-btn shrink-0 whitespace-nowrap px-4 py-2 text-sm font-medium border-b-2 transition-colors ${activeTab === 'test' ? 'border-blue-500 text-blue-600' : 'border-transparent text-gray-500 hover:text-gray-700'}" data-tab="test">Test</button>
        </div>
      </div>
      <div id="api-tab-content"></div>
    </div>
  `;

  main.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.tab;
      renderApiAccessPage();
    });
  });

  if (activeTab === 'keys') renderKeysTab();
  else if (activeTab === 'settings') renderSettingsTab();
  else if (activeTab === 'docs') renderDocsTab();
  else if (activeTab === 's3') renderS3Tab();
  else renderTestTab();
}

async function renderKeysTab() {
  const container = document.getElementById('api-tab-content');

  container.innerHTML = `
    <div class="mt-4">
      <div class="flex justify-end mb-4">
        <button id="btn-create-key" class="btn-primary text-sm">
          <span class="material-icons-outlined text-base">add</span>
          Create API Key
        </button>
      </div>
      <div id="keys-list">
        <div class="flex items-center justify-center h-32">
          <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
        </div>
      </div>
    </div>
  `;

  container.querySelector('#btn-create-key').addEventListener('click', showCreateKeyModal);
  loadKeys();
}

async function loadKeys() {
  const list = document.getElementById('keys-list');
  try {
    const keys = await api('/api/api-keys');

    if (keys.length === 0) {
      list.innerHTML = `
        <div class="flex flex-col items-center justify-center h-32 text-gray-500 dark:text-gray-400">
          <span class="material-icons-outlined text-4xl mb-2">vpn_key</span>
          <p class="text-sm">No API keys created yet</p>
        </div>
      `;
      return;
    }

    list.innerHTML = `
      <div class="space-y-3">
        ${keys.map(key => `
          <div class="border border-gray-200 dark:border-gray-700 rounded-lg p-3 flex flex-col sm:flex-row sm:items-center gap-3">
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-2">
                <p class="text-sm font-medium">${escapeHtml(key.name)}</p>
                <code class="text-xs bg-gray-100 dark:bg-gray-800 px-1.5 py-0.5 rounded">${escapeHtml(key.key_prefix)}</code>
              </div>
              <div class="flex flex-wrap gap-x-3 gap-y-1 mt-1 text-xs text-gray-500 dark:text-gray-400">
                <span>${key.permissions.length} permission${key.permissions.length !== 1 ? 's' : ''}</span>
                <span>Rate: ${key.rate_limit}/min</span>
                ${key.expires_at ? `<span>Expires: ${formatDateTime(key.expires_at)}</span>` : '<span>No expiry</span>'}
                ${key.last_used_at ? `<span>Last used: ${formatDateTime(key.last_used_at)}</span>` : '<span>Never used</span>'}
              </div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button class="btn-edit-key btn-icon hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors" data-id="${key.id}" title="Edit">
                <span class="material-icons-outlined text-base">edit</span>
              </button>
              <button class="btn-revoke-key btn-icon hover:bg-red-50 dark:hover:bg-red-900/20 text-red-500 transition-colors" data-id="${key.id}" title="Revoke">
                <span class="material-icons-outlined text-base">delete</span>
              </button>
            </div>
          </div>
        `).join('')}
      </div>
    `;

    list.querySelectorAll('.btn-edit-key').forEach(btn => {
      btn.addEventListener('click', () => showEditKeyModal(btn.dataset.id, keys.find(k => k.id == btn.dataset.id)));
    });

    list.querySelectorAll('.btn-revoke-key').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Revoke this API key? It will stop working immediately.')) return;
        try {
          await api(`/api/api-keys/${btn.dataset.id}`, { method: 'DELETE' });
          showToast('API key revoked', 'success');
          loadKeys();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  } catch (err) {
    list.innerHTML = `<p class="text-red-500">${err.message}</p>`;
  }
}

function showCreateKeyModal() {
  const existing = document.getElementById('api-key-modal');
  if (existing) existing.remove();

  const modal = document.createElement('div');
  modal.id = 'api-key-modal';
  modal.className = 'fixed inset-0 z-50 flex items-center justify-center bg-black/50';
  modal.innerHTML = `
    <div class="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-md mx-4 max-h-[80vh] flex flex-col">
      <div class="p-5 border-b border-gray-200 dark:border-gray-700">
        <h3 class="text-lg font-semibold">Create API Key</h3>
      </div>
      <div class="flex-1 overflow-auto p-5 space-y-4">
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Name</label>
          <input type="text" id="key-name" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 outline-none" placeholder="e.g. My App">
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Rate Limit (req/min)</label>
          <input type="number" id="key-rate-limit" value="60" min="1" class="w-24 px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 outline-none">
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Expires At (optional)</label>
          <input type="datetime-local" id="key-expires" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 outline-none">
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Permissions</label>
          <div class="space-y-1">
            ${API_PERMISSIONS.map(p => `
              <label class="flex items-center gap-2 text-sm cursor-pointer">
                <input type="checkbox" class="key-perm-cb rounded border-gray-300 dark:border-gray-600" value="${p.key}" checked>
                ${p.label}
              </label>
            `).join('')}
          </div>
        </div>
      </div>
      <div class="p-4 border-t border-gray-200 dark:border-gray-700 flex justify-end gap-2">
        <button id="key-cancel" class="btn-secondary text-sm">Cancel</button>
        <button id="key-create" class="btn-primary text-sm">Create</button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
  modal.querySelector('#key-cancel').addEventListener('click', () => modal.remove());

  modal.querySelector('#key-create').addEventListener('click', async () => {
    const name = modal.querySelector('#key-name').value.trim();
    if (!name) { showToast('Name required', 'error'); return; }

    const permissions = [...modal.querySelectorAll('.key-perm-cb:checked')].map(cb => cb.value);
    const rate_limit = parseInt(modal.querySelector('#key-rate-limit').value) || 60;
    const expiresVal = modal.querySelector('#key-expires').value;
    const expires_at = expiresVal ? new Date(expiresVal).toISOString() : null;

    try {
      const res = await api('/api/api-keys', { method: 'POST', body: JSON.stringify({ name, permissions, rate_limit, expires_at }) });
      modal.remove();
      showKeyResultModal(res.key);
      loadKeys();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function showKeyResultModal(key) {
  const modal = document.createElement('div');
  modal.className = 'fixed inset-0 z-50 flex items-center justify-center bg-black/50';
  modal.innerHTML = `
    <div class="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-md mx-4 p-5">
      <div class="flex items-center gap-2 mb-3">
        <span class="material-icons-outlined text-green-500 text-2xl">check_circle</span>
        <h3 class="text-lg font-semibold">API Key Created</h3>
      </div>
      <p class="text-xs text-gray-500 dark:text-gray-400 mb-3">Copy this key now. It won't be shown again.</p>
      <div class="bg-gray-100 dark:bg-gray-900 rounded-lg p-3 font-mono text-xs break-all select-all">${escapeHtml(key)}</div>
      <div class="flex justify-end gap-2 mt-4">
        <button id="key-copy" class="btn-secondary text-sm">
          <span class="material-icons-outlined text-base">content_copy</span> Copy
        </button>
        <button id="key-done" class="btn-primary text-sm">Done</button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);
  modal.querySelector('#key-copy').addEventListener('click', () => {
    navigator.clipboard.writeText(key).then(() => showToast('Copied', 'success'));
  });
  modal.querySelector('#key-done').addEventListener('click', () => modal.remove());
}

function showEditKeyModal(id, key) {
  const existing = document.getElementById('api-key-modal');
  if (existing) existing.remove();

  const modal = document.createElement('div');
  modal.id = 'api-key-modal';
  modal.className = 'fixed inset-0 z-50 flex items-center justify-center bg-black/50';
  modal.innerHTML = `
    <div class="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-md mx-4 max-h-[80vh] flex flex-col">
      <div class="p-5 border-b border-gray-200 dark:border-gray-700">
        <h3 class="text-lg font-semibold">Edit API Key</h3>
        <code class="text-xs text-gray-500">${escapeHtml(key.key_prefix)}</code>
      </div>
      <div class="flex-1 overflow-auto p-5 space-y-4">
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Name</label>
          <input type="text" id="edit-key-name" value="${escapeHtml(key.name)}" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 outline-none">
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Rate Limit (req/min)</label>
          <input type="number" id="edit-key-rate" value="${key.rate_limit}" min="1" class="w-24 px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 outline-none">
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Expires At</label>
          <input type="datetime-local" id="edit-key-expires" value="${key.expires_at ? key.expires_at.slice(0, 16) : ''}" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 outline-none">
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Permissions</label>
          <div class="space-y-1">
            ${API_PERMISSIONS.map(p => `
              <label class="flex items-center gap-2 text-sm cursor-pointer">
                <input type="checkbox" class="edit-perm-cb rounded border-gray-300 dark:border-gray-600" value="${p.key}" ${key.permissions.includes(p.key) ? 'checked' : ''}>
                ${p.label}
              </label>
            `).join('')}
          </div>
        </div>
      </div>
      <div class="p-4 border-t border-gray-200 dark:border-gray-700 flex justify-end gap-2">
        <button id="edit-cancel" class="btn-secondary text-sm">Cancel</button>
        <button id="edit-save" class="btn-primary text-sm">Save</button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
  modal.querySelector('#edit-cancel').addEventListener('click', () => modal.remove());

  modal.querySelector('#edit-save').addEventListener('click', async () => {
    const name = modal.querySelector('#edit-key-name').value.trim();
    const permissions = [...modal.querySelectorAll('.edit-perm-cb:checked')].map(cb => cb.value);
    const rate_limit = parseInt(modal.querySelector('#edit-key-rate').value) || 60;
    const expiresVal = modal.querySelector('#edit-key-expires').value;
    const expires_at = expiresVal ? new Date(expiresVal).toISOString() : null;

    try {
      await api(`/api/api-keys/${id}`, { method: 'PATCH', body: JSON.stringify({ name, permissions, rate_limit, expires_at }) });
      showToast('API key updated', 'success');
      modal.remove();
      loadKeys();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

async function renderSettingsTab() {
  const container = document.getElementById('api-tab-content');

  container.innerHTML = `
    <div class="mt-4 max-w-lg space-y-6">
      <div class="flex items-center justify-center h-20">
        <div class="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600"></div>
      </div>
    </div>
  `;

  try {
    const settings = await api('/api/api-keys/settings');

    container.innerHTML = `
      <div class="mt-4 max-w-lg space-y-6">
        <div>
          <label class="flex items-center justify-between cursor-pointer">
            <div>
              <p class="text-sm font-medium text-gray-700 dark:text-gray-300">API Enabled</p>
              <p class="text-xs text-gray-500 dark:text-gray-400">Allow external access via API keys</p>
            </div>
            <input type="checkbox" id="api-enabled" class="w-5 h-5 rounded border-gray-300 dark:border-gray-600 text-blue-600" ${settings.api_enabled !== '0' ? 'checked' : ''}>
          </label>
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Default Rate Limit (req/min)</label>
          <p class="text-xs text-gray-500 dark:text-gray-400 mb-2">Applied to new API keys by default</p>
          <input type="number" id="api-rate-limit" value="${settings.api_default_rate_limit || '60'}" min="1" class="w-32 px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 outline-none">
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">CORS Allowed Origins</label>
          <p class="text-xs text-gray-500 dark:text-gray-400 mb-2">Comma-separated. Use * for all origins.</p>
          <input type="text" id="api-cors" value="${escapeHtml(settings.api_cors_origins || '*')}" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 outline-none" placeholder="*">
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Max Upload Size (MB)</label>
          <p class="text-xs text-gray-500 dark:text-gray-400 mb-2">Maximum file size for API uploads</p>
          <input type="number" id="api-max-upload" value="${settings.api_max_upload_size || '100'}" min="1" class="w-32 px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 outline-none">
        </div>
        <button id="btn-save-api-settings" class="btn-primary text-sm">Save Settings</button>
      </div>
    `;

    container.querySelector('#btn-save-api-settings').addEventListener('click', async () => {
      const body = {
        api_enabled: container.querySelector('#api-enabled').checked ? '1' : '0',
        api_default_rate_limit: container.querySelector('#api-rate-limit').value || '60',
        api_cors_origins: container.querySelector('#api-cors').value || '*',
        api_max_upload_size: container.querySelector('#api-max-upload').value || '100'
      };

      try {
        await api('/api/api-keys/settings', { method: 'PUT', body: JSON.stringify(body) });
        showToast('API settings saved', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  } catch (err) {
    container.innerHTML = `<p class="text-red-500 mt-4">${err.message}</p>`;
  }
}

const API_DOCS = [
  {
    group: 'Files',
    endpoints: [
      { method: 'GET', path: '/api/v1/files', desc: 'List files in folder', params: [{ name: 'folderId', type: 'query', desc: 'Folder ID (optional, defaults to shared folder)' }], perm: 'api:files:read' },
      { method: 'GET', path: '/api/v1/files/:fileId', desc: 'Get file info', params: [{ name: 'fileId', type: 'path', desc: 'File ID' }], perm: 'api:files:read' },
      { method: 'GET', path: '/api/v1/files/:fileId/download', desc: 'Download file', params: [{ name: 'fileId', type: 'path', desc: 'File ID' }], perm: 'api:files:download' },
      { method: 'POST', path: '/api/v1/files/upload', desc: 'Upload file', params: [{ name: 'file', type: 'form', desc: 'File (multipart)' }, { name: 'folderId', type: 'form', desc: 'Target folder ID (optional)' }], perm: 'api:files:upload' },
      { method: 'POST', path: '/api/v1/files/folder', desc: 'Create folder', params: [{ name: 'name', type: 'body', desc: 'Folder name' }, { name: 'parentId', type: 'body', desc: 'Parent folder ID (optional)' }], perm: 'api:files:write' },
      { method: 'PATCH', path: '/api/v1/files/:fileId', desc: 'Rename file', params: [{ name: 'fileId', type: 'path', desc: 'File ID' }, { name: 'name', type: 'body', desc: 'New name' }], perm: 'api:files:write' },
      { method: 'DELETE', path: '/api/v1/files/:fileId', desc: 'Delete file', params: [{ name: 'fileId', type: 'path', desc: 'File ID' }], perm: 'api:files:write' },
      { method: 'POST', path: '/api/v1/files/:fileId/move', desc: 'Move file', params: [{ name: 'fileId', type: 'path', desc: 'File ID' }, { name: 'newParentId', type: 'body', desc: 'Destination folder ID' }, { name: 'oldParentId', type: 'body', desc: 'Source folder ID (optional)' }], perm: 'api:files:write' },
      { method: 'POST', path: '/api/v1/files/:fileId/copy', desc: 'Copy file', params: [{ name: 'fileId', type: 'path', desc: 'File ID' }, { name: 'destinationId', type: 'body', desc: 'Destination folder ID' }], perm: 'api:files:write' },
      { method: 'POST', path: '/api/v1/files/:fileId/transfer-owner', desc: 'Transfer ownership', params: [{ name: 'fileId', type: 'path', desc: 'File ID' }, { name: 'targetAccountId', type: 'body', desc: 'Target account ID' }], perm: 'api:files:transfer' }
    ]
  },
  {
    group: 'Accounts',
    endpoints: [
      { method: 'GET', path: '/api/v1/accounts', desc: 'List accounts with storage info', params: [], perm: 'api:accounts:read' }
    ]
  }
];



function renderDocsTab() {
  const container = document.getElementById('api-tab-content');

  container.innerHTML = `
    <div class="mt-4 space-y-6">
      <div class="bg-gray-50 dark:bg-gray-800 rounded-lg p-4">
        <h3 class="text-sm font-semibold mb-2">Authentication</h3>
        <p class="text-xs text-gray-600 dark:text-gray-400 mb-2">All API requests require a Bearer token in the Authorization header:</p>
        <code class="text-xs bg-gray-200 dark:bg-gray-700 px-2 py-1 rounded block">Authorization: Bearer udrive_your_api_key_here</code>
      </div>
      <div class="bg-gray-50 dark:bg-gray-800 rounded-lg p-4">
        <h3 class="text-sm font-semibold mb-2">Rate Limiting</h3>
        <p class="text-xs text-gray-600 dark:text-gray-400">Responses include rate limit headers: <code>X-RateLimit-Limit</code>, <code>X-RateLimit-Remaining</code>, <code>X-RateLimit-Reset</code>. Exceeding the limit returns <code>429 Too Many Requests</code>.</p>
      </div>
      ${API_DOCS.map(group => `
        <div>
          <h3 class="text-lg font-semibold mb-3">${group.group}</h3>
          <div class="space-y-3">
            ${group.endpoints.map(ep => `
              <div class="border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden">
                <div class="flex items-center gap-3 px-4 py-3 bg-gray-50 dark:bg-gray-800 cursor-pointer endpoint-header" data-path="${ep.path}" data-method="${ep.method}">
                  <span class="px-2 py-0.5 text-[10px] font-bold rounded ${getMethodColor(ep.method)}">${ep.method}</span>
                  <code class="text-xs flex-1">${ep.path}</code>
                  <span class="text-xs text-gray-500 dark:text-gray-400 hidden sm:inline">${ep.desc}</span>
                  <button class="btn-copy-curl btn-icon hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors" title="Copy as cURL" data-endpoint='${JSON.stringify(ep)}'>
                    <span class="material-icons-outlined text-sm">content_copy</span>
                  </button>
                </div>
                <div class="endpoint-body hidden px-4 py-3 text-xs space-y-2">
                  <p class="text-gray-600 dark:text-gray-400">${ep.desc}</p>
                  <p><span class="font-medium">Permission:</span> <code class="bg-gray-100 dark:bg-gray-800 px-1 rounded">${ep.perm}</code></p>
                  ${ep.params.length > 0 ? `
                    <div>
                      <p class="font-medium mb-1">Parameters:</p>
                      <table class="w-full">
                        ${ep.params.map(p => `
                          <tr class="border-t border-gray-100 dark:border-gray-800">
                            <td class="py-1 pr-2 font-mono">${p.name}</td>
                            <td class="py-1 pr-2 text-gray-500">${p.type}</td>
                            <td class="py-1 text-gray-500">${p.desc}</td>
                          </tr>
                        `).join('')}
                      </table>
                    </div>
                  ` : ''}
                  <div>
                    <p class="font-medium mb-1">cURL:</p>
                    <pre class="bg-gray-100 dark:bg-gray-900 p-2 rounded text-[11px] overflow-x-auto">${escapeHtml(generateCurl(ep, 'YOUR_API_KEY', 'EXAMPLE_ID'))}</pre>
                  </div>
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      `).join('')}
    </div>
  `;

  container.querySelectorAll('.endpoint-header').forEach(header => {
    header.addEventListener('click', (e) => {
      if (e.target.closest('.btn-copy-curl')) return;
      const body = header.nextElementSibling;
      body.classList.toggle('hidden');
    });
  });

  container.querySelectorAll('.btn-copy-curl').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const ep = JSON.parse(btn.dataset.endpoint);
      const curl = generateCurl(ep, testApiKey || 'YOUR_API_KEY', 'FILE_ID');
      navigator.clipboard.writeText(curl).then(() => showToast('cURL copied', 'success'));
    });
  });
}

const S3_ENDPOINTS = [
  { method: 'GET', path: '/s3', desc: 'ListBuckets (satu bucket: udrive)', perm: '—' },
  { method: 'GET', path: '/s3/udrive?list-type=2', desc: 'ListObjectsV2 (prefix, delimiter, max-keys)', perm: 'api:files:read' },
  { method: 'PUT', path: '/s3/udrive/<key>', desc: 'Upload objek (folder dibuat otomatis)', perm: 'api:files:upload' },
  { method: 'GET', path: '/s3/udrive/<key>', desc: 'Download objek (mendukung Range)', perm: 'api:files:download' },
  { method: 'HEAD', path: '/s3/udrive/<key>', desc: 'Metadata objek (Content-Length, ETag)', perm: 'api:files:read' },
  { method: 'DELETE', path: '/s3/udrive/<key>', desc: 'Hapus objek (selalu 204, idempoten)', perm: 'api:files:write' },
  { method: 'POST', path: '/s3/udrive/<key>?uploads', desc: 'Mulai multipart upload', perm: 'api:files:upload' },
  { method: 'PUT', path: '/s3/udrive/<key>?partNumber=N&uploadId=…', desc: 'Unggah bagian multipart', perm: 'api:files:upload' },
  { method: 'POST', path: '/s3/udrive/<key>?uploadId=…', desc: 'Selesaikan multipart upload', perm: 'api:files:upload' },
  { method: 'DELETE', path: '/s3/udrive/<key>?uploadId=…', desc: 'Batalkan multipart upload', perm: 'api:files:write' }
];

function renderS3Tab() {
  const container = document.getElementById('api-tab-content');
  const base = `${location.origin}/s3`;

  container.innerHTML = `
    <div class="mt-4 space-y-6">
      <div class="bg-gray-50 dark:bg-gray-800 rounded-lg p-4">
        <h3 class="text-sm font-semibold mb-2">Bucket &amp; Key</h3>
        <p class="text-xs text-gray-600 dark:text-gray-400">S3 path-style di <code>${base}</code>. Bucket tunggal <code>udrive</code> = Shared Folder; key = path file di dalamnya, jadi folder Drive = prefix S3 dan bisa dibaca dari WebDAV maupun sebaliknya.</p>
      </div>

      <div class="bg-gray-50 dark:bg-gray-800 rounded-lg p-4">
        <h3 class="text-sm font-semibold mb-2">Authentication</h3>
        <p class="text-xs text-gray-600 dark:text-gray-400 mb-2">Pakai API key sebagai <code>access_key_id</code>. <code>secret_access_key</code> diisi apa saja: server hanya menyimpan hash kunci, jadi tanda tangan SigV4 tidak diverifikasi — sama seperti <code>Bearer</code> di REST API. Wajib HTTPS.</p>
        <p class="text-xs text-gray-600 dark:text-gray-400">Izin mengikuti kunci: <code>api:files:read</code>, <code>api:files:upload</code>, <code>api:files:download</code>, <code>api:files:write</code>.</p>
      </div>

      <div class="bg-gray-50 dark:bg-gray-800 rounded-lg p-4">
        <h3 class="text-sm font-semibold mb-2">Konfigurasi</h3>
        <pre class="text-[11px] bg-gray-200 dark:bg-gray-700 rounded p-2 overflow-x-auto">rclone config create udrive s3 provider Other endpoint ${base} force_path_style true v2_auth false access_key_id udrive_... secret_access_key x
rclone ls udrive:udrive
rclone copy ./folder udrive:udrive/backup

aws --endpoint-url ${base} s3 ls s3://udrive/
aws --endpoint-url ${base} s3 cp file.zip s3://udrive/</pre>
      </div>

      <div class="bg-gray-50 dark:bg-gray-800 rounded-lg p-4">
        <h3 class="text-sm font-semibold mb-2">Template rclone (disarankan)</h3>
        <p class="text-xs text-gray-600 dark:text-gray-400 mb-2">Ganti <code>udrive_...</code> dengan API key. Parameter di template ini sudah dipilih supaya lolos batas Cloudflare (100 MB per request, timeout origin ~100 s) dan tidak memicu pemeriksaan bucket yang tidak dilayani server.</p>
        <pre class="text-[11px] bg-gray-200 dark:bg-gray-700 rounded p-2 overflow-x-auto"># 1) buat remote (sekali saja)
rclone config create udrive s3 \\
  provider Other \\
  endpoint ${base} \\
  force_path_style true \\
  v2_auth false \\
  access_key_id udrive_... \\
  secret_access_key x

# 2) salin atau sinkronkan
rclone copy ./folder udrive:udrive/backup \\
  --s3-upload-cutoff 50M \\
  --s3-chunk-size 25M \\
  --s3-upload-concurrency 2 \\
  --transfers 1 \\
  --s3-no-check-bucket \\
  --retries 5 --low-level-retries 10 \\
  --timeout 5m --contimeout 1m \\
  --progress --stats 5s

# 3) periksa isi dan total ukuran
rclone ls udrive:udrive
rclone size udrive:udrive

# 4) mount (opsional; tulis dulu ke cache lokal)
rclone mount udrive:udrive /mnt/udrive \\
  --vfs-cache-mode writes \\
  --vfs-cache-max-size 2G \\
  --s3-upload-cutoff 50M \\
  --s3-chunk-size 25M \\
  --transfers 1</pre>
        <ul class="text-xs text-gray-600 dark:text-gray-400 space-y-1 list-disc pl-4 mt-2">
          <li><code>--s3-upload-cutoff 50M --s3-chunk-size 25M</code> — berkas di atas 50 MB dikirim sebagai multipart 25 MB; tiap request jauh di bawah 100 MB dan selesai sebelum timeout origin.</li>
          <li><code>--s3-upload-concurrency 2</code> — dua bagian paralel. Naikkan hanya kalau uplink cepat; tiap bagian tetap 25 MB.</li>
          <li><code>--transfers 1</code> — satu berkas sekaligus, supaya beberapa unggahan besar tidak berebut jalur 100 MB.</li>
          <li><code>--s3-no-check-bucket</code> — UDrive tidak melayani HeadBucket dan CreateBucket tidak membuat apa pun; tanpa flag ini rclone mengira bucket belum ada.</li>
          <li><code>--retries 5 --low-level-retries 10 --timeout 5m --contimeout 1m</code> — menahan Error 524/522 Cloudflare dan koneksi putus di tengah bagian.</li>
          <li><code>--vfs-cache-mode writes</code> — aplikasi yang menulis berkas bertahap tidak gagal; rclone menyatukan di cache lalu mengunggah utuh.</li>
        </ul>
      </div>

      <div class="bg-gray-50 dark:bg-gray-800 rounded-lg p-4">
        <h3 class="text-sm font-semibold mb-2">Catatan</h3>
        <ul class="text-xs text-gray-600 dark:text-gray-400 space-y-1 list-disc pl-4">
          <li>Complete tidak lagi menyatukan bagian di memori: tiap bagian di-append ke satu sesi resumable Drive, jadi file besar aman dari segi RAM server.</li>
          <li>Unggahan dari web UI (file &ge; 8 MB) otomatis dipecah 8 MB per request lewat <code>/api/files/upload/init</code> + <code>/api/files/upload/chunk</code>, jadi batas 100 MB juga tidak berlaku di sana.</li>
          <li><strong>Batas Cloudflare: 100 MB per request</strong> (Free/Pro/Business; Enterprise bisa 500 MB) dan origin timeout ~100 detik (Error 524). Karena itu file di atas ~90 MB wajib lewat multipart, dan tiap bagian harus di bawah batas itu.</li>
          <li>Setelan rclone yang aman di balik Cloudflare: <code>--s3-upload-cutoff 50M --s3-chunk-size 25M --transfers 1</code>. Bagian lebih kecil = tiap request selesai jauh di bawah 100 detik.</li>
          <li>File besar diunggah sebagai multipart (bagian ditampung di server lalu disatukan saat Complete); ini yang melewati batas body Cloudflare.</li>
          <li>Hapus objek memindahkannya ke Trash, bukan hapus permanen — sama seperti file lain di UDrive.</li>
          <li>Upload disebar ke akun yang punya sisa ruang; bucket hanya ada satu dan CreateBucket tidak membuat apa pun.</li>
        </ul>
      </div>

      <div>
        <h3 class="text-lg font-semibold mb-3">Endpoints</h3>
        <div class="space-y-3">
          ${S3_ENDPOINTS.map(ep => `
            <div class="border border-gray-200 dark:border-gray-700 rounded-lg flex flex-wrap items-center gap-3 px-4 py-3 bg-gray-50 dark:bg-gray-800">
              <span class="px-2 py-0.5 text-[10px] font-bold rounded ${getMethodColor(ep.method)}">${ep.method}</span>
              <code class="text-xs flex-1 min-w-0 [overflow-wrap:anywhere]">${ep.path}</code>
              <span class="text-xs text-gray-500 dark:text-gray-400">${ep.desc}</span>
              <span class="text-[10px] text-gray-400 dark:text-gray-500">${ep.perm}</span>
            </div>
          `).join('')}
        </div>
      </div>
    </div>
  `;
}

function renderTestTab() {
  const container = document.getElementById('api-tab-content');

  container.innerHTML = `
    <div class="mt-4 max-w-2xl space-y-4">
      <div class="space-y-3">
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">API Key</label>
          <input type="text" id="test-api-key" value="${escapeHtml(testApiKey)}" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm font-mono focus:ring-2 focus:ring-blue-500 outline-none" placeholder="udrive_...">
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Base URL</label>
          <input type="text" id="test-base-url" value="${escapeHtml(testBaseUrl)}" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm focus:ring-2 focus:ring-blue-500 outline-none">
        </div>
      </div>
      <div class="border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden">
        <div class="flex items-center gap-2 p-3 bg-gray-50 dark:bg-gray-800">
          <select id="test-method" class="px-2 py-1 border border-gray-300 dark:border-gray-600 rounded bg-white dark:bg-gray-800 text-sm font-bold">
            <option>GET</option>
            <option>POST</option>
            <option>PATCH</option>
            <option>DELETE</option>
          </select>
          <input type="text" id="test-path" value="/api/v1/files" class="flex-1 px-3 py-1 border border-gray-300 dark:border-gray-600 rounded bg-white dark:bg-gray-800 text-sm font-mono focus:ring-2 focus:ring-blue-500 outline-none">
          <button id="btn-send-test" class="btn-primary text-sm">Send</button>
        </div>
        <div class="p-3">
          <label class="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">Body (JSON)</label>
          <textarea id="test-body" rows="3" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-xs font-mono focus:ring-2 focus:ring-blue-500 outline-none" placeholder='{"name": "example"}'></textarea>
        </div>
        <div class="p-3 border-t border-gray-200 dark:border-gray-700 flex items-center gap-2">
          <button id="btn-copy-test-curl" class="btn-secondary text-xs">
            <span class="material-icons-outlined text-sm">content_copy</span>
            Copy cURL
          </button>
          <span id="test-status" class="text-xs text-gray-500 dark:text-gray-400 ml-auto"></span>
        </div>
      </div>
      <div>
        <label class="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1">Response</label>
        <pre id="test-response" class="bg-gray-100 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg p-3 text-xs font-mono overflow-auto max-h-80 whitespace-pre-wrap">No response yet</pre>
      </div>
    </div>
  `;

  container.querySelector('#test-api-key').addEventListener('change', (e) => {
    testApiKey = e.target.value.trim();
    localStorage.setItem('udrive-test-api-key', testApiKey);
  });

  container.querySelector('#test-base-url').addEventListener('change', (e) => {
    testBaseUrl = e.target.value.trim();
  });

  container.querySelector('#btn-send-test').addEventListener('click', sendTestRequest);

  container.querySelector('#btn-copy-test-curl').addEventListener('click', () => {
    const method = document.getElementById('test-method').value;
    const path = document.getElementById('test-path').value;
    const body = document.getElementById('test-body').value.trim();
    const curl = buildCurl(method, testBaseUrl + path, testApiKey, body);
    navigator.clipboard.writeText(curl).then(() => showToast('cURL copied', 'success'));
  });
}

async function sendTestRequest() {
  const method = document.getElementById('test-method').value;
  const path = document.getElementById('test-path').value;
  const body = document.getElementById('test-body').value.trim();
  const statusEl = document.getElementById('test-status');
  const responseEl = document.getElementById('test-response');

  statusEl.textContent = 'Sending...';
  responseEl.textContent = '';

  try {
    const opts = {
      method,
      headers: {
        'Authorization': `Bearer ${testApiKey}`,
        'Content-Type': 'application/json'
      }
    };
    if (body && method !== 'GET') opts.body = body;

    const start = Date.now();
    const res = await fetch(testBaseUrl + path, opts);
    const elapsed = Date.now() - start;

    statusEl.textContent = `${res.status} ${res.statusText} · ${elapsed}ms`;
    statusEl.className = `text-xs ml-auto ${res.ok ? 'text-green-600' : 'text-red-500'}`;

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('json')) {
      const data = await res.json();
      responseEl.textContent = JSON.stringify(data, null, 2);
    } else {
      responseEl.textContent = await res.text();
    }
  } catch (err) {
    statusEl.textContent = 'Error';
    statusEl.className = 'text-xs ml-auto text-red-500';
    responseEl.textContent = err.message;
  }
}

function generateCurl(ep, apiKey, fileId) {
  const url = testBaseUrl + ep.path.replace(':fileId', fileId);
  let curl = `curl -X ${ep.method} "${url}"`;
  curl += ` \\\n  -H "Authorization: Bearer ${apiKey}"`;

  if (['POST', 'PATCH'].includes(ep.method)) {
    const bodyParams = ep.params.filter(p => p.type === 'body');
    const formParams = ep.params.filter(p => p.type === 'form');

    if (formParams.length > 0) {
      formParams.forEach(p => {
        if (p.name === 'file') curl += ` \\\n  -F "file=@/path/to/file"`;
        else curl += ` \\\n  -F "${p.name}=value"`;
      });
    } else if (bodyParams.length > 0) {
      curl += ` \\\n  -H "Content-Type: application/json"`;
      const body = {};
      bodyParams.forEach(p => { body[p.name] = `<${p.name}>`; });
      curl += ` \\\n  -d '${JSON.stringify(body)}'`;
    }
  }

  return curl;
}

function buildCurl(method, url, apiKey, body) {
  let curl = `curl -X ${method} "${url}"`;
  curl += ` \\\n  -H "Authorization: Bearer ${apiKey}"`;
  if (body && method !== 'GET') {
    curl += ` \\\n  -H "Content-Type: application/json"`;
    curl += ` \\\n  -d '${body}'`;
  }
  return curl;
}

function getMethodColor(method) {
  const colors = {
    GET: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300',
    POST: 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300',
    PATCH: 'bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-300',
    DELETE: 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300'
  };
  return colors[method] || 'bg-gray-100 text-gray-700';
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str || '';
  return div.innerHTML;
}
