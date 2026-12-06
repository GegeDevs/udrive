import { api } from '../api.js';
import { formatStorage } from '../components/storage-bar.js';
import { formatDateTime } from '../time-utils.js';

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
      loadExtensions();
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

  // Pie chart pemakaian per akun: satu iris per akun, warna dari kartu akun.
  // Nama akun muncul sebagai tooltip bawaan saat kursor di atas iris tersebut.
  function pieChart(accounts, totalUsed) {
    const radius = 60;
    const circumference = 2 * Math.PI * radius;
    let cum = 0;

    const slices = accounts
      .filter(acc => (acc.storage_used || 0) > 0)
      .map(acc => {
        const length = totalUsed > 0 ? (acc.storage_used / totalUsed) * circumference : 0;
        const share = totalUsed > 0 ? ((acc.storage_used / totalUsed) * 100).toFixed(1) : '0.0';
        const title = `${acc.display_name || acc.email} — ${formatStorage(acc.storage_used || 0)} (${share}%)`;
        const slice = `<circle cx="80" cy="80" r="${radius}" fill="none" stroke="${acc.card_color || '#9CA3AF'}" stroke-width="22" stroke-dasharray="${length} ${circumference - length}" stroke-dashoffset="${-cum}"><title>${escapeHtml(title)}</title></circle>`;
        cum += length;
        return slice;
      }).join('');

    return `
      <div class="relative shrink-0" style="width:160px;height:160px">
        <svg width="160" height="160" viewBox="0 0 160 160">
          <g transform="rotate(-90 80 80)">
            <circle cx="80" cy="80" r="${radius}" fill="none" class="stroke-gray-200 dark:stroke-gray-700" stroke-width="22"></circle>
            ${slices}
          </g>
        </svg>
        <div class="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
          <span class="text-sm font-semibold">${formatStorage(totalUsed)}</span>
          <span class="text-[10px] text-gray-500 dark:text-gray-400">terpakai</span>
        </div>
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
      ${accounts.length === 0
        ? '<div class="rounded-xl border border-gray-200 dark:border-gray-700 p-4 text-sm text-gray-500 dark:text-gray-400">Belum ada akun Drive.</div>'
        : `<div class="rounded-xl border border-gray-200 dark:border-gray-700 p-4 flex flex-col md:flex-row md:items-center gap-5">
            ${pieChart(accounts, totals.storage_used)}
            <div class="flex-1 w-full grid grid-cols-1 lg:grid-cols-2 gap-x-6">
              ${accounts.map(acc => {
                const share = totals.storage_used > 0 ? ((acc.storage_used || 0) / totals.storage_used) * 100 : 0;
                return `
                  <div class="flex items-center gap-2 py-1 min-w-0">
                    <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${acc.card_color || '#9CA3AF'}"></span>
                    <span class="text-xs truncate">${escapeHtml(acc.display_name || acc.email)}</span>
                    ${acc.is_primary ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-200 shrink-0">Primary</span>' : ''}
                    <span class="text-[11px] text-gray-500 dark:text-gray-400 ml-auto shrink-0 tabular-nums">${formatStorage(acc.storage_used || 0)} · ${share.toFixed(1)}%</span>
                  </div>
                `;
              }).join('')}
            </div>
          </div>`}

      <h3 class="text-sm font-medium text-gray-600 dark:text-gray-400 mt-6 mb-2">10 ekstensi terbanyak</h3>
      <div id="storage-ext" class="rounded-xl border border-gray-200 dark:border-gray-700 p-4"></div>
    `;
  }

  function renderExtensions(state) {
    const box = body.querySelector('#storage-ext');
    if (!box) return;

    if (!state) {
      box.innerHTML = `
        <div class="flex flex-col sm:flex-row sm:items-center gap-3">
          <p class="text-sm text-gray-500 dark:text-gray-400 flex-1">Belum dipindai. Hitung ekstensi dengan membaca seluruh folder My Drive.</p>
          <button id="ext-scan" class="btn-secondary text-xs"><span class="material-icons-outlined">search</span><span>Pindai sekarang</span></button>
        </div>`;
      box.querySelector('#ext-scan').onclick = scan;
      return;
    }

    if (state.scanning) {
      box.innerHTML = `
        <div class="flex items-center gap-3 text-sm text-gray-500 dark:text-gray-400">
          <div class="animate-spin rounded-full h-5 w-5 border-b-2 border-blue-600"></div>
          <span>Memindai folder… drive besar bisa beberapa menit.</span>
        </div>`;
      return;
    }

    if (state.error) {
      box.innerHTML = `
        <div class="flex flex-col sm:flex-row sm:items-center gap-3">
          <p class="text-sm text-red-500 flex-1">${escapeHtml(state.error)}</p>
          <button id="ext-scan" class="btn-secondary text-xs"><span class="material-icons-outlined">refresh</span><span>Coba lagi</span></button>
        </div>`;
      box.querySelector('#ext-scan').onclick = scan;
      return;
    }

    const max = state.top[0]?.count || 0;
    box.innerHTML = `
      <div class="space-y-2">
        ${state.top.length === 0
          ? '<p class="text-sm text-gray-500 dark:text-gray-400">Tidak ada file di folder bersama.</p>'
          : state.top.map(item => `
            <div class="flex items-center gap-3">
              <span class="w-28 shrink-0 text-xs font-mono truncate" title="${escapeHtml(item.ext)}">${escapeHtml(item.ext)}</span>
              <div class="flex-1 h-2 rounded-full bg-gray-100 dark:bg-gray-800 overflow-hidden">
                <div class="h-full rounded-full bg-blue-500" style="width:${max > 0 ? (item.count / max) * 100 : 0}%"></div>
              </div>
              <span class="w-12 text-right text-xs tabular-nums">${item.count}</span>
            </div>
          `).join('')}
      </div>
      <div class="flex flex-col sm:flex-row sm:items-center gap-2 mt-3 pt-3 border-t border-gray-200 dark:border-gray-700">
        <p class="text-xs text-gray-500 dark:text-gray-400 flex-1">
          ${state.files} file · ${state.folders} folder · ${formatDateTime(state.scanned_at)}${state.truncated ? ' · sebagian (batas folder)' : ''}
        </p>
        <button id="ext-scan" class="btn-secondary text-xs"><span class="material-icons-outlined">refresh</span><span>Pindai ulang</span></button>
      </div>`;
    box.querySelector('#ext-scan').onclick = scan;
  }

  async function loadExtensions() {
    try {
      const res = await api('/api/storage/extensions');
      renderExtensions(res.scanned_at ? res : null);
    } catch (err) {
      renderExtensions({ error: err.message });
    }
  }

  async function scan() {
    renderExtensions({ scanning: true });
    try {
      renderExtensions(await api('/api/storage/extensions/scan', { method: 'POST' }));
    } catch (err) {
      renderExtensions({ error: err.message });
    }
  }

  load();
}