import { api } from '../api.js';
import { formatStorage, renderStorageBar } from '../components/storage-bar.js';

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str || '';
  return div.innerHTML;
}

export function renderStoragePage() {
  const main = document.getElementById('main-content');

  main.innerHTML = `
    <div class="p-3 md:p-6">
      <div class="sticky top-0 z-10 bg-white dark:bg-gray-900 pb-4">
        <h2 class="text-xl md:text-2xl font-semibold">Storage</h2>
        <p class="text-sm text-gray-500 dark:text-gray-400 mt-1">Statistik My Drive — kuota, pemakaian, dan jumlah file per akun.</p>
      </div>
      <div id="storage-body">
        <div class="flex items-center justify-center h-48 text-gray-500 dark:text-gray-400">
          <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
        </div>
      </div>
    </div>
  `;

  const body = main.querySelector('#storage-body');

  async function load() {
    try {
      const { totals, accounts } = await api('/api/storage/stats');
      render(totals, accounts);
    } catch (err) {
      body.innerHTML = `<div class="flex flex-col items-center justify-center h-48 text-gray-500 dark:text-gray-400">
        <span class="material-icons-outlined text-5xl mb-3">cloud_off</span>
        <p class="text-lg font-medium">Tidak bisa memuat statistik</p>
        <p class="text-sm mt-1">${escapeHtml(err.message)}</p>
      </div>`;
    }
  }

  function card(label, value, sub = '') {
    return `
      <div class="rounded-xl border border-gray-200 dark:border-gray-700 p-4">
        <p class="text-xs text-gray-500 dark:text-gray-400">${label}</p>
        <p class="text-lg md:text-xl font-semibold mt-1">${value}</p>
        ${sub ? `<p class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">${sub}</p>` : ''}
      </div>
    `;
  }

  function render(totals, accounts) {
    const percent = totals.storage_limit > 0 ? (totals.storage_used / totals.storage_limit) * 100 : 0;

    body.innerHTML = `
      <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
        ${card('Total kuota', formatStorage(totals.storage_limit), `${totals.accounts} akun`)}
        ${card('Terpakai', formatStorage(totals.storage_used), `${percent.toFixed(1)}% dari kuota`)}
        ${card('Tersedia', formatStorage(totals.storage_free))}
        ${card('Jumlah file', totals.file_count, `${totals.indexed_files} terindeks`)}
      </div>

      <h3 class="text-sm font-medium text-gray-600 dark:text-gray-400 mt-6 mb-2">Pemakaian per akun</h3>
      <div class="rounded-xl border border-gray-200 dark:border-gray-700 divide-y divide-gray-200 dark:divide-gray-700">
        ${accounts.length === 0
          ? '<p class="p-4 text-sm text-gray-500 dark:text-gray-400">Belum ada akun Drive.</p>'
          : accounts.map(acc => `
            <div class="p-4">
              <div class="flex items-center gap-2 mb-2">
                <span class="w-3 h-3 rounded-full shrink-0" style="background:${acc.card_color || '#9CA3AF'}"></span>
                <span class="text-sm font-medium truncate">${escapeHtml(acc.display_name || acc.email)}</span>
                ${acc.is_primary ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-200 shrink-0">Primary</span>' : ''}
                <span class="text-xs text-gray-500 dark:text-gray-400 ml-auto shrink-0">${acc.file_count || 0} file</span>
              </div>
              ${renderStorageBar(acc.storage_used || 0, acc.storage_limit || 0)}
            </div>
          `).join('')}
      </div>
    `;
  }

  load();
}
