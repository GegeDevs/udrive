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
        <p class="text-sm text-gray-500 dark:text-gray-400 mt-1">Statistik isi Shared Folder — pemakaian dan jumlah file per akun. Kuota tetap kapasitas akun.</p>
      </div>
      <div id="storage-body">
        <div class="flex items-center justify-center h-48 text-gray-500 dark:text-gray-400">
          <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
        </div>
      </div>
    </div>
  `;

  const body = main.querySelector('#storage-body');

  // Data akun terakhir dari /stats, dipakai saat menggabungkan pemakaian hasil
  // pindai (per akun) dengan nama dan warna kartunya.
  let lastAccounts = [];
  let lastTotals = null;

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

  const COLLAPSED_ROWS = 5;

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
      .filter(acc => (acc.used || 0) > 0)
      .map(acc => {
        const length = totalUsed > 0 ? (acc.used / totalUsed) * circumference : 0;
        const share = totalUsed > 0 ? ((acc.used / totalUsed) * 100).toFixed(1) : '0.0';
        const title = `${acc.display_name || acc.email} — ${formatStorage(acc.used || 0)} (${share}%)`;
        const slice = `<circle cx="80" cy="80" r="${radius}" fill="none" stroke="${acc.card_color || '#9CA3AF'}" stroke-width="22" stroke-dasharray="${length} ${circumference - length}" stroke-dashoffset="${-cum}"><title>${escapeHtml(title)}</title></circle>`;
        cum += length;
        return slice;
      }).join('');

    return `
      <div class="relative shrink-0 w-44 h-44 md:w-56 md:h-56 mx-auto lg:mx-0">
        <svg viewBox="0 0 160 160" class="w-full h-full block">
          <g transform="rotate(-90 80 80)">
            <circle cx="80" cy="80" r="${radius}" fill="none" class="stroke-gray-200 dark:stroke-gray-700" stroke-width="22"></circle>
            ${slices}
          </g>
        </svg>
        <div class="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
          <span class="text-base md:text-lg font-semibold">${formatStorage(totalUsed)}</span>
          <span class="text-[11px] text-gray-500 dark:text-gray-400">terpakai</span>
        </div>
      </div>
    `;
  }

  function render(totals, accounts) {
    const percent = totals.storage_limit > 0 ? (totals.storage_used / totals.storage_limit) * 100 : 0;
    lastAccounts = accounts;
    lastTotals = totals;

    body.innerHTML = `
      <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div id="card-quota">${card('Total kuota', '—', `${totals.accounts} akun`)}</div>
        <div id="card-used">${card('Terpakai', '—', 'di Shared Folder')}</div>
        <div id="card-free">${card('Tersedia', '—', 'sisa kuota')}</div>
        <div id="card-files">${card('Jumlah file', '—', 'di Shared Folder')}</div>
      </div>

      <h3 class="text-sm font-medium text-gray-600 dark:text-gray-400 mt-6 mb-2">Pemakaian per akun <span class="text-xs font-normal">(isi Shared Folder)</span></h3>
      ${accounts.length === 0
        ? '<div class="rounded-xl border border-gray-200 dark:border-gray-700 p-4 text-sm text-gray-500 dark:text-gray-400">Belum ada akun Drive.</div>'
        : '<div id="storage-usage"></div>'}

      <h3 class="text-sm font-medium text-gray-600 dark:text-gray-400 mt-6 mb-2">10 ekstensi terbanyak</h3>
      <div id="storage-ext" class="rounded-xl border border-gray-200 dark:border-gray-700 p-4"></div>
    `;

    renderUsage(null);
  }

  // Pemakaian per akun = ukuran file di dalam Shared Folder yang dimiliki akun
  // itu (hasil pindai). Angka kuota drive penuh tetap dipakai di kartu atas.
  function renderUsage(state) {
    const box = body.querySelector('#storage-usage');
    if (!box) return;

    // Angka kartu selalu dari hasil pindai; saat belum ada, tampil "—".
    const setCard = (id, label, value, sub) => {
      const el = body.querySelector('#' + id);
      if (el) el.innerHTML = card(label, value, sub);
    };
    if (!state || !state.scanned_at || state.scanning || state.error) {
      setCard('card-quota', 'Total kuota', '—', `${lastTotals?.accounts || 0} akun`);
      setCard('card-used', 'Terpakai', '—', 'di Shared Folder');
      setCard('card-free', 'Tersedia', '—', 'sisa kuota');
      setCard('card-files', 'Jumlah file', '—', 'di Shared Folder');
    }

    if (!state || !state.scanned_at) {
      box.innerHTML = `
        <div class="rounded-xl border border-gray-200 dark:border-gray-700 p-4 flex flex-col sm:flex-row sm:items-center gap-3">
          <p class="text-sm text-gray-500 dark:text-gray-400 flex-1">Belum dipindai. Pemakaian per akun dihitung dari isi Shared Folder.</p>
          <button id="usage-scan" class="btn-secondary text-xs"><span class="material-icons-outlined">search</span><span>Pindai sekarang</span></button>
        </div>`;
      box.querySelector('#usage-scan').onclick = scan;
      return;
    }

    if (state.scanning) {
      box.innerHTML = `
        <div class="rounded-xl border border-gray-200 dark:border-gray-700 p-4 flex items-center gap-3 text-sm text-gray-500 dark:text-gray-400">
          <div class="animate-spin rounded-full h-5 w-5 border-b-2 border-blue-600"></div>
          <span>Menghitung pemakaian per akun…</span>
        </div>`;
      return;
    }

    if (state.error || !state.per_account) {
      box.innerHTML = `<div class="rounded-xl border border-gray-200 dark:border-gray-700 p-4 text-sm text-gray-500 dark:text-gray-400">${escapeHtml(state.error || 'Data pemakaian belum tersedia. Pindai ulang.')}</div>`;
      return;
    }

    let unknown = 0;
    const rows = [];
    for (const row of state.per_account) {
      const acc = row.accountId ? lastAccounts.find(a => a.id === row.accountId) : null;
      if (acc) rows.push({ ...acc, used: row.used });
      else unknown += row.used;
    }
    if (unknown > 0) rows.push({ id: null, label: 'Lainnya (tanpa akun)', card_color: '#9CA3AF', used: unknown });
    rows.sort((a, b) => b.used - a.used);
    const totalUsed = rows.reduce((sum, r) => sum + r.used, 0);

    // Kuota = kapasitas akun dikurangi pemakaian di luar folder bersama, jadi
    // sisa ruang yang benar-benar bisa dipakai folder bersama. Terpakai = isi
    // folder bersama, Tersedia = kuota - terpakai.
    const capacity = lastTotals?.storage_limit || 0;
    const outside = Math.max((lastTotals?.storage_used || 0) - totalUsed, 0);
    const quota = Math.max(capacity - outside, 0);
    const free = Math.max(quota - totalUsed, 0);
    setCard('card-quota', 'Total kuota', formatStorage(quota), `${lastTotals?.accounts || 0} akun`);
    setCard('card-used', 'Terpakai', formatStorage(totalUsed), `${quota > 0 ? ((totalUsed / quota) * 100).toFixed(1) : '0.0'}% dari kuota`);
    setCard('card-free', 'Tersedia', formatStorage(free), 'sisa kuota');
    setCard('card-files', 'Jumlah file', state.files, `${state.folders} folder`);

    if (rows.length === 0) {
      box.innerHTML = '<div class="rounded-xl border border-gray-200 dark:border-gray-700 p-4 text-sm text-gray-500 dark:text-gray-400">Shared Folder masih kosong.</div>';
      return;
    }

    box.innerHTML = `
      <div class="rounded-xl border border-gray-200 dark:border-gray-700 p-4 flex flex-col lg:flex-row lg:items-center gap-6">
        ${pieChart(rows, totalUsed)}
        <div class="flex-1 w-full min-w-0">
          <div class="grid grid-cols-1 xl:grid-cols-2 gap-x-6">
            ${rows.map((acc, i) => {
              const share = totalUsed > 0 ? (acc.used / totalUsed) * 100 : 0;
              return `
                <div class="flex items-center gap-2 py-1 min-w-0 ${i >= COLLAPSED_ROWS ? 'acct-extra hidden' : ''}">
                  <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${acc.card_color || '#9CA3AF'}"></span>
                  <span class="text-xs truncate">${escapeHtml(acc.label || acc.display_name || acc.email)}</span>
                  ${acc.is_primary ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-200 shrink-0">Primary</span>' : ''}
                  <span class="text-[11px] text-gray-500 dark:text-gray-400 ml-auto shrink-0 tabular-nums">${formatStorage(acc.used)} · ${share.toFixed(1)}%</span>
                </div>
              `;
            }).join('')}
          </div>
          <p class="text-xs text-gray-500 dark:text-gray-400 mt-2">Total di Shared Folder: ${formatStorage(totalUsed)}</p>
          ${rows.length > COLLAPSED_ROWS ? `
            <button id="acct-toggle" class="btn-secondary text-xs mt-3">
              <span class="material-icons-outlined" style="font-size:18px">expand_more</span>
              <span>Tampilkan semua (${rows.length})</span>
            </button>` : ''}
        </div>
      </div>`;

    const toggle = box.querySelector('#acct-toggle');
    if (toggle) {
      toggle.onclick = () => {
        const expanded = toggle.dataset.expanded === '1';
        toggle.dataset.expanded = expanded ? '0' : '1';
        box.querySelectorAll('.acct-extra').forEach(el => el.classList.toggle('hidden', expanded));
        toggle.querySelector('.material-icons-outlined').textContent = expanded ? 'expand_more' : 'expand_less';
        toggle.querySelector('span:last-child').textContent = expanded ? `Tampilkan semua (${rows.length})` : 'Ringkas';
      };
    }
  }

  function renderExtensions(state) {
    renderUsage(state);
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
      // Storage hanya melaporkan isi Shared Folder, jadi angka butuh pindai.
      // Cache 10 menit di server: pindai otomatis hanya saat cache kosong.
      if (!res.scanned_at) return scan();
      renderExtensions(res);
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